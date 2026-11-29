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
// bring_to_front keeps another app in front of the user, and move_cursor
// moves the user's own pointer.
var windowsHiddenTools = map[string]bool{"bring_to_front": true, "move_cursor": true}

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
		return fmt.Errorf("COMPUTER_INPUT_NOT_SENT: %s takes the user's foreground or pointer and is not available on Windows: %w", name, errNotSent)
	}
	if !inputTools[name] {
		return nil
	}
	if mode, ok := arguments["delivery_mode"]; ok && mode != "background" {
		return fmt.Errorf("COMPUTER_INPUT_NOT_SENT: on Windows the Computer sends input only in the background, because foreground input reaches whichever app the user brings forward. Do not retry with foreground delivery; omit delivery_mode, try another control or route, or tell the user what you could not do: %w", errNotSent)
	}
	if scope, ok := arguments["scope"]; ok && scope != "window" {
		return fmt.Errorf("COMPUTER_INPUT_NOT_SENT: on Windows input goes to one window named by pid and window_id, never to a desktop point. Omit scope and target a window with pid and window_id from list_windows, or tell the user what you could not do: %w", errNotSent)
	}
	if windowsChromiumPointerTools[name] && chromium() {
		return fmt.Errorf("COMPUTER_INPUT_NOT_SENT: %s in a Chrome, Edge or Electron window uses the user's real mouse on Windows; click the element, or use the page's own buttons and menus: %w", name, errNotSent)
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
		return fmt.Errorf("COMPUTER_INPUT_NOT_SENT: %w; tell the user what you could not do: %w", err, errNotSent)
	}
	if err != nil {
		return err
	}
	if restored && inputTools[name] {
		return fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %d was minimized; the Computer restored it behind the window in front without taking the user's focus. Read it with get_window_state, then send the input again: %w", window, errNotSent)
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
	encoded, err := json.Marshal(fields)
	if err != nil {
		return result
	}
	return encoded
}

// windowsSchema removes the foreground and desktop delivery fields from a
// Cua input schema.
func windowsSchema(input map[string]any) {
	props, _ := input["properties"].(map[string]any)
	for _, field := range windowsForegroundFields {
		delete(props, field)
	}
}

// windowsScrollDescription replaces Cua's scroll description, which offers
// foreground and desktop delivery.
const windowsScrollDescription = "Scroll a window in the background by amount steps in direction. A classic window with its own scroll bar scrolls with pid and window_id; a list or pane in a modern app scrolls by its own element_token from the latest get_window_state read. If background scroll is refused in Chrome, Edge, or Electron, read via get_window_state query, try PageDown when accepted, or use the page's pagination links."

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
		return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: invalid open_url arguments: %w", errNotSent)
	}
	if err := c.op.refuseOtherBrowserOnChromeSite([]string{params.URL}); err != nil {
		return nil, err
	}
	homeDir, _ := os.UserHomeDir()
	target, err := validateWindowsOpenURL(params.URL, c.op.spec.WorkingDirectory, homeDir)
	if err != nil {
		return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: %w: %w", err, errNotSent)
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

// WindowsToolGuide describes Windows targeting, route selection, and the
// background-only rule to the Runtime.
const WindowsToolGuide = `Use computer.ui_exec for desktop and browser interaction. Choose the route by intent:
- To inspect, verify, or automate a public web page or workspace HTML file (including file:// URLs inside the workspace), use ui.page(url) in the managed browser. Never start an ad-hoc PowerShell HTTP server just to preview workspace HTML.
- When ui.page meets a CAPTCHA, block page, or sign-in wall, or when a task needs the user's sign-in on a watched site, read the humanlike-browse skill and open that site's home page in the user's browser with ui.computer.launch_app({agent_browser:true, urls:[homeURL]}). Call ui.computer.report_blocker({kind,url}) at once on any captcha, verification, sign-in wall, rate limit, or unavailable item.
- To open a URL or local HTML file in the user's default browser for the user to see, call ui.computer.open_url({url}). To deliver a generated HTML or report in chat, attach the file rather than opening a browser.
- To control a native Windows app, find it with ui.computer.list_windows({}) and act through let v = await ui.window(pid, window_id).observe(); then v.click(role, name), v.type(role, name, text), v.press(key), v.hotkey(keys), or v.observe(). Window actions return the updated full window tree.
The user keeps working on this PC. Every input goes to the window you name in the background: no input moves the user's mouse, changes the window in front or reaches the app the user is using. Double_click and right_click in Chrome, Edge, and Electron are refused. An input refused with COMPUTER_INPUT_NOT_SENT was not sent: try another route or tell the user. A minimized window named by window_id is restored behind the window in front without taking the user's focus when you read or input to it; after an input reports that it restored the window, read the window before the next input.
To connect the user's everyday signed-in Chrome, or when a browser call returns BROWSER_CONNECTION_REQUIRED or BROWSER_CONNECTION_INVALID, run ` + "`teamhub browser connect`" + ` to post a browser connection card and end the turn to wait for the result; never ask for the extension token in a message or ask to relaunch Chrome with --remote-debugging-port.`
