package localtools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

var (
	// nativeBrowserCloseLimit bounds a whole browser close, including the
	// process-tree fallback.
	nativeBrowserCloseLimit = 10 * time.Second
	// nativeBrowserGracefulCloseLimit bounds waiting for Browser.close to end
	// the process before the process-tree fallback.
	nativeBrowserGracefulCloseLimit = 2 * time.Second
)

// errNoManagedBrowser fails a browser call before anything ran: the
// Computer has no browser the Agent profile can run in. It names only the
// browsers BrowserCandidates looks for on this platform.
var errNoManagedBrowser = codedError("BROWSER_UNAVAILABLE", "install "+managedBrowserChoices(runtime.GOOS)+" to use the managed browser")

func managedBrowserChoices(goos string) string {
	if goos == "linux" {
		return "Google Chrome or Chromium"
	}
	return "Google Chrome or Microsoft Edge"
}

func withoutEnvKey(env []string, key string) []string {
	prefix := key + "="
	filtered := make([]string, 0, len(env))
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

type nativeBrowser struct {
	endpoint          string
	webSocketEndpoint string
	stop              context.CancelFunc
	done              chan struct{}
	err               error
}

// nativeBrowserFor returns the Agent's running Chrome or starts it. Only
// calls in the Agent's browser lane start it, so one Agent never starts two;
// m.mu guards just the table, and a start does not hold up other Agents.
func (m *Manager) nativeBrowserFor(ctx context.Context, agentID string) (*nativeBrowser, error) {
	m.mu.Lock()
	if existing := m.browsers[agentID]; existing != nil {
		select {
		case <-existing.done:
			if err := existing.cleanupError(); err != nil {
				m.mu.Unlock()
				return existing, err
			}
			delete(m.browsers, agentID)
		default:
			m.mu.Unlock()
			return existing, nil
		}
	}
	m.mu.Unlock()
	// This is a dedicated Agent profile, never the user's default Chrome
	// profile. Cua observes the same native window Playwright attaches to.
	executable := managedBrowserExecutable(m.env)
	if executable == "" {
		return nil, errNoManagedBrowser
	}
	if err := checkBrowserDisplay(m.env); err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(agentID))
	root := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles")
	if snap := snapProfileRoot(executable, environmentValue(m.env, "HOME")); snap != "" {
		root = snap
	}
	profile := filepath.Join(root, hex.EncodeToString(sum[:]))
	if err := privatefs.EnsureDir(profile); err != nil {
		return nil, err
	}
	if err := reclaimProfile(profile); err != nil {
		return nil, codedError("BROWSER_UNAVAILABLE", err.Error())
	}
	portFile := filepath.Join(profile, "DevToolsActivePort")
	// A surviving Chrome from an earlier daemon must not be adopted using a
	// stale port file. Chrome exits its new launcher when the profile is owned;
	// only the live, newly owned process may publish a new discovery file.
	if err := os.Remove(portFile); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	processCtx, stop := context.WithCancel(context.Background())
	// Playwright's launcher sets the same three flags. Without them, an
	// occluded window stops animation frames and clicks wait forever for a
	// "stable" element. --use-mock-keychain keeps the profile's sign-ins
	// when the macOS login keychain is locked (see agentChromeArgs);
	// --password-store=basic prevents Linux Chromium from activating
	// gnome-keyring / gcr-prompter and hanging on an unlock prompt.
	args := []string{
		"--user-data-dir=" + profile,
		"--remote-debugging-address=127.0.0.1",
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-mode",
		"--use-mock-keychain",
	}
	if runtime.GOOS == "linux" {
		args = append(args, "--password-store=basic")
	}
	args = append(args,
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
		"about:blank",
	)
	cmd := exec.Command(executable, args...)
	cmd.Env = m.env
	if runtime.GOOS == "linux" {
		// Unset DBUS_SESSION_BUS_ADDRESS for Agent Chrome on Linux so minimal
		// X11/Xvfb sessions without xdg-desktop-portal do not stall 25s on launch.
		cmd.Env = withoutEnvKey(m.env, "DBUS_SESSION_BUS_ADDRESS")
	}
	// Stdio stays on /dev/null. A pipe would stay open in Chrome's detached
	// crashpad handler and turn every clean stop into a WaitDelay error.
	browser := &nativeBrowser{stop: stop, done: make(chan struct{})}
	go func() { browser.err = process.RunWindowed(processCtx, cmd, time.Second); close(browser.done) }()
	return m.awaitNativeBrowser(ctx, agentID, browser, portFile)
}

// awaitNativeBrowser publishes the started browser, or retains a process
// whose stop is unconfirmed, under m.mu.
func (m *Manager) awaitNativeBrowser(ctx context.Context, agentID string, browser *nativeBrowser, portFile string) (*nativeBrowser, error) {
	readyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		select {
		case <-browser.done:
			err := codedError("BROWSER_UNAVAILABLE", "managed Chrome exited; close an older Computer-owned Chrome before retrying")
			if cleanupErr := browser.cleanupError(); cleanupErr != nil {
				m.publishBrowser(agentID, browser)
				return browser, errors.Join(err, cleanupErr)
			}
			return nil, err
		default:
		}
		data, err := os.ReadFile(portFile)
		lines := strings.Split(string(data), "\n")
		if err == nil && len(data) < 4096 && len(lines) >= 2 && strings.HasPrefix(lines[1], "/devtools/browser/") {
			port, parseErr := strconv.Atoi(lines[0])
			if parseErr == nil && port > 0 && port < 65536 {
				browser.endpoint = fmt.Sprintf("http://127.0.0.1:%d", port)
				browser.webSocketEndpoint = fmt.Sprintf("ws://127.0.0.1:%d%s", port, lines[1])
				request, _ := http.NewRequestWithContext(readyCtx, http.MethodGet, browser.endpoint+"/json/version", nil)
				response, requestErr := (&http.Client{Timeout: time.Second}).Do(request)
				if requestErr == nil {
					_ = response.Body.Close()
					if response.StatusCode == http.StatusOK {
						m.publishBrowser(agentID, browser)
						return browser, nil
					}
				}
			}
		}
		select {
		case <-readyCtx.Done():
			err := codedError("BROWSER_UNAVAILABLE", "managed Chrome did not become ready")
			if cleanupErr := browser.close(); cleanupErr != nil {
				m.publishBrowser(agentID, browser)
				return browser, errors.Join(err, cleanupErr)
			}
			return nil, err
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (m *Manager) publishBrowser(agentID string, browser *nativeBrowser) {
	m.mu.Lock()
	m.browsers[agentID] = browser
	m.mu.Unlock()
}

// SnapProfileRoot returns where a Snap browser keeps profiles under folder.
// Snap confinement denies hidden folders in the home folder, so Chromium
// requires a path under ~/snap/<bin>/common/<folder>.
func SnapProfileRoot(executable, home, folder string) string {
	if filepath.Dir(executable) != "/snap/bin" || home == "" || folder == "" {
		return ""
	}
	return filepath.Join(home, "snap", filepath.Base(executable), "common", folder)
}

// snapProfileRoot returns where a Snap browser keeps Agent profiles.
func snapProfileRoot(executable, home string) string {
	return SnapProfileRoot(executable, home, "linger-browser-profiles")
}

// stopNativeBrowser stops an Agent's Chrome. A later call for the Agent
// starts a new one with the same profile.
func (m *Manager) stopNativeBrowser(agentID string, browser *nativeBrowser) error {
	if err := browser.close(); err != nil {
		return err
	}
	m.mu.Lock()
	if m.browsers[agentID] == browser {
		delete(m.browsers, agentID)
	}
	m.mu.Unlock()
	return nil
}

func (b *nativeBrowser) close() error {
	if b == nil {
		return nil
	}
	select {
	case <-b.done:
		return b.cleanupError()
	default:
	}
	// A process-group signal can kill Chrome's Network Service before its
	// Cookie store flushes. Ask the owned browser to exit first, then retain
	// the original whole-tree termination and ten-second cleanup boundary.
	ctx, cancel := context.WithTimeout(context.Background(), nativeBrowserCloseLimit)
	defer cancel()
	graceful, stopGraceful := context.WithTimeout(ctx, nativeBrowserGracefulCloseLimit)
	b.closeGracefully(graceful)
	stopGraceful()
	select {
	case <-b.done:
		return b.cleanupError()
	default:
	}
	if b.stop != nil {
		b.stop()
	}
	select {
	case <-b.done:
		return b.cleanupError()
	case <-ctx.Done():
		return mcpproxy.ErrCleanupUnconfirmed
	}
}

func (b *nativeBrowser) closeGracefully(ctx context.Context) {
	if b.webSocketEndpoint == "" {
		return
	}
	// Keep the startup-owned browser path. Never rediscover or adopt a browser
	// at shutdown using a port file that another process may have replaced.
	socket, _, err := (&websocket.Dialer{}).DialContext(ctx, b.webSocketEndpoint, nil) //nolint:bodyclose // gorilla/websocket documents that the handshake response body needs no Close
	if err != nil {
		return
	}
	defer socket.Close()
	deadline, _ := ctx.Deadline()
	_ = socket.SetWriteDeadline(deadline)
	if socket.WriteJSON(map[string]any{"id": 1, "method": "Browser.close"}) != nil {
		return
	}
	// Neither a CDP acknowledgment nor a closed socket is an exit receipt.
	select {
	case <-b.done:
	case <-ctx.Done():
	}
}

// Read only after done closes: Run reports success only after its whole-tree
// check. A nonzero process exit also has that check; other errors may not.
func (b *nativeBrowser) cleanupError() error {
	if b.err == nil || errors.Is(b.err, context.Canceled) {
		return nil
	}
	var exited *exec.ExitError
	if errors.As(b.err, &exited) {
		return nil
	}
	return errors.Join(mcpproxy.ErrCleanupUnconfirmed, b.err)
}
