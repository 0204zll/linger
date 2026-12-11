package runtimesetup

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	hookGraceWindow      = 1500 * time.Millisecond
	browserCaptureEnvKey = "LINGER_OAUTH_CAPTURE_FILE"
	maxAuthURLLength     = 2048
	maxUserCodeLength    = 64
)

var (
	genericURLPattern = regexp.MustCompile(`https://[^\s"'<>]+`)
	osc8URLPattern    = regexp.MustCompile(`\x1b\]8;[^;\x07\x1b]*;(https://[^\x07\x1b]+)(?:\x07|\x1b\\)`)
	oscEscapePattern  = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	deviceCodePattern = regexp.MustCompile(`(?:^|[\s:])([A-Z0-9]{4,8}-[A-Z0-9]{4,8})(?:$|[\s.,])`)
	authCodePattern   = regexp.MustCompile(`^[A-Za-z0-9._~+/#=-]+$`)
	ansiEscapePattern = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)
	errPTYUnsupported = errors.New("pty unsupported on this platform")
)

func isValidAuthCode(code string) bool {
	return len(code) >= 1 && len(code) <= 4096 && authCodePattern.MatchString(code)
}

func lookupEnvValue(env []string, targetKey string) string {
	for _, entry := range env {
		if key, value, ok := strings.Cut(entry, "="); ok && strings.EqualFold(key, targetKey) {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

// TryHandleBrowserCaptureHook handles self-invocation when the Daemon binary
// is configured as BROWSER on Windows during OAuth capture. Using a native
// executable avoids cmd.exe delayed-expansion/quoting injection and Node's
// EINVAL refusal of .cmd files without shell:true.
func TryHandleBrowserCaptureHook(args []string, env []string) (bool, int) {
	captureFile := lookupEnvValue(env, browserCaptureEnvKey)
	if captureFile == "" || !filepath.IsAbs(captureFile) || len(args) == 0 {
		return false, 0
	}
	var captured string
	for _, arg := range args {
		trimmed := strings.TrimSpace(arg)
		if strings.HasPrefix(trimmed, "https://") && len(trimmed) <= maxAuthURLLength {
			captured = trimmed
			break
		}
	}
	if captured == "" {
		return false, 0
	}
	if err := os.WriteFile(captureFile, []byte(captured+"\n"), 0o600); err != nil {
		return true, 1
	}
	return true, 0
}

// OAuthSession represents one live CLI OAuth sign-in subprocess.
type OAuthSession struct {
	AuthURL         string
	UserCode        string
	AcceptsCode     bool
	BrowserCaptured bool
	Method          string
	SubmitCode      func(code string) error
	Wait            func() error
	Stop            func()
}

type parsedOAuth struct {
	authURL  string
	userCode string
	fromHook bool
}

func isSupportedRuntime(runtimeKind string) bool {
	switch runtimeKind {
	case "codex", "claude", "antigravity":
		return true
	default:
		return false
	}
}

type oauthHookEnv struct {
	dir         string
	captureFile string
	runEnv      map[string]string
}

func (h *oauthHookEnv) cleanup() {
	if h != nil && h.dir != "" {
		_ = os.RemoveAll(h.dir)
	}
}

// prepareOAuthHook creates a private temporary directory and configures BROWSER
// (plus Unix open/xdg-open PATH shims when requested) so CLI OAuth flows report
// their authorization URL without popping a local browser window.
func prepareOAuthHook(env map[string]string, withOpenerShims bool) (*oauthHookEnv, error) {
	hookDir, err := os.MkdirTemp("", "linger-oauth-hook-")
	if err != nil {
		return nil, err
	}
	captureFile := filepath.Join(hookDir, "url.txt")
	runEnv := make(map[string]string, len(env)+4)
	for key, value := range env {
		runEnv[key] = value
	}
	if runtime.GOOS == "windows" {
		selfExe, exeErr := os.Executable()
		if exeErr != nil || strings.TrimSpace(selfExe) == "" {
			_ = os.RemoveAll(hookDir)
			return nil, fmt.Errorf("resolve daemon executable for OAuth capture: %w", exeErr)
		}
		runEnv["BROWSER"] = selfExe
		runEnv[browserCaptureEnvKey] = captureFile
	} else {
		hookPath, hookErr := writeUnixBrowserCaptureHook(hookDir, captureFile)
		if hookErr != nil {
			_ = os.RemoveAll(hookDir)
			return nil, hookErr
		}
		runEnv["BROWSER"] = hookPath
		if withOpenerShims {
			binDir, shimErr := writeBrowserOpenerShims(hookDir, captureFile)
			if shimErr != nil {
				_ = os.RemoveAll(hookDir)
				return nil, shimErr
			}
			prependPathEnv(runEnv, binDir)
		}
	}
	return &oauthHookEnv{
		dir:         hookDir,
		captureFile: captureFile,
		runEnv:      runEnv,
	}, nil
}

func startCaptureFilePoller(
	ctx context.Context,
	captureFile string,
	runtimeKind string,
	method string,
	foundCh chan<- parsedOAuth,
) func() {
	done := make(chan struct{})
	var stopOnce sync.Once
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				raw, readErr := os.ReadFile(captureFile)
				if readErr != nil {
					continue
				}
				candidate := strings.TrimRight(strings.TrimSpace(string(raw)), ".,;:)")
				if candidate != "" && validAuthURL(runtimeKind, method, candidate) {
					select {
					case foundCh <- parsedOAuth{authURL: candidate, fromHook: true}:
					default:
					}
					return
				}
			}
		}
	}()
	return func() {
		stopOnce.Do(func() { close(done) })
	}
}

func waitForOAuthURL(
	ctx context.Context,
	foundCh <-chan parsedOAuth,
	exitedCh <-chan struct{},
	preferBrowserHook bool,
	onFound func(),
	exitErr func() error,
) (parsedOAuth, error) {
	startTimer := time.NewTimer(oauthStartBudget)
	defer startTimer.Stop()
	var fallback *parsedOAuth
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	for {
		select {
		case result := <-foundCh:
			if onFound != nil {
				onFound()
			}
			if result.fromHook || !preferBrowserHook {
				return result, nil
			}
			copied := result
			fallback = &copied
			if graceTimer == nil {
				// Give the browser hook a brief window to deliver the unwrapped
				// localhost-callback URL before falling back to stdout/PTY output.
				graceTimer = time.NewTimer(hookGraceWindow)
				graceCh = graceTimer.C
			}
		case <-graceCh:
			if fallback != nil {
				return *fallback, nil
			}
		case <-exitedCh:
			if err := exitErr(); err != nil {
				return parsedOAuth{}, err
			}
			return parsedOAuth{}, errors.New("Sign-in process exited before producing an authorization URL")
		case <-startTimer.C:
			if fallback != nil {
				return *fallback, nil
			}
			return parsedOAuth{}, errors.New("Timed out waiting for authorization URL")
		case <-ctx.Done():
			return parsedOAuth{}, ctx.Err()
		}
	}
}

func finalizeOAuthSession(
	ctx context.Context,
	captureFile string,
	runtimeKind string,
	method string,
	preferBrowserHook bool,
	acceptsCode bool,
	foundCh chan parsedOAuth,
	exitedCh <-chan struct{},
	onFound func(),
	exitErr func() error,
	submitCode func(string) error,
	stop func(),
) (*OAuthSession, error) {
	stopPoller := startCaptureFilePoller(ctx, captureFile, runtimeKind, method, foundCh)
	defer stopPoller()

	result, err := waitForOAuthURL(ctx, foundCh, exitedCh, preferBrowserHook, onFound, exitErr)
	if err != nil {
		stop()
		return nil, err
	}
	return &OAuthSession{
		AuthURL:         result.authURL,
		UserCode:        result.userCode,
		AcceptsCode:     acceptsCode,
		BrowserCaptured: result.fromHook,
		Method:          method,
		SubmitCode:      submitCode,
		Wait: func() error {
			<-exitedCh
			return exitErr()
		},
		Stop: stop,
	}, nil
}

// startBrowserCaptureOAuth launches a CLI OAuth command with a BROWSER capture
// hook (for example Claude Code's http://localhost:<port>/callback URL) without
// opening a browser on the daemon host. It also scans combined stdout/stderr
// for a matching authorization URL and optional device user_code, and keeps
// stdin open when acceptsCode is true so the caller can paste a manual code.
func startBrowserCaptureOAuth(
	ctx context.Context,
	runtimeKind string,
	executable string,
	args []string,
	env map[string]string,
	preferBrowserHook bool,
	acceptsCode bool,
	method string,
) (*OAuthSession, error) {
	hook, err := prepareOAuthHook(env, false)
	if err != nil {
		return nil, err
	}

	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.Env = envList(hook.runEnv)
	cmd.Cancel = func() error {
		return process.Signal(cmd, syscall.SIGTERM)
	}
	cmd.WaitDelay = 3 * time.Second
	if home := resolveHomeDir(hook.runEnv); home != "" {
		cmd.Dir = home
	}

	var (
		stdinMu     sync.Mutex
		stdinPipe   io.WriteCloser
		stdinClosed bool
	)
	if acceptsCode {
		stdinPipe, err = cmd.StdinPipe()
		if err != nil {
			hook.cleanup()
			return nil, err
		}
	}

	pipeRead, pipeWrite, err := os.Pipe()
	if err != nil {
		if stdinPipe != nil {
			_ = stdinPipe.Close()
		}
		hook.cleanup()
		return nil, err
	}
	cmd.Stdout = pipeWrite
	cmd.Stderr = pipeWrite
	if err := process.Start(cmd); err != nil {
		if stdinPipe != nil {
			_ = stdinPipe.Close()
		}
		_ = pipeRead.Close()
		_ = pipeWrite.Close()
		hook.cleanup()
		return nil, err
	}
	_ = pipeWrite.Close()

	exitedCh := make(chan struct{})
	var waitErr error
	go func() {
		waitErr = cmd.Wait()
		close(exitedCh)
	}()

	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			stdinMu.Lock()
			if stdinPipe != nil && !stdinClosed {
				stdinClosed = true
				_ = stdinPipe.Close()
			}
			stdinMu.Unlock()
			_ = process.Signal(cmd, syscall.SIGTERM)
			if !process.WaitEmpty(cmd, time.Second) {
				_ = process.Signal(cmd, syscall.SIGKILL)
				_ = process.WaitEmpty(cmd, 2*time.Second)
			}
			process.Release(cmd)
			_ = pipeRead.Close()
			hook.cleanup()
		})
	}

	var submitCode func(string) error
	if acceptsCode {
		submitCode = func(code string) error {
			if !isValidAuthCode(code) {
				return errors.New("Invalid authorization code")
			}
			stdinMu.Lock()
			defer stdinMu.Unlock()
			if stdinPipe == nil || stdinClosed {
				return errors.New("Native sign-in can no longer accept an authorization code")
			}
			if _, writeErr := io.WriteString(stdinPipe, code+"\n"); writeErr != nil {
				return writeErr
			}
			stdinClosed = true
			_ = stdinPipe.Close()
			return nil
		}
	}

	foundCh := make(chan parsedOAuth, 4)
	go scanOAuthStream(pipeRead, runtimeKind, method, foundCh)

	return finalizeOAuthSession(
		ctx, hook.captureFile, runtimeKind, method, preferBrowserHook, acceptsCode,
		foundCh, exitedCh, nil, func() error { return waitErr }, submitCode, stop,
	)
}

func scanOAuthStream(pipeRead io.Reader, runtimeKind, method string, foundCh chan<- parsedOAuth) {
	scanner := bufio.NewScanner(pipeRead)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	var authURL, userCode string
	for scanner.Scan() {
		rawLine := scanner.Text()
		if authURL == "" {
			for _, match := range osc8URLPattern.FindAllStringSubmatch(rawLine, -1) {
				if len(match) < 2 {
					continue
				}
				cleaned := strings.TrimRight(strings.TrimSpace(match[1]), ".,;:)")
				if validAuthURL(runtimeKind, method, cleaned) {
					authURL = cleaned
					if code := queryUserCode(authURL); code != "" {
						userCode = code
					}
					break
				}
			}
		}
		line := stripANSI(rawLine)
		if authURL == "" {
			for _, match := range genericURLPattern.FindAllString(line, -1) {
				cleaned := strings.TrimRight(match, ".,;:)")
				if validAuthURL(runtimeKind, method, cleaned) {
					authURL = cleaned
					if code := queryUserCode(authURL); code != "" {
						userCode = code
					}
					break
				}
			}
		}
		if userCode == "" {
			if sub := deviceCodePattern.FindStringSubmatch(line); len(sub) > 1 && len(sub[1]) <= maxUserCodeLength {
				userCode = sub[1]
			}
		}
		if authURL != "" && (userCode != "" || (method != "device" && !strings.Contains(authURL, "device"))) {
			select {
			case foundCh <- parsedOAuth{authURL: authURL, userCode: userCode}:
			default:
			}
			break
		}
	}
	if authURL != "" {
		select {
		case foundCh <- parsedOAuth{authURL: authURL, userCode: userCode}:
		default:
		}
	}
	// Always drain the pipe unconditionally (even if scanner hit ErrTooLong) so
	// verbose CLI output never blocks on a full kernel pipe buffer.
	_, _ = io.Copy(io.Discard, pipeRead)
}

func unixBrowserCaptureHookContent(captureFile string) (string, string) {
	return "capture-browser.sh", fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$1\" > %s\n", shellSingleQuote(captureFile))
}

func writeUnixBrowserCaptureHook(dir, captureFile string) (string, error) {
	fileName, content := unixBrowserCaptureHookContent(captureFile)
	hookPath := filepath.Join(dir, fileName)
	if err := os.WriteFile(hookPath, []byte(content), 0o700); err != nil { //nolint:gosec // G306: owner-only executable browser capture hook script
		return "", err
	}
	return hookPath, nil
}

func shellSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func writeBrowserOpenerShims(hookDir, captureFile string) (string, error) {
	binDir := filepath.Join(hookDir, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		return "", err
	}
	script := fmt.Sprintf(
		"#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    https://*)\n      printf '%%s\\n' \"$arg\" > %s\n      exit 0\n      ;;\n  esac\ndone\nexit 0\n",
		shellSingleQuote(captureFile),
	)
	for _, name := range []string{"open", "xdg-open"} {
		shimPath := filepath.Join(binDir, name)
		if err := os.WriteFile(shimPath, []byte(script), 0o700); err != nil { //nolint:gosec // G306: owner-only executable browser opener shim
			return "", err
		}
	}
	return binDir, nil
}

func prependPathEnv(env map[string]string, dir string) {
	pathKey := "PATH"
	existing := ""
	for key, value := range env {
		if strings.EqualFold(key, "PATH") {
			pathKey = key
			existing = value
			break
		}
	}
	if existing == "" {
		env[pathKey] = dir
		return
	}
	env[pathKey] = dir + string(os.PathListSeparator) + existing
}

func stripANSI(text string) string {
	withoutOSC := oscEscapePattern.ReplaceAllString(text, "")
	return ansiEscapePattern.ReplaceAllString(withoutOSC, "")
}

func extractAntigravityAuthURL(raw string) string {
	for _, match := range osc8URLPattern.FindAllStringSubmatch(raw, -1) {
		if len(match) < 2 {
			continue
		}
		candidate := strings.TrimRight(strings.TrimSpace(match[1]), ".,;:)")
		if validAuthURL("antigravity", "browser", candidate) {
			return candidate
		}
	}
	cleaned := stripANSI(raw)
	if idx := strings.LastIndexAny(cleaned, "\r\n"); idx >= 0 {
		cleaned = cleaned[:idx]
	} else {
		return ""
	}
	for _, match := range genericURLPattern.FindAllString(cleaned, -1) {
		candidate := strings.TrimRight(strings.TrimSpace(match), ".,;:)")
		if validAuthURL("antigravity", "browser", candidate) {
			return candidate
		}
	}
	return ""
}

func queryUserCode(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err == nil {
		if code := strings.TrimSpace(parsed.Query().Get("user_code")); code != "" && len(code) <= maxUserCodeLength {
			return code
		}
	}
	return ""
}

// ensureRuntimeConfigDir creates an explicitly configured CODEX_HOME or
// CLAUDE_CONFIG_DIR with owner-only permissions when it does not yet exist on
// disk. Codex CLI exits immediately on `codex login` when CODEX_HOME is set in
// the environment (for example from computer.json codex_auth_file on a fresh
// installation) before the directory has been created.
func ensureRuntimeConfigDir(runtimeKind string, env map[string]string) error {
	var envKey string
	switch runtimeKind {
	case "codex":
		envKey = "CODEX_HOME"
	case "claude":
		envKey = "CLAUDE_CONFIG_DIR"
	default:
		return nil
	}
	dir := envLookupCaseInsensitive(env, envKey)
	if dir == "" || !filepath.IsAbs(dir) {
		return nil
	}
	cleanDir := filepath.Clean(dir)
	if _, err := os.Lstat(cleanDir); err == nil {
		info, statErr := os.Stat(cleanDir)
		if statErr != nil {
			return statErr
		}
		if !info.IsDir() {
			return fmt.Errorf("%s %q is not a directory", envKey, cleanDir)
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return privatefs.EnsureDir(cleanDir)
}

func startOAuthFlow(ctx context.Context, runtimeKind, executable, method string, env map[string]string) (*OAuthSession, error) {
	if err := ensureRuntimeConfigDir(runtimeKind, env); err != nil {
		return nil, err
	}
	switch runtimeKind {
	case "claude":
		return startClaudeOAuth(ctx, executable, env)
	case "codex":
		return startCodexOAuth(ctx, executable, method, env)
	case "antigravity":
		return startAntigravityOAuth(ctx, executable, env)
	default:
		return nil, fmt.Errorf("OAuth sign-in is not supported for %q", runtimeKind)
	}
}

func startClaudeOAuth(ctx context.Context, executable string, env map[string]string) (*OAuthSession, error) {
	return startBrowserCaptureOAuth(ctx, "claude", executable, []string{"auth", "login"}, env, true, true, "browser")
}

func startCodexOAuth(ctx context.Context, executable, method string, env map[string]string) (*OAuthSession, error) {
	switch method {
	case "device":
		return startBrowserCaptureOAuth(ctx, "codex", executable, []string{"login", "--device-auth"}, env, false, false, "device")
	case "browser":
		return startBrowserCaptureOAuth(ctx, "codex", executable, []string{"login"}, env, true, false, "browser")
	default:
		session, err := startBrowserCaptureOAuth(ctx, "codex", executable, []string{"login"}, env, true, false, "browser")
		if err == nil || ctx.Err() != nil {
			return session, err
		}
		// If localhost:1455 cannot bind (for example another login is running),
		// fall back to Codex's RFC 8628 device-code flow within the same start budget.
		return startBrowserCaptureOAuth(ctx, "codex", executable, []string{"login", "--device-auth"}, env, false, false, "device")
	}
}

func startAntigravityOAuth(ctx context.Context, executable string, env map[string]string) (*OAuthSession, error) {
	session, err := startAntigravityPTYOAuth(ctx, executable, env)
	if errors.Is(err, errPTYUnsupported) {
		return nil, &SetupError{
			Code:      "RUNTIME_SETUP_UNSUPPORTED",
			Message:   "One-click Antigravity sign-in is not supported on this platform",
			Retryable: false,
		}
	}
	return session, err
}

// startAntigravityPTYOAuth drives agy's interactive TUI login inside a PTY:
// agy requires a controlling terminal to show its login method selector,
// launches open/xdg-open to open Google OAuth, and reads a pasted
// authorization code back from the terminal when not automatically redirected.
func startAntigravityPTYOAuth(ctx context.Context, executable string, env map[string]string) (*OAuthSession, error) {
	master, slave, err := openPTY()
	if err != nil {
		return nil, err
	}

	hook, err := prepareOAuthHook(env, true)
	if err != nil {
		_ = master.Close()
		_ = slave.Close()
		return nil, err
	}
	hook.runEnv["TERM"] = "xterm-256color"

	cmd := exec.CommandContext(ctx, executable)
	cmd.Env = envList(hook.runEnv)
	cmd.Cancel = func() error {
		signalPTYProcessGroup(cmd, syscall.SIGTERM)
		return nil
	}
	cmd.WaitDelay = 3 * time.Second
	if home := resolveHomeDir(hook.runEnv); home != "" {
		cmd.Dir = home
	}

	if err := startPTYCommand(cmd, slave); err != nil {
		_ = master.Close()
		_ = slave.Close()
		hook.cleanup()
		return nil, err
	}
	_ = slave.Close()

	exitedCh := make(chan struct{})
	var waitErr error
	go func() {
		waitErr = cmd.Wait()
		close(exitedCh)
	}()

	var (
		masterMu     sync.Mutex
		masterClosed bool
	)
	writeMaster := func(data []byte) error {
		masterMu.Lock()
		defer masterMu.Unlock()
		if masterClosed {
			return errors.New("Native sign-in can no longer accept input")
		}
		_, writeErr := master.Write(data)
		return writeErr
	}

	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			// Signal the PTY process group first so child trees exit cleanly,
			// then close the non-blocking master FD to unblock any reader.
			signalPTYProcessGroup(cmd, syscall.SIGTERM)
			select {
			case <-exitedCh:
			case <-time.After(time.Second):
				signalPTYProcessGroup(cmd, syscall.SIGKILL)
				select {
				case <-exitedCh:
				case <-time.After(2 * time.Second):
				}
			}
			masterMu.Lock()
			if !masterClosed {
				masterClosed = true
				_ = master.Close()
			}
			masterMu.Unlock()
			hook.cleanup()
		})
	}

	submitCode := func(code string) error {
		if !isValidAuthCode(code) {
			return errors.New("Invalid authorization code")
		}
		masterMu.Lock()
		defer masterMu.Unlock()
		if masterClosed {
			return errors.New("Native sign-in can no longer accept an authorization code")
		}
		if _, err := io.WriteString(master, code); err != nil {
			return err
		}
		// Give the TUI text input a brief tick to process pasted runes before Enter.
		time.Sleep(50 * time.Millisecond)
		if masterClosed {
			return errors.New("Native sign-in can no longer accept an authorization code")
		}
		_, err := io.WriteString(master, "\r")
		return err
	}

	foundCh := make(chan parsedOAuth, 4)
	firstOutputCh := make(chan struct{})
	go drainAntigravityPTY(master, firstOutputCh, foundCh)

	stopAutoEnter := startAntigravityAutoEnter(ctx, firstOutputCh, exitedCh, writeMaster)
	defer stopAutoEnter()

	return finalizeOAuthSession(
		ctx, hook.captureFile, "antigravity", "browser", true, true,
		foundCh, exitedCh, stopAutoEnter, func() error { return waitErr }, submitCode, stop,
	)
}

// drainAntigravityPTY drains the PTY master for the full session lifetime so
// TUI redraws never stall on a full kernel PTY buffer, forwarding the first
// matching Antigravity OAuth URL to foundCh.
func drainAntigravityPTY(master io.Reader, firstOutputCh chan struct{}, foundCh chan<- parsedOAuth) {
	buf := make([]byte, 4096)
	var sliding strings.Builder
	var firstOutputOnce sync.Once
	emitted := false
	for {
		n, readErr := master.Read(buf)
		if n > 0 {
			firstOutputOnce.Do(func() { close(firstOutputCh) })
			if !emitted {
				sliding.Write(buf[:n])
				text := sliding.String()
				if len(text) > 32768 {
					text = text[len(text)-32768:]
					sliding.Reset()
					sliding.WriteString(text)
				}
				if candidate := extractAntigravityAuthURL(text); candidate != "" {
					emitted = true
					select {
					case foundCh <- parsedOAuth{authURL: candidate}:
					default:
					}
				}
			}
		}
		if readErr != nil {
			return
		}
	}
}

func startAntigravityAutoEnter(
	ctx context.Context,
	firstOutputCh <-chan struct{},
	exitedCh <-chan struct{},
	writeMaster func([]byte) error,
) func() {
	stopCh := make(chan struct{})
	var stopOnce sync.Once
	go func() {
		select {
		case <-firstOutputCh:
		case <-time.After(800 * time.Millisecond):
		case <-stopCh:
			return
		case <-exitedCh:
			return
		case <-ctx.Done():
			return
		}
		// Wait briefly for the TUI login-method menu to finish initializing raw
		// input mode, then press Enter to choose the default Google OAuth item.
		select {
		case <-time.After(250 * time.Millisecond):
		case <-stopCh:
			return
		case <-exitedCh:
			return
		case <-ctx.Done():
			return
		}
		_ = writeMaster([]byte("\r"))

		// Retry Enter periodically until an OAuth URL is captured (closing
		// stopCh) so slow cold-start TUI mounts under load still receive Enter
		// once the login-method menu is ready.
		ticker := time.NewTicker(1500 * time.Millisecond)
		defer ticker.Stop()
		for range 8 {
			select {
			case <-ticker.C:
				_ = writeMaster([]byte("\r"))
			case <-stopCh:
				return
			case <-exitedCh:
				return
			case <-ctx.Done():
				return
			}
		}
	}()
	return func() {
		stopOnce.Do(func() { close(stopCh) })
	}
}

func hasSafeAuthPath(parsed *url.URL) bool {
	rawPath := parsed.EscapedPath()
	lowerRaw := strings.ToLower(rawPath)
	if strings.Contains(lowerRaw, "%2e") || strings.Contains(lowerRaw, "%2f") || strings.Contains(lowerRaw, "\\") {
		return false
	}
	for _, seg := range strings.Split(parsed.Path, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func validAuthURL(runtimeKind, method, raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxAuthURLLength {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.Port() != "" || !hasSafeAuthPath(parsed) {
		return false
	}
	cleanPath := path.Clean(parsed.Path)
	host := strings.ToLower(parsed.Hostname())
	switch runtimeKind {
	case "claude":
		if host == "claude.com" && cleanPath == "/cai/oauth/authorize" {
			return true
		}
		return (host == "claude.ai" || host == "platform.claude.com" || host == "console.anthropic.com") &&
			strings.HasPrefix(cleanPath, "/oauth/")
	case "codex":
		if host != "auth.openai.com" {
			return false
		}
		if cleanPath == "/codex/device" {
			return method != "browser"
		}
		if cleanPath != "/oauth/authorize" {
			return false
		}
		if method == "device" {
			return false
		}
		return validCodexRedirectURI(parsed.Query().Get("redirect_uri"))
	case "antigravity":
		return host == "accounts.google.com" &&
			(strings.HasPrefix(cleanPath, "/o/oauth2/") || strings.HasPrefix(cleanPath, "/signin/oauth/"))
	default:
		return false
	}
}

func validCodexRedirectURI(raw string) bool {
	if strings.TrimSpace(raw) == "" {
		return false
	}
	callback, err := url.Parse(raw)
	if err != nil || callback.Scheme != "http" || callback.User != nil || callback.RawQuery != "" || callback.Fragment != "" {
		return false
	}
	host := strings.ToLower(callback.Hostname())
	return host == "localhost" || host == "127.0.0.1"
}
