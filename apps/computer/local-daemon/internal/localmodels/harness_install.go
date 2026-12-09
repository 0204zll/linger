package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	harnessPlanTimeout  = 2 * time.Minute
	harnessApplyTimeout = 20 * time.Minute
	harnessMaxOutput    = 4 * 1024 * 1024
)

var hex64Pattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

// HarnessProgress reports byte download progress during `localmodels harness apply`.
type HarnessProgress struct {
	Completed int64
	Total     int64
}

// HarnessError represents a structured failure from `localmodels harness plan`
// or `localmodels harness apply`.
type HarnessError struct {
	Code               string
	Message            string
	Retryable          bool
	UnsupportedRuntime bool
}

func (e *HarnessError) Error() string { return e.Message }

// PinnedRuntimeVersions reads the latest pinned Runtime versions shipped in the
// installed localmodels kit's runtime-lock.json without spawning Python. It
// returns nil when the kit is unavailable or unreadable.
func (t Tool) PinnedRuntimeVersions() map[string]string {
	if !t.installed() {
		return nil
	}
	raw, err := readBounded(filepath.Join(t.ModuleDirectory, "localmodels", "runtime-lock.json"), 1024*1024)
	if err != nil {
		return nil
	}
	var lock struct {
		Schema   string            `json:"schema"`
		Versions map[string]string `json:"versions"`
	}
	if err := json.Unmarshal(raw, &lock); err != nil || lock.Schema != "localmodels.runtime-lock/v1" || len(lock.Versions) == 0 {
		return nil
	}
	result := make(map[string]string, len(lock.Versions))
	for kind, version := range lock.Versions {
		trimmedKind := strings.TrimSpace(kind)
		trimmedVersion := strings.TrimSpace(version)
		if trimmedKind != "" && trimmedVersion != "" {
			result[trimmedKind] = trimmedVersion
		}
	}
	if len(result) == 0 {
		return nil
	}
	return result
}

// InstallHarness installs or upgrades runtimeKind into harnessRoot using the
// pinned `localmodels harness plan` and `localmodels harness apply --jsonl`
// workflow, streaming byte progress to onProgress when provided.
func (t Tool) InstallHarness(
	ctx context.Context,
	environment map[string]string,
	harnessRoot string,
	runtimeKind string,
	nodeExecutable string,
	onProgress func(HarnessProgress),
) (string, error) {
	return t.installHarness(ctx, environment, harnessRoot, runtimeKind, nodeExecutable, false, onProgress)
}

// UpdateHarness installs the latest pinned release of runtimeKind into
// harnessRoot even when an older compatible executable already exists on PATH
// or under harnessRoot.
func (t Tool) UpdateHarness(
	ctx context.Context,
	environment map[string]string,
	harnessRoot string,
	runtimeKind string,
	nodeExecutable string,
	onProgress func(HarnessProgress),
) (string, error) {
	return t.installHarness(ctx, environment, harnessRoot, runtimeKind, nodeExecutable, true, onProgress)
}

func (t Tool) installHarness(
	ctx context.Context,
	environment map[string]string,
	harnessRoot string,
	runtimeKind string,
	nodeExecutable string,
	forceInstall bool,
	onProgress func(HarnessProgress),
) (string, error) {
	if !t.installed() {
		return "", &HarnessError{
			Code:      "LOCALMODELS_RUNTIME_UNAVAILABLE",
			Message:   "The localmodels tool is unavailable on this Computer.",
			Retryable: true,
		}
	}
	root := strings.TrimSpace(harnessRoot)
	if root == "" {
		root = HarnessRoot(t.StateDirectory)
	}
	if root == "" || !filepath.IsAbs(root) {
		return "", &HarnessError{
			Code:      "LOCALMODELS_RUNTIME_UNAVAILABLE",
			Message:   "Runtime harness directory is not configured.",
			Retryable: false,
		}
	}
	if err := privatefs.EnsureDir(root); err != nil {
		return "", fmt.Errorf("prepare harness directory: %w", err)
	}
	lockFile, acquired, err := privatefs.AcquireLock(filepath.Join(root, ".install.lock"))
	if err != nil {
		return "", fmt.Errorf("acquire runtime install lock: %w", err)
	}
	if !acquired {
		return "", &HarnessError{
			Code:      "RUNTIME_SETUP_BUSY",
			Message:   "Another runtime installation is already running. Retry when it finishes.",
			Retryable: true,
		}
	}
	defer privatefs.ReleaseLock(lockFile)

	planParent := filepath.Join(filepath.Dir(root), "setup", "harness-plans")
	if err := privatefs.EnsureDir(planParent); err != nil {
		planParent = root
	}
	tempDir, err := os.MkdirTemp(planParent, "plan-*")
	if err != nil {
		return "", fmt.Errorf("create harness plan temp dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(tempDir) }()
	if resolved, evalErr := filepath.EvalSymlinks(tempDir); evalErr == nil {
		tempDir = resolved
	}
	_ = privatefs.EnsureDir(tempDir)

	planFile := filepath.Join(tempDir, "plan.json")
	planArgs := []string{
		"-P", "-s", "-m", "localmodels", "harness", "plan",
		"--runtime", runtimeKind,
		"--root", root,
		"--out", planFile,
		"--json",
	}
	if strings.TrimSpace(nodeExecutable) != "" && filepath.IsAbs(nodeExecutable) {
		planArgs = append(planArgs, "--node", nodeExecutable)
	}

	planCtx, planCancel := context.WithTimeout(ctx, harnessPlanTimeout)
	stdout, stderr, exitCode, runErr := t.runBuffered(planCtx, environment, tempDir, "harness-plan", harnessMaxOutput, planArgs, nil)
	planCancel()
	if runErr != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", &HarnessError{
			Code:      "LOCALMODELS_RUNTIME_UNAVAILABLE",
			Message:   "Runtime plan failed to run.",
			Retryable: true,
		}
	}
	if exitCode != 0 {
		return "", parseHarnessFailure("plan", runtimeKind, exitCode, stdout, stderr)
	}

	planBytes, err := readBounded(planFile, 1024*1024)
	if err != nil {
		return "", fmt.Errorf("read harness plan: %w", err)
	}
	var planDoc struct {
		Schema  string `json:"schema"`
		ID      string `json:"id"`
		Runtime string `json:"runtime"`
	}
	if err := json.Unmarshal(planBytes, &planDoc); err != nil ||
		planDoc.Schema != "localmodels.harness-plan/v1" ||
		planDoc.Runtime != runtimeKind ||
		!hex64Pattern.MatchString(planDoc.ID) {
		return "", &HarnessError{
			Code:      "RUNTIME_PLAN_REFUSED",
			Message:   "The localmodels runtime plan response was invalid.",
			Retryable: true,
		}
	}

	planID := planDoc.ID
	if forceInstall {
		if rewrittenID, rewritten, rewriteErr := forceHarnessPlanInstall(planBytes, planFile); rewriteErr != nil {
			return "", fmt.Errorf("prepare harness update plan: %w", rewriteErr)
		} else if rewritten {
			planID = rewrittenID
		}
	}

	applyOnce := func() (string, error) {
		applyCtx, applyCancel := context.WithTimeout(ctx, harnessApplyTimeout)
		defer applyCancel()
		return t.runHarnessApply(applyCtx, environment, planFile, planID, runtimeKind, onProgress)
	}
	exe, applyErr := applyOnce()
	if applyErr != nil {
		var typed *HarnessError
		if runtime.GOOS == "windows" && ctx.Err() == nil && errors.As(applyErr, &typed) && typed.Code == "RUNTIME_VERSION_EXECUTION_FAILED" {
			timer := time.NewTimer(3 * time.Second)
			select {
			case <-ctx.Done():
				timer.Stop()
				return "", ctx.Err()
			case <-timer.C:
			}
			exe, applyErr = applyOnce()
		}
	}
	if applyErr != nil {
		return "", applyErr
	}
	return exe, nil
}

func (t Tool) runHarnessApply(
	ctx context.Context,
	environment map[string]string,
	planFile string,
	approveID string,
	runtimeKind string,
	onProgress func(HarnessProgress),
) (string, error) {
	args := []string{
		"-P", "-s", "-m", "localmodels", "harness", "apply",
		planFile, "--approve", approveID, "--jsonl",
	}
	cmd := t.commandArgs(environment, args)
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return "", err
	}
	if err := process.Start(cmd); err != nil {
		return "", err
	}
	defer process.Release(cmd)

	stopWatch := make(chan struct{})
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			_ = process.Signal(cmd, syscall.SIGTERM)
			if !process.WaitEmpty(cmd, 2*time.Second) {
				_ = process.Signal(cmd, syscall.SIGKILL)
				_ = process.WaitEmpty(cmd, 2*time.Second)
			}
		case <-stopWatch:
		}
	}()
	defer func() {
		close(stopWatch)
		<-watchDone
	}()

	stderrDone := make(chan []byte, 1)
	go func() {
		data, _ := io.ReadAll(io.LimitReader(stderrPipe, 8192))
		// Drain remaining stderr so verbose output beyond 8 KiB cannot fill
		// the pipe buffer and deadlock the child process.
		_, _ = io.Copy(io.Discard, stderrPipe)
		stderrDone <- data
	}()

	var (
		installedExecutable string
		lastError           *HarnessError
		lastLine            string
	)
	scanner := bufio.NewScanner(stdoutPipe)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		lastLine = line
		var event map[string]any
		if json.Unmarshal([]byte(line), &event) != nil {
			continue
		}
		if event["kind"] == "progress" && event["unit"] == "bytes" && onProgress != nil {
			completed, ok := jsonInt64(event["completed"])
			if ok && completed >= 0 {
				total, _ := jsonInt64(event["total"])
				onProgress(HarnessProgress{Completed: completed, Total: total})
			}
			continue
		}
		switch event["schema"] {
		case "localmodels.harness-error/v1":
			code, _ := event["code"].(string)
			msg, _ := event["message"].(string)
			if code != "" || msg != "" {
				lastError = &HarnessError{
					Code:      nonEmptyOr(code, "RUNTIME_ACTION_FAILED"),
					Message:   nonEmptyOr(msg, "Runtime installation failed."),
					Retryable: true,
				}
			}
		case "localmodels.harness-status/v1":
			if exe := extractInstalledHarnessExecutable([]byte(line), runtimeKind); exe != "" {
				installedExecutable = exe
			}
		}
	}

	waitErr := cmd.Wait()
	stderrBytes := <-stderrDone
	if waitErr != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if lastError != nil {
			return "", lastError
		}
		exitCode := 1
		if cmd.ProcessState != nil {
			exitCode = cmd.ProcessState.ExitCode()
		}
		return "", parseHarnessFailure("apply", runtimeKind, exitCode, []byte(lastLine), stderrBytes)
	}
	if installedExecutable == "" {
		return "", &HarnessError{
			Code:      "RUNTIME_ACTION_FAILED",
			Message:   fmt.Sprintf("Runtime %s did not report an installed executable after apply.", runtimeKind),
			Retryable: true,
		}
	}
	return installedExecutable, nil
}

func extractInstalledHarnessExecutable(raw []byte, runtimeKind string) string {
	var doc struct {
		Schema   string `json:"schema"`
		Runtimes []struct {
			Runtime    string `json:"runtime"`
			Installed  bool   `json:"installed"`
			Executable string `json:"executable"`
		} `json:"runtimes"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Schema != "localmodels.harness-status/v1" {
		return ""
	}
	for _, row := range doc.Runtimes {
		if row.Runtime == runtimeKind && row.Installed && strings.TrimSpace(row.Executable) != "" {
			return strings.TrimSpace(row.Executable)
		}
	}
	return ""
}

func parseHarnessFailure(phase, runtimeKind string, exitCode int, stdout, stderr []byte) *HarnessError {
	last := strings.TrimSpace(string(stdout))
	if idx := strings.LastIndexByte(last, '\n'); idx >= 0 {
		last = strings.TrimSpace(last[idx+1:])
	}
	var payload struct {
		Schema  string `json:"schema"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if last != "" && json.Unmarshal([]byte(last), &payload) == nil && payload.Schema == "localmodels.harness-error/v1" {
		code := payload.Code
		if code == "" {
			if phase == "plan" {
				code = "RUNTIME_PLAN_REFUSED"
			} else {
				code = "RUNTIME_ACTION_FAILED"
			}
		}
		msg := strings.TrimSpace(payload.Message)
		if msg == "" {
			msg = fmt.Sprintf("Runtime %s %s failed.", runtimeKind, phase)
		}
		unsupported := strings.Contains(strings.ToLower(msg), "unknown runtime")
		return &HarnessError{
			Code:               code,
			Message:            msg,
			Retryable:          !unsupported,
			UnsupportedRuntime: unsupported,
		}
	}
	errText := strings.TrimSpace(string(stderr))
	lower := strings.ToLower(errText)
	if exitCode == 2 && (strings.Contains(lower, "invalid choice") || strings.Contains(lower, "unknown runtime")) {
		return &HarnessError{
			Code:               "RUNTIME_SETUP_UNSUPPORTED",
			Message:            fmt.Sprintf("Installed localmodels kit does not support %s yet.", runtimeKind),
			Retryable:          false,
			UnsupportedRuntime: true,
		}
	}
	msg := fmt.Sprintf("Runtime %s %s failed (exit %d).", runtimeKind, phase, exitCode)
	if errText != "" {
		lines := strings.Split(errText, "\n")
		tail := strings.TrimSpace(lines[len(lines)-1])
		if tail != "" {
			msg = tail
		}
	}
	code := "RUNTIME_ACTION_FAILED"
	if phase == "plan" {
		code = "RUNTIME_PLAN_REFUSED"
	}
	return &HarnessError{
		Code:      code,
		Message:   msg,
		Retryable: true,
	}
}

func jsonInt64(value any) (int64, bool) {
	switch v := value.(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	default:
		return 0, false
	}
}

func nonEmptyOr(value, fallback string) string {
	if trimmed := strings.TrimSpace(value); trimmed != "" {
		return trimmed
	}
	return fallback
}

// forceHarnessPlanInstall converts a `reuse` harness plan into an explicit
// `install` plan for the locked release so `localmodels harness apply` installs
// the newer pinned binary even when an older compatible binary exists on PATH
// or under harnessRoot. Compatibility shim until upstream `localmodels harness
// plan` gains a native `--force` flag and all older kits age out.
func forceHarnessPlanInstall(planBytes []byte, planFile string) (string, bool, error) {
	dec := json.NewDecoder(bytes.NewReader(planBytes))
	dec.UseNumber()
	var plan map[string]any
	if err := dec.Decode(&plan); err != nil {
		return "", false, err
	}
	action, _ := plan["action"].(string)
	if action != "reuse" {
		return "", false, nil
	}
	artifacts, _ := plan["artifacts"].([]any)
	if len(artifacts) == 0 {
		return "", false, nil
	}
	plan["action"] = "install"
	plan["command"] = []any{}
	delete(plan, "id")
	planID, err := computeHarnessPlanID(plan)
	if err != nil {
		return "", false, err
	}
	plan["id"] = planID
	encoded, err := encodePythonCompatibleJSON(plan)
	if err != nil {
		return "", false, err
	}
	if err := os.WriteFile(planFile, encoded, 0o600); err != nil {
		return "", false, err
	}
	return planID, true, nil
}

// computeHarnessPlanID matches localmodels.runtime_cli.plan_id: SHA-256 of
// json.dumps({k: v for k, v in plan.items() if k != "id"}, sort_keys=True, separators=(",", ":")).
func computeHarnessPlanID(plan map[string]any) (string, error) {
	withoutID := make(map[string]any, len(plan))
	for key, value := range plan {
		if key == "id" {
			continue
		}
		withoutID[key] = value
	}
	canonical, err := encodePythonCompatibleJSON(withoutID)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]), nil
}

func encodePythonCompatibleJSON(value any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	raw := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	return escapeNonASCIIJSON(raw), nil
}

func escapeNonASCIIJSON(raw []byte) []byte {
	var out bytes.Buffer
	out.Grow(len(raw) + 16)
	inString := false
	escaped := false
	for i := 0; i < len(raw); {
		b := raw[i]
		if !inString {
			if b == '"' {
				inString = true
			}
			out.WriteByte(b)
			i++
			continue
		}
		if escaped {
			// Match Python json.dumps short escapes for backspace and formfeed.
			if b == 'u' && i+5 <= len(raw) {
				hexCode := string(raw[i+1 : i+5])
				if hexCode == "0008" {
					out.WriteByte('b')
					escaped = false
					i += 5
					continue
				}
				if hexCode == "000c" || hexCode == "000C" {
					out.WriteByte('f')
					escaped = false
					i += 5
					continue
				}
			}
			out.WriteByte(b)
			escaped = false
			i++
			continue
		}
		if b == '\\' {
			out.WriteByte(b)
			escaped = true
			i++
			continue
		}
		if b == '"' {
			inString = false
			out.WriteByte(b)
			i++
			continue
		}
		if b < 0x80 {
			out.WriteByte(b)
			i++
			continue
		}
		r, size := utf8.DecodeRune(raw[i:])
		if r <= 0xFFFF {
			_, _ = fmt.Fprintf(&out, `\u%04x`, r)
		} else {
			r1, r2 := utf16.EncodeRune(r)
			_, _ = fmt.Fprintf(&out, `\u%04x\u%04x`, r1, r2)
		}
		i += size
	}
	return out.Bytes()
}
