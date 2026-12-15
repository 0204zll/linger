package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

const testVoiceKey = "sk-voice-provider-secret-1234"

type memoryVoiceKeys struct {
	mu   sync.Mutex
	rows map[string][]byte
}

func (m *memoryVoiceKeys) GetVoiceProviderKey(_ context.Context, provider string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sealed, ok := m.rows[provider]; ok {
		return sealed, nil
	}
	return nil, pgx.ErrNoRows
}

func (m *memoryVoiceKeys) UpsertVoiceProviderKey(_ context.Context, arg store.UpsertVoiceProviderKeyParams) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rows == nil {
		m.rows = map[string][]byte{}
	}
	m.rows[arg.Provider] = arg.ApiKeyCiphertext
	return nil
}

type voiceKeyCheck func(context.Context, voicekey.Provider, string) error

func (f voiceKeyCheck) Check(ctx context.Context, provider voicekey.Provider, key string) error {
	return f(ctx, provider, key)
}

// syncBuffer collects log lines written while a test reads them.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func newVoiceKeyTestApp(t *testing.T, cfg voicekey.Config, check voiceKeyCheck) (*App, *syncBuffer) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	if check == nil {
		check = func(context.Context, voicekey.Provider, string) error { return nil }
	}
	a := &App{
		cfg:    config.ForTest(func(c *config.Config) { c.Voice.RuntimeToken = "voice-token" }),
		logger: logger, voiceMedia: voicemedia.New(nil, nil, nil),
		voiceKeys: voicekey.New(&memoryVoiceKeys{}, check, cfg, logger),
	}
	return a, logs
}

func testSecretBox(t *testing.T) *secretbox.Box {
	t.Helper()
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	return box
}

func putVoiceKey(a *App, provider, body string) *httptest.ResponseRecorder {
	engine := gin.New()
	engine.PUT("/v0/voice-provider-keys/:provider", func(c *gin.Context) {
		c.Set("request_id", "request-voice-key")
		a.saveVoiceProviderKey(c)
	})
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodPut, "/v0/voice-provider-keys/"+provider, strings.NewReader(body)))
	return response
}

// Stored voice provider keys are never disclosed back to browsers over the
// public API; GET /v0/voice-provider-keys/:provider is not mounted.
func TestGetVoiceProviderKeyRouteIsNotMounted(t *testing.T) {
	a, _ := newVoiceKeyTestApp(t, voicekey.Config{Enabled: true, Box: testSecretBox(t)}, nil)
	if err := a.voiceKeys.Save(t.Context(), voicekey.XAI, testVoiceKey); err != nil {
		t.Fatal(err)
	}
	engine := gin.New()
	a.registerContractRoutes(engine)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/v0/voice-provider-keys/xai", nil))
	if response.Code != http.StatusNotFound || strings.Contains(response.Body.String(), testVoiceKey) {
		t.Fatalf("GET voice provider key = %d %s", response.Code, response.Body)
	}
}

// A save answers only after Node Services reports its voice workers ready, so
// a session started right after the save finds a registered worker.
func TestSaveVoiceProviderKeyWaitsForVoiceWorkers(t *testing.T) {
	a, logs := newVoiceKeyTestApp(t, voicekey.Config{Enabled: true, Box: testSecretBox(t)}, nil)
	started := make(chan struct{})
	release := make(chan struct{})
	a.reconcileVoiceWorkers = func(ctx context.Context) (bool, error) {
		if _, ok := ctx.Deadline(); !ok {
			t.Error("the reconcile has no deadline")
		}
		close(started)
		<-release
		return true, nil
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- putVoiceKey(a, "soniox", `{"api_key":"  `+testVoiceKey+`  "}`) }()
	select {
	case <-started:
	case <-time.After(30 * time.Second):
		t.Fatal("Node Services was not asked to reconcile")
	}
	select {
	case response := <-done:
		t.Fatalf("the save answered before the workers were ready: %d", response.Code)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	response := <-done
	if response.Code != http.StatusOK || response.Body.String() != `{"can_save":true,"source":"stored"}` {
		t.Fatalf("save = %d %s", response.Code, response.Body)
	}
	if strings.Contains(logs.String(), "voice.workers_not_ready") {
		t.Fatalf("ready workers logged as not ready: %s", logs.String())
	}
}

// Workers that are not ready, or a reconcile that fails, never fail the save;
// they log the reason without the key.
func TestSaveVoiceProviderKeyLogsVoiceWorkersNotReady(t *testing.T) {
	for _, tc := range []struct {
		name   string
		result func(context.Context) (bool, error)
		reason string
	}{
		{"not ready", func(context.Context) (bool, error) { return false, nil }, `"reason":"not_ready"`},
		{"status", func(context.Context) (bool, error) { return false, voiceReconcileStatusError{status: 503} }, `"reason":"status","status":503`},
		{"error", func(context.Context) (bool, error) { return false, errors.New("connection refused") }, `"reason":"error"`},
		{"timeout", func(ctx context.Context) (bool, error) {
			timeout, cancel := context.WithTimeout(ctx, time.Millisecond)
			defer cancel()
			<-timeout.Done()
			return false, timeout.Err()
		}, `"reason":"error"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, logs := newVoiceKeyTestApp(t, voicekey.Config{Enabled: true, Box: testSecretBox(t)}, nil)
			a.reconcileVoiceWorkers = tc.result
			response := putVoiceKey(a, "xai", `{"api_key":"`+testVoiceKey+`"}`)
			if response.Code != http.StatusOK || response.Body.String() != `{"can_save":true,"source":"stored"}` {
				t.Fatalf("save = %d %s", response.Code, response.Body)
			}
			if !strings.Contains(logs.String(), `"msg":"voice.workers_not_ready"`) || !strings.Contains(logs.String(), tc.reason) {
				t.Fatalf("no not-ready log with %s: %s", tc.reason, logs.String())
			}
			if key, _ := a.voiceKeys.Effective(t.Context(), voicekey.XAI); key != testVoiceKey {
				t.Fatalf("effective key = %q", key)
			}
			if strings.Contains(response.Body.String(), testVoiceKey) || strings.Contains(logs.String(), testVoiceKey) {
				t.Fatal("the key leaked into the response or the logs")
			}
		})
	}
}

func TestSaveVoiceProviderKeyErrors(t *testing.T) {
	rejected := func(context.Context, voicekey.Provider, string) error { return voicekey.ErrRejected }
	noBalance := func(context.Context, voicekey.Provider, string) error { return voicekey.ErrNoBalance }
	rateLimited := func(context.Context, voicekey.Provider, string) error { return voicekey.ErrRateLimited }
	noRealtime := func(context.Context, voicekey.Provider, string) error { return voicekey.ErrNoRealtime }
	unreachable := func(context.Context, voicekey.Provider, string) error { return voicekey.ErrProviderUnavailable }
	box := testSecretBox(t)
	for _, tc := range []struct {
		name, provider, body string
		cfg                  voicekey.Config
		check                voiceKeyCheck
		status               int
		code                 string
	}{
		{"unknown provider", "unknown", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, nil, http.StatusBadRequest, "INVALID_REQUEST"},
		{"malformed body", "soniox", `{"key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, nil, http.StatusBadRequest, "INVALID_REQUEST"},
		{"blank key", "soniox", `{"api_key":"   "}`, voicekey.Config{Enabled: true, Box: box}, nil, http.StatusBadRequest, "INVALID_REQUEST"},
		{"rejected", "soniox", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, rejected, http.StatusBadRequest, "VOICE_KEY_REJECTED"},
		{"rate limited", "openai", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, rateLimited, http.StatusTooManyRequests, "VOICE_PROVIDER_RATE_LIMITED"},
		{"no balance", "soniox", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, noBalance, http.StatusBadRequest, "VOICE_KEY_NO_BALANCE"},
		{"no realtime permission", "soniox", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, noRealtime, http.StatusBadRequest, "VOICE_KEY_NO_REALTIME_PERMISSION"},
		{"unreachable", "xai", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box}, unreachable, http.StatusServiceUnavailable, "VOICE_PROVIDER_UNAVAILABLE"},
		{"environment", "xai", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true, Box: box, Environment: map[voicekey.Provider]string{voicekey.XAI: "env-key"}}, nil, http.StatusConflict, "VOICE_KEY_FROM_ENVIRONMENT"},
		{"no encryption key", "soniox", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Enabled: true}, nil, http.StatusServiceUnavailable, "VOICE_KEY_STORAGE_UNAVAILABLE"},
		{"voice off", "soniox", `{"api_key":"` + testVoiceKey + `"}`, voicekey.Config{Box: box}, nil, http.StatusServiceUnavailable, "VOICE_MEDIA_OFF"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, logs := newVoiceKeyTestApp(t, tc.cfg, tc.check)
			a.reconcileVoiceWorkers = func(context.Context) (bool, error) {
				t.Error("a refused save notified Node Services")
				return true, nil
			}
			response := putVoiceKey(a, tc.provider, tc.body)
			if response.Code != tc.status || !strings.Contains(response.Body.String(), `"code":"`+tc.code+`"`) {
				t.Fatalf("save = %d %s", response.Code, response.Body)
			}
			if strings.Contains(response.Body.String(), testVoiceKey) || strings.Contains(logs.String(), testVoiceKey) {
				t.Fatal("the key leaked into the response or the logs")
			}
		})
	}
}

func getRuntimeVoiceKeys(a *App, authorization string) *httptest.ResponseRecorder {
	engine := gin.New()
	a.registerContractRoutes(engine)
	request := httptest.NewRequest(http.MethodGet, "/internal/v1/voice/provider-keys", nil)
	if authorization != "" {
		request.Header.Set("Authorization", authorization)
	}
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)
	return response
}

func TestSaveOpenAILiveKeyAlongsideGrok(t *testing.T) {
	a, logs := newVoiceKeyTestApp(t, voicekey.Config{
		Enabled: true, Box: testSecretBox(t), Environment: map[voicekey.Provider]string{voicekey.XAI: "xai-env-key"},
	}, nil)
	saved := putVoiceKey(a, "openai", `{"api_key":"`+testVoiceKey+`"}`)
	if saved.Code != http.StatusOK || saved.Body.String() != `{"can_save":true,"source":"stored"}` || strings.Contains(logs.String(), testVoiceKey) {
		t.Fatal("saving the OpenAI key must return only its status and keep the key out of logs")
	}
	if denied := getRuntimeVoiceKeys(a, ""); denied.Code != http.StatusUnauthorized || strings.Contains(denied.Body.String(), testVoiceKey) {
		t.Fatal("runtime keys must stay private")
	}
	runtime := getRuntimeVoiceKeys(a, "Bearer voice-token")
	if runtime.Code != http.StatusOK || runtime.Header().Get("Cache-Control") != "no-store" ||
		!strings.Contains(runtime.Body.String(), `"openai_api_key":"`+testVoiceKey+`"`) ||
		!strings.Contains(runtime.Body.String(), `"xai_api_key":"xai-env-key"`) {
		t.Fatal("the authorized worker needs both provider keys")
	}
}

func TestGetVoiceProviderKeysReturnsEffectiveKeysToTheVoiceRuntime(t *testing.T) {
	a, _ := newVoiceKeyTestApp(t, voicekey.Config{
		Enabled: true, Box: testSecretBox(t), Environment: map[voicekey.Provider]string{voicekey.XAI: "xai-env-key"},
	}, nil)
	for _, authorization := range []string{"", "Bearer wrong-token"} {
		if response := getRuntimeVoiceKeys(a, authorization); response.Code != http.StatusUnauthorized || strings.Contains(response.Body.String(), "xai-env-key") {
			t.Fatalf("auth %q = %d %s", authorization, response.Code, response.Body)
		}
	}
	response := getRuntimeVoiceKeys(a, "Bearer voice-token")
	if response.Code != http.StatusOK || response.Body.String() != `{"xai_api_key":"xai-env-key"}` || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("keys = %d %s cache=%q", response.Code, response.Body, response.Header().Get("Cache-Control"))
	}
	if err := a.voiceKeys.Save(t.Context(), voicekey.Soniox, testVoiceKey); err != nil {
		t.Fatal(err)
	}
	response = getRuntimeVoiceKeys(a, "Bearer voice-token")
	if response.Code != http.StatusOK || response.Body.String() != `{"soniox_api_key":"`+testVoiceKey+`","xai_api_key":"xai-env-key"}` {
		t.Fatalf("keys after save = %d %s", response.Code, response.Body)
	}
}

// With voice media off the read still answers, without any key, so Node
// Services stops its voice workers instead of retrying a missing route.
func TestGetVoiceProviderKeysWithVoiceOff(t *testing.T) {
	a, _ := newVoiceKeyTestApp(t, voicekey.Config{
		Box: testSecretBox(t), Environment: map[voicekey.Provider]string{voicekey.Soniox: "soniox-env-key", voicekey.XAI: "xai-env-key"},
	}, nil)
	a.voiceMedia = nil
	response := getRuntimeVoiceKeys(a, "Bearer voice-token")
	if response.Code != http.StatusOK || response.Body.String() != `{}` || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("keys = %d %s", response.Code, response.Body)
	}
}
