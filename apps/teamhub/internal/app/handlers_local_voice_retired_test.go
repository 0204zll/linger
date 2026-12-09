package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// A Computer on a localmodels kit that still reports retired models, and
// still has one saved as its config, must not offer either to any client.
func TestLocalVoiceViewsDropRetiredModels(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	speech := agentruntimestate.LocalSpeechRecord{
		ComputerID: "computer_1", Status: "online", LastSeenAt: &now,
		Snapshot: json.RawMessage(`{"available":true,"observed_at":"2026-12-03T10:00:00Z",
			"config":{"model_id":"whisper-large-v3-turbo","use_gpu":true,"keep_loaded_seconds":900,"language":"auto"},
			"models":[` + speechModelJSON("qwen3-asr-0.6b", "absent") + `,` +
			speechModelJSON("whisper-large-v3-turbo", "idle") + `,` +
			speechModelJSON("sensevoice-small", "idle") + `]}`),
	}
	speechView, err := localSpeechView(speech, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if got := modelIDs(speechView.Models, func(m httpapi.LocalSpeechModel) string { return m.Id }); got != "qwen3-asr-0.6b,sensevoice-small" {
		t.Fatalf("speech models = %s", got)
	}
	if speechView.Config == nil || speechView.Config.ModelId != nil {
		t.Fatalf("speech config kept the retired model: %+v", speechView.Config)
	}

	tts := agentruntimestate.LocalTtsRecord{
		ComputerID: "computer_1", Status: "online", LastSeenAt: &now,
		Snapshot: json.RawMessage(`{"available":true,"observed_at":"2026-12-03T10:00:00Z",
			"config":{"model_id":"qwen3-tts-1.7b-customvoice","voice":"vivian","speed":1,"response_format":"wav","use_gpu":true,"keep_loaded_seconds":600,"language":"auto"},
			"models":[` + ttsModelJSON("kokoro-v1.0-int8") + `,` + ttsModelJSON("qwen3-tts-0.6b-customvoice") + `,` +
			ttsModelJSON("qwen3-tts-1.7b-customvoice") + `,` + ttsModelJSON("moss-tts-nano-100m") + `]}`),
	}
	ttsView, err := localTtsView(tts, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if got := modelIDs(ttsView.Models, func(m httpapi.LocalTtsModel) string { return m.Id }); got != "kokoro-v1.0-int8,moss-tts-nano-100m" {
		t.Fatalf("TTS models = %s", got)
	}
	if ttsView.Config == nil || ttsView.Config.ModelId != nil || ttsView.Config.Voice != nil {
		t.Fatalf("TTS config kept the retired model or its voice: %+v", ttsView.Config)
	}
}

// A runtime serving a retired model, or failing on one, would show its error
// and device on a model the owner can no longer see; a healthy runtime stays.
func TestLocalVoiceViewsDropRetiredRuntimes(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	speech := func(config, runtime string) agentruntimestate.LocalSpeechRecord {
		return agentruntimestate.LocalSpeechRecord{
			ComputerID: "computer_1", Status: "online", LastSeenAt: &now,
			Snapshot: json.RawMessage(`{"available":true,"observed_at":"2026-12-03T10:00:00Z",
				"config":{"model_id":"` + config + `","use_gpu":true,"keep_loaded_seconds":900,"language":"auto"},
				"runtime":` + runtime + `,"models":[` + speechModelJSON("sensevoice-small", "idle") + `]}`),
		}
	}
	const (
		loadedWhisper = `{"running":true,"state":"loaded","active_model":"whisper-large-v3-turbo","requested_device":"gpu","vram_used_bytes":0,"ram_used_bytes":0,"keep_loaded_seconds":900,"active_sessions":0}`
		failedNoModel = `{"running":true,"state":"error","requested_device":"gpu","vram_used_bytes":0,"ram_used_bytes":0,"keep_loaded_seconds":900,"active_sessions":0}`
		standby       = `{"running":true,"state":"standby","requested_device":"gpu","vram_used_bytes":0,"ram_used_bytes":0,"keep_loaded_seconds":900,"active_sessions":0}`
	)
	for name, tc := range map[string]struct {
		record      agentruntimestate.LocalSpeechRecord
		wantRuntime bool
	}{
		"serves retired":              {speech("sensevoice-small", loadedWhisper), false},
		"failed on retired config":    {speech("whisper-large-v3-turbo", failedNoModel), false},
		"standby with retired config": {speech("whisper-large-v3-turbo", standby), true},
		"failed on offered config":    {speech("sensevoice-small", failedNoModel), true},
	} {
		view, err := localSpeechView(tc.record, "actor_owner", now)
		if err != nil {
			t.Fatal(err)
		}
		if (view.Runtime != nil) != tc.wantRuntime {
			t.Fatalf("%s: runtime = %+v, want present=%v", name, view.Runtime, tc.wantRuntime)
		}
	}

	tts := agentruntimestate.LocalTtsRecord{
		ComputerID: "computer_1", Status: "online", LastSeenAt: &now,
		Snapshot: json.RawMessage(`{"available":true,"observed_at":"2026-12-03T10:00:00Z",
			"config":{"model_id":"qwen3-tts-0.6b-customvoice","voice":"vivian","speed":1,"response_format":"wav","use_gpu":true,"keep_loaded_seconds":600,"language":"auto"},
			"runtime":` + failedNoModel + `,"models":[` + ttsModelJSON("kokoro-v1.0-int8") + `]}`),
	}
	ttsView, err := localTtsView(tts, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if ttsView.Runtime != nil {
		t.Fatalf("TTS runtime failing on a retired config survived: %+v", ttsView.Runtime)
	}
}

func TestLocalVoiceActionsRefuseToFetchOrUseRetiredModels(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{}
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request") })
	engine.POST("/speech", a.actOnLocalComputerSpeech)
	engine.POST("/tts", a.actOnLocalComputerTts)

	for _, tc := range []struct{ path, body, code string }{
		{"/speech", `{"action":"download","model_id":"whisper-large-v3-turbo"}`, string(httpapi.LOCALSPEECHMODELUNKNOWN)},
		{"/speech", `{"action":"load","model_id":"whisper-large-v3-turbo"}`, string(httpapi.LOCALSPEECHMODELUNKNOWN)},
		{"/speech", `{"action":"configure","model_id":"whisper-large-v3-turbo"}`, string(httpapi.LOCALSPEECHMODELUNKNOWN)},
		{"/tts", `{"action":"download","model_id":"qwen3-tts-0.6b-customvoice"}`, string(httpapi.LocalTtsErrorCodeModelUnknown)},
		{"/tts", `{"action":"configure","model_id":"qwen3-tts-1.7b-customvoice"}`, string(httpapi.LocalTtsErrorCodeModelUnknown)},
	} {
		response := httptest.NewRecorder()
		engine.ServeHTTP(response, httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body)))
		if !strings.Contains(response.Body.String(), tc.code) {
			t.Fatalf("%s %s = %d %s, want %s", tc.path, tc.body, response.Code, response.Body, tc.code)
		}
	}
}

func speechModelJSON(id, state string) string {
	return `{"id":"` + id + `","name":"` + id + `","engine":"sherpa-onnx","languages":["en"],"language_count":1,
		"quality_rating":"high-multilingual","license":"MIT","license_url":"https://example.com","disk_size_bytes":1,
		"vram_estimate_bytes":0,"ram_estimate_bytes":1,"gpu_supported":false,"state":"` + state + `","active":false}`
}

func ttsModelJSON(id string) string {
	return `{"id":"` + id + `","name":"` + id + `","engine":"sherpa-onnx","languages":["en"],"language_count":1,
		"quality_rating":"fast-bilingual","license":"MIT","license_url":"https://example.com","disk_size_bytes":1,
		"vram_estimate_bytes":0,"ram_estimate_bytes":1,"gpu_supported":false,"state":"idle","active":false,
		"default_voice":"v","voice_count":1,"sample_rate":24000,"supports_streaming":false,"supports_instructions":false}`
}

func modelIDs[M any](models []M, id func(M) string) string {
	ids := make([]string, 0, len(models))
	for _, model := range models {
		ids = append(ids, id(model))
	}
	return strings.Join(ids, ",")
}

func TestLocalTtsSynthesisRefusesARetiredModel(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{}
	for model, wantOK := range map[string]bool{"qwen3-tts-1.7b-customvoice": false, "kokoro-v1.1-zh": false, "kokoro-v1.0-int8": true} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/synthesize", nil)
		c.Set("request_id", "request")
		got, keepVoice, ok := a.localTtsSynthesisModel(c, &model, nil, "tenant_1", "actor_1", "computer_1")
		if ok != wantOK || (ok && (got != model || !keepVoice)) {
			t.Fatalf("%s: got (%q, %v), want ok=%v", model, got, ok, wantOK)
		}
		if !ok && !strings.Contains(recorder.Body.String(), string(httpapi.LocalTtsErrorCodeModelUnknown)) {
			t.Fatalf("%s: body = %s", model, recorder.Body)
		}
	}
}

func TestLocalTtsExplicitModelValidatesRetiredMossVoices(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{}

	// Explicit model_id + retired MOSS voice drops the voice so synthesis uses
	// the model's default instead of passing a retired voice to the sidecar.
	mossModel := "moss-tts-nano-100m"
	for _, tc := range []struct {
		voice         string
		wantKeepVoice bool
	}{
		{"Junhao", false},
		{"Trump", false},
		{"Studio-Heart", false},
		{"Sakura", false},
		{"Yuewen", true},
		{"Ava", true},
	} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/synthesize", nil)
		c.Set("request_id", "request")
		v := tc.voice
		gotModel, keepVoice, ok := a.localTtsSynthesisModel(c, &mossModel, &v, "tenant_1", "actor_1", "computer_1")
		if !ok || gotModel != mossModel || keepVoice != tc.wantKeepVoice {
			t.Fatalf("voice=%q: got (%q, keepVoice=%v, ok=%v), want (%q, keepVoice=%v, ok=true)",
				tc.voice, gotModel, keepVoice, ok, mossModel, tc.wantKeepVoice)
		}
	}

	// Configuring a retired MOSS voice with explicit model_id is rejected.
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request") })
	engine.POST("/tts", a.actOnLocalComputerTts)
	for _, body := range []string{
		`{"action":"configure","model_id":"moss-tts-nano-100m","voice":"Junhao"}`,
		`{"action":"configure","model_id":"moss-tts-nano-100m","voice":"Trump"}`,
		`{"action":"configure","model_id":"moss-tts-nano-100m","voice":"Studio-Heart"}`,
	} {
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/tts", strings.NewReader(body)))
		if !strings.Contains(rec.Body.String(), string(httpapi.LocalTtsErrorCodeVoiceUnknown)) {
			t.Fatalf("%s = %d %s, want %s", body, rec.Code, rec.Body, httpapi.LocalTtsErrorCodeVoiceUnknown)
		}
	}

	// View projection strips retired MOSS voices from config, default_voice, and voices list.
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	record := agentruntimestate.LocalTtsRecord{
		ComputerID: "computer_1", Status: "online", LastSeenAt: &now,
		Snapshot: json.RawMessage(`{"available":true,"observed_at":"2026-12-08T10:00:00Z",
			"config":{"model_id":"moss-tts-nano-100m","voice":"Junhao","speed":1,"response_format":"wav","use_gpu":true,"keep_loaded_seconds":600,"language":"auto"},
			"models":[{"id":"moss-tts-nano-100m","name":"MOSS TTS Nano","engine":"sherpa-onnx","languages":["zh","en"],"language_count":2,
				"license":"Apache-2.0","license_url":"https://example.com","disk_size_bytes":1,"vram_estimate_bytes":0,"ram_estimate_bytes":1,
				"gpu_supported":false,"state":"idle","active":true,"default_voice":"Junhao","voice_count":3,
				"voices":[{"id":"Junhao","name":"Junhao","language":"zh"},{"id":"Yuewen","name":"Yuewen","language":"zh"},{"id":"Studio-Heart","name":"Studio-Heart","language":"en"}]}]}`),
	}
	view, err := localTtsView(record, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if view.Config == nil || view.Config.ModelId == nil || *view.Config.ModelId != mossModel || view.Config.Voice != nil {
		t.Fatalf("expected retired config voice cleared while keeping model_id: %+v", view.Config)
	}
	if len(view.Models) != 1 || view.Models[0].DefaultVoice == nil || *view.Models[0].DefaultVoice != "Yuewen" ||
		view.Models[0].VoiceCount == nil || *view.Models[0].VoiceCount != 1 ||
		view.Models[0].Voices == nil || len(*view.Models[0].Voices) != 1 || (*view.Models[0].Voices)[0].Id != "Yuewen" {
		t.Fatalf("expected retired MOSS voices filtered and default_voice aligned to first remaining voice: %+v", view.Models)
	}

	// Kokoro view filters retired zf_xiaoyi/zm_yunxia and sets default_voice to the first remaining voice (af_heart).
	kokoroRec := agentruntimestate.LocalTtsRecord{
		ComputerID: "computer_1", Status: "online", LastSeenAt: &now,
		Snapshot: json.RawMessage(`{"available":true,"observed_at":"2026-12-08T10:00:00Z",
			"config":{"model_id":"kokoro-v1.0-int8","voice":"zf_xiaoyi","speed":1,"response_format":"wav","use_gpu":true,"keep_loaded_seconds":600,"language":"auto"},
			"models":[{"id":"kokoro-v1.0-int8","name":"Kokoro v1.0 INT8","engine":"onnxruntime","languages":["zh","en"],"language_count":2,
				"license":"Apache-2.0","license_url":"https://example.com","disk_size_bytes":1,"vram_estimate_bytes":0,"ram_estimate_bytes":1,
				"gpu_supported":false,"state":"idle","active":true,"default_voice":"zf_xiaoyi","voice_count":4,
				"voices":[{"id":"af_heart","name":"Heart","language":"en"},{"id":"zf_xiaoyi","name":"Xiaoyi","language":"zh"},{"id":"zf_xiaoxiao","name":"Xiaoxiao","language":"zh"},{"id":"zm_yunxia","name":"Yunxia","language":"zh"}]}]}`),
	}
	kView, err := localTtsView(kokoroRec, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if kView.Config == nil || kView.Config.Voice != nil {
		t.Fatalf("expected retired Kokoro config voice cleared: %+v", kView.Config)
	}
	if len(kView.Models) != 1 || kView.Models[0].DefaultVoice == nil || *kView.Models[0].DefaultVoice != "af_heart" ||
		kView.Models[0].Voices == nil || len(*kView.Models[0].Voices) != 2 || (*kView.Models[0].Voices)[0].Id != "af_heart" || (*kView.Models[0].Voices)[1].Id != "zf_xiaoxiao" {
		t.Fatalf("expected retired Kokoro voices filtered and default_voice set to af_heart: %+v", kView.Models)
	}
}
