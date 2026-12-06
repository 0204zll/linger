package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

var (
	realModalPanels             func(context.Context, int) ([]modalPanel, error)
	realAllFloatingPanels       func(context.Context) ([]modalPanel, error)
	realLookupWindowDisplayInfo func(context.Context, int, float64) (windowDisplayInfo, bool)
)

// Tests name fixture pids, so the real window server has nothing to say.
// Preserve the production functions so opt-in live benchmark hosts can restore them.
func init() {
	realModalPanels = modalPanels
	realAllFloatingPanels = allFloatingPanels
	realLookupWindowDisplayInfo = lookupWindowDisplayInfo
	modalPanels = func(context.Context, int) ([]modalPanel, error) { return nil, nil }
	allFloatingPanels = func(context.Context) ([]modalPanel, error) { return nil, nil }
	lookupWindowDisplayInfo = func(context.Context, int, float64) (windowDisplayInfo, bool) {
		return windowDisplayInfo{}, false
	}
}

func restoreRealMacWindowServer(t *testing.T) {
	t.Helper()
	prevModal := modalPanels
	prevFloating := allFloatingPanels
	prevDisplay := lookupWindowDisplayInfo
	modalPanels = realModalPanels
	allFloatingPanels = realAllFloatingPanels
	lookupWindowDisplayInfo = realLookupWindowDisplayInfo
	t.Cleanup(func() {
		modalPanels = prevModal
		allFloatingPanels = prevFloating
		lookupWindowDisplayInfo = prevDisplay
	})
}

func TestRestoreRealMacWindowServerRestoresAndReStubsOnCleanup(t *testing.T) {
	stubModalPtr := reflect.ValueOf(modalPanels).Pointer()
	stubFloatingPtr := reflect.ValueOf(allFloatingPanels).Pointer()
	stubDisplayPtr := reflect.ValueOf(lookupWindowDisplayInfo).Pointer()
	realModalPtr := reflect.ValueOf(realModalPanels).Pointer()
	realFloatingPtr := reflect.ValueOf(realAllFloatingPanels).Pointer()
	realDisplayPtr := reflect.ValueOf(realLookupWindowDisplayInfo).Pointer()

	if stubModalPtr == realModalPtr || stubFloatingPtr == realFloatingPtr ||
		stubDisplayPtr == realDisplayPtr {
		t.Fatal("init must capture production window server functions before installing unit-test stubs")
	}

	t.Run("restored inside live benchmark", func(t *testing.T) {
		restoreRealMacWindowServer(t)
		if reflect.ValueOf(modalPanels).Pointer() != realModalPtr ||
			reflect.ValueOf(allFloatingPanels).Pointer() != realFloatingPtr ||
			reflect.ValueOf(lookupWindowDisplayInfo).Pointer() != realDisplayPtr {
			t.Fatal("restoreRealMacWindowServer did not restore production functions")
		}
	})

	if reflect.ValueOf(modalPanels).Pointer() != stubModalPtr ||
		reflect.ValueOf(allFloatingPanels).Pointer() != stubFloatingPtr ||
		reflect.ValueOf(lookupWindowDisplayInfo).Pointer() != stubDisplayPtr {
		t.Fatal("restoreRealMacWindowServer cleanup did not re-stub window server functions")
	}
}

func stubModalPanels(t *testing.T, panels ...modalPanel) {
	t.Helper()
	original := modalPanels
	modalPanels = func(_ context.Context, pid int) ([]modalPanel, error) {
		if pid != 42 {
			return nil, nil
		}
		return panels, nil
	}
	t.Cleanup(func() { modalPanels = original })
}

func stubWindowDisplayInfo(t *testing.T, info map[float64]windowDisplayInfo) {
	t.Helper()
	original := lookupWindowDisplayInfo
	lookupWindowDisplayInfo = func(_ context.Context, pid int, windowID float64) (windowDisplayInfo, bool) {
		if pid != 42 {
			return windowDisplayInfo{}, false
		}
		item, ok := info[windowID]
		return item, ok
	}
	t.Cleanup(func() { lookupWindowDisplayInfo = original })
}

func TestLsappListPIDFindsAnAppByItsBundleFileName(t *testing.T) {
	const list = `76) "Finder" ASN:0x0-0x1001:
    bundleID="com.apple.finder"
    bundle path="/System/Library/CoreServices/Finder.app"
    executable path="/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder"
    pid = 501 type="Foreground" flavor=3 Version="15.0" fileType="FNDR" creator="MACS" Arch=ARM64
77) "Bambu Studio" ASN:0x0-0x2614111b:
    bundleID="com.bambulab.bambu-studio"
    bundle path="/Applications/BambuStudio.app"
    executable path="/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
    pid = 66237 type="Foreground" flavor=3 Version="" fileType="APPL" creator="????" Arch=ARM64
`
	for app, want := range map[string]int{
		"BambuStudio":                   66237,
		"bambustudio.app":               66237,
		"/Applications/BambuStudio.app": 66237,
		"Finder":                        501,
		"Bambu":                         0,
		"Studio":                        0,
	} {
		if got := lsappListPID(list, app); got != want {
			t.Errorf("lsappListPID(%q)=%d, want %d", app, got, want)
		}
	}
}

func TestLocalToolCuaNamesAnOpenDialogTheWindowListOmits(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("modal panels are a macOS window level")
	}
	stubModalPanels(t, modalPanel{WindowID: 31, Title: "Send print job", Layer: modalPanelLayer, Width: 640, Height: 420})
	c := cuaFixtureSession(t, "window-view", "")
	const want = `open dialog: window_id 31 "Send print job" (640x420)`
	for tool, args := range map[string]string{
		"get_window_state": `{"pid":42,"window_id":7}`,
		"list_windows":     `{"pid":42}`,
	} {
		result, err := c.call(t.Context(), tool, json.RawMessage(args))
		if err != nil || !strings.Contains(string(result), strings.ReplaceAll(want, `"`, `\"`)) {
			t.Fatalf("%s: err=%v result=%s", tool, err, result)
		}
	}
	// The dialog itself, and an app without one, carry no note.
	for _, args := range []string{`{"pid":42,"window_id":31}`, `{"pid":43,"window_id":7}`} {
		result, err := c.call(t.Context(), "get_window_state", json.RawMessage(args))
		if err != nil || strings.Contains(string(result), "open dialog") {
			t.Fatalf("%s: err=%v result=%s", args, err, result)
		}
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}
}

func TestLocalToolCuaModalPanelNoteFiltersNonBlockingOverlays(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("modal panels are a macOS window level")
	}
	zeroAlpha := 0.0
	opaque := 1.0
	panels := []modalPanel{
		{WindowID: 31, Title: "Send print job", Layer: modalPanelLayer, Width: 640, Height: 420, Alpha: &opaque},
		{WindowID: 32, Title: "", Layer: modalPanelLayer, Width: 200, Height: 120, Alpha: &opaque},
		{WindowID: 33, Title: "Invisible", Layer: modalPanelLayer, Width: 300, Height: 200, Alpha: &zeroAlpha},
		{WindowID: 34, Title: "Tiny", Layer: modalPanelLayer, Width: 30, Height: 30, Alpha: &opaque},
		{WindowID: 35, Title: "Inspector", Layer: floatingPanelLayer, Width: 260, Height: 380, Alpha: &opaque},
	}
	stubModalPanels(t, panels...)
	// From the main window, only visible modal panels > 40x40 appear (not transparent,
	// tiny, or layer-3 floating panels).
	note, _ := modalPanelInfoFrom(panels, float64(7))
	if !strings.Contains(note, `window_id 31 "Send print job" (640x420)`) {
		t.Fatalf("expected visible modal dialog in note, got %q", note)
	}
	for _, forbidden := range []string{"window_id 33", "window_id 34", "window_id 35"} {
		if strings.Contains(note, forbidden) {
			t.Fatalf("unexpected non-blocking panel %s in note: %q", forbidden, note)
		}
	}
	// When already addressing Send print job (window 31), an untitled sibling
	// layer-8 overlay (window 32) is suppressed so it does not claim to block it.
	if modalNote, _ := modalPanelInfoFrom(panels, float64(31)); modalNote != "" {
		t.Fatalf("expected untitled sibling overlay to be suppressed when addressing modal dialog, got %q", modalNote)
	}
	// Layer-3 floating panel (window 35) still counts as an overlay panel for
	// bring_to_front / focusApp, while transparent (33) and tiny (34) panels do not.
	sess := &cuaSession{}
	if !sess.isTargetModalPanel(t.Context(), float64(42), float64(35), true) {
		t.Fatal("expected visible floating panel to be recognized by isTargetModalPanel")
	}
	if sess.isTargetModalPanel(t.Context(), float64(42), float64(33), true) || sess.isTargetModalPanel(t.Context(), float64(42), float64(34), true) {
		t.Fatal("transparent or tiny panels must not match isTargetModalPanel")
	}
}

func TestLocalToolCuaMacOverlayAndFloatingPanelFocus(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("key focus routing is macOS only")
	}
	t.Run("floating layer-3 panel does not block main window focus", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "calls.jsonl")
		c := cuaFixtureSession(t, "window-view-floating", marker)
		stubFront(t, 42)
		if _, err := c.call(t.Context(), "hotkey", json.RawMessage(`{"pid":42,"window_id":9,"keys":["cmd","p"]}`)); err != nil {
			t.Fatalf("floating panel blocked hotkey to main window: %v", err)
		}
		if err := c.drain(); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("untitled unresolved-AX overlay allows foreground click but preserves hotkey sheet guard", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "calls.jsonl")
		c := cuaFixtureSession(t, "window-view-overlay", marker)
		stubFront(t, 42)
		// Foreground click on titled window 9 passes when window 12 is an untitled
		// overlay with ax_window_unresolved, without poisoning c.focus[42].known.
		if _, err := c.call(t.Context(), "click", json.RawMessage(`{"pid":42,"window_id":9,"x":100,"y":100,"delivery_mode":"foreground"}`)); err != nil {
			t.Fatalf("untitled unresolved-AX overlay blocked foreground click on main window: %v", err)
		}
		if c.focus[42].known[12] {
			t.Fatalf("foreground click must not record unresolved-AX window 12 in known: %+v", c.focus[42])
		}
		// Subsequent hotkey on the same session must still be blocked by window 12.
		if _, err := c.call(t.Context(), "hotkey", json.RawMessage(`{"pid":42,"window_id":9,"keys":["cmd","p"]}`)); err == nil || !strings.Contains(err.Error(), "is not the app's front window") {
			t.Fatalf("expected hotkey after foreground click to stay guarded by unresolved-AX window 12, err=%v", err)
		}
		if err := c.drain(); err != nil {
			t.Fatal(err)
		}

		// Hotkey on window 9 is still guarded when window 12 is opaque and could be a sheet.
		c2 := cuaFixtureSession(t, "window-view-overlay", filepath.Join(t.TempDir(), "calls2.jsonl"))
		stubFront(t, 42)
		if _, err := c2.call(t.Context(), "hotkey", json.RawMessage(`{"pid":42,"window_id":9,"keys":["cmd","p"]}`)); err == nil || !strings.Contains(err.Error(), "is not the app's front window") {
			t.Fatalf("expected hotkey behind opaque untitled window to stay guarded, err=%v", err)
		}
		if err := c2.drain(); err != nil {
			t.Fatal(err)
		}

		// When CoreGraphics proves window 12 is transparent (alpha=0), even hotkey passes.
		c3 := cuaFixtureSession(t, "window-view-overlay", filepath.Join(t.TempDir(), "calls3.jsonl"))
		stubFront(t, 42)
		stubWindowDisplayInfo(t, map[float64]windowDisplayInfo{
			12: {Found: true, OnScreen: true, Layer: 0, Alpha: 0, Width: 400, Height: 300},
		})
		if _, err := c3.call(t.Context(), "hotkey", json.RawMessage(`{"pid":42,"window_id":9,"keys":["cmd","p"]}`)); err != nil {
			t.Fatalf("transparent overlay blocked hotkey to main window: %v", err)
		}
		if err := c3.drain(); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("bring_to_front recovers from non-ordinary and overlay-unverified errors", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "calls.jsonl")
		c := cuaFixtureSession(t, "window-view-overlay", marker)
		stubFront(t, 42)
		// Non-ordinary window falls back to app-level bring_to_front without window_id.
		res, err := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":42,"window_id":12}`))
		if err != nil || failed(res) || !strings.Contains(string(res), "not an ordinary layer-0 window") {
			t.Fatalf("bring_to_front non-ordinary fallback failed: err=%v res=%s", err, res)
		}
		// Main window unverified solely because an unresolved-AX overlay sits above it succeeds
		// once the app is confirmed frontmost, updates c.leased, and keeps window 12 out of known.
		res, err = c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":42,"window_id":9}`))
		if err != nil || failed(res) || c.leased != 42 {
			t.Fatalf("bring_to_front under overlay failed: err=%v leased=%d res=%s", err, c.leased, res)
		}
		if c.focus[42].known[12] {
			t.Fatalf("bring_to_front recovery must not record unresolved-AX window 12 in known: %+v", c.focus[42])
		}
		// Hotkey on window 9 must still be guarded while window 12 could be a Save sheet.
		if _, err := c.call(t.Context(), "hotkey", json.RawMessage(`{"pid":42,"window_id":9,"keys":["cmd","p"]}`)); err == nil || !strings.Contains(err.Error(), "is not the app's front window") {
			t.Fatalf("expected hotkey after bring_to_front recovery to stay guarded, err=%v", err)
		}
		if err := c.drain(); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("windowDisplayScript requires explicit true for kCGWindowIsOnscreen", func(t *testing.T) {
		if !strings.Contains(windowDisplayScript, "on_screen: w.kCGWindowIsOnscreen === true") {
			t.Fatalf("windowDisplayScript must treat omitted kCGWindowIsOnscreen as off-screen: %s", windowDisplayScript)
		}
	})

	t.Run("hidden app with all windows off-screen attempts bring_to_front instead of fast-failing", func(t *testing.T) {
		clientEnd, driverEnd := net.Pipe()
		client := &mcpClient{
			stdin:     clientEnd,
			stdout:    clientEnd,
			done:      make(chan struct{}),
			pending:   map[uint64]chan rpcReply{},
			writeSlot: make(chan struct{}, 1),
		}
		go client.read()
		t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
		brought := false
		go func() {
			dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
			for {
				var req struct {
					ID     uint64 `json:"id"`
					Method string `json:"method"`
					Params struct {
						Name string `json:"name"`
					} `json:"params"`
				}
				if dec.Decode(&req) != nil {
					return
				}
				var reply map[string]any
				switch req.Params.Name {
				case "list_windows":
					reply = map[string]any{
						"structuredContent": map[string]any{
							"windows": []map[string]any{{
								"window_id":        9,
								"pid":              42,
								"title":            "Main",
								"layer":            0,
								"is_on_screen":     brought,
								"on_current_space": true,
								"z_index":          10,
								"bounds":           map[string]any{"x": 0, "y": 0, "width": 800, "height": 600},
							}},
						},
					}
				case "bring_to_front":
					brought = true
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
				default:
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
				}
				if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
					return
				}
			}
		}()
		stubFront(t, 99, 42)
		c := &cuaSession{client: client, label: "s"}
		if err := c.focusApp(t.Context(), "press_key", map[string]any{"pid": float64(42), "window_id": float64(9), "key": "escape"}); err != nil {
			t.Fatalf("expected hidden app to unhide via bring_to_front, got err=%v", err)
		}
		if !brought {
			t.Fatal("expected focusApp to call bring_to_front to unhide the app")
		}
	})

	t.Run("off-screen unfocusable window fails fast without calling bring_to_front", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "calls.jsonl")
		c := cuaFixtureSession(t, "window-view", marker)
		stubFront(t, 99, 42)
		_, err := c.call(t.Context(), "press_key", json.RawMessage(`{"pid":42,"window_id":8,"key":"escape"}`))
		if err == nil || !strings.Contains(err.Error(), "not an on-screen focusable window") || !strings.Contains(err.Error(), `window 9 "b"`) {
			t.Fatalf("expected fast fail naming main window, err=%v", err)
		}
		for _, call := range fixtureCalls(t, marker) {
			if call.Name == "bring_to_front" {
				t.Fatalf("unexpected bring_to_front for off-screen window: %v", call)
			}
		}
		if err := c.drain(); err != nil {
			t.Fatal(err)
		}
	})
}

func TestLocalToolCuaSendsForegroundInputToAnOpenDialog(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("key focus routing is macOS only")
	}
	// Window 9 is the front ordinary window; 31 is a dialog above it that the
	// window list does not hold.
	stubModalPanels(t, modalPanel{WindowID: 31, Title: "Send print job"})
	marker := filepath.Join(t.TempDir(), "calls.jsonl")
	c := cuaFixtureSession(t, "window-view", marker)
	stubFront(t, 42)
	if _, err := c.call(t.Context(), "press_key", json.RawMessage(`{"pid":42,"window_id":31,"key":"return"}`)); err != nil {
		t.Fatalf("a key for the open dialog was refused: %v", err)
	}
	// An ordinary window behind the front one is still refused.
	if _, err := c.call(t.Context(), "press_key", json.RawMessage(`{"pid":42,"window_id":7,"key":"a"}`)); err == nil || !strings.Contains(err.Error(), "is not the app's front window") {
		t.Fatalf("err=%v", err)
	}
	result, err := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":42,"window_id":31}`))
	if err != nil || !strings.Contains(string(result), "Window 31 is this app's open dialog") {
		t.Fatalf("bring_to_front: err=%v result=%s", err, result)
	}
	for _, call := range fixtureCalls(t, marker) {
		if call.Name == "bring_to_front" && call.Arguments["window_id"] != nil {
			t.Fatalf("the driver was asked to front the dialog by id: %v", call)
		}
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}
}

func TestMacModalDialogStrictSubroleAndSheetHostDetection(t *testing.T) {
	singleCloseOrdinary := `{"structuredContent":{"elements":[
		{"element_index":0,"depth":0,"role":"AXWindow","frame":{"x":200,"y":120,"w":700,"h":692}},
		{"element_index":6,"depth":1,"parent_index":0,"role":"AXButton","frame":{"x":214,"y":130,"w":14,"h":14}}
	],"tree_markdown":"- [0] AXWindow \"About\" [actions=[raise]]\n  - [6] AXButton [actions=[press]]"}}`
	threeButtonWindow := `{"structuredContent":{"elements":[
		{"element_index":0,"depth":0,"role":"AXWindow","frame":{"x":200,"y":120,"w":700,"h":500}},
		{"element_index":2,"depth":1,"parent_index":0,"role":"AXButton","frame":{"x":214,"y":130,"w":14,"h":14}},
		{"element_index":3,"depth":1,"parent_index":0,"role":"AXButton","frame":{"x":234,"y":130,"w":14,"h":14}},
		{"element_index":4,"depth":1,"parent_index":0,"role":"AXButton","frame":{"x":254,"y":130,"w":14,"h":14}}
	],"tree_markdown":"- [0] AXWindow \"Document\" [actions=[raise]]"}}`
	subroleDialog := `{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Prompt\" [subrole=AXDialog actions=[raise]]"}}`
	elementSubroleDialog := `{"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXWindow","subrole":"AXSystemDialog"}]}}`

	if isMacModalWindowState(json.RawMessage(singleCloseOrdinary)) {
		t.Fatal("ordinary AXWindow with a single close button must not enter modal_window_ids")
	}
	if isMacModalWindowState(json.RawMessage(threeButtonWindow)) {
		t.Fatal("three-button standard/inspector window must not match isMacModalWindowState")
	}
	if !isMacModalWindowState(json.RawMessage(subroleDialog)) {
		t.Fatal("expected subrole=AXDialog window to match isMacModalWindowState")
	}
	if !isMacModalWindowState(json.RawMessage(elementSubroleDialog)) {
		t.Fatal("expected elements[0].subrole=AXSystemDialog to match isMacModalWindowState")
	}

	sheetHost := `{"structuredContent":{"elements":[{"role":"AXWindow"},{"role":"AXSheet"}],"tree_markdown":"- [0] AXWindow \"Untitled\"\n  - [5] AXSheet [id=save-panel]"}}`
	plainDoc := `{"structuredContent":{"elements":[{"role":"AXWindow"}],"tree_markdown":"- [0] AXWindow \"Untitled\"\n  - [1] AXTextArea"}}`
	if !isMacSheetHostState(json.RawMessage(sheetHost)) {
		t.Fatal("expected window with AXSheet to match isMacSheetHostState")
	}
	if isMacSheetHostState(json.RawMessage(plainDoc)) {
		t.Fatal("plain document window must not match isMacSheetHostState")
	}
}

func TestMacAXFallbackAuthorizationAndRereadSheetHostRegressions(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS authorization and sheet-host routing are darwin-only")
	}

	origPIDInfo := lookupPIDAppInfo
	origPIDStart := lookupPIDStart
	origModal := modalPanels
	origFloating := allFloatingPanels
	t.Cleanup(func() {
		lookupPIDAppInfo = origPIDInfo
		lookupPIDStart = origPIDStart
		modalPanels = origModal
		allFloatingPanels = origFloating
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})
	pidAppCacheMu.Lock()
	pidAppCache = map[pidStartKey]cachedAppIdentity{}
	pidAppCacheMu.Unlock()

	lstartByPID := map[int]string{
		101: "Mon Dec 6 10:00:00 2026",
		202: "Mon Dec 6 10:01:00 2026",
		303: "Mon Dec 6 10:02:00 2026",
		404: "Mon Dec 6 10:03:00 2026",
	}
	var (
		lstartMu  sync.Mutex
		lstartErr map[int]error
	)
	lstartErr = map[int]error{}
	lookupPIDStart = func(_ context.Context, pid int) (string, error) {
		lstartMu.Lock()
		defer lstartMu.Unlock()
		if err := lstartErr[pid]; err != nil {
			return "", err
		}
		return lstartByPID[pid], nil
	}
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 101:
			return "com.apple.Preview", "Preview", true
		case 202:
			return "com.secret.unapproved", "SecretApp", true
		case 303:
			return "com.apple.systempreferences", "System Settings", true
		case 404:
			return "com.once.approved", "OnceApp", true
		default:
			return "", "", false
		}
	}

	var flipLstartDuringQuery atomic.Bool
	modalPanels = func(ctx context.Context, pid int) ([]modalPanel, error) {
		allow := macAXFallbackAllowed(ctx, pid)
		if flipLstartDuringQuery.Load() && pid == 101 {
			lstartMu.Lock()
			lstartByPID[101] = ""
			lstartMu.Unlock()
		}
		title := ""
		if allow {
			title = "Adjust Color"
		}
		return []modalPanel{{WindowID: float64(pid*10 + 3), PID: pid, Title: title, Layer: floatingPanelLayer, Width: 332, Height: 540}}, nil
	}
	allFloatingPanels = func(ctx context.Context) ([]modalPanel, error) {
		if macAXFallbackAllowed(ctx, 101) || macAXFallbackAllowed(ctx, 202) {
			t.Fatal("allFloatingPanels must never carry per-PID AX authorization")
		}
		return nil, nil
	}

	oncePrompt := &onceApproveRequester{}
	fix := newUIRuntimeDriverFixture(t, true, "computer", []string{"list_windows", "click"}, nil)
	reviewer := &permission.Reviewer{
		Requester: oncePrompt,
		ResolveComputerTarget: func(_ context.Context, _, _ string) *permission.Desktop {
			return &permission.Desktop{BundleID: "com.once.approved", App: "OnceApp"}
		},
		ApprovedComputerApps: map[string]bool{
			"com.apple.preview":           true,
			"com.apple.systempreferences": true,
		},
	}
	clearRev, revErr := fix.set.RegisterToolReviewer(reviewer)
	if revErr != nil {
		t.Fatal(revErr)
	}
	defer clearRev()

	op := &operation{
		manager: &Manager{options: Options{StateDirectory: t.TempDir()}},
		spec:    provider.OperationSpec{PermissionReview: true, OperationKind: "run.start"},
		set:     fix.set,
	}
	sess := &cuaSession{op: op}

	// 1. Approved Preview (101) gets AX fallback; unapproved (202) and protected System Settings (303) do NOT.
	p101, err := sess.readModalPanels(t.Context(), 101)
	if err != nil || len(p101) != 1 || p101[0].Title != "Adjust Color" {
		t.Fatalf("expected approved Preview floating panel title via AX fallback, got (%+v, %v)", p101, err)
	}
	p202, err := sess.readModalPanels(t.Context(), 202)
	if err != nil || len(p202) != 1 || p202[0].Title != "" {
		t.Fatalf("unapproved app must NOT read AX fallback title, got (%+v, %v)", p202, err)
	}
	p303, err := sess.readModalPanels(t.Context(), 303)
	if err != nil || len(p303) != 1 || p303[0].Title != "" {
		t.Fatalf("protected macOS app must NEVER read AX fallback title even if listed in ApprovedComputerApps, got (%+v, %v)", p303, err)
	}

	// 2. Single-use "once" approval on OnceApp (404) authorizes only that one reviewed action
	//    and MUST NOT authorize subsequent readModalPanels / list_windows({pid}) calls.
	verdict := reviewer.Review(t.Context(), permission.Request{
		Action: permission.Action{Tool: "mcp__computer__click", Input: `{"pid":404,"window_id":1}`},
	})
	if verdict.Decision != permission.Allow || oncePrompt.calls != 1 {
		t.Fatalf("expected single-use review approval to succeed once, got calls=%d verdict=%+v", oncePrompt.calls, verdict)
	}
	p404AfterOnce, err := sess.readModalPanels(t.Context(), 404)
	if err != nil || len(p404AfterOnce) != 1 || p404AfterOnce[0].Title != "" || sess.canUseMacAXFallback(t.Context(), 404) {
		t.Fatalf("single-use 'once' approval must NOT persist to subsequent modalPanels AX fallback, got %+v", p404AfterOnce)
	}

	// 3. Empty/failed process start time (lstart) fails closed, and readModalPanels evaluates allowAX once
	//    for both the query and panelCache so an allowAX=true result is never stored under allowAX=false.
	sess.invalidateModalPanels(101)
	time.Sleep(modalPanelsReadCacheTTL + 15*time.Millisecond)
	flipLstartDuringQuery.Store(true)
	p101DuringFlip, err := sess.readModalPanels(t.Context(), 101)
	flipLstartDuringQuery.Store(false)
	if err != nil || len(p101DuringFlip) != 1 || p101DuringFlip[0].Title != "Adjust Color" {
		t.Fatalf("expected initial authorized read before lstart vanished to succeed, got (%+v, %v)", p101DuringFlip, err)
	}
	// Now lstartByPID[101] == "": allowAX must fail closed (false) and must NOT hit the allowAX=true cache entry.
	p101EmptyLstart, err := sess.readModalPanels(t.Context(), 101)
	if err != nil || len(p101EmptyLstart) != 1 || p101EmptyLstart[0].Title != "" || sess.canUseMacAXFallback(t.Context(), 101) {
		t.Fatalf("empty lstart must fail closed and bypass allowAX=true cache entry, got (%+v, %v)", p101EmptyLstart, err)
	}
	lstartMu.Lock()
	lstartByPID[101] = "Mon Dec 6 10:00:00 2026"
	lstartErr[101] = errors.New("ps lookup failed")
	lstartMu.Unlock()
	if sess.canUseMacAXFallback(t.Context(), 101) {
		t.Fatal("lookupPIDStart error must fail closed")
	}

	// 4. rereadWindow scans sibling sheet host 61 even when recorded focus is ordinary 62,
	//    probeMacSheetHostForUnresolvedWindow verifies live state rather than trusting stale snapshots
	//    and returns 0 when multiple siblings host sheets, and rejected AXPress -25206 on raise-only
	//    [0] AXWindow preserves isError:true.
	var (
		clickRejectedCalls atomic.Int32
		staleTokenErrors   atomic.Int32
		win61LiveSheet     atomic.Bool
		win62LiveSheet     atomic.Bool
		reg70Fail          atomic.Bool
		snapMu             sync.Mutex
		snapSeq            int
		curSnap            = map[int]string{
			61: "s3d000000",
			62: "s3e000000",
		}
		curTree = map[int]string{
			61: "- [0] AXWindow \"Untitled\" [actions=[raise]]",
			62: "- [0] AXWindow \"notes.txt\" [actions=[raise]]\n  - [1] AXTextArea = \"plain\"",
		}
	)
	win61LiveSheet.Store(true)
	clientConn, serverConn := net.Pipe()
	t.Cleanup(func() {
		_ = clientConn.Close()
		_ = serverConn.Close()
	})
	go func() {
		dec := json.NewDecoder(serverConn)
		enc := json.NewEncoder(serverConn)
		for {
			var req struct {
				ID     any    `json:"id"`
				Method string `json:"method"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			var result any
			switch req.Params.Name {
			case "get_window_state":
				wid, _ := req.Params.Arguments["window_id"].(float64)
				switch int(wid) {
				case 70:
					if includeAX, ok := req.Params.Arguments["include_accessibility_tree"].(bool); ok && !includeAX {
						if reg70Fail.Load() {
							result = map[string]any{
								"isError": true,
								"content": []map[string]string{{"type": "text", "text": "capture failed"}},
							}
						} else {
							result = map[string]any{
								"content":           []map[string]string{{"type": "text", "text": "window_id=70 pid=55 size=880x448"}},
								"structuredContent": map[string]any{},
							}
						}
					} else {
						result = map[string]any{
							"content":           []map[string]string{{"type": "text", "text": "window_id=70 pid=55 degraded"}},
							"structuredContent": map[string]any{"degraded_reason": "ax_window_unresolved"},
						}
					}
				case 61, 62:
					w := int(wid)
					var tree string
					if w == 62 {
						tree = "- [0] AXWindow \"notes.txt\" [actions=[raise]]\n  - [1] AXTextArea = \"plain\""
						if win62LiveSheet.Load() {
							tree += "\n  - [5] AXSheet [id=save-panel]"
						}
					} else {
						tree = "- [0] AXWindow \"Untitled\" [actions=[raise]]"
						if win61LiveSheet.Load() {
							tree += "\n  - [5] AXSheet [id=save-panel]\n    - [7] AXButton \"Save\" [id=OKButton actions=[press]]"
						}
					}
					snapMu.Lock()
					snapSeq++
					nextSnap := fmt.Sprintf("s%02x%06x", w, snapSeq)
					prevSnap := curSnap[w]
					prevTree := curTree[w]
					sinceArg, _ := req.Params.Arguments["since"].(string)
					if sinceArg == "latest" {
						sinceArg = prevSnap
					}
					isUnchangedSince := sinceArg != "" && sinceArg == prevSnap && prevTree == tree && req.Params.Arguments["max_depth"] == nil
					curSnap[w] = nextSnap
					curTree[w] = tree
					snapMu.Unlock()
					if isUnchangedSince {
						result = map[string]any{
							"content": []map[string]string{{"type": "text", "text": fmt.Sprintf("window_id=%d pid=55 snapshot_id=%s since=%s status=no_change", w, nextSnap, sinceArg)}},
							"structuredContent": map[string]any{
								"pid":          55,
								"window_id":    w,
								"snapshot_id":  nextSnap,
								"since":        sinceArg,
								"since_status": "no_change",
							},
						}
					} else {
						result = map[string]any{
							"content":           []map[string]string{{"type": "text", "text": fmt.Sprintf("window_id=%d pid=55 snapshot_id=%s\n\n%s", w, nextSnap, tree)}},
							"structuredContent": map[string]any{"pid": 55, "window_id": w, "snapshot_id": nextSnap, "tree_markdown": tree},
						}
					}
				}
			case "click":
				wid, _ := req.Params.Arguments["window_id"].(float64)
				tok, _ := req.Params.Arguments["element_token"].(string)
				tokSnap, _, _ := strings.Cut(tok, ":")
				snapMu.Lock()
				wantSnap := curSnap[int(wid)]
				snapMu.Unlock()
				if tokSnap != wantSnap {
					staleTokenErrors.Add(1)
					result = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": fmt.Sprintf("stale snapshot %s; current is %s", tokSnap, wantSnap)}},
						"structuredContent": map[string]any{"outcome": "failed"},
					}
					break
				}
				clickRejectedCalls.Add(1)
				result = map[string]any{
					"isError":           true,
					"content":           []map[string]string{{"type": "text", "text": "AXUIElementPerformAction(AXPress) returned -25206"}},
					"structuredContent": map[string]any{"outcome": "failed"},
				}
			}
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		}
	}()

	snaps := newSnapshotRows(new(atomic.Uint64))
	snaps.record(windowRead{Snapshot: "s3d000000", PID: 55, Window: 61, Tree: "window_id=61 pid=55 snapshot_id=s3d000000\n\n- [0] AXWindow \"Untitled\" [actions=[raise]]"})
	snaps.record(windowRead{Snapshot: "s3e000000", PID: 55, Window: 62, Tree: "window_id=62 pid=55 snapshot_id=s3e000000\n\n- [0] AXWindow \"notes.txt\" [actions=[raise]]\n  - [1] AXTextArea = \"plain\""})

	mockClient := &mcpClient{stdin: clientConn, stdout: clientConn, pending: map[uint64]chan rpcReply{}, done: make(chan struct{}), writeSlot: make(chan struct{}, 1), observe: snaps.observe}
	go mockClient.read()
	t.Cleanup(func() { _ = serverConn.Close(); _ = clientConn.Close(); <-mockClient.done })

	c2 := &cuaSession{
		op:           op,
		client:       mockClient,
		label:        "s",
		started:      true,
		desktopCheck: func() error { return nil },
		snapshots:    snaps,
		focus:        map[int]focusRecord{55: {window: 62, known: map[float64]bool{61: true, 62: true}}},
		winKnown:     map[int]map[float64]bool{55: {61: true, 62: true, 70: true}},
	}

	picked := []listedWindow{
		{WindowID: 70, PID: 55, Layer: 0, IsOnScreen: true, ZIndex: 220},
		{WindowID: 62, PID: 55, Layer: 0, IsOnScreen: true, ZIndex: 200},
		{WindowID: 61, PID: 55, Layer: 0, IsOnScreen: true, ZIndex: 190},
	}
	initial70 := json.RawMessage(`{"content":[{"type":"text","text":"window_id=70 pid=55 degraded"}],"structuredContent":{"degraded_reason":"ax_window_unresolved"}}`)
	readArgs := map[string]any{"pid": 55.0, "window_id": 70.0, "session": "s"}
	rereadOut, rereadErr := c2.rereadWindow(t.Context(), "get_window_state", readArgs, initial70, nil, 62.0, picked, true)
	if rereadErr != nil || readArgs["window_id"] != 61.0 || !strings.Contains(string(rereadOut), "id=save-panel") {
		t.Fatalf("expected rereadWindow to scan sibling 61 even when recorded focus owner=62 is ordinary, got wid=%v err=%v out=%s", readArgs["window_id"], rereadErr, rereadOut)
	}
	if hostWid := c2.probeMacSheetHostForUnresolvedWindow(t.Context(), 55.0, 70.0, "s"); hostWid != 61.0 {
		t.Fatalf("expected probeMacSheetHostForUnresolvedWindow to find 61 despite pre-sheet snapshot baseline, got %v", hostWid)
	}

	// Record a stale snapshot claiming 61 still has a sheet, then close 61's live sheet:
	// probeMacSheetHostForUnresolvedWindow MUST verify live state and return 0.
	snaps.record(windowRead{Snapshot: "s61sheet", PID: 55, Window: 61, Tree: "window_id=61 pid=55 snapshot_id=s61sheet\n\n- [0] AXWindow \"Untitled\" [actions=[raise]]\n  - [5] AXSheet [id=save-panel]"})
	win61LiveSheet.Store(false)
	if hostWid := c2.probeMacSheetHostForUnresolvedWindow(t.Context(), 55.0, 70.0, "s"); hostWid != 0 {
		t.Fatalf("stale snapshot must not emit sheet-host hint after live sheet closed, got %v", hostWid)
	}

	// When both 61 and 62 actively host sheets, probeMacSheetHostForUnresolvedWindow and
	// findMacSheetHostWindow must return 0 (ambiguous) rather than guessing the first match.
	win61LiveSheet.Store(true)
	win62LiveSheet.Store(true)
	if hostWid := c2.probeMacSheetHostForUnresolvedWindow(t.Context(), 55.0, 70.0, "s"); hostWid != 0 {
		t.Fatalf("ambiguous multi-sheet siblings must return 0 from probeMacSheetHostForUnresolvedWindow, got %v", hostWid)
	}
	if hostWid, _ := c2.findMacSheetHostWindow(t.Context(), map[string]any{"pid": 55.0, "window_id": 70.0, "session": "s"}, picked, 0.0); hostWid != 0 {
		t.Fatalf("ambiguous multi-sheet siblings must return 0 from findMacSheetHostWindow, got %v", hostWid)
	}

	// When screenshot-only registration fails (isError: true) on direct observation of 70
	// (owner == nil), rereadWindow must attach the host-window hint at most once.
	win61LiveSheet.Store(true)
	win62LiveSheet.Store(false)
	reg70Fail.Store(true)
	directArgs := map[string]any{"pid": 55.0, "window_id": 70.0, "session": "s"}
	directOut, directErr := c2.rereadWindow(t.Context(), "get_window_state", directArgs, initial70, nil, nil, nil, true)
	reg70Fail.Store(false)
	if directErr != nil || strings.Count(string(directOut), "attached to host window_id=61") != 1 {
		t.Fatalf("expected failed registration on unresolved sheet to append host hint exactly once: err=%v out=%s", directErr, directOut)
	}

	// Pre-probe live element_token "s3e000000:0" on sibling 62 must still remap cleanly to 62's
	// latest driver snapshot after sibling sheet-host probes, and rejected AXPress -25206 must stay failed.
	clickArgs := map[string]any{
		"pid":           55.0,
		"window_id":     62.0,
		"element_token": "s3e000000:0",
		"session":       "s",
	}
	if c2.snapshots.staleWindowToken(clickArgs) {
		t.Fatalf("expected pre-probe token on sibling 62 not to be marked stale")
	}
	c2.snapshots.remap(clickArgs)
	clickRes, _, _, clickErr := c2.sendInputDetailed(t.Context(), "click", clickArgs, false, false)
	if staleTokenErrors.Load() != 0 || clickErr != nil || !failed(clickRes) || strings.Contains(string(clickRes), `"confirmed"`) || clickRejectedCalls.Load() != 1 {
		t.Fatalf("sibling probes desynced snapshots or faked confirmed (stale=%d calls=%d err=%v): %s", staleTokenErrors.Load(), clickRejectedCalls.Load(), clickErr, clickRes)
	}

	// Quote-aware modal attribute parsing: quoted prose containing "modal" must never spoof modal windows.
	if isTopLevelMacModalTreeLine(`- [0] AXWindow "Preferences" [help="Open modal preferences" actions=[raise]]`) {
		t.Fatal("quoted help containing 'modal' must not classify ordinary AXWindow as modal")
	}
	if isTopLevelMacModalTreeLine(`- [0] AXWindow "Modal [modal] Document" [actions=[raise]]`) {
		t.Fatal("quoted window title containing 'modal' must not classify ordinary AXWindow as modal")
	}
	if !isTopLevelMacModalTreeLine(`- [0] AXWindow "Print" [help="Print options" modal actions=[raise]]`) {
		t.Fatal("unquoted modal flag alongside quoted help must classify AXWindow as modal")
	}
	if !isTopLevelMacModalTreeLine(`- [0] AXWindow "Export" [subrole=AXDialog] [actions=[raise]]`) {
		t.Fatal("multi-bracket subrole=AXDialog must classify AXWindow as modal")
	}
}

type onceApproveRequester struct {
	calls int
}

func (o *onceApproveRequester) Request(_ string, _ map[string]any, respond func(json.RawMessage) error) error {
	o.calls++
	return respond(json.RawMessage(`{"decision":"allow","approval_scope":"once"}`))
}

func (*onceApproveRequester) Forget(string) {}

func TestActivateWindowlessAppReopenFallback(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin-only windowless activation test")
	}
	origFront := frontmostPID
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origActivate := activateAppPID
	origReopen := reopenMacApp
	t.Cleanup(func() {
		frontmostPID = origFront
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		activateAppPID = origActivate
		reopenMacApp = origReopen
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})
	pidAppCacheMu.Lock()
	pidAppCache = map[pidStartKey]cachedAppIdentity{}
	pidAppCacheMu.Unlock()

	const targetPID = 9315
	lookupPIDStart = func(_ context.Context, pid int) (string, error) {
		if pid == targetPID {
			return "Mon Dec 02 10:00:00 2026", nil
		}
		return "", errors.New("no such process")
	}
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		if pid == targetPID {
			return "com.apple.TextEdit", "TextEdit", true
		}
		return "", "", false
	}
	var currentFront atomic.Int32
	currentFront.Store(2053)
	frontmostPID = func(context.Context) (int, error) {
		return int(currentFront.Load()), nil
	}
	var activateCalls, reopenCalls atomic.Int32
	activateAppPID = func(_ context.Context, pid int) {
		if pid == targetPID {
			activateCalls.Add(1)
		}
	}
	reopenMacApp = func(_ context.Context, pid int) bool {
		if pid == targetPID {
			reopenCalls.Add(1)
			currentFront.Store(targetPID)
			return true
		}
		return false
	}

	c := &cuaSession{leased: 2053}
	activated, err := c.activateWindowlessApp(t.Context(), targetPID)
	if err != nil || !activated || c.leased != targetPID || activateCalls.Load() != 1 || reopenCalls.Load() != 1 {
		t.Fatalf("expected reopenMacApp fallback to bring windowless pid %d frontmost (activated=%v err=%v leased=%d activate=%d reopen=%d)",
			targetPID, activated, err, c.leased, activateCalls.Load(), reopenCalls.Load())
	}
}
