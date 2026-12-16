//go:build darwin

package webaccess

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed read_window_darwin.jxa
var readWindowDarwinScript string

func darwinAccessibilityTrusted(env []string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e",
		`ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "1" : "0";`)
	cmd.Env = stripProxyEnv(env)
	out, err := cmd.Output()
	return err == nil && strings.TrimSpace(string(out)) == "1"
}

func checkDesktopAvailable(env []string) error {
	if err := localtools.DesktopSessionReady(); err != nil {
		return fmt.Errorf("%w: %w", ErrDesktopUnavailable, err)
	}
	if !darwinAccessibilityTrusted(env) {
		return fmt.Errorf("%w: macOS Accessibility permission is not granted", ErrDesktopUnavailable)
	}
	return nil
}

func macAppBundlePath(executable string) string {
	idx := strings.Index(executable, ".app/")
	if idx < 0 {
		return ""
	}
	return executable[:idx+4]
}

func findBrowserPIDByProfile(ctx context.Context, profileDir string) int {
	out, err := exec.CommandContext(ctx, "/bin/ps", "-axww", "-o", "pid=,args=").Output()
	if err != nil {
		return 0
	}
	flag := "--user-data-dir=" + profileDir
	for _, line := range strings.Split(string(out), "\n") {
		pidText, args, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok {
			continue
		}
		if !strings.Contains(args, flag) || strings.Contains(args, "--type=") {
			continue
		}
		if pid, parseErr := strconv.Atoi(strings.TrimSpace(pidText)); parseErr == nil && pid > 0 {
			return pid
		}
	}
	return 0
}

func terminateDarwinPID(pid int) {
	if pid <= 0 {
		return
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	_ = proc.Signal(syscall.SIGTERM)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if syscall.Kill(pid, 0) != nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = proc.Signal(syscall.SIGKILL)
	killDeadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(killDeadline) {
		if syscall.Kill(pid, 0) != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func openAndReadAnonymousWindow(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error) {
	browserArgs := anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL)
	cleanEnv := stripProxyEnv(env)
	bundle := macAppBundlePath(executable)

	var pid int
	if bundle != "" {
		// Register cleanup BEFORE launching `open` so cancelling during cold
		// start still discovers and terminates the spawned Chrome process
		// before profileDir removal.
		defer func() {
			if pid == 0 {
				deadline := time.Now().Add(2 * time.Second)
				for pid == 0 && time.Now().Before(deadline) {
					pid = findBrowserPIDByProfile(context.Background(), profileDir)
					if pid == 0 {
						time.Sleep(100 * time.Millisecond)
					}
				}
			}
			terminateDarwinPID(pid)
		}()

		openArgs := append([]string{"-g", "-n", "-a", bundle, "--args"}, browserArgs...)
		openCmd := exec.CommandContext(ctx, "/usr/bin/open", openArgs...)
		openCmd.Env = cleanEnv
		if out, err := openCmd.CombinedOutput(); err != nil {
			return windowSnapshot{}, fmt.Errorf("launch anonymous macOS browser: %s: %w", strings.TrimSpace(string(out)), err)
		}
	} else {
		directCmd := exec.Command(executable, browserArgs...)
		directCmd.Env = cleanEnv
		procCtx, stopBrowser := context.WithCancel(context.Background())
		var browserErr error
		browserDone := make(chan struct{})
		go func() {
			browserErr = process.RunWindowed(procCtx, directCmd, time.Second)
			close(browserDone)
		}()
		defer func() {
			stopBrowser()
			select {
			case <-browserDone:
			case <-time.After(5 * time.Second):
			}
		}()

		select {
		case <-browserDone:
			return windowSnapshot{}, formatEarlyBrowserExitError("macOS", browserErr)
		case <-time.After(250 * time.Millisecond):
		case <-ctx.Done():
			return windowSnapshot{}, ctx.Err()
		}
	}

	waitDeadline := time.Now().Add(8 * time.Second)
	for pid == 0 && time.Now().Before(waitDeadline) {
		if ctx.Err() != nil {
			return windowSnapshot{}, ctx.Err()
		}
		pid = findBrowserPIDByProfile(ctx, profileDir)
		if pid == 0 {
			time.Sleep(150 * time.Millisecond)
		}
	}
	if pid == 0 {
		return windowSnapshot{}, errors.New("anonymous macOS browser process did not appear")
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, isSERP)
	readerCmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-",
		strconv.Itoa(pid), budgetStr, serpFlag)
	readerCmd.Env = cleanEnv
	readerCmd.Stdin = strings.NewReader(readWindowDarwinScript)
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("macOS", err)
	}
	return decodeWindowReaderOutput("macOS", output)
}
