package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func fixtureState(t *testing.T, app string, elements ...string) *windowState {
	t.Helper()
	state := &windowState{Window: "Untitled 1 - Mousepad", App: app}
	for _, name := range elements {
		value := ""
		el := windowElement{Ref: json.RawMessage(`{"path":"` + name + `"}`), Role: "push button", Name: name}
		if name == "field" {
			el.Role, el.Editable, el.ValueComplete, el.Value = "text", true, true, &value
		}
		state.Elements = append(state.Elements, el)
	}
	return state
}

func TestElementNumbersStayStableAndMarkNewElements(t *testing.T) {
	var index elementIndex
	first := index.describe(fixtureState(t, "mousepad", "Save", "field"))
	if !strings.Contains(first, `[1]* push button "Save"`) || !strings.Contains(first, `[2]* text "field" = ""`) {
		t.Fatalf("first observation:\n%s", first)
	}
	// A dialog adds a control; the old ones keep their numbers and lose the star.
	second := index.describe(fixtureState(t, "mousepad", "Cancel", "Save", "field"))
	if !strings.Contains(second, `[3]* push button "Cancel"`) || !strings.Contains(second, `[1] push button "Save"`) || !strings.Contains(second, `[2] text "field"`) {
		t.Fatalf("second observation:\n%s", second)
	}
}

func TestElementRequestsResolveObservedControls(t *testing.T) {
	var index elementIndex
	index.describe(fixtureState(t, "mousepad", "Save", "field"))
	request, err := index.elementRequest(1, nil)
	if err != nil || !strings.Contains(request, `"kind":"press"`) || !strings.Contains(request, `"path":"Save"`) {
		t.Fatalf("press request=%s err=%v", request, err)
	}
	value := "note.txt"
	request, err = index.elementRequest(2, &value)
	if err != nil || !strings.Contains(request, `"kind":"apply"`) || !strings.Contains(request, `"expected_value":""`) || !strings.Contains(request, `"value":"note.txt"`) {
		t.Fatalf("apply request=%s err=%v", request, err)
	}
	if _, err := index.elementRequest(1, &value); err == nil || !strings.Contains(err.Error(), "not an editable field") {
		t.Fatalf("button value err=%v", err)
	}
	if _, err := index.elementRequest(9, nil); err == nil || !strings.Contains(err.Error(), "get_window_state") {
		t.Fatalf("unknown number err=%v", err)
	}
}

func TestElementReceiptExplainsStaleNumbers(t *testing.T) {
	if err := elementReceipt(4, []byte(`{"status":"confirmed"}`), nil); err != nil {
		t.Fatal(err)
	}
	unverifiedReport := map[string]any{}
	if err := elementReceipt(4, []byte(`{"status":"confirmed","readback_verified":false}`), unverifiedReport); err != nil {
		t.Fatalf("unverified readback note should not fail elementReceipt: %v", err)
	}
	if unverifiedReport["readback_verified"] != false {
		t.Fatalf("expected structured readback note in report, got %v", unverifiedReport)
	}
	if err := elementReceipt(4, []byte(`{"status":"stale_before_input"}`), nil); !errors.Is(err, errStaleElement) {
		t.Fatalf("stale err=%v", err)
	}
	if err := elementReceipt(4, []byte(`{"status":"confirmed","error":"Exact readback failed after replacement"}`), nil); err == nil || !strings.Contains(err.Error(), "readback") {
		t.Fatalf("readback err=%v", err)
	}
}

func TestWindowStateKeepsScreenshotOnlyWhereTextCannotDescribeIt(t *testing.T) {
	five := []string{"a", "b", "c", "d", "e"}
	for _, test := range []struct {
		state *windowState
		want  bool
	}{
		{nil, true},
		{fixtureState(t, "mousepad", "a", ""), true},
		{fixtureState(t, "mousepad", "Save", "(unnamed push button at 12,8)"), true},
		{fixtureState(t, "mousepad", "Failed to save", "OK"), false},
		{fixtureState(t, "mousepad", five...), false},
		{fixtureState(t, "Google Chrome", five...), true},
	} {
		if got := test.state.needsScreenshot(); got != test.want {
			t.Errorf("needsScreenshot(%+v) = %v", test.state, got)
		}
	}
}

func TestParseElementActions(t *testing.T) {
	action, err := parseDesktopAction("set_value", json.RawMessage(`{"element":3,"value":""}`))
	if err != nil || action.element != 3 || action.value == nil || *action.value != "" {
		t.Fatalf("set_value action=%+v err=%v", action, err)
	}
	if _, err := parseDesktopAction("set_value", json.RawMessage(`{"element":3}`)); err == nil {
		t.Fatal("set_value without a value was accepted")
	}
	if _, err := parseDesktopAction("click_element", json.RawMessage(`{"element":0}`)); err == nil {
		t.Fatal("element 0 was accepted")
	}
	action, err = parseDesktopAction("open_application", json.RawMessage(`{"application":"mousepad","path":"/home/agent/a.txt"}`))
	if err != nil || strings.Join(action.values, " ") != "mousepad /home/agent/a.txt" {
		t.Fatalf("open_application action=%+v err=%v", action, err)
	}
}

func TestSemanticArgumentKeepsMarkupAndRefusesOversizedText(t *testing.T) {
	encoded, err := semanticArgument(map[string]any{"value": strings.Repeat("<", 16000)})
	if err != nil || len(encoded) > 16100 || strings.Contains(encoded, `\u003c`) {
		t.Fatalf("len=%d err=%v", len(encoded), err)
	}
	if _, err := semanticArgument(map[string]any{"value": strings.Repeat("x", 70000)}); err == nil || !strings.Contains(err.Error(), "too long") {
		t.Fatalf("oversized err=%v", err)
	}
}

func TestTitleOnlyWindowNamesTheWindow(t *testing.T) {
	var index elementIndex
	app := &windowState{Window: "Untitled - GIMP"}
	if !app.needsScreenshot() || !strings.Contains(index.describe(app), "call screenshot") {
		t.Fatalf("an unreadable application keeps its screenshot: %q", index.describe(app))
	}
	browser := &windowState{Window: "Linux - Wikipedia - Google Chrome"}
	got := index.describe(browser)
	if browser.needsScreenshot() || !strings.Contains(got, `"Linux - Wikipedia - Google Chrome"`) || !strings.Contains(got, "browser_snapshot") {
		t.Fatalf("a browser is read by the browser tools: %q", got)
	}
	// With the switch off the user's own Chrome reads empty too, and the
	// browser tools cannot reach it.
	everyday := &windowState{Window: "Linux - Wikipedia - Google Chrome", AccessibilityOff: true}
	got = index.describe(everyday)
	if !everyday.needsScreenshot() || strings.Contains(got, "browser_snapshot") || !strings.Contains(got, "toolkit-accessibility") {
		t.Fatalf("a Chrome without accessibility keeps its screenshot and the switch note: %q", got)
	}
}

func TestActionSettlerDefersAndSkipsElapsedWait(t *testing.T) {
	var settler actionSettler
	var slept []time.Duration
	recordSleep := func(_ context.Context, d time.Duration) error {
		slept = append(slept, d)
		return nil
	}

	// Waiting with no deferred deadline does not sleep.
	if err := settler.wait(t.Context(), recordSleep); err != nil || len(slept) != 0 {
		t.Fatalf("empty wait slept=%v err=%v", slept, err)
	}

	// Immediate wait sleeps only the remaining delta <= 100ms, and clears the deadline.
	settler.deferSettle(100 * time.Millisecond)
	if err := settler.wait(t.Context(), recordSleep); err != nil || len(slept) != 1 || slept[0] <= 0 || slept[0] > 100*time.Millisecond {
		t.Fatalf("immediate wait slept=%v err=%v", slept, err)
	}
	if err := settler.wait(t.Context(), recordSleep); err != nil || len(slept) != 1 {
		t.Fatalf("second wait should be a no-op, slept=%v err=%v", slept, err)
	}

	// An already-elapsed deadline burns zero idle sleep.
	settler.deadline = time.Now().Add(-10 * time.Millisecond)
	if err := settler.wait(t.Context(), recordSleep); err != nil || len(slept) != 1 {
		t.Fatalf("elapsed wait slept=%v err=%v", slept, err)
	}
}

func TestReadOnlyValuedElementAndGtkFileChooserFallbackState(t *testing.T) {
	var index elementIndex
	readoutVal := "5192"
	emptyVal := ""
	calcState := &windowState{
		Window: "Linger GTK Calculator",
		App:    "linux_gtk_fixtures.py",
		Elements: []windowElement{
			{Ref: json.RawMessage(`{"path":"/disp"}`), Role: "text", Name: "Calculator Display", Value: &readoutVal, ValueComplete: true, Editable: false},
			{Ref: json.RawMessage(`{"path":"/eq"}`), Role: "push button", Name: "=", States: []string{"focused"}},
		},
	}
	if calcState.needsScreenshot() {
		t.Fatal("named calculator controls with read-only display value should not require a screenshot")
	}
	rendered := index.describe(calcState)
	if !strings.Contains(rendered, `[1]* text "Calculator Display" = "5192"`) {
		t.Fatalf("expected read-only value in rendered window state, got:\n%s", rendered)
	}
	replacement := "999"
	if _, err := index.elementRequest(1, &replacement); err == nil || !strings.Contains(err.Error(), "not an editable field") {
		t.Fatalf("expected read-only display to reject set_value, got err=%v", err)
	}

	chooserState := &windowState{
		Window: "Save File",
		App:    "Editor",
		Elements: []windowElement{
			{Ref: json.RawMessage(`{"x11_chooser":"path","window":"4194330","pid":77}`), Role: "text", Name: "Location", Value: &emptyVal, ValueComplete: true, Editable: true, States: []string{"focused"}},
			{Ref: json.RawMessage(`{"x11_chooser":"confirm","window":"4194330","pid":77}`), Role: "push button", Name: "Confirm", States: []string{"default"}},
			{Ref: json.RawMessage(`{"x11_chooser":"cancel","window":"4194330","pid":77}`), Role: "push button", Name: "Cancel"},
		},
	}
	if chooserState.needsScreenshot() {
		t.Fatal("named X11 GtkFileChooserDialog fallback controls should not require a screenshot")
	}
	chooserText := index.describe(chooserState)
	if !strings.Contains(chooserText, `text "Location" = "" (focused)`) || !strings.Contains(chooserText, `push button "Confirm" (default)`) {
		t.Fatalf("unexpected chooser description:\n%s", chooserText)
	}
	targetPath := "/tmp/saved.txt"
	reqJSON, err := index.elementRequest(3, &targetPath)
	if err != nil || !strings.Contains(reqJSON, `"x11_chooser":"path"`) || !strings.Contains(reqJSON, `"/tmp/saved.txt"`) {
		t.Fatalf("unexpected chooser apply request=%s err=%v", reqJSON, err)
	}
}

func TestLinuxRunActionsStepAliasesAndClickElementFallback(t *testing.T) {
	action, err := parseDesktopAction("click", json.RawMessage(`{"element":4}`))
	if err != nil || action.name != "click_element" || action.command != "semantic-ui" || action.element != 4 {
		t.Fatalf("click with element fallback=%+v err=%v", action, err)
	}

	op, driver, manager := newFakeLinuxHarness(t, "100", "Linger GTK Calculator")
	op.linuxWindow = []byte("100")
	op.elements.describe(&windowState{
		Window: "Linger GTK Calculator",
		App:    "calc",
		Elements: []windowElement{
			{Ref: json.RawMessage(`{"path":"/btn9"}`), Role: "push button", Name: "9"},
			{Ref: json.RawMessage(`{"path":"/eq"}`), Role: "push button", Name: "="},
		},
	})
	var semanticCalls []string
	driver.onAction = func(command string, args []string) ([]byte, string) {
		if command == "semantic-ui" && len(args) == 1 && strings.Contains(args[0], `"kind":"press"`) {
			semanticCalls = append(semanticCalls, args[0])
			return []byte(`{"status":"confirmed"}`), ""
		}
		return nil, ""
	}
	raw, err := op.linuxComputerCall(t.Context(), "run_actions", json.RawMessage(`{
		"actions": [
			{"type": "click_element", "element": 1},
			{"action": "type_text", "text": "+1"},
			{"type": "click", "element": 2}
		]
	}`))
	if err != nil {
		t.Fatalf("run_actions err: %v", err)
	}
	res := parseToolResult(t, raw)
	if res.IsError {
		t.Fatalf("unexpected tool error: %+v", res)
	}
	report := parseReportMap(t, res)
	if report["completed_steps"] != float64(3) || report["total_steps"] != float64(3) {
		t.Fatalf("unexpected batch report: %v", report)
	}
	if len(semanticCalls) != 2 || !strings.Contains(semanticCalls[0], `"/btn9"`) || !strings.Contains(semanticCalls[1], `"/eq"`) {
		t.Fatalf("unexpected semantic press calls: %v", semanticCalls)
	}
	if manager.journal.blocked() {
		t.Fatal("batch left journal blocked")
	}
}

func TestLinuxRightClickElementRejectedAndOpenDialogStopsBatch(t *testing.T) {
	// Non-left button with element (with or without x/y coordinates) must be rejected before input.
	if _, err := parseDesktopAction("click", json.RawMessage(`{"element":4,"button":"right"}`)); err == nil || !strings.Contains(err.Error(), `does not support button "right"`) {
		t.Fatalf("expected click({element, button:right}) error, got %v", err)
	}
	if _, err := parseDesktopAction("click", json.RawMessage(`{"element":4,"x":10,"y":20,"button":"right"}`)); err == nil || !strings.Contains(err.Error(), `does not support button "right"`) {
		t.Fatalf("expected click({element, x, y, button:right}) error, got %v", err)
	}
	if _, err := parseDesktopAction("click", json.RawMessage(`{"element":4,"x":10,"y":20}`)); err == nil || !strings.Contains(err.Error(), "cannot combine element with x and y") {
		t.Fatalf("expected click({element, x, y}) ambiguity error, got %v", err)
	}
	if _, err := parseDesktopAction("click_element", json.RawMessage(`{"element":4,"button":"middle"}`)); err == nil || !strings.Contains(err.Error(), `does not support button "middle"`) {
		t.Fatalf("expected click_element({element, button:middle}) error, got %v", err)
	}
	if act, err := parseDesktopAction("click", json.RawMessage(`{"element":4,"button":"left"}`)); err != nil || act.name != "click_element" || act.element != 4 {
		t.Fatalf("expected click({element, button:left}) to normalize cleanly, got %+v err=%v", act, err)
	}

	op, driver, manager := newFakeLinuxHarness(t, "200", "Save File")
	op.linuxWindow = []byte("200")
	emptyVal := ""
	op.elements.describe(&windowState{
		Window: "Save File",
		App:    "Editor",
		Elements: []windowElement{
			{Ref: json.RawMessage(`{"x11_chooser":"path","window":"200","pid":77}`), Role: "text", Name: "Location", Value: &emptyVal, ValueComplete: true, Editable: true},
			{Ref: json.RawMessage(`{"x11_chooser":"confirm","window":"200","pid":77}`), Role: "push button", Name: "Confirm", States: []string{"default"}},
		},
	})
	var dispatched []string
	driver.onAction = func(command string, args []string) ([]byte, string) {
		dispatched = append(dispatched, command)
		if command == "semantic-ui" && len(args) == 1 {
			if strings.Contains(args[0], `"kind":"apply"`) {
				return []byte(`{"status":"confirmed"}`), ""
			}
			if strings.Contains(args[0], `"kind":"press"`) {
				return []byte(`{"status":"dialog_open","dialog_closed":false,"error":"Confirmation input was sent, but the file dialog remained open; observe the dialog before continuing"}`), ""
			}
		}
		if command == "key" && len(args) == 1 && args[0] == "Return" {
			return []byte("dialog_open"), ""
		}
		return nil, ""
	}

	// Non-left button with element in run_actions (even alongside x/y) is rejected before dispatching any input.
	if _, err := op.runActions(t.Context(), json.RawMessage(`{"actions":[{"type":"click","element":2,"button":"right"}]}`)); err == nil || !strings.Contains(err.Error(), `does not support button "right"`) {
		t.Fatalf("expected run_actions right-click element rejection, got %v", err)
	}
	if _, err := op.runActions(t.Context(), json.RawMessage(`{"actions":[{"tool":"click","element":2,"x":12,"y":34,"button":"right"}]}`)); err == nil || !strings.Contains(err.Error(), `does not support button "right"`) {
		t.Fatalf("expected run_actions right-click element+xy rejection, got %v", err)
	}
	if len(dispatched) != 0 {
		t.Fatalf("expected zero driver calls on rejected batch, got %v", dispatched)
	}

	// When set_value (step 1) succeeds and Confirm (step 2) leaves the dialog open, the batch stops before step 3 without blocking the journal.
	raw, err := op.runActions(t.Context(), json.RawMessage(`{
		"actions": [
			{"tool": "set_value", "element": 1, "value": "/tmp/out.txt"},
			{"tool": "click_element", "element": 2},
			{"tool": "type_text", "text": "must-not-run"}
		]
	}`))
	if err != nil {
		t.Fatalf("runActions returned transport error: %v", err)
	}
	res := parseToolResult(t, raw)
	if !res.IsError || len(res.Content) == 0 || !strings.Contains(res.Content[0].Text, "step 2 failed after 1 completed steps:") || !strings.Contains(res.Content[0].Text, "remained open") {
		t.Fatalf("expected batch error at step 2 after 1 completed step when file dialog remained open: %+v", res)
	}
	for _, cmd := range dispatched {
		if cmd == "type" {
			t.Fatalf("subsequent type_text step executed despite open dialog: %v", dispatched)
		}
	}
	if manager.journal.blocked() {
		t.Fatal("dialog_open receipt must not block journal")
	}

	// press_key("Return") returning "dialog_open" also stops subsequent batch steps.
	dispatched = nil
	rawKey, err := op.runActions(t.Context(), json.RawMessage(`{
		"actions": [
			{"tool": "press_key", "key": "Return"},
			{"tool": "type_text", "text": "must-not-run"}
		]
	}`))
	if err != nil {
		t.Fatalf("runActions press_key returned transport error: %v", err)
	}
	resKey := parseToolResult(t, rawKey)
	if !resKey.IsError || len(resKey.Content) == 0 || !strings.Contains(resKey.Content[0].Text, "remained open") {
		t.Fatalf("expected press_key IsError when file dialog remained open: %+v", resKey)
	}
	for _, cmd := range dispatched {
		if cmd == "type" {
			t.Fatalf("subsequent type_text step executed after press_key dialog_open: %v", dispatched)
		}
	}
}

func TestNativeLinuxProgramFitsLinuxKernelMaxArgStrlen(t *testing.T) {
	// Linux kernels enforce MAX_ARG_STRLEN (PAGE_SIZE * 32 = 131072 bytes on 4 KiB
	// pages) for each argv entry, and linux_native.go spawns python3 -u -c with
	// nativeLinuxProgram as one argument. Keep headroom below 131072 bytes.
	const maxEmbeddedLinuxArgBytes = 128 * 1024
	const safeCeilingBytes = 126 * 1024
	if len(nativeLinuxProgram) >= maxEmbeddedLinuxArgBytes || len(nativeLinuxProgram) > safeCeilingBytes {
		t.Fatalf("embedded local_linux.py is %d bytes (safe ceiling %d, Linux MAX_ARG_STRLEN %d)", len(nativeLinuxProgram), safeCeilingBytes, maxEmbeddedLinuxArgBytes)
	}
}
