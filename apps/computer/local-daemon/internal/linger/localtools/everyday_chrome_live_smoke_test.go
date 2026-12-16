//go:build darwin

package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestEverydayChromeLiveOcclusionSmoke(t *testing.T) {
	if os.Getenv("LINGER_EVERYDAY_CHROME_LIVE_SMOKE") != "1" {
		t.Skip("opt-in live macOS everyday Chrome occlusion smoke test")
	}
	restoreRealMacWindowServer(t)

	cuaPath := os.Getenv("LINGER_COMPUTER_CUA_PATH")
	if cuaPath == "" {
		cuaPath = "/Applications/Linger Canary.app/Contents/Resources/cli/computer-tools/cua/cua-driver"
	}
	if _, err := os.Stat(cuaPath); err != nil {
		t.Fatalf("cua-driver not found at %s: %v", cuaPath, err)
	}
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node not found: %v", err)
	}
	playwrightEntry, err := filepath.Abs("../../../../node_modules/@playwright/mcp/cli.js")
	if err != nil {
		t.Fatalf("resolve playwright entry: %v", err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()

	// 1. Pre-flight: record everyday Chrome PID and count of Google Chrome main processes.
	beforePID, beforeCmd, err := everydayChromePID(ctx)
	if err != nil || beforePID <= 0 {
		t.Fatalf("expected everyday Google Chrome to be running before smoke test, got pid=%d cmd=%q err=%v", beforePID, beforeCmd, err)
	}
	beforeChromeMainPIDs := listMainChromePIDs(t)
	t.Logf("Pre-flight: everydayChromePID=%d, allChromeMainPIDs=%v, hasDisableOcclusionFlag=%v",
		beforePID, beforeChromeMainPIDs, strings.Contains(beforeCmd, "--disable-backgrounding-occluded-windows"))

	// Start a local HTTP fixture page with distinct content and interactive button.
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprint(w, `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Linger Everyday Chrome Smoke</title></head>
<body style="font-family: -apple-system, sans-serif; padding: 40px;">
  <h1>Everyday Chrome Smoke Target</h1>
  <p id="status">Initial ready state</p>
  <button id="smoke-btn" onclick="document.getElementById('status').textContent='Clicked OK'">Confirm Smoke Action</button>
</body>
</html>`)
	}))
	defer fixture.Close()

	// Create isolated Manager with real cua-driver + BindUI.
	root := t.TempDir()
	env := map[string]string{}
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok && k != "" {
			env[k] = v
		}
	}
	m, err := New(Options{
		StateDirectory:  filepath.Join(root, "state"),
		NodePath:        nodePath,
		PlaywrightEntry: playwrightEntry,
		CuaPath:         cuaPath,
		Environment:     env,
	})
	if err != nil {
		t.Fatalf("localtools.New: %v", err)
	}
	defer func() { _ = m.Close() }()

	identity := mcpproxy.OperationIdentity{
		OperationID:      "everyday-chrome-live-smoke",
		ExecutionLeaseID: "smoke-lease",
		RuntimeType:      "codex",
	}
	set, err := mcpproxy.Open(ctx, json.RawMessage(`[]`), identity)
	if err != nil {
		t.Fatalf("mcpproxy.Open: %v", err)
	}
	defer set.Close()

	spec := provider.OperationSpec{
		TenantID:         "smoke-tenant",
		OwnerActorID:     "smoke-owner",
		AgentID:          "smoke-agent",
		WorkingDirectory: root,
	}
	if err := m.Bind(ctx, spec, identity, set); err != nil {
		t.Fatalf("Manager.Bind: %v", err)
	}
	if err := m.BindUI(ctx, spec, identity, set); err != nil {
		t.Fatalf("Manager.BindUI: %v", err)
	}
	clearReviewer, err := set.RegisterToolReviewer(nil)
	if err != nil {
		t.Fatalf("RegisterToolReviewer: %v", err)
	}
	defer clearReviewer()

	var config struct {
		Servers map[string]struct {
			URL string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(set.Config(), &config); err != nil {
		t.Fatalf("unmarshal set config: %v", err)
	}
	f := &uiRuntimeFixture{set: set, url: config.Servers["computer"].URL}

	var op *operation
	for candidate := range m.operations {
		op = candidate
	}
	if op == nil {
		t.Fatal("operation not bound")
	}

	var openedPID int
	t.Cleanup(func() {
		// Close temporary TextEdit document if we opened one.
		_ = exec.Command("osascript", "-e", `tell application "TextEdit"
			repeat with d in (every document)
				try
					if (text of d as string) contains "Linger Occlusion Cover" then
						close d saving no
					end if
				end try
			end repeat
		end tell`).Run()
		// Close ONLY the test Chrome window we opened (by exact PID + unique title).
		if openedPID > 0 {
			_ = exec.Command("osascript", "-e", fmt.Sprintf(`tell application "System Events"
				set proc to first application process whose unix id is %d
				repeat while (count of (every window of proc whose name starts with "Linger Everyday Chrome Smoke")) > 0
					set w to first window of proc whose name starts with "Linger Everyday Chrome Smoke"
					try
						set value of attribute "AXMinimized" of w to false
					end try
					click (first button of w whose subrole is "AXCloseButton")
					delay 0.1
				end repeat
			end tell`, openedPID)).Run()
		}
	})

	type uiExecEnvelope struct {
		IsError    bool `json:"isError"`
		Structured struct {
			OK              bool                `json:"ok"`
			Value           map[string]any      `json:"value"`
			Error           string              `json:"error"`
			ErrorCode       string              `json:"error_code"`
			Escalation      string              `json:"escalation"`
			Hint            string              `json:"hint"`
			WindowOcclusion windowOcclusionInfo `json:"window_occlusion"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	runCode := func(code string) uiExecEnvelope {
		t.Helper()
		raw := f.execute(t, code)
		var env uiExecEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("unmarshal ui_exec envelope: %v\nraw=%s", err, string(raw))
		}
		return env
	}

	// 2. Leg 1: ui.humanPage(url) reuses everyday Chrome without spawning an isolated instance.
	t.Logf("Leg 1: calling ui.humanPage(%q)", fixture.URL)
	r1 := runCode(fmt.Sprintf(`
		const hv = await ui.humanPage(%q);
		const full = await hv.full();
		return {
			pid: hv.pid,
			windowId: hv.windowId,
			channel: hv.channel,
			isolated: hv.isolated,
			keysRefused: hv.keysRefused,
			textLen: String(full.text || "").length,
			hasHeading: String(full.text || "").includes("Everyday Chrome Smoke Target"),
			hasButton: String(full.text || "").includes("Confirm Smoke Action"),
		};
	`, fixture.URL))
	t.Logf("Leg 1 result: isError=%v structured=%s", r1.IsError, smokeJSON(r1.Structured))
	if r1.IsError {
		t.Fatalf("Leg 1 failed: %s", smokeJSON(r1))
	}
	val1 := r1.Structured.Value
	pid1 := int(smokeNum(val1["pid"]))
	openedPID = pid1
	openedWindowID := int64(smokeNum(val1["windowId"]))
	if pid1 != beforePID {
		t.Fatalf("expected reused everyday Chrome PID=%d, got %d", beforePID, pid1)
	}
	if openedWindowID <= 0 {
		t.Fatalf("expected positive windowId, got %d", openedWindowID)
	}
	if ch, _ := val1["channel"].(string); ch != "everyday_chrome" {
		t.Fatalf("expected channel=everyday_chrome, got %q", ch)
	}
	if iso, _ := val1["isolated"].(bool); iso {
		t.Fatalf("expected isolated=false, got true")
	}
	if kr, _ := val1["keysRefused"].(bool); !kr {
		t.Fatalf("expected keysRefused=true on macOS everyday Chrome, got %v", val1["keysRefused"])
	}
	if hasBtn, _ := val1["hasButton"].(bool); !hasBtn {
		t.Fatalf("expected real AX web content with 'Confirm Smoke Action' button, got %s", smokeJSON(val1))
	}

	// Assert shared window metadata recorded occlusion_sensitive=true.
	sw, okSW := m.sharedWindowOf(pid1)
	t.Logf("Shared window record: ok=%v %+v", okSW, sw)
	if !okSW || !sw.OcclusionSensitive {
		t.Fatalf("expected sharedWindow with OcclusionSensitive=true, got ok=%v %+v", okSW, sw)
	}

	// Assert ZERO new Chrome main processes spawned and ZERO agent-chrome instances.
	afterChromeMainPIDs := listMainChromePIDs(t)
	t.Logf("Chrome main PIDs after launch: %v", afterChromeMainPIDs)
	if len(afterChromeMainPIDs) != len(beforeChromeMainPIDs) {
		t.Fatalf("expected ZERO new Chrome main processes (before=%v, after=%v)", beforeChromeMainPIDs, afterChromeMainPIDs)
	}
	if out, _ := exec.Command("pgrep", "-f", "computer-tools/agent-chrome").CombinedOutput(); strings.TrimSpace(string(out)) != "" {
		t.Fatalf("unexpected isolated agent-chrome process running: %s", string(out))
	}

	// Position the opened Chrome window to a modest visible rectangle and raise it once so it starts uncovered.
	setWindowFrameDirect(t, ctx, op, pid1, openedWindowID, 300, 160, 520, 380)
	raiseChromeWindowByPID(t, pid1)
	time.Sleep(500 * time.Millisecond)

	visBefore, appsBefore, chromeRect := sampleLiveVisibility(t, ctx, op, float64(openedWindowID))
	t.Logf("Visibility before occlusion: state=%s covering=%v chromeRect=%+v", visBefore, appsBefore, chromeRect)
	if visBefore != windowStateVisible {
		t.Fatalf("expected window to be visible before covering, got state=%s covering=%v", visBefore, appsBefore)
	}

	// 3. Leg 2: Fully cover the everyday Chrome window with a real TextEdit window.
	t.Log("Leg 2: covering everyday Chrome window 100% with TextEdit...")
	coverX1 := int(chromeRect.x0) - 40
	coverY1 := int(chromeRect.y0) - 30
	if coverY1 < 25 {
		coverY1 = 25
	}
	coverX2 := int(chromeRect.x1) + 40
	coverY2 := int(chromeRect.y1) + 40
	openCoveringTextEdit(t, coverX1, coverY1, coverX2, coverY2)
	time.Sleep(700 * time.Millisecond)

	visCovered, appsCovered, _ := sampleLiveVisibility(t, ctx, op, float64(openedWindowID))
	t.Logf("Visibility when covered by TextEdit: state=%s covering=%v", visCovered, appsCovered)
	if visCovered != windowStateFullyCovered {
		t.Fatalf("expected state=fully_covered when covered by TextEdit, got state=%s covering=%v", visCovered, appsCovered)
	}
	if !containsFold(appsCovered, "TextEdit") {
		t.Fatalf("expected covering_apps to contain TextEdit, got %v", appsCovered)
	}

	// Attempt an action via ui_exec while completely covered: MUST fail fast with COMPUTER_WINDOW_OCCLUDED + ask_user!
	r2 := runCode(`
		const hv = await ui.humanPage();
		await hv.click("button", "Confirm Smoke Action");
		return { clicked: true };
	`)
	t.Logf("Leg 2 ui_exec while covered: isError=%v structured=%s", r2.IsError, smokeJSON(r2.Structured))
	if !r2.IsError {
		t.Fatalf("Leg 2 expected isError=true (COMPUTER_WINDOW_OCCLUDED), got %s", smokeJSON(r2))
	}
	if r2.Structured.ErrorCode != "COMPUTER_WINDOW_OCCLUDED" {
		t.Fatalf("Leg 2 expected error_code=COMPUTER_WINDOW_OCCLUDED, got %q (%s)", r2.Structured.ErrorCode, smokeJSON(r2.Structured))
	}
	if r2.Structured.Escalation != "ask_user" {
		t.Fatalf("Leg 2 expected escalation=ask_user, got %q (%s)", r2.Structured.Escalation, smokeJSON(r2.Structured))
	}
	if r2.Structured.WindowOcclusion.State != windowStateFullyCovered {
		t.Fatalf("Leg 2 expected window_occlusion.state=fully_covered, got %+v", r2.Structured.WindowOcclusion)
	}
	if !containsFold(r2.Structured.WindowOcclusion.CoveringApps, "TextEdit") {
		t.Fatalf("Leg 2 expected covering_apps to contain TextEdit, got %+v", r2.Structured.WindowOcclusion)
	}

	// 4. Leg 3: Partial reveal (shift TextEdit left so the right edge of Chrome is exposed, still in background) — MUST recover WITHOUT reopening a new window!
	t.Log("Leg 3: shifting TextEdit left so right edge of Chrome is exposed (still background)...")
	moveCoveringTextEdit(t, coverX1-160, coverY1, int(chromeRect.x1)-80, coverY2)
	time.Sleep(600 * time.Millisecond)

	visPartial, appsPartial, _ := sampleLiveVisibility(t, ctx, op, float64(openedWindowID))
	t.Logf("Visibility after partial reveal: state=%s covering=%v", visPartial, appsPartial)
	if visPartial != windowStateVisible {
		t.Fatalf("expected state=visible when partially uncovered, got state=%s covering=%v", visPartial, appsPartial)
	}

	// Verify session was preserved and hv.click now succeeds and updates the live DOM!
	r3 := runCode(`
		const hv = await ui.humanPage();
		const afterClick = await hv.click("button", "Confirm Smoke Action");
		const settled = await afterClick.waitFor("Clicked OK", { timeoutMs: 3000 });
		return {
			windowId: hv.windowId,
			clickedOK: String(settled.text || "").includes("Clicked OK"),
		};
	`)
	t.Logf("Leg 3 ui_exec after partial reveal: isError=%v structured=%s", r3.IsError, smokeJSON(r3.Structured))
	if r3.IsError {
		stAfter, appsAfter, rectAfter := sampleLiveVisibility(t, ctx, op, float64(openedWindowID))
		t.Logf("Post-Leg-3 visibility: state=%s covering=%v rect=%+v offscreen=%v", stAfter, appsAfter, rectAfter, op.cua.isWindowOffscreen(float64(openedWindowID)))
		t.Fatalf("Leg 3 expected success after partial reveal, got %s", smokeJSON(r3))
	}
	if int64(smokeNum(r3.Structured.Value["windowId"])) != openedWindowID {
		t.Fatalf("expected preserved windowId=%d, got %v", openedWindowID, r3.Structured.Value["windowId"])
	}
	if clicked, _ := r3.Structured.Value["clickedOK"].(bool); !clicked {
		t.Fatalf("expected live click to update page text to 'Clicked OK', got %s", smokeJSON(r3.Structured.Value))
	}

	// 5. Leg 4: Real macOS Minimize:
	// - Read while cached AX tree is still present attaches _meta.window_occlusion (or blocks if contentGone).
	// - Action MUST block with COMPUTER_WINDOW_OCCLUDED + ask_user!
	t.Log("Leg 4: minimizing everyday Chrome window...")
	setChromeWindowMinimizedByPID(t, pid1, true)
	time.Sleep(700 * time.Millisecond)

	visMin, appsMin, _ := sampleLiveVisibility(t, ctx, op, float64(openedWindowID))
	t.Logf("Visibility when minimized: state=%s covering=%v", visMin, appsMin)
	if visMin != windowStateMinimized && visMin != windowStateAppHidden {
		t.Fatalf("expected minimized or app_hidden when minimized, got state=%s", visMin)
	}
	r4Read := runCode(`
		const hv = await ui.humanPage();
		const full = await hv.full();
		return {
			textLen: String(full.text || "").length,
			metaOcclusion: full._meta ? full._meta.window_occlusion : null,
		};
	`)
	t.Logf("Leg 4a ui_exec read while minimized: isError=%v structured=%s", r4Read.IsError, smokeJSON(r4Read.Structured))
	if r4Read.IsError {
		if r4Read.Structured.ErrorCode != "COMPUTER_WINDOW_OCCLUDED" || r4Read.Structured.Escalation != "ask_user" {
			t.Fatalf("Leg 4a read error must be COMPUTER_WINDOW_OCCLUDED + ask_user, got %s", smokeJSON(r4Read.Structured))
		}
	} else {
		metaOcc, _ := r4Read.Structured.Value["metaOcclusion"].(map[string]any)
		st, _ := metaOcc["state"].(string)
		if st != windowStateMinimized && st != windowStateAppHidden {
			t.Fatalf("Leg 4a non-blocking read while minimized must carry _meta.window_occlusion.state=minimized|app_hidden, got %s", smokeJSON(r4Read.Structured.Value))
		}
	}

	r4Act := runCode(`
		const hv = await ui.humanPage();
		await hv.click("button", "Confirm Smoke Action");
		return { clicked: true };
	`)
	t.Logf("Leg 4b ui_exec action while minimized: isError=%v structured=%s", r4Act.IsError, smokeJSON(r4Act.Structured))
	if !r4Act.IsError {
		t.Fatalf("Leg 4b expected action to fail when minimized, got %s", smokeJSON(r4Act))
	}
	if r4Act.Structured.ErrorCode != "COMPUTER_WINDOW_OCCLUDED" || r4Act.Structured.Escalation != "ask_user" {
		t.Fatalf("Leg 4b expected COMPUTER_WINDOW_OCCLUDED + ask_user when minimized, got %s", smokeJSON(r4Act.Structured))
	}

	// Unminimize and verify recovery one final time.
	setChromeWindowMinimizedByPID(t, pid1, false)
	time.Sleep(700 * time.Millisecond)
	r5 := runCode(`
		const hv = await ui.humanPage();
		const full = await hv.full();
		return { recovered: String(full.text || "").includes("Clicked OK") };
	`)
	t.Logf("Leg 4 recovery after unminimize: isError=%v structured=%s", r5.IsError, smokeJSON(r5.Structured))
	if r5.IsError {
		t.Fatalf("expected recovery after unminimize, got %s", smokeJSON(r5))
	}
	if rec, _ := r5.Structured.Value["recovered"].(bool); !rec {
		t.Fatalf("expected 'Clicked OK' preserved after unminimize, got %s", smokeJSON(r5.Structured.Value))
	}
}

func listMainChromePIDs(t *testing.T) []int {
	t.Helper()
	out, err := exec.Command("ps", "-axo", "pid=,command=").Output()
	if err != nil {
		t.Fatalf("ps failed: %v", err)
	}
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if !strings.Contains(line, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if pid, err := strconv.Atoi(fields[0]); err == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}
	return pids
}

func sampleLiveVisibility(t *testing.T, ctx context.Context, op *operation, windowID float64) (string, []string, rect2D) {
	t.Helper()
	wins, err := op.cua.listAllVisibilityWindows(ctx)
	if err != nil {
		t.Fatalf("listAllVisibilityWindows: %v", err)
	}
	var targetRect rect2D
	for _, w := range wins {
		if w.WindowID == windowID {
			if r, ok := rectFromListedWindow(w); ok {
				targetRect = r
			}
		}
		if w.WindowID == windowID || strings.EqualFold(w.AppName, "TextEdit") {
			bx, by := 0.0, 0.0
			if w.Bounds.X != nil {
				bx = *w.Bounds.X
			}
			if w.Bounds.Y != nil {
				by = *w.Bounds.Y
			}
			t.Logf("  window snapshot: app=%q wid=%.0f pid=%.0f z=%d layer=%d on_screen=%v min=%v rect=(%.0f,%.0f %.0fx%.0f)",
				w.AppName, w.WindowID, w.PID, w.ZIndex, w.Layer, w.IsOnScreen, w.Minimized, bx, by, w.Bounds.Width, w.Bounds.Height)
		}
	}
	st, apps := evaluateWindowVisibility(ctx, wins, windowID, 0)
	return st, apps, targetRect
}

func smokeNum(v any) float64 {
	if n, ok := v.(float64); ok {
		return n
	}
	return 0
}

func setWindowFrameDirect(t *testing.T, ctx context.Context, op *operation, pid int, windowID int64, x, y, width, height int) {
	t.Helper()
	res, err := op.cua.client.request(ctx, "tools/call", map[string]any{
		"name": "set_window_frame",
		"arguments": map[string]any{
			"pid":       pid,
			"window_id": windowID,
			"x":         x,
			"y":         y,
			"width":     width,
			"height":    height,
		},
	})
	if err != nil {
		t.Fatalf("set_window_frame failed: %v (%s)", err, string(res))
	}
}

func raiseChromeWindowByPID(t *testing.T, pid int) {
	t.Helper()
	script := fmt.Sprintf(`tell application "System Events"
		set proc to first application process whose unix id is %d
		set frontmost of proc to true
		set w to first window of proc whose name starts with "Linger Everyday Chrome Smoke"
		perform action "AXRaise" of w
	end tell`, pid)
	if out, err := exec.Command("osascript", "-e", script).CombinedOutput(); err != nil {
		t.Fatalf("raiseChromeWindowByPID failed: %v (%s)", err, string(out))
	}
}

func setChromeWindowMinimizedByPID(t *testing.T, pid int, minimized bool) {
	t.Helper()
	val := "false"
	if minimized {
		val = "true"
	}
	script := fmt.Sprintf(`tell application "System Events"
		set proc to first application process whose unix id is %d
		set w to first window of proc whose name starts with "Linger Everyday Chrome Smoke"
		set value of attribute "AXMinimized" of w to %s
	end tell`, pid, val)
	if out, err := exec.Command("osascript", "-e", script).CombinedOutput(); err != nil {
		t.Fatalf("setChromeWindowMinimizedByPID(%v) failed: %v (%s)", minimized, err, string(out))
	}
}

func openCoveringTextEdit(t *testing.T, x1, y1, x2, y2 int) {
	t.Helper()
	script := fmt.Sprintf(`tell application "TextEdit"
		set doc to make new document with properties {text:"Linger Occlusion Cover"}
		set bounds of front window to {%d, %d, %d, %d}
		activate
	end tell`, x1, y1, x2, y2)
	if out, err := exec.Command("osascript", "-e", script).CombinedOutput(); err != nil {
		t.Fatalf("openCoveringTextEdit failed: %v (%s)", err, string(out))
	}
	_ = exec.Command("open", "-a", "TextEdit").Run()
	_ = exec.Command("osascript", "-e", `tell application "System Events"
		set frontmost of process "TextEdit" to true
		perform action "AXRaise" of front window of process "TextEdit"
	end tell`).Run()
}

func moveCoveringTextEdit(t *testing.T, x1, y1, x2, y2 int) {
	t.Helper()
	script := fmt.Sprintf(`tell application "TextEdit"
		activate
		set bounds of front window to {%d, %d, %d, %d}
	end tell`, x1, y1, x2, y2)
	if out, err := exec.Command("osascript", "-e", script).CombinedOutput(); err != nil {
		t.Fatalf("moveCoveringTextEdit failed: %v (%s)", err, string(out))
	}
}

func smokeJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func containsFold(items []string, needle string) bool {
	for _, s := range items {
		if strings.EqualFold(s, needle) {
			return true
		}
	}
	return false
}
