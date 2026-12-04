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
