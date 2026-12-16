package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestParseLSAppInfoExtractsBundleAndName(t *testing.T) {
	raw := `"CFBundleIdentifier"="com.apple.Safari"
"LSDisplayName"="Safari"
`
	bundle, name := parseLSAppInfo(raw)
	if bundle != "com.apple.Safari" || name != "Safari" {
		t.Fatalf("got (%q, %q), want (com.apple.Safari, Safari)", bundle, name)
	}
	pid, displayName := parseLSAppPIDAndName("pid = 512\n\"LSDisplayName\"=\"Google Chrome\"\n")
	if pid != 512 || displayName != "Google Chrome" {
		t.Fatalf("parseLSAppPIDAndName = (%d, %q)", pid, displayName)
	}
}

func TestPIDAppIdentityCachesAndHandlesPIDReuse(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})

	startTime := "Mon Nov 28 10:00:00 2026"
	appBundle := "com.apple.Safari"
	appName := "Safari"
	infoCalls := 0
	lookupPIDStart = func(_ context.Context, _ int) (string, error) {
		return startTime, nil
	}
	lookupPIDAppInfo = func(_ context.Context, _ int) (string, string, bool) {
		infoCalls++
		return appBundle, appName, true
	}

	b, n, ok := pidAppIdentity(context.Background(), 4242)
	if !ok || b != "com.apple.Safari" || n != "Safari" || infoCalls != 1 {
		t.Fatalf("first lookup: (%q, %q, %v) calls=%d", b, n, ok, infoCalls)
	}
	b, n, ok = pidAppIdentity(context.Background(), 4242)
	if !ok || b != "com.apple.Safari" || n != "Safari" || infoCalls != 1 {
		t.Fatalf("cached lookup: (%q, %q, %v) calls=%d", b, n, ok, infoCalls)
	}
	startTime = "Mon Nov 28 10:05:00 2026"
	appBundle = "com.apple.Notes"
	appName = "Notes"
	b, n, ok = pidAppIdentity(context.Background(), 4242)
	if !ok || b != "com.apple.Notes" || n != "Notes" || infoCalls != 2 {
		t.Fatalf("reused pid lookup: (%q, %q, %v) calls=%d", b, n, ok, infoCalls)
	}
}

func TestResolveAppTargetCoversAllCuaToolShapes(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origName := lookupAppBundleByName
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		lookupAppBundleByName = origName
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})

	lookupPIDStart = func(_ context.Context, _ int) (string, error) { return "t1", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 10:
			return "com.apple.Safari", "Safari", true
		case 15:
			return "com.apple.Notes", "Notes", true
		case 20:
			return "com.apple.systempreferences", "System Settings", true
		default:
			return "", "", false
		}
	}
	lookupAppBundleByName = func(_ context.Context, name string) (string, string, bool) {
		if name == "Slack" {
			return "com.tinyspeck.slackmacgap", "Slack", true
		}
		return "", "", false
	}

	op := &operation{}
	op.reads.observe(cuaRead(t, "window_id=7 pid=10 snapshot_id=s1\n- [1] AXButton \"Go\"", map[string]string{"snapshot_id": "s1"}))

	// launch_app by bundle_id
	if got := op.resolveAppTarget(context.Background(), "launch_app", json.RawMessage(`{"bundle_id":"com.apple.Notes","name":"Notes"}`)); got == nil || got.BundleID != "com.apple.Notes" || got.App != "Notes" {
		t.Fatalf("launch_app bundle_id = %+v", got)
	}
	// launch_app by name
	if got := op.resolveAppTarget(context.Background(), "launch_app", json.RawMessage(`{"name":"Slack"}`)); got == nil || got.BundleID != "com.tinyspeck.slackmacgap" || got.App != "Slack" {
		t.Fatalf("launch_app name = %+v", got)
	}
	// pid
	if got := op.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"pid":10}`)); got == nil || got.BundleID != "com.apple.Safari" {
		t.Fatalf("pid = %+v", got)
	}
	// element_token
	if got := op.resolveAppTarget(context.Background(), "click", json.RawMessage(`{"element_token":"s1:1"}`)); got == nil || got.BundleID != "com.apple.Safari" {
		t.Fatalf("element_token = %+v", got)
	}
	// run_actions prioritizes protected app over benign step
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10},{"tool":"click","pid":20}]}`)); got == nil || got.BundleID != "com.apple.systempreferences" {
		t.Fatalf("run_actions protected = %+v", got)
	}
	// run_actions rejects mixed unapproved apps so only one app cannot hide another
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10},{"tool":"click","pid":15}]}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_MULTI_APP_BATCH") {
		t.Fatalf("run_actions multi-app = %+v", got)
	}
	// run_actions rejects mixed resolved + unresolved step (fail closed)
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10},{"tool":"click","pid":999}]}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_TARGET_REQUIRED") {
		t.Fatalf("run_actions unresolved mix = %+v", got)
	}
	// run_actions with single unapproved app across multiple steps returns that app
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10},{"tool":"type_text","pid":10}]}`)); got == nil || got.BundleID != "com.apple.Safari" || got.DenyReason != "" {
		t.Fatalf("run_actions single app = %+v", got)
	}
	// run_script args.bundle_id
	if got := op.resolveAppTarget(context.Background(), "run_script", json.RawMessage(`{"args":{"bundle_id":"com.apple.Notes","app":"Notes"},"script":"return 1"}`)); got == nil || got.BundleID != "com.apple.Notes" {
		t.Fatalf("run_script args = %+v", got)
	}
	// run_script literal getApp("com.apple.Notes")
	if got := op.resolveAppTarget(context.Background(), "run_script", json.RawMessage(`{"script":"const app = cua.getApp('com.apple.Notes');"}`)); got == nil || got.BundleID != "com.apple.Notes" {
		t.Fatalf("run_script literal = %+v", got)
	}
	// run_script referencing multiple unapproved apps is rejected
	if got := op.resolveAppTarget(context.Background(), "run_script", json.RawMessage(`{"script":"cua.getApp('com.apple.Safari'); cua.getApp('com.apple.Notes');"}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_MULTI_APP_SCRIPT") {
		t.Fatalf("run_script multi-app = %+v", got)
	}
	// run_script with no target and no approved apps refuses upfront rather than empty allowlist
	if got := op.resolveAppTarget(context.Background(), "run_script", json.RawMessage(`{"script":"return 1;"}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_TARGET_REQUIRED") {
		t.Fatalf("run_script targetless = %+v", got)
	}
}

func TestResolveAppTargetBlocksWindowOwnershipAndRerouteBypasses(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origWinOwner := lookupWindowOwnerPID
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		lookupWindowOwnerPID = origWinOwner
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
		windowOwnerCacheMu.Lock()
		windowOwnerCache = map[int]cachedWindowOwner{}
		windowOwnerCacheMu.Unlock()
	})

	lookupPIDStart = func(_ context.Context, _ int) (string, error) { return "t-win", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 10:
			return "com.apple.Safari", "Safari", true
		case 15:
			return "com.apple.Notes", "Notes", true
		case 20:
			return "com.apple.keychainaccess", "Keychain Access", true
		default:
			return "", "", false
		}
	}
	lookupWindowOwnerPID = func(_ context.Context, windowID int) (int, bool, error) {
		switch windowID {
		case 101:
			return 10, true, nil
		case 201:
			return 20, true, nil
		case 777:
			return 0, false, errors.New("windowserver unavailable")
		default:
			return 0, false, nil
		}
	}

	op := &operation{}
	op.reads.observe(cuaRead(t, "window_id=7 pid=10 snapshot_id=s1\n- [1] AXButton \"Go\"", map[string]string{"snapshot_id": "s1"}))

	// window_id-only resolves to the owning app (catching protected apps).
	if got := op.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"window_id":201}`)); got == nil || got.BundleID != "com.apple.keychainaccess" {
		t.Fatalf("window_id-only protected = %+v, want com.apple.keychainaccess", got)
	}
	// Approved pid paired with another app's window_id (or camelCase windowId) is denied.
	for _, raw := range []string{
		`{"pid":10,"window_id":201}`,
		`{"pid":10,"windowId":201}`,
	} {
		if got := op.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(raw)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_WINDOW_MISMATCH") {
			t.Fatalf("mismatched %s = %+v, want COMPUTER_WINDOW_MISMATCH", raw, got)
		}
	}
	// Unknown window_id without pid fails closed.
	if got := op.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"window_id":99999}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_TARGET_REQUIRED") {
		t.Fatalf("unknown window_id-only = %+v, want COMPUTER_TARGET_REQUIRED", got)
	}
	// Lookup failure on an unobserved window_id fails closed.
	if got := op.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"pid":10,"window_id":777}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_WINDOW_MISMATCH") {
		t.Fatalf("lookup error window_id = %+v, want COMPUTER_WINDOW_MISMATCH", got)
	}
	// Matching pid + window_id resolves cleanly.
	if got := op.resolveAppTarget(context.Background(), "click", json.RawMessage(`{"pid":10,"window_id":101}`)); got == nil || got.BundleID != "com.apple.Safari" || got.DenyReason != "" {
		t.Fatalf("matching pid+window_id = %+v, want Safari", got)
	}
	// Observed (pid, window_id) pair in op.reads succeeds without re-querying.
	if got := op.resolveAppTarget(context.Background(), "click", json.RawMessage(`{"pid":10,"window_id":7}`)); got == nil || got.BundleID != "com.apple.Safari" || got.DenyReason != "" {
		t.Fatalf("observed pid+window_id = %+v, want Safari", got)
	}
	// Conflicting element_token pid vs step pid is denied.
	if got := op.resolveAppTarget(context.Background(), "click", json.RawMessage(`{"pid":15,"element_token":"s1:1"}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_WINDOW_MISMATCH") {
		t.Fatalf("token/pid mismatch = %+v, want COMPUTER_WINDOW_MISMATCH", got)
	}
	// Desktop scope and explicit reroute fields on direct steps are denied.
	for _, raw := range []string{
		`{"pid":10,"scope":"desktop"}`,
		`{"pid":10,"app":"Keychain Access"}`,
		`{"pid":10,"bundle_id":"com.apple.keychainaccess"}`,
		`{"pid":10,"bundleId":"com.apple.keychainaccess"}`,
		`{"pid":10,"target":{"pid":20}}`,
	} {
		if got := op.resolveAppTarget(context.Background(), "click", json.RawMessage(raw)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_TARGET_REQUIRED") {
			t.Fatalf("reroute/scope %s = %+v, want COMPUTER_TARGET_REQUIRED", raw, got)
		}
	}
	if got := op.resolveAppTarget(context.Background(), "click", json.RawMessage(`{"pid":10,"scope":"window"}`)); got == nil || got.BundleID != "com.apple.Safari" || got.DenyReason != "" {
		t.Fatalf("explicit window scope = %+v, want Safari", got)
	}

	// run_actions must inspect read even when read omits pid and element_token.
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10}],"read":{"window_id":201}}`)); got == nil || got.BundleID != "com.apple.keychainaccess" {
		t.Fatalf("run_actions read protected window_id = %+v, want com.apple.keychainaccess", got)
	}
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10}],"read":{"pid":10,"window_id":201}}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_WINDOW_MISMATCH") {
		t.Fatalf("run_actions read mismatch = %+v, want COMPUTER_WINDOW_MISMATCH", got)
	}
	if got := op.resolveAppTarget(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":10}],"read":{"app":"Keychain Access"}}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_TARGET_REQUIRED") {
		t.Fatalf("run_actions read reroute = %+v, want COMPUTER_TARGET_REQUIRED", got)
	}

	// run_script args window ownership checks propagate mismatches and protected targets.
	if got := op.resolveAppTarget(context.Background(), "run_script", json.RawMessage(`{"args":{"pid":10,"window_id":201},"script":"return 1"}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_WINDOW_MISMATCH") {
		t.Fatalf("run_script args window mismatch = %+v, want COMPUTER_WINDOW_MISMATCH", got)
	}
	if got := op.resolveAppTarget(context.Background(), "run_script", json.RawMessage(`{"args":{"window_id":201},"script":"return 1"}`)); got == nil || got.BundleID != "com.apple.keychainaccess" {
		t.Fatalf("run_script args protected window = %+v, want com.apple.keychainaccess", got)
	}

	// run_script script_file body is scanned for literal getApp targets too.
	skillDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("# test skill\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(skillDir, "read.js")
	if err := os.WriteFile(scriptPath, []byte(`const app = await cua.getApp("com.apple.systempreferences"); return app;`), 0o600); err != nil {
		t.Fatal(err)
	}
	rawScriptFile, _ := json.Marshal(map[string]any{"script_file": scriptPath})
	if got := op.resolveAppTarget(context.Background(), "run_script", rawScriptFile); got == nil || got.BundleID != "com.apple.systempreferences" {
		t.Fatalf("run_script script_file protected = %+v, want com.apple.systempreferences", got)
	}

	if runtime.GOOS == "darwin" {
		origInstances := lookupBundleInstances
		origPIDWins := lookupPIDWindowIDs
		t.Cleanup(func() {
			lookupBundleInstances = origInstances
			lookupPIDWindowIDs = origPIDWins
		})
		lookupBundleInstances = func(_ context.Context, bundleID string) ([]int, []string) {
			if strings.EqualFold(bundleID, "com.apple.Safari") {
				return []int{10}, []string{"Safari"}
			}
			return nil, nil
		}
		lookupPIDWindowIDs = func(_ context.Context, pids []int) []int {
			if slices.Contains(pids, 10) {
				return []int{101, 102}
			}
			return nil
		}
		opReviewed := &operation{
			spec: provider.OperationSpec{PermissionReview: true, OperationKind: "run.start"},
		}
		opReviewed.reads.observe(cuaRead(t, "window_id=7 pid=10 snapshot_id=s1\n- [1] AXButton \"Go\"", map[string]string{"snapshot_id": "s1"}))
		allow := opReviewed.buildScriptAppAllowlist(context.Background(), json.RawMessage(`{"args":{"pid":10},"script":"return 1"}`))
		if allow == nil || !slices.Contains(allow.Windows, 7) || !slices.Contains(allow.Windows, 101) || !slices.Contains(allow.Windows, 102) {
			t.Fatalf("buildScriptAppAllowlist windows = %+v, want [7, 101, 102]", allow)
		}
	}
}

func TestResolveAppTargetForAgentBrowserAlwaysUsesRealBundle(t *testing.T) {
	origInstalled := agentBrowserInstalled
	origEveryday := everydayChromePID
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	t.Cleanup(func() {
		agentBrowserInstalled = origInstalled
		everydayChromePID = origEveryday
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})

	agentBrowserInstalled = func(b agentBrowser) bool {
		return b.Bundle == "com.google.Chrome" || b.Bundle == "com.apple.Safari"
	}
	op := &operation{}

	// Everyday Chrome already running without --disable-backgrounding-occluded-windows
	// still resolves to Google Chrome (never a virtual isolated bundle).
	everydayChromePID = func(context.Context) (int, string, error) {
		return 100, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", nil
	}
	if got := op.resolveAppTarget(context.Background(), "launch_app", json.RawMessage(`{"agent_browser":true,"urls":["https://www.example.com/"]}`)); got == nil || got.BundleID != "com.google.Chrome" || got.App != "Google Chrome" {
		t.Fatalf("running everyday chrome without occluded-windows flag = %+v", got)
	}

	// Everyday Chrome not running uses normal Google Chrome app approval.
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", nil }
	if got := op.resolveAppTarget(context.Background(), "launch_app", json.RawMessage(`{"agent_browser":true,"urls":["https://www.example.com/"]}`)); got == nil || got.BundleID != "com.google.Chrome" || got.App != "Google Chrome" {
		t.Fatalf("stopped everyday chrome = %+v", got)
	}

	// Everyday Chrome already running with the flag uses normal Google Chrome approval.
	everydayChromePID = func(context.Context) (int, string, error) {
		return 100, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --disable-backgrounding-occluded-windows", nil
	}
	if got := op.resolveAppTarget(context.Background(), "launch_app", json.RawMessage(`{"agent_browser":true,"bundle_id":"com.google.Chrome","urls":["https://www.example.com/"]}`)); got == nil || got.BundleID != "com.google.Chrome" || got.App != "Google Chrome" {
		t.Fatalf("running everyday chrome with flag = %+v", got)
	}

	// Explicit Edge, Firefox, and Safari all resolve to their real everyday bundle IDs.
	for _, tc := range []struct {
		bundle string
		app    string
	}{
		{"com.microsoft.edgemac", "Microsoft Edge"},
		{"org.mozilla.firefox", "Firefox"},
		{"com.apple.Safari", "Safari"},
	} {
		args := json.RawMessage(`{"agent_browser":true,"bundle_id":"` + tc.bundle + `","urls":["https://www.example.com/"]}`)
		if got := op.resolveAppTarget(context.Background(), "launch_app", args); got == nil || got.BundleID != tc.bundle || got.App != tc.app {
			t.Fatalf("everyday browser %s = %+v, want %s/%s", tc.bundle, got, tc.bundle, tc.app)
		}
	}

	// Follow-up actions on browser PIDs resolve to the real browser bundle.
	lookupPIDStart = func(_ context.Context, _ int) (string, error) { return "t2", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 100:
			return "com.google.Chrome", "Google Chrome", true
		case 200:
			return "com.microsoft.edgemac", "Microsoft Edge", true
		default:
			return "", "", false
		}
	}
	opWithManager := &operation{manager: &Manager{}}
	if got := opWithManager.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"pid":200}`)); got == nil || got.BundleID != "com.microsoft.edgemac" || got.App != "Microsoft Edge" {
		t.Fatalf("edge pid = %+v", got)
	}
	if got := opWithManager.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"pid":100}`)); got == nil || got.BundleID != "com.google.Chrome" || got.App != "Google Chrome" {
		t.Fatalf("everyday chrome pid = %+v", got)
	}
}

func TestGuardedScriptEnforcesApprovedAppsNamesAndReroutes(t *testing.T) {
	script := guardedScript("{}", "return cua.getApp('Google Chrome');", 0, 10, 10, &scriptAppAllowlist{
		PIDs:    []int{10, 11},
		Bundles: []string{"com.google.chrome"},
		Names:   []string{"google chrome"},
	})
	for _, want := range []string{
		"COMPUTER_APP_NOT_APPROVED",
		`{"10":true,"11":true}`,
		`{"com.google.chrome":true}`,
		`{"google chrome":true}`,
		"checkReroute",
		"checkAppCall(k, c, o)",
		"checkAppResult",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("guardedScript missing %q:\n%s", want, script)
		}
	}
}

func TestTrackActiveWindowSeparatesBrowserBundles(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})

	stateDir := t.TempDir()
	m, err := New(Options{StateDirectory: stateDir})
	if err != nil {
		t.Fatal(err)
	}

	lookupPIDStart = func(_ context.Context, _ int) (string, error) { return "t-track", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 100:
			return "com.google.Chrome", "Google Chrome", true
		case 200:
			return "com.microsoft.edgemac", "Microsoft Edge", true
		default:
			return "", "", false
		}
	}

	var cancelledChrome, cancelledEdge atomic.Bool
	opChrome := &operation{manager: m, cancel: func() { cancelledChrome.Store(true) }}
	opEdge := &operation{manager: m, cancel: func() { cancelledEdge.Store(true) }}
	sessionChrome := &cuaSession{op: opChrome}
	sessionEdge := &cuaSession{op: opEdge}

	ctx := context.Background()
	sessionChrome.trackActiveWindow(ctx, map[string]any{"pid": float64(100), "window_id": float64(501)})
	sessionEdge.trackActiveWindow(ctx, map[string]any{"pid": float64(200), "window_id": float64(601)})

	apps := m.ActiveComputerUseApps()
	if len(apps) != 2 {
		t.Fatalf("active apps = %+v, want 2", apps)
	}
	if apps[0].BundleID != "com.google.Chrome" || apps[0].AppName != "Google Chrome" || apps[0].PID != 100 || !slices.Equal(apps[0].WindowIDs, []uint32{501}) {
		t.Fatalf("apps[0] = %+v, want Chrome", apps[0])
	}
	if apps[1].BundleID != "com.microsoft.edgemac" || apps[1].AppName != "Microsoft Edge" || apps[1].PID != 200 || !slices.Equal(apps[1].WindowIDs, []uint32{601}) {
		t.Fatalf("apps[1] = %+v, want Edge", apps[1])
	}

	m.StopComputerUseApp("com.microsoft.edgemac", 200)
	if !cancelledEdge.Load() {
		t.Fatal("Edge operation was not cancelled")
	}
	if cancelledChrome.Load() {
		t.Fatal("Chrome operation was unexpectedly cancelled")
	}
	remaining := m.ActiveComputerUseApps()
	if len(remaining) != 1 || remaining[0].BundleID != "com.google.Chrome" || remaining[0].PID != 100 {
		t.Fatalf("remaining apps = %+v, want Chrome only", remaining)
	}
}

func TestScriptAllowlistExcludesManagedBrowserProfiles(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin-only script allowlist test")
	}
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origInstances := lookupBundleInstances
	origWinIDs := lookupPIDWindowIDs
	origCmdArgs := lookupPIDCommandArgs
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		lookupBundleInstances = origInstances
		lookupPIDWindowIDs = origWinIDs
		lookupPIDCommandArgs = origCmdArgs
	})

	stateDir := t.TempDir()
	managedProfileDir := filepath.Join(stateDir, "computer-tools", "browser-profiles", "agent-b-hash")

	lookupPIDStart = func(_ context.Context, _ int) (string, error) { return "t-iso", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 1000, 3000:
			return "com.google.Chrome", "Google Chrome", true
		case 500:
			return "com.apple.TextEdit", "TextEdit", true
		default:
			return "", "", false
		}
	}
	lookupBundleInstances = func(_ context.Context, bundle string) ([]int, []string) {
		if strings.EqualFold(bundle, "com.google.Chrome") {
			return []int{1000, 3000}, []string{"Google Chrome"}
		}
		if strings.EqualFold(bundle, "com.apple.TextEdit") {
			return []int{500}, []string{"TextEdit"}
		}
		return nil, nil
	}
	lookupPIDWindowIDs = func(_ context.Context, pids []int) []int {
		var wins []int
		for _, p := range pids {
			wins = append(wins, p*10)
		}
		return wins
	}
	lookupPIDCommandArgs = func(_ context.Context, pid int) (string, error) {
		if pid == 3000 {
			return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=" + managedProfileDir, nil
		}
		return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", nil
	}

	m := &Manager{options: Options{StateDirectory: stateDir}}
	fix := newUIRuntimeDriverFixture(t, true, "computer", []string{"list_windows"}, nil)
	clearRev, revErr := fix.set.RegisterToolReviewer(&permission.Reviewer{
		ApprovedComputerApps: map[string]bool{
			"com.google.chrome":  true,
			"com.apple.textedit": true,
		},
	})
	if revErr != nil {
		t.Fatal(revErr)
	}
	defer clearRev()
	op := &operation{
		manager: m,
		spec:    provider.OperationSpec{PermissionReview: true, OperationKind: "run.start"},
		set:     fix.set,
	}

	// Direct targeting of another Agent's managed browser-profiles Chrome must be refused.
	if got := op.resolveAppTarget(context.Background(), "get_window_state", json.RawMessage(`{"pid":3000}`)); got == nil || !strings.Contains(got.DenyReason, "COMPUTER_TARGET_MANAGED_BROWSER") {
		t.Fatalf("expected managed browser-profiles pid refusal, got %+v", got)
	}

	// run_script allowlist includes everyday Chrome (1000) and TextEdit (500)
	// and excludes managed Playwright profile (3000).
	allow := op.buildScriptAppAllowlist(context.Background(), json.RawMessage(`{"args":{"pid":1000},"script":"return 1"}`))
	if allow == nil {
		t.Fatal("expected non-nil allowlist")
	}
	if !slices.Contains(allow.PIDs, 1000) || !slices.Contains(allow.PIDs, 500) {
		t.Fatalf("expected everyday Chrome and TextEdit PIDs, got %+v", allow.PIDs)
	}
	if slices.Contains(allow.PIDs, 3000) {
		t.Fatalf("must exclude managed profile (3000) PID from allowlist, got %+v", allow.PIDs)
	}
	if slices.Contains(allow.Windows, 30000) {
		t.Fatalf("must exclude managed profile window ID from allowlist, got %+v", allow.Windows)
	}
}
