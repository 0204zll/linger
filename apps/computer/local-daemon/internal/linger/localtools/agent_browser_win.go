package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// windowsAgentBrowser describes one installed Windows browser usable for
// humanlike-browse without remote debugging (no CDP port).
type windowsAgentBrowser struct {
	Key        string
	Name       string
	Directory  string
	Executable string
	UserData   string
	Chromium   bool
	AppTokens  []string
}

// windowsEverydayBrowserPID inspects whether the user's everyday instance of b
// (without a custom --user-data-dir) is already running on Windows, returning
// its PID and command line (or 0, "", nil when not running). Replaced in tests.
var windowsEverydayBrowserPID = inspectWindowsEverydayBrowserPID

func inspectWindowsEverydayBrowserPID(ctx context.Context, b windowsAgentBrowser, env []string) (int, string, error) {
	if runtime.GOOS != "windows" || !b.Chromium {
		return 0, "", nil
	}
	var imageName string
	switch b.Key {
	case "windows.chrome":
		imageName = "chrome.exe"
	case "windows.edge":
		imageName = "msedge.exe"
	default:
		return 0, "", nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	powershell := "powershell.exe"
	if root := environmentValue(env, "SYSTEMROOT"); root != "" {
		powershell = filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	}
	script := fmt.Sprintf(`Get-CimInstance Win32_Process -Filter "Name='%s'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`, imageName)
	cmd := exec.CommandContext(probeCtx, powershell, "-NoProfile", "-NonInteractive", "-Command", script)
	process.HideWindow(cmd)
	output, err := cmd.Output()
	if err != nil {
		slog.Warn("agent_browser.windows_process_inspect_failed", "browser", b.Name, "error", err)
		return 0, "", err
	}
	pid, command := parseWindowsEverydayBrowserProcesses(output)
	return pid, command, nil
}

func parseWindowsEverydayBrowserProcesses(data []byte) (int, string) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return 0, ""
	}
	type procRow struct {
		ProcessID   int    `json:"ProcessId"`
		CommandLine string `json:"CommandLine"`
	}
	var rows []procRow
	if trimmed[0] == '[' {
		if json.Unmarshal(trimmed, &rows) != nil {
			return 0, ""
		}
	} else {
		var single procRow
		if json.Unmarshal(trimmed, &single) != nil {
			return 0, ""
		}
		rows = []procRow{single}
	}
	for _, row := range rows {
		if row.ProcessID <= 0 || strings.TrimSpace(row.CommandLine) == "" {
			continue
		}
		lower := strings.ToLower(row.CommandLine)
		if strings.Contains(lower, "--type=") || strings.Contains(lower, "--user-data-dir=") {
			continue
		}
		return row.ProcessID, row.CommandLine
	}
	return 0, ""
}

// windowsAgentBrowserLaunch spawns executable with args without inheriting
// stdio or waiting for the GUI browser to exit; replaced in unit tests.
var windowsAgentBrowserLaunch = func(executable string, args []string, env []string) error {
	cmd := exec.Command(executable, args...)
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// windowsAgentBrowserWait bounds how long a new Windows browser window may
// take to appear in list_windows.
var windowsAgentBrowserWait = 20 * time.Second

func windowsFirefoxCandidates(env []string) []string {
	var paths []string
	for _, root := range []string{"PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "LOCALAPPDATA"} {
		if base := environmentValue(env, root); base != "" {
			paths = append(paths, filepath.Join(base, "Mozilla Firefox", "firefox.exe"))
		}
	}
	return paths
}

func windowsBrowserCandidates(env []string, defaultProgID string) []windowsAgentBrowser {
	chromePaths, edgePaths := BrowserCandidates("windows", env)
	localAppData := environmentValue(env, "LOCALAPPDATA")
	chrome := windowsAgentBrowser{
		Key:        "windows.chrome",
		Name:       "Chrome",
		Directory:  "agent-chrome",
		Executable: firstFile(chromePaths),
		UserData:   filepath.Join(localAppData, "Google", "Chrome", "User Data"),
		Chromium:   true,
		AppTokens:  []string{"chrome", "google chrome"},
	}
	edge := windowsAgentBrowser{
		Key:        "windows.edge",
		Name:       "Edge",
		Directory:  "agent-edge",
		Executable: firstFile(edgePaths),
		UserData:   filepath.Join(localAppData, "Microsoft", "Edge", "User Data"),
		Chromium:   true,
		AppTokens:  []string{"msedge", "edge", "microsoft edge"},
	}
	firefox := windowsAgentBrowser{
		Key:        "windows.firefox",
		Name:       "Firefox",
		Directory:  "agent-firefox",
		Executable: firstFile(windowsFirefoxCandidates(env)),
		Chromium:   false,
		AppTokens:  []string{"firefox", "mozilla firefox"},
	}
	prog := strings.ToLower(strings.TrimSpace(defaultProgID))
	switch {
	case strings.HasPrefix(prog, "msedge"):
		return []windowsAgentBrowser{edge, chrome, firefox}
	case strings.HasPrefix(prog, "firefox"):
		return []windowsAgentBrowser{firefox, chrome, edge}
	default:
		return []windowsAgentBrowser{chrome, edge, firefox}
	}
}

func normalizeWindowsBrowserSelector(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "auto":
		return ""
	case "chrome", "google chrome", "chrome.exe", "com.google.chrome":
		return "windows.chrome"
	case "edge", "msedge", "msedge.exe", "microsoft edge", "com.microsoft.edgemac":
		return "windows.edge"
	case "firefox", "firefox.exe", "mozilla firefox", "org.mozilla.firefox":
		return "windows.firefox"
	default:
		return "unknown:" + strings.TrimSpace(raw)
	}
}

func pickWindowsAgentBrowser(selector string, env []string, defaultProgID string) (windowsAgentBrowser, error) {
	want := normalizeWindowsBrowserSelector(selector)
	if strings.HasPrefix(want, "unknown:") {
		return windowsAgentBrowser{}, errors.New("launch_app agent_browser on Windows accepts chrome, edge, firefox (or bundle_id com.google.Chrome, com.microsoft.edgemac, org.mozilla.firefox), or none to use the default installed browser")
	}
	candidates := windowsBrowserCandidates(env, defaultProgID)
	for _, b := range candidates {
		if want != "" && b.Key != want {
			continue
		}
		if b.Executable != "" {
			return b, nil
		}
		if want != "" {
			return windowsAgentBrowser{}, fmt.Errorf("COMPUTER_BROWSER_UNAVAILABLE: %s is not installed on this Windows machine", b.Name)
		}
	}
	return windowsAgentBrowser{}, errors.New("COMPUTER_BROWSER_UNAVAILABLE: none of Google Chrome, Microsoft Edge or Firefox was found; ask the user to install one of them")
}

func windowsBrowserLastUsedProfile(userDataDir string) string {
	if userDataDir == "" {
		return "Default"
	}
	var state struct {
		Profile struct {
			LastUsed string `json:"last_used"`
		} `json:"profile"`
	}
	data, err := os.ReadFile(filepath.Join(userDataDir, "Local State"))
	if err == nil && json.Unmarshal(data, &state) == nil && chromeProfilePattern.MatchString(state.Profile.LastUsed) {
		return state.Profile.LastUsed
	}
	return "Default"
}

// windowsAgentBrowserArgs builds command-line arguments that open a clean new
// window with NO remote debugging port. When isolatedDir is non-empty, the
// browser starts on a dedicated persistent profile under StateDirectory.
func windowsAgentBrowserArgs(b windowsAgentBrowser, profile string, isolatedDir string, url string) []string {
	if !b.Chromium {
		if isolatedDir != "" {
			return []string{"-profile", isolatedDir, "-no-remote", "--new-window", url}
		}
		return []string{"--new-window", url}
	}
	if isolatedDir != "" {
		return []string{
			"--user-data-dir=" + isolatedDir,
			"--disable-backgrounding-occluded-windows",
			"--disable-features=Translate",
			"--mute-audio",
			"--no-first-run",
			"--no-default-browser-check",
			"--new-window",
			url,
		}
	}
	args := []string{"--disable-backgrounding-occluded-windows"}
	if profile != "" {
		args = append(args, "--profile-directory="+profile)
	}
	return append(args, "--new-window", url)
}

func windowsMatchesBrowser(w listedWindowWithPID, b windowsAgentBrowser) bool {
	// Match only process/application identity, never window title, so a user's
	// editor or terminal whose title mentions "chrome" is never claimed.
	hay := strings.ToLower(strings.TrimSpace(w.AppName + " " + w.App))
	if hay == "" {
		return false
	}
	for _, token := range b.AppTokens {
		if strings.Contains(hay, token) {
			return true
		}
	}
	return false
}

// launchWindowsAgentBrowser opens one site's home page in a new window of the
// user's everyday Chrome, Edge, or Firefox on Windows with no CDP debugging
// port, claims the window for this Operation, and routes subsequent inputs to
// that window through the shared anti-bot pacing and blocker guardrails.
func (c *cuaSession) launchWindowsAgentBrowser(ctx context.Context, selector string, urls []string) (json.RawMessage, error) {
	if len(urls) != 1 {
		return nil, fmt.Errorf("launch_app agent_browser opens one site at a time; call it once for each site: %w", errNotSent)
	}
	site := siteOf(urls[0])
	if site == "" {
		return nil, fmt.Errorf("launch_app agent_browser requires an http:// or https:// home page URL: %w", errNotSent)
	}
	if err := homePage(urls[0]); err != nil {
		return nil, err
	}
	b, err := pickWindowsAgentBrowser(selector, c.op.manager.env, windowsDefaultBrowserProgID())
	if err != nil {
		return nil, err
	}
	if err := c.op.manager.coolingSite([]string{site}); err != nil {
		return nil, err
	}
	if err := c.op.claimAgentChrome(); err != nil {
		return nil, err
	}
	c.op.mu.Lock()
	c.op.addChromeSites([]string{site})
	c.op.mu.Unlock()
	if _, err := c.op.paceAgentChrome(ctx, 0); err != nil {
		return nil, err
	}

	beforeList, err := c.listAllWindows(ctx)
	if err != nil {
		return nil, err
	}
	before := make(map[float64]bool, len(beforeList))
	for _, w := range beforeList {
		before[w.WindowID] = true
	}

	profile := ""
	isolatedDir := ""
	stateDir := c.op.manager.options.StateDirectory
	if !b.Chromium {
		if stateDir != "" && b.Directory != "" {
			isolatedDir = filepath.Join(stateDir, "computer-tools", b.Directory)
			if err := privatefs.EnsureDir(isolatedDir); err != nil {
				return nil, err
			}
			if err := privatefs.WriteFile(filepath.Join(isolatedDir, "user.js"), []byte(firefoxPrefs), false); err != nil {
				return nil, err
			}
		}
	} else {
		if stateDir != "" && b.Directory != "" {
			// Fail safe into the clean isolated profile when process inspection
			// fails or everyday Chrome/Edge runs without the occluded-window flag.
			pid, cmd, inspectErr := windowsEverydayBrowserPID(ctx, b, c.op.manager.env)
			if inspectErr != nil || (pid > 0 && !strings.Contains(cmd, "--disable-backgrounding-occluded-windows")) {
				isolatedDir = filepath.Join(stateDir, "computer-tools", b.Directory)
				if err := privatefs.EnsureDir(isolatedDir); err != nil {
					return nil, err
				}
			}
		}
		if isolatedDir == "" {
			profile = windowsBrowserLastUsedProfile(b.UserData)
		}
	}
	isolatedProfile := isolatedDir != ""
	args := windowsAgentBrowserArgs(b, profile, isolatedDir, urls[0])
	if err := windowsAgentBrowserLaunch(b.Executable, args, c.op.manager.env); err != nil {
		return nil, fmt.Errorf("launch_app: start %s: %w", b.Name, err)
	}

	window, err := c.waitWindowsAgentBrowserWindow(ctx, b, before, site)
	if err != nil {
		// The browser process was already spawned; classify wait failure as an
		// unknown outcome so retries do not launch duplicate browser windows.
		return nil, fmt.Errorf("%w: %w", errOutcomeUnknown, err)
	}
	c.op.manager.setSharedWindow(b.Key, int(window.PID), window.WindowID)
	c.holdAgentChromeWindow(int(window.PID), window.WindowID, 1, window.Title)
	pidWindows := make([]listedWindow, 0, len(beforeList)+1)
	for _, w := range beforeList {
		if int(w.PID) == int(window.PID) {
			pidWindows = append(pidWindows, w.listedWindow)
		}
	}
	pidWindows = append(pidWindows, window.listedWindow)
	c.recordWindowsList(int(window.PID), pidWindows)
	c.op.recordLaunchDomainRoute(urls[0])

	channel := "everyday_browser"
	note := "This is the Computer's own window in the user's everyday " + b.Name + " on Windows, with the user's sign-ins and no remote debugging port; work only in this window via ui.window(pid, window_id). Every input stays in the background without moving the user's pointer or stealing focus. Use v.type(role, name, text) or ui.computer.set_value for fields and v.click(role, name) for links and buttons; never use double_click or right_click in Chromium/Edge. For long lists in background Chromium/Edge, use get_window_state({pid, window_id, query}), scroll with a scrollable container's element_token, PageDown when accepted, or page pagination links. Call ui.computer.report_blocker({kind, url}) at once on any captcha, verification, sign-in wall, or rate limit."
	if isolatedProfile {
		channel = "isolated_antibot"
		note = "This is the Computer's own isolated zero-CDP " + b.Name + " window on Windows, with its own persistent cookies and no remote debugging port; work only in this window via ui.window(pid, window_id). Every input stays in the background without moving the user's pointer or stealing focus. Use v.type(role, name, text) or ui.computer.set_value for fields and v.click(role, name) for links and buttons; never use double_click or right_click in Chromium/Edge. If a site asks to sign in, ask the user to sign in once in this window. Call ui.computer.report_blocker({kind, url}) at once on any captcha, verification, sign-in wall, or rate limit."
	}
	text := fmt.Sprintf("Opened %s in a new window of %s (pid %d), window %q [window_id: %v].\n%s", urls[0], b.Name, int(window.PID), window.Title, window.WindowID, note)
	return json.Marshal(map[string]any{
		"content": []any{map[string]string{"type": "text", "text": text}},
		"structuredContent": map[string]any{
			"browser":          b.Name,
			"pid":              int(window.PID),
			"windows":          []map[string]any{{"window_id": window.WindowID, "title": window.Title, "on_screen": window.IsOnScreen}},
			"tabs":             1,
			"note":             note,
			"isolated_profile": isolatedProfile,
			"channel":          channel,
		},
	})
}

type listedWindowWithPID struct {
	listedWindow
	PID float64 `json:"pid"`
	App string  `json:"app"`
}

func (c *cuaSession) listAllWindows(ctx context.Context) ([]listedWindowWithPID, error) {
	read, err := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": map[string]any{}})
	if err != nil {
		return nil, err
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows *[]listedWindowWithPID `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(read, &listed); err != nil {
		return nil, err
	}
	if listed.IsError {
		return nil, errors.New("list_windows returned an error")
	}
	if listed.Structured.Windows == nil {
		return nil, errors.New("list_windows response missing windows list")
	}
	return *listed.Structured.Windows, nil
}

func (c *cuaSession) waitWindowsAgentBrowserWindow(ctx context.Context, b windowsAgentBrowser, before map[float64]bool, site string) (listedWindowWithPID, error) {
	deadline := time.Now().Add(windowsAgentBrowserWait)
	for {
		windows, err := c.listAllWindows(ctx)
		if err != nil {
			return listedWindowWithPID{}, err
		}
		var fresh []listedWindowWithPID
		for _, w := range windows {
			if before[w.WindowID] || w.WindowID <= 0 || w.PID <= 0 {
				continue
			}
			if windowsMatchesBrowser(w, b) {
				fresh = append(fresh, w)
			}
		}
		if len(fresh) == 1 {
			return fresh[0], nil
		}
		if len(fresh) > 1 {
			var siteMatches []listedWindowWithPID
			for _, w := range fresh {
				if strings.Contains(strings.ToLower(w.Title), strings.ToLower(site)) {
					siteMatches = append(siteMatches, w)
				}
			}
			if len(siteMatches) == 1 {
				return siteMatches[0], nil
			}
			return listedWindowWithPID{}, fmt.Errorf("launch_app: %d new %s windows appeared concurrently; refusing to guess which window belongs to the agent", len(fresh), b.Name)
		}
		if time.Now().After(deadline) {
			return listedWindowWithPID{}, fmt.Errorf("launch_app: %s did not show a readable new window for %s within %s", b.Name, site, windowsAgentBrowserWait)
		}
		if err := sleepContext(ctx, 200*time.Millisecond); err != nil {
			return listedWindowWithPID{}, err
		}
	}
}
