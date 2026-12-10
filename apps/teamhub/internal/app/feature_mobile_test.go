package app

import (
	"crypto/rand"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestRegisterMobileRequiresStaticKeySecret(t *testing.T) {
	withoutSecret := &App{}
	withoutSecret.registerMobile(config.MobileConfig{
		LANAddress:     "127.0.0.1:0",
		PushServiceURL: "https://push.example.com",
	})
	if withoutSecret.mobileGateway != nil {
		t.Fatal("app without StaticKeySecret created mobileGateway")
	}

	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatal(err)
	}
	withSecret := &App{}
	withSecret.registerMobile(config.MobileConfig{
		StaticKeySecret: secret,
		LANAddress:      "127.0.0.1:0",
		PushServiceURL:  "https://push.example.com",
	})
	if withSecret.mobileGateway == nil {
		t.Fatal("app with StaticKeySecret did not create mobileGateway")
	}
}

func TestPublicMobileRoutesRequireSession(t *testing.T) {
	a := &App{}
	mobileRouteCount := 0
	for _, r := range a.publicRoutes() {
		if strings.HasPrefix(r.path, "/v0/me/phone") || strings.HasPrefix(r.path, "/v0/mobile/") {
			mobileRouteCount++
			if len(r.handlers) != 2 {
				t.Errorf("%s %s has %d handlers, expected session + handler", r.method, r.path, len(r.handlers))
			}
		}
	}
	if mobileRouteCount != 12 {
		t.Fatalf("found %d public mobile routes, want 12", mobileRouteCount)
	}
}
