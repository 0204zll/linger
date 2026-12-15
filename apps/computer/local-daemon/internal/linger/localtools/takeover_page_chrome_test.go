//go:build takeoverchrome

package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/jpeg"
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
			_, _ = io.WriteString(w, `<html><body><form role="dialog" style="position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:840px"><h1>Same page resumed</h1><input autofocus></form><script>window.onload = () => { document.querySelector('input').focus(); fetch("/ready") }</script></body></html>`)
			return
		}
		_, _ = io.WriteString(w, `<html><body style="display:grid;place-items:center;height:90vh;">
		<form method=post action=/done><input style="height:200px;width:300px" name=q type=password></form>
		<div style="position:fixed;top:0;left:0;width:360px">
		  <input id=readonly readonly><input id=checkbox type=checkbox><textarea id=area></textarea>
		  <div id=editor contenteditable=true>Editor</div>
		  <input id=first type=tel maxlength=1 oninput="this.nextElementSibling.focus()"><input id=second type=tel maxlength=1>
		</div></body></html>`)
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
		frame, err := p.frame(ctx)
		if err != nil {
			t.Fatal(err)
		}
		checkChromeFrame(t, frame, p)
		return frame.Width, frame.Height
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
	testChromeEditors(t, ctx, p)
	takeFrame(p)
	send("tap", "")
	if err := p.input(ctx, "text", 0, 0, 0, 0, "stale"); !errors.Is(err, errTakeoverStale) {
		t.Fatal("stale frame accepted")
	}
	takeFrame(p)
	password := p.focus
	if password == "" {
		t.Fatal("tapped password input was not recognized")
	}
	send("text", "phone")
	takeFrame(p)
	if p.focus != password {
		t.Fatal("typing changed the editor token")
	}
	send("enter", "")
	select {
	case <-loaded:
	case <-ctx.Done():
		t.Fatal("the page did not accept the form input")
	}
	if w, _ := takeFrame(p); w < 840 {
		t.Fatal("a fixed desktop dialog was clipped")
	}
	if p.focus == "" || p.focus == password {
		t.Fatal("navigation did not bind a new editor")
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

func checkChromeFrame(t *testing.T, frame takeoverFrame, p *takeoverPage) {
	t.Helper()
	if frame.Focus != p.focus {
		t.Fatal("editor not bound to the captured frame")
	}
	image, err := jpeg.Decode(bytes.NewReader(frame.Image))
	if err != nil {
		t.Fatal(err)
	}
	if r, _, _, _ := image.At(frame.Width-10, frame.Height-10).RGBA(); r < 0xf000 {
		t.Fatal("expected the white page background")
	}
}

func testChromeEditors(t *testing.T, ctx context.Context, p *takeoverPage) {
	t.Helper()
	evaluate := func(expression string) {
		t.Helper()
		var result struct{ ExceptionDetails json.RawMessage }
		if p.call(ctx, "Runtime.evaluate", map[string]any{"expression": expression}, &result) != nil || len(result.ExceptionDetails) != 0 {
			t.Fatal("test page script failed")
		}
	}
	frameFocus := func() string {
		t.Helper()
		f, err := p.frame(ctx)
		if err != nil {
			t.Fatal(err)
		}
		checkChromeFrame(t, f, p)
		return f.Focus
	}
	key := func(action, text string, want error) {
		t.Helper()
		if err := p.input(ctx, action, 0, 0, 0, 0, text); !errors.Is(err, want) {
			t.Fatalf("%s: got %v, want %v", action, err, want)
		}
	}
	for _, selector := range []string{"readonly", "checkbox"} {
		evaluate("document.getElementById('" + selector + "').focus()")
		if frameFocus() != "" {
			t.Fatal("reported a non-editable target")
		}
		key("enter", "", errTakeoverStale)
	}
	evaluate("area.focus()")
	area := frameFocus()
	if area == "" || frameFocus() != area {
		t.Fatal("unstable textarea focus")
	}
	// An unrelated layout pass must invalidate coordinates, not keystrokes.
	reflow := func() {
		evaluate("document.getElementById('readonly').style.width = (Math.round(document.getElementById('readonly').offsetWidth) + 5) + 'px'; void document.body.offsetWidth")
	}
	reflow()
	key("text", "1", nil)
	frameFocus()
	reflow()
	key("backspace", "", nil)
	evaluate("if (area.value) throw Error()")
	frameFocus()
	reflow()
	key("tap", "", errTakeoverStale)
	frameFocus()
	evaluate("if (!document.hasFocus()) throw Error();area.blur();area.focus()")
	key("text", "x", errTakeoverStale)
	if again := frameFocus(); again == "" || again == area {
		t.Fatal("reused a blurred editor")
	}
	evaluate("editor.focus()")
	key("backspace", "", errTakeoverStale)
	if frameFocus() == "" {
		t.Fatal("missed contenteditable")
	}
	evaluate("editor.blur()")
	key("enter", "", errTakeoverStale)
	if frameFocus() != "" {
		t.Fatal("retained a blurred editor")
	}
	evaluate("first.focus()")
	first := frameFocus()
	key("text", "1", nil)
	second := frameFocus()
	if first == "" || second == "" || first == second {
		t.Fatal("one-time code did not advance to a new input")
	}
	key("text", "2", nil)
	evaluate("if (first.value !== '1' || second.value !== '2') throw Error()")
	if frameFocus() != second {
		t.Fatal("unexpected focus after second digit")
	}
	key("backspace", "", nil)
	evaluate("if (second.value) throw Error();location.hash = 'next'")
	if current := frameFocus(); current == "" || current == second {
		t.Fatal("same-document navigation retained focus identity")
	}
	evaluate("second.readOnly = true")
	key("text", "3", errTakeoverStale)
	if frameFocus() != "" {
		t.Fatal("read-only editor still accepted input")
	}
	evaluate("second.blur()")
}
