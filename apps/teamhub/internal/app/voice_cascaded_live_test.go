package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestVoiceSessionCreateCascadedLiveEngine(t *testing.T) {
	gin.SetMode(gin.TestMode)
	localTtsDispatch := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		ModelID:  "sensevoice-small",
		Tts: &voicemedia.TtsDispatchConfig{
			Engine:  voice.TtsEngineLocal,
			ModelID: "kokoro-v1.0-int8",
			Voice:   "zf_xiaoyi",
		},
	}
	cloudAsrLocalTtsDispatch := &voicemedia.SpeechDispatchConfig{
		Provider: "cloud",
		Language: "auto",
		Tts: &voicemedia.TtsDispatchConfig{
			Engine:  voice.TtsEngineLocal,
			ModelID: "kokoro-v1.0-int8",
		},
	}
	systemTtsDispatch := &voicemedia.SpeechDispatchConfig{
		Provider:   "local",
		ComputerID: "comp_1",
		ModelID:    "sensevoice-small",
		Tts: &voicemedia.TtsDispatchConfig{
			Engine:       voice.TtsEngineSystem,
			ComputerID:   "comp_1",
			ModelID:      voice.TtsEngineSystem,
			Voice:        "Tingting",
			TenantID:     "ten_1",
			OwnerActorID: "act_1",
		},
	}

	for _, tc := range []struct {
		name           string
		body           string
		resolution     voice.SpeechResolution
		wantStatus     int
		wantErrorCode  string
		wantLiveEngine string
		wantTtsEngine  string
		openAIKey      string
	}{
		{
			name:           "OpenAI dispatch persists the selected engine without TTS",
			body:           `{"purpose":"chat_live","live_engine":"openai"}`,
			openAIKey:      "voice-test",
			wantStatus:     http.StatusCreated,
			wantLiveEngine: voicemedia.LiveEngineOpenAI,
		},
		{
			name:           "default selects the only configured cloud engine",
			body:           `{"purpose":"chat_live"}`,
			openAIKey:      "voice-test",
			wantStatus:     http.StatusCreated,
			wantLiveEngine: voicemedia.LiveEngineOpenAI,
		},
		{
			name:       "explicit xAI never falls through to OpenAI",
			body:       `{"purpose":"chat_live","live_engine":"xai"}`,
			openAIKey:  "voice-test",
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name:       "local speech excludes GPT-Live",
			body:       `{"purpose":"chat_live","live_engine":"openai"}`,
			openAIKey:  "voice-test",
			resolution: voice.SpeechResolution{ActiveSpeechProvider: "local"},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name: "rejects unknown live_engine with INVALID_VOICE_LIVE_ENGINE",
			body: `{"purpose":"chat_live","live_engine":"bogus"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localTtsDispatch,
			},
			wantStatus:    http.StatusBadRequest,
			wantErrorCode: "INVALID_VOICE_LIVE_ENGINE",
		},
		{
			name: "creates cascaded live session with local ASR and local TTS without xAI key",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localTtsDispatch,
			},
			wantStatus:     http.StatusCreated,
			wantLiveEngine: voicemedia.LiveEngineCascaded,
			wantTtsEngine:  voice.TtsEngineLocal,
		},
		{
			name: "creates cascaded live session with cloud Soniox ASR and local TTS",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "cloud",
				Dispatch:             cloudAsrLocalTtsDispatch,
			},
			wantStatus:     http.StatusCreated,
			wantLiveEngine: voicemedia.LiveEngineCascaded,
			wantTtsEngine:  voice.TtsEngineLocal,
		},
		{
			name: "rejects cascaded live session when TTS engine is system",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             systemTtsDispatch,
			},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name: "rejects cascaded live session when no speech provider is active",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "none",
				Dispatch:             localTtsDispatch,
			},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name: "rejects cascaded live session when TTS dispatch is absent",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             &voicemedia.SpeechDispatchConfig{Provider: "local"},
			},
			wantStatus: http.StatusServiceUnavailable,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plane := &recordingVoicePlane{}
			a := &App{
				voiceMedia: plane,
				// Deliberately omit xAI key to prove cascaded live does not require it.
				voiceKeys: voicekey.New(nil, nil, voicekey.Config{
					Enabled:     true,
					Environment: map[voicekey.Provider]string{voicekey.Soniox: "soniox-key", voicekey.OpenAI: tc.openAIKey},
				}, nil),
				resolveRoomSpeech: func(_ context.Context, _, _ string, _ bool) (voice.SpeechResolution, error) {
					return tc.resolution, nil
				},
			}
			engine := gin.New()
			engine.POST("/v0/rooms/:roomId/voice-sessions", func(c *gin.Context) {
				c.Set("request_id", "req-cascaded")
				c.Set(principalKey, principal{})
				a.createVoiceSession(c)
			})

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/voice-sessions", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			engine.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantErrorCode != "" {
				var errResp struct {
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
					t.Fatalf("decode error body: %v", err)
				}
				if errResp.Error.Code != tc.wantErrorCode {
					t.Fatalf("error.code = %q, want %q", errResp.Error.Code, tc.wantErrorCode)
				}
			}
			if tc.wantLiveEngine == "" {
				if len(plane.created) != 0 {
					t.Fatalf("unexpected voice session created: %+v", plane.created)
				}
				return
			}
			if len(plane.created) != 1 {
				t.Fatalf("created sessions = %d, want 1", len(plane.created))
			}
			var decoded voicemedia.SpeechDispatchConfig
			if err := json.Unmarshal(plane.created[0].SpeechConfig, &decoded); err != nil {
				t.Fatalf("decode speech config: %v", err)
			}
			if decoded.LiveEngine != tc.wantLiveEngine {
				t.Fatalf("speech_config.live_engine = %q, want %q", decoded.LiveEngine, tc.wantLiveEngine)
			}
			if tc.wantLiveEngine == voicemedia.LiveEngineOpenAI {
				if decoded.Provider != "cloud" || decoded.Tts != nil || strings.Contains(string(plane.created[0].SpeechConfig), tc.openAIKey) {
					t.Fatal("expected cloud dispatch without local TTS or secrets")
				}
				return
			}
			if decoded.Tts == nil || decoded.Tts.Engine != tc.wantTtsEngine {
				t.Fatalf("speech_config.tts = %+v, want engine %q", decoded.Tts, tc.wantTtsEngine)
			}
		})
	}
}

func TestBuildVoiceMediaPolicyCascadedLiveSupported(t *testing.T) {
	noKey := voicekey.Status{Source: voicekey.SourceNone}
	hasKey := voicekey.Status{Source: voicekey.SourceEnvironment}
	localTts := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		Tts:      &voicemedia.TtsDispatchConfig{Engine: voice.TtsEngineLocal, ModelID: "kokoro-v1.0-int8"},
	}
	systemTts := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		Tts:      &voicemedia.TtsDispatchConfig{Engine: voice.TtsEngineSystem, ComputerID: "comp_1", ModelID: voice.TtsEngineSystem},
	}

	for _, tc := range []struct {
		name               string
		available          bool
		localSpeechEnabled bool
		xai                voicekey.Status
		speech             voice.SpeechResolution
		wantCascadedLive   bool
		wantLive           bool
		wantSpeechProvider httpapi.VoiceSpeechProvider
	}{
		{
			name:               "local ASR plus local TTS enables cascaded live without xAI key",
			available:          true,
			localSpeechEnabled: true,
			xai:                noKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "local",
				LocalSpeechAvailable: true,
				LocalSpeechReady:     true,
				Dispatch:             localTts,
			},
			wantCascadedLive:   true,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderAuto,
		},
		{
			name:               "local speech_provider with xAI key keeps cloud xAI live off when ready",
			available:          true,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderLocal},
				ActiveSpeechProvider: "local",
				LocalSpeechAvailable: true,
				LocalSpeechReady:     true,
				Dispatch:             localTts,
			},
			wantCascadedLive:   true,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderLocal,
		},
		{
			name:               "local speech_provider with xAI key never leaks to cloud xAI when offline or unready",
			available:          true,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderLocal},
				ActiveSpeechProvider: "none",
				LocalSpeechAvailable: false,
				LocalSpeechReady:     false,
				Dispatch:             nil,
			},
			wantCascadedLive:   false,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderLocal,
		},
		{
			name:               "auto speech_provider resolving to local with xAI key keeps cloud xAI live off",
			available:          true,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "local",
				LocalSpeechAvailable: true,
				LocalSpeechReady:     true,
				Dispatch:             &voicemedia.SpeechDispatchConfig{Provider: "local"},
			},
			wantCascadedLive:   false,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderAuto,
		},
		{
			name:               "cloud Soniox ASR under auto plus local TTS enables both cascaded and xAI live",
			available:          true,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "cloud",
				Dispatch:             localTts,
			},
			wantCascadedLive:   true,
			wantLive:           true,
			wantSpeechProvider: httpapi.VoiceSpeechProviderAuto,
		},
		{
			name:               "cloud speech_provider with xAI key enables cloud xAI live",
			available:          true,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderCloud},
				ActiveSpeechProvider: "cloud",
				Dispatch:             localTts,
			},
			wantCascadedLive:   true,
			wantLive:           true,
			wantSpeechProvider: httpapi.VoiceSpeechProviderCloud,
		},
		{
			name:               "system TTS disables cascaded live under local speech_provider",
			available:          true,
			localSpeechEnabled: true,
			xai:                noKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderLocal},
				ActiveSpeechProvider: "local",
				Dispatch:             systemTts,
			},
			wantCascadedLive:   false,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderLocal,
		},
		{
			name:               "system TTS disables cascaded live under cloud speech_provider",
			available:          true,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderCloud},
				ActiveSpeechProvider: "cloud",
				Dispatch:             systemTts,
			},
			wantCascadedLive:   false,
			wantLive:           true,
			wantSpeechProvider: httpapi.VoiceSpeechProviderCloud,
		},
		{
			name:               "local speech disabled allows xAI live even when preference was local",
			available:          true,
			localSpeechEnabled: false,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderLocal},
				ActiveSpeechProvider: "cloud",
			},
			wantCascadedLive:   false,
			wantLive:           true,
			wantSpeechProvider: httpapi.VoiceSpeechProviderLocal,
		},
		{
			name:               "missing ASR disables cascaded live even with local TTS",
			available:          true,
			localSpeechEnabled: true,
			xai:                noKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "none",
				Dispatch:             localTts,
			},
			wantCascadedLive:   false,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderAuto,
		},
		{
			name:               "unavailable voice plane disables both cascaded and xAI live",
			available:          false,
			localSpeechEnabled: true,
			xai:                hasKey,
			speech: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderCloud},
				ActiveSpeechProvider: "local",
				Dispatch:             localTts,
			},
			wantCascadedLive:   false,
			wantLive:           false,
			wantSpeechProvider: httpapi.VoiceSpeechProviderCloud,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy := buildVoiceMediaPolicyResponse(tc.available, tc.localSpeechEnabled, tc.speech, noKey, tc.xai, noKey, "")
			if policy.CascadedLiveSupported == nil || *policy.CascadedLiveSupported != tc.wantCascadedLive {
				t.Fatalf("CascadedLiveSupported = %v, want %t", policy.CascadedLiveSupported, tc.wantCascadedLive)
			}
			if policy.LiveSupported == nil || *policy.LiveSupported != tc.wantLive {
				t.Fatalf("LiveSupported = %v, want %t", policy.LiveSupported, tc.wantLive)
			}
			if policy.LiveEnabled == nil || *policy.LiveEnabled != tc.wantLive {
				t.Fatalf("LiveEnabled = %v, want %t", policy.LiveEnabled, tc.wantLive)
			}
			if policy.SpeechProvider == nil || *policy.SpeechProvider != tc.wantSpeechProvider {
				t.Fatalf("SpeechProvider = %v, want %q", policy.SpeechProvider, tc.wantSpeechProvider)
			}
		})
	}
}

func TestVoiceSessionCreateXAILiveRespectsLocalSpeechPolicy(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name                 string
		sonioxKey            string
		wantSonioxConfigured bool
		resolution           voice.SpeechResolution
		wantStatus           int
	}{
		{
			name:                 "auto resolving to local blocks Cloud xAI Live",
			sonioxKey:            "",
			wantSonioxConfigured: false,
			resolution: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "local",
			},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name:                 "auto with explicit local model resolving to local blocks Cloud xAI Live even with Soniox key",
			sonioxKey:            "soniox-key",
			wantSonioxConfigured: true,
			resolution: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "local",
			},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name:                 "auto resolving to cloud Soniox allows Cloud xAI Live",
			sonioxKey:            "soniox-key",
			wantSonioxConfigured: true,
			resolution: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderAuto},
				ActiveSpeechProvider: "cloud",
			},
			wantStatus: http.StatusCreated,
		},
		{
			name:                 "explicit local speech provider blocks Cloud xAI Live even when offline",
			sonioxKey:            "soniox-key",
			wantSonioxConfigured: true,
			resolution: voice.SpeechResolution{
				Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderLocal},
				ActiveSpeechProvider: "none",
			},
			wantStatus: http.StatusServiceUnavailable,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plane := &recordingVoicePlane{}
			env := map[voicekey.Provider]string{voicekey.XAI: "xai-key"}
			if tc.sonioxKey != "" {
				env[voicekey.Soniox] = tc.sonioxKey
			}
			var gotSonioxConfigured bool
			a := &App{
				voiceMedia: plane,
				voiceKeys:  voicekey.New(nil, nil, voicekey.Config{Enabled: true, Environment: env}, nil),
				resolveRoomSpeech: func(_ context.Context, _, _ string, sonioxConfigured bool) (voice.SpeechResolution, error) {
					gotSonioxConfigured = sonioxConfigured
					return tc.resolution, nil
				},
			}
			engine := gin.New()
			engine.POST("/v0/rooms/:roomId/voice-sessions", func(c *gin.Context) {
				c.Set("request_id", "req-xai")
				c.Set(principalKey, principal{})
				a.createVoiceSession(c)
			})

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/voice-sessions", strings.NewReader(`{"purpose":"chat_live"}`))
			req.Header.Set("Content-Type", "application/json")
			engine.ServeHTTP(rec, req)

			if gotSonioxConfigured != tc.wantSonioxConfigured {
				t.Fatalf("sonioxConfigured = %v, want %v", gotSonioxConfigured, tc.wantSonioxConfigured)
			}
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			wantCreated := 0
			if tc.wantStatus == http.StatusCreated {
				wantCreated = 1
			}
			if len(plane.created) != wantCreated {
				t.Fatalf("created sessions = %d, want %d", len(plane.created), wantCreated)
			}
		})
	}
}
