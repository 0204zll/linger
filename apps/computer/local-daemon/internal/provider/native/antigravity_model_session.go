package native

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	antigravityModelSessionIdle = 10 * time.Minute
	// antigravityModelSessionMaxInput retires a resident conversation once a
	// turn's total input reaches it, so accumulated history stays bounded.
	antigravityModelSessionMaxInput int64 = 150_000
)

const antigravityModelSessionMaxProcs = 4

// ErrAntigravityModelSessionBusy reports that the session's resident process
// is answering another call or the session pool is full. The caller runs this
// call on its own.
var ErrAntigravityModelSessionBusy = errors.New("Antigravity model session is busy")

// ErrAntigravityModelOutputLimit means the session turn exceeded its call's
// MaxOutputChars or output buffer limit and was stopped; the answer carries
// what it streamed.
var ErrAntigravityModelOutputLimit = errors.New("Antigravity model reply exceeded its output limit")

// AntigravityModelFailureError carries the classified failure code and
// structured diagnostics reported on a failed Antigravity session turn.
type AntigravityModelFailureError struct {
	FailureCode string
	Message     string
	Diagnostics RuntimeFailureDiagnostics
}

func (e *AntigravityModelFailureError) Error() string { return e.Message }

// AntigravityModelRuntime describes the installed Antigravity runtime for
// resident structured model sessions.
type AntigravityModelRuntime struct {
	Executable      string
	Version         string
	Model           string
	Environment     map[string]string
	Dir             string
	Root            string
	AuthFingerprint string
	Logger          *slog.Logger
}

// AntigravityModelCall is one structured turn in a resident Antigravity
// session.
type AntigravityModelCall struct {
	Session        string
	Instructions   string
	Input          string
	OutputSchema   json.RawMessage
	Effort         string
	MaxOutputChars int
}

// AntigravityModelAnswer is the final message of a session turn and the
// per-turn delta token usage.
type AntigravityModelAnswer struct {
	Text        string
	Model       string
	Input       int64
	CachedInput int64
	CacheWrite  int64
	Output      int64
	Reasoning   int64
}

// AntigravityModelSessions manages resident headless `agy` processes
// (`--input-format stream-json --output-format stream-json --json-schema`) for
// structured calls that share a Session key. Turn 1 sends instructions and
// input; later turns send only the new input on the same conversation so the
// provider serves the unchanged prompt and schema prefix from cache.
type AntigravityModelSessions struct {
	// Idle stops an unused session after this long without a call; zero uses
	// ten minutes.
	Idle time.Duration
	// MaxInputTokens retires a session once a turn's total input reaches it;
	// zero uses 150,000.
	MaxInputTokens int64
	// MaxProcs caps concurrent resident sessions; zero uses 4.
	MaxProcs int

	mu       sync.Mutex
	seq      int
	sessions map[string]*antigravityModelSession
	idle     *time.Timer
	idleTurn int
}

type antigravityModelSession struct {
	key        string
	signature  string
	sessionDir string
	hooksDir   string
	proc       *antigravityPrintProcess
	reader     *bufio.Reader
	model      string
	turns      int
	prevUsage  antigravityPrintUsage
	lastUsed   time.Time
	busy       bool
}

func antigravityModelSessionSignature(runtime AntigravityModelRuntime, call AntigravityModelCall) string {
	digest := sha256.New()
	parts := []string{
		runtime.Executable,
		runtime.Version,
		runtime.Model,
		runtime.Dir,
		runtime.AuthFingerprint,
		call.Instructions,
		string(call.OutputSchema),
		antigravityPrintEffort(call.Effort),
	}
	for _, part := range parts {
		_, _ = fmt.Fprintf(digest, "%d:%s", len(part), part)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func (s *AntigravityModelSessions) maxInput() int64 {
	if s.MaxInputTokens > 0 {
		return s.MaxInputTokens
	}
	return antigravityModelSessionMaxInput
}

func (s *AntigravityModelSessions) maxProcs() int {
	if s.MaxProcs > 0 {
		return s.MaxProcs
	}
	return antigravityModelSessionMaxProcs
}

func (s *AntigravityModelSessions) idleDuration() time.Duration {
	if s.Idle > 0 {
		return s.Idle
	}
	return antigravityModelSessionIdle
}

// Run answers one structured call on its session's resident Antigravity
// process, starting one when needed. Any failure, limit breach, or input-size
// threshold retires the process so the next call starts fresh.
func (s *AntigravityModelSessions) Run(
	ctx context.Context,
	runtime AntigravityModelRuntime,
	call AntigravityModelCall,
) (AntigravityModelAnswer, error) {
	sig := antigravityModelSessionSignature(runtime, call)

	s.mu.Lock()
	if s.sessions == nil {
		s.sessions = map[string]*antigravityModelSession{}
	}
	existing := s.sessions[call.Session]
	if existing != nil && existing.busy {
		s.mu.Unlock()
		return AntigravityModelAnswer{}, ErrAntigravityModelSessionBusy
	}
	var toStop []*antigravityModelSession
	if existing != nil && (existing.signature != sig || existing.proc.gone()) {
		delete(s.sessions, call.Session)
		toStop = append(toStop, existing)
		existing = nil
	}
	if existing == nil && len(s.sessions) >= s.maxProcs() {
		victim := s.oldestIdleLocked()
		if victim == nil {
			s.mu.Unlock()
			return AntigravityModelAnswer{}, ErrAntigravityModelSessionBusy
		}
		delete(s.sessions, victim.key)
		toStop = append(toStop, victim)
	}
	s.stopIdleLocked()
	var sess *antigravityModelSession
	if existing != nil {
		existing.busy = true
		sess = existing
	} else {
		s.seq++
		seq := s.seq
		placeholder := &antigravityModelSession{key: call.Session, signature: sig, busy: true}
		s.sessions[call.Session] = placeholder
		s.mu.Unlock()

		for _, victim := range toStop {
			victim.stop()
		}
		toStop = nil
		started, startErr := startAntigravityModelSession(ctx, runtime, call, seq, sig)
		if startErr != nil {
			s.mu.Lock()
			if s.sessions[call.Session] == placeholder {
				delete(s.sessions, call.Session)
			}
			s.armIdleLocked()
			s.mu.Unlock()
			return AntigravityModelAnswer{}, startErr
		}
		s.mu.Lock()
		if s.sessions[call.Session] == placeholder {
			started.busy = true
			s.sessions[call.Session] = started
			sess = started
		} else {
			// Close() retired all sessions while we were starting.
			s.mu.Unlock()
			started.stop()
			return AntigravityModelAnswer{}, context.Canceled
		}
	}
	s.mu.Unlock()
	for _, victim := range toStop {
		victim.stop()
	}

	answer, totalInput, err := sess.runTurn(ctx, call)

	var retire *antigravityModelSession
	s.mu.Lock()
	sess.busy = false
	sess.lastUsed = time.Now()
	if (err != nil || totalInput >= s.maxInput() || sess.proc.gone()) && s.sessions[call.Session] == sess {
		delete(s.sessions, call.Session)
		retire = sess
	}
	s.armIdleLocked()
	s.mu.Unlock()

	if retire != nil {
		retire.stop()
	}
	return answer, err
}

// Close stops every resident Antigravity session and cleans up its temporary
// directories.
func (s *AntigravityModelSessions) Close() {
	s.mu.Lock()
	s.stopIdleLocked()
	all := make([]*antigravityModelSession, 0, len(s.sessions))
	for key, sess := range s.sessions {
		all = append(all, sess)
		delete(s.sessions, key)
	}
	s.mu.Unlock()
	for _, sess := range all {
		sess.stop()
	}
}

func (s *AntigravityModelSessions) oldestIdleLocked() *antigravityModelSession {
	var oldest *antigravityModelSession
	for _, sess := range s.sessions {
		if sess.busy {
			continue
		}
		if oldest == nil || sess.lastUsed.Before(oldest.lastUsed) {
			oldest = sess
		}
	}
	return oldest
}

func (s *AntigravityModelSessions) stopIdleLocked() {
	s.idleTurn++
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
}

func (s *AntigravityModelSessions) armIdleLocked() {
	if len(s.sessions) == 0 {
		return
	}
	idle := s.idleDuration()
	now := time.Now()
	var nextDelay time.Duration
	hasIdle := false
	for _, sess := range s.sessions {
		if sess.busy {
			continue
		}
		remaining := idle - now.Sub(sess.lastUsed)
		if remaining < 0 {
			remaining = 0
		}
		if !hasIdle || remaining < nextDelay {
			nextDelay = remaining
			hasIdle = true
		}
	}
	if !hasIdle {
		return
	}
	s.idleTurn++
	turn := s.idleTurn
	s.idle = time.AfterFunc(nextDelay, func() {
		var expired []*antigravityModelSession
		s.mu.Lock()
		if s.idleTurn == turn {
			s.idle = nil
			cutoff := time.Now().Add(-s.idleDuration())
			for key, sess := range s.sessions {
				if !sess.busy && !sess.lastUsed.After(cutoff) {
					delete(s.sessions, key)
					expired = append(expired, sess)
				}
			}
			s.armIdleLocked()
		}
		s.mu.Unlock()
		for _, sess := range expired {
			sess.stop()
		}
	})
}

func startAntigravityModelSession(
	ctx context.Context,
	runtime AntigravityModelRuntime,
	call AntigravityModelCall,
	seq int,
	signature string,
) (*antigravityModelSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	program, err := antigravityResolveProgram(runtime.Executable)
	if err != nil {
		return nil, err
	}
	if localworkspace.AntigravityUserAppDataDir(runtime.Environment) == "" && !antigravityHasAPIKey(runtime.Environment) {
		return nil, errors.New("Antigravity background call requires HOME or Gemini API key")
	}
	sessionDir := filepath.Join(runtime.Root, fmt.Sprintf("session-%d", seq))
	if err := privatefs.EnsureDir(sessionDir); err != nil {
		return nil, err
	}
	cleanupDir := func(hooksDir string) {
		if hooksDir != "" {
			unlockAntigravityHookDir(hooksDir)
		}
		_ = os.RemoveAll(sessionDir)
	}
	homeBase := filepath.Join(sessionDir, "antigravity-home")
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(homeBase, runtime.Environment, true)
	if err != nil {
		cleanupDir("")
		return nil, err
	}
	if !antigravityHasCredentials(localworkspace.AntigravityAppDataDir(homeBase), runtime.Environment) {
		cleanupDir("")
		return nil, &AntigravityModelFailureError{
			FailureCode: "authentication_required",
			Message:     "Antigravity sign-in is required",
		}
	}
	daemonExe, err := os.Executable()
	if err != nil {
		cleanupDir("")
		return nil, fmt.Errorf("locate Daemon executable for Antigravity model session hooks: %w", err)
	}
	hooksDir := filepath.Join(sessionDir, "antigravity-hooks")
	if err := writeAntigravityModelInvokeHooks(hooksDir, daemonExe, true); err != nil {
		cleanupDir(hooksDir)
		return nil, err
	}
	if resolved, evalErr := filepath.EvalSymlinks(hooksDir); evalErr == nil && resolved != "" {
		hooksDir = resolved
	}
	schemaPath := filepath.Join(sessionDir, "schema.json")
	if err := privatefs.WriteFile(schemaPath, call.OutputSchema, true); err != nil {
		cleanupDir(hooksDir)
		return nil, fmt.Errorf("write Antigravity session schema: %w", err)
	}
	logger := runtime.Logger
	if logger == nil {
		logger = slog.Default()
	}
	args := antigravityPrintArgs(geminiDir, logFile, hooksDir, "stream-json", runtime.Model, call.Effort, schemaPath)
	proc, err := startAntigravityPrintProcess(profileInvocation(program, nil, runtime.Environment), runtime.Dir, logger, args, nil)
	if err != nil {
		cleanupDir(hooksDir)
		return nil, err
	}
	reportedModel := ""
	if runtime.Model != "" && runtime.Model != antigravityDefaultModel {
		reportedModel = runtime.Model
	}
	return &antigravityModelSession{
		key:        call.Session,
		signature:  signature,
		sessionDir: sessionDir,
		hooksDir:   hooksDir,
		proc:       proc,
		reader:     bufio.NewReaderSize(proc.stdout, 64<<10),
		model:      reportedModel,
		lastUsed:   time.Now(),
	}, nil
}

func (s *antigravityModelSession) stop() {
	if s == nil {
		return
	}
	if s.proc != nil {
		s.proc.stop()
	}
	if s.hooksDir != "" {
		unlockAntigravityHookDir(s.hooksDir)
	}
	if s.sessionDir != "" {
		_ = os.RemoveAll(s.sessionDir)
	}
}

func (s *antigravityModelSession) runTurn(ctx context.Context, call AntigravityModelCall) (AntigravityModelAnswer, int64, error) {
	stopWatch := context.AfterFunc(ctx, func() {
		go s.proc.stop()
	})
	defer stopWatch()

	content := call.Input
	if s.turns == 0 {
		content = antigravityModelPrompt(call.Instructions, call.Input)
	}
	wireMessage, err := json.Marshal(map[string]any{
		"event":   "user",
		"message": map[string]any{"content": content},
	})
	if err != nil {
		return AntigravityModelAnswer{}, 0, err
	}
	if _, err := s.proc.stdin.Write(append(wireMessage, '\n')); err != nil {
		return AntigravityModelAnswer{}, 0, s.failureError(ctx, "", err)
	}

	var (
		streamed    strings.Builder
		streamRunes int
		blankRun    int
		overflowed  bool
		stepUsage   antigravityPrintUsage
		finalResult *antigravityPrintResult
	)
	for {
		line, oversized, readErr := readAntigravityStreamLine(s.reader, antigravityModelMaxLineBytes)
		if oversized {
			overflowed = true
			go s.proc.stop()
			break
		}
		if len(line) > 0 {
			var ev antigravityPrintEvent
			if json.Unmarshal(line, &ev) == nil {
				switch ev.Event {
				case "init":
					if ev.Init != nil && strings.TrimSpace(ev.Init.Model) != "" {
						s.model = strings.TrimSpace(ev.Init.Model)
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
							if blankRun >= antigravityModelBlankRun || (call.MaxOutputChars > 0 && streamRunes > call.MaxOutputChars) {
								overflowed = true
							}
							if overflowed {
								go s.proc.stop()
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
		if overflowed || finalResult != nil || readErr != nil {
			break
		}
	}

	deltaUsage := antigravitySessionTurnUsage(finalResult, s.prevUsage, stepUsage)
	answer := antigravityAnswerFromUsage(s.model, deltaUsage)

	if s.proc.stderr.sawAuthPrompt() {
		return answer, deltaUsage.totalInputTokens(), &AntigravityModelFailureError{
			FailureCode: "authentication_required",
			Message:     "Antigravity sign-in is required",
		}
	}
	if ctx.Err() != nil {
		answer.Text = truncateBytes(streamed.String(), antigravityModelPartialBytes)
		return answer, deltaUsage.totalInputTokens(), context.Cause(ctx)
	}
	if overflowed {
		answer.Text = truncateBytes(streamed.String(), antigravityModelPartialBytes)
		return answer, deltaUsage.totalInputTokens(), ErrAntigravityModelOutputLimit
	}
	if finalResult == nil {
		acpWait(s.proc.exited, antigravityExitWait)
		answer.Text = truncateBytes(streamed.String(), antigravityModelPartialBytes)
		return answer, deltaUsage.totalInputTokens(), s.failureError(ctx, "", s.proc.exitError())
	}
	if finalResult.Usage != nil && finalResult.Usage.nonzero() {
		s.prevUsage = *finalResult.Usage
	}
	if !strings.EqualFold(finalResult.Status, "SUCCESS") {
		return answer, deltaUsage.totalInputTokens(), s.failureError(ctx, finalResult.Error, nil)
	}
	output, extractErr := extractAntigravityResultOutput(finalResult, true, streamed.String())
	if extractErr != nil {
		return answer, deltaUsage.totalInputTokens(), &AntigravityModelFailureError{Message: extractErr.Error()}
	}
	if len(output) > antigravityModelInvokeMaxBuffer || (call.MaxOutputChars > 0 && utf8.RuneCountInString(output) > call.MaxOutputChars) {
		answer.Text = truncateBytes(output, antigravityModelPartialBytes)
		return answer, deltaUsage.totalInputTokens(), ErrAntigravityModelOutputLimit
	}
	s.turns++
	answer.Text = output
	return answer, deltaUsage.totalInputTokens(), nil
}

func (s *antigravityModelSession) failureError(ctx context.Context, resultErr string, ioErr error) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	code, message, diag := antigravityPrintErrorFailure(resultErr, s.proc.stderr.text(), s.proc.stderr.sawAuthPrompt())
	if message == "" {
		if ioErr != nil {
			message = "Antigravity session failed: " + ioErr.Error()
		} else {
			message = "Antigravity exited before the turn finished"
		}
	}
	return &AntigravityModelFailureError{
		FailureCode: code,
		Message:     message,
		Diagnostics: diag,
	}
}

// antigravitySessionTurnUsage computes per-turn token usage. In stream-json
// multi-turn mode, result.usage is cumulative across turns; subtracting prev
// recovers this turn's delta, falling back to the turn's step_update sum when
// result.usage is absent or non-monotonic.
func antigravitySessionTurnUsage(
	finalResult *antigravityPrintResult,
	prev, stepSum antigravityPrintUsage,
) antigravityPrintUsage {
	if finalResult != nil && finalResult.Usage != nil && finalResult.Usage.nonzero() {
		cur := *finalResult.Usage
		if !prev.nonzero() {
			return cur
		}
		if cur.InputTokens >= prev.InputTokens &&
			cur.OutputTokens >= prev.OutputTokens &&
			cur.CacheReadTokens >= prev.CacheReadTokens &&
			cur.CacheWriteTokens >= prev.CacheWriteTokens &&
			cur.ThinkingTokens >= prev.ThinkingTokens {
			delta := antigravityPrintUsage{
				InputTokens:      cur.InputTokens - prev.InputTokens,
				OutputTokens:     cur.OutputTokens - prev.OutputTokens,
				ThinkingTokens:   cur.ThinkingTokens - prev.ThinkingTokens,
				CacheReadTokens:  cur.CacheReadTokens - prev.CacheReadTokens,
				CacheWriteTokens: cur.CacheWriteTokens - prev.CacheWriteTokens,
				TotalTokens:      max(cur.TotalTokens-prev.TotalTokens, 0),
			}
			if delta.nonzero() || !stepSum.nonzero() {
				return delta
			}
		}
	}
	return stepSum
}

func antigravityAnswerFromUsage(model string, u antigravityPrintUsage) AntigravityModelAnswer {
	count := u.count()
	return AntigravityModelAnswer{
		Model:       model,
		Input:       count.Input + count.CacheRead + count.CacheWrite,
		CachedInput: count.CacheRead,
		CacheWrite:  count.CacheWrite,
		Output:      count.Output,
		Reasoning:   count.Reasoning,
	}
}
