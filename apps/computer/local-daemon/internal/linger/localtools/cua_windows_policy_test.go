package localtools

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestWindowsInputRefusal(t *testing.T) {
	chromium := func() bool { return true }
	native := func() bool { return false }
	foregroundGuidance := []string{
		"Do not retry with foreground delivery",
		"omit delivery_mode, try another control or route, or tell the user what you could not do",
	}
	cases := []struct {
		name         string
		tool         string
		arguments    map[string]any
		chromium     func() bool
		refused      bool
		wantContains []string
	}{
		{"background scroll", "scroll", map[string]any{"pid": 1.0, "direction": "down"}, chromium, false, nil},
		{"explicit background", "click", map[string]any{"pid": 1.0, "delivery_mode": "background"}, chromium, false, nil},
		{"foreground scroll", "scroll", map[string]any{"pid": 1.0, "delivery_mode": "foreground"}, native, true, foregroundGuidance},
		{"foreground keys", "type_text", map[string]any{"pid": 1.0, "delivery_mode": "foreground"}, native, true, foregroundGuidance},
		{"desktop point", "scroll", map[string]any{"x": 1.0, "y": 1.0, "scope": "desktop"}, native, true, []string{"Omit scope and target a window with pid and window_id from list_windows, or tell the user what you could not do"}},
		{"window scope", "click", map[string]any{"pid": 1.0, "scope": "window"}, native, false, nil},
		{"chromium double click", "double_click", map[string]any{"pid": 1.0}, chromium, true, nil},
		{"chromium right click", "right_click", map[string]any{"pid": 1.0}, chromium, true, nil},
		{"native right click", "right_click", map[string]any{"pid": 1.0}, native, false, nil},
		{"chromium click", "click", map[string]any{"pid": 1.0}, chromium, false, nil},
		{"bring to front", "bring_to_front", map[string]any{"pid": 1.0}, native, true, nil},
		{"move cursor", "move_cursor", map[string]any{"x": 1.0, "y": 1.0}, native, true, nil},
		{"read", "get_window_state", map[string]any{"pid": 1.0, "scope": "desktop"}, native, false, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := windowsInputRefusal(tc.tool, tc.arguments, tc.chromium)
			if tc.refused != (err != nil) {
				t.Fatalf("refused = %v, want %v (%v)", err != nil, tc.refused, err)
			}
			if err != nil && (!errors.Is(err, errNotSent) || !strings.HasPrefix(err.Error(), "COMPUTER_INPUT_NOT_SENT")) {
				t.Fatalf("refusal is not a not-sent error: %v", err)
			}
			for _, phrase := range tc.wantContains {
				if !strings.Contains(err.Error(), phrase) {
					t.Fatalf("refusal %q missing guidance %q", err.Error(), phrase)
				}
			}
		})
	}
}

func TestWindowsRefusedResult(t *testing.T) {
	refusal := func(code string) json.RawMessage {
		return json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Retry this action with delivery_mode:\"foreground\""}],"structuredContent":{"code":"` + code + `"}}`)
	}
	text := func(result json.RawMessage) string {
		var reply struct {
			Content []struct{ Text string } `json:"content"`
		}
		if err := json.Unmarshal(result, &reply); err != nil || len(reply.Content) != 1 {
			t.Fatalf("result content: %s", result)
		}
		return reply.Content[0].Text
	}
	if got := text(windowsRefusedResult("scroll", refusal("background_unavailable"))); strings.Contains(got, "foreground\"") || !strings.Contains(got, "element_token") {
		t.Fatalf("scroll refusal text = %q", got)
	}
	if got := text(windowsRefusedResult("click", refusal("window_minimized"))); !strings.Contains(got, "restore") {
		t.Fatalf("minimized refusal text = %q", got)
	}
	other := refusal("element_not_found")
	if got := windowsRefusedResult("click", other); string(got) != string(other) {
		t.Fatalf("other refusal changed: %s", got)
	}
	success := json.RawMessage(`{"content":[{"type":"text","text":"ok"}],"structuredContent":{"code":"background_unavailable"}}`)
	if got := windowsRefusedResult("click", success); string(got) != string(success) {
		t.Fatalf("success changed: %s", got)
	}
}

func TestWindowsSchemaHidesForegroundFields(t *testing.T) {
	input := map[string]any{"properties": map[string]any{"pid": map[string]any{}, "delivery_mode": map[string]any{}, "scope": map[string]any{}}}
	windowsSchema(input)
	props := input["properties"].(map[string]any)
	if _, ok := props["delivery_mode"]; ok {
		t.Fatal("delivery_mode kept")
	}
	if _, ok := props["scope"]; ok {
		t.Fatal("scope kept")
	}
	if _, ok := props["pid"]; !ok {
		t.Fatal("pid dropped")
	}
}

func TestWindowsTargetWindowFromElementToken(t *testing.T) {
	c := &cuaSession{op: &operation{}}
	c.op.reads.observe(cuaRead(t, "window_id=9 pid=42 snapshot_id=s1\n- [3] AXButton \"Send\"", map[string]string{"snapshot_id": "s1"}))
	cases := []struct {
		name        string
		arguments   map[string]any
		pid, window int64
	}{
		{"token only", map[string]any{"element_token": "s1:3"}, 42, 9},
		{"token and pid", map[string]any{"pid": 42.0, "element_token": "s1:3"}, 42, 9},
		{"named window", map[string]any{"pid": 42.0, "window_id": 7.0, "element_token": "s1:3"}, 42, 7},
		{"token of another app", map[string]any{"pid": 5.0, "element_token": "s1:3"}, 5, 0},
		{"unknown token", map[string]any{"element_token": "s9:1"}, 0, 0},
	}
	for _, tc := range cases {
		pid, window := c.targetWindow(tc.arguments)
		if pid != tc.pid || window != tc.window {
			t.Fatalf("%s: got pid %d window %d, want %d %d", tc.name, pid, window, tc.pid, tc.window)
		}
	}
}

func TestWindowsRestore(t *testing.T) {
	restored := func(int64, int64) (bool, error) { return true, nil }
	open := func(int64, int64) (bool, error) { return false, nil }
	stuck := func(int64, int64) (bool, error) { return false, errors.New("window 9 stayed minimized") }
	called := false
	never := func(int64, int64) (bool, error) { called = true; return true, nil }

	if err := windowsRestore("get_window_state", 42, 9, restored); err != nil {
		t.Fatalf("restored read refused: %v", err)
	}
	if err := windowsRestore("click", 42, 9, open); err != nil {
		t.Fatalf("input to an open window refused: %v", err)
	}
	if err := windowsRestore("click", 42, 9, restored); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "get_window_state") {
		t.Fatalf("input to a restored window = %v", err)
	}
	if err := windowsRestore("type_text", 42, 9, stuck); !errors.Is(err, errNotSent) {
		t.Fatalf("input to a stuck window = %v", err)
	}
	if err := windowsRestore("get_window_state", 42, 9, stuck); err == nil || errors.Is(err, errNotSent) {
		t.Fatalf("read of a stuck window = %v", err)
	}
	if err := windowsRestore("click", 42, 0, never); err != nil || called {
		t.Fatalf("input without a window: err %v, restore called %v", err, called)
	}
	if err := windowsRestore("list_windows", 42, 9, never); err != nil || called {
		t.Fatalf("list_windows: err %v, restore called %v", err, called)
	}
}

func TestValidateWindowsOpenURL(t *testing.T) {
	root := t.TempDir()
	workDir := filepath.Join(root, "work")
	homeDir := filepath.Join(root, "home")
	outsideDir := filepath.Join(root, "outside")
	for _, d := range []string{workDir, homeDir, outsideDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	workHTML := filepath.Join(workDir, "report.html")
	homeHTML := filepath.Join(homeDir, "notes.html")
	outsideHTML := filepath.Join(outsideDir, "other.html")
	workExe := filepath.Join(workDir, "run.ps1")
	workURLShortcut := filepath.Join(workDir, "evil.url")
	workPy := filepath.Join(workDir, "script.py")
	workChm := filepath.Join(workDir, "help.chm")
	for _, f := range []string{workHTML, homeHTML, outsideHTML, workExe, workURLShortcut, workPy, workChm} {
		if err := os.WriteFile(f, []byte("ok"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	for _, okURL := range []string{
		"https://example.com/path?a=1",
		"http://127.0.0.1:8080/demo",
		testFileURL(workHTML),
		testFileURL(homeHTML),
	} {
		if got, err := validateWindowsOpenURL(okURL, workDir, homeDir); err != nil || got == "" {
			t.Fatalf("valid URL %q rejected: got=%q err=%v", okURL, got, err)
		}
	}

	for _, badURL := range []string{
		"",
		"javascript:alert(1)",
		"file://evil/share/a.html",
		"https://example.com\nfoo",
		testFileURL(outsideHTML),
		testFileURL(workExe),
		testFileURL(workURLShortcut),
		testFileURL(workPy),
		testFileURL(workChm),
		"file:///C:/work/report.html:ads",
	} {
		if got, err := validateWindowsOpenURL(badURL, workDir, homeDir); err == nil {
			t.Fatalf("invalid URL %q accepted as %q", badURL, got)
		}
	}
}

func TestCallWindowsOpenURLRefusesWhenJournalBlocked(t *testing.T) {
	journal, err := openJournal(filepath.Join(t.TempDir(), "action.json"))
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := journal.begin(t.Context(), actionIdentity{AgentID: "a1", OperationID: "op-prev", Session: "s"})
	if err != nil {
		t.Fatal(err)
	}
	if err := receipt.finish(false); err != nil {
		t.Fatal(err)
	}

	c := &cuaSession{
		label: "s2",
		op: &operation{
			manager: &Manager{journal: journal},
		},
	}
	if _, err := c.callWindowsOpenURL(t.Context(), json.RawMessage(`{"url":"https://example.com/"}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_ACTION_UNKNOWN") {
		t.Fatalf("expected journal block on open_url, got err=%v", err)
	}
}

func TestNormalizeWindowsKeyArgsPreventsWinLock(t *testing.T) {
	// 1. hotkey keys array normalizes cmd/command/super/meta -> ctrl and option/opt -> alt, deduplicating modifiers.
	hotkeyCases := []struct {
		in   []any
		want []string
	}{
		{[]any{"cmd", "l"}, []string{"ctrl", "l"}},
		{[]any{"Command", "Shift", "s"}, []string{"ctrl", "Shift", "s"}},
		{[]any{"super", "l"}, []string{"ctrl", "l"}},
		{[]any{"meta", "a"}, []string{"ctrl", "a"}},
		{[]any{"option", "f4"}, []string{"alt", "f4"}},
		{[]any{"opt", "Tab"}, []string{"alt", "Tab"}},
		{[]any{"cmd", "ctrl", "s"}, []string{"ctrl", "s"}},
	}
	for _, tc := range hotkeyCases {
		args := map[string]any{"pid": 10.0, "window_id": 20.0, "keys": tc.in}
		normalizeWindowsKeyArgs("hotkey", args)
		raw := args["keys"].([]any)
		got := make([]string, len(raw))
		for i, v := range raw {
			got[i] = v.(string)
		}
		if !slices.Equal(got, tc.want) {
			t.Fatalf("hotkey %v -> %v, want %v", tc.in, got, tc.want)
		}
	}

	// 2. press_key normalizes combo strings (preserving literal '+' and trailing '++') and modifiers arrays.
	pressCases := []struct {
		key      string
		mods     []any
		wantKey  string
		wantMods []string
	}{
		{"cmd+l", nil, "ctrl+l", nil},
		{"Super+Shift+S", nil, "ctrl+Shift+S", nil},
		{"option+f4", nil, "alt+f4", nil},
		{"cmd++", nil, "ctrl++", nil},
		{"+", nil, "+", nil},
		{"l", []any{"cmd", "ctrl"}, "l", []string{"ctrl"}},
		{"s", []any{"command", "opt"}, "s", []string{"ctrl", "alt"}},
	}
	for _, tc := range pressCases {
		args := map[string]any{"pid": 10.0, "window_id": 20.0, "key": tc.key}
		if tc.mods != nil {
			args["modifiers"] = tc.mods
		}
		normalizeWindowsKeyArgs("press_key", args)
		if args["key"] != tc.wantKey {
			t.Fatalf("press_key %q -> %q, want %q", tc.key, args["key"], tc.wantKey)
		}
		if tc.wantMods != nil {
			raw := args["modifiers"].([]any)
			got := make([]string, len(raw))
			for i, v := range raw {
				got[i] = v.(string)
			}
			if !slices.Equal(got, tc.wantMods) {
				t.Fatalf("press_key modifiers %v -> %v, want %v", tc.mods, got, tc.wantMods)
			}
		}
	}

	// 3. click modifier array also normalizes cmd/opt.
	clickArgs := map[string]any{"pid": 10.0, "window_id": 20.0, "modifier": []any{"cmd", "opt"}}
	normalizeWindowsKeyArgs("click", clickArgs)
	if raw := clickArgs["modifier"].([]any); len(raw) != 2 || raw[0] != "ctrl" || raw[1] != "alt" {
		t.Fatalf("click modifier normalized = %v, want [ctrl alt]", raw)
	}
}

func TestWindowsOSHintsRunActionsReadSchemaAndInvokeMenuRefusal(t *testing.T) {
	// Windows hints must not leak macOS-only cmd+ / Finder prose.
	winTypeNote := typeTextOSNote("windows")
	if strings.Contains(winTypeNote, "cmd+") || strings.Contains(winTypeNote, "macOS") || !strings.Contains(winTypeNote, "ctrl+l") || !strings.Contains(winTypeNote, "ctrl+s") {
		t.Fatalf("unexpected Windows type_text note: %q", winTypeNote)
	}
	winDblHint := doubleClickFallbackHint("windows")
	if strings.Contains(winDblHint, "cmd+") || strings.Contains(winDblHint, "Finder") {
		t.Fatalf("Windows double_click hint leaked macOS prose: %q", winDblHint)
	}
	if macTypeNote := typeTextOSNote("darwin"); !strings.Contains(macTypeNote, "cmd+shift+g") {
		t.Fatalf("macOS type_text note missing cmd+shift+g: %q", macTypeNote)
	}

	// Windows run_actions exposes read schema for clickMany({screenshot: true}) and omits invoke_menu.
	winBatch := buildRunActionsTool("windows")
	var winSchema struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(winBatch.InputSchema, &winSchema); err != nil {
		t.Fatal(err)
	}
	if len(winSchema.Properties["read"]) == 0 {
		t.Fatalf("Windows run_actions schema missing read property: %s", winBatch.InputSchema)
	}
	if strings.Contains(string(winBatch.InputSchema), `"invoke_menu"`) {
		t.Fatalf("Windows run_actions schema must not expose invoke_menu: %s", winBatch.InputSchema)
	}
	macBatch := buildRunActionsTool("darwin")
	if !strings.Contains(string(macBatch.InputSchema), `"invoke_menu"`) || !strings.Contains(string(macBatch.InputSchema), `"read"`) {
		t.Fatalf("macOS run_actions schema missing invoke_menu or read: %s", macBatch.InputSchema)
	}

	// invoke_menu is refused pre-dispatch on Windows.
	if err := windowsInputRefusal("invoke_menu", map[string]any{"pid": 1.0}, func() bool { return false }); err == nil || !errors.Is(err, errNotSent) {
		t.Fatalf("expected windowsInputRefusal to refuse invoke_menu, got %v", err)
	}
}

func TestWindowsDetectNewOwnedWindowsPopulatesConfirmedModalIDs(t *testing.T) {
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct{ ID uint64 }
			if dec.Decode(&req) != nil {
				return
			}
			reply := map[string]any{
				"content": []any{},
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 100, "pid": 42, "app_name": "Notepad", "title": "note.txt", "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 600}},
						{"window_id": 201, "pid": 42, "app_name": "Notepad", "title": "\u53e6\u5b58\u4e3a", "is_on_screen": true, "bounds": map[string]any{"width": 640, "height": 420}},
						{"window_id": 202, "pid": 42, "app_name": "Notepad", "title": "", "is_on_screen": true, "bounds": map[string]any{"width": 400, "height": 300}},
						{"window_id": 203, "pid": 42, "app_name": "Notepad", "title": "Tooltip", "is_on_screen": true, "bounds": map[string]any{"width": 30, "height": 20}},
						{"window_id": 204, "pid": 42, "app_name": "Notepad", "title": "Hidden Dialog", "is_on_screen": false, "bounds": map[string]any{"width": 500, "height": 300}},
					},
				},
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	c := &cuaSession{client: client, label: "s"}
	c.recordWindowsList(42, []listedWindow{{WindowID: 100, PID: 42, Title: "note.txt", IsOnScreen: true}})

	notes, dialogIDs, _ := c.detectNewOwnedWindows(t.Context(), "windows", 42.0, 100.0, "s", panelProbeResult{})
	if len(notes) == 0 || !strings.Contains(string(notes[0]), "NEW_OWNED_WINDOW window_id=201") {
		t.Fatalf("expected NEW_OWNED_WINDOW note for dialog 201, got %s", notes)
	}
	if !slices.Equal(dialogIDs, []uint32{201}) {
		t.Fatalf("expected Windows confirmedDialogIDs=[201] (excluding untitled/tiny/offscreen), got %v", dialogIDs)
	}
}

func TestWindowsHiDPIScreenshotScalingAndInvalidVisualFrame(t *testing.T) {
	// 1. HiDPI 2560x1600 -> 1280x800 logical window bounds normalization & coordinate scaling.
	src := image.NewRGBA(image.Rect(0, 0, 1200, 800))
	for y := range 800 {
		for x := range 1200 {
			src.SetRGBA(x, y, color.RGBA{R: uint8(x % 256), G: uint8(y % 256), B: 90, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, src); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": "window_id=77 pid=100 size=1200x800 elements=2 snapshot_id=s01"},
			map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(buf.Bytes())},
		},
		"structuredContent": map[string]any{
			"window_bounds": map[string]any{"x": 0.0, "y": 0.0, "width": 600.0, "height": 400.0},
		},
	})
	normalized, scale, sawImage := normalizeWindowScreenshot(raw)
	if !sawImage || scale.scaleX != 2 || scale.scaleY != 2 || !strings.Contains(string(normalized), "size=600x400") {
		t.Fatalf("HiDPI normalization mismatch: sawImage=%v scale=%+v", sawImage, scale)
	}
	c := &cuaSession{}
	c.setCoordScale(100.0, 77.0, scale)
	args := map[string]any{"pid": 100.0, "window_id": 77.0, "x": 150.0, "y": 100.0}
	c.scalePointerArgs("click", args)
	if args["x"] != 300.0 || args["y"] != 200.0 {
		t.Fatalf("HiDPI click scaling = (%v, %v), want (300, 200)", args["x"], args["y"])
	}

	// 2. screenshot_frame_valid: false must NOT normalize or poison c.coordScale
	//    even when the fallback desktop crop is much larger than window_bounds,
	//    and withWindowState strips pixels and marks visual_status="unavailable".
	invalidRaw, _ := json.Marshal(map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": "window_id=77 pid=100 size=1200x800 elements=2 snapshot_id=s01"},
			map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(buf.Bytes())},
		},
		"structuredContent": map[string]any{
			"window_bounds":          map[string]any{"x": 0.0, "y": 0.0, "width": 600.0, "height": 400.0},
			"screenshot_frame_valid": false,
		},
	})
	_, invalidScale, invalidSaw := normalizeWindowScreenshot(invalidRaw)
	if invalidSaw || invalidScale.scaleX != 1 || invalidScale.scaleY != 1 {
		t.Fatalf("invalid screenshot frame must not produce scale or sawImage: saw=%v scale=%+v", invalidSaw, invalidScale)
	}

	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })

	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct{ ID uint64 }
			if dec.Decode(&req) != nil {
				return
			}
			reply := map[string]any{
				"content": []any{
					map[string]any{"type": "text", "text": "window_id=77 pid=100 size=1200x800 snapshot_id=s01\n- [1] Button \"OK\""},
					map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(buf.Bytes())},
				},
				"structuredContent": map[string]any{
					"snapshot_id":            "s01",
					"window_bounds":          map[string]any{"x": 0.0, "y": 0.0, "width": 600.0, "height": 400.0},
					"screenshot_frame_valid": false,
				},
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	cVis := &cuaSession{client: client, op: &operation{}, label: "s"}
	visOut, _, _ := cVis.withWindowState(t.Context(), "click", map[string]any{"pid": 100.0, "window_id": 77.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), "always")
	if !strings.Contains(string(visOut), `"visual_status":"unavailable"`) || strings.Contains(string(visOut), `"type":"image"`) {
		t.Fatalf("expected invalid screenshot frame to strip image and report visual_status=unavailable, got %s", visOut)
	}
	if poisonedScale, ok := cVis.coordScaleFor(100.0, 77.0); ok {
		t.Fatalf("screenshot_frame_valid=false must not poison coordScale, got %+v", poisonedScale)
	}
}
