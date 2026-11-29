package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestDomainRouteMemoryTTLAndExpiration(t *testing.T) {
	origNow := domainRouteNow
	t.Cleanup(func() { domainRouteNow = origNow })

	base := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	now := base
	domainRouteNow = func() time.Time { return now }

	stateDir := t.TempDir()
	m1 := &Manager{options: Options{StateDirectory: stateDir}}
	if err := m1.RecordDomainRoute("tenant-a", "owner-1", "https://Shop.Example.COM/items", domainRouteHumanlike, "bot_wall:cloudflare"); err != nil {
		t.Fatal(err)
	}

	// Still valid before the 14-day TTL elapses.
	now = base.Add(13 * 24 * time.Hour)
	if got := m1.DomainRoute("tenant-a", "owner-1", "  https://www.example.com/cart  "); got != domainRouteHumanlike {
		t.Fatalf("before TTL: DomainRoute = %q, want %q", got, domainRouteHumanlike)
	}

	// Cross-tenant and cross-owner isolation: another tenant or owner must not see it.
	if got := m1.DomainRoute("tenant-b", "owner-1", "https://www.example.com/cart"); got != "" {
		t.Fatalf("cross-tenant leak: DomainRoute = %q, want empty", got)
	}
	if got := m1.DomainRoute("tenant-a", "owner-2", "https://www.example.com/cart"); got != "" {
		t.Fatalf("cross-owner leak: DomainRoute = %q, want empty", got)
	}

	// Record a second domain right before the first expires.
	if err := m1.RecordDomainRoute("tenant-a", "owner-1", "https://other.example.org/home", domainRouteHumanlike, "launch_app"); err != nil {
		t.Fatal(err)
	}

	// Advance past 14 days for the first entry while the second remains fresh.
	now = base.Add(domainRouteTTL + time.Second)
	if got := m1.DomainRoute("tenant-a", "owner-1", "https://shop.example.com/"); got != "" {
		t.Fatalf("after TTL: DomainRoute = %q, want empty", got)
	}
	if got := m1.DomainRoute("tenant-a", "owner-1", "https://other.example.org/"); got != domainRouteHumanlike {
		t.Fatalf("fresh second domain expired prematurely: got %q", got)
	}

	// A fresh Manager loading from disk skips stale entries, preserves isolation, and retains fresh ones.
	m2 := &Manager{options: Options{StateDirectory: stateDir}}
	if got := m2.DomainRoute("tenant-a", "owner-1", "https://shop.example.com/"); got != "" {
		t.Fatalf("reloaded stale DomainRoute = %q, want empty", got)
	}
	if got := m2.DomainRoute("tenant-a", "owner-1", "https://other.example.org/"); got != domainRouteHumanlike {
		t.Fatalf("reloaded fresh DomainRoute = %q, want %q", got, domainRouteHumanlike)
	}
	if got := m2.DomainRoute("tenant-b", "owner-1", "https://other.example.org/"); got != "" {
		t.Fatalf("reloaded cross-tenant leak: got %q, want empty", got)
	}
}

func TestDomainRouteMemoryRejectsLoopbackLocalAndRawIPs(t *testing.T) {
	m := &Manager{options: Options{StateDirectory: t.TempDir()}}
	rejected := []string{
		"http://localhost:8080/app",
		"https://sub.localhost/login",
		"http://devbox.local/dashboard",
		"http://127.0.0.1:9999/test",
		"http://[::1]:8080/test",
		"https://10.0.0.5/internal",
		"http://intranet/home",
	}
	for _, raw := range rejected {
		if err := m.RecordDomainRoute("t", "o", raw, domainRouteHumanlike, "bot_wall:cloudflare"); err != nil {
			t.Fatalf("RecordDomainRoute(%q): %v", raw, err)
		}
		if got := m.DomainRoute("t", "o", raw); got != "" {
			t.Fatalf("non-public URL %q was recorded in Domain Route Memory: %q", raw, got)
		}
	}
}

func TestDomainRouteMemoryCapsEntriesAndEvictsOldest(t *testing.T) {
	origNow := domainRouteNow
	t.Cleanup(func() { domainRouteNow = origNow })

	base := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	now := base
	domainRouteNow = func() time.Time { return now }

	mBounded := &Manager{options: Options{StateDirectory: t.TempDir()}}
	for i := range maxDomainRoutes + 20 {
		now = base.Add(time.Duration(i) * time.Second)
		u := fmt.Sprintf("https://domain-%03d.com/", i)
		if err := mBounded.RecordDomainRoute("t", "o", u, domainRouteHumanlike, "bot_wall:cloudflare"); err != nil {
			t.Fatalf("record %d: %v", i, err)
		}
	}
	// Oldest 20 entries were evicted; newest maxDomainRoutes entries survive reload.
	mReload := &Manager{options: Options{StateDirectory: mBounded.options.StateDirectory}}
	for i := range 20 {
		u := fmt.Sprintf("https://domain-%03d.com/", i)
		if got := mReload.DomainRoute("t", "o", u); got != "" {
			t.Fatalf("oldest entry %s was not evicted: got %q", u, got)
		}
	}
	for i := 20; i < maxDomainRoutes+20; i++ {
		u := fmt.Sprintf("https://domain-%03d.com/", i)
		if got := mReload.DomainRoute("t", "o", u); got != domainRouteHumanlike {
			t.Fatalf("recent entry %s missing after reload: got %q", u, got)
		}
	}
	info, err := os.Stat(mBounded.domainRoutesPath("t", "o"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() >= 256*1024 {
		t.Fatalf("persisted domain routes file too large: %d bytes", info.Size())
	}
}

func TestHomeURLForLowercasesHostAndSiteOfTrimsWhitespace(t *testing.T) {
	if got := homeURLFor("  HTTPS://Shop.Example.COM:8443/search?q=1  "); got != "https://shop.example.com:8443/" {
		t.Fatalf("homeURLFor = %q, want https://shop.example.com:8443/", got)
	}
	if got := siteOf(" \t https://Sub.Example.COM/path \n "); got != "example.com" {
		t.Fatalf("siteOf = %q, want example.com", got)
	}
}

func TestLaunchAppRouteHintDoesNotBlockUnconnectedBrowserNavigate(t *testing.T) {
	m := &Manager{options: Options{StateDirectory: t.TempDir()}}
	op := &operation{
		manager: m,
		spec: provider.OperationSpec{
			AgentID:          "agent-1",
			TenantID:         "tenant-a",
			OwnerActorID:     "owner-1",
			WorkingDirectory: t.TempDir(),
		},
	}

	// Exploratory launch_app records a hint, NOT a short-circuiting block, even
	// when everyday Chrome is unconnected (skipped or Linux built-in CDP).
	op.recordLaunchDomainRoute("https://mail.google.com/mail/u/0/")
	if got := m.DomainRoute("tenant-a", "owner-1", "https://docs.google.com/"); got != domainRouteHumanlike {
		t.Fatalf("launch_app hint not recorded: got %q", got)
	}
	cancelledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := op.nativeBrowserCall(cancelledCtx, "browser_navigate", json.RawMessage(`{"url":"https://docs.google.com/document/d/1"}`))
	if err != nil && strings.Contains(err.Error(), "COMPUTER_ROUTE_HUMANLIKE") {
		t.Fatalf("launch_app hint unexpectedly blocked built-in browser_navigate across subdomains: %v", err)
	}

	// Bot-wall detections and explicit post-bot-wall user_authorized upgrades
	// MUST short-circuit browser_navigate immediately with COMPUTER_ROUTE_HUMANLIKE.
	if err := m.RecordDomainRoute("tenant-a", "owner-1", "https://shop.example.com/item", domainRouteHumanlike, "bot_wall:cloudflare"); err != nil {
		t.Fatal(err)
	}
	_, err = op.nativeBrowserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://www.example.com/cart"}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_ROUTE_HUMANLIKE") {
		t.Fatalf("bot_wall route did not short-circuit browser_navigate: %v", err)
	}

	op.recordBotWallSite("https://tickets.example.org/events")
	op.recordLaunchDomainRoute("https://tickets.example.org/events")
	_, err = op.nativeBrowserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://checkout.example.org/pay"}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_ROUTE_HUMANLIKE") {
		t.Fatalf("user_authorized post-bot-wall route did not short-circuit browser_navigate: %v", err)
	}
}
