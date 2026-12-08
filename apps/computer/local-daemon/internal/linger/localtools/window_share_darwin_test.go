//go:build darwin

package localtools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestWindowShareWatcherMultiWindowAndStopControls(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "commands.log")
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share.sh")
	script := `#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + logPath + `"
  case "$line" in
    *watch*99*)
      printf '{"stopped_by_user":99,"pid":202,"bundle_id":"com.apple.Safari"}\n'
      ;;
    *stop_all*)
      printf '{"stopped_by_user":77,"pid":303,"bundle_id":"com.apple.finder"}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan windowShareStoppedEvent, 2)
	watcher := newWindowShareWatcher(scriptPath, func(event windowShareStoppedEvent) {
		stopped <- event
	})
	defer watcher.close()

	// Multi-window watch keeps both windows active simultaneously without stopping the first.
	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
	watcher.watchWindow(43, 101, "Notes", "com.apple.Notes")
	watcher.watchWindow(99, 202, "Safari", "com.apple.Safari")

	select {
	case got := <-stopped:
		if got.WindowID != 99 || got.PID != 202 || got.BundleID != "com.apple.Safari" || !got.StoppedByUser {
			t.Fatalf("stopped event = %+v, want window 99 pid 202 com.apple.Safari StoppedByUser=true", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stopped_by_user callback")
	}

	watcher.stopApp("com.apple.Notes", 101)
	watcher.watchWindow(77, 303, "Finder", "com.apple.finder")
	watcher.stopAll()
	select {
	case got := <-stopped:
		if got.WindowID != 77 {
			t.Fatalf("stop_all ack = %+v, want window 77", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fake helper to flush stop_all")
	}
	watcher.close()

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 6 {
		t.Fatalf("commands (%d) = %q, want 6 commands", len(lines), lines)
	}
	var first map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &first); err != nil {
		t.Fatal(err)
	}
	if first["watch"] != float64(42) || first["pid"] != float64(101) || first["app_name"] != "Notes" || first["bundle_id"] != "com.apple.Notes" {
		t.Fatalf("first command = %v", first)
	}
	// Second window must not stop window 42.
	if strings.Contains(lines[1], `"stop"`) {
		t.Fatalf("second command unexpectedly stopped previous window: %q", lines[1])
	}
	if !strings.Contains(lines[3], `"stop_app"`) || !strings.Contains(lines[3], `"com.apple.Notes"`) {
		t.Fatalf("fourth command = %q, want stop_app for com.apple.Notes", lines[3])
	}
	if lines[5] != `{"stop_all":true}` {
		t.Fatalf("sixth command = %q, want stop_all", lines[5])
	}
}

func TestDiscoverWindowShareHelperPrefersAppBundle(t *testing.T) {
	dir := t.TempDir()
	sibling := filepath.Join(dir, "linger-window-share")
	if err := os.WriteFile(sibling, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := discoverWindowShareHelperInDir(dir); got != sibling {
		t.Fatalf("fallback helper = %q, want %q", got, sibling)
	}
	bundled := filepath.Join(dir, "LingerWindowShare.app", "Contents", "MacOS", "linger-window-share")
	if err := os.MkdirAll(filepath.Dir(bundled), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bundled, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := discoverWindowShareHelperInDir(dir); got != bundled {
		t.Fatalf("preferred helper = %q, want %q", got, bundled)
	}
}

func TestDiscoverWindowShareHelperFallsBackToShellComputerDir(t *testing.T) {
	resourcesRoot := t.TempDir()
	shellToolsDir := filepath.Join(resourcesRoot, "cli", "computer-tools")
	if err := os.MkdirAll(shellToolsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bundled := filepath.Join(resourcesRoot, "computer", "LingerWindowShare.app", "Contents", "MacOS", "linger-window-share")
	if err := os.MkdirAll(filepath.Dir(bundled), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bundled, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	v2DaemonExe := filepath.Join(t.TempDir(), "store", "backend", "backend-darwin-arm64-abc", "computer-daemon", "linger-computer-daemon")
	if err := os.MkdirAll(filepath.Dir(v2DaemonExe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(v2DaemonExe, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("LINGER_COMPUTER_TOOLS_DIR", shellToolsDir)
	if got := discoverWindowShareHelperForExecutable(v2DaemonExe); got != bundled {
		t.Fatalf("V2 store fallback helper = %q, want %q", got, bundled)
	}
}

// TestWindowShareWatcherCloseHasNoWaitRace starts a tiny helper script and
// closes the watcher concurrently while watch/stop calls run, verifying under
// -race that cmd.Wait is called only once in readLoop.
func TestWindowShareWatcherCloseHasNoWaitRace(t *testing.T) {
	dir := t.TempDir()
	helper := filepath.Join(dir, "fake-window-share.sh")
	script := "#!/bin/sh\nwhile IFS= read -r line; do :; done\n"
	if err := os.WriteFile(helper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	watcher := newWindowShareWatcher(helper, nil)
	watcher.watchWindow(42, 100, "Notes", "com.apple.Notes")

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		watcher.watchWindow(43, 100, "Notes", "com.apple.Notes")
		watcher.stopWindow(43)
		watcher.stopAll()
	}()
	go func() {
		defer wg.Done()
		watcher.close()
	}()
	wg.Wait()
	// Repeated close is a safe no-op.
	watcher.close()
}

func TestTrackActiveWindowIsolatedChromeStopLeavesEverydayChromeInWindowShare(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origAgentPID := agentChromePID
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		agentChromePID = origAgentPID
		pidAppCacheMu.Lock()
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
		pidAppCacheMu.Unlock()
	})

	stateDir := t.TempDir()
	m, err := New(Options{StateDirectory: stateDir})
	if err != nil {
		t.Fatal(err)
	}
	isolatedDir := filepath.Join(stateDir, "computer-tools", "agent-chrome")

	lookupPIDStart = func(_ context.Context, _ int) (string, error) { return "t-share", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 100, 200:
			return "com.google.Chrome", "Google Chrome", true
		default:
			return "", "", false
		}
	}
	agentChromePID = func(_ context.Context, dir string) (int, string, error) {
		if dir == isolatedDir {
			return 200, "--user-data-dir=" + isolatedDir, nil
		}
		return 0, "", nil
	}

	logPath := filepath.Join(t.TempDir(), "commands.log")
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share.sh")
	script := `#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + logPath + `"
  case "$line" in
    *stop_app*)
      printf '{"stopped_by_user":601,"pid":200,"bundle_id":"com.heylinger.isolated-antibot-browser"}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ack := make(chan windowShareStoppedEvent, 1)
	watcher := newWindowShareWatcher(scriptPath, func(event windowShareStoppedEvent) {
		ack <- event
	})
	defer watcher.close()

	op := &operation{manager: m}
	session := &cuaSession{op: op, windowShare: watcher}
	op.cua = session

	ctx := context.Background()
	session.trackActiveWindow(ctx, map[string]any{"pid": float64(200), "window_id": float64(601)})
	session.trackActiveWindow(ctx, map[string]any{"pid": float64(100), "window_id": float64(501)})

	watcher.mu.Lock()
	isoEntry, hasIso := watcher.watched[601]
	everydayEntry, hasEveryday := watcher.watched[501]
	watcher.mu.Unlock()
	if !hasIso || isoEntry.bundleID != IsolatedAntiBotBrowserBundleID || isoEntry.appName != IsolatedAntiBotBrowserAppName || isoEntry.pid != 200 {
		t.Fatalf("isolated watched entry = %+v (present=%v)", isoEntry, hasIso)
	}
	if !hasEveryday || everydayEntry.bundleID != "com.google.Chrome" || everydayEntry.appName != "Google Chrome" || everydayEntry.pid != 100 {
		t.Fatalf("everyday watched entry = %+v (present=%v)", everydayEntry, hasEveryday)
	}

	m.StopComputerUseApp(IsolatedAntiBotBrowserBundleID, 200)
	select {
	case <-ack:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fake helper to process stop_app")
	}

	watcher.mu.Lock()
	_, stillHasIso := watcher.watched[601]
	stillEveryday, stillHasEveryday := watcher.watched[501]
	watcher.mu.Unlock()
	if stillHasIso {
		t.Fatal("isolated anti-bot Chrome window remained in windowShare after StopComputerUseApp")
	}
	if !stillHasEveryday || stillEveryday.bundleID != "com.google.Chrome" || stillEveryday.pid != 100 {
		t.Fatalf("everyday Chrome window after stopping isolated Chrome = %+v (present=%v)", stillEveryday, stillHasEveryday)
	}
	apps := m.ActiveComputerUseApps()
	if len(apps) != 1 || apps[0].BundleID != "com.google.Chrome" || apps[0].PID != 100 {
		t.Fatalf("remaining active apps = %+v, want everyday Chrome only", apps)
	}

	watcher.close()
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 3 {
		t.Fatalf("commands (%d) = %q, want 3 commands", len(lines), lines)
	}
	var watchIso, watchEveryday, stopCmd map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &watchIso); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(lines[1]), &watchEveryday); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(lines[2]), &stopCmd); err != nil {
		t.Fatal(err)
	}
	if watchIso["bundle_id"] != IsolatedAntiBotBrowserBundleID || watchIso["app_name"] != IsolatedAntiBotBrowserAppName {
		t.Fatalf("isolated watch command = %v", watchIso)
	}
	if watchEveryday["bundle_id"] != "com.google.Chrome" || watchEveryday["app_name"] != "Google Chrome" {
		t.Fatalf("everyday watch command = %v", watchEveryday)
	}
	stopApp, _ := stopCmd["stop_app"].(map[string]any)
	if stopApp["bundle_id"] != IsolatedAntiBotBrowserBundleID || stopApp["pid"] != float64(200) {
		t.Fatalf("stop_app command = %v, want isolated anti-bot browser pid 200", stopCmd)
	}
}

func TestCuaCloseAndPoolClearsActiveWindowAndWatcher(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	scriptPath := filepath.Join(t.TempDir(), "fake-window-share.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\nwhile IFS= read -r _; do :; done\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	watcher := newWindowShareWatcher(scriptPath, nil)
	client, _ := newFakePooledClient(t)

	op := &operation{manager: m}
	session := &cuaSession{
		op:          op,
		client:      client,
		servicePID:  123,
		permitted:   true,
		windowShare: watcher,
	}
	m.recordComputerUseWindow(op, 200, IsolatedAntiBotBrowserBundleID, IsolatedAntiBotBrowserAppName, 601)
	watcher.watchWindow(601, 200, IsolatedAntiBotBrowserAppName, IsolatedAntiBotBrowserBundleID)

	if err := session.closeAndPool(); err != nil {
		t.Fatalf("closeAndPool: %v", err)
	}
	if !session.isPooled() {
		t.Fatal("expected healthy Cua client to be pooled")
	}
	if apps := m.ActiveComputerUseApps(); len(apps) != 0 {
		t.Fatalf("ActiveComputerUseApps after closeAndPool = %+v, want empty", apps)
	}
	watcher.mu.Lock()
	closed := watcher.closed
	watcher.mu.Unlock()
	if !closed {
		t.Fatal("windowShareWatcher was not closed by closeAndPool")
	}
}

func TestWindowShareWatcherNonUserStoppedClearsWatchedAndAllowsRetry(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "commands.log")
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share.sh")
	script := `#!/bin/sh
count=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + logPath + `"
  count=$((count + 1))
  if [ "$count" -eq 1 ]; then
    printf '{"stopped":42,"pid":101,"bundle_id":"com.apple.Notes"}\n'
  elif [ "$count" -eq 2 ]; then
    printf '{"stopped_by_user":42,"pid":101,"bundle_id":"com.apple.Notes"}\n'
  fi
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan windowShareStoppedEvent, 2)
	watcher := newWindowShareWatcher(scriptPath, func(event windowShareStoppedEvent) {
		stopped <- event
	})
	defer watcher.close()

	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
	select {
	case got := <-stopped:
		if got.WindowID != 42 || got.PID != 101 || got.BundleID != "com.apple.Notes" || got.StoppedByUser {
			t.Fatalf("stopped event = %+v, want window 42 StoppedByUser=false", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for non-user stopped event")
	}

	// Re-watching the same window must send a second watch command rather than
	// returning early on a stale w.watched entry.
	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
	select {
	case got := <-stopped:
		if got.WindowID != 42 || !got.StoppedByUser {
			t.Fatalf("second stopped event = %+v, want window 42 StoppedByUser=true", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for second watch ack")
	}
	watcher.close()

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("commands (%d) = %q, want 2 watch commands after non-user stop", len(lines), lines)
	}
}

func TestWindowShareWatcherHelperCrashCleansUpOrphanedWindows(t *testing.T) {
	scriptPath := filepath.Join(t.TempDir(), "crash-window-share.sh")
	script := `#!/bin/sh
count=0
while IFS= read -r line; do
  count=$((count + 1))
  if [ "$count" -eq 2 ]; then
    exit 1
  fi
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan windowShareStoppedEvent, 4)
	watcher := newWindowShareWatcher(scriptPath, func(event windowShareStoppedEvent) {
		stopped <- event
	})
	defer watcher.close()

	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
	watcher.watchWindow(43, 202, "Safari", "com.apple.Safari")

	got := map[uint32]windowShareStoppedEvent{}
	deadline := time.After(3 * time.Second)
	for len(got) < 2 {
		select {
		case evt := <-stopped:
			got[evt.WindowID] = evt
		case <-deadline:
			t.Fatalf("timed out waiting for crash cleanup events; got %+v", got)
		}
	}
	if e := got[42]; e.PID != 101 || e.BundleID != "com.apple.Notes" || e.StoppedByUser {
		t.Fatalf("window 42 crash event = %+v, want pid 101 com.apple.Notes StoppedByUser=false", e)
	}
	if e := got[43]; e.PID != 202 || e.BundleID != "com.apple.Safari" || e.StoppedByUser {
		t.Fatalf("window 43 crash event = %+v, want pid 202 com.apple.Safari StoppedByUser=false", e)
	}

	watcher.mu.Lock()
	remaining := len(watcher.watched)
	watcher.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("watched entries after helper crash = %d, want 0", remaining)
	}
}

func TestEnsureCuaReplaceDoesNotDeadlockWithStopComputerUseAndReadLoop(t *testing.T) {
	for _, stopMode := range []string{"stop_all", "stop_app"} {
		t.Run(stopMode, func(t *testing.T) {
			m, err := New(Options{StateDirectory: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = m.Close() })

			scriptPath := filepath.Join(t.TempDir(), "fake-window-share.sh")
			script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *watch*42*)
      printf '{"stopped":42,"pid":101,"bundle_id":"com.apple.Notes"}\n'
      ;;
  esac
done
`
			if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}

			var canceled atomic.Bool
			op := &operation{manager: m, cancel: func() { canceled.Store(true) }}
			cbEntered := make(chan struct{}, 1)
			releaseCB := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseCB) }) }
			t.Cleanup(release)

			watcher := newWindowShareWatcher(scriptPath, func(event windowShareStoppedEvent) {
				select {
				case cbEntered <- struct{}{}:
				default:
				}
				<-releaseCB
				m.removeComputerUseWindow(op, event.WindowID)
			})
			t.Cleanup(watcher.close)

			m.recordComputerUseWindow(op, 101, "com.apple.Notes", "Notes", 42)
			watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
			select {
			case <-cbEntered:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for window-share readLoop callback")
			}

			op.cua = &cuaSession{
				op:          op,
				lost:        true,
				windowShare: watcher,
			}

			stopDone := make(chan struct{})
			m.openCuaSession = func(_ context.Context, _ *operation) (*cuaSession, []tool, error) {
				go func() {
					defer close(stopDone)
					if stopMode == "stop_all" {
						m.StopAllComputerUse()
					} else {
						m.StopComputerUseApp("com.apple.Notes", 101)
					}
				}()
				// Deterministically wait until the stop goroutine has entered
				// computerUseMu (either holding it while blocked on op.cuaMu, or
				// after clearing computerUseWindows and releasing it).
				deadline := time.Now().Add(3 * time.Second)
				for time.Now().Before(deadline) {
					if !m.computerUseMu.TryLock() {
						break
					}
					empty := len(m.computerUseWindows) == 0
					m.computerUseMu.Unlock()
					if empty {
						break
					}
					runtime.Gosched()
				}
				release()
				return &cuaSession{op: op}, nil, nil
			}

			ensureDone := make(chan error, 1)
			go func() {
				_, ensureErr := op.ensureCua(context.Background())
				ensureDone <- ensureErr
			}()

			select {
			case ensureErr := <-ensureDone:
				if ensureErr != nil {
					t.Fatalf("ensureCua failed: %v", ensureErr)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("deadlock in ensureCua during concurrent %s", stopMode)
			}
			select {
			case <-stopDone:
			case <-time.After(3 * time.Second):
				t.Fatalf("deadlock in %s during concurrent ensureCua", stopMode)
			}
			if !canceled.Load() {
				t.Fatalf("expected %s to cancel the matched operation", stopMode)
			}
			if apps := m.ActiveComputerUseApps(); len(apps) != 0 {
				t.Fatalf("ActiveComputerUseApps after %s = %+v, want empty", stopMode, apps)
			}
			watcher.mu.Lock()
			closed := watcher.closed
			watcher.mu.Unlock()
			if !closed {
				t.Fatalf("expected replaced windowShareWatcher to be closed after ensureCua")
			}
		})
	}
}

func TestStopAllComputerUseConcurrentWithOperationCloseHasNoRace(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	scriptPath := filepath.Join(t.TempDir(), "fake-window-share.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\nwhile IFS= read -r _; do :; done\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	client, _ := newFakePooledClient(t)
	watcher := newWindowShareWatcher(scriptPath, nil)
	op := &operation{
		manager: m,
		cancel:  func() {},
	}
	op.cua = &cuaSession{
		op:          op,
		client:      client,
		servicePID:  123,
		permitted:   true,
		windowShare: watcher,
	}
	m.recordComputerUseWindow(op, 101, "com.apple.Notes", "Notes", 42)
	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		m.StopAllComputerUse()
	}()
	go func() {
		defer wg.Done()
		_ = op.close()
	}()
	wg.Wait()

	if apps := m.ActiveComputerUseApps(); len(apps) != 0 {
		t.Fatalf("ActiveComputerUseApps after concurrent stop/close = %+v, want empty", apps)
	}
}

func TestWindowShareWatcherPiPFlagActivityAndPauseToggled(t *testing.T) {
	argsPath := filepath.Join(t.TempDir(), "args.log")
	logPath := filepath.Join(t.TempDir(), "commands.log")
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share-pip.sh")
	script := `#!/bin/sh
printf '%s\n' "$*" > "` + argsPath + `"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + logPath + `"
  case "$line" in
    *activity*)
      printf '{"pause_toggled":true,"paused":true,"window_id":42,"pid":101}\n'
      printf '{"pause_toggled":true,"paused":false,"window_id":42,"pid":101}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()
	events := make(chan bool, 2)
	watcher := newWindowShareWatcher(scriptPath, nil)
	watcher.setPiPEnabled(true)
	watcher.setOnPauseToggled(func(paused bool) {
		gate.SetPaused(paused)
		events <- paused
	})
	defer watcher.close()

	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
	watcher.sendActivity(42, "click", 0.5, 0.25, 900, 600, true)

	select {
	case first := <-events:
		if !first {
			t.Fatal("expected first pause_toggled event paused=true")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for pause_toggled=true")
	}
	select {
	case second := <-events:
		if second {
			t.Fatal("expected second pause_toggled event paused=false")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for pause_toggled=false")
	}
	watcher.close()

	if gate.Revision() != 1 {
		t.Fatalf("pauseGate.Revision() = %d, want 1 after pause->resume cycle", gate.Revision())
	}
	argsRaw, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(argsRaw), "--pip") {
		t.Fatalf("helper args = %q, want --pip", string(argsRaw))
	}
	cmdRaw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(cmdRaw), `"activity"`) || !strings.Contains(string(cmdRaw), `"sx":900`) {
		t.Fatalf("helper commands = %q, want activity with sx=900", string(cmdRaw))
	}
}

func TestWindowShareWatcherUnpausesGateWhenLastWindowStopsOrHelperExits(t *testing.T) {
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share-unpause.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\nwhile IFS= read -r _; do :; done\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()
	watcher := newWindowShareWatcher(scriptPath, nil)
	watcher.setPiPEnabled(true)
	watcher.setOnPauseToggled(gate.SetPaused)
	defer watcher.close()

	watcher.watchWindow(42, 101, "Notes", "com.apple.Notes")
	gate.SetPaused(true)
	if !gate.IsPaused() {
		t.Fatal("expected gate paused")
	}
	// Stopping the last watched window must automatically unpause so the Operation cannot hang.
	watcher.stopWindow(42)
	if gate.IsPaused() {
		t.Fatal("expected gate unpaused after stopping last watched window")
	}
}
