package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func writeSidecarAPIKeyFile(t *testing.T, path, token string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeRuntimeIndexFile(t *testing.T, stateDir string, sidecars map[string]any) {
	t.Helper()
	doc := map[string]any{
		"schema":   "localmodels.runtime-index/v1",
		"sidecars": sidecars,
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeLegacySidecarRuntimeFile(t *testing.T, stateDir, kind string, doc map[string]any) {
	t.Helper()
	dir := filepath.Join(stateDir, kind)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "runtime.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func speechCatalogStatusDoc(baseURL, keyFile, state string, activeModel any) map[string]any {
	return map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"tool_version": "0.1.0.dev107",
		"observed_at":  "2026-12-04T00:00:00+00:00",
		"config": map[string]any{
			"model_id":            "sensevoice-small",
			"use_gpu":             false,
			"keep_loaded_seconds": 900,
			"language":            "auto",
		},
		"runtime": map[string]any{
			"running":                baseURL != "",
			"state":                  state,
			"base_url":               nilIfEmpty(baseURL),
			"key_file":               nilIfEmpty(keyFile),
			"active_model":           activeModel,
			"engine":                 "sherpa-onnx",
			"requested_device":       "cpu",
			"effective_device":       "cpu",
			"fallback_reason":        nil,
			"fallback_detail":        nil,
			"vram_used_bytes":        0,
			"ram_used_bytes":         128 << 20,
			"keep_loaded_seconds":    900,
			"idle_remaining_seconds": 600,
			"active_sessions":        0,
		},
		"models": []any{
			map[string]any{
				"id":                  "sensevoice-small",
				"name":                "SenseVoice Small (INT8)",
				"engine":              "sherpa-onnx",
				"languages":           []string{"en", "ja"},
				"language_count":      5,
				"quality_rating":      "fast-cjk",
				"license":             "MIT",
				"disk_size_bytes":     240123904,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  629145600,
				"gpu_supported":       false,
				"state":               speechModelStateForRuntime(state, activeModel, "sensevoice-small"),
				"active":              activeModel == "sensevoice-small",
				"download":            nil,
				"error":               nil,
			},
			map[string]any{
				"id":                  "whisper-large-v3-turbo",
				"name":                "Whisper Large v3 Turbo",
				"engine":              "whisper.cpp",
				"languages":           []string{"en"},
				"language_count":      99,
				"quality_rating":      "high-multilingual",
				"license":             "MIT",
				"disk_size_bytes":     809000000,
				"vram_estimate_bytes": 1600000000,
				"ram_estimate_bytes":  1600000000,
				"gpu_supported":       true,
				"state":               speechModelStateForRuntime(state, activeModel, "whisper-large-v3-turbo"),
				"active":              activeModel == "whisper-large-v3-turbo",
				"download":            nil,
				"error":               nil,
			},
		},
	}
}

func speechModelStateForRuntime(runtimeState string, activeModel any, id string) string {
	if activeModel == id {
		if runtimeState == "loading" || runtimeState == "loaded" {
			return runtimeState
		}
	}
	return "idle"
}

func ttsCatalogStatusDoc(baseURL, keyFile, state string, activeModel any) map[string]any {
	return map[string]any{
		"schema":       "localmodels.tts-status/v1",
		"tool_version": "0.1.0.dev107",
		"observed_at":  "2026-12-04T00:00:00+00:00",
		"config": map[string]any{
			"model_id":            "kokoro-v1.1-zh",
			"voice":               "zf_001",
			"speed":               1.0,
			"response_format":     "wav",
			"use_gpu":             false,
			"keep_loaded_seconds": 600,
			"language":            "auto",
		},
		"runtime": map[string]any{
			"running":                baseURL != "",
			"state":                  state,
			"base_url":               nilIfEmpty(baseURL),
			"key_file":               nilIfEmpty(keyFile),
			"active_model":           activeModel,
			"default_voice":          "zf_001",
			"engine":                 "kokoro-onnx",
			"requested_device":       "cpu",
			"effective_device":       "cpu",
			"fallback_reason":        nil,
			"fallback_detail":        nil,
			"vram_used_bytes":        0,
			"ram_used_bytes":         256 << 20,
			"keep_loaded_seconds":    600,
			"idle_remaining_seconds": 300,
			"active_sessions":        0,
		},
		"models": []any{
			map[string]any{
				"id":                  "kokoro-v1.1-zh",
				"name":                "Kokoro v1.1",
				"engine":              "kokoro-onnx",
				"languages":           []string{"en"},
				"language_count":      2,
				"quality_rating":      "fast-multilingual",
				"license":             "Apache-2.0",
				"disk_size_bytes":     320000000,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  600000000,
				"gpu_supported":       false,
				"state":               speechModelStateForRuntime(state, activeModel, "kokoro-v1.1-zh"),
				"active":              activeModel == "kokoro-v1.1-zh",
				"download":            nil,
				"error":               nil,
				"voices": []any{
					map[string]any{"id": "zf_001", "name": "Voice One", "language": "en", "gender": "female"},
					map[string]any{"id": "zm_010", "name": "Voice Two", "language": "en", "gender": "male"},
				},
			},
			map[string]any{
				"id":                  "kokoro-v1.0-en",
				"name":                "Kokoro v1.0 EN",
				"engine":              "kokoro-onnx",
				"languages":           []string{"en"},
				"language_count":      1,
				"quality_rating":      "fast-english",
				"license":             "Apache-2.0",
				"disk_size_bytes":     280000000,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  500000000,
				"gpu_supported":       false,
				"state":               speechModelStateForRuntime(state, activeModel, "kokoro-v1.0-en"),
				"active":              activeModel == "kokoro-v1.0-en",
				"download":            nil,
				"error":               nil,
				"voices": []any{
					map[string]any{"id": "af_heart", "name": "Heart", "language": "en", "gender": "female"},
				},
			},
		},
	}
}

func nilIfEmpty(v string) any {
	if v == "" {
		return nil
	}
	return v
}

func speechSnapshot(lib *SpeechLibrary) wire.LocalSpeechSnapshot {
	lib.mu.Lock()
	defer lib.mu.Unlock()
	if lib.current == nil {
		return wire.LocalSpeechSnapshot{}
	}
	return cloneJSON(*lib.current)
}

func ttsSnapshot(lib *TtsLibrary) wire.LocalTtsSnapshot {
	lib.mu.Lock()
	defer lib.mu.Unlock()
	if lib.current == nil {
		return wire.LocalTtsSnapshot{}
	}
	return cloneJSON(*lib.current)
}

func nonEmptyCalls(calls []string) []string {
	var out []string
	for _, line := range calls {
		if strings.TrimSpace(line) != "" {
			out = append(out, line)
		}
	}
	return out
}

func TestSidecarEndpointDiscoveryPrefersRuntimeIndexAndFallsBackToRuntimeJSON(t *testing.T) {
	stateDir := t.TempDir()
	speechKey := filepath.Join(stateDir, "speech", "api-key")
	customSpeechKey := filepath.Join(stateDir, "speech", "custom-api-key")
	writeSidecarAPIKeyFile(t, speechKey, "legacy-key")
	writeSidecarAPIKeyFile(t, customSpeechKey, "index-key")

	// Legacy runtime.json fallback when runtime-index.json does not exist.
	writeLegacySidecarRuntimeFile(t, stateDir, sidecarKindSpeech, map[string]any{
		"running":  true,
		"state":    "loaded",
		"base_url": "http://127.0.0.1:18101",
	})
	ep, err := discoverSidecarEndpoint(stateDir, sidecarKindSpeech)
	if err != nil {
		t.Fatalf("legacy discovery failed: %v", err)
	}
	if ep.BaseURL != "http://127.0.0.1:18101" ||
		ep.HealthURL != "http://127.0.0.1:18101/health" ||
		ep.StatusURL != "http://127.0.0.1:18101/v1/speech/status" ||
		ep.APIKeyFile != speechKey {
		t.Fatalf("unexpected legacy endpoint: %+v", ep)
	}

	// runtime-index.json takes precedence when present.
	writeRuntimeIndexFile(t, stateDir, map[string]any{
		"speech": map[string]any{
			"base_url":     "http://127.0.0.1:18202",
			"health_url":   "http://127.0.0.1:18202/health",
			"status_url":   "http://127.0.0.1:18202/v1/speech/status",
			"api_key_file": customSpeechKey,
		},
	})
	ep, err = discoverSidecarEndpoint(stateDir, sidecarKindSpeech)
	if err != nil {
		t.Fatalf("runtime-index discovery failed: %v", err)
	}
	if ep.BaseURL != "http://127.0.0.1:18202" || ep.APIKeyFile != customSpeechKey {
		t.Fatalf("expected runtime-index endpoint to win, got %+v", ep)
	}

	// Stopped legacy runtime.json reports not found.
	stoppedDir := t.TempDir()
	writeLegacySidecarRuntimeFile(t, stoppedDir, sidecarKindTts, map[string]any{
		"running":  false,
		"state":    "stopped",
		"base_url": "http://127.0.0.1:18303",
	})
	if _, err := discoverSidecarEndpoint(stoppedDir, sidecarKindTts); !errors.Is(err, errSidecarNotFound) {
		t.Fatalf("expected errSidecarNotFound for stopped runtime, got %v", err)
	}
}

type probeRoundTripper struct {
	calls atomic.Int32
}

func (p *probeRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	p.calls.Add(1)
	return nil, errors.New("unexpected network call")
}

func TestSidecarEndpointRejectsNonLoopbackFailClosed(t *testing.T) {
	badURLs := []string{
		"http://192.168.1.25:8080",
		"http://evil.example:8080",
		"https://127.0.0.1:8080",
		"http://127.0.0.1:8080@evil.example",
		"http://0.0.0.0:8080",
	}

	for _, bad := range badURLs {
		dir := t.TempDir()
		writeRuntimeIndexFile(t, dir, map[string]any{
			"speech": map[string]any{
				"base_url": bad,
			},
		})
		if _, err := discoverSidecarEndpoint(dir, sidecarKindSpeech); !errors.Is(err, errSidecarNonLoopback) {
			t.Fatalf("runtime-index base_url %q: expected errSidecarNonLoopback, got %v", bad, err)
		}
		// Even with a valid cached URL, disk non-loopback fails closed.
		if _, err := resolveSidecarEndpoints(dir, sidecarKindSpeech, "http://127.0.0.1:18100", ""); !errors.Is(err, errSidecarNonLoopback) {
			t.Fatalf("resolveSidecarEndpoints(%q): expected errSidecarNonLoopback, got %v", bad, err)
		}

		legacyDir := t.TempDir()
		writeLegacySidecarRuntimeFile(t, legacyDir, sidecarKindTts, map[string]any{
			"running":  true,
			"state":    "loaded",
			"base_url": bad,
		})
		if _, err := discoverSidecarEndpoint(legacyDir, sidecarKindTts); !errors.Is(err, errSidecarNonLoopback) {
			t.Fatalf("legacy runtime.json base_url %q: expected errSidecarNonLoopback, got %v", bad, err)
		}
	}

	// Mismatched host between base_url and status_url/health_url fails closed.
	mismatchDir := t.TempDir()
	writeRuntimeIndexFile(t, mismatchDir, map[string]any{
		"speech": map[string]any{
			"base_url":   "http://127.0.0.1:18101",
			"status_url": "http://127.0.0.1:18999/v1/speech/status",
		},
	})
	if _, err := discoverSidecarEndpoint(mismatchDir, sidecarKindSpeech); !errors.Is(err, errSidecarNonLoopback) {
		t.Fatalf("mismatched status_url host: expected errSidecarNonLoopback, got %v", err)
	}

	// HTTP client never dials non-loopback URLs and never leaks bearer tokens.
	probe := &probeRoundTripper{}
	client := newSidecarHTTPClient(&http.Client{Transport: probe})
	keyFile := filepath.Join(t.TempDir(), "api-key")
	writeSidecarAPIKeyFile(t, keyFile, "top-secret-token")
	badEP := sidecarEndpoint{
		BaseURL:    "http://evil.example:9000",
		StatusURL:  "http://evil.example:9000/v1/speech/status",
		APIKeyFile: keyFile,
	}
	if _, outcome, err := client.Status(context.Background(), sidecarKindSpeech, badEP); outcome != sidecarHTTPFallback || !errors.Is(err, errSidecarNonLoopback) {
		t.Fatalf("expected non-loopback rejection on Status, got outcome=%v err=%v", outcome, err)
	}
	if _, outcome, _, err := client.Configure(context.Background(), sidecarKindSpeech, badEP, map[string]any{"use_gpu": true}); outcome != sidecarHTTPFallback || !errors.Is(err, errSidecarNonLoopback) {
		t.Fatalf("expected non-loopback rejection on Configure, got outcome=%v err=%v", outcome, err)
	}
	if _, outcome, _, err := client.Unload(context.Background(), sidecarKindSpeech, badEP); outcome != sidecarHTTPFallback || !errors.Is(err, errSidecarNonLoopback) {
		t.Fatalf("expected non-loopback rejection on Unload, got outcome=%v err=%v", outcome, err)
	}
	if outcome, _, err := client.Shutdown(context.Background(), sidecarKindSpeech, badEP); outcome != sidecarHTTPFallback || !errors.Is(err, errSidecarNonLoopback) {
		t.Fatalf("expected non-loopback rejection on Shutdown, got outcome=%v err=%v", outcome, err)
	}
	if probe.calls.Load() != 0 {
		t.Fatalf("expected 0 transport calls for non-loopback endpoints, got %d", probe.calls.Load())
	}

	// Redirects are refused and HTTP_PROXY is bypassed.
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	var redirectFollowed atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectFollowed.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","state":"standby"}`))
		default:
			http.Redirect(w, r, target.URL+"/steal", http.StatusFound)
		}
	}))
	defer redirector.Close()

	liveClient := newSidecarHTTPClient(nil)
	ep, err := validateSidecarEndpoint(redirector.URL, "", "", keyFile, "", "/v1/speech/status")
	if err != nil {
		t.Fatalf("validateSidecarEndpoint: %v", err)
	}
	health, outcome, err := liveClient.Health(context.Background(), ep)
	if err != nil || outcome != sidecarHTTPOK || health.Status != "ok" {
		t.Fatalf("Health with HTTP_PROXY set should bypass proxy and succeed, got health=%+v outcome=%v err=%v", health, outcome, err)
	}
	if _, outcome, _ := liveClient.Status(context.Background(), sidecarKindSpeech, ep); outcome != sidecarHTTPFallback {
		t.Fatalf("expected redirect to return sidecarHTTPFallback, got %v", outcome)
	}
	if redirectFollowed.Load() {
		t.Fatalf("client followed HTTP redirect")
	}

	// On Unix, symlinked api-key files are rejected fail-closed.
	if runtime.GOOS != "windows" {
		symKey := filepath.Join(t.TempDir(), "sym-api-key")
		if err := os.Symlink(keyFile, symKey); err != nil {
			t.Fatal(err)
		}
		if _, err := readSidecarAPIKey(symKey); err == nil {
			t.Fatalf("expected symlinked api-key to be rejected")
		}
	}
}

func TestSpeechLibraryDirectHTTPControlZeroPythonForks(t *testing.T) {
	fake := newFakeTool(t)
	keyFile := filepath.Join(fake.state, "speech", "api-key")
	writeSidecarAPIKeyFile(t, keyFile, "speech-live-secret")

	var mu sync.Mutex
	runtimeState := map[string]any{
		"running":                true,
		"state":                  "loaded",
		"active_model":           "sensevoice-small",
		"engine":                 "sherpa-onnx",
		"requested_device":       "cpu",
		"effective_device":       "cpu",
		"vram_used_bytes":        0,
		"ram_used_bytes":         256 << 20,
		"keep_loaded_seconds":    900,
		"idle_remaining_seconds": 800,
		"active_sessions":        0,
	}
	var hits []string
	var lastConfigReq map[string]any
	var sidecarURL string

	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits = append(hits, r.Method+" "+r.URL.Path)
		mu.Unlock()

		if r.URL.Path == "/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","state":"loaded"}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer speech-live-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/speech/status":
			mu.Lock()
			payload := cloneJSON(runtimeState)
			payload["base_url"] = sidecarURL
			payload["key_file"] = keyFile
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(payload)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/speech/config":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["model_id"] == "missing-model" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"code":"MODEL_UNKNOWN","message":"unknown speech model"}}`))
				return
			}
			mu.Lock()
			lastConfigReq = body
			if keep, ok := body["keep_loaded_seconds"].(float64); ok {
				runtimeState["keep_loaded_seconds"] = int64(keep)
			}
			if useGPU, ok := body["use_gpu"].(bool); ok && useGPU {
				runtimeState["requested_device"] = "gpu"
			}
			payload := cloneJSON(runtimeState)
			payload["base_url"] = sidecarURL
			payload["key_file"] = keyFile
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(payload)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/speech/unload":
			mu.Lock()
			runtimeState["state"] = "standby"
			runtimeState["active_model"] = nil
			runtimeState["effective_device"] = nil
			runtimeState["ram_used_bytes"] = 0
			runtimeState["idle_remaining_seconds"] = nil
			payload := cloneJSON(runtimeState)
			payload["base_url"] = sidecarURL
			payload["key_file"] = keyFile
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(payload)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/speech/shutdown":
			mu.Lock()
			runtimeState["running"] = false
			runtimeState["state"] = "stopped"
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true,"state":"stopped"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer sidecar.Close()
	sidecarURL = sidecar.URL

	writeRuntimeIndexFile(t, fake.state, map[string]any{
		"speech": map[string]any{
			"base_url":     sidecar.URL,
			"health_url":   sidecar.URL + "/health",
			"status_url":   sidecar.URL + "/v1/speech/status",
			"api_key_file": keyFile,
		},
	})
	fake.write("speech-status.json", speechCatalogStatusDoc(sidecar.URL, keyFile, "loaded", "sensevoice-small"))

	var pubMu sync.Mutex
	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish: func(s wire.LocalSpeechSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	// Initial Refresh populates the full catalog.
	initial := lib.Refresh(context.Background())
	if !initial.Available || len(initial.Models) != 2 {
		t.Fatalf("expected 2 catalog models from initial refresh, got %+v", initial)
	}
	beforeCalls := len(nonEmptyCalls(fake.calls()))

	// 1. Direct HTTP Configure (0 Python CLI invocations).
	useGPU := true
	keep := int64(420)
	refusal, answered := lib.Act(context.Background(), SpeechAction{
		Name:              SpeechActionConfigure,
		Model:             "sensevoice-small",
		UseGPU:            &useGPU,
		KeepLoadedSeconds: &keep,
		Language:          "ja",
	}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected direct HTTP configure success, got answered=%v refusal=%+v", answered, refusal)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("direct HTTP configure forked Python CLI: before=%d after=%d calls=%v", beforeCalls, after, fake.calls())
	}
	mu.Lock()
	gotLang := lastConfigReq["language"]
	gotKeep := lastConfigReq["keep_loaded_seconds"]
	mu.Unlock()
	if gotLang != "ja" || gotKeep != float64(420) {
		t.Fatalf("unexpected POST /v1/speech/config payload: %+v", lastConfigReq)
	}
	cur := speechSnapshot(lib)
	if len(cur.Models) != 2 || cur.Config == nil || cur.Config.KeepLoadedSeconds != 420 || cur.Config.Language != "ja" || !cur.Config.UseGpu {
		t.Fatalf("snapshot lost catalog or config after direct HTTP configure: %+v", cur)
	}

	// 2. Structured HTTP 400 refusal does NOT fall back to Python CLI.
	refusal, answered = lib.Act(context.Background(), SpeechAction{
		Name:  SpeechActionConfigure,
		Model: "missing-model",
	}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "MODEL_UNKNOWN" || refusal.Detail != "unknown speech model" {
		t.Fatalf("expected structured HTTP 400 refusal, got answered=%v refusal=%+v", answered, refusal)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("structured HTTP 400 refusal should not invoke Python CLI: calls=%v", fake.calls())
	}

	// 3. RefreshRuntime updates live model/VRAM state via GET /v1/speech/status (0 Python forks).
	mu.Lock()
	runtimeState["active_model"] = "whisper-large-v3-turbo"
	runtimeState["engine"] = "whisper.cpp"
	runtimeState["effective_device"] = "cuda"
	runtimeState["vram_used_bytes"] = uint64(1500 << 20)
	mu.Unlock()

	refreshed := lib.RefreshRuntime(context.Background())
	if !refreshed.Available || len(refreshed.Models) != 2 ||
		refreshed.Runtime == nil || refreshed.Runtime.ActiveModel != "whisper-large-v3-turbo" ||
		refreshed.Runtime.VramUsedBytes != 1500<<20 {
		t.Fatalf("unexpected RefreshRuntime snapshot: %+v", refreshed)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("RefreshRuntime forked Python CLI: calls=%v", fake.calls())
	}

	// 4. PublishCachedIfFresh updates live runtime over HTTP without Python forks.
	mu.Lock()
	runtimeState["active_sessions"] = uint64(2)
	mu.Unlock()
	if !lib.PublishCachedIfFresh(context.Background()) {
		t.Fatalf("expected PublishCachedIfFresh to succeed via direct HTTP")
	}
	if snap := speechSnapshot(lib); snap.Runtime == nil || snap.Runtime.ActiveSessions != 2 || len(snap.Models) != 2 {
		t.Fatalf("expected PublishCachedIfFresh to publish live session count and keep catalog, got %+v", snap)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("PublishCachedIfFresh forked Python CLI: calls=%v", fake.calls())
	}

	// 5. Direct HTTP Unload (0 Python forks), preserves catalog and sidecar cache.
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected direct HTTP unload success, got answered=%v refusal=%+v", answered, refusal)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("direct HTTP unload forked Python CLI: calls=%v", fake.calls())
	}
	afterUnload := speechSnapshot(lib)
	if afterUnload.Runtime == nil || afterUnload.Runtime.State != "standby" || afterUnload.Runtime.ActiveModel != "" || len(afterUnload.Models) != 2 {
		t.Fatalf("unexpected snapshot after direct HTTP unload: %+v", afterUnload)
	}
	for _, m := range afterUnload.Models {
		if m.Active || m.State != "idle" {
			t.Fatalf("expected all models idle after unload, got %+v", m)
		}
	}

	// 6. Direct HTTP ShutdownSidecar (0 Python forks) clears cached endpoint.
	if err := lib.ShutdownSidecar(context.Background()); err != nil {
		t.Fatalf("direct HTTP ShutdownSidecar failed: %v", err)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("direct HTTP ShutdownSidecar forked Python CLI: calls=%v", fake.calls())
	}
	lib.mu.Lock()
	cachedURL := lib.sidecarBaseURL
	lib.mu.Unlock()
	if cachedURL != "" {
		t.Fatalf("expected ShutdownSidecar to clear cached endpoint, got %q", cachedURL)
	}

	mu.Lock()
	gotHits := append([]string(nil), hits...)
	mu.Unlock()
	for _, want := range []string{
		"POST /v1/speech/config",
		"GET /v1/speech/status",
		"POST /v1/speech/unload",
		"POST /v1/speech/shutdown",
	} {
		found := false
		for _, h := range gotHits {
			if h == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected sidecar HTTP hit %q, got %v", want, gotHits)
		}
	}
}

func TestTtsLibraryDirectHTTPControlZeroPythonForks(t *testing.T) {
	fake := newFakeTool(t)
	keyFile := filepath.Join(fake.state, "tts", "api-key")
	writeSidecarAPIKeyFile(t, keyFile, "tts-live-secret")

	var mu sync.Mutex
	runtimeState := map[string]any{
		"running":                true,
		"state":                  "error",
		"active_model":           "kokoro-v1.1-zh",
		"default_voice":          "zf_001",
		"engine":                 "kokoro-onnx",
		"requested_device":       "cpu",
		"effective_device":       "cpu",
		"vram_used_bytes":        0,
		"ram_used_bytes":         128 << 20,
		"keep_loaded_seconds":    600,
		"idle_remaining_seconds": nil,
		"active_sessions":        0,
		"error": map[string]any{
			"code":    "MODEL_LOAD_FAILED",
			"message": "simulated runtime error",
		},
	}
	var lastConfigReq map[string]any
	var sidecarURL string

	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","state":"loaded"}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer tts-live-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/tts/status":
			mu.Lock()
			payload := cloneJSON(runtimeState)
			payload["base_url"] = sidecarURL
			payload["key_file"] = keyFile
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(payload)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/tts/config":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["voice"] == "invalid_voice" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"code":"VOICE_UNKNOWN","message":"unknown voice"}}`))
				return
			}
			mu.Lock()
			lastConfigReq = body
			if voice, ok := body["voice"].(string); ok {
				runtimeState["default_voice"] = voice
			}
			if keep, ok := body["keep_loaded_seconds"].(float64); ok {
				runtimeState["keep_loaded_seconds"] = int64(keep)
			}
			runtimeState["state"] = "loaded"
			runtimeState["error"] = nil
			payload := cloneJSON(runtimeState)
			payload["base_url"] = sidecarURL
			payload["key_file"] = keyFile
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(payload)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/tts/unload":
			mu.Lock()
			runtimeState["state"] = "standby"
			runtimeState["active_model"] = nil
			runtimeState["error"] = nil
			payload := cloneJSON(runtimeState)
			payload["base_url"] = sidecarURL
			payload["key_file"] = keyFile
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(payload)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/tts/shutdown":
			mu.Lock()
			runtimeState["running"] = false
			runtimeState["state"] = "stopped"
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true,"state":"stopped"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer sidecar.Close()
	sidecarURL = sidecar.URL

	writeRuntimeIndexFile(t, fake.state, map[string]any{
		"tts": map[string]any{
			"base_url":     sidecar.URL,
			"health_url":   sidecar.URL + "/health",
			"status_url":   sidecar.URL + "/v1/tts/status",
			"api_key_file": keyFile,
		},
	})
	fake.write("tts-status.json", ttsCatalogStatusDoc(sidecar.URL, keyFile, "loaded", "kokoro-v1.1-zh"))

	lib := NewTts(TtsOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	initial := lib.Refresh(context.Background())
	if !initial.Available || len(initial.Models) != 2 || len(initial.Models[0].Voices) != 2 {
		t.Fatalf("unexpected initial TTS snapshot: %+v", initial)
	}
	beforeCalls := len(nonEmptyCalls(fake.calls()))

	// RefreshRuntime sees error state with custom error code.
	errSnap := lib.RefreshRuntime(context.Background())
	if errSnap.Runtime == nil || errSnap.Runtime.State != "error" || errSnap.Models[0].Error == nil || errSnap.Models[0].Error.Code != "MODEL_LOAD_FAILED" {
		t.Fatalf("expected custom runtime error attached, got %+v", errSnap)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("TTS RefreshRuntime forked Python CLI: calls=%v", fake.calls())
	}

	// Direct HTTP Configure recovers state, updates voice/speed/format, clears old error, keeps voicesCache.
	speed := 1.25
	keep := int64(300)
	refusal, answered := lib.Act(context.Background(), TtsAction{
		Name:              TtsActionConfigure,
		Model:             "kokoro-v1.1-zh",
		Voice:             "zm_010",
		Speed:             &speed,
		ResponseFormat:    "pcm",
		KeepLoadedSeconds: &keep,
		Language:          "en",
	}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected direct HTTP TTS configure success, got answered=%v refusal=%+v", answered, refusal)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("direct HTTP TTS configure forked Python CLI: calls=%v", fake.calls())
	}
	mu.Lock()
	gotVoice := lastConfigReq["voice"]
	gotFormat := lastConfigReq["response_format"]
	mu.Unlock()
	if gotVoice != "zm_010" || gotFormat != "pcm" {
		t.Fatalf("unexpected POST /v1/tts/config payload: %+v", lastConfigReq)
	}
	cur := ttsSnapshot(lib)
	if cur.Config == nil || cur.Config.Voice != "zm_010" || cur.Config.ResponseFormat != "pcm" || cur.Config.Speed != 1.25 {
		t.Fatalf("TTS config not updated in snapshot: %+v", cur.Config)
	}
	if cur.Models[0].Error != nil || cur.Models[0].State != "loaded" || len(cur.Models[0].Voices) != 2 {
		t.Fatalf("expected cleared error, loaded state, and preserved voices, got %+v", cur.Models[0])
	}

	// Structured HTTP 400 refusal does not invoke Python CLI.
	refusal, answered = lib.Act(context.Background(), TtsAction{
		Name:  TtsActionConfigure,
		Voice: "invalid_voice",
	}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "VOICE_UNKNOWN" {
		t.Fatalf("expected VOICE_UNKNOWN refusal, got answered=%v refusal=%+v", answered, refusal)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("TTS HTTP 400 refusal should not invoke Python CLI: calls=%v", fake.calls())
	}

	// Unload via direct HTTP preserves catalog and voices (0 Python forks).
	refusal, answered = lib.Act(context.Background(), TtsAction{Name: TtsActionUnload}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected TTS direct HTTP unload success, got answered=%v refusal=%+v", answered, refusal)
	}
	if snap := ttsSnapshot(lib); snap.Runtime == nil || snap.Runtime.State != "standby" || len(snap.Models) != 2 || len(snap.Models[0].Voices) != 2 {
		t.Fatalf("unexpected snapshot after TTS direct HTTP unload: %+v", snap)
	}

	// ShutdownSidecar via direct HTTP (0 Python forks).
	if err := lib.ShutdownSidecar(context.Background()); err != nil {
		t.Fatalf("TTS direct HTTP ShutdownSidecar failed: %v", err)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("TTS direct HTTP unload/shutdown forked Python CLI: calls=%v", fake.calls())
	}
}

func TestSpeechAndTtsDirectHTTPFallbackToCLI(t *testing.T) {
	cases := []struct {
		name       string
		statusCode int
		body       string
		closed     bool
		absent     bool
	}{
		{name: "404_older_kit", statusCode: http.StatusNotFound, body: `{"detail":"not found"}`},
		{name: "405_method_not_allowed", statusCode: http.StatusMethodNotAllowed, body: `{"detail":"method not allowed"}`},
		{name: "501_not_implemented", statusCode: http.StatusNotImplemented, body: `{"detail":"not implemented"}`},
		{name: "non_json_200", statusCode: http.StatusOK, body: "<html>not json</html>"},
		{name: "connection_refused", closed: true},
		{name: "absent_sidecar", absent: true},
	}

	for _, tc := range cases {
		t.Run("speech/"+tc.name, func(t *testing.T) {
			t.Parallel()
			fake := newFakeTool(t)
			var baseURL, keyFile string
			if !tc.absent {
				keyFile = filepath.Join(fake.state, "speech", "api-key")
				writeSidecarAPIKeyFile(t, keyFile, "fallback-key")
				if tc.closed {
					ln, err := net.Listen("tcp", "127.0.0.1:0")
					if err != nil {
						t.Fatal(err)
					}
					baseURL = "http://" + ln.Addr().String()
					_ = ln.Close()
				} else {
					srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						w.WriteHeader(tc.statusCode)
						_, _ = w.Write([]byte(tc.body))
					}))
					defer srv.Close()
					baseURL = srv.URL
				}
				writeLegacySidecarRuntimeFile(t, fake.state, sidecarKindSpeech, map[string]any{
					"running":  true,
					"state":    "loaded",
					"base_url": baseURL,
					"key_file": keyFile,
				})
			}

			fake.write("speech-status.json", speechCatalogStatusDoc(baseURL, keyFile, "loaded", "sensevoice-small"))
			lib := NewSpeech(SpeechOptions{
				Tool:         &fake.tool,
				Environment:  fakeSpeechEnv(),
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			})
			defer lib.Close()

			if snap := lib.Refresh(context.Background()); !snap.Available {
				t.Fatalf("initial refresh failed: %+v", snap)
			}
			before := len(nonEmptyCalls(fake.calls()))

			keep := int64(360)
			if refusal, answered := lib.Act(context.Background(), SpeechAction{
				Name:              SpeechActionConfigure,
				KeepLoadedSeconds: &keep,
			}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
				t.Fatalf("expected CLI fallback configure success, got answered=%v refusal=%+v", answered, refusal)
			}
			if refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
				t.Fatalf("expected CLI fallback unload success, got answered=%v refusal=%+v", answered, refusal)
			}
			if err := lib.ShutdownSidecar(context.Background()); err != nil {
				t.Fatalf("expected CLI fallback ShutdownSidecar success, got %v", err)
			}

			afterCalls := nonEmptyCalls(fake.calls())[before:]
			joined := strings.Join(afterCalls, "\n")
			if !strings.Contains(joined, "speech configure") || !strings.Contains(joined, "speech unload") || !strings.Contains(joined, "speech stop") {
				t.Fatalf("expected fallback CLI calls (configure, unload, stop), got:\n%s", joined)
			}
		})

		t.Run("tts/"+tc.name, func(t *testing.T) {
			t.Parallel()
			fake := newFakeTool(t)
			var baseURL, keyFile string
			if !tc.absent {
				keyFile = filepath.Join(fake.state, "tts", "api-key")
				writeSidecarAPIKeyFile(t, keyFile, "fallback-key")
				if tc.closed {
					ln, err := net.Listen("tcp", "127.0.0.1:0")
					if err != nil {
						t.Fatal(err)
					}
					baseURL = "http://" + ln.Addr().String()
					_ = ln.Close()
				} else {
					srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						w.WriteHeader(tc.statusCode)
						_, _ = w.Write([]byte(tc.body))
					}))
					defer srv.Close()
					baseURL = srv.URL
				}
				writeLegacySidecarRuntimeFile(t, fake.state, sidecarKindTts, map[string]any{
					"running":  true,
					"state":    "loaded",
					"base_url": baseURL,
					"key_file": keyFile,
				})
			}

			fake.write("tts-status.json", ttsCatalogStatusDoc(baseURL, keyFile, "loaded", "kokoro-v1.1-zh"))
			lib := NewTts(TtsOptions{
				Tool:         &fake.tool,
				Environment:  fakeSpeechEnv(),
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			})
			defer lib.Close()

			if snap := lib.Refresh(context.Background()); !snap.Available {
				t.Fatalf("initial refresh failed: %+v", snap)
			}
			before := len(nonEmptyCalls(fake.calls()))

			keep := int64(360)
			if refusal, answered := lib.Act(context.Background(), TtsAction{
				Name:              TtsActionConfigure,
				KeepLoadedSeconds: &keep,
			}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
				t.Fatalf("expected CLI fallback TTS configure success, got answered=%v refusal=%+v", answered, refusal)
			}
			if refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionUnload}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
				t.Fatalf("expected CLI fallback TTS unload success, got answered=%v refusal=%+v", answered, refusal)
			}
			if err := lib.ShutdownSidecar(context.Background()); err != nil {
				t.Fatalf("expected CLI fallback TTS ShutdownSidecar success, got %v", err)
			}

			afterCalls := nonEmptyCalls(fake.calls())[before:]
			joined := strings.Join(afterCalls, "\n")
			if !strings.Contains(joined, "tts configure") || !strings.Contains(joined, "tts unload") || !strings.Contains(joined, "tts stop") {
				t.Fatalf("expected fallback TTS CLI calls (configure, unload, stop), got:\n%s", joined)
			}
		})
	}
}

func TestSpeechAndTtsAdoptedLoadPollsDirectHTTPZeroPythonForks(t *testing.T) {
	t.Run("speech", func(t *testing.T) {
		fake := newFakeTool(t)
		keyFile := filepath.Join(fake.state, "speech", "api-key")
		writeSidecarAPIKeyFile(t, keyFile, "speech-load-key")

		var polls atomic.Int32
		var sidecarURL string
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/speech/status" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if r.Header.Get("Authorization") != "Bearer speech-load-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			n := polls.Add(1)
			state := "loading"
			if n >= 3 {
				state = "loaded"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"running":             true,
				"state":               state,
				"base_url":            sidecarURL,
				"key_file":            keyFile,
				"active_model":        "sensevoice-small",
				"engine":              "sherpa-onnx",
				"requested_device":    "cpu",
				"effective_device":    "cpu",
				"keep_loaded_seconds": 900,
			})
		}))
		defer sidecar.Close()
		sidecarURL = sidecar.URL

		writeRuntimeIndexFile(t, fake.state, map[string]any{
			"speech": map[string]any{
				"base_url":     sidecar.URL,
				"status_url":   sidecar.URL + "/v1/speech/status",
				"api_key_file": keyFile,
			},
		})
		fake.write("speech-status.json", speechCatalogStatusDoc(sidecar.URL, keyFile, "loading", "sensevoice-small"))

		lib := NewSpeech(SpeechOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 20 * time.Millisecond,
		})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if initial.Models[0].State != "loading" {
			t.Fatalf("expected initial loading state, got %+v", initial.Models[0])
		}
		before := len(nonEmptyCalls(fake.calls()))

		waitFor(t, "speech adopted load settles over direct HTTP", func() bool {
			snap := speechSnapshot(lib)
			return snap.Available && len(snap.Models) == 2 && snap.Models[0].State == "loaded"
		})
		if polls.Load() < 3 {
			t.Fatalf("expected at least 3 direct HTTP status polls, got %d", polls.Load())
		}
		if after := len(nonEmptyCalls(fake.calls())); after != before {
			t.Fatalf("adopted speech load polling should not fork Python: calls=%v", fake.calls()[before:])
		}
	})

	t.Run("tts", func(t *testing.T) {
		fake := newFakeTool(t)
		keyFile := filepath.Join(fake.state, "tts", "api-key")
		writeSidecarAPIKeyFile(t, keyFile, "tts-load-key")

		var polls atomic.Int32
		var sidecarURL string
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/tts/status" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if r.Header.Get("Authorization") != "Bearer tts-load-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			n := polls.Add(1)
			state := "loading"
			if n >= 3 {
				state = "loaded"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"running":             true,
				"state":               state,
				"base_url":            sidecarURL,
				"key_file":            keyFile,
				"active_model":        "kokoro-v1.1-zh",
				"default_voice":       "zf_001",
				"engine":              "kokoro-onnx",
				"requested_device":    "cpu",
				"effective_device":    "cpu",
				"keep_loaded_seconds": 600,
			})
		}))
		defer sidecar.Close()
		sidecarURL = sidecar.URL

		writeRuntimeIndexFile(t, fake.state, map[string]any{
			"tts": map[string]any{
				"base_url":     sidecar.URL,
				"status_url":   sidecar.URL + "/v1/tts/status",
				"api_key_file": keyFile,
			},
		})
		fake.write("tts-status.json", ttsCatalogStatusDoc(sidecar.URL, keyFile, "loading", "kokoro-v1.1-zh"))

		lib := NewTts(TtsOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 20 * time.Millisecond,
		})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if initial.Models[0].State != "loading" {
			t.Fatalf("expected initial TTS loading state, got %+v", initial.Models[0])
		}
		before := len(nonEmptyCalls(fake.calls()))

		waitFor(t, "TTS adopted load settles over direct HTTP", func() bool {
			snap := ttsSnapshot(lib)
			return snap.Available && len(snap.Models) == 2 && snap.Models[0].State == "loaded"
		})
		if polls.Load() < 3 {
			t.Fatalf("expected at least 3 direct HTTP status polls, got %d", polls.Load())
		}
		if after := len(nonEmptyCalls(fake.calls())); after != before {
			t.Fatalf("adopted TTS load polling should not fork Python: calls=%v", fake.calls()[before:])
		}
	})
}

func TestSpeechPublishCachedIfFreshHardening(t *testing.T) {
	t.Run("active_disk_download_forces_full_refresh_even_when_sidecar_stopped", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("speech-status.json", speechCatalogStatusDoc("", "", "stopped", nil))

		var pubCount atomic.Int32
		lib := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			Publish:      func(wire.LocalSpeechSnapshot) { pubCount.Add(1) },
		})
		defer lib.Close()

		if snap := lib.Refresh(context.Background()); !snap.Available {
			t.Fatalf("initial refresh failed: %+v", snap)
		}
		pubBefore := pubCount.Load()

		// Out-of-band download starts on disk while cached runtime is stopped.
		selfPID := os.Getpid()
		selfIdent := currentTestProcessIdentity(t)
		writeDiskJobFiles(t, fake.state, sidecarKindSpeech, "sensevoice-small", map[string]any{
			"schema":     speechJobSchema,
			"kind":       "download",
			"model":      "sensevoice-small",
			"step":       "download",
			"done_bytes": 100,
			"pid":        selfPID,
		}, selfPID, selfIdent)

		if lib.PublishCachedIfFresh(context.Background()) {
			t.Fatalf("expected PublishCachedIfFresh to return false during active disk download")
		}
		if pubCount.Load() != pubBefore {
			t.Fatalf("expected stale pre-download snapshot not to be republished")
		}
	})

	t.Run("adopted_loading_from_direct_status_starts_reconcile", func(t *testing.T) {
		fake := newFakeTool(t)
		keyFile := filepath.Join(fake.state, "speech", "api-key")
		writeSidecarAPIKeyFile(t, keyFile, "reconcile-key")

		var statusCalls atomic.Int32
		var sidecarURL string
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer reconcile-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			n := statusCalls.Add(1)
			state := "loading"
			if n >= 3 {
				state = "loaded"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"running":             true,
				"state":               state,
				"base_url":            sidecarURL,
				"key_file":            keyFile,
				"active_model":        "sensevoice-small",
				"engine":              "sherpa-onnx",
				"requested_device":    "cpu",
				"effective_device":    "cpu",
				"keep_loaded_seconds": 900,
			})
		}))
		defer sidecar.Close()
		sidecarURL = sidecar.URL

		writeRuntimeIndexFile(t, fake.state, map[string]any{
			"speech": map[string]any{
				"base_url":     sidecar.URL,
				"status_url":   sidecar.URL + "/v1/speech/status",
				"api_key_file": keyFile,
			},
		})
		fake.write("speech-status.json", speechCatalogStatusDoc(sidecar.URL, keyFile, "standby", nil))

		lib := NewSpeech(SpeechOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 20 * time.Millisecond,
		})
		defer lib.Close()

		if snap := lib.Refresh(context.Background()); !snap.Available {
			t.Fatalf("initial refresh failed: %+v", snap)
		}
		beforeCalls := len(nonEmptyCalls(fake.calls()))

		if !lib.PublishCachedIfFresh(context.Background()) {
			t.Fatalf("expected PublishCachedIfFresh to succeed via direct status")
		}
		waitFor(t, "PublishCachedIfFresh started pollAdopted and transitioned to loaded", func() bool {
			snap := speechSnapshot(lib)
			return snap.Available && len(snap.Models) == 2 && snap.Models[0].State == "loaded"
		})
		if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
			t.Fatalf("expected 0 Python forks during PublishCachedIfFresh adopted load reconcile, got %v", fake.calls()[beforeCalls:])
		}
	})

	t.Run("does_not_overwrite_concurrent_unload_commit", func(t *testing.T) {
		fake := newFakeTool(t)
		keyFile := filepath.Join(fake.state, "speech", "api-key")
		writeSidecarAPIKeyFile(t, keyFile, "race-key")

		statusEntered := make(chan struct{})
		releaseStatus := make(chan struct{})
		var sidecarURL string
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer race-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/v1/speech/status":
				close(statusEntered)
				<-releaseStatus
				_ = json.NewEncoder(w).Encode(map[string]any{
					"running":             true,
					"state":               "loaded",
					"base_url":            sidecarURL,
					"key_file":            keyFile,
					"active_model":        "sensevoice-small",
					"engine":              "sherpa-onnx",
					"requested_device":    "cpu",
					"effective_device":    "cpu",
					"keep_loaded_seconds": 900,
				})
			case "/v1/speech/unload":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"running":             true,
					"state":               "standby",
					"base_url":            sidecarURL,
					"key_file":            keyFile,
					"active_model":        nil,
					"engine":              nil,
					"requested_device":    "cpu",
					"effective_device":    nil,
					"keep_loaded_seconds": 900,
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer sidecar.Close()
		sidecarURL = sidecar.URL

		writeRuntimeIndexFile(t, fake.state, map[string]any{
			"speech": map[string]any{
				"base_url":     sidecar.URL,
				"status_url":   sidecar.URL + "/v1/speech/status",
				"api_key_file": keyFile,
			},
		})
		fake.write("speech-status.json", speechCatalogStatusDoc(sidecar.URL, keyFile, "loaded", "sensevoice-small"))

		lib := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		})
		defer lib.Close()

		if snap := lib.Refresh(context.Background()); !snap.Available {
			t.Fatalf("initial refresh failed: %+v", snap)
		}

		done := make(chan bool, 1)
		go func() {
			done <- lib.PublishCachedIfFresh(context.Background())
		}()

		<-statusEntered
		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("expected direct HTTP unload success, got answered=%v refusal=%+v", answered, refusal)
		}
		close(releaseStatus)
		<-done

		cur := speechSnapshot(lib)
		if cur.Runtime == nil || cur.Runtime.State != "standby" || cur.Runtime.ActiveModel != "" {
			t.Fatalf("PublishCachedIfFresh overwrote newer unload commit: %+v", cur.Runtime)
		}
	})
}

func TestSpeechDirectHTTPMutationNotOverwrittenByInFlightRefresh(t *testing.T) {
	fake := newFakeTool(t)
	keyFile := filepath.Join(fake.state, "speech", "api-key")
	writeSidecarAPIKeyFile(t, keyFile, "seq-key")

	var sidecarURL string
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer seq-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/v1/speech/unload" {
			// Mirror real sidecar persistence: speech status now reflects both
			// the standby runtime from unload and the completed download row.
			fake.write("speech-status.json", speechCatalogStatusDoc(sidecarURL, keyFile, "standby", nil))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"running":             true,
				"state":               "standby",
				"base_url":            sidecarURL,
				"key_file":            keyFile,
				"active_model":        nil,
				"requested_device":    "cpu",
				"keep_loaded_seconds": 900,
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer sidecar.Close()
	sidecarURL = sidecar.URL

	writeRuntimeIndexFile(t, fake.state, map[string]any{
		"speech": map[string]any{
			"base_url":     sidecar.URL,
			"status_url":   sidecar.URL + "/v1/speech/status",
			"api_key_file": keyFile,
		},
	})
	// Initial snapshot has sensevoice-small loaded and whisper-large-v3-turbo downloading.
	initialDoc := speechCatalogStatusDoc(sidecar.URL, keyFile, "loaded", "sensevoice-small")
	initialModels := initialDoc["models"].([]any)
	initialModels[1].(map[string]any)["state"] = "downloading"
	initialModels[1].(map[string]any)["download"] = map[string]any{
		"step": "download", "done_bytes": 500, "total_bytes": 1000, "bytes_per_second": 100,
	}
	fake.write("speech-status.json", initialDoc)

	lib := NewSpeech(SpeechOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 10 * time.Second,
	})
	defer lib.Close()

	if snap := lib.Refresh(context.Background()); !snap.Available || snap.Runtime.State != "loaded" || snap.Models[1].State != "downloading" {
		t.Fatalf("expected initial loaded + downloading state, got %+v", snap)
	}

	// Simulate the download finishing on disk before the post-download Refresh runs,
	// while the initial status subprocess still observes the pre-unload loaded state.
	postDownloadDoc := speechCatalogStatusDoc(sidecar.URL, keyFile, "loaded", "sensevoice-small")
	fake.write("speech-status.json", postDownloadDoc)

	// Gate attempt 0 in runFakeSpeechTool after it snapshots the pre-unload
	// "loaded" fixture into memory, then release it after direct HTTP unload.
	waitGate := filepath.Join(fake.state, "speech-status-wait")
	enteredPath := filepath.Join(fake.state, "speech-status-entered")
	if err := os.WriteFile(waitGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(waitGate) })

	beforeCalls := len(nonEmptyCalls(fake.calls()))
	refreshDone := make(chan wire.LocalSpeechSnapshot, 1)
	go func() {
		refreshDone <- lib.Refresh(context.Background())
	}()

	waitFor(t, "speech status attempt 0 snapshotted pre-unload fixture", func() bool {
		_, err := os.Stat(enteredPath)
		return err == nil
	})

	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected direct HTTP unload success, got answered=%v refusal=%+v", answered, refusal)
	}

	// Release attempt 0 so it returns stale "loaded" JSON, gets rejected by
	// mutationSeq, and retries immediately as attempt 1 reading "standby".
	if err := os.Remove(waitGate); err != nil {
		t.Fatal(err)
	}

	got := <-refreshDone
	cur := speechSnapshot(lib)
	if got.Runtime == nil || got.Runtime.State != "standby" || cur.Runtime == nil || cur.Runtime.State != "standby" {
		t.Fatalf("stale in-flight Python Refresh overwrote direct HTTP unload: got=%+v cur=%+v", got.Runtime, cur.Runtime)
	}
	if len(cur.Models) != 2 || cur.Models[1].State != "idle" {
		t.Fatalf("superseded Refresh retry must reconcile catalog transition (downloading -> idle): got %+v", cur.Models)
	}
	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls+2 {
		t.Fatalf("expected initial Refresh plus 1 retry after direct HTTP mutation (want %d calls, got %d): %v", beforeCalls+2, after, fake.calls()[beforeCalls:])
	}
}

func TestFailedSpeechLoadFallsBackToFullRefreshInsteadOfStandbyRuntime(t *testing.T) {
	fake := newFakeTool(t)
	keyFile := filepath.Join(fake.state, "speech", "api-key")
	writeSidecarAPIKeyFile(t, keyFile, "load-fail-key")

	var sidecarURL string
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer load-fail-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/speech/status":
			// Standby sidecar remains alive with error: null.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"running":             true,
				"state":               "standby",
				"base_url":            sidecarURL,
				"key_file":            keyFile,
				"active_model":        nil,
				"requested_device":    "cpu",
				"keep_loaded_seconds": 900,
				"error":               nil,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer sidecar.Close()
	sidecarURL = sidecar.URL

	writeRuntimeIndexFile(t, fake.state, map[string]any{
		"speech": map[string]any{
			"base_url":     sidecar.URL,
			"status_url":   sidecar.URL + "/v1/speech/status",
			"api_key_file": keyFile,
		},
	})
	fake.write("speech-status.json", speechCatalogStatusDoc(sidecar.URL, keyFile, "standby", nil))

	failedDoc := speechCatalogStatusDoc(sidecar.URL, keyFile, "standby", nil)
	models := failedDoc["models"].([]any)
	models[0].(map[string]any)["state"] = "failed"
	models[0].(map[string]any)["error"] = map[string]any{"code": "MODEL_FILES_MISSING", "message": "weights missing"}
	statusAfter, err := json.Marshal(failedDoc)
	if err != nil {
		t.Fatal(err)
	}
	fake.write("speech-load-script.json", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","step":"prepare","model":"sensevoice-small"}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"error","code":"MODEL_FILES_MISSING","message":"weights missing","model":"sensevoice-small"}`)},
		},
		Exit:        1,
		StatusAfter: statusAfter,
	})

	lib := NewSpeech(SpeechOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 20 * time.Millisecond,
	})
	defer lib.Close()

	if snap := lib.Refresh(context.Background()); !snap.Available {
		t.Fatalf("initial refresh failed: %+v", snap)
	}
	beforeCalls := len(nonEmptyCalls(fake.calls()))

	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "sensevoice-small"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected accepted load (progress first), got answered=%v refusal=%+v", answered, refusal)
	}

	// Failed load must fall back to full CLI Refresh and surface MODEL_FILES_MISSING
	// instead of letting the surviving standby sidecar clear the failure.
	waitFor(t, "failed speech load surfaces MODEL_FILES_MISSING via full Refresh", func() bool {
		snap := speechSnapshot(lib)
		return snap.Available && len(snap.Models) > 0 &&
			snap.Models[0].State == "failed" &&
			snap.Models[0].Error != nil &&
			snap.Models[0].Error.Code == "MODEL_FILES_MISSING"
	})
	afterCalls := strings.Join(nonEmptyCalls(fake.calls())[beforeCalls:], "\n")
	if !strings.Contains(afterCalls, "speech status") {
		t.Fatalf("expected full CLI `speech status` after failed load, got:\n%s", afterCalls)
	}
}

func TestEnsureSidecarUsesControlClientHealthAndCustomHealthURL(t *testing.T) {
	fake := newFakeTool(t)
	keyFile := filepath.Join(fake.state, "speech", "api-key")
	writeSidecarAPIKeyFile(t, keyFile, "custom-health-key")

	var customHits atomic.Int32
	var defaultHits atomic.Int32
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/custom-health":
			customHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","state":"standby"}`))
		case "/health":
			defaultHits.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/html-health":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html>not json</html>"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer sidecar.Close()

	writeRuntimeIndexFile(t, fake.state, map[string]any{
		"speech": map[string]any{
			"base_url":     sidecar.URL,
			"health_url":   sidecar.URL + "/custom-health",
			"api_key_file": keyFile,
		},
	})

	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	baseURL, gotKey, err := lib.ensureSidecar(context.Background(), false)
	if err != nil {
		t.Fatalf("ensureSidecar failed with custom health_url: %v", err)
	}
	if baseURL != sidecar.URL || gotKey != keyFile {
		t.Fatalf("unexpected endpoint from ensureSidecar: url=%q key=%q", baseURL, gotKey)
	}
	if customHits.Load() == 0 || defaultHits.Load() != 0 {
		t.Fatalf("expected ensureSidecar to hit /custom-health only (custom=%d default=%d)", customHits.Load(), defaultHits.Load())
	}
	if calls := nonEmptyCalls(fake.calls()); len(calls) != 0 {
		t.Fatalf("expected 0 Python CLI calls when custom health_url is live, got %v", calls)
	}

	// Non-JSON HTML 200 OK must be rejected by sidecarEndpointHealthy.
	htmlEP := sidecarEndpoint{BaseURL: sidecar.URL, HealthURL: sidecar.URL + "/html-health"}
	if lib.sidecarEndpointHealthy(context.Background(), htmlEP) {
		t.Fatalf("expected HTML 200 /health response to be rejected")
	}
}

func TestApplyRuntimePreservesNonRuntimeCatalogErrorsOnRecovery(t *testing.T) {
	now := time.Now()

	speechSnap := &wire.LocalSpeechSnapshot{
		Available: true,
		Config:    &wire.LocalSpeechConfig{ModelID: "sensevoice-small", KeepLoadedSeconds: 900, Language: "auto"},
		Runtime:   &wire.LocalSpeechRuntime{Running: true, State: "error", ActiveModel: "sensevoice-small", KeepLoadedSeconds: 900},
		Models: []wire.LocalSpeechModel{
			{
				ID:    "sensevoice-small",
				State: "failed",
				Error: &wire.LocalSpeechError{Code: "MODEL_FILES_MISSING", Message: "missing weights"},
			},
		},
	}
	standby := &sidecarRuntimePayload{Running: true, State: "standby", RequestedDevice: "cpu", KeepLoadedSeconds: 900}
	if !applySpeechRuntimeToSnapshot(speechSnap, standby, nil, nil, now) {
		t.Fatalf("applySpeechRuntimeToSnapshot returned false")
	}
	if speechSnap.Models[0].State != "failed" || speechSnap.Models[0].Error == nil || speechSnap.Models[0].Error.Code != "MODEL_FILES_MISSING" {
		t.Fatalf("speech non-runtime error was cleared on standby recovery: %+v", speechSnap.Models[0])
	}

	ttsSnap := &wire.LocalTtsSnapshot{
		Available: true,
		Config:    &wire.LocalTtsConfig{ModelID: "kokoro-v1.1-zh", Voice: "zf_001", KeepLoadedSeconds: 600, Language: "auto"},
		Runtime:   &wire.LocalTtsRuntime{Running: true, State: "error", ActiveModel: "kokoro-v1.1-zh", KeepLoadedSeconds: 600},
		Models: []wire.LocalTtsModel{
			{
				ID:    "kokoro-v1.1-zh",
				State: "failed",
				Error: &wire.LocalSpeechError{Code: "DOWNLOAD_FAILED", Message: "corrupt weights"},
			},
		},
	}
	if !applyTtsRuntimeToSnapshot(ttsSnap, standby, nil, nil, now) {
		t.Fatalf("applyTtsRuntimeToSnapshot returned false")
	}
	if ttsSnap.Models[0].State != "failed" || ttsSnap.Models[0].Error == nil || ttsSnap.Models[0].Error.Code != "DOWNLOAD_FAILED" {
		t.Fatalf("TTS non-runtime error was cleared on standby recovery: %+v", ttsSnap.Models[0])
	}
}

func TestDecodeSidecarRuntimePayloadForwardCompatStates(t *testing.T) {
	t.Run("compat_state_maps_unknown_state_without_fallback", func(t *testing.T) {
		raw := []byte(`{
			"running": true,
			"state": "upgrading",
			"compat_state": "loading",
			"active_model": "sensevoice-small",
			"engine": "mlx-audio",
			"requested_device": "gpu",
			"keep_loaded_seconds": 900
		}`)
		rt, outcome, err := decodeSidecarRuntimePayload(raw)
		if err != nil || outcome != sidecarHTTPOK {
			t.Fatalf("decodeSidecarRuntimePayload = (%+v, %v, %v), want sidecarHTTPOK", rt, outcome, err)
		}
		if rt.State != "loading" {
			t.Fatalf("resolved state = %q, want loading", rt.State)
		}
		wireRT, _, _ := mapSpeechRuntimeFromPayload(&rt)
		if wireRT == nil || wireRT.State != "loading" || wireRT.Engine != "mlx-audio" {
			t.Fatalf("mapSpeechRuntimeFromPayload = %+v", wireRT)
		}
	})

	t.Run("non_fatal_unknown_states_preserve_http_fast_path", func(t *testing.T) {
		cases := []struct {
			name string
			body string
			want string
		}{
			{
				name: "running_with_active_model_maps_to_loading",
				body: `{"running":true,"state":"warming_up","active_model":"sensevoice-small","requested_device":"cpu","keep_loaded_seconds":900}`,
				want: "loading",
			},
			{
				name: "running_without_active_model_maps_to_standby",
				body: `{"running":true,"state":"reconfiguring","active_model":null,"requested_device":"cpu","keep_loaded_seconds":900}`,
				want: "standby",
			},
			{
				name: "not_running_maps_to_stopped",
				body: `{"running":false,"state":"draining","requested_device":"cpu","keep_loaded_seconds":900}`,
				want: "stopped",
			},
			{
				name: "with_error_maps_to_error",
				body: `{"running":true,"state":"degraded","error":{"code":"GPU_RESET","message":"reset"},"requested_device":"gpu","keep_loaded_seconds":900}`,
				want: "error",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				rt, outcome, err := decodeSidecarRuntimePayload([]byte(tc.body))
				if err != nil || outcome != sidecarHTTPOK || rt.State != tc.want {
					t.Fatalf("got (state=%q, outcome=%v, err=%v), want (state=%q, sidecarHTTPOK, nil)", rt.State, outcome, err, tc.want)
				}
			})
		}
	})

	t.Run("missing_or_empty_state_still_falls_back_to_cli", func(t *testing.T) {
		for _, raw := range []string{`{}`, `{"running":true,"state":""}`, `{"running":true,"state":"bad\nstate"}`} {
			_, outcome, err := decodeSidecarRuntimePayload([]byte(raw))
			if outcome != sidecarHTTPFallback || err == nil {
				t.Fatalf("raw=%s: got (outcome=%v, err=%v), want sidecarHTTPFallback", raw, outcome, err)
			}
		}
	})
}
