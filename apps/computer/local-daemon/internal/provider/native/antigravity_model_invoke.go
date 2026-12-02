package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	antigravityModelInvokeMaxBuffer = (1 << 20) + 4096
	antigravityModelMaxLineBytes    = 4 << 20
	antigravityModelPartialBytes    = 256 << 10
	antigravityModelBlankRun        = 2048
)

// AntigravityModelInvokeOptions configures one stateless headless Antigravity
// model invocation via `agy --input-format text --output-format stream-json`.
type AntigravityModelInvokeOptions struct {
	WorkDir        string
	ScratchDir     string
	Instructions   string
	Input          string
	Model          string
	Effort         string
	OutputSchema   json.RawMessage
	MaxOutputChars int
}

type antigravityPrintEvent struct {
	Event          string                  `json:"event"`
	ConversationID string                  `json:"conversation_id"`
	Init           *antigravityPrintInit   `json:"init"`
	StepUpdate     *antigravityPrintStep   `json:"step_update"`
	Result         *antigravityPrintResult `json:"result"`
}

type antigravityPrintInit struct {
	Model string `json:"model"`
}

type antigravityPrintUsage struct {
	InputTokens      int64 `json:"input_tokens"`
	OutputTokens     int64 `json:"output_tokens"`
	ThinkingTokens   int64 `json:"thinking_tokens"`
	CacheReadTokens  int64 `json:"cache_read_tokens"`
	CacheWriteTokens int64 `json:"cache_write_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
}

func (u antigravityPrintUsage) nonzero() bool {
	return u.InputTokens > 0 || u.OutputTokens > 0 || u.ThinkingTokens > 0 || u.CacheReadTokens > 0 || u.CacheWriteTokens > 0
}

func (u antigravityPrintUsage) add(other antigravityPrintUsage) antigravityPrintUsage {
	return antigravityPrintUsage{
		InputTokens:      u.InputTokens + max(other.InputTokens, 0),
		OutputTokens:     u.OutputTokens + max(other.OutputTokens, 0),
		ThinkingTokens:   u.ThinkingTokens + max(other.ThinkingTokens, 0),
		CacheReadTokens:  u.CacheReadTokens + max(other.CacheReadTokens, 0),
		CacheWriteTokens: u.CacheWriteTokens + max(other.CacheWriteTokens, 0),
		TotalTokens:      u.TotalTokens + max(other.TotalTokens, 0),
	}
}

// count maps `agy --output-format stream-json` usage onto TokenCount.
// Unlike ACP, stream-json output_tokens already includes thinking_tokens,
// while input_tokens excludes cache_read_tokens and cache_write_tokens.
func (u antigravityPrintUsage) count() TokenCount {
	out := max(u.OutputTokens, 0)
	return TokenCount{
		Input:      max(u.InputTokens, 0),
		Output:     out,
		CacheRead:  max(u.CacheReadTokens, 0),
		CacheWrite: max(u.CacheWriteTokens, 0),
		Reasoning:  min(max(u.ThinkingTokens, 0), out),
	}
}

// totalInputTokens returns the full prompt size including cached tokens.
func (u antigravityPrintUsage) totalInputTokens() int64 {
	return max(u.InputTokens, 0) + max(u.CacheReadTokens, 0) + max(u.CacheWriteTokens, 0)
}

type antigravityPrintStep struct {
	StepIndex int                    `json:"step_index"`
	State     string                 `json:"state"`
	StepType  string                 `json:"step_type"`
	TextDelta string                 `json:"text_delta"`
	ToolName  string                 `json:"tool_name"`
	Usage     *antigravityPrintUsage `json:"usage"`
}

type antigravityPrintResult struct {
	ConversationID   string                 `json:"conversation_id"`
	Status           string                 `json:"status"`
	Response         string                 `json:"response"`
	StructuredOutput json.RawMessage        `json:"structured_output"`
	Error            string                 `json:"error"`
	FinishedReason   string                 `json:"finished_reason"`
	Usage            *antigravityPrintUsage `json:"usage"`
}

// antigravityPrintEffort maps a requested reasoning effort onto the flag values
// accepted by `agy --effort` (low|medium|high|xhigh|max).
func antigravityPrintEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "":
		return ""
	case "none", "minimal", "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max":
		return "max"
	default:
		return ""
	}
}

func antigravityModelPrompt(instructions, input string) string {
	if instructions == "" {
		return input
	}
	return instructions + "\n\n<input>\n" + input + "\n</input>\n"
}

func antigravityHasCredentials(appDataDir string, env map[string]string) bool {
	if antigravityHasAPIKey(env) {
		return true
	}
	return localworkspace.AntigravityHasOAuthToken(appDataDir)
}

func antigravityPrintArgs(geminiDir, logFile, hooksDir, inputFormat, model, effort, schemaPath string) []string {
	args := []string{
		"--gemini_dir", geminiDir,
		"--log-file", logFile,
		"--add-dir", hooksDir,
		"--input-format", inputFormat,
		"--output-format", "stream-json",
		"--disable-slash-commands",
	}
	if model != "" && model != antigravityDefaultModel {
		args = append(args, "--model", model)
	}
	if cliEffort := antigravityPrintEffort(effort); cliEffort != "" {
		args = append(args, "--effort", cliEffort)
	}
	if schemaPath != "" {
		args = append(args, "--json-schema", schemaPath)
	}
	return args
}

func writeAntigravityModelInvokeHooks(hooksDir, daemonExecutable string, allowFinish bool) error {
	agentsDir := filepath.Join(hooksDir, ".agents")
	if err := privatefs.EnsureDir(hooksDir); err != nil {
		return err
	}
	if err := privatefs.EnsureDir(agentsDir); err != nil {
		return err
	}
	hookArg := antigravityHookDenyToolsArg
	if allowFinish {
		hookArg = antigravityHookDenyToolsAllowFinishArg
	}
	hooksFile := filepath.Join(agentsDir, "hooks.json")
	doc := map[string]any{
		"linger-model-invoke": map[string]any{
			"PreToolUse": []any{
				map[string]any{
					"matcher": "*",
					"hooks": []any{map[string]any{
						"type":    "command",
						"command": antigravityHookCommand(daemonExecutable, hookArg),
						"timeout": 10,
					}},
				},
			},
		},
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	if err := privatefs.WriteFile(hooksFile, append(encoded, '\n'), true); err != nil {
		return err
	}
	return sealAntigravityHookDir(hooksDir, agentsDir, hooksFile)
}

// antigravityStderrMonitor keeps a bounded stderr tail and triggers onAuth
// immediately if headless `agy` attempts an interactive OAuth login flow.
type antigravityStderrMonitor struct {
	tail          *errorTail
	mu            sync.Mutex
	line          []byte
	authTriggered bool
	onAuth        func()
}

func newAntigravityStderrMonitor(onAuth func()) *antigravityStderrMonitor {
	return &antigravityStderrMonitor{
		tail:   newErrorTail(nil, defaultStderrTail),
		onAuth: onAuth,
	}
}

func (m *antigravityStderrMonitor) Write(p []byte) (int, error) {
	_, _ = m.tail.Write(p)
	var trigger func()
	m.mu.Lock()
	if !m.authTriggered {
		for _, b := range p {
			if b == '\n' {
				if antigravityLooksLikeAuthPrompt(string(m.line)) {
					m.authTriggered = true
					trigger = m.onAuth
					m.line = m.line[:0]
					break
				}
				m.line = m.line[:0]
				continue
			}
			if len(m.line) < 1024 {
				m.line = append(m.line, b)
			}
		}
		if !m.authTriggered && antigravityLooksLikeAuthPrompt(string(m.line)) {
			m.authTriggered = true
			trigger = m.onAuth
		}
	}
	m.mu.Unlock()
	if trigger != nil {
		trigger()
	}
	return len(p), nil
}

func (m *antigravityStderrMonitor) sawAuthPrompt() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.authTriggered
}

func (m *antigravityStderrMonitor) text() string {
	return strings.TrimSpace(m.tail.Tail())
}

func antigravityLooksLikeAuthPrompt(text string) bool {
	lower := strings.ToLower(text)
	return strings.Contains(lower, "authentication required") ||
		strings.Contains(lower, "please visit the url to log in") ||
		strings.Contains(lower, "accounts.google.com/o/oauth2/auth")
}

// readAntigravityStreamLine reads one NDJSON line up to limit bytes. When a
// line exceeds limit, it drains the remainder of the line and returns
// oversized=true without error.
func readAntigravityStreamLine(reader *bufio.Reader, limit int) (line []byte, oversized bool, err error) {
	for {
		chunk, readErr := reader.ReadSlice('\n')
		if errors.Is(readErr, bufio.ErrBufferFull) {
			if !oversized {
				if len(line)+len(chunk) > limit {
					oversized = true
					line = line[:0]
				} else {
					line = append(line, chunk...)
				}
			}
			continue
		}
		if !oversized {
			if len(line)+len(chunk) > limit {
				oversized = true
				line = line[:0]
			} else {
				line = append(line, chunk...)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) && (len(line) > 0 || oversized) {
				return bytes.TrimRight(line, "\r\n"), oversized, nil
			}
			return bytes.TrimRight(line, "\r\n"), oversized, readErr
		}
		return bytes.TrimRight(line, "\r\n"), oversized, nil
	}
}

type antigravityPrintProcess struct {
	cmd    *exec.Cmd
	stdin  *os.File
	stdout *os.File
	stderr *antigravityStderrMonitor
	exited chan struct{}
	cancel context.CancelFunc

	waitMu  sync.Mutex
	waitErr error

	stopOnce  sync.Once
	confirmed bool
}

func startAntigravityPrintProcess(
	inv Invocation,
	dir string,
	logger *slog.Logger,
	args []string,
	onAuth func(),
) (*antigravityPrintProcess, error) {
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, err
	}
	procCtx, cancel := context.WithCancel(context.Background())
	stderr := newAntigravityStderrMonitor(func() {
		cancel()
		if onAuth != nil {
			onAuth()
		}
	})
	cmd := ownedCommand(procCtx, inv, args...)
	cmd.Dir = dir
	cmd.WaitDelay = antigravityPipeDrain
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, stderr
	startErr := process.Start(cmd)
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	if startErr != nil {
		cancel()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		return nil, fmt.Errorf("Antigravity could not be started: %w", ExplainExecError(startErr))
	}
	if logger != nil {
		logRuntimeLaunch(logger, "antigravity", "print", cmd)
	}
	p := &antigravityPrintProcess{
		cmd:    cmd,
		stdin:  stdinWrite,
		stdout: stdoutRead,
		stderr: stderr,
		exited: make(chan struct{}),
		cancel: cancel,
	}
	go func() {
		waitErr := cmd.Wait()
		p.waitMu.Lock()
		p.waitErr = waitErr
		p.waitMu.Unlock()
		close(p.exited)
	}()
	return p, nil
}

func (p *antigravityPrintProcess) exitError() error {
	p.waitMu.Lock()
	defer p.waitMu.Unlock()
	return p.waitErr
}

func (p *antigravityPrintProcess) gone() bool {
	select {
	case <-p.exited:
		return true
	default:
		return false
	}
}

func (p *antigravityPrintProcess) stop() bool {
	p.stopOnce.Do(func() {
		go func() { _ = p.stdin.Close() }()
		if !acpWait(p.exited, antigravityExitWait) {
			_ = process.Signal(p.cmd, syscall.SIGTERM)
			if !acpWait(p.exited, antigravityTermWait) {
				_ = process.Signal(p.cmd, syscall.SIGKILL)
				go func() { _ = p.stdout.Close() }()
				<-p.exited
			}
		}
		if !antigravityTreeGone(p.cmd, 100*time.Millisecond) {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
		}
		p.confirmed = antigravityTreeGone(p.cmd, antigravityGroupWait)
		_ = p.stdout.Close()
		p.cancel()
		if p.confirmed {
			process.Release(p.cmd)
		}
	})
	return p.confirmed
}

func antigravityPrintErrorFailure(errText, stderrText string, sawAuthPrompt bool) (code, message string, diag RuntimeFailureDiagnostics) {
	if sawAuthPrompt || antigravityLooksLikeAuthPrompt(errText) || antigravityLooksLikeAuthPrompt(stderrText) {
		return "authentication_required", "Antigravity sign-in is required", RuntimeFailureDiagnostics{}
	}
	primary := strings.TrimSpace(errText)
	if primary == "" {
		primary = strings.TrimSpace(stderrText)
	}
	if apiErr, ok := decodeAPIErrorData([]byte(primary)); ok {
		code, diag = ClassifyStructuredAPIError(apiErr)
		return code, primary, diag
	}
	if apiErr, ok := ParseStructuredAPIError(primary); ok {
		code, diag = ClassifyStructuredAPIError(apiErr)
		return code, primary, diag
	}
	if stderrText != "" && stderrText != primary {
		if apiErr, ok := decodeAPIErrorData([]byte(stderrText)); ok {
			code, diag = ClassifyStructuredAPIError(apiErr)
			return code, primary, diag
		}
		if apiErr, ok := ParseStructuredAPIError(stderrText); ok {
			code, diag = ClassifyStructuredAPIError(apiErr)
			return code, primary, diag
		}
	}
	evidence := strings.ToLower(primary + "\n" + stderrText)
	switch {
	case strings.Contains(evidence, "invalid model selection"),
		strings.Contains(evidence, "not recognized as a known model"),
		strings.Contains(evidence, "unknown model"):
		return "model_not_offered", primary, RuntimeFailureDiagnostics{}
	case strings.Contains(evidence, "authentication failed"),
		strings.Contains(evidence, "unauthenticated"),
		strings.Contains(evidence, "please sign in"),
		strings.Contains(evidence, "not logged in"):
		return "authentication_required", "Antigravity sign-in is required", RuntimeFailureDiagnostics{}
	case strings.Contains(evidence, "context length"),
		strings.Contains(evidence, "prompt is too long"),
		strings.Contains(evidence, "token limit"):
		return "context_too_long", primary, RuntimeFailureDiagnostics{}
	case strings.Contains(evidence, "flag provided but not defined"),
		strings.Contains(evidence, "unknown flag"),
		strings.Contains(evidence, "unrecognized option"):
		return "protocol_incompatible", primary, RuntimeFailureDiagnostics{}
	}
	return "", primary, RuntimeFailureDiagnostics{}
}

func extractAntigravityResultOutput(result *antigravityPrintResult, structured bool, streamed string) (string, error) {
	if structured {
		raw := bytes.TrimSpace(result.StructuredOutput)
		if len(raw) > 0 && !bytes.Equal(raw, []byte("null")) {
			return string(raw), nil
		}
	}
	if strings.TrimSpace(result.Response) != "" {
		return result.Response, nil
	}
	if strings.TrimSpace(streamed) != "" {
		return streamed, nil
	}
	if structured {
		return "", errors.New("Antigravity returned no structured output")
	}
	return "", errors.New("Antigravity ended the turn without a model response")
}

// InvokeAntigravityModel runs one stateless, tool-disabled headless Antigravity
// prompt against an isolated temporary Gemini directory without touching the
// user's ~/.gemini/antigravity-cli store. When opts.OutputSchema is non-empty,
// it enforces the schema natively via `--json-schema` and allows only the
// internal `finish` tool in its PreToolUse hook.
func InvokeAntigravityModel(
	ctx context.Context,
	profile Profile,
	opts AntigravityModelInvokeOptions,
) (outcome Outcome, reportedModel string, err error) {
	started := time.Now()
	program, err := antigravityResolveProgram(profile.Program)
	if err != nil {
		return Outcome{}, "", err
	}
	if localworkspace.AntigravityUserAppDataDir(profile.Env) == "" && !antigravityHasAPIKey(profile.Env) {
		return Outcome{}, "", errors.New("Antigravity background call requires HOME or Gemini API key")
	}
	homeBase := filepath.Join(opts.ScratchDir, "antigravity-home")
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(homeBase, profile.Env, true)
	if err != nil {
		return Outcome{}, "", err
	}
	failed := func(code, message string) Outcome {
		return Outcome{
			Status:       statusFailed,
			FailureCode:  code,
			Error:        message,
			PublicDetail: message,
			ElapsedMs:    time.Since(started).Milliseconds(),
		}
	}
	if !antigravityHasCredentials(localworkspace.AntigravityAppDataDir(homeBase), profile.Env) {
		out := failed("authentication_required", "Antigravity sign-in is required")
		out.ExitConfirmed = true
		return out, "", nil
	}

	daemonExe, err := os.Executable()
	if err != nil {
		return Outcome{}, "", fmt.Errorf("locate Daemon executable for Antigravity model invoke hooks: %w", err)
	}
	structured := len(bytes.TrimSpace(opts.OutputSchema)) > 0
	hooksDir := filepath.Join(opts.ScratchDir, "antigravity-hooks")
	if err := writeAntigravityModelInvokeHooks(hooksDir, daemonExe, structured); err != nil {
		unlockAntigravityHookDir(hooksDir)
		return Outcome{}, "", err
	}
	if resolved, evalErr := filepath.EvalSymlinks(hooksDir); evalErr == nil && resolved != "" {
		hooksDir = resolved
	}
	defer unlockAntigravityHookDir(hooksDir)

	schemaPath := ""
	if structured {
		schemaPath = filepath.Join(opts.ScratchDir, "schema.json")
		if err := privatefs.WriteFile(schemaPath, opts.OutputSchema, true); err != nil {
			return Outcome{}, "", fmt.Errorf("write Antigravity output schema: %w", err)
		}
	}

	logger := profile.Logger
	if logger == nil {
		logger = slog.Default()
	}
	args := antigravityPrintArgs(geminiDir, logFile, hooksDir, "text", opts.Model, opts.Effort, schemaPath)
	proc, err := startAntigravityPrintProcess(profileInvocation(program, nil, profile.Env), opts.WorkDir, logger, args, nil)
	if err != nil {
		return Outcome{}, "", err
	}

	promptText := antigravityModelPrompt(opts.Instructions, opts.Input)
	go func() {
		_, _ = io.WriteString(proc.stdin, promptText)
		_ = proc.stdin.Close()
	}()

	stopWatch := context.AfterFunc(ctx, func() {
		go proc.stop()
	})
	defer func() {
		stopWatch()
		confirmed := proc.stop()
		outcome.ExitConfirmed = confirmed
		outcome.ExitUnconfirmed = !confirmed
	}()

	reader := bufio.NewReaderSize(proc.stdout, 64<<10)
	var (
		streamed    strings.Builder
		streamRunes int
		blankRun    int
		overflowed  bool
		stepUsage   antigravityPrintUsage
		finalResult *antigravityPrintResult
	)
	for {
		line, oversized, readErr := readAntigravityStreamLine(reader, antigravityModelMaxLineBytes)
		if oversized {
			overflowed = true
			go proc.stop()
			break
		}
		if len(line) > 0 {
			var ev antigravityPrintEvent
			if json.Unmarshal(line, &ev) == nil {
				switch ev.Event {
				case "init":
					if ev.Init != nil && strings.TrimSpace(ev.Init.Model) != "" {
						reportedModel = strings.TrimSpace(ev.Init.Model)
					}
				case "step_update":
					if ev.StepUpdate != nil {
						if ev.StepUpdate.Usage != nil {
							stepUsage = stepUsage.add(*ev.StepUpdate.Usage)
						}
						if delta := ev.StepUpdate.TextDelta; delta != "" {
							remaining := antigravityModelInvokeMaxBuffer - streamed.Len()
							if len(delta) > remaining {
								if remaining > 0 {
									streamed.WriteString(delta[:remaining])
								}
								overflowed = true
							} else {
								streamed.WriteString(delta)
							}
							streamRunes += utf8.RuneCountInString(delta)
							for _, r := range delta {
								if unicode.IsSpace(r) {
									blankRun++
								} else {
									blankRun = 0
								}
							}
							if blankRun >= antigravityModelBlankRun || (opts.MaxOutputChars > 0 && streamRunes > opts.MaxOutputChars) {
								overflowed = true
							}
							if overflowed {
								go proc.stop()
							}
						}
					}
				case "result":
					if ev.Result != nil {
						finalResult = ev.Result
					}
				}
			}
		}
		if overflowed {
			break
		}
		if readErr != nil {
			break
		}
	}

	if reportedModel == "" && opts.Model != "" && opts.Model != antigravityDefaultModel {
		reportedModel = opts.Model
	}
	usageModelKey := reportedModel
	if usageModelKey == "" {
		usageModelKey = antigravityDefaultModel
	}
	attachUsage := func(out *Outcome, u *antigravityPrintUsage) {
		var chosen antigravityPrintUsage
		if u != nil && u.nonzero() {
			chosen = *u
		} else if stepUsage.nonzero() {
			chosen = stepUsage
		}
		if chosen.nonzero() {
			count := chosen.count()
			out.Usage = map[string]TokenCount{usageModelKey: count}
			out.LastUsage = map[string]TokenCount{usageModelKey: count}
		}
	}

	if proc.stderr.sawAuthPrompt() {
		out := failed("authentication_required", "Antigravity sign-in is required")
		attachUsage(&out, nil)
		return out, reportedModel, nil
	}
	if status := interruptedStatus(ctx); status != "" {
		out := Outcome{
			Status:    status,
			Error:     "Antigravity model invocation failed: " + ctx.Err().Error(),
			Output:    truncateBytes(streamed.String(), antigravityModelPartialBytes),
			ElapsedMs: time.Since(started).Milliseconds(),
		}
		attachUsage(&out, nil)
		return out, reportedModel, nil
	}
	if overflowed {
		out := failed("output_limited", "Antigravity background reply exceeds output limit")
		out.Output = truncateBytes(streamed.String(), antigravityModelPartialBytes)
		attachUsage(&out, nil)
		return out, reportedModel, nil
	}

	if finalResult == nil {
		// Wait briefly for process exit so stderr and exit code are populated.
		acpWait(proc.exited, antigravityExitWait)
		code, message, diag := antigravityPrintErrorFailure("", proc.stderr.text(), proc.stderr.sawAuthPrompt())
		if message == "" {
			if waitErr := proc.exitError(); waitErr != nil {
				message = "Antigravity exited before the turn finished: " + waitErr.Error()
			} else {
				message = "Antigravity exited before the turn finished"
			}
		}
		out := failed(code, message)
		out.Diagnostics = diag
		attachUsage(&out, nil)
		return out, reportedModel, nil
	}

	if !strings.EqualFold(finalResult.Status, "SUCCESS") {
		code, message, diag := antigravityPrintErrorFailure(finalResult.Error, proc.stderr.text(), proc.stderr.sawAuthPrompt())
		if message == "" {
			message = "Antigravity model invocation failed: " + finalResult.Status
		}
		out := failed(code, message)
		out.Diagnostics = diag
		attachUsage(&out, finalResult.Usage)
		return out, reportedModel, nil
	}

	output, extractErr := extractAntigravityResultOutput(finalResult, structured, streamed.String())
	if extractErr != nil {
		out := failed("", extractErr.Error())
		attachUsage(&out, finalResult.Usage)
		return out, reportedModel, nil
	}
	if len(output) > antigravityModelInvokeMaxBuffer || (opts.MaxOutputChars > 0 && utf8.RuneCountInString(output) > opts.MaxOutputChars) {
		out := failed("output_limited", "Antigravity background reply exceeds output limit")
		out.Output = truncateBytes(output, antigravityModelPartialBytes)
		attachUsage(&out, finalResult.Usage)
		return out, reportedModel, nil
	}

	outcome = Outcome{
		Status:    statusCompleted,
		Output:    output,
		ElapsedMs: time.Since(started).Milliseconds(),
	}
	attachUsage(&outcome, finalResult.Usage)
	return outcome, reportedModel, nil
}
