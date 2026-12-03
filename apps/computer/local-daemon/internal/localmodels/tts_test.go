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
			w.WriteHeader(http.StatusOK)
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
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
		case "/v1/audio/speech":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["stream"] != true || body["response_format"] != "pcm" {
				w.WriteHeader(http.StatusBadRequest)
				return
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
		Input:   "Stream alignment test",
		ModelID: "moss-tts-nano-100m",
		Voice:   "Zhiming",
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
