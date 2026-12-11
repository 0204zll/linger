package localmodels

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func makeTinyWav(sampleRate uint32, pcmBytes int) []byte {
	wav := make([]byte, 44+pcmBytes)
	copy(wav[0:4], "RIFF")
	binary.LittleEndian.PutUint32(wav[4:8], uint32(36+pcmBytes))
	copy(wav[8:12], "WAVE")
	copy(wav[12:16], "fmt ")
	binary.LittleEndian.PutUint32(wav[16:20], 16)
	binary.LittleEndian.PutUint16(wav[20:22], 1)
	binary.LittleEndian.PutUint16(wav[22:24], 1)
	binary.LittleEndian.PutUint32(wav[24:28], sampleRate)
	binary.LittleEndian.PutUint32(wav[28:32], sampleRate*2)
	binary.LittleEndian.PutUint16(wav[32:34], 2)
	binary.LittleEndian.PutUint16(wav[34:36], 16)
	copy(wav[36:40], "data")
	binary.LittleEndian.PutUint32(wav[40:44], uint32(pcmBytes))
	return wav
}

func TestTtsLibraryGracefulUnsupportedWhenSubcommandMissing(t *testing.T) {
	fake := newFakeTool(t)
	oldStatus := status()
	oldStatus["tool_version"] = "0.1.0.dev65"
	fake.write("status.json", oldStatus)
	if err := os.WriteFile(filepath.Join(fake.state, "tts-exit"), []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "tts-help-exit"), []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var published []wire.LocalTtsSnapshot
	lib := NewTts(TtsOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish:      func(s wire.LocalTtsSnapshot) { published = append(published, s) },
	})
	defer lib.Close()

	snap := lib.Refresh(context.Background())
	if snap.Available {
		t.Fatalf("expected unavailable snapshot, got %+v", snap)
	}
	if snap.Reason == nil || snap.Reason.Code != CodeTtsUnsupported {
		t.Fatalf("expected TTS_UNSUPPORTED, got %+v", snap.Reason)
	}
	if !strings.Contains(snap.Reason.Detail, "0.1.0.dev65") {
		t.Fatalf("expected version detail, got %q", snap.Reason.Detail)
	}
	if len(published) != 1 {
		t.Fatalf("expected 1 published snapshot, got %d", len(published))
	}

	refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionUnload}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != CodeTtsUnsupported {
		t.Fatalf("expected TTS_UNSUPPORTED refusal on Act, got answered=%v refusal=%+v", answered, refusal)
	}

	_, err := lib.Synthesize(context.Background(), TtsSynthesizeRequest{Input: "Hello"})
	var ttsErr *TtsSynthesizeError
	if !errors.As(err, &ttsErr) || ttsErr.Code != CodeTtsUnsupported {
		t.Fatalf("expected TTS_UNSUPPORTED synthesize error, got %v", err)
	}
}

func TestTtsLibraryNewerKitFailureReportsToolFailed(t *testing.T) {
	fake := newFakeTool(t)
	newStatus := status()
	newStatus["tool_version"] = "0.1.0.dev70"
	fake.write("status.json", newStatus)
	if err := os.WriteFile(filepath.Join(fake.state, "tts-exit"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "tts-stderr"), []byte("internal runtime error\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	lib := NewTts(TtsOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	snap := lib.Refresh(context.Background())
	if snap.Available || snap.Reason == nil || snap.Reason.Code != CodeToolFailed {
		t.Fatalf("expected TOOL_FAILED when tts --help succeeds, got %+v", snap.Reason)
	}
}

func TestTtsLibraryStatusActionsAndSynthesize(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "tts.key")
	if err := os.WriteFile(keyFile, []byte("secret-tts-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	wav := makeTinyWav(24000, 4800)
	var mu sync.Mutex
	var lastAuth string
	var lastBody map[string]any
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/v1/audio/speech":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			lastAuth = r.Header.Get("Authorization")
			lastBody = body
			mu.Unlock()
			w.Header().Set("Content-Type", "audio/wav")
			w.Header().Set("X-Audio-Seconds", "0.10")
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-TTS-Model", "kokoro-v1.1-zh")
			w.Header().Set("X-TTS-Voice", "zf_001")
			w.Header().Set("X-TTS-Requested-Device", "cpu")
			w.Header().Set("X-TTS-Effective-Device", "cpu")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(wav)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer sidecar.Close()

	fake := newFakeTool(t)
	fake.write("tts-status.json", map[string]any{
		"schema":       ttsStatusSchema,
		"tool_version": "0.1.0.dev70",
		"observed_at":  "2026-12-01T12:00:00Z",
		"config": map[string]any{
			"model_id":            "kokoro-v1.1-zh",
			"voice":               "zf_001",
			"speed":               1.1,
			"response_format":     "wav",
			"use_gpu":             false,
			"keep_loaded_seconds": 600,
			"language":            "zh",
		},
		"runtime": map[string]any{
			"running":             true,
			"state":               "loaded",
			"base_url":            sidecar.URL,
			"key_file":            keyFile,
			"active_model":        "kokoro-v1.1-zh",
			"default_voice":       "zf_001",
			"engine":              "sherpa-onnx",
			"requested_device":    "cpu",
			"effective_device":    "cpu",
			"vram_used_bytes":     0,
			"ram_used_bytes":      390000000,
			"keep_loaded_seconds": 600,
			"active_sessions":     0,
		},
		"models": []any{
			map[string]any{
				"id":                  "kokoro-v1.1-zh",
				"name":                "Kokoro-82M v1.1-zh",
				"engine":              "sherpa-onnx",
				"languages":           []string{"zh", "en"},
				"language_count":      2,
				"license":             "Apache-2.0",
				"license_url":         "https://www.apache.org/licenses/LICENSE-2.0",
				"opt_in_only":         false,
				"disk_size_bytes":     394264576,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  390000000,
				"gpu_supported":       false,
				"streaming":           false,
				"sample_rate":         24000,
				"supports_clone":      false,
				"default_voice":       "zf_001",
				"voice_count":         103,
				"voices": []any{
					map[string]any{"id": "zf_001", "name": "Xiaobei", "language": "zh", "gender": "female"},
				},
				"state":  "loaded",
				"active": true,
			},
			map[string]any{
				"id":                  "moss-tts-nano-100m",
				"name":                "MOSS-TTS-Nano-100M",
				"engine":              "onnxruntime",
				"languages":           []string{"zh", "en"},
				"language_count":      2,
				"license":             "MOSS-TTS-Nano-License",
				"license_url":         "https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano",
				"commercial_notice":   "Review MOSS-TTS-Nano license terms before commercial use.",
				"opt_in_only":         true,
				"disk_size_bytes":     717225984,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  700000000,
				"gpu_supported":       false,
				"streaming":           true,
				"sample_rate":         48000,
				"supports_clone":      false,
				"default_voice":       "Junhao",
				"voice_count":         9,
				"voices": []any{
					map[string]any{"id": "Junhao", "name": "Junhao", "language": "zh", "gender": "male"},
					map[string]any{"id": "Ava", "name": "Ava", "language": "en", "gender": "female"},
				},
				"state":  "absent",
				"active": false,
			},
			map[string]any{
				"id":                  "qwen3-tts-0.6b-customvoice",
				"name":                "Qwen3-TTS 0.6B",
				"engine":              "speech.cpp",
				"languages":           []string{"zh", "en", "ja", "ko"},
				"language_count":      10,
				"license":             "Apache-2.0",
				"license_url":         "https://www.apache.org/licenses/LICENSE-2.0",
				"opt_in_only":         false,
				"disk_size_bytes":     1213328261,
				"vram_estimate_bytes": 1213328261,
				"ram_estimate_bytes":  1500000000,
				"gpu_supported":       true,
				"streaming":           true,
				"sample_rate":         24000,
				"supports_clone":      false,
				"default_voice":       "vivian",
				"voice_count":         9,
				"voices": []any{
					map[string]any{"id": "vivian", "name": "Vivian", "language": "zh", "gender": "female"},
				},
				"state":  "absent",
				"active": false,
			},
		},
	})

	lib := NewTts(TtsOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		HTTPClient:   sidecar.Client(),
	})
	defer lib.Close()

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 3 || snap.Models[0].ID != "kokoro-v1.1-zh" {
		t.Fatalf("unexpected tts snapshot: %+v", snap)
	}
	if len(snap.Models[0].Voices) != 1 || snap.Models[0].Voices[0].ID != "zf_001" {
		t.Fatalf("expected voices mapped, got %+v", snap.Models[0].Voices)
	}
	moss := snap.Models[1]
	if moss.ID != "moss-tts-nano-100m" || moss.Engine != "onnxruntime" || moss.OptInOnly == nil || !*moss.OptInOnly || moss.CommercialNotice == "" {
		t.Fatalf("expected MOSS opt_in_only and commercial_notice mapped, got %+v", moss)
	}
	if moss.SampleRate == nil || *moss.SampleRate != 48000 {
		t.Fatalf("expected MOSS 48kHz sample rate, got %+v", moss.SampleRate)
	}
	qwen := snap.Models[2]
	if qwen.ID != "qwen3-tts-0.6b-customvoice" || qwen.Engine != "speech.cpp" || qwen.OptInOnly == nil || *qwen.OptInOnly {
		t.Fatalf("expected Qwen3-TTS CustomVoice mapped, got %+v", qwen)
	}

	speed := 1.15
	res, err := lib.Synthesize(context.Background(), TtsSynthesizeRequest{
		Input:   "Hello Linger",
		ModelID: "kokoro-v1.1-zh",
		Voice:   "zf_001",
		Speed:   &speed,
	})
	if err != nil {
		t.Fatalf("Synthesize failed: %v", err)
	}
	decoded, err := base64.StdEncoding.DecodeString(res.AudioWavBase64)
	if err != nil || len(decoded) != len(wav) {
		t.Fatalf("unexpected decoded wav len=%d err=%v", len(decoded), err)
	}
	if res.SampleRate != 24000 || res.Model != "kokoro-v1.1-zh" || res.Voice != "zf_001" {
		t.Fatalf("unexpected synthesize metadata: %+v", res)
	}

	mu.Lock()
	defer mu.Unlock()
	if lastAuth != "Bearer secret-tts-token" {
		t.Fatalf("expected bearer token auth, got %q", lastAuth)
	}
	if lastBody["input"] != "Hello Linger" || lastBody["voice"] != "zf_001" {
		t.Fatalf("unexpected sidecar body: %+v", lastBody)
	}

	// Refusal event on unknown model.
	refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionRemove, Model: "bad-model"}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "MODEL_UNKNOWN" {
		t.Fatalf("expected MODEL_UNKNOWN refusal, got answered=%v refusal=%+v", answered, refusal)
	}
}

func TestTtsLibraryLoadCoalescingSupersedeUnloadAndConcurrentSynthesize(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "tts.key")
	if err := os.WriteFile(keyFile, []byte("secret-tts-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	wav := makeTinyWav(24000, 120)
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/audio/speech":
			w.Header().Set("Content-Type", "audio/wav")
			w.Header().Set("X-TTS-Sample-Rate", "24000")
			w.Header().Set("X-TTS-Model", "qwen3-tts-0.6b-customvoice")
			w.Header().Set("X-TTS-Voice", "vivian")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(wav)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer sidecar.Close()

	fake := newFakeTool(t)
	fake.write("tts-load-hold-model", "kokoro-v1.1-zh")
	fake.write("tts-start.json", map[string]any{
		"schema":   ttsRuntimeSchema,
		"base_url": sidecar.URL,
		"key_file": keyFile,
	})
	fake.write("tts-status.json", map[string]any{
		"schema":       ttsStatusSchema,
		"tool_version": "0.1.0.dev102",
		"observed_at":  "2026-12-02T12:00:00Z",
		"runtime": map[string]any{
			"running":             true,
			"state":               "loaded",
			"base_url":            sidecar.URL,
			"key_file":            keyFile,
			"active_model":        "qwen3-tts-0.6b-customvoice",
			"requested_device":    "gpu",
			"effective_device":    "metal",
			"vram_used_bytes":     0,
			"ram_used_bytes":      390000000,
			"keep_loaded_seconds": 600,
			"active_sessions":     0,
		},
		"models": []any{},
	})

	lib := NewTts(TtsOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		HTTPClient:       sidecar.Client(),
		ProgressInterval: 20 * time.Millisecond,
	})
	defer lib.Close()

	// 1. Start a held load of kokoro-v1.1-zh.
	useGPU := false
	ref, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionLoad, Model: "kokoro-v1.1-zh", UseGPU: &useGPU}, time.Now().Add(5*time.Second))
	if !answered || ref != nil {
		t.Fatalf("first load failed: answered=%v ref=%+v", answered, ref)
	}

	// 2. Duplicate load for the exact same model+useGPU coalesces without spawning a second load.
	ref, answered = lib.Act(context.Background(), TtsAction{Name: TtsActionLoad, Model: "kokoro-v1.1-zh", UseGPU: &useGPU}, time.Now().Add(5*time.Second))
	if !answered || ref != nil {
		t.Fatalf("duplicate load failed: answered=%v ref=%+v", answered, ref)
	}

	// 3. Switch to a distinct model while kokoro is still loading: must kill superseded load and run unload before loading qwen.
	gpuTrue := true
	ref, answered = lib.Act(context.Background(), TtsAction{Name: TtsActionLoad, Model: "qwen3-tts-0.6b-customvoice", UseGPU: &gpuTrue}, time.Now().Add(5*time.Second))
	if !answered || ref != nil {
		t.Fatalf("superseded switch load failed: answered=%v ref=%+v", answered, ref)
	}

	// 4. Explicit unload must clear sidecar cache so next Synthesize restarts via `tts start`.
	fake.write("tts-status.json", map[string]any{
		"schema":       ttsStatusSchema,
		"tool_version": "0.1.0.dev102",
		"observed_at":  "2026-12-02T12:00:05Z",
		"runtime": map[string]any{
			"running":             false,
			"state":               "stopped",
			"requested_device":    "cpu",
			"vram_used_bytes":     0,
			"ram_used_bytes":      0,
			"keep_loaded_seconds": 600,
			"active_sessions":     0,
		},
		"models": []any{},
	})
	lib.mu.Lock()
	lib.sidecarBaseURL = sidecar.URL
	lib.sidecarKeyFile = keyFile
	lib.mu.Unlock()
	ref, answered = lib.Act(context.Background(), TtsAction{Name: TtsActionUnload}, time.Now().Add(5*time.Second))
	if !answered || ref != nil {
		t.Fatalf("unload failed: answered=%v ref=%+v", answered, ref)
	}
	lib.mu.Lock()
	if lib.sidecarBaseURL != "" || lib.sidecarKeyFile != "" || lib.lastLoadedModel != "" {
		lib.mu.Unlock()
		t.Fatalf("expected unload to clear sidecar cache and lastLoadedModel")
	}
	lib.mu.Unlock()

	// 5. Concurrent Synthesize + Configure + Refresh under -race.
	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := lib.Synthesize(context.Background(), TtsSynthesizeRequest{
				Input:   "Concurrent synthesis check",
				ModelID: "qwen3-tts-0.6b-customvoice",
				Voice:   "vivian",
			})
			if err != nil {
				errs <- err
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = lib.Act(context.Background(), TtsAction{Name: TtsActionConfigure, Voice: "vivian"}, time.Now().Add(5*time.Second))
	}()
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent synthesize error: %v", err)
	}

	callsBytes, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
	if err != nil {
		t.Fatalf("read calls.log: %v", err)
	}
	calls := string(callsBytes)
	kokoroLoadCount := strings.Count(calls, "tts load kokoro-v1.1-zh")
	if kokoroLoadCount != 1 {
		t.Fatalf("expected duplicate kokoro load to coalesce to 1 call, got %d in:\n%s", kokoroLoadCount, calls)
	}
	unloadIdx := strings.Index(calls, "tts unload")
	qwenLoadIdx := strings.Index(calls, "tts load qwen3-tts-0.6b-customvoice")
	if unloadIdx == -1 || qwenLoadIdx == -1 || unloadIdx > qwenLoadIdx {
		t.Fatalf("expected unload before switching to qwen3-tts-0.6b-customvoice, calls:\n%s", calls)
	}
	if !strings.Contains(calls, "tts start") {
		t.Fatalf("expected Synthesize after unload to call tts start, calls:\n%s", calls)
	}
}

func TestTtsLibraryPopulatesAndCachesCatalogVoicesWhenStatusOmitsVoices(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("tts-status.json", map[string]any{
		"schema":       ttsStatusSchema,
		"observed_at":  "2026-12-02T13:00:00Z",
		"tool_version": "0.1.0.dev103",
		"models": []any{
			map[string]any{
				"id":                  "moss-tts-nano-100m",
				"name":                "MOSS-TTS-Nano 100M",
				"engine":              "onnxruntime",
				"languages":           []string{"zh", "en"},
				"language_count":      2,
				"license":             "Apache-2.0",
				"license_url":         "https://example.invalid/moss",
				"opt_in_only":         true,
				"disk_size_bytes":     716558907,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  1610612736,
				"gpu_supported":       false,
				"supports_streaming":  true,
				"sample_rate":         48000,
				"default_voice":       "Junhao",
				"voice_count":         2,
				"state":               "idle",
				"active":              false,
			},
		},
	})
	fake.write("tts-voices-moss-tts-nano-100m.json", map[string]any{
		"schema": ttsVoicesSchema,
		"ok":     true,
		"model":  "moss-tts-nano-100m",
		"voices": []any{
			map[string]any{"id": "Junhao", "name": "Junhao", "language": "zh", "gender": "male"},
			map[string]any{"id": "Ava", "name": "Ava", "language": "en", "gender": "female"},
		},
	})

	lib := NewTts(TtsOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	first := lib.Refresh(context.Background())
	if !first.Available || len(first.Models) != 1 {
		t.Fatalf("unexpected first snapshot: %+v", first)
	}
	if first.Models[0].Streaming == nil || !*first.Models[0].Streaming {
		t.Fatalf("expected supports_streaming to map onto Streaming, got %+v", first.Models[0].Streaming)
	}
	if len(first.Models[0].Voices) != 2 || first.Models[0].Voices[0].ID != "Junhao" || first.Models[0].Voices[1].ID != "Ava" {
		t.Fatalf("expected catalog voices populated from tts voices, got %+v", first.Models[0].Voices)
	}

	// Second Refresh reuses cached voices without calling `tts voices` again.
	second := lib.Refresh(context.Background())
	if len(second.Models) != 1 || len(second.Models[0].Voices) != 2 {
		t.Fatalf("expected cached voices on second refresh, got %+v", second.Models)
	}
	callsBytes, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
	if err != nil {
		t.Fatalf("read calls.log: %v", err)
	}
	voiceCalls := strings.Count(string(callsBytes), "tts voices")
	if voiceCalls != 1 {
		t.Fatalf("expected exactly 1 tts voices call across 2 refreshes, got %d in:\n%s", voiceCalls, string(callsBytes))
	}
}

func TestTtsLibrarySynthesizeStreamChunksAlignmentAndCancel(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "tts.key")
	if err := os.WriteFile(keyFile, []byte("stream-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	holdBlock := make(chan struct{})
	var seenContextID string
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/audio/speech":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["stream"] != true || body["response_format"] != "pcm" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if ctxID, ok := body["context_id"].(string); ok && ctxID != "" {
				seenContextID = ctxID
			}
			w.Header().Set("Content-Type", "audio/pcm")
			w.Header().Set("X-Audio-Sample-Rate", "48000")
			w.Header().Set("X-TTS-Model", "moss-tts-nano-100m")
			w.Header().Set("X-TTS-Voice", "Zhiming")
			w.Header().Set("X-TTS-Requested-Device", "cpu")
			w.Header().Set("X-TTS-Effective-Device", "cpu")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)

			// Write odd-byte slices (3 + 5 = 8 bytes = 4 PCM16 samples) to verify
			// sample-boundary carry alignment across HTTP reads.
			_, _ = w.Write([]byte{1, 2, 3})
			if flusher != nil {
				flusher.Flush()
			}
			if body["input"] == "cancel-me" {
				select {
				case <-r.Context().Done():
				case <-holdBlock:
				}
				return
			}
			_, _ = w.Write([]byte{4, 5, 6, 7, 8})
			if flusher != nil {
				flusher.Flush()
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer func() {
		close(holdBlock)
		sidecar.Close()
	}()

	fake := newFakeTool(t)
	lib := NewTts(TtsOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		HTTPClient:   sidecar.Client(),
	})
	defer lib.Close()
	lib.mu.Lock()
	lib.sidecarBaseURL = sidecar.URL
	lib.sidecarKeyFile = keyFile
	lib.mu.Unlock()

	var received []byte
	var chunkSizes []int
	var firstMeta TtsStreamMeta
	res, err := lib.SynthesizeStream(context.Background(), TtsSynthesizeRequest{
		Input:     "Stream alignment test",
		ModelID:   "moss-tts-nano-100m",
		Voice:     "Zhiming",
		ContextID: "vs_ctx_1:turn_1",
	}, func(meta TtsStreamMeta, pcm []byte) error {
		if len(chunkSizes) == 0 {
			firstMeta = meta
		}
		if len(pcm)%2 != 0 {
			t.Fatalf("emitted unaligned PCM chunk len=%d", len(pcm))
		}
		chunkSizes = append(chunkSizes, len(pcm))
		received = append(received, pcm...)
		return nil
	})
	if err != nil {
		t.Fatalf("SynthesizeStream failed: %v", err)
	}
	if firstMeta.SampleRate != 48000 || firstMeta.Model != "moss-tts-nano-100m" || firstMeta.Voice != "Zhiming" {
		t.Fatalf("unexpected stream metadata: %+v", firstMeta)
	}
	if string(received) != string([]byte{1, 2, 3, 4, 5, 6, 7, 8}) {
		t.Fatalf("expected reassembled PCM bytes [1..8], got %v (chunks=%v)", received, chunkSizes)
	}
	if res.TotalBytes != 8 || res.SampleRate != 48000 || res.ChunkCount != uint64(len(chunkSizes)) {
		t.Fatalf("unexpected stream result: %+v", res)
	}
	if seenContextID != "vs_ctx_1:turn_1" {
		t.Fatalf("expected sidecar context_id vs_ctx_1:turn_1, got %q", seenContextID)
	}

	// Verify mid-stream cancel unblocks resp.Body.Read promptly.
	cancelCtx, cancel := context.WithCancel(context.Background())
	gotFirst := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, streamErr := lib.SynthesizeStream(cancelCtx, TtsSynthesizeRequest{
			Input:   "cancel-me",
			ModelID: "moss-tts-nano-100m",
			Voice:   "Zhiming",
		}, func(_ TtsStreamMeta, _ []byte) error {
			select {
			case <-gotFirst:
			default:
				close(gotFirst)
			}
			return nil
		})
		done <- streamErr
	}()
	select {
	case <-gotFirst:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first streamed PCM chunk")
	}
	cancel()
	select {
	case streamErr := <-done:
		if !errors.Is(streamErr, context.Canceled) {
			t.Fatalf("expected context.Canceled after cancel, got %v", streamErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("SynthesizeStream did not stop promptly on context cancel")
	}
}

func TestTtsStreamingDownloadAndLoadTailJSONLWithZeroMidFlightStatusPolls(t *testing.T) {
	statusDoc := func(modelState, runtimeState, activeModel string) map[string]any {
		var activePtr any
		if activeModel != "" {
			activePtr = activeModel
		}
		return map[string]any{
			"schema":       ttsStatusSchema,
			"tool_version": "0.1.0.dev103",
			"observed_at":  "2026-12-02T12:00:00Z",
			"runtime": map[string]any{
				"running":             runtimeState != "stopped",
				"state":               runtimeState,
				"active_model":        activePtr,
				"requested_device":    "cpu",
				"vram_used_bytes":     0,
				"ram_used_bytes":      0,
				"keep_loaded_seconds": 600,
				"active_sessions":     0,
			},
			"models": []any{map[string]any{
				"id":                  "kokoro-v1.1-zh",
				"name":                "Kokoro-82M v1.1-zh",
				"engine":              "sherpa-onnx",
				"languages":           []string{"zh", "en"},
				"language_count":      2,
				"license":             "Apache-2.0",
				"license_url":         "https://www.apache.org/licenses/LICENSE-2.0",
				"disk_size_bytes":     2000,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  2000,
				"gpu_supported":       false,
				"state":               modelState,
				"active":              activeModel == "kokoro-v1.1-zh",
			}},
		}
	}

	countStatusCalls := func(state string) int {
		raw, _ := os.ReadFile(filepath.Join(state, "calls.log"))
		count := 0
		for _, line := range strings.Split(string(raw), "\n") {
			if strings.HasPrefix(line, "tts status ") {
				count++
			}
		}
		return count
	}

	t.Run("download tails JSONL progress with zero mid-flight status polls", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("tts-status.json", statusDoc("absent", "stopped", ""))

		afterBytes, err := json.Marshal(statusDoc("idle", "stopped", ""))
		if err != nil {
			t.Fatal(err)
		}
		gate1 := filepath.Join(fake.state, "tts-dl-gate-1")
		gate2 := filepath.Join(fake.state, "tts-dl-gate-2")
		if err := os.WriteFile(gate1, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(gate2, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = os.Remove(gate1)
			_ = os.Remove(gate2)
		}()

		fake.write("tts-download-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"download","done_bytes":400,"total_bytes":2000,"bytes_per_second":1000,"source":"modelscope","connections":2}`)},
				{WaitFile: "tts-dl-gate-1", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"verify","done_bytes":2000,"total_bytes":2000,"bytes_per_second":0,"source":"modelscope","connections":0}`)},
				{WaitFile: "tts-dl-gate-2", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"result","ok":true,"model":"kokoro-v1.1-zh","detail":"downloaded"}`)},
			},
			StatusAfter: afterBytes,
			Exit:        0,
		})

		var pubMu sync.Mutex
		var published []wire.LocalTtsSnapshot
		lib := NewTts(TtsOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 40 * time.Millisecond,
			Publish: func(s wire.LocalTtsSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || len(initial.Models) != 1 || initial.Models[0].State != "absent" {
			t.Fatalf("unexpected initial snapshot: %+v", initial)
		}
		statusBefore := countStatusCalls(fake.state)

		refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionDownload, Model: "kokoro-v1.1-zh"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("download Act = (%+v, %v), want (nil, true)", refusal, answered)
		}

		waitFor(t, "first tts JSONL download progress", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "downloading" && s.Models[0].Download != nil && s.Models[0].Download.DoneBytes == 400 && s.Models[0].Download.Source == "modelscope" {
					return true
				}
			}
			return false
		})

		time.Sleep(180 * time.Millisecond)
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight tts status polls during download = %d, want 0", got)
		}

		_ = os.Remove(gate1)
		waitFor(t, "verify step progress from tts JSONL", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "downloading" && s.Models[0].Download != nil && s.Models[0].Download.Step == "verify" && s.Models[0].Download.DoneBytes == 2000 {
					return true
				}
			}
			return false
		})
		time.Sleep(120 * time.Millisecond)
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight tts status polls during verify = %d, want 0", got)
		}

		_ = os.Remove(gate2)
		waitFor(t, "final reconciled idle tts snapshot", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			last := published[len(published)-1]
			return len(last.Models) == 1 && last.Models[0].State == "idle"
		})
		if got := countStatusCalls(fake.state) - statusBefore; got != 1 {
			t.Fatalf("final tts status polls after download exit = %d, want 1", got)
		}
	})

	t.Run("load tails JSONL progress with zero mid-flight status polls", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("tts-status.json", statusDoc("idle", "standby", ""))

		afterBytes, err := json.Marshal(statusDoc("loaded", "loaded", "kokoro-v1.1-zh"))
		if err != nil {
			t.Fatal(err)
		}
		gate := filepath.Join(fake.state, "tts-load-gate")
		if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Remove(gate) }()

		fake.write("tts-load-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"prepare","detail":"verifying weights"}`)},
				{WaitFile: "tts-load-gate", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"result","ok":true,"model":"kokoro-v1.1-zh","detail":"loaded"}`)},
			},
			StatusAfter: afterBytes,
			Exit:        0,
		})

		var pubMu sync.Mutex
		var published []wire.LocalTtsSnapshot
		lib := NewTts(TtsOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 40 * time.Millisecond,
			Publish: func(s wire.LocalTtsSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		lib.Refresh(context.Background())
		statusBefore := countStatusCalls(fake.state)

		refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionLoad, Model: "kokoro-v1.1-zh"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("load Act = (%+v, %v), want (nil, true)", refusal, answered)
		}

		waitFor(t, "loading state from tts JSONL", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "loading" && s.Runtime != nil && s.Runtime.State == "loading" && s.Runtime.ActiveModel == "kokoro-v1.1-zh" {
					return true
				}
			}
			return false
		})

		time.Sleep(180 * time.Millisecond)
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight tts status polls during load = %d, want 0", got)
		}

		_ = os.Remove(gate)
		waitFor(t, "final reconciled loaded tts snapshot", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			last := published[len(published)-1]
			return len(last.Models) == 1 && last.Models[0].State == "loaded"
		})
		if got := countStatusCalls(fake.state) - statusBefore; got != 1 {
			t.Fatalf("final tts status polls after load exit = %d, want 1", got)
		}
	})

	t.Run("throttled download progress coalesces rapid updates and closes cleanly with pending timer", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("tts-status.json", statusDoc("absent", "stopped", ""))

		afterBytes, err := json.Marshal(statusDoc("idle", "stopped", ""))
		if err != nil {
			t.Fatal(err)
		}
		gate := filepath.Join(fake.state, "tts-throttle-gate")
		if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Remove(gate) }()

		fake.write("tts-download-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"download","done_bytes":100,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":2}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"download","done_bytes":200,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":2}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"download","done_bytes":400,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":2}`)},
				{WaitFile: "tts-throttle-gate", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"result","ok":true,"model":"kokoro-v1.1-zh","detail":"downloaded"}`)},
			},
			StatusAfter: afterBytes,
			Exit:        0,
		})

		var pubMu sync.Mutex
		var published []wire.LocalTtsSnapshot
		lib := NewTts(TtsOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 80 * time.Millisecond,
			Publish: func(s wire.LocalTtsSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		lib.Refresh(context.Background())
		statusBefore := countStatusCalls(fake.state)

		refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionDownload, Model: "kokoro-v1.1-zh"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("download Act = (%+v, %v), want (nil, true)", refusal, answered)
		}

		waitFor(t, "coalesced throttled tts progress at 400 bytes", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "downloading" && s.Models[0].Download != nil && s.Models[0].Download.DoneBytes == 400 {
					return true
				}
			}
			return false
		})
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight tts status polls during throttled download = %d, want 0", got)
		}
		_ = os.Remove(gate)
		waitFor(t, "reconciled idle tts snapshot after throttled download", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			last := published[len(published)-1]
			return len(last.Models) == 1 && last.Models[0].State == "idle"
		})

		// Verify Close tears down promptly when a long throttle timer is armed.
		fake2 := newFakeTool(t)
		fake2.write("tts-status.json", statusDoc("absent", "stopped", ""))
		holdGate := filepath.Join(fake2.state, "tts-close-gate")
		if err := os.WriteFile(holdGate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Remove(holdGate) }()
		fake2.write("tts-download-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"download","done_bytes":100,"total_bytes":1000}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"kokoro-v1.1-zh","step":"download","done_bytes":250,"total_bytes":1000}`)},
				{WaitFile: "tts-close-gate", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"result","ok":true,"model":"kokoro-v1.1-zh"}`)},
			},
			Exit: 0,
		})
		var closeMu sync.Mutex
		closed := false
		publishedAfterClose := false
		lib2 := NewTts(TtsOptions{
			Tool:             &fake2.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(filepath.Dir(fake2.state), "jobs"),
			ProgressInterval: 10 * time.Second,
			Publish: func(wire.LocalTtsSnapshot) {
				closeMu.Lock()
				if closed {
					publishedAfterClose = true
				}
				closeMu.Unlock()
			},
		})
		lib2.Refresh(context.Background())
		if refusal, answered := lib2.Act(context.Background(), TtsAction{Name: TtsActionDownload, Model: "kokoro-v1.1-zh"}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("second tts download Act = (%+v, %v), want (nil, true)", refusal, answered)
		}
		var armedTimerID uint64
		waitFor(t, "armed tts progress timer", func() bool {
			lib2.mu.Lock()
			defer lib2.mu.Unlock()
			if lib2.current != nil &&
				len(lib2.current.Models) == 1 &&
				lib2.current.Models[0].Download != nil &&
				lib2.current.Models[0].Download.DoneBytes == 250 &&
				lib2.publisher.timer != nil {
				armedTimerID = lib2.publisher.timerID
				return true
			}
			return false
		})
		startClose := time.Now()
		lib2.Close()
		if elapsed := time.Since(startClose); elapsed > 2*time.Second {
			t.Fatalf("Close() with pending throttle timer took %v, want < 2s", elapsed)
		}
		closeMu.Lock()
		closed = true
		closeMu.Unlock()
		lib2.mu.Lock()
		timerStillArmed := lib2.publisher.timer != nil
		lib2.mu.Unlock()
		if timerStillArmed {
			t.Fatal("tts progress timer was not cleared by Close()")
		}
		_ = os.Remove(holdGate)
		lib2.applyProgressEvent(TtsActionDownload, "kokoro-v1.1-zh", speechEventLine{
			Event:      "progress",
			Model:      json.RawMessage(`"kokoro-v1.1-zh"`),
			Step:       "verify",
			DoneBytes:  1000,
			TotalBytes: 1000,
		})
		lib2.publisher.flush(lib2.ctx, &lib2.mu, &lib2.closed, &lib2.current, lib2.now, lib2.publish, armedTimerID)
		time.Sleep(40 * time.Millisecond)
		closeMu.Lock()
		after := publishedAfterClose
		closeMu.Unlock()
		if after {
			t.Fatal("Publish was invoked after TtsLibrary.Close() returned")
		}
	})
}

func TestApplyTtsProgressScopesByAction(t *testing.T) {
	now := time.Date(2026, 4, 15, 12, 0, 0, 0, time.UTC)
	snap := wire.LocalTtsSnapshot{
		Available: true,
		Runtime: &wire.LocalTtsRuntime{
			State:       "loaded",
			ActiveModel: "kokoro-v1.0",
		},
		Models: []wire.LocalTtsModel{
			{ID: "kokoro-v1.0", State: "loaded", Active: true},
			{ID: "kokoro-v1.1-zh", State: "absent", Active: false},
		},
	}

	// A download emitting an unexpected load-phase step must not mutate Runtime or demote loaded models.
	changed, immediate := applyTtsProgress(&snap, TtsActionDownload, "kokoro-v1.1-zh", speechEventLine{
		Event: "progress",
		Model: json.RawMessage(`"kokoro-v1.1-zh"`),
		Step:  "prepare",
	}, now)
	if changed || immediate {
		t.Fatalf("download with step=prepare returned (%v, %v), want (false, false)", changed, immediate)
	}
	if snap.Runtime.State != "loaded" || snap.Runtime.ActiveModel != "kokoro-v1.0" {
		t.Fatalf("download step=prepare mutated runtime: %+v", snap.Runtime)
	}
	if snap.Models[0].State != "loaded" || !snap.Models[0].Active || snap.Models[1].State != "absent" {
		t.Fatalf("download step=prepare mutated models: %+v", snap.Models)
	}

	// A load emitting an unexpected download-phase step must not write download progress.
	changed, immediate = applyTtsProgress(&snap, TtsActionLoad, "kokoro-v1.1-zh", speechEventLine{
		Event:      "progress",
		Model:      json.RawMessage(`"kokoro-v1.1-zh"`),
		Step:       "verify",
		DoneBytes:  512,
		TotalBytes: 1024,
	}, now)
	if changed || immediate {
		t.Fatalf("load with step=verify returned (%v, %v), want (false, false)", changed, immediate)
	}
	if snap.Models[1].Download != nil || snap.Models[1].State != "absent" {
		t.Fatalf("load step=verify mutated target model: %+v", snap.Models[1])
	}

	// A legitimate load step updates target model and runtime as expected.
	changed, immediate = applyTtsProgress(&snap, TtsActionLoad, "kokoro-v1.1-zh", speechEventLine{
		Event: "progress",
		Model: json.RawMessage(`"kokoro-v1.1-zh"`),
		Step:  "prepare",
	}, now)
	if !changed || !immediate {
		t.Fatalf("load with step=prepare returned (%v, %v), want (true, true)", changed, immediate)
	}
	if snap.Runtime.State != "loading" || snap.Runtime.ActiveModel != "kokoro-v1.1-zh" {
		t.Fatalf("load step=prepare runtime = %+v", snap.Runtime)
	}
	if snap.Models[0].State != "idle" || snap.Models[0].Active || snap.Models[1].State != "loading" || !snap.Models[1].Active {
		t.Fatalf("load step=prepare models = %+v", snap.Models)
	}
}

func TestTtsDownloadMonotonicAcrossVerifyAndRefreshRace(t *testing.T) {
	fake := newFakeTool(t)
	const total uint64 = 683_000_000
	statusDoc := func(modelState string, download map[string]any) map[string]any {
		modelRow := map[string]any{
			"id":                  "moss-tts-nano-100m",
			"name":                "MOSS TTS Nano",
			"engine":              "moss-tts",
			"languages":           []string{"zh", "en"},
			"language_count":      20,
			"license":             "Apache-2.0",
			"license_url":         "https://example.com/apache-2.0",
			"disk_size_bytes":     total,
			"vram_estimate_bytes": 0,
			"ram_estimate_bytes":  800_000_000,
			"gpu_supported":       false,
			"streaming":           true,
			"sample_rate":         48000,
			"supports_clone":      false,
			"voice_count":         2,
			"state":               modelState,
			"active":              false,
		}
		if download != nil {
			modelRow["download"] = download
		}
		return map[string]any{
			"schema":       ttsStatusSchema,
			"observed_at":  "2026-12-08T00:00:00Z",
			"tool_version": "0.1.0.dev113",
			"config":       map[string]any{"use_gpu": false, "keep_loaded_seconds": 900},
			"runtime":      map[string]any{"running": false, "state": "stopped", "requested_device": "cpu", "effective_device": "cpu", "active_sessions": 0, "keep_loaded_seconds": 900},
			"models":       []map[string]any{modelRow},
		}
	}

	fake.write("tts-status.json", statusDoc("absent", nil))
	afterBytes, err := json.Marshal(statusDoc("idle", nil))
	if err != nil {
		t.Fatal(err)
	}

	gateMid := filepath.Join(fake.state, "tts-mono-mid")
	gateEnd := filepath.Join(fake.state, "tts-mono-end")
	for _, path := range []string{gateMid, gateEnd} {
		if err := os.WriteFile(path, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		_ = os.Remove(gateMid)
		_ = os.Remove(gateEnd)
	}()

	fake.write("tts-download-script.json", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"moss-tts-nano-100m","step":"download","done_bytes":39000000,"total_bytes":683000000,"bytes_per_second":9000000,"source":"modelscope","connections":4}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"moss-tts-nano-100m","step":"verify","done_bytes":8388608,"total_bytes":683000000,"bytes_per_second":0,"source":"huggingface","connections":0}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"moss-tts-nano-100m","step":"download","done_bytes":160000000,"total_bytes":683000000,"bytes_per_second":11000000,"source":"modelscope","connections":4}`)},
			{WaitFile: "tts-mono-mid", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"progress","model":"moss-tts-nano-100m","step":"verify","done_bytes":683000000,"total_bytes":683000000,"bytes_per_second":0,"source":"huggingface","connections":0}`)},
			{WaitFile: "tts-mono-end", Line: json.RawMessage(`{"schema":"localmodels.tts-event/v1","event":"result","ok":true,"model":"moss-tts-nano-100m","detail":"downloaded"}`)},
		},
		StatusAfter: afterBytes,
		Exit:        0,
	})

	var pubMu sync.Mutex
	var published []wire.LocalTtsSnapshot
	lib := NewTts(TtsOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 20 * time.Millisecond,
		Publish: func(s wire.LocalTtsSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	lib.Refresh(context.Background())
	if refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionDownload, Model: "moss-tts-nano-100m"}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
		t.Fatalf("download Act = (%+v, %v), want (nil, true)", refusal, answered)
	}

	waitFor(t, "tts progress reaches 160MB", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil && snap.Models[0].Download.DoneBytes == 160_000_000 {
				return true
			}
		}
		return false
	})

	// Concurrent stale Refresh must not roll live 160 MB progress back to 12 MB or absent.
	fake.write("tts-status.json", statusDoc("downloading", map[string]any{
		"step": "download", "done_bytes": 12_000_000, "total_bytes": total, "bytes_per_second": 2_000_000, "source": "modelscope",
	}))
	staleRefresh := lib.Refresh(context.Background())
	if len(staleRefresh.Models) != 1 || staleRefresh.Models[0].State != "downloading" || staleRefresh.Models[0].Download == nil || staleRefresh.Models[0].Download.DoneBytes != 160_000_000 {
		t.Fatalf("stale TTS Refresh rolled back progress: %+v", staleRefresh.Models)
	}

	_ = os.Remove(gateMid)
	waitFor(t, "tts final verify 683MB", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil && snap.Models[0].Download.Step == "verify" && snap.Models[0].Download.DoneBytes == total {
				return true
			}
		}
		return false
	})

	_ = os.Remove(gateEnd)
	waitFor(t, "tts reaches idle", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		last := published[len(published)-1]
		return len(last.Models) == 1 && last.Models[0].State == "idle"
	})

	pubMu.Lock()
	defer pubMu.Unlock()
	var highWater uint64
	for _, snap := range published {
		if len(snap.Models) != 1 || snap.Models[0].State != "downloading" || snap.Models[0].Download == nil {
			continue
		}
		dl := snap.Models[0].Download
		if dl.DoneBytes < highWater {
			t.Fatalf("TTS published regressed DoneBytes %d after %d", dl.DoneBytes, highWater)
		}
		if dl.Source != "modelscope" {
			t.Fatalf("TTS flashed source %q during download/verify, want modelscope", dl.Source)
		}
		highWater = dl.DoneBytes
	}
}
