package app

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

type recordingVoicePlane struct {
	voicemedia.Plane
	created   []voicemedia.CreateVoiceSessionRequest
	createErr error
}

func (p *recordingVoicePlane) CreateVoiceSession(_ context.Context, request voicemedia.CreateVoiceSessionRequest) (voicemedia.VoiceSession, error) {
	p.created = append(p.created, request)
	return voicemedia.VoiceSession{ID: "voice_session_1", Purpose: request.Purpose, Status: "connected"}, p.createErr
}

type blockedSpeechGateway struct {
	roomagent.LocalComputerManagement
	commands []roomagent.LocalSpeechActionCommand
	stopped  error
}

func (g *blockedSpeechGateway) ActOnLocalSpeech(ctx context.Context, command roomagent.LocalSpeechActionCommand) (*roomagent.LocalSpeechActionRefusal, error) {
	g.commands = append(g.commands, command)
	<-ctx.Done()
	g.stopped = ctx.Err()
	return nil, ctx.Err()
}

func TestMeetingSpeechPreload(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name                               string
		purpose                            string
		warm, rejected, canceled, wantLoad bool
	}{
		{name: "idle local model", purpose: "hardware_control", wantLoad: true},
		{name: "already warm", purpose: "hardware_control", warm: true},
		{name: "session conflict", purpose: "hardware_control", rejected: true},
		{name: "request canceled", purpose: "hardware_control", canceled: true},
		{name: "dictation", purpose: "chat_dictation"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				plane := &recordingVoicePlane{}
				wantStatus := http.StatusCreated
				if tc.rejected {
					plane.createErr = voicemedia.ErrCaptureConflict
					wantStatus = http.StatusConflict
				}
				gateway := &blockedSpeechGateway{}
				gpu := false
				dispatch := &voicemedia.SpeechDispatchConfig{
					Provider: "local", TenantID: "tenant", OwnerActorID: "owner", ComputerID: "computer",
					ModelID: "sensevoice-small", UseGPU: &gpu,
				}
				a := &App{
					workerContext: t.Context(), localComputers: gateway, voiceMedia: plane,
					voiceKeys: voicekey.New(nil, nil, voicekey.Config{Enabled: true}, nil),
					resolveRoomSpeech: func(context.Context, string, string, bool) (voice.SpeechResolution, error) {
						return voice.SpeechResolution{ActiveSpeechProvider: "local", Dispatch: dispatch, PreloadLocalSpeech: !tc.warm}, nil
					},
				}
				response := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(response)
				c.Set(principalKey, principal{})
				c.Set("request_id", "request")
				c.Request = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"purpose":"`+tc.purpose+`"}`))
				if tc.canceled {
					ctx, cancel := context.WithCancel(c.Request.Context())
					cancel()
					c.Request = c.Request.WithContext(ctx)
				}
				start := time.Now()
				a.createVoiceSession(c)
				synctest.Wait()
				if response.Code != wantStatus || gateway.stopped != nil {
					t.Fatalf("session returned %d, gateway already finished: %v", response.Code, gateway.stopped)
				}
				if !tc.wantLoad {
					if len(gateway.commands) != 0 {
						t.Fatal("unexpected model load")
					}
					return
				}
				if len(gateway.commands) != 1 {
					t.Fatalf("got %d loads", len(gateway.commands))
				}
				cmd := gateway.commands[0]
				if cmd.Action != "load" || cmd.TenantID != dispatch.TenantID || cmd.OwnerActorID != dispatch.OwnerActorID ||
					cmd.ComputerID != dispatch.ComputerID || cmd.ModelID != dispatch.ModelID || cmd.UseGPU == nil || *cmd.UseGPU ||
					cmd.RequestID == "" || !cmd.ExpiresAt.After(start) || cmd.KeepLoadedSeconds != nil {
					t.Fatalf("unexpected command: %+v", cmd)
				}
				a.workerWG.Wait()
				if !errors.Is(gateway.stopped, context.DeadlineExceeded) || len(gateway.commands) != 1 || time.Since(start) > 5*time.Second {
					t.Fatal("a slow load must time out without retry")
				}
			})
		})
	}
}

// The Mobile App names itself so its Live session gets no page tools; a
// request without a client is the browser's. Mobile voice sessions require a
// paired phone session from the Mobile Gateway.
func TestVoiceSessionCreateCarriesItsClient(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name       string
		body, want string
		fromPhone  bool
		status     int
	}{
		{
			name:      "mobile via paired phone",
			body:      `{"purpose":"chat_live","client":"mobile"}`,
			want:      voicemedia.ClientMobile,
			fromPhone: true,
			status:    http.StatusCreated,
		},
		{
			name:      "mobile rejected without paired phone session",
			body:      `{"purpose":"chat_live","client":"mobile"}`,
			fromPhone: false,
			status:    http.StatusForbidden,
		},
		{
			name:   "web explicit client",
			body:   `{"purpose":"chat_live","client":"web"}`,
			want:   voicemedia.ClientWeb,
			status: http.StatusCreated,
		},
		{
			name:   "web default client",
			body:   `{"purpose":"chat_live"}`,
			want:   voicemedia.ClientWeb,
			status: http.StatusCreated,
		},
		{
			name:   "invalid client rejected",
			body:   `{"purpose":"chat_live","client":"watch"}`,
			status: http.StatusBadRequest,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plane := &recordingVoicePlane{}
			a := &App{
				voiceMedia: plane,
				voiceKeys: voicekey.New(nil, nil, voicekey.Config{
					Enabled: true, Environment: map[voicekey.Provider]string{voicekey.XAI: "xai-key"},
				}, nil),
			}
			engine := gin.New()
			engine.POST("/v0/rooms/:roomId/voice-sessions", func(c *gin.Context) {
				c.Set("request_id", "request")
				c.Set(principalKey, principal{})
				if tc.fromPhone {
					c.Request = c.Request.WithContext(mobilegateway.WithPhoneSession(c.Request.Context(), []byte("digest")))
				}
				a.createVoiceSession(c)
			})
			response := httptest.NewRecorder()
			engine.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/v0/rooms/room/voice-sessions", strings.NewReader(tc.body)))
			if response.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", response.Code, tc.status, response.Body)
			}
			if tc.want == "" {
				if len(plane.created) != 0 {
					t.Fatalf("created %v for rejected client", plane.created)
				}
				return
			}
			if len(plane.created) != 1 || plane.created[0].Client != tc.want {
				t.Fatalf("created %v, want client %q", plane.created, tc.want)
			}
		})
	}
}
