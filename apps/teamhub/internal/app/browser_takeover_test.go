package app

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBrowserTakeoverRejectsCookieAndSpoofedHeaders(t *testing.T) {
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Set("request_id", "test")
	c.Request = httptest.NewRequest(http.MethodGet, "/v0/rooms/r/browser-takeover", nil)
	c.Request.Header.Set("X-Phone-Id", "phone")
	c.Request.Header.Set("X-Session-Id", "session")
	(&App{}).browserTakeover(c)
	if w.Code != http.StatusForbidden || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected response: %d, cache control %q", w.Code, w.Header().Get("Cache-Control"))
	}
}

func TestBrowserInputNeedsLeaseAndVersion(t *testing.T) {
	lease, version, x, y, bad := "lease", 1, 0.0, 1.0, 1.01
	for _, tc := range []struct {
		command httpapi.BrowserTakeoverCommand
		ok      bool
	}{
		{httpapi.BrowserTakeoverCommand{Action: "claim"}, true},
		{httpapi.BrowserTakeoverCommand{Action: "frame"}, false},
		{httpapi.BrowserTakeoverCommand{Action: "return"}, false},
		{httpapi.BrowserTakeoverCommand{Action: "frame", Lease: &lease}, true},
		{httpapi.BrowserTakeoverCommand{Action: "enter", Lease: &lease}, false},
		{httpapi.BrowserTakeoverCommand{Action: "enter", Lease: &lease, Version: &version}, true},
		{httpapi.BrowserTakeoverCommand{Action: "tap", X: &x, Y: &bad, Lease: &lease, Version: &version}, false},
		{httpapi.BrowserTakeoverCommand{Action: "tap", X: &x, Y: &y, Lease: &lease, Version: &version}, true},
		{httpapi.BrowserTakeoverCommand{Action: "scroll", X: &x, Y: &y, Lease: &lease, Version: &version}, false},
		{httpapi.BrowserTakeoverCommand{Action: "drag", X: &x, Y: &y, ToX: &y, ToY: &x, Lease: &lease, Version: &version}, true},
		{httpapi.BrowserTakeoverCommand{Action: "script", Lease: &lease, Version: &version}, false},
	} {
		if validTakeoverCommand(tc.command) != tc.ok {
			t.Errorf("unexpected eligibility for %s", tc.command.Action)
		}
	}
}
