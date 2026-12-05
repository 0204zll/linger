package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestPickWindowsAgentBrowserRespectsDefaultProgIDAndSelectors(t *testing.T) {
	root := t.TempDir()
	localApp := filepath.Join(root, "Local")
	prog86 := filepath.Join(root, "PF86")
	prog64 := filepath.Join(root, "PF64")

	chromePath := filepath.Join(localApp, "Google", "Chrome", "Application", "chrome.exe")
	edgePath := filepath.Join(prog86, "Microsoft", "Edge", "Application", "msedge.exe")
	firefoxPath := filepath.Join(prog64, "Mozilla Firefox", "firefox.exe")
	for _, p := range []string{chromePath, edgePath, firefoxPath} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("exe"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	env := []string{
		"LOCALAPPDATA=" + localApp,
		"PROGRAMFILES(X86)=" + prog86,
		"PROGRAMFILES=" + prog64,
	}

	gotEdge, err := pickWindowsAgentBrowser("", env, "MSEdgeHTM")
	if err != nil || gotEdge.Name != "Edge" || gotEdge.Executable != edgePath {
		t.Fatalf("default MSEdgeHTM picked %+v err=%v", gotEdge, err)
	}
	gotChrome, err := pickWindowsAgentBrowser("", env, "ChromeHTML")
	if err != nil || gotChrome.Name != "Chrome" || gotChrome.Executable != chromePath {
		t.Fatalf("default ChromeHTML picked %+v err=%v", gotChrome, err)
	}
	gotFirefox, err := pickWindowsAgentBrowser("org.mozilla.firefox", env, "MSEdgeHTM")
	if err != nil || gotFirefox.Name != "Firefox" || gotFirefox.Executable != firefoxPath {
		t.Fatalf("explicit firefox picked %+v err=%v", gotFirefox, err)
	}

	// Verify command-line flags never expose remote debugging.
	chromeArgs := windowsAgentBrowserArgs(gotChrome, "Profile 2", "", "https://example.com/")
	if !slices.Contains(chromeArgs, "--disable-backgrounding-occluded-windows") ||
		!slices.Contains(chromeArgs, "--profile-directory=Profile 2") ||
		!slices.Contains(chromeArgs, "--new-window") {
		t.Fatalf("unexpected chrome args: %v", chromeArgs)
	}
	for _, arg := range chromeArgs {
		if strings.Contains(arg, "remote-debugging") {
			t.Fatalf("forbidden CDP flag in args: %v", chromeArgs)
		}
	}
	isolatedChromeArgs := windowsAgentBrowserArgs(gotChrome, "", `C:\state\agent-chrome`, "https://example.com/")
	if !slices.Contains(isolatedChromeArgs, `--user-data-dir=C:\state\agent-chrome`) ||
		!slices.Contains(isolatedChromeArgs, "--disable-backgrounding-occluded-windows") ||
		!slices.Contains(isolatedChromeArgs, "--mute-audio") ||
		!slices.Contains(isolatedChromeArgs, "--new-window") {
		t.Fatalf("unexpected isolated chrome args: %v", isolatedChromeArgs)
	}
	ffArgs := windowsAgentBrowserArgs(gotFirefox, "", "", "https://example.com/")
	if !slices.Equal(ffArgs, []string{"--new-window", "https://example.com/"}) {
		t.Fatalf("unexpected firefox args: %v", ffArgs)
	}
	ffIsolatedArgs := windowsAgentBrowserArgs(gotFirefox, "", `C:\state\agent-firefox`, "https://example.com/")
	if !slices.Equal(ffIsolatedArgs, []string{"-profile", `C:\state\agent-firefox`, "-no-remote", "--new-window", "https://example.com/"}) {
		t.Fatalf("unexpected isolated firefox args: %v", ffIsolatedArgs)
	}

	// Verify Local State last_used profile parsing.
	userData := filepath.Join(localApp, "Google", "Chrome", "User Data")
	if err := os.MkdirAll(userData, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userData, "Local State"), []byte(`{"profile":{"last_used":"Profile 3"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if prof := windowsBrowserLastUsedProfile(userData); prof != "Profile 3" {
		t.Fatalf("profile=%q, want Profile 3", prof)
	}

	// Verify window matching uses process/app name only, never window title.
	editorWin := listedWindowWithPID{
		listedWindow: listedWindow{AppName: "Code", Title: "agent_chrome.go - Visual Studio Code"},
		App:          "Code.exe",
	}
	chromeWin := listedWindowWithPID{
		listedWindow: listedWindow{AppName: "Google Chrome", Title: "New Tab"},
		App:          "chrome.exe",
	}
	if windowsMatchesBrowser(editorWin, gotChrome) {
		t.Fatal("windowsMatchesBrowser matched an editor window by title")
	}
	if !windowsMatchesBrowser(chromeWin, gotChrome) {
		t.Fatal("windowsMatchesBrowser failed to match chrome.exe")
	}
}

func TestLinuxAgentBrowserLaunchPacingBlockerAndSiteLock(t *testing.T) {
	pause := agentChromePause
	agentChromePause = func() time.Duration { return 0 }
	t.Cleanup(func() { agentChromePause = pause })

	binDir := t.TempDir()
	fakeChrome := filepath.Join(binDir, "chromium")
	if err := os.WriteFile(fakeChrome, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	var launchedExe string
	var launchedArgs []string
	origLaunch := linuxAgentBrowserLaunch
	linuxAgentBrowserLaunch = func(exe string, args []string, _ []string) error {
		launchedExe = exe
		launchedArgs = slices.Clone(args)
		return nil
	}
	t.Cleanup(func() { linuxAgentBrowserLaunch = origLaunch })

	m := &Manager{
		options: Options{StateDirectory: t.TempDir()},
		env:     []string{"PATH=" + binDir},
	}
	op := &operation{manager: m}

	// Constructed search URL is refused with COMPUTER_DEEPLINK_BLOCKED before launching anything.
	if _, err := op.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"urls":["https://www.example.com/search?q=kettle"]}`)); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_DEEPLINK_BLOCKED") {
		t.Fatalf("expected COMPUTER_DEEPLINK_BLOCKED, got %v", err)
	}
	if launchedExe != "" {
		t.Fatalf("browser launched despite search deep-link refusal: %s", launchedExe)
	}

	// Valid homepage launches without CDP and switches Operation to paced mode.
	raw, err := op.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"urls":["https://www.example.com/"]}`))
	if err != nil {
		t.Fatalf("launchLinuxAgentBrowser failed: %v", err)
	}
	if launchedExe == "" || !slices.Contains(launchedArgs, "--disable-backgrounding-occluded-windows") || !slices.Contains(launchedArgs, "--new-window") {
		t.Fatalf("unexpected launch: exe=%q args=%v", launchedExe, launchedArgs)
	}
	for _, arg := range launchedArgs {
		if strings.Contains(arg, "remote-debugging") {
			t.Fatalf("forbidden CDP flag in linux args: %v", launchedArgs)
		}
	}
	if !strings.Contains(string(raw), "unattended/Xvfb") || !op.linuxAgentBrowser {
		t.Fatalf("unexpected receipt or state: linuxAgentBrowser=%v raw=%s", op.linuxAgentBrowser, raw)
	}

	// Site-lock blocks Playwright/CDP browser_navigate AND open_url for the watched site.
	if err := op.refuseBrowserOnChromeSite("browser_navigate", json.RawMessage(`{"url":"https://www.example.com/item/1"}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_BROWSER_REFUSED") {
		t.Fatalf("expected site-lock on browser_navigate, got %v", err)
	}
	if err := op.refuseOtherBrowserOnChromeSite([]string{"https://sub.example.com/"}); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_BROWSER_REFUSED") {
		t.Fatalf("expected site-lock on open_url, got %v", err)
	}

	// Reporting a rate_limited blocker stops this task and puts the domain on cooldown for other tasks.
	if _, err := op.reportBlocker(json.RawMessage(`{"kind":"rate_limited","url":"https://www.example.com/feed"}`)); err != nil {
		t.Fatalf("reportBlocker failed: %v", err)
	}
	if _, err := op.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("expected COMPUTER_SITE_BLOCKED after report_blocker, got %v", err)
	}
	other := &operation{manager: m}
	if _, err := other.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"urls":["https://shop.example.com/"]}`)); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_COOLDOWN") {
		t.Fatalf("expected COMPUTER_SITE_COOLDOWN for other task, got %v", err)
	}
}

func TestWindowsListAllWindowsRejectsErrorsAndMissingList(t *testing.T) {
	runWithReply := func(t *testing.T, reply any) ([]listedWindowWithPID, error) {
		t.Helper()
		clientEnd, driverEnd := net.Pipe()
		client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
		go client.read()
		t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
		go func() {
			dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
			var req struct{ ID uint64 }
			if dec.Decode(&req) == nil {
				_ = enc.Encode(map[string]any{"id": req.ID, "result": reply})
			}
		}()
		c := &cuaSession{client: client}
		return c.listAllWindows(t.Context())
	}

	if _, err := runWithReply(t, map[string]any{"isError": true, "structuredContent": map[string]any{"windows": []any{}}}); err == nil {
		t.Fatal("listAllWindows accepted isError=true")
	}
	if _, err := runWithReply(t, map[string]any{"structuredContent": map[string]any{}}); err == nil {
		t.Fatal("listAllWindows accepted missing windows array")
	}
	if wins, err := runWithReply(t, map[string]any{"structuredContent": map[string]any{"windows": []any{}}}); err != nil || len(wins) != 0 {
		t.Fatalf("listAllWindows rejected valid empty windows list: wins=%v err=%v", wins, err)
	}
}

func TestParseWindowsAndLinuxEverydayBrowserProcesses(t *testing.T) {
	// Single matching Windows browser process (case-insensitive image name).
	pid, cmd := findWindowsEverydayBrowserProcess("chrome.exe", []windowsProcessInfo{
		{PID: 101, Name: "Chrome.EXE", Command: `"C:\Program Files\Google\Chrome\Application\chrome.exe"`},
	})
	if pid != 101 || !strings.Contains(cmd, "chrome.exe") {
		t.Fatalf("single row: pid=%d cmd=%q", pid, cmd)
	}
	// Multiple rows: skips unrelated processes, invalid PIDs, empty commands, renderers, and isolated profiles.
	pid, cmd = findWindowsEverydayBrowserProcess("chrome.exe", []windowsProcessInfo{
		{PID: 200, Name: "msedge.exe", Command: `msedge.exe`},
		{PID: 0, Name: "chrome.exe", Command: `chrome.exe`},
		{PID: 204, Name: "chrome.exe", Command: `   `},
		{PID: 201, Name: "chrome.exe", Command: `chrome.exe --type=renderer`},
		{PID: 202, Name: "chrome.exe", Command: `chrome.exe --user-data-dir=C:\state\agent-chrome`},
		{PID: 203, Name: "CHROME.EXE", Command: `chrome.exe --disable-backgrounding-occluded-windows`},
	})
	if pid != 203 || !strings.Contains(cmd, "--disable-backgrounding-occluded-windows") {
		t.Fatalf("filtered rows: pid=%d cmd=%q", pid, cmd)
	}
	if pid, _ := findWindowsEverydayBrowserProcess("chrome.exe", nil); pid != 0 {
		t.Fatalf("empty snapshot gave pid=%d", pid)
	}

	// Linux ps output parsing.
	psOut := strings.Join([]string{
		"100 /usr/bin/chromium --type=renderer",
		"101 /usr/bin/chromium --user-data-dir=/tmp/isolated",
		"102 /usr/bin/google-chrome-stable --enable-features=Foo",
	}, "\n")
	pid, cmd = parseLinuxEverydayBrowserProcesses(psOut)
	if pid != 102 || !strings.Contains(cmd, "google-chrome-stable") {
		t.Fatalf("linux ps: pid=%d cmd=%q", pid, cmd)
	}
}

func TestLaunchWindowsAgentBrowserIsolatedFallbackAndFirefoxProfile(t *testing.T) {
	pause := agentChromePause
	agentChromePause = func() time.Duration { return 0 }
	t.Cleanup(func() { agentChromePause = pause })

	root := t.TempDir()
	localApp := filepath.Join(root, "Local")
	prog64 := filepath.Join(root, "PF64")
	chromePath := filepath.Join(localApp, "Google", "Chrome", "Application", "chrome.exe")
	firefoxPath := filepath.Join(prog64, "Mozilla Firefox", "firefox.exe")
	for _, p := range []string{chromePath, firefoxPath} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("exe"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	env := []string{"LOCALAPPDATA=" + localApp, "PROGRAMFILES=" + prog64}

	runCase := func(t *testing.T, selector string, runningPID int, runningCmd string, inspectErr error, appName string) ([]string, string, string) {
		t.Helper()
		stateDir := t.TempDir()
		var launchedArgs []string
		origLaunch := windowsAgentBrowserLaunch
		windowsAgentBrowserLaunch = func(_ string, args []string, _ []string) error {
			launchedArgs = slices.Clone(args)
			return nil
		}
		t.Cleanup(func() { windowsAgentBrowserLaunch = origLaunch })

		var seenEnv []string
		origInspect := windowsEverydayBrowserPID
		windowsEverydayBrowserPID = func(_ context.Context, _ windowsAgentBrowser, passedEnv []string) (int, string, error) {
			seenEnv = slices.Clone(passedEnv)
			return runningPID, runningCmd, inspectErr
		}
		t.Cleanup(func() { windowsEverydayBrowserPID = origInspect })

		clientEnd, driverEnd := net.Pipe()
		client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
		go client.read()
		t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
		go func() {
			dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
			callNum := 0
			for {
				var req struct{ ID uint64 }
				if dec.Decode(&req) != nil {
					return
				}
				callNum++
				windows := []map[string]any{}
				if callNum >= 2 {
					windows = append(windows, map[string]any{"pid": 555, "window_id": 88, "title": "Example", "app_name": appName, "app": appName, "is_on_screen": true})
				}
				_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"structuredContent": map[string]any{"windows": windows}}})
			}
		}()

		m := &Manager{options: Options{StateDirectory: stateDir}, env: env}
		op := &operation{manager: m}
		c := &cuaSession{op: op, client: client}
		raw, err := c.launchWindowsAgentBrowser(t.Context(), selector, []string{"https://example.com/"})
		if err != nil {
			t.Fatalf("launchWindowsAgentBrowser(%q): %v", selector, err)
		}
		if !c.hasWinKnown(555.0) || !c.winKnown[555][88] {
			t.Fatalf("launchWindowsAgentBrowser(%q) must seed winKnown baseline for pid 555 window 88, got %+v", selector, c.winKnown)
		}
		if selector == "chrome" && len(seenEnv) == 0 {
			t.Fatal("windowsEverydayBrowserPID did not receive manager env")
		}
		if got := m.DomainRoute("", "", "https://example.com/path"); got != domainRouteHumanlike {
			t.Fatalf("DomainRoute = %q, want %q", got, domainRouteHumanlike)
		}
		return launchedArgs, string(raw), stateDir
	}

	// 1. Everyday Chrome running WITHOUT --disable-backgrounding-occluded-windows -> isolated zero-CDP profile.
	args, raw, stateDir := runCase(t, "chrome", 42, `chrome.exe`, nil, "chrome.exe")
	wantDir := filepath.Join(stateDir, "computer-tools", "agent-chrome")
	if !slices.Contains(args, "--user-data-dir="+wantDir) ||
		!slices.Contains(args, "--disable-backgrounding-occluded-windows") ||
		!strings.Contains(raw, `"isolated_profile":true`) ||
		!strings.Contains(raw, `"channel":"isolated_antibot"`) {
		t.Fatalf("isolated fallback failed: args=%v raw=%s", args, raw)
	}

	// 2. Process inspection error fails safe into the clean isolated zero-CDP profile.
	args, raw, stateDir = runCase(t, "chrome", 0, "", errors.New("powershell timeout"), "chrome.exe")
	wantErrDir := filepath.Join(stateDir, "computer-tools", "agent-chrome")
	if !slices.Contains(args, "--user-data-dir="+wantErrDir) ||
		!strings.Contains(raw, `"isolated_profile":true`) ||
		!strings.Contains(raw, `"channel":"isolated_antibot"`) {
		t.Fatalf("inspection error did not fail safe to isolated profile: args=%v raw=%s", args, raw)
	}

	// 3. Everyday Chrome running WITH --disable-backgrounding-occluded-windows -> everyday profile.
	args, raw, _ = runCase(t, "chrome", 42, `chrome.exe --disable-backgrounding-occluded-windows`, nil, "chrome.exe")
	if slices.ContainsFunc(args, func(a string) bool { return strings.HasPrefix(a, "--user-data-dir=") }) ||
		!strings.Contains(raw, `"isolated_profile":false`) ||
		!strings.Contains(raw, `"channel":"everyday_browser"`) {
		t.Fatalf("everyday chrome with flag failed: args=%v raw=%s", args, raw)
	}

	// 4. Firefox uses persistent -profile <dir> -no-remote and writes firefoxPrefs user.js.
	args, raw, stateDir = runCase(t, "firefox", 0, "", nil, "firefox.exe")
	ffDir := filepath.Join(stateDir, "computer-tools", "agent-firefox")
	if !slices.Equal(args, []string{"-profile", ffDir, "-no-remote", "--new-window", "https://example.com/"}) ||
		!strings.Contains(raw, `"isolated_profile":true`) {
		t.Fatalf("firefox isolated launch failed: args=%v raw=%s", args, raw)
	}
	if prefs, err := os.ReadFile(filepath.Join(ffDir, "user.js")); err != nil || !strings.Contains(string(prefs), "browser.aboutwelcome.enabled") {
		t.Fatalf("firefox user.js missing or invalid: err=%v", err)
	}
}

func TestLinuxAgentBrowserIsolatedFallbackAndFirefoxProfile(t *testing.T) {
	pause := agentChromePause
	agentChromePause = func() time.Duration { return 0 }
	t.Cleanup(func() { agentChromePause = pause })

	binDir := t.TempDir()
	for _, name := range []string{"chromium", "firefox"} {
		if err := os.WriteFile(filepath.Join(binDir, name), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	var launchedArgs []string
	origLaunch := linuxAgentBrowserLaunch
	linuxAgentBrowserLaunch = func(_ string, args []string, _ []string) error {
		launchedArgs = slices.Clone(args)
		return nil
	}
	t.Cleanup(func() { linuxAgentBrowserLaunch = origLaunch })

	// 1. Everyday Chromium running WITHOUT --disable-backgrounding-occluded-windows -> isolated agent-chrome.
	origInspect := linuxEverydayBrowserPID
	linuxEverydayBrowserPID = func(context.Context) (int, string, error) {
		return 88, "/usr/bin/chromium", nil
	}
	t.Cleanup(func() { linuxEverydayBrowserPID = origInspect })

	stateDir := t.TempDir()
	m := &Manager{options: Options{StateDirectory: stateDir}, env: []string{"PATH=" + binDir}}
	op := &operation{manager: m}
	raw, err := op.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"urls":["https://example.com/"]}`))
	if err != nil {
		t.Fatal(err)
	}
	wantDir := filepath.Join(stateDir, "computer-tools", "agent-chrome")
	if !slices.Contains(launchedArgs, "--user-data-dir="+wantDir) ||
		!slices.Contains(launchedArgs, "--disable-backgrounding-occluded-windows") ||
		!strings.Contains(string(raw), `"isolated_profile":true`) ||
		!strings.Contains(string(raw), `"channel":"isolated_antibot"`) {
		t.Fatalf("linux isolated fallback failed: args=%v raw=%s", launchedArgs, raw)
	}
	if got := m.DomainRoute("", "", "https://example.com/"); got != domainRouteHumanlike {
		t.Fatalf("DomainRoute = %q, want %q", got, domainRouteHumanlike)
	}

	// 2. Firefox uses -profile <dir> -no-remote and writes user.js.
	m2 := &Manager{options: Options{StateDirectory: t.TempDir()}, env: []string{"PATH=" + binDir}}
	op2 := &operation{manager: m2}
	raw2, err := op2.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"name":"firefox","urls":["https://example.org/"]}`))
	if err != nil {
		t.Fatal(err)
	}
	ffDir := filepath.Join(m2.options.StateDirectory, "computer-tools", "agent-firefox")
	if !slices.Equal(launchedArgs, []string{"-profile", ffDir, "-no-remote", "--new-window", "https://example.org/"}) ||
		!strings.Contains(string(raw2), `"isolated_profile":true`) {
		t.Fatalf("linux firefox isolated failed: args=%v raw=%s", launchedArgs, raw2)
	}
	if prefs, err := os.ReadFile(filepath.Join(ffDir, "user.js")); err != nil || !strings.Contains(string(prefs), "browser.aboutwelcome.enabled") {
		t.Fatalf("linux firefox user.js missing: err=%v", err)
	}

	// 3. Linux ps error fails safe into the clean isolated agent-chrome profile,
	//    and launchLinuxAgentBrowser invokes the X11 window readiness hook.
	linuxEverydayBrowserPID = func(context.Context) (int, string, error) {
		return 0, "", errors.New("ps unavailable")
	}
	waitCalled := false
	origWait := linuxAgentBrowserWaitWindow
	linuxAgentBrowserWaitWindow = func(_ context.Context, _ linuxAgentBrowser, _ map[string]bool, _ []string) error {
		waitCalled = true
		return nil
	}
	t.Cleanup(func() { linuxAgentBrowserWaitWindow = origWait })

	stateDir3 := t.TempDir()
	m3 := &Manager{options: Options{StateDirectory: stateDir3}, env: []string{"PATH=" + binDir}}
	op3 := &operation{manager: m3}
	raw3, err := op3.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"urls":["https://example.net/"]}`))
	if err != nil {
		t.Fatal(err)
	}
	wantErrDir := filepath.Join(stateDir3, "computer-tools", "agent-chrome")
	if !slices.Contains(launchedArgs, "--user-data-dir="+wantErrDir) || !strings.Contains(string(raw3), `"isolated_profile":true`) {
		t.Fatalf("linux ps error did not fail safe to isolated profile: args=%v raw=%s", launchedArgs, raw3)
	}
	if !waitCalled {
		t.Fatal("launchLinuxAgentBrowser did not call linuxAgentBrowserWaitWindow")
	}

	// 4. Failed window wait returns errOutcomeUnknown and must NOT flip
	//    op.linuxAgentBrowser=true or record Domain Route Memory.
	linuxAgentBrowserWaitWindow = func(_ context.Context, _ linuxAgentBrowser, _ map[string]bool, _ []string) error {
		return errors.New("window did not map")
	}
	m4 := &Manager{options: Options{StateDirectory: t.TempDir()}, env: []string{"PATH=" + binDir}}
	op4 := &operation{manager: m4}
	if _, err := op4.launchLinuxAgentBrowser(t.Context(), json.RawMessage(`{"agent_browser":true,"urls":["https://windowless.example.org/"]}`)); !errors.Is(err, errOutcomeUnknown) {
		t.Fatalf("expected errOutcomeUnknown on window wait failure, got %v", err)
	}
	if op4.linuxAgentBrowser {
		t.Fatal("failed Linux window wait still enabled op.linuxAgentBrowser")
	}
	if got := m4.DomainRoute("", "", "https://windowless.example.org/"); got != "" {
		t.Fatalf("failed Linux window wait still persisted DomainRoute = %q", got)
	}
}

func TestLinuxX11WindowReadinessPollingAndWmctrlParsing(t *testing.T) {
	wmctrlOut := strings.Join([]string{
		"0x01000001  0 gnome-terminal.Gnome-terminal host Terminal",
		"0x02000002  0 google-chrome.Google-chrome host Example",
		"0x03000003  0 Navigator.firefox host Mozilla Firefox",
	}, "\n")
	chromeIDs := parseWmctrlBrowserWindows(wmctrlOut, linuxAgentBrowser{Chromium: true})
	if !slices.Equal(chromeIDs, []string{"0x02000002"}) {
		t.Fatalf("parseWmctrlBrowserWindows(chromium) = %v, want [0x02000002]", chromeIDs)
	}
	ffIDs := parseWmctrlBrowserWindows(wmctrlOut, linuxAgentBrowser{Chromium: false})
	if !slices.Equal(ffIDs, []string{"0x03000003"}) {
		t.Fatalf("parseWmctrlBrowserWindows(firefox) = %v, want [0x03000003]", ffIDs)
	}

	origList := listLinuxWindows
	origPoll := linuxAgentBrowserWindowPoll
	origWait := linuxAgentBrowserWindowWait
	t.Cleanup(func() {
		listLinuxWindows = origList
		linuxAgentBrowserWindowPoll = origPoll
		linuxAgentBrowserWindowWait = origWait
	})
	linuxAgentBrowserWindowPoll = time.Millisecond
	linuxAgentBrowserWindowWait = time.Second

	// Polls until a new window beyond `before` maps.
	polls := 0
	listLinuxWindows = func(context.Context, linuxAgentBrowser, []string) ([]string, bool) {
		polls++
		if polls < 3 {
			return []string{"0x02000002"}, true
		}
		return []string{"0x02000002", "0x02000099"}, true
	}
	if err := waitLinuxAgentBrowserWindow(t.Context(), linuxAgentBrowser{Chromium: true}, map[string]bool{"0x02000002": true}, nil); err != nil {
		t.Fatalf("waitLinuxAgentBrowserWindow: %v", err)
	}
	if polls != 3 {
		t.Fatalf("polls = %d, want 3", polls)
	}

	// Returns nil immediately without blocking when no display tool is present.
	polls = 0
	listLinuxWindows = func(context.Context, linuxAgentBrowser, []string) ([]string, bool) {
		polls++
		return nil, false
	}
	if err := waitLinuxAgentBrowserWindow(t.Context(), linuxAgentBrowser{Chromium: true}, nil, nil); err != nil {
		t.Fatalf("headless no-tool wait returned error: %v", err)
	}
	if polls != 1 {
		t.Fatalf("headless no-tool polls = %d, want 1", polls)
	}

	// Returns an error when a display tool is active and no new window ever maps.
	linuxAgentBrowserWindowWait = 5 * time.Millisecond
	listLinuxWindows = func(context.Context, linuxAgentBrowser, []string) ([]string, bool) {
		return []string{"0x02000002"}, true
	}
	if err := waitLinuxAgentBrowserWindow(t.Context(), linuxAgentBrowser{Chromium: true}, map[string]bool{"0x02000002": true}, nil); err == nil {
		t.Fatal("expected error when display tool sees no new browser window")
	}
}

func TestCheckAgentBrowserURLDeepLinkGuard(t *testing.T) {
	for _, allowed := range []string{
		"https://x.com/",
		"https://x.com",
		"https://example.com/pricing",
		"https://github.com/openai/openai-node",
		"https://example.com/docs/getting-started",
		"https://x.com/openai",
		"https://x.com/openai/status/1234567890?s=20",
	} {
		if err := checkAgentBrowserURL(allowed, false); err != nil {
			t.Fatalf("checkAgentBrowserURL(%q, false) = %v, want nil", allowed, err)
		}
	}
	for _, blocked := range []string{
		"https://x.com/search?q=linger",
		"https://www.google.com/search?q=test",
		"https://example.com/s/Kyoto?adults=2",
		"https://x.com/explore",
		"https://x.com/hashtag/ai?f=live",
		"https://shop.example.com/?filter=instock",
		"https://blog.example.com/?s=kettle",
		"https://example.com/#%2Fsearch?q=linger",
		"https://example.com/#/search%3Fq%3Dlinger",
	} {
		err := checkAgentBrowserURL(blocked, false)
		if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_DEEPLINK_BLOCKED") {
			t.Fatalf("checkAgentBrowserURL(%q, false) = %v, want COMPUTER_DEEPLINK_BLOCKED", blocked, err)
		}
		if err := checkAgentBrowserURL(blocked, true); err != nil {
			t.Fatalf("checkAgentBrowserURL(%q, true) = %v, want nil with allowDeepLink", blocked, err)
		}
	}
	for _, invalid := range []string{
		"https://u@x.com/",
		"https://u@x.com/search?q=linger",
		"https://u:p@x.com/pricing",
		"ftp://x.com/",
		"",
	} {
		for _, allow := range []bool{false, true} {
			err := checkAgentBrowserURL(invalid, allow)
			if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "requires an http:// or https:// URL") {
				t.Fatalf("checkAgentBrowserURL(%q, %v) = %v, want invalid URL refusal", invalid, allow, err)
			}
		}
	}
	var linuxHasAllowDeepLink bool
	for _, item := range nativeLinuxTools() {
		if item.Name == "launch_app" && strings.Contains(string(item.InputSchema), `"allow_deep_link"`) && strings.Contains(item.Description, "COMPUTER_DEEPLINK_BLOCKED") {
			linuxHasAllowDeepLink = true
		}
	}
	if !linuxHasAllowDeepLink {
		t.Fatal("nativeLinuxTools() launch_app missing allow_deep_link schema property or COMPUTER_DEEPLINK_BLOCKED description")
	}
}
