package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const (
	codexEventBuffer = 256
)

var (
	codexDefaultStartupBudget = 30 * time.Second
	codexDefaultThreadBudget  = 60 * time.Second
	codexDefaultFirstProgress = time.Minute
	codexDefaultSilenceBudget = 10 * time.Minute
	codexDefaultRetryBudget   = 90 * time.Second
	codexNoResultText         = "Codex operation ended without a result"
	codexNoActiveTurnText     = "Codex has no active turn to steer"
	codexSteerNotConsumedText = "Codex ended the turn before applying the steered input"
)

// codexOperation is one attempt of one Run attached to a process. Every
// per-Operation fact lives here, so attaching resets it.
type codexOperation struct {
	proc      *codexProcess
	spec      RunSpec
	prompt    string
	logger    *slog.Logger
	taskID    string
	attempt   int
	startedAt time.Time
	fresh     bool
	reused    bool
	reviewed  bool
	bridge    *HumanInteractionBridge
	mcpConfig json.RawMessage
	mcpHash   string
	// configDigest is the Daemon's projection of the Codex home this
	// Operation runs with.
	configDigest     string
	modelProvider    string
	launchConfigArgs []string
	fence            releaseFence

	observed  atomic.Int64
	stateWake chan struct{}
	terminal  chan struct{}
	titles    codexReasoningTitles

	streamMu     sync.Mutex
	events       chan Event
	streamClosed bool

	mu                sync.Mutex
	gateArmed         bool
	gateClosed        bool
	gateTurn          string
	turnID            string
	steerable         bool
	terminalSeen      bool
	terminalAborted   bool
	turnErr           string
	turnDiag          RuntimeFailureDiagnostics
	turnStartedAt     time.Time
	progressSeen      bool
	lastProgressAt    time.Time
	inRetry           bool
	retrySince        time.Time
	retryEventPending *Event
	lastRetryErr      string
	lastRetryDiag     RuntimeFailureDiagnostics
	// failureCode is a public failure code from a structured Codex signal.
	failureCode string
	itemsDone   map[string]bool
	answer      string
	liveUsage   *codexUsage
	lastUsage   *codexUsage
	compactions int64
	// steers holds each steer that waits for Codex to show its user message,
	// by the client id the steer sent.
	steers           map[string]chan struct{}
	requests         *modelRequestClock
	nativeResume     *NativeResumeMeasurement
	resumed          bool
	newThread        bool
	setupMethod      string
	setupSentAt      time.Time
	boundFingerprint string
}

func newCodexOperation(proc *codexProcess, profile Profile, spec RunSpec, prompt string, attempt int, fresh, reused bool, logger *slog.Logger) *codexOperation {
	home := proc.home
	if home == "" {
		home = strings.TrimSpace(profile.Env["CODEX_HOME"])
	}
	return &codexOperation{
		proc: proc, spec: spec, prompt: prompt, logger: logger, taskID: profile.TaskID,
		configDigest: profile.CodexConfigDigest, modelProvider: codexDeclaredModelProvider(profile, spec),
		launchConfigArgs: codexLaunchConfigArgs(profile, spec, home, slog.New(slog.DiscardHandler)),
		attempt:          attempt, startedAt: time.Now(), fresh: fresh, reused: reused,
		reviewed: spec.CodexPermissionHook != nil && spec.CodexPermissionHook.ReviewPermissions, bridge: spec.HumanInteraction,
		stateWake: make(chan struct{}, 1), terminal: make(chan struct{}),
		events: make(chan Event, codexEventBuffer), itemsDone: map[string]bool{},
		steers: map[string]chan struct{}{}, requests: newModelRequestClock(GranularityItem),
	}
}

// emit sends an event without ever blocking. A full or closed stream drops
// it.
func (op *codexOperation) emit(event Event) {
	if event.ObservedAt.IsZero() && (event.Kind == EventToolCall || event.Kind == EventToolOutput || event.Kind == EventText) {
		event.ObservedAt = time.Now()
	}
	if event.Kind == EventToolCall {
		op.mu.Lock()
		op.answer = ""
		op.mu.Unlock()
	}
	op.logger.Debug("codex agent message received", "type", string(event.Kind), "tool", event.ToolName,
		"call_id", event.InvocationID, "content_len", len(event.Body), "output_len", len(event.Output))
	switch event.Kind {
	case EventRetry, EventStatus:
		// Retry notifications are not forward progress and status events manage
		// their own turn/progress transitions directly under op.mu.
	default:
		op.noteProgress(time.Now())
	}
	op.streamMu.Lock()
	defer op.streamMu.Unlock()
	if op.streamClosed {
		return
	}
	select {
	case op.events <- event:
	default:
	}
}

func (op *codexOperation) closeStream() {
	op.streamMu.Lock()
	defer op.streamMu.Unlock()
	if !op.streamClosed {
		op.streamClosed = true
		close(op.events)
	}
}

func (op *codexOperation) wakeState() {
	select {
	case op.stateWake <- struct{}{}:
	default:
	}
}

// noteProgress records forward model or tool progress synchronously in
// notification order, clearing any active retry state and returning whether
// this event ended an active retry episode.
func (op *codexOperation) noteProgress(now time.Time) bool {
	op.mu.Lock()
	wasRetry := op.inRetry
	op.progressSeen = true
	if now.After(op.lastProgressAt) {
		op.lastProgressAt = now
	}
	op.inRetry = false
	op.retrySince = time.Time{}
	op.retryEventPending = nil
	op.lastRetryErr = ""
	op.lastRetryDiag = RuntimeFailureDiagnostics{}
	op.mu.Unlock()
	op.wakeState()
	return wasRetry
}

// noteRetry records a willRetry=true error synchronously in notification order
// without resetting an active retry episode's start timestamp. Returns whether
// turn/started has already been emitted so EventRetry never precedes
// run.started on the wire.
func (op *codexOperation) noteRetry(now time.Time, message string, diagnostics RuntimeFailureDiagnostics, event Event) bool {
	op.mu.Lock()
	op.lastRetryErr, op.lastRetryDiag = message, diagnostics
	if !op.inRetry {
		op.inRetry = true
		op.retrySince = now
	}
	canEmit := op.turnID != ""
	if !canEmit {
		buffered := event
		op.retryEventPending = &buffered
	}
	op.mu.Unlock()
	op.wakeState()
	return canEmit
}

func (op *codexOperation) timeoutFailure(marker string, budget time.Duration) codexFailure {
	op.mu.Lock()
	if op.terminalSeen {
		failure := op.terminalFailureLocked()
		op.mu.Unlock()
		return failure
	}
	retryErr, retryDiag := op.lastRetryErr, op.lastRetryDiag
	if op.turnDiag.empty() && !retryDiag.empty() {
		op.turnDiag = retryDiag
	}
	if op.failureCode == "" {
		if code := codexRetryFailureCode(retryDiag); code != "" {
			op.failureCode = code
		}
	}
	op.mu.Unlock()
	if sanitized := sanitizeDiagnostic(retryErr); sanitized != "" {
		op.logger.Warn("codex timeout during retry", "marker", marker, "budget", budget, "error_code", retryDiag.Code, "message", sanitized)
	}
	return codexFailure{status: statusTimeout, err: fmt.Sprintf("%s after %s", marker, budget)}
}

func codexRetryFailureCode(diagnostics RuntimeFailureDiagnostics) string {
	if status := diagnostics.StatusCode; status != nil {
		switch *status {
		case 401, 403:
			return "authentication_required"
		case 402, 429:
			return "rate_limited"
		}
		if *status >= 500 {
			return "model_service_error"
		}
	}
	switch diagnostics.Code {
	case "unauthorized":
		return "authentication_required"
	case "usageLimitExceeded", "rateLimitExceeded":
		return "rate_limited"
	case "internalServerError", "serverOverloaded":
		return "model_service_error"
	case "httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts":
		if diagnostics.StatusCode == nil {
			return "network_error"
		}
	}
	return ""
}

func codexGenericDiagnostic(diagnostics RuntimeFailureDiagnostics) bool {
	return diagnostics.empty() || (diagnostics.Code == "other" && diagnostics.StatusCode == nil && diagnostics.ExitCode == nil && diagnostics.Signal == "")
}

func (op *codexOperation) recordTurnFailure(message, failureCode string, diagnostics RuntimeFailureDiagnostics) {
	op.mu.Lock()
	defer op.mu.Unlock()
	if codexGenericDiagnostic(diagnostics) && !op.lastRetryDiag.empty() {
		if retryCode := codexRetryFailureCode(op.lastRetryDiag); retryCode != "" {
			diagnostics = op.lastRetryDiag
			if failureCode == "" {
				failureCode = retryCode
			}
		}
	}
	op.setTurnErrorLocked(message, failureCode, diagnostics)
}

func (op *codexOperation) setTurnErrorLocked(message, failureCode string, diagnostics RuntimeFailureDiagnostics) {
	if op.turnErr != "" {
		return
	}
	op.turnErr, op.turnDiag = message, diagnostics
	// A refused resume recorded its code before any turn error; keep it.
	if failureCode != "" {
		op.failureCode = failureCode
	}
}

func (op *codexOperation) budget(method string) time.Duration {
	if op.spec.StartupBudget > 0 {
		return op.spec.StartupBudget
	}
	switch method {
	case "thread/start", "thread/resume", "thread/unsubscribe":
		return codexDefaultThreadBudget
	}
	return codexDefaultStartupBudget
}

// codexFailure is how an attempt failed before or during its turn.
type codexFailure struct {
	status  string
	err     string
	process bool
	// initTimeout: initialize failed on its own startup budget.
	initTimeout bool
	// setup: a thread setup request failed after it was sent.
	setup         bool
	budgetTimeout bool
	resumeDenied  bool
}

// execute runs the operation sequence and returns a status and failure.
func (op *codexOperation) execute(ctx context.Context) codexFailure {
	if op.fresh {
		if failure, failed := op.initialize(ctx); failed {
			return failure
		}
	}
	fingerprint := codexBindingFingerprint(op.proc.home, op.configDigest, op.modelProvider, op.launchConfigArgs, op.spec)
	op.mu.Lock()
	op.boundFingerprint = fingerprint
	op.mu.Unlock()
	mode, err := op.bind(ctx, fingerprint)
	if err != nil {
		failure := codexFailure{status: statusFailed, err: err.Error(), setup: op.setupMethod != ""}
		failure.budgetTimeout = codexIsHandshakeTimeout(err)
		if op.proc.transport.isDead() && errors.Is(err, errCodexChildGone) && ctx.Err() == nil {
			failure.process = true
		}
		if op.spec.ResumeID != "" && codexLineTooLong(err) {
			failure.resumeDenied = true
		}
		return failure
	}
	if op.spec.PrepareOnly {
		if op.spec.WarmMCP && mode != "reused" {
			if err := op.awaitMCPReady(ctx); err != nil {
				return codexFailure{status: statusFailed, err: err.Error()}
			}
		}
		return codexFailure{status: statusCompleted}
	}
	return op.runTurn(ctx)
}

func (op *codexOperation) initialize(ctx context.Context) (codexFailure, bool) {
	op.logger.Info("codex lifecycle", "phase", "initialize_sent", "pid", op.proc.pid, "attempt", op.attempt)
	sent := time.Now()
	params := map[string]any{
		"clientInfo":   map[string]any{"name": "linger-computer", "title": "Linger Computer", "version": op.proc.computerVersion},
		"capabilities": map[string]any{"experimentalApi": true},
	}
	_, _, err := op.proc.transport.call(ctx, "initialize", params, op.budget("initialize"), nil)
	if err == nil {
		err = op.proc.transport.notify(ctx, "initialized")
	}
	if err == nil {
		op.logger.Info("codex lifecycle", "phase", "initialize_response", "pid", op.proc.pid, "attempt", op.attempt, "latency_ms", time.Since(sent).Milliseconds())
		return codexFailure{}, false
	}
	interrupted := ctx.Err() != nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
	return codexFailure{
		status:        statusFailed,
		err:           "codex initialize failed: " + err.Error(),
		process:       !interrupted,
		initTimeout:   codexIsHandshakeTimeout(err) && ctx.Err() == nil,
		budgetTimeout: codexIsHandshakeTimeout(err),
	}, true
}

func codexIsHandshakeTimeout(err error) bool {
	var timeout *codexHandshakeTimeout
	return errors.As(err, &timeout)
}

// runTurn sends turn/start and waits for the turn to settle.
func (op *codexOperation) runTurn(ctx context.Context) codexFailure {
	thread := op.proc.boundThread()
	if hook := op.spec.CodexPermissionHook; hook != nil && hook.Endpoint != nil {
		if hook.ReviewPermissions && op.spec.PermissionReviewer != nil {
			reviewer, spec := op.spec.PermissionReviewer, op.spec
			unregister := hook.Endpoint.Register(thread, func(ctx context.Context, event permission.CodexHookEvent) permission.Verdict {
				return permission.CodexReview(ctx, reviewer, event, spec.Dir, spec.RuntimeHome, spec.SharedTaskLink)
			})
			defer unregister()
		}
		if hook.StopHook && op.spec.StopHook != nil {
			stopHook := op.spec.StopHook
			unregisterStop := hook.Endpoint.RegisterStop(thread, func(hookCtx context.Context, event permission.CodexStopHookEvent) permission.CodexStopDecision {
				op.mu.Lock()
				failed := op.turnErr != "" || op.terminalAborted
				op.mu.Unlock()
				if failed || ctx.Err() != nil {
					return permission.CodexStopDecision{}
				}
				decision := stopHook(hookCtx, StopHookRequest{
					Runtime:        "codex",
					StopHookActive: event.StopHookActive,
				})
				return permission.CodexStopDecision{
					Block:  decision.Action == "block" && decision.Reason != "",
					Reason: decision.Reason,
				}
			})
			defer unregisterStop()
		}
	}
	params := map[string]any{"threadId": thread, "input": []any{map[string]any{"type": "text", "text": op.prompt}}}
	if op.spec.Effort != "" {
		params["effort"] = op.spec.Effort
	}
	if op.reviewed {
		params["approvalPolicy"], params["approvalsReviewer"] = "untrusted", "user"
	}
	op.mu.Lock()
	op.gateArmed = true
	op.mu.Unlock()
	op.proc.trackTurnStart(thread)
	var sentAt time.Time
	hooks := &codexCallHooks{
		sent: func(id int64) {
			sentAt = time.Now()
			op.logger.Info("codex turn/start sent", "request_id", id, "thread_id", thread, "sent_at_unix_ms", sentAt.UnixMilli())
		},
		observe: op.proc.trackTurnAck,
	}
	result, _, err := op.proc.transport.call(ctx, "turn/start", params, op.budget("turn/start"), hooks)
	if codexUnsent(err) {
		// No turn can exist, so stop cleanup must not wait for one.
		op.proc.untrackTurnStart()
	}
	if err != nil {
		select {
		case <-op.terminal:
			return op.terminalFailure()
		default:
		}
		if ctx.Err() != nil {
			return op.contextFailure(ctx)
		}
		return codexFailure{status: statusFailed, err: "codex turn/start failed: " + err.Error(), process: op.proc.transport.isDead()}
	}
	var ack struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	_ = json.Unmarshal(result, &ack)
	now := time.Now()
	op.logger.Info("codex turn/start acknowledged", "thread_id", thread, "turn_id", ack.Turn.ID,
		"acknowledged_at_unix_ms", now.UnixMilli(), "duration_ms", now.Sub(sentAt).Milliseconds())
	op.nameThreadAfterTurnStart(ctx, thread)
	return op.waitTurn(ctx)
}

func (op *codexOperation) terminalFailure() codexFailure {
	op.mu.Lock()
	defer op.mu.Unlock()
	return op.terminalFailureLocked()
}

func (op *codexOperation) terminalFailureLocked() codexFailure {
	switch {
	case op.terminalAborted:
		return codexFailure{status: statusAborted, err: "Codex turn interrupted"}
	case op.turnErr != "":
		return codexFailure{status: statusFailed, err: op.turnErr}
	}
	return codexFailure{status: statusCompleted}
}

func (op *codexOperation) contextFailure(ctx context.Context) codexFailure {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return codexFailure{status: statusTimeout, err: "Codex operation deadline exceeded"}
	}
	return codexFailure{status: statusAborted, err: "execution cancelled"}
}

// waitTurn waits for turn/completed under the first-progress, silence, and
// consecutive-retry budgets. Authoritative progress and retry timestamps are
// recorded synchronously under op.mu in notification order so buffered events
// cannot reorder or drop retry signals; a terminal already received wins over
// everything else.
func (op *codexOperation) waitTurn(ctx context.Context) codexFailure {
	firstBudget := codexDefaultFirstProgress
	if op.spec.FirstProgressBudget > 0 {
		firstBudget = op.spec.FirstProgressBudget
	}
	silenceBudget := codexDefaultSilenceBudget
	if op.spec.SilenceBudget > 0 {
		silenceBudget = op.spec.SilenceBudget
	}
	retryBudget := codexDefaultRetryBudget
	if op.spec.RetryBudget > 0 {
		retryBudget = op.spec.RetryBudget
	}
	appliedProgressAt := time.Now()
	silence := time.NewTimer(silenceBudget)
	defer silence.Stop()
	var first *time.Timer
	var firstC <-chan time.Time
	appliedTurnStarted := false
	defer func() {
		if first != nil {
			first.Stop()
		}
	}()
	var retry *time.Timer
	var retryC <-chan time.Time
	var appliedRetrySince time.Time
	defer func() {
		if retry != nil {
			retry.Stop()
		}
	}()
	remaining := func(since time.Time, budget time.Duration, now time.Time) time.Duration {
		if since.IsZero() {
			return budget
		}
		d := budget - now.Sub(since)
		if d < 0 {
			return 0
		}
		return d
	}
	syncTimers := func() {
		now := time.Now()
		op.mu.Lock()
		turnStartedAt := op.turnStartedAt
		progressSeen := op.progressSeen
		lastProgressAt := op.lastProgressAt
		inRetry := op.inRetry
		retrySince := op.retrySince
		op.mu.Unlock()

		if lastProgressAt.After(appliedProgressAt) {
			appliedProgressAt = lastProgressAt
			silence.Reset(remaining(lastProgressAt, silenceBudget, now))
		}
		if progressSeen {
			if first != nil {
				first.Stop()
				first = nil
				firstC = nil
			}
			appliedTurnStarted = true
		} else if !turnStartedAt.IsZero() && !appliedTurnStarted {
			appliedTurnStarted = true
			first = time.NewTimer(remaining(turnStartedAt, firstBudget, now))
			firstC = first.C
		}
		wantRetry := inRetry && retryBudget < silenceBudget && (progressSeen || turnStartedAt.IsZero() || retryBudget < firstBudget)
		if wantRetry {
			if retry == nil || !retrySince.Equal(appliedRetrySince) {
				if retry != nil {
					retry.Stop()
				}
				appliedRetrySince = retrySince
				retry = time.NewTimer(remaining(retrySince, retryBudget, now))
				retryC = retry.C
			}
		} else if retry != nil {
			retry.Stop()
			retry = nil
			retryC = nil
			appliedRetrySince = time.Time{}
		}
	}
	// Reconcile notifications that arrived before turn/start acknowledged.
	syncTimers()
	waiting := func() bool { return op.bridge != nil && op.bridge.Waiting() }
	for {
		select {
		case <-op.terminal:
			return op.terminalFailure()
		default:
		}
		select {
		case <-op.terminal:
			return op.terminalFailure()
		case <-op.proc.transport.dead:
			select {
			case <-op.terminal:
				return op.terminalFailure()
			default:
			}
			if ctx.Err() != nil {
				return op.contextFailure(ctx)
			}
			return codexFailure{status: statusFailed, err: op.proc.transport.err().Error(), process: true}
		case <-ctx.Done():
			select {
			case <-op.terminal:
				return op.terminalFailure()
			default:
			}
			return op.contextFailure(ctx)
		case <-op.stateWake:
			syncTimers()
		case <-firstC:
			select {
			case <-op.terminal:
				return op.terminalFailure()
			default:
			}
			if waiting() {
				first.Reset(firstBudget)
				continue
			}
			op.mu.Lock()
			progressed := op.progressSeen
			op.mu.Unlock()
			if progressed {
				syncTimers()
				continue
			}
			return op.timeoutFailure(CodexFirstTurnNoProgressMarker, firstBudget)
		case <-retryC:
			select {
			case <-op.terminal:
				return op.terminalFailure()
			default:
			}
			if waiting() {
				retry.Reset(retryBudget)
				continue
			}
			op.mu.Lock()
			stillRetrying := op.inRetry && op.retrySince.Equal(appliedRetrySince)
			op.mu.Unlock()
			if !stillRetrying {
				syncTimers()
				continue
			}
			return op.timeoutFailure(CodexRetryTimeoutMarker, retryBudget)
		case <-silence.C:
			select {
			case <-op.terminal:
				return op.terminalFailure()
			default:
			}
			if waiting() {
				silence.Reset(silenceBudget)
				continue
			}
			op.mu.Lock()
			advanced := op.lastProgressAt.After(appliedProgressAt)
			op.mu.Unlock()
			if advanced {
				syncTimers()
				continue
			}
			return op.timeoutFailure(CodexSemanticInactivityMarker, silenceBudget)
		}
	}
}

// steer injects input into the live turn. Codex accepting turn/steer only
// queues the input; it is applied when the turn shows it as a user message.
// A turn that ends first did not apply it, so the caller may run it as new
// input. Only a lost connection or process leaves the outcome uncertain.
func (op *codexOperation) steer(ctx context.Context, request SteerRequest) (SteerAck, error) {
	op.mu.Lock()
	steerable, turn := op.steerable, op.turnID
	op.mu.Unlock()
	refuse := func(reason, actual, message string) error {
		return &SteerError{Effect: "definitely_not_applied", Reason: reason, ExpectedTurnID: request.ExpectedTurnID, ActualTurnID: actual, Message: message}
	}
	if !steerable {
		return SteerAck{}, refuse("no_active_turn", "", "no active turn to steer")
	}
	if turn != request.ExpectedTurnID {
		return SteerAck{}, refuse("target_mismatch", turn, fmt.Sprintf("expected active turn id `%s` but found `%s`", request.ExpectedTurnID, turn))
	}
	params := map[string]any{
		"threadId": op.proc.boundThread(), "expectedTurnId": request.ExpectedTurnID,
		"input": []any{map[string]any{"type": "text", "text": request.Input, "text_elements": []any{}}},
	}
	clientID := uuid.NewString()
	consumed := make(chan struct{})
	params["clientUserMessageId"] = clientID
	op.mu.Lock()
	op.steers[clientID] = consumed
	op.mu.Unlock()
	uncertain := func(reason, message string) error {
		return &SteerError{Effect: "uncertain", Reason: reason, ExpectedTurnID: request.ExpectedTurnID, Message: message}
	}
	result, _, err := op.proc.transport.call(ctx, "turn/steer", params, 0, nil)
	if err != nil {
		var rpcErr *codexRPCError
		if !errors.As(err, &rpcErr) {
			return SteerAck{}, uncertain("transport", "Codex steer acknowledgement is uncertain")
		}
		// Codex refused the input, so nothing was queued.
		op.mu.Lock()
		delete(op.steers, clientID)
		op.mu.Unlock()
		return SteerAck{}, refuse("rejected", "", rpcErr.Message)
	}
	var ack struct {
		TurnID string `json:"turnId"`
	}
	if json.Unmarshal(result, &ack) != nil || ack.TurnID != request.ExpectedTurnID {
		return SteerAck{}, uncertain("ack_mismatch", "Codex acknowledged steer for an unexpected turn")
	}
	select {
	case <-consumed:
		return SteerAck{TurnID: ack.TurnID}, nil
	case <-op.terminal:
		select {
		case <-consumed:
			return SteerAck{TurnID: ack.TurnID}, nil
		default:
		}
		// The entry stays, so the process that may still hold the input is
		// not parked for a later turn.
		return SteerAck{}, refuse("no_active_turn", "", codexSteerNotConsumedText)
	case <-op.proc.waitDone:
		return SteerAck{}, uncertain("transport", "Codex exited before showing the steered input")
	case <-ctx.Done():
		return SteerAck{}, uncertain("transport", "Codex steer confirmation was abandoned")
	}
}

// consumeSteer records that Codex showed a steered input in the live turn.
func (op *codexOperation) consumeSteer(clientID string) {
	op.mu.Lock()
	defer op.mu.Unlock()
	if consumed := op.steers[clientID]; consumed != nil {
		close(consumed)
		delete(op.steers, clientID)
	}
}

// heldSteer reports a steer Codex accepted but never showed: the process
// may still hold it, so it must not serve a later turn.
func (op *codexOperation) heldSteer() bool {
	op.mu.Lock()
	defer op.mu.Unlock()
	return len(op.steers) > 0
}

func codexLineTooLong(err error) bool { return errors.Is(err, bufio.ErrTooLong) }
