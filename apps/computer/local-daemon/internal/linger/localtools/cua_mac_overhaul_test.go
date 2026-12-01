package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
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
	panels := []modalPanel{{WindowID: 99, Title: "Send print job", Layer: modalPanelLayer, Width: 400, Height: 300}}
	note, ids := modalPanelInfoFrom(panels, float64(10))
	if note == "" || len(ids) != 1 || ids[0] != 99 {
		t.Fatalf("modalPanelInfoFrom = (%q, %v), want note and [99]", note, ids)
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
			var reply any
			if req.Params.Name == "list_windows" {
				reply = map[string]any{
					"content": []any{},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 7, "pid": 42, "app_name": "Preview", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 600}},
							{"window_id": 88, "pid": 42, "app_name": "Preview", "title": "Export", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 500, "height": 340}},
						},
					},
				}
			} else if wid, _ := req.Params.Arguments["window_id"].(float64); wid == 88 {
				reply = map[string]any{
					"content": []any{map[string]any{"type": "text", "text": "window_id=88 pid=42 snapshot_id=s88\n- [0] AXWindow \"Export\" [id=save-panel actions=[raise]]"}},
					"structuredContent": map[string]any{
						"snapshot_id":   "s88",
						"pid":           42,
						"window_id":     88,
						"tree_markdown": "- [0] AXWindow \"Export\" [id=save-panel actions=[raise]]",
						"elements":      []map[string]any{{"element_index": 0, "depth": 0, "role": "AXWindow", "actions": []string{"raise"}}},
					},
				}
			} else {
				step++
				readsMu.Lock()
				seenReads = append(seenReads, req.Params.Arguments)
				readsMu.Unlock()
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
					// Delta read omits screenshot -> on darwin must fall back to full read without since,
					// while STILL remembering wasUnchanged=true so owned-window probing runs!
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

	out1, _, _ := c.withWindowState(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), "always")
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
		c.recordWindowsKnown("list_windows", map[string]any{"pid": 42.0}, json.RawMessage(`{"structuredContent":{"windows":[{"window_id":7,"pid":42,"title":"Main","is_on_screen":true}]}}`))
		out2, modalIDs2, _ := c.withWindowState(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), "always")
		readsMu.Lock()
		reads2 := append([]map[string]any(nil), seenReads...)
		readsMu.Unlock()
		if len(reads2) != 3 || reads2[1]["since"] != "latest" || reads2[2]["since"] != nil || !strings.Contains(string(out2), `"visual_status":"available"`) {
			t.Fatalf("expected fallback full read when visual delta omits screenshot, out=%s reads=%v", out2, reads2)
		}
		if !strings.Contains(string(out2), `NEW_OWNED_WINDOW window_id=88`) || len(modalIDs2) != 1 || modalIDs2[0] != 88 {
			t.Fatalf("expected visual no_change fallback to preserve wasUnchanged and probe new owned dialog 88, out=%s modalIDs=%v", out2, modalIDs2)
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

func TestMacFloatingPanelsNewOwnedDialogsAndBringToFrontExactUnverified(t *testing.T) {
	// 1. isBringToFrontUnverifiedError matches both process and exact-window codes.
	for _, code := range []string{"bring_to_front_process_unverified", "bring_to_front_exact_window_unverified"} {
		raw, _ := json.Marshal(map[string]any{"isError": true, "structuredContent": map[string]any{"code": code}})
		if !isBringToFrontUnverifiedError(raw) {
			t.Fatalf("expected %s to match isBringToFrontUnverifiedError", code)
		}
	}

	// 2. singleListedPID & appendMacFloatingPanels include named Layer-3 panels only.
	baseList, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 1 visible window(s)."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 7283, "pid": 59955, "app_name": "Preview", "title": "sample.png", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1152, "height": 832}},
			},
		},
	})
	if pid := singleListedPID(baseList, map[string]any{}); pid != 0 {
		t.Fatalf("unfiltered list_windows should return pid 0, got %d", pid)
	}
	if pid := singleListedPID(baseList, map[string]any{"app": "Preview"}); pid != 59955 {
		t.Fatalf("filtered app list_windows pid = %d, want 59955", pid)
	}
	opaque := 1.0
	zero := 0.0
	panels := []modalPanel{
		{WindowID: 7299, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		{WindowID: 7300, Title: "", Layer: floatingPanelLayer, Width: 200, Height: 200, Alpha: &opaque},
		{WindowID: 7301, Title: "Hidden", Layer: floatingPanelLayer, Width: 200, Height: 200, Alpha: &zero},
		{WindowID: 7302, Title: "Tiny", Layer: floatingPanelLayer, Width: 30, Height: 30, Alpha: &opaque},
		{WindowID: 7303, Title: "Modal", Layer: modalPanelLayer, Width: 500, Height: 400, Alpha: &opaque},
		{WindowID: 7304, Title: "Window", Layer: floatingPanelLayer, Width: 200, Height: 200, Alpha: &opaque},
	}
	mergedList := appendMacFloatingPanels(baseList, 59955, panels)
	var parsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(mergedList, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 2 || parsed.Structured.Windows[1].WindowID != 7299 || parsed.Structured.Windows[1].Layer != floatingPanelLayer {
		t.Fatalf("expected only named non-helper visible Layer-3 Adjust Color panel appended (skipping Window helper 7304), got %+v", parsed.Structured.Windows)
	}

	// 3. withModalWindowIDs merges and deduplicates without clobbering prior IDs.
	seed := withModalWindowIDs(json.RawMessage(`{"content":[]}`), []uint32{7802})
	combined := withModalWindowIDs(seed, []uint32{7802, 7900})
	if !strings.Contains(string(combined), `"modal_window_ids":[7802,7900]`) {
		t.Fatalf("expected merged modal_window_ids [7802,7900], got %s", combined)
	}

	// 4. detectNewOwnedWindows on darwin:
	//    - ordinary async Layer-0 document window (7805, standard AXWindow) emits NEW_OWNED_WINDOW ONLY (not modal_window_ids)
	//    - confirmed Layer-0 save-panel / sheet (7802, real cua-driver 0.35.4 id=save-panel in tree_markdown) enters confirmedDialogIDs
	//    - named Layer-3 floating panel (7299) emits NEW_FLOATING_PANEL once (even if also returned by driver), not modal_window_ids
	//    - tiny helper badge (7803) is skipped
	//    - shallow cua-driver modal probes are unobserved so they never overwrite snapshot baselines
	origPanels := modalPanels
	t.Cleanup(func() {
		modalPanels = origPanels
	})
	modalPanels = func(_ context.Context, _ int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 7299, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			var reply map[string]any
			if req.Params.Name == "get_window_state" {
				wid, _ := req.Params.Arguments["window_id"].(float64)
				if wid == 7802 {
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "window_id=7802 pid=30009 snapshot_id=s99\n- [0] AXWindow \"Save\" [id=save-panel actions=[raise]]"}},
						"structuredContent": map[string]any{
							"snapshot_id":   "s99",
							"pid":           30009,
							"window_id":     7802,
							"tree_markdown": "- [0] AXWindow \"Save\" [id=save-panel actions=[raise]]",
							"elements": []map[string]any{
								{"element_index": 0, "depth": 0, "role": "AXWindow", "actions": []string{"raise"}},
							},
						},
					}
				} else {
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "window_id=7805 pid=30009 snapshot_id=s98\n- [0] AXWindow \"SecondDoc.3mf\" [actions=[raise]]"}},
						"structuredContent": map[string]any{
							"snapshot_id":   "s98",
							"pid":           30009,
							"window_id":     7805,
							"tree_markdown": "- [0] AXWindow \"SecondDoc.3mf\" [actions=[raise]]",
							"elements": []map[string]any{
								{"element_index": 0, "depth": 0, "role": "AXWindow", "actions": []string{"raise"}},
							},
						},
					}
				}
			} else {
				reply = map[string]any{
					"content": []any{},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 7753, "pid": 30009, "app_name": "Bambu Studio", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1200, "height": 726}},
							{"window_id": 7802, "pid": 30009, "app_name": "Bambu Studio", "title": "Save", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 700, "height": 692}},
							{"window_id": 7805, "pid": 30009, "app_name": "Bambu Studio", "title": "SecondDoc.3mf", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1200, "height": 726}},
							{"window_id": 7803, "pid": 30009, "app_name": "Bambu Studio", "title": "Window", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 66, "height": 20}},
							{"window_id": 7299, "pid": 30009, "app_name": "Bambu Studio", "title": "Adjust Color", "layer": floatingPanelLayer, "is_on_screen": true, "bounds": map[string]any{"width": 270, "height": 410}},
						},
					},
				}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	var snapGen atomic.Uint64
	snaps := newSnapshotRows(&snapGen)
	client.setObserve(snaps.observe)
	c := &cuaSession{op: &operation{}, client: client, snapshots: snaps}
	c.recordWindowsKnown("list_windows", map[string]any{"pid": 30009.0}, json.RawMessage(`{"structuredContent":{"windows":[{"window_id":7753,"pid":30009,"title":"Main","is_on_screen":true}]}}`))
	c.recordPanelsKnown(30009, nil)
	notes, newModalIDs, probed := c.detectNewOwnedWindows(t.Context(), "darwin", 30009.0, 7753.0, "s", panelProbeResult{})
	if snaps.hasBaseline(30009.0, 7802.0) || snaps.hasBaseline(30009.0, 7805.0) {
		t.Fatal("shallow modal probe must stay unobserved and never create a snapshot baseline")
	}
	joinedNotes := ""
	for _, n := range notes {
		joinedNotes += string(n) + "\n"
	}
	if !strings.Contains(joinedNotes, `NEW_OWNED_WINDOW window_id=7802 title=\"Save\"`) ||
		!strings.Contains(joinedNotes, `NEW_OWNED_WINDOW window_id=7805 title=\"SecondDoc.3mf\"`) ||
		strings.Count(joinedNotes, `NEW_FLOATING_PANEL window_id=7299`) != 1 ||
		strings.Contains(joinedNotes, `NEW_OWNED_WINDOW window_id=7299`) ||
		strings.Contains(joinedNotes, "7803") {
		t.Fatalf("unexpected darwin owned-window notes:\n%s", joinedNotes)
	}
	if len(newModalIDs) != 1 || newModalIDs[0] != 7802 {
		t.Fatalf("expected ONLY AX-confirmed save-panel/sheet (7802) in modal IDs (not ordinary doc 7805 or Layer-3 7299), got %v", newModalIDs)
	}
	if !probed.ok || len(probed.panels) != 1 || probed.panels[0].WindowID != 7299 {
		t.Fatalf("expected probedPanels reused, got %+v", probed)
	}

	// 5. Unfiltered list_windows({}) and failed modalPanels probe must NOT erase panelKnown baseline.
	c.recordWindowsKnown("list_windows", map[string]any{}, json.RawMessage(`{"structuredContent":{"windows":[{"window_id":7753,"pid":30009,"title":"Main","is_on_screen":true},{"window_id":7802,"pid":30009,"title":"Save","is_on_screen":true},{"window_id":7805,"pid":30009,"title":"SecondDoc.3mf","is_on_screen":true}]}}`))
	modalPanels = func(_ context.Context, _ int) ([]modalPanel, error) {
		return nil, errors.New("osascript timed out")
	}
	notesFail, _, probedFail := c.detectNewOwnedWindows(t.Context(), "darwin", 30009.0, 7753.0, "s", panelProbeResult{})
	if probedFail.ok || !probedFail.attempted || len(notesFail) != 0 {
		t.Fatalf("failed panel probe must not emit false panel notes, probed=%+v notes=%s", probedFail, notesFail)
	}
	// Restore working panel lookup: pre-existing Adjust Color (7299) must NOT re-fire as NEW_FLOATING_PANEL!
	modalPanels = func(_ context.Context, _ int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 7299, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	notesAfter, _, _ := c.detectNewOwnedWindows(t.Context(), "darwin", 30009.0, 7753.0, "s", panelProbeResult{})
	if len(notesAfter) != 0 {
		t.Fatalf("pre-existing floating panel 7299 must not re-fire after unfiltered list_windows or failed probe, got %s", notesAfter)
	}
}

func TestMacBringToFrontExactUnverifiedModalPriorityAndListMergeOrder(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS focus, modal, and floating-panel pipeline tests")
	}
	shortenForTest(t, &windowViewDelay, 0)
	shortenForTest(t, &windowQuickViewDelay, 0)

	origPanels := modalPanels
	t.Cleanup(func() {
		modalPanels = origPanels
	})
	modalStateReply := func(wid float64, modal bool) map[string]any {
		tree := `- [0] AXWindow "Probe" [actions=[raise]]`
		if modal {
			tree = `- [0] AXWindow "Save" [id=save-panel actions=[raise]]`
		}
		return map[string]any{
			"content": []map[string]string{{"type": "text", "text": fmt.Sprintf("window_id=%v pid=42 snapshot_id=sm\n%s", wid, tree)}},
			"structuredContent": map[string]any{
				"snapshot_id":   "sm",
				"pid":           42,
				"window_id":     wid,
				"tree_markdown": tree,
				"elements":      []map[string]any{{"element_index": 0, "depth": 0, "role": "AXWindow", "actions": []string{"raise"}}},
			},
		}
	}
	opaque := 1.0

	// Helper building an in-process mock driver on net.Pipe.
	newMockSession := func(t *testing.T, handler func(tool string, args map[string]any) map[string]any) *cuaSession {
		t.Helper()
		clientEnd, driverEnd := net.Pipe()
		client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
		go client.read()
		t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
		go func() {
			dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
			for {
				var req struct {
					ID     uint64 `json:"id"`
					Method string `json:"method"`
					Params struct {
						Name      string         `json:"name"`
						Arguments map[string]any `json:"arguments"`
					} `json:"params"`
				}
				if dec.Decode(&req) != nil {
					return
				}
				reply := handler(req.Params.Name, req.Params.Arguments)
				if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
					return
				}
			}
		}()
		var gen atomic.Uint64
		snaps := newSnapshotRows(&gen)
		snaps.record(windowRead{Snapshot: "s01", PID: 42, Window: 9, Tree: "- [1] AXButton \"Go\""})
		return &cuaSession{
			op:           &operation{},
			client:       client,
			snapshots:    snaps,
			label:        "s",
			desktopCheck: func() error { return nil },
		}
	}

	// 1. bring_to_front_exact_window_unverified MUST NOT recover when:
	//    (a) modalPanels returns an error (fail-closed)
	//    (b) target window is already highest with NO overlay and NO floating panel
	//    (c) a Layer-8 blocking modal is open
	//    And MUST recover when modalPanels succeeds with 0 Layer-8 modals AND a visible Layer-3 floating panel sits above.
	exactUnverifiedHandler := func(tool string, _ map[string]any) map[string]any {
		switch tool {
		case "bring_to_front":
			return map[string]any{
				"isError":           true,
				"content":           []map[string]string{{"type": "text", "text": "bring_to_front_exact_window_unverified"}},
				"structuredContent": map[string]any{"code": "bring_to_front_exact_window_unverified"},
			}
		case "list_windows":
			return map[string]any{
				"content": []map[string]string{{"type": "text", "text": "Listed 1 window."}},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 9, "pid": 42, "app_name": "Preview", "title": "sample.png", "layer": 0, "z_index": 200, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
					},
				},
			}
		default:
			return map[string]any{"content": []any{}}
		}
	}

	// (a) modalPanels fails -> keep original error.
	c1 := newMockSession(t, exactUnverifiedHandler)
	stubFront(t, 42)
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return nil, errors.New("osascript failed")
	}
	res1, err1 := c1.sendInput(t.Context(), "bring_to_front", map[string]any{"pid": 42.0, "window_id": 9.0, "session": "s"}, false, false)
	if err1 != nil || !failed(res1) || !strings.Contains(string(res1), "bring_to_front_exact_window_unverified") {
		t.Fatalf("panel lookup error must preserve bring_to_front error, got err=%v res=%s", err1, res1)
	}

	// (b) modalPanels succeeds empty AND no higher overlay -> keep original error.
	modalPanels = func(context.Context, int) ([]modalPanel, error) { return nil, nil }
	res2, err2 := c1.sendInput(t.Context(), "bring_to_front", map[string]any{"pid": 42.0, "window_id": 9.0, "session": "s"}, false, false)
	if err2 != nil || !failed(res2) || !strings.Contains(string(res2), "bring_to_front_exact_window_unverified") {
		t.Fatalf("unverified focus with no overlay or floating panel must preserve error, got err=%v res=%s", err2, res2)
	}

	// (c) Layer-8 modal blocking -> keep original error.
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 30, Title: "Save", Layer: modalPanelLayer, Width: 500, Height: 400, Alpha: &opaque},
			{WindowID: 35, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	res3, err3 := c1.sendInput(t.Context(), "bring_to_front", map[string]any{"pid": 42.0, "window_id": 9.0, "session": "s"}, false, false)
	if err3 != nil || !failed(res3) || !strings.Contains(string(res3), "bring_to_front_exact_window_unverified") {
		t.Fatalf("layer-8 blocking modal must prevent bring_to_front recovery, got err=%v res=%s", err3, res3)
	}

	// (d) Confirmed 0 Layer-8 modals + visible Layer-3 floating panel -> recover cleanly.
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 35, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	res4, err4 := c1.sendInput(t.Context(), "bring_to_front", map[string]any{"pid": 42.0, "window_id": 9.0, "session": "s"}, false, false)
	if err4 != nil || failed(res4) || !strings.Contains(string(res4), "non-blocking overlay") {
		t.Fatalf("expected recovery under verified Layer-3 floating panel, got err=%v res=%s", err4, res4)
	}

	// 2. Filtered list_windows merges visible floating panel BEFORE off-screen filtering:
	//    minimized Layer-0 document is omitted and recorded in c.offscreen while visible Layer-3 panel is returned.
	c2 := newMockSession(t, exactUnverifiedHandler)
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 35, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	minimizedReply, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 1 window."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 9, "pid": 42, "app_name": "Preview", "title": "sample.png", "layer": 0, "z_index": 200, "is_on_screen": false, "bounds": map[string]any{"width": 1000, "height": 800}},
			},
		},
	})
	listedOut, err := c2.finishInput(t.Context(), "list_windows", map[string]any{"pid": 42.0}, false, false, "", minimizedReply, nil)
	if err != nil {
		t.Fatal(err)
	}
	var listedParsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(listedOut, &listedParsed); err != nil {
		t.Fatal(err)
	}
	if len(listedParsed.Structured.Windows) != 1 || listedParsed.Structured.Windows[0].WindowID != 35 || !c2.isWindowOffscreen(9.0) {
		t.Fatalf("expected minimized doc 9 omitted & recorded offscreen while visible panel 35 kept, got windows=%+v offscreen9=%v raw=%s", listedParsed.Structured.Windows, c2.isWindowOffscreen(9.0), listedOut)
	}

	// 3. Single click finishInput with no_change reuses modalPanels (called ONLY ONCE)
	//    AND orders confirmed Layer-8 modal (30) strictly ahead of confirmed Layer-0 AX modal (20),
	//    while omitting unconfirmed ordinary doc (21) from modal_window_ids.
	var panelCalls atomic.Int32
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		panelCalls.Add(1)
		return []modalPanel{
			{WindowID: 30, Title: "Layer8Modal", Layer: modalPanelLayer, Width: 500, Height: 400, Alpha: &opaque},
		}, nil
	}
	c3 := newMockSession(t, func(tool string, args map[string]any) map[string]any {
		switch tool {
		case "get_window_state":
			if wid, _ := args["window_id"].(float64); wid == 20 || wid == 21 {
				return modalStateReply(wid, wid == 20)
			}
			return map[string]any{
				"content":           []map[string]string{{"type": "text", "text": "window_id=9 pid=42 snapshot_id=s01 since=s01 since_status=no_change"}},
				"structuredContent": map[string]any{"snapshot_id": "s01", "since_status": "no_change"},
			}
		case "list_windows":
			return map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 9, "pid": 42, "app_name": "App", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
						{"window_id": 20, "pid": 42, "app_name": "App", "title": "Confirm Dialog", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 500, "height": 300}},
						{"window_id": 21, "pid": 42, "app_name": "App", "title": "Async Doc 2", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
					},
				},
			}
		default:
			return map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
		}
	})
	// Seed via recordWindowsList (Bundle ID launch_app baseline path).
	c3.recordWindowsList(42, []listedWindow{{WindowID: 9, PID: 42, Title: "Main", Layer: 0, IsOnScreen: true}})
	clickOut, err := c3.finishInput(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 9.0, "session": "s"}, false, true, "", json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), nil)
	if err != nil {
		t.Fatal(err)
	}
	if panelCalls.Load() != 1 {
		t.Fatalf("expected modalPanels called exactly once via reuse, got %d", panelCalls.Load())
	}
	var clickMeta struct {
		Meta struct {
			ModalWindowIDs []uint32 `json:"modal_window_ids"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal(clickOut, &clickMeta); err != nil {
		t.Fatal(err)
	}
	if len(clickMeta.Meta.ModalWindowIDs) != 2 || clickMeta.Meta.ModalWindowIDs[0] != 30 || clickMeta.Meta.ModalWindowIDs[1] != 20 {
		t.Fatalf("expected Layer-8 modal 30 ahead of AX-confirmed Layer-0 modal 20 (and doc 21 excluded), got %v (raw=%s)", clickMeta.Meta.ModalWindowIDs, clickOut)
	}

	// 4. run_actions (clickMany) on macOS probes detectNewOwnedWindows after unchanged trailing read
	//    and reuses modalPanels from the trailing get_window_state call.
	panelCalls.Store(0)
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		panelCalls.Add(1)
		return []modalPanel{
			{WindowID: 35, Title: "Inspector", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	c4b := newMockSession(t, func(tool string, args map[string]any) map[string]any {
		switch tool {
		case "check_permissions":
			return map[string]any{"content": []any{}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
		case "start_session":
			return map[string]any{"content": []any{}}
		case "click":
			return map[string]any{"content": []map[string]string{{"type": "text", "text": "clicked"}}}
		case "get_window_state":
			if wid, _ := args["window_id"].(float64); wid == 88 {
				return modalStateReply(wid, true)
			}
			return map[string]any{
				"content":           []map[string]string{{"type": "text", "text": "window_id=9 pid=42 snapshot_id=s01 since=s01 since_status=no_change"}},
				"structuredContent": map[string]any{"snapshot_id": "s01", "since_status": "no_change"},
			}
		case "list_windows":
			return map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 9, "pid": 42, "app_name": "App", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
						{"window_id": 88, "pid": 42, "app_name": "App", "title": "Send print job", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 700, "height": 692}},
					},
				},
			}
		default:
			return map[string]any{"content": []any{}}
		}
	})
	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	c4b.op = &operation{manager: mgr}
	c4b.permitted = true
	c4b.started = true
	c4b.recordWindowsList(42, []listedWindow{{WindowID: 9, PID: 42, Title: "Main", Layer: 0, IsOnScreen: true}})
	c4b.recordPanelsKnown(42, nil)
	batchOut, err := c4b.runActions(t.Context(), json.RawMessage(`{"actions":[{"tool":"click","pid":42,"window_id":9,"x":10,"y":20}]}`))
	if err != nil {
		t.Fatalf("runActions failed: %v", err)
	}
	if !strings.Contains(string(batchOut), `NEW_OWNED_WINDOW window_id=88`) ||
		!strings.Contains(string(batchOut), `NEW_FLOATING_PANEL window_id=35`) ||
		!strings.Contains(string(batchOut), `"modal_window_ids":[88]`) {
		t.Fatalf("expected runActions to surface new modal 88 and floating panel 35, got %s", batchOut)
	}
	if panelCalls.Load() != 1 {
		t.Fatalf("expected runActions trailing read + probe to call modalPanels once, got %d", panelCalls.Load())
	}

	// 5. run_actions explicit-screenshot path (clickMany({screenshot: true}), NO since: "latest")
	//    detects unchanged full AX tree and probes new owned windows.
	panelCalls.Store(0)
	c5 := newMockSession(t, func(tool string, args map[string]any) map[string]any {
		switch tool {
		case "check_permissions":
			return map[string]any{"content": []any{}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
		case "start_session":
			return map[string]any{"content": []any{}}
		case "click":
			return map[string]any{"content": []map[string]string{{"type": "text", "text": "clicked"}}}
		case "get_window_state":
			if wid, _ := args["window_id"].(float64); wid == 89 {
				return modalStateReply(wid, true)
			}
			// Full read without since_status (as clickMany({screenshot: true}) sends).
			return map[string]any{
				"content": []map[string]any{
					{"type": "text", "text": "window_id=9 pid=42 snapshot_id=s02\n- [1] AXButton \"Print\""},
				},
				"structuredContent": map[string]any{
					"snapshot_id":   "s02",
					"pid":           42,
					"window_id":     9,
					"tree_markdown": "- [1] AXButton \"Print\"",
				},
			}
		case "list_windows":
			return map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 9, "pid": 42, "app_name": "App", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"x": 0, "y": 25, "width": 1000, "height": 800}},
						{"window_id": 89, "pid": 42, "app_name": "App", "title": "Send print job", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"x": 150, "y": 120, "width": 700, "height": 692}},
					},
				},
			}
		default:
			return map[string]any{"content": []any{}}
		}
	})
	c5.op = &operation{manager: mgr}
	c5.permitted = true
	c5.started = true
	c5.snapshots.record(windowRead{Snapshot: "s01", PID: 42, Window: 9, Tree: "- [1] AXButton \"Print\""})
	c5.recordWindowsList(42, []listedWindow{{WindowID: 9, PID: 42, Title: "Main", Layer: 0, IsOnScreen: true}})
	c5.recordPanelsKnown(42, nil)
	shotBatchOut, err := c5.runActions(t.Context(), json.RawMessage(`{"actions":[{"tool":"click","pid":42,"window_id":9,"x":10,"y":20}],"read":{"pid":42,"window_id":9,"include_screenshot":true}}`))
	if err != nil {
		t.Fatalf("runActions explicit screenshot failed: %v", err)
	}
	if !strings.Contains(string(shotBatchOut), `NEW_OWNED_WINDOW window_id=89`) ||
		!strings.Contains(string(shotBatchOut), `"modal_window_ids":[89]`) {
		t.Fatalf("expected explicit-screenshot batch to detect unchanged full read and probe modal 89, got %s", shotBatchOut)
	}

	// 6. run_actions when trailing get_window_state returns isError: true preserves
	//    Layer-8 modal priority ahead of AX-confirmed Layer-0 modal and attaches the Layer-8 note.
	panelCalls.Store(0)
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		panelCalls.Add(1)
		return []modalPanel{
			{WindowID: 30, Title: "Layer8Modal", Layer: modalPanelLayer, Width: 500, Height: 400, Alpha: &opaque},
		}, nil
	}
	c6 := newMockSession(t, func(tool string, args map[string]any) map[string]any {
		switch tool {
		case "check_permissions":
			return map[string]any{"content": []any{}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
		case "start_session":
			return map[string]any{"content": []any{}}
		case "click":
			return map[string]any{"content": []map[string]string{{"type": "text", "text": "clicked"}}}
		case "get_window_state":
			if wid, _ := args["window_id"].(float64); wid == 20 {
				return modalStateReply(wid, true)
			}
			return map[string]any{
				"isError": true,
				"content": []map[string]string{{"type": "text", "text": "window unreadable"}},
			}
		case "list_windows":
			return map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 9, "pid": 42, "app_name": "App", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"x": 0, "y": 25, "width": 1000, "height": 800}},
						{"window_id": 20, "pid": 42, "app_name": "App", "title": "Confirm Dialog", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"x": 200, "y": 150, "width": 500, "height": 300}},
					},
				},
			}
		default:
			return map[string]any{"content": []any{}}
		}
	})
	c6.op = &operation{manager: mgr}
	c6.permitted = true
	c6.started = true
	c6.recordWindowsList(42, []listedWindow{{WindowID: 9, PID: 42, Title: "Main", Layer: 0, IsOnScreen: true}})
	errBatchOut, err := c6.runActions(t.Context(), json.RawMessage(`{"actions":[{"tool":"click","pid":42,"window_id":9,"x":10,"y":20}]}`))
	if err != nil {
		t.Fatalf("runActions with failed trailing read errored: %v", err)
	}
	var errBatchMeta struct {
		Meta struct {
			ModalWindowIDs []uint32 `json:"modal_window_ids"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal(errBatchOut, &errBatchMeta); err != nil {
		t.Fatal(err)
	}
	if len(errBatchMeta.Meta.ModalWindowIDs) != 2 || errBatchMeta.Meta.ModalWindowIDs[0] != 30 || errBatchMeta.Meta.ModalWindowIDs[1] != 20 {
		t.Fatalf("expected Layer-8 modal 30 ahead of Layer-0 modal 20 on failed trailing read, got %v (raw=%s)", errBatchMeta.Meta.ModalWindowIDs, errBatchOut)
	}
	if !strings.Contains(string(errBatchOut), "Layer8Modal") || panelCalls.Load() != 1 {
		t.Fatalf("expected Layer-8 panel note attached with 1 modalPanels call (calls=%d), got %s", panelCalls.Load(), errBatchOut)
	}

	// 7. Failed modalPanels lookup must NOT trigger a second lookup in finishInput or runActions.
	panelCalls.Store(0)
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		panelCalls.Add(1)
		return nil, errors.New("osascript timed out")
	}
	c7 := newMockSession(t, func(tool string, _ map[string]any) map[string]any {
		switch tool {
		case "check_permissions":
			return map[string]any{"content": []any{}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
		case "start_session":
			return map[string]any{"content": []any{}}
		case "click":
			return map[string]any{"content": []map[string]string{{"type": "text", "text": "clicked"}}}
		case "get_window_state":
			return map[string]any{
				"content":           []map[string]string{{"type": "text", "text": "window_id=9 pid=42 snapshot_id=s01 since=s01 since_status=no_change"}},
				"structuredContent": map[string]any{"snapshot_id": "s01", "since_status": "no_change"},
			}
		case "list_windows":
			return map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 9, "pid": 42, "app_name": "App", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
					},
				},
			}
		default:
			return map[string]any{"content": []any{}}
		}
	})
	c7.op = &operation{manager: mgr}
	c7.permitted = true
	c7.started = true
	c7.recordWindowsList(42, []listedWindow{{WindowID: 9, PID: 42, Title: "Main", Layer: 0, IsOnScreen: true}})
	listRaw7, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 1 visible window(s)."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 9, "pid": 42, "app_name": "App", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
			},
		},
	})
	if _, err := c7.finishInput(t.Context(), "list_windows", map[string]any{"pid": 42.0}, false, false, "", listRaw7, nil); err != nil {
		t.Fatal(err)
	}
	if panelCalls.Load() != 1 {
		t.Fatalf("failed list_windows panel lookup must not retry in finishInput; got %d calls", panelCalls.Load())
	}
	panelCalls.Store(0)
	if _, err := c7.finishInput(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 9.0, "session": "s"}, false, true, "", json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), nil); err != nil {
		t.Fatal(err)
	}
	if panelCalls.Load() != 1 {
		t.Fatalf("failed click probe panel lookup must not retry in finishInput; got %d calls", panelCalls.Load())
	}
	panelCalls.Store(0)
	if _, err := c7.runActions(t.Context(), json.RawMessage(`{"actions":[{"tool":"click","pid":42,"window_id":9,"x":10,"y":20}]}`)); err != nil {
		t.Fatal(err)
	}
	if panelCalls.Load() != 1 {
		t.Fatalf("failed runActions trailing-read panel lookup must not retry in detectNewOwnedWindows; got %d calls", panelCalls.Load())
	}

	// 8. Minimized pre-existing document is recorded in winKnown BEFORE filterMacListWindows omits it,
	//    so un-minimizing it later does not false-positive as NEW_OWNED_WINDOW.
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 13, Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	c8 := newMockSession(t, func(tool string, _ map[string]any) map[string]any {
		return map[string]any{
			"content": []any{},
			"structuredContent": map[string]any{
				"windows": []map[string]any{
					{"window_id": 10, "pid": 50, "app_name": "Preview", "title": "first.png", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
					{"window_id": 11, "pid": 50, "app_name": "Preview", "title": "minimized.png", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
				},
			},
		}
	})
	preFilterList, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 3 windows."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 10, "pid": 50, "app_name": "Preview", "title": "first.png", "layer": 0, "z_index": 200, "is_on_screen": true, "bounds": map[string]any{"width": 1000, "height": 800}},
				{"window_id": 11, "pid": 50, "app_name": "Preview", "title": "minimized.png", "layer": 0, "z_index": 100, "is_on_screen": false, "bounds": map[string]any{"width": 1000, "height": 800}},
				{"window_id": 12, "pid": 50, "app_name": "cua-driver", "title": "Helper", "layer": 0, "z_index": 50, "is_on_screen": true, "bounds": map[string]any{"width": 200, "height": 200}},
			},
		},
	})
	filteredOut8, err := c8.finishInput(t.Context(), "list_windows", map[string]any{"app": "Preview"}, false, false, "", preFilterList, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(filteredOut8), "minimized.png") || strings.Contains(string(filteredOut8), "cua-driver") {
		t.Fatalf("filtered list_windows must omit minimized doc and helper window, got %s", filteredOut8)
	}
	if !c8.winKnown[50][10] || !c8.winKnown[50][11] || c8.winKnown[50][12] || c8.winKnown[50][13] {
		t.Fatalf("expected winKnown[50] to keep visible (10) and minimized (11) docs while excluding helper (12) and layer-3 panel (13), got %+v", c8.winKnown[50])
	}
	restoredNotes, _, _ := c8.detectNewOwnedWindows(t.Context(), "darwin", 50.0, 10.0, "s", panelProbeResult{})
	if len(restoredNotes) != 0 {
		t.Fatalf("un-minimizing pre-existing document 11 must not emit NEW_OWNED_WINDOW, got %s", restoredNotes)
	}
}

func TestMacModalWindowStateDetectionFailClosed(t *testing.T) {
	// 1. Match only fields bundled cua-driver 0.35.4 emits (AXSheet at depth<=1 in
	//    elements/tree_markdown, or id=open-panel/save-panel on AXWindow in tree_markdown).
	for name, tc := range map[string]struct {
		raw  string
		want bool
	}{
		"ax_sheet_child":       {`{"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXWindow"},{"element_index":1,"depth":1,"parent_index":0,"role":"AXSheet"}]}}`, true},
		"ax_sheet_after_menu":  {`{"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXMenuBar"},{"element_index":1,"depth":0,"role":"AXWindow"},{"element_index":2,"depth":1,"parent_index":1,"role":"AXSheet"}]}}`, true},
		"ordinary_doc":         {`{"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXWindow","actions":["raise"]}],"tree_markdown":"- [0] AXWindow \"Main\" [actions=[raise]]"}}`, false},
		"deep_sheet_ignored":   {`{"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXWindow"},{"element_index":5,"depth":2,"parent_index":2,"role":"AXSheet"}]}}`, false},
		"degraded_fails":       {`{"structuredContent":{"degraded_reason":"ax_window_unresolved","elements":[{"element_index":0,"depth":0,"role":"AXSheet"}]}}`, false},
		"is_error_fails":       {`{"isError":true,"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXSheet"}]}}`, false},
		"tree_sheet":           {`{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Main\"\n  - [1] AXSheet [id=_NS:25]"}}`, true},
		"tree_open_panel":      {`{"content":[{"type":"text","text":"window_id=9 pid=42 snapshot_id=s1\n- [0] AXWindow \"Open\" [id=open-panel actions=[raise]]"}]}`, true},
		"both_save_panel_0354": {`{"structuredContent":{"elements":[{"element_index":0,"depth":0,"role":"AXWindow","actions":["raise"]}],"tree_markdown":"- [0] AXWindow \"Save\" [id=save-panel actions=[raise]]"}}`, true},
		"tree_body_quote":      {`{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Notes\"\n  - [1] AXStaticText = \"AXSheet [id=save-panel]\""}}`, false},
		"tree_desc_spoof":      {`{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Notes\" (draft [id=open-panel ]) [actions=[raise]]"}}`, false},
		"tree_depth2_sheet":    {`{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Notes\"\n    - [5] AXSheet"}}`, false},
		"tree_nested_deep":     {`{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Notes\"\n      - [5] AXSheet"}}`, false},
	} {
		if got := isMacModalWindowState(json.RawMessage(tc.raw)); got != tc.want {
			t.Errorf("isMacModalWindowState(%s) = %v, want %v", name, got, tc.want)
		}
	}

	// 2. probeMacLayer0Modal must skip already-observed windows so it never
	//    invalidates live driver snapshots held by the Agent.
	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{Snapshot: "s05", PID: 42, Window: 88, Tree: "- [0] AXWindow \"Observed\""})
	c := &cuaSession{
		client:    &mcpClient{done: make(chan struct{})},
		snapshots: snaps,
	}
	if c.probeMacLayer0Modal(t.Context(), 42, 88, "s") {
		t.Fatal("probeMacLayer0Modal must return false without RPC when window already has a live snapshot baseline")
	}

	// 3. When a previously observed dialog closes (orderOut:/reused CGWindowID)
	//    and disappears from winKnown, its snapshot baseline is pruned so a
	//    subsequent reopen is probed again.
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	var dialogOpen atomic.Bool
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			var reply map[string]any
			if req.Params.Name == "get_window_state" {
				reply = map[string]any{
					"content": []map[string]string{{"type": "text", "text": "window_id=88 pid=42 snapshot_id=s88\n- [0] AXWindow \"Save\" [id=save-panel actions=[raise]]"}},
					"structuredContent": map[string]any{
						"snapshot_id":   "s88",
						"pid":           42,
						"window_id":     88,
						"tree_markdown": "- [0] AXWindow \"Save\" [id=save-panel actions=[raise]]",
						"elements":      []map[string]any{{"element_index": 0, "depth": 0, "role": "AXWindow", "actions": []string{"raise"}}},
					},
				}
			} else {
				wins := []map[string]any{
					{"window_id": 7, "pid": 42, "app_name": "TextEdit", "title": "Main", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 600}},
				}
				if dialogOpen.Load() {
					wins = append(wins, map[string]any{
						"window_id": 88, "pid": 42, "app_name": "TextEdit", "title": "Save", "layer": 0, "is_on_screen": true, "bounds": map[string]any{"width": 520, "height": 340},
					})
				}
				reply = map[string]any{"content": []any{}, "structuredContent": map[string]any{"windows": wins}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	c.client = client
	c.recordWindowsList(42, []listedWindow{
		{WindowID: 7, PID: 42, Title: "Main", IsOnScreen: true},
		{WindowID: 88, PID: 42, Title: "Save", IsOnScreen: true},
	})
	// Dialog 88 closes after an action inside dialog 88 itself (currentWindow == 88)
	// and disappears from list_windows -> baseline must be pruned, and targeting a
	// layer-3 floating panel (7299) must not inject it into winKnown[42].
	dialogOpen.Store(false)
	c.detectNewOwnedWindows(t.Context(), "darwin", 42.0, 88.0, "s", panelProbeResult{attempted: true, ok: true})
	if snaps.hasBaseline(42.0, 88.0) {
		t.Fatal("expected snapshot baseline for closed dialog 88 to be pruned")
	}
	c.detectNewOwnedWindows(t.Context(), "darwin", 42.0, 7299.0, "s", panelProbeResult{attempted: true, ok: true})
	if c.winKnown[42][7299] {
		t.Fatalf("targeting floating panel 7299 must not inject it into winKnown[42]: %+v", c.winKnown[42])
	}
	// Dialog 88 reopens with the same CGWindowID -> probe must run and confirm save-panel.
	dialogOpen.Store(true)
	_, reopenedIDs, _ := c.detectNewOwnedWindows(t.Context(), "darwin", 42.0, 7.0, "s", panelProbeResult{attempted: true, ok: true})
	if len(reopenedIDs) != 1 || reopenedIDs[0] != 88 {
		t.Fatalf("expected reopened reused-CGWindowID save-panel 88 to be confirmed, got %v", reopenedIDs)
	}
}

func TestBatchReadExplicitScreenshotUnchangedDetectionCrossPlatform(t *testing.T) {
	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{Snapshot: "s01", PID: 42, Window: 7, Tree: "- [1] Button \"Print\"\n- [2] Button \"Cancel\""})
	// A subsequent no_change read must preserve remembered rows in snapshotRows.
	snaps.record(windowRead{Snapshot: "s02", PID: 42, Window: 7, Since: "s01", Status: "no_change"})
	c := &cuaSession{op: &operation{}, snapshots: snaps}
	c.recordWindowsList(42, []listedWindow{{WindowID: 7, PID: 42, Title: "Main", IsOnScreen: true}})

	prevRows := c.currentWindowRows(42.0, 7.0)
	if len(prevRows) != 2 {
		t.Fatalf("expected 2 preserved rows after no_change snapshot, got %+v", prevRows)
	}

	// Explicit full read without since_status (clickMany({screenshot: true}) on Windows or macOS)
	// with identical AX rows sets wasUnchanged=true and enables owned-window probing.
	unchangedProbe := &batchReadProbe{prevRows: prevRows}
	unchangedReply, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s03\n- [1] Button \"Print\"\n- [2] Button \"Cancel\""}},
		"structuredContent": map[string]any{
			"snapshot_id":   "s03",
			"tree_markdown": "- [1] Button \"Print\"\n- [2] Button \"Cancel\"",
		},
	})
	unchangedProbe.observe(unchangedReply, nil)
	if !unchangedProbe.wasUnchanged {
		t.Fatal("explicit full read with identical AX rows must set wasUnchanged=true")
	}
	for _, platform := range []string{"windows", "darwin"} {
		if !c.shouldProbeOwnedWindows(platform, "run_actions", 42.0, unchangedProbe.readUnavailable, unchangedProbe.wasReindexed, unchangedProbe.wasUnchanged) {
			t.Fatalf("shouldProbeOwnedWindows(%s) must be true on unchanged explicit screenshot batch read", platform)
		}
	}

	// Explicit full read with changed AX rows sets wasUnchanged=false and skips probing.
	changedProbe := &batchReadProbe{prevRows: prevRows}
	changedReply, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s04\n- [1] Button \"Printing...\"\n- [2] Button \"Cancel\""}},
		"structuredContent": map[string]any{
			"snapshot_id":   "s04",
			"tree_markdown": "- [1] Button \"Printing...\"\n- [2] Button \"Cancel\"",
		},
	})
	changedProbe.observe(changedReply, nil)
	if changedProbe.wasUnchanged {
		t.Fatal("explicit full read with changed AX rows must leave wasUnchanged=false")
	}
	for _, platform := range []string{"windows", "darwin"} {
		if c.shouldProbeOwnedWindows(platform, "run_actions", 42.0, changedProbe.readUnavailable, changedProbe.wasReindexed, changedProbe.wasUnchanged) {
			t.Fatalf("shouldProbeOwnedWindows(%s) must be false when explicit screenshot batch read changed", platform)
		}
	}
}

func TestMacMenuBarItemClickAutoFallbackAndFocusGate(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS menu bar click fallback is darwin-only")
	}
	windowViewDelay = 0
	t.Cleanup(func() { windowViewDelay = 100 * time.Millisecond })

	// 1. needsFocus returns true for AXMenuBarItem click tokens (including
	//    remapped older-snapshot tokens via c.snapshots.rowByToken) and false
	//    for ordinary AXButton clicks.
	selfPID := os.Getpid()
	c := &cuaSession{
		op: &operation{
			manager: &Manager{},
		},
		snapshots: newSnapshotRows(new(atomic.Uint64)),
	}
	snap1Text := fmt.Sprintf("window_id=7 pid=%d snapshot_id=s01\n- [1] AXButton \"Save\"\n- [10] AXMenuBarItem \"Format\"", selfPID)
	snap2Text := fmt.Sprintf("window_id=7 pid=%d snapshot_id=s02\n- [1] AXButton \"Save\"\n- [10] AXMenuBarItem \"Format\"", selfPID)
	c.op.reads.observe(json.RawMessage(fmt.Sprintf(`{"content":[{"type":"text","text":%q}],"structuredContent":{"snapshot_id":"s01"}}`, snap1Text)))
	c.snapshots.record(windowRead{PID: float64(selfPID), Window: 7, Snapshot: "s01", Tree: snap1Text})
	if !c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":7,"element_token":"s01:10"}`, selfPID))) {
		t.Fatal("expected AXMenuBarItem click to require focusGate")
	}
	if c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":7,"element_token":"s01:1"}`, selfPID))) {
		t.Fatal("expected ordinary AXButton background click to stay off focusGate")
	}
	// Overwrite op.reads with s02; remappable older token s01:10 must STILL
	// resolve as a menu-bar token via c.snapshots.rowByToken for needsFocus
	// and isMenuBarToken.
	c.op.reads.observe(json.RawMessage(fmt.Sprintf(`{"content":[{"type":"text","text":%q}],"structuredContent":{"snapshot_id":"s02"}}`, snap2Text)))
	c.snapshots.record(windowRead{PID: float64(selfPID), Window: 7, Snapshot: "s02", Tree: snap2Text})
	if !c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":7,"element_token":"s01:10"}`, selfPID))) {
		t.Fatal("expected remappable older AXMenuBarItem token s01:10 to require focusGate")
	}
	if !c.isMenuBarToken("s01:10") {
		t.Fatal("expected isMenuBarToken to fall back to snapshots.rowByToken for remapped s01:10")
	}
	// Re-observe pid 42 for the sendInput fixture assertions below.
	c.op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=7 pid=42 snapshot_id=s01\n- [1] AXButton \"Save\"\n- [10] AXMenuBarItem \"Format\""}],"structuredContent":{"snapshot_id":"s01"}}`))

	// 2. Background click on AXMenuBarItem refused with element_outside_target_window
	//    auto-retries in foreground mode via focusApp; ordinary AXButton refusal does not.
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	var clickModes []string
	var mu sync.Mutex
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			var reply any
			switch req.Params.Name {
			case "list_windows":
				reply = map[string]any{
					"content": []any{},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 7, "pid": 42, "app_name": "TextEdit", "title": "Doc", "layer": 0, "is_on_screen": true, "z_index": 10},
						},
					},
				}
			case "click":
				mode, _ := req.Params.Arguments["delivery_mode"].(string)
				mu.Lock()
				clickModes = append(clickModes, mode)
				mu.Unlock()
				if mode != "foreground" {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "Background input refused (element_outside_target_window)"}},
						"structuredContent": map[string]any{"code": "element_outside_target_window", "effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked menu bar item in foreground"}}}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	c.client = client
	c.label = "s"
	stubFront(t, 42)
	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)

	// Without focusHeld on ctx, sendInput must refuse to upgrade to foreground.
	resNoFocus, errNoFocus := c.sendInput(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:10", "session": "s"}, false, false)
	if errNoFocus != nil || !failed(resNoFocus) {
		t.Fatalf("expected AXMenuBarItem click without focusHeld to stay refused, res=%s err=%v", resNoFocus, errNoFocus)
	}
	mu.Lock()
	gotModesNoFocus := append([]string(nil), clickModes...)
	clickModes = nil
	mu.Unlock()
	if len(gotModesNoFocus) != 1 || gotModesNoFocus[0] != "" {
		t.Fatalf("must not upgrade to foreground without focusHeld, got %v", gotModesNoFocus)
	}

	// With focusHeld, AXMenuBarItem auto-retries in foreground via focusApp.
	res, err := c.sendInput(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:10", "session": "s"}, false, false)
	if err != nil || failed(res) || !strings.Contains(string(res), "Clicked menu bar item in foreground") {
		t.Fatalf("expected AXMenuBarItem foreground fallback to succeed, res=%s err=%v", res, err)
	}
	mu.Lock()
	gotModes := append([]string(nil), clickModes...)
	clickModes = nil
	mu.Unlock()
	if len(gotModes) != 2 || gotModes[0] != "" || gotModes[1] != "foreground" {
		t.Fatalf("expected [background, foreground] click sequence for AXMenuBarItem, got %v", gotModes)
	}

	// agentChrome=true must NEVER upgrade to foreground.
	resChrome, errChrome := c.sendInput(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:10", "session": "s"}, false, true)
	if errChrome != nil || !failed(resChrome) {
		t.Fatalf("expected agentChrome click refusal to remain failed, res=%s err=%v", resChrome, errChrome)
	}
	mu.Lock()
	gotModesChrome := append([]string(nil), clickModes...)
	clickModes = nil
	mu.Unlock()
	if len(gotModesChrome) != 1 || gotModesChrome[0] != "" {
		t.Fatalf("agentChrome must not retry in foreground, got %v", gotModesChrome)
	}

	// User takeover (frontmost changed away from last leased app) must block
	// foreground fallback via focusApp -> COMPUTER_USER_TOOK_OVER.
	c.focus = map[int]focusRecord{42: {window: 7}}
	c.leased = 42
	stubFront(t, 999)
	_, errTakeover := c.sendInput(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:10", "session": "s"}, false, false)
	if errTakeover == nil || !errors.Is(errTakeover, errNotSent) || !strings.Contains(errTakeover.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER on foreground fallback, got %v", errTakeover)
	}
	mu.Lock()
	clickModes = nil
	mu.Unlock()
	stubFront(t, 42)
	c.leased = 0

	// Ordinary AXButton with element_outside_target_window must NOT auto-upgrade to foreground.
	res2, err2 := c.sendInput(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:1", "session": "s"}, false, false)
	if err2 != nil || !failed(res2) {
		t.Fatalf("expected ordinary AXButton refusal to remain failed, res=%s err=%v", res2, err2)
	}
	mu.Lock()
	gotModes2 := append([]string(nil), clickModes...)
	mu.Unlock()
	if len(gotModes2) != 1 || gotModes2[0] != "" {
		t.Fatalf("ordinary AXButton must not retry in foreground, got %v", gotModes2)
	}

	// Structured non-refused outcomes must not match legacy prose fallback.
	unverifiable := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Background input refused (element_outside_target_window)"}],"structuredContent":{"code":"other_code","effect":"unverifiable"}}`)
	if isMenuBarOutsideWindowError(unverifiable) {
		t.Fatal("isMenuBarOutsideWindowError must not fall back to prose when structured code/effect is populated")
	}

	// 3. run_actions containing an AXMenuBarItem click must NOT be treated as a
	//    background-only focus-managed batch, so deferred restoreFocusIfStolen
	//    never switches focus back to the previous app and dismisses the opened menu.
	origActivate := activateAppPID
	t.Cleanup(func() { activateAppPID = origActivate })
	var restored []int
	activateAppPID = func(_ context.Context, pid int) { restored = append(restored, pid) }
	journal, err := openJournal(filepath.Join(t.TempDir(), "menu-bar-batch-journal"))
	if err != nil {
		t.Fatal(err)
	}
	c.op.manager.journal = journal
	c.started = true
	c.desktopCheck = func() error { return nil }
	c.permitted = true
	c.snapshots.record(windowRead{PID: 42, Window: 7, Snapshot: "s01", Tree: "- [1] AXButton \"Save\"\n- [10] AXMenuBarItem \"Format\""})
	stubFront(t, 100, 42, 42)
	batchRes, batchErr := c.call(t.Context(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":42,"window_id":7,"element_token":"s01:10"}]}`))
	if batchErr != nil || failed(batchRes) {
		t.Fatalf("expected run_actions AXMenuBarItem click to succeed, res=%s err=%v", batchRes, batchErr)
	}
	if len(restored) != 0 {
		t.Fatalf("run_actions with AXMenuBarItem click must not restore focus away from target app, restored=%v", restored)
	}
}
