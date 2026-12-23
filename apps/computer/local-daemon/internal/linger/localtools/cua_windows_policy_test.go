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
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func TestWindowsInputRefusal(t *testing.T) {
	chromium := func() bool { return true }
	native := func() bool { return false }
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
		{"foreground scroll allowed", "scroll", map[string]any{"pid": 1.0, "window_id": 2.0, "delivery_mode": "foreground"}, native, false, nil},
		{"foreground keys allowed", "type_text", map[string]any{"pid": 1.0, "window_id": 2.0, "delivery_mode": "foreground"}, native, false, nil},
		{"invalid delivery_mode refused", "scroll", map[string]any{"pid": 1.0, "delivery_mode": "magic"}, native, true, []string{"unsupported delivery_mode"}},
		{"desktop point", "scroll", map[string]any{"x": 1.0, "y": 1.0, "scope": "desktop"}, native, true, []string{"Omit scope and target a window with pid and window_id from list_windows, or tell the user what you could not do"}},
		{"window scope", "click", map[string]any{"pid": 1.0, "scope": "window"}, native, false, nil},
		{"chromium double click allowed via controlled foreground", "double_click", map[string]any{"pid": 1.0, "window_id": 2.0}, chromium, false, nil},
		{"chromium right click allowed via controlled foreground", "right_click", map[string]any{"pid": 1.0, "window_id": 2.0}, chromium, false, nil},
		{"native right click", "right_click", map[string]any{"pid": 1.0}, native, false, nil},
		{"chromium click", "click", map[string]any{"pid": 1.0}, chromium, false, nil},
		{"bring to front allowed", "bring_to_front", map[string]any{"pid": 1.0, "window_id": 2.0}, native, false, nil},
		{"move cursor refused", "move_cursor", map[string]any{"x": 1.0, "y": 1.0}, native, true, nil},
		{"invoke menu refused", "invoke_menu", map[string]any{"pid": 1.0}, native, true, nil},
		{"read", "get_window_state", map[string]any{"pid": 1.0, "scope": "desktop"}, native, false, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := windowsInputRefusal(tc.tool, tc.arguments)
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
	scrollOut := windowsRefusedResult("scroll", refusal("background_unavailable"))
	if got := text(scrollOut); strings.Contains(got, "foreground\"") || !strings.Contains(got, "background_unavailable") || !strings.Contains(got, "Do not keep retrying") {
		t.Fatalf("scroll refusal text = %q", got)
	}
	if !strings.Contains(string(scrollOut), `"driver_subcode":"background_unavailable"`) {
		t.Fatalf("expected driver_subcode preserved: %s", scrollOut)
	}
	uipiOut := windowsRefusedResult("click", refusal("background_uipi_blocked"))
	if got := text(uipiOut); !strings.Contains(got, "UIPI") || !strings.Contains(got, "Do not retry") {
		t.Fatalf("uipi refusal text = %q", got)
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

func TestWindowsSchemaHidesDesktopScopeOnly(t *testing.T) {
	input := map[string]any{"properties": map[string]any{"pid": map[string]any{}, "delivery_mode": map[string]any{}, "scope": map[string]any{}}}
	windowsSchema(input)
	props := input["properties"].(map[string]any)
	if _, ok := props["delivery_mode"]; !ok {
		t.Fatal("delivery_mode dropped")
	}
	if _, ok := props["scope"]; ok {
		t.Fatal("scope kept")
	}
	if _, ok := props["pid"]; !ok {
		t.Fatal("pid dropped")
	}
}

func TestWindowsRefusalCircuitBreaker(t *testing.T) {
	c := &cuaSession{goos: "windows"}
	rawRefusal := windowsRefusedResult("scroll", json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"refused"}],"structuredContent":{"code":"background_unavailable"}}`))
	r1 := c.applyWindowsRefusalCircuitBreaker(27608, 198788, rawRefusal)
	r2 := c.applyWindowsRefusalCircuitBreaker(27608, 198788, rawRefusal)
	if strings.Contains(string(r1), `"circuit_breaker":true`) || strings.Contains(string(r2), `"circuit_breaker":true`) {
		t.Fatalf("circuit breaker tripped too early: r1=%s r2=%s", r1, r2)
	}
	r3 := c.applyWindowsRefusalCircuitBreaker(27608, 198788, rawRefusal)
	if !strings.Contains(string(r3), `"circuit_breaker":true`) || !strings.Contains(string(r3), "STOP retrying") {
		t.Fatalf("expected circuit breaker on 3rd refusal: %s", r3)
	}
	// Success resets streak.
	c.applyWindowsRefusalCircuitBreaker(27608, 198788, json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`))
	rAfterReset := c.applyWindowsRefusalCircuitBreaker(27608, 198788, rawRefusal)
	if strings.Contains(string(rAfterReset), `"circuit_breaker":true`) {
		t.Fatalf("expected streak reset after success: %s", rAfterReset)
	}
	// UIPI refusal trips immediately on first hit.
	uipiRefusal := windowsRefusedResult("click", json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"uipi"}],"structuredContent":{"code":"background_uipi_blocked"}}`))
	uipiOut := c.applyWindowsRefusalCircuitBreaker(27608, 999999, uipiRefusal)
	if !strings.Contains(string(uipiOut), `"circuit_breaker":true`) {
		t.Fatalf("expected immediate circuit breaker on UIPI block: %s", uipiOut)
	}
}

func testMCPClient(t *testing.T, handle func(method string, params json.RawMessage) (json.RawMessage, error)) *mcpClient {
	t.Helper()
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
	go client.read()
	t.Cleanup(func() {
		_ = driverEnd.Close()
		_ = clientEnd.Close()
		<-client.done
	})
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64          `json:"id"`
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			res, err := handle(req.Method, req.Params)
			if err != nil {
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32000, "message": err.Error()}})
				continue
			}
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
		}
	}()
	return client
}

func TestWindowsControlledForegroundFallback(t *testing.T) {
	origFront := frontmostPID
	origHost := isLingerHostApp
	t.Cleanup(func() {
		frontmostPID = origFront
		isLingerHostApp = origHost
	})
	var front atomic.Int64
	var raises atomic.Bool
	raises.Store(true)
	front.Store(999)
	frontmostPID = func(context.Context) (int, error) { return int(front.Load()), nil }
	isLingerHostApp = func(_ context.Context, pid int) bool { return pid == 999 }

	type callRecord struct {
		name string
		args map[string]any
	}
	newSession := func(t *testing.T, handler func(name string, args map[string]any) json.RawMessage) (*cuaSession, *[]callRecord) {
		t.Helper()
		var calls []callRecord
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
			calls = append(calls, callRecord{name: req.Name, args: req.Arguments})
			if req.Name == "bring_to_front" && raises.Load() {
				if pid, ok := req.Arguments["pid"].(float64); ok {
					front.Store(int64(pid))
				}
			}
			return handler(req.Name, req.Arguments), nil
		})
		return &cuaSession{
			client: client,
			label:  "test-win",
			goos:   "windows",
			op:     &operation{},
		}, &calls
	}

	// 1. Background scroll refused with background_unavailable -> checkFront allows
	//    Linger host window (pid 999) -> bring_to_front -> retry scroll with delivery_mode="foreground".
	sess, calls := newSession(t, func(name string, args map[string]any) json.RawMessage {
		if name == "scroll" && args["delivery_mode"] != "foreground" {
			return json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"refused"}],"structuredContent":{"code":"background_unavailable"}}`)
		}
		return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)
	})
	res, activated, _, err := sess.sendWindowsInputDetailed(t.Context(), "scroll", map[string]any{
		"pid":       27608.0,
		"window_id": 198788.0,
		"direction": "up",
		"amount":    3.0,
	}, false, false)
	if err != nil || !activated || failed(res) {
		t.Fatalf("expected controlled foreground fallback to succeed: res=%s activated=%v err=%v", res, activated, err)
	}
	if len(*calls) != 3 || (*calls)[0].name != "scroll" || (*calls)[1].name != "bring_to_front" || (*calls)[2].name != "scroll" || (*calls)[2].args["delivery_mode"] != "foreground" {
		t.Fatalf("unexpected call sequence: %+v", *calls)
	}

	// 2. When user switched to an unrelated app after lease, escalation must fail with COMPUTER_USER_TOOK_OVER.
	front.Store(4444)
	isLingerHostApp = func(context.Context, int) bool { return false }
	_, _, _, takeoverErr := sess.sendWindowsInputDetailed(t.Context(), "scroll", map[string]any{
		"pid":       27608.0,
		"window_id": 198788.0,
		"direction": "up",
	}, false, false)
	if uiruntime.ErrorCode(takeoverErr) != "COMPUTER_USER_TOOK_OVER" {
		t.Fatalf("expected COMPUTER_USER_TOOK_OVER when user switched apps, got %v", takeoverErr)
	}

	// 3. UIPI block must NOT escalate to foreground.
	front.Store(999)
	isLingerHostApp = func(_ context.Context, pid int) bool { return pid == 999 }
	uipiSess, uipiCalls := newSession(t, func(name string, _ map[string]any) json.RawMessage {
		return json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"uipi"}],"structuredContent":{"code":"background_uipi_blocked"}}`)
	})
	uipiRes, uipiAct, _, uipiErr := uipiSess.sendWindowsInputDetailed(t.Context(), "click", map[string]any{
		"pid":       27608.0,
		"window_id": 198788.0,
	}, false, false)
	if uipiErr != nil || uipiAct || !failed(uipiRes) || len(*uipiCalls) != 1 {
		t.Fatalf("expected UIPI block not to escalate: res=%s act=%v err=%v calls=%+v", uipiRes, uipiAct, uipiErr, *uipiCalls)
	}

	// 4. Shared everyday browser (agentChrome=true) must never escalate to foreground.
	chromeSess, chromeCalls := newSession(t, func(name string, _ map[string]any) json.RawMessage {
		return json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"occluded"}],"structuredContent":{"code":"background_occluded"}}`)
	})
	chromeRes, chromeAct, _, chromeErr := chromeSess.sendWindowsInputDetailed(t.Context(), "scroll", map[string]any{
		"pid":       27608.0,
		"window_id": 198788.0,
	}, true, false)
	if chromeErr != nil || chromeAct || !failed(chromeRes) || len(*chromeCalls) != 1 {
		t.Fatalf("expected shared browser not to escalate: res=%s act=%v err=%v calls=%+v", chromeRes, chromeAct, chromeErr, *chromeCalls)
	}

	// 5. bring_to_front reports success but the OS keeps another window in
	//    front: no foreground input is dispatched, the background refusal stands.
	raises.Store(false)
	front.Store(999)
	stuckSess, stuckCalls := newSession(t, func(name string, args map[string]any) json.RawMessage {
		if name == "scroll" {
			return json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"refused"}],"structuredContent":{"code":"background_unavailable"}}`)
		}
		return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)
	})
	stuckRes, stuckAct, _, stuckErr := stuckSess.sendWindowsInputDetailed(t.Context(), "scroll", map[string]any{
		"pid":       27608.0,
		"window_id": 198788.0,
	}, false, false)
	if stuckErr != nil || stuckAct || !failed(stuckRes) || len(*stuckCalls) != 2 || (*stuckCalls)[1].name != "bring_to_front" {
		t.Fatalf("expected no foreground dispatch when target did not come to the front: res=%s act=%v err=%v calls=%+v", stuckRes, stuckAct, stuckErr, *stuckCalls)
	}
	// An explicit foreground request in the same state is refused before dispatch.
	_, _, _, explicitErr := stuckSess.sendWindowsInputDetailed(t.Context(), "type_text", map[string]any{
		"pid":           27608.0,
		"window_id":     198788.0,
		"text":          "x",
		"delivery_mode": "foreground",
	}, false, false)
	if uiruntime.ErrorCode(explicitErr) != "COMPUTER_INPUT_NOT_SENT" || !errors.Is(explicitErr, errNotSent) {
		t.Fatalf("expected explicit foreground to be refused when target is not in front, got %v", explicitErr)
	}
	for _, call := range *stuckCalls {
		if call.name == "type_text" {
			t.Fatalf("type_text must not be dispatched when target is not in front: %+v", *stuckCalls)
		}
	}
}

func TestRedactedUIErrorReasonDropsQuotedUserContent(t *testing.T) {
	got := redactedUIErrorReason("COMPUTER_EXPECTATION_FAILED: expected \"Draft saved\", actual 'secret value' in `field`\nsecond line")
	if strings.Contains(got, "Draft saved") || strings.Contains(got, "secret value") || strings.Contains(got, "field") || strings.Contains(got, "second line") || !strings.HasPrefix(got, "COMPUTER_EXPECTATION_FAILED: expected") {
		t.Fatalf("redactedUIErrorReason leaked user content: %q", got)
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
	if err := windowsInputRefusal("invoke_menu", map[string]any{"pid": 1.0}); err == nil || !errors.Is(err, errNotSent) {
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
