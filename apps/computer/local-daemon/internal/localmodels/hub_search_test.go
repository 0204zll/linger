package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const hubTokenSecret = "hf_supersecrettokenvalue"
const modelScopeTokenSecret = "ms_supersecrettokenvalue"

func TestSearchCustomHubAggregatesConcurrentlyAndSurvivesPartialOutage(t *testing.T) {
	started := make(chan string, 2)
	release := make(chan struct{})
	hf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/models") {
			t.Errorf("huggingface path %s", r.URL.Path)
		}
		if got := r.URL.Query().Get("limit"); got != "20" {
			t.Errorf("limit = %s", got)
		}
		select {
		case <-release:
		default:
			started <- "huggingface"
			<-release
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"Qwen/Qwen2.5-7B-Instruct-GGUF","downloads":5000,"likes":200,"tags":["gguf","license:apache-2.0"],"gated":false,"lastModified":"2026-01-02T03:04:05Z","library_name":"gguf"},
			{"id":"Qwen/Qwen2.5-7B-Instruct-GGUF","downloads":1,"likes":1,"tags":["gguf"],"library_name":"gguf"},
			{"id":"mlx-community/Qwen2.5-7B-Instruct-4bit","downloads":20,"likes":2,"tags":["mlx"],"library_name":"mlx"},
			{"id":"org/Raw-Safetensors","downloads":9,"likes":1,"tags":["safetensors"],"library_name":"transformers"}
		]`))
	}))
	t.Cleanup(hf.Close)
	ms := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/api/v1/dolphin/models" || r.URL.RawQuery != "" {
			t.Errorf("modelscope request %s %s?%s", r.Method, r.URL.Path, r.URL.RawQuery)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("modelscope body: %v", err)
		} else if body["PageSize"] == nil || body["Name"] == nil {
			t.Errorf("modelscope body missing fields: %+v", body)
		}
		select {
		case <-release:
		default:
			started <- "modelscope"
			<-release
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"Data":{"Models":[{"Path":"qwen","Name":"Qwen2.5-7B-Instruct-GGUF","Downloads":1000,"Stars":50,"Tags":["gguf"],"License":"apache-2.0","LastUpdatedTime":1700000000}]}}`))
	}))
	t.Cleanup(ms.Close)

	var (
		response CustomHubSearchResponse
		err      error
		done     = make(chan struct{})
	)
	go func() {
		response, err = SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub:                "all",
			Query:              "qwen",
			Format:             "all",
			Platform:           "linux",
			Arch:               "amd64",
			HuggingFaceAPIBase: hf.URL,
			ModelScopeAPIBase:  ms.URL,
		})
		close(done)
	}()
	timeout := time.After(2 * time.Second)
	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-timeout:
			t.Fatal("hub searches did not start concurrently")
		}
	}
	close(release)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("search did not finish")
	}
	if err != nil {
		t.Fatal(err)
	}
	if !response.OK || len(response.Warnings) != 0 {
		t.Fatalf("expected clean aggregation, got %+v", response.Warnings)
	}
	if len(response.Results) != 4 {
		t.Fatalf("expected deduped results, got %+v", response.Results)
	}
	if response.Results[0].RepoID != "Qwen/Qwen2.5-7B-Instruct-GGUF" || response.Results[0].Downloads != 5000 || response.Results[0].Hub != "huggingface" {
		t.Fatalf("ranking mismatch: %+v", response.Results[0])
	}
	if response.Results[0].License != "apache-2.0" || !response.Results[0].Compatible || response.Results[0].Format != "gguf" {
		t.Fatalf("gguf tagging mismatch: %+v", response.Results[0])
	}
	foundMLX := false
	foundSafe := false
	for _, result := range response.Results {
		if result.Format == "mlx" {
			foundMLX = true
			if result.Compatible || result.IncompatibilityCode != "mlx_unsupported" {
				t.Fatalf("linux mlx should be incompatible: %+v", result)
			}
		}
		if result.Format == "safetensors" {
			foundSafe = true
			if result.Compatible || result.IncompatibilityCode != "raw_safetensors" {
				t.Fatalf("safetensors tagging mismatch: %+v", result)
			}
		}
		if result.Hub == "modelscope" && result.UpdatedAt != time.Unix(1700000000, 0).UTC().Format(time.RFC3339) {
			t.Fatalf("modelscope timestamp = %s", result.UpdatedAt)
		}
	}
	if !foundMLX || !foundSafe {
		t.Fatal("missing format samples")
	}

	compatible, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "all", Query: "qwen", Format: "compatible", Platform: "linux",
		HuggingFaceAPIBase: hf.URL, ModelScopeAPIBase: ms.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range compatible.Results {
		if !result.Compatible || result.Format != "gguf" {
			t.Fatalf("compatible filter kept %+v", result)
		}
	}
	darwin, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "auto", Platform: "darwin", Arch: "arm64",
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	sawGGUF, sawMLX := false, false
	for _, result := range darwin.Results {
		if result.Format == "gguf" && result.Compatible {
			sawGGUF = true
		}
		if result.Format == "mlx" && result.Compatible {
			sawMLX = true
		}
		if result.Format == "safetensors" {
			t.Fatal("auto filter kept safetensors")
		}
	}
	if !sawGGUF || !sawMLX {
		t.Fatalf("darwin auto tagging missing formats: %+v", darwin.Results)
	}
}

func TestSearchCustomHubPartialOutageWarning(t *testing.T) {
	hf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`[{"id":"org/Model-GGUF","downloads":4,"likes":1,"tags":["gguf"]}]`))
	}))
	t.Cleanup(hf.Close)
	ms := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte("upstream failed " + r.Header.Get("Authorization")))
	}))
	t.Cleanup(ms.Close)
	response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "all", Query: "qwen", Format: "gguf", Platform: "linux",
		HuggingFaceToken: hubTokenSecret, ModelScopeToken: modelScopeTokenSecret,
		HuggingFaceAPIBase: hf.URL, ModelScopeAPIBase: ms.URL,
	})
	if err != nil {
		t.Fatalf("partial outage returned error: %v", err)
	}
	if len(response.Results) != 1 || response.Results[0].Hub != "huggingface" {
		t.Fatalf("expected surviving huggingface result, got %+v", response.Results)
	}
	if len(response.Warnings) != 1 || response.Warnings[0].Hub != "modelscope" || response.Warnings[0].Code != "HUB_UNREACHABLE" {
		t.Fatalf("unexpected warnings: %+v", response.Warnings)
	}
	if strings.Contains(response.Warnings[0].Detail, modelScopeTokenSecret) || strings.Contains(response.Warnings[0].Detail, hubTokenSecret) {
		t.Fatalf("warning retained token: %s", response.Warnings[0].Detail)
	}
}

func TestSearchCustomHubChinaMirrorFallback(t *testing.T) {
	var mu sync.Mutex
	var hosts []string
	response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf", Region: "cn",
		HuggingFaceToken: hubTokenSecret,
		roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			mu.Lock()
			hosts = append(hosts, r.URL.Hostname())
			mu.Unlock()
			if isHFMirrorHost(r.URL.Hostname()) {
				if r.Header.Get("Authorization") != "" {
					t.Errorf("token forwarded to hf-mirror")
				}
				return &http.Response{
					StatusCode: http.StatusBadGateway,
					Body:       io.NopCloser(strings.NewReader("mirror down")),
					Header:     make(http.Header),
					Request:    r,
				}, nil
			}
			if r.Header.Get("Authorization") != "Bearer "+hubTokenSecret {
				t.Errorf("official host auth = %q", r.Header.Get("Authorization"))
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`[{"id":"org/Model-GGUF","downloads":2,"likes":1,"tags":["gguf"]}]`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hosts) < 2 || hosts[0] != "hf-mirror.com" || hosts[1] != "huggingface.co" {
		t.Fatalf("endpoint order = %v", hosts)
	}
	if len(response.Results) != 1 {
		t.Fatalf("expected fallback result, got %+v", response.Results)
	}
	if len(response.Warnings) != 1 || response.Warnings[0].Code != "HUB_FALLBACK" || !strings.Contains(response.Warnings[0].Detail, "hf-mirror.com") {
		t.Fatalf("expected mirror fallback warning, got %+v", response.Warnings)
	}
}

func TestSearchCustomHubStripsAuthorizationOnCrossOriginRedirect(t *testing.T) {
	for _, status := range []int{http.StatusMovedPermanently, http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var landed atomicAuth
			next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				landed.set(r.Header.Get("Authorization"))
				_, _ = w.Write([]byte(`[{"id":"org/Model-GGUF","downloads":1,"likes":1,"tags":["gguf"]}]`))
			}))
			t.Cleanup(next.Close)
			origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer "+hubTokenSecret {
					t.Errorf("origin auth = %q", r.Header.Get("Authorization"))
				}
				http.Redirect(w, r, next.URL+"/api/models", status)
			}))
			t.Cleanup(origin.Close)
			_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
				Hub: "huggingface", Query: "qwen", Format: "gguf",
				HuggingFaceToken:   hubTokenSecret,
				HuggingFaceAPIBase: origin.URL,
			})
			if err != nil {
				t.Fatal(err)
			}
			if landed.get() != "" {
				t.Fatalf("redirect kept Authorization %q", landed.get())
			}
		})
	}
}

func TestSearchCustomHubTwoHopRedirectStripsAuthorization(t *testing.T) {
	var landed atomicAuth
	final := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/b" {
			landed.set(r.Header.Get("Authorization"))
			_, _ = w.Write([]byte(`[{"id":"org/Model-GGUF","downloads":1,"likes":1,"tags":["gguf"]}]`))
			return
		}
		http.Redirect(w, r, "/b", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(final.Close)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, final.URL+"/a", http.StatusFound)
	}))
	t.Cleanup(origin.Close)
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf",
		HuggingFaceToken:   hubTokenSecret,
		HuggingFaceAPIBase: origin.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	if landed.get() != "" {
		t.Fatalf("second hop kept Authorization %q", landed.get())
	}
}

func TestSearchCustomHubTimeoutLeavesBudgetForFallback(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	response, err := SearchCustomHub(ctx, CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf", Region: "cn",
		roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if isHFMirrorHost(r.URL.Hostname()) {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`[{"id":"org/Model-GGUF","downloads":2,"likes":1,"tags":["gguf"]}]`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Results) != 1 {
		t.Fatalf("expected fallback result, got %+v warnings=%+v", response.Results, response.Warnings)
	}
}

func TestSearchCustomHubScrubsTokenBeforeClipping(t *testing.T) {
	body := strings.Repeat("x", 170) + hubTokenSecret
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf",
		HuggingFaceToken: hubTokenSecret, HuggingFaceAPIBase: server.URL,
	})
	if err == nil || strings.Contains(err.Error(), "hf_supersec") || strings.Contains(err.Error(), hubTokenSecret) {
		t.Fatalf("token fragment leaked: %v", err)
	}
}

func TestSearchCustomHubRejectsPlainHTTPEndpoint(t *testing.T) {
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf", HFEndpoint: "http://example.com",
		roundTripper: roundTripFunc(func(*http.Request) (*http.Response, error) {
			t.Error("plain HTTP endpoint was dialed")
			return nil, errors.New("dialed")
		}),
	})
	if err == nil {
		t.Fatal("expected invalid endpoint to fail")
	}
}

func TestValidateHubEndpointRejectsPrivateHTTPS(t *testing.T) {
	if err := validateHubEndpoint("https://127.0.0.1:8443", false); err == nil {
		t.Fatal("expected private HTTPS endpoint to be rejected")
	}
	if err := validateHubEndpoint("https://10.0.0.1", false); err == nil {
		t.Fatal("expected RFC1918 HTTPS endpoint to be rejected")
	}
}

func TestPublicHubAddrsRejectsLoopback(t *testing.T) {
	if _, err := publicHubAddrs(context.Background(), "127.0.0.1"); err == nil {
		t.Fatal("expected loopback dial to be rejected")
	}
	addrs, err := publicHubAddrs(context.Background(), "1.1.1.1")
	if err != nil || len(addrs) != 1 {
		t.Fatalf("public address: %v %v", addrs, err)
	}
}

func TestHubRedirectRejectsPublicToLoopback(t *testing.T) {
	public, err := url.Parse("https://huggingface.co/api/models")
	if err != nil {
		t.Fatal(err)
	}
	loopback, err := url.Parse("http://127.0.0.1:9/slots")
	if err != nil {
		t.Fatal(err)
	}
	if err := validateHubRedirect(loopback, public); err == nil {
		t.Fatal("expected public-to-loopback redirect to be rejected")
	}
	metadata, err := url.Parse("https://169.254.169.254/latest/meta-data")
	if err != nil {
		t.Fatal(err)
	}
	if err := validateHubRedirect(metadata, public); err == nil {
		t.Fatal("expected metadata redirect to be rejected")
	}
}

func TestSearchCustomHubRedactsTokenOnError(t *testing.T) {
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf",
		HuggingFaceToken: hubTokenSecret,
		roundTripper: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return nil, errors.New("dial failed for " + hubTokenSecret)
		}),
	})
	if err == nil {
		t.Fatal("expected unreachable error")
	}
	if strings.Contains(err.Error(), hubTokenSecret) {
		t.Fatalf("error retained token: %s", err.Error())
	}
}

func TestSearchCustomHubBoundsMalformedAndOversizedResponses(t *testing.T) {
	t.Run("malformed", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"not":`))
		}))
		t.Cleanup(server.Close)
		response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub: "huggingface", Query: "qwen", Format: "all", HuggingFaceAPIBase: server.URL,
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(response.Results) != 0 || len(response.Warnings) != 1 || response.Warnings[0].Code != "HUB_SCHEMA_DRIFT" {
			t.Fatalf("unexpected malformed handling: %+v", response)
		}
	})
	t.Run("oversized", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(make([]byte, maxHubSearchBody+8))
		}))
		t.Cleanup(server.Close)
		response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub: "modelscope", Query: "qwen", Format: "all", ModelScopeAPIBase: server.URL,
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(response.Results) != 0 || len(response.Warnings) != 1 || response.Warnings[0].Code != "RESPONSE_TOO_LARGE" {
			t.Fatalf("unexpected oversized handling: %+v", response)
		}
	})
	t.Run("limit_clamp", func(t *testing.T) {
		var limit string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			limit = r.URL.Query().Get("limit")
			_, _ = w.Write([]byte(`[]`))
		}))
		t.Cleanup(server.Close)
		if _, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub: "huggingface", Query: "qwen", Format: "all", Limit: 80, HuggingFaceAPIBase: server.URL,
		}); err != nil {
			t.Fatal(err)
		}
		if limit != "50" {
			t.Fatalf("limit = %s", limit)
		}
	})
}

func TestResolveSearchRegionConsultsInstallerRegionAndResolvesOnce(t *testing.T) {
	writeRegion := func(t *testing.T, path string, payload map[string]any) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	installerPath := InstallerRegionFile(stateDir)
	legacyPath := LegacyRuntimeRegionFile(stateDir)
	localmodelsPath := filepath.Join(stateDir, "region.json")
	now := time.Now().UTC()

	// $LOCALMODELS_STATE/region.json and non-user legacy runtime/region.json are ignored.
	writeRegion(t, localmodelsPath, map[string]any{
		"schema":      legacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	writeRegion(t, legacyPath, map[string]any{
		"schema":      legacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Env: map[string]string{"LINGER_LOCALMODELS_STATE": stateDir},
	}); got != "global" {
		t.Fatalf("localmodels + legacy probe = %q, want global", got)
	}

	// Relative LINGER_LOCALMODELS_STATE is rejected rather than walking relative to cwd.
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Env: map[string]string{"LINGER_LOCALMODELS_STATE": "relative/runtime/localmodels/state"},
	}); got != "global" {
		t.Fatalf("relative state dir = %q, want global", got)
	}

	// Linger's installer/region.json resolves cn for explicit RegionFile or absolute stateDir.
	writeRegion(t, installerPath, map[string]any{
		"schema":      installerRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	if got := resolveSearchRegion(CustomHubSearchRequest{RegionFile: installerPath}); got != "cn" {
		t.Fatalf("RegionFile probe = %q, want cn", got)
	}
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Region:     "auto",
		RegionFile: installerPath,
		Env:        map[string]string{"SIMPLEX_REGION": "auto"},
	}); got != "cn" {
		t.Fatalf("auto + RegionFile = %q, want cn", got)
	}
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Env: map[string]string{"LINGER_LOCALMODELS_STATE": stateDir},
	}); got != "cn" {
		t.Fatalf("LINGER_LOCALMODELS_STATE = %q, want cn", got)
	}

	// Explicit req.Region and Env["SIMPLEX_REGION"] override installer/region.json.
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Region:     "global",
		RegionFile: installerPath,
	}); got != "global" {
		t.Fatalf("explicit req.Region = %q, want global", got)
	}
	if got := resolveSearchRegion(CustomHubSearchRequest{
		RegionFile: installerPath,
		Env:        map[string]string{"SIMPLEX_REGION": "global"},
	}); got != "global" {
		t.Fatalf("explicit SIMPLEX_REGION = %q, want global", got)
	}

	// Installer probe cache remains usable when daemon proxy env vars are set.
	if got := resolveSearchRegion(CustomHubSearchRequest{
		RegionFile: installerPath,
		Env:        map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890"},
	}); got != "cn" {
		t.Fatalf("proxied daemon probe = %q, want cn", got)
	}

	// Explicit req.RegionFile must not pull a legacy file from an ambient foreign LINGER_LOCALMODELS_STATE.
	foreignHome := t.TempDir()
	foreignState := filepath.Join(foreignHome, "runtime", "localmodels", "state")
	writeRegion(t, LegacyRuntimeRegionFile(foreignState), map[string]any{
		"schema":      legacyRegionSchema,
		"region":      "global",
		"resolved_at": now.Add(-24 * time.Hour).Format(time.RFC3339Nano),
		"method":      "user",
	})
	if got := resolveSearchRegion(CustomHubSearchRequest{
		RegionFile: installerPath,
		Env:        map[string]string{"LINGER_LOCALMODELS_STATE": foreignState},
	}); got != "cn" {
		t.Fatalf("explicit RegionFile with foreign LINGER_LOCALMODELS_STATE = %q, want cn", got)
	}

	// Legacy method:user in runtime/region.json outranks installer probe and drives SearchCustomHub once.
	writeRegion(t, installerPath, map[string]any{
		"schema":      installerRegionSchema,
		"region":      "global",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	writeRegion(t, legacyPath, map[string]any{
		"schema":      legacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Add(-48 * time.Hour).Format(time.RFC3339Nano),
		"method":      "user",
	})
	var hosts []string
	var hostsMu sync.Mutex
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:    "all",
		Query:  "qwen",
		Format: "gguf",
		Env: map[string]string{
			"LINGER_LOCALMODELS_STATE": stateDir,
			"HTTPS_PROXY":              "http://127.0.0.1:7890",
		},
		roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			// Mutate legacy file mid-search to prove SearchCustomHub resolved region once up front.
			_ = os.Remove(legacyPath)
			hostsMu.Lock()
			hosts = append(hosts, r.URL.Hostname())
			hostsMu.Unlock()
			if r.URL.Hostname() == "modelscope.cn" {
				return &http.Response{
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(strings.NewReader(`{"Code":200,"Data":{"Model":{"Models":[]}}}`)),
					Header:     make(http.Header),
					Request:    r,
				}, nil
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`[]`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	foundMirror := false
	for _, host := range hosts {
		if host == "hf-mirror.com" {
			foundMirror = true
		}
		if host == "huggingface.co" {
			t.Fatalf("unexpected direct huggingface.co call under resolved cn region: hosts=%v", hosts)
		}
	}
	if !foundMirror {
		t.Fatalf("expected hf-mirror.com under resolved cn region, got hosts=%v", hosts)
	}
}

type atomicAuth struct {
	mu    sync.Mutex
	value string
}

func (a *atomicAuth) set(value string) {
	a.mu.Lock()
	a.value = value
	a.mu.Unlock()
}

func (a *atomicAuth) get() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.value
}
