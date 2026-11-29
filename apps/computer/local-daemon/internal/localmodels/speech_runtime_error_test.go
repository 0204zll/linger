package localmodels

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func speechStatusWithRuntime(runtime map[string]any, modelState string) map[string]any {
	return map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"tool_version": "0.1.0.dev64",
		"observed_at":  "2026-11-29T08:00:00Z",
		"config": map[string]any{
			"model_id": "sensevoice-small", "use_gpu": true, "keep_loaded_seconds": 900, "language": "auto",
		},
		"runtime": runtime,
		"models": []any{map[string]any{
			"id": "sensevoice-small", "name": "SenseVoice Small (INT8)", "engine": "sherpa-onnx",
			"languages": []string{"zh", "en"}, "language_count": 2, "quality_rating": "fast-cjk",
			"license": "FunASR-MODEL-LICENSE-1.1", "license_url": "https://example.test/license",
			"disk_size_bytes": 240123904, "vram_estimate_bytes": 0, "ram_estimate_bytes": 629145600,
			"gpu_supported": false, "state": modelState, "active": false, "download": nil, "error": nil,
		}},
	}
}

func speechRuntime(state string, extra map[string]any) map[string]any {
	runtime := map[string]any{
		"running": true, "state": state, "active_model": nil, "engine": nil,
		"requested_device": "gpu", "effective_device": "cpu", "vram_used_bytes": 0, "ram_used_bytes": 0,
		"keep_loaded_seconds": 900, "active_sessions": 0,
	}
	for key, value := range extra {
		runtime[key] = value
	}
	return runtime
}

func mapSpeechDoc(t *testing.T, doc map[string]any) wire.LocalSpeechSnapshot {
	t.Helper()
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	snap, _, _, err := mapSpeechStatus(string(raw), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return snap
}

func TestMapSpeechStatusCopiesRuntimeErrorOntoTheConfiguredModel(t *testing.T) {
	detail := "sensevoice-small worker crashed 2 times in a row with exit status 3221225477: " +
		"The requested API version [28] is not available"
	snap := mapSpeechDoc(t, speechStatusWithRuntime(speechRuntime("error", map[string]any{
		"error": map[string]any{"code": "RUNTIME_ERROR", "message": detail},
	}), "idle"))
	model := snap.Models[0]
	if model.State != "idle" {
		t.Fatalf("model state = %q, want idle so TeamHub keeps routing to it", model.State)
	}
	if model.Error == nil || model.Error.Code != "RUNTIME_ERROR" || model.Error.Message != detail {
		t.Fatalf("model error = %+v, want the runtime's detail", model.Error)
	}
}

func TestMapSpeechStatusNamesARuntimeErrorWithoutDetail(t *testing.T) {
	snap := mapSpeechDoc(t, speechStatusWithRuntime(speechRuntime("error", nil), "idle"))
	if snap.Models[0].Error == nil || snap.Models[0].Error.Code != "RUNTIME_ERROR" || snap.Models[0].Error.Message == "" {
		t.Fatalf("model error = %+v, want a RUNTIME_ERROR from an older kit's bare error state", snap.Models[0].Error)
	}
}

func TestMapSpeechStatusLeavesModelsAloneWhileTheRuntimeIsHealthy(t *testing.T) {
	snap := mapSpeechDoc(t, speechStatusWithRuntime(speechRuntime("standby", nil), "idle"))
	if snap.Models[0].Error != nil {
		t.Fatalf("model error = %+v, want none", snap.Models[0].Error)
	}
}

// A sidecar that fails transcription must not leave the last standby snapshot
// on screen: the first failure publishes a fresh one, and the next success
// publishes the recovery.
func TestTranscribeFailurePublishesAFreshSnapshotOncePerStreak(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "speech.key")
	if err := os.WriteFile(keyFile, []byte("token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var failing atomic.Bool
	failing.Store(true)
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/audio/transcriptions":
			if failing.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":{"code":"RUNTIME_ERROR","message":"worker exited"}}`))
				return
			}
			_, _ = w.Write([]byte(`{"text":"ok","requested_device":"gpu","effective_device":"cpu"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer sidecar.Close()

	fake := newFakeTool(t)
	fake.write("speech-status.json", speechStatusWithRuntime(speechRuntime("error", map[string]any{
		"base_url": sidecar.URL, "key_file": keyFile,
	}), "idle"))
	fake.write("speech-start.json", map[string]any{
		"schema":  "localmodels.speech-runtime/v1",
		"runtime": map[string]any{"running": true, "state": "standby", "base_url": sidecar.URL, "key_file": keyFile},
	})

	var mu sync.Mutex
	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool: &fake.tool, Environment: fakeSpeechEnv(), JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish: func(s wire.LocalSpeechSnapshot) {
			mu.Lock()
			published = append(published, s)
			mu.Unlock()
		},
	})
	defer lib.Close()
	publishedCount := func() int {
		mu.Lock()
		defer mu.Unlock()
		return len(published)
	}
	request := SpeechTranscribeRequest{
		ModelID:        "sensevoice-small",
		AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt ")),
	}

	for range 3 {
		if _, err := lib.Transcribe(context.Background(), request); err == nil {
			t.Fatal("Transcribe succeeded against a failing sidecar")
		}
	}
	waitFor(t, "the failure snapshot", func() bool { return publishedCount() >= 1 })
	time.Sleep(100 * time.Millisecond)
	if got := publishedCount(); got != 1 {
		t.Fatalf("published %d snapshots for one failure streak, want 1", got)
	}
	mu.Lock()
	failed := published[0]
	mu.Unlock()
	if failed.Runtime == nil || failed.Runtime.State != "error" || failed.Models[0].Error == nil {
		t.Fatalf("failure snapshot = %+v, want the runtime error on the model", failed)
	}

	failing.Store(false)
	if _, err := lib.Transcribe(context.Background(), request); err != nil {
		t.Fatalf("Transcribe after recovery: %v", err)
	}
	waitFor(t, "the recovery snapshot", func() bool { return publishedCount() >= 2 })
}

func TestMapSpeechStatusReplacesTheKitsBareRuntimeErrorButKeepsItsOwnFailures(t *testing.T) {
	runtime := speechRuntime("error", map[string]any{
		"active_model": "sensevoice-small",
		"error":        map[string]any{"code": "RUNTIME_ERROR", "message": "worker exited with status 3221225477"},
	})
	doc := speechStatusWithRuntime(runtime, "failed")
	model := doc["models"].([]any)[0].(map[string]any)
	model["error"] = map[string]any{"code": "RUNTIME_ERROR", "message": "speech runtime reported an error"}
	if got := mapSpeechDoc(t, doc).Models[0].Error; got == nil || got.Message != "worker exited with status 3221225477" {
		t.Fatalf("model error = %+v, want the runtime's detail over the kit's bare RUNTIME_ERROR", got)
	}

	model["error"] = map[string]any{"code": "DOWNLOAD_FAILED", "message": "network unreachable"}
	if got := mapSpeechDoc(t, doc).Models[0].Error; got == nil || got.Code != "DOWNLOAD_FAILED" {
		t.Fatalf("model error = %+v, want the kit's own failure kept", got)
	}
}

// A kit that starts after the action's answer deadline (a slow interpreter
// start or host probe) keeps downloading; its snapshots must still be
// published so Web sees the download instead of a model that never moved.
func TestSpeechDownloadPastTheDeadlineStillPublishesSnapshots(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status())
	fake.write("speech-status.json", speechStatusWithRuntime(speechRuntime("standby", nil), "absent"))
	if err := os.WriteFile(filepath.Join(fake.state, "speech-download-start-delay-ms"), []byte("600"), 0o600); err != nil {
		t.Fatal(err)
	}
	var published atomic.Int32
	lib := NewSpeech(SpeechOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: time.Hour,
		Publish:          func(wire.LocalSpeechSnapshot) { published.Add(1) },
	})
	defer lib.Close()

	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "sensevoice-small"}, time.Now().Add(150*time.Millisecond))
	if answered || refusal != nil {
		t.Fatalf("Act = (%+v, %v), want an unanswered action past the deadline", refusal, answered)
	}
	// One snapshot when supervision starts and one when the kit exits.
	waitFor(t, "snapshots of the download that missed its deadline", func() bool {
		return published.Load() >= 2
	})
}
