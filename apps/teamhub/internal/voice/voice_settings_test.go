package voice

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestEvaluateSpeechResolution(t *testing.T) {
	now := time.Date(2026, 11, 26, 14, 0, 0, 0, time.UTC)
	fresh := pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true}
	stale := pgtype.Timestamptz{Time: now.Add(-5 * time.Minute), Valid: true}

	readySnap := json.RawMessage(`{"available":true,"config":{"model_id":"sensevoice-small"},"models":[{"id":"sensevoice-small","state":"idle"},{"id":"whisper-large-v3-turbo","state":"absent"}]}`)
	absentSnap := json.RawMessage(`{"available":true,"models":[{"id":"sensevoice-small","state":"absent"}]}`)
	unsupportedSnap := json.RawMessage(`{"available":false,"models":[]}`)

	t.Run("auto keeps cloud soniox when local model is downloaded but not explicitly selected", func(t *testing.T) {
		res := evaluateSpeechResolution(defaultVoiceSettings(), []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}, "ten_1", "act_1", true, true, "", now)
		if !res.LocalSpeechAvailable || !res.LocalSpeechReady || res.ActiveSpeechProvider != "cloud" {
			t.Fatalf("expected cloud until a local model is selected, got: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.Provider != "cloud" {
			t.Fatalf("unexpected dispatch: %+v", res.Dispatch)
		}
	})

	t.Run("auto uses ready local model when no soniox key is configured", func(t *testing.T) {
		res := evaluateSpeechResolution(defaultVoiceSettings(), []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}, "ten_1", "act_1", false, true, "", now)
		if !res.LocalSpeechAvailable || !res.LocalSpeechReady || res.ActiveSpeechProvider != "local" {
			t.Fatalf("unexpected resolution: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.Provider != "local" || res.Dispatch.ComputerID != "comp_1" || res.Dispatch.ModelID != "sensevoice-small" {
			t.Fatalf("unexpected dispatch: %+v", res.Dispatch)
		}
		if res.Dispatch.KeepLoadedSeconds == nil || *res.Dispatch.KeepLoadedSeconds != 900 {
			t.Fatalf("expected default keep_loaded_seconds=900, got %+v", res.Dispatch)
		}
		if res.Dispatch.UseGPU == nil || !*res.Dispatch.UseGPU {
			t.Fatalf("expected default use_gpu=true, got %+v", res.Dispatch)
		}
	})

	t.Run("explicitly selected local model replaces configured cloud soniox", func(t *testing.T) {
		modelID := "sensevoice-small"
		settings := defaultVoiceSettings()
		settings.LocalModelID = &modelID
		res := evaluateSpeechResolution(settings, []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}, "ten_1", "act_1", true, true, "", now)
		if !res.LocalSpeechAvailable || !res.LocalSpeechReady || res.ActiveSpeechProvider != "local" {
			t.Fatalf("expected selected local model to replace cloud, got: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.Provider != "local" || res.Dispatch.ComputerID != "comp_1" || res.Dispatch.ModelID != "sensevoice-small" {
			t.Fatalf("unexpected dispatch: %+v", res.Dispatch)
		}

		settings.SpeechProvider = SpeechProviderLocal
		res = evaluateSpeechResolution(settings, []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}, "ten_1", "act_1", true, true, "", now)
		if res.ActiveSpeechProvider != "local" || res.Dispatch == nil || res.Dispatch.ModelID != "sensevoice-small" {
			t.Fatalf("expected explicit local mode to replace cloud, got: %+v", res)
		}
	})

	t.Run("auto falls back to cloud when no local model downloaded", func(t *testing.T) {
		res := evaluateSpeechResolution(defaultVoiceSettings(), []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: absentSnap},
		}, "ten_1", "act_1", true, true, "", now)
		if !res.LocalSpeechAvailable || res.LocalSpeechReady || res.ActiveSpeechProvider != "cloud" {
			t.Fatalf("unexpected resolution: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.Provider != "cloud" || res.Dispatch.Language != "auto" {
			t.Fatalf("unexpected dispatch: %+v", res.Dispatch)
		}
	})

	t.Run("local mode stays none when target computer is offline or unsupported", func(t *testing.T) {
		settings := defaultVoiceSettings()
		settings.SpeechProvider = SpeechProviderLocal
		res := evaluateSpeechResolution(settings, []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_offline", Status: "online", LastSeenAt: stale, SpeechSnapshot: readySnap},
			{ComputerID: "comp_unsup", Status: "online", LastSeenAt: fresh, SpeechSnapshot: unsupportedSnap},
		}, "ten_1", "act_1", true, true, "", now)
		if res.LocalSpeechAvailable || res.LocalSpeechReady || res.ActiveSpeechProvider != "none" || res.Dispatch != nil {
			t.Fatalf("expected none, got %+v", res)
		}
	})

	t.Run("cloud mode uses cloud even when local model is ready", func(t *testing.T) {
		settings := defaultVoiceSettings()
		settings.SpeechProvider = SpeechProviderCloud
		settings.Language = "ja"
		res := evaluateSpeechResolution(settings, []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}, "ten_1", "act_1", true, true, "", now)
		if !res.LocalSpeechReady || res.ActiveSpeechProvider != "cloud" {
			t.Fatalf("unexpected resolution: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.Provider != "cloud" || res.Dispatch.Language != "ja" {
			t.Fatalf("expected cloud with ja language, got %+v", res.Dispatch)
		}
	})

	t.Run("headless local ASR URL satisfies local readiness without computer", func(t *testing.T) {
		settings := defaultVoiceSettings()
		settings.SpeechProvider = SpeechProviderLocal
		res := evaluateSpeechResolution(settings, nil, "ten_1", "act_1", false, true, "http://speech:8080", now)
		if !res.LocalSpeechAvailable || !res.LocalSpeechReady || res.ActiveSpeechProvider != "local" {
			t.Fatalf("unexpected headless resolution: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.ComputerID != "" || res.Dispatch.ModelID != "default" {
			t.Fatalf("unexpected headless dispatch: %+v", res.Dispatch)
		}
	})

	t.Run("local speech off resolves a saved local choice to cloud and ignores Computers", func(t *testing.T) {
		settings := defaultVoiceSettings()
		settings.SpeechProvider = SpeechProviderLocal
		computers := []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}
		res := evaluateSpeechResolution(settings, computers, "ten_1", "act_1", true, false, "http://speech:8080", now)
		if res.LocalSpeechAvailable || res.LocalSpeechReady || res.ActiveSpeechProvider != "cloud" {
			t.Fatalf("unexpected resolution with local speech off: %+v", res)
		}
		if res.Dispatch == nil || res.Dispatch.Provider != "cloud" || res.Dispatch.ComputerID != "" {
			t.Fatalf("expected cloud dispatch, got %+v", res.Dispatch)
		}
		res = evaluateSpeechResolution(defaultVoiceSettings(), computers, "ten_1", "act_1", false, false, "", now)
		if res.ActiveSpeechProvider != "none" || res.Dispatch != nil {
			t.Fatalf("expected no transcription without Soniox while local speech is off, got %+v", res)
		}
	})

	t.Run("normalizes legacy silence_timeout_seconds and keep_loaded_seconds to defaults", func(t *testing.T) {
		legacy := settingsFromRow(store.VoiceSetting{
			SpeechProvider:        SpeechProviderLocal,
			Language:              "zh",
			SilenceTimeoutSeconds: 5,
			UseGpu:                false,
			KeepLoadedSeconds:     0,
		})
		if legacy.SilenceTimeoutSeconds != 0 || legacy.KeepLoadedSeconds != DefaultVoiceKeepLoadedSeconds {
			t.Fatalf("expected normalized defaults, got %+v", legacy)
		}
		res := evaluateSpeechResolution(Settings{
			SpeechProvider:        SpeechProviderLocal,
			Language:              "zh",
			SilenceTimeoutSeconds: 10,
			UseGPU:                true,
			KeepLoadedSeconds:     0,
		}, []store.ListOwnedLocalSpeechComputersRow{
			{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: readySnap},
		}, "ten_1", "act_1", false, true, "", now)
		if res.Dispatch == nil || res.Dispatch.KeepLoadedSeconds == nil || *res.Dispatch.KeepLoadedSeconds != DefaultVoiceKeepLoadedSeconds {
			t.Fatalf("expected dispatch keep_loaded_seconds=%d, got %+v", DefaultVoiceKeepLoadedSeconds, res.Dispatch)
		}
	})

	t.Run("normalizes zero/invalid TTS columns to safe defaults while preserving explicit values", func(t *testing.T) {
		legacy := settingsFromRow(store.VoiceSetting{
			SpeechProvider: SpeechProviderAuto,
			Language:       "auto",
			UseGpu:         true,
		})
		if legacy.TtsEngine != TtsEngineLocal || legacy.TtsSpeed != DefaultTtsSpeed || legacy.TtsCoexistPolicy != TtsCoexistYieldToLlm {
			t.Fatalf("expected safe TTS defaults on zero row, got %+v", legacy)
		}

		explicit := settingsFromRow(store.VoiceSetting{
			SpeechProvider:    SpeechProviderLocal,
			Language:          "zh",
			UseGpu:            true,
			TtsShowReadButton: true,
			TtsAutoReadReply:  true,
			TtsEngine:         TtsEngineSystem,
			TtsModelID:        pgtype.Text{String: "kokoro-v1.1-zh", Valid: true},
			TtsVoice:          pgtype.Text{String: "zf_001", Valid: true},
			TtsSpeed:          1.25,
			TtsVolume:         80,
			TtsCoexistPolicy:  TtsCoexistKeepBoth,
		})
		if !explicit.TtsShowReadButton || !explicit.TtsAutoReadReply || explicit.TtsEngine != TtsEngineSystem ||
			explicit.TtsModelID == nil || *explicit.TtsModelID != "kokoro-v1.1-zh" ||
			explicit.TtsVoice == nil || *explicit.TtsVoice != "zf_001" ||
			explicit.TtsSpeed != 1.25 || explicit.TtsVolume != 80 || explicit.TtsCoexistPolicy != TtsCoexistKeepBoth {
			t.Fatalf("expected explicit TTS settings preserved, got %+v", explicit)
		}
	})
}

func TestEvaluateLocalTtsDispatch(t *testing.T) {
	now := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	fresh := pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true}
	stale := pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true}
	readyTts := []byte(`{"available":true,"models":[{"id":"moss-tts-nano-100m","state":"idle"}]}`)

	settings := defaultVoiceSettings()
	model := "moss-tts-nano-100m"
	voice := "default"
	settings.TtsModelID = &model
	settings.TtsVoice = &voice
	settings.TtsSpeed = 1.1

	computers := []store.ListOwnedLocalSpeechComputersRow{
		{ComputerID: "comp_offline", Status: "online", LastSeenAt: stale},
		{ComputerID: "comp_ready", Status: "online", LastSeenAt: fresh},
	}
	cfg := evaluateLocalTtsDispatch(
		settings,
		computers,
		map[string][]byte{"comp_ready": readyTts},
		"ten_1",
		"act_1",
		now,
	)
	if cfg == nil || cfg.Engine != TtsEngineLocal || cfg.ComputerID != "comp_ready" ||
		cfg.ModelID != "moss-tts-nano-100m" || cfg.Voice != "default" ||
		cfg.Speed == nil || *cfg.Speed != 1.1 || cfg.TenantID != "ten_1" || cfg.OwnerActorID != "act_1" {
		t.Fatalf("unexpected local TTS dispatch config: %+v", cfg)
	}

	settings.TtsEngine = TtsEngineSystem
	if got := evaluateLocalTtsDispatch(settings, computers, map[string][]byte{"comp_ready": readyTts}, "ten_1", "act_1", now); got != nil {
		t.Fatalf("expected nil dispatch config for system engine, got %+v", got)
	}
	settings.TtsEngine = TtsEngineLocal

	// A Computer with nothing to speak with gets no dispatch, so the worker
	// neither publishes a reply track nor warms a model that cannot load.
	for name, snapshots := range map[string]map[string][]byte{
		"no snapshot":       {},
		"tts unavailable":   {"comp_ready": []byte(`{"available":false,"models":[{"id":"moss-tts-nano-100m","state":"idle"}]}`)},
		"model not on disk": {"comp_ready": []byte(`{"available":true,"models":[{"id":"moss-tts-nano-100m","state":"absent"}]}`)},
		"selected model removed": {"comp_ready": []byte(
			`{"available":true,"models":[{"id":"moss-tts-nano-100m","state":"absent"},{"id":"kokoro-v1.1-zh","state":"idle"}]}`,
		)},
	} {
		if got := evaluateLocalTtsDispatch(settings, computers, snapshots, "ten_1", "act_1", now); got != nil {
			t.Fatalf("%s: expected nil dispatch config, got %+v", name, got)
		}
	}
}
