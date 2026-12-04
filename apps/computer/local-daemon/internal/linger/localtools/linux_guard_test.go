package localtools

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type fakeDriverCall struct {
	Command string
	Args    []string
}

type fakeLinuxDriver struct {
	mu           sync.Mutex
	activeWindow string
	windowTitle  string
	windowState  string
	onAction     func(command string, args []string) (output []byte, errMsg string)
	calls        []fakeDriverCall
}

func (f *fakeLinuxDriver) setActive(windowID, title string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.activeWindow = windowID
	f.windowTitle = title
}

func (f *fakeLinuxDriver) inputCalls() []fakeDriverCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	var inputs []fakeDriverCall
	for _, call := range f.calls {
		switch call.Command {
		case "active-window", "window-title", "window-pid", "screenshot", "accessibility", "list-windows":
			continue
		case "semantic-ui":
			if len(call.Args) == 1 && (strings.Contains(call.Args[0], `"kind":"state"`) || strings.Contains(call.Args[0], `"kind":"observe"`)) {
				continue
			}
		}
		inputs = append(inputs, call)
	}
	return inputs
}

func (f *fakeLinuxDriver) resetCalls() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = nil
}

func (f *fakeLinuxDriver) handle(command string, args []string) (status string, output []byte, errMsg string) {
	f.mu.Lock()
	f.calls = append(f.calls, fakeDriverCall{Command: command, Args: slices.Clone(args)})
	active := f.activeWindow
	title := f.windowTitle
	state := f.windowState
	hook := f.onAction
	f.mu.Unlock()

	if hook != nil {
		if out, errText := hook(command, args); out != nil || errText != "" {
			if errText != "" {
				return "unsupported", nil, errText
			}
			return "confirmed", out, ""
		}
	}

	switch command {
	case "active-window":
		return "confirmed", []byte(active), ""
	case "window-title":
		if strings.TrimSpace(active) == "" || strings.TrimSpace(active) == "0" {
			return "confirmed", nil, ""
		}
		return "confirmed", []byte(title), ""
	case "accessibility":
		return "confirmed", nil, ""
	case "screenshot":
		// Minimal fake image bytes; tests do not decode screenshots.
		return "confirmed", []byte("png"), ""
	case "semantic-ui":
		if state != "" {
			return "confirmed", []byte(state), ""
		}
		if strings.TrimSpace(active) == "" || strings.TrimSpace(active) == "0" {
			return "unsupported", nil, "No single active desktop window"
		}
		payload, _ := json.Marshal(map[string]any{
			"window":   title,
			"app":      "gnome-terminal",
			"elements": []map[string]any{{"ref": map[string]any{"path": "/1"}, "role": "terminal", "name": "Terminal"}},
		})
		return "confirmed", payload, ""
	default:
		return "confirmed", nil, ""
	}
}

func newFakeLinuxHarness(t *testing.T, initialWindow, initialTitle string) (*operation, *fakeLinuxDriver, *Manager) {
	t.Helper()
	prevHost := linuxHost
	linuxHost = func() bool { return true }
	t.Cleanup(func() { linuxHost = prevHost })

	shortenForTest(t, &batchPause, time.Millisecond)
	shortenForTest(t, &overviewSettle, time.Millisecond)
	shortenForTest(t, &inputPause, time.Millisecond)

	manager, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if manager.journal == nil {
		manager.journal, err = openJournal(t.TempDir() + "/action.json")
		if err != nil {
			t.Fatal(err)
		}
	}

	driver := &fakeLinuxDriver{activeWindow: initialWindow, windowTitle: initialTitle}
	clientToServerR, clientToServerW := io.Pipe()
	serverToClientR, serverToClientW := io.Pipe()
	exited := make(chan struct{})

	go func() {
		defer close(exited)
		defer serverToClientW.Close()
		scanner := bufio.NewScanner(clientToServerR)
		scanner.Buffer(make([]byte, 64*1024), maxMCPBytes)
		for scanner.Scan() {
			var req struct {
				ID     uint64 `json:"id"`
				Method string `json:"method"`
				Params struct {
					Name      string `json:"name"`
					Arguments struct {
						Command string   `json:"command"`
						Args    []string `json:"args"`
					} `json:"arguments"`
				} `json:"params"`
			}
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				return
			}
			cmd := req.Params.Arguments.Command
			status, output, errMsg := driver.handle(cmd, req.Params.Arguments.Args)
			var receipt map[string]any
			if cmd == "semantic-ui" {
				if errMsg != "" {
					receipt = map[string]any{"status": status, "error": errMsg}
				} else {
					var parsed map[string]any
					_ = json.Unmarshal(output, &parsed)
					receipt = parsed
				}
			} else {
				receipt = map[string]any{
					"status":        status,
					"output_base64": base64.StdEncoding.EncodeToString(output),
				}
				if errMsg != "" {
					receipt["error"] = errMsg
				}
			}
			receiptJSON, _ := json.Marshal(receipt)
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]string{{"type": "text", "text": string(receiptJSON)}},
				},
			})
			if _, err := serverToClientW.Write(append(resp, '\n')); err != nil {
				return
			}
		}
	}()

	client := &mcpClient{
		pending:   map[uint64]chan rpcReply{},
		stdin:     clientToServerW,
		stdout:    serverToClientR,
		writeSlot: make(chan struct{}, 1),
		done:      make(chan struct{}),
		exited:    exited,
		stop:      func() { _ = clientToServerW.Close() },
	}
	go client.read()

	t.Cleanup(func() {
		_ = client.close()
		_ = clientToServerR.Close()
		_ = serverToClientR.Close()
	})

	op := &operation{
		manager:  manager,
		ctx:      context.Background(),
		label:    "linux-guard-test",
		spec:     provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
		identity: mcpproxy.OperationIdentity{OperationID: "op-1"},
		linux:    client,
	}
	return op, driver, manager
}

type parsedToolResult struct {
	IsError bool `json:"isError"`
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	StructuredContent struct {
		Outcome string `json:"outcome"`
	} `json:"structuredContent"`
}

func parseToolResult(t *testing.T, raw json.RawMessage) parsedToolResult {
	t.Helper()
	var parsed parsedToolResult
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal tool result %q: %v", string(raw), err)
	}
	return parsed
}

func parseReportMap(t *testing.T, parsed parsedToolResult) map[string]any {
	t.Helper()
	for _, item := range parsed.Content {
		if item.Type == "text" && strings.HasPrefix(strings.TrimSpace(item.Text), "{") {
			var report map[string]any
			if err := json.Unmarshal([]byte(item.Text), &report); err == nil {
				return report
			}
		}
	}
	t.Fatalf("no JSON report found in tool result content: %+v", parsed.Content)
	return nil
}

func assertNoActiveWindowError(t *testing.T, raw json.RawMessage, err error) {
	t.Helper()
	if raw != nil {
		t.Fatalf("expected nil result with error, got result=%s err=%v", raw, err)
	}
	if !errors.Is(err, errNoActiveWindow) || !errors.Is(err, errNotSent) {
		t.Fatalf("err = %v, want errNoActiveWindow wrapping errNotSent", err)
	}
	if !strings.Contains(err.Error(), "NO_ACTIVE_WINDOW") {
		t.Fatalf("err text missing NO_ACTIVE_WINDOW: %v", err)
	}
	// Verify server.go's toolError maps errNoActiveWindow to isError=true and outcome=not_dispatched.
	wire := parseToolResult(t, toolError(err, true))
	if !wire.IsError || wire.StructuredContent.Outcome != "not_dispatched" {
		t.Fatalf("toolError = %+v, want isError=true outcome=not_dispatched", wire)
	}
}

func TestLinuxNoActiveWindowRefusesTypeText(t *testing.T) {
	for _, tc := range []struct {
		name          string
		activeReply   string
		priorObserved bool
	}{
		{name: "empty-no-prior-observation", activeReply: "", priorObserved: false},
		{name: "empty-after-screenshot-observation", activeReply: "", priorObserved: true},
		{name: "whitespace-active-window", activeReply: "  \n", priorObserved: false},
		{name: "x11-none-zero-window", activeReply: "0", priorObserved: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			op, driver, manager := newFakeLinuxHarness(t, tc.activeReply, "")
			if tc.priorObserved {
				if _, err := op.linuxComputerCall(context.Background(), "screenshot", json.RawMessage(`{}`)); err != nil {
					t.Fatalf("screenshot: %v", err)
				}
				driver.resetCalls()
			}
			raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"hello overview"}`))
			assertNoActiveWindowError(t, raw, err)
			if got := driver.inputCalls(); len(got) != 0 {
				t.Fatalf("expected 0 driver input calls, got %+v", got)
			}
			if manager.journal.blocked() {
				t.Fatal("refused input left the action journal blocked")
			}
		})
	}
}

func TestLinuxNoActiveWindowRefusesUnsafePressKey(t *testing.T) {
	unsafeKeys := []string{
		"Return", "Enter", "return", "ctrl+a", "a", "Super+l", "Super_L+l",
		"super+tab", "alt+F4", "Escape+a", "shift+Escape", "space", "Tab", "",
	}
	for _, key := range unsafeKeys {
		t.Run("key="+key, func(t *testing.T) {
			op, driver, manager := newFakeLinuxHarness(t, "", "")
			// Simulate prior screenshot observation in Overview (empty == empty).
			op.linuxWindow = []byte{}
			args, _ := json.Marshal(map[string]string{"key": key})
			raw, err := op.linuxComputerCall(context.Background(), "press_key", args)
			assertNoActiveWindowError(t, raw, err)
			if got := driver.inputCalls(); len(got) != 0 {
				t.Fatalf("key %q: expected 0 driver input calls, got %+v", key, got)
			}
			if manager.journal.blocked() {
				t.Fatalf("key %q: refused input left journal blocked", key)
			}
		})
	}
}

func TestLinuxNoActiveWindowAllowsOverviewDismissKeys(t *testing.T) {
	allowedKeys := []string{"Escape", "Esc", "escape", "Super", "super", "Super_L", "Super_R", "win", "meta"}
	for _, key := range allowedKeys {
		t.Run("key="+key, func(t *testing.T) {
			op, driver, _ := newFakeLinuxHarness(t, "", "")
			op.linuxWindow = []byte{}
			args, _ := json.Marshal(map[string]string{"key": key})
			raw, err := op.linuxComputerCall(context.Background(), "press_key", args)
			if err != nil {
				t.Fatalf("key %q failed: %v", key, err)
			}
			res := parseToolResult(t, raw)
			if res.IsError {
				t.Fatalf("key %q unexpectedly errored: %s", key, raw)
			}
			report := parseReportMap(t, res)
			if completed, ok := report["completed"].(bool); !ok || !completed {
				t.Fatalf("key %q: expected completed=true, got %v", key, report)
			}
			inputs := driver.inputCalls()
			if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{key}) {
				t.Fatalf("key %q: driver inputs = %+v, want [key %s]", key, inputs, key)
			}
		})
	}
}

func TestLinuxNoActiveWindowAllowsPointerActions(t *testing.T) {
	for _, tc := range []struct {
		tool    string
		args    string
		wantCmd string
	}{
		{tool: "click", args: `{"x":100,"y":200}`, wantCmd: "click"},
		{tool: "click", args: `{"x":100,"y":200,"button":"right"}`, wantCmd: "click"},
		{tool: "move", args: `{"x":50,"y":60}`, wantCmd: "move"},
		{tool: "drag", args: `{"x":10,"y":20,"to_x":30,"to_y":40}`, wantCmd: "drag"},
		{tool: "scroll", args: `{"direction":"down","steps":3}`, wantCmd: "scroll"},
	} {
		t.Run(tc.tool, func(t *testing.T) {
			op, driver, _ := newFakeLinuxHarness(t, "", "")
			op.linuxWindow = []byte{}
			raw, err := op.linuxComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
			if err != nil {
				t.Fatalf("%s failed: %v", tc.tool, err)
			}
			res := parseToolResult(t, raw)
			if res.IsError {
				t.Fatalf("%s unexpectedly errored: %s", tc.tool, raw)
			}
			report := parseReportMap(t, res)
			if completed, ok := report["completed"].(bool); !ok || !completed {
				t.Fatalf("%s: expected completed=true, got %v", tc.tool, report)
			}
			inputs := driver.inputCalls()
			if len(inputs) != 1 || inputs[0].Command != tc.wantCmd {
				t.Fatalf("%s: driver inputs = %+v, want command %s", tc.tool, inputs, tc.wantCmd)
			}
		})
	}
}

func TestLinuxNoActiveWindowAfterFocusedWindowAllowsImmediateRecovery(t *testing.T) {
	op, driver, _ := newFakeLinuxHarness(t, "12345", "Terminal")
	op.linuxWindow = []byte("12345")

	// Desktop transitions to GNOME Overview (no active window).
	driver.setActive("", "")
	raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"oops"}`))
	assertNoActiveWindowError(t, raw, err)
	if len(driver.inputCalls()) != 0 {
		t.Fatalf("expected 0 driver inputs, got %+v", driver.inputCalls())
	}

	// Immediate Escape recovery succeeds without hitting a stale WINDOW_CHANGED.
	raw, err = op.linuxComputerCall(context.Background(), "press_key", json.RawMessage(`{"key":"Escape"}`))
	if err != nil {
		t.Fatalf("Escape recovery failed: %v", err)
	}
	res := parseToolResult(t, raw)
	if res.IsError {
		t.Fatalf("Escape recovery errored: %s", raw)
	}
	inputs := driver.inputCalls()
	if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{"Escape"}) {
		t.Fatalf("expected [key Escape], got %+v", inputs)
	}
}

func TestLinuxRunActionsRefusesTypeAndUnsafeKeyWhenEmpty(t *testing.T) {
	for _, tc := range []struct {
		name    string
		actions string
	}{
		{
			name:    "type-step-0",
			actions: `{"actions":[{"tool":"type_text","text":"hello"}]}`,
		},
		{
			name:    "return-then-type",
			actions: `{"actions":[{"tool":"press_key","key":"Return"},{"tool":"type_text","text":"hello"}]}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			op, driver, manager := newFakeLinuxHarness(t, "", "")
			op.linuxWindow = []byte{}
			raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(tc.actions))
			assertNoActiveWindowError(t, raw, err)
			if got := driver.inputCalls(); len(got) != 0 {
				t.Fatalf("expected 0 driver inputs, got %+v", got)
			}
			if manager.journal.blocked() {
				t.Fatal("refused run_actions left journal blocked")
			}
		})
	}
}

func assertMidBatchNoActiveWindowStopped(t *testing.T, raw json.RawMessage, err error, wantDone, wantTotal int) {
	t.Helper()
	if err != nil {
		t.Fatalf("expected mid-batch stopped result (not raw error / not_dispatched), got err=%v", err)
	}
	res := parseToolResult(t, raw)
	if res.IsError {
		t.Fatalf("expected non-error mid-batch stopped result, got %s", raw)
	}
	if res.StructuredContent.Outcome == "not_dispatched" {
		t.Fatalf("mid-batch stop after %d step(s) must not report outcome=not_dispatched: %s", wantDone, raw)
	}
	report := parseReportMap(t, res)
	if report["completed_steps"] != float64(wantDone) || report["total_steps"] != float64(wantTotal) {
		t.Fatalf("unexpected step counts: got %v, want completed_steps=%d total_steps=%d", report, wantDone, wantTotal)
	}
	stopped, _ := report["stopped"].(string)
	if !strings.Contains(stopped, "NO_ACTIVE_WINDOW") {
		t.Fatalf("expected NO_ACTIVE_WINDOW in stopped reason, got %v", report)
	}
}

func TestLinuxRunActionsEscapeStillEmptyStopsBeforeType(t *testing.T) {
	op, driver, manager := newFakeLinuxHarness(t, "", "")
	op.linuxWindow = []byte{}

	raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "Escape"},
			{"tool": "type_text", "text": "must not type"}
		]
	}`))
	assertMidBatchNoActiveWindowStopped(t, raw, err, 1, 2)
	inputs := driver.inputCalls()
	if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{"Escape"}) {
		t.Fatalf("expected only [key Escape] dispatched, got %+v", inputs)
	}
	if manager.journal.blocked() {
		t.Fatal("run_actions mid-batch stop left journal blocked")
	}
}

func TestLinuxRunActionsEscapeRestoresWindowStopsToObserve(t *testing.T) {
	op, driver, _ := newFakeLinuxHarness(t, "", "")
	op.linuxWindow = []byte{}
	driver.onAction = func(command string, args []string) ([]byte, string) {
		if command == "key" && slices.Equal(args, []string{"Escape"}) {
			driver.setActive("55555", "Terminal")
		}
		return nil, ""
	}

	raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "Escape"},
			{"tool": "type_text", "text": "wait for observation"}
		]
	}`))
	if err != nil {
		t.Fatalf("run_actions failed: %v", err)
	}
	res := parseToolResult(t, raw)
	if res.IsError {
		t.Fatalf("expected clean early stop with observed window, got error: %s", raw)
	}
	report := parseReportMap(t, res)
	if report["completed_steps"] != float64(1) || report["total_steps"] != float64(2) {
		t.Fatalf("unexpected step counts: %v", report)
	}
	stopped, _ := report["stopped"].(string)
	if !strings.Contains(stopped, "active window changed after step 1") {
		t.Fatalf("expected window-change stop note, got %v", report)
	}
	inputs := driver.inputCalls()
	if len(inputs) != 1 || inputs[0].Command != "key" {
		t.Fatalf("expected only Escape dispatched before observing new window, got %+v", inputs)
	}
	// Now that op.linuxWindow recorded 55555 from observation, type_text succeeds.
	driver.resetCalls()
	raw, err = op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"hello"}`))
	if err != nil {
		t.Fatalf("follow-up type_text failed: %v", err)
	}
	if parseToolResult(t, raw).IsError {
		t.Fatalf("follow-up type_text errored: %s", raw)
	}
	inputs = driver.inputCalls()
	if len(inputs) != 1 || inputs[0].Command != "type" || !slices.Equal(inputs[0].Args, []string{"hello"}) {
		t.Fatalf("expected [type hello], got %+v", inputs)
	}
}

func TestLinuxRunActionsFocusedToEmptyStopsBeforeSubsequentTypeAndKey(t *testing.T) {
	for _, tc := range []struct {
		name      string
		step1Key  string
		step2JSON string
	}{
		{
			name:      "super-then-type",
			step1Key:  "Super",
			step2JSON: `{"tool": "type_text", "text": "must not reach overview"}`,
		},
		{
			name:      "alt-f4-then-return",
			step1Key:  "alt+F4",
			step2JSON: `{"tool": "press_key", "key": "Return"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			op, driver, manager := newFakeLinuxHarness(t, "12345", "Editor")
			op.linuxWindow = []byte("12345")
			// Even if AT-SPI fallback would still expose a background window behind
			// Overview, the mid-batch stop must preserve op.linuxWindow.
			driver.windowState = `{"window":"Editor","app":"gedit","elements":[{"ref":{"path":"/1"},"role":"text","name":"body"}]}`
			driver.onAction = func(command string, args []string) ([]byte, string) {
				if command == "key" && slices.Equal(args, []string{tc.step1Key}) {
					driver.setActive("", "")
				}
				return nil, ""
			}

			raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
				"actions": [
					{"tool": "press_key", "key": "`+tc.step1Key+`"},
					`+tc.step2JSON+`
				]
			}`))
			assertMidBatchNoActiveWindowStopped(t, raw, err, 1, 2)
			if string(op.linuxWindow) != "12345" {
				t.Fatalf("op.linuxWindow = %q, want preserved 12345", string(op.linuxWindow))
			}
			inputs := driver.inputCalls()
			if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{tc.step1Key}) {
				t.Fatalf("expected only step 1 dispatched, got %+v", inputs)
			}
			if manager.journal.blocked() {
				t.Fatal("mid-batch stop left journal blocked")
			}

			// Returning to the original window must not trigger WINDOW_CHANGED.
			driver.setActive("12345", "Editor")
			driver.resetCalls()
			raw, err = op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":100,"y":200}`))
			if err != nil || parseToolResult(t, raw).IsError {
				t.Fatalf("click after returning to original window failed: %s %v", raw, err)
			}
		})
	}
}

func TestLinuxFocusedWindowHappyPathAndWindowChanged(t *testing.T) {
	op, driver, _ := newFakeLinuxHarness(t, "12345", "Terminal")

	// Single-step type_text and press_key succeed on focused window.
	raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"echo hi"}`))
	if err != nil || parseToolResult(t, raw).IsError {
		t.Fatalf("type_text failed: %s %v", raw, err)
	}
	raw, err = op.linuxComputerCall(context.Background(), "press_key", json.RawMessage(`{"key":"Return"}`))
	if err != nil || parseToolResult(t, raw).IsError {
		t.Fatalf("press_key failed: %s %v", raw, err)
	}
	// Multi-step run_actions succeeds on focused window.
	driver.resetCalls()
	raw, err = op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "ctrl+a"},
			{"tool": "type_text", "text": "hello"},
			{"tool": "press_key", "key": "Return"}
		]
	}`))
	if err != nil {
		t.Fatalf("run_actions failed: %v", err)
	}
	res := parseToolResult(t, raw)
	if res.IsError {
		t.Fatalf("run_actions errored: %s", raw)
	}
	report := parseReportMap(t, res)
	if report["completed_steps"] != float64(3) || report["total_steps"] != float64(3) {
		t.Fatalf("unexpected report: %v", report)
	}
	if len(driver.inputCalls()) != 3 {
		t.Fatalf("expected 3 input calls, got %+v", driver.inputCalls())
	}

	// Switching to another focused window still triggers WINDOW_CHANGED.
	driver.setActive("67890", "Browser")
	driver.resetCalls()
	raw, err = op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"wrong window"}`))
	if err != nil {
		t.Fatalf("WINDOW_CHANGED raw err: %v", err)
	}
	res = parseToolResult(t, raw)
	if !res.IsError || !strings.Contains(res.Content[0].Text, "WINDOW_CHANGED") {
		t.Fatalf("expected WINDOW_CHANGED, got %s", raw)
	}
	if len(driver.inputCalls()) != 0 {
		t.Fatalf("WINDOW_CHANGED dispatched inputs: %+v", driver.inputCalls())
	}
}

// TestLinuxOverviewActiveMasksRestoredX11Window verifies that when the driver
// reports active-window="" due to GNOME OverviewActive=true (such as after a
// single Escape clears search text and restores _NET_ACTIVE_WINDOW to gedit),
// type_text and unsafe press_key are blocked while preserving op.linuxWindow.
func TestLinuxOverviewActiveMasksRestoredX11Window(t *testing.T) {
	op, driver, manager := newFakeLinuxHarness(t, "16777348", "gedit")
	op.linuxWindow = []byte("16777348")

	// Driver masks _NET_ACTIVE_WINDOW to "" while OverviewActive=true.
	driver.setActive("", "")
	for _, call := range []struct {
		tool string
		args string
	}{
		{tool: "type_text", args: `{"text":"must not search overview"}`},
		{tool: "press_key", args: `{"key":"Return"}`},
	} {
		raw, err := op.linuxComputerCall(context.Background(), call.tool, json.RawMessage(call.args))
		assertNoActiveWindowError(t, raw, err)
	}
	if len(driver.inputCalls()) != 0 {
		t.Fatalf("expected 0 driver inputs, got %+v", driver.inputCalls())
	}
	if string(op.linuxWindow) != "16777348" {
		t.Fatalf("op.linuxWindow = %q, want preserved 16777348", string(op.linuxWindow))
	}
	if manager.journal.blocked() {
		t.Fatal("refusal left journal blocked")
	}
}

// TestLinuxRunActionsSuperWaitsOverviewSettleBeforeType verifies
// deterministically via the linuxSleep hook (no wall-clock races) that
// run_actions waits overviewSettle after a bare Super key before checking
// active-window, while ordinary keys wait only batchPause.
func TestLinuxRunActionsSuperWaitsOverviewSettleBeforeType(t *testing.T) {
	op, driver, manager := newFakeLinuxHarness(t, "16777348", "gedit")
	op.linuxWindow = []byte("16777348")

	// Keep distinct durations to verify overviewSettle vs batchPause selection.
	shortenForTest(t, &batchPause, 150*time.Millisecond)
	shortenForTest(t, &overviewSettle, 250*time.Millisecond)

	var slept []time.Duration
	prevSleep := linuxSleep
	linuxSleep = func(_ context.Context, d time.Duration) error {
		slept = append(slept, d)
		// Overview finishes toggling during the settle pause, before the next
		// active-window check runs.
		if d == overviewSettle {
			driver.setActive("", "")
		}
		return nil
	}
	t.Cleanup(func() { linuxSleep = prevSleep })

	raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "Super"},
			{"tool": "type_text", "text": "must not reach overview search"}
		]
	}`))
	assertMidBatchNoActiveWindowStopped(t, raw, err, 1, 2)
	if string(op.linuxWindow) != "16777348" {
		t.Fatalf("op.linuxWindow = %q, want preserved 16777348", string(op.linuxWindow))
	}
	if !slices.Equal(slept, []time.Duration{overviewSettle}) {
		t.Fatalf("inter-step sleeps = %v, want [%v]", slept, overviewSettle)
	}
	inputs := driver.inputCalls()
	if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{"Super"}) {
		t.Fatalf("expected only [key Super] dispatched, got %+v", inputs)
	}
	if manager.journal.blocked() {
		t.Fatal("mid-batch stop left journal blocked")
	}

	// Returning to gedit must not trigger a spurious WINDOW_CHANGED, and
	// ordinary keys still use batchPause rather than overviewSettle.
	driver.setActive("16777348", "gedit")
	driver.resetCalls()
	slept = nil
	raw, err = op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "ctrl+a"},
			{"tool": "type_text", "text": "hello"}
		]
	}`))
	if err != nil || parseToolResult(t, raw).IsError {
		t.Fatalf("ordinary run_actions failed: %s %v", raw, err)
	}
	if !slices.Equal(slept, []time.Duration{batchPause}) {
		t.Fatalf("ordinary key sleeps = %v, want [%v]", slept, batchPause)
	}
}

// TestLinuxRunActionsBareSuperAlwaysStopsEvenIfActiveWindowLags verifies that
// run_actions unconditionally stops after a bare Super/Meta/Win key before any
// subsequent keyboard/text step, even when the compositor has not flipped
// active-window yet after overviewSettle under extreme load.
func TestLinuxRunActionsBareSuperAlwaysStopsEvenIfActiveWindowLags(t *testing.T) {
	for _, key := range []string{"Super", "Super_L", "Super_R", "win", "meta"} {
		t.Run("key="+key, func(t *testing.T) {
			op, driver, manager := newFakeLinuxHarness(t, "16777348", "gedit")
			op.linuxWindow = []byte("16777348")
			// Simulate extreme load: active-window still reports gedit even after
			// overviewSettle completes.
			raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
				"actions": [
					{"tool": "type_text", "text": "hello"},
					{"tool": "press_key", "key": "`+key+`"},
					{"tool": "type_text", "text": "x"}
				]
			}`))
			assertMidBatchNoActiveWindowStopped(t, raw, err, 2, 3)
			if string(op.linuxWindow) != "16777348" {
				t.Fatalf("op.linuxWindow = %q, want preserved 16777348", string(op.linuxWindow))
			}
			inputs := driver.inputCalls()
			if len(inputs) != 2 ||
				inputs[0].Command != "type" || !slices.Equal(inputs[0].Args, []string{"hello"}) ||
				inputs[1].Command != "key" || !slices.Equal(inputs[1].Args, []string{key}) {
				t.Fatalf("expected only [type hello, key %s] dispatched, got %+v", key, inputs)
			}
			if manager.journal.blocked() {
				t.Fatal("mid-batch stop left journal blocked")
			}

			// Returning to gedit must not trigger WINDOW_CHANGED.
			driver.resetCalls()
			raw, err = op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":100,"y":200}`))
			if err != nil || parseToolResult(t, raw).IsError {
				t.Fatalf("click after returning to gedit failed: %s %v", raw, err)
			}
		})
	}
}

// TestLinuxRunActionsFocusedEscapeContinuesToNextType verifies that a bare
// Escape inside a focused window (such as Vim or a dialog) is not treated as an
// unconditional overview toggle when the active window remains focused.
func TestLinuxRunActionsFocusedEscapeContinuesToNextType(t *testing.T) {
	op, driver, _ := newFakeLinuxHarness(t, "16777348", "Terminal")
	op.linuxWindow = []byte("16777348")

	raw, err := op.linuxComputerCall(context.Background(), "run_actions", json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "Escape"},
			{"tool": "type_text", "text": "ok"}
		]
	}`))
	if err != nil {
		t.Fatalf("focused Escape + type_text failed: %v", err)
	}
	res := parseToolResult(t, raw)
	if res.IsError {
		t.Fatalf("focused Escape + type_text errored: %s", raw)
	}
	report := parseReportMap(t, res)
	if report["completed_steps"] != float64(2) || report["total_steps"] != float64(2) {
		t.Fatalf("unexpected step counts: %v", report)
	}
	if _, stopped := report["stopped"]; stopped {
		t.Fatalf("expected no stopped reason, got %v", report)
	}
	inputs := driver.inputCalls()
	if len(inputs) != 2 ||
		inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{"Escape"}) ||
		inputs[1].Command != "type" || !slices.Equal(inputs[1].Args, []string{"ok"}) {
		t.Fatalf("expected [key Escape, type ok], got %+v", inputs)
	}
}

// TestLinuxPreservesObservedWindowAcrossOverview verifies cross-window safety
// when Overview opens and closes around a previously observed window:
//   - returning to the previously observed window does not trigger WINDOW_CHANGED
//   - immediate Escape/Super recovery while still in Overview bypasses WINDOW_CHANGED
//   - clicking a thumbnail after observing Overview (op.linuxWindow=="") succeeds
//   - switching to a different window still triggers WINDOW_CHANGED
//   - clicking coordinates planned for gedit while Overview is unobserved triggers WINDOW_CHANGED
func TestLinuxPreservesObservedWindowAcrossOverview(t *testing.T) {
	t.Run("external-escape-back-to-gedit-no-window-changed", func(t *testing.T) {
		op, driver, _ := newFakeLinuxHarness(t, "16777348", "gedit")
		op.linuxWindow = []byte("16777348")

		// External Super opens Overview -> type_text rejected with NO_ACTIVE_WINDOW.
		driver.setActive("", "")
		raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"blocked"}`))
		assertNoActiveWindowError(t, raw, err)
		if string(op.linuxWindow) != "16777348" {
			t.Fatalf("op.linuxWindow = %q, want 16777348", string(op.linuxWindow))
		}

		// External Escape restores gedit.
		driver.setActive("16777348", "gedit")
		driver.resetCalls()
		for _, tc := range []struct {
			tool string
			args string
		}{
			{tool: "click", args: `{"x":100,"y":200}`},
			{tool: "type_text", args: `{"text":"hello gedit"}`},
			{tool: "press_key", args: `{"key":"Super"}`},
		} {
			raw, err := op.linuxComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
			if err != nil {
				t.Fatalf("%s failed: %v", tc.tool, err)
			}
			res := parseToolResult(t, raw)
			if res.IsError {
				t.Fatalf("%s hit unexpected error: %s", tc.tool, raw)
			}
		}
		if len(driver.inputCalls()) != 3 {
			t.Fatalf("expected all 3 inputs dispatched, got %+v", driver.inputCalls())
		}
	})

	t.Run("immediate-escape-and-super-recovery-from-overview", func(t *testing.T) {
		for _, key := range []string{"Escape", "Super"} {
			t.Run(key, func(t *testing.T) {
				op, driver, _ := newFakeLinuxHarness(t, "16777348", "gedit")
				op.linuxWindow = []byte("16777348")

				driver.setActive("", "")
				raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"blocked"}`))
				assertNoActiveWindowError(t, raw, err)

				// Immediately dismiss Overview with Escape/Super while still in Overview.
				raw, err = op.linuxComputerCall(context.Background(), "press_key", json.RawMessage(`{"key":"`+key+`"}`))
				if err != nil {
					t.Fatalf("%s failed: %v", key, err)
				}
				if parseToolResult(t, raw).IsError {
					t.Fatalf("%s errored: %s", key, raw)
				}
				inputs := driver.inputCalls()
				if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{key}) {
					t.Fatalf("expected [key %s], got %+v", key, inputs)
				}
			})
		}
	})

	t.Run("click-thumbnail-after-observing-overview", func(t *testing.T) {
		op, driver, _ := newFakeLinuxHarness(t, "", "")
		if _, err := op.linuxComputerCall(context.Background(), "screenshot", json.RawMessage(`{}`)); err != nil {
			t.Fatalf("screenshot: %v", err)
		}
		driver.resetCalls()
		raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"blocked"}`))
		assertNoActiveWindowError(t, raw, err)
		raw, err = op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":320,"y":240}`))
		if err != nil || parseToolResult(t, raw).IsError {
			t.Fatalf("thumbnail click failed: %s %v", raw, err)
		}
		inputs := driver.inputCalls()
		if len(inputs) != 1 || inputs[0].Command != "click" {
			t.Fatalf("expected [click], got %+v", inputs)
		}
	})

	t.Run("different-app-still-triggers-window-changed", func(t *testing.T) {
		op, driver, _ := newFakeLinuxHarness(t, "16777348", "gedit")
		op.linuxWindow = []byte("16777348")

		// Overview opens, type_text refused, then user switches to Firefox.
		driver.setActive("", "")
		raw, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"blocked"}`))
		assertNoActiveWindowError(t, raw, err)

		driver.setActive("33554433", "Mozilla Firefox")
		driver.resetCalls()
		for _, tc := range []struct {
			tool string
			args string
		}{
			{tool: "type_text", args: `{"text":"must not reach firefox"}`},
			{tool: "click", args: `{"x":100,"y":200}`},
		} {
			// Reset op.linuxWindow back to gedit for each subcheck since WINDOW_CHANGED
			// updates op.linuxWindow to the newly shown Firefox window.
			op.linuxWindow = []byte("16777348")
			raw, err := op.linuxComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
			if err != nil {
				t.Fatalf("%s raw err: %v", tc.tool, err)
			}
			res := parseToolResult(t, raw)
			if !res.IsError || !strings.Contains(res.Content[0].Text, "WINDOW_CHANGED") {
				t.Fatalf("%s: expected WINDOW_CHANGED against Firefox, got %s", tc.tool, raw)
			}
		}
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("expected 0 driver inputs against Firefox, got %+v", driver.inputCalls())
		}
	})

	t.Run("unobserved-overview-blocks-gedit-coordinates-click", func(t *testing.T) {
		op, driver, _ := newFakeLinuxHarness(t, "16777348", "gedit")
		op.linuxWindow = []byte("16777348")

		// Overview opens without observation; click planned for gedit must not click Overview.
		driver.setActive("", "")
		raw, err := op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":100,"y":200}`))
		if raw != nil || !errors.Is(err, errWindowChanged) {
			t.Fatalf("expected errWindowChanged for click in unobserved Overview, got raw=%s err=%v", raw, err)
		}
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("expected 0 driver inputs, got %+v", driver.inputCalls())
		}
	})
}

func TestLinuxLaunchAppAcquiresDesktopLeaseAndJournal(t *testing.T) {
	op, _, manager := newFakeLinuxHarness(t, "16777348", "gedit")
	receipt, err := manager.journal.begin(t.Context(), actionIdentity{AgentID: "agent-1", OperationID: "op-prev", Session: "linux"})
	if err != nil {
		t.Fatal(err)
	}
	if err := receipt.finish(false); err != nil {
		t.Fatal(err)
	}
	launched := false
	origLaunch := linuxAgentBrowserLaunch
	linuxAgentBrowserLaunch = func(string, []string, []string) error {
		launched = true
		return nil
	}
	t.Cleanup(func() { linuxAgentBrowserLaunch = origLaunch })

	if _, err := op.linuxComputerCall(t.Context(), "launch_app", json.RawMessage(`{"agent_browser":true,"urls":["https://www.example.com/"]}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_ACTION_UNKNOWN") {
		t.Fatalf("expected blocked journal to refuse linux launch_app, got err=%v", err)
	}
	if launched {
		t.Fatal("linuxAgentBrowserLaunch ran while desktop journal was blocked")
	}
}

func TestLinuxListWindowsFiltersAndStaysReadOnly(t *testing.T) {
	op, driver, manager := newFakeLinuxHarness(t, "1001", "Window Alpha")
	driver.onAction = func(command string, _ []string) ([]byte, string) {
		if command == "list-windows" {
			return []byte(`[
				{"window_id":1001,"pid":200,"title":"Window Alpha","app_name":"Linger Suite3OS Fixture","is_on_screen":true,"active":true,"z_index":3,"bounds":{"x":40,"y":60,"width":360,"height":140}},
				{"window_id":1002,"pid":200,"title":"Window Beta","app_name":"Linger Suite3OS Fixture","is_on_screen":true,"active":false,"z_index":2,"bounds":{"x":440,"y":60,"width":400,"height":180}},
				{"window_id":2001,"pid":300,"title":"notes.txt - gedit","app_name":"gedit","is_on_screen":true,"active":false,"z_index":1}
			]`), ""
		}
		return nil, ""
	}

	// Hold browser focus to prove list_windows does NOT wait on focusGate.
	_, releaseBrowser, err := manager.holdBrowserFocus(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer releaseBrowser()

	// Unfiltered list returns all 3 windows in structuredContent.windows.
	raw, err := op.linuxComputerCall(t.Context(), "list_windows", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("list_windows({}) failed: %v", err)
	}
	var parsed struct {
		Content           []struct{ Type, Text string } `json:"content"`
		StructuredContent struct {
			Windows []linuxWindowInfo `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal list_windows: %v (%s)", err, raw)
	}
	if len(parsed.StructuredContent.Windows) != 3 || parsed.StructuredContent.Windows[0].WindowID != 1001 {
		t.Fatalf("unexpected windows: %+v", parsed.StructuredContent.Windows)
	}
	if len(parsed.Content) != 1 || !strings.Contains(parsed.Content[0].Text, "Window Alpha") || !strings.Contains(parsed.Content[0].Text, "Window Beta") {
		t.Fatalf("unexpected text summary: %+v", parsed.Content)
	}

	// Filter by pid and by normalized app name.
	rawByPID, err := op.linuxComputerCall(t.Context(), "list_windows", json.RawMessage(`{"pid":200}`))
	if err != nil {
		t.Fatalf("list_windows({pid}) failed: %v", err)
	}
	parsed.StructuredContent.Windows = nil
	if err := json.Unmarshal(rawByPID, &parsed); err != nil || len(parsed.StructuredContent.Windows) != 2 {
		t.Fatalf("pid filter got %+v, err=%v", parsed.StructuredContent.Windows, err)
	}

	rawByApp, err := op.linuxComputerCall(t.Context(), "list_windows", json.RawMessage(`{"app":"gedit"}`))
	if err != nil {
		t.Fatalf("list_windows({app}) failed: %v", err)
	}
	parsed.StructuredContent.Windows = nil
	if err := json.Unmarshal(rawByApp, &parsed); err != nil || len(parsed.StructuredContent.Windows) != 1 || parsed.StructuredContent.Windows[0].WindowID != 2001 {
		t.Fatalf("app filter got %+v, err=%v", parsed.StructuredContent.Windows, err)
	}

	// Empty match must serialize as [] rather than null.
	rawEmpty, err := op.linuxComputerCall(t.Context(), "list_windows", json.RawMessage(`{"app":"no-such-app"}`))
	if err != nil {
		t.Fatalf("list_windows empty failed: %v", err)
	}
	if !strings.Contains(string(rawEmpty), `"windows":[]`) {
		t.Fatalf("expected empty JSON array for windows, got %s", rawEmpty)
	}

	// A failed list-windows read must NOT block the action journal.
	driver.onAction = func(command string, _ []string) ([]byte, string) {
		if command == "list-windows" {
			return nil, "X11 query failed"
		}
		return nil, ""
	}
	if _, err := op.linuxComputerCall(t.Context(), "list_windows", json.RawMessage(`{}`)); err == nil || errors.Is(err, errOutcomeUnknown) {
		t.Fatalf("expected clean read error without errOutcomeUnknown, got %v", err)
	}
	if manager.journal.blocked() {
		t.Fatal("failed list_windows read blocked the action journal")
	}
}

func TestLinuxFocusWindowBringToFrontAndHotkeyRespectFocusGateAndJournal(t *testing.T) {
	t.Run("multi-window-switch-and-hotkey-dispatch", func(t *testing.T) {
		op, driver, manager := newFakeLinuxHarness(t, "1001", "Window Alpha")
		op.linuxWindow = []byte("1001")
		driver.onAction = func(command string, args []string) ([]byte, string) {
			switch command {
			case "list-windows":
				return []byte(`[
					{"window_id":1001,"pid":200,"title":"Window Alpha","app_name":"Fixture","is_on_screen":true,"active":true,"z_index":2},
					{"window_id":1002,"pid":200,"title":"Window Beta","app_name":"Fixture","is_on_screen":true,"active":false,"z_index":1}
				]`), ""
			case "focus-window":
				if len(args) >= 1 && args[0] == "1002" {
					driver.setActive("1002", "Window Beta")
					return []byte("1002"), ""
				}
				if len(args) >= 1 && args[0] == "1001" {
					driver.setActive("1001", "Window Alpha")
					return []byte("1001"), ""
				}
				return nil, "window_id not found"
			}
			return nil, ""
		}

		// Switch from Alpha to Beta by title even though Alpha was previously observed.
		raw, err := op.linuxComputerCall(t.Context(), "focus_window", json.RawMessage(`{"title":"Window Beta"}`))
		if err != nil {
			t.Fatalf("focus_window by title failed: %v", err)
		}
		res := parseToolResult(t, raw)
		if res.IsError {
			t.Fatalf("focus_window errored: %s", raw)
		}
		report := parseReportMap(t, res)
		if report["window"] != "Window Beta" || report["window_id"] != float64(1002) {
			t.Fatalf("unexpected focus_window report: %v", report)
		}
		if string(op.linuxWindow) != "1002" {
			t.Fatalf("op.linuxWindow = %q, want 1002", string(op.linuxWindow))
		}

		// Follow-up hotkey on newly focused Beta dispatches key chord cleanly.
		driver.resetCalls()
		raw, err = op.linuxComputerCall(t.Context(), "hotkey", json.RawMessage(`{"keys":["cmd","v"],"window_id":1002}`))
		if err != nil || parseToolResult(t, raw).IsError {
			t.Fatalf("hotkey failed: %s %v", raw, err)
		}
		inputs := driver.inputCalls()
		if len(inputs) != 1 || inputs[0].Command != "key" || !slices.Equal(inputs[0].Args, []string{"cmd+v"}) {
			t.Fatalf("expected [key cmd+v], got %+v", inputs)
		}

		// Mismatched explicit window_id on hotkey is refused with WINDOW_CHANGED.
		driver.resetCalls()
		raw, err = op.linuxComputerCall(t.Context(), "hotkey", json.RawMessage(`{"keys":["ctrl","s"],"window_id":1001}`))
		if err != nil {
			t.Fatalf("hotkey mismatch raw err: %v", err)
		}
		if res := parseToolResult(t, raw); !res.IsError || !strings.Contains(res.Content[0].Text, "WINDOW_CHANGED") {
			t.Fatalf("expected WINDOW_CHANGED on mismatched window_id, got %s", raw)
		}
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("expected 0 driver inputs on window_id mismatch, got %+v", driver.inputCalls())
		}

		// bring_to_front alias switches back to Alpha by pid + window_id.
		driver.resetCalls()
		raw, err = op.linuxComputerCall(t.Context(), "bring_to_front", json.RawMessage(`{"pid":200,"window_id":1001}`))
		if err != nil || parseToolResult(t, raw).IsError {
			t.Fatalf("bring_to_front failed: %s %v", raw, err)
		}
		inputs = driver.inputCalls()
		if len(inputs) != 1 || inputs[0].Command != "focus-window" || !slices.Equal(inputs[0].Args, []string{"1001", "200"}) {
			t.Fatalf("expected [focus-window 1001 200], got %+v", inputs)
		}

		// run_actions chains focus_window -> hotkey without stopping on expected window change.
		driver.resetCalls()
		raw, err = op.linuxComputerCall(t.Context(), "run_actions", json.RawMessage(`{
			"actions": [
				{"tool": "focus_window", "window_id": 1002},
				{"tool": "hotkey", "keys": ["ctrl", "a"]}
			]
		}`))
		if err != nil || parseToolResult(t, raw).IsError {
			t.Fatalf("run_actions focus->hotkey failed: %s %v", raw, err)
		}
		report = parseReportMap(t, parseToolResult(t, raw))
		if report["completed_steps"] != float64(2) || report["total_steps"] != float64(2) {
			t.Fatalf("expected 2/2 steps completed, got %v", report)
		}

		// run_actions stops before step 2 if step 2 names a different window_id than active.
		driver.resetCalls()
		raw, err = op.linuxComputerCall(t.Context(), "run_actions", json.RawMessage(`{
			"actions": [
				{"tool": "focus_window", "window_id": 1001},
				{"tool": "hotkey", "window_id": 1002, "keys": ["ctrl", "s"]}
			]
		}`))
		if err != nil {
			t.Fatalf("run_actions mismatch raw err: %v", err)
		}
		report = parseReportMap(t, parseToolResult(t, raw))
		stopped, _ := report["stopped"].(string)
		if report["completed_steps"] != float64(1) || !strings.Contains(stopped, "WINDOW_CHANGED") {
			t.Fatalf("expected step 2 WINDOW_CHANGED stop, got %v", report)
		}
		if manager.journal.blocked() {
			t.Fatal("normal multi-window flow left journal blocked")
		}
	})

	t.Run("hotkey-blocked-when-no-active-window", func(t *testing.T) {
		op, driver, manager := newFakeLinuxHarness(t, "", "")
		op.linuxWindow = []byte{}
		raw, err := op.linuxComputerCall(t.Context(), "hotkey", json.RawMessage(`{"keys":["cmd","s"]}`))
		assertNoActiveWindowError(t, raw, err)
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("expected 0 driver inputs, got %+v", driver.inputCalls())
		}
		if manager.journal.blocked() {
			t.Fatal("refused hotkey left journal blocked")
		}
	})

	t.Run("focus-window-and-hotkey-respect-focusGate-and-journal", func(t *testing.T) {
		op, driver, manager := newFakeLinuxHarness(t, "1001", "Window Alpha")
		op.linuxWindow = []byte("1001")

		// Hold browser focus gate: both focus_window and hotkey MUST wait and time out with errNotSent.
		_, releaseBrowser, err := manager.holdBrowserFocus(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			tool string
			args string
		}{
			{tool: "focus_window", args: `{"window_id":1001}`},
			{tool: "bring_to_front", args: `{"window_id":1001}`},
			{tool: "hotkey", args: `{"keys":["ctrl","s"]}`},
		} {
			waiting, cancel := context.WithTimeout(t.Context(), 80*time.Millisecond)
			_, callErr := op.linuxComputerCall(waiting, tc.tool, json.RawMessage(tc.args))
			cancel()
			if !errors.Is(callErr, errNotSent) {
				t.Fatalf("%s did not respect focusGate: err=%v", tc.tool, callErr)
			}
		}
		releaseBrowser()
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("focusGate-blocked tools dispatched driver inputs: %+v", driver.inputCalls())
		}

		// Blocked action journal MUST refuse focus_window, bring_to_front, and hotkey.
		leaveUnknown(t, manager.journal)
		for _, tc := range []struct {
			tool string
			args string
		}{
			{tool: "focus_window", args: `{"window_id":1001}`},
			{tool: "bring_to_front", args: `{"window_id":1001}`},
			{tool: "hotkey", args: `{"keys":["ctrl","s"]}`},
		} {
			if _, callErr := op.linuxComputerCall(t.Context(), tc.tool, json.RawMessage(tc.args)); callErr == nil || !strings.Contains(callErr.Error(), "COMPUTER_ACTION_UNKNOWN") {
				t.Fatalf("%s did not respect blocked journal: err=%v", tc.tool, callErr)
			}
		}
	})
}

func TestLinuxGetWindowStateTargetsWindowIDAndOptionalScreenshot(t *testing.T) {
	op, driver, _ := newFakeLinuxHarness(t, "1001", "Window Alpha")
	var lastSemanticReq string
	driver.onAction = func(command string, args []string) ([]byte, string) {
		if command == "semantic-ui" && len(args) == 1 {
			lastSemanticReq = args[0]
			payload, _ := json.Marshal(map[string]any{
				"window":    "Window Beta",
				"app":       "Fixture",
				"pid":       200,
				"window_id": "1002",
				"elements": []map[string]any{
					{"ref": map[string]any{"path": "/1"}, "role": "push button", "name": "One"},
					{"ref": map[string]any{"path": "/2"}, "role": "push button", "name": "Two"},
					{"ref": map[string]any{"path": "/3"}, "role": "push button", "name": "Three"},
					{"ref": map[string]any{"path": "/4"}, "role": "push button", "name": "Four"},
					{"ref": map[string]any{"path": "/5"}, "role": "push button", "name": "Five"},
				},
			})
			return payload, ""
		}
		return nil, ""
	}

	raw, err := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"pid":200,"window_id":1002,"include_screenshot":true}`))
	if err != nil {
		t.Fatalf("get_window_state failed: %v", err)
	}
	if !strings.Contains(lastSemanticReq, `"target":"atspi:200"`) || !strings.Contains(lastSemanticReq, `"window_id":"1002"`) {
		t.Fatalf("semantic-ui request did not forward pid/window_id: %s", lastSemanticReq)
	}
	var parsed struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			Data string `json:"data"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal get_window_state: %v", err)
	}
	hasImage := false
	for _, item := range parsed.Content {
		if item.Type == "image" && item.Data != "" {
			hasImage = true
		}
	}
	if !hasImage {
		t.Fatalf("expected screenshot image when include_screenshot=true on 5-element window: %s", raw)
	}
	report := parseReportMap(t, parseToolResult(t, raw))
	if report["window_id"] != float64(1002) || report["pid"] != float64(200) {
		t.Fatalf("expected window_id=1002 pid=200 in report, got %v", report)
	}
}

func TestLinuxGetWindowStateExplicitTargetErrorDoesNotPoisonLinuxWindow(t *testing.T) {
	op, driver, manager := newFakeLinuxHarness(t, "1001", "Window Alpha")
	op.linuxWindow = []byte("1001")

	driver.onAction = func(command string, args []string) ([]byte, string) {
		switch command {
		case "semantic-ui":
			if len(args) == 1 && strings.Contains(args[0], `"window_id":"99999"`) {
				return nil, "COMPUTER_WINDOW_NOT_FOUND: window_id 99999 does not exist"
			}
			if len(args) == 1 && strings.Contains(args[0], `"window_id":"3001"`) {
				return nil, "COMPUTER_WINDOW_MISMATCH: window_id 3001 belongs to pid 300, not 200"
			}
		case "window-title":
			// Even if window-title would return a title for 3001, mismatch must never fall back to it.
			if len(args) == 1 && args[0] == "3001" {
				return []byte("Other App Window"), ""
			}
		case "window-pid":
			if len(args) == 1 && args[0] == "3001" {
				return []byte("300"), ""
			}
			return []byte(""), ""
		}
		return nil, ""
	}

	if _, err := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"pid":200,"window_id":99999}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_NOT_FOUND") {
		t.Fatalf("expected COMPUTER_WINDOW_NOT_FOUND, got err=%v", err)
	}
	if string(op.linuxWindow) != "1001" {
		t.Fatalf("op.linuxWindow poisoned to %q, want preserved 1001", string(op.linuxWindow))
	}

	if _, err := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"pid":200,"window_id":3001}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_MISMATCH") {
		t.Fatalf("expected COMPUTER_WINDOW_MISMATCH, got err=%v", err)
	}
	if string(op.linuxWindow) != "1001" {
		t.Fatalf("op.linuxWindow poisoned to %q, want preserved 1001", string(op.linuxWindow))
	}

	// skipTree (screenshot-only get_window_state) also enforces explicit window_id / pid ownership.
	if _, err := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"pid":200,"window_id":3001,"include_accessibility_tree":false,"include_screenshot":true}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_MISMATCH") {
		t.Fatalf("expected COMPUTER_WINDOW_MISMATCH on skipTree screenshot, got err=%v", err)
	}
	if _, err := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"window_id":99999,"include_accessibility_tree":false,"include_screenshot":true}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_NOT_FOUND") {
		t.Fatalf("expected COMPUTER_WINDOW_NOT_FOUND on skipTree screenshot, got err=%v", err)
	}
	if manager.journal.blocked() {
		t.Fatal("read-only get_window_state errors blocked the action journal")
	}
}

func TestLinuxTargetPIDAndFocusWindowStealGuards(t *testing.T) {
	t.Run("target-pid-mismatch-refuses-keyboard-input", func(t *testing.T) {
		op, driver, manager := newFakeLinuxHarness(t, "1001", "Window A")
		op.linuxWindow = []byte("1001")
		driver.onAction = func(command string, args []string) ([]byte, string) {
			if command == "window-pid" && len(args) == 1 && args[0] == "1001" {
				return []byte("100"), ""
			}
			return nil, ""
		}

		for _, tc := range []struct {
			tool string
			args string
		}{
			{tool: "type_text", args: `{"pid":200,"text":"secret"}`},
			{tool: "hotkey", args: `{"pid":200,"keys":["ctrl","w"]}`},
			{tool: "press_key", args: `{"pid":200,"key":"Return"}`},
		} {
			op.linuxWindow = []byte("1001")
			driver.resetCalls()
			raw, err := op.linuxComputerCall(t.Context(), tc.tool, json.RawMessage(tc.args))
			if err != nil {
				t.Fatalf("%s raw err: %v", tc.tool, err)
			}
			res := parseToolResult(t, raw)
			if !res.IsError || !strings.Contains(res.Content[0].Text, "WINDOW_CHANGED") {
				t.Fatalf("%s with mismatched pid expected WINDOW_CHANGED, got %s", tc.tool, raw)
			}
			if len(driver.inputCalls()) != 0 {
				t.Fatalf("%s dispatched input despite pid mismatch: %+v", tc.tool, driver.inputCalls())
			}
		}

		// Matching pid succeeds cleanly.
		driver.resetCalls()
		raw, err := op.linuxComputerCall(t.Context(), "type_text", json.RawMessage(`{"pid":100,"text":"allowed"}`))
		if err != nil || parseToolResult(t, raw).IsError {
			t.Fatalf("matching pid type_text failed: %s %v", raw, err)
		}
		if inputs := driver.inputCalls(); len(inputs) != 1 || inputs[0].Command != "type" {
			t.Fatalf("expected [type allowed], got %+v", inputs)
		}
		if manager.journal.blocked() {
			t.Fatal("pid check left journal blocked")
		}
	})

	t.Run("run-actions-stops-when-focus-stolen-after-focus-window", func(t *testing.T) {
		op, driver, manager := newFakeLinuxHarness(t, "100", "Initial")
		op.linuxWindow = []byte("100")
		driver.onAction = func(command string, args []string) ([]byte, string) {
			if command == "focus-window" && len(args) >= 1 && args[0] == "200" {
				driver.setActive("200", "Target Window")
				return []byte("200"), ""
			}
			return nil, ""
		}

		// Deterministically simulate another window (300) stealing focus during batchPause.
		prevSleep := linuxSleep
		linuxSleep = func(_ context.Context, _ time.Duration) error {
			driver.setActive("300", "Unrelated Window")
			return nil
		}
		t.Cleanup(func() { linuxSleep = prevSleep })

		raw, err := op.linuxComputerCall(t.Context(), "run_actions", json.RawMessage(`{
			"actions": [
				{"tool": "focus_window", "window_id": 200},
				{"tool": "type_text", "text": "secret"}
			]
		}`))
		if err != nil {
			t.Fatalf("run_actions raw err: %v", err)
		}
		res := parseToolResult(t, raw)
		if res.IsError {
			t.Fatalf("expected clean mid-batch stop, got error: %s", raw)
		}
		report := parseReportMap(t, res)
		stopped, _ := report["stopped"].(string)
		if report["completed_steps"] != float64(1) || !strings.Contains(stopped, "WINDOW_CHANGED") {
			t.Fatalf("expected WINDOW_CHANGED stop after step 1, got %v", report)
		}
		inputs := driver.inputCalls()
		if len(inputs) != 1 || inputs[0].Command != "focus-window" {
			t.Fatalf("expected only focus-window dispatched before focus steal, got %+v", inputs)
		}
		if manager.journal.blocked() {
			t.Fatal("mid-batch focus-steal stop left journal blocked")
		}
	})

	t.Run("run-actions-stops-when-step-2-target-pid-mismatches", func(t *testing.T) {
		op, driver, manager := newFakeLinuxHarness(t, "100", "Initial")
		op.linuxWindow = []byte("100")
		driver.onAction = func(command string, args []string) ([]byte, string) {
			switch command {
			case "focus-window":
				driver.setActive("200", "Target Window")
				return []byte("200"), ""
			case "window-pid":
				if len(args) == 1 && args[0] == "200" {
					return []byte("500"), ""
				}
			}
			return nil, ""
		}

		raw, err := op.linuxComputerCall(t.Context(), "run_actions", json.RawMessage(`{
			"actions": [
				{"tool": "focus_window", "window_id": 200},
				{"tool": "type_text", "pid": 999, "text": "wrong pid"}
			]
		}`))
		if err != nil {
			t.Fatalf("run_actions raw err: %v", err)
		}
		report := parseReportMap(t, parseToolResult(t, raw))
		stopped, _ := report["stopped"].(string)
		if report["completed_steps"] != float64(1) || !strings.Contains(stopped, "WINDOW_CHANGED") {
			t.Fatalf("expected step 2 pid mismatch WINDOW_CHANGED stop, got %v", report)
		}
		inputs := driver.inputCalls()
		if len(inputs) != 1 || inputs[0].Command != "focus-window" {
			t.Fatalf("expected only focus-window dispatched, got %+v", inputs)
		}
		if manager.journal.blocked() {
			t.Fatal("step 2 pid mismatch left journal blocked")
		}
	})
}

func newPipeLinuxClientForTest(t *testing.T, handler func(cmd string, args []string) (receipt map[string]any, closeAfter bool, dropBeforeReply bool)) *mcpClient {
	t.Helper()
	clientToServerR, clientToServerW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	serverToClientR, serverToClientW, err := os.Pipe()
	if err != nil {
		_ = clientToServerR.Close()
		_ = clientToServerW.Close()
		t.Fatal(err)
	}
	exited := make(chan struct{})

	go func() {
		defer close(exited)
		defer serverToClientW.Close()
		defer clientToServerR.Close()
		scanner := bufio.NewScanner(clientToServerR)
		scanner.Buffer(make([]byte, 64*1024), maxMCPBytes)
		for scanner.Scan() {
			var req struct {
				ID     uint64 `json:"id"`
				Method string `json:"method"`
				Params struct {
					Arguments struct {
						Command string   `json:"command"`
						Args    []string `json:"args"`
					} `json:"arguments"`
				} `json:"params"`
			}
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				return
			}
			receipt, closeAfter, dropBefore := handler(req.Params.Arguments.Command, req.Params.Arguments.Args)
			if dropBefore {
				return
			}
			receiptJSON, _ := json.Marshal(receipt)
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]string{{"type": "text", "text": string(receiptJSON)}},
				},
			})
			if _, err := serverToClientW.Write(append(resp, '\n')); err != nil {
				return
			}
			if closeAfter {
				return
			}
		}
	}()

	client := &mcpClient{
		pending:   map[uint64]chan rpcReply{},
		stdin:     clientToServerW,
		stdout:    serverToClientR,
		writeSlot: make(chan struct{}, 1),
		done:      make(chan struct{}),
		exited:    exited,
		stop:      func() { _ = clientToServerW.Close() },
	}
	go client.read()
	t.Cleanup(func() {
		_ = client.close()
		_ = clientToServerR.Close()
		_ = clientToServerW.Close()
		_ = serverToClientR.Close()
		_ = serverToClientW.Close()
	})
	return client
}

func TestLinuxMidLeaseReadOnlyRespawnAndWriteUnknownSafety(t *testing.T) {
	prevHost := linuxHost
	linuxHost = func() bool { return true }
	t.Cleanup(func() { linuxHost = prevHost })
	shortenForTest(t, &inputPause, time.Millisecond)

	t.Run("restart-receipt-during-get-window-state-respawns-cleanly", func(t *testing.T) {
		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}
		deadClient := newPipeLinuxClientForTest(t, func(cmd string, _ []string) (map[string]any, bool, bool) {
			if cmd == "semantic-ui" {
				return map[string]any{"status": "unsupported", "error": "atspi_error: timeout from dbind (1)", "restart": true}, true, false
			}
			t.Errorf("unexpected call %q on exited helper", cmd)
			return nil, true, true
		})
		liveClient := newPipeLinuxClientForTest(t, func(cmd string, _ []string) (map[string]any, bool, bool) {
			switch cmd {
			case "semantic-ui":
				return map[string]any{"status": "unsupported", "error": "atspi_error: unavailable on replacement"}, false, false
			case "window-title":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("Save File"))}, false, false
			case "active-window":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("4194330"))}, false, false
			case "accessibility":
				return map[string]any{"status": "confirmed", "output_base64": ""}, false, false
			case "screenshot":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("png"))}, false, false
			default:
				return map[string]any{"status": "confirmed", "output_base64": ""}, false, false
			}
		})
		manager.idleLinux = &pooledLinuxClient{client: liveClient}
		op := &operation{
			manager:  manager,
			ctx:      context.Background(),
			label:    "respawn-test",
			spec:     provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity: mcpproxy.OperationIdentity{OperationID: "op-respawn"},
			linux:    deadClient,
		}

		raw, callErr := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{}`))
		if callErr != nil {
			t.Fatalf("get_window_state failed after restart receipt: %v", callErr)
		}
		res := parseToolResult(t, raw)
		if res.IsError || !strings.Contains(string(raw), "Save File") {
			t.Fatalf("expected fallback Save File observation with screenshot, got %s", raw)
		}
		if op.linux != liveClient {
			t.Fatal("expected op.linux to advance to replacement helper")
		}
		if op.unknown || manager.journal.blocked() {
			t.Fatal("read-only helper respawn must not mark operation unknown or block journal")
		}
	})

	t.Run("mid-call-eof-retries-readonly-but-never-retries-write", func(t *testing.T) {
		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}
		// Read-only screenshot recovers cleanly from an unexpected pipe close.
		dropRead := newPipeLinuxClientForTest(t, func(_ string, _ []string) (map[string]any, bool, bool) {
			return nil, true, true
		})
		liveRead := newPipeLinuxClientForTest(t, func(cmd string, _ []string) (map[string]any, bool, bool) {
			if cmd == "active-window" {
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("4194330"))}, false, false
			}
			return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("png"))}, false, false
		})
		manager.idleLinux = &pooledLinuxClient{client: liveRead}
		op := &operation{
			manager:  manager,
			ctx:      context.Background(),
			label:    "eof-read-test",
			spec:     provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity: mcpproxy.OperationIdentity{OperationID: "op-eof-read"},
			linux:    dropRead,
		}
		if _, callErr := op.linuxComputerCall(t.Context(), "screenshot", json.RawMessage(`{}`)); callErr != nil {
			t.Fatalf("read-only screenshot did not recover from EOF: %v", callErr)
		}

		// Write (type_text) hitting EOF must NEVER retry and MUST latch unknown.
		var writeAttempts atomic.Int32
		dropWrite := newPipeLinuxClientForTest(t, func(cmd string, _ []string) (map[string]any, bool, bool) {
			if cmd == "active-window" {
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("4194330"))}, false, false
			}
			if cmd == "type" {
				writeAttempts.Add(1)
				return nil, true, true
			}
			return map[string]any{"status": "confirmed", "output_base64": ""}, false, false
		})
		backupWrite := newPipeLinuxClientForTest(t, func(cmd string, _ []string) (map[string]any, bool, bool) {
			if cmd == "type" {
				writeAttempts.Add(1)
			}
			return map[string]any{"status": "confirmed", "output_base64": ""}, false, false
		})
		manager.idleLinux = &pooledLinuxClient{client: backupWrite}
		opWrite := &operation{
			manager:     manager,
			ctx:         context.Background(),
			label:       "eof-write-test",
			spec:        provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity:    mcpproxy.OperationIdentity{OperationID: "op-eof-write"},
			linux:       dropWrite,
			linuxWindow: []byte("4194330"),
		}
		_, writeErr := opWrite.linuxComputerCall(t.Context(), "type_text", json.RawMessage(`{"text":"hello"}`))
		if !errors.Is(writeErr, errOutcomeUnknown) {
			t.Fatalf("expected errOutcomeUnknown on write EOF, got %v", writeErr)
		}
		if got := writeAttempts.Load(); got != 1 {
			t.Fatalf("write attempted %d times, want 1 (must never retry write on EOF)", got)
		}
		if !opWrite.unknown || !manager.journal.blocked() {
			t.Fatal("write EOF must mark operation unknown and leave journal blocked")
		}
	})
}

func TestLinuxFocusWindowModalBlockedDoesNotLatchUnknown(t *testing.T) {
	op, driver, manager := newFakeLinuxHarness(t, "1002", "Save File")
	op.linuxWindow = []byte("1002")
	driver.onAction = func(command string, args []string) ([]byte, string) {
		if command == "focus-window" && len(args) >= 1 && args[0] == "1001" {
			return nil, `window_id 1001 could not be focused because window_id 1002 "Save File" remained active (a modal dialog may be blocking it); act on the active window first`
		}
		return nil, ""
	}

	raw, err := op.linuxComputerCall(t.Context(), "focus_window", json.RawMessage(`{"window_id":1001}`))
	if err != nil {
		t.Fatalf("modal-blocked focus_window returned hard error %v; want recoverable tool error", err)
	}
	res := parseToolResult(t, raw)
	if !res.IsError || !strings.Contains(string(raw), "Save File") {
		t.Fatalf("expected tool error naming Save File, got %s", raw)
	}
	if op.unknown || manager.journal.blocked() {
		t.Fatal("modal-blocked focus_window must not latch COMPUTER_ACTION_UNKNOWN or block journal")
	}

	// Subsequent writes on the active modal dialog continue working normally.
	rawType, typeErr := op.linuxComputerCall(t.Context(), "type_text", json.RawMessage(`{"text":"report.txt"}`))
	if typeErr != nil || parseToolResult(t, rawType).IsError {
		t.Fatalf("type_text after modal-blocked focus_window failed: %s %v", rawType, typeErr)
	}
}

func newBrokenOSPipeLinuxClientForTest(t *testing.T, closeWriterInstead bool) *mcpClient {
	t.Helper()
	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		t.Fatal(err)
	}
	// Keep stdoutW open until stop() so client.done is NOT yet closed when the
	// first write runs, reproducing the production *os.File EPIPE / os.ErrClosed race.
	if closeWriterInstead {
		_ = stdinW.Close()
	} else {
		_ = stdinR.Close()
	}
	exited := make(chan struct{})
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
			_ = stdoutW.Close()
			close(exited)
		})
	}
	client := &mcpClient{
		pending:   map[uint64]chan rpcReply{},
		stdin:     stdinW,
		stdout:    stdoutR,
		writeSlot: make(chan struct{}, 1),
		done:      make(chan struct{}),
		exited:    exited,
		stop:      stop,
	}
	go client.read()
	t.Cleanup(func() {
		_ = client.close()
		_ = stdoutR.Close()
	})
	return client
}

func TestLinuxMidLeaseRealOSPipeRespawnAndReadOnlyNoUnknownLeak(t *testing.T) {
	prevHost := linuxHost
	linuxHost = func() bool { return true }
	t.Cleanup(func() { linuxHost = prevHost })
	shortenForTest(t, &inputPause, time.Millisecond)

	for _, tc := range []struct {
		name               string
		closeWriterInstead bool
	}{
		{name: "real-os-pipe-epipe", closeWriterInstead: false},
		{name: "real-os-pipe-os-errclosed", closeWriterInstead: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manager, err := New(Options{StateDirectory: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			if manager.journal == nil {
				manager.journal, err = openJournal(t.TempDir() + "/action.json")
				if err != nil {
					t.Fatal(err)
				}
			}
			broken := newBrokenOSPipeLinuxClientForTest(t, tc.closeWriterInstead)
			live := newPipeLinuxClientForTest(t, func(cmd string, _ []string) (map[string]any, bool, bool) {
				if cmd == "active-window" {
					return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("4194330"))}, false, false
				}
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("png"))}, false, false
			})
			manager.idleLinux = &pooledLinuxClient{client: live}
			op := &operation{
				manager:  manager,
				ctx:      context.Background(),
				label:    tc.name,
				spec:     provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
				identity: mcpproxy.OperationIdentity{OperationID: "op-" + tc.name},
				linux:    broken,
			}
			if _, callErr := op.linuxComputerCall(t.Context(), "screenshot", json.RawMessage(`{}`)); callErr != nil {
				t.Fatalf("read-only screenshot failed to respawn on %s: %v", tc.name, callErr)
			}
			if op.linux != live {
				t.Fatalf("expected op.linux to advance to live replacement on %s", tc.name)
			}
			if op.unknown || manager.journal.blocked() {
				t.Fatalf("%s respawn must not mark operation unknown or block journal", tc.name)
			}
		})
	}

	t.Run("failed-readonly-checkwindow-respawn-never-latches-unknown", func(t *testing.T) {
		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}
		broken := newBrokenOSPipeLinuxClientForTest(t, false)
		// Replacement helper also drops immediately during read-only active-window check.
		alsoDrops := newPipeLinuxClientForTest(t, func(_ string, _ []string) (map[string]any, bool, bool) {
			return nil, true, true
		})
		manager.idleLinux = &pooledLinuxClient{client: alsoDrops}
		op := &operation{
			manager:     manager,
			ctx:         context.Background(),
			label:       "readonly-checkwindow-fail",
			spec:        provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity:    mcpproxy.OperationIdentity{OperationID: "op-readonly-checkwindow"},
			linux:       broken,
			linuxWindow: []byte("4194330"),
		}
		_, callErr := op.linuxComputerCall(t.Context(), "type_text", json.RawMessage(`{"text":"never sent"}`))
		if callErr == nil {
			t.Fatal("expected checkWindow failure when both helpers drop")
		}
		if errors.Is(callErr, errOutcomeUnknown) {
			t.Fatalf("read-only checkWindow failure leaked errOutcomeUnknown: %v", callErr)
		}
		if op.unknown || manager.journal.blocked() {
			t.Fatal("failed read-only checkWindow before any input must not latch op.unknown or block journal")
		}
	})

	t.Run("stripOutcomeUnknown-preserves-cleanup-unconfirmed-and-underlying-sentinels", func(t *testing.T) {
		joined := errors.Join(errOutcomeUnknown, mcpproxy.ErrCleanupUnconfirmed, io.ErrUnexpectedEOF)
		cleaned := stripOutcomeUnknown(joined)
		if errors.Is(cleaned, errOutcomeUnknown) {
			t.Fatalf("errOutcomeUnknown was not stripped: %v", cleaned)
		}
		if !errors.Is(cleaned, mcpproxy.ErrCleanupUnconfirmed) {
			t.Fatalf("mcpproxy.ErrCleanupUnconfirmed was lost: %v", cleaned)
		}
		if !errors.Is(cleaned, io.ErrUnexpectedEOF) {
			t.Fatalf("io.ErrUnexpectedEOF was lost: %v", cleaned)
		}
	})

	t.Run("pid-only-read-never-attaches-unrelated-active-window", func(t *testing.T) {
		var calls []string
		var mu sync.Mutex
		clientErr := newPipeLinuxClientForTest(t, func(command string, _ []string) (map[string]any, bool, bool) {
			mu.Lock()
			calls = append(calls, command)
			mu.Unlock()
			switch command {
			case "semantic-ui":
				return map[string]any{"status": "confirmed", "error": "AT-SPI process is unavailable or ambiguous"}, false, false
			case "window-title":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("Unrelated Active Window"))}, false, false
			case "active-window":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("99999"))}, false, false
			default:
				return map[string]any{"status": "confirmed"}, false, false
			}
		})
		lease := &localLinuxLease{ctx: t.Context(), client: clientErr}
		if _, err := readWindowStateFor(lease, 777, 0); err == nil || !strings.Contains(err.Error(), "COMPUTER_WINDOW_NOT_FOUND") {
			t.Fatalf("expected COMPUTER_WINDOW_NOT_FOUND for missing pid without falling back to active window, got err=%v calls=%v", err, calls)
		}
		mu.Lock()
		gotCalls := append([]string(nil), calls...)
		calls = nil
		mu.Unlock()
		for _, call := range gotCalls {
			if call == "window-title" || call == "active-window" {
				t.Fatalf("pid-only read must never call %s, calls=%v", call, gotCalls)
			}
		}

		// When semantic-ui succeeds for explicit pid without window_id, never substitute active-window.
		clientOK := newPipeLinuxClientForTest(t, func(command string, _ []string) (map[string]any, bool, bool) {
			mu.Lock()
			calls = append(calls, command)
			mu.Unlock()
			switch command {
			case "semantic-ui":
				return map[string]any{
					"status":   "confirmed",
					"window":   "Bg App",
					"app":      "gedit",
					"pid":      777,
					"elements": []map[string]any{{"role": "push button", "name": "OK", "ref": map[string]any{"bus": ":1", "window": "/w", "path": "/b", "pid": 777}}},
				}, false, false
			case "active-window":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("88888"))}, false, false
			default:
				return map[string]any{"status": "confirmed"}, false, false
			}
		})
		st, err := readWindowStateFor(&localLinuxLease{ctx: t.Context(), client: clientOK}, 777, 0)
		if err != nil {
			t.Fatalf("readWindowStateFor explicit pid failed: %v", err)
		}
		if len(st.windowID) != 0 {
			t.Fatalf("explicit pid read with empty InlineWindowID must not attach unrelated active-window, got %q", string(st.windowID))
		}
		mu.Lock()
		gotCalls2 := append([]string(nil), calls...)
		mu.Unlock()
		for _, call := range gotCalls2 {
			if call == "active-window" {
				t.Fatalf("explicit pid read must never call active-window, calls=%v", gotCalls2)
			}
		}
	})

	t.Run("skipTree-validates-pid-only-get-window-state", func(t *testing.T) {
		live := newPipeLinuxClientForTest(t, func(command string, _ []string) (map[string]any, bool, bool) {
			if command == "list-windows" {
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte(`[{"window_id":1001,"pid":111,"title":"Other"}]`))}, false, false
			}
			return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("png"))}, false, false
		})
		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}
		op := &operation{
			manager:  manager,
			ctx:      context.Background(),
			label:    "skiptree-pid",
			spec:     provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity: mcpproxy.OperationIdentity{OperationID: "op-skiptree-pid"},
			linux:    live,
		}
		if _, callErr := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"pid":999,"include_accessibility_tree":false}`)); callErr == nil || !strings.Contains(callErr.Error(), "COMPUTER_WINDOW_NOT_FOUND") {
			t.Fatalf("expected COMPUTER_WINDOW_NOT_FOUND for skipTree missing pid, got %v", callErr)
		}
	})

	t.Run("unconfirmed-linux-cleanup-aborts-respawn-and-fails-closed", func(t *testing.T) {
		unclean := newBrokenOSPipeLinuxClientForTest(t, false)
		unclean.mu.Lock()
		unclean.err = errors.New("wait empty failed")
		unclean.mu.Unlock()
		op := &operation{
			ctx:   context.Background(),
			linux: unclean,
		}
		if closeErr := op.closeExitedLinux(unclean); !errors.Is(closeErr, mcpproxy.ErrCleanupUnconfirmed) {
			t.Fatalf("expected ErrCleanupUnconfirmed from closeExitedLinux, got %v", closeErr)
		}
		if !op.linuxUnconfirmed {
			t.Fatal("expected op.linuxUnconfirmed=true after failed cleanup")
		}
		if _, ensureErr := op.ensureLinux(t.Context()); !errors.Is(ensureErr, mcpproxy.ErrCleanupUnconfirmed) {
			t.Fatalf("expected ensureLinux to fail closed with ErrCleanupUnconfirmed, got %v", ensureErr)
		}
	})

	t.Run("beginDesktop-unconfirmed-records-linuxUnknown-and-closeLinux-settles-journal", func(t *testing.T) {
		prevHost := linuxHost
		linuxHost = func() bool { return true }
		t.Cleanup(func() { linuxHost = prevHost })

		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}

		// Case 1: beginDesktop(ctx, true) with linuxUnconfirmed=true stores op.linuxUnknown
		// (without setting op.unknown); confirmed op.closeLinux() clears the journal so
		// subsequent journal.begin() succeeds.
		unclean := newBrokenOSPipeLinuxClientForTest(t, false)
		unclean.mu.Lock()
		unclean.err = errors.New("process stuck")
		unclean.mu.Unlock()
		op := &operation{
			manager:          manager,
			ctx:              context.Background(),
			label:            "begin-unconfirmed",
			spec:             provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity:         mcpproxy.OperationIdentity{OperationID: "op-begin-unconfirmed"},
			linux:            unclean,
			linuxUnconfirmed: true,
		}
		if _, beginErr := op.beginDesktop(t.Context(), true); !errors.Is(beginErr, mcpproxy.ErrCleanupUnconfirmed) {
			t.Fatalf("expected ErrCleanupUnconfirmed from beginDesktop, got %v", beginErr)
		}
		if op.linuxUnknown == nil {
			t.Fatal("expected beginDesktop to record op.linuxUnknown when cleanup is unconfirmed")
		}
		if op.unknown {
			t.Fatal("beginDesktop must not set op.unknown before input ran")
		}
		if !manager.journal.blocked() {
			t.Fatal("expected journal to remain blocked while cleanup is unconfirmed")
		}
		// Now let helper cleanup confirm so op.closeLinux() confirms cleanup and settles journal.
		unclean.mu.Lock()
		unclean.err = nil
		unclean.mu.Unlock()
		if closeErr := op.closeLinux(); closeErr != nil {
			t.Fatalf("expected closeLinux to confirm cleanup and settle linuxUnknown, got %v", closeErr)
		}
		if op.linuxUnknown != nil || op.linuxUnconfirmed || manager.journal.blocked() {
			t.Fatalf("expected journal unblocked after closeLinux, got unknown=%v unconfirmed=%v blocked=%v", op.linuxUnknown != nil, op.linuxUnconfirmed, manager.journal.blocked())
		}
		nextReceipt, beginNextErr := manager.journal.begin(t.Context(), actionIdentity{AgentID: "agent-1", OperationID: "op-after", Session: "after-linux"})
		if beginNextErr != nil {
			t.Fatalf("expected subsequent journal.begin() to succeed, got %v", beginNextErr)
		}
		if err := nextReceipt.finish(true); err != nil {
			t.Fatalf("finish nextReceipt: %v", err)
		}

		// Case 2: if a read-only ensureLinux already closed and cleared op.linux (op.linux == nil)
		// while op.linuxUnknown != nil, closeLinux() must still settle op.linuxUnknown.
		pendingReceipt, err := manager.journal.begin(t.Context(), actionIdentity{AgentID: "agent-1", OperationID: "op-nil-linux", Session: "nil-linux"})
		if err != nil {
			t.Fatalf("begin pendingReceipt: %v", err)
		}
		_ = pendingReceipt.finish(false)
		opNil := &operation{
			manager:      manager,
			ctx:          context.Background(),
			linux:        nil,
			linuxUnknown: pendingReceipt,
		}
		if closeErr := opNil.closeLinux(); closeErr != nil {
			t.Fatalf("expected closeLinux with op.linux==nil to settle linuxUnknown, got %v", closeErr)
		}
		if opNil.linuxUnknown != nil || manager.journal.blocked() {
			t.Fatalf("expected opNil.linuxUnknown cleared and journal unblocked, got unknown=%v blocked=%v", opNil.linuxUnknown != nil, manager.journal.blocked())
		}
		afterNil, err := manager.journal.begin(t.Context(), actionIdentity{AgentID: "agent-1", OperationID: "op-after-nil", Session: "after-nil"})
		if err != nil {
			t.Fatalf("expected journal.begin() after opNil.closeLinux() to succeed, got %v", err)
		}
		if err := afterNil.finish(true); err != nil {
			t.Fatalf("finish afterNil: %v", err)
		}
	})

	t.Run("window-title-fallback-verifies-pid-ownership", func(t *testing.T) {
		var sawTitle atomic.Bool
		client := newPipeLinuxClientForTest(t, func(command string, args []string) (map[string]any, bool, bool) {
			switch command {
			case "semantic-ui":
				return map[string]any{"status": "unsupported", "error": "D-Bus transient error"}, false, false
			case "window-pid":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("300"))}, false, false
			case "window-title":
				sawTitle.Store(true)
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("Secret Window"))}, false, false
			default:
				return map[string]any{"status": "confirmed"}, false, false
			}
		})
		_, readErr := readWindowStateFor(&localLinuxLease{ctx: t.Context(), client: client}, 200, 3001)
		if readErr == nil || !strings.Contains(readErr.Error(), "COMPUTER_WINDOW_MISMATCH") {
			t.Fatalf("expected COMPUTER_WINDOW_MISMATCH on mismatched fallback window_id, got %v", readErr)
		}
		if sawTitle.Load() {
			t.Fatal("window-title must not be read for a window owned by a different PID")
		}
	})

	t.Run("targeted-background-read-preserves-active-linuxWindow", func(t *testing.T) {
		var sawActiveWindow atomic.Bool
		live := newPipeLinuxClientForTest(t, func(command string, _ []string) (map[string]any, bool, bool) {
			switch command {
			case "semantic-ui":
				return map[string]any{
					"status":    "confirmed",
					"window":    "Background App",
					"app":       "gedit",
					"pid":       200,
					"window_id": "2002",
					"active":    false,
					"elements":  []map[string]any{{"role": "push button", "name": "OK", "ref": map[string]any{"bus": ":1", "window": "/w", "path": "/b", "pid": 200}}},
				}, false, false
			case "active-window":
				sawActiveWindow.Store(true)
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("1001"))}, false, false
			default:
				return map[string]any{"status": "confirmed"}, false, false
			}
		})
		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}
		op := &operation{
			manager:     manager,
			ctx:         context.Background(),
			label:       "bg-read",
			spec:        provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity:    mcpproxy.OperationIdentity{OperationID: "op-bg-read"},
			linux:       live,
			linuxWindow: []byte("1001"),
		}
		out, callErr := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"pid":200,"window_id":2002}`))
		if callErr != nil {
			t.Fatalf("targeted background get_window_state failed: %v", callErr)
		}
		if !strings.Contains(string(out), "Background App") || !strings.Contains(string(out), "OK") {
			t.Fatalf("expected parsed semantic-ui window state in output, got %s", out)
		}
		if sawActiveWindow.Load() {
			t.Fatal("active-window must not be called when semantic-ui already supplies active=false")
		}
		if string(op.linuxWindow) != "1001" {
			t.Fatalf("background get_window_state overwrote active op.linuxWindow: got %q, want 1001", string(op.linuxWindow))
		}

		// When InlineActive is omitted (fallback path) and active-window is empty
		// (e.g. GNOME Activities Overview), fail closed and keep op.linuxWindow.
		fallbackClient := newPipeLinuxClientForTest(t, func(command string, _ []string) (map[string]any, bool, bool) {
			switch command {
			case "semantic-ui":
				return map[string]any{"status": "unsupported", "error": "temporary at-spi error"}, false, false
			case "window-pid":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("200"))}, false, false
			case "window-title":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("Background Fallback"))}, false, false
			case "active-window":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte(""))}, false, false
			default:
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("png"))}, false, false
			}
		})
		opFallback := &operation{
			manager:     manager,
			ctx:         context.Background(),
			label:       "bg-read-fallback",
			spec:        provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity:    mcpproxy.OperationIdentity{OperationID: "op-bg-read-fallback"},
			linux:       fallbackClient,
			linuxWindow: []byte("1001"),
		}
		if _, fbErr := opFallback.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{"window_id":2002}`)); fbErr != nil {
			t.Fatalf("fallback targeted get_window_state failed: %v", fbErr)
		}
		if string(opFallback.linuxWindow) != "1001" {
			t.Fatalf("empty active-window on targeted fallback overwrote op.linuxWindow: got %q, want 1001", string(opFallback.linuxWindow))
		}
	})
}

func TestLinuxWindowStateEmptyTreeAndAccessibilityOffMeta(t *testing.T) {
	prevHost := linuxHost
	linuxHost = func() bool { return true }
	t.Cleanup(func() { linuxHost = prevHost })

	runCase := func(t *testing.T, elements []map[string]any, accessibilityOff bool) map[string]any {
		t.Helper()
		live := newPipeLinuxClientForTest(t, func(command string, _ []string) (map[string]any, bool, bool) {
			switch command {
			case "semantic-ui":
				return map[string]any{
					"status":            "confirmed",
					"window":            "Chromium",
					"app":               "chromium",
					"pid":               300,
					"window_id":         "3001",
					"active":            true,
					"accessibility_off": accessibilityOff,
					"elements":          elements,
				}, false, false
			case "screenshot":
				return map[string]any{"status": "confirmed", "output_base64": base64.StdEncoding.EncodeToString([]byte("png"))}, false, false
			default:
				return map[string]any{"status": "confirmed"}, false, false
			}
		})
		manager, err := New(Options{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if manager.journal == nil {
			manager.journal, err = openJournal(t.TempDir() + "/action.json")
			if err != nil {
				t.Fatal(err)
			}
		}
		op := &operation{
			manager:  manager,
			ctx:      context.Background(),
			label:    "linux-empty-meta",
			spec:     provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: t.TempDir()},
			identity: mcpproxy.OperationIdentity{OperationID: "op-linux-empty-meta"},
			linux:    live,
		}
		raw, callErr := op.linuxComputerCall(t.Context(), "get_window_state", json.RawMessage(`{}`))
		if callErr != nil {
			t.Fatalf("get_window_state failed: %v", callErr)
		}
		var parsed map[string]any
		if err := json.Unmarshal(raw, &parsed); err != nil {
			t.Fatalf("unmarshal reply: %v (raw=%s)", err, raw)
		}
		return parsed
	}

	t.Run("empty-with-accessibility-off", func(t *testing.T) {
		parsed := runCase(t, []map[string]any{}, true)
		meta, _ := parsed["_meta"].(map[string]any)
		if meta == nil || meta["window_tree_empty"] != true || meta["degraded_reason"] != "accessibility_off" {
			t.Fatalf("expected _meta.window_tree_empty=true and degraded_reason=accessibility_off, got %+v", parsed)
		}
	})

	t.Run("empty-without-accessibility-off", func(t *testing.T) {
		parsed := runCase(t, []map[string]any{}, false)
		meta, _ := parsed["_meta"].(map[string]any)
		if meta == nil || meta["window_tree_empty"] != true {
			t.Fatalf("expected _meta.window_tree_empty=true, got %+v", parsed)
		}
		if _, hasDegraded := meta["degraded_reason"]; hasDegraded {
			t.Fatalf("did not expect degraded_reason when AccessibilityOff is false, got %+v", meta)
		}
	})

	t.Run("non-empty-omits-meta", func(t *testing.T) {
		parsed := runCase(t, []map[string]any{{
			"role": "push button",
			"name": "OK",
			"ref":  map[string]any{"bus": ":1", "window": "/w", "path": "/b", "pid": 300},
		}}, false)
		if _, hasMeta := parsed["_meta"]; hasMeta {
			t.Fatalf("expected _meta omitted for non-empty Linux window tree, got %+v", parsed["_meta"])
		}
	})
}
