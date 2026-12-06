package webaccess

import (
	"errors"
	"os"
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

var (
	// ErrBrowserUnavailable indicates no supported system Chrome/Edge/Chromium
	// installation was found.
	ErrBrowserUnavailable = errors.New("no system Chrome, Edge, or Chromium browser was found")
	// ErrDesktopUnavailable indicates no unlocked interactive desktop session
	// is available for opening a zero-CDP real browser window.
	ErrDesktopUnavailable = errors.New("no interactive desktop session is available")
)

func filteredBrowserEnv(env map[string]string) []string {
	if len(env) == 0 {
		return stripProxyEnv(os.Environ())
	}
	return stripProxyEnv(localtools.ChildEnvironment(env))
}

var proxyEnvKeys = []string{
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"http_proxy", "https_proxy", "all_proxy", "no_proxy",
}

func stripProxyEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		name, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		isProxy := false
		for _, k := range proxyEnvKeys {
			if strings.EqualFold(name, k) {
				isProxy = true
				break
			}
		}
		if isProxy {
			continue
		}
		out = append(out, entry)
	}
	return out
}

func envLookup(env []string, key string) string {
	for _, entry := range env {
		name, value, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if name == key || (runtime.GOOS == "windows" && strings.EqualFold(name, key)) {
			return value
		}
	}
	return ""
}

func withoutEnvKey(env []string, key string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		name, _, ok := strings.Cut(entry, "=")
		if ok && (name == key || (runtime.GOOS == "windows" && strings.EqualFold(name, key))) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// discoverBrowserExecutable returns the installed system Chrome, Chromium, or
// Edge binary path without ever bundling a browser. Overridden in unit tests.
var discoverBrowserExecutable = func(env []string) string {
	return localtools.ManagedBrowserExecutable(env)
}

// createAnonymousProfileDir creates a private throwaway user-data-dir for
// anonymous browsing. Snap-packaged Chromium on Linux cannot lock profiles in
// /tmp or hidden home folders, so it uses ~/snap/<bin>/common/linger-web-anon/.
func createAnonymousProfileDir(executable string, env []string, prefix string) (string, error) {
	if runtime.GOOS == "linux" {
		home := envLookup(env, "HOME")
		if home == "" {
			home, _ = os.UserHomeDir()
		}
		if root := localtools.SnapProfileRoot(executable, home, "linger-web-anon"); root != "" {
			if err := privatefs.EnsureDir(root); err != nil {
				return "", err
			}
			dir, err := os.MkdirTemp(root, prefix+"-*")
			if err != nil {
				return "", err
			}
			return dir, nil
		}
	}
	dir, err := os.MkdirTemp("", prefix+"-*")
	if err != nil {
		return "", err
	}
	return dir, nil
}
