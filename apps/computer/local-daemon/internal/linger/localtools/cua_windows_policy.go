package localtools

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Windows input stays in the background. Cua's foreground and desktop routes
// send real input through the system queue, where it lands on whatever window
// is in front or under the pointer when it arrives. A user who switches apps
// while the Agent scrolls or types would receive that input, so the Computer
// never sends it on Windows.

// windowsHiddenTools are the Cua tools the Agent does not get on Windows:
// bring_to_front keeps another app in front of the user, move_cursor moves the
// user's own pointer, and invoke_menu may activate a foreground window.
var windowsHiddenTools = map[string]bool{"bring_to_front": true, "move_cursor": true, "invoke_menu": true}

// windowsForegroundFields are the Cua arguments that select foreground or
// whole-desktop delivery; they are hidden from the Windows schemas.
var windowsForegroundFields = []string{"delivery_mode", "scope"}

// windowsChromiumPointerTools are the background inputs Cua 0.35.4 sends to a
// Chromium window as real system-queue mouse events.
var windowsChromiumPointerTools = map[string]bool{"double_click": true, "right_click": true}

// windowsRefusedResultCodes are the Cua refusal codes whose text tells the
// Agent to retry in the foreground or to bring the window to the front.
var windowsRefusedResultCodes = map[string]bool{"background_unavailable": true, "background_occluded": true, "background_uipi_blocked": true, "window_minimized": true}

// windowsInputRefusal refuses, before anything is sent, a Windows call that
// would take the user's foreground, pointer or keyboard. chromium reports
// whether the call's window belongs to a Chromium browser or Electron app.
func windowsInputRefusal(name string, arguments map[string]any, chromium func() bool) error {
	if windowsHiddenTools[name] {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "%s takes the user's foreground or pointer and is not available on Windows: %w", name, errNotSent)
	}
	if !inputTools[name] {
		return nil
	}
	if mode, ok := arguments["delivery_mode"]; ok && mode != "background" {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "on Windows the Computer sends input only in the background, because foreground input reaches whichever app the user brings forward. Do not retry with foreground delivery; omit delivery_mode, try another control or route, or tell the user what you could not do: %w", errNotSent)
	}
	if scope, ok := arguments["scope"]; ok && scope != "window" {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "on Windows input goes to one window named by pid and window_id, never to a desktop point. Omit scope and target a window with pid and window_id from list_windows, or tell the user what you could not do: %w", errNotSent)
	}
	if windowsChromiumPointerTools[name] && chromium() {
		return codedErrorf("COMPUTER_INPUT_NOT_SENT", "%s in a Chrome, Edge or Electron window uses the user's real mouse on Windows; click the element, or use the page's own buttons and menus: %w", name, errNotSent)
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

// windowsRefusedResult replaces the text of a Cua background refusal, which
// recommends foreground delivery or bring_to_front, with the Windows route.
func windowsRefusedResult(name string, result json.RawMessage) json.RawMessage {
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil || !reply.IsError || !windowsRefusedResultCodes[reply.Structured.Code] {
		return result
	}
	text := "COMPUTER_INPUT_NOT_SENT: this window does not take " + name + " in the background, and the Computer sends no foreground input on Windows. Try another element or control, or tell the user what you could not do."
	switch {
	case reply.Structured.Code == "window_minimized":
		text = "COMPUTER_INPUT_NOT_SENT: the window is minimized. Read it with get_window_state and its window_id from list_windows: the Computer restores it behind the window in front, without taking the user's focus. Then send the input with that window_id."
	case name == "scroll":
		text = "COMPUTER_INPUT_NOT_SENT: this window does not take background scroll here. On a classic pane pass the scrollable pane's element_token from the latest get_window_state read; in Chrome, Edge, or Electron windows try the scrollable document's element_token, press_key({pid, window_id, key: \"PageDown\"}) when accepted, get_window_state({pid, window_id, query}), or the page's pagination links."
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
	sc["error"] = map[string]string{"code": reply.Structured.Code, "message": text}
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

// windowsScrollDescription replaces Cua's scroll description, which offers
// foreground and desktop delivery.
const windowsScrollDescription = "Scroll a window in the background by amount steps in direction. A classic window with its own scroll bar scrolls with pid and window_id; a list or pane in a modern app scrolls by its own element_token from the latest get_window_state read. If background scroll is refused in Chrome, Edge, or Electron, read via get_window_state query, try PageDown when accepted, or use the page's pagination links."

// windowsHotkeyDescription replaces Cua's generic hotkey description on Windows
// so ui.help("computer") surfaces the WinUI 3 PostMessage modifier limitation
// inside compactHelpText's 100-byte budget.
const windowsHotkeyDescription = "Background PostMessage hotkey (WinUI 3 apps ignore modifiers; click Save/toolbar buttons instead). Check returned window state to confirm the shortcut took effect."

// chromiumTarget reports whether an input's window is a Chromium frame.
func (c *cuaSession) chromiumTarget(arguments map[string]any) bool {
	return chromiumWindow(c.targetWindow(arguments))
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
