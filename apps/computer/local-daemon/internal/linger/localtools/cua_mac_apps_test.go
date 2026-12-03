package localtools

import (
	"context"
	"encoding/json"
	"net"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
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
