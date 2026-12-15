package voice

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

func TestMeetingSpeechPreloadResolution(t *testing.T) {
	now := time.Date(2026, 11, 26, 14, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, models, observed string
		cloud, want            bool
	}{
		{name: "idle", models: `{"id":"a","state":"idle"}`, want: true},
		{name: "no enrolled computer"},
		{name: "cloud", models: `{"id":"a","state":"idle"}`, cloud: true},
		{name: "already loading", models: `{"id":"a","state":"loading"}`},
		{name: "other load", models: `{"id":"a","state":"idle"},{"id":"b","state":"loading"}`},
		{name: "resident", models: `{"id":"a","state":"loaded"}`, observed: "2026-11-26T13:59:59Z"},
		{name: "older computer", models: `{"id":"a","state":"loaded"}`},
		{name: "past idle unload", models: `{"id":"a","state":"loaded"}`, observed: "2026-11-26T13:44:59Z", want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			computer := store.ListOwnedLocalSpeechComputersRow{
				ComputerID: "computer", Status: "online", LastSeenAt: pgtype.Timestamptz{Time: now, Valid: true},
				SpeechSnapshot: json.RawMessage(`{"available":true,"observed_at":"` + tc.observed + `","models":[` + tc.models + `]}`),
			}
			res := evaluateSpeechResolution(defaultVoiceSettings(), []store.ListOwnedLocalSpeechComputersRow{computer}, "tenant", "owner", tc.cloud, true, "http://localhost", now)
			if res.PreloadLocalSpeech != tc.want {
				t.Fatalf("preload = %v, want %v", res.PreloadLocalSpeech, tc.want)
			}
		})
	}
}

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
			TtsModelID:        pgtype.Text{String: "kokoro-v1.0-int8", Valid: true},
			TtsVoice:          pgtype.Text{String: "zf_xiaoyi", Valid: true},
			TtsSpeed:          1.25,
			TtsVolume:         80,
			TtsCoexistPolicy:  TtsCoexistKeepBoth,
		})
		if !explicit.TtsShowReadButton || !explicit.TtsAutoReadReply || explicit.TtsEngine != TtsEngineSystem ||
			explicit.TtsModelID == nil || *explicit.TtsModelID != "kokoro-v1.0-int8" ||
			explicit.TtsVoice == nil || *explicit.TtsVoice != "zf_xiaoyi" ||
			explicit.TtsSpeed != 1.25 || explicit.TtsVolume != 80 || explicit.TtsCoexistPolicy != TtsCoexistKeepBoth {
			t.Fatalf("expected explicit TTS settings preserved, got %+v", explicit)
		}
	})
}

func TestRetiredKokoroSettings(t *testing.T) {
	row := store.VoiceSetting{
		TtsEngine:  TtsEngineLocal,
		TtsModelID: pgtype.Text{String: retiredKokoroID, Valid: true},
		TtsVoice:   pgtype.Text{String: "zf_001", Valid: true},
		TtsSpeed:   1.25,
	}
	cfg := settingsFromRow(row)
	if cfg.TtsModelID == nil || *cfg.TtsModelID != kokoroInt8ID || cfg.TtsVoice != nil || cfg.TtsSpeed != 1.25 {
		t.Fatalf("unexpected migrated settings: %+v", cfg)
	}
	row.TtsEngine = TtsEngineSystem
	row.TtsVoice.String = "system-voice"
	cfg = settingsFromRow(row)
	if cfg.TtsModelID != nil || cfg.TtsVoice == nil || *cfg.TtsVoice != "system-voice" {
		t.Fatalf("expected the saved system voice: %+v", cfg)
	}
}

func TestRemovedLocalVoiceSettings(t *testing.T) {
	for _, tc := range []struct{ model, voice string }{
		{kokoroInt8ID, "zf_xiaoni"},
		{kokoroInt8ID, "zf_001"},
		{kokoroInt8ID, "zm_100"},
		{kokoroInt8ID, "af_maple"},
		{kokoroInt8ID, "af_sol"},
		{kokoroInt8ID, "bf_vale"},
		{mossTtsNanoID, "Studio-Heart"},
		{mossTtsNanoID, "studio-heart"},
		{mossTtsNanoID, "STUDIO-HEART"},
		{mossTtsNanoID, "sTuDiO-Warm"},
		{mossTtsNanoID, "Trump"},
		{mossTtsNanoID, "trump"},
		{mossTtsNanoID, "Junhao"},
		{mossTtsNanoID, "junhao"},
		{mossTtsNanoID, "Zhiming"},
		{mossTtsNanoID, "Weiguo"},
		{mossTtsNanoID, "Sakura"},
		{mossTtsNanoID, "Yui"},
		{mossTtsNanoID, "Aoi"},
		{mossTtsNanoID, "Hina"},
	} {
		for name, modelID := range map[string]pgtype.Text{
			"explicit": {String: tc.model, Valid: true},
			"null":     {},
			"empty":    {Valid: true},
		} {
			t.Run(tc.voice+"/"+name, func(t *testing.T) {
				row := store.VoiceSetting{
					TtsEngine:  TtsEngineLocal,
					TtsModelID: modelID,
					TtsVoice:   pgtype.Text{String: tc.voice, Valid: true},
					TtsSpeed:   1.25,
				}
				cfg := settingsFromRow(row)
				if cfg.TtsVoice != nil || cfg.TtsSpeed != 1.25 {
					t.Fatalf("unexpected removed voice settings: %+v", cfg)
				}
				if name == "explicit" && (cfg.TtsModelID == nil || *cfg.TtsModelID != tc.model) {
					t.Fatalf("explicit model should be preserved: %+v", cfg)
				}
				if name != "explicit" && cfg.TtsModelID != nil {
					t.Fatalf("implicit model should stay unset: %+v", cfg)
				}
				row.TtsEngine = TtsEngineSystem
				cfg = settingsFromRow(row)
				if cfg.TtsVoice == nil || *cfg.TtsVoice != tc.voice {
					t.Fatalf("system voice should be preserved: %+v", cfg)
				}
			})
		}
	}

	// Curated Kokoro v1.0 INT8 and MOSS voices stay intact when saved with
	// an explicit or unset model ID.
	for _, tc := range []struct {
		model pgtype.Text
		voice string
	}{
		{pgtype.Text{String: kokoroInt8ID, Valid: true}, "zf_xiaoxiao"},
		{pgtype.Text{}, "zm_yunxi"},
		{pgtype.Text{String: kokoroInt8ID, Valid: true}, "zm_yunjian"},
		{pgtype.Text{String: kokoroInt8ID, Valid: true}, "zm_yunyang"},
		{pgtype.Text{String: mossTtsNanoID, Valid: true}, "Yuewen"},
		{pgtype.Text{}, "Ava"},
		{pgtype.Text{String: mossTtsNanoID, Valid: true}, "Claire"},
		{pgtype.Text{String: mossTtsNanoID, Valid: true}, "Caro"},
		{pgtype.Text{String: mossTtsNanoID, Valid: true}, "Stuart"},
		{pgtype.Text{String: mossTtsNanoID, Valid: true}, "Bill"},
		{pgtype.Text{String: mossTtsNanoID, Valid: true}, "Peter"},
	} {
		row := store.VoiceSetting{
			TtsEngine:  TtsEngineLocal,
			TtsModelID: tc.model,
			TtsVoice:   pgtype.Text{String: tc.voice, Valid: true},
			TtsSpeed:   1.1,
		}
		cfg := settingsFromRow(row)
		if cfg.TtsVoice == nil || *cfg.TtsVoice != tc.voice || cfg.TtsSpeed != 1.1 {
			t.Fatalf("active voice %q should be preserved: %+v", tc.voice, cfg)
		}
	}

	// Cohere Transcribe 2 Nano is a selectable local speech model and is not retired.
	if !selectableModelID("cohere-transcribe-2.0-nano") || RetiredLocalModel("cohere-transcribe-2.0-nano") {
		t.Fatal("expected cohere-transcribe-2.0-nano to be selectable and not retired")
	}
	cohereRow := store.VoiceSetting{
		SpeechProvider: SpeechProviderLocal,
		LocalModelID:   pgtype.Text{String: "cohere-transcribe-2.0-nano", Valid: true},
	}
	if cfg := settingsFromRow(cohereRow); cfg.LocalModelID == nil || *cfg.LocalModelID != "cohere-transcribe-2.0-nano" {
		t.Fatalf("expected cohere-transcribe-2.0-nano to be preserved in settings: %+v", cfg)
	}

	// RetiredLocalVoice treats retired Kokoro Chinese voices and the MOSS Studio- prefix case-insensitively.
	for _, voice := range []string{"zf_xiaoyi", "zf_xiaobei", "zm_yunxia"} {
		if !RetiredLocalVoice(kokoroInt8ID, voice) || !RetiredLocalVoice("", voice) {
			t.Fatalf("expected %q to be treated as a retired Kokoro voice", voice)
		}
	}
	for _, voice := range []string{"Studio-Heart", "studio-heart", "STUDIO-HEART", " sTuDiO-Warm "} {
		if !RetiredLocalVoice(mossTtsNanoID, voice) || !RetiredLocalVoice("", voice) {
			t.Fatalf("expected %q to be treated as a retired MOSS voice", voice)
		}
	}
	if RetiredLocalVoice(mossTtsNanoID, "Studio") {
		t.Fatal("expected voice without Studio- prefix not to match retired prefix")
	}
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

	// When the snapshot enumerates voices for the explicitly selected model,
	// drop saved voices that are absent or retired so dispatch falls back to
	// the model's first allowed voice instead of failing synthesis.
	listedVoicesSnap := map[string][]byte{
		"comp_ready": []byte(`{"available":true,"models":[{"id":"moss-tts-nano-100m","state":"idle","voices":[{"id":"Ava"},{"id":"Yuewen"}]}]}`),
	}
	for voice, want := range map[string]string{
		"Yuewen":    "Yuewen",
		"Junhao":    "Ava",
		"zf_xiaoyi": "Ava",
	} {
		v := voice
		settings.TtsVoice = &v
		got := evaluateLocalTtsDispatch(settings, computers, listedVoicesSnap, "ten_1", "act_1", now)
		if got == nil || got.ModelID != mossTtsNanoID || got.Voice != want {
			t.Fatalf("explicit model with listed voices (%q): got %+v, want voice %q", voice, got, want)
		}
	}
	retiredMossVoice := "Junhao"
	settings.TtsVoice = &retiredMossVoice
	if got := evaluateLocalTtsDispatch(settings, computers, map[string][]byte{"comp_ready": readyTts}, "ten_1", "act_1", now); got == nil || got.Voice != "" {
		t.Fatalf("retired MOSS voice must be dropped even when snapshot omits voices: got %+v", got)
	}
	settings.TtsVoice = &voice

	// A Computer with nothing to speak with gets no dispatch, so the worker
	// neither publishes a reply track nor warms a model that cannot load.
	for name, snapshots := range map[string]map[string][]byte{
		"no snapshot":       {},
		"tts unavailable":   {"comp_ready": []byte(`{"available":false,"models":[{"id":"moss-tts-nano-100m","state":"idle"}]}`)},
		"model not on disk": {"comp_ready": []byte(`{"available":true,"models":[{"id":"moss-tts-nano-100m","state":"absent"}]}`)},
		"selected model removed": {"comp_ready": []byte(
			`{"available":true,"models":[{"id":"moss-tts-nano-100m","state":"absent"},{"id":"kokoro-v1.0-int8","state":"idle"}]}`,
		)},
	} {
		if got := evaluateLocalTtsDispatch(settings, computers, snapshots, "ten_1", "act_1", now); got != nil {
			t.Fatalf("%s: expected nil dispatch config, got %+v", name, got)
		}
	}
}

func TestSupportsCascadedLiveTts(t *testing.T) {
	if SupportsCascadedLiveTts(nil) {
		t.Fatal("expected nil TTS dispatch to be unsupported")
	}
	if !SupportsCascadedLiveTts(&voicemedia.TtsDispatchConfig{Engine: TtsEngineLocal, ModelID: "kokoro-v1.0-int8"}) {
		t.Fatal("expected local TTS dispatch to be supported")
	}
	for _, engine := range []string{TtsEngineSystem, TtsEngineCloud, ""} {
		if SupportsCascadedLiveTts(&voicemedia.TtsDispatchConfig{Engine: engine, ComputerID: "comp_1"}) {
			t.Fatalf("expected %q TTS engine to be unsupported for Cascaded Live", engine)
		}
	}
}

func TestRetiredLocalModelsAreNeverChosen(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	fresh := pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true}

	// A saved retired model reads as no choice, and its TTS voice goes with it.
	settings := settingsFromRow(store.VoiceSetting{
		SpeechProvider: SpeechProviderLocal,
		LocalModelID:   pgtype.Text{String: "whisper-large-v3-turbo", Valid: true},
		TtsEngine:      TtsEngineLocal,
		TtsModelID:     pgtype.Text{String: "qwen3-tts-1.7b-customvoice", Valid: true},
		TtsVoice:       pgtype.Text{String: "vivian", Valid: true},
	})
	if settings.LocalModelID != nil || settings.TtsModelID != nil || settings.TtsVoice != nil {
		t.Fatalf("retired selection survived: %+v", settings)
	}

	// A Computer still configured for, and holding, Whisper falls back to
	// another downloaded model.
	both := json.RawMessage(`{"available":true,"config":{"model_id":"whisper-large-v3-turbo"},"models":[{"id":"whisper-large-v3-turbo","state":"loaded"},{"id":"sensevoice-small","state":"idle"}]}`)
	res := evaluateSpeechResolution(settings, []store.ListOwnedLocalSpeechComputersRow{
		{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: both},
	}, "ten_1", "act_1", false, true, "", now)
	if res.Dispatch == nil || res.Dispatch.Provider != "local" || res.Dispatch.ModelID != "sensevoice-small" {
		t.Fatalf("expected fallback to sensevoice-small, got %+v", res.Dispatch)
	}

	// With only Whisper on disk there is no local model to dispatch to.
	onlyWhisper := json.RawMessage(`{"available":true,"models":[{"id":"whisper-large-v3-turbo","state":"idle"}]}`)
	res = evaluateSpeechResolution(settings, []store.ListOwnedLocalSpeechComputersRow{
		{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: onlyWhisper},
	}, "ten_1", "act_1", false, true, "", now)
	if res.LocalSpeechReady || res.ActiveSpeechProvider != "none" {
		t.Fatalf("expected no local dispatch to Whisper, got %+v", res)
	}

	tts := map[string][]byte{"comp_1": []byte(`{"available":true,"config":{"model_id":"qwen3-tts-1.7b-customvoice"},"models":[{"id":"qwen3-tts-1.7b-customvoice","state":"loaded"},{"id":"kokoro-v1.0-int8","state":"idle"}]}`)}
	cfg := evaluateLocalTtsDispatch(settings, []store.ListOwnedLocalSpeechComputersRow{
		{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh},
	}, tts, "ten_1", "act_1", now)
	if cfg == nil || cfg.ModelID != "kokoro-v1.0-int8" || cfg.Voice != "" {
		t.Fatalf("expected TTS fallback to kokoro-v1.0-int8 with its default voice, got %+v", cfg)
	}

	// A voice saved without a model reaches the fallback model only when it
	// belongs to that model; otherwise dispatch picks the fallback model's first allowed voice.
	online := []store.ListOwnedLocalSpeechComputersRow{{ComputerID: "comp_1", Status: "online", LastSeenAt: fresh}}
	fallback := map[string][]byte{"comp_1": []byte(`{"available":true,"config":{"model_id":"qwen3-tts-0.6b-customvoice"},"models":[{"id":"qwen3-tts-0.6b-customvoice","state":"idle"},{"id":"kokoro-v1.0-int8","state":"idle","voices":[{"id":"zm_yunxi"}]}]}`)}
	unscoped := defaultVoiceSettings()
	unscoped.TtsEngine = TtsEngineLocal
	for voice, want := range map[string]string{"vivian": "zm_yunxi", "zm_yunxi": "zm_yunxi"} {
		unscoped.TtsVoice = &voice
		cfg := evaluateLocalTtsDispatch(unscoped, online, fallback, "ten_1", "act_1", now)
		if cfg == nil || cfg.ModelID != "kokoro-v1.0-int8" || cfg.Voice != want {
			t.Fatalf("voice %s: got %+v, want voice %q", voice, cfg, want)
		}
	}
}

func TestRetiredLocalModelChoicesAndSnapshots(t *testing.T) {
	for id, want := range map[string]bool{
		"sensevoice-small": true, "kokoro-v1.0-int8": true, "bad id": false,
		"whisper-large-v3-turbo": false, "qwen3-tts-0.6b-customvoice": false, "qwen3-tts-1.7b-customvoice": false,
	} {
		if got := selectableModelID(id); got != want {
			t.Fatalf("selectableModelID(%q) = %v, want %v", id, got, want)
		}
	}

	// A System speech voice saved after leaving a retired local model survives.
	system := settingsFromRow(store.VoiceSetting{
		TtsEngine:  TtsEngineSystem,
		TtsModelID: pgtype.Text{String: "qwen3-tts-0.6b-customvoice", Valid: true},
		TtsVoice:   pgtype.Text{String: "Samantha", Valid: true},
	})
	if system.TtsModelID != nil || system.TtsVoice == nil || *system.TtsVoice != "Samantha" {
		t.Fatalf("System speech voice lost with a stale retired model: %+v", system)
	}

	const kokoroVoices = `"voices":[{"id":"zf_xiaoyi"},{"id":"zm_yunxi"}]`
	for name, tc := range map[string]struct {
		snapshot      string
		voice         string
		wantModel     string
		wantKeepVoice bool
		wantKnown     bool
	}{
		"fallback keeps its own voice":    {`{"available":true,"config":{"model_id":"qwen3-tts-0.6b-customvoice"},"models":[{"id":"qwen3-tts-0.6b-customvoice","state":"loaded"},{"id":"kokoro-v1.0-int8","state":"idle",` + kokoroVoices + `}]}`, "zm_yunxi", "kokoro-v1.0-int8", true, true},
		"fallback drops a retired voice":  {`{"available":true,"config":{"model_id":"qwen3-tts-0.6b-customvoice"},"models":[{"id":"qwen3-tts-0.6b-customvoice","state":"loaded"},{"id":"kokoro-v1.0-int8","state":"idle",` + kokoroVoices + `}]}`, "vivian", "kokoro-v1.0-int8", false, true},
		"fallback without a voice list":   {`{"available":true,"config":{"model_id":"qwen3-tts-0.6b-customvoice"},"models":[{"id":"kokoro-v1.0-int8","state":"idle"}]}`, "vivian", "kokoro-v1.0-int8", false, true},
		"configured without a voice list": {`{"available":true,"config":{"model_id":"kokoro-v1.0-int8"},"models":[{"id":"moss-tts-nano-100m","state":"idle"},{"id":"kokoro-v1.0-int8","state":"idle"}]}`, "zm_yunxi", "kokoro-v1.0-int8", true, true},
		"no config with retired loaded":   {`{"available":true,"models":[{"id":"qwen3-tts-0.6b-customvoice","state":"loaded"},{"id":"moss-tts-nano-100m","state":"idle","voices":[{"id":"Ava"}]}]}`, "Ava", "moss-tts-nano-100m", true, true},
		"nothing else downloaded":         {`{"available":true,"config":{"model_id":"qwen3-tts-0.6b-customvoice"},"models":[{"id":"qwen3-tts-0.6b-customvoice","state":"idle"},{"id":"kokoro-v1.0-int8","state":"absent"}]}`, "", "", false, true},
		"unavailable":                     {`{"available":false,"config":{"model_id":"qwen3-tts-0.6b-customvoice"},"models":[]}`, "", "", false, false},
	} {
		model, keepVoice, known := SynthesisModel([]byte(tc.snapshot), tc.voice)
		if model != tc.wantModel || keepVoice != tc.wantKeepVoice || known != tc.wantKnown {
			t.Fatalf("%s: got (%q, %v, %v), want (%q, %v, %v)", name, model, keepVoice, known, tc.wantModel, tc.wantKeepVoice, tc.wantKnown)
		}
	}

	whisper, sense, empty := "whisper-large-v3-turbo", "sensevoice-small", ""
	for name, tc := range map[string]struct {
		active                *string
		failed, configRetired bool
		want                  bool
	}{
		"serves retired":              {&whisper, false, false, true},
		"serves offered":              {&sense, true, true, false},
		"failed on retired config":    {&empty, true, true, true},
		"standby with retired config": {nil, false, true, false},
		"failed with offered config":  {nil, true, false, false},
	} {
		if got := RetiredRuntime(tc.active, tc.failed, tc.configRetired); got != tc.want {
			t.Fatalf("%s: RetiredRuntime = %v, want %v", name, got, tc.want)
		}
	}
}
