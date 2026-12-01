package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestValidLocalTtsAction(t *testing.T) {
	modelID := "kokoro-v1.1-zh"
	badModel := "../bad"
	voice := "zf_001"
	emptyVoice := "   "
	speed := float32(1.15)
	badSpeed := float32(3.0)
	lang := "zh"
	badLang := "english_invalid"
	keep := 600
	badKeep := -2
	useGPU := true
	fmtWav := httpapi.LocalTtsResponseFormatWav
	badFmt := httpapi.LocalTtsResponseFormat("mp3")

	cases := []struct {
		name string
		req  httpapi.LocalTtsActionRequest
		want bool
	}{
		{name: "download requires model_id", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestDownload}, want: false},
		{name: "download valid", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestDownload, ModelId: &modelID}, want: true},
		{name: "bad model rejected", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestLoad, ModelId: &badModel}, want: false},
		{name: "unload without model valid", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestUnload}, want: true},
		{name: "configure requires field", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure}, want: false},
		{name: "configure valid", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, ModelId: &modelID, Voice: &voice, Speed: &speed, ResponseFormat: &fmtWav, UseGpu: &useGPU, KeepLoadedSeconds: &keep, Language: &lang}, want: true},
		{name: "configure empty voice rejected", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, Voice: &emptyVoice}, want: false},
		{name: "configure bad speed rejected", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, Speed: &badSpeed}, want: false},
		{name: "configure bad format rejected", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, ResponseFormat: &badFmt}, want: false},
		{name: "configure bad keep rejected", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, KeepLoadedSeconds: &badKeep}, want: false},
		{name: "configure bad lang rejected", req: httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, Language: &badLang}, want: false},
	}
	for _, tc := range cases {
		if got := validLocalTtsAction(tc.req); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestValidLocalTtsSynthesize(t *testing.T) {
	modelID := "kokoro-v1.1-zh"
	voice := "zf_001"
	speed := float32(1.0)
	badSpeed := float32(0.2)
	longInput := strings.Repeat("a", 4097)

	cases := []struct {
		name string
		req  httpapi.LocalTtsSynthesizeRequest
		want bool
	}{
		{name: "empty input rejected", req: httpapi.LocalTtsSynthesizeRequest{Input: "   "}, want: false},
		{name: "too long input rejected", req: httpapi.LocalTtsSynthesizeRequest{Input: longInput}, want: false},
		{name: "bad speed rejected", req: httpapi.LocalTtsSynthesizeRequest{Input: "Hello", Speed: &badSpeed}, want: false},
		{name: "valid minimal", req: httpapi.LocalTtsSynthesizeRequest{Input: "Hello from Linger."}, want: true},
		{name: "valid full", req: httpapi.LocalTtsSynthesizeRequest{Input: "Hello from Linger.", ModelId: &modelID, Voice: &voice, Speed: &speed}, want: true},
	}
	for _, tc := range cases {
		if got := validLocalTtsSynthesize(tc.req); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestSanitizeAndValidateLocalTtsSnapshot(t *testing.T) {
	now := time.Now().UTC()
	badFallback := teamhubinternal.LocalTtsFallbackReason("unknown_future_reason")
	badDevice := teamhubinternal.LocalSpeechEffectiveDevice("tpu")
	snap := teamhubinternal.LocalTtsSnapshot{
		Available:  true,
		ObservedAt: now,
		Config: &teamhubinternal.LocalTtsConfig{
			Speed:             9.5,
			ResponseFormat:    teamhubinternal.LocalTtsResponseFormat("ogg"),
			UseGpu:            true,
			KeepLoadedSeconds: 999999,
			Language:          "not valid!",
		},
		Runtime: &teamhubinternal.LocalTtsRuntime{
			Running:           true,
			State:             teamhubinternal.LocalSpeechRuntimeStateLoaded,
			RequestedDevice:   teamhubinternal.LocalSpeechRequestedDeviceGpu,
			EffectiveDevice:   &badDevice,
			FallbackReason:    &badFallback,
			KeepLoadedSeconds: 600,
		},
		Models: []teamhubinternal.LocalTtsModel{
			{
				Id:            "kokoro-v1.1-zh",
				Name:          "Kokoro-82M v1.1-zh",
				Engine:        "sherpa-onnx",
				Languages:     []string{"zh", "en"},
				LanguageCount: 2,
				License:       "Apache-2.0",
				LicenseUrl:    "https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh",
				State:         teamhubinternal.LocalSpeechModelStateIdle,
			},
		},
	}
	sanitizeLocalTtsSnapshot(&snap)
	if snap.Config.KeepLoadedSeconds != 600 || snap.Config.Speed != 1.0 || snap.Config.ResponseFormat != teamhubinternal.LocalTtsResponseFormatWav || snap.Config.Language != "auto" {
		t.Fatalf("expected sanitized config defaults, got %+v", snap.Config)
	}
	if snap.Runtime.EffectiveDevice != nil || snap.Runtime.FallbackReason != nil {
		t.Fatalf("expected unknown device/fallback stripped, got %+v", snap.Runtime)
	}
	if !validLocalTtsSnapshot(snap) {
		t.Fatalf("expected sanitized snapshot to be valid")
	}
}

func TestRecordAgentRuntimeLocalTtsAcceptsValidSnapshot(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var recorded agentruntimestate.RecordLocalTtsInput
	application := &App{
		agentRuntimeState: &agentruntimestate.Service{},
		recordLocalTts: func(_ context.Context, input agentruntimestate.RecordLocalTtsInput) error {
			recorded = input
			return nil
		},
	}

	engine := gin.New()
	engine.POST("/v0/agent-runtime/local-computers/local-tts", func(c *gin.Context) {
		c.Set("request_id", "request-local-tts")
		application.recordAgentRuntimeLocalTts(c)
	})

	body := `{"computer_id":"comp_1","snapshot":{"available":true,"observed_at":"2026-12-01T13:20:00Z","models":[{"id":"kokoro-v1.1-zh","name":"Kokoro-82M v1.1-zh","engine":"sherpa-onnx","languages":["zh","en"],"language_count":2,"license":"Apache-2.0","license_url":"https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh","disk_size_bytes":394078866,"vram_estimate_bytes":0,"ram_estimate_bytes":891289600,"gpu_supported":false,"state":"idle","active":true}]}}`
	recorder := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v0/agent-runtime/local-computers/local-tts", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(recorder, req)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("status=%d want=204 body=%s", recorder.Code, recorder.Body.String())
	}
	if recorded.ComputerID != "comp_1" {
		t.Fatalf("recorded computer_id=%q want=comp_1", recorded.ComputerID)
	}
}

func TestRequireLocalTtsRespectsLocalSpeechFlag(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{voiceLocalSpeech: false}
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request") })
	engine.GET("/local-tts", a.requireLocalTts, func(c *gin.Context) { c.Status(http.StatusNoContent) })

	recorder := httptest.NewRecorder()
	engine.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/local-tts", nil))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("status=%d want=503 body=%s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), string(httpapi.LocalTtsErrorCodeServiceUnavailable)) {
		t.Fatalf("expected LOCAL_TTS_SERVICE_UNAVAILABLE, got %s", recorder.Body.String())
	}
}
