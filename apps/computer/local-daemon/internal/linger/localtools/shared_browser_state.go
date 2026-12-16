package localtools

import (
	"context"
	"fmt"
	"maps"
	"runtime"
	"slices"
	"strings"
)

// sharedWindow holds the windows the Computer opened as its own in one of the
// user's browsers, latest last, along with that browser's pid and metadata.
type sharedWindow struct {
	PID                int
	Browser            string
	KeysRefused        bool
	OcclusionSensitive bool
	Windows            []float64
	Sites              map[float64]string
	URLs               map[float64]string
}

// latest is the window the Computer opened last, or 0.
func (s sharedWindow) latest() float64 {
	if len(s.Windows) == 0 {
		return 0
	}
	return s.Windows[len(s.Windows)-1]
}

// setSharedWindow records window as the Computer's in the user's browser
// bundle running as pid; a new pid starts a new record. Callers do not hold
// m.mu.
func (m *Manager) setSharedWindow(bundle string, pid int, window float64) {
	browserName := ""
	keysRefused := false
	for _, b := range agentBrowsers {
		if b.Bundle == bundle {
			browserName = b.Name
			keysRefused = b.keysRefusedOnMac()
			break
		}
	}
	m.setSharedWindowDetails(bundle, browserName, pid, window, "", keysRefused, false)
}

func (m *Manager) setSharedWindowDetails(bundle, browser string, pid int, window float64, site string, keysRefused, occlusionSensitive bool, targetURL ...string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sharedWindows == nil {
		m.sharedWindows = map[string]sharedWindow{}
	}
	shared := m.sharedWindows[bundle]
	if shared.PID != pid {
		shared = sharedWindow{
			PID:                pid,
			Browser:            browser,
			KeysRefused:        keysRefused,
			OcclusionSensitive: occlusionSensitive,
			Sites:              map[float64]string{},
			URLs:               map[float64]string{},
		}
	} else {
		if browser != "" {
			shared.Browser = browser
		}
		shared.KeysRefused = keysRefused
		shared.OcclusionSensitive = occlusionSensitive
		shared.Sites = maps.Clone(shared.Sites)
		if shared.Sites == nil {
			shared.Sites = map[float64]string{}
		}
		shared.URLs = maps.Clone(shared.URLs)
		if shared.URLs == nil {
			shared.URLs = map[float64]string{}
		}
	}
	shared.Windows = append(slices.DeleteFunc(slices.Clone(shared.Windows), func(w float64) bool { return w == window }), window)
	if site != "" {
		shared.Sites[window] = site
	}
	if len(targetURL) > 0 && strings.TrimSpace(targetURL[0]) != "" {
		shared.URLs[window] = strings.TrimSpace(targetURL[0])
	}
	m.sharedWindows[bundle] = shared
}

// sharedWindowOf returns a snapshot of the Computer's windows in the user's
// browser that runs as pid. Callers do not hold m.mu.
func (m *Manager) sharedWindowOf(pid int) (sharedWindow, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, shared := range m.sharedWindows {
		if pid > 0 && shared.PID == pid {
			shared.Windows = slices.Clone(shared.Windows)
			shared.Sites = maps.Clone(shared.Sites)
			shared.URLs = maps.Clone(shared.URLs)
			return shared, true
		}
	}
	return sharedWindow{}, false
}

// refusedKeyBrowserPIDs returns the sorted PIDs of every running macOS everyday
// browser that refuses synthetic keys: everyday Chrome plus any tracked shared
// browser with KeysRefused (such as Edge or Firefox), including when restarted
// under a new PID.
func (m *Manager) refusedKeyBrowserPIDs(ctx context.Context) ([]int, error) {
	if runtime.GOOS != "darwin" {
		return nil, nil
	}
	chrome, err := userChromePID(ctx)
	if err != nil {
		return nil, err
	}
	seen := map[int]bool{}
	if chrome > 0 {
		seen[chrome] = true
	}
	if m != nil {
		type trackedBrowser struct {
			bundle string
			pid    int
		}
		var tracked []trackedBrowser
		m.mu.Lock()
		for bundle, shared := range m.sharedWindows {
			if bundle == "com.google.Chrome" {
				continue
			}
			if shared.KeysRefused && shared.PID > 0 {
				tracked = append(tracked, trackedBrowser{bundle: bundle, pid: shared.PID})
			}
		}
		m.mu.Unlock()
		for _, item := range tracked {
			runningPID, runErr := sharedBrowserRunning(ctx, item.bundle)
			if runErr != nil {
				seen[item.pid] = true
			} else if runningPID > 0 {
				seen[runningPID] = true
			}
		}
	}
	if len(seen) == 0 {
		return nil, nil
	}
	pids := make([]int, 0, len(seen))
	for pid := range seen {
		pids = append(pids, pid)
	}
	slices.Sort(pids)
	return pids, nil
}

// userChromePID returns the pid of the user's everyday Chrome, or 0 when it
// does not run. Chrome is looked up on each call, so the key rule holds before
// the Computer opened a window and after Chrome restarts.
func userChromePID(ctx context.Context) (int, error) {
	if runtime.GOOS != "darwin" {
		return 0, nil
	}
	pid, _, err := everydayChromePID(ctx)
	if err != nil {
		return 0, codedErrorf("COMPUTER_INPUT_NOT_SENT", "could not tell whether the user's Chrome runs: %w: %w", err, errNotSent)
	}
	return pid, nil
}

// userChromeKeys refuses a key tool that reaches the user's everyday Chrome
// (or any non-Safari shared everyday browser window on macOS). A key named by
// its element_token goes to the app the token was read from, and a key that
// names no app is refused while any key-refused everyday browser runs.
func (c *cuaSession) userChromeKeys(ctx context.Context, arguments map[string]any) error {
	if runtime.GOOS != "darwin" {
		return nil
	}
	var manager *Manager
	if c != nil && c.op != nil {
		manager = c.op.manager
	}
	refusedPIDs, err := manager.refusedKeyBrowserPIDs(ctx)
	if err != nil {
		return err
	}
	pid := arguments["pid"]
	if token, ok := arguments["element_token"].(string); ok {
		// Cua refuses a token read from another pid than the one named, so
		// the token's own app is the one the key reaches.
		if key, found := c.op.reads.window(token); found {
			pid = float64(key.pid)
		}
	}
	number, ok := pid.(float64)
	if !ok {
		if len(refusedPIDs) == 0 {
			return nil
		}
		return codedErrorf("COMPUTER_TARGET_REQUIRED", "while the user's everyday browser runs, a key names its app by pid, so it cannot reach the browser unseen: %w", errNotSent)
	}
	targetPID := int(number)
	if slices.Contains(refusedPIDs, targetPID) {
		return wrapErrorCode(fmt.Errorf("%s: %w", everydayChromeKeysRefused, errNotSent), "COMPUTER_KEYS_REFUSED")
	}
	return nil
}

// everydayChromeKeysRefused tells the Agent how to work without keys in the
// user's everyday browser on macOS. Shortcuts are menu commands that run in
// whichever window currently holds keyboard focus. The script guard
// (keyed in guardedScript) applies the same rule.
const everydayChromeKeysRefused = "COMPUTER_KEYS_REFUSED: the user's everyday browser takes no synthetic keys from the Computer: a key or shortcut goes to the browser window that has the keyboard, which may be the one the user is typing in; nothing was sent. Fill a field with set_value, press the page's own buttons, such as its search button, and go back through the page's links"
