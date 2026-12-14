//go:build takeoverchrome

package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// TestTakeoverChrome uses a disposable profile, the installed Chrome and
// Playwright MCP. Set LINGER_COMPUTER_TOOLS to the bundle's tools directory.
func TestTakeoverChrome(t *testing.T) {
	tools := os.Getenv("LINGER_COMPUTER_TOOLS")
	if tools == "" {
		t.Fatal("set LINGER_COMPUTER_TOOLS to the installed computer tools")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	loaded := make(chan struct{}, 1)
	landing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ready" {
			select {
			case loaded <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.URL.Path == "/done" {
			if r.FormValue("q") != "phone" {
				http.Error(w, "unexpected input", 400)
				return
			}
			_, _ = io.WriteString(w, `<html><body><form role="dialog" style="position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:840px"><h1>Same page resumed</h1></form><script>window.onload = () => fetch("/ready")</script></body></html>`)
			return
		}
		_, _ = io.WriteString(w, `<html><body style="display:grid;place-items:center;height:90vh;"><form method=post action=/done><input style="height:200px;width:300px" name=q></form></body></html>`)
	}))
	defer landing.Close()
	state := t.TempDir()
	profile := filepath.Join(state, "profile")
	env := map[string]string{}
	for _, key := range childEnvironmentKeys {
		env[key] = os.Getenv(key)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory: state, NodePath: node, Environment: env,
		PlaywrightEntry: filepath.Join(tools, "node_modules", "@playwright", "mcp", "cli.js"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	chrome := chromeExecutable(m.env)
	cmd := exec.CommandContext(ctx, chrome, "--headless", "--no-first-run", "--disable-background-networking", "--disable-default-apps", "--no-default-browser-check", "--remote-debugging-port=0", "--user-data-dir="+profile, "about:blank")
	cmd.Env = m.env
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	nb := &nativeBrowser{done: make(chan struct{}), stop: cancel}
	go func() { nb.err = cmd.Wait(); close(nb.done) }()
	if _, err := m.awaitNativeBrowser(ctx, "test", nb, filepath.Join(profile, "DevToolsActivePort")); err != nil {
		t.Fatal(err)
	}
	op := &operation{manager: m, spec: provider.OperationSpec{AgentID: "test", WorkingDirectory: t.TempDir()}, nativeBrowser: nb, label: "test", cancel: func() {}}
	defer op.close()
	raw, err := op.nativeBrowserCall(ctx, "browser_navigate", json.RawMessage(fmt.Sprintf(`{"url":%q}`, landing.URL)))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), landing.URL) {
		t.Fatal("navigation result omitted address")
	}
	targetID := op.pages.targetID
	if targetID == "" {
		t.Fatal("target ID missing")
	}
	testOrigin, _ := op.pages.current()
	if testOrigin == "" {
		t.Fatal("no current URL")
	}
	if _, err := op.pinTakeoverPage(ctx, "https://other.example"); !errors.Is(err, errTakeoverPageLost) {
		t.Fatal("allowed a different origin")
	}
	op.chromeSites = map[string]bool{siteOf(landing.URL): true}
	if _, err := op.pinTakeoverPage(ctx, landing.URL); !errors.Is(err, errTakeoverPageLost) {
		t.Fatal("selected the CDP tab for an ambiguous OS window report")
	}
	op.chromeSites = nil
	p, err := op.pinTakeoverPage(ctx, landing.URL)
	if err != nil {
		t.Fatalf("pin: %v", err)
	}
	defer p.close()
	if len(m.lane(browserLane(op.spec.AgentID))) != 1 || len(op.browserCalls) != 1 || op.browser != nil {
		t.Fatal("the browser tool was not suspended")
	}
	if p.viewportWidth != 0 {
		t.Fatal("changed the viewport before claim")
	}
	original, err := p.view(ctx)
	if err != nil {
		t.Fatal(err)
	}
	checkDesktop := func(v takeoverView) {
		t.Helper()
		if original.ClientWidth != v.ClientWidth || original.ClientHeight != v.ClientHeight {
			t.Fatalf("desktop size not restored: %vx%v, want %vx%v", v.ClientWidth, v.ClientHeight, original.ClientWidth, original.ClientHeight)
		}
	}
	takeFrame := func(p *takeoverPage) (int, int) {
		t.Helper()
		_, width, height, err := p.frame(ctx)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("frame: %dx%d", width, height)
		return width, height
	}
	send := func(action, text string) {
		if err := p.input(ctx, action, .5, .5, .5, .5, text); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.setPhoneViewport(ctx); err != nil {
		t.Fatal(err)
	}
	if w, h := takeFrame(p); w != 860 || h != 1360 {
		t.Fatal("expected a portrait viewport")
	}
	if p.seen.loader != original.loader || p.seen.url != original.url {
		t.Fatal("claim caused navigation")
	}
	if err := p.restoreViewport(ctx); err != nil {
		t.Fatal(err)
	}
	if err := p.input(ctx, "tap", .5, .5, 0, 0, ""); !errors.Is(err, errTakeoverStale) {
		t.Fatal("accepted input for the released viewport")
	}
	takeFrame(p)
	checkDesktop(p.seen)
	if err := p.setPhoneViewport(ctx); err != nil {
		t.Fatal(err)
	}
	takeFrame(p)
	send("tap", "")
	if err := p.input(ctx, "text", 0, 0, 0, 0, "stale"); !errors.Is(err, errTakeoverStale) {
		t.Fatal("stale frame accepted")
	}
	takeFrame(p)
	send("text", "phone")
	takeFrame(p)
	send("enter", "")
	select {
	case <-loaded:
	case <-ctx.Done():
		t.Fatal("the page did not accept the form input")
	}
	if w, _ := takeFrame(p); w < 840 {
		t.Fatal("a fixed desktop dialog was clipped")
	}
	if err := p.validate(ctx); err != nil {
		t.Fatal(err)
	}
	// A canceled request cannot clear emulation. close must still restore it.
	aborted, abort := context.WithCancel(ctx)
	abort()
	if p.restoreViewport(aborted) == nil {
		t.Fatal("a canceled request acknowledged viewport restoration")
	}
	p.close()
	if _, err := op.nativeBrowserCall(ctx, "browser_navigate", json.RawMessage(`{"url":"about:blank"}`)); !errors.Is(err, errNotSent) {
		t.Fatal("sent a navigation before read-back")
	}
	raw, err = op.nativeBrowserCall(ctx, "browser_snapshot", json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "Same page resumed") {
		t.Fatal("the Agent did not read back the form result")
	}
	if op.pages.targetID != targetID {
		t.Fatal("the Agent changed targets")
	}
	t.Log("same target read back after handoff")
	p2, err := op.pinTakeoverPage(ctx, landing.URL)
	if err != nil {
		t.Fatal(err)
	}
	takeFrame(p2)
	checkDesktop(p2.seen)
	p2.close()
	if err := nb.close(); err != nil {
		t.Fatal(err)
	}
	if _, err := op.nativeBrowserCall(ctx, "browser_snapshot", json.RawMessage(`{}`)); !errors.Is(err, errTakeoverPageLost) || !op.takeoverStopped {
		t.Fatal("reopened a lost target")
	}
}
