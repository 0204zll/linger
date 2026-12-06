package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// linuxApplications are the desktop applications open_application launches.
var linuxApplications = []string{
	"firefox", "chromium", "chromium-browser", "google-chrome",
	"libreoffice-writer", "libreoffice-calc", "libreoffice-impress",
	"gnome-text-editor", "gedit", "gnome-calculator", "galculator",
	"eog", "evince", "nautilus", "gnome-terminal", "mousepad", "thunar", "xfce4-terminal",
}

func nativeLinuxTools() []tool {
	str := map[string]string{"type": "string"}
	boolType := map[string]string{"type": "boolean"}
	number := map[string]any{"type": "integer", "minimum": 0}
	positiveInt := map[string]any{"type": "integer", "minimum": 1}
	element := map[string]any{"type": "integer", "minimum": 1}
	keys := map[string]any{"type": "array", "minItems": 1, "items": str}
	button := map[string]any{"type": "string", "enum": []string{"left", "right", "middle"}}
	direction := map[string]any{"type": "string", "enum": []string{"up", "down"}}
	steps := map[string]any{"type": "integer", "minimum": 1, "maximum": 100}
	application := map[string]any{"type": "string", "enum": linuxApplications}
	focusProps := map[string]any{"window_id": positiveInt, "pid": positiveInt, "title": str, "app": str}
	tools := []tool{
		{Name: "list_windows", Description: "List open X11 desktop windows with window_id, pid, title, app_name, active flag, and bounds. Optional app or pid filters the list.", InputSchema: schema(map[string]any{"app": str, "pid": positiveInt})},
		{Name: "get_window_state", Description: "Read the active (or targeted) window as text: its title, the focused control and a numbered list of its controls with their names and values. Prefer it to a screenshot; act on the numbers with click_element and set_value. Pass window_id (and optional pid) to inspect a specific window, or include_screenshot: true to include a screenshot.", InputSchema: schema(map[string]any{
			"pid":                        positiveInt,
			"window_id":                  positiveInt,
			"include_screenshot":         boolType,
			"include_accessibility_tree": boolType,
			"display_only":               boolType,
		})},
		{Name: "screenshot", Description: "Capture the desktop. Coordinates use the returned image pixels. Use it when the window state does not show what you need.", InputSchema: schema(nil)},
		{Name: "focus_window", Description: "Focus and raise an X11 window by window_id, pid, title, or app name.", InputSchema: schema(focusProps)},
		{Name: "bring_to_front", Description: "Bring an X11 window to the front by window_id, pid, title, or app name (alias of focus_window).", InputSchema: schema(focusProps)},
		{Name: "click_element", Description: "Click a control by its number from the latest window state. A number from a window that has gone fails instead of clicking something else.", InputSchema: schema(map[string]any{"element": element}, "element")},
		{Name: "set_value", Description: "Replace the whole text of an editable field, chosen by its number from the latest window state, and read it back.", InputSchema: schema(map[string]any{"element": element, "value": str}, "element", "value")},
		{Name: "click", Description: "Click the desktop at screenshot coordinates.", InputSchema: schema(map[string]any{"x": number, "y": number, "button": button}, "x", "y")},
		{Name: "move", Description: "Move the pointer on the desktop.", InputSchema: schema(map[string]any{"x": number, "y": number}, "x", "y")},
		{Name: "drag", Description: "Hold the left mouse button and drag continuously from x,y to to_x,to_y, then release. Coordinates use the current screenshot pixels.", InputSchema: schema(map[string]any{"x": number, "y": number, "to_x": number, "to_y": number}, "x", "y", "to_x", "to_y")},
		{Name: "type_text", Description: "Type literal text into the focused application. Unicode is supported. In a terminal a final newline runs the command.", InputSchema: schema(map[string]any{"text": str, "pid": positiveInt, "window_id": positiveInt}, "text")},
		{Name: "press_key", Description: "Press an X11 key or combination, for example ctrl+s or Return. On Linux, cmd/command/super modifiers map to ctrl and option/opt map to alt.", InputSchema: schema(map[string]any{"key": str, "modifiers": keys, "pid": positiveInt, "window_id": positiveInt}, "key")},
		{Name: "hotkey", Description: "Press an X11 key combination such as [\"ctrl\", \"s\"] or [\"ctrl\", \"shift\", \"z\"]. On Linux, cmd/command/super modifiers map to ctrl and option/opt map to alt.", InputSchema: schema(map[string]any{"keys": keys, "pid": positiveInt, "window_id": positiveInt}, "keys")},
		{Name: "scroll", Description: "Scroll the focused desktop window.", InputSchema: schema(map[string]any{"direction": direction, "steps": steps}, "direction")},
		{Name: "open_application", Description: "Open an installed application in the signed-in user's desktop. Optional path is an absolute file or folder path. Applications remain open after the tool session ends.", InputSchema: schema(map[string]any{"application": application, "path": str}, "application")},
		{Name: "open_url", Description: "Open an http(s) URL or a file:// URL inside the user's home in the user's default browser and its existing profile.", InputSchema: schema(map[string]any{"url": str}, "url")},
		{Name: "launch_app", Description: "Open one site's home page or clean non-search direct URL in Chrome/Chromium or Firefox on Linux with no remote debugging port (agent_browser: true), applying humanlike pacing, budgets, and site cooldowns (constructed search/filter URLs fail with COMPUTER_DEEPLINK_BLOCKED unless allow_deep_link is true). Suited for unattended/Xvfb displays.", InputSchema: schema(map[string]any{
			"agent_browser":   map[string]string{"type": "boolean", "description": "Must be true on Linux to open a site in the Computer's humanlike browser."},
			"allow_deep_link": map[string]string{"type": "boolean", "description": "Explicitly allow opening a user-supplied search or filter URL when agent_browser is true."},
			"bundle_id":       map[string]string{"type": "string", "description": "Optional browser selector (chrome, chromium, firefox)."},
			"name":            map[string]string{"type": "string", "description": "Optional browser name (chrome, chromium, firefox)."},
			"urls":            map[string]any{"type": "array", "items": str, "description": "Single http:// or https:// site home page or clean non-search direct URL to open."},
		}, "agent_browser", "urls")},
		{Name: "report_blocker", Description: reportBlockerDescription, InputSchema: reportBlockerSchema()},
	}
	noResultNote := map[string]bool{
		"list_windows":     true,
		"get_window_state": true,
		"screenshot":       true,
		"launch_app":       true,
		"report_blocker":   true,
	}
	for i := range tools {
		if !noResultNote[tools[i].Name] {
			tools[i].Description += resultNote
		}
	}
	step := map[string]any{"type": "object", "properties": map[string]any{
		"tool": map[string]any{"type": "string", "enum": []string{
			"focus_window", "bring_to_front", "click_element", "set_value", "click", "move", "drag",
			"type_text", "press_key", "hotkey", "scroll", "open_application", "open_url",
		}},
		"element": element, "value": str,
		"x": number, "y": number, "to_x": number, "to_y": number, "button": button,
		"text": str, "key": str, "keys": keys, "modifiers": keys,
		"window_id": positiveInt, "pid": positiveInt, "title": str, "app": str,
		"direction": direction, "steps": steps, "application": application, "path": str, "url": str,
	}, "required": []string{"tool"}, "additionalProperties": false}
	return append(tools, tool{Name: "run_actions", Description: "Sends one or more inputs you can already plan, for example open an application, type a command and press Return: runs the steps in order in one call. Each step names a computer tool and its arguments. It waits for a launch to finish before the next step and stops early when another input changes the active window, because later steps were planned for the window you saw." + resultNote,
		InputSchema: schema(map[string]any{"actions": map[string]any{"type": "array", "minItems": 1, "maxItems": maxBatchActions, "items": step}}, "actions")})
}

// resultNote documents every input result. The text item comes first and
// any fallback screenshot second; returning the result or calling ui.emit()
// delivers image items directly in QuickJS.
const resultNote = " Returns JSON text with the window title and the focused control with the end of its text, then the window state as numbered elements; open_application also reports window_opened. A screenshot follows only when the window cannot be read as text; return the result, call ui.emit(result), or use observe({screenshot: true}) / screenshot() to view images."

type linuxWindowBounds struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type linuxWindowInfo struct {
	WindowID   int64              `json:"window_id"`
	PID        int                `json:"pid"`
	Title      string             `json:"title"`
	AppName    string             `json:"app_name"`
	IsOnScreen bool               `json:"is_on_screen"`
	Active     bool               `json:"active"`
	ZIndex     int                `json:"z_index"`
	Bounds     *linuxWindowBounds `json:"bounds,omitempty"`
}

var linuxNameCleaner = strings.NewReplacer(" ", "", "-", "", "_", "")

func normalizeLinuxAppName(value string) string {
	s := strings.ToLower(strings.TrimSpace(value))
	for _, suffix := range []string{".desktop", ".app", ".exe"} {
		s = strings.TrimSuffix(s, suffix)
	}
	return linuxNameCleaner.Replace(s)
}

func matchesLinuxAppName(appName, filter string) bool {
	want := strings.ToLower(strings.TrimSpace(filter))
	if want == "" {
		return true
	}
	got := strings.ToLower(strings.TrimSpace(appName))
	if got == "" {
		return false
	}
	if got == want || strings.Contains(got, want) {
		return true
	}
	wantNorm := normalizeLinuxAppName(want)
	return len(wantNorm) >= 2 && strings.Contains(normalizeLinuxAppName(got), wantNorm)
}

func queryLinuxWindows(lease *localLinuxLease) ([]linuxWindowInfo, error) {
	raw, err := lease.Action("list-windows")
	if err != nil {
		return nil, err
	}
	windows := make([]linuxWindowInfo, 0)
	if len(bytes.TrimSpace(raw)) == 0 {
		return windows, nil
	}
	if err := json.Unmarshal(raw, &windows); err != nil {
		return nil, fmt.Errorf("invalid Linux window list: %w", err)
	}
	return windows, nil
}

func filterLinuxWindows(windows []linuxWindowInfo, pid int, app string) []linuxWindowInfo {
	filtered := make([]linuxWindowInfo, 0, len(windows))
	for _, w := range windows {
		if pid > 0 && w.PID != pid {
			continue
		}
		if app != "" && !matchesLinuxAppName(w.AppName, app) {
			continue
		}
		filtered = append(filtered, w)
	}
	return filtered
}

func formatLinuxWindowList(windows []linuxWindowInfo) string {
	if len(windows) == 0 {
		return "Listed 0 windows."
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Listed %d window(s):\n", len(windows))
	for _, w := range windows {
		fmt.Fprintf(&b, "- window_id=%d pid=%d app=%q title=%q", w.WindowID, w.PID, w.AppName, w.Title)
		if w.Active {
			b.WriteString(" [active]")
		}
		if !w.IsOnScreen {
			b.WriteString(" [hidden]")
		}
		b.WriteByte('\n')
	}
	return strings.TrimSuffix(b.String(), "\n")
}

func resolveLinuxFocusTarget(lease *localLinuxLease, action desktopAction) (int64, error) {
	if action.targetWindowID > 0 {
		return action.targetWindowID, nil
	}
	windows, err := queryLinuxWindows(lease)
	if err != nil {
		return 0, err
	}
	candidates := filterLinuxWindows(windows, action.targetPID, action.targetApp)
	if action.targetTitle != "" {
		want := strings.TrimSpace(action.targetTitle)
		wantLower := strings.ToLower(want)
		var exact, foldExact, substr []linuxWindowInfo
		for _, w := range candidates {
			t := strings.TrimSpace(w.Title)
			switch {
			case t == want:
				exact = append(exact, w)
			case strings.EqualFold(t, want):
				foldExact = append(foldExact, w)
			case strings.Contains(strings.ToLower(t), wantLower):
				substr = append(substr, w)
			}
		}
		switch {
		case len(exact) > 0:
			candidates = exact
		case len(foldExact) > 0:
			candidates = foldExact
		default:
			candidates = substr
		}
	}
	if len(candidates) == 0 {
		return 0, fmt.Errorf("no matching X11 window found: %w", errNotSent)
	}
	best := candidates[0]
	for _, w := range candidates[1:] {
		if w.IsOnScreen != best.IsOnScreen {
			if w.IsOnScreen {
				best = w
			}
			continue
		}
		if w.ZIndex > best.ZIndex || (w.ZIndex == best.ZIndex && w.WindowID > best.WindowID) {
			best = w
		}
	}
	return best.WindowID, nil
}

// linuxComputerCall serves the computer tools on the signed-in user's X11
// desktop through the native driver.
func (op *operation) linuxComputerCall(ctx context.Context, name string, args json.RawMessage) (out json.RawMessage, callErr error) {
	started := time.Now()
	defer func() {
		slog.Info("linux.call.timing", "tool", name, "total_ms", time.Since(started).Milliseconds(), "failed", callErr != nil)
	}()
	if name == "report_blocker" {
		return op.reportBlocker(args)
	}
	if name == "launch_app" {
		lease, err := op.beginDesktop(ctx, true)
		if err != nil {
			return nil, err
		}
		result, err := op.launchLinuxAgentBrowser(lease.ToolContext(), args)
		confirmed := !errors.Is(err, errOutcomeUnknown)
		lease.Finish(confirmed)
		if !confirmed {
			op.markUnknown()
		}
		return result, err
	}
	if name == "run_actions" {
		return op.runActions(ctx, args)
	}
	action, err := parseDesktopAction(name, args)
	if err != nil {
		return nil, err
	}
	if action.command == "open" {
		if err := op.refuseOtherBrowserOnChromeSite(action.values); err != nil {
			return nil, err
		}
	}
	lease, err := op.beginDesktop(ctx, name != "screenshot" && name != "get_window_state" && name != "list_windows")
	if err != nil {
		return nil, err
	}
	if name == "list_windows" {
		_ = op.linuxSettler.wait(lease.ToolContext(), sleepContext)
		windows, listErr := queryLinuxWindows(lease)
		lease.Finish(true)
		if listErr != nil {
			return nil, listErr
		}
		filtered := filterLinuxWindows(windows, action.targetPID, action.targetApp)
		result, _ := json.Marshal(map[string]any{
			"content":           []any{map[string]string{"type": "text", "text": formatLinuxWindowList(filtered)}},
			"structuredContent": map[string]any{"windows": filtered},
		})
		return result, nil
	}
	if name == "screenshot" {
		_ = op.linuxSettler.wait(lease.ToolContext(), sleepContext)
		// The screenshot shows the Agent the window that is active now.
		if window, err := lease.Action("active-window"); err == nil {
			op.linuxWindow = window
		}
		output, err := lease.Action("screenshot")
		lease.Finish(true)
		if err != nil {
			return nil, err
		}
		result, _ := json.Marshal(map[string]any{"content": []any{screenImage(output)}})
		return result, nil
	}
	shot := func() ([]byte, error) { return lease.Action("screenshot") }
	if name == "get_window_state" {
		_ = op.linuxSettler.wait(lease.ToolContext(), sleepContext)
		if action.skipTree {
			if action.targetWindowID > 0 {
				gotPID, pidErr := activeWindowPID(lease, []byte(strconv.FormatInt(action.targetWindowID, 10)))
				if pidErr != nil || gotPID <= 0 {
					lease.Finish(true)
					return nil, fmt.Errorf("COMPUTER_WINDOW_NOT_FOUND: window_id %d does not exist", action.targetWindowID)
				}
				if action.targetPID > 0 && gotPID != action.targetPID {
					lease.Finish(true)
					return nil, fmt.Errorf("COMPUTER_WINDOW_MISMATCH: window_id %d belongs to pid %d, not %d", action.targetWindowID, gotPID, action.targetPID)
				}
			} else if action.targetPID > 0 {
				windows, listErr := queryLinuxWindows(lease)
				if listErr != nil {
					lease.Finish(true)
					return nil, listErr
				}
				if len(filterLinuxWindows(windows, action.targetPID, "")) == 0 {
					lease.Finish(true)
					return nil, fmt.Errorf("COMPUTER_WINDOW_NOT_FOUND: no window found for pid %d", action.targetPID)
				}
			}
			output, err := shot()
			lease.Finish(true)
			if err != nil {
				return nil, err
			}
			result, _ := json.Marshal(map[string]any{"content": []any{screenImage(output)}})
			return result, nil
		}
		state, readErr := readWindowStateFor(lease, action.targetPID, action.targetWindowID)
		if readErr != nil {
			lease.Finish(true)
			return nil, readErr
		}
		if state != nil && (action.targetPID > 0 || action.targetWindowID > 0) && state.InlineActive == nil {
			// Targeted background reads must fail closed and not overwrite
			// op.linuxWindow unless active-window confirms the read window is active.
			if activeNow, activeErr := lease.Action("active-window"); activeErr != nil || activeWindowEmpty(activeNow) || !bytes.Equal(bytes.TrimSpace(activeNow), bytes.TrimSpace(state.windowID)) {
				isActive := false
				state.InlineActive = &isActive
			}
		}
		var screen []byte
		if action.includeScreen || state.needsScreenshot() {
			// A failed read sends no input, so it never blocks the desktop.
			if screen, err = shot(); err != nil {
				lease.Finish(true)
				return nil, err
			}
		}
		return op.finishDesktopWithScreen(lease, nil, screen, action.includeScreen, map[string]any{}, state)
	}
	op.mu.Lock()
	paced := op.linuxAgentBrowser
	op.mu.Unlock()
	if paced {
		if _, err := op.paceAgentChrome(ctx, 1); err != nil {
			lease.Finish(true)
			return nil, err
		}
		defer op.finishAgentChromeInput()
	}
	var window launchMark
	if action.opens() {
		if window, err = markLaunch(lease, action); err != nil {
			lease.Finish(true)
			return nil, err
		}
	}
	if !action.opens() && !action.focuses() {
		if err := op.checkWindow(lease, action); err != nil {
			if errors.Is(err, errNoActiveWindow) {
				return op.finishDesktop(lease, err, nil, map[string]any{}, nil)
			}
			return op.finishDesktop(lease, err, nil, map[string]any{}, readWindowState(lease))
		}
	}
	var output []byte
	var state *windowState
	report := map[string]any{}
	if _, err = op.perform(lease, action, report); err == nil {
		if !action.opens() {
			op.linuxSettler.deferSettle(inputPause)
		}
		output, state = observe(lease, &op.linuxSettler, shot, action.opens(), window, report)
		if action.opens() && report["window_opened"] == false {
			err = launchFailure(lease, action, report)
		}
	} else if !errors.Is(err, errOutcomeUnknown) {
		state = readWindowState(lease)
	}
	report["completed"] = err == nil
	return op.finishDesktop(lease, err, output, report, state)
}

// perform sends one action. An element action first resolves its number to
// the control observed under it and fails on a stale number. For focus-window,
// it also returns the X11 window ID that was activated.
func (op *operation) perform(lease *localLinuxLease, action desktopAction, report map[string]any) ([]byte, error) {
	if action.command == "focus-window" {
		windowID, err := resolveLinuxFocusTarget(lease, action)
		if err != nil {
			return nil, err
		}
		widStr := strconv.FormatInt(windowID, 10)
		args := []string{widStr}
		if action.targetWindowID > 0 && action.targetPID > 0 {
			args = append(args, strconv.Itoa(action.targetPID))
		}
		if _, err := lease.Action("focus-window", args...); err != nil {
			return nil, err
		}
		return []byte(widStr), nil
	}
	if action.element == 0 {
		out, err := lease.Action(action.command, action.values...)
		if err != nil {
			return nil, err
		}
		if action.command == "key" && bytes.Equal(bytes.TrimSpace(out), []byte("dialog_open")) {
			return nil, errors.New("key input was sent, but the file dialog remained open; observe the dialog before continuing")
		}
		return nil, nil
	}
	request, err := op.elements.elementRequest(action.element, action.value)
	if err != nil {
		return nil, err
	}
	output, err := lease.Action("semantic-ui", request)
	if err != nil {
		return nil, err
	}
	return nil, elementReceipt(action.element, output, report)
}

// runActions performs a planned sequence in one call and observes once, so a
// sequence costs one model turn. Like browser-use's multi_act, it stops when
// the active window changes unexpectedly: later steps were planned for the
// window the Agent last saw.
func (op *operation) runActions(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
	var params struct {
		Actions []struct {
			Tool   string `json:"tool"`
			Type   string `json:"type"`
			Action string `json:"action"`
		} `json:"actions"`
	}
	var raw struct {
		Actions []json.RawMessage `json:"actions"`
	}
	if json.Unmarshal(args, &params) != nil || json.Unmarshal(args, &raw) != nil || len(raw.Actions) == 0 || len(raw.Actions) > maxBatchActions {
		return nil, fmt.Errorf("actions must list 1 to %d steps", maxBatchActions)
	}
	actions := make([]desktopAction, len(raw.Actions))
	for i, item := range raw.Actions {
		var fields map[string]json.RawMessage
		if json.Unmarshal(item, &fields) != nil {
			return nil, fmt.Errorf("step %d is not an object", i+1)
		}
		stepTool := strings.TrimSpace(params.Actions[i].Tool)
		if stepTool == "" {
			if alt := strings.TrimSpace(params.Actions[i].Type); alt != "" {
				stepTool = alt
			} else if alt := strings.TrimSpace(params.Actions[i].Action); alt != "" {
				stepTool = alt
			}
		}
		delete(fields, "tool")
		delete(fields, "type")
		delete(fields, "action")
		stripped, _ := json.Marshal(fields)
		action, err := parseDesktopAction(stepTool, stripped)
		if err != nil {
			if errors.Is(err, errUnsupportedDesktopTool) {
				return nil, fmt.Errorf("step %d: tool must be one of focus_window, bring_to_front, click_element, set_value, click, move, drag, type_text, press_key, hotkey, scroll, open_application or open_url", i+1)
			}
			return nil, fmt.Errorf("step %d: %w", i+1, err)
		}
		if action.name == "screenshot" || action.name == "get_window_state" || action.name == "list_windows" {
			return nil, fmt.Errorf("step %d: tool must be one of focus_window, bring_to_front, click_element, set_value, click, move, drag, type_text, press_key, hotkey, scroll, open_application or open_url", i+1)
		}
		if action.command == "open" {
			if err := op.refuseOtherBrowserOnChromeSite(action.values); err != nil {
				return nil, err
			}
		}
		actions[i] = action
	}
	op.mu.Lock()
	paced := op.linuxAgentBrowser
	op.mu.Unlock()
	if paced {
		if _, err := op.paceAgentChrome(ctx, len(actions)); err != nil {
			return nil, err
		}
		defer op.finishAgentChromeInput()
	}
	lease, err := op.beginDesktop(ctx, true)
	if err != nil {
		return nil, err
	}
	shot := func() ([]byte, error) { return lease.Action("screenshot") }
	if !actions[0].opens() && !actions[0].focuses() {
		if err := op.checkWindow(lease, actions[0]); err != nil {
			if errors.Is(err, errNoActiveWindow) {
				return op.finishDesktop(lease, err, nil, map[string]any{}, nil)
			}
			return op.finishDesktop(lease, err, nil, map[string]any{}, readWindowState(lease))
		}
	}
	window, _ := lease.Action("active-window")
	var mark launchMark
	done, stopped := 0, ""
	stoppedNoActiveWindow := false
	batchNotes := map[string]any{}
	for i, action := range actions {
		if action.opens() {
			var markErr error
			if mark, markErr = markLaunch(lease, action); markErr != nil {
				// Without the window before it, the launch cannot be
				// checked, so it is not sent.
				stopped = fmt.Sprintf("reading the active window before step %d failed (%v); observe before continuing", done+1, markErr)
				break
			}
		}
		var focusedWindow []byte
		stepNotes := map[string]any{}
		if focusedWindow, err = op.perform(lease, action, stepNotes); err != nil {
			break
		}
		if v, ok := stepNotes["readback_verified"]; ok && v == false {
			batchNotes["readback_verified"] = false
		}
		if n, ok := stepNotes["note"].(string); ok && n != "" {
			batchNotes["note"] = n
		}
		done++
		if i == len(actions)-1 {
			break
		}
		// A launched window or an opened URL must appear before the next step
		// can reach it; other input needs a short pause for the application to
		// process it. Overview toggle keys (Super/Escape) need a slightly longer
		// settle so GNOME Shell processes the async XTest event before we check
		// OverviewActive / _NET_ACTIVE_WINDOW.
		var waitErr error
		opened := true
		if action.opens() {
			opened, waitErr = awaitWindow(lease, mark)
		} else {
			pause := batchPause
			if action.isOverviewEscapeKey() && overviewSettle > pause {
				pause = overviewSettle
			}
			waitErr = linuxSleep(lease.ToolContext(), pause)
		}
		if waitErr != nil {
			// Observation sends no input; the next step is simply not sent.
			stopped = fmt.Sprintf("waiting after step %d failed (%v); observe before continuing", done, waitErr)
			break
		}
		if !opened && action.opens() {
			if launchErr := launchFailure(lease, action, nil); launchErr != nil {
				done--
				err = launchErr
				break
			}
		}
		current, activeErr := lease.Action("active-window")
		if activeErr != nil {
			stopped = fmt.Sprintf("reading the active window after step %d failed (%v); observe before continuing", done, activeErr)
			break
		}
		if !opened {
			stopped = "the application from step " + strconv.Itoa(done) + " did not become the active window; observe before continuing"
			break
		}
		if activeWindowEmpty(current) && actions[i+1].requiresActiveWindow() {
			stopped = noActiveWindowStopped
			stoppedNoActiveWindow = true
			break
		}
		if action.isOverviewToggleKey() && actions[i+1].requiresActiveWindow() {
			stopped = fmt.Sprintf("NO_ACTIVE_WINDOW: bare %s toggles the desktop overview/launcher after step %d; observe before sending further keyboard input", action.values[0], done)
			stoppedNoActiveWindow = true
			break
		}
		if action.command == "focus-window" && len(focusedWindow) > 0 && !bytes.Equal(bytes.TrimSpace(current), bytes.TrimSpace(focusedWindow)) {
			stopped = fmt.Sprintf("WINDOW_CHANGED: focus moved from window_id %s to %s after step %d; observe before continuing", strings.TrimSpace(string(focusedWindow)), strings.TrimSpace(string(current)), done)
			break
		}
		if action.command != "open" && action.command != "run" && action.command != "focus-window" && !bytes.Equal(current, window) {
			stopped = "the active window changed after step " + strconv.Itoa(done) + "; observe it before continuing"
			break
		}
		next := actions[i+1]
		if !next.opens() && !next.focuses() {
			if next.targetWindowID > 0 && string(bytes.TrimSpace(current)) != strconv.FormatInt(next.targetWindowID, 10) {
				stopped = fmt.Sprintf("WINDOW_CHANGED: step %d targeted window_id %d, but window %s is active; observe before continuing", done+1, next.targetWindowID, strings.TrimSpace(string(current)))
				break
			}
			if next.targetPID > 0 {
				gotPID, pidErr := activeWindowPID(lease, current)
				if pidErr != nil || gotPID != next.targetPID {
					stopped = fmt.Sprintf("WINDOW_CHANGED: step %d targeted pid %d, but active window belongs to pid %d; observe before continuing", done+1, next.targetPID, gotPID)
					break
				}
			}
		}
		window = current
	}
	var output []byte
	var state *windowState
	report := map[string]any{"completed_steps": done, "total_steps": len(actions)}
	for k, v := range batchNotes {
		report[k] = v
	}
	if stoppedNoActiveWindow {
		// Capture the desktop directly without reading a hidden or stale
		// window state, and preserve op.linuxWindow so returning to the
		// previously observed window does not trigger WINDOW_CHANGED.
		if frame, shotErr := shot(); shotErr == nil {
			output = frame
		} else {
			report["observation"] = "the input was sent, but the screen could not be observed: " + shotErr.Error()
		}
	} else if done > 0 && !errors.Is(err, errOutcomeUnknown) {
		launched := err == nil && done == len(actions) && actions[done-1].opens()
		if !launched {
			op.linuxSettler.deferSettle(inputPause)
		}
		output, state = observe(lease, &op.linuxSettler, shot, launched, mark, report)
		if launched && report["window_opened"] == false {
			if launchErr := launchFailure(lease, actions[done-1], report); launchErr != nil {
				done--
				report["completed_steps"] = done
				err = launchErr
			}
		}
	} else if !errors.Is(err, errOutcomeUnknown) {
		state = readWindowState(lease)
	}
	if stopped != "" {
		report["stopped"] = stopped
	}
	if err != nil && done > 0 {
		err = fmt.Errorf("step %d failed after %d completed steps: %w", done+1, done, err)
	}
	return op.finishDesktop(lease, err, output, report, state)
}

// errWindowChanged refuses input planned for the window the Agent last saw
// after another window became active, such as one the user clicked.
var errWindowChanged = errors.New("WINDOW_CHANGED: another window became active since your last observation, so no input was sent; the active window is shown below, so act on it or bring back the window you meant")

// errNoActiveWindow refuses raw keyboard or text input when no X11 window is
// active or GNOME's Activities Overview is open, so xdotool cannot send keys
// into GNOME Shell's search box instead of an application window.
var errNoActiveWindow = fmt.Errorf("NO_ACTIVE_WINDOW: no X11 window is active (the desktop may be in the GNOME Activities overview or unfocused); click a target window or press Escape and observe again: %w", errNotSent)

// noActiveWindowStopped reports a mid-batch stop in run_actions after earlier
// steps already ran, avoiding errNotSent / outcome="not_dispatched" for a
// partially executed batch.
const noActiveWindowStopped = "NO_ACTIVE_WINDOW: no X11 window is active (the desktop may be in the GNOME Activities overview or unfocused), so no further input was sent; click a target window or press Escape and observe again"

// activeWindowEmpty reports whether an X11 active-window reply has no window
// id (empty output or X11 None "0").
func activeWindowEmpty(window []byte) bool {
	trimmed := bytes.TrimSpace(window)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("0"))
}

// isOverviewToggleKeyName reports whether key is a bare Super/Meta/Win key name
// that toggles the desktop overview or launcher. Escape is excluded because
// focused applications such as editors and dialogs use it internally.
func isOverviewToggleKeyName(key string) bool {
	switch strings.ToLower(key) {
	case "super", "super_l", "super_r", "win", "meta":
		return true
	default:
		return false
	}
}

// allowKeyWithoutActiveWindow reports whether key is a bare overview-dismiss
// or overview-toggle key safe to send when no X11 window is active. Chords
// (such as Super+l or ctrl+a) and ordinary keys (such as Return) are refused
// because GNOME Shell routes them to the Activities Overview search box or
// launches search results.
func allowKeyWithoutActiveWindow(key string) bool {
	switch strings.ToLower(key) {
	case "escape", "esc":
		return true
	default:
		return isOverviewToggleKeyName(key)
	}
}

// isOverviewToggleKey reports whether an action is a bare Super/Meta/Win
// press_key that toggles the desktop overview or launcher.
func (a desktopAction) isOverviewToggleKey() bool {
	return a.command == "key" && len(a.values) == 1 && isOverviewToggleKeyName(a.values[0])
}

// isOverviewEscapeKey reports whether an action is a bare Escape or Super
// press_key intended to dismiss or toggle GNOME's Activities Overview.
func (a desktopAction) isOverviewEscapeKey() bool {
	return a.command == "key" && len(a.values) == 1 && allowKeyWithoutActiveWindow(a.values[0])
}

// requiresActiveWindow reports whether an action sends raw keyboard or text
// input that must target a focused X11 application window.
func (a desktopAction) requiresActiveWindow() bool {
	switch a.command {
	case "type":
		return true
	case "key":
		return !a.isOverviewEscapeKey()
	default:
		return false
	}
}

// checkWindow refuses raw keyboard/text input when no X11 window is active,
// allows bare overview-dismiss/toggle keys when no window is active so an
// Agent can exit Overview even after observing a previous window, and refuses
// other input when the active window is not the one in the Agent's last
// observation. Before any observation non-keyboard actions need no comparison,
// and an action that opens a window needs no check.
func activeWindowPID(lease *localLinuxLease, window []byte) (int, error) {
	trimmed := strings.TrimSpace(string(window))
	if trimmed == "" || trimmed == "0" {
		return 0, nil
	}
	raw, err := lease.Action("window-pid", trimmed)
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0, nil //nolint:nilerr // unparseable window PID means no owner process could be resolved
	}
	return pid, nil
}

func (op *operation) checkWindow(lease *localLinuxLease, action desktopAction) error {
	if !action.requiresActiveWindow() && op.linuxWindow == nil && action.targetWindowID == 0 && action.targetPID == 0 {
		return nil
	}
	current, err := lease.Action("active-window")
	if err != nil {
		return err
	}
	if action.requiresActiveWindow() && activeWindowEmpty(current) {
		return errNoActiveWindow
	}
	if action.isOverviewEscapeKey() && activeWindowEmpty(current) && action.targetWindowID == 0 && action.targetPID == 0 {
		return nil
	}
	if (action.targetWindowID > 0 || action.targetPID > 0) && activeWindowEmpty(current) {
		return errWindowChanged
	}
	if action.targetWindowID > 0 && string(bytes.TrimSpace(current)) != strconv.FormatInt(action.targetWindowID, 10) {
		return errWindowChanged
	}
	if action.targetPID > 0 {
		gotPID, pidErr := activeWindowPID(lease, current)
		if pidErr != nil || gotPID != action.targetPID {
			return errWindowChanged
		}
	}
	if op.linuxWindow != nil && !bytes.Equal(current, op.linuxWindow) {
		return errWindowChanged
	}
	return nil
}

// actionSettler tracks a deferred settle deadline from the last completed
// Linux desktop action so observations wait only for the remaining delta.
type actionSettler struct {
	deadline time.Time
}

func (s *actionSettler) deferSettle(duration time.Duration) {
	if duration <= 0 {
		s.deadline = time.Time{}
		return
	}
	target := time.Now().Add(duration)
	if target.After(s.deadline) {
		s.deadline = target
	}
}

func (s *actionSettler) wait(ctx context.Context, sleep func(context.Context, time.Duration) error) error {
	if s == nil || s.deadline.IsZero() {
		return nil
	}
	remaining := time.Until(s.deadline)
	s.deadline = time.Time{}
	if remaining <= 0 {
		return nil
	}
	return sleep(ctx, remaining)
}

// observe reads the window after input that was sent. An application
// launch first waits for its window, given the active window before it. The
// window is read as text, and the screen is captured only when text cannot
// describe it. A failed capture is a note: the input happened, and a read
// never makes the outcome unknown.
func observe(lease *localLinuxLease, settler *actionSettler, shot func() ([]byte, error), launched bool, window launchMark, report map[string]any) ([]byte, *windowState) {
	var frame []byte
	var err error
	if launched {
		var opened bool
		opened, err = awaitWindow(lease, window)
		report["window_opened"] = opened
	} else if settler != nil {
		err = settler.wait(lease.ToolContext(), sleepContext)
	} else {
		err = sleepContext(lease.ToolContext(), inputPause)
	}
	state := readWindowState(lease)
	if launched && err == nil {
		state, err = awaitReadable(lease, state)
	}
	if err == nil && state != nil && state.Loading {
		state, err = awaitPageLoad(lease, state)
		if state != nil && state.Loading {
			report["loading"] = true
		}
	}
	if err == nil && state.needsScreenshot() {
		frame, err = shot()
	}
	if err != nil {
		report["observation"] = "the input was sent, but the screen could not be observed: " + err.Error()
		return nil, state
	}
	return frame, state
}

var (
	batchPause     = 100 * time.Millisecond
	overviewSettle = 250 * time.Millisecond
	// linuxSleep pauses between run_actions steps; a test seam.
	linuxSleep = sleepContext
)

func (op *operation) finishDesktop(lease *localLinuxLease, err error, screen []byte, report map[string]any, state *windowState) (json.RawMessage, error) {
	return op.finishDesktopWithScreen(lease, err, screen, false, report, state)
}

func (op *operation) finishDesktopWithScreen(lease *localLinuxLease, err error, screen []byte, forceScreen bool, report map[string]any, state *windowState) (json.RawMessage, error) {
	// An input with an unknown outcome stays pending in the action journal,
	// which blocks later input until cleanup confirms it.
	confirmed := !errors.Is(err, errOutcomeUnknown)
	if state != nil && (state.InlineActive == nil || *state.InlineActive) && (!activeWindowEmpty(state.windowID) || activeWindowEmpty(op.linuxWindow)) {
		op.linuxWindow = state.windowID
	}
	lease.Finish(confirmed)
	if !confirmed {
		op.markUnknown()
	}
	if err != nil && state == nil {
		return nil, err
	}
	if err != nil {
		// A refused or unverified input still shows the window, so the Agent
		// corrects it without another read.
		result, _ := json.Marshal(map[string]any{"isError": true, "content": []any{
			map[string]string{"type": "text", "text": err.Error()},
			map[string]string{"type": "text", "text": op.elements.describe(state)},
		}})
		return result, nil //nolint:nilerr // the failure is reported as a tool error result with the window
	}
	// Every input returns its effect, so the Agent needs no extra turn to
	// look. Like OpenAI's computer use, the window is text by default; the
	// image is kept only where text cannot describe the window.
	if state != nil {
		report["window"] = state.Window
		if wid, parseErr := strconv.ParseInt(strings.TrimSpace(string(state.windowID)), 10, 64); parseErr == nil && wid > 0 {
			report["window_id"] = wid
		}
		if state.PID > 0 {
			report["pid"] = state.PID
		}
		if len(state.Focused) > 0 && string(state.Focused) != "null" {
			report["focused"] = state.Focused
		}
	}
	text, _ := json.Marshal(report)
	content := []any{map[string]string{"type": "text", "text": string(text)}}
	if state != nil {
		content = append(content, map[string]string{"type": "text", "text": op.elements.describe(state)})
	}
	if (forceScreen || state.needsScreenshot()) && screen != nil {
		content = append(content, screenImage(screen))
	}
	reply := map[string]any{"content": content}
	if state != nil && len(state.Elements) == 0 {
		meta := map[string]any{"window_tree_empty": true}
		if state.AccessibilityOff {
			meta["degraded_reason"] = "accessibility_off"
		}
		reply["_meta"] = meta
	}
	result, _ := json.Marshal(reply)
	return result, nil
}

func screenImage(png []byte) map[string]string {
	return map[string]string{"type": "image", "data": base64.StdEncoding.EncodeToString(png), "mimeType": "image/png"}
}

// desktopAction is one computer tool call translated to a desktop command.
type desktopAction struct {
	name, command string
	values        []string
	// element and value select an element action by its observed number.
	element        int
	value          *string
	targetPID      int
	targetWindowID int64
	targetTitle    string
	targetApp      string
	includeScreen  bool
	skipTree       bool
}

func joinLinuxChord(parts []string) (string, error) {
	cleaned := make([]string, 0, len(parts))
	for _, raw := range parts {
		if raw == " " {
			cleaned = append(cleaned, "space")
			continue
		}
		part := strings.TrimSpace(raw)
		if part == "" {
			return "", errors.New("hotkey keys must be non-empty")
		}
		cleaned = append(cleaned, part)
	}
	if len(cleaned) == 0 {
		return "", errors.New("hotkey requires at least one key")
	}
	return strings.Join(cleaned, "+"), nil
}

func parseDesktopAction(name string, args json.RawMessage) (desktopAction, error) {
	var params struct {
		X                        *int     `json:"x"`
		Y                        *int     `json:"y"`
		ToX                      *int     `json:"to_x"`
		ToY                      *int     `json:"to_y"`
		Button                   string   `json:"button"`
		Text                     string   `json:"text"`
		Key                      string   `json:"key"`
		Keys                     []string `json:"keys"`
		Modifiers                []string `json:"modifiers"`
		Direction                string   `json:"direction"`
		Steps                    int      `json:"steps"`
		Application              string   `json:"application"`
		Path                     string   `json:"path"`
		URL                      string   `json:"url"`
		Element                  int      `json:"element"`
		Value                    *string  `json:"value"`
		PID                      *int     `json:"pid"`
		WindowID                 *int64   `json:"window_id"`
		Title                    string   `json:"title"`
		App                      string   `json:"app"`
		AppName                  string   `json:"app_name"`
		IncludeScreenshot        bool     `json:"include_screenshot"`
		IncludeAccessibilityTree *bool    `json:"include_accessibility_tree"`
	}
	if len(bytes.TrimSpace(args)) > 0 && json.Unmarshal(args, &params) != nil {
		return desktopAction{}, errors.New("invalid desktop arguments")
	}
	if params.PID != nil && *params.PID < 1 {
		return desktopAction{}, errors.New("pid must be a positive integer")
	}
	if params.WindowID != nil && *params.WindowID < 1 {
		return desktopAction{}, errors.New("window_id must be a positive integer")
	}
	appFilter := strings.TrimSpace(params.App)
	if appFilter == "" {
		appFilter = strings.TrimSpace(params.AppName)
	}
	action := desktopAction{name: name, command: name}
	if params.PID != nil {
		action.targetPID = *params.PID
	}
	if params.WindowID != nil {
		action.targetWindowID = *params.WindowID
	}
	switch name {
	case "screenshot":
	case "list_windows":
		action.command = "list-windows"
		action.targetApp = appFilter
	case "get_window_state":
		action.includeScreen = params.IncludeScreenshot
		if params.IncludeAccessibilityTree != nil && !*params.IncludeAccessibilityTree {
			action.skipTree = true
		}
	case "focus_window", "bring_to_front":
		action.command = "focus-window"
		action.targetTitle = strings.TrimSpace(params.Title)
		action.targetApp = appFilter
		if action.targetWindowID == 0 && action.targetPID == 0 && action.targetTitle == "" && action.targetApp == "" {
			return desktopAction{}, errors.New("focus_window requires window_id, pid, title, or app")
		}
	case "click_element", "set_value":
		if params.Element < 1 {
			return desktopAction{}, errors.New("element must be a number from the window state")
		}
		if name == "click_element" && params.Button != "" && params.Button != "left" {
			return desktopAction{}, fmt.Errorf("click_element does not support button %q; use click with x and y coordinates", params.Button)
		}
		action.command, action.element = "semantic-ui", params.Element
		if name == "set_value" {
			if params.Value == nil {
				return desktopAction{}, errors.New("value is required")
			}
			action.value = params.Value
		}
	case "click", "move", "drag":
		if name == "click" && params.Element >= 1 {
			if params.Button != "" && params.Button != "left" {
				return desktopAction{}, fmt.Errorf("click with element does not support button %q; use click with x and y coordinates", params.Button)
			}
			if params.X != nil || params.Y != nil {
				return desktopAction{}, errors.New("click cannot combine element with x and y coordinates")
			}
			action.name, action.command, action.element = "click_element", "semantic-ui", params.Element
			break
		}
		if params.X == nil || params.Y == nil {
			return desktopAction{}, errors.New("x and y are required")
		}
		action.values = []string{strconv.Itoa(*params.X), strconv.Itoa(*params.Y)}
		if name == "drag" {
			if params.ToX == nil || params.ToY == nil {
				return desktopAction{}, errors.New("to_x and to_y are required")
			}
			action.values = append(action.values, strconv.Itoa(*params.ToX), strconv.Itoa(*params.ToY))
		}
		if name == "click" && params.Button != "" {
			action.values = append(action.values, params.Button)
		}
	case "type_text":
		action.command, action.values = "type", []string{params.Text}
	case "press_key":
		action.command = "key"
		if len(params.Modifiers) > 0 {
			parts := make([]string, 0, len(params.Modifiers)+1)
			parts = append(parts, params.Modifiers...)
			parts = append(parts, params.Key)
			chord, err := joinLinuxChord(parts)
			if err != nil {
				return desktopAction{}, err
			}
			action.values = []string{chord}
		} else {
			action.values = []string{params.Key}
		}
	case "hotkey":
		action.command = "key"
		if len(params.Keys) > 0 {
			chord, err := joinLinuxChord(params.Keys)
			if err != nil {
				return desktopAction{}, err
			}
			action.values = []string{chord}
		} else if strings.TrimSpace(params.Key) != "" {
			action.values = []string{strings.TrimSpace(params.Key)}
		} else {
			return desktopAction{}, errors.New("hotkey requires a non-empty keys list")
		}
	case "scroll":
		if params.Steps == 0 {
			params.Steps = 1
		}
		action.values = []string{params.Direction, strconv.Itoa(params.Steps)}
	case "open_application":
		action.command, action.values = "run", []string{params.Application}
		if params.Path != "" {
			action.values = append(action.values, params.Path)
		}
	case "open_url":
		action.command, action.values = "open", []string{params.URL}
	default:
		return desktopAction{}, errUnsupportedDesktopTool
	}
	return action, nil
}

var errUnsupportedDesktopTool = errors.New("unsupported desktop tool")

var (
	// inputPause is the deferred settle deadline after a Linux desktop action.
	inputPause = 100 * time.Millisecond
	// launchWait bounds the wait for a launched application's window or an
	// opened URL.
	launchWait = 8 * time.Second
	windowPoll = 100 * time.Millisecond
	// pageLoadWait bounds the wait for a busy page, and pagePoll spaces its
	// reads: each one reads the whole window.
	pageLoadWait = 8 * time.Second
	// launchTreeWait bounds the wait for a launched window's controls.
	launchTreeWait = 3 * time.Second
	pagePoll       = 300 * time.Millisecond
)

// errURLNotOpened reports an open_url the desktop did not act on. The handler
// ran, so the input is known, but no window or title changed.
var errURLNotOpened = errors.New("the URL did not open: no window or tab title changed within 8 s; observe before trying again")

// launchFailure inspects any post-launch error recorded by the driver when a
// launch did not produce a window or title change within launchWait.
func launchFailure(lease *localLinuxLease, action desktopAction, report map[string]any) error {
	raw, _ := lease.Action("launch-error", action.command)
	detail := string(bytes.TrimSpace(raw))
	if action.command == "open" {
		if report != nil {
			delete(report, "window_opened")
		}
		if detail != "" {
			return fmt.Errorf("%w: %s", errURLNotOpened, detail)
		}
		return errURLNotOpened
	}
	if detail != "" {
		if report != nil {
			delete(report, "window_opened")
		}
		return errors.New(detail)
	}
	return nil
}

// opens reports an action that should bring up a window or tab, so its
// result waits for one instead of a fixed pause.
func (a desktopAction) opens() bool { return a.command == "run" || a.command == "open" }

// focuses reports an action that explicitly activates a chosen X11 window.
func (a desktopAction) focuses() bool { return a.command == "focus-window" }

// awaitPageLoad rereads a window whose page is still loading until it
// settles or pageLoadWait passes, and returns the last reading.
func awaitPageLoad(lease *localLinuxLease, state *windowState) (*windowState, error) {
	deadline := time.Now().Add(pageLoadWait)
	for state != nil && state.Loading && time.Now().Before(deadline) {
		if err := sleepContext(lease.ToolContext(), pagePoll); err != nil {
			return state, err
		}
		state = readWindowState(lease)
	}
	return state, nil
}

// awaitReadable rereads a launched window that shows no controls yet: its
// X11 window appears before the application registers with AT-SPI. A window
// that never exposes controls costs launchTreeWait once.
func awaitReadable(lease *localLinuxLease, state *windowState) (*windowState, error) {
	deadline := time.Now().Add(launchTreeWait)
	for (state == nil || len(state.Elements) == 0) && time.Now().Before(deadline) {
		if err := sleepContext(lease.ToolContext(), pagePoll); err != nil {
			return state, err
		}
		state = readWindowState(lease)
	}
	return state, nil
}

// launchMark is the active window before a launch, and the name of the file
// it opens: Mousepad may show the file in a new tab of the same window, or
// only focus the tab that already shows it, so only the title names it. For
// a URL it is the window title: a browser that is already active opens the
// page in a new tab of the same window.
type launchMark struct {
	window []byte
	file   string
	title  []byte
}

func markLaunch(lease *localLinuxLease, action desktopAction) (launchMark, error) {
	var mark launchMark
	var err error
	if mark.window, err = lease.Action("active-window"); err != nil {
		return mark, err
	}
	if action.command == "open" {
		mark.title, err = lease.Action("window-title")
		return mark, err
	}
	if len(action.values) > 1 {
		mark.file = filepath.Base(action.values[1])
	}
	return mark, nil
}

// opened reports whether another window is active, or the same window now
// names the launched file or shows another title.
func (mark launchMark) opened(lease *localLinuxLease) (bool, error) {
	current, err := lease.Action("active-window")
	if err != nil || !bytes.Equal(current, mark.window) || (mark.file == "" && mark.title == nil) {
		return err == nil && !bytes.Equal(current, mark.window), err
	}
	title, err := lease.Action("window-title")
	if err != nil {
		return false, err
	}
	if mark.title != nil {
		return !bytes.Equal(title, mark.title), nil
	}
	return bytes.Contains(title, []byte(mark.file)), nil
}

// awaitWindow waits until the launch opened its window, then lets the window
// draw. It polls the window id, which costs far less than comparing
// screenshots.
func awaitWindow(lease *localLinuxLease, before launchMark) (bool, error) {
	deadline := time.Now().Add(launchWait)
	for {
		opened, err := before.opened(lease)
		if err != nil {
			return false, err
		}
		if opened {
			return true, sleepContext(lease.ToolContext(), inputPause)
		}
		if time.Now().After(deadline) {
			return false, nil
		}
		if err := sleepContext(lease.ToolContext(), windowPoll); err != nil {
			return false, err
		}
	}
}
