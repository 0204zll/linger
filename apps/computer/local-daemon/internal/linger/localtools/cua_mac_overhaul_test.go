package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCleanAXTreeTextCollapsesNSImageDumps(t *testing.T) {
	raw := "window_id=2966 pid=33459 size=700x692 elements=8 snapshot_id=s0000000a\n\n" +
		"- [0] AXWindow \"Send print job\" [actions=[raise]]\n" +
		"  - AXStaticText = \"Model Name\"\n" +
		"  - AXImage = \"<NSImage 0xa66698960 Size={20, 20} RepProvider=<NSImageArrayRepProvider: 0xa6df0e620, reps:(\n" +
		"    \"<NSCGImageSnapshotRep:0xa6589bb60 cgImage=<CGImage 0xa6f2b1540> (DP)\n" +
		"\t<<CGColorSpace 0x10996e8e0> (kCGColorSpaceICCBased; kCGColorSpaceModelRGB; sRGB IEC61966-2.1)>\n" +
		"\t\theadroom = 1.000000\n" +
		"\t\twidth = 40, height = 40>\"\n" +
		")>>\"\n" +
		"  - [1] AXButton \"Send\" [actions=[press]]\n"

	cleaned := cleanAXTreeText(raw)
	if strings.Contains(cleaned, "NSImageArrayRepProvider") || strings.Contains(cleaned, "CGColorSpace") || strings.Contains(cleaned, "0xa66698960") {
		t.Fatalf("expected NSImage Objective-C dump to be stripped, got:\n%s", cleaned)
	}
	if !strings.Contains(cleaned, "  - AXImage (Size={20, 20})\n") {
		t.Fatalf("expected concise AXImage (Size={20, 20}) line, got:\n%s", cleaned)
	}
	if !strings.Contains(cleaned, `  - [1] AXButton "Send" [actions=[press]]`) {
		t.Fatalf("expected subsequent controls to remain intact, got:\n%s", cleaned)
	}
}

func TestAnnotateMacChromeButtonsIdentifiesCloseMinimizeZoom(t *testing.T) {
	parent0 := 0
	// Single-button modal dialog (e.g., Bambu Studio "Send print job" with only Close).
	modalPayload := map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "window_id=2966 pid=33459 size=700x692 elements=7 snapshot_id=s00000001\n\n" +
				"- [0] AXWindow \"Send print job\" [actions=[raise]]\n" +
				"  - [5] AXButton \"Cancel\" [actions=[press]]\n" +
				"  - [6] AXButton [actions=[press]]\n",
		}},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 100.0, "y": 100.0, "width": 700.0, "height": 692.0},
			"elements": []map[string]any{
				{"element_index": 5, "parent_index": parent0, "role": "AXButton", "label": "Cancel", "frame": map[string]any{"x": 500.0, "y": 740.0, "w": 80.0, "h": 28.0}},
				{"element_index": 6, "parent_index": parent0, "role": "AXButton", "label": "", "frame": map[string]any{"x": 114.0, "y": 112.0, "w": 14.0, "h": 14.0}},
			},
		},
	}
	raw, _ := json.Marshal(modalPayload)
	out := string(cleanWindowStateResult(raw, true))
	if !strings.Contains(out, `[6] AXButton [window close button (AXCloseButton)] [actions=[press]]`) {
		t.Fatalf("expected untitled modal close button to be annotated, got:\n%s", out)
	}
	if strings.Contains(out, `"Cancel" [window close button`) {
		t.Fatalf("labeled Cancel button must not be annotated as window chrome:\n%s", out)
	}

	// Standard 3-button window (Close, Minimize, Zoom sorted left-to-right by x).
	stdPayload := map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "window_id=10 pid=42 size=800x600 elements=4 snapshot_id=s00000002\n\n" +
				"- [0] AXWindow \"Main\" [actions=[raise]]\n" +
				"  - [1] AXButton [actions=[press]]\n" +
				"  - [2] AXButton [actions=[press]]\n" +
				"  - [3] AXButton [actions=[press]]\n",
		}},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 128.0, "y": 80.0, "width": 800.0, "height": 600.0},
			"elements": []map[string]any{
				{"element_index": 1, "parent_index": parent0, "role": "AXButton", "label": "", "frame": map[string]any{"x": 147.0, "y": 93.0, "w": 14.0, "h": 14.0}},
				{"element_index": 2, "parent_index": parent0, "role": "AXButton", "label": "", "frame": map[string]any{"x": 187.0, "y": 93.0, "w": 14.0, "h": 14.0}},
				{"element_index": 3, "parent_index": parent0, "role": "AXButton", "label": "", "frame": map[string]any{"x": 167.0, "y": 93.0, "w": 14.0, "h": 14.0}},
			},
		},
	}
	rawStd, _ := json.Marshal(stdPayload)
	outStd := string(cleanWindowStateResult(rawStd, true))
	for _, want := range []string{
		`[1] AXButton [window close button (AXCloseButton)] [actions=[press]]`,
		`[3] AXButton [window minimize button (AXMinimizeButton)] [actions=[press]]`,
		`[2] AXButton [window zoom button (AXZoomButton)] [actions=[press]]`,
	} {
		if !strings.Contains(outStd, want) {
			t.Fatalf("missing %q in:\n%s", want, outStd)
		}
	}
}

func TestFilterMacListWindowsDropsGhostsAndHelperWindows(t *testing.T) {
	payload := map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 5 windows."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 2966, "pid": 33459, "app_name": "Bambu Studio", "title": "Send print job", "layer": 0, "z_index": 200, "is_on_screen": false},
				{"window_id": 5927, "pid": 97964, "app_name": "cua-driver", "title": "", "layer": 0, "z_index": 190, "is_on_screen": true},
				{"window_id": 9001, "pid": 999, "app_name": "Control Center", "title": "Window", "layer": 0, "z_index": 180, "is_on_screen": true},
				{"window_id": 2964, "pid": 33459, "app_name": "Bambu Studio", "title": "Main", "layer": 0, "z_index": 80, "is_on_screen": true},
				{"window_id": 5925, "pid": 96653, "app_name": "Linger", "title": "Linger", "layer": 0, "z_index": 120, "is_on_screen": true},
			},
		},
	}
	raw, _ := json.Marshal(payload)
	filtered, offscreen := filterMacListWindows(raw, map[string]any{})
	if !offscreen[2966] || offscreen[2964] {
		t.Fatalf("unexpected offscreen map: %+v", offscreen)
	}
	var parsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(filtered, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 2 {
		t.Fatalf("expected 2 visible app windows (Linger, Bambu Main), got %+v", parsed.Structured.Windows)
	}
	if parsed.Structured.Windows[0].WindowID != 5925 || parsed.Structured.Windows[1].WindowID != 2964 {
		t.Fatalf("expected z_index descending order [5925, 2964], got %+v", parsed.Structured.Windows)
	}

	// Filtered app whose only window is minimized/off-screen keeps it visible to discovery.
	onlyOffscreenPayload := map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 1 window."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 2966, "pid": 33459, "app_name": "Bambu Studio", "title": "Send print job", "layer": 0, "z_index": 200, "is_on_screen": false},
			},
		},
	}
	rawOff, _ := json.Marshal(onlyOffscreenPayload)
	keptOff, _ := filterMacListWindows(rawOff, map[string]any{"app": "Bambu Studio"})
	if err := json.Unmarshal(keptOff, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 1 || !strings.Contains(string(keptOff), "all currently off-screen") {
		t.Fatalf("expected off-screen filtered app window to stay discoverable with note, got %s", keptOff)
	}
}

func TestNormalizeMacWindowScreenshotUnifiesLogicalCoordinates(t *testing.T) {
	// Simulate a Retina screenshot (1400x1384 capped to 1366x1350) for a 700x692 logical window.
	src := image.NewRGBA(image.Rect(0, 0, 1366, 1350))
	for y := range 1350 {
		for x := range 1366 {
			src.SetRGBA(x, y, color.RGBA{R: uint8(x % 256), G: uint8(y % 256), B: 180, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, src); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": "window_id=2966 pid=33459 size=1366x1350 elements=5 snapshot_id=s00000001\n\n- [1] AXStaticText \"monitor size=1920x1080\""},
			map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(buf.Bytes())},
		},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 100.0, "y": 100.0, "width": 700.0, "height": 692.0},
		},
	}
	raw, _ := json.Marshal(payload)
	normalized, scale, sawImage := normalizeMacWindowScreenshot(raw)
	if !sawImage {
		t.Fatal("expected sawImage=true")
	}
	if !strings.Contains(string(normalized), "window_id=2966 pid=33459 size=700x692") {
		t.Fatalf("expected header size updated to logical 700x692, got %s", normalized[:min(len(normalized), 300)])
	}
	if !strings.Contains(string(normalized), `monitor size=1920x1080`) {
		t.Fatalf("body size=1920x1080 text must not be corrupted by header rewrite, got %s", normalized[:min(len(normalized), 300)])
	}
	var out struct {
		Content []struct {
			Type string `json:"type"`
			Data string `json:"data"`
		} `json:"content"`
	}
	if err := json.Unmarshal(normalized, &out); err != nil {
		t.Fatal(err)
	}
	decoded, _, err := image.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(out.Content[1].Data)))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Bounds().Dx() != 700 || decoded.Bounds().Dy() != 692 {
		t.Fatalf("decoded image size = %dx%d, want 700x692", decoded.Bounds().Dx(), decoded.Bounds().Dy())
	}

	c := &cuaSession{}
	c.setCoordScale(float64(33459), float64(2966), scale)
	args := map[string]any{"pid": float64(33459), "window_id": float64(2966), "x": float64(350), "y": float64(346)}
	c.scaleMacPointerArgs("click", args)
	if args["x"] != float64(683) || args["y"] != float64(675) {
		t.Fatalf("scaled click coords = (%v, %v), want (683, 675)", args["x"], args["y"])
	}
}

func TestMacBackgroundFocusGuardRestoresStolenFocusWithoutTakeover(t *testing.T) {
	origFront := frontmostPID
	origActivate := activateAppPID
	t.Cleanup(func() {
		frontmostPID = origFront
		activateAppPID = origActivate
	})

	// Target PID 33459 stole focus from user's PID 96653.
	frontmostPID = func(context.Context) (int, error) { return 33459, nil }
	restored := 0
	activateAppPID = func(_ context.Context, pid int) { restored = pid }

	c := &cuaSession{leased: 0}
	c.restoreFocusIfStolenForOS(t.Context(), "darwin", 96653, 33459)
	if restored != 96653 {
		t.Fatalf("restored pid = %d, want 96653", restored)
	}
	if c.leased != 0 {
		t.Fatalf("background restore must not update c.leased, got %d", c.leased)
	}
}

func TestCancelledReadDrainFallbackAndMutatedSessionStrictness(t *testing.T) {
	origCleanupTimeout := cleanupTimeout
	cleanupTimeout = 150 * time.Millisecond
	t.Cleanup(func() { cleanupTimeout = origCleanupTimeout })

	// 1. Read-only cancelled get_window_state while stdio is still blocked must
	// NOT poison the action journal, and drain() falls back cleanly via close().
	journal, err := openJournal(filepath.Join(t.TempDir(), "journal"))
	if err != nil {
		t.Fatal(err)
	}
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, stop: func() {}, done: make(chan struct{}), exited: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	close(client.exited)
	go client.read()
	startedRead := make(chan struct{})
	releaseRead := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-releaseRead:
		default:
			close(releaseRead)
		}
		_ = driverEnd.Close()
		_ = clientEnd.Close()
		<-client.done
	})
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64
				Params struct{ Name string }
			}
			if dec.Decode(&req) != nil {
				return
			}
			switch req.Params.Name {
			case "get_window_state":
				close(startedRead)
				<-releaseRead
				_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"content": []any{map[string]string{"type": "text", "text": "late"}}}})
			case "end_session":
				// Fail end_session while read is blocked to exercise the read-only proxy-close fallback.
				_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"isError": true, "structuredContent": map[string]any{"code": "session_cleanup_partial"}}})
			default:
				_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"content": []any{map[string]string{"type": "text", "text": "ok"}}}})
			}
		}
	}()
	manager := &Manager{options: Options{StateDirectory: t.TempDir()}, journal: journal}
	c2 := &cuaSession{
		op:           &operation{manager: manager},
		client:       client,
		started:      true,
		permitted:    true,
		label:        "cancel-read",
		desktopCheck: func() error { return nil },
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, err := c2.call(ctx, "get_window_state", json.RawMessage(`{"pid":42,"window_id":7}`))
		done <- err
	}()
	select {
	case <-startedRead:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("get_window_state did not reach driver")
	}
	cancel()
	if err := <-done; err == nil {
		t.Fatal("expected cancelled get_window_state to return an error")
	}
	if journal.blocked() {
		t.Fatal("cancelled read-only get_window_state must not block the action journal")
	}
	// Call drain() BEFORE releasing releaseRead to prove read-only fallback works while blocked.
	if err := c2.drain(); err != nil {
		t.Fatalf("drain after cancelled read-only get_window_state failed: %v", err)
	}
	close(releaseRead)

	// 2. A mutated session (even with unknown == nil) MUST NOT swallow end_session failure.
	mutClientEnd, mutDriverEnd := net.Pipe()
	mutClient := &mcpClient{stdin: mutClientEnd, stdout: mutClientEnd, stop: func() {}, done: make(chan struct{}), exited: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go mutClient.read()
	t.Cleanup(func() {
		_ = mutDriverEnd.Close()
		_ = mutClientEnd.Close()
		<-mutClient.done
		close(mutClient.exited)
	})
	go func() {
		dec, enc := json.NewDecoder(mutDriverEnd), json.NewEncoder(mutDriverEnd)
		for {
			var req struct{ ID uint64 }
			if dec.Decode(&req) != nil {
				return
			}
			_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"isError": true, "structuredContent": map[string]any{"code": "session_cleanup_partial"}}})
		}
	}()
	cMut := &cuaSession{
		op:        &operation{manager: manager},
		client:    mutClient,
		started:   true,
		permitted: true,
		mutated:   true,
		label:     "mutated-strict",
	}
	if err := cMut.drain(); err == nil {
		t.Fatal("expected drain() on mutated session to return error when end_session fails")
	}
	if cMut.ended {
		t.Fatal("expected mutated session c.ended to remain false when drain() fails")
	}

	// 3. Even on a read-only session, if client.close() fails, drain() must
	// propagate the error and keep c.ended == false.
	errClientEnd, errDriverEnd := net.Pipe()
	errClient := &mcpClient{
		stdin:     errClientEnd,
		stdout:    errClientEnd,
		stop:      func() {},
		done:      make(chan struct{}),
		exited:    make(chan struct{}),
		err:       errors.New("child cleanup failed"),
		pending:   map[uint64]chan rpcReply{},
		writeSlot: make(chan struct{}, 1),
	}
	close(errClient.exited)
	go errClient.read()
	t.Cleanup(func() {
		_ = errDriverEnd.Close()
		_ = errClientEnd.Close()
		<-errClient.done
	})
	go func() {
		dec, enc := json.NewDecoder(errDriverEnd), json.NewEncoder(errDriverEnd)
		for {
			var req struct{ ID uint64 }
			if dec.Decode(&req) != nil {
				return
			}
			_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"isError": true, "structuredContent": map[string]any{"code": "session_cleanup_partial"}}})
		}
	}()
	cCloseErr := &cuaSession{
		op:        &operation{manager: manager},
		client:    errClient,
		started:   true,
		permitted: true,
		label:     "close-err",
	}
	if err := cCloseErr.drain(); err == nil {
		t.Fatal("expected drain() to propagate client.close() failure")
	}
	if cCloseErr.ended {
		t.Fatal("expected c.ended to remain false when client.close() fails")
	}
}

func TestWindowShareSwiftHasNoPurpleOverlayAndKeepsSCStream(t *testing.T) {
	swiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "linger-window-share.swift")
	raw, err := os.ReadFile(swiftPath)
	if err != nil {
		t.Fatalf("read %s: %v", swiftPath, err)
	}
	src := string(raw)
	for _, forbidden := range []string{"LingerWindowOverlay", "BorderOverlayWindow", "OverlayPalette", "LingerWindowOverlayView"} {
		if strings.Contains(src, forbidden) {
			t.Fatalf("linger-window-share.swift must not contain removed purple border symbol %q", forbidden)
		}
	}
	for _, required := range []string{"import ScreenCaptureKit", "SCStream(", "SCContentFilter(desktopIndependentWindow:", "userStoppedCode = -3817", "stopped_by_user"} {
		if !strings.Contains(src, required) {
			t.Fatalf("linger-window-share.swift must preserve native ScreenCaptureKit symbol %q", required)
		}
	}
}

func TestDrainDoesNotDeadlockWhenMacServicePIDExited(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process exit probe")
	}
	trueBin, err := exec.LookPath("true")
	if err != nil {
		t.Skip("true binary unavailable")
	}
	cmd := exec.Command(trueBin)
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	exitedPID := cmd.Process.Pid

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{
		stdin:     clientEnd,
		stdout:    clientEnd,
		stop:      func() {},
		done:      make(chan struct{}),
		exited:    make(chan struct{}),
		pending:   map[uint64]chan rpcReply{},
		writeSlot: make(chan struct{}, 1),
	}
	close(client.exited)
	_ = clientEnd.Close()
	_ = driverEnd.Close()
	close(client.done)

	c := &cuaSession{
		client:     client,
		servicePID: exitedPID,
		started:    true,
		desktop:    true,
		label:      "deadlock-regression",
	}
	done := make(chan error, 1)
	go func() { done <- c.drain() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("drain returned error after service exit: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("drain deadlocked on c.mu when servicePID had exited")
	}
	if !c.retired() || c.started || c.desktop {
		t.Fatalf("expected retired/cleared session, got lost=%v started=%v desktop=%v", c.retired(), c.started, c.desktop)
	}
}

func TestMacDesktopScopedPolicyAndDragTargetScaled(t *testing.T) {
	// Verify OS-agnostic desktop-scope policy gating for darwin on all CI OSes.
	for _, tc := range []struct {
		name string
		args map[string]any
		want bool
	}{
		{"get_desktop_state", map[string]any{}, true},
		{"move_cursor", map[string]any{"scope": "desktop", "x": 100, "y": 100}, true},
		{"drag", map[string]any{"scope": "desktop", "from_x": 100, "from_y": 100, "to_x": 300, "to_y": 300}, true},
		{"move_cursor", map[string]any{"pid": float64(500), "window_id": float64(10), "x": 100, "y": 100}, false},
		{"drag", map[string]any{"pid": float64(500), "window_id": float64(10), "from_x": 100, "from_y": 100}, false},
	} {
		if got := desktopScopedForOS("darwin", tc.name, tc.args); got != tc.want {
			t.Fatalf("desktopScopedForOS(darwin, %s, %+v) = %v, want %v", tc.name, tc.args, got, tc.want)
		}
	}

	if runtime.GOOS == "darwin" {
		c := cuaFixtureSession(t, "window-view", "")
		for _, tc := range []struct {
			name string
			args string
		}{
			{"get_desktop_state", `{}`},
			{"move_cursor", `{"scope":"desktop","x":100,"y":100}`},
			{"drag", `{"scope":"desktop","from_x":100,"from_y":100,"to_x":300,"to_y":300}`},
		} {
			if _, err := c.call(t.Context(), tc.name, json.RawMessage(tc.args)); err == nil || !strings.Contains(err.Error(), "COMPUTER_POLICY_DENIED") {
				t.Fatalf("%s with scope=desktop should fail closed with COMPUTER_POLICY_DENIED, got %v", tc.name, err)
			}
		}
		if err := c.drain(); err != nil {
			t.Fatal(err)
		}
	}

	// Verify drag (from_x/from_y/to_x/to_y) and move_cursor (nested target) scale cleanly.
	sc := &cuaSession{}
	sc.setCoordScale(float64(500), float64(10), windowCoordScale{scaleX: 2.0, scaleY: 2.0})

	dragArgs := map[string]any{"pid": float64(500), "window_id": float64(10), "from_x": float64(100), "from_y": float64(150), "to_x": float64(400), "to_y": float64(250)}
	sc.scaleMacPointerArgs("drag", dragArgs)
	if dragArgs["from_x"] != float64(200) || dragArgs["from_y"] != float64(300) || dragArgs["to_x"] != float64(800) || dragArgs["to_y"] != float64(500) {
		t.Fatalf("drag coordinates did not scale: %+v", dragArgs)
	}

	moveArgs := map[string]any{
		"target": map[string]any{"kind": "window", "pid": float64(500), "window_id": float64(10)},
		"x":      float64(120),
		"y":      float64(80),
	}
	sc.scaleMacPointerArgs("move_cursor", moveArgs)
	if moveArgs["x"] != float64(240) || moveArgs["y"] != float64(160) {
		t.Fatalf("move_cursor nested target coordinates did not scale: %+v", moveArgs)
	}
}

func TestModalPanelInfoAttachesStructuredMetaAcrossWithoutStructured(t *testing.T) {
	orig := modalPanels
	t.Cleanup(func() { modalPanels = orig })
	modalPanels = func(context.Context, int) []modalPanel {
		return []modalPanel{{WindowID: 99, Title: "Send print job", Layer: modalPanelLayer, Width: 400, Height: 300}}
	}
	note, ids := modalPanelInfo(t.Context(), float64(500), float64(10))
	if note == "" || len(ids) != 1 || ids[0] != 99 {
		t.Fatalf("modalPanelInfo = (%q, %v), want note and [99]", note, ids)
	}
	raw := json.RawMessage(`{"content":[{"type":"text","text":"window_id=10 pid=500 snapshot_id=s1"}],"structuredContent":{"elements":[]}}`)
	raw = withoutStructured(withModalWindowIDs(withNote(raw, note), ids))
	var parsed struct {
		Meta struct {
			ModalWindowIDs []uint32 `json:"modal_window_ids"`
		} `json:"_meta"`
		Structured any `json:"structuredContent"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Structured != nil {
		t.Fatalf("expected structuredContent removed, got %+v", parsed.Structured)
	}
	if len(parsed.Meta.ModalWindowIDs) != 1 || parsed.Meta.ModalWindowIDs[0] != 99 {
		t.Fatalf("expected _meta.modal_window_ids=[99], got %+v", parsed.Meta.ModalWindowIDs)
	}
}

func TestDetectMacChromeButtonsRejectsNonChromeIconsAndLabelsCloseMinimize(t *testing.T) {
	parent0 := 0
	bounds := &cuaWindowBounds{X: 100, Y: 100, Width: 700, Height: 500}

	// A standalone unlabeled icon at dx=85 must NOT be mislabeled as Close.
	strayOnly := detectMacChromeButtons(bounds, []cuaElementRecord{
		{ElementIndex: 2, ParentIndex: &parent0, Role: "AXButton", Label: "", Frame: &struct {
			X float64 `json:"x"`
			Y float64 `json:"y"`
			W float64 `json:"w"`
			H float64 `json:"h"`
		}{X: 185, Y: 120, W: 16, H: 16}},
	})
	if len(strayOnly) != 0 {
		t.Fatalf("standalone non-edge icon was mislabeled as chrome: %+v", strayOnly)
	}

	// A 1-button modal (dx=14) plus a stray icon at dx=100 must label ONLY Close.
	closePlusStray := detectMacChromeButtons(bounds, []cuaElementRecord{
		{ElementIndex: 3, ParentIndex: &parent0, Role: "AXButton", Label: "", Frame: &struct {
			X float64 `json:"x"`
			Y float64 `json:"y"`
			W float64 `json:"w"`
			H float64 `json:"h"`
		}{X: 114, Y: 112, W: 14, H: 14}},
		{ElementIndex: 4, ParentIndex: &parent0, Role: "AXButton", Label: "", Frame: &struct {
			X float64 `json:"x"`
			Y float64 `json:"y"`
			W float64 `json:"w"`
			H float64 `json:"h"`
		}{X: 200, Y: 112, W: 16, H: 16}},
	})
	if len(closePlusStray) != 1 || closePlusStray[3] != "window close button (AXCloseButton)" {
		t.Fatalf("expected only Close button labeled, got %+v", closePlusStray)
	}

	// A 2-button non-resizable window (dx=14, 34) labels Close + Minimize (not Zoom).
	twoLights := detectMacChromeButtons(bounds, []cuaElementRecord{
		{ElementIndex: 1, ParentIndex: &parent0, Role: "AXButton", Label: "", Frame: &struct {
			X float64 `json:"x"`
			Y float64 `json:"y"`
			W float64 `json:"w"`
			H float64 `json:"h"`
		}{X: 114, Y: 112, W: 14, H: 14}},
		{ElementIndex: 2, ParentIndex: &parent0, Role: "AXButton", Label: "", Frame: &struct {
			X float64 `json:"x"`
			Y float64 `json:"y"`
			W float64 `json:"w"`
			H float64 `json:"h"`
		}{X: 134, Y: 112, W: 14, H: 14}},
	})
	if len(twoLights) != 2 || twoLights[1] != "window close button (AXCloseButton)" || twoLights[2] != "window minimize button (AXMinimizeButton)" {
		t.Fatalf("expected Close+Minimize for 2-button cluster, got %+v", twoLights)
	}
}

func TestFilterMacListWindowsDropsTinyHelperBadges(t *testing.T) {
	payload := map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 3 windows."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 6001, "pid": 66890, "app_name": "Bambu Studio", "title": "Window", "layer": 0, "z_index": 388, "is_on_screen": true, "bounds": map[string]any{"x": 0, "y": 0, "width": 66, "height": 20}},
				{"window_id": 6002, "pid": 70875, "app_name": "Bambu Studio", "title": "BambuStudio", "layer": 0, "z_index": 200, "is_on_screen": true, "bounds": map[string]any{"x": 0, "y": 25, "width": 1440, "height": 900}},
				{"window_id": 6003, "pid": 70875, "app_name": "Bambu Studio", "title": "NoBounds", "layer": 0, "z_index": 150, "is_on_screen": true},
			},
		},
	}
	raw, _ := json.Marshal(payload)
	filtered, _ := filterMacListWindows(raw, map[string]any{"app": "Bambu Studio"})
	var parsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(filtered, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 2 || parsed.Structured.Windows[0].WindowID != 6002 || parsed.Structured.Windows[1].WindowID != 6003 {
		t.Fatalf("expected tiny 66x20 helper badge dropped and real windows kept, got %+v", parsed.Structured.Windows)
	}
}

func TestNormalizeMacWindowScreenshotExact2xFastPathAndSubImage(t *testing.T) {
	// Exact Retina 2x capture (200x160 for 100x80 logical window) uses the integer
	// 2x2 box-average path and encodes JPEG directly without a PNG round trip.
	src := image.NewRGBA(image.Rect(0, 0, 200, 160))
	for y := range 160 {
		for x := range 200 {
			src.SetRGBA(x, y, color.RGBA{R: 40, G: 120, B: 200, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, src); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": "window_id=77 pid=100 size=200x160 elements=2 snapshot_id=s00000001"},
			map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(buf.Bytes())},
		},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 0.0, "y": 0.0, "width": 100.0, "height": 80.0},
		},
	}
	raw, _ := json.Marshal(payload)
	normalized, scale, sawImage := normalizeMacWindowScreenshot(raw)
	if !sawImage || scale.scaleX != 2 || scale.scaleY != 2 {
		t.Fatalf("sawImage=%v scale=%+v, want true (2,2)", sawImage, scale)
	}
	var out struct {
		Content []struct {
			Type     string `json:"type"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
		} `json:"content"`
	}
	if err := json.Unmarshal(normalized, &out); err != nil {
		t.Fatal(err)
	}
	if out.Content[1].MimeType != "image/jpeg" {
		t.Fatalf("mimeType = %q, want image/jpeg", out.Content[1].MimeType)
	}
	decoded, _, err := image.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(out.Content[1].Data)))
	if err != nil || decoded.Bounds().Dx() != 100 || decoded.Bounds().Dy() != 80 {
		t.Fatalf("decoded = %v err=%v, want 100x80", decoded.Bounds(), err)
	}
	// Sub-image with non-zero Min must not panic or read out of bounds.
	sub := src.SubImage(image.Rect(10, 10, 110, 90))
	down := downscaleImage(sub, 50, 40)
	if down.Bounds().Dx() != 50 || down.Bounds().Dy() != 40 {
		t.Fatalf("sub-image downscale = %v, want 50x40", down.Bounds())
	}
}

func TestWithWindowStateVisualUsesDeltaSinceLatestAndFallback(t *testing.T) {
	shortenForTest(t, &windowViewDelay, 0)
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	imgB64 := base64.StdEncoding.EncodeToString(pngBuf.Bytes())

	var readsMu sync.Mutex
	var seenReads []map[string]any
	var step int
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64
				Params struct {
					Name      string
					Arguments map[string]any
				}
			}
			if dec.Decode(&req) != nil {
				return
			}
			step++
			readsMu.Lock()
			seenReads = append(seenReads, req.Params.Arguments)
			readsMu.Unlock()
			var reply any
			switch step {
			case 1:
				// Delta read includes both diff tree and screenshot -> accepted in one call.
				reply = map[string]any{
					"content": []any{
						map[string]any{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s02 since_status=diff\n~ [1] AXButton \"OK\""},
						map[string]any{"type": "image", "mimeType": "image/png", "data": imgB64},
					},
					"structuredContent": map[string]any{"snapshot_id": "s02", "pid": 42, "window_id": 7, "since": "s01", "since_status": "diff", "tree_diff": "~ [1] AXButton \"OK\""},
				}
			case 2:
				// Delta read omits screenshot -> on darwin must fall back to full read without since.
				reply = map[string]any{
					"content": []any{
						map[string]any{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s03 since_status=no_change"},
					},
					"structuredContent": map[string]any{"snapshot_id": "s03", "pid": 42, "window_id": 7, "since": "s02", "since_status": "no_change"},
				}
			default:
				reply = map[string]any{
					"content": []any{
						map[string]any{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s04\n- [1] AXButton \"OK\""},
						map[string]any{"type": "image", "mimeType": "image/png", "data": imgB64},
					},
					"structuredContent": map[string]any{"snapshot_id": "s04", "pid": 42, "window_id": 7},
				}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{Snapshot: "s01", PID: 42, Window: 7, Tree: "- [1] AXButton \"OK\""})
	c := &cuaSession{op: &operation{}, client: client, snapshots: snaps}

	out1 := c.withWindowState(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), "always")
	readsMu.Lock()
	reads1 := append([]map[string]any(nil), seenReads...)
	readsMu.Unlock()
	if !strings.Contains(string(out1), "since_status=diff") || len(reads1) != 1 || reads1[0]["since"] != "latest" {
		t.Fatalf("expected visual delta readback in 1 call, out=%s reads=%v", out1, reads1)
	}
	if runtime.GOOS == "darwin" {
		if !strings.Contains(string(out1), `"visual_status":"available"`) {
			t.Fatalf("expected visual_status=available on darwin, got %s", out1)
		}
		out2 := c.withWindowState(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), "always")
		readsMu.Lock()
		reads2 := append([]map[string]any(nil), seenReads...)
		readsMu.Unlock()
		if len(reads2) != 3 || reads2[1]["since"] != "latest" || reads2[2]["since"] != nil || !strings.Contains(string(out2), `"visual_status":"available"`) {
			t.Fatalf("expected fallback full read when visual delta omits screenshot, out=%s reads=%v", out2, reads2)
		}
	}
}

func TestShouldRunExplicitBatchReadHonorsWindowsScreenshot(t *testing.T) {
	if !shouldRunExplicitBatchRead("darwin", map[string]any{"pid": 1.0}) {
		t.Fatal("darwin should execute explicit params.Read")
	}
	if shouldRunExplicitBatchRead("windows", map[string]any{"pid": 1.0}) {
		t.Fatal("windows without include_screenshot should use withWindowState")
	}
	if !shouldRunExplicitBatchRead("windows", map[string]any{"pid": 1.0, "include_screenshot": true}) {
		t.Fatal("windows with include_screenshot:true should execute explicit get_window_state")
	}
	// Backfill copies pid+window_id only when read omits both; focused-window
	// sheet reads ({pid, max_depth}) and cross-window reads must stay untouched.
	sheetRead := map[string]any{"pid": 100.0, "max_depth": 3.0}
	backfillBatchReadTarget(sheetRead, map[string]any{"pid": 100.0, "window_id": 70.0})
	if sheetRead["window_id"] != nil {
		t.Fatalf("focused-window sheet read had window_id injected: %v", sheetRead)
	}
	crossWin := map[string]any{"window_id": 201.0}
	backfillBatchReadTarget(crossWin, map[string]any{"pid": 100.0, "window_id": 70.0})
	if crossWin["pid"] != nil {
		t.Fatalf("cross-window read had target pid injected: %v", crossWin)
	}
	emptyTarget := map[string]any{"include_screenshot": true}
	backfillBatchReadTarget(emptyTarget, map[string]any{"pid": 100.0, "window_id": 70.0})
	if emptyTarget["pid"] != 100.0 || emptyTarget["window_id"] != 70.0 {
		t.Fatalf("expected pid and window_id backfilled when omitted, got %v", emptyTarget)
	}
}
