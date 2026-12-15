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
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

type linuxAgentBrowser struct {
	Key        string
	Name       string
	Directory  string
	Executable string
	Chromium   bool
}

// linuxEverydayBrowserPID reports whether an everyday Chrome/Chromium main
// process (without --user-data-dir=) is currently running on Linux, returning
// its PID and command line (or 0, "", nil when not running). Replaced in tests.
var linuxEverydayBrowserPID = inspectLinuxEverydayBrowserPID

func inspectLinuxEverydayBrowserPID(ctx context.Context) (int, string, error) {
	if runtime.GOOS != "linux" {
		return 0, "", nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	output, err := exec.CommandContext(probeCtx, "ps", "-eo", "pid=,args=").Output()
	if err != nil {
		slog.Warn("agent_browser.linux_process_inspect_failed", "error", err)
		return 0, "", err
	}
	pid, command := parseLinuxEverydayBrowserProcesses(string(output))
	return pid, command, nil
}

func parseLinuxEverydayBrowserProcesses(output string) (int, string) {
	for _, line := range strings.Split(output, "\n") {
		pidText, command, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok {
			continue
		}
		command = strings.TrimSpace(command)
		if command == "" || strings.Contains(command, "--type=") || strings.Contains(command, "--user-data-dir=") {
			continue
		}
		fields := strings.Fields(command)
		if len(fields) == 0 {
			continue
		}
		base := strings.ToLower(filepath.Base(fields[0]))
		switch base {
		case "chrome", "chromium", "chromium-browser", "google-chrome", "google-chrome-stable":
		default:
			continue
		}
		if pid, err := strconv.Atoi(pidText); err == nil && pid > 0 {
			return pid, command
		}
	}
	return 0, ""
}

// linuxAgentBrowserWindowWait bounds how long launchLinuxAgentBrowser waits
// for a newly launched X11 browser window to map before returning.
var linuxAgentBrowserWindowWait = 8 * time.Second

// linuxAgentBrowserWindowPoll is the polling cadence for X11 window readiness.
var linuxAgentBrowserWindowPoll = 200 * time.Millisecond

// listLinuxWindows returns mapped X11 window IDs matching b and whether a
// display inspection tool (wmctrl or xdotool) is available. Replaced in tests.
var listLinuxWindows = inspectLinuxBrowserWindows

// linuxAgentBrowserWaitWindow waits for a newly launched Linux browser window
// to appear on X11 when a display tool is available; replaced in unit tests.
var linuxAgentBrowserWaitWindow = waitLinuxAgentBrowserWindow

func lookPathInEnv(env []string, binary string) string {
	pathEnv := environmentValue(env, "PATH")
	if pathEnv == "" {
		found, err := exec.LookPath(binary)
		if err != nil {
			return ""
		}
		return found
	}
	for _, folder := range filepath.SplitList(pathEnv) {
		if folder == "" {
			continue
		}
		candidate := filepath.Join(folder, binary)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return ""
}

func parseWmctrlBrowserWindows(output string, b linuxAgentBrowser) []string {
	var ids []string
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		cls := strings.ToLower(fields[2])
		if b.Chromium {
			if strings.Contains(cls, "chrome") || strings.Contains(cls, "chromium") {
				ids = append(ids, fields[0])
			}
		} else if strings.Contains(cls, "firefox") {
			ids = append(ids, fields[0])
		}
	}
	return ids
}

func inspectLinuxBrowserWindows(ctx context.Context, b linuxAgentBrowser, env []string) ([]string, bool) {
	if runtime.GOOS != "linux" || strings.TrimSpace(environmentValue(env, "DISPLAY")) == "" {
		return nil, false
	}
	if wmctrl := lookPathInEnv(env, "wmctrl"); wmctrl != "" {
		probeCtx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		cmd := exec.CommandContext(probeCtx, wmctrl, "-lx")
		cmd.Env = env
		output, err := cmd.Output()
		if err != nil {
			return nil, false
		}
		return parseWmctrlBrowserWindows(string(output), b), true
	}
	if xdotool := lookPathInEnv(env, "xdotool"); xdotool != "" {
		pattern := "[Ff]irefox"
		if b.Chromium {
			pattern = "[Cc]hrom"
		}
		probeCtx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		cmd := exec.CommandContext(probeCtx, xdotool, "search", "--onlyvisible", "--class", pattern)
		cmd.Env = env
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		output, err := cmd.Output()
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 && len(bytes.TrimSpace(stderr.Bytes())) == 0 {
				return nil, true
			}
			return nil, false
		}
		var ids []string
		for _, line := range strings.Split(string(output), "\n") {
			if id := strings.TrimSpace(line); id != "" {
				ids = append(ids, id)
			}
		}
		return ids, true
	}
	return nil, false
}

func waitLinuxAgentBrowserWindow(ctx context.Context, b linuxAgentBrowser, before map[string]bool, env []string) error {
	deadline := time.Now().Add(linuxAgentBrowserWindowWait)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		ids, ok := listLinuxWindows(ctx, b, env)
		if !ok {
			return nil
		}
		for _, id := range ids {
			if !before[id] {
				return nil
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("launch_app: %s did not open a window on DISPLAY", b.Name)
		}
		if err := sleepContext(ctx, linuxAgentBrowserWindowPoll); err != nil {
			return err
		}
	}
}

// linuxAgentBrowserLaunch spawns executable with args on the current X11/Xvfb
// DISPLAY without remote debugging; replaced in unit tests.
var linuxAgentBrowserLaunch = func(executable string, args []string, env []string) error {
	cmd := exec.Command(executable, args...)
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func linuxFirefoxCandidates(env []string) []string {
	candidates := []string{"/usr/bin/firefox", "/snap/bin/firefox", "/usr/local/bin/firefox"}
	for _, folder := range filepath.SplitList(environmentValue(env, "PATH")) {
		if filepath.IsAbs(folder) {
			candidates = append(candidates, filepath.Join(folder, "firefox"))
		}
	}
	return candidates
}

func pickLinuxAgentBrowser(selector string, env []string) (linuxAgentBrowser, error) {
	chromePaths, _ := BrowserCandidates("linux", env)
	browsers := []linuxAgentBrowser{
		{Key: "linux.chrome", Name: "Chrome/Chromium", Directory: "agent-chrome", Executable: firstFile(chromePaths), Chromium: true},
		{Key: "linux.firefox", Name: "Firefox", Directory: "agent-firefox", Executable: firstFile(linuxFirefoxCandidates(env)), Chromium: false},
	}
	want := ""
	switch strings.ToLower(strings.TrimSpace(selector)) {
	case "", "auto":
	case "chrome", "chromium", "google-chrome", "com.google.chrome":
		want = "linux.chrome"
	case "firefox", "org.mozilla.firefox":
		want = "linux.firefox"
	default:
		return linuxAgentBrowser{}, errors.New("launch_app agent_browser on Linux accepts chrome, chromium, firefox, or none to pick the first installed browser")
	}
	for _, b := range browsers {
		if want != "" && b.Key != want {
			continue
		}
		if b.Executable != "" {
			return b, nil
		}
		if want != "" {
			return linuxAgentBrowser{}, codedErrorf("COMPUTER_BROWSER_UNAVAILABLE", "%s is not installed on this Linux machine", b.Name)
		}
	}
	return linuxAgentBrowser{}, codedError("COMPUTER_BROWSER_UNAVAILABLE", "neither Chrome/Chromium nor Firefox was found; ask the user to install one")
}

func linuxAgentBrowserArgs(b linuxAgentBrowser, isolatedDir string, url string) []string {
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
	return []string{"--disable-backgrounding-occluded-windows", "--new-window", url}
}

// launchLinuxAgentBrowser opens a site's home page or clean non-search direct URL in an installed Linux
// browser with NO remote debugging port, enforces the shared anti-bot pacing,
// domain cooldown, and site-lock guardrails, and switches the Operation's
// Linux desktop inputs into paced mode.
func (op *operation) launchLinuxAgentBrowser(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
	var params struct {
		AgentBrowser   bool     `json:"agent_browser"`
		AllowDeepLink  bool     `json:"allow_deep_link"`
		AllowDeepCamel bool     `json:"allowDeepLink"`
		BundleID       string   `json:"bundle_id"`
		Name           string   `json:"name"`
		URLs           []string `json:"urls"`
	}
	if json.Unmarshal(args, &params) != nil {
		return nil, fmt.Errorf("invalid launch_app arguments: %w", errNotSent)
	}
	if !params.AgentBrowser {
		return nil, fmt.Errorf("launch_app on Linux requires agent_browser: true; use open_application for general desktop apps: %w", errNotSent)
	}
	if len(params.URLs) > 1 {
		return nil, fmt.Errorf("launch_app agent_browser opens one site at a time; call it once for each site: %w", errNotSent)
	}
	if err := checkAgentBrowserLaunchArgs(map[string]any{
		"agent_browser":   params.AgentBrowser,
		"allow_deep_link": params.AllowDeepLink || params.AllowDeepCamel,
		"urls":            params.URLs,
	}); err != nil {
		return nil, err
	}
	url := strings.TrimSpace(params.URLs[0])
	site := siteOf(url)
	selector := params.BundleID
	if selector == "" {
		selector = params.Name
	}
	b, err := pickLinuxAgentBrowser(selector, op.manager.env)
	if err != nil {
		return nil, err
	}
	if err := op.manager.coolingSite([]string{site}); err != nil {
		return nil, err
	}
	if err := op.claimAgentChrome(); err != nil {
		return nil, err
	}
	op.mu.Lock()
	op.addChromeSites([]string{site})
	op.mu.Unlock()
	if _, err := op.paceAgentChrome(ctx, 0); err != nil {
		return nil, err
	}

	isolatedDir := ""
	stateDir := op.manager.options.StateDirectory
	if stateDir != "" && b.Directory != "" {
		if !b.Chromium {
			isolatedDir = filepath.Join(stateDir, "computer-tools", b.Directory)
			if err := privatefs.EnsureDir(isolatedDir); err != nil {
				return nil, err
			}
			if err := privatefs.WriteFile(filepath.Join(isolatedDir, "user.js"), []byte(firefoxPrefs), false); err != nil {
				return nil, err
			}
		} else if pid, cmd, inspectErr := linuxEverydayBrowserPID(ctx); inspectErr != nil || (pid > 0 && !strings.Contains(cmd, "--disable-backgrounding-occluded-windows")) {
			// Fail safe into the clean isolated profile when process inspection
			// fails or everyday Chrome/Chromium runs without the occluded-window flag.
			isolatedDir = filepath.Join(stateDir, "computer-tools", b.Directory)
			if err := privatefs.EnsureDir(isolatedDir); err != nil {
				return nil, err
			}
		}
	}
	isolatedProfile := isolatedDir != ""
	launchArgs := linuxAgentBrowserArgs(b, isolatedDir, url)
	env := op.manager.env
	if len(env) == 0 {
		env = os.Environ()
	}
	before := map[string]bool{}
	if existing, ok := listLinuxWindows(ctx, b, env); ok {
		for _, id := range existing {
			before[id] = true
		}
	}
	if err := linuxAgentBrowserLaunch(b.Executable, launchArgs, env); err != nil {
		return nil, fmt.Errorf("launch_app: start %s: %w", b.Name, err)
	}
	if err := linuxAgentBrowserWaitWindow(ctx, b, before, env); err != nil {
		// The browser process was already spawned; classify wait failure as an
		// unknown outcome so retries do not launch duplicate browser windows.
		return nil, fmt.Errorf("%w: %w", errOutcomeUnknown, err)
	}
	op.mu.Lock()
	op.linuxAgentBrowser = true
	op.mu.Unlock()
	op.recordLaunchDomainRoute(url)
	channel := "everyday_browser"
	if isolatedProfile {
		channel = "isolated_antibot"
	}
	note := "Opened " + url + " in " + b.Name + " on Linux without remote debugging. Subsequent Linux desktop inputs in this task follow humanlike pacing, budgets, and site cooldowns. Note: Linux X11 routes inputs to the active window (well suited for unattended/Xvfb displays; on an interactive user desktop it cannot guarantee non-focus-stealing background browsing). Read the window with ui.computer.get_window_state({}) and call ui.computer.report_blocker({kind, url}) at once on any captcha, verification, sign-in wall, or rate limit."
	return json.Marshal(map[string]any{
		"content": []any{map[string]string{"type": "text", "text": note}},
		"structuredContent": map[string]any{
			"browser":          b.Name,
			"url":              url,
			"note":             note,
			"isolated_profile": isolatedProfile,
			"channel":          channel,
		},
	})
}
