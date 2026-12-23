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
	"maps"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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
	filtered, vis := filterMacListWindows(raw, map[string]any{})
	if !vis.offscreen[2966] || vis.offscreen[2964] {
		t.Fatalf("unexpected offscreen map: %+v", vis.offscreen)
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
	normalized, scale, sawImage := normalizeWindowScreenshot(raw)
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
	c.scalePointerArgs("click", args)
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

func testCancelledReadDrain(t *testing.T, manager *Manager, cause error) {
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
	c2 := &cuaSession{
		op:           &operation{manager: manager},
		client:       client,
		started:      true,
		permitted:    true,
		label:        "cancel-read",
		desktopCheck: func() error { return nil },
	}
	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	done := make(chan error, 1)
	go func() {
		_, err := c2.call(ctx, "get_window_state", json.RawMessage(`{"pid":42,"window_id":7}`))
		done <- err
	}()
	select {
	case <-startedRead:
	case <-time.After(5 * time.Second):
		t.Fatal("get_window_state did not reach driver")
	}
	cancel(cause)
	if err := <-done; !errors.Is(err, cause) {
		t.Fatalf("get_window_state error = %v, want cause %v", err, cause)
	}
	if manager.journal.blocked() {
		t.Error("cancelled read-only get_window_state must not block the action journal")
	}
	// The driver is still busy, so cleanup must use the read-only close fallback.
	if err := c2.drain(); err != nil {
		t.Errorf("drain after cancelled read-only get_window_state failed: %v", err)
	}
	close(releaseRead)

	reopened, err := openJournal(manager.journal.path)
	if err != nil {
		t.Fatal(err)
	}
	next, err := reopened.beginRead(t.Context(), actionIdentity{OperationID: "next"})
	if err != nil {
		t.Fatalf("next read after reopening the journal: %v", err)
	}
	if err := next.finish(true); err != nil {
		t.Fatal(err)
	}
}

func TestCancelledReadDrainFallbackAndMutatedSessionStrictness(t *testing.T) {
	origCleanupTimeout := cleanupTimeout
	cleanupTimeout = 150 * time.Millisecond
	t.Cleanup(func() { cleanupTimeout = origCleanupTimeout })

	journal, err := openJournal(filepath.Join(t.TempDir(), "journal"))
	if err != nil {
		t.Fatal(err)
	}
	manager := &Manager{options: Options{StateDirectory: t.TempDir()}, journal: journal}
	t.Run("ordinary_cancel", func(t *testing.T) { testCancelledReadDrain(t, manager, context.Canceled) })
	t.Run("user_stop", func(t *testing.T) { testCancelledReadDrain(t, manager, native.ErrUserStop) })

	// A mutated session (even with unknown == nil) MUST NOT swallow end_session failure.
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

	// Even on a read-only session, if client.close() fails, drain() must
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
	sc.scalePointerArgs("drag", dragArgs)
	if dragArgs["from_x"] != float64(200) || dragArgs["from_y"] != float64(300) || dragArgs["to_x"] != float64(800) || dragArgs["to_y"] != float64(500) {
		t.Fatalf("drag coordinates did not scale: %+v", dragArgs)
	}

	moveArgs := map[string]any{
		"target": map[string]any{"kind": "window", "pid": float64(500), "window_id": float64(10)},
		"x":      float64(120),
		"y":      float64(80),
	}
	sc.scalePointerArgs("move_cursor", moveArgs)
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
	normalized, scale, sawImage := normalizeWindowScreenshot(raw)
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

func TestMacInvokeMenuCatalogFocusGateAndBackgroundRetry(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS invoke_menu is darwin-only")
	}
	windowViewDelay = 0
	t.Cleanup(func() { windowViewDelay = 100 * time.Millisecond })

	// 1. invoke_menu is registered across macOS tool sets and requires focusGate.
	if !cuaTools["invoke_menu"] || !inputTools["invoke_menu"] || !textResultTools["invoke_menu"] {
		t.Fatalf("invoke_menu missing from tool maps: cua=%v input=%v text=%v", cuaTools["invoke_menu"], inputTools["invoke_menu"], textResultTools["invoke_menu"])
	}
	if _, ok := macCompactTools["invoke_menu"]; !ok {
		t.Fatal("invoke_menu missing from macCompactTools")
	}
	c := &cuaSession{
		op:        &operation{manager: &Manager{}},
		snapshots: newSnapshotRows(new(atomic.Uint64)),
		named:     map[int]float64{42: 7},
	}
	if !c.needsFocus(t.Context(), "invoke_menu", json.RawMessage(`{"pid":42,"path":["Edit","Find"]}`)) {
		t.Fatal("invoke_menu must require focusGate")
	}

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	var mu sync.Mutex
	var mode string
	var invokeCalls []map[string]any
	var broughtToFront int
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
							{"window_id": 8, "pid": 42, "app_name": "TextEdit", "title": "Other", "layer": 0, "is_on_screen": true, "z_index": 5},
						},
					},
				}
			case "bring_to_front":
				mu.Lock()
				broughtToFront++
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "fronted"}}}
			case "invoke_menu":
				mu.Lock()
				curMode := mode
				invokeCalls = append(invokeCalls, req.Params.Arguments)
				n := len(invokeCalls)
				mu.Unlock()
				switch curMode {
				case "bg_then_ok":
					if n == 1 {
						reply = map[string]any{
							"isError":           true,
							"content":           []map[string]string{{"type": "text", "text": "invoke_menu: disabled. invoke_menu does not activate a background app: macOS keeps this menu item unavailable while the app is behind the user's window."}},
							"structuredContent": map[string]any{"code": "background_unavailable", "effect": "refused"},
						}
					} else {
						reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Invoked Edit > Find"}}}
					}
				case "nested_bg_then_ok":
					// Primary cua-driver outputSchema branch: nested structuredContent.error.code without prose substring.
					if n == 1 {
						reply = map[string]any{
							"isError": true,
							"content": []map[string]string{{"type": "text", "text": "Menu item disabled in background"}},
							"structuredContent": map[string]any{
								"effect": "refused",
								"error":  map[string]any{"code": "background_unavailable", "hint": "activate app"},
							},
						}
					} else {
						reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Invoked Edit > Find"}}}
					}
				case "unverifiable":
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "invoke_menu does not activate a background app"}},
						"structuredContent": map[string]any{"code": "background_unavailable", "effect": "unverifiable"},
					}
				default:
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
				}
			case "get_window_state":
				reply = map[string]any{
					"content":           []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s02 since=s01 since_status=no_change"}},
					"structuredContent": map[string]any{"snapshot_id": "s02", "since": "s01", "since_status": "no_change"},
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
	c.started = true
	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)

	// 2. Without focusHeld, background refusal is NOT retried.
	mu.Lock()
	mode = "bg_then_ok"
	invokeCalls = nil
	broughtToFront = 0
	mu.Unlock()
	stubFront(t, 100, 42)
	resNoFocus, errNoFocus := c.sendInput(t.Context(), "invoke_menu", map[string]any{"pid": 42.0, "path": []any{"Edit", "Find"}, "session": "s"}, false, false)
	if errNoFocus != nil || !failed(resNoFocus) {
		t.Fatalf("expected invoke_menu without focusHeld to stay refused, res=%s err=%v", resNoFocus, errNoFocus)
	}
	mu.Lock()
	gotCount := len(invokeCalls)
	gotWid := invokeCalls[0]["window_id"]
	mu.Unlock()
	if gotCount != 1 || gotWid != 7.0 {
		t.Fatalf("expected 1 invoke_menu call with auto-filled window_id=7, got count=%d wid=%v", gotCount, gotWid)
	}

	// 3. With focusHeld && !agentChrome, disabled-in-background refusal activates app via focusApp and succeeds on retry.
	mu.Lock()
	invokeCalls = nil
	broughtToFront = 0
	mu.Unlock()
	stubFront(t, 100, 42)
	resOK, activated, _, errOK := c.sendInputDetailed(focusedCtx, "invoke_menu", map[string]any{"pid": 42.0, "path": []any{"Edit", "Find"}, "session": "s"}, false, false)
	if errOK != nil || failed(resOK) || !activated || !resultTextContains(resOK, "Invoked Edit > Find") {
		t.Fatalf("expected invoke_menu foreground retry to succeed, activated=%v res=%s err=%v", activated, resOK, errOK)
	}
	mu.Lock()
	gotCount, gotFront := len(invokeCalls), broughtToFront
	mu.Unlock()
	if gotCount != 2 || gotFront != 1 {
		t.Fatalf("expected 2 invoke_menu calls and 1 bring_to_front, got calls=%d front=%d", gotCount, gotFront)
	}

	// 3b. Primary cua-driver nested structuredContent.error.code="background_unavailable" (without prose) also retries in foreground.
	c.leased = 0
	mu.Lock()
	mode = "nested_bg_then_ok"
	invokeCalls = nil
	broughtToFront = 0
	mu.Unlock()
	stubFront(t, 100, 42)
	resNested, activatedNested, _, errNested := c.sendInputDetailed(focusedCtx, "invoke_menu", map[string]any{"pid": 42.0, "path": []any{"Edit", "Find"}, "session": "s"}, false, false)
	if errNested != nil || failed(resNested) || !activatedNested || !resultTextContains(resNested, "Invoked Edit > Find") {
		t.Fatalf("expected nested error.code background_unavailable retry to succeed, activated=%v res=%s err=%v", activatedNested, resNested, errNested)
	}
	mu.Lock()
	nestedCount, nestedFront := len(invokeCalls), broughtToFront
	mode = "bg_then_ok"
	mu.Unlock()
	if nestedCount != 2 || nestedFront != 1 {
		t.Fatalf("expected 2 invoke_menu calls and 1 bring_to_front for nested error.code, got calls=%d front=%d", nestedCount, nestedFront)
	}
	// Verify string-valued structuredContent.error does not break cuaResult unmarshaling.
	if isInvokeMenuBackgroundRefusal(json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"other"}],"structuredContent":{"effect":"refused","error":"plain string"}}`)) {
		t.Fatal("unrelated string error should not match isInvokeMenuBackgroundRefusal")
	}

	// 4. agentChrome=true never retries in foreground.
	mu.Lock()
	invokeCalls = nil
	broughtToFront = 0
	mu.Unlock()
	resChrome, errChrome := c.sendInput(focusedCtx, "invoke_menu", map[string]any{"pid": 42.0, "window_id": 7.0, "path": []any{"Edit", "Find"}, "session": "s"}, false, true)
	if errChrome != nil || !failed(resChrome) {
		t.Fatalf("expected agentChrome invoke_menu refusal to stay failed, res=%s err=%v", resChrome, errChrome)
	}
	mu.Lock()
	if len(invokeCalls) != 1 || broughtToFront != 0 {
		t.Fatalf("agentChrome invoke_menu must not retry in foreground: calls=%d front=%d", len(invokeCalls), broughtToFront)
	}
	mu.Unlock()

	// 5. COMPUTER_USER_TOOK_OVER blocks foreground retry.
	mu.Lock()
	invokeCalls = nil
	broughtToFront = 0
	mu.Unlock()
	c.leased = 42
	stubFront(t, 999)
	_, errTakeover := c.sendInput(focusedCtx, "invoke_menu", map[string]any{"pid": 42.0, "window_id": 7.0, "path": []any{"Edit", "Find"}, "session": "s"}, false, false)
	if errTakeover == nil || !errors.Is(errTakeover, errNotSent) || !strings.Contains(errTakeover.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER on invoke_menu retry, got %v", errTakeover)
	}
	c.leased = 0

	// 6. Unverifiable effect must NEVER retry.
	mu.Lock()
	mode = "unverifiable"
	invokeCalls = nil
	broughtToFront = 0
	mu.Unlock()
	stubFront(t, 100, 42)
	resUnv, errUnv := c.sendInput(focusedCtx, "invoke_menu", map[string]any{"pid": 42.0, "window_id": 7.0, "path": []any{"Edit", "Find"}, "session": "s"}, false, false)
	if errUnv != nil || !failed(resUnv) {
		t.Fatalf("expected unverifiable invoke_menu to stay failed, res=%s err=%v", resUnv, errUnv)
	}
	mu.Lock()
	if len(invokeCalls) != 1 || broughtToFront != 0 {
		t.Fatalf("unverifiable invoke_menu must not retry: calls=%d front=%d", len(invokeCalls), broughtToFront)
	}
	mu.Unlock()

	// 7. AXMenuBarItem click with no_change readback emits invoke_menu hint instead of "opened a menu bar menu",
	//    and background AXCheckBox no_change click emits the floating-panel guidance.
	c.snapshots.record(windowRead{Snapshot: "s01", PID: 42, Window: 7, Tree: "- [9] AXMenuBarItem \"Edit\"\n- [18] AXCheckBox \"Adjust Color\""})
	menuNoChange, _, _ := c.withWindowState(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"Performed AXPress on [9] AXMenuBarItem \"Edit\"."}]}`), "")
	if !strings.Contains(string(menuNoChange), "The menu did not stay open") || strings.Contains(string(menuNoChange), "This click opened a menu bar menu") {
		t.Fatalf("expected no_change AXMenuBarItem hint, got %s", menuNoChange)
	}
	toggleNoChange, _, _ := c.withWindowState(t.Context(), "click", map[string]any{"pid": 42.0, "window_id": 7.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"Performed AXPress on [18] AXCheckBox \"Adjust Color\"."}]}`), "")
	if !strings.Contains(string(toggleNoChange), "floating utility panel") {
		t.Fatalf("expected background AXCheckBox no_change floating-panel hint, got %s", toggleNoChange)
	}

	// 8. Everyday user Chrome refuses invoke_menu before dispatch (same guard as hotkey/press_key).
	origEveryday := everydayChromePID
	t.Cleanup(func() { everydayChromePID = origEveryday })
	everydayChromePID = func(context.Context) (int, string, error) { return 8888, "/Applications/Google Chrome.app", nil }
	_, errUserChrome := c.call(focusedCtx, "invoke_menu", json.RawMessage(`{"pid":8888,"window_id":7,"path":["File","Close Window"]}`))
	if errUserChrome == nil || !errors.Is(errUserChrome, errNotSent) || !strings.Contains(errUserChrome.Error(), "COMPUTER_KEYS_REFUSED") {
		t.Fatalf("expected COMPUTER_KEYS_REFUSED for invoke_menu on everyday Chrome, got %v", errUserChrome)
	}
}

func TestMacOverlayTextFieldTypeFallbackAndKeyWindowFocusFallback(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS overlay field fallback is darwin-only")
	}

	selfPID := os.Getpid()
	c := &cuaSession{
		op:        &operation{manager: &Manager{}},
		snapshots: newSnapshotRows(new(atomic.Uint64)),
		label:     "s",
		started:   true,
	}
	tree := fmt.Sprintf("window_id=7 pid=%d snapshot_id=s01\n- [0] AXTextField = \"untitled folder\" [id=ShrinkToFit Text Field]\n- [1] AXButton \"Cancel\"", selfPID)
	c.op.reads.observe(json.RawMessage(fmt.Sprintf(`{"content":[{"type":"text","text":%q}],"structuredContent":{"snapshot_id":"s01"}}`, tree)))
	c.snapshots.record(windowRead{PID: float64(selfPID), Window: 7, Snapshot: "s01", Tree: tree})

	// 1. needsFocus returns true for click on overlay AXTextField and for type_text, false for ordinary AXButton click.
	if !c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":7,"element_token":"s01:0"}`, selfPID))) {
		t.Fatal("expected click on overlay AXTextField to acquire focusGate")
	}
	if !c.needsFocus(t.Context(), "type_text", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":7,"element_token":"s01:0","text":"ProjectAlpha"}`, selfPID))) {
		t.Fatal("expected type_text to acquire focusGate")
	}
	if c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":7,"element_token":"s01:1"}`, selfPID))) {
		t.Fatal("expected ordinary AXButton background click to stay off focusGate")
	}

	c.op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=7 pid=42 snapshot_id=s01\n- [0] AXTextField = \"untitled folder\" [id=ShrinkToFit Text Field]\n- [1] AXButton \"Cancel\""}],"structuredContent":{"snapshot_id":"s01"}}`))
	c.snapshots.record(windowRead{PID: 42, Window: 7, Snapshot: "s01", Tree: "- [0] AXTextField = \"untitled folder\" [id=ShrinkToFit Text Field]\n- [1] AXButton \"Cancel\""})

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	type recordedCall struct {
		name string
		args map[string]any
	}
	var mu sync.Mutex
	var calls []recordedCall
	var keyRefusalEffect = "refused"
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
			mu.Lock()
			calls = append(calls, recordedCall{name: req.Params.Name, args: req.Params.Arguments})
			curEffect := keyRefusalEffect
			mu.Unlock()
			var reply any
			switch req.Params.Name {
			case "start_session":
				active := true
				reply = map[string]any{
					"content":           []any{},
					"structuredContent": map[string]any{"session": req.Params.Arguments["session"], "active": active},
				}
			case "list_windows":
				reply = map[string]any{
					"content": []any{},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 7, "pid": 42, "app_name": "Finder", "title": "Temp", "layer": 0, "is_on_screen": true, "z_index": 10},
						},
					},
				}
			case "type_text":
				if req.Params.Arguments["element_token"] != nil {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "Background input refused (element_outside_target_window)"}},
						"structuredContent": map[string]any{"code": "element_outside_target_window", "effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Typed into focused inline field"}}}
				}
			case "click":
				if req.Params.Arguments["delivery_mode"] != "foreground" {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "Background input refused (element_outside_target_window)"}},
						"structuredContent": map[string]any{"code": "element_outside_target_window", "effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked overlay field in foreground"}}}
				}
			case "press_key":
				if req.Params.Arguments["window_id"] != nil {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "press_key delivery failed: exact target window did not become focused for foreground HID delivery"}},
						"structuredContent": map[string]any{"code": "focus_mismatch", "effect": curEffect},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Pressed return in desktop scope"}}}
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
	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)
	stubFront(t, 42)

	// 2. type_text on ShrinkToFit Text Field auto-falls back via focusApp -> sendKeys without element_token/window_id.
	resType, activated, _, errType := c.sendInputDetailed(focusedCtx, "type_text", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:0", "text": "ProjectAlpha", "session": "s"}, false, false)
	if errType != nil || failed(resType) || !activated || !strings.Contains(string(resType), "Typed into focused inline field") {
		t.Fatalf("overlay type_text fallback failed: activated=%v res=%s err=%v", activated, resType, errType)
	}
	if !c.desktop {
		t.Fatal("expected overlay type_text fallback to start desktop session before sendKeys")
	}

	// agentChrome=true must NEVER fall back to foreground for overlay type_text.
	resChromeType, errChromeType := c.sendInput(focusedCtx, "type_text", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:0", "text": "ProjectAlpha", "session": "s"}, false, true)
	if errChromeType != nil || !failed(resChromeType) {
		t.Fatalf("agentChrome overlay type_text must stay refused, res=%s err=%v", resChromeType, errChromeType)
	}

	// 3. click on overlay AXTextField upgrades to foreground; ordinary AXButton stays refused.
	resClick, errClick := c.sendInput(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:0", "session": "s"}, false, false)
	if errClick != nil || failed(resClick) || !strings.Contains(string(resClick), "Clicked overlay field in foreground") {
		t.Fatalf("overlay click fallback failed: res=%s err=%v", resClick, errClick)
	}
	resBtn, errBtn := c.sendInput(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s01:1", "session": "s"}, false, false)
	if errBtn != nil || !failed(resBtn) {
		t.Fatalf("ordinary AXButton outside-window refusal must remain failed: res=%s err=%v", resBtn, errBtn)
	}

	// 4. sendKeys retries once with scope="desktop" when exact target window did not become focused and front == pid.
	mu.Lock()
	calls = nil
	keyRefusalEffect = "refused"
	mu.Unlock()
	stubFront(t, 42)
	resKey, errKey := c.sendKeys(focusedCtx, "press_key", map[string]any{"pid": 42.0, "window_id": 7.0, "key": "return"}, 42)
	if errKey != nil || failed(resKey) || !strings.Contains(string(resKey), "Pressed return in desktop scope") {
		t.Fatalf("sendKeys desktop-scope fallback failed: res=%s err=%v", resKey, errKey)
	}
	mu.Lock()
	var pressCalls []recordedCall
	for _, rc := range calls {
		if rc.name == "press_key" {
			pressCalls = append(pressCalls, rc)
		}
	}
	mu.Unlock()
	if len(pressCalls) != 2 || pressCalls[0].args["window_id"] != 7.0 || pressCalls[1].args["window_id"] != nil || pressCalls[1].args["scope"] != "desktop" {
		t.Fatalf("expected [window-bound, desktop-scope] press_key retries, got %+v", pressCalls)
	}

	// 5. sendKeys must NOT retry with desktop scope if target app lost frontmost (or user took over).
	mu.Lock()
	calls = nil
	mu.Unlock()
	c.leased = 42
	stubFront(t, 42, 999)
	_, errLostFront := c.sendKeys(focusedCtx, "press_key", map[string]any{"pid": 42.0, "window_id": 7.0, "key": "return"}, 42)
	if errLostFront == nil || !strings.Contains(errLostFront.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected sendKeys desktop retry to abort on user takeover, got %v", errLostFront)
	}
	c.leased = 0

	// 6. sendKeys must NOT retry if driver reported effect="unverifiable".
	mu.Lock()
	calls = nil
	keyRefusalEffect = "unverifiable"
	mu.Unlock()
	stubFront(t, 42)
	resUnvKey, errUnvKey := c.sendKeys(focusedCtx, "press_key", map[string]any{"pid": 42.0, "window_id": 7.0, "key": "return"}, 42)
	if errUnvKey != nil || !failed(resUnvKey) {
		t.Fatalf("expected unverifiable press_key to stay failed, res=%s err=%v", resUnvKey, errUnvKey)
	}
	mu.Lock()
	pressCount := 0
	for _, rc := range calls {
		if rc.name == "press_key" {
			pressCount++
		}
	}
	mu.Unlock()
	if pressCount != 1 {
		t.Fatalf("unverifiable press_key must not retry in desktop scope, got %d calls", pressCount)
	}
}

func TestMacMultiWindowAutoFillOwnedBrowserExemptionAndLeaseHygiene(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS focus and multi-window tests are darwin-only")
	}

	// 1. Multi-window bring_to_front({pid}) and locate({pid, role, name}) auto-fill window_id from c.named[pid] / focusedWindow.
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	var mu sync.Mutex
	var frontedWid, locateWid, invokeWid any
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
							{"window_id": 11291, "pid": 42, "app_name": "TextEdit", "title": "Doc.txt", "layer": 0, "is_on_screen": true, "z_index": 20},
							{"window_id": 11289, "pid": 42, "app_name": "TextEdit", "title": "Untitled 10", "layer": 0, "is_on_screen": true, "z_index": 10},
						},
					},
				}
			case "bring_to_front":
				mu.Lock()
				frontedWid = req.Params.Arguments["window_id"]
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "fronted"}}}
			case "invoke_menu":
				mu.Lock()
				invokeWid = req.Params.Arguments["window_id"]
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "invoked"}}}
			case "get_window_state":
				mu.Lock()
				locateWid = req.Params.Arguments["window_id"]
				mu.Unlock()
				reply = map[string]any{
					"content": []map[string]string{{"type": "text", "text": "ok"}},
					"structuredContent": map[string]any{
						"elements": []map[string]any{
							{"element_token": "s01:8", "role": "AXMenuBarItem", "label": "File"},
						},
					},
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	c := &cuaSession{
		client:  client,
		label:   "s",
		started: true,
		named:   map[int]float64{42: 11289},
	}
	// Before focus tracking starts (c.focus[42] unrecorded), bring_to_front({pid}) raises c.named[42].
	resFront, errFront := c.sendInput(t.Context(), "bring_to_front", map[string]any{"pid": 42.0, "session": "s"}, false, false)
	if errFront != nil || failed(resFront) {
		t.Fatalf("multi-window bring_to_front({pid}) failed: res=%s err=%v", resFront, errFront)
	}
	mu.Lock()
	gotFrontWid := frontedWid
	mu.Unlock()
	if gotFrontWid != 11289.0 {
		t.Fatalf("expected bring_to_front before focus tracking to auto-fill c.named[42]=11289, got %v", gotFrontWid)
	}

	// Once focus is tracked on 11289 and a newer window/dialog 11291 opens on screen,
	// invoke_menu, locate, and bring_to_front MUST resolve focusedWindow's top (11291),
	// never stale c.named[42] (11289).
	c.focus = map[int]focusRecord{42: {window: 11289, known: map[float64]bool{11289: true}}}
	resInv, errInv := c.sendInput(t.Context(), "invoke_menu", map[string]any{"pid": 42.0, "path": []any{"File", "Save"}, "session": "s"}, false, false)
	if errInv != nil || failed(resInv) {
		t.Fatalf("invoke_menu({pid}) with newer focused window failed: res=%s err=%v", resInv, errInv)
	}
	mu.Lock()
	gotInvokeWid := invokeWid
	mu.Unlock()
	if gotInvokeWid != 11291.0 {
		t.Fatalf("expected invoke_menu to resolve newer focused window 11291 (not stale c.named 11289), got %v", gotInvokeWid)
	}

	locArgs := map[string]any{"pid": 42.0, "role": "AXMenuBarItem", "name": "File", "session": "s"}
	if err := c.locate(t.Context(), "click", locArgs); err != nil {
		t.Fatalf("locate({pid, role, name}) without window_id failed: %v", err)
	}
	mu.Lock()
	gotLocateWid := locateWid
	mu.Unlock()
	if gotLocateWid != 11291.0 || locArgs["element_token"] != "s01:8" {
		t.Fatalf("expected locate to resolve newer focused window 11291 (not stale c.named 11289): wid=%v args=%+v", gotLocateWid, locArgs)
	}

	resFrontNew, errFrontNew := c.sendInput(t.Context(), "bring_to_front", map[string]any{"pid": 42.0, "session": "s"}, false, false)
	if errFrontNew != nil || failed(resFrontNew) {
		t.Fatalf("bring_to_front({pid}) with newer focused window failed: res=%s err=%v", resFrontNew, errFrontNew)
	}
	mu.Lock()
	gotFrontNewWid := frontedWid
	mu.Unlock()
	if gotFrontNewWid != 11291.0 {
		t.Fatalf("expected bring_to_front after focus tracking to resolve newer focused window 11291, got %v", gotFrontNewWid)
	}

	// 2. Self-owned Playwright Chrome PIDs are exempt from false
	//    COMPUTER_USER_TOOK_OVER, while user's everyday Chrome and other
	//    Agents' browsers still trigger COMPUTER_USER_TOOK_OVER.
	origAgentChromePID := agentChromePID
	t.Cleanup(func() {
		agentChromePID = origAgentChromePID
	})
	stateDir := t.TempDir()
	mgr := &Manager{
		options:  Options{StateDirectory: stateDir},
		browsers: map[string]*nativeBrowser{"agent-a": {endpoint: "http://127.0.0.1:9999"}},
	}
	opA := &operation{manager: mgr}
	opA.spec.AgentID = "agent-a"
	mgr.agentChromeOwner = opA

	agentChromePID = func(_ context.Context, dir string) (int, string, error) {
		if strings.Contains(dir, "browser-profiles") {
			return 7001, "chrome --user-data-dir=" + dir, nil
		}
		return 0, "", nil
	}

	cOwn := &cuaSession{op: opA, leased: 42}
	stubFront(t, 7001)
	if front, err := cOwn.checkFront(t.Context(), 42); err != nil || front != 7001 {
		t.Fatalf("self-owned Playwright Chrome pid 7001 must not trigger COMPUTER_USER_TOOK_OVER: front=%d err=%v", front, err)
	}
	// Everyday user Chrome (pid 8001) MUST still trigger COMPUTER_USER_TOOK_OVER with actionable bring_to_front hint.
	stubFront(t, 8001)
	if _, err := cOwn.checkFront(t.Context(), 42); err == nil || !strings.Contains(err.Error(), "COMPUTER_USER_TOOK_OVER") || !strings.Contains(err.Error(), "app.bring_to_front()") {
		t.Fatalf("everyday user Chrome pid 8001 must trigger COMPUTER_USER_TOOK_OVER with bring_to_front hint, got %v", err)
	}
	// Another Operation belonging to agent-b MUST NOT be exempted by agent-a's Playwright Chrome or agentChromeOwner.
	opB := &operation{manager: mgr}
	opB.spec.AgentID = "agent-b"
	cOther := &cuaSession{op: opB, leased: 42}
	stubFront(t, 7001)
	if _, err := cOther.checkFront(t.Context(), 42); err == nil || !strings.Contains(err.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("another agent's Playwright Chrome pid 7001 must trigger COMPUTER_USER_TOOK_OVER, got %v", err)
	}
	stubFront(t, 7002)
	if _, err := cOther.checkFront(t.Context(), 42); err == nil || !strings.Contains(err.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("unowned isolated Agent Chrome pid 7002 must trigger COMPUTER_USER_TOOK_OVER, got %v", err)
	}

	// An exited managed browser (closed done channel) must NOT exempt its PID.
	closedDone := make(chan struct{})
	close(closedDone)
	mgr.browsers["agent-a"].done = closedDone
	stubFront(t, 7001)
	if _, err := cOwn.checkFront(t.Context(), 42); err == nil || !strings.Contains(err.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("exited managed browser pid 7001 must trigger COMPUTER_USER_TOOK_OVER, got %v", err)
	}
	mgr.browsers["agent-a"].done = make(chan struct{})

	// 3. restoreFocusIfStolenForOS does NOT push away an actively leased target
	//    app behind our own managed browser or Linger host app, while STILL
	//    restoring a genuine user app (e.g. pid 100) so background clicks never
	//    hijack user focus or defeat COMPUTER_USER_TOOK_OVER.
	origActivate := activateAppPID
	t.Cleanup(func() { activateAppPID = origActivate })
	restoredPID := 0
	activateAppPID = func(_ context.Context, pid int) { restoredPID = pid }
	stubFront(t, 42)
	cOwn.restoreFocusIfStolenForOS(t.Context(), "darwin", 7001, 42)
	if restoredPID != 0 || cOwn.leased != 42 {
		t.Fatalf("restoreFocusIfStolen must not push actively leased pid 42 behind owned browser 7001: restored=%d leased=%d", restoredPID, cOwn.leased)
	}
	// When the user brought a genuine user app (pid 100) forward, a background
	// focus steal by previously-leased pid 42 MUST restore pid 100 while
	// keeping leased=42 so the next foreground action detects takeover.
	cOwn.restoreFocusIfStolenForOS(t.Context(), "darwin", 100, 42)
	if restoredPID != 100 || cOwn.leased != 42 {
		t.Fatalf("restoreFocusIfStolen must restore user app 100 and keep leased=42: restored=%d leased=%d", restoredPID, cOwn.leased)
	}
	// When leased is a different app (e.g. 55), background focus steal by pid 42 IS restored while preserving c.leased.
	restoredPID = 0
	cOtherLease := &cuaSession{leased: 55}
	cOtherLease.restoreFocusIfStolenForOS(t.Context(), "darwin", 100, 42)
	if restoredPID != 100 || cOtherLease.leased != 55 {
		t.Fatalf("restoreFocusIfStolen for unleased target 42 should restore 100 and keep leased=55: restored=%d leased=%d", restoredPID, cOtherLease.leased)
	}
}

func TestMacIdempotentSetValueKeepsGenerationAndTruncatedSheetRetriesMaxDepth3(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS sheet retry and snapshot tests are darwin-only")
	}
	windowViewDelay = 0
	t.Cleanup(func() { windowViewDelay = 100 * time.Millisecond })

	// 1. Idempotent set_value keeps snapshot generation intact; real write increments it.
	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{Snapshot: "s01", PID: 42, Window: 7, Tree: "- [2] AXTextField = \"OLD\"\n- [7] AXTextField = \"Replace\""})

	idempReply := json.RawMessage(`{"content":[{"type":"text","text":"Set [2] AXTextField. Value already matched; write was idempotent."}],"structuredContent":{"effect":"delivered"}}`)
	if !isIdempotentSetValueResult(idempReply) {
		t.Fatal("expected idempotent set_value reply to be detected")
	}
	spoofedReply := json.RawMessage(`{"content":[{"type":"text","text":"Set [2] AXTextField = \"Value already matched; write was idempotent.\" completed."}],"structuredContent":{"effect":"delivered"}}`)
	if isIdempotentSetValueResult(spoofedReply) {
		t.Fatal("spoofed middle text must not match idempotent suffix")
	}
	unverifiableReply := json.RawMessage(`{"content":[{"type":"text","text":"Value already matched; write was idempotent."}],"structuredContent":{"effect":"unverifiable"}}`)
	if isIdempotentSetValueResult(unverifiableReply) {
		t.Fatal("unverifiable set_value must not count as idempotent")
	}

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	var mu sync.Mutex
	var stateRequests []map[string]any
	var setCount int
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
			case "set_value":
				mu.Lock()
				setCount++
				n := setCount
				mu.Unlock()
				if n == 1 {
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "Set [2] AXTextField. Value already matched; write was idempotent."}},
						"structuredContent": map[string]any{"effect": "delivered"},
					}
				} else {
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "Set [7] AXTextField to NEW."}},
						"structuredContent": map[string]any{"effect": "delivered"},
					}
				}
			case "get_window_state":
				mu.Lock()
				stateRequests = append(stateRequests, req.Params.Arguments)
				mu.Unlock()
				if req.Params.Arguments["since"] == "latest" {
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s02 since=s01 since_status=no_change"}},
						"structuredContent": map[string]any{"snapshot_id": "s02", "pid": 42, "window_id": 7, "since": "s01", "since_status": "no_change"},
					}
				} else if req.Params.Arguments["max_depth"] == 3.0 {
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s04\n- [1] AXSheet [id=save-panel]\n  - [2] AXButton \"Cancel\"\n  - [3] AXButton \"Save\""}},
						"structuredContent": map[string]any{"snapshot_id": "s04", "pid": 42, "window_id": 7, "truncated": false},
					}
				} else {
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s03\n- [1] AXSheet [id=save-panel]\n  - [2] AXOutline"}},
						"structuredContent": map[string]any{"snapshot_id": "s03", "pid": 42, "window_id": 7, "truncated": true},
					}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	journal, err := openJournal(filepath.Join(t.TempDir(), "action.json"))
	if err != nil {
		t.Fatal(err)
	}
	client.setObserve(snaps.observe)
	c := &cuaSession{
		op:           &operation{manager: &Manager{journal: journal}},
		client:       client,
		label:        "s",
		started:      true,
		permitted:    true,
		snapshots:    snaps,
		desktopCheck: func() error { return nil },
	}
	stubFront(t, 42)

	// First set_value is idempotent -> generation stays 0 -> second set_value with s01:7 succeeds!
	if _, err := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":42,"window_id":7,"element_token":"s01:2","value":"OLD"}`)); err != nil {
		t.Fatalf("idempotent set_value failed: %v", err)
	}
	if gen.Load() != 0 {
		t.Fatalf("idempotent set_value must not bump snapshot generation, got %d", gen.Load())
	}
	if _, err := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":42,"window_id":7,"element_token":"s01:7","value":"NEW"}`)); err != nil {
		t.Fatalf("sibling set_value after idempotent write should remain valid, got %v", err)
	}
	if gen.Load() != 1 {
		t.Fatalf("mutating set_value must bump snapshot generation to 1, got %d", gen.Load())
	}
	// Now old s01:2 token IS stale after the real mutation.
	if _, err := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":42,"window_id":7,"element_token":"s01:2","value":"STALE"}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected COMPUTER_STALE_SNAPSHOT after real set_value mutation, got %v", err)
	}

	// 2. Truncated AXSheet get_window_state (even with include_screenshot: true) auto-retries once with max_depth: 3.
	mu.Lock()
	stateRequests = nil
	mu.Unlock()
	sheetRes, errSheet := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42,"window_id":7,"include_screenshot":true}`))
	if errSheet != nil || !strings.Contains(string(sheetRes), `AXButton \"Save\"`) || !strings.Contains(string(sheetRes), `AXButton \"Cancel\"`) {
		t.Fatalf("expected truncated AXSheet retry with max_depth=3 to surface Save/Cancel, err=%v res=%s", errSheet, sheetRes)
	}
	mu.Lock()
	gotReqs := append([]map[string]any(nil), stateRequests...)
	mu.Unlock()
	if len(gotReqs) != 2 || gotReqs[0]["max_depth"] != nil || gotReqs[1]["max_depth"] != 3.0 {
		t.Fatalf("expected [default, max_depth=3] get_window_state sequence, got %+v", gotReqs)
	}
}

func TestMacUnfilteredListWindowsMergesLayer3AndFocusedWindowSurfacesNewPanel(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS floating panels are darwin-only")
	}

	origAll := allFloatingPanels
	origModal := modalPanels
	t.Cleanup(func() {
		allFloatingPanels = origAll
		modalPanels = origModal
	})
	opaque := 1.0
	allFloatingPanels = func(context.Context) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 301, PID: 50, AppName: "Preview", Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
			{WindowID: 302, PID: 50, AppName: "Preview", Title: "", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
			{WindowID: 303, PID: 50, AppName: "Preview", Title: "Tiny", Layer: floatingPanelLayer, Width: 20, Height: 20, Alpha: &opaque},
		}, nil
	}

	c := &cuaSession{
		panelKnown: map[int]map[float64]bool{50: {999: true}},
	}
	unfilteredInput, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 1 window."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 100, "pid": 50, "app_name": "Preview", "title": "sample.png", "layer": 0, "z_index": 50, "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 700}},
			},
		},
	})
	out, err := c.finishInput(t.Context(), "list_windows", map[string]any{}, false, false, "", unfilteredInput, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"title":"Adjust Color"`) || !strings.Contains(string(out), `"layer":3`) {
		t.Fatalf("expected unfiltered list_windows({}) to merge visible named Layer-3 panel, got %s", out)
	}
	if strings.Contains(string(out), `"window_id":302`) || strings.Contains(string(out), `"window_id":303`) {
		t.Fatalf("untitled or tiny Layer-3 panels must be excluded, got %s", out)
	}
	if !c.panelKnown[50][999] {
		t.Fatalf("unfiltered list_windows({}) must not erase existing panelKnown baseline: %+v", c.panelKnown)
	}

	// focusedWindow skips pre-existing Layer-3 panels and surfaces newly opened Layer-3 panels after stampInput.
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID uint64
			}
			if dec.Decode(&req) != nil {
				return
			}
			reply := map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 100, "pid": 50, "app_name": "Preview", "title": "sample.png", "layer": 0, "z_index": 10, "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 700}},
						{"window_id": 301, "pid": 50, "app_name": "Preview", "title": "Adjust Color", "layer": 3, "z_index": 20, "is_on_screen": true, "bounds": map[string]any{"width": 270, "height": 410}},
					},
				},
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	cFocus := &cuaSession{
		client:  client,
		label:   "s",
		started: true,
		focus:   map[int]focusRecord{50: {window: 100, known: map[float64]bool{100: true}}},
	}
	// Before any input is stamped, pre-existing/unprompted Layer-3 panel does not hijack main window 100.
	_, topBefore, err := cFocus.focusedWindow(t.Context(), 50.0)
	if err != nil || topBefore == nil || topBefore.WindowID != 100 {
		t.Fatalf("expected main window 100 before input, got top=%+v err=%v", topBefore, err)
	}
	// After stampInput(50), newly opened Layer-3 panel 301 IS surfaced.
	cFocus.stampInput(50.0)
	_, topAfter, err := cFocus.focusedWindow(t.Context(), 50.0)
	if err != nil || topAfter == nil || topAfter.WindowID != 301 {
		t.Fatalf("expected newly opened Layer-3 panel 301 after input, got top=%+v err=%v", topAfter, err)
	}
	// Once 301 is recorded in focus.known, it no longer hijacks window 100.
	cFocus.focus[50].known[301] = true
	_, topKnown, err := cFocus.focusedWindow(t.Context(), 50.0)
	if err != nil || topKnown == nil || topKnown.WindowID != 100 {
		t.Fatalf("expected already-known Layer-3 panel 301 not to hijack window 100, got top=%+v err=%v", topKnown, err)
	}
}

func TestSetValueCoercesNumericAndBoolValuesToString(t *testing.T) {
	c := &cuaSession{}
	for _, tc := range []struct {
		name string
		raw  any
		want any
	}{
		{"int-like float", float64(150), "150"},
		{"decimal float", float64(0.75), "0.75"},
		{"bool true", true, "true"},
		{"bool false", false, "false"},
		{"string unchanged", "already", "already"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			args := map[string]any{"pid": float64(42), "window_id": float64(7), "element_token": "s01:6", "value": tc.raw}
			if _, _, err := c.prepareInput(t.Context(), "set_value", args, false, nil); err != nil {
				t.Fatalf("prepareInput failed: %v", err)
			}
			if args["value"] != tc.want {
				t.Fatalf("prepareInput coerced value = %#v (%T), want %#v", args["value"], args["value"], tc.want)
			}
		})
	}
}

func TestMacUnresolvedAXScreenshotRegistrationOpenPanelAndOffscreenBringToFront(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS unresolved-AX, open-panel, and off-screen bring_to_front behavior is darwin-only")
	}

	// 1. isTruncatedMacSheetRead matches standalone truncated Open/Save panels by AX id.
	openPanelTruncated := json.RawMessage(`{"content":[{"type":"text","text":"window_id=12729 pid=28317 elements=182 snapshot_id=s01\n- [0] AXWindow \"Open\" [id=open-panel actions=[raise]]"}],"structuredContent":{"truncated":true}}`)
	savePanelTruncated := json.RawMessage(`{"content":[{"type":"text","text":"window_id=12730 pid=28317 elements=182 snapshot_id=s02\n- [0] AXWindow \"Save\" [id=save-panel actions=[raise]]"}],"structuredContent":{"truncated":true}}`)
	plainDocTruncated := json.RawMessage(`{"content":[{"type":"text","text":"window_id=12731 pid=28317 elements=182 snapshot_id=s03\n- [0] AXWindow \"Notes\" [id=main-window actions=[raise]]"}],"structuredContent":{"truncated":true}}`)
	if !isTruncatedMacSheetRead(openPanelTruncated) || !isTruncatedMacSheetRead(savePanelTruncated) {
		t.Fatal("expected truncated standalone open-panel and save-panel reads to match isTruncatedMacSheetRead")
	}
	if isTruncatedMacSheetRead(plainDocTruncated) {
		t.Fatal("ordinary truncated window must not match isTruncatedMacSheetRead")
	}

	// 2. Live driver pipe verifying:
	//    (a) explicit include_screenshot:true read hitting ax_window_unresolved registers pixel frame via include_accessibility_tree:false (no display_only)
	//    (b) needsFocus returns true for pixel clicks on ax_window_unresolved windows
	//    (c) click refused with off_space_or_ax_unresolved escalates to foreground when on-screen and holdsFocus
	//    (d) resolveWindowID skips off-screen windows so bring_to_front({pid}) never injects an off-screen window_id
	//    (e) finishInput emits structured _meta.window_offscreen:true for known off-screen windows
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	type rec struct {
		name string
		args map[string]any
	}
	var mu sync.Mutex
	var calls []rec
	allOffscreen := false
	axResolved := false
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
			mu.Lock()
			calls = append(calls, rec{name: req.Params.Name, args: maps.Clone(req.Params.Arguments)})
			off := allOffscreen
			resolved := axResolved
			mu.Unlock()
			var reply any
			switch req.Params.Name {
			case "get_window_state":
				if req.Params.Arguments["include_accessibility_tree"] == false {
					reply = map[string]any{
						"content": []map[string]string{
							{"type": "image", "mimeType": "image/png", "data": visualFixturePNG},
							{"type": "text", "text": "window_id=13033 pid=42 size=288x124"},
						},
						"structuredContent": map[string]any{
							"window_bounds": map[string]any{"x": 100, "y": 100, "width": 288, "height": 124},
						},
					}
				} else if resolved {
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "window_id=13033 pid=42 elements=2 snapshot_id=s05\n- [0] AXWindow \"Go to Date\""}},
						"structuredContent": map[string]any{"snapshot_id": "s05"},
					}
				} else {
					reply = map[string]any{
						"content": []map[string]string{
							{"type": "image", "mimeType": "image/png", "data": visualFixturePNG},
							{"type": "text", "text": "window_id=13033 pid=42 size=288x124 elements=0"},
						},
						"structuredContent": map[string]any{"degraded_reason": "ax_window_unresolved"},
					}
				}
			case "list_windows":
				if off {
					reply = map[string]any{
						"content": []any{},
						"structuredContent": map[string]any{
							"windows": []map[string]any{
								{"window_id": 12802, "pid": 42, "app_name": "TextEdit", "title": "Open", "layer": 0, "is_on_screen": false, "z_index": 10},
							},
						},
					}
				} else {
					reply = map[string]any{
						"content": []any{},
						"structuredContent": map[string]any{
							"windows": []map[string]any{
								{"window_id": 13033, "pid": 42, "app_name": "Calendar", "title": "", "layer": 0, "is_on_screen": true, "z_index": 406},
							},
						},
					}
				}
			case "click":
				if req.Params.Arguments["delivery_mode"] != "foreground" {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "window 13033 is not among AXWindows"}},
						"structuredContent": map[string]any{"code": "off_space_or_ax_unresolved", "effect": "refused"},
					}
				} else {
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "Clicked unresolved window in foreground"}},
					}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	origPanels := modalPanels
	modalPanels = func(context.Context, int) ([]modalPanel, error) { return nil, nil }
	t.Cleanup(func() { modalPanels = origPanels })

	selfPID := os.Getpid()
	c := &cuaSession{
		op:           &operation{manager: &Manager{}},
		client:       client,
		label:        "s",
		started:      true,
		desktopCheck: func() error { return nil },
	}
	stubFront(t, 42)

	// (a) Explicit include_screenshot:true read on ax_window_unresolved triggers screenshot-only registration read.
	initial := json.RawMessage(`{"content":[{"type":"image","mimeType":"image/png","data":"` + visualFixturePNG + `"},{"type":"text","text":"window_id=13033 pid=42 size=288x124 elements=0"}],"structuredContent":{"degraded_reason":"ax_window_unresolved"}}`)
	readArgs := map[string]any{"pid": 42.0, "window_id": 13033.0, "include_screenshot": true, "session": "s"}
	regResult, err := c.rereadWindow(t.Context(), "get_window_state", readArgs, initial, nil, nil, nil, false)
	if err != nil || failed(regResult) || !strings.Contains(string(regResult), "window_id=13033 pid=42 size=288x124") {
		t.Fatalf("expected screenshot-only registration result, res=%s err=%v", regResult, err)
	}
	if !c.isWindowAXUnresolved(13033.0) {
		t.Fatal("expected window 13033 to be tracked as axUnresolved")
	}
	mu.Lock()
	if len(calls) != 1 || calls[0].name != "get_window_state" || calls[0].args["include_accessibility_tree"] != false || calls[0].args["display_only"] != nil {
		mu.Unlock()
		t.Fatalf("expected single screenshot-only registration call without display_only, got %+v", calls)
	}
	calls = nil
	mu.Unlock()

	// (b) needsFocus returns true for pixel clicks on axUnresolved window 13033, false for unrelated window 999.
	if !c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":13033,"x":100,"y":55}`, selfPID))) {
		t.Fatal("expected needsFocus=true for pixel click on axUnresolved window 13033")
	}
	if c.needsFocus(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":999,"x":100,"y":55}`, selfPID))) {
		t.Fatal("expected needsFocus=false for pixel click on normal window 999")
	}

	// (c) Background click refused with off_space_or_ax_unresolved escalates to foreground when on-screen and holding focus.
	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)
	clickRes, activated, _, clickErr := c.sendInputDetailed(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 13033.0, "x": 100.0, "y": 55.0, "session": "s"}, false, false)
	if clickErr != nil || failed(clickRes) || !activated || !strings.Contains(string(clickRes), "Clicked unresolved window in foreground") {
		t.Fatalf("expected foreground escalation on off_space_or_ax_unresolved, activated=%v res=%s err=%v", activated, clickRes, clickErr)
	}
	// Known off-screen window must NOT escalate to foreground.
	c.recordMacVisibility(macWindowVisibility{offscreen: map[uint32]bool{13033: true}})
	offClickRes, offActivated, _, offClickErr := c.sendInputDetailed(focusedCtx, "click", map[string]any{"pid": 42.0, "window_id": 13033.0, "x": 100.0, "y": 55.0, "session": "s"}, false, false)
	if offClickErr != nil || !failed(offClickRes) || offActivated {
		t.Fatalf("off-screen window must not escalate to foreground: activated=%v res=%s err=%v", offActivated, offClickRes, offClickErr)
	}

	// (e) finishInput emits structured _meta.window_offscreen=true alongside warning note.
	finOut, finErr := c.finishInput(t.Context(), "get_window_state", map[string]any{"pid": 42.0, "window_id": 13033.0, "include_accessibility_tree": false}, false, false, "", regResult, nil)
	if finErr != nil || !strings.Contains(string(finOut), `"window_offscreen":true`) {
		t.Fatalf("expected _meta.window_offscreen:true on off-screen window read, got %s err=%v", finOut, finErr)
	}
	c.recordMacVisibility(macWindowVisibility{offscreen: map[uint32]bool{13033: false}})

	// Once AX resolves on a subsequent read, axUnresolved is cleared.
	mu.Lock()
	axResolved = true
	mu.Unlock()
	cleanRes := json.RawMessage(`{"content":[{"type":"text","text":"window_id=13033 pid=42 elements=2 snapshot_id=s05"}],"structuredContent":{"snapshot_id":"s05"}}`)
	if _, err := c.rereadWindow(t.Context(), "get_window_state", map[string]any{"pid": 42.0, "window_id": 13033.0, "session": "s"}, cleanRes, nil, nil, nil, false); err != nil {
		t.Fatalf("rereadWindow clean failed: %v", err)
	}
	if c.isWindowAXUnresolved(13033.0) {
		t.Fatal("expected axUnresolved to clear after resolved AX read")
	}

	// (d) resolveWindowID omits off-screen window_id so bring_to_front({pid}) never injects an off-screen ghost window.
	mu.Lock()
	allOffscreen = true
	mu.Unlock()
	c.named = map[int]float64{42: 12802}
	if wid, ok := c.resolveWindowID(t.Context(), 42.0, true); ok || wid != 0 {
		t.Fatalf("resolveWindowID must not inject off-screen window_id, got wid=%v ok=%v", wid, ok)
	}
}

func TestMacOverlayPanelInvokeMenuAndBatchEscalationRegressions(t *testing.T) {
	// 1. Cross-platform: isOverlayEditableRow matches ONLY confirmed inline
	//    overlay editors (ShrinkToFit Text Field) and rejects ordinary text fields
	//    or quoted values mentioning the identifier.
	if !isOverlayEditableRow(`AXTextField = "draft" [id=ShrinkToFit Text Field]`) {
		t.Fatal("expected ShrinkToFit Text Field to match isOverlayEditableRow")
	}
	if !isOverlayEditableRow(`AXTextField = "draft" [id="ShrinkToFit Text Field" focused]`) {
		t.Fatal("expected quoted id=ShrinkToFit Text Field to match isOverlayEditableRow")
	}
	for _, ordinary := range []string{
		`AXTextField "Search" [id=search-box]`,
		`AXTextArea "Body"`,
		`AXTextField = "id=ShrinkToFit Text Field" [id=ordinary]`,
	} {
		if isOverlayEditableRow(ordinary) {
			t.Fatalf("ordinary editable row %q must NOT match isOverlayEditableRow", ordinary)
		}
	}

	// 2. Cross-platform: isTruncatedMacSheetRead ignores document text mentioning
	//    AXSheet / id=open-panel / id=save-panel while matching structured sheets/panels.
	spoofDoc := json.RawMessage(`{"content":[{"type":"text","text":"window_id=9 pid=42 snapshot_id=s1\n- [0] AXWindow \"Docs\"\n  - [1] AXStaticText = \"AXSheet id=open-panel id=save-panel\""}],"structuredContent":{"truncated":true}}`)
	if isTruncatedMacSheetRead(spoofDoc) {
		t.Fatal("document text mentioning AXSheet/open-panel must NOT match isTruncatedMacSheetRead")
	}
	realSheet := json.RawMessage(`{"structuredContent":{"truncated":true,"elements":[{"element_index":0,"role":"AXWindow"},{"element_index":4,"role":"AXSheet"}]}}`)
	if !isTruncatedMacSheetRead(realSheet) {
		t.Fatal("structured AXSheet element must match isTruncatedMacSheetRead")
	}

	// 3. Cross-platform: guardedScript includes invoke_menu in keyOps and inputOps.
	scriptSrc := guardedScript("cua.call('invoke_menu', {pid:1})", "", 0, 42, 0)
	if !strings.Contains(scriptSrc, "invoke_menu: true") ||
		!strings.Contains(scriptSrc, "keyOps = {__proto__: null, hotkey: true, type_text: true, press_key: true, invoke_menu: true}") ||
		!strings.Contains(scriptSrc, "move_cursor: true, invoke_menu: true}") {
		t.Fatal("guardedScript must include invoke_menu in both keyOps and inputOps")
	}

	if runtime.GOOS != "darwin" {
		return
	}
	shortenForTest(t, &windowViewDelay, 0)
	shortenForTest(t, &windowQuickViewDelay, 0)
	origPanels := modalPanels
	origActivate := activateAppPID
	t.Cleanup(func() {
		modalPanels = origPanels
		activateAppPID = origActivate
	})

	// 4. pickFocusedWindow surfaces a new layer-3 panel ONCE (updating panelKnown),
	//    does NOT hijack a newly opened layer-0 document, and rereadWindow never
	//    writes a layer-3 panel into c.focus[pid].window.
	opaque := 1.0
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return []modalPanel{
			{WindowID: 301, PID: 50, AppName: "Preview", Title: "Adjust Color", Layer: floatingPanelLayer, Width: 270, Height: 410, Alpha: &opaque},
		}, nil
	}
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	var docOpened atomic.Bool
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
			wins := []map[string]any{
				{"window_id": 100, "pid": 50, "app_name": "Preview", "title": "sample.png", "layer": 0, "z_index": 10, "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 700}},
			}
			if docOpened.Load() {
				wins = append(wins, map[string]any{
					"window_id": 102, "pid": 50, "app_name": "Preview", "title": "new.png", "layer": 0, "z_index": 20, "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 700},
				})
			}
			_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"content": []any{}, "structuredContent": map[string]any{"windows": wins}}})
		}
	}()
	cPanel := &cuaSession{
		client:     client,
		label:      "s",
		started:    true,
		focus:      map[int]focusRecord{50: {window: 100, known: map[float64]bool{100: true}}},
		panelKnown: map[int]map[float64]bool{50: {}},
		input:      map[int]time.Time{50: time.Now().Add(-time.Second)},
	}
	args1 := map[string]any{"pid": 50.0, "session": "s"}
	owner1, picked1, _, err1 := cPanel.pickFocusedWindow(t.Context(), "get_window_state", args1)
	if err1 != nil || args1["window_id"] != 301.0 || !cPanel.panelKnown[50][301] {
		t.Fatalf("expected first pickFocusedWindow to surface panel 301 and record panelKnown, args=%v panelKnown=%v err=%v", args1, cPanel.panelKnown, err1)
	}
	// rereadWindow on picked layer-3 panel 301 must NOT overwrite c.focus[50].window.
	panelRead := json.RawMessage(`{"content":[{"type":"text","text":"window_id=301 pid=50 snapshot_id=s1"}],"structuredContent":{"snapshot_id":"s1"}}`)
	if _, err := cPanel.rereadWindow(t.Context(), "get_window_state", args1, panelRead, nil, owner1, picked1, false); err != nil {
		t.Fatal(err)
	}
	if cPanel.focus[50].window != 100 {
		t.Fatalf("rereadWindow must not overwrite c.focus[50].window with layer-3 panel, got %v", cPanel.focus[50].window)
	}
	// Second pickFocusedWindow returns main window 100 (not stuck hijacked to panel 301).
	args2 := map[string]any{"pid": 50.0, "session": "s"}
	if _, _, _, err := cPanel.pickFocusedWindow(t.Context(), "get_window_state", args2); err != nil || args2["window_id"] != 100.0 {
		t.Fatalf("expected second pickFocusedWindow to return main window 100, args=%v err=%v", args2, err)
	}
	// When a new layer-0 document (102) opens even with an unknown panel, layer-0 doc wins.
	cPanel.panelKnown[50] = map[float64]bool{}
	docOpened.Store(true)
	args3 := map[string]any{"pid": 50.0, "session": "s"}
	if _, _, _, err := cPanel.pickFocusedWindow(t.Context(), "get_window_state", args3); err != nil || args3["window_id"] != 102.0 {
		t.Fatalf("new layer-0 document 102 must win over unknown layer-3 panel, args=%v err=%v", args3, err)
	}

	// 5. Windowless invoke_menu({pid, path: ["File", "New"]}) resolves window_id
	//    once and succeeds via focusApp(window == nil), AND runActions pixel click
	//    escalating on off_space_or_ax_unresolved skips restoreFocusIfStolen.
	var restored []int
	activateAppPID = func(_ context.Context, pid int) { restored = append(restored, pid) }
	var listCount atomic.Int32
	clientEnd2, driverEnd2 := net.Pipe()
	client2 := &mcpClient{stdin: clientEnd2, stdout: clientEnd2, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client2.read()
	t.Cleanup(func() { _ = driverEnd2.Close(); _ = clientEnd2.Close(); <-client2.done })
	go func() {
		dec, enc := json.NewDecoder(driverEnd2), json.NewEncoder(driverEnd2)
		invokeCalls := 0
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
				listCount.Add(1)
				reply = map[string]any{"content": []any{}, "structuredContent": map[string]any{"windows": []map[string]any{
					{"window_id": 7, "pid": 42, "app_name": "Preview", "title": "Popover", "layer": 0, "is_on_screen": true, "z_index": 10},
				}}}
			case "invoke_menu":
				invokeCalls++
				if invokeCalls == 1 {
					reply = map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": "invoke_menu does not activate a background app"}}, "structuredContent": map[string]any{"code": "background_unavailable", "effect": "refused"}}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Invoked File > New"}}}
				}
			case "click":
				if req.Params.Arguments["delivery_mode"] != "foreground" {
					reply = map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": "Background input refused (off_space_or_ax_unresolved)"}}, "structuredContent": map[string]any{"code": "off_space_or_ax_unresolved", "effect": "refused"}}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked popover in foreground"}}}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s2"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	journal, err := openJournal(filepath.Join(t.TempDir(), "mac-review-journal"))
	if err != nil {
		t.Fatal(err)
	}
	c2 := &cuaSession{
		op:           &operation{manager: &Manager{journal: journal}},
		client:       client2,
		label:        "s",
		started:      true,
		permitted:    true,
		snapshots:    newSnapshotRows(new(atomic.Uint64)),
		desktopCheck: func() error { return nil },
	}
	stubFront(t, 42)
	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)
	menuRes, menuErr := c2.call(focusedCtx, "invoke_menu", json.RawMessage(`{"pid":42,"path":["File","New"]}`))
	if menuErr != nil || failed(menuRes) || !strings.Contains(string(menuRes), "Invoked File") {
		t.Fatalf("auto-filled invoke_menu foreground retry failed: res=%s err=%v", menuRes, menuErr)
	}
	if listCount.Load() > 2 {
		t.Fatalf("auto-filled invoke_menu issued redundant list_windows calls: %d", listCount.Load())
	}

	// Pixel click in run_actions where axUnresolved was false (e.g. screenshot-only):
	// escalates to foreground and MUST skip deferred restoreFocusIfStolen.
	restored = nil
	stubFront(t, 100, 42, 42, 42)
	batchRes, batchErr := c2.call(focusedCtx, "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":42,"window_id":7,"x":40,"y":50}]}`))
	if batchErr != nil || failed(batchRes) {
		t.Fatalf("expected escalated pixel click batch to succeed, res=%s err=%v", batchRes, batchErr)
	}
	if len(restored) != 0 {
		t.Fatalf("escalated run_actions pixel click must NOT call restoreFocusIfStolen, restored=%v", restored)
	}

	// Role/name set_value without explicit window_id auto-fills window_id via
	// prepareInput -> locate; namedWindow must flip true so finishInput runs
	// withWindowState readback and surfaces updated window state.
	c3ClientEnd, c3Server := net.Pipe()
	c3Client := &mcpClient{stdin: c3ClientEnd, stdout: c3ClientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go c3Client.read()
	t.Cleanup(func() { _ = c3Server.Close(); _ = c3ClientEnd.Close(); <-c3Client.done })
	var stateReadCount atomic.Int32
	var listMode atomic.Value
	listMode.Store("single")
	go func() {
		dec := json.NewDecoder(c3Server)
		enc := json.NewEncoder(c3Server)
		for {
			var req struct {
				ID     any `json:"id"`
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
				switch listMode.Load() {
				case "panel_only":
					reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
						{"pid": 42, "window_id": 7, "title": "Doc", "is_on_screen": true, "z_index": 10, "layer": 0},
						{"pid": 42, "window_id": 99, "title": "Inspector", "is_on_screen": true, "z_index": 90, "layer": 3, "bounds": map[string]any{"width": 320, "height": 420}},
					}}}
				case "panel_and_sheet":
					reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
						{"pid": 42, "window_id": 7, "title": "Doc", "is_on_screen": true, "z_index": 10, "layer": 0},
						{"pid": 42, "window_id": 99, "title": "Inspector", "is_on_screen": true, "z_index": 90, "layer": 3, "bounds": map[string]any{"width": 320, "height": 420}},
						{"pid": 42, "window_id": 8, "title": "Save", "is_on_screen": true, "z_index": 20, "layer": 0},
					}}}
				case "panel_and_modal":
					reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
						{"pid": 42, "window_id": 7, "title": "Doc", "is_on_screen": true, "z_index": 10, "layer": 0},
						{"pid": 42, "window_id": 99, "title": "Inspector", "is_on_screen": true, "z_index": 90, "layer": 3, "bounds": map[string]any{"width": 320, "height": 420}},
						{"pid": 42, "window_id": 30, "title": "Confirm", "is_on_screen": true, "z_index": 50, "layer": 8, "bounds": map[string]any{"width": 500, "height": 400}},
					}}}
				default:
					reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
						{"pid": 42, "window_id": 7, "title": "Doc", "is_on_screen": true, "z_index": 10, "layer": 0},
					}}}
				}
			case "get_window_state":
				n := stateReadCount.Add(1)
				if wid, _ := req.Params.Arguments["window_id"].(float64); wid == 99 {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "window_id=99 pid=42 snapshot_id=s9\n- [1] AXStaticText \"Inspector\""}}}
				} else if wid == 30 {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "window_id=30 pid=42 snapshot_id=s10\n- [1] AXButton \"Confirm\""}}}
				} else if req.Params.Arguments["tree_format"] == "elements" {
					reply = map[string]any{"structuredContent": map[string]any{
						"elements": []map[string]any{
							{"element_token": "s1:1", "role": "AXTextField", "label": "Search"},
						},
					}}
				} else if n == 1 {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s1\n- [1] AXTextField \"Search\" val=\"old\""}}}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "window_id=7 pid=42 snapshot_id=s2\n- [1] AXTextField \"Search\" val=\"old\""}}}
				}
			case "set_value":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "set_value ok"}}}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	c3 := &cuaSession{
		op:           &operation{manager: &Manager{journal: journal}},
		client:       c3Client,
		label:        "s3",
		started:      true,
		permitted:    true,
		snapshots:    newSnapshotRows(new(atomic.Uint64)),
		desktopCheck: func() error { return nil },
	}
	stubFront(t, 42)
	svRes, svErr := c3.call(focusedCtx, "set_value", json.RawMessage(`{"pid":42,"role":"AXTextField","name":"Search","value":"needle"}`))
	if svErr != nil || failed(svRes) {
		t.Fatalf("role/name set_value without window_id failed: res=%s err=%v", svRes, svErr)
	}
	if stateReadCount.Load() < 2 || !strings.Contains(string(svRes), "snapshot_id=s2") {
		t.Fatalf("expected post-action withWindowState readback after locate-filled window_id, reads=%d res=%s", stateReadCount.Load(), svRes)
	}

	// Layer-3 floating panel surfaced via rereadWindow must be recorded as known
	// without replacing layer-0 baseline, so a second read returns layer-0 window 7;
	// and when both an unseen layer-0 window and unseen layer-3 panel appear, layer-0 wins.
	c3.record(42, 7, []listedWindow{{PID: 42, WindowID: 7, Title: "Doc", IsOnScreen: true, ZIndex: 10, Layer: 0}})
	c3.snapshots.sent("click")
	listMode.Store("panel_only")
	firstRead, err := c3.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42}`))
	if err != nil || !strings.Contains(string(firstRead), "window_id=99") {
		t.Fatalf("expected newly opened layer-3 panel 99 to surface once, res=%s err=%v", firstRead, err)
	}
	c3.mu.Lock()
	recAfterPanel := c3.focus[42]
	c3.mu.Unlock()
	if recAfterPanel.window != 7 || !recAfterPanel.known[99] {
		t.Fatalf("expected focus[42] to preserve baseline window 7 and mark panel 99 known, got %+v", recAfterPanel)
	}
	secondRead, err := c3.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42}`))
	if err != nil || !strings.Contains(string(secondRead), "window_id=7") {
		t.Fatalf("expected subsequent read to return to baseline window 7 instead of re-picking panel 99, res=%s err=%v", secondRead, err)
	}
	c3.record(42, 7, []listedWindow{{PID: 42, WindowID: 7, Title: "Doc", IsOnScreen: true, ZIndex: 10, Layer: 0}})
	listMode.Store("panel_and_sheet")
	_, pickedWin, err := c3.focusedWindow(t.Context(), float64(42))
	if err != nil || pickedWin == nil || pickedWin.WindowID != 8 {
		t.Fatalf("expected unseen layer-0 window 8 to win over unseen layer-3 panel 99, got %+v err=%v", pickedWin, err)
	}
	// Layer-8 modal dialog (30) must beat an unseen layer-3 floating panel (99)
	// and remain recorded as c.focus[42].window across consecutive reads.
	c3.record(42, 7, []listedWindow{{PID: 42, WindowID: 7, Title: "Doc", IsOnScreen: true, ZIndex: 10, Layer: 0}})
	listMode.Store("panel_and_modal")
	modalRead1, err := c3.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42}`))
	if err != nil || !strings.Contains(string(modalRead1), "window_id=30") {
		t.Fatalf("expected layer-8 modal 30 to beat layer-3 panel 99, res=%s err=%v", modalRead1, err)
	}
	c3.mu.Lock()
	recAfterModal := c3.focus[42]
	c3.mu.Unlock()
	if recAfterModal.window != 30 {
		t.Fatalf("expected layer-8 modal 30 recorded as focus[42].window, got %+v", recAfterModal)
	}
	modalRead2, err := c3.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42}`))
	if err != nil || !strings.Contains(string(modalRead2), "window_id=30") {
		t.Fatalf("expected layer-8 modal 30 to stay active on subsequent read, res=%s err=%v", modalRead2, err)
	}
}

func TestMacMultiSpaceDiscoveryFocusAndBringToFront(t *testing.T) {
	// (a) Cross-platform: filterMacListWindows keeps live other-Space windows
	// (on_current_space=false, minimized=false) visible in unfiltered list_windows({})
	// while still dropping hidden/minimized ghost windows and honoring explicit
	// on_screen_only:true.
	payload := map[string]any{
		"content": []map[string]string{{"type": "text", "text": "Listed 4 windows."}},
		"structuredContent": map[string]any{
			"windows": []map[string]any{
				{"window_id": 14084, "pid": 74756, "app_name": "BambuStudio", "title": "Bambu Studio", "layer": 0, "z_index": 200, "is_on_screen": false, "minimized": false, "on_current_space": false, "space_ids": []uint64{2}, "current_space_id": 1, "bounds": map[string]any{"x": 0, "y": 25, "width": 1440, "height": 875}},
				{"window_id": 14085, "pid": 74756, "app_name": "BambuStudio", "title": "Minimized Doc", "layer": 0, "z_index": 190, "is_on_screen": false, "minimized": true, "on_current_space": false, "space_ids": []uint64{2}, "current_space_id": 1, "bounds": map[string]any{"x": 0, "y": 25, "width": 1000, "height": 700}},
				{"window_id": 14086, "pid": 53087, "app_name": "Notes", "title": "Hidden Note", "layer": 0, "z_index": 180, "is_on_screen": false, "minimized": false, "on_current_space": true, "space_ids": []uint64{1}, "current_space_id": 1, "bounds": map[string]any{"x": 0, "y": 25, "width": 900, "height": 600}},
				{"window_id": 14001, "pid": 24701, "app_name": "Linger", "title": "Linger", "layer": 0, "z_index": 120, "is_on_screen": true, "minimized": false, "on_current_space": true, "space_ids": []uint64{1}, "current_space_id": 1, "bounds": map[string]any{"x": 0, "y": 25, "width": 1200, "height": 800}},
			},
		},
	}
	raw, _ := json.Marshal(payload)
	filtered, vis := filterMacListWindows(raw, map[string]any{})
	if !vis.otherSpace[14084] || vis.offscreen[14084] {
		t.Fatalf("expected other-Space window 14084 classified as otherSpace, not offscreen: %+v", vis)
	}
	if vis.otherSpace[14085] || !vis.offscreen[14085] {
		t.Fatalf("expected minimized other-Space window 14085 classified as offscreen, not otherSpace: %+v", vis)
	}
	if vis.otherSpace[14086] || !vis.offscreen[14086] {
		t.Fatalf("expected hidden current-Space window 14086 classified as offscreen: %+v", vis)
	}
	var parsed struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(filtered, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 2 || parsed.Structured.Windows[0].WindowID != 14001 || parsed.Structured.Windows[1].WindowID != 14084 {
		t.Fatalf("expected current-Space Linger (14001) followed by other-Space BambuStudio (14084), got %+v", parsed.Structured.Windows)
	}
	if len(parsed.Content) == 0 || !strings.Contains(parsed.Content[0].Text, "another desktop (Space)") {
		t.Fatalf("expected summary to report other-Space window, got %+v", parsed.Content)
	}

	// Explicit on_screen_only:true drops other-Space windows.
	strictOnly, _ := filterMacListWindows(raw, map[string]any{"on_screen_only": true})
	var strictParsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(strictOnly, &strictParsed); err != nil {
		t.Fatal(err)
	}
	if len(strictParsed.Structured.Windows) != 1 || strictParsed.Structured.Windows[0].WindowID != 14001 {
		t.Fatalf("expected explicit on_screen_only:true to keep only on-screen window 14001, got %+v", strictParsed.Structured.Windows)
	}

	if runtime.GOOS != "darwin" {
		return
	}

	// (b) Mock driver: window 14084 starts on Space 2 (is_on_screen=false, on_current_space=false),
	// switches to Space 1 once process-level bring_to_front({pid}) runs (or reopenMacApp runs when
	// pid was already frontmost).
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	var mu sync.Mutex
	var calls []string
	onSpace1 := false
	requireReopen := false
	reopenedCount := 0
	frontPID := 24701

	origFront := frontmostPID
	frontmostPID = func(context.Context) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return frontPID, nil
	}
	t.Cleanup(func() { frontmostPID = origFront })

	origReopen := reopenMacApp
	reopenMacApp = func(_ context.Context, pid int) bool {
		mu.Lock()
		defer mu.Unlock()
		reopenedCount++
		if pid == 74756 {
			onSpace1 = true
			frontPID = 74756
			return true
		}
		return false
	}
	t.Cleanup(func() { reopenMacApp = origReopen })

	origWait, origPoll := spaceSwitchWait, spaceSwitchPoll
	spaceSwitchWait = 120 * time.Millisecond
	spaceSwitchPoll = 10 * time.Millisecond
	t.Cleanup(func() {
		spaceSwitchWait = origWait
		spaceSwitchPoll = origPoll
	})

	origPanels := modalPanels
	modalPanels = func(context.Context, int) ([]modalPanel, error) { return nil, nil }
	t.Cleanup(func() { modalPanels = origPanels })

	isOwnBrowser := false
	origAgentChromePID := agentChromePID
	agentChromePID = func(context.Context, string) (int, string, error) {
		mu.Lock()
		defer mu.Unlock()
		if isOwnBrowser {
			return 74756, "", nil
		}
		return 0, "", nil
	}
	t.Cleanup(func() { agentChromePID = origAgentChromePID })

	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			mu.Lock()
			calls = append(calls, fmt.Sprintf("%s:wid=%v:dm=%v", req.Params.Name, req.Params.Arguments["window_id"], req.Params.Arguments["delivery_mode"]))
			curOnSpace1 := onSpace1
			curRequireReopen := requireReopen
			mu.Unlock()

			var reply map[string]any
			switch req.Params.Name {
			case "check_permissions":
				reply = map[string]any{"content": []any{}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
			case "list_windows":
				reply = map[string]any{
					"content": []any{},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{
								"window_id":        14084,
								"pid":              74756,
								"app_name":         "BambuStudio",
								"title":            "Bambu Studio",
								"layer":            0,
								"z_index":          200,
								"is_on_screen":     curOnSpace1,
								"minimized":        false,
								"on_current_space": curOnSpace1,
								"bounds":           map[string]any{"x": 0, "y": 25, "width": 1440, "height": 875},
							},
						},
					},
				}
			case "bring_to_front":
				if req.Params.Arguments["window_id"] == nil {
					mu.Lock()
					if !curRequireReopen {
						onSpace1 = true
						frontPID = 74756
					}
					mu.Unlock()
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Activated pid 74756"}}}
				} else if curOnSpace1 {
					mu.Lock()
					frontPID = 74756
					mu.Unlock()
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Focused window 14084"}}}
				} else {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "window 14084 is on another Space"}},
						"structuredContent": map[string]any{"code": "bring_to_front_exact_window_unverified"},
					}
				}
			case "click":
				if !curOnSpace1 {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "window 14084 is on another Space"}},
						"structuredContent": map[string]any{"code": "off_space_or_ax_unresolved", "effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked Bambu Studio"}}}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	c := &cuaSession{
		op:           &operation{manager: &Manager{}},
		client:       client,
		label:        "s",
		started:      true,
		desktopCheck: func() error { return nil },
	}
	c.recordMacVisibility(vis)

	// (c) resolveWindowID resolves other-Space window 14084 when no on-screen window exists.
	if wid, ok := c.resolveWindowID(t.Context(), 74756.0, true); !ok || wid != 14084 {
		t.Fatalf("expected resolveWindowID to pick other-Space window 14084, got wid=%v ok=%v", wid, ok)
	}

	// (d) finishInput emits _meta.window_other_space=true + _meta.window_ax_unresolved=true + window_auto_surface=true (NOT window_offscreen).
	c.setWindowAXUnresolved(14084.0, true)
	otherRead := json.RawMessage(`{"content":[{"type":"text","text":"window_id=14084 pid=74756 size=1440x875 elements=0"}]}`)
	finOut, finErr := c.finishInput(t.Context(), "get_window_state", map[string]any{"pid": 74756.0, "window_id": 14084.0, "include_accessibility_tree": false}, false, false, "", otherRead, nil)
	if finErr != nil || !strings.Contains(string(finOut), `"window_other_space":true`) || !strings.Contains(string(finOut), `"window_ax_unresolved":true`) || !strings.Contains(string(finOut), `"window_auto_surface":true`) || strings.Contains(string(finOut), `"window_offscreen":true`) {
		t.Fatalf("expected _meta.window_other_space + window_ax_unresolved + window_auto_surface without window_offscreen, got %s err=%v", finOut, finErr)
	}

	// (d2) When user took over another app (leased=100, front=200), finishInput sets
	// window_auto_surface=false and bring_to_front with respect_user_focus=true refuses
	// with COMPUTER_USER_TOOK_OVER without activating or overwriting c.leased.
	c.leased = 100
	mu.Lock()
	frontPID = 200
	mu.Unlock()
	finTakeover, finTakeoverErr := c.finishInput(t.Context(), "get_window_state", map[string]any{"pid": 74756.0, "window_id": 14084.0, "include_accessibility_tree": false}, false, false, "", otherRead, nil)
	if finTakeoverErr != nil || !strings.Contains(string(finTakeover), `"window_auto_surface":false`) {
		t.Fatalf("expected window_auto_surface=false under user takeover, got %s err=%v", finTakeover, finTakeoverErr)
	}
	if _, _, _, btfTakeoverErr := c.sendInputDetailed(t.Context(), "bring_to_front", map[string]any{"pid": 74756.0, "window_id": 14084.0, "respect_user_focus": true, "session": "s"}, false, false); btfTakeoverErr == nil || !strings.Contains(btfTakeoverErr.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER for bring_to_front(respect_user_focus=true), got %v", btfTakeoverErr)
	}
	if c.leased != 100 {
		t.Fatalf("expected c.leased preserved at 100 after takeover refusal, got %d", c.leased)
	}
	c.leased = 0
	mu.Lock()
	frontPID = 24701
	mu.Unlock()

	// (e) needsFocus returns true for inputs targeting an other-Space window.
	if !c.needsFocus(t.Context(), "click", json.RawMessage(`{"pid":74756,"window_id":14084,"x":400,"y":200}`)) {
		t.Fatal("expected needsFocus=true for other-Space window 14084")
	}

	// (f) bring_to_front({pid: 74756, window_id: 14084}) activates at process level first,
	// waits for Space switch, then verifies exact window 14084 and clears otherSpace/axUnresolved.
	btfRes, _, _, btfErr := c.sendInputDetailed(t.Context(), "bring_to_front", map[string]any{"pid": 74756.0, "window_id": 14084.0, "session": "s"}, false, false)
	if btfErr != nil || failed(btfRes) || !strings.Contains(string(btfRes), "Focused window 14084") {
		t.Fatalf("expected cross-Space bring_to_front to succeed, res=%s err=%v", btfRes, btfErr)
	}
	if c.isWindowOtherSpace(14084.0) || c.isWindowAXUnresolved(14084.0) {
		t.Fatal("expected otherSpace and axUnresolved cleared after bring_to_front succeeded")
	}

	// (g) When app is ALREADY frontmost on Space 2 (user swiped back to Space 1),
	// focusApp falls back to reopenMacApp and brings window 14084 on-screen instead of aborting.
	mu.Lock()
	onSpace1 = false
	requireReopen = true
	frontPID = 74756
	reopenedCount = 0
	calls = nil
	mu.Unlock()
	c.recordMacVisibility(vis)

	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)
	clickRes, activated, _, clickErr := c.sendInputDetailed(focusedCtx, "click", map[string]any{"pid": 74756.0, "window_id": 14084.0, "x": 400.0, "y": 200.0, "session": "s"}, false, false)
	if clickErr != nil || failed(clickRes) || !activated || !strings.Contains(string(clickRes), "Clicked Bambu Studio") {
		t.Fatalf("expected off-Space click to switch Spaces via reopenMacApp and succeed, activated=%v res=%s err=%v", activated, clickRes, clickErr)
	}
	mu.Lock()
	gotReopens := reopenedCount
	mu.Unlock()
	if gotReopens != 1 {
		t.Fatalf("expected exactly 1 reopenMacApp fallback call, got %d", gotReopens)
	}

	// (h) If macOS refuses to switch Spaces (e.g., auto-swoosh disabled), focusApp fails cleanly
	// with COMPUTER_WINDOW_OFF_SPACE instead of looping or claiming hidden/minimized.
	mu.Lock()
	onSpace1 = false
	requireReopen = true
	frontPID = 74756
	mu.Unlock()
	reopenMacApp = func(context.Context, int) bool { return false }
	c.recordMacVisibility(vis)
	if err := c.focusApp(focusedCtx, "click", map[string]any{"pid": 74756.0, "window_id": 14084.0, "delivery_mode": "foreground"}); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_OFF_SPACE") {
		t.Fatalf("expected COMPUTER_WINDOW_OFF_SPACE when Space never switches, got %v", err)
	}

	// (i) Linger's shared everyday browser window must NEVER emit window_other_space
	// auto-surface or switch Spaces automatically, returning COMPUTER_WINDOW_OCCLUDED instead.
	origOccDelay := windowOcclusionRecheckDelay
	windowOcclusionRecheckDelay = time.Millisecond
	t.Cleanup(func() { windowOcclusionRecheckDelay = origOccDelay })
	mu.Lock()
	isOwnBrowser = true
	onSpace1 = false
	mu.Unlock()
	c.op.manager.setSharedWindowDetails("com.google.Chrome", "Chrome", 74756, 14084, "example.com", true, true)
	c.recordMacVisibility(vis)
	agentFin, agentFinErr := c.finishInput(t.Context(), "get_window_state", map[string]any{"pid": 74756.0, "window_id": 14084.0, "include_accessibility_tree": false}, false, false, "", otherRead, nil)
	if agentFinErr != nil || strings.Contains(string(agentFin), `"window_other_space"`) || !strings.Contains(string(agentFin), `"COMPUTER_WINDOW_OCCLUDED"`) {
		t.Fatalf("expected shared browser to emit COMPUTER_WINDOW_OCCLUDED without window_other_space, got %s err=%v", agentFin, agentFinErr)
	}
	if _, _, _, agentBtfErr := c.sendInputDetailed(t.Context(), "bring_to_front", map[string]any{"pid": 74756.0, "window_id": 14084.0, "session": "s"}, false, true); agentBtfErr == nil || !strings.Contains(agentBtfErr.Error(), "COMPUTER_WINDOW_OCCLUDED") {
		t.Fatalf("expected COMPUTER_WINDOW_OCCLUDED on bring_to_front for off-Space shared browser, got %v", agentBtfErr)
	}
	if err := c.bringOtherSpaceWindowOnScreen(t.Context(), 74756, 14084); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_OCCLUDED") {
		t.Fatalf("expected COMPUTER_WINDOW_OCCLUDED for shared browser, got %v", err)
	}
}

func TestMacMultiSpaceMultiWindowAndRunActionsEscalation(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-only test")
	}
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	var mu sync.Mutex
	onSpace1 := false
	minimized14084 := false
	frontPID := 100
	raised14084 := false
	restoredToPID := 0

	origFront := frontmostPID
	frontmostPID = func(context.Context) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return frontPID, nil
	}
	t.Cleanup(func() { frontmostPID = origFront })

	origActivate := activateAppPID
	activateAppPID = func(_ context.Context, pid int) {
		mu.Lock()
		restoredToPID = pid
		frontPID = pid
		mu.Unlock()
	}
	t.Cleanup(func() { activateAppPID = origActivate })

	origAgentChromePID := agentChromePID
	agentChromePID = func(context.Context, string) (int, string, error) { return 0, "", nil }
	t.Cleanup(func() { agentChromePID = origAgentChromePID })

	origPanels := modalPanels
	modalPanels = func(context.Context, int) ([]modalPanel, error) { return nil, nil }
	t.Cleanup(func() { modalPanels = origPanels })

	origWait, origPoll := spaceSwitchWait, spaceSwitchPoll
	spaceSwitchWait = 120 * time.Millisecond
	spaceSwitchPoll = 10 * time.Millisecond
	t.Cleanup(func() {
		spaceSwitchWait = origWait
		spaceSwitchPoll = origPoll
	})

	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			mu.Lock()
			curOn := onSpace1
			curMin := minimized14084
			mu.Unlock()
			var reply map[string]any
			switch req.Params.Name {
			case "check_permissions":
				reply = map[string]any{"content": []any{}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
			case "list_windows":
				reply = map[string]any{
					"content": []any{},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 14090, "pid": 74756, "app_name": "BambuStudio", "title": "Sibling", "layer": 0, "z_index": 250, "is_on_screen": curOn, "minimized": false, "on_current_space": curOn, "bounds": map[string]any{"x": 0, "y": 25, "width": 1200, "height": 800}},
							{"window_id": 14084, "pid": 74756, "app_name": "BambuStudio", "title": "Target", "layer": 0, "z_index": 200, "is_on_screen": curOn && !curMin, "minimized": curMin, "on_current_space": curOn, "bounds": map[string]any{"x": 0, "y": 25, "width": 1440, "height": 875}},
						},
					},
				}
			case "bring_to_front":
				mu.Lock()
				if req.Params.Arguments["window_id"] == nil {
					onSpace1 = true
					frontPID = 74756
				} else if req.Params.Arguments["window_id"] == 14084.0 && onSpace1 {
					raised14084 = true
					frontPID = 74756
				}
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			case "click":
				if !curOn {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "window 14084 is on another Space"}},
						"structuredContent": map[string]any{"code": "off_space_or_ax_unresolved", "effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked target"}}}
				}
			case "get_window_state":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "window_id=14084 pid=74756 elements=1 snapshot_id=s1\n- [0] AXButton \"Slice\""}}, "structuredContent": map[string]any{"snapshot_id": "s1"}}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	c := &cuaSession{
		op:           &operation{manager: mgr},
		client:       client,
		label:        "s",
		started:      true,
		permitted:    true,
		leased:       100,
		desktopCheck: func() error { return nil },
	}
	focusedCtx := context.WithValue(t.Context(), focusHeld{}, true)

	// (1) Multi-window Space 2: target window 14084 sits behind sibling 14090 (z=250).
	// focusApp switches Space, raises exact window 14084, and updates c.leased=74756.
	if err := c.focusApp(focusedCtx, "click", map[string]any{"pid": 74756.0, "window_id": 14084.0, "delivery_mode": "foreground"}); err != nil {
		t.Fatalf("expected multi-window Space-2 focusApp to succeed, got %v", err)
	}
	mu.Lock()
	gotRaised := raised14084
	mu.Unlock()
	if !gotRaised || c.leased != 74756 {
		t.Fatalf("expected window 14084 raised and c.leased=74756, raised=%v leased=%d", gotRaised, c.leased)
	}

	// (2) Mid-batch runActions Space-switch escalation must cancel restoreFocusIfStolen
	// so macOS is not yanked back to prior app 100 on Space 1.
	mu.Lock()
	onSpace1 = false
	frontPID = 100
	restoredToPID = 0
	mu.Unlock()
	c.leased = 100
	c.focus = nil
	c.otherSpace = nil // stale cache: window moved to Space 2 after last list_windows
	batchArgs := json.RawMessage(`{"actions":[{"tool":"click","pid":74756,"window_id":14084,"x":400,"y":200}]}`)
	batchRes, batchErr := c.runActions(focusedCtx, batchArgs)
	if batchErr != nil || failed(batchRes) {
		t.Fatalf("expected runActions mid-batch Space escalation to succeed, res=%s err=%v", batchRes, batchErr)
	}
	mu.Lock()
	gotRestored := restoredToPID
	mu.Unlock()
	if gotRestored != 0 {
		t.Fatalf("runActions must not restore focus back to prior app %d after foreground escalation", gotRestored)
	}

	// (3) Minimized window cached as otherSpace exits immediately instead of reporting COMPUTER_WINDOW_OFF_SPACE.
	mu.Lock()
	onSpace1 = false
	minimized14084 = true
	mu.Unlock()
	if err := c.bringOtherSpaceWindowOnScreen(t.Context(), 74756, 14084); err == nil || !strings.Contains(err.Error(), "minimized or hidden") {
		t.Fatalf("expected immediate minimized/hidden error, got %v", err)
	}

	// (4) bring_to_front({respect_user_focus:true}) on a modal/floating panel must still
	// enforce COMPUTER_USER_TOOK_OVER before the isModalPanel early return and strip respect_user_focus.
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return []modalPanel{{WindowID: 14099, Title: "Send", Layer: modalPanelLayer, Width: 500, Height: 400}}, nil
	}
	mu.Lock()
	frontPID = 200
	mu.Unlock()
	c.leased = 100
	modalArgs := map[string]any{"pid": 74756.0, "window_id": 14099.0, "respect_user_focus": true, "session": "s"}
	if _, _, _, err := c.sendInputDetailed(t.Context(), "bring_to_front", modalArgs, false, false); err == nil || !strings.Contains(err.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER on modal panel bring_to_front(respect_user_focus=true), got %v", err)
	}
	if _, leaked := modalArgs["respect_user_focus"]; leaked {
		t.Fatalf("expected respect_user_focus stripped before dispatch, got %+v", modalArgs)
	}
}

func TestMacSmallModelErgonomicsSliderRangeTextAreaFocusAndWindowless(t *testing.T) {
	// (1) Cross-platform: cleanWindowStateResult annotates AXSlider current value
	// and min..max range, computePixelScale uses actual pixel ratio, snapshotRows
	// drops stale centers on resized no_change, and logicalScales stays isolated
	// from coordScales on wide (>1366pt) windows.
	rawSliderState := json.RawMessage(`{
		"content": [{"type":"text","text":"window_id=15346 pid=20528 elements=4 snapshot_id=s01\n- [0] AXWindow \"Adjust Color\"\n  - [2] AXSlider [id=_NS:340 actions=[increment,decrement]]\n  - [6] AXSlider [id=_NS:224 actions=[increment,decrement]]\n  - [7] AXSlider \"Volume\" [actions=[increment,decrement]]"}],
		"structuredContent": {
			"window_bounds": {"x": 100, "y": 100, "width": 328, "height": 540},
			"elements": [
				{"element_index": 2, "role": "AXSlider", "value": "0", "min": -2, "max": 2},
				{"element_index": 6, "role": "AXSlider", "value": "1", "min": 0, "max": 2},
				{"element_index": 7, "role": "AXSlider", "label": "Volume", "value": 50, "min": 0, "max": 100}
			]
		}
	}`)
	cleaned := string(cleanWindowStateResult(rawSliderState, true))
	for _, want := range []string{
		`[2] AXSlider = \"0\" [id=_NS:340 actions=[increment,decrement] range=-2..2]`,
		`[6] AXSlider = \"1\" [id=_NS:224 actions=[increment,decrement] range=0..2]`,
		`[7] AXSlider \"Volume\" = \"50\" [actions=[increment,decrement] range=0..100]`,
	} {
		if !strings.Contains(cleaned, want) {
			t.Fatalf("expected slider annotation %q in %s", want, cleaned)
		}
	}
	if sx, sy, ok := computePixelScale(&cuaWindowBounds{Width: 1000, Height: 600}, 1366, 820, 2.0); !ok || math.Abs(sx-1.366) > 1e-6 || math.Abs(sy-(820.0/600.0)) > 1e-6 {
		t.Fatalf("expected actual ratio scale, got sx=%v sy=%v ok=%v", sx, sy, ok)
	}
	var snapGen atomic.Uint64
	snapRows := newSnapshotRows(&snapGen)
	snapRows.record(windowRead{
		Snapshot:     "s01",
		PID:          10760,
		Window:       15305,
		WindowBounds: &cuaWindowBounds{X: 100, Y: 80, Width: 600, Height: 500},
		Elements: []cuaElementRecord{{
			ElementIndex: 1,
			Role:         "AXTextArea",
			Frame: &struct {
				X float64 `json:"x"`
				Y float64 `json:"y"`
				W float64 `json:"w"`
				H float64 `json:"h"`
			}{X: 110, Y: 120, W: 580, H: 400},
		}},
	})
	snapRows.record(windowRead{Snapshot: "s02", PID: 10760, Window: 15305, Status: "no_change", Since: "s01", WindowBounds: &cuaWindowBounds{X: 100, Y: 80, Width: 900, Height: 500}})
	if _, _, _, _, _, _, ok := snapRows.elementCenter("s02:1"); ok {
		t.Fatalf("resized no_change must drop stale cached element centers")
	}
	// Wide (>1366pt) window: 1600x900 logical -> 1366x768 normalized screenshot (coordScales)
	// vs 2x logical->physical (logicalScales) must never cross-contaminate in either order,
	// and resizing beyond 2pt automatically invalidates logicalScales.
	scaleSess := &cuaSession{}
	scaleSess.setCoordScale(42.0, 9001.0, windowCoordScale{scaleX: 3200.0 / 1366.0, scaleY: 1800.0 / 768.0})
	if _, _, ok := scaleSess.logicalScaleFor(42.0, 9001.0, 1600, 900); ok {
		t.Fatal("logicalScaleFor must not read coordScales")
	}
	scaleSess.setLogicalScale(42.0, 9001.0, logicalWindowScale{scaleX: 2.0, scaleY: 2.0, winW: 1600, winH: 900})
	if cs, ok := scaleSess.coordScaleFor(42.0, 9001.0); !ok || math.Abs(cs.scaleX-(3200.0/1366.0)) > 1e-6 {
		t.Fatalf("setLogicalScale polluted coordScales: got %+v ok=%v", cs, ok)
	}
	wideClick := map[string]any{"pid": 42.0, "window_id": 9001.0, "x": 683.0, "y": 384.0}
	scaleSess.scalePointerArgs("click", wideClick)
	if wideClick["x"] != 1600.0 || wideClick["y"] != 900.0 {
		t.Fatalf("scalePointerArgs must use coordScales (not logicalScales), got x=%v y=%v", wideClick["x"], wideClick["y"])
	}
	if sx, sy, ok := scaleSess.logicalScaleFor(42.0, 9001.0, 1601, 899); !ok || sx != 2.0 || sy != 2.0 {
		t.Fatalf("logicalScaleFor within 2pt tolerance failed: sx=%v sy=%v ok=%v", sx, sy, ok)
	}
	if _, _, ok := scaleSess.logicalScaleFor(42.0, 9001.0, 1200, 900); ok {
		t.Fatal("logicalScaleFor must invalidate automatically on >2pt resize")
	}

	if runtime.GOOS != "darwin" {
		return
	}

	// Wire up mock MCP driver to test:
	// (2) -25206 on AXTextArea -> coordinate click fallback + screenshot registration + 2x Retina scale + resize fail-closed
	// (3) windowless bring_to_front({pid}) activation + dead pid refusal + respect_user_focus guard
	// (4) windowless invoke_menu({pid, path}) immediate COMPUTER_INPUT_NOT_SENT
	// (5) bring_to_front surfaces visible floating panels
	// (6) empty elements=0 get_window_state marks _meta.window_closed=true when window is gone
	origFront := frontmostPID
	origActivate := activateAppPID
	origModal := modalPanels
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origAgentChrome := agentChromePID
	origEveryday := everydayChromePID
	t.Cleanup(func() {
		frontmostPID = origFront
		activateAppPID = origActivate
		modalPanels = origModal
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		agentChromePID = origAgentChrome
		everydayChromePID = origEveryday
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})

	var mu sync.Mutex
	frontPID := 100
	windowlessAlive := true
	hasOpenWindows := true
	unhideOnActivate := false
	hasFloatingPanel := false
	modalPanelsFail := false
	hasScreenshotFrame := false
	resizedOnReg := false
	invalidFrameOnReg := false
	var clickCoords [][2]float64
	var activatedPIDs []int

	frontmostPID = func(context.Context) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return frontPID, nil
	}
	activateAppPID = func(_ context.Context, pid int) {
		mu.Lock()
		activatedPIDs = append(activatedPIDs, pid)
		frontPID = pid
		if unhideOnActivate {
			hasOpenWindows = true
		}
		mu.Unlock()
	}
	lookupPIDStart = func(_ context.Context, pid int) (string, error) {
		mu.Lock()
		alive := windowlessAlive
		mu.Unlock()
		if pid == 10760 && !alive {
			return "", errors.New("no such process")
		}
		return "Mon Dec 02 10:00:00 2026", nil
	}
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		mu.Lock()
		alive := windowlessAlive
		mu.Unlock()
		if pid == 10760 && alive {
			return "com.apple.TextEdit", "TextEdit", true
		}
		if pid == 88 {
			return "com.apple.Notes", "Notes", true
		}
		if pid == 20528 {
			return "com.apple.Preview", "Preview", true
		}
		return "", "", false
	}
	modalPanels = func(_ context.Context, pid int) ([]modalPanel, error) {
		mu.Lock()
		showPanel := hasFloatingPanel
		failPanel := modalPanelsFail
		mu.Unlock()
		if failPanel {
			return nil, errors.New("osascript timeout")
		}
		if pid == 20528 && showPanel {
			return []modalPanel{{WindowID: 15346, Title: "Adjust Color - sample.png", Layer: floatingPanelLayer, Width: 328, Height: 540}}, nil
		}
		return nil, nil
	}
	agentChromePID = func(context.Context, string) (int, string, error) { return 0, "", nil }
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", nil }

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			mu.Lock()
			openWin := hasOpenWindows
			shotReg := hasScreenshotFrame
			resized := resizedOnReg
			invalidFrame := invalidFrameOnReg
			mu.Unlock()
			var res any
			switch req.Params.Name {
			case "check_permissions":
				res = map[string]any{"structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
			case "list_windows":
				if !openWin {
					res = map[string]any{"content": []any{map[string]any{"type": "text", "text": "Listed 0 windows."}}, "structuredContent": map[string]any{"windows": []any{}}}
				} else {
					res = map[string]any{"content": []any{map[string]any{"type": "text", "text": "Listed 1 window."}}, "structuredContent": map[string]any{"windows": []any{
						map[string]any{"window_id": 15305, "pid": 10760, "app_name": "TextEdit", "title": "Untitled", "layer": 0, "z_index": 200, "is_on_screen": true, "on_current_space": true, "bounds": map[string]any{"x": 100, "y": 80, "width": 600, "height": 500}},
					}}}
				}
			case "get_window_state":
				if req.Params.Arguments["include_accessibility_tree"] == false {
					mu.Lock()
					hasScreenshotFrame = !invalidFrame
					mu.Unlock()
					w := 600.0
					if resized {
						w = 900.0
					}
					sc := map[string]any{
						"window_bounds":     map[string]any{"x": 100, "y": 80, "width": w, "height": 500},
						"screenshot_scale":  2.0,
						"screenshot_width":  int(w * 2),
						"screenshot_height": 1000,
					}
					if invalidFrame {
						sc["screenshot_frame_valid"] = false
					}
					res = map[string]any{
						"content":           []any{map[string]any{"type": "text", "text": "window_id=15305 pid=10760"}},
						"structuredContent": sc,
					}
				} else if req.Params.Arguments["window_id"] == 15290.0 {
					res = map[string]any{
						"content":           []any{map[string]any{"type": "text", "text": "window_id=15290 pid=10760 size=900x448 elements=0\n\n"}},
						"structuredContent": map[string]any{"element_count": 0},
					}
				} else {
					res = map[string]any{
						"content": []any{map[string]any{"type": "text", "text": "window_id=15305 pid=10760 elements=2 snapshot_id=s01\n- [0] AXWindow \"Untitled\"\n  - [1] AXTextArea [id=First Text View]"}},
						"structuredContent": map[string]any{
							"snapshot_id":   "s01",
							"pid":           10760,
							"window_id":     15305,
							"tree_markdown": "- [0] AXWindow \"Untitled\"\n  - [1] AXTextArea [id=First Text View]",
							"window_bounds": map[string]any{"x": 100, "y": 80, "width": 600, "height": 500},
							"elements": []any{
								map[string]any{"element_index": 1, "role": "AXTextArea", "frame": map[string]any{"x": 110, "y": 120, "w": 580, "h": 400}},
							},
						},
					}
				}
			case "click":
				if req.Params.Arguments["element_token"] != nil {
					res = map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "AX action failed: AXUIElementPerformAction(AXPress) returned -25206"}}}
				} else if !shotReg {
					res = map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "No screenshot frame for window 15305"}}}
				} else {
					x, _ := asFloat64(req.Params.Arguments["x"])
					y, _ := asFloat64(req.Params.Arguments["y"])
					mu.Lock()
					clickCoords = append(clickCoords, [2]float64{x, y})
					mu.Unlock()
					res = map[string]any{"content": []any{map[string]any{"type": "text", "text": "Posted click to pid 10760"}}}
				}
			case "bring_to_front":
				if req.Params.Arguments["pid"] == 20528.0 {
					mu.Lock()
					frontPID = 20528
					mu.Unlock()
					res = map[string]any{"content": []any{map[string]any{"type": "text", "text": "Brought pid 20528 to front."}}}
				} else {
					res = map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "No eligible top-level windows found for pid 10760."}}}
				}
			default:
				res = map[string]any{"content": []any{map[string]any{"type": "text", "text": "ok"}}}
			}
			raw, _ := json.Marshal(res)
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": json.RawMessage(raw)})
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	var gen atomic.Uint64
	c := &cuaSession{
		op:           &operation{manager: mgr},
		client:       client,
		label:        "s",
		started:      true,
		permitted:    true,
		leased:       100,
		snapshots:    newSnapshotRows(&gen),
		desktopCheck: func() error { return nil },
	}
	client.setObserve(c.snapshots.observe)

	// (2a) Observe TextEdit window (recording AXTextArea center at rel=(300,240)), then click(s01:1):
	// AXPress -25206 falls back to screenshot registration (2x Retina) + center click at (600, 480).
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":10760,"window_id":15305}`)); err != nil {
		t.Fatalf("get_window_state failed: %v", err)
	}
	clickRes, clickErr := c.call(t.Context(), "click", json.RawMessage(`{"pid":10760,"window_id":15305,"element_token":"s01:1"}`))
	if clickErr != nil || failed(clickRes) {
		t.Fatalf("expected -25206 AXTextArea click to fall back to center coordinate click, res=%s err=%v", clickRes, clickErr)
	}
	mu.Lock()
	gotCoords := append([][2]float64(nil), clickCoords...)
	mu.Unlock()
	if len(gotCoords) != 1 || gotCoords[0] != [2]float64{600, 480} {
		t.Fatalf("expected 2x Retina center click at (600, 480), got %v", gotCoords)
	}
	// (2a-2) Persist c.logicalScales across subsequent text-only reads on the same 2x Retina window
	// without polluting c.coordScales: 2nd click WITHOUT resetting hasScreenshotFrame must still click
	// (600, 480), never half-scale (300, 240).
	if sx, sy, ok := c.logicalScaleFor(10760.0, 15305.0, 600, 500); !ok || sx != 2 || sy != 2 {
		t.Fatalf("expected persisted 2x logicalScale, got sx=%v sy=%v ok=%v", sx, sy, ok)
	}
	if cs, ok := c.coordScaleFor(10760.0, 15305.0); ok {
		t.Fatalf("registerFrame must not pollute coordScales, got %+v", cs)
	}
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":10760,"window_id":15305}`)); err != nil {
		t.Fatalf("2nd get_window_state failed: %v", err)
	}
	click2Res, click2Err := c.call(t.Context(), "click", json.RawMessage(`{"pid":10760,"window_id":15305,"element_token":"s01:1"}`))
	if click2Err != nil || failed(click2Res) {
		t.Fatalf("expected 2nd -25206 click to reuse persisted 2x scale, res=%s err=%v", click2Res, click2Err)
	}
	mu.Lock()
	gotCoords = append([][2]float64(nil), clickCoords...)
	mu.Unlock()
	if len(gotCoords) != 2 || gotCoords[1] != [2]float64{600, 480} {
		t.Fatalf("expected 2nd click at 2x (600, 480), got %v", gotCoords)
	}
	// (2a-3) Post-scale resize invalidates cached logicalScale automatically (without
	// manually clearing the cache): record a resized snapshot (750x500 != cached 600x500)
	// so logicalScaleFor misses and re-runs registerFrame, which then sees 900x500 != 750x500
	// and fails closed with the original -25206 error.
	c.snapshots.record(windowRead{
		Snapshot:     "s03",
		PID:          10760,
		Window:       15305,
		WindowBounds: &cuaWindowBounds{X: 100, Y: 80, Width: 750, Height: 500},
		Elements: []cuaElementRecord{{
			ElementIndex: 1,
			Role:         "AXTextArea",
			Frame: &struct {
				X float64 `json:"x"`
				Y float64 `json:"y"`
				W float64 `json:"w"`
				H float64 `json:"h"`
			}{X: 110, Y: 120, W: 580, H: 400},
		}},
		Tree: "- [0] AXWindow \"Untitled\"\n  - [1] AXTextArea [id=First Text View]",
	})
	mu.Lock()
	hasScreenshotFrame = false
	resizedOnReg = true
	clickCoords = nil
	mu.Unlock()
	autoResizedRes, autoResizedErr := c.call(t.Context(), "click", json.RawMessage(`{"pid":10760,"window_id":15305,"element_token":"s03:1"}`))
	if autoResizedErr != nil || !failed(autoResizedRes) || !strings.Contains(string(autoResizedRes), "-25206") {
		t.Fatalf("expected post-scale resize to bypass cached logicalScale without manual clear, res=%s err=%v", autoResizedRes, autoResizedErr)
	}

	// (2b) Resize fail-closed & screenshot_frame_valid=false fail-closed.
	c.setLogicalScale(10760.0, 15305.0, logicalWindowScale{})
	mu.Lock()
	hasScreenshotFrame = false
	resizedOnReg = true
	clickCoords = nil
	mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":10760,"window_id":15305}`)); err != nil {
		t.Fatalf("get_window_state failed: %v", err)
	}
	resizedRes, resizedErr := c.call(t.Context(), "click", json.RawMessage(`{"pid":10760,"window_id":15305,"element_token":"s01:1"}`))
	if resizedErr != nil || !failed(resizedRes) || !strings.Contains(string(resizedRes), "-25206") {
		t.Fatalf("expected resized window to fail closed with original -25206 error, res=%s err=%v", resizedRes, resizedErr)
	}
	mu.Lock()
	resizedOnReg = false
	invalidFrameOnReg = true
	mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":10760,"window_id":15305}`)); err != nil {
		t.Fatalf("get_window_state failed: %v", err)
	}
	invalidRes, invalidErr := c.call(t.Context(), "click", json.RawMessage(`{"pid":10760,"window_id":15305,"element_token":"s01:1"}`))
	if invalidErr != nil || !failed(invalidRes) || !strings.Contains(string(invalidRes), "-25206") {
		t.Fatalf("expected screenshot_frame_valid=false to fail closed, res=%s err=%v", invalidRes, invalidErr)
	}
	mu.Lock()
	invalidFrameOnReg = false
	resizedClicks := len(clickCoords)
	mu.Unlock()
	if resizedClicks != 0 {
		t.Fatalf("must not click stale or unverified coordinates, got %d clicks", resizedClicks)
	}

	// (3) Windowless macOS app: respect_user_focus enforces COMPUTER_USER_TOOK_OVER,
	// normal bring_to_front activates via activateAppPID, sets c.leased,
	// hidden-window un-hide does not falsely claim "(0 open windows)",
	// and invoke_menu({pid, path}) refuses cleanly with cmd+n guidance.
	mu.Lock()
	hasOpenWindows = false
	frontPID = 200
	mu.Unlock()
	c.leased = 100
	if _, _, _, tookOverErr := c.sendInputDetailed(t.Context(), "bring_to_front", map[string]any{"pid": 10760.0, "respect_user_focus": true, "session": "s"}, false, false); tookOverErr == nil || !strings.Contains(tookOverErr.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER on windowless bring_to_front(respect_user_focus=true), got %v", tookOverErr)
	}
	mu.Lock()
	frontPID = 100
	mu.Unlock()
	btfRes, btfErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":10760}`))
	if btfErr != nil || failed(btfRes) || !strings.Contains(string(btfRes), "Activated windowless app pid 10760") || c.leased != 10760 {
		t.Fatalf("expected windowless bring_to_front success + lease update, res=%s err=%v leased=%d", btfRes, btfErr, c.leased)
	}
	if _, invErr := c.call(t.Context(), "invoke_menu", json.RawMessage(`{"pid":10760,"path":["File","New"]}`)); invErr == nil || !errors.Is(invErr, errNotSent) || !strings.Contains(invErr.Error(), "no visible open windows") {
		t.Fatalf("expected windowless invoke_menu COMPUTER_INPUT_NOT_SENT, got %v", invErr)
	}
	// Hidden app whose window resurfaces on activateAppPID must NOT claim "(0 open windows)".
	mu.Lock()
	hasOpenWindows = false
	unhideOnActivate = true
	frontPID = 100
	mu.Unlock()
	unhideRes, unhideErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":10760}`))
	if unhideErr != nil || failed(unhideRes) || strings.Contains(string(unhideRes), "0 open windows") || !strings.Contains(string(unhideRes), "1 window(s) now available") {
		t.Fatalf("expected un-hidden app to report available windows instead of 0 open windows, res=%s err=%v", unhideRes, unhideErr)
	}
	mu.Lock()
	unhideOnActivate = false
	hasOpenWindows = false
	mu.Unlock()
	// Dead pid must NOT falsely succeed on windowless bring_to_front.
	mu.Lock()
	windowlessAlive = false
	frontPID = 100
	mu.Unlock()
	deadRes, deadErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":10760}`))
	if deadErr != nil || !failed(deadRes) {
		t.Fatalf("expected dead pid bring_to_front to keep failure, res=%s err=%v", deadRes, deadErr)
	}

	// (4) bring_to_front surfaces visible floating utility panel (e.g. Preview Adjust Color).
	mu.Lock()
	hasFloatingPanel = true
	mu.Unlock()
	c.panelKnown = map[int]map[float64]bool{20528: {}}
	previewBtf, previewErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":20528,"window_id":15335}`))
	if previewErr != nil || failed(previewBtf) || !strings.Contains(string(previewBtf), `NEW_FLOATING_PANEL window_id=15346 title=\"Adjust Color - sample.png\"`) {
		t.Fatalf("expected NEW_FLOATING_PANEL on bring_to_front, res=%s err=%v", previewBtf, previewErr)
	}

	// (5) Empty elements=0 get_window_state for closed window 15290 attaches _meta.window_closed=true,
	// while a modalPanels lookup error fails closed (must NOT mark _meta.window_closed=true).
	mu.Lock()
	modalPanelsFail = true
	mu.Unlock()
	unverifiedClosed, unverifiedErr := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":10760,"window_id":15290}`))
	if unverifiedErr != nil || strings.Contains(string(unverifiedClosed), `"window_closed":true`) {
		t.Fatalf("modalPanels failure must fail closed and not mark window_closed, res=%s err=%v", unverifiedClosed, unverifiedErr)
	}
	mu.Lock()
	modalPanelsFail = false
	mu.Unlock()
	closedRes, closedErr := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":10760,"window_id":15290}`))
	if closedErr != nil || !strings.Contains(string(closedRes), `"window_closed":true`) || !strings.Contains(string(closedRes), "window 15290 is no longer open") {
		t.Fatalf("expected _meta.window_closed=true on closed empty window, res=%s err=%v", closedRes, closedErr)
	}

	// (6) Backgrounded windowless app hotkey({pid, keys: ["cmd","n"]}) activates via
	// shared activateWindowlessApp inside focusApp instead of failing on cua-driver's
	// "No eligible top-level windows found" error.
	mu.Lock()
	windowlessAlive = true
	hasOpenWindows = false
	unhideOnActivate = false
	frontPID = 100
	activatedPIDs = nil
	mu.Unlock()
	c.mu.Lock()
	c.leased = 100
	c.desktop = true
	c.mu.Unlock()
	hkRes, hkErr := c.call(context.WithValue(t.Context(), focusHeld{}, true), "hotkey", json.RawMessage(`{"pid":10760,"keys":["cmd","n"]}`))
	if hkErr != nil || failed(hkRes) {
		t.Fatalf("expected backgrounded windowless hotkey(cmd+n) to activate and succeed, res=%s err=%v", hkRes, hkErr)
	}
	mu.Lock()
	gotAct := append([]int(nil), activatedPIDs...)
	gotFront := frontPID
	mu.Unlock()
	activated10760 := false
	for _, p := range gotAct {
		if p == 10760 {
			activated10760 = true
		}
	}
	if gotFront != 10760 || !activated10760 {
		t.Fatalf("expected focusApp to activate windowless pid 10760, front=%d activated=%v", gotFront, gotAct)
	}

	// (7) Standalone non-focusHeld click refused with off_space_or_ax_unresolved
	// refreshes appWindows space visibility (updating c.otherSpace) without escalating
	// to focusApp.
	origProcCmd := processCommand
	t.Cleanup(func() { processCommand = origProcCmd })
	processCommand = func(ctx context.Context, pid int) (string, error) {
		if pid == 88 {
			return "/System/Applications/Notes.app/Contents/MacOS/Notes", nil
		}
		return origProcCmd(ctx, pid)
	}
	c4End, c4Srv := net.Pipe()
	c4Client := &mcpClient{stdin: c4End, stdout: c4End, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go c4Client.read()
	t.Cleanup(func() { _ = c4Srv.Close(); _ = c4End.Close(); <-c4Client.done })
	var c4BtfCalls atomic.Int32
	go func() {
		dec, enc := json.NewDecoder(c4Srv), json.NewEncoder(c4Srv)
		for {
			var req struct {
				ID     uint64
				Params struct {
					Name string `json:"name"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			var reply any
			switch req.Params.Name {
			case "click":
				reply = map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": "Background input refused (off_space_or_ax_unresolved)"}}, "structuredContent": map[string]any{"code": "off_space_or_ax_unresolved", "effect": "refused"}}
			case "list_windows":
				reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
					{"pid": 88, "window_id": 7777, "title": "OtherSpaceDoc", "layer": 0, "is_on_screen": false, "minimized": false, "on_current_space": false, "z_index": 50},
				}}}
			case "bring_to_front":
				c4BtfCalls.Add(1)
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	c4 := &cuaSession{
		op:           &operation{manager: mgr},
		client:       c4Client,
		label:        "s4",
		started:      true,
		permitted:    true,
		snapshots:    newSnapshotRows(&gen),
		desktopCheck: func() error { return nil },
	}
	noFocusRes, noFocusErr := c4.call(t.Context(), "click", json.RawMessage(`{"pid":88,"window_id":7777,"x":20,"y":20}`))
	if noFocusErr != nil || !failed(noFocusRes) {
		t.Fatalf("expected non-focusHeld refused click to stay refused without error, res=%s err=%v", noFocusRes, noFocusErr)
	}
	if !c4.isWindowOtherSpace(7777.0) || !c4.needsFocus(t.Context(), "click", json.RawMessage(`{"pid":88,"window_id":7777,"x":20,"y":20}`)) {
		t.Fatal("expected non-focusHeld off_space_or_ax_unresolved click to refresh appWindows, mark window 7777 otherSpace, and require focusGate on next call")
	}
	if c4BtfCalls.Load() != 0 {
		t.Fatalf("non-focusHeld click must not escalate to bring_to_front/focusApp, calls=%d", c4BtfCalls.Load())
	}

	// (8) End-to-end c.call("get_window_state") on an other-Space ax_window_unresolved
	// window skips the 400ms AX retry and screenshot-only capture (even if off-Space
	// capture would fail), emitting _meta.window_other_space=true and _meta.window_auto_surface=true;
	// AND a focusHeld pixel click on a newly minimized window does NOT escalate after
	// appWindows refreshes c.offscreen.
	c5End, c5Srv := net.Pipe()
	c5Client := &mcpClient{stdin: c5End, stdout: c5End, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go c5Client.read()
	t.Cleanup(func() { _ = c5Srv.Close(); _ = c5End.Close(); <-c5Client.done })
	var c5StateCalls, c5ShotCalls, c5BtfCalls atomic.Int32
	var c5Minimized atomic.Bool
	go func() {
		dec, enc := json.NewDecoder(c5Srv), json.NewEncoder(c5Srv)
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
			case "get_window_state":
				if req.Params.Arguments["include_accessibility_tree"] == false {
					c5ShotCalls.Add(1)
					reply = map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": "ScreenCaptureKit capture failed on inactive Space"}}}
				} else {
					c5StateCalls.Add(1)
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "window_id=14084 pid=88 elements=0"}},
						"structuredContent": map[string]any{"degraded_reason": "ax_window_unresolved"},
					}
				}
			case "list_windows":
				if c5Minimized.Load() {
					reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
						{"pid": 88, "window_id": 14088, "title": "MinimizedWin", "layer": 0, "is_on_screen": false, "minimized": true, "on_current_space": true, "z_index": 50},
					}}}
				} else {
					reply = map[string]any{"structuredContent": map[string]any{"windows": []map[string]any{
						{"pid": 88, "window_id": 14084, "title": "Bambu Space 2", "layer": 0, "is_on_screen": false, "minimized": false, "on_current_space": false, "z_index": 50},
					}}}
				}
			case "click":
				reply = map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": "Background input refused (off_space_or_ax_unresolved)"}}, "structuredContent": map[string]any{"code": "off_space_or_ax_unresolved", "effect": "refused"}}
			case "bring_to_front":
				c5BtfCalls.Add(1)
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	mu.Lock()
	frontPID = 100
	mu.Unlock()
	c5 := &cuaSession{
		op:           &operation{manager: mgr},
		client:       c5Client,
		label:        "s5",
		started:      true,
		permitted:    true,
		leased:       100,
		snapshots:    newSnapshotRows(&gen),
		desktopCheck: func() error { return nil },
	}
	osStateRes, osStateErr := c5.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":88,"window_id":14084}`))
	if osStateErr != nil || failed(osStateRes) || !strings.Contains(string(osStateRes), `"window_other_space":true`) || !strings.Contains(string(osStateRes), `"window_auto_surface":true`) {
		t.Fatalf("expected other-Space ax_window_unresolved read to emit window_other_space+window_auto_surface cleanly, res=%s err=%v", osStateRes, osStateErr)
	}
	if c5StateCalls.Load() != 1 || c5ShotCalls.Load() != 0 {
		t.Fatalf("expected 1 AX read and 0 screenshot fallbacks for other-Space window, got state=%d shot=%d", c5StateCalls.Load(), c5ShotCalls.Load())
	}
	// Newly minimized window with stale axUnresolved=true must NOT escalate pixel clicks to focusApp.
	c5Minimized.Store(true)
	c5.setWindowAXUnresolved(14088.0, true)
	minClickRes, minClickErr := c5.call(context.WithValue(t.Context(), focusHeld{}, true), "click", json.RawMessage(`{"pid":88,"window_id":14088,"x":40,"y":40}`))
	if minClickErr != nil || !failed(minClickRes) || c5BtfCalls.Load() != 0 || !c5.isWindowOffscreen(14088.0) {
		t.Fatalf("newly minimized pixel click must not escalate to focusApp, btf=%d offscreen=%v res=%s err=%v", c5BtfCalls.Load(), c5.isWindowOffscreen(14088.0), minClickRes, minClickErr)
	}
	// Degraded elements=0 AX read on a closed window whose screenshot-only fallback
	// returns isError=true must NOT clobber arguments["include_accessibility_tree"],
	// so finishInput still detects the closed window and emits _meta.window_closed=true.
	closedDegRes, closedDegErr := c5.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":88,"window_id":14099}`))
	if closedDegErr != nil || failed(closedDegRes) || !strings.Contains(string(closedDegRes), `"window_closed":true`) {
		t.Fatalf("expected degraded closed window with failing screenshot fallback to emit _meta.window_closed=true, res=%s err=%v", closedDegRes, closedDegErr)
	}
}

func TestMacOverlayEditableSetValueDateTimeClickAndFocusedBringToFront(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-only overlay editable and bring_to_front focus handling")
	}
	var mu sync.Mutex
	var (
		frontPID               = 55285
		everydayPID            = 0
		clickCoords            [][2]float64
		sentKeys               []string
		btfCalls               []map[string]any
		blockingModals         = false
		modalPanelsFail        = false
		failStartDesktop       = false
		switchFrontAfterCmdA   = false
		unlistedOverlayHeight  = 22.0
		unlistedOverlayAlpha   = 1.0
		unlistedOverlayAXUnres = false
		btfStructured          map[string]any
		displayInfoCalls       map[float64]int
		finderWindows          []map[string]any
	)
	origFront := frontmostPID
	origPanels := modalPanels
	origSettle := inputSettle
	origAgentChrome := agentChromePID
	origEverydayChrome := everydayChromePID
	origDisplayInfo := lookupWindowDisplayInfo
	t.Cleanup(func() {
		frontmostPID = origFront
		modalPanels = origPanels
		inputSettle = origSettle
		agentChromePID = origAgentChrome
		everydayChromePID = origEverydayChrome
		lookupWindowDisplayInfo = origDisplayInfo
	})
	inputSettle = 0
	frontmostPID = func(context.Context) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return frontPID, nil
	}
	modalPanels = func(_ context.Context, pid int) ([]modalPanel, error) {
		mu.Lock()
		defer mu.Unlock()
		if modalPanelsFail {
			return nil, errors.New("modalPanels probe failed")
		}
		if blockingModals && pid == 55285 {
			return []modalPanel{{WindowID: 16998, Layer: modalPanelLayer, Title: "Save", Width: 520, Height: 380}}, nil
		}
		return nil, nil
	}
	agentChromePID = func(context.Context, string) (int, string, error) { return 0, "", nil }
	everydayChromePID = func(context.Context) (int, string, error) {
		mu.Lock()
		defer mu.Unlock()
		return everydayPID, "Google Chrome", nil
	}
	lookupWindowDisplayInfo = func(_ context.Context, pid int, wid float64) (windowDisplayInfo, bool) {
		mu.Lock()
		h := unlistedOverlayHeight
		alpha := unlistedOverlayAlpha
		if displayInfoCalls == nil {
			displayInfoCalls = map[float64]int{}
		}
		displayInfoCalls[wid]++
		mu.Unlock()
		if pid == 55285 && wid == 16999 {
			return windowDisplayInfo{Found: true, OnScreen: true, Layer: 0, Alpha: alpha, Width: 220, Height: h}, true
		}
		if pid == 55285 && wid == 16850 {
			return windowDisplayInfo{Found: true, OnScreen: true, Layer: 0, Alpha: 1, Width: 520, Height: 340}, true
		}
		return windowDisplayInfo{}, false
	}

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			name := req.Params.Name
			args := req.Params.Arguments
			var reply map[string]any
			switch name {
			case "start_session":
				lbl, _ := args["session"].(string)
				if lbl == "" {
					lbl, _ = args["label"].(string)
				}
				mu.Lock()
				failDesk := failStartDesktop
				mu.Unlock()
				if failDesk && strings.HasSuffix(lbl, "-desktop") {
					reply = map[string]any{"structuredContent": map[string]any{"session": "wrong", "active": false}}
				} else {
					reply = map[string]any{"structuredContent": map[string]any{"session": lbl, "active": true}}
				}
			case "check_permissions":
				reply = map[string]any{"structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
			case "get_window_state":
				wid, _ := args["window_id"].(float64)
				switch wid {
				case 16778:
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "window_id=16778 pid=66389 elements=20 snapshot_id=s00000001\n\n- [0] AXWindow \"Calendar\"\n  - [17] AXDateTimeArea = \"2026/12/2\""}},
						"structuredContent": map[string]any{
							"snapshot_id":       "s00000001",
							"pid":               66389,
							"window_id":         16778,
							"tree_markdown":     "- [0] AXWindow \"Calendar\"\n  - [17] AXDateTimeArea = \"2026/12/2\"",
							"window_bounds":     map[string]any{"x": 100, "y": 50, "width": 500, "height": 400},
							"screenshot_scale":  2.0,
							"screenshot_width":  1000,
							"screenshot_height": 800,
							"elements": []map[string]any{
								{"element_index": 17, "role": "AXDateTimeArea", "frame": map[string]any{"x": 220, "y": 140, "w": 120, "h": 24}},
							},
						},
					}
				case 16999:
					mu.Lock()
					unres := unlistedOverlayAXUnres
					mu.Unlock()
					if unres {
						reply = map[string]any{
							"content":           []map[string]string{{"type": "text", "text": "window_id=16999 pid=55285 elements=0"}},
							"structuredContent": map[string]any{"degraded_reason": "ax_window_unresolved"},
						}
					} else {
						reply = map[string]any{
							"content":           []map[string]string{{"type": "text", "text": "window_id=16999 pid=55285 elements=3\n- [0] AXButton \"OK\""}},
							"structuredContent": map[string]any{"snapshot_id": "s00000099", "pid": 55285, "window_id": 16999},
						}
					}
				case 16850:
					reply = map[string]any{
						"content":           []map[string]string{{"type": "text", "text": "window_id=16850 pid=55285 elements=4\n- [0] AXSheet \"Save\""}},
						"structuredContent": map[string]any{"snapshot_id": "s00000085", "pid": 55285, "window_id": 16850},
					}
				default:
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "window_id=16847 pid=55285 elements=3 snapshot_id=s00000002\n\n- [0] AXTextField = \"draft.txt\" [id=ShrinkToFit Text Field]\n- [1] AXWindow \"Inbox\"\n- [2] AXSlider = \"1\" [range=0..2]"}},
						"structuredContent": map[string]any{
							"snapshot_id":   "s00000002",
							"pid":           55285,
							"window_id":     16847,
							"tree_markdown": "- [0] AXTextField = \"draft.txt\" [id=ShrinkToFit Text Field]\n- [1] AXWindow \"Inbox\"\n- [2] AXSlider = \"1\" [range=0..2]",
						},
					}
				}
			case "click":
				if tok, _ := args["element_token"].(string); tok == "s00000001:17" {
					reply = map[string]any{
						"isError": true,
						"content": []map[string]string{{"type": "text", "text": "AX action failed: AXUIElementPerformAction(AXPress) returned -25206"}},
					}
				} else if x, hasX := args["x"].(float64); hasX {
					y, _ := args["y"].(float64)
					mu.Lock()
					clickCoords = append(clickCoords, [2]float64{x, y})
					mu.Unlock()
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked center"}}}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Clicked"}}}
				}
			case "set_value":
				reply = map[string]any{
					"isError": true,
					"content": []map[string]string{{"type": "text", "text": "Background input refused (element_outside_target_window): the addressed element could not be proven to belong to window 16847"}},
					"structuredContent": map[string]any{
						"code":   "element_outside_target_window",
						"effect": "refused",
					},
				}
			case "hotkey":
				mu.Lock()
				sentKeys = append(sentKeys, fmt.Sprintf("hotkey:%v", args["keys"]))
				if switchFrontAfterCmdA {
					frontPID = 999
				}
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Sent hotkey"}}}
			case "type_text":
				mu.Lock()
				sentKeys = append(sentKeys, fmt.Sprintf("type:%v", args["text"]))
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Typed text"}}}
			case "press_key":
				mu.Lock()
				sentKeys = append(sentKeys, fmt.Sprintf("key:%v", args["key"]))
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Pressed key"}}}
			case "list_windows":
				mu.Lock()
				wins := finderWindows
				mu.Unlock()
				reply = map[string]any{
					"content":           []map[string]string{{"type": "text", "text": "Listed windows"}},
					"structuredContent": map[string]any{"windows": wins},
				}
			case "bring_to_front":
				mu.Lock()
				btfCalls = append(btfCalls, maps.Clone(args))
				scRaw, _ := json.Marshal(btfStructured)
				_, hasWid := args["window_id"]
				if !hasWid {
					frontPID = int(args["pid"].(float64))
					mu.Unlock()
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Activated app process"}}}
				} else {
					mu.Unlock()
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "bring_to_front: exact window 16847 for pid 55285 was not verified (request_accepted=true, process_activated=true, focused=true, front_in_process_on_display=false)."}},
						"structuredContent": json.RawMessage(scRaw),
					}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			raw, _ := json.Marshal(reply)
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": json.RawMessage(raw)})
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	var gen atomic.Uint64
	c := &cuaSession{
		op:           &operation{manager: mgr},
		client:       client,
		label:        "mac-overlay-pr6",
		started:      true,
		permitted:    true,
		leased:       100,
		snapshots:    newSnapshotRows(&gen),
		named:        map[int]float64{},
		desktopCheck: func() error { return nil },
	}
	client.setObserve(c.snapshots.observe)

	// (1) AXDateTimeArea -25206 click falls back to validated in-bounds pixel center (360, 204),
	// while set_value on AXDateTimeArea NEVER triggers cmd+a / keyboard fallback.
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":66389,"window_id":16778}`)); err != nil {
		t.Fatalf("get_window_state calendar: %v", err)
	}
	dateClickRes, dateClickErr := c.call(t.Context(), "click", json.RawMessage(`{"pid":66389,"window_id":16778,"element_token":"s00000001:17"}`))
	if dateClickErr != nil || failed(dateClickRes) {
		t.Fatalf("expected AXDateTimeArea -25206 center-click fallback to succeed, res=%s err=%v", dateClickRes, dateClickErr)
	}
	mu.Lock()
	gotDateClicks := append([][2]float64(nil), clickCoords...)
	mu.Unlock()
	if len(gotDateClicks) != 1 || gotDateClicks[0] != [2]float64{360, 204} {
		t.Fatalf("expected single center click at (360,204), got %v", gotDateClicks)
	}
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":66389,"window_id":16778}`)); err != nil {
		t.Fatalf("re-observe calendar: %v", err)
	}
	dateSetRes, dateSetErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":66389,"window_id":16778,"element_token":"s00000001:17","value":"2026/12/25"}`))
	if dateSetErr != nil || !failed(dateSetRes) {
		t.Fatalf("AXDateTimeArea set_value must NOT trigger cmd+a fallback, res=%s err=%v", dateSetRes, dateSetErr)
	}

	// (2) set_value on floating inline overlay editor (ShrinkToFit Text Field):
	// (2a) everyday Chrome is refused with COMPUTER_KEYS_REFUSED;
	// (2b) user focus takeover is refused with COMPUTER_USER_TOOK_OVER;
	// (2c) sibling titled window in front fails closed (never wipes wrong window);
	// (2d) backgrounded app activates at process level (NO window_id) so inline rename survives;
	// (2e) empty value sends cmd+a + backspace; AXSlider never triggers keyboard fallback;
	// (2f) partial mutation after cmd+a strips errNotSent; startSession failure keeps activatedForeground=true.
	mu.Lock()
	finderWindows = []map[string]any{
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	everydayPID = 55285
	frontPID = 55285
	mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("get_window_state finder: %v", err)
	}
	if _, chromeErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":"stolen"}`)); chromeErr == nil || !strings.Contains(chromeErr.Error(), "COMPUTER_KEYS_REFUSED") {
		t.Fatalf("everyday Chrome set_value overlay fallback must fail with COMPUTER_KEYS_REFUSED, got %v", chromeErr)
	}
	mu.Lock()
	everydayPID = 0
	frontPID = 200
	mu.Unlock()
	c.leased = 100
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for takeover: %v", err)
	}
	if _, svErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":"final.txt"}`)); svErr == nil || !strings.Contains(svErr.Error(), "COMPUTER_USER_TOOK_OVER") {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER on overlay set_value, got %v", svErr)
	}
	// Sibling titled window 16790 in front of 16847 must NOT wipe 16790.
	mu.Lock()
	frontPID = 55285
	finderWindows = []map[string]any{
		{"window_id": 16790, "pid": 55285, "title": "OtherFolder", "layer": 0, "z_index": 5, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for sibling guard: %v", err)
	}
	sibSetRes, sibSetErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":"final.txt"}`))
	if sibSetErr != nil || !failed(sibSetRes) {
		t.Fatalf("overlay set_value must refuse when titled sibling sits ahead of target, res=%s err=%v", sibSetRes, sibSetErr)
	}
	// Untitled layer-0 sheet (ax_window_unresolved, height=300) above target must also fail closed on destructive overlay set_value.
	mu.Lock()
	unlistedOverlayHeight = 300
	unlistedOverlayAXUnres = true
	finderWindows = []map[string]any{
		{"window_id": 16999, "pid": 55285, "title": "", "layer": 0, "z_index": 5, "is_on_screen": true, "bounds": map[string]any{"x": 2080, "y": 230, "width": 520, "height": 300}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for unresolved sheet guard: %v", err)
	}
	sheetSetRes, sheetSetErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":"final.txt"}`))
	if sheetSetErr != nil || !failed(sheetSetRes) {
		t.Fatalf("overlay set_value must refuse when untitled ax_window_unresolved sheet sits ahead of target, res=%s err=%v", sheetSetRes, sheetSetErr)
	}
	mu.Lock()
	unlistedOverlayHeight = 22
	unlistedOverlayAXUnres = false
	if len(sentKeys) != 0 {
		mu.Unlock()
		t.Fatalf("expected zero keys sent across refused cases, got %v", sentKeys)
	}
	// Backgrounded app (front=100, leased=100) with 16847 on top activates via process-only bring_to_front (no window_id).
	frontPID = 100
	finderWindows = []map[string]any{
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	btfCalls = nil
	mu.Unlock()
	c.leased = 100
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for background activation: %v", err)
	}
	svRes, svErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":"final.txt"}`))
	if svErr != nil || failed(svRes) || c.leased != 55285 {
		t.Fatalf("expected backgrounded overlay set_value to activate process-only and succeed, res=%s err=%v leased=%d", svRes, svErr, c.leased)
	}
	mu.Lock()
	if len(btfCalls) != 1 || btfCalls[0]["window_id"] != nil {
		mu.Unlock()
		t.Fatalf("expected process-only bring_to_front without window_id, got %v", btfCalls)
	}
	mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for empty clear: %v", err)
	}
	emptyRes, emptyErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":""}`))
	if emptyErr != nil || failed(emptyRes) {
		t.Fatalf("expected overlay set_value empty string to clear via backspace, res=%s err=%v", emptyRes, emptyErr)
	}
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for slider: %v", err)
	}
	sliderRes, sliderErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:2","value":1.5}`))
	if sliderErr != nil || !failed(sliderRes) {
		t.Fatalf("expected non-editable AXSlider set_value to keep driver failure, res=%s err=%v", sliderRes, sliderErr)
	}
	// Partial mutation after cmd+a must NOT wrap errNotSent.
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for partial mutation: %v", err)
	}
	mu.Lock()
	switchFrontAfterCmdA = true
	mu.Unlock()
	_, partErr := c.call(t.Context(), "set_value", json.RawMessage(`{"pid":55285,"window_id":16847,"element_token":"s00000002:0","value":"partial.txt"}`))
	if partErr == nil || !strings.Contains(partErr.Error(), "COMPUTER_INPUT_PARTIAL") || errors.Is(partErr, errNotSent) {
		t.Fatalf("expected COMPUTER_INPUT_PARTIAL without errNotSent after cmd+a, got %v", partErr)
	}
	mu.Lock()
	switchFrontAfterCmdA = false
	frontPID = 100
	failStartDesktop = true
	gotKeys := append([]string(nil), sentKeys...)
	mu.Unlock()
	wantKeys := []string{"hotkey:[cmd a]", "type:final.txt", "hotkey:[cmd a]", "key:backspace", "hotkey:[cmd a]"}
	if !slices.Equal(gotKeys, wantKeys) {
		t.Fatalf("unexpected overlay set_value key sequence: got %v want %v", gotKeys, wantKeys)
	}
	// startSession("desktop") failure after foreground activation must report activatedForeground=true and errUnconfirmedSession.
	c.mu.Lock()
	c.desktop = false
	c.leased = 100
	c.mu.Unlock()
	if _, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":55285,"window_id":16847}`)); err != nil {
		t.Fatalf("re-observe finder for desktop session failure: %v", err)
	}
	_, actFg, _, deskErr := c.sendInputDetailed(
		context.WithValue(t.Context(), focusHeld{}, true),
		"set_value",
		map[string]any{"pid": 55285.0, "window_id": 16847.0, "element_token": "s00000002:0", "value": "x", "session": "mac-overlay-pr6"},
		false,
		false,
	)
	if !errors.Is(deskErr, errUnconfirmedSession) || !actFg {
		t.Fatalf("expected errUnconfirmedSession with activatedForeground=true, got actFg=%v err=%v", actFg, deskErr)
	}
	mu.Lock()
	failStartDesktop = false
	mu.Unlock()
	c.mu.Lock()
	c.desktop = true
	c.mu.Unlock()

	// (3) bring_to_front focused=true && target_visible_ordinary=true && front_in_process_on_display=false
	// using real cua-driver v0.35.4 structuredContent layout (top-level request_accepted/process_activated,
	// nested exact_window_effect and observed):
	// Succeeds when unlisted 16999 is proven tiny non-blocking overlay (height=22) and higher sibling 16790 is on a disjoint display.
	makeBtfStructured := func(targetVisible bool, focusedWid any, frontOnDisp any) map[string]any {
		obs := map[string]any{
			"front_process_matches_target": true,
		}
		if focusedWid != nil {
			obs["focused_window_id"] = focusedWid
		}
		if frontOnDisp != nil {
			obs["process_front_window_on_display"] = frontOnDisp
		}
		return map[string]any{
			"code":              "bring_to_front_exact_window_unverified",
			"request_accepted":  true,
			"process_activated": true,
			"exact_window_effect": map[string]any{
				"verified":                    false,
				"focused":                     true,
				"front_in_process_on_display": false,
				"frontmost_ordinary":          false,
				"target_visible_ordinary":     targetVisible,
			},
			"observed": obs,
		}
	}
	mu.Lock()
	frontPID = 55285
	unlistedOverlayHeight = 22
	finderWindows = []map[string]any{
		{"window_id": 16790, "pid": 55285, "title": "ParentFolder", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 100, "y": 100, "width": 900, "height": 400}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	btfStructured = makeBtfStructured(true, 16847, 16999)
	mu.Unlock()
	c.leased = 100
	okBtf, okBtfErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if okBtfErr != nil || failed(okBtf) || c.leased != 55285 {
		t.Fatalf("expected verified unlisted tiny overlay bring_to_front to succeed and update lease, res=%s err=%v leased=%d", okBtf, okBtfErr, c.leased)
	}

	// Listed untitled non-blocking overlay (>40x40 so includeAppWindow retains it, Alpha=0)
	// below a disjoint higher titled sibling 16790 (so nonBlockingAboveTarget exits on 16790
	// and focusedWindowUnderNonBlockingDisplayOverlay handles 16999 in-loop) must only be probed once.
	mu.Lock()
	displayInfoCalls = map[float64]int{}
	unlistedOverlayHeight = 60
	unlistedOverlayAlpha = 0
	finderWindows = []map[string]any{
		{"window_id": 16790, "pid": 55285, "title": "ParentFolder", "layer": 0, "z_index": 4, "is_on_screen": true, "bounds": map[string]any{"x": 100, "y": 100, "width": 900, "height": 400}},
		{"window_id": 16999, "pid": 55285, "title": "", "layer": 0, "z_index": 3, "is_on_screen": true, "bounds": map[string]any{"x": 2080, "y": 230, "width": 220, "height": 60}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	listedOverlayBtf, listedOverlayErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if listedOverlayErr != nil || failed(listedOverlayBtf) {
		t.Fatalf("expected listed transparent overlay bring_to_front to succeed, res=%s err=%v", listedOverlayBtf, listedOverlayErr)
	}
	mu.Lock()
	probes16999 := displayInfoCalls[16999]
	unlistedOverlayHeight = 22
	unlistedOverlayAlpha = 1
	finderWindows = []map[string]any{
		{"window_id": 16790, "pid": 55285, "title": "ParentFolder", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 100, "y": 100, "width": 900, "height": 400}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	if probes16999 != 1 {
		t.Fatalf("expected single display-info probe for listed frontOnDisp 16999, got %d", probes16999)
	}

	// Fail closed when unlisted 16999 is a large interactive blocking window (height=300, resolvable AX).
	mu.Lock()
	unlistedOverlayHeight = 300
	unlistedOverlayAXUnres = false
	mu.Unlock()
	bigUnlistedBtf, bigUnlistedErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if bigUnlistedErr != nil || !failed(bigUnlistedBtf) {
		t.Fatalf("must fail closed when unlisted frontOnDisp is a large interactive window, res=%s err=%v", bigUnlistedBtf, bigUnlistedErr)
	}

	// Fail closed when a listed untitled blocking Save sheet (16850) sits above target even if unlisted 16999 is tiny.
	mu.Lock()
	unlistedOverlayHeight = 22
	finderWindows = []map[string]any{
		{"window_id": 16850, "pid": 55285, "title": "", "layer": 0, "z_index": 3, "is_on_screen": true, "bounds": map[string]any{"x": 2100, "y": 240, "width": 520, "height": 340}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	sheetBtf, sheetErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if sheetErr != nil || !failed(sheetBtf) {
		t.Fatalf("must fail closed when a listed untitled blocking Save sheet sits above target, res=%s err=%v", sheetBtf, sheetErr)
	}

	// Fail closed when overlapping titled sibling 16790 sits above target, or when process_front_window_on_display is 16790.
	mu.Lock()
	finderWindows = []map[string]any{
		{"window_id": 16790, "pid": 55285, "title": "ParentFolder", "layer": 0, "z_index": 2, "is_on_screen": true, "bounds": map[string]any{"x": 2050, "y": 220, "width": 900, "height": 400}},
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	overlapBtf, overlapErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if overlapErr != nil || !failed(overlapBtf) {
		t.Fatalf("must fail closed when an overlapping titled sibling sits above target, res=%s err=%v", overlapBtf, overlapErr)
	}
	mu.Lock()
	finderWindows[0]["bounds"] = map[string]any{"x": 100, "y": 100, "width": 900, "height": 400}
	btfStructured = makeBtfStructured(true, 16847, 16790)
	mu.Unlock()
	sibBtf, sibErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if sibErr != nil || !failed(sibBtf) {
		t.Fatalf("must fail closed when a listed titled sibling sits in front on display, res=%s err=%v", sibBtf, sibErr)
	}

	// Fail closed when a blocking modal panel exists, modalPanels errors, target_visible_ordinary is false,
	// focused_window_id is missing/mismatched, or process_front_window_on_display is omitted.
	mu.Lock()
	btfStructured = makeBtfStructured(true, 16847, 16999)
	blockingModals = true
	mu.Unlock()
	modBtf, modErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if modErr != nil || !failed(modBtf) {
		t.Fatalf("must fail closed under blocking modal dialog, res=%s err=%v", modBtf, modErr)
	}
	mu.Lock()
	blockingModals = false
	modalPanelsFail = true
	mu.Unlock()
	failModBtf, failModErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if failModErr != nil || !failed(failModBtf) {
		t.Fatalf("must fail closed when modalPanels errors, res=%s err=%v", failModBtf, failModErr)
	}
	mu.Lock()
	modalPanelsFail = false
	btfStructured = makeBtfStructured(false, 16847, 16999)
	mu.Unlock()
	invisibleBtf, invisibleErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if invisibleErr != nil || !failed(invisibleBtf) {
		t.Fatalf("must fail closed when target_visible_ordinary is false, res=%s err=%v", invisibleBtf, invisibleErr)
	}
	mu.Lock()
	btfStructured = makeBtfStructured(true, nil, 16999)
	mu.Unlock()
	missingFocusBtf, missingFocusErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if missingFocusErr != nil || !failed(missingFocusBtf) {
		t.Fatalf("must fail closed when focused_window_id is omitted, res=%s err=%v", missingFocusBtf, missingFocusErr)
	}
	mu.Lock()
	btfStructured = makeBtfStructured(true, 16790, 16999)
	mu.Unlock()
	wrongFocusBtf, wrongFocusErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if wrongFocusErr != nil || !failed(wrongFocusBtf) {
		t.Fatalf("must fail closed when focused_window_id differs, res=%s err=%v", wrongFocusBtf, wrongFocusErr)
	}
	mu.Lock()
	btfStructured = makeBtfStructured(true, 16847, nil)
	mu.Unlock()
	ambigBtf, ambigErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if ambigErr != nil || !failed(ambigBtf) {
		t.Fatalf("must fail closed without process_front_window_on_display when higher titled sibling exists, res=%s err=%v", ambigBtf, ambigErr)
	}

	// Must also fail closed when process_front_window_on_display is omitted even if target is the sole listed window.
	mu.Lock()
	finderWindows = []map[string]any{
		{"window_id": 16847, "pid": 55285, "title": "Inbox", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"x": 2034, "y": 202, "width": 920, "height": 436}},
	}
	mu.Unlock()
	soleBtf, soleErr := c.call(t.Context(), "bring_to_front", json.RawMessage(`{"pid":55285,"window_id":16847}`))
	if soleErr != nil || !failed(soleBtf) {
		t.Fatalf("must fail closed when process_front_window_on_display is omitted even for sole listed window, res=%s err=%v", soleBtf, soleErr)
	}
}

func TestWindowsPostMessageHotkeyNote(t *testing.T) {
	okPostMsg := json.RawMessage(`{"content":[{"type":"text","text":"Pressed Ctrl+S on pid 40100 via PostMessage (Win32 target)."}]}`)
	okSendInput := json.RawMessage(`{"content":[{"type":"text","text":"Pressed Ctrl+S on pid 40100 via SendInput."}]}`)
	errPostMsg := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Failed Ctrl+S via PostMessage"}]}`)

	if !isWindowsPostMessageHotkey("windows", "hotkey", map[string]any{"keys": []any{"ctrl", "s"}}, okPostMsg) {
		t.Fatal("expected Windows hotkey via PostMessage to match")
	}
	if !isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "s", "modifiers": []any{"ctrl"}}, okPostMsg) {
		t.Fatal("expected Windows press_key with modifiers via PostMessage to match")
	}
	if !isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "s", "modifiers": []string{"ctrl"}}, okPostMsg) {
		t.Fatal("expected Windows press_key with typed string modifiers via PostMessage to match")
	}
	if !isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "ctrl+s"}, okPostMsg) {
		t.Fatal("expected Windows press_key with chord key string via PostMessage to match")
	}
	if !isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "ctrl++"}, okPostMsg) {
		t.Fatal("expected Windows press_key with trailing-plus chord via PostMessage to match")
	}
	if isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "++"}, okPostMsg) {
		t.Fatal("degenerate double-plus key must not be treated as chord")
	}
	if isWindowsPostMessageHotkey("windows", "hotkey", map[string]any{"keys": []any{"escape"}}, okPostMsg) {
		t.Fatal("single-key hotkey must not emit modifier warning")
	}
	if isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "s", "modifiers": []any{"  "}}, okPostMsg) {
		t.Fatal("blank modifier entry must not emit modifier warning")
	}
	if isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "+"}, okPostMsg) {
		t.Fatal("bare plus key must not be treated as chord")
	}
	if isWindowsPostMessageHotkey("windows", "press_key", map[string]any{"key": "return"}, okPostMsg) {
		t.Fatal("bare Windows press_key without modifiers must not emit hotkey warning")
	}
	if isWindowsPostMessageHotkey("windows", "hotkey", map[string]any{"keys": []any{"ctrl", "s"}}, okSendInput) {
		t.Fatal("SendInput hotkey must not emit PostMessage warning")
	}
	if isWindowsPostMessageHotkey("windows", "hotkey", map[string]any{"keys": []any{"ctrl", "s"}}, errPostMsg) {
		t.Fatal("failed hotkey must not emit PostMessage warning")
	}
	if isWindowsPostMessageHotkey("darwin", "hotkey", map[string]any{"keys": []any{"cmd", "s"}}, okPostMsg) {
		t.Fatal("darwin hotkey must not emit Windows PostMessage warning")
	}
	if isWindowsPostMessageHotkey("linux", "hotkey", map[string]any{"keys": []any{"ctrl", "s"}}, okPostMsg) {
		t.Fatal("linux hotkey must not emit Windows PostMessage warning")
	}
	if isWindowsPostMessageHotkey("windows", "click", map[string]any{}, okPostMsg) {
		t.Fatal("click must not emit Windows PostMessage hotkey warning")
	}

	// Verify withNote appends the warning AFTER the post-action window tree block
	// so uiruntime's trailing-note extractor surfaces it in v.text.
	combined := json.RawMessage(`{"content":[{"type":"text","text":"Pressed Ctrl+S via PostMessage"},{"type":"text","text":"window_id=1182178 pid=40100 snapshot_id=s01\n- [3] Button \"Save\""}]}`)
	annotated := withNote(combined, windowsPostMessageHotkeyNote)
	var parsed struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(annotated, &parsed); err != nil {
		t.Fatalf("unmarshal annotated result: %v", err)
	}
	if len(parsed.Content) != 3 || !strings.HasPrefix(parsed.Content[1].Text, "window_id=1182178 ") || parsed.Content[2].Text != windowsPostMessageHotkeyNote {
		t.Fatalf("expected PostMessage note after window_id block, got %+v", parsed.Content)
	}
	if compacted := compactHelpText(windowsHotkeyDescription, 100); !strings.Contains(compacted, "WinUI 3") || !strings.Contains(compacted, "Save/toolbar buttons") {
		t.Fatalf("expected windowsHotkeyDescription first sentence to fit compactHelpText(100), got %q", compacted)
	}
}

func TestReindexedDiffConsumersIgnoreDeletedRows(t *testing.T) {
	// 1. evidence.windowReads.observe must apply reindexed diff without retaining stale pre-shift rows when shift ranges are omitted or prose.
	var reads windowReads
	reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=10 pid=55 snapshot_id=s1\n- [1] AXButton \"StalePreShift\"\n- [2] AXButton \"DeleteMe\""}],"structuredContent":{"pid":55,"window_id":10,"snapshot_id":"s1"}}`))
	reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=10 pid=55 snapshot_id=s2\nsince s1 (reindexed):\nreindexed: rows after 1 moved\n- [2] AXButton \"DeleteMe\"\n+ [2] AXButton \"Fresh\""}],"structuredContent":{"pid":55,"window_id":10,"snapshot_id":"s2","since":"s1","since_status":"reindexed"}}`))
	gotRows := reads.rowsFor(55, 10)
	if gotRows[2] != `AXButton "Fresh"` || gotRows[1] != "" {
		t.Fatalf("windowReads.observe retained stale pre-shift row or corrupted reindexed rows: %+v", gotRows)
	}

	// 2. snapshotRows.record must record "+ [N]" rows and drop "- [N]" rows on since_status=reindexed.
	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{
		PID: 55, Window: 10, Snapshot: "s1",
		Tree: "- [1] AXButton \"Keep\"\n- [2] AXButton \"DeleteMe\"",
	})
	snaps.record(windowRead{
		PID: 55, Window: 10, Snapshot: "s2", Since: "s1", Status: "reindexed",
		Diff: "- [2] AXButton \"DeleteMe\"\n+ [1] AXButton \"Keep\"\n+ [2] AXButton \"Fresh\"",
	})
	if row := snaps.reads["s2"].rows["2"]; row != `[2] AXButton "Fresh"` {
		t.Fatalf("snapshotRows.record dropped or corrupted reindexed row 2: %q", row)
	}

	// 3. compactDiffResult must compact >60 removed lines when since_status=reindexed.
	var removedLines strings.Builder
	removedLines.WriteString("window_id=10 pid=55 snapshot_id=s3\nsince s2 (reindexed):\n")
	for i := 1; i <= 70; i++ {
		fmt.Fprintf(&removedLines, "- [%d] AXStaticText \"Old %d\"\n", i, i)
	}
	removedLines.WriteString("+ [1] AXButton \"Alive\"")
	rawReindexed, _ := json.Marshal(map[string]any{
		"content":           []map[string]any{{"type": "text", "text": removedLines.String()}},
		"structuredContent": map[string]any{"since_status": "reindexed"},
	})
	compacted := compactDiffResult(rawReindexed)
	if !strings.Contains(string(compacted), "..") {
		t.Fatalf("expected compactDiffResult to compact >60 removed lines on reindexed diff, got %s", compacted)
	}
}

func TestMacTypeTextOverlayFallbackRefusesNonTopWindowOrModal(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin-only inline overlay type_text test")
	}
	origFront := frontmostPID
	origPanels := modalPanels
	origSettle := inputSettle
	origAgentChrome := agentChromePID
	origEverydayChrome := everydayChromePID
	t.Cleanup(func() {
		frontmostPID = origFront
		modalPanels = origPanels
		inputSettle = origSettle
		agentChromePID = origAgentChrome
		everydayChromePID = origEverydayChrome
	})
	inputSettle = 0
	frontmostPID = func(context.Context) (int, error) { return 55285, nil }
	agentChromePID = func(context.Context, string) (int, string, error) { return 0, "", nil }
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", nil }

	var mu sync.Mutex
	hasBlockingModal := false
	topWindowID := 101
	var sendKeyCalls []string
	modalPanels = func(_ context.Context, _ int) ([]modalPanel, error) {
		mu.Lock()
		defer mu.Unlock()
		if hasBlockingModal {
			return []modalPanel{{WindowID: 999, Layer: modalPanelLayer, Title: "Confirm", Width: 420, Height: 240}}, nil
		}
		return nil, nil
	}

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			mu.Lock()
			curTop := topWindowID
			mu.Unlock()
			var reply map[string]any
			switch req.Params.Name {
			case "check_permissions":
				reply = map[string]any{"structuredContent": map[string]any{"accessibility": true, "screen_recording": true}}
			case "start_session", "end_session":
				lbl, _ := req.Params.Arguments["session"].(string)
				reply = map[string]any{"structuredContent": map[string]any{"session": lbl, "active": true}}
			case "list_windows":
				var wins []map[string]any
				if curTop == 101 {
					wins = []map[string]any{
						{"window_id": 101, "pid": 55285, "title": "Target", "layer": 0, "z_index": 10, "is_on_screen": true},
						{"window_id": 202, "pid": 55285, "title": "Other", "layer": 0, "z_index": 2, "is_on_screen": true},
					}
				} else {
					wins = []map[string]any{
						{"window_id": curTop, "pid": 55285, "title": "Other", "layer": 0, "z_index": 10, "is_on_screen": true},
						{"window_id": 101, "pid": 55285, "title": "Target", "layer": 0, "z_index": 2, "is_on_screen": true},
					}
				}
				reply = map[string]any{
					"content": []map[string]string{{"type": "text", "text": "2 windows"}},
					"structuredContent": map[string]any{
						"windows": wins,
					},
				}
			case "get_window_state":
				reply = map[string]any{
					"content":           []map[string]string{{"type": "text", "text": "window_id=101 pid=55285 snapshot_id=s1\n- [42] AXTextField = \"draft.txt\" [id=ShrinkToFit Text Field]"}},
					"structuredContent": map[string]any{"pid": 55285, "window_id": 101, "snapshot_id": "s1"},
				}
			case "type_text":
				if req.Params.Arguments["element_token"] != nil {
					reply = map[string]any{
						"isError": true,
						"content": []map[string]string{{"type": "text", "text": "Background input refused (element_outside_target_window): floating overlay"}},
						"structuredContent": map[string]any{
							"code":   "element_outside_target_window",
							"effect": "refused",
						},
					}
				} else {
					mu.Lock()
					sendKeyCalls = append(sendKeyCalls, fmt.Sprintf("type_text:%v", req.Params.Arguments["text"]))
					mu.Unlock()
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "typed ok"}}}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": reply}); err != nil {
				return
			}
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	var gen atomic.Uint64
	op := &operation{manager: mgr, label: "op-overlay"}
	op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=101 pid=55285 snapshot_id=s1\n- [42] AXTextField = \"draft.txt\" [id=ShrinkToFit Text Field]"}],"structuredContent":{"pid":55285,"window_id":101,"snapshot_id":"s1"}}`))
	c := &cuaSession{
		op:           op,
		client:       client,
		label:        "s-overlay",
		started:      true,
		permitted:    true,
		leased:       55285,
		snapshots:    newSnapshotRows(&gen),
		named:        map[int]float64{},
		desktopCheck: func() error { return nil },
	}
	client.setObserve(c.snapshots.observe)

	ctx := t.Context()
	if _, err := c.call(ctx, "get_window_state", json.RawMessage(`{"pid":55285,"window_id":101}`)); err != nil {
		t.Fatalf("initial get_window_state failed: %v", err)
	}
	// 1. When another window (202) is top, inline overlay type_text fallback must NOT blind-type into window 202.
	mu.Lock()
	topWindowID = 202
	mu.Unlock()
	res, err := c.call(ctx, "type_text", json.RawMessage(`{"pid":55285,"window_id":101,"element_token":"s1:42","text":"wrong.txt"}`))
	if err != nil || !failed(res) {
		t.Fatalf("expected non-top target window to stay failed without blind typing, res=%s err=%v", res, err)
	}
	mu.Lock()
	if len(sendKeyCalls) != 0 {
		t.Fatalf("must not call sendKeys when another window is on top, got %v", sendKeyCalls)
	}
	// 2. When a blocking modal panel is open, fallback must NOT blind-type.
	topWindowID = 101
	hasBlockingModal = true
	mu.Unlock()
	if _, err := c.call(ctx, "get_window_state", json.RawMessage(`{"pid":55285,"window_id":101}`)); err != nil {
		t.Fatalf("refresh get_window_state before modal test failed: %v", err)
	}
	resModal, errModal := c.call(ctx, "type_text", json.RawMessage(`{"pid":55285,"window_id":101,"element_token":"s1:42","text":"modal.txt"}`))
	if errModal != nil || !failed(resModal) {
		t.Fatalf("expected blocking modal to refuse inline overlay type_text fallback, res=%s err=%v", resModal, errModal)
	}
	mu.Lock()
	if len(sendKeyCalls) != 0 {
		t.Fatalf("must not call sendKeys when blocking modal is open, got %v", sendKeyCalls)
	}
	// 3. When target window 101 is top and unblocked, fallback succeeds cleanly.
	hasBlockingModal = false
	mu.Unlock()
	if _, err := c.call(ctx, "get_window_state", json.RawMessage(`{"pid":55285,"window_id":101}`)); err != nil {
		t.Fatalf("refresh get_window_state before unblocked test failed: %v", err)
	}
	resOK, errOK := c.call(ctx, "type_text", json.RawMessage(`{"pid":55285,"window_id":101,"element_token":"s1:42","text":"final.txt"}`))
	if errOK != nil || failed(resOK) {
		t.Fatalf("expected unblocked top target window inline overlay type_text fallback to succeed, res=%s err=%v", resOK, errOK)
	}
	mu.Lock()
	if len(sendKeyCalls) != 1 || sendKeyCalls[0] != "type_text:final.txt" {
		t.Fatalf("expected exactly one sendKeys call, got %v", sendKeyCalls)
	}
	mu.Unlock()
}

func TestPR2SpeedOptimizationsReadJournalPermCacheAndModalCoalesce(t *testing.T) {
	// 1. actionJournal.beginRead serializes and enforces pending unknown-action blocks without writing to disk.
	jPath := filepath.Join(t.TempDir(), "journal.json")
	j, err := openJournal(jPath)
	if err != nil {
		t.Fatal(err)
	}
	readReceipt, err := j.beginRead(t.Context(), actionIdentity{AgentID: "a", OperationID: "op-read", Session: "s"})
	if err != nil {
		t.Fatalf("beginRead failed: %v", err)
	}
	if _, statErr := os.Stat(jPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("beginRead must not write journal file to disk, stat err=%v", statErr)
	}
	if err := readReceipt.finish(true); err != nil {
		t.Fatalf("beginRead finish failed: %v", err)
	}
	// When a read fails with unconfirmed transport EOF, finish(false) lazily persists the durable block.
	eofRead, err := j.beginRead(t.Context(), actionIdentity{AgentID: "a", OperationID: "op-eof", Session: "s"})
	if err != nil {
		t.Fatal(err)
	}
	if err := eofRead.finish(false); err != nil {
		t.Fatal(err)
	}
	if !j.blocked() {
		t.Fatal("expected unconfirmed beginRead finish(false) to persist durable block")
	}
	if _, err := j.beginRead(t.Context(), actionIdentity{AgentID: "a", OperationID: "op-blocked", Session: "s"}); err == nil || !strings.Contains(err.Error(), "COMPUTER_ACTION_UNKNOWN") {
		t.Fatalf("expected beginRead to fail closed on pending unknown action, got %v", err)
	}
	if err := eofRead.finish(true); err != nil {
		t.Fatal(err)
	}
	if j.blocked() {
		t.Fatal("expected finish(true) to clear lazily persisted read block")
	}

	if runtime.GOOS != "darwin" {
		return
	}

	// 2. macOS requirePermissions caches c.permitted=true across calls and resets on permission-denied reply.
	origPanels := modalPanels
	origProcCmd := processCommand
	t.Cleanup(func() {
		modalPanels = origPanels
		processCommand = origProcCmd
	})
	var panelCalls atomic.Int32
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		panelCalls.Add(1)
		return nil, nil
	}
	var procCalls atomic.Int32
	processCommand = func(_ context.Context, _ int) (string, error) {
		procCalls.Add(1)
		return "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit\n", nil
	}

	var permCalls atomic.Int32
	var denyNext atomic.Bool
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			var reply map[string]any
			switch req.Params.Name {
			case "check_permissions":
				permCalls.Add(1)
				reply = map[string]any{"structuredContent": map[string]any{"accessibility": true, "screen_recording": true, "source": map[string]string{"attribution": "driver-daemon"}}}
			case "start_session", "end_session":
				reply = map[string]any{"structuredContent": map[string]any{"session": req.Params.Arguments["session"], "active": true}}
			case "list_windows":
				if denyNext.Swap(false) {
					reply = map[string]any{"isError": true, "structuredContent": map[string]any{"code": "accessibility_permission_denied"}}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "1 window"}}, "structuredContent": map[string]any{"windows": []map[string]any{{"pid": 55, "window_id": 10, "title": "Doc", "layer": 0, "z_index": 5, "is_on_screen": true}}}}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": reply}); err != nil {
				return
			}
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	c := &cuaSession{
		op:           &operation{manager: mgr, label: "op-pr2"},
		client:       client,
		label:        "s-pr2",
		started:      true,
		named:        map[int]float64{},
		desktopCheck: func() error { return nil },
	}

	if _, err := c.call(t.Context(), "list_windows", json.RawMessage(`{"pid":55}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := c.call(t.Context(), "list_windows", json.RawMessage(`{"pid":55}`)); err != nil {
		t.Fatal(err)
	}
	if got := permCalls.Load(); got != 1 {
		t.Fatalf("expected macOS check_permissions to be cached after first call, got %d calls", got)
	}
	if got := panelCalls.Load(); got != 1 {
		t.Fatalf("expected back-to-back read-only modalPanels to coalesce within TTL, got %d calls", got)
	}
	// Permission-denied reply resets c.permitted so the next call re-checks permissions.
	denyNext.Store(true)
	_, _ = c.call(t.Context(), "list_windows", json.RawMessage(`{"pid":55}`))
	if _, err := c.call(t.Context(), "list_windows", json.RawMessage(`{"pid":55}`)); err != nil {
		t.Fatal(err)
	}
	if got := permCalls.Load(); got != 2 {
		t.Fatalf("expected permission-denied reply to reset cached permission state, got %d check_permissions calls", got)
	}

	// 3. chromiumProcess caches non-Chromium live PIDs briefly without re-forking ps.
	selfPID := os.Getpid()
	firstCheck := mgr.chromiumProcess(t.Context(), selfPID)
	secondCheck := mgr.chromiumProcess(t.Context(), selfPID)
	if firstCheck || secondCheck {
		t.Fatal("expected TextEdit mock to be classified non-Chromium")
	}
	if got := procCalls.Load(); got != 1 {
		t.Fatalf("expected non-Chromium live PID to hit TTL cache, got %d processCommand calls", got)
	}
}

func TestMacM5RealChainModalFocusLocalizedListAndGhostLaunch(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-specific test")
	}

	// 1. focusApp accepts a deactivated/timeout-missed layer-8 NSOpenPanel via
	//    lookupWindowDisplayInfo and via remembered c.knownModals instead of
	//    falsely refusing with "is not an on-screen focusable window".
	origPanels := modalPanels
	origDisplay := lookupWindowDisplayInfo
	origFront := frontmostPID
	origLSApp := lookupRunningAppPID
	t.Cleanup(func() {
		modalPanels = origPanels
		lookupWindowDisplayInfo = origDisplay
		frontmostPID = origFront
		lookupRunningAppPID = origLSApp
	})

	var frontPID atomic.Int64
	frontPID.Store(100)
	frontmostPID = func(context.Context) (int, error) { return int(frontPID.Load()), nil }

	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		return nil, errors.New("osascript timeout")
	}
	lookupWindowDisplayInfo = func(_ context.Context, pid int, wid float64) (windowDisplayInfo, bool) {
		if pid == 55931 && wid == 4772 {
			// Simulates hidesOnDeactivate: off-screen while inactive, on-screen once pid is frontmost.
			return windowDisplayInfo{Found: true, OnScreen: frontPID.Load() == 55931, Layer: modalPanelLayer, Alpha: 1, Width: 880, Height: 448}, true
		}
		if pid == 55931 && wid == 4774 {
			// Simulates an ordered-out/dismissed layer-8 panel that stays off-screen even when frontmost.
			return windowDisplayInfo{Found: true, OnScreen: false, Layer: modalPanelLayer, Alpha: 1, Width: 880, Height: 448}, true
		}
		return windowDisplayInfo{}, false
	}

	var localizedRetries atomic.Int32
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			var reply map[string]any
			switch req.Params.Name {
			case "check_permissions":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true, "source": map[string]string{"attribution": "driver-daemon"}}}
			case "bring_to_front":
				frontPID.Store(55931)
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "brought"}}}
			case "list_windows":
				if appName, _ := req.Params.Arguments["app"].(string); appName == "Preview" {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Listed 0 visible window(s)."}}, "structuredContent": map[string]any{"windows": []any{}}}
				} else if p, ok := req.Params.Arguments["pid"].(float64); ok && int(p) == 44023 {
					localizedRetries.Add(1)
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "Listed 1 visible window(s)."}},
						"structuredContent": map[string]any{
							"windows": []map[string]any{
								{"pid": 44023, "window_id": 4548, "app_name": "\u9884\u89c8", "title": "m8-sample.pdf", "layer": 0, "z_index": 10, "is_on_screen": true, "bounds": map[string]any{"width": 753, "height": 775}},
							},
						},
					}
				} else {
					reply = map[string]any{
						"content": []map[string]string{{"type": "text", "text": "Listed 1 visible window(s)."}},
						"structuredContent": map[string]any{
							"windows": []map[string]any{
								{"pid": 55931, "window_id": 4717, "app_name": "Bambu Studio", "title": "Untitled", "layer": 0, "z_index": 5, "is_on_screen": true, "bounds": map[string]any{"width": 850, "height": 500}},
							},
						},
					}
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": reply}); err != nil {
				return
			}
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	c := &cuaSession{
		op:           &operation{manager: mgr, label: "op-m5"},
		client:       client,
		label:        "s-m5",
		started:      true,
		named:        map[int]float64{},
		focus:        map[int]focusRecord{},
		desktopCheck: func() error { return nil },
	}
	if err := c.focusApp(t.Context(), "press_key", map[string]any{"pid": 55931.0, "window_id": 4772.0, "key": "return"}); err != nil {
		t.Fatalf("expected layer-8 NSOpenPanel 4772 to pass focusApp even when modalPanels times out, got %v", err)
	}
	// An ordered-out layer-8 panel (OnScreen == false once pid is frontmost) must fail closed.
	c.recordKnownModals(55931, []uint32{4774})
	if err := c.focusApp(t.Context(), "press_key", map[string]any{"pid": 55931.0, "window_id": 4774.0, "key": "return"}); err == nil || !strings.Contains(err.Error(), "COMPUTER_INPUT_NOT_SENT") {
		t.Fatalf("expected ordered-out panel 4774 to fail closed with COMPUTER_INPUT_NOT_SENT, got %v", err)
	}

	// 2. list_windows({app: "Preview"}) on localized macOS falls back via lookupRunningAppPID.
	lookupRunningAppPID = func(_ context.Context, name string) (int, error) {
		if name == "Preview" {
			return 44023, nil
		}
		return 0, errors.New("not running")
	}
	res, err := c.call(t.Context(), "list_windows", json.RawMessage(`{"app":"Preview"}`))
	if err != nil {
		t.Fatalf("localized list_windows fallback failed: %v", err)
	}
	if localizedRetries.Load() != 1 || !strings.Contains(string(res), `"window_id":4548`) {
		t.Fatalf("expected localized list_windows({app:'Preview'}) to resolve pid 44023 window 4548, got retries=%d res=%s", localizedRetries.Load(), res)
	}

	// 3. modalPanelInfoFrom keeps an untitled layer-8 child sheet (e.g. Go-to-Folder)
	//    that sits in FRONT of an addressed NSOpenPanel in z-order, while skipping
	//    untitled overlays BEHIND it.
	panels := []modalPanel{
		{WindowID: 5356, Title: "", Layer: modalPanelLayer, Width: 460, Height: 215},
		{WindowID: 5351, Title: "", Layer: modalPanelLayer, Width: 880, Height: 448},
		{WindowID: 5350, Title: "", Layer: modalPanelLayer, Width: 880, Height: 448},
	}
	note, ids := modalPanelInfoFrom(panels, float64(5351))
	if len(ids) != 1 || ids[0] != 5356 || !strings.Contains(note, "5356") || strings.Contains(note, "5350") {
		t.Fatalf("expected only front child modal 5356 (not rear 5350), got ids=%v note=%q", ids, note)
	}

	// 4. launchApp waits past an off-screen startup ghost window (381x300,
	//    is_on_screen: false) until the visible main window appears, omits the
	//    ghost window from structuredContent.windows, and c.call's defer
	//    re-stamps post-write modal cooldown even on launch_app's early return.
	origOpen := runMacOpen
	t.Cleanup(func() { runMacOpen = origOpen })
	runMacOpen = func(context.Context, ...string) ([]byte, error) { return nil, nil }
	var launchPolls atomic.Int32
	var openCalled atomic.Bool
	lookupRunningAppPID = func(_ context.Context, name string) (int, error) {
		if name == "GhostApp" {
			if !openCalled.Load() {
				return 0, errors.New("not running yet")
			}
			return 66001, nil
		}
		return 0, errors.New("not running")
	}
	runMacOpen = func(_ context.Context, _ ...string) ([]byte, error) {
		openCalled.Store(true)
		return nil, nil
	}
	var ghostModalCalls atomic.Int32
	var ghostDisplayCalls atomic.Int32
	modalPanels = func(_ context.Context, pid int) ([]modalPanel, error) {
		ghostModalCalls.Add(1)
		return nil, nil
	}
	lookupWindowDisplayInfo = func(_ context.Context, pid int, wid float64) (windowDisplayInfo, bool) {
		ghostDisplayCalls.Add(1)
		return windowDisplayInfo{}, false
	}

	gClientEnd, gDriverEnd := net.Pipe()
	gClient := &mcpClient{stdin: gClientEnd, stdout: gClientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go gClient.read()
	t.Cleanup(func() { _ = gDriverEnd.Close(); _ = gClientEnd.Close(); <-gClient.done })
	go func() {
		dec := json.NewDecoder(gDriverEnd)
		enc := json.NewEncoder(gDriverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			var reply map[string]any
			switch req.Params.Name {
			case "start_session":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "started"}}, "structuredContent": map[string]any{"session": req.Params.Arguments["session"], "active": true}}
			case "check_permissions":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true, "source": map[string]string{"attribution": "driver-daemon"}}}
			case "list_windows":
				poll := launchPolls.Add(1)
				wins := []map[string]any{
					{"pid": 66001, "window_id": 4719, "app_name": "GhostApp", "title": "", "layer": 0, "z_index": 2, "is_on_screen": false, "bounds": map[string]any{"width": 381, "height": 300}},
				}
				if poll >= 2 {
					wins = append(wins, map[string]any{
						"pid": 66001, "window_id": 4717, "app_name": "GhostApp", "title": "Main", "layer": 0, "z_index": 1, "is_on_screen": true, "bounds": map[string]any{"width": 850, "height": 500},
					})
				}
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "Listed windows."}}, "structuredContent": map[string]any{"windows": wins}}
			case "press_key":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "pressed"}}}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": reply}); err != nil {
				return
			}
		}
	}()

	gSession := &cuaSession{
		op:           &operation{manager: mgr, label: "op-ghost"},
		client:       gClient,
		label:        "s-ghost",
		started:      true,
		named:        map[int]float64{},
		focus:        map[int]focusRecord{},
		desktopCheck: func() error { return nil },
	}
	gSession.mu.Lock()
	gSession.permitted = true
	gSession.permittedAt = time.Now()
	gSession.panelCache = map[int]cachedModalPanels{66001: {at: time.Now()}}
	gSession.mu.Unlock()

	launchRes, err := gSession.call(t.Context(), "launch_app", json.RawMessage(`{"name":"GhostApp"}`))
	if err != nil {
		t.Fatalf("launch_app GhostApp failed: %v", err)
	}
	if launchPolls.Load() < 2 {
		t.Fatalf("expected launch_app to wait past ghost-only poll, got %d polls", launchPolls.Load())
	}
	var launchParsed struct {
		Structured struct {
			Windows []struct {
				WindowID float64 `json:"window_id"`
			} `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(launchRes, &launchParsed); err != nil {
		t.Fatalf("unmarshal launch_app result: %v", err)
	}
	if len(launchParsed.Structured.Windows) != 1 || launchParsed.Structured.Windows[0].WindowID != 4717 {
		t.Fatalf("expected only visible window 4717 (omitting off-screen ghost 4719), got %+v", launchParsed.Structured.Windows)
	}
	gSession.mu.Lock()
	cacheEmpty := len(gSession.panelCache) == 0 && !gSession.lastGlobalWriteAt.IsZero()
	gSession.mu.Unlock()
	if !cacheEmpty {
		t.Fatal("expected launch_app early return to still invalidate modalPanels cache via defer")
	}

	// 5. Ordinary known layer-0 window keystroke via c.call runs zero
	//    lookupWindowDisplayInfo forks and avoids a redundant sendKeys modalPanels probe.
	frontPID.Store(66001)
	ghostModalCalls.Store(0)
	ghostDisplayCalls.Store(0)
	if _, err := gSession.call(context.WithValue(t.Context(), focusHeld{}, true), "press_key", json.RawMessage(`{"pid":66001,"window_id":4717,"key":"return"}`)); err != nil {
		t.Fatalf("ordinary window press_key failed: %v", err)
	}
	if got := ghostDisplayCalls.Load(); got != 0 {
		t.Fatalf("expected 0 lookupWindowDisplayInfo forks on known ordinary window, got %d", got)
	}
	if got := ghostModalCalls.Load(); got > 2 {
		t.Fatalf("expected no redundant sendKeys modalPanels probe on ordinary window, got %d calls", got)
	}
}

func TestMixtureOfGroundingSparseChromeOnlyWindowAutoScreenshot(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("mixture-of-grounding auto-screenshot runs on macOS and Windows")
	}

	// Build a tiny 200x100 PNG (2x Retina over 100x50 logical window bounds) so
	// normalizeWindowScreenshot downscales to 1:1 logical and registers coordScales.
	img := image.NewRGBA(image.Rect(0, 0, 200, 100))
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	pngB64 := base64.StdEncoding.EncodeToString(pngBuf.Bytes())

	var shotCalls atomic.Int32
	var modeMu sync.Mutex
	mode := "sparse"
	setMode := func(m string) {
		modeMu.Lock()
		mode = m
		modeMu.Unlock()
	}
	getMode := func() string {
		modeMu.Lock()
		defer modeMu.Unlock()
		return mode
	}

	origModalPanels := modalPanels
	t.Cleanup(func() { modalPanels = origModalPanels })
	modalPanels = func(_ context.Context, _ int) ([]modalPanel, error) { return nil, nil }

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			var reply map[string]any
			switch req.Params.Name {
			case "get_window_state":
				if req.Params.Arguments["include_accessibility_tree"] == false {
					shotCalls.Add(1)
					reply = map[string]any{
						"content": []map[string]any{
							{"type": "image", "mimeType": "image/png", "data": pngB64},
						},
						"structuredContent": map[string]any{
							"window_bounds":          map[string]any{"x": 0, "y": 0, "width": 100, "height": 50},
							"screenshot_frame_valid": true,
						},
					}
				} else {
					switch getMode() {
					case "sparse":
						reply = map[string]any{
							"content": []map[string]any{
								{"type": "text", "text": "window_id=77 pid=500 snapshot_id=s1\n- [0] AXWindow \"CanvasApp\"\n- [1] AXButton [subrole=AXCloseButton]\n- [2] AXButton [subrole=AXMinimizeButton]\n- [3] AXGroup"},
							},
							"structuredContent": map[string]any{
								"snapshot_id":   "s1",
								"element_count": 4,
							},
						}
					case "spoofed_text":
						reply = map[string]any{
							"content": []map[string]any{
								{"type": "text", "text": "window_id=77 pid=500 snapshot_id=s2\n- [0] AXWindow \"Doc\"\n- [1] AXStaticText \"Tip: [window close button]\"\n"},
							},
							"structuredContent": map[string]any{
								"snapshot_id":   "s2",
								"element_count": 2,
							},
						}
					default:
						reply = map[string]any{
							"content": []map[string]any{
								{"type": "text", "text": "window_id=77 pid=500 snapshot_id=s3\n- [0] AXWindow \"Normal\"\n- [1] AXButton \"Export\""},
							},
							"structuredContent": map[string]any{
								"snapshot_id":   "s3",
								"element_count": 2,
							},
						}
					}
				}
			default:
				reply = map[string]any{"content": []map[string]any{{"type": "text", "text": "ok"}}}
			}
			if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": reply}); err != nil {
				return
			}
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sess := &cuaSession{
		op:           &operation{manager: mgr, label: "op-mog"},
		client:       client,
		label:        "s-mog",
		started:      true,
		named:        map[int]float64{},
		focus:        map[int]focusRecord{},
		desktopCheck: func() error { return nil },
	}
	sess.mu.Lock()
	sess.permitted = true
	sess.permittedAt = time.Now()
	sess.mu.Unlock()
	// 1. Default text-only full read on a sparse chrome-only window auto-merges screenshot,
	//    preserves AX text + snapshot_id, and registers 2x->1x coordScale.
	res, err := sess.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":500,"window_id":77}`))
	if err != nil {
		t.Fatalf("sparse get_window_state failed: %v", err)
	}
	if shotCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 auto-screenshot call on sparse chrome-only window, got %d", shotCalls.Load())
	}
	var parsed struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			Data string `json:"data"`
		} `json:"content"`
	}
	if err := json.Unmarshal(res, &parsed); err != nil {
		t.Fatalf("unmarshal result: %v", err)
	}
	hasText, hasImg := false, false
	for _, p := range parsed.Content {
		if p.Type == "text" && strings.Contains(p.Text, "snapshot_id=s1") {
			hasText = true
		}
		if p.Type == "image" && p.Data != "" {
			hasImg = true
		}
	}
	if !hasText || !hasImg {
		t.Fatalf("expected merged response with both AX text and image, hasText=%v hasImg=%v", hasText, hasImg)
	}
	scale, ok := sess.coordScaleFor(float64(500), float64(77))
	if !ok || scale.scaleX < 1.9 || scale.scaleY < 1.9 {
		t.Fatalf("expected normalized 2x coordScale registered, got ok=%v scale=%+v", ok, scale)
	}

	// 2. Explicit include_screenshot:false, query, and since:"latest" skip auto-screenshot.
	shotCalls.Store(0)
	for _, args := range []string{
		`{"pid":500,"window_id":77,"include_screenshot":false}`,
		`{"pid":500,"window_id":77,"query":"foo"}`,
		`{"pid":500,"window_id":77,"since":"latest"}`,
	} {
		if _, err := sess.call(t.Context(), "get_window_state", json.RawMessage(args)); err != nil {
			t.Fatalf("get_window_state %s failed: %v", args, err)
		}
	}
	if shotCalls.Load() != 0 {
		t.Fatalf("expected 0 auto-screenshots for explicit false / query / since, got %d", shotCalls.Load())
	}

	// 3. Normal window and AXStaticText containing "[window close button]" skip auto-screenshot.
	for _, m := range []string{"normal", "spoofed_text"} {
		setMode(m)
		if _, err := sess.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":500,"window_id":77}`)); err != nil {
			t.Fatalf("get_window_state mode=%s failed: %v", m, err)
		}
	}
	if shotCalls.Load() != 0 {
		t.Fatalf("expected 0 auto-screenshots for normal/spoofed_text trees, got %d", shotCalls.Load())
	}
}

// TestMixtureOfGroundingHelpers runs on every OS (including Linux CI) to guard
// the platform-independent sparse-tree classification and screenshot merge logic.
func TestMixtureOfGroundingHelpers(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 200, 100))
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	pngB64 := base64.StdEncoding.EncodeToString(pngBuf.Bytes())

	// Degraded responses (decoded via degraded_reason) must NOT classify as healthy sparse trees.
	for _, reason := range []string{"ax_window_unresolved", "timeout"} {
		raw := json.RawMessage(`{"structuredContent":{"degraded_reason":"` + reason + `","snapshot_id":"s9"},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s9\n- [0] AXWindow \"App\""}]}`)
		if isSparseChromeOnlyWindowTree(raw) {
			t.Fatalf("degraded_reason=%q must NOT classify as sparse chrome-only", reason)
		}
	}
	// Untrusted AXButton label or quoted help attribute containing subrole=AXCloseButton must NOT spoof chrome.
	if isSparseChromeOnlyWindowTree(json.RawMessage(`{"structuredContent":{"snapshot_id":"s9"},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s9\n- [0] AXWindow \"App\"\n- [1] AXButton \"Show [window close button] subrole=AXCloseButton\""}]}`)) {
		t.Fatal("untrusted AXButton label containing chrome prose/subrole must NOT classify as sparse chrome-only")
	}
	if isSparseChromeOnlyWindowTree(json.RawMessage(`{"structuredContent":{"snapshot_id":"s9"},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s9\n- [0] AXWindow \"App\"\n- [1] AXButton \"Show\" [help=\"press subrole=AXCloseButton now\" actions=[press]]"}]}`)) {
		t.Fatal("quoted help attribute containing subrole=AXCloseButton must NOT classify as sparse chrome-only")
	}
	if isSparseChromeOnlyWindowTree(json.RawMessage(`{"structuredContent":{"snapshot_id":"s9"},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s9"}]}`)) {
		t.Fatal("0-row tree must NOT classify as sparse chrome-only")
	}
	if !isSparseChromeOnlyWindowTree(json.RawMessage(`{"structuredContent":{"snapshot_id":"s9"},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s9\n- [0] Window \"SDL\"\n- [1] TitleBar\n- [2] Button \"Close\" [automation_id=Close]\n- [3] Pane"}]}`)) {
		t.Fatal("Windows UIA chrome-only titlebar + Pane window should classify as sparse chrome-only")
	}
	baseJSON := json.RawMessage(`{"structuredContent":{"snapshot_id":"s1","window_bounds":{"x":0,"y":0,"width":100,"height":50}},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s1"}]}`)
	invalidShot := json.RawMessage(`{"structuredContent":{"window_bounds":{"x":0,"y":0,"width":100,"height":50},"screenshot_frame_valid":false},"content":[{"type":"image","mimeType":"image/png","data":"` + pngB64 + `"}]}`)
	if merged := mergeScreenshotIntoWindowState(baseJSON, invalidShot); strings.Contains(string(merged), `"type":"image"`) {
		t.Fatalf("mergeScreenshotIntoWindowState must reject screenshot_frame_valid:false, got %s", merged)
	}
	mismatchShot := json.RawMessage(`{"structuredContent":{"window_bounds":{"x":0,"y":0,"width":300,"height":200},"screenshot_frame_valid":true},"content":[{"type":"image","mimeType":"image/png","data":"` + pngB64 + `"}]}`)
	if merged := mergeScreenshotIntoWindowState(baseJSON, mismatchShot); strings.Contains(string(merged), `"type":"image"`) {
		t.Fatalf("mergeScreenshotIntoWindowState must reject mismatched window_bounds, got %s", merged)
	}
	// null or zero-dimension base window_bounds must be replaced by valid shot bounds.
	validShot := json.RawMessage(`{"structuredContent":{"window_bounds":{"x":0,"y":0,"width":100,"height":50},"screenshot_frame_valid":true},"content":[{"type":"image","mimeType":"image/png","data":"` + pngB64 + `"}]}`)
	for _, baseBounds := range []string{`null`, `{"x":0,"y":0,"width":0,"height":0}`} {
		nullBase := json.RawMessage(`{"structuredContent":{"snapshot_id":"s1","window_bounds":` + baseBounds + `},"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s1"}]}`)
		merged := mergeScreenshotIntoWindowState(nullBase, validShot)
		if !strings.Contains(string(merged), `"type":"image"`) || !strings.Contains(string(merged), `"width":100`) {
			t.Fatalf("expected base window_bounds=%s to be replaced by valid shot bounds, got %s", baseBounds, merged)
		}
	}
}

func TestStrictWindowSendKeysAndPasteboardGuards(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS sendKeys strict window and pasteboard guard test")
	}

	shortenForTest(t, &windowViewDelay, 0)
	shortenForTest(t, &windowQuickViewDelay, 0)
	selfPID := os.Getpid()
	origFront := frontmostPID
	origPanels := modalPanels
	origActivate := activateAppPID
	origEveryday := everydayChromePID
	origPasteboard := readMacPasteboardChangeCount
	t.Cleanup(func() {
		frontmostPID = origFront
		modalPanels = origPanels
		activateAppPID = origActivate
		everydayChromePID = origEveryday
		readMacPasteboardChangeCount = origPasteboard
	})

	frontmostPID = func(context.Context) (int, error) { return selfPID, nil }
	modalPanels = func(context.Context, int) ([]modalPanel, error) { return nil, nil }
	activateAppPID = func(context.Context, int) {}
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", nil }

	var mu sync.Mutex
	var hotkeyCalls []map[string]any
	var clickCalls []map[string]any
	var verifyStateCalls []map[string]any
	var keyOpCalls []map[string]any
	refuseExactFocus := false
	verifyStatus := "satisfied"
	var pbCount int64 = 10
	var pbErr error
	bumpPasteboardOnHotkey := false

	readMacPasteboardChangeCount = func(context.Context) (int64, error) {
		mu.Lock()
		defer mu.Unlock()
		if pbErr != nil {
			return 0, pbErr
		}
		return pbCount, nil
	}

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec := json.NewDecoder(driverEnd)
		enc := json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			var reply map[string]any
			switch req.Params.Name {
			case "check_permissions":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}, "structuredContent": map[string]any{"accessibility": true, "screen_recording": true, "source": map[string]string{"attribution": "driver-daemon"}}}
			case "start_session":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "started"}}, "structuredContent": map[string]any{"session": req.Params.Arguments["session"], "active": true}}
			case "bring_to_front":
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "brought"}}}
			case "list_windows":
				reply = map[string]any{
					"content": []map[string]string{{"type": "text", "text": "Listed 1 visible window(s)."}},
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"pid": selfPID, "window_id": 77, "app_name": "Finder", "title": "Archive", "layer": 0, "z_index": 10, "is_on_screen": true, "bounds": map[string]any{"width": 800, "height": 600}},
						},
					},
				}
			case "get_window_state":
				reply = map[string]any{
					"content":           []map[string]string{{"type": "text", "text": fmt.Sprintf("window_id=77 pid=%d snapshot_id=s1\n\n- [0] AXWindow \"Archive\" [id=FinderWindow]", selfPID)}},
					"structuredContent": map[string]any{"snapshot_id": "s1", "pid": selfPID, "window_id": 77},
				}
			case "hotkey":
				argsCopy := make(map[string]any, len(req.Params.Arguments))
				for k, v := range req.Params.Arguments {
					argsCopy[k] = v
				}
				mu.Lock()
				hotkeyCalls = append(hotkeyCalls, argsCopy)
				refuse := refuseExactFocus
				if bumpPasteboardOnHotkey {
					pbCount++
				}
				mu.Unlock()
				if refuse {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "exact target window did not become focused"}},
						"structuredContent": map[string]any{"effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "sent"}}}
				}
			case "type_text", "press_key":
				argsCopy := make(map[string]any, len(req.Params.Arguments))
				for k, v := range req.Params.Arguments {
					argsCopy[k] = v
				}
				mu.Lock()
				keyOpCalls = append(keyOpCalls, argsCopy)
				refuse := refuseExactFocus
				mu.Unlock()
				if refuse {
					reply = map[string]any{
						"isError":           true,
						"content":           []map[string]string{{"type": "text", "text": "exact target window did not become focused"}},
						"structuredContent": map[string]any{"effect": "refused"},
					}
				} else {
					reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
				}
			case "click":
				argsCopy := make(map[string]any, len(req.Params.Arguments))
				for k, v := range req.Params.Arguments {
					argsCopy[k] = v
				}
				mu.Lock()
				clickCalls = append(clickCalls, argsCopy)
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "clicked"}}}
			case "verify_state":
				argsCopy := make(map[string]any, len(req.Params.Arguments))
				for k, v := range req.Params.Arguments {
					argsCopy[k] = v
				}
				mu.Lock()
				verifyStateCalls = append(verifyStateCalls, argsCopy)
				st := verifyStatus
				mu.Unlock()
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": st}}, "structuredContent": map[string]any{"status": st}}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": reply}); err != nil {
				return
			}
		}
	}()

	mgr, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	c := &cuaSession{
		op:           &operation{manager: mgr, label: "op-strict"},
		client:       client,
		label:        "s-strict",
		started:      true,
		named:        map[int]float64{selfPID: 77},
		focus:        map[int]focusRecord{},
		desktopCheck: func() error { return nil },
	}

	// 1. strict_window prevents desktop-scope retry when exact target window loses focus.
	mu.Lock()
	refuseExactFocus = true
	hotkeyCalls = nil
	mu.Unlock()
	res, err := c.call(t.Context(), "hotkey", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"keys":["cmd","option","v"],"strict_window":true}`, selfPID)))
	if err == nil && !failed(res) {
		t.Fatalf("expected strict_window focus refusal to fail without desktop retry, got res=%s", res)
	}
	mu.Lock()
	gotCalls := append([]map[string]any(nil), hotkeyCalls...)
	mu.Unlock()
	if len(gotCalls) != 1 {
		t.Fatalf("expected exactly 1 bound hotkey attempt (0 desktop retries), got %d (err=%v res=%s): %+v", len(gotCalls), err, res, gotCalls)
	}
	if _, hasStrict := gotCalls[0]["strict_window"]; hasStrict {
		t.Fatalf("internal strict_window field must not leak to driver: %+v", gotCalls[0])
	}
	if gotCalls[0]["window_id"] != float64(77) || gotCalls[0]["pid"] != float64(selfPID) {
		t.Fatalf("strict_window call must retain pid and window_id, got %+v", gotCalls[0])
	}

	// 2. capture_pasteboard_change_count records count and delta in _meta without leaking flags.
	mu.Lock()
	refuseExactFocus = false
	bumpPasteboardOnHotkey = true
	pbCount = 41
	hotkeyCalls = nil
	mu.Unlock()
	copyRes, err := c.call(t.Context(), "hotkey", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"keys":["cmd","c"],"strict_window":true,"capture_pasteboard_change_count":true}`, selfPID)))
	if err != nil {
		t.Fatalf("strict Cmd+C failed: %v", err)
	}
	var copyPayload struct {
		Meta map[string]any `json:"_meta"`
	}
	if err := json.Unmarshal(copyRes, &copyPayload); err != nil {
		t.Fatalf("unmarshal copyRes: %v", err)
	}
	if copyPayload.Meta["pasteboard_change_count"] != float64(42) || copyPayload.Meta["pasteboard_change_count_changed"] != true {
		t.Fatalf("expected pasteboard_change_count=42 and changed=true, got _meta=%+v", copyPayload.Meta)
	}
	mu.Lock()
	if len(hotkeyCalls) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 Cmd+C call, got %d", len(hotkeyCalls))
	}
	if _, leaked := hotkeyCalls[0]["capture_pasteboard_change_count"]; leaked {
		mu.Unlock()
		t.Fatalf("capture_pasteboard_change_count leaked to driver: %+v", hotkeyCalls[0])
	}
	mu.Unlock()

	// 3. expected_pasteboard_change_count aborts with 0 driver calls when another process modifies the clipboard.
	mu.Lock()
	bumpPasteboardOnHotkey = false
	pbCount = 43
	hotkeyCalls = nil
	mu.Unlock()
	_, err = c.call(t.Context(), "hotkey", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"keys":["cmd","option","v"],"strict_window":true,"expected_pasteboard_change_count":42}`, selfPID)))
	if err == nil || !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_INPUT_NOT_SENT") {
		t.Fatalf("expected COMPUTER_INPUT_NOT_SENT on external pasteboard change, got %v", err)
	}
	mu.Lock()
	dispatched := len(hotkeyCalls)
	mu.Unlock()
	if dispatched != 0 {
		t.Fatalf("expected 0 driver hotkey calls when pasteboard changed externally, got %d", dispatched)
	}

	// 4. Matching expected_pasteboard_change_count succeeds cleanly and strips the guard field.
	mu.Lock()
	pbCount = 42
	hotkeyCalls = nil
	mu.Unlock()
	if _, err := c.call(t.Context(), "hotkey", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"keys":["cmd","option","v"],"strict_window":true,"expected_pasteboard_change_count":42}`, selfPID))); err != nil {
		t.Fatalf("expected matching expected_pasteboard_change_count to succeed, got %v", err)
	}
	mu.Lock()
	if len(hotkeyCalls) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 driver call on matching pasteboard count, got %d", len(hotkeyCalls))
	}
	if _, leaked := hotkeyCalls[0]["expected_pasteboard_change_count"]; leaked {
		mu.Unlock()
		t.Fatalf("expected_pasteboard_change_count leaked to driver: %+v", hotkeyCalls[0])
	}
	mu.Unlock()

	// 5. Unavailable pasteboard count on Cmd+C sets pasteboard_change_count_unavailable=true.
	mu.Lock()
	pbErr = errors.New("osascript unavailable")
	hotkeyCalls = nil
	mu.Unlock()
	unavailRes, err := c.call(t.Context(), "hotkey", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"keys":["cmd","c"],"strict_window":true,"capture_pasteboard_change_count":true}`, selfPID)))
	if err != nil {
		t.Fatalf("Cmd+C with unavailable pasteboard errored unexpectedly: %v", err)
	}
	var unavailPayload struct {
		Meta map[string]any `json:"_meta"`
	}
	if err := json.Unmarshal(unavailRes, &unavailPayload); err != nil {
		t.Fatalf("unmarshal unavailRes: %v", err)
	}
	if unavailPayload.Meta["pasteboard_change_count_unavailable"] != true {
		t.Fatalf("expected pasteboard_change_count_unavailable=true, got _meta=%+v", unavailPayload.Meta)
	}
	if _, hasCount := unavailPayload.Meta["pasteboard_change_count"]; hasCount {
		t.Fatalf("must not attach pasteboard_change_count when unavailable: %+v", unavailPayload.Meta)
	}
	mu.Lock()
	pbErr = nil
	mu.Unlock()

	// 6. strict_window prevents desktop-scope retry on type_text and press_key as well,
	//    and rejects strict_window calls missing window_id.
	mu.Lock()
	refuseExactFocus = true
	keyOpCalls = nil
	mu.Unlock()
	for _, callPair := range []struct {
		tool string
		args string
	}{
		{"type_text", fmt.Sprintf(`{"pid":%d,"window_id":77,"text":"/tmp/work/Archive","strict_window":true}`, selfPID)},
		{"press_key", fmt.Sprintf(`{"pid":%d,"window_id":77,"key":"return","strict_window":true}`, selfPID)},
	} {
		mu.Lock()
		keyOpCalls = nil
		mu.Unlock()
		r, e := c.call(t.Context(), callPair.tool, json.RawMessage(callPair.args))
		if e == nil && !failed(r) {
			t.Fatalf("expected strict_window refusal on %s without desktop retry, got %s", callPair.tool, r)
		}
		mu.Lock()
		nCalls := len(keyOpCalls)
		mu.Unlock()
		if nCalls != 1 {
			t.Fatalf("expected exactly 1 bound attempt for %s (0 desktop retries), got %d", callPair.tool, nCalls)
		}
	}
	if _, err := c.call(t.Context(), "press_key", json.RawMessage(fmt.Sprintf(`{"pid":%d,"key":"return","strict_window":true}`, selfPID))); err == nil || !errors.Is(err, errNotSent) {
		t.Fatalf("expected strict_window without window_id to fail closed with errNotSent, got %v", err)
	}

	// 7. click with verify_selection strips internal keys and attaches _meta.selection_confirmed via verify_state.
	mu.Lock()
	refuseExactFocus = false
	verifyStatus = "satisfied"
	clickCalls = nil
	verifyStateCalls = nil
	mu.Unlock()
	clickRes, err := c.call(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"element_token":"s1:2","verify_selection":true,"verify_selection_role":"AXImage","verify_selection_label":"Inbox"}`, selfPID)))
	if err != nil {
		t.Fatalf("click with verify_selection failed: %v", err)
	}
	var clickPayload struct {
		Meta map[string]any `json:"_meta"`
	}
	if err := json.Unmarshal(clickRes, &clickPayload); err != nil {
		t.Fatalf("unmarshal clickRes: %v", err)
	}
	if clickPayload.Meta["selection_confirmed"] != true {
		t.Fatalf("expected selection_confirmed=true on satisfied verify_state, got _meta=%+v", clickPayload.Meta)
	}
	mu.Lock()
	if len(clickCalls) != 1 || len(verifyStateCalls) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 click and 1 verify_state call, got click=%d verify=%d", len(clickCalls), len(verifyStateCalls))
	}
	for _, forbidden := range []string{"verify_selection", "verify_selection_role", "verify_selection_label"} {
		if _, leaked := clickCalls[0][forbidden]; leaked {
			mu.Unlock()
			t.Fatalf("internal key %q leaked to driver click: %+v", forbidden, clickCalls[0])
		}
	}
	verifyStatus = "unsatisfied"
	mu.Unlock()
	unsatRes, err := c.call(t.Context(), "click", json.RawMessage(fmt.Sprintf(`{"pid":%d,"window_id":77,"element_token":"s1:2","verify_selection":true,"verify_selection_role":"AXImage","verify_selection_label":"Inbox"}`, selfPID)))
	if err != nil {
		t.Fatalf("click with unsatisfied verify_state failed: %v", err)
	}
	clickPayload.Meta = nil
	if err := json.Unmarshal(unsatRes, &clickPayload); err != nil {
		t.Fatalf("unmarshal unsatRes: %v", err)
	}
	if clickPayload.Meta["selection_confirmed"] != false {
		t.Fatalf("expected selection_confirmed=false on unsatisfied verify_state, got _meta=%+v", clickPayload.Meta)
	}
}

func TestFocusAppPreservesOpaqueSheetGuardAndAllowsTransparentOverlay(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-specific focusAppWithPanel overlay check")
	}
	origFront := frontmostPID
	origDisplay := lookupWindowDisplayInfo
	t.Cleanup(func() {
		frontmostPID = origFront
		lookupWindowDisplayInfo = origDisplay
	})
	frontmostPID = func(context.Context) (int, error) { return 87547, nil }
	var overlayAlpha float64 = 1
	lookupWindowDisplayInfo = func(context.Context, int, float64) (windowDisplayInfo, bool) {
		return windowDisplayInfo{OnScreen: true, Alpha: overlayAlpha, Width: 800, Height: 600, Layer: 0}, true
	}
	client := testMCPClient(t, func(method string, params json.RawMessage) (json.RawMessage, error) {
		if method != "tools/call" {
			return json.RawMessage(`{}`), nil
		}
		var req struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, err
		}
		switch req.Name {
		case "list_windows":
			return json.RawMessage(`{"structuredContent":{"windows":[
				{"window_id":29199,"pid":87547,"title":"","layer":0,"z_index":2,"is_on_screen":true},
				{"window_id":29109,"pid":87547,"title":"Bambu Studio","layer":0,"z_index":1,"is_on_screen":true}
			]}}`), nil
		case "get_window_state":
			if wid, _ := req.Arguments["window_id"].(float64); wid == 29199 {
				return json.RawMessage(`{"content":[{"type":"text","text":"degraded"}],"structuredContent":{"degraded_reason":"ax_window_unresolved"}}`), nil
			}
			return json.RawMessage(`{"content":[{"type":"text","text":"window_id=29109 pid=87547 snapshot_id=s1\n- [1] AXWindow \"Bambu Studio\""}],"structuredContent":{"snapshot_id":"s1"}}`), nil
		default:
			return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`), nil
		}
	})
	c := &cuaSession{client: client, label: "test-mac-overlay", leased: 87547}

	// 1. Opaque untitled unresolved-AX child window keeps hotkey guarded and reports structured COMPUTER_INPUT_NOT_SENT.
	_, err := c.focusAppWithPanel(t.Context(), "hotkey", map[string]any{"pid": 87547.0, "window_id": 29109.0, "keys": []any{"cmd", "p"}})
	if err == nil || !strings.Contains(err.Error(), "COMPUTER_INPUT_NOT_SENT") {
		t.Fatalf("expected opaque untitled overlay to guard hotkey, got %v", err)
	}
	if callFailed, driverFailed, code, _ := cuaTimingStatus(nil, err); !callFailed || driverFailed || code != "COMPUTER_INPUT_NOT_SENT" {
		t.Fatalf("expected cuaTimingStatus to log Go-level focus block without driver_failed=true, got (%t,%t,%q)", callFailed, driverFailed, code)
	}

	// 2. Transparent overlay (alpha=0) allows hotkey to reach main window cleanly.
	overlayAlpha = 0
	c.focus = nil
	if _, err := c.focusAppWithPanel(t.Context(), "hotkey", map[string]any{"pid": 87547.0, "window_id": 29109.0, "keys": []any{"cmd", "p"}}); err != nil {
		t.Fatalf("expected transparent overlay to allow hotkey, got %v", err)
	}
}
