package app

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestRegisterMobileRespectsEnabledFlag(t *testing.T) {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatal(err)
	}

	disabled := &App{}
	disabled.registerMobile(config.MobileConfig{
		Enabled:         false,
		StaticKeySecret: secret,
		LANAddress:      "127.0.0.1:0",
		PushServiceURL:  "https://push.example.com",
	})
	if disabled.mobileEnabled {
		t.Fatal("disabled app reported mobileEnabled = true")
	}
	if disabled.mobileGateway != nil {
		t.Fatal("disabled app created mobileGateway despite TEAMHUB_MOBILE_ENABLED=false")
	}

	enabled := &App{}
	enabled.registerMobile(config.MobileConfig{
		Enabled:         true,
		StaticKeySecret: secret,
		LANAddress:      "127.0.0.1:0",
		PushServiceURL:  "https://push.example.com",
	})
	if !enabled.mobileEnabled {
		t.Fatal("enabled app reported mobileEnabled = false")
	}
	if enabled.mobileGateway == nil {
		t.Fatal("enabled app did not create mobileGateway")
	}
}

func TestRequireMobileEnabledMiddlewareAndRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)

	disabled := &App{mobileEnabled: false}
	router := gin.New()
	router.Use(func(c *gin.Context) {
		c.Set("request_id", "req_test")
		c.Next()
	})
	router.GET("/test", disabled.requireMobileEnabled, func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/test", nil))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", recorder.Code)
	}
	var payload struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode error body: %v", err)
	}
	if payload.Error.Code != "MOBILE_NOT_AVAILABLE" {
		t.Fatalf("error.code = %q, want MOBILE_NOT_AVAILABLE", payload.Error.Code)
	}

	enabled := &App{mobileEnabled: true}
	enabledRouter := gin.New()
	enabledRouter.GET("/test", enabled.requireMobileEnabled, func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	okRecorder := httptest.NewRecorder()
	enabledRouter.ServeHTTP(okRecorder, httptest.NewRequest(http.MethodGet, "/test", nil))
	if okRecorder.Code != http.StatusOK {
		t.Fatalf("enabled status = %d, want 200", okRecorder.Code)
	}

	// Every public mobile route must be gated by requireMobileEnabled.
	mobileRouteCount := 0
	for _, r := range disabled.publicRoutes() {
		if strings.HasPrefix(r.path, "/v0/me/phone") || strings.HasPrefix(r.path, "/v0/mobile/") {
			mobileRouteCount++
			if len(r.handlers) < 3 {
				t.Errorf("%s %s has only %d handlers, expected session + requireMobileEnabled + handler", r.method, r.path, len(r.handlers))
			}
		}
	}
	if mobileRouteCount != 11 {
		t.Fatalf("found %d public mobile routes, want 11", mobileRouteCount)
	}
}
