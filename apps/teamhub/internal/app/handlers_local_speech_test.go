package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestValidLocalSpeechAction(t *testing.T) {
	modelID := "sensevoice-small"
	badModel := "../bad"
	lang := "zh"
	badLang := "english_invalid"
	keep := 900
	badKeep := -2
	useGPU := true

	cases := []struct {
		name string
		req  httpapi.LocalSpeechActionRequest
		want bool
	}{
		{name: "download requires model_id", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestDownload}, want: false},
		{name: "download valid", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestDownload, ModelId: &modelID}, want: true},
		{name: "bad model rejected", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestLoad, ModelId: &badModel}, want: false},
		{name: "unload without model valid", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestUnload}, want: true},
		{name: "configure requires field", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestConfigure}, want: false},
		{name: "configure valid", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestConfigure, UseGpu: &useGPU, KeepLoadedSeconds: &keep, Language: &lang}, want: true},
		{name: "configure bad keep", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestConfigure, KeepLoadedSeconds: &badKeep}, want: false},
		{name: "configure bad lang", req: httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestConfigure, Language: &badLang}, want: false},
	}
	for _, tc := range cases {
		if got := validLocalSpeechAction(tc.req); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestSanitizeAndValidateLocalSpeechSnapshot(t *testing.T) {
	now := time.Now().UTC()
	badFallback := teamhubinternal.LocalSpeechFallbackReason("unknown_future_reason")
	badDevice := teamhubinternal.LocalSpeechEffectiveDevice("tpu")
	snap := teamhubinternal.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: now,
		Config: &teamhubinternal.LocalSpeechConfig{
			UseGpu:            true,
			KeepLoadedSeconds: 999999,
			Language:          "not valid!",
		},
		Runtime: &teamhubinternal.LocalSpeechRuntime{
			Running:           true,
			State:             teamhubinternal.LocalSpeechRuntimeStateLoaded,
			RequestedDevice:   teamhubinternal.LocalSpeechRequestedDeviceGpu,
			EffectiveDevice:   &badDevice,
			FallbackReason:    &badFallback,
			KeepLoadedSeconds: 900,
		},
		Models: []teamhubinternal.LocalSpeechModel{
			{
				Id:            "sensevoice-small",
				Name:          "SenseVoice Small (INT8)",
				Engine:        "sherpa-onnx",
				Languages:     []string{"zh", "en"},
				LanguageCount: 2,
				QualityRating: teamhubinternal.LocalSpeechQualityFastCjk,
				License:       "FunASR-MODEL-LICENSE-1.1",
				LicenseUrl:    "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
				State:         teamhubinternal.LocalSpeechModelStateIdle,
			},
		},
	}
	sanitizeLocalSpeechSnapshot(&snap)
	if snap.Config.KeepLoadedSeconds != 900 || snap.Config.Language != "auto" {
		t.Fatalf("expected sanitized config defaults, got %+v", snap.Config)
	}
	if snap.Runtime.EffectiveDevice != nil || snap.Runtime.FallbackReason != nil {
		t.Fatalf("expected unknown device/fallback stripped, got %+v", snap.Runtime)
	}
	if !validLocalSpeechSnapshot(snap) {
		t.Fatalf("expected sanitized snapshot to be valid")
	}
}

func TestUpdateVoiceSettingsRejectsMalformedAndNullJSON(t *testing.T) {
	gin.SetMode(gin.TestMode)
	application := &App{}
	for _, tc := range []struct {
		name string
		body string
	}{
		{name: "null body", body: "null"},
		{name: "array body", body: "[1]"},
		{name: "malformed json", body: "{broken"},
		{name: "empty body", body: ""},
		{name: "trailing json", body: "{}{}"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, recorder := spaceTestContext("/v0/tenants/tenant_space/voice-settings")
			c.Params = gin.Params{{Key: "tenantId", Value: "tenant_space"}}
			c.Request = httptest.NewRequest(http.MethodPut, "/v0/tenants/tenant_space/voice-settings", strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")
			application.updateVoiceSettings(c)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d want=400 body=%s", recorder.Code, recorder.Body.String())
			}
			if !strings.Contains(recorder.Body.String(), `"code":"INVALID_REQUEST"`) {
				t.Fatalf("expected INVALID_REQUEST envelope, got %s", recorder.Body.String())
			}
		})
	}
}

func TestRecordAgentRuntimeLocalSpeechWakesVoiceWorkersOnlyOnTransitionToAvailable(t *testing.T) {
	gin.SetMode(gin.TestMode)
	woke := make(chan struct{}, 4)
	var storedAvailable bool
	application := &App{
		agentRuntimeState: &agentruntimestate.Service{},
		reconcileVoiceWorkers: func(context.Context) (bool, error) {
			woke <- struct{}{}
			return true, nil
		},
		recordLocalSpeech: func(_ context.Context, input agentruntimestate.RecordLocalSpeechInput) (bool, error) {
			nextAvailable := strings.Contains(string(input.Snapshot), `"available":true`)
			becameAvailable := !storedAvailable && nextAvailable
			storedAvailable = nextAvailable
			return becameAvailable, nil
		},
	}

	engine := gin.New()
	engine.POST("/v0/agent-runtime/local-computers/local-speech", func(c *gin.Context) {
		c.Set("request_id", "request-local-speech")
		application.recordAgentRuntimeLocalSpeech(c)
	})
	postSnapshot := func(body string) {
		t.Helper()
		recorder := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v0/agent-runtime/local-computers/local-speech", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		engine.ServeHTTP(recorder, req)
		if recorder.Code != http.StatusNoContent {
			t.Fatalf("status=%d want=204 body=%s", recorder.Code, recorder.Body.String())
		}
	}

	availableBody := `{"computer_id":"comp_1","snapshot":{"available":true,"observed_at":"2026-11-26T13:20:00Z","models":[]}}`
	unavailableBody := `{"computer_id":"comp_1","snapshot":{"available":false,"reason":{"code":"SPEECH_UNSUPPORTED"},"observed_at":"2026-11-26T13:20:02Z","models":[]}}`

	// First available snapshot (absent -> true) wakes voice workers once.
	postSnapshot(availableBody)
	select {
	case <-woke:
	case <-time.After(2 * time.Second):
		t.Fatal("expected voice worker reconcile on absent -> true transition")
	}

	// Subsequent available progress snapshots (true -> true) must not wake workers.
	postSnapshot(availableBody)
	postSnapshot(availableBody)
	select {
	case <-woke:
		t.Fatal("unexpected voice worker reconcile on repeated available snapshot")
	case <-time.After(50 * time.Millisecond):
	}

	// Transition to unavailable must not wake workers.
	postSnapshot(unavailableBody)
	select {
	case <-woke:
		t.Fatal("unexpected voice worker reconcile on transition to unavailable")
	case <-time.After(50 * time.Millisecond):
	}

	// Recovery transition (false -> true) wakes voice workers once.
	postSnapshot(availableBody)
	select {
	case <-woke:
	case <-time.After(2 * time.Second):
		t.Fatal("expected voice worker reconcile on false -> true transition")
	}
}

// While LINGER_LOCAL_SPEECH is off no client reaches a Computer's speech
// models, and the voice workers hear of no local ASR even with
// VOICE_LOCAL_ASR_URL set.
func TestLocalSpeechOffHidesLocalSpeech(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name        string
		localSpeech bool
		wantStatus  int
		wantLocal   bool
	}{
		{"off", false, http.StatusServiceUnavailable, false},
		{"on", true, http.StatusNoContent, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := &App{
				voiceMedia:       voicemedia.New(nil, nil, nil),
				voiceKeys:        voicekey.New(nil, nil, voicekey.Config{Enabled: true, Environment: map[voicekey.Provider]string{voicekey.Soniox: "soniox-key"}}, nil),
				voiceLocalASRURL: "http://speech.example:8080",
				voiceLocalSpeech: tc.localSpeech,
			}
			engine := gin.New()
			engine.Use(func(c *gin.Context) { c.Set("request_id", "request") })
			engine.GET("/local-speech", a.requireLocalSpeech, func(c *gin.Context) { c.Status(http.StatusNoContent) })
			engine.GET("/provider-keys", a.getVoiceProviderKeys)

			response := httptest.NewRecorder()
			engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/local-speech", nil))
			if response.Code != tc.wantStatus {
				t.Fatalf("local speech route status = %d, want %d: %s", response.Code, tc.wantStatus, response.Body)
			}
			if !tc.localSpeech && !strings.Contains(response.Body.String(), string(httpapi.LOCALSPEECHSERVICEUNAVAILABLE)) {
				t.Fatalf("local speech route body = %s", response.Body)
			}

			response = httptest.NewRecorder()
			engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/provider-keys", nil))
			var keys teamhubinternal.VoiceRuntimeProviderKeys
			if err := json.Unmarshal(response.Body.Bytes(), &keys); err != nil || response.Code != http.StatusOK {
				t.Fatalf("provider keys = %d %s (%v)", response.Code, response.Body, err)
			}
			if keys.SonioxApiKey == nil || *keys.SonioxApiKey != "soniox-key" {
				t.Fatalf("Soniox key = %v", keys.SonioxApiKey)
			}
			gotLocal := keys.LocalAsrEnabled != nil && *keys.LocalAsrEnabled
			if gotLocal != tc.wantLocal || (keys.LocalAsrUrl != nil) != tc.wantLocal {
				t.Fatalf("local ASR enabled = %v url = %v, want %v", keys.LocalAsrEnabled, keys.LocalAsrUrl, tc.wantLocal)
			}
		})
	}
}

// Local speech requires voice media to be active: when TEAMHUB_VOICE_MEDIA is
// off (or voice media cannot start), registerVoice keeps local speech off even
// when LINGER_LOCAL_SPEECH is on.
func TestRegisterVoiceDisablesLocalSpeechWhenMediaOff(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name               string
		mediaEnabled       bool
		injectedMedia      voicemedia.Plane
		localSpeechEnabled bool
		wantLocalSpeech    bool
	}{
		{"media_off_local_on", false, nil, true, false},
		{"media_on_local_on", true, voicemedia.New(nil, nil, nil), true, true},
		{"media_on_local_off", true, voicemedia.New(nil, nil, nil), false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := config.ForTest(func(c *config.Config) {
				c.Voice.MediaEnabled = tc.mediaEnabled
				c.Voice.LocalSpeechEnabled = tc.localSpeechEnabled
			})
			a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
			if err := a.registerVoice(cfg, Deps{VoiceMedia: tc.injectedMedia}, nil); err != nil {
				t.Fatalf("registerVoice error = %v", err)
			}
			if a.voiceLocalSpeech != tc.wantLocalSpeech {
				t.Fatalf("voiceLocalSpeech = %v, want %v", a.voiceLocalSpeech, tc.wantLocalSpeech)
			}
			if !tc.wantLocalSpeech {
				engine := gin.New()
				engine.Use(func(c *gin.Context) { c.Set("request_id", "request") })
				engine.GET("/local-speech", a.requireLocalSpeech, func(c *gin.Context) { c.Status(http.StatusNoContent) })
				response := httptest.NewRecorder()
				engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/local-speech", nil))
				if response.Code != http.StatusServiceUnavailable {
					t.Fatalf("local speech route status = %d, want %d: %s", response.Code, http.StatusServiceUnavailable, response.Body)
				}
			}
		})
	}
}

func TestLocalSpeechViewRedactsHostStoragePathsForNonOwners(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 0, 30, 0, time.UTC)
	seen := now.Add(-15 * time.Second)
	const modelsDir = "/Users/alice/.simplexai/runtime/localmodels/models/models"
	hostJSON := `{"platform":"darwin","arch":"arm64","os_label":"macOS 15","engine_label":"llama.cpp","ram_total_bytes":1,"disk_free_bytes":1,"models_dir":"` + modelsDir + `","models_dir_exists":true,"gpus":[]}`

	for _, tc := range []struct {
		name       string
		status     string
		lastSeenAt *time.Time
		wantStatus httpapi.LocalModelsComputerStatus
	}{
		{name: "online", status: "online", lastSeenAt: &seen, wantStatus: httpapi.LocalModelsComputerOnline},
		{name: "offline", status: "offline", lastSeenAt: nil, wantStatus: httpapi.LocalModelsComputerOffline},
	} {
		t.Run(tc.name, func(t *testing.T) {
			record := agentruntimestate.LocalSpeechRecord{
				ComputerID:  "computer_1",
				DisplayName: "Studio",
				Status:      tc.status,
				LastSeenAt:  tc.lastSeenAt,
				Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
				Host:        json.RawMessage(hostJSON),
			}

			ownerView, err := localSpeechView(record, "actor_owner", now)
			if err != nil {
				t.Fatal(err)
			}
			if !ownerView.ViewerIsOwner || ownerView.Computer.Status != tc.wantStatus ||
				ownerView.Computer.Host == nil || ownerView.Computer.Host.ModelsDir == nil ||
				*ownerView.Computer.Host.ModelsDir != modelsDir ||
				ownerView.Computer.Host.ModelsDirExists == nil || !*ownerView.Computer.Host.ModelsDirExists {
				t.Fatalf("owner view lost host storage fields: %+v", ownerView.Computer.Host)
			}

			memberView, err := localSpeechView(record, "actor_member", now)
			if err != nil {
				t.Fatal(err)
			}
			if memberView.ViewerIsOwner || memberView.Computer.Host == nil ||
				memberView.Computer.Host.ModelsDir != nil || memberView.Computer.Host.ModelsDirExists != nil {
				t.Fatalf("non-owner view leaked host storage fields: %+v", memberView.Computer.Host)
			}
			encoded, err := json.Marshal(memberView)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(encoded), modelsDir) || strings.Contains(string(encoded), "models_dir") {
				t.Fatalf("non-owner serialized localSpeechView leaked host path: %s", encoded)
			}
		})
	}
}

func TestLocalSpeechSnapshotForwardCompatEngineAndQualityRating(t *testing.T) {
	now := time.Now().UTC()
	futureEngine := "mlx-audio"
	snap := teamhubinternal.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: now,
		Runtime: &teamhubinternal.LocalSpeechRuntime{
			Running:           true,
			State:             teamhubinternal.LocalSpeechRuntimeStateLoaded,
			Engine:            &futureEngine,
			RequestedDevice:   teamhubinternal.LocalSpeechRequestedDeviceGpu,
			KeepLoadedSeconds: 900,
		},
		Models: []teamhubinternal.LocalSpeechModel{
			{
				Id:            "qwen3-asr-mlx",
				Name:          "Qwen3 ASR MLX",
				Engine:        "mlx-audio",
				Languages:     []string{"en", "ja"},
				LanguageCount: 20,
				QualityRating: teamhubinternal.LocalSpeechQualityRating("studio-multilingual"),
				License:       "Apache-2.0",
				LicenseUrl:    "https://example.com/license",
				State:         teamhubinternal.LocalSpeechModelStateIdle,
			},
		},
	}

	sanitizeLocalSpeechSnapshot(&snap)
	if !validLocalSpeechSnapshot(snap) {
		t.Fatal("expected future speech engine and degraded quality_rating to be accepted")
	}
	if snap.Runtime.Engine == nil || *snap.Runtime.Engine != "mlx-audio" {
		t.Fatalf("runtime engine = %v, want mlx-audio", snap.Runtime.Engine)
	}
	if snap.Models[0].Engine != "mlx-audio" || snap.Models[0].QualityRating != teamhubinternal.LocalSpeechQualityUnknown {
		t.Fatalf("sanitized model = %+v", snap.Models[0])
	}

	badEngine := snap
	badEngine.Models = []teamhubinternal.LocalSpeechModel{snap.Models[0]}
	badEngine.Models[0].Engine = "bad\nengine"
	if validLocalSpeechSnapshot(badEngine) {
		t.Fatal("expected control-char speech engine to be rejected")
	}
}
