//go:build linux

package webaccess

import (
	"context"
	_ "embed"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed read_window_linux.py
var readWindowLinuxScript string

func linuxPyAtspiAvailable(pythonBin string, env []string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, pythonBin, "-c",
		`import gi; gi.require_version("Atspi", "2.0"); from gi.repository import Atspi; import pyatspi`)
	cmd.Env = stripProxyEnv(env)
	return cmd.Run() == nil
}

func checkDesktopAvailable(env []string) error {
	if strings.TrimSpace(envLookup(env, "DISPLAY")) == "" && strings.TrimSpace(envLookup(env, "WAYLAND_DISPLAY")) == "" {
		return fmt.Errorf("%w: DISPLAY and WAYLAND_DISPLAY are unset", ErrDesktopUnavailable)
	}
	pythonBin := linuxPythonExecutable()
	if pythonBin == "" {
		return fmt.Errorf("%w: python3 is required to read Linux browser accessibility tree", ErrDesktopUnavailable)
	}
	if !linuxPyAtspiAvailable(pythonBin, env) {
		return fmt.Errorf("%w: python3 pyatspi/Atspi is required to read Linux browser accessibility tree", ErrDesktopUnavailable)
	}
	return nil
}

func linuxPythonExecutable() string {
	if _, err := os.Stat("/usr/bin/python3"); err == nil {
		return "/usr/bin/python3"
	}
	if p, err := exec.LookPath("python3"); err == nil {
		return p
	}
	return ""
}

func withEnvValue(env []string, key, value string) []string {
	out := withoutEnvKey(env, key)
	return append(out, key+"="+value)
}

func openAndReadAnonymousWindow(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error) {
	pythonBin := linuxPythonExecutable()
	if pythonBin == "" {
		return windowSnapshot{}, fmt.Errorf("%w: python3 is required to read Linux browser accessibility tree", ErrDesktopUnavailable)
	}
	args := anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL)
	browserCmd := exec.Command(executable, args...)
	browserEnv := stripProxyEnv(env)
	browserEnv = withEnvValue(browserEnv, "ACCESSIBILITY_ENABLED", "1")
	browserEnv = withEnvValue(browserEnv, "GTK_MODULES", "gail:atk-bridge")
	browserEnv = withEnvValue(browserEnv, "NO_AT_BRIDGE", "0")
	browserCmd.Env = browserEnv

	procCtx, stopBrowser := context.WithCancel(context.Background())
	var browserErr error
	browserDone := make(chan struct{})
	go func() {
		browserErr = process.RunWindowed(procCtx, browserCmd, time.Second)
		close(browserDone)
	}()
	defer func() {
		stopBrowser()
		select {
		case <-browserDone:
		case <-time.After(5 * time.Second):
		}
	}()

	// Wait briefly for the browser process to start or fail immediately.
	select {
	case <-browserDone:
		return windowSnapshot{}, formatEarlyBrowserExitError("linux", browserErr)
	case <-time.After(250 * time.Millisecond):
	case <-ctx.Done():
		return windowSnapshot{}, ctx.Err()
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, isSERP)
	// Pass pid=0 so read_window_linux.py matches solely by --user-data-dir=<profileDir>
	// without racing on browserCmd.Process or missing launcher wrapper children.
	readerCmd := exec.CommandContext(ctx, pythonBin, "-u", "-c", readWindowLinuxScript,
		"0", profileDir, budgetStr, serpFlag)
	readerCmd.Env = browserEnv
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("linux", err)
	}
	return decodeWindowReaderOutput("linux", output)
}
