//go:build windows

package webaccess

import (
	"context"
	_ "embed"
	"encoding/base64"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed read_window_windows.ps1
var readWindowWindowsScript string

func checkDesktopAvailable(_ []string) error {
	if err := localtools.DesktopSessionReady(); err != nil {
		return fmt.Errorf("%w: %w", ErrDesktopUnavailable, err)
	}
	return nil
}

func openAndReadAnonymousWindow(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error) {
	args := anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL)
	cleanEnv := stripProxyEnv(env)
	browserCmd := exec.Command(executable, args...)
	browserCmd.Env = cleanEnv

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

	select {
	case <-browserDone:
		return windowSnapshot{}, formatEarlyBrowserExitError("Windows", browserErr)
	case <-time.After(300 * time.Millisecond):
	case <-ctx.Done():
		return windowSnapshot{}, ctx.Err()
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, isSERP)
	// Encode profileDir as ASCII base64 so PowerShell 5.1 stdin decoding
	// (which uses the active OEM code page) never corrupts non-ASCII %TEMP%
	// paths or smart quotes.
	profileB64 := base64.StdEncoding.EncodeToString([]byte(profileDir))
	script := fmt.Sprintf(
		"$ProfileDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('%s')); $BudgetSecs = %s; $IsSerp = %s;\n%s",
		profileB64, budgetStr, serpFlag, readWindowWindowsScript,
	)
	readerCmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-")
	process.Prepare(readerCmd)
	readerCmd.Stdin = strings.NewReader(script)
	readerCmd.Env = cleanEnv
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("Windows", err)
	}
	return decodeWindowReaderOutput("Windows", output)
}
