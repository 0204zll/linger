package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func uint64Ptr(v uint64) *uint64 { return &v }

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type closeNotifyReadCloser struct {
	io.ReadCloser
	once    sync.Once
	onClose func()
}

func (c *closeNotifyReadCloser) Close() error {
	err := c.ReadCloser.Close()
	c.once.Do(c.onClose)
	return err
}

func TestBuildProbePromptSymmetryAndDistinctness(t *testing.T) {
	t.Parallel()
	variants := []probeVariant{
		probeVariantBaseline,
		probeVariantConcurrentA,
		probeVariantConcurrentB,
	}

	extractBodyTokens := func(t *testing.T, prompt string) []string {
		t.Helper()
		lines := strings.Split(prompt, "\n")
		if len(lines) != 3 {
			t.Fatalf("expected 3 lines in probe prompt, got %d", len(lines))
		}
		fields := strings.Fields(lines[1])
		if len(fields) < 3 || fields[0] != "Tokens:" || fields[len(fields)-1] != "." {
			t.Fatalf("unexpected body line framing: %q", lines[1])
		}
		return fields[1 : len(fields)-1]
	}

	for _, tc := range []struct {
		name      string
		wordCount int
		wantWords int
	}{
		{name: "default", wordCount: 0, wantWords: defaultProbePromptWords},
		{name: "default explicit", wordCount: defaultProbePromptWords, wantWords: defaultProbePromptWords},
		{name: "small 3", wordCount: 3, wantWords: 3},
		{name: "small 4", wordCount: 4, wantWords: 4},
		{name: "small 8", wordCount: 8, wantWords: 8},
		{name: "medium 64", wordCount: 64, wantWords: 64},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			prompts := make([]string, len(variants))
			bodies := make([][]string, len(variants))
			for i, v := range variants {
				prompts[i] = buildProbePrompt(v, tc.wordCount)
				bodies[i] = extractBodyTokens(t, prompts[i])
			}

			expectedSorted := make([]string, tc.wantWords)
			for i := range tc.wantWords {
				expectedSorted[i] = fmt.Sprintf("w%03d", i)
			}

			for i := range variants {
				if len(prompts[i]) != len(prompts[0]) {
					t.Fatalf("variant %d byte length = %d, want %d (baseline)", i, len(prompts[i]), len(prompts[0]))
				}
				if len(strings.Fields(prompts[i])) != len(strings.Fields(prompts[0])) {
					t.Fatalf("variant %d field count = %d, want %d", i, len(strings.Fields(prompts[i])), len(strings.Fields(prompts[0])))
				}
				if len(bodies[i]) != tc.wantWords {
					t.Fatalf("variant %d body token count = %d, want %d", i, len(bodies[i]), tc.wantWords)
				}
				sorted := slices.Clone(bodies[i])
				slices.Sort(sorted)
				if !slices.Equal(sorted, expectedSorted) {
					t.Fatalf("variant %d body token multiset does not match expected set", i)
				}
			}

			for i := 0; i < len(variants); i++ {
				for j := i + 1; j < len(variants); j++ {
					if prompts[i] == prompts[j] {
						t.Fatalf("variants %d and %d produced identical prompts", i, j)
					}
					if prompts[i][0] == prompts[j][0] {
						t.Fatalf("variants %d and %d share token-0 byte %q", i, j, prompts[i][0])
					}
					if bodies[i][0] == bodies[j][0] {
						t.Fatalf("variants %d and %d share first body token %q", i, j, bodies[i][0])
					}
				}
			}

			if tc.wantWords == defaultProbePromptWords {
				for i := 0; i < len(variants); i++ {
					pairs := make(map[string]struct{}, tc.wantWords-1)
					for k := 0; k+1 < len(bodies[i]); k++ {
						pairs[bodies[i][k]+" "+bodies[i][k+1]] = struct{}{}
					}
					for j := i + 1; j < len(variants); j++ {
						for k := 0; k+1 < len(bodies[j]); k++ {
							pair := bodies[j][k] + " " + bodies[j][k+1]
							if _, overlap := pairs[pair]; overlap {
								t.Fatalf("variants %d and %d share adjacent body pair %q", i, j, pair)
							}
						}
					}
				}
			}
		})
	}
}

func TestConcurrencyProbePromotesParallelAndFallsBackWhenSerialized(t *testing.T) {
	t.Run("parallel requests promote to 2", func(t *testing.T) {
		t.Parallel()
		clock := newTestClock(time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC))
		var mu sync.Mutex
		var sawModels atomic.Int32
		var completions atomic.Int32
		var prompts []string
		var maxInFlight atomic.Int32
		var inFlight atomic.Int32
		bothArrived := make(chan struct{})
		var closeBarrier sync.Once
		releaseBarrier := func() { closeBarrier.Do(func() { close(bothArrived) }) }
		clockAdvanced := make(chan struct{})
		var advanceOnce sync.Once

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "" {
				t.Errorf("unexpected Authorization header: %q", r.Header.Get("Authorization"))
			}
			switch r.URL.Path {
			case "/v1/models":
				sawModels.Add(1)
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, `{"data":[]}`)
			case "/v1/chat/completions":
				cur := inFlight.Add(1)
				defer inFlight.Add(-1)
				for {
					prev := maxInFlight.Load()
					if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
						break
					}
				}
				body, _ := io.ReadAll(r.Body)
				var decoded probeChatRequest
				if err := json.Unmarshal(body, &decoded); err != nil {
					t.Errorf("invalid request JSON: %v", err)
				}
				if decoded.Stream || decoded.Temperature != 0 || decoded.MaxTokens != 32 || len(decoded.Messages) != 1 {
					t.Errorf("unexpected chat completions request: %+v", decoded)
				}
				mu.Lock()
				prompts = append(prompts, decoded.Messages[0].Content)
				mu.Unlock()
				n := completions.Add(1)
				if n == 1 {
					clock.Advance(40 * time.Millisecond)
				} else {
					if n == 3 {
						releaseBarrier()
					}
					select {
					case <-bothArrived:
					case <-r.Context().Done():
						return
					}
					advanceOnce.Do(func() {
						clock.Advance(40 * time.Millisecond)
						close(clockAdvanced)
					})
					<-clockAdvanced
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()
		defer releaseBarrier()

		prober := newConcurrencyProber("", "")
		prober.now = clock.Now
		prober.cfg.promptWords = 64
		prober.cfg.minOverheadMargin = 2 * time.Second
		prober.cfg.noiseAllowance = 20 * time.Millisecond

		detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 4)
		if detected != 2 || !measured {
			t.Fatalf("probe = (%d, %t), want (2, true)", detected, measured)
		}
		if sawModels.Load() == 0 {
			t.Fatal("expected /models readiness check")
		}
		if maxInFlight.Load() < 2 {
			t.Fatalf("maxInFlight = %d, want >= 2", maxInFlight.Load())
		}
		mu.Lock()
		defer mu.Unlock()
		if len(prompts) != 3 {
			t.Fatalf("len(prompts) = %d, want 3", len(prompts))
		}
		if prompts[0] == prompts[1] || prompts[0] == prompts[2] || prompts[1] == prompts[2] {
			t.Fatal("expected distinct prompts across baseline and Phase 2 calls")
		}
		if len(prompts[0]) != len(prompts[1]) || len(prompts[0]) != len(prompts[2]) {
			t.Fatalf("expected equal prompt lengths across baseline and Phase 2 calls, got %d, %d, %d",
				len(prompts[0]), len(prompts[1]), len(prompts[2]))
		}
		if prompts[0][0] == prompts[1][0] || prompts[0][0] == prompts[2][0] || prompts[1][0] == prompts[2][0] {
			t.Fatalf("expected distinct leading bytes across prompts, got %q, %q, %q",
				prompts[0][0], prompts[1][0], prompts[2][0])
		}
	})

	t.Run("serialized requests fall back to 1", func(t *testing.T) {
		t.Parallel()
		clock := newTestClock(time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC))
		var serialize sync.Mutex
		var completions atomic.Int32
		bothArrived := make(chan struct{})
		var closeBarrier sync.Once
		releaseBarrier := func() { closeBarrier.Do(func() { close(bothArrived) }) }

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.WriteHeader(http.StatusOK)
			case "/v1/chat/completions":
				_, _ = io.Copy(io.Discard, r.Body)
				n := completions.Add(1)
				if n > 1 {
					if n == 3 {
						releaseBarrier()
					}
					select {
					case <-bothArrived:
					case <-r.Context().Done():
						return
					}
				}
				serialize.Lock()
				clock.Advance(60 * time.Millisecond)
				serialize.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()
		defer releaseBarrier()

		prober := newConcurrencyProber("", "")
		prober.now = clock.Now
		prober.cfg.promptWords = 32
		prober.cfg.noiseAllowance = 5 * time.Millisecond
		prober.cfg.minOverheadMargin = 2 * time.Second

		detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2)
		if detected != 1 || !measured {
			t.Fatalf("probe = (%d, %t), want (1, true)", detected, measured)
		}
	})

	t.Run("slow second request hits deadline and cancels early", func(t *testing.T) {
		var completions atomic.Int32
		secondCanceled := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.WriteHeader(http.StatusOK)
			case "/v1/chat/completions":
				// Drain the JSON body so net/http enables background close detection on r.Context().
				_, _ = io.Copy(io.Discard, r.Body)
				n := completions.Add(1)
				if n <= 2 {
					time.Sleep(20 * time.Millisecond)
					_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
					return
				}
				select {
				case <-r.Context().Done():
					close(secondCanceled)
				case <-time.After(3 * time.Second):
					_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()

		prober := newConcurrencyProber("", "")
		prober.cfg.promptWords = 16
		prober.cfg.baselineTimeout = 2 * time.Second
		prober.cfg.minOverheadMargin = 40 * time.Millisecond
		prober.cfg.noiseAllowance = 5 * time.Millisecond

		started := time.Now()
		detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2)
		elapsed := time.Since(started)
		if detected != 1 || !measured {
			t.Fatalf("probe = (%d, %t), want (1, true)", detected, measured)
		}
		if elapsed > 3*time.Second {
			t.Fatalf("probe took %s, expected early cancellation", elapsed)
		}
		select {
		case <-secondCanceled:
		case <-time.After(time.Second):
			t.Fatal("expected slower Phase 2 HTTP request context to be canceled")
		}
	})

	t.Run("both slow concurrent requests hit deadline and fall back to 1", func(t *testing.T) {
		var completions atomic.Int32
		var canceled atomic.Int32
		bothCanceled := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.WriteHeader(http.StatusOK)
			case "/v1/chat/completions":
				_, _ = io.Copy(io.Discard, r.Body)
				if completions.Add(1) == 1 {
					time.Sleep(20 * time.Millisecond)
					_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
					return
				}
				select {
				case <-r.Context().Done():
					if canceled.Add(1) == 2 {
						close(bothCanceled)
					}
				case <-time.After(3 * time.Second):
					_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()

		prober := newConcurrencyProber("", "")
		prober.cfg.promptWords = 16
		prober.cfg.baselineTimeout = 2 * time.Second
		prober.cfg.minOverheadMargin = 40 * time.Millisecond
		prober.cfg.noiseAllowance = 5 * time.Millisecond

		started := time.Now()
		detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2)
		elapsed := time.Since(started)
		if detected != 1 || !measured {
			t.Fatalf("probe = (%d, %t), want (1, true)", detected, measured)
		}
		if elapsed > 3*time.Second {
			t.Fatalf("probe took %s, expected early cancellation", elapsed)
		}
		select {
		case <-bothCanceled:
		case <-time.After(time.Second):
			t.Fatalf("expected both Phase 2 HTTP request contexts to be canceled, got %d", canceled.Load())
		}
	})

	t.Run("phase 2 server error returns unmeasured", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			failOnFirst bool
		}{
			{name: "first parallel request fails", failOnFirst: true},
			{name: "second parallel request fails", failOnFirst: false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				var completions atomic.Int32
				firstDone := make(chan struct{})
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/v1/models":
						w.WriteHeader(http.StatusOK)
					case "/v1/chat/completions":
						_, _ = io.Copy(io.Discard, r.Body)
						n := completions.Add(1)
						if n == 1 {
							time.Sleep(20 * time.Millisecond)
							_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
							return
						}
						if tc.failOnFirst {
							if n == 2 {
								http.Error(w, "internal error", http.StatusInternalServerError)
								return
							}
							select {
							case <-r.Context().Done():
							case <-time.After(time.Second):
								_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
							}
							return
						}
						if n == 2 {
							w.Header().Set("Content-Type", "application/json")
							_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
							return
						}
						select {
						case <-firstDone:
							http.Error(w, "internal error", http.StatusInternalServerError)
						case <-r.Context().Done():
						}
					default:
						http.NotFound(w, r)
					}
				}))
				defer server.Close()
				defer server.CloseClientConnections()

				prober := newConcurrencyProber("", "")
				prober.cfg.promptWords = 16
				prober.cfg.baselineTimeout = 2 * time.Second
				prober.cfg.minOverheadMargin = 500 * time.Millisecond
				prober.cfg.noiseAllowance = 200 * time.Millisecond
				if !tc.failOnFirst {
					var chatResponses atomic.Int32
					baseTransport := prober.client.Transport
					prober.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
						resp, err := baseTransport.RoundTrip(req)
						if err != nil || req.URL.Path != "/v1/chat/completions" {
							return resp, err
						}
						if chatResponses.Add(1) == 2 {
							resp.Body = &closeNotifyReadCloser{
								ReadCloser: resp.Body,
								onClose:    func() { close(firstDone) },
							}
						}
						return resp, nil
					})
				}

				if detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2); detected != 0 || measured {
					t.Fatalf("probe = (%d, %t), want (0, false)", detected, measured)
				}
				if !tc.failOnFirst {
					select {
					case <-firstDone:
					default:
						t.Fatal("expected first Phase 2 response body to close before second returned 500")
					}
				}
			})
		}
	})
}

func TestConcurrencyProbeDeployAuthAndFallbacks(t *testing.T) {
	t.Parallel()
	writeRecord := func(t *testing.T, stateDir, fileName, recordID, deployDir, endpointModel, baseURL, token string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(stateDir, "library", "models"), 0o700); err != nil {
			t.Fatal(err)
		}
		if deployDir != "" {
			if err := os.MkdirAll(deployDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if token != "" {
				if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte(token+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
		doc := map[string]any{
			"id": recordID,
			"plan": map[string]any{
				"endpoint": map[string]any{
					"base_url": baseURL,
					"model":    endpointModel,
				},
				"service": map[string]any{
					"deploy_dir": deployDir,
				},
			},
		}
		encoded, _ := json.Marshal(doc)
		if err := os.WriteFile(filepath.Join(stateDir, "library", "models", fileName), encoded, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("attaches deploy api-key and endpoint model across record match modes", func(t *testing.T) {
		t.Parallel()
		const secret = "probe-bearer-secret"
		const endpointModel = "served-qwen3-4b"
		var sawModelsAuth atomic.Bool
		var sawChatModel string
		var mu sync.Mutex

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+secret {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			switch r.URL.Path {
			case "/v1/models":
				sawModelsAuth.Store(true)
				w.WriteHeader(http.StatusOK)
			case "/v1/chat/completions":
				body, _ := io.ReadAll(r.Body)
				var decoded probeChatRequest
				_ = json.Unmarshal(body, &decoded)
				mu.Lock()
				sawChatModel = decoded.Model
				mu.Unlock()
				time.Sleep(15 * time.Millisecond)
				_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()

		for _, tc := range []struct {
			name     string
			fileName string
			recordID string
			baseURL  string
		}{
			{name: "exact id", fileName: "other.json", recordID: testModel, baseURL: "http://127.0.0.1:1/v1"},
			{name: "sanitized id", fileName: sanitizeModelFilename(testModel) + ".json", recordID: "", baseURL: "http://127.0.0.1:1/v1"},
			{name: "base_url fallback", fileName: "by-url.json", recordID: "unrelated-id", baseURL: strings.ToUpper(server.URL) + "/v1/"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				stateDir := t.TempDir()
				deployDir := filepath.Join(t.TempDir(), "deploy")
				writeRecord(t, stateDir, tc.fileName, tc.recordID, deployDir, endpointModel, tc.baseURL, secret)

				prober := newConcurrencyProber("", stateDir)
				prober.cfg.promptWords = 16
				prober.cfg.noiseAllowance = 500 * time.Millisecond
				detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2)
				if detected != 2 || !measured {
					t.Fatalf("probe = (%d, %t), want (2, true)", detected, measured)
				}
				if !sawModelsAuth.Load() {
					t.Fatal("expected /models GET to receive Bearer token")
				}
				mu.Lock()
				gotModel := sawChatModel
				mu.Unlock()
				if gotModel != endpointModel {
					t.Fatalf("request model = %q, want %q", gotModel, endpointModel)
				}
			})
		}
	})

	t.Run("unauthorized readiness returns unmeasured immediately", func(t *testing.T) {
		t.Parallel()
		var attempts atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}))
		defer server.Close()

		prober := newConcurrencyProber("", "")
		prober.cfg.readinessTimeout = 5 * time.Second
		detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2)
		if detected != 0 || measured {
			t.Fatalf("probe = (%d, %t), want (0, false)", detected, measured)
		}
		if attempts.Load() != 1 {
			t.Fatalf("401 readiness attempts = %d, want 1", attempts.Load())
		}
	})

	t.Run("non-2xx invalid JSON empty choices and non-loopback return unmeasured", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			body string
			code int
		}{
			{name: "server 500", code: http.StatusInternalServerError, body: `error`},
			{name: "invalid json", code: http.StatusOK, body: `not-json`},
			{name: "empty choices", code: http.StatusOK, body: `{"choices":[]}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/v1/models" {
						w.WriteHeader(http.StatusOK)
						return
					}
					w.WriteHeader(tc.code)
					_, _ = io.WriteString(w, tc.body)
				}))
				defer server.Close()

				prober := newConcurrencyProber("", "")
				prober.cfg.promptWords = 8
				if detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 2); detected != 0 || measured {
					t.Fatalf("probe = (%d, %t), want (0, false)", detected, measured)
				}
			})
		}

		prober := newConcurrencyProber("", "")
		if detected, measured := prober.probe(context.Background(), testModel, "https://example.com/v1", 2); detected != 0 || measured {
			t.Fatalf("non-loopback probe = (%d, %t), want (0, false)", detected, measured)
		}
		if detected, measured := prober.probe(context.Background(), testModel, "http://127.0.0.1:1/v1", 1); detected != 1 || measured {
			t.Fatalf("configured=1 probe = (%d, %t), want (1, false)", detected, measured)
		}
	})
}

func TestProbeCachePersistenceAndInvalidation(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	base := probeFingerprintFor("0.9.0", wire.LocalModel{
		ID:            testModel,
		Engine:        "llamacpp",
		EngineLabel:   "llama.cpp b11370",
		Pool:          "gpu:0",
		ContextTokens: 32768,
		Concurrency:   uint64Ptr(4),
	})
	if base.ProbeVersion != concurrencyProbeVersion {
		t.Fatalf("base.ProbeVersion = %d, want %d", base.ProbeVersion, concurrencyProbeVersion)
	}

	cache := newProbeCache(dir)
	cache.put(base, 2, time.Unix(1700000000, 0).UTC())

	reloaded := newProbeCache(dir)
	if detected, ok := reloaded.get(base); !ok || detected != 2 {
		t.Fatalf("reloaded.get(base) = (%d, %t), want (2, true)", detected, ok)
	}

	mutations := []probeFingerprint{
		func() probeFingerprint { f := base; f.Engine = "polystrata"; return f }(),
		func() probeFingerprint { f := base; f.EngineLabel = "llama.cpp b11400"; return f }(),
		func() probeFingerprint { f := base; f.Pool = "system"; return f }(),
		func() probeFingerprint { f := base; f.ContextTokens = 65536; return f }(),
		func() probeFingerprint { f := base; f.ConfiguredConcurrency = 2; return f }(),
		func() probeFingerprint { f := base; f.ToolVersion = "0.9.1"; return f }(),
		func() probeFingerprint { f := base; f.ProbeVersion = 0; return f }(),
		func() probeFingerprint { f := base; f.ProbeVersion = concurrencyProbeVersion - 1; return f }(),
	}
	for i, mutated := range mutations {
		if detected, ok := reloaded.get(mutated); ok {
			t.Fatalf("mutation %d unexpectedly hit cache with detected=%d", i, detected)
		}
	}

	// Legacy v1 cache entries written without probe_version miss cleanly so the
	// equalized probe re-runs once without invalidating the file schema.
	legacyDir := t.TempDir()
	legacyJSON := `{"schema":"` + concurrencyProbeSchema + `","entries":{"` + testModel + `":{"fingerprint":{"model_id":"` + testModel + `","engine":"llamacpp","engine_label":"llama.cpp b11370","pool":"gpu:0","context_tokens":32768,"configured_concurrency":4,"tool_version":"0.9.0"},"detected":1,"probed_at":"2026-11-24T00:00:00Z"}}}`
	if err := os.WriteFile(filepath.Join(legacyDir, concurrencyProbeFileName), []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyCache := newProbeCache(legacyDir)
	if detected, ok := legacyCache.get(base); ok {
		t.Fatalf("legacyCache.get(base) = (%d, true), want miss for unversioned entry", detected)
	}
	legacyFP := base
	legacyFP.ProbeVersion = 0
	if detected, ok := legacyCache.get(legacyFP); !ok || detected != 1 {
		t.Fatalf("legacyCache.get(legacyFP) = (%d, %t), want (1, true)", detected, ok)
	}
	legacyCache.put(base, 2, time.Unix(1700000100, 0).UTC())
	upgraded := newProbeCache(legacyDir)
	if detected, ok := upgraded.get(base); !ok || detected != 2 {
		t.Fatalf("upgraded.get(base) = (%d, %t), want (2, true)", detected, ok)
	}
}

func newProbeTestLibrary(t *testing.T, fake *fakeTool, cacheDir string, record *recorder) *Library {
	t.Helper()
	library := New(Options{
		Tool:                &fake.tool,
		Environment:         map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
		JobDirectory:        filepath.Join(t.TempDir(), "jobs"),
		ProbeCacheDirectory: cacheDir,
		Publish:             record.publish,
		RuntimeChanged:      record.runtimeChanged,
		ProgressInterval:    20 * time.Millisecond,
		EnsureLoadTimeout:   20 * time.Second,
	})
	library.prober.cfg.promptWords = 16
	library.prober.cfg.noiseAllowance = 500 * time.Millisecond
	t.Cleanup(library.Close)
	return library
}

func loadedModelWithConcurrency(baseURL, engine string, concurrency any) map[string]any {
	row := model(testModel, "loaded")
	row["engine"] = engine
	row["engine_label"] = "llama.cpp b11370"
	if concurrency != nil {
		row["concurrency"] = concurrency
	}
	row["endpoint"] = map[string]any{
		"base_url":      baseURL + "/v1",
		"gateway_model": "localmodels-library/" + testModel,
	}
	return row
}

func TestLibraryReadsPolyStrataSlotsBeforeGenerationProbe(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, engine, statusBody, propsBody string
		configured, effective, want         uint64
		smallGPU, timeOut, indexedKey       bool
		statusErr                           error
		wantMetadata, wantGeneration        int32
	}{
		{name: "serving slots on 8 GiB", engine: "PoLyStRaTa", statusBody: `{"concurrency":{"serving":2,"requested":4}}`, configured: 1, effective: 1, want: 2, smallGPU: true, wantMetadata: 1},
		{name: "404 falls back to props", engine: "Strata-Poly", propsBody: `{"default_generation_settings":{},"total_slots":2}`, want: 2, wantMetadata: 2, indexedKey: true},
		{name: "invalid serving count falls back to props", engine: "strata", statusBody: `{"concurrency":{"serving":1.5,"requested":4}}`, propsBody: `{"model_path":"model.gguf","total_slots":4}`, configured: 2, want: 4, wantMetadata: 2},
		{name: "timeout falls back to effective posture", engine: "polystrata", configured: 4, effective: 1, want: 1, timeOut: true, wantMetadata: 1},
		{name: "connection refusal skips props", engine: "polystrata", statusErr: syscall.ECONNREFUSED, configured: 1, want: 1, wantMetadata: 1},
		{name: "missing metadata falls back to 8 GiB cap", engine: "polystrata", configured: 4, want: 1, smallGPU: true, wantMetadata: 2},
		{name: "missing metadata falls back to generation probe", engine: "polystrata", configured: 2, want: 2, wantMetadata: 2, wantGeneration: 3},
		{name: "llama.cpp still uses generation probe", engine: "llama.cpp", configured: 2, want: 2, wantGeneration: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var metadataCalls, generationCalls atomic.Int32
			const baseURL = "http://127.0.0.1:18101"
			const apiKey = "test-polystrata-key"
			fake := newFakeTool(t)
			deployDir := t.TempDir()
			keyFile := filepath.Join(deployDir, "api-key")
			if err := os.WriteFile(keyFile, []byte(apiKey), 0o600); err != nil {
				t.Fatal(err)
			}
			if tc.indexedKey {
				fake.write(runtimeIndexFilename, rawRuntimeIndex{
					Schema: runtimeIndexSchemaV1,
					Models: []rawRuntimeIndexModel{{ID: testModel, State: "loaded", BaseURL: baseURL, APIKeyFile: keyFile}},
				})
			} else {
				recordDir := filepath.Join(fake.state, "library", "models")
				if err := os.MkdirAll(recordDir, 0o700); err != nil {
					t.Fatal(err)
				}
				deployJSON := fmt.Sprintf(`{"id":%q,"plan":{"endpoint":{"base_url":%q},"service":{"deploy_dir":%q}}}`,
					testModel, baseURL+"/v1", deployDir)
				if err := os.WriteFile(filepath.Join(recordDir, sanitizeModelFilename(testModel)+".json"), []byte(deployJSON), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			row := loadedModelWithConcurrency(baseURL, tc.engine, nil)
			if tc.configured > 0 {
				row["concurrency"] = tc.configured
			}
			if tc.effective > 0 {
				row["effective_posture"] = map[string]any{"context_tokens": 32768, "slots": tc.effective}
			}
			doc := status(row)
			if tc.smallGPU {
				doc["host"].(map[string]any)["gpus"] = []any{
					map[string]any{"index": 0, "uuid": "GPU-1", "name": "RTX 5060", "total_bytes": 8 << 30, "free_bytes": 7 << 30},
				}
				doc["pools"] = []any{
					map[string]any{"id": "gpu:0", "total_bytes": 8 << 30, "used_bytes": 0, "holders": []any{}},
				}
			}
			fake.write("status.json", doc)
			record := &recorder{}
			library := newProbeTestLibrary(t, fake, t.TempDir(), record)
			library.progressInterval = time.Hour
			library.prober.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.Header.Get("Authorization") != "Bearer "+apiKey {
					t.Errorf("missing deployment authorization for %s", req.URL.Path)
				}
				var body string
				switch req.Method + " " + req.URL.String() {
				case "GET " + baseURL + "/v1/status":
					metadataCalls.Add(1)
					if tc.timeOut {
						<-req.Context().Done()
						return nil, req.Context().Err()
					}
					if tc.statusErr != nil {
						return nil, tc.statusErr
					}
					body = tc.statusBody
				case "GET " + baseURL + "/props":
					metadataCalls.Add(1)
					body = tc.propsBody
				case "GET " + baseURL + "/v1/models":
					body = `{}`
				case "POST " + baseURL + "/v1/chat/completions":
					generationCalls.Add(1)
					body = `{"choices":[{"message":{"content":"OK"}}]}`
				default:
					t.Errorf("unexpected %s %s", req.Method, req.URL)
				}
				code := http.StatusOK
				if body == "" {
					code = http.StatusNotFound
				}
				return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			if tc.wantGeneration > 0 {
				var once sync.Once
				library.withPiSettingsSync = func(syncProfile func()) {
					once.Do(func() {
						waitFor(t, "generation probe completion before snapshot commit", func() bool {
							library.mu.Lock()
							defer library.mu.Unlock()
							return library.probes[testModel] == nil
						})
					})
					syncProfile()
				}
			}

			first := modelState(library.Refresh(context.Background()), testModel)
			hasResolvedSlots := func(row *wire.LocalModel) bool {
				return row != nil && row.State == "loaded" && row.ConcurrencyProbing == nil &&
					row.Endpoint != nil && row.Concurrency != nil && *row.Concurrency == tc.want
			}
			if tc.wantGeneration > 0 {
				if first == nil || first.State != "loading" || first.ConcurrencyProbing == nil || !*first.ConcurrencyProbing ||
					first.Endpoint != nil || first.Concurrency != nil {
					t.Fatalf("first refresh did not publish pending generation probe: %+v", first)
				}
				library.mu.Lock()
				polling := library.polling
				library.mu.Unlock()
				if polling {
					t.Fatal("generation probe overlay was treated as an adopted job")
				}
				waitFor(t, "loaded model with measured slots", func() bool {
					return hasResolvedSlots(modelState(record.last(), testModel))
				})
			} else if !hasResolvedSlots(first) {
				t.Fatalf("first refresh = %+v, want loaded with %d slots", first, tc.want)
			}
			library.Refresh(context.Background())
			if metadataCalls.Load() != tc.wantMetadata || generationCalls.Load() != tc.wantGeneration {
				t.Fatalf("metadata/generation calls = %d/%d, want %d/%d",
					metadataCalls.Load(), generationCalls.Load(), tc.wantMetadata, tc.wantGeneration)
			}
		})
	}
}

func TestLibraryInvalidatesPolyStrataSlotsOnDeploymentChange(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var slots atomic.Uint64
	slots.Store(2)
	const first = "http://127.0.0.1:18101"
	const second = "http://127.0.0.1:18102"
	fake := newFakeTool(t)
	record := &recorder{}
	library := newProbeTestLibrary(t, fake, t.TempDir(), record)
	library.progressInterval = time.Hour
	library.prober.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.Method != http.MethodGet || req.URL.Path != "/v1/status" {
			t.Errorf("unexpected %s %s", req.Method, req.URL)
		}
		calls.Add(1)
		body := fmt.Sprintf(`{"concurrency":{"serving":%d}}`, slots.Load())
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})

	verify := func(baseURL string, configured, serving uint64, wantCalls int32) {
		t.Helper()
		slots.Store(serving)
		fake.write("status.json", status(loadedModelWithConcurrency(baseURL, "polystrata", configured)))
		row := modelState(library.Refresh(context.Background()), testModel)
		if row == nil || row.State != "loaded" || row.Concurrency == nil || *row.Concurrency != serving {
			t.Fatalf("refresh = %+v, want loaded with %d serving slots", row, serving)
		}
		if got := calls.Load(); got != wantCalls {
			t.Fatalf("status calls = %d, want %d", got, wantCalls)
		}
	}
	verify(first, 2, 2, 1)
	verify(first, 2, 2, 1)
	verify(second, 2, 3, 2)
	verify(second, 4, 4, 3)

	fake.write("status.json", status(model(testModel, "idle")))
	library.Refresh(context.Background())
	verify(second, 4, 5, 4)
}

func TestLibraryDiscardsInvalidatedPolyStrataSlotLookup(t *testing.T) {
	t.Parallel()
	for _, invalidation := range []string{"caller cancellation", "deployment cancellation", "cancel all"} {
		t.Run(invalidation, func(t *testing.T) {
			t.Parallel()
			fake := newFakeTool(t)
			fake.write("status.json", status(loadedModelWithConcurrency("http://127.0.0.1:18101", "polystrata", 1)))
			library := newProbeTestLibrary(t, fake, t.TempDir(), &recorder{})
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var calls int
			library.prober.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.Method != http.MethodGet || req.URL.Path != "/v1/status" {
					t.Errorf("unexpected %s %s", req.Method, req.URL)
				}
				calls++
				slots := 3
				if calls == 1 {
					switch invalidation {
					case "caller cancellation":
						cancel()
					case "deployment cancellation":
						library.cancelProbe(testModel)
					case "cancel all":
						library.cancelAllProbes()
					}
					slots = 2
				}
				body := fmt.Sprintf(`{"concurrency":{"serving":%d}}`, slots)
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
			})

			first := modelState(library.Refresh(ctx), testModel)
			if first == nil || first.State != "loaded" || first.Concurrency == nil || *first.Concurrency != 1 {
				t.Fatalf("invalidated refresh = %+v, want the original loaded row", first)
			}
			next := modelState(library.Refresh(t.Context()), testModel)
			if next == nil || next.State != "loaded" || next.Concurrency == nil || *next.Concurrency != 3 || calls != 2 {
				t.Fatalf("next refresh = %+v after %d slot reads, want loaded with fresh serving slots", next, calls)
			}
		})
	}
}

func TestLibraryProbeLifecycleOverlayEnsureLoadedAndCacheReuse(t *testing.T) {
	t.Parallel()
	gate := make(chan struct{})
	var closeGate sync.Once
	releaseGate := func() { closeGate.Do(func() { close(gate) }) }
	probeEntered := make(chan struct{}, 1)
	var httpCalls atomic.Int32
	const secret = "live-slot-secret"

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/props" {
			http.NotFound(w, r)
			return
		}
		httpCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+secret {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/models":
			w.WriteHeader(http.StatusOK)
		case "/v1/chat/completions":
			select {
			case probeEntered <- struct{}{}:
			default:
			}
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
			time.Sleep(15 * time.Millisecond)
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	defer releaseGate()

	fake := newFakeTool(t)
	deployDir := filepath.Join(t.TempDir(), "deploy")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte(secret), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(fake.state, "library", "models"), 0o700); err != nil {
		t.Fatal(err)
	}
	deployJSON, _ := json.Marshal(map[string]any{
		"id": testModel,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": server.URL + "/v1", "model": "deployed-qwen"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	if err := os.WriteFile(filepath.Join(fake.state, "library", "models", sanitizeModelFilename(testModel)+".json"), deployJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	fake.write("status.json", status(loadedModelWithConcurrency(server.URL, "llamacpp", 4)))
	cacheDir := t.TempDir()
	record := &recorder{}
	library := newProbeTestLibrary(t, fake, cacheDir, record)
	library.progressInterval = time.Hour // keep reconcile out of the way

	// First read sees loaded(concurrency=4) and overlays concurrency_probing=true
	// while the one-time probe waits on gate.
	first := library.Refresh(context.Background())
	probingRow := modelState(first, testModel)
	if probingRow == nil || probingRow.State != "loading" ||
		probingRow.ConcurrencyProbing == nil || !*probingRow.ConcurrencyProbing ||
		probingRow.Endpoint != nil || probingRow.Concurrency != nil {
		t.Fatalf("first probing snapshot row = %+v", probingRow)
	}
	if record.changes() != 0 {
		t.Fatalf("runtimeChanged before probe completed = %d, want 0", record.changes())
	}
	library.mu.Lock()
	adopted := library.hasAdoptedJobLocked(first)
	library.mu.Unlock()
	if adopted {
		t.Fatal("expected probing model not to be treated as an adopted job")
	}

	// EnsureLoaded waits while concurrency probe is in flight.
	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- library.EnsureLoaded(context.Background(), testPiModel)
	}()

	<-probeEntered
	select {
	case err := <-ensureDone:
		t.Fatalf("EnsureLoaded returned %v while probing was still running", err)
	case <-time.After(60 * time.Millisecond):
	}

	releaseGate()
	if err := <-ensureDone; err != nil {
		t.Fatalf("EnsureLoaded returned %v", err)
	}

	waitFor(t, "loaded snapshot with detected concurrency", func() bool {
		m := modelState(record.last(), testModel)
		return m != nil && m.State == "loaded" && m.ConcurrencyProbing == nil && m.Concurrency != nil && *m.Concurrency == 2
	})
	waitFor(t, "runtimeChanged after probe published loaded model", func() bool {
		return record.changes() > 0
	})

	// A new Library sharing concurrency-probes.json uses cached result with 0 HTTP probes.
	callsBeforeRestart := httpCalls.Load()
	restartedRecord := &recorder{}
	restarted := newProbeTestLibrary(t, fake, cacheDir, restartedRecord)
	restarted.progressInterval = time.Hour
	cachedSnapshot := restarted.Refresh(context.Background())
	cachedRow := modelState(cachedSnapshot, testModel)
	if cachedRow == nil || cachedRow.State != "loaded" || cachedRow.ConcurrencyProbing != nil ||
		cachedRow.Concurrency == nil || *cachedRow.Concurrency != 2 {
		t.Fatalf("restarted cached row = %+v", cachedRow)
	}
	if httpCalls.Load() != callsBeforeRestart {
		t.Fatalf("expected 0 HTTP calls on cache hit, got %d new calls", httpCalls.Load()-callsBeforeRestart)
	}
}

func TestLibraryProbeSkipsLowOrUnsetConcurrencyAndCancelsOnUnload(t *testing.T) {
	t.Parallel()
	t.Run("configured <= 1 and nil skip HTTP probing", func(t *testing.T) {
		t.Parallel()
		var httpCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/props" {
				http.NotFound(w, r)
				return
			}
			httpCalls.Add(1)
			http.NotFound(w, r)
		}))
		defer server.Close()

		for _, tc := range []struct {
			name        string
			concurrency any
			slots       int
			want        *uint64
		}{
			{name: "configured 1", concurrency: 1, want: uint64Ptr(1)},
			{name: "unset concurrency", concurrency: nil, want: nil},
			{name: "one effective slot", concurrency: 4, slots: 1, want: uint64Ptr(1)},
			{name: "one effective slot with unset concurrency", concurrency: nil, slots: 1, want: uint64Ptr(1)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				fake := newFakeTool(t)
				loaded := loadedModelWithConcurrency(server.URL, "llamacpp", tc.concurrency)
				if tc.slots > 0 {
					loaded["effective_posture"] = map[string]any{
						"context_tokens": 16384, "slots": tc.slots, "kv_cache_quant": "q8_0",
					}
				}
				fake.write("status.json", status(loaded))
				record := &recorder{}
				library := newProbeTestLibrary(t, fake, t.TempDir(), record)
				library.progressInterval = time.Hour
				snap := library.Refresh(context.Background())
				row := modelState(snap, testModel)
				if row == nil || row.State != "loaded" || row.ConcurrencyProbing != nil {
					t.Fatalf("row = %+v", row)
				}
				if (row.Concurrency == nil) != (tc.want == nil) || (tc.want != nil && *row.Concurrency != *tc.want) {
					t.Fatalf("Concurrency = %v, want %v", row.Concurrency, tc.want)
				}
				if httpCalls.Load() != 0 {
					t.Fatalf("httpCalls = %d, want 0", httpCalls.Load())
				}
			})
		}
	})

	t.Run("unload cancels active concurrency probe", func(t *testing.T) {
		t.Parallel()
		probeCanceled := make(chan struct{})
		var cancelOnce sync.Once
		probeStarted := make(chan struct{}, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.WriteHeader(http.StatusOK)
				return
			}
			// Drain the JSON body so net/http enables background close detection on r.Context().
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case probeStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				cancelOnce.Do(func() { close(probeCanceled) })
			case <-time.After(5 * time.Second):
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()

		fake := newFakeTool(t)
		fake.write("status.json", status(loadedModelWithConcurrency(server.URL, "llamacpp", 2)))
		idleStatus, _ := json.Marshal(status(model(testModel, "idle")))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: idleStatus,
		})
		record := &recorder{}
		library := newProbeTestLibrary(t, fake, t.TempDir(), record)
		library.progressInterval = time.Hour

		snap := library.Refresh(context.Background())
		if row := modelState(snap, testModel); row == nil || row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("expected concurrency_probing=true, got %+v", row)
		}
		<-probeStarted

		refusal, answered := library.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, soon())
		if !answered || refusal != nil {
			t.Fatalf("unload answered=%t refusal=%+v", answered, refusal)
		}
		select {
		case <-probeCanceled:
		case <-time.After(2 * time.Second):
			t.Fatal("expected unload to cancel active concurrency probe")
		}
		waitFor(t, "idle snapshot after unload", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "idle" && row.ConcurrencyProbing == nil
		})
	})

	t.Run("reload with one effective slot cancels active concurrency probe", func(t *testing.T) {
		t.Parallel()
		probeCanceled := make(chan struct{})
		var cancelOnce sync.Once
		probeStarted := make(chan struct{}, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.WriteHeader(http.StatusOK)
				return
			}
			// Drain the JSON body so net/http enables background close detection on r.Context().
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case probeStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				cancelOnce.Do(func() { close(probeCanceled) })
			case <-time.After(5 * time.Second):
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()

		loadedWithSlots := func(slots int) map[string]any {
			loaded := loadedModelWithConcurrency(server.URL, "llamacpp", 4)
			loaded["effective_posture"] = map[string]any{
				"context_tokens": 16384, "slots": slots, "kv_cache_quant": "q8_0",
			}
			return loaded
		}
		fake := newFakeTool(t)
		fake.write("status.json", status(loadedWithSlots(4)))
		library := newProbeTestLibrary(t, fake, t.TempDir(), &recorder{})
		library.progressInterval = time.Hour

		snap := library.Refresh(context.Background())
		if row := modelState(snap, testModel); row == nil || row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("expected concurrency_probing=true, got %+v", row)
		}
		<-probeStarted

		fake.write("status.json", status(loadedWithSlots(1)))
		snap = library.Refresh(context.Background())
		row := modelState(snap, testModel)
		if row == nil || row.State != "loaded" || row.ConcurrencyProbing != nil ||
			row.Concurrency == nil || *row.Concurrency != 1 {
			t.Fatalf("one-slot row = %+v", row)
		}
		select {
		case <-probeCanceled:
		case <-time.After(2 * time.Second):
			t.Fatal("expected the one-slot reload to cancel the active concurrency probe")
		}
	})

	t.Run("ensureLoaded waits through post-load concurrency probe", func(t *testing.T) {
		t.Parallel()
		gate := make(chan struct{})
		var closeGate sync.Once
		releaseGate := func() { closeGate.Do(func() { close(gate) }) }
		probeEntered := make(chan struct{}, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.WriteHeader(http.StatusOK)
				return
			}
			select {
			case probeEntered <- struct{}{}:
			default:
			}
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
			time.Sleep(15 * time.Millisecond)
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
		}))
		defer server.Close()
		defer releaseGate()

		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "idle")))
		loadedStatus, _ := json.Marshal(status(loadedModelWithConcurrency(server.URL, "llamacpp", 2)))
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(testModel, "load", 0, 2)},
				{Line: resultLine(testModel)},
			},
			StatusAfter: loadedStatus,
		})
		record := &recorder{}
		library := newProbeTestLibrary(t, fake, t.TempDir(), record)

		done := make(chan error, 1)
		go func() {
			done <- library.EnsureLoaded(context.Background(), testPiModel)
		}()

		<-probeEntered
		waitFor(t, "probing snapshot after load finished", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loading" && row.ConcurrencyProbing != nil && *row.ConcurrencyProbing
		})
		select {
		case err := <-done:
			t.Fatalf("EnsureLoaded returned %v while probing was active", err)
		case <-time.After(50 * time.Millisecond):
		}

		releaseGate()
		if err := <-done; err != nil {
			t.Fatalf("EnsureLoaded returned %v", err)
		}
		waitFor(t, "loaded snapshot with detected concurrency", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.ConcurrencyProbing == nil && row.Concurrency != nil && *row.Concurrency == 2
		})
	})
}

func TestConcurrencyProbeCappedDeadlineBelowThresholdIsUnmeasured(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		fastCalls int32
	}{
		{name: "second parallel request hits capped deadline", fastCalls: 2},
		{name: "both parallel requests hit capped deadline", fastCalls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			clock := newTestClock(time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC))
			var completions atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/models":
					w.WriteHeader(http.StatusOK)
				case "/v1/chat/completions":
					_, _ = io.Copy(io.Discard, r.Body)
					n := completions.Add(1)
					if n == 1 {
						clock.Advance(80 * time.Millisecond)
						_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
						return
					}
					if n <= tc.fastCalls {
						_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
						return
					}
					select {
					case <-r.Context().Done():
					case <-time.After(time.Second):
						_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
					}
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			defer server.CloseClientConnections()

			prober := newConcurrencyProber("", "")
			prober.now = clock.Now
			prober.cfg.promptWords = 8
			prober.cfg.baselineTimeout = 110 * time.Millisecond
			prober.cfg.maxSlowdownRatio = 1.6
			prober.cfg.noiseAllowance = 5 * time.Millisecond
			prober.cfg.minOverheadMargin = 10 * time.Millisecond

			detected, measured := prober.probe(context.Background(), testModel, server.URL+"/v1", 4)
			if detected != 0 || measured {
				t.Fatalf("probe = (%d, %t), want (0, false)", detected, measured)
			}
		})
	}
}

func TestLibraryProbeTimeoutNotCachedAndRetriesOnReload(t *testing.T) {
	t.Parallel()
	var shouldTimeout atomic.Bool
	shouldTimeout.Store(true)
	var chatCalls atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.WriteHeader(http.StatusOK)
		case "/v1/chat/completions":
			_, _ = io.Copy(io.Discard, r.Body)
			chatCalls.Add(1)
			if shouldTimeout.Load() {
				select {
				case <-r.Context().Done():
				case <-time.After(2 * time.Second):
				}
				return
			}
			time.Sleep(15 * time.Millisecond)
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	defer server.CloseClientConnections()

	fake := newFakeTool(t)
	fake.write("status.json", status(loadedModelWithConcurrency(server.URL, "llamacpp", 4)))
	cacheDir := t.TempDir()
	record := &recorder{}
	library := newProbeTestLibrary(t, fake, cacheDir, record)
	library.progressInterval = time.Hour
	library.prober.cfg.baselineTimeout = 50 * time.Millisecond

	first := library.Refresh(context.Background())
	probingRow := modelState(first, testModel)
	if probingRow == nil || probingRow.State != "loading" || probingRow.ConcurrencyProbing == nil || !*probingRow.ConcurrencyProbing {
		t.Fatalf("first snapshot row = %+v, want concurrency_probing", probingRow)
	}

	if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
		t.Fatalf("EnsureLoaded after timeout returned %v", err)
	}
	waitFor(t, "loaded snapshot with nil concurrency after timeout", func() bool {
		m := modelState(record.last(), testModel)
		return m != nil && m.State == "loaded" && m.ConcurrencyProbing == nil && m.Concurrency == nil
	})
	cachePath := filepath.Join(cacheDir, concurrencyProbeFileName)
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("expected no probe cache file after transient timeout, stat err = %v", err)
	}

	callsAfterTimeout := chatCalls.Load()
	stillUnmeasured := library.Refresh(context.Background())
	if row := modelState(stillUnmeasured, testModel); row == nil || row.State != "loaded" || row.Concurrency != nil {
		t.Fatalf("repeat refresh row = %+v, want loaded with nil concurrency", row)
	}
	if chatCalls.Load() != callsAfterTimeout {
		t.Fatalf("repeat refresh triggered %d unexpected HTTP probe calls", chatCalls.Load()-callsAfterTimeout)
	}

	// Unload then reload once the server is healthy: probe runs again and caches 2.
	library.prober.cfg.baselineTimeout = 2 * time.Second
	shouldTimeout.Store(false)
	idleStatus, _ := json.Marshal(status(model(testModel, "idle")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: idleStatus,
	})
	if refusal, answered := library.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, soon()); !answered || refusal != nil {
		t.Fatalf("unload answered=%t refusal=%+v", answered, refusal)
	}

	loadedStatus, _ := json.Marshal(status(loadedModelWithConcurrency(server.URL, "llamacpp", 4)))
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: resultLine(testModel)},
		},
		StatusAfter: loadedStatus,
	})
	if refusal, answered := library.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon()); !answered || refusal != nil {
		t.Fatalf("load answered=%t refusal=%+v", answered, refusal)
	}

	waitFor(t, "loaded snapshot with measured concurrency 2 after reload", func() bool {
		m := modelState(record.last(), testModel)
		return m != nil && m.State == "loaded" && m.ConcurrencyProbing == nil && m.Concurrency != nil && *m.Concurrency == 2
	})
	if _, err := os.Stat(cachePath); err != nil {
		t.Fatalf("expected probe cache file after measured reload: %v", err)
	}
}

func TestLibraryCapsConcurrencyOnEightGiBDiscreteGPU(t *testing.T) {
	t.Parallel()
	newEightGiBServer := func(t *testing.T, calls *atomic.Int32) *httptest.Server {
		t.Helper()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/props" {
				http.NotFound(w, r)
				return
			}
			calls.Add(1)
			switch r.URL.Path {
			case "/v1/models":
				w.WriteHeader(http.StatusOK)
			case "/v1/chat/completions":
				_, _ = io.Copy(io.Discard, r.Body)
				time.Sleep(15 * time.Millisecond)
				_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(server.Close)
		return server
	}

	withGPUBytes := func(doc map[string]any, totalBytes uint64, includePool bool) map[string]any {
		host := doc["host"].(map[string]any)
		host["gpus"] = []any{
			map[string]any{"index": 0, "uuid": "GPU-1", "name": "RTX 5060", "total_bytes": totalBytes, "free_bytes": totalBytes - (1 << 30)},
		}
		if includePool {
			doc["pools"] = []any{
				map[string]any{"id": "gpu:0", "total_bytes": totalBytes, "used_bytes": 0, "holders": []any{}},
			}
		} else {
			doc["pools"] = []any{}
		}
		return doc
	}

	for _, tc := range []struct {
		name        string
		totalBytes  uint64
		state       string
		concurrency any
		includePool bool
		seedCache   bool
	}{
		{name: "exact 8 GiB loaded configured 2", totalBytes: 8 << 30, state: "loaded", concurrency: 2, includePool: true},
		{name: "real 8 GB WDDM card loaded configured 2", totalBytes: 8546942976, state: "loaded", concurrency: 2, includePool: true},
		{name: "overrides cached detected=2 on 8 GiB", totalBytes: 8 << 30, state: "loaded", concurrency: 2, includePool: true, seedCache: true},
		{name: "loaded nil concurrency on 8 GiB", totalBytes: 8 << 30, state: "loaded", concurrency: nil, includePool: true},
		{name: "idle configured 2 capped on 8 GiB", totalBytes: 8 << 30, state: "idle", concurrency: 2, includePool: true},
		{name: "falls back to Host.Gpus when pool omitted", totalBytes: 8 << 30, state: "loaded", concurrency: 2, includePool: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var httpCalls atomic.Int32
			server := newEightGiBServer(t, &httpCalls)
			fake := newFakeTool(t)

			var m map[string]any
			if tc.state == "loaded" {
				m = loadedModelWithConcurrency(server.URL, "llama.cpp", tc.concurrency)
			} else {
				m = model(testModel, "idle")
				m["engine"] = "llama.cpp"
				if tc.concurrency != nil {
					m["concurrency"] = tc.concurrency
				}
			}
			fake.write("status.json", withGPUBytes(status(m), tc.totalBytes, tc.includePool))

			cacheDir := t.TempDir()
			if tc.seedCache {
				fp := probeFingerprintFor("0.9.0", wire.LocalModel{
					ID:            testModel,
					Engine:        "llama.cpp",
					EngineLabel:   "llama.cpp b11370",
					Pool:          "gpu:0",
					ContextTokens: 32768,
					Concurrency:   uint64Ptr(2),
				})
				newProbeCache(cacheDir).put(fp, 2, time.Unix(1700000000, 0).UTC())
			}

			record := &recorder{}
			library := newProbeTestLibrary(t, fake, cacheDir, record)
			library.progressInterval = time.Hour

			snap := library.Refresh(context.Background())
			row := modelState(snap, testModel)
			if row == nil || row.State != tc.state || row.ConcurrencyProbing != nil {
				t.Fatalf("row = %+v, want state=%s and nil concurrency_probing", row, tc.state)
			}
			if row.Concurrency == nil || *row.Concurrency != 1 {
				t.Fatalf("Concurrency = %v, want 1", row.Concurrency)
			}
			if httpCalls.Load() != 0 {
				t.Fatalf("httpCalls = %d, want 0", httpCalls.Load())
			}
			if !tc.seedCache {
				if _, err := os.Stat(filepath.Join(cacheDir, concurrencyProbeFileName)); !os.IsNotExist(err) {
					t.Fatalf("expected no probe cache file on <=8 GiB GPU, stat err = %v", err)
				}
			}
		})
	}

	t.Run("zero pool TotalBytes falls back to Host.Gpus", func(t *testing.T) {
		t.Parallel()
		snap := wire.LocalModelsSnapshot{
			Available: true,
			Host: &wire.LocalModelHost{
				Gpus: []wire.LocalModelGpu{{Index: 0, Name: "RTX 5060", TotalBytes: 8 << 30}},
			},
			Pools: []wire.LocalModelPool{{ID: "gpu:0", Kind: "gpu", GpuIndex: uint64Ptr(0), TotalBytes: 0}},
			Models: []wire.LocalModel{
				{ID: testModel, Fit: "gpu", Pool: "gpu:0", State: "loaded", Concurrency: uint64Ptr(2)},
			},
		}
		(&Library{}).reconcileProbes(t.Context(), &snap)
		if snap.Models[0].Concurrency == nil || *snap.Models[0].Concurrency != 1 {
			t.Fatalf("Concurrency = %v, want 1", snap.Models[0].Concurrency)
		}
	})

	t.Run("12 GiB discrete GPU is not capped and probes normally", func(t *testing.T) {
		t.Parallel()
		var httpCalls atomic.Int32
		server := newEightGiBServer(t, &httpCalls)
		fake := newFakeTool(t)
		m := loadedModelWithConcurrency(server.URL, "polystrata", 2)
		fake.write("status.json", withGPUBytes(status(m), 12<<30, true))

		record := &recorder{}
		library := newProbeTestLibrary(t, fake, t.TempDir(), record)
		library.progressInterval = time.Hour

		first := library.Refresh(context.Background())
		if row := modelState(first, testModel); row == nil || row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("expected probing on 12 GiB GPU, got %+v", row)
		}
		waitFor(t, "12 GiB GPU probe finishes at 2", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.Concurrency != nil && *row.Concurrency == 2
		})
		if httpCalls.Load() == 0 {
			t.Fatal("expected HTTP probe calls on 12 GiB GPU")
		}
	})

	t.Run("multi-GPU caps only 8 GiB pool and probes 24 GiB pool", func(t *testing.T) {
		t.Parallel()
		var httpCalls atomic.Int32
		server := newEightGiBServer(t, &httpCalls)
		fake := newFakeTool(t)

		smallModel := loadedModelWithConcurrency(server.URL, "polystrata", 2)
		smallModel["id"] = "small-gpu-model:Q4_K_M"
		smallModel["pool"] = "gpu:0"

		largeModel := loadedModelWithConcurrency(server.URL, "polystrata", 2)
		largeModel["id"] = "large-gpu-model:Q4_K_M"
		largeModel["pool"] = "gpu:1"

		doc := status(smallModel, largeModel)
		doc["host"].(map[string]any)["gpus"] = []any{
			map[string]any{"index": 0, "uuid": "GPU-0", "name": "RTX 5060", "total_bytes": 8 << 30, "free_bytes": 7 << 30},
			map[string]any{"index": 1, "uuid": "GPU-1", "name": "RTX 4090", "total_bytes": 24 << 30, "free_bytes": 20 << 30},
		}
		doc["pools"] = []any{
			map[string]any{"id": "gpu:0", "total_bytes": 8 << 30, "used_bytes": 0, "holders": []any{}},
			map[string]any{"id": "gpu:1", "total_bytes": 24 << 30, "used_bytes": 0, "holders": []any{}},
		}
		fake.write("status.json", doc)

		record := &recorder{}
		library := newProbeTestLibrary(t, fake, t.TempDir(), record)
		library.progressInterval = time.Hour

		library.Refresh(context.Background())
		waitFor(t, "multi-GPU probes complete cleanly", func() bool {
			snap := record.last()
			small := modelState(snap, "small-gpu-model:Q4_K_M")
			large := modelState(snap, "large-gpu-model:Q4_K_M")
			return small != nil && small.State == "loaded" && small.Concurrency != nil && *small.Concurrency == 1 &&
				large != nil && large.State == "loaded" && large.Concurrency != nil && *large.Concurrency == 2
		})
	})

	t.Run("unified 8 GiB pool is not capped", func(t *testing.T) {
		t.Parallel()
		var httpCalls atomic.Int32
		server := newEightGiBServer(t, &httpCalls)
		fake := newFakeTool(t)

		m := loadedModelWithConcurrency(server.URL, "polystrata", 2)
		m["fit"] = "unified"
		m["pool"] = "unified"
		doc := status(m)
		doc["host"].(map[string]any)["gpus"] = []any{}
		doc["pools"] = []any{
			map[string]any{"id": "unified", "total_bytes": 8 << 30, "used_bytes": 0, "holders": []any{}},
		}
		fake.write("status.json", doc)

		record := &recorder{}
		library := newProbeTestLibrary(t, fake, t.TempDir(), record)
		library.progressInterval = time.Hour

		first := library.Refresh(context.Background())
		if row := modelState(first, testModel); row == nil || row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("expected probing on unified pool, got %+v", row)
		}
		waitFor(t, "unified pool probe finishes at 2", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.Concurrency != nil && *row.Concurrency == 2
		})
		if httpCalls.Load() == 0 {
			t.Fatal("expected HTTP probe calls on unified pool")
		}
	})
}

func TestProbeFingerprintTracksEffectivePosture(t *testing.T) {
	t.Parallel()
	idle := wire.LocalModel{
		ID:            testModel,
		Engine:        "llamacpp",
		EngineLabel:   "llama.cpp",
		Pool:          "gpu",
		State:         "idle",
		ContextTokens: 131072,
		EffectivePosture: &wire.LocalModelPosture{
			ContextTokens: 16384,
			Slots:         2,
			KvCacheQuant:  "q8_0",
		},
	}
	idleFP := probeFingerprintFor("1.0.0", idle)
	if idleFP.ContextTokens != 131072 || idleFP.EffectiveSlots != 0 || idleFP.KvCacheQuant != "" {
		t.Fatalf("idle fingerprint leaked effective posture: %+v", idleFP)
	}

	loadedBase := idle
	loadedBase.State = "loaded"
	baseFP := probeFingerprintFor("1.0.0", loadedBase)
	if baseFP.ContextTokens != 16384 || baseFP.EffectiveSlots != 2 || baseFP.KvCacheQuant != "q8_0" {
		t.Fatalf("loaded base fingerprint = %+v", baseFP)
	}

	loadedLargerWindow := loadedBase
	loadedLargerWindow.EffectivePosture = &wire.LocalModelPosture{
		ContextTokens: 32768,
		Slots:         2,
		KvCacheQuant:  "q8_0",
	}
	if fp := probeFingerprintFor("1.0.0", loadedLargerWindow); fp == baseFP {
		t.Fatalf("expected different fingerprint when effective context_tokens changed")
	}

	loadedMoreSlots := loadedBase
	loadedMoreSlots.EffectivePosture = &wire.LocalModelPosture{
		ContextTokens: 16384,
		Slots:         4,
		KvCacheQuant:  "q8_0",
	}
	if fp := probeFingerprintFor("1.0.0", loadedMoreSlots); fp == baseFP {
		t.Fatalf("expected different fingerprint when effective slots changed")
	}

	loadedDiffQuant := loadedBase
	loadedDiffQuant.EffectivePosture = &wire.LocalModelPosture{
		ContextTokens: 16384,
		Slots:         2,
		KvCacheQuant:  "q4_0",
	}
	if fp := probeFingerprintFor("1.0.0", loadedDiffQuant); fp == baseFP {
		t.Fatalf("expected different fingerprint when kv_cache_quant changed")
	}
}

func TestLibraryEffectivePostureSlotsBoundsConcurrency(t *testing.T) {
	t.Parallel()
	t.Run("bounds loaded concurrency without prober", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			state       string
			pool        string
			gpuBytes    uint64
			concurrency *uint64
			posture     *wire.LocalModelPosture
			want        *uint64
		}{
			{
				name:        "loaded clamps configured concurrency above slots",
				state:       "loaded",
				concurrency: uint64Ptr(4),
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 2, KvCacheQuant: "q8_0"},
				want:        uint64Ptr(2),
			},
			{
				name:        "loaded keeps configured concurrency below slots",
				state:       "loaded",
				concurrency: uint64Ptr(2),
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 4, KvCacheQuant: "q8_0"},
				want:        uint64Ptr(2),
			},
			{
				name:        "loaded preserves nil concurrency with multiple slots",
				state:       "loaded",
				concurrency: nil,
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 4, KvCacheQuant: "q8_0"},
				want:        nil,
			},
			{
				name:        "loaded with one slot caps configured concurrency to 1",
				state:       "loaded",
				concurrency: uint64Ptr(4),
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 1, KvCacheQuant: "q8_0"},
				want:        uint64Ptr(1),
			},
			{
				name:        "loaded with one slot reports 1 when concurrency is nil",
				state:       "loaded",
				concurrency: nil,
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 1, KvCacheQuant: "q8_0"},
				want:        uint64Ptr(1),
			},
			{
				name:        "loaded ignores zero slots in unsanitized posture",
				state:       "loaded",
				concurrency: uint64Ptr(4),
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 0},
				want:        uint64Ptr(4),
			},
			{
				name:        "idle ignores unsanitized posture",
				state:       "idle",
				concurrency: uint64Ptr(4),
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 1},
				want:        uint64Ptr(4),
			},
			{
				name:        "8 GiB discrete GPU cap wins over multi-slot posture",
				state:       "loaded",
				pool:        "gpu:0",
				gpuBytes:    8 << 30,
				concurrency: uint64Ptr(4),
				posture:     &wire.LocalModelPosture{ContextTokens: 16384, Slots: 4, KvCacheQuant: "q8_0"},
				want:        uint64Ptr(1),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				pool := tc.pool
				if pool == "" {
					pool = "gpu:0"
				}
				gpuBytes := tc.gpuBytes
				if gpuBytes == 0 {
					gpuBytes = 24 << 30
				}
				snap := wire.LocalModelsSnapshot{
					Available: true,
					Pools: []wire.LocalModelPool{
						{ID: pool, Kind: "gpu", GpuIndex: uint64Ptr(0), TotalBytes: gpuBytes},
					},
					Models: []wire.LocalModel{
						{
							ID:               testModel,
							Fit:              "gpu",
							Pool:             pool,
							State:            tc.state,
							Concurrency:      tc.concurrency,
							EffectivePosture: tc.posture,
						},
					},
				}
				(&Library{}).reconcileProbes(t.Context(), &snap)
				got := snap.Models[0]
				if got.State != tc.state || got.ConcurrencyProbing != nil {
					t.Fatalf("model = %+v, want state=%s and nil concurrency_probing", got, tc.state)
				}
				if (got.Concurrency == nil) != (tc.want == nil) || (tc.want != nil && *got.Concurrency != *tc.want) {
					t.Fatalf("Concurrency = %v, want %v", got.Concurrency, tc.want)
				}
			})
		}
	})

	newFastProbeServer := func(t *testing.T, calls *atomic.Int32) *httptest.Server {
		t.Helper()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/props" {
				http.NotFound(w, r)
				return
			}
			calls.Add(1)
			switch r.URL.Path {
			case "/v1/models":
				w.WriteHeader(http.StatusOK)
			case "/v1/chat/completions":
				_, _ = io.Copy(io.Discard, r.Body)
				time.Sleep(15 * time.Millisecond)
				_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(server.Close)
		return server
	}

	loadedWith := func(baseURL string, concurrency any, slots int) map[string]any {
		loaded := loadedModelWithConcurrency(baseURL, "llama.cpp", concurrency)
		loaded["effective_posture"] = map[string]any{
			"context_tokens": 16384, "slots": slots, "kv_cache_quant": "q8_0",
		}
		return loaded
	}

	t.Run("clamps before probing and reuses cache when configured matches slots", func(t *testing.T) {
		t.Parallel()
		var httpCalls atomic.Int32
		server := newFastProbeServer(t, &httpCalls)

		fake := newFakeTool(t)
		fake.write("status.json", status(loadedWith(server.URL, 4, 2)))
		cacheDir := t.TempDir()
		record := &recorder{}
		library := newProbeTestLibrary(t, fake, cacheDir, record)
		library.progressInterval = time.Hour

		first := library.Refresh(context.Background())
		if row := modelState(first, testModel); row == nil || row.State != "loading" ||
			row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("first snapshot row = %+v, want concurrency_probing", row)
		}
		waitFor(t, "clamped probe finishes with detected=2", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.ConcurrencyProbing == nil &&
				row.Concurrency != nil && *row.Concurrency == 2
		})

		expectedFP := probeFingerprintFor("0.9.0", wire.LocalModel{
			ID:            testModel,
			Engine:        "llama.cpp",
			EngineLabel:   "llama.cpp b11370",
			Pool:          "gpu:0",
			ContextTokens: 32768,
			State:         "loaded",
			Concurrency:   uint64Ptr(2),
			EffectivePosture: &wire.LocalModelPosture{
				ContextTokens: 16384,
				Slots:         2,
				KvCacheQuant:  "q8_0",
			},
		})
		if expectedFP.ConfiguredConcurrency != 2 || expectedFP.EffectiveSlots != 2 {
			t.Fatalf("expectedFP = %+v, want ConfiguredConcurrency=2 EffectiveSlots=2", expectedFP)
		}
		if detected, ok := newProbeCache(cacheDir).get(expectedFP); !ok || detected != 2 {
			t.Fatalf("cache.get(clamped fp) = (%d, %t), want (2, true)", detected, ok)
		}

		callsAfterProbe := httpCalls.Load()
		if callsAfterProbe == 0 {
			t.Fatal("expected HTTP probe calls for initial clamped load")
		}

		// A later report with concurrency already equal to slots hits the same
		// cache entry with zero additional HTTP calls.
		fake.write("status.json", status(loadedWith(server.URL, 2, 2)))
		cachedSnap := library.Refresh(context.Background())
		row := modelState(cachedSnap, testModel)
		if row == nil || row.State != "loaded" || row.ConcurrencyProbing != nil ||
			row.Concurrency == nil || *row.Concurrency != 2 {
			t.Fatalf("cached row = %+v, want loaded with concurrency=2", row)
		}
		if httpCalls.Load() != callsAfterProbe {
			t.Fatalf("expected 0 HTTP calls on clamped cache hit, got %d", httpCalls.Load()-callsAfterProbe)
		}
	})

	t.Run("preserves multi-slot cache across single-slot degraded reload", func(t *testing.T) {
		t.Parallel()
		var httpCalls atomic.Int32
		server := newFastProbeServer(t, &httpCalls)

		fake := newFakeTool(t)
		fake.write("status.json", status(loadedWith(server.URL, 4, 4)))
		cacheDir := t.TempDir()
		record := &recorder{}
		library := newProbeTestLibrary(t, fake, cacheDir, record)
		library.progressInterval = time.Hour

		library.Refresh(context.Background())
		waitFor(t, "initial 4-slot probe finishes with detected=2", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.ConcurrencyProbing == nil &&
				row.Concurrency != nil && *row.Concurrency == 2
		})
		callsAfterInitial := httpCalls.Load()
		if callsAfterInitial == 0 {
			t.Fatal("expected HTTP probe calls for initial 4-slot load")
		}

		fake.write("status.json", status(loadedWith(server.URL, 4, 1)))
		degradedSnap := library.Refresh(context.Background())
		degradedRow := modelState(degradedSnap, testModel)
		if degradedRow == nil || degradedRow.State != "loaded" || degradedRow.ConcurrencyProbing != nil ||
			degradedRow.Concurrency == nil || *degradedRow.Concurrency != 1 {
			t.Fatalf("degraded single-slot row = %+v, want loaded with concurrency=1", degradedRow)
		}
		if httpCalls.Load() != callsAfterInitial {
			t.Fatalf("expected 0 HTTP calls on single-slot reload, got %d", httpCalls.Load()-callsAfterInitial)
		}

		fake.write("status.json", status(loadedWith(server.URL, 4, 4)))
		restoredSnap := library.Refresh(context.Background())
		restoredRow := modelState(restoredSnap, testModel)
		if restoredRow == nil || restoredRow.State != "loaded" || restoredRow.ConcurrencyProbing != nil ||
			restoredRow.Concurrency == nil || *restoredRow.Concurrency != 2 {
			t.Fatalf("restored 4-slot row = %+v, want loaded with cached concurrency=2", restoredRow)
		}
		if httpCalls.Load() != callsAfterInitial {
			t.Fatalf("expected 0 HTTP calls after restoring 4-slot load, got %d", httpCalls.Load()-callsAfterInitial)
		}
	})

	t.Run("clamped probe failure stays unmeasured idempotently without reprobing", func(t *testing.T) {
		t.Parallel()
		var chatCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/props" {
				http.NotFound(w, r)
				return
			}
			if r.URL.Path == "/v1/models" {
				w.WriteHeader(http.StatusOK)
				return
			}
			chatCalls.Add(1)
			http.Error(w, "boom", http.StatusInternalServerError)
		}))
		defer server.Close()

		fake := newFakeTool(t)
		fake.write("status.json", status(loadedWith(server.URL, 4, 2)))
		record := &recorder{}
		library := newProbeTestLibrary(t, fake, t.TempDir(), record)
		library.progressInterval = time.Hour

		library.Refresh(context.Background())
		waitFor(t, "failed clamped probe settles as loaded with nil concurrency", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.ConcurrencyProbing == nil && row.Concurrency == nil
		})
		callsAfterFailure := chatCalls.Load()
		if callsAfterFailure == 0 {
			t.Fatal("expected failed probe to issue at least one chat completions call")
		}

		repeat := library.Refresh(context.Background())
		row := modelState(repeat, testModel)
		if row == nil || row.State != "loaded" || row.ConcurrencyProbing != nil || row.Concurrency != nil {
			t.Fatalf("repeat refresh row = %+v, want loaded with nil concurrency", row)
		}
		if chatCalls.Load() != callsAfterFailure {
			t.Fatalf("repeat refresh triggered %d unexpected HTTP calls", chatCalls.Load()-callsAfterFailure)
		}
	})

	t.Run("reload reducing multi-slot count cancels active probe and probes new bound", func(t *testing.T) {
		t.Parallel()
		firstStarted := make(chan struct{}, 1)
		firstCanceled := make(chan struct{})
		var cancelOnce sync.Once
		var blockFirst atomic.Bool
		blockFirst.Store(true)

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.WriteHeader(http.StatusOK)
				return
			}
			_, _ = io.Copy(io.Discard, r.Body)
			if blockFirst.Load() {
				select {
				case firstStarted <- struct{}{}:
				default:
				}
				select {
				case <-r.Context().Done():
					cancelOnce.Do(func() { close(firstCanceled) })
				case <-time.After(5 * time.Second):
				}
				return
			}
			time.Sleep(15 * time.Millisecond)
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
		}))
		defer server.Close()
		defer server.CloseClientConnections()

		fake := newFakeTool(t)
		fake.write("status.json", status(loadedWith(server.URL, 4, 4)))
		cacheDir := t.TempDir()
		record := &recorder{}
		library := newProbeTestLibrary(t, fake, cacheDir, record)
		library.progressInterval = time.Hour

		first := library.Refresh(context.Background())
		if row := modelState(first, testModel); row == nil || row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("first snapshot row = %+v, want concurrency_probing", row)
		}
		<-firstStarted

		blockFirst.Store(false)
		fake.write("status.json", status(loadedWith(server.URL, 4, 2)))
		second := library.Refresh(context.Background())
		if row := modelState(second, testModel); row == nil || row.ConcurrencyProbing == nil || !*row.ConcurrencyProbing {
			t.Fatalf("second snapshot row = %+v, want concurrency_probing for reduced slots", row)
		}
		select {
		case <-firstCanceled:
		case <-time.After(2 * time.Second):
			t.Fatal("expected reducing effective slots from 4 to 2 to cancel the 4-slot probe")
		}
		waitFor(t, "2-slot probe finishes cleanly", func() bool {
			row := modelState(record.last(), testModel)
			return row != nil && row.State == "loaded" && row.ConcurrencyProbing == nil &&
				row.Concurrency != nil && *row.Concurrency == 2
		})

		expectedFP := probeFingerprintFor("0.9.0", wire.LocalModel{
			ID:            testModel,
			Engine:        "llama.cpp",
			EngineLabel:   "llama.cpp b11370",
			Pool:          "gpu:0",
			ContextTokens: 32768,
			State:         "loaded",
			Concurrency:   uint64Ptr(2),
			EffectivePosture: &wire.LocalModelPosture{
				ContextTokens: 16384,
				Slots:         2,
				KvCacheQuant:  "q8_0",
			},
		})
		if detected, ok := newProbeCache(cacheDir).get(expectedFP); !ok || detected != 2 {
			t.Fatalf("cache.get(2-slot fp) = (%d, %t), want (2, true)", detected, ok)
		}
	})
}

func TestConcurrencyProbeMacOSUnifiedDualEngine(t *testing.T) {
	t.Parallel()
	// Distinct engines on macOS unified memory produce distinct probe cache fingerprints.
	llamaModel := wire.LocalModel{
		ID:            "inkling-2-mini:UD-Q4_K_M",
		Engine:        "llama.cpp",
		EngineLabel:   "llama.cpp b12588 · Metal",
		Pool:          "unified",
		State:         "loaded",
		ContextTokens: 204800,
	}
	polyModel := wire.LocalModel{
		ID:            "inkling-2-mini-q4-poly:UD-Q4_K_XL",
		Engine:        "polystrata",
		EngineLabel:   "PolyStrata 0.2.20-poly.9 · Metal",
		Pool:          "unified",
		State:         "loaded",
		ContextTokens: 204800,
	}
	if probeFingerprintFor("0.1.0.dev104", llamaModel) == probeFingerprintFor("0.1.0.dev104", polyModel) {
		t.Fatal("expected llama.cpp and polystrata on unified pool to have distinct probe fingerprints")
	}

	// A single-slot PolyStrata deployment stays usable when slot metadata is unavailable.
	fake := newFakeTool(t)
	mPoly := model("inkling-2-mini-q4-poly:UD-Q4_K_XL", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["engine_label"] = "PolyStrata 0.2.20-poly.9 · Metal"
	mPoly["fit"] = "unified"
	mPoly["pool"] = "unified"
	mPoly["concurrency"] = 1
	mPoly["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18101/v1", "gateway_model": "Inkling-2-Mini"}

	doc := status(mPoly)
	doc["host"].(map[string]any)["platform"] = "darwin"
	doc["host"].(map[string]any)["arch"] = "arm64"
	doc["host"].(map[string]any)["gpus"] = []any{}
	doc["pools"] = []any{
		map[string]any{"id": "unified", "kind": "unified", "total_bytes": 50 << 30, "used_bytes": 26 << 30, "holders": []any{}},
	}
	fake.write("status.json", doc)

	record := &recorder{}
	library := newProbeTestLibrary(t, fake, t.TempDir(), record)
	library.progressInterval = time.Hour
	var paths []string
	library.prober.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.Method != http.MethodGet {
			t.Errorf("unexpected %s %s", req.Method, req.URL)
		}
		paths = append(paths, req.URL.Path)
		return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
	})

	row := modelState(library.Refresh(t.Context()), polyModel.ID)
	if row == nil || row.State != "loaded" || row.Endpoint == nil ||
		row.Concurrency == nil || *row.Concurrency != 1 || row.ConcurrencyProbing != nil {
		t.Fatalf("first refresh = %+v, want a loaded single-slot model", row)
	}
	if want := []string{"/v1/status", "/props"}; !slices.Equal(paths, want) {
		t.Fatalf("request paths = %v, want %v", paths, want)
	}
}
