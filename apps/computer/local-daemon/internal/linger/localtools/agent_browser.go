package localtools

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

type agentBrowserKind string

const (
	browserKindChromium agentBrowserKind = "chromium"
	browserKindFirefox  agentBrowserKind = "firefox"
	browserKindSafari   agentBrowserKind = "safari"
)

// agentBrowser describes one installed macOS browser used for zero-CDP
// humanlike browsing in a dedicated window of the user's everyday browser.
type agentBrowser struct {
	// Name is how messages and the model name the browser.
	Name string
	// Bundle is its macOS bundle id, and App the app folder in Applications.
	Bundle, App string
	// Kind selects Chromium, Firefox, or Safari launch and visibility rules.
	Kind agentBrowserKind
	// ExecutableSuffix identifies the browser's main executable in ps output.
	ExecutableSuffix string
	// DataSubpath locates the browser's Application Support folder for Local State.
	DataSubpath string
	// EverydaySettings are flags passed when cold-starting an everyday Chromium
	// browser so background occluded windows keep rendering.
	EverydaySettings []string
	// AddressRole and AddressLabel find the address bar; an empty label
	// takes the first element with that role, which in the browser's
	// toolbar comes before the page.
	AddressRole, AddressLabel string
	// AddressID finds the address bar by its accessibility identifier
	// instead, where the name follows the user's language.
	AddressID string
}

// everydayChromeArgs are passed when Linger cold-starts an everyday Chromium
// browser so covered windows keep updating. When the browser is already running
// without this flag, Linger still reuses it and tracks occlusion_sensitive.
var everydayChromeArgs = []string{"--disable-backgrounding-occluded-windows"}

const (
	everydayChromeExecutable  = "/Google Chrome.app/Contents/MacOS/Google Chrome"
	everydayEdgeExecutable    = "/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
	everydayFirefoxExecutable = "/Firefox.app/Contents/MacOS/firefox"
)

var agentBrowsers = []agentBrowser{
	{
		Name:             "Chrome",
		Bundle:           "com.google.Chrome",
		App:              "Google Chrome.app",
		Kind:             browserKindChromium,
		ExecutableSuffix: everydayChromeExecutable,
		DataSubpath:      filepath.Join("Google", "Chrome"),
		EverydaySettings: everydayChromeArgs,
		AddressRole:      "AXTextField",
		AddressLabel:     "Address and search bar",
	},
	{
		Name:             "Edge",
		Bundle:           "com.microsoft.edgemac",
		App:              "Microsoft Edge.app",
		Kind:             browserKindChromium,
		ExecutableSuffix: everydayEdgeExecutable,
		DataSubpath:      "Microsoft Edge",
		EverydaySettings: everydayChromeArgs,
		AddressRole:      "AXTextField",
		AddressLabel:     "Address and search bar",
	},
	{
		Name:             "Firefox",
		Bundle:           "org.mozilla.firefox",
		App:              "Firefox.app",
		Kind:             browserKindFirefox,
		ExecutableSuffix: everydayFirefoxExecutable,
		AddressRole:      "AXComboBox",
	},
	{
		Name:        "Safari",
		Bundle:      "com.apple.Safari",
		App:         "Safari.app",
		Kind:        browserKindSafari,
		AddressRole: "AXTextField",
		AddressID:   "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD",
	},
}

func (b agentBrowser) keysRefusedOnMac() bool {
	return b.Kind != browserKindSafari
}

func (b agentBrowser) channelName() string {
	switch b.Bundle {
	case "com.google.Chrome":
		return "everyday_chrome"
	case "com.apple.Safari":
		return "everyday_safari"
	default:
		return "everyday_browser"
	}
}

// agentBrowserInstalled reports whether the app of b is in Applications.
var agentBrowserInstalled = func(b agentBrowser) bool {
	folders := []string{"/Applications", "/System/Cryptexes/App/System/Applications"}
	if home, err := os.UserHomeDir(); err == nil {
		folders = append(folders, filepath.Join(home, "Applications"))
	}
	for _, folder := range folders {
		if _, err := os.Stat(filepath.Join(folder, b.App)); err == nil {
			return true
		}
	}
	return false
}

// pickAgentBrowser returns the browser launch_app named by bundle id, or
// with none the first installed one, so a user without Chrome is served by
// the browser they have.
func pickAgentBrowser(bundle string) (agentBrowser, error) {
	names := make([]string, 0, len(agentBrowsers))
	for _, b := range agentBrowsers {
		names = append(names, b.Bundle)
		if bundle == b.Bundle || bundle == "" && agentBrowserInstalled(b) {
			return b, nil
		}
	}
	if bundle != "" {
		return agentBrowser{}, errors.New("launch_app agent_browser takes bundle_id " + strings.Join(names, ", ") + ", or none to use the first one installed")
	}
	return agentBrowser{}, codedError("COMPUTER_BROWSER_UNAVAILABLE", "none of Google Chrome, Microsoft Edge, Firefox or Safari was found; ask the user to install one of them")
}

// agentBrowserApp reports whether a launch_app call names an app that runs
// as one of the Computer's own browsers.
func agentBrowserApp(bundle, name string) bool {
	for _, b := range agentBrowsers {
		if bundle == b.Bundle || name != "" && strings.Contains(strings.ToLower(b.App), strings.ToLower(name)) {
			return true
		}
	}
	return false
}

// everydayStartedWith reports whether the user's running everyday browser
// carries every flag required for background occluded-window updates.
func (b agentBrowser) everydayStartedWith(command string) bool {
	for _, setting := range b.EverydaySettings {
		if !strings.Contains(command, setting) {
			return false
		}
	}
	return true
}

// sharedBrowserWindowWait bounds the wait for a new window of the user's
// everyday browser to become visible or claimable.
var sharedBrowserWindowWait = 30 * time.Second

func (c *cuaSession) launchAgentSafari(ctx context.Context, b agentBrowser, urls []string) (json.RawMessage, error) {
	m := c.op.manager
	pid, _ := lsappPID(ctx, b.Bundle)
	started := pid == 0
	if started {
		if output, err := exec.CommandContext(ctx, "/usr/bin/open", "-g", "-b", b.Bundle).CombinedOutput(); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
	}
	windows, pid, err := c.waitSafariWindows(ctx, b, pid, func([]listedWindow) bool { return true })
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	own := m.sharedWindows[b.Bundle].latest()
	if m.sharedWindows[b.Bundle].PID != pid {
		own = 0
	}
	m.mu.Unlock()
	index := slices.IndexFunc(windows, func(w listedWindow) bool { return w.WindowID == own })
	reused := index >= 0
	if index < 0 {
		before := map[float64]bool{}
		for _, w := range windows {
			before[w.WindowID] = true
		}
		if len(windows) == 0 {
			// Opening the app again makes Safari show a window.
			if output, err := exec.CommandContext(ctx, "/usr/bin/open", "-g", "-b", b.Bundle).CombinedOutput(); err != nil {
				return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
			}
		} else {
			largest := slices.MaxFunc(windows, func(a, b listedWindow) int {
				return cmp.Compare(a.Bounds.Width*a.Bounds.Height, b.Bounds.Width*b.Bounds.Height)
			})
			if result, err := c.agentChromeKey(ctx, pid, largest.WindowID, "hotkey", map[string]any{"keys": []string{"cmd", "n"}}); err != nil || failed(result) {
				return nil, codedErrorf("COMPUTER_INPUT_NOT_SENT", "Safari refused the key for a new window: %w", errors.Join(err, errNotSent))
			}
		}
		if windows, pid, err = c.waitSafariWindows(ctx, b, pid, func(listed []listedWindow) bool {
			return slices.ContainsFunc(listed, func(w listedWindow) bool { return !before[w.WindowID] })
		}); err != nil {
			return nil, err
		}
		index = slices.IndexFunc(windows, func(w listedWindow) bool { return !before[w.WindowID] })
		started = true
		// A window Safari opened in the background has no accessibility
		// window until Safari is shown once, so Cua cannot read or key it.
		// Activating Safari brings the new window forward this one time.
		if output, err := exec.CommandContext(ctx, "/usr/bin/open", "-b", b.Bundle).CombinedOutput(); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
	}
	window := windows[index]
	if started {
		// Safari can take longer than a Chromium start before the new
		// window's accessibility tree resolves; opening a tab waits for it.
		c.agentChromeTabsUntil(ctx, pid, window.WindowID, sharedBrowserWindowWait, func(n int) bool { return n > 0 })
	}
	lastSite := ""
	lastURL := ""
	if len(urls) > 0 {
		lastURL = urls[len(urls)-1]
		lastSite = siteOf(lastURL)
	}
	m.setSharedWindowDetails(b.Bundle, b.Name, pid, window.WindowID, lastSite, false, false, lastURL)
	for _, url := range urls {
		if err := c.agentChromeOpenTab(ctx, b, pid, window.WindowID, offSpace(window), url); err != nil {
			return nil, err
		}
	}
	for _, u := range urls {
		c.op.recordLaunchDomainRoute(u)
	}
	tabs, title, _ := c.agentChromeTabsAndTitle(ctx, pid, window.WindowID, 0)
	c.holdAgentChromeWindow(pid, window.WindowID, tabs, title)
	c.recordWindowsList(pid, windows)
	if runtime.GOOS == "darwin" {
		if panels, panelErr := modalPanels(ctx, pid); panelErr == nil {
			c.recordPanelsKnown(pid, panels)
		}
		c.trackActiveWindow(ctx, map[string]any{"pid": float64(pid), "window_id": window.WindowID})
	}
	vis := c.inspectSharedWindowVisibility(ctx, pid, window.WindowID, b.Name, false, true)
	note := "This is the Computer's own window in the user's Safari. Safari has no separate profile, so this window has the user's Safari sign-ins; work only in this window, never in the user's other Safari windows. It works while other windows cover it, but only on the desktop (Space) the user is on. Keys without an element go to this window in the background. Type into a page field with type_text and the field's element_token. Move between pages as a person does: through the page's search box, menus and links, back with cmd+[; never type an address into the address bar. Close a tab with its tab's close action, not cmd+w."
	if started {
		note = "Opened a new Safari window for the Computer. " + note
	}
	opened := "No URL was opened, so no tab is this task's."
	if len(urls) > 0 {
		opened = "The last one is this task's and in front."
	}
	text := fmt.Sprintf("Opened %d URL(s) in the Computer's own Safari window (pid %d), window %q [window_id: %v]. The window has %d tab(s). %s\n%s", len(urls), pid, window.Title, window.WindowID, tabs, opened, note)
	return json.Marshal(map[string]any{
		"content": []any{map[string]string{"type": "text", "text": text}},
		"structuredContent": map[string]any{
			"browser":             b.Name,
			"pid":                 pid,
			"windows":             []map[string]any{{"window_id": window.WindowID, "title": window.Title, "on_screen": window.IsOnScreen}},
			"tabs":                tabs,
			"note":                note,
			"isolated_profile":    false,
			"channel":             b.channelName(),
			"reused":              reused,
			"occlusion_sensitive": false,
			"keys_refused":        false,
			"window_occlusion":    vis,
		},
	})
}

// waitSafariWindows reads Safari's windows until done accepts them, for
// agentChromeWait at most, and returns them with Safari's pid.
func (c *cuaSession) waitSafariWindows(ctx context.Context, b agentBrowser, pid int, done func([]listedWindow) bool) ([]listedWindow, int, error) {
	deadline := time.Now().Add(agentChromeWait)
	for {
		if pid == 0 {
			pid, _ = lsappPID(ctx, b.Bundle)
		}
		if pid > 0 {
			windows, err := c.appWindows(ctx, pid)
			if err != nil {
				return nil, 0, err
			}
			if done(windows) {
				return windows, pid, nil
			}
		}
		if time.Now().After(deadline) {
			return nil, 0, errors.New("launch_app: Safari did not open a window for the Computer")
		}
		if err := sleepContext(ctx, 200*time.Millisecond); err != nil {
			return nil, 0, err
		}
	}
}

// everydayChromePID finds the user's everyday Chrome: the main process of
// Google Chrome on its default profile, wherever the app is installed. Chrome
// instances on a profile of their own, such as a test browser, name
// --user-data-dir and are not it. It returns the pid and command line, or 0
// when that Chrome is not running.
var everydayChromePID = func(ctx context.Context) (int, string, error) {
	return lookupEverydayBrowserPID(ctx, everydayChromeExecutable)
}

func lookupEverydayBrowserPID(ctx context.Context, executableSuffix string) (int, string, error) {
	if executableSuffix == "" {
		return 0, "", nil
	}
	paths, err := exec.CommandContext(ctx, "/bin/ps", "-axww", "-o", "pid=,comm=").Output()
	if err != nil {
		return 0, "", err
	}
	for _, line := range strings.Split(string(paths), "\n") {
		pidText, path, _ := strings.Cut(strings.TrimSpace(line), " ")
		if !strings.HasPrefix(path, "/") || !strings.HasSuffix(path, executableSuffix) {
			continue
		}
		// Only matching browser processes need their arguments read.
		args, err := exec.CommandContext(ctx, "/bin/ps", "-ww", "-o", "args=", "-p", pidText).Output()
		if err != nil {
			continue // it ended between the two reads
		}
		command := strings.TrimSpace(string(args))
		if !everydayBrowserProcess(path, command, executableSuffix) {
			continue
		}
		if pid, err := strconv.Atoi(pidText); err == nil {
			return pid, command, nil
		}
	}
	return 0, "", nil
}

// everydayBrowserPID finds the running everyday main process for b on macOS.
var everydayBrowserPID = func(ctx context.Context, b agentBrowser) (int, string, error) {
	if b.Bundle == "com.google.Chrome" {
		return everydayChromePID(ctx)
	}
	return lookupEverydayBrowserPID(ctx, b.ExecutableSuffix)
}

// everydayChromeProcess reports whether the process with executable path
// and command line args is Google Chrome's main process on the default
// profile.
func everydayChromeProcess(path, args string) bool {
	return everydayBrowserProcess(path, args, everydayChromeExecutable)
}

func everydayBrowserProcess(path, args, executableSuffix string) bool {
	return strings.HasPrefix(path, "/") && strings.HasSuffix(path, executableSuffix) &&
		!strings.Contains(args, "--type=") &&
		!strings.Contains(args, "--user-data-dir=") &&
		!strings.Contains(args, "-contentproc") &&
		!strings.Contains(args, " -profile ")
}

// sharedBrowserRunning returns the pid of the user's own browser named by
// bundle, or 0.
var sharedBrowserRunning = func(ctx context.Context, bundle string) (int, error) {
	for _, b := range agentBrowsers {
		if b.Bundle == bundle {
			if b.Kind == browserKindChromium || b.Kind == browserKindFirefox {
				pid, _, err := everydayBrowserPID(ctx, b)
				return pid, err
			}
			break
		}
	}
	return lsappPID(ctx, bundle)
}

// agentFirefoxOpen runs a macOS Firefox executable directly with args so
// --new-window reaches an already-running Firefox instance without /usr/bin/open
// dropping --args or -n triggering Firefox's duplicate-instance modal.
var agentFirefoxOpen = func(ctx context.Context, executable string, args []string) ([]byte, error) {
	return exec.CommandContext(ctx, executable, args...).CombinedOutput()
}

func everydayBrowserExecutable(b agentBrowser, command string) string {
	if b.ExecutableSuffix != "" {
		if idx := strings.Index(command, b.ExecutableSuffix); idx >= 0 {
			candidate := strings.TrimSpace(command[:idx+len(b.ExecutableSuffix)])
			if strings.HasPrefix(candidate, "/") {
				return candidate
			}
		}
	}
	suffix := strings.TrimPrefix(b.ExecutableSuffix, "/"+b.App)
	if suffix == b.ExecutableSuffix || suffix == "" {
		return ""
	}
	folders := []string{"/Applications", "/System/Cryptexes/App/System/Applications"}
	if home, err := os.UserHomeDir(); err == nil {
		folders = append(folders, filepath.Join(home, "Applications"))
	}
	for _, folder := range folders {
		candidate := filepath.Join(folder, b.App, strings.TrimPrefix(suffix, "/"))
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return filepath.Join("/Applications", b.App, strings.TrimPrefix(suffix, "/"))
}

// launchEverydayBrowser opens url in a dedicated window of the user's everyday
// Chromium (Chrome, Edge) or Firefox browser, reusing an existing Computer-owned
// window on the same origin when available. When the browser is not running,
// Chromium starts with --disable-backgrounding-occluded-windows; when already
// running without that flag, Linger reuses it and marks occlusion_sensitive.
func (c *cuaSession) launchEverydayBrowser(ctx context.Context, b agentBrowser, urls []string) (json.RawMessage, error) {
	return c.launchEverydayBrowserOpts(ctx, b, urls, false)
}

func (c *cuaSession) launchEverydayBrowserOpts(ctx context.Context, b agentBrowser, urls []string, reopen bool) (json.RawMessage, error) {
	if len(urls) != 1 {
		return nil, fmt.Errorf("launch_app opens one site at a time in the user's %s; call it once for each site: %w", b.Name, errNotSent)
	}
	site := siteOf(urls[0])
	if site == "" {
		return nil, fmt.Errorf("launch_app opens a web address in the user's %s: %w", b.Name, errNotSent)
	}
	pid, command, inspectErr := everydayBrowserPID(ctx, b)
	occlusionSensitive := false
	if inspectErr != nil {
		if b.Kind == browserKindChromium {
			occlusionSensitive = true
		}
		if fallbackPID, _ := lsappPID(ctx, b.Bundle); fallbackPID > 0 {
			pid = fallbackPID
		}
	}
	if pid == 0 {
		var args []string
		if b.Kind == browserKindChromium {
			// A second instance is started (-n) so a browser on another
			// profile cannot swallow the launch and drop EverydaySettings.
			args = append([]string{"-n", "-g", "-b", b.Bundle, "--args"}, b.EverydaySettings...)
		} else {
			args = []string{"-g", "-b", b.Bundle}
		}
		if output, err := agentChromeOpen(ctx, args); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
		var err error
		if pid, err = c.waitEverydayBrowser(ctx, b); err != nil {
			return nil, err
		}
	} else if inspectErr == nil && b.Kind == browserKindChromium {
		occlusionSensitive = !b.everydayStartedWith(command)
	}

	windows, err := c.appWindows(ctx, pid)
	if err != nil {
		return nil, err
	}

	// Cross-task same-origin reuse: when reopen is false and this browser PID
	// already holds a Computer-opened window on the same origin (exact URL or
	// root/home target), reuse it instead of opening another window.
	if !reopen {
		if reusedWin, ok := c.findReusableEverydayWindow(ctx, b, pid, windows, urls[0]); ok {
			tabs := c.agentChromeTabs(ctx, pid, reusedWin.WindowID)
			return c.finalizeEverydayBrowserLaunch(ctx, b, pid, reusedWin, tabs, windows, urls[0], site, occlusionSensitive, true)
		}
	}

	before := map[float64]bool{}
	for _, w := range windows {
		before[w.WindowID] = true
	}
	if b.Kind == browserKindChromium {
		// Naming the profile Chromium last used keeps a profile picker from
		// intercepting the command instead of opening a window.
		openArgs := []string{"-n", "-g", "-b", b.Bundle, "--args", "--profile-directory=" + everydayBrowserProfile(b), "--new-window", urls[0]}
		if output, err := agentChromeOpen(ctx, openArgs); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
	} else if b.Kind == browserKindFirefox {
		exe := everydayBrowserExecutable(b, command)
		if exe == "" {
			return nil, fmt.Errorf("launch_app: could not locate %s executable", b.Name)
		}
		if output, err := agentFirefoxOpen(ctx, exe, []string{"--new-window", urls[0]}); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
	} else {
		openArgs := []string{"-g", "-b", b.Bundle, "--args", "--new-window", urls[0]}
		if output, err := agentChromeOpen(ctx, openArgs); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
	}
	window, tabs, latestWindows, err := c.everydayBrowserWindow(ctx, b, pid, before, site)
	if err != nil {
		return nil, err
	}
	return c.finalizeEverydayBrowserLaunch(ctx, b, pid, window, tabs, latestWindows, urls[0], site, occlusionSensitive, false)
}

func everydayEffectivePort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	if strings.EqualFold(u.Scheme, "http") {
		return "80"
	}
	return ""
}

// everydayURLReusable reports whether an existing Computer-opened window at
// currentURL may be reused for targetURL. Reuse requires an exact origin match
// (scheme, host, port — never sibling subdomains) and either a root/home
// targetURL or an exact normalized URL match so direct URLs are never dropped.
func everydayURLReusable(targetURL, currentURL string) bool {
	t, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || t.Host == "" || (!strings.EqualFold(t.Scheme, "http") && !strings.EqualFold(t.Scheme, "https")) {
		return false
	}
	cur, err := url.Parse(strings.TrimSpace(currentURL))
	if err != nil || cur.Host == "" || (!strings.EqualFold(cur.Scheme, "http") && !strings.EqualFold(cur.Scheme, "https")) {
		return false
	}
	if !strings.EqualFold(t.Scheme, cur.Scheme) || !strings.EqualFold(t.Hostname(), cur.Hostname()) || everydayEffectivePort(t) != everydayEffectivePort(cur) {
		return false
	}
	isTargetRoot := (t.Path == "" || t.Path == "/") && t.RawQuery == "" && t.Fragment == ""
	if isTargetRoot {
		return true
	}
	normPath := func(p string) string {
		if p == "" {
			return "/"
		}
		if len(p) > 1 {
			return strings.TrimRight(p, "/")
		}
		return p
	}
	return normPath(t.Path) == normPath(cur.Path) && t.RawQuery == cur.RawQuery && t.Fragment == cur.Fragment
}

func (c *cuaSession) findReusableEverydayWindow(ctx context.Context, b agentBrowser, pid int, windows []listedWindow, targetURL string) (listedWindow, bool) {
	m := c.op.manager
	m.mu.Lock()
	shared := m.sharedWindows[b.Bundle]
	sharedWindows := slices.Clone(shared.Windows)
	sharedURLs := maps.Clone(shared.URLs)
	m.mu.Unlock()
	if shared.PID != pid || len(sharedWindows) == 0 {
		return listedWindow{}, false
	}
	for i := len(sharedWindows) - 1; i >= 0; i-- {
		wid := sharedWindows[i]
		idx := slices.IndexFunc(windows, func(w listedWindow) bool { return w.WindowID == wid })
		if idx < 0 {
			continue
		}
		addr := c.windowAddress(ctx, b, pid, wid)
		if addr == "" {
			addr = sharedURLs[wid]
		}
		if everydayURLReusable(targetURL, addr) {
			return windows[idx], true
		}
	}
	return listedWindow{}, false
}

func (c *cuaSession) finalizeEverydayBrowserLaunch(
	ctx context.Context,
	b agentBrowser,
	pid int,
	window listedWindow,
	tabs int,
	latestWindows []listedWindow,
	targetURL string,
	site string,
	occlusionSensitive bool,
	reused bool,
) (json.RawMessage, error) {
	m := c.op.manager
	keysRefused := b.keysRefusedOnMac()
	m.setSharedWindowDetails(b.Bundle, b.Name, pid, window.WindowID, site, keysRefused, occlusionSensitive, targetURL)
	c.op.recordLaunchDomainRoute(targetURL)
	c.holdAgentChromeWindow(pid, window.WindowID, tabs, window.Title)
	c.recordWindowsList(pid, latestWindows)
	if runtime.GOOS == "darwin" {
		if panels, panelErr := modalPanels(ctx, pid); panelErr == nil {
			c.recordPanelsKnown(pid, panels)
		}
		c.trackActiveWindow(ctx, map[string]any{"pid": float64(pid), "window_id": window.WindowID})
	}
	vis := c.inspectSharedWindowVisibility(ctx, pid, window.WindowID, b.Name, occlusionSensitive, true)
	note := fmt.Sprintf("This is the Computer's own window in the user's everyday %s, with the user's sign-ins; work only in this window, never in the user's other %s windows. The user's %s takes no keys from the Computer, because a key could reach the window the user is typing in: fill a field with set_value, press the page's own buttons, such as its search button, and go back through the page's links. Close a tab with the Close button of its tab; closing the window's last tab closes the window. If a site asks to sign in, ask the user to sign in once in this window.", b.Name, b.Name, b.Name)
	if occlusionSensitive {
		note += fmt.Sprintf(" This %s started without --disable-backgrounding-occluded-windows, so the window updates only while at least part of it is visible on screen; if COMPUTER_WINDOW_OCCLUDED occurs, ask the user to uncover any small corner of the window without asking them to restart %s.", b.Name, b.Name)
	}
	verb := "Opened " + targetURL + " in a new window"
	if reused {
		verb = "Reused existing window for " + targetURL
	}
	text := fmt.Sprintf("%s of the user's %s (pid %d), window %q [window_id: %v]. The window has %d tab(s).\n%s", verb, b.Name, pid, window.Title, window.WindowID, tabs, note)
	return json.Marshal(map[string]any{
		"content": []any{map[string]string{"type": "text", "text": text}},
		"structuredContent": map[string]any{
			"browser":             b.Name,
			"pid":                 pid,
			"windows":             []map[string]any{{"window_id": window.WindowID, "title": window.Title, "on_screen": window.IsOnScreen}},
			"tabs":                tabs,
			"note":                note,
			"isolated_profile":    false,
			"channel":             b.channelName(),
			"reused":              reused,
			"occlusion_sensitive": occlusionSensitive,
			"keys_refused":        keysRefused,
			"window_occlusion":    vis,
		},
	})
}

func isClaimableBrowserWindow(w listedWindow) bool {
	if w.Layer != 0 {
		return false
	}
	if (w.Bounds.Width > 0 || w.Bounds.Height > 0) && (w.Bounds.Width < 200 || w.Bounds.Height < 200) {
		return false
	}
	return true
}

// everydayBrowserWindow claims the window just opened by the command line: a
// new layer-0 window of normal size. A single candidate is claimed as soon as
// its address bar matches site or once it has stood for everydayChromeSettle
// (even when off-Space or occluded so its tab strip reads as 0). Multiple new
// candidates are disambiguated by address bar site or refused with
// COMPUTER_WINDOW_AMBIGUOUS.
func (c *cuaSession) everydayBrowserWindow(ctx context.Context, b agentBrowser, pid int, before map[float64]bool, site string) (listedWindow, int, []listedWindow, error) {
	var wait windowSettle
	for deadline := time.Now().Add(sharedBrowserWindowWait); ; {
		windows, err := c.appWindows(ctx, pid)
		if err != nil {
			return listedWindow{}, 0, nil, err
		}
		var fresh, matching []listedWindow
		tabsByID := map[float64]int{}
		for _, w := range windows {
			if before[w.WindowID] || !isClaimableBrowserWindow(w) {
				continue
			}
			tabs := c.agentChromeTabs(ctx, pid, w.WindowID)
			if tabs > 1 {
				continue
			}
			tabsByID[w.WindowID] = tabs
			fresh = append(fresh, w)
			if siteOf(c.windowAddress(ctx, b, pid, w.WindowID)) == site {
				matching = append(matching, w)
			}
		}
		settled := wait.settled(fresh, time.Now())
		switch {
		case len(matching) == 1:
			w := matching[0]
			tabs := tabsByID[w.WindowID]
			if tabs == 0 {
				tabs = 1
			}
			return w, tabs, windows, nil
		case len(matching) == 0 && len(fresh) == 1 && settled:
			w := fresh[0]
			return w, tabsByID[w.WindowID], windows, nil
		case len(fresh) > 1 && (settled || time.Now().After(deadline)):
			return listedWindow{}, 0, nil, codedErrorf("COMPUTER_WINDOW_AMBIGUOUS", "%d new windows of the user's %s could be the one the Computer opened, so it works in none of them; ask the user to close the windows they do not need, then call launch_app again", len(fresh), b.Name)
		}
		if time.Now().After(deadline) {
			if len(fresh) == 1 {
				w := fresh[0]
				return w, tabsByID[w.WindowID], windows, nil
			}
			return listedWindow{}, 0, nil, fmt.Errorf("launch_app: the user's %s showed no new window for %s; a window it opened may still be there, so ask the user to check before trying again", b.Name, site)
		}
		if err := sleepContext(ctx, 200*time.Millisecond); err != nil {
			return listedWindow{}, 0, nil, err
		}
	}
}

// windowSettle times how long the new windows of a launch have stood. The
// wait counts from when the lone candidate showed: one that left, or another
// in its place, starts it again, so a window that showed only briefly cannot
// lend its time to the window that follows it.
type windowSettle struct {
	seen      time.Time
	candidate float64
}

// settled reports whether fresh, the new windows seen at now, have stood for
// everydayChromeSettle.
func (w *windowSettle) settled(fresh []listedWindow, now time.Time) bool {
	switch {
	case len(fresh) == 0:
		w.seen = time.Time{}
	case len(fresh) == 1 && fresh[0].WindowID != w.candidate:
		w.seen, w.candidate = now, fresh[0].WindowID
	case w.seen.IsZero():
		w.seen = now
	}
	return !w.seen.IsZero() && now.Sub(w.seen) >= everydayChromeSettle
}

// everydayChromeSettle is how long the Computer lets the user's browser
// settle before it trusts what it sees: the window list must stay the same
// that long after a start, since browsers reopen restored windows one after
// another, and a new window must have stood that long before it is taken
// without its site.
var everydayChromeSettle = 1500 * time.Millisecond

// windowAddress returns the web address the address bar of window shows,
// with https:// added when the bar leaves out the scheme, or "" when the
// bar cannot be read. The address bar is the window's one text field of
// role b.AddressRole outside the page; its name follows the user's
// language, so it is not read.
func (c *cuaSession) windowAddress(ctx context.Context, b agentBrowser, pid int, window float64) string {
	read, err := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": map[string]any{
		"pid": pid, "window_id": window, "tree_format": "elements", "include_screenshot": false, "max_elements": 3000, "timeout_ms": 4000, "session": c.label}})
	if err != nil {
		return ""
	}
	var state struct {
		Structured struct {
			Elements []struct {
				Role  string `json:"role"`
				Value any    `json:"value"`
				InWeb bool   `json:"in_web_content"`
			} `json:"elements"`
		} `json:"structuredContent"`
	}
	_ = json.Unmarshal(read, &state)
	for _, element := range state.Structured.Elements {
		value, ok := element.Value.(string)
		if !ok || element.Role != b.AddressRole || element.InWeb {
			continue
		}
		if !strings.Contains(value, "://") {
			value = "https://" + value
		}
		return value
	}
	return ""
}

// waitEverydayBrowser waits until the user's browser that just started runs
// and its window list has stood for everydayChromeSettle, so every window it
// restores is there before the Computer opens its own, and returns its pid.
func (c *cuaSession) waitEverydayBrowser(ctx context.Context, b agentBrowser) (int, error) {
	last, since := "", time.Now()
	for deadline := time.Now().Add(sharedBrowserWindowWait); ; {
		pid, _, err := everydayBrowserPID(ctx, b)
		if err != nil {
			if fallback, _ := lsappPID(ctx, b.Bundle); fallback > 0 {
				pid = fallback
			} else {
				return 0, err
			}
		}
		if pid > 0 {
			windows, err := c.appWindows(ctx, pid)
			if err != nil {
				return 0, err
			}
			ids := make([]string, 0, len(windows))
			for _, w := range windows {
				ids = append(ids, fmt.Sprint(w.WindowID))
			}
			if list := strings.Join(ids, ","); list != last {
				last, since = list, time.Now()
			} else if len(windows) > 0 && time.Since(since) >= everydayChromeSettle {
				return pid, nil
			}
		}
		if time.Now().After(deadline) {
			return 0, fmt.Errorf("launch_app: the user's %s did not start", b.Name)
		}
		if err := sleepContext(ctx, 200*time.Millisecond); err != nil {
			return 0, err
		}
	}
}

// everydayChromeData is the user's Chrome data folder, whose Local State
// names the profile Chrome last used.
var everydayChromeData = func() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "Application Support", "Google", "Chrome")
}

// everydayBrowserProfile returns the folder name of the profile the user's
// Chromium browser last used, or Default when Local State does not say.
func everydayBrowserProfile(b agentBrowser) string {
	var dataDir string
	if b.Bundle == "com.google.Chrome" {
		dataDir = everydayChromeData()
	} else if b.DataSubpath != "" {
		home, _ := os.UserHomeDir()
		dataDir = filepath.Join(home, "Library", "Application Support", b.DataSubpath)
	}
	if dataDir == "" {
		return "Default"
	}
	var state struct {
		Profile struct {
			LastUsed string `json:"last_used"`
		} `json:"profile"`
	}
	data, err := os.ReadFile(filepath.Join(dataDir, "Local State"))
	if err == nil && json.Unmarshal(data, &state) == nil && chromeProfilePattern.MatchString(state.Profile.LastUsed) {
		return state.Profile.LastUsed
	}
	return "Default"
}
