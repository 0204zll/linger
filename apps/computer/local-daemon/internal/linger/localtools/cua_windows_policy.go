package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

// Windows input prefers background delivery and escalates to controlled
// foreground delivery only when a non-shared window refuses background input
// (for example an Electron/Chromium surface or a window occluded behind Linger)
// while respecting user takeover via checkFront. Whole-desktop scope and raw
// cursor moves remain disabled on Windows.

// windowsHiddenTools are the Cua tools the Agent does not get on Windows:
// move_cursor moves the user's pointer without targeting a window, and
// invoke_menu is macOS-only.
var windowsHiddenTools = map[string]bool{"move_cursor": true, "invoke_menu": true}

// windowsForegroundFields are the Cua arguments hidden from Windows schemas:
// whole-desktop scope remains disabled so every input targets one window.
var windowsForegroundFields = []string{"scope"}

// windowsChromiumPointerTools are the pointer inputs that Chromium/Electron
// windows on Windows require controlled foreground delivery for when not
// targeting a shared everyday browser.
var windowsChromiumPointerTools = map[string]bool{"double_click": true, "right_click": true}

// windowsRefusedResultCodes are the Cua refusal codes whose text is normalized
// for Windows and whose original code is preserved in driver_subcode.
var windowsRefusedResultCodes = map[string]bool{"background_unavailable": true, "background_occluded": true, "background_uipi_blocked": true, "window_minimized": true}

// windowsForegroundFallbackCodes are background refusal codes that can succeed
// after controlled bring_to_front + delivery_mode="foreground" on non-shared
// Windows apps. background_uipi_blocked is excluded because UIPI/admin walls
// cannot be crossed by foregrounding.
var windowsForegroundFallbackCodes = map[string]bool{"background_unavailable": true, "background_occluded": true}

// windowsInputRefusal refuses, before anything is sent, a Windows call that
// is hidden, targets whole-desktop scope, or requests an invalid delivery mode.
func windowsInputRefusal(name string, arguments map[string]any) error {
	if windowsHiddenTools[name] {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "%s is not available on Windows: %w", name, errNotSent)
	}
	if !inputTools[name] {
		return nil
	}
	for key := range arguments {
		if strings.EqualFold(key, "delivery_mode") && key != "delivery_mode" {
			return codedErrorf("COMPUTER_INPUT_NOT_SENT", "unsupported delivery_mode spelling %q on Windows; use lowercase delivery_mode: %w", key, errNotSent)
		}
	}
	if mode, ok := arguments["delivery_mode"]; ok && mode != "background" && mode != "foreground" {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "unsupported delivery_mode %v on Windows; use background or foreground (or omit delivery_mode to prefer background with automatic foreground fallback): %w", mode, errNotSent)
	}
	if scope, ok := arguments["scope"]; ok && scope != "window" {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "on Windows input goes to one window named by pid and window_id, never to a desktop point. Omit scope and target a window with pid and window_id from list_windows, or tell the user what you could not do: %w", errNotSent)
	}
	return nil
}

// windowsRestore restores the minimized window that a Windows read or input
// names, behind the window in front, so the Agent never needs the user to
// restore it. An input to a window it restored is not sent: the element
// positions of an earlier read were those of the minimized window.
func windowsRestore(name string, pid, window int64, restore func(pid, window int64) (bool, error)) error {
	if window <= 0 || !inputTools[name] && name != "get_window_state" {
		return nil
	}
	restored, err := restore(pid, window)
	if err != nil && inputTools[name] {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "%w; tell the user what you could not do: %w", err, errNotSent)
	}
	if err != nil {
		return err
	}
	if restored && inputTools[name] {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "window %d was minimized; the Computer restored it behind the window in front without taking the user's focus. Read it with get_window_state, then send the input again: %w", window, errNotSent)
	}
	return nil
}

// windowsRefusedResult normalizes a Cua background refusal for Windows while
// preserving the original driver subcode in structuredContent.driver_subcode
// and avoiding retry-loop guidance.
func windowsRefusedResult(name string, result json.RawMessage) json.RawMessage {
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil || !reply.IsError || !windowsRefusedResultCodes[reply.Structured.Code] {
		return result
	}
	origCode := reply.Structured.Code
	var text string
	switch origCode {
	case "window_minimized":
		text = "COMPUTER_INPUT_NOT_SENT: the window is minimized. Read it with get_window_state and its window_id from list_windows: the Computer restores it behind the window in front, without taking the user's focus. Then send the input with that window_id."
	case "background_uipi_blocked":
		text = "COMPUTER_INPUT_NOT_SENT: this window runs at a higher privilege level (UIPI/Administrator) and blocks automated input on Windows. Do not retry input on this window; tell the user what you could not do."
	default:
		text = fmt.Sprintf("COMPUTER_INPUT_NOT_SENT (%s): this window refused %s. Do not keep retrying the same action on this window; try a different control or route, or tell the user what you could not do.", origCode, name)
	}
	var fields map[string]any
	if json.Unmarshal(result, &fields) != nil {
		return result
	}
	fields["content"] = []any{map[string]any{"type": "text", "text": text}}
	sc, _ := fields["structuredContent"].(map[string]any)
	if sc == nil {
		sc = map[string]any{}
	}
	sc["outcome"] = "not_dispatched"
	sc["code"] = "COMPUTER_INPUT_NOT_SENT"
	sc["driver_subcode"] = origCode
	sc["error"] = map[string]string{"code": origCode, "message": text}
	fields["structuredContent"] = sc
	encoded, err := json.Marshal(fields)
	if err != nil {
		return result
	}
	return encoded
}

// windowsForegroundFallbackCode extracts the raw cua-driver error code if it
// is eligible for automatic controlled foreground escalation on Windows.
func windowsForegroundFallbackCode(result json.RawMessage) string {
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil || !reply.IsError {
		return ""
	}
	if windowsForegroundFallbackCodes[reply.Structured.Code] {
		return reply.Structured.Code
	}
	return ""
}

type cuaJournalReleaseKey struct{}

// windowsForegroundWindow returns the active foreground window's PID and HWND
// on Windows; overridable in tests.
var windowsForegroundWindow = func(ctx context.Context) (int, int64, error) {
	return windowsForegroundWindowOS()
}

func wrapWindowsForegroundReviewError(ctx context.Context, err error) error {
	code := uiruntime.ErrorCode(err)
	sentinels := []error{errNotSent}
	if ctx.Err() == nil && code == "" && extractUIErrorCode(err.Error()) == "" {
		sentinels = append(sentinels, errUIReviewDenied, uiruntime.ErrNoAutoContext)
	}
	return classifiedUIError{err: err, sentinels: sentinels}
}

// reviewWindowsForegroundUpgrade submits an upgraded foreground call to the
// Operation's permission reviewer before bringing a window forward, releasing
// the outer journal receipt while review and LocalEvidence run so screenshot
// capture never waits on its own journal slot. Fails closed when review
// authority was configured and has since ended.
func (c *cuaSession) reviewWindowsForegroundUpgrade(ctx context.Context, name string, arguments map[string]any) error {
	if c.op == nil || c.op.set == nil || !c.op.set.ToolReviewerConfigured() {
		return nil
	}
	reviewArgs := maps.Clone(arguments)
	delete(reviewArgs, "session")
	reviewArgs["delivery_mode"] = "foreground"
	encoded, err := json.Marshal(reviewArgs)
	if err != nil {
		return fmt.Errorf("encode Windows foreground review args: %w: %w", err, errNotSent)
	}
	runReview := func() error {
		// Clear batch/journal context keys so LocalEvidence captures a clean read.
		reviewCtx := context.WithValue(context.WithValue(ctx, cuaInternalInput{}, nil), cuaJournalReleaseKey{}, nil)
		if reviewErr := c.op.set.ReviewTool(reviewCtx, "computer", name, encoded); reviewErr != nil {
			return wrapWindowsForegroundReviewError(ctx, reviewErr)
		}
		return nil
	}
	if withReleased, ok := ctx.Value(cuaJournalReleaseKey{}).(func(func() error) error); ok && withReleased != nil {
		return withReleased(runReview)
	}
	return runReview()
}

// checkWindowsFront enforces user-takeover detection across both PID and HWND
// on Windows using one foreground observation: once the session holds a
// foreground lease, automatic activation is refused whenever the active window
// is neither the exact target window, the exact leased window, Linger itself,
// nor this Operation's managed browser.
func (c *cuaSession) checkWindowsFront(ctx context.Context, targetPID int, targetWID int64) error {
	frontPID, frontWID, err := windowsForegroundWindow(ctx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	leased, leasedWID := c.leased, c.leasedWindow
	c.mu.Unlock()
	if leased == 0 {
		return nil
	}
	if frontPID == targetPID && (targetWID <= 0 || frontWID == targetWID) {
		return nil
	}
	if frontPID == leased && (leasedWID <= 0 || frontWID == leasedWID) {
		return nil
	}
	if isLingerHostApp(ctx, frontPID) || c.isOwnedBrowserPID(ctx, frontPID) {
		return nil
	}
	return codedErrorf("COMPUTER_USER_TOOK_OVER", "the user brought window %d of pid %d to the front, so the Computer does not reclaim focus by itself: %w. Ask the user, or if continuing an approved task call ui.computer.bring_to_front({pid, window_id})", frontWID, frontPID, errNotSent)
}

// windowsEnsureForeground verifies user takeover via checkWindowsFront, brings
// the target window forward on Windows, verifies both PID and HWND are in
// front, and records the session foreground lease (PID + HWND).
func (c *cuaSession) windowsEnsureForeground(ctx context.Context, name string, arguments map[string]any, agentChrome bool) (int64, error) {
	pid, wid := c.targetWindow(arguments)
	if _, _, _, _, shared := c.sharedBrowserWindowMeta(float64(pid), float64(wid)); agentChrome || shared {
		return 0, codedErrorf("COMPUTER_INPUT_NOT_SENT", "foreground input is disabled on shared everyday browser windows on Windows: %w", errNotSent)
	}
	if pid <= 0 || wid <= 0 {
		return 0, codedErrorf("COMPUTER_TARGET_REQUIRED", "foreground %s on Windows requires pid and window_id: %w", name, errNotSent)
	}
	if err := c.checkWindowsFront(ctx, int(pid), wid); err != nil {
		return 0, err
	}
	started := time.Now()
	btfRes, err := c.client.request(ctx, "tools/call", map[string]any{
		"name": "bring_to_front",
		"arguments": map[string]any{
			"pid":       float64(pid),
			"window_id": float64(wid),
			"session":   c.label,
		},
	})
	focusMs := time.Since(started).Milliseconds()
	if err != nil {
		return focusMs, err
	}
	if failed(btfRes) {
		return focusMs, codedErrorf("COMPUTER_INPUT_NOT_SENT", "could not bring window %d of pid %d to the front on Windows: %w", wid, pid, errNotSent)
	}
	// Foreground input lands on whichever window holds focus when it arrives,
	// so both the target PID and HWND must be in front right before dispatch.
	frontPID, frontWID, err := windowsForegroundWindow(ctx)
	if err != nil {
		return focusMs, err
	}
	if frontPID != int(pid) || frontWID != wid {
		return focusMs, codedErrorf("COMPUTER_INPUT_NOT_SENT", "window %d of pid %d did not come to the front on Windows (foreground pid %d, window %d): %w", wid, pid, frontPID, frontWID, errNotSent)
	}
	c.mu.Lock()
	c.leased = int(pid)
	c.leasedWindow = wid
	c.mu.Unlock()
	return focusMs, nil
}

// sendWindowsInputDetailed dispatches a Windows CUA tool call: background by
// default, honoring explicit delivery_mode="background", with controlled
// foreground escalation (honoring permission review and COMPUTER_USER_TOOK_OVER)
// when a non-shared desktop window refuses background input or for explicit
// bring_to_front / foreground / Chromium double_click / right_click calls.
func (c *cuaSession) sendWindowsInputDetailed(ctx context.Context, name string, arguments map[string]any, agentChrome, respectUserFocus bool) (result json.RawMessage, activatedForeground bool, focusMs int64, err error) {
	if name == "bring_to_front" {
		pid, wid := c.targetWindow(arguments)
		if _, _, _, _, shared := c.sharedBrowserWindowMeta(float64(pid), float64(wid)); agentChrome || shared {
			return nil, false, 0, codedErrorf("COMPUTER_INPUT_NOT_SENT", "bring_to_front is disabled on shared everyday browser windows on Windows: %w", errNotSent)
		}
		if respectUserFocus && pid > 0 {
			if frontErr := c.checkWindowsFront(ctx, int(pid), wid); frontErr != nil {
				return nil, false, 0, frontErr
			}
		}
		started := time.Now()
		result, err = c.dispatchWindowsDriverCall(ctx, name, arguments)
		focusMs = time.Since(started).Milliseconds()
		if err == nil && !failed(result) && pid > 0 {
			c.mu.Lock()
			c.leased = int(pid)
			c.leasedWindow = wid
			c.mu.Unlock()
			activatedForeground = true
		}
		return result, activatedForeground, focusMs, err
	}
	explicitBackground := arguments["delivery_mode"] == "background"
	explicitForeground := arguments["delivery_mode"] == "foreground"
	wantForeground := inputTools[name] && (explicitForeground || (!explicitBackground && windowsChromiumPointerTools[name] && !agentChrome && c.chromiumTarget(arguments)))
	if wantForeground {
		if !explicitForeground {
			if reviewErr := c.reviewWindowsForegroundUpgrade(ctx, name, arguments); reviewErr != nil {
				return nil, false, focusMs, reviewErr
			}
		}
		fgMs, fgErr := c.windowsEnsureForeground(ctx, name, arguments, agentChrome)
		focusMs += fgMs
		if fgErr != nil {
			return nil, false, focusMs, fgErr
		}
		fgArgs := maps.Clone(arguments)
		fgArgs["delivery_mode"] = "foreground"
		result, err = c.dispatchWindowsDriverCall(ctx, name, fgArgs)
		return result, true, focusMs, err
	}
	result, err = c.dispatchWindowsDriverCall(ctx, name, arguments)
	if err != nil || !inputTools[name] || agentChrome || explicitBackground || !failed(result) {
		return result, false, focusMs, err
	}
	if windowsForegroundFallbackCode(result) == "" {
		return result, false, focusMs, nil
	}
	if reviewErr := c.reviewWindowsForegroundUpgrade(ctx, name, arguments); reviewErr != nil {
		return nil, false, focusMs, reviewErr
	}
	fgMs, fgErr := c.windowsEnsureForeground(ctx, name, arguments, agentChrome)
	focusMs += fgMs
	if fgErr != nil {
		if errors.Is(fgErr, errOutcomeUnknown) || errors.Is(fgErr, errUnconfirmedSession) || uiruntime.ErrorCode(fgErr) == "COMPUTER_USER_TOOK_OVER" {
			return nil, false, focusMs, fgErr
		}
		return result, false, focusMs, nil
	}
	retryArgs := maps.Clone(arguments)
	retryArgs["delivery_mode"] = "foreground"
	retryRes, retryErr := c.dispatchWindowsDriverCall(ctx, name, retryArgs)
	if retryErr != nil {
		return nil, true, focusMs, retryErr
	}
	return retryRes, true, focusMs, nil
}

const windowsRefusalCircuitBreakerLimit = 3

// applyWindowsRefusalCircuitBreaker tracks consecutive refused inputs per
// (pid, window_id) on Windows and marks repeated refusals or UIPI blocks with
// structuredContent.circuit_breaker = true so models stop retry loops.
func (c *cuaSession) applyWindowsRefusalCircuitBreaker(pid, windowID int64, result json.RawMessage) json.RawMessage {
	if pid <= 0 || windowID <= 0 || len(result) == 0 {
		return result
	}
	key := windowKey{pid: pid, window: windowID}
	if !failed(result) {
		c.mu.Lock()
		delete(c.winRefusalStreak, key)
		c.mu.Unlock()
		return result
	}
	var fields map[string]any
	if json.Unmarshal(result, &fields) != nil {
		return result
	}
	sc, _ := fields["structuredContent"].(map[string]any)
	if sc == nil {
		return result
	}
	code, _ := sc["code"].(string)
	subcode, _ := sc["driver_subcode"].(string)
	if code != "COMPUTER_INPUT_NOT_SENT" && !windowsRefusedResultCodes[code] && !windowsRefusedResultCodes[subcode] {
		return result
	}
	c.mu.Lock()
	if c.winRefusalStreak == nil {
		c.winRefusalStreak = map[windowKey]int{}
	}
	c.winRefusalStreak[key]++
	streak := c.winRefusalStreak[key]
	c.mu.Unlock()
	if subcode != "background_uipi_blocked" && streak < windowsRefusalCircuitBreakerLimit {
		return result
	}
	sc["circuit_breaker"] = true
	sc["refusal_streak"] = streak
	stopNote := fmt.Sprintf("STOP retrying input on window %d (pid %d): %d consecutive refusals (%s). Tell the user what could not be automated instead of retrying.", windowID, pid, streak, subcode)
	if subcode == "background_uipi_blocked" {
		stopNote = fmt.Sprintf("STOP retrying input on window %d (pid %d): elevated UIPI/Administrator window blocks automated input. Tell the user what could not be automated.", windowID, pid)
	}
	if content, ok := fields["content"].([]any); ok && len(content) > 0 {
		if first, ok := content[0].(map[string]any); ok {
			if prev, ok := first["text"].(string); ok && !strings.Contains(prev, "STOP retrying") {
				first["text"] = prev + " " + stopNote
			}
		}
	}
	fields["structuredContent"] = sc
	encoded, err := json.Marshal(fields)
	if err != nil {
		return result
	}
	return encoded
}

// windowsSharedBrowserOcclusionRefusal rewrites cua-driver's background_occluded
// and window_minimized refusals on a shared everyday browser window into a
// structured COMPUTER_WINDOW_OCCLUDED result.
func windowsSharedBrowserOcclusionRefusal(result json.RawMessage, browser string, windowID int64, occlusionSensitive bool) (json.RawMessage, bool) {
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil || !reply.IsError {
		return result, false
	}
	var state string
	switch reply.Structured.Code {
	case "background_occluded":
		state = windowStateFullyCovered
	case "window_minimized":
		state = windowStateMinimized
	default:
		return result, false
	}
	return windowOccludedToolResult(windowOcclusionInfo{
		State:              state,
		Browser:            browser,
		WindowID:           windowID,
		OcclusionSensitive: occlusionSensitive,
	}), true
}

// windowsSchema removes the foreground and desktop delivery fields from a
// Cua input schema.
func windowsSchema(input map[string]any) {
	props, _ := input["properties"].(map[string]any)
	for _, field := range windowsForegroundFields {
		delete(props, field)
	}
}

// normalizeWindowsKeyToken maps macOS and Super modifier aliases to safe
// Windows equivalents so chords such as cmd+l or super+l never dispatch Win+L
// and lock the workstation.
func normalizeWindowsKeyToken(tok string) string {
	switch strings.ToLower(strings.TrimSpace(tok)) {
	case "cmd", "command", "super", "meta", "control":
		return "ctrl"
	case "option", "opt":
		return "alt"
	default:
		return tok
	}
}

func normalizeWindowsKeyCombo(combo string) string {
	trimmed := strings.TrimSpace(combo)
	if trimmed == "" || trimmed == "+" {
		return combo
	}
	if !strings.Contains(trimmed, "+") {
		return normalizeWindowsKeyToken(trimmed)
	}
	trailingPlus := strings.HasSuffix(trimmed, "++")
	body := trimmed
	if trailingPlus {
		body = strings.TrimSuffix(trimmed, "+")
	}
	parts := strings.Split(body, "+")
	if trailingPlus {
		parts[len(parts)-1] = "+"
	}
	out := make([]string, 0, len(parts))
	seenMod := map[string]bool{}
	for i, part := range parts {
		if part == "" && i < len(parts)-1 {
			continue
		}
		norm := normalizeWindowsKeyToken(part)
		lower := strings.ToLower(norm)
		if i < len(parts)-1 && (lower == "ctrl" || lower == "alt" || lower == "shift") {
			if seenMod[lower] {
				continue
			}
			seenMod[lower] = true
		}
		out = append(out, norm)
	}
	if len(out) == 0 {
		return combo
	}
	return strings.Join(out, "+")
}

func normalizeWindowsKeyList(raw any, allModifiers bool) (any, bool) {
	dedupeAppend := func(out []string, seen map[string]bool, tok string, isModifierPos bool) []string {
		norm := normalizeWindowsKeyToken(tok)
		lower := strings.ToLower(norm)
		if isModifierPos && (lower == "ctrl" || lower == "alt" || lower == "shift") {
			if seen[lower] {
				return out
			}
			seen[lower] = true
		}
		return append(out, norm)
	}
	switch typed := raw.(type) {
	case []any:
		out := make([]any, 0, len(typed))
		seen := map[string]bool{}
		changed := false
		for i, item := range typed {
			s, ok := item.(string)
			if !ok {
				out = append(out, item)
				continue
			}
			norm := normalizeWindowsKeyToken(s)
			lower := strings.ToLower(norm)
			if norm != s {
				changed = true
			}
			if (allModifiers || i < len(typed)-1) && (lower == "ctrl" || lower == "alt" || lower == "shift") {
				if seen[lower] {
					changed = true
					continue
				}
				seen[lower] = true
			}
			out = append(out, norm)
		}
		return out, changed
	case []string:
		out := make([]string, 0, len(typed))
		seen := map[string]bool{}
		changed := false
		for i, s := range typed {
			prevLen := len(out)
			out = dedupeAppend(out, seen, s, allModifiers || i < len(typed)-1)
			if len(out) == prevLen || out[len(out)-1] != s {
				changed = true
			}
		}
		return out, changed
	default:
		return raw, false
	}
}

// normalizeWindowsKeyArgs rewrites macOS/Super modifier names (cmd, command,
// super, meta -> ctrl; option, opt -> alt) on Windows hotkey, press_key, and
// modified pointer calls as defense in depth against Win+L workstation locks.
func normalizeWindowsKeyArgs(name string, arguments map[string]any) {
	if arguments == nil {
		return
	}
	switch name {
	case "hotkey":
		if updated, changed := normalizeWindowsKeyList(arguments["keys"], false); changed {
			arguments["keys"] = updated
		}
	case "press_key":
		if key, ok := arguments["key"].(string); ok {
			if norm := normalizeWindowsKeyCombo(key); norm != key {
				arguments["key"] = norm
			}
		}
		if updated, changed := normalizeWindowsKeyList(arguments["modifiers"], true); changed {
			arguments["modifiers"] = updated
		}
	case "click", "double_click", "right_click":
		if updated, changed := normalizeWindowsKeyList(arguments["modifier"], true); changed {
			arguments["modifier"] = updated
		}
	}
}

// isListableWindowsOwnedDialog reports whether a newly appeared visible owned
// window on Windows looks like an interactive top-level dialog (such as Save
// As, Open, Confirm, or Extract All) rather than an untitled or tiny helper.
func isListableWindowsOwnedDialog(item listedWindow, candID windowsWindowIdentity) bool {
	if !item.IsOnScreen || strings.TrimSpace(item.Title) == "" || item.WindowID <= 0 {
		return false
	}
	if isExcludedWindowsBackgroundWindow(item, candID) || candID.ClassName == "ApplicationFrameWindow" {
		return false
	}
	if (item.Bounds.Width > 0 || item.Bounds.Height > 0) && (item.Bounds.Width <= minVisiblePanelSide || item.Bounds.Height <= minVisiblePanelSide) {
		return false
	}
	return true
}

func typeTextOSNote(goos string) string {
	if goos == "darwin" {
		return " In a macOS Open or Save panel, the name field takes a file name only: a slash there becomes a colon in the saved name. To choose the folder, press cmd+shift+g on that window, enter the folder path in the field that opens, press return, then set the name."
	}
	return " In an Open or Save dialog, enter the full path in the file name field or use ctrl+l to focus the address bar, enter the folder path and press Enter, then set the file name and press Enter or ctrl+s."
}

func doubleClickFallbackHint(goos string) string {
	if goos == "darwin" {
		return " The element cannot be opened by double_click: click it, then send hotkey cmd+o or cmd+down, which opens the selected item in Finder."
	}
	return " The element cannot be opened by double_click: select it with click, then press Return/Enter or use the app's Open button or menu."
}

// windowsScrollDescription describes Windows scrolling with background-first
// delivery and controlled foreground fallback when needed.
const windowsScrollDescription = "Scroll a window by amount steps in direction (background first, with automatic controlled foreground fallback on non-shared desktop windows when needed). Pass a scrollable container's element_token from the latest get_window_state read when targeting an inner pane."

// windowsHotkeyDescription replaces Cua's generic hotkey description on Windows
// so ui.help("computer") surfaces the WinUI 3 PostMessage modifier limitation
// inside compactHelpText's 100-byte budget.
const windowsHotkeyDescription = "Background PostMessage hotkey (WinUI 3 apps ignore modifiers; click Save/toolbar buttons instead). Check returned window state to confirm the shortcut took effect."

// chromiumTarget reports whether an input's window is a Chromium frame.
// windowsIsChromiumWindow reports whether a Windows target is a Chromium/Electron
// window; overridable in tests.
var windowsIsChromiumWindow = chromiumWindow

func (c *cuaSession) chromiumTarget(arguments map[string]any) bool {
	return windowsIsChromiumWindow(c.targetWindow(arguments))
}

// targetWindow returns the pid and window an input names. An input named
// only by its element_token takes them from the read that token comes from,
// as the inputs of ui.window(...).observe() are.
func (c *cuaSession) targetWindow(arguments map[string]any) (pid, window int64) {
	p, _ := arguments["pid"].(float64)
	w, _ := arguments["window_id"].(float64)
	if token, ok := arguments["element_token"].(string); ok && (p == 0 || w == 0) && c.op != nil {
		if key, _, found := c.op.reads.row(token); found && (p == 0 || int64(p) == key.pid) {
			return key.pid, key.window
		}
	}
	return int64(p), int64(w)
}

// windowsAllowedFileExtensions is the strict allowlist of passive document and
// media extensions that Windows open_url may hand to ShellExecute. Anything
// outside this set (including .exe, .ps1, .url, .lnk, .chm, .py, .appref-ms,
// .msix, etc.) is refused so ShellExecute cannot launch programs or scripts.
var windowsAllowedFileExtensions = map[string]bool{
	".html": true, ".htm": true, ".xhtml": true, ".pdf": true,
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
	".svg": true, ".bmp": true, ".ico": true,
	".txt": true, ".md": true, ".csv": true, ".json": true, ".xml": true,
	".mp4": true, ".webm": true, ".mp3": true, ".wav": true, ".ogg": true,
}

// validateWindowsOpenURL validates rawURL for Windows open_url and returns the
// normalized target to pass to ShellExecute. Only http(s) URLs with a host, or
// allowlisted passive document/media files inside workingDir or homeDir, are
// accepted.
func validateWindowsOpenURL(rawURL, workingDir, homeDir string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", errors.New("open_url requires a non-empty URL without control characters")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid URL: %w", err)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
		if parsed.Host == "" {
			return "", errors.New("web URL must have a host")
		}
		return trimmed, nil
	case "file":
		if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
			return "", errors.New("remote or UNC file:// URLs are not allowed")
		}
		localPath, err := fileURLToLocalPath(parsed)
		if err != nil {
			return "", err
		}
		resolved, err := resolveContainedFile(localPath, workingDir, homeDir)
		if err != nil {
			return "", err
		}
		ext := strings.ToLower(filepath.Ext(resolved))
		if !windowsAllowedFileExtensions[ext] {
			return "", fmt.Errorf("open_url only opens passive document/media files; %q is not allowed", ext)
		}
		return resolved, nil
	default:
		return "", errors.New("unsupported URL scheme: use http://, https://, or file://")
	}
}

// fileURLToLocalPath converts a parsed file:// URL into an OS path and rejects
// UNC paths and Windows alternate data streams.
func fileURLToLocalPath(parsed *url.URL) (string, error) {
	path := parsed.Path
	if path == "" {
		return "", errors.New("file:// URL has no path")
	}
	if strings.ContainsRune(path, '\x00') {
		return "", errors.New("file:// URL contains a NUL byte")
	}
	// Strip leading slash before Windows drive letter (e.g. /C:/foo -> C:/foo).
	hasDrivePrefix := false
	if len(path) >= 3 && path[0] == '/' && ((path[1] >= 'A' && path[1] <= 'Z') || (path[1] >= 'a' && path[1] <= 'z')) && path[2] == ':' {
		path = path[1:]
		hasDrivePrefix = true
	}
	local := filepath.FromSlash(path)
	if strings.HasPrefix(local, `\\`) {
		return "", errors.New("UNC paths are not allowed")
	}
	// Reject Windows NTFS alternate data streams (colons after the drive prefix)
	// without breaking legitimate colon-containing paths on macOS/Linux.
	if runtime.GOOS == "windows" || hasDrivePrefix {
		check := local
		if len(check) >= 2 && ((check[0] >= 'A' && check[0] <= 'Z') || (check[0] >= 'a' && check[0] <= 'z')) && check[1] == ':' {
			check = check[2:]
		}
		if strings.ContainsRune(check, ':') {
			return "", errors.New("alternate data streams are not allowed")
		}
	}
	return local, nil
}

// resolveContainedFile verifies that localPath resolves (after following
// symlinks) to an existing regular file strictly inside at least one non-empty
// root directory.
func resolveContainedFile(localPath string, roots ...string) (string, error) {
	absTarget, err := filepath.Abs(localPath)
	if err != nil {
		return "", fmt.Errorf("invalid local path: %w", err)
	}
	realTarget, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		return "", fmt.Errorf("local file is unavailable: %w", err)
	}
	info, err := os.Stat(realTarget)
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.New("local URL must point to a regular file")
	}
	for _, root := range roots {
		if root == "" {
			continue
		}
		realRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			continue
		}
		if pathWithinRoot(realRoot, realTarget) {
			return realTarget, nil
		}
	}
	return "", errors.New("local URL must be inside the task workspace or user home directory")
}

// pathWithinRoot reports whether target is inside root (or equal to root).
func pathWithinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func (c *cuaSession) openWindowsURL(args json.RawMessage) (json.RawMessage, error) {
	var params struct {
		URL string `json:"url"`
	}
	if json.Unmarshal(args, &params) != nil {
		return nil, codedErrorf("COMPUTER_INPUT_NOT_SENT", "invalid open_url arguments: %w", errNotSent)
	}
	if err := c.op.refuseOtherBrowserOnChromeSite([]string{params.URL}); err != nil {
		return nil, err
	}
	homeDir, _ := os.UserHomeDir()
	target, err := validateWindowsOpenURL(params.URL, c.op.spec.WorkingDirectory, homeDir)
	if err != nil {
		return nil, codedErrorf("COMPUTER_INPUT_NOT_SENT", "%w: %w", err, errNotSent)
	}
	if err := launchWindowsURL(target); err != nil {
		return nil, err
	}
	text := fmt.Sprintf("Opened %s in the user's default browser.", params.URL)
	return json.Marshal(map[string]any{
		"content":           []any{map[string]string{"type": "text", "text": text}},
		"structuredContent": map[string]any{"opened": true, "url": params.URL},
	})
}

// WindowsToolGuide describes Windows targeting and Chrome entry points.
const WindowsToolGuide = `UI automation (computer.ui_exec): ui.page for live web pages (use ui.page when asked to search in a browser), ui.app/ui.window/ui.computer (list_windows, open_url) for Windows apps (humanlike-browse for watched/signed-in sites); finish explicit desktop tasks with app defaults. Never use ui_exec for chat, math/coding/writing, ask-user cards, web search (` + "`teamhub web search`" + `), or HTML/reports (attach file).
Everyday Chrome: only on BROWSER_CONNECTION_REQUIRED or BROWSER_CONNECTION_INVALID, run ` + "`teamhub browser connect`" + ` and end turn (never ask for tokens/--remote-debugging-port).`
