// Package uiruntime owns a restricted, persistent JavaScript child. Tool
// authorization, images, and uncertain action journals belong to its caller.
package uiruntime

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/finalpath"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed runtime.mjs
var script string

var (
	// ErrBusy means an execution or its dispatched callback is still running.
	ErrBusy = errors.New("UI runtime is busy")
	// ErrClosed means the owning lifetime has ended.
	ErrClosed = errors.New("UI runtime is closed")
	// ErrCleanupUnconfirmed prevents replacing a child whose cleanup is unknown.
	ErrCleanupUnconfirmed = errors.New("UI runtime child cleanup is unconfirmed")
	// ErrNoAutoContext marks a dispatched tool failure for which the guest
	// runtime must not issue an automatic post-failure observation read.
	ErrNoAutoContext = errors.New("UI auto-context suppressed")
	// ErrFrontWindowBlocked marks an unsent key call rejected because another
	// window of the same macOS application sits in front of the target window.
	ErrFrontWindowBlocked = errors.New("UI target window is behind front window")
	errFrameTooLarge      = errors.New("UI protocol frame exceeds byte limit")
)

type codedError struct {
	err  error
	code string
}

func (e codedError) Error() string     { return e.err.Error() }
func (e codedError) Unwrap() error     { return e.err }
func (e codedError) ErrorCode() string { return e.code }

// WithErrorCode attaches a trusted structured UPPER_SNAKE error code to a
// dispatched tool failure so the guest runtime classifies recovery from
// structured metadata rather than untrusted prose.
func WithErrorCode(err error, code string) error {
	if err == nil || code == "" {
		return err
	}
	return codedError{err: err, code: code}
}

// ErrorCode returns the trusted structured error code attached via
// WithErrorCode, or an empty string if none is present.
func ErrorCode(err error) string {
	var ce interface{ ErrorCode() string }
	if errors.As(err, &ce) {
		return ce.ErrorCode()
	}
	return ""
}

type snapshotError struct {
	err      error
	snapshot string
}

func (e snapshotError) Error() string         { return e.err.Error() }
func (e snapshotError) Unwrap() error         { return e.err }
func (e snapshotError) ErrorSnapshot() string { return e.snapshot }

// WithErrorSnapshot attaches a pre-captured view snapshot from the failing
// driver call so the guest runtime attaches that exact snapshot generation
// without issuing a second observation RPC.
func WithErrorSnapshot(err error, snapshot string) error {
	if err == nil || snapshot == "" {
		return err
	}
	return snapshotError{err: err, snapshot: snapshot}
}

// ErrorSnapshot returns the pre-captured failure snapshot attached via
// WithErrorSnapshot, or an empty string if none is present.
func ErrorSnapshot(err error) string {
	var se interface{ ErrorSnapshot() string }
	if errors.As(err, &se) {
		return se.ErrorSnapshot()
	}
	return ""
}

// Limits bound execution and protocol resources. RSSMiB is a supervised
// threshold, not an operating-system hard memory limit.
type Limits struct {
	MaxCodeBytes         int
	MaxProtocolBytes     int
	MaxOutputBytes       int
	MaxReturnedTextBytes int
	MaxCalls             int
	MaxWallTime          time.Duration
	HeapMiB              int
	RSSMiB               int
	PumpTimeout          time.Duration
}

// Call is an untrusted guest request. Dispatch must validate the method and
// arguments and perform the original operation's authorization before acting.
type Call struct {
	Generation  uint64
	ExecutionID uint64
	ID          uint64
	Namespace   string
	Method      string
	Arguments   json.RawMessage
	// HumanWindow is set by the host only for a read of the bound browser window.
	HumanWindow *HumanSession `json:"-"`
}

// HumanSession holds the bounded browser window binding persisted across
// supervised UI child restarts within the same Operation.
type HumanSession struct {
	Origin          string `json:"origin"`
	URL             string `json:"url"`
	DeepLinkAllowed bool   `json:"deepLinkAllowed"`
	PID             int    `json:"pid"`
	WindowID        int    `json:"window_id"`
	Channel         string `json:"channel,omitempty"`
	Isolated        bool   `json:"isolated,omitempty"`
	LinuxActive     bool   `json:"linuxActive,omitempty"`
}

func decodeHumanSession(raw json.RawMessage) *HumanSession {
	var s HumanSession
	if len(raw) > 4096 {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	// Active-window Linux mode carries no verifiable process or window identity,
	// so cross-restart persistence requires positive numeric PID and WindowID.
	if decoder.Decode(&s) != nil || len(s.Channel) > 64 ||
		s.LinuxActive || s.PID <= 0 || s.WindowID <= 0 {
		return nil
	}
	u, err := url.Parse(s.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || strings.ContainsAny(s.URL, " \t\r\n") ||
		!strings.EqualFold(s.Origin, u.Scheme+"://"+u.Host) {
		return nil
	}
	return &s
}

func (r *Runtime) humanPageBGEnabled() bool {
	enabled, ok := r.opts.Features["human_page_bg"]
	return !ok || enabled
}

// Options contains only locally resolved executable configuration and an
// in-process dispatcher. No environment or executable is accepted from a guest.
type Options struct {
	// QuickJSDirectory belongs to the verified Computer tool bundle.
	QuickJSDirectory string
	NodePath         string
	// Platform overrides runtime.GOOS for OS-specific UI runtime behavior;
	// empty defaults to runtime.GOOS.
	Platform string
	// Features carries optional rollout flags forwarded into runtime.mjs.
	Features             map[string]bool
	ValidateHumanSession func(context.Context, HumanSession) bool
	Dispatch             func(context.Context, Call) (json.RawMessage, error)
	Limits               Limits
}

// Result contains opaque JSON values. Image handles are resolved by the caller.
// Generation identifies this execution even when Exec returns an error.
type Result struct {
	Generation uint64
	Value      json.RawMessage
	Output     []json.RawMessage
	// Expectation carries bounded structured JSON details when a script fails an
	// expect assertion.
	Expectation json.RawMessage
	// DriverErrorID names the dispatched Call.ID when an uncaught script error
	// originated from that host-dispatched call (including runtime redaction).
	DriverErrorID uint64
	// WindowObs carries runtime-verified window observation descriptors emitted
	// by drain() when masking is active so Pi can track delta baselines without
	// trusting arbitrary guest-constructed display text.
	WindowObs json.RawMessage
}

// Runtime serializes executions within one caller-owned lifetime.
type Runtime struct {
	life         context.Context
	cancel       context.CancelFunc
	opts         Options
	platform     string
	slot         chan struct{}
	mu           sync.Mutex
	child        *child
	humanSession *HumanSession
	generation   uint64
	execution    uint64
	closed       bool
	poisoned     error
}

// New validates configuration. The child starts lazily on the first Exec.
func New(lifetime context.Context, opts Options) (*Runtime, error) {
	if lifetime == nil || !filepath.IsAbs(opts.NodePath) || !filepath.IsAbs(opts.QuickJSDirectory) || opts.Dispatch == nil {
		return nil, errors.New("UI runtime requires a lifetime, absolute engine paths, and dispatcher")
	}
	if err := defaultLimits(&opts.Limits); err != nil {
		return nil, err
	}
	life, cancel := context.WithCancel(lifetime)
	return &Runtime{life: life, cancel: cancel, opts: opts, platform: opts.Platform, slot: make(chan struct{}, 1), generation: 1}, nil
}

func defaultLimits(l *Limits) error {
	if l.MaxCodeBytes == 0 {
		l.MaxCodeBytes = 64 * 1024
	}
	if l.MaxProtocolBytes == 0 {
		l.MaxProtocolBytes = 2 * 1024 * 1024
	}
	if l.MaxOutputBytes == 0 {
		l.MaxOutputBytes = 1024 * 1024
	}
	if l.MaxReturnedTextBytes == 0 {
		l.MaxReturnedTextBytes = 8 * 1024
	}
	if l.MaxCalls == 0 {
		l.MaxCalls = 64
	}
	if l.MaxWallTime == 0 {
		l.MaxWallTime = 120 * time.Second
	}
	if l.HeapMiB == 0 {
		l.HeapMiB = 128
	}
	if l.RSSMiB == 0 {
		l.RSSMiB = 256
	}
	if l.PumpTimeout == 0 {
		l.PumpTimeout = 100 * time.Millisecond
	}
	if l.MaxCodeBytes < 1 || l.MaxCodeBytes > 1024*1024 || l.MaxProtocolBytes < 1024 || l.MaxProtocolBytes > 24*1024*1024 || l.MaxOutputBytes < 1 || l.MaxOutputBytes > l.MaxProtocolBytes/2 || l.MaxReturnedTextBytes < 1 || l.MaxReturnedTextBytes > 1024*1024 || l.MaxCalls < 1 || l.MaxCalls > 1024 || l.MaxWallTime < time.Millisecond || l.MaxWallTime > 20*time.Minute || l.HeapMiB < 16 || l.HeapMiB > 1024 || l.RSSMiB < 32 || l.RSSMiB > 2048 || l.PumpTimeout < time.Millisecond || l.PumpTimeout > time.Second {
		return errors.New("invalid UI runtime limits")
	}
	return nil
}

// Generation changes when guest state is discarded. It never resets journals
// or other resources owned by the caller.
func (r *Runtime) Generation() uint64 { r.mu.Lock(); defer r.mu.Unlock(); return r.generation }

func (r *Runtime) enter() error {
	select {
	case r.slot <- struct{}{}:
	default:
		return ErrBusy
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.life.Err() != nil {
		<-r.slot
		return ErrClosed
	}
	if r.poisoned != nil {
		<-r.slot
		return r.poisoned
	}
	return nil
}

// Exec executes an async function body. Only state persists; lexical declarations
// belong to this call. UI closures saved in state retain their execution scope
// and cannot dispatch during a later execution. Scheduling cancellation stops the guest immediately, but
// an already-dispatched callback finishes under hardCtx before Exec returns.
// hardCtx must be honored by Dispatch; Go cannot forcibly terminate a callback.
func (r *Runtime) Exec(hardCtx, schedulingCtx context.Context, code string) (result Result, err error) {
	return r.ExecWithInvalidatedWindows(hardCtx, schedulingCtx, code, nil)
}

// ExecWithInvalidatedWindows executes code like Exec, first invalidating any
// cached delivered window baselines named in invalidateWindows (e.g. "pid:wid"
// or "*") so the next observe() fetches a full tree instead of an orphaned diff.
func (r *Runtime) ExecWithInvalidatedWindows(hardCtx, schedulingCtx context.Context, code string, invalidateWindows []string) (result Result, err error) {
	if hardCtx == nil || schedulingCtx == nil {
		return result, errors.New("UI execution requires both contexts")
	}
	if err = r.enter(); err != nil {
		return result, err
	}
	defer func() { <-r.slot }()
	result.Generation = r.Generation()
	if len(code) > r.opts.Limits.MaxCodeBytes {
		return result, errors.New("UI code exceeds byte limit")
	}
	hard, cancel := context.WithTimeout(hardCtx, r.opts.Limits.MaxWallTime)
	defer cancel()
	stopLife := context.AfterFunc(r.life, cancel)
	defer stopLife()
	if err = executionCause(hard, schedulingCtx); err != nil {
		return result, err
	}
	c, startErr := r.ensureChild(hard, schedulingCtx)
	if startErr != nil {
		return result, startErr
	}
	result.Generation = r.Generation()
	r.mu.Lock()
	r.execution++
	execution := r.execution
	r.mu.Unlock()
	// Kill the guest even while Dispatch is blocked. The callback deliberately
	// receives hard rather than schedulingCtx, retaining its completion receipt.
	stopHard := context.AfterFunc(hard, func() { r.invalidate(c) })
	stopScheduling := context.AfterFunc(schedulingCtx, func() { r.invalidate(c) })
	defer stopHard()
	defer stopScheduling()
	cleanScriptError := false
	settledScriptError := false
	defer func() {
		if err != nil {
			if settledScriptError && executionCause(hard, schedulingCtx) == nil {
				return
			}
			if cleanScriptError && executionCause(hard, schedulingCtx) == nil && r.hotReset(hard, c, true) {
				return
			}
			r.invalidate(c)
			if closeErr := r.reap(c); closeErr != nil {
				err = errors.Join(err, closeErr)
			}
		}
	}()
	if err = executionCause(hard, schedulingCtx); err != nil {
		return result, err
	}
	execMsg := map[string]any{"type": "exec", "execution": execution, "code": code}
	if len(invalidateWindows) > 0 {
		execMsg["invalidate_windows"] = invalidateWindows
	}
	if err = c.send(hard, execMsg, r.opts.Limits.MaxProtocolBytes); err != nil {
		return result, err
	}
	var lastID, sessionUpdates uint64
	maxSessionUpdates := uint64(r.opts.Limits.MaxCalls)*2 + 4
	for {
		if err = executionCause(hard, schedulingCtx); err != nil {
			return result, err
		}
		var msg message
		select {
		case <-hard.Done():
			return result, context.Cause(hard)
		case <-schedulingCtx.Done():
			return result, context.Cause(schedulingCtx)
		case msg = <-c.messages:
		case readErr := <-c.readError:
			return result, readErr
		case <-c.exited:
			return result, errors.New("UI child exited before completion")
		}
		if err = executionCause(hard, schedulingCtx); err != nil {
			return result, err
		}
		if msg.Type == "fatal" {
			return result, fmt.Errorf("UI child failed: %s", msg.Error)
		}
		if msg.Execution != execution {
			return result, errors.New("UI protocol execution mismatch")
		}
		switch msg.Type {
		case "human_session":
			sessionUpdates++
			if sessionUpdates > maxSessionUpdates {
				return result, errors.New("UI session update limit exceeded")
			}
			if r.humanPageBGEnabled() {
				// A malformed replacement must not leave an older binding recoverable.
				sess := decodeHumanSession(msg.Session)
				r.mu.Lock()
				if r.child == c && !c.invalid && !r.closed {
					r.humanSession = sess
				}
				r.mu.Unlock()
			}
		case "call":
			if msg.ID != lastID+1 || msg.ID > uint64(r.opts.Limits.MaxCalls) || (msg.Namespace != "computer" && msg.Namespace != "browser" && msg.Namespace != "help" && msg.Namespace != "visual" && msg.Namespace != "save_receipt" && msg.Namespace != "memo") || (msg.Method == "" && msg.Namespace != "help") || len(msg.Method) > 256 || len(msg.Arguments) == 0 || !json.Valid(msg.Arguments) {
				return result, errors.New("invalid UI callback request")
			}
			lastID = msg.ID
			call := Call{Generation: result.Generation, ExecutionID: execution, ID: msg.ID, Namespace: msg.Namespace, Method: msg.Method, Arguments: msg.Arguments}
			call.HumanWindow = r.humanWindowForRead(call)
			value, callErr := r.opts.Dispatch(hard, call)
			reply := map[string]any{"type": "reply", "execution": execution, "id": msg.ID}
			// Cancellation may prevent the guest from receiving the reply.
			if sess := call.HumanWindow; sess != nil && windowClosed(value, callErr) {
				r.mu.Lock()
				if r.humanSession == sess {
					r.humanSession = nil
					reply["clear_human_session"] = true
				}
				r.mu.Unlock()
			}
			if err = executionCause(hard, schedulingCtx); err != nil {
				return result, err
			}
			if callErr != nil {
				reply["error"] = callErr.Error()
				if errors.Is(callErr, ErrNoAutoContext) {
					reply["no_auto_context"] = true
				}
				if code := ErrorCode(callErr); code != "" {
					reply["error_code"] = code
				}
				if snap := ErrorSnapshot(callErr); snap != "" {
					reply["error_snapshot"] = snap
				}
				if errors.Is(callErr, ErrFrontWindowBlocked) {
					reply["error_reason"] = "front_window_blocked"
				}
				err = c.send(hard, reply, r.opts.Limits.MaxProtocolBytes)
			} else {
				if len(value) == 0 {
					value = json.RawMessage("null")
				}
				if !json.Valid(value) {
					return result, errors.New("UI dispatcher returned invalid JSON")
				}
				reply["value"] = value
				err = c.send(hard, reply, r.opts.Limits.MaxProtocolBytes)
				if errors.Is(err, errFrameTooLarge) {
					// The action has completed; reject only this call so the
					// script keeps its state and can read a smaller result.
					delete(reply, "value")
					reply["error"] = "UI call completed, but its result exceeds the byte limit; do not replay it"
					err = c.send(hard, reply, r.opts.Limits.MaxProtocolBytes)
				}
			}
			if err != nil {
				return result, err
			}
		case "done":
			if msg.Error != "" {
				// Console lines and emitted output explain the failure, so they
				// survive it when they are well formed.
				withinBudget := outputWithin(msg.Output, r.opts.Limits.MaxOutputBytes)
				if withinBudget {
					result.Output = msg.Output
				}
				if isBoundedJSONObject(msg.Expectation, maxExpectationDetailBytes) {
					result.Expectation = msg.Expectation
				}
				if msg.DriverErrorID > 0 && msg.DriverErrorID <= lastID {
					result.DriverErrorID = msg.DriverErrorID
				}
				cleanScriptError = true
				settledScriptError = msg.Settled && withinBudget
				return result, fmt.Errorf("UI script failed: %s", msg.Error)
			}
			if len(msg.Value) == 0 || !json.Valid(msg.Value) {
				return result, errors.New("invalid UI return value")
			}
			size := len(msg.Value)
			for _, v := range msg.Output {
				if !json.Valid(v) {
					return result, errors.New("invalid UI output")
				}
				size += len(v)
			}
			if size > r.opts.Limits.MaxOutputBytes {
				return result, errors.New("UI output exceeds byte limit")
			}
			result.Value, result.Output = msg.Value, msg.Output
			if isBoundedJSONArray(msg.WindowObs, maxExpectationDetailBytes) {
				result.WindowObs = msg.WindowObs
			}
			return result, nil
		default:
			return result, errors.New("unexpected UI protocol message")
		}
	}
}

const maxExpectationDetailBytes = 4096

func isBoundedJSONObject(raw json.RawMessage, limit int) bool {
	if len(raw) == 0 || len(raw) > limit || !json.Valid(raw) {
		return false
	}
	for _, b := range raw {
		switch b {
		case ' ', '\t', '\r', '\n':
			continue
		case '{':
			return true
		default:
			return false
		}
	}
	return false
}

func isBoundedJSONArray(raw json.RawMessage, limit int) bool {
	if len(raw) == 0 || len(raw) > limit || !json.Valid(raw) {
		return false
	}
	for _, b := range raw {
		switch b {
		case ' ', '\t', '\r', '\n':
			continue
		case '[':
			return true
		default:
			return false
		}
	}
	return false
}

func outputWithin(output []json.RawMessage, limit int) bool {
	size := 0
	for _, v := range output {
		if !json.Valid(v) {
			return false
		}
		size += len(v)
	}
	return size <= limit
}

func executionCause(hard, scheduling context.Context) error {
	if hard.Err() != nil {
		return context.Cause(hard)
	}
	if scheduling.Err() != nil {
		return context.Cause(scheduling)
	}
	return nil
}

func (r *Runtime) humanWindowForRead(call Call) *HumanSession {
	if call.Namespace != "computer" || call.Method != "get_window_state" {
		return nil
	}
	r.mu.Lock()
	sess := r.humanSession
	r.mu.Unlock()
	var target struct {
		PID      int `json:"pid"`
		WindowID int `json:"window_id"`
	}
	if sess == nil || json.Unmarshal(call.Arguments, &target) != nil || target.PID != sess.PID || target.WindowID != sess.WindowID {
		return nil
	}
	return sess
}

func windowClosed(value json.RawMessage, err error) bool {
	if err != nil {
		return ErrorCode(err) == "COMPUTER_WINDOW_NOT_FOUND"
	}
	var result struct {
		Meta struct {
			Closed bool `json:"window_closed"`
		} `json:"_meta"`
	}
	return bytes.Contains(value, []byte(`"window_closed"`)) && json.Unmarshal(value, &result) == nil && result.Meta.Closed
}

// Reset discards only guest state. An active or draining Exec returns ErrBusy.
func (r *Runtime) Reset(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return context.Cause(ctx)
	}
	if err := r.enter(); err != nil {
		return err
	}
	defer func() { <-r.slot }()
	r.mu.Lock()
	r.humanSession = nil
	c := r.child
	valid := c != nil && !c.invalid
	r.mu.Unlock()
	if c == nil {
		r.mu.Lock()
		r.generation++
		r.mu.Unlock()
		return nil
	}
	if valid && r.hotReset(ctx, c, false) {
		return nil
	}
	r.invalidate(c)
	return r.reapContext(ctx, c)
}

// hotReset disposes and recreates the QuickJS guest VM inside the existing
// Node process, reusing the pre-compiled WASM module and bumping generation.
// When preserveSession is true (unsettled error resets), the active humanPage
// session handle is restored into the fresh VM; explicit Reset passes false.
// Returns false on any error or timeout so the caller falls back to killing
// and reaping the child process.
func (r *Runtime) hotReset(ctx context.Context, c *child, preserveSession bool) bool {
	if c == nil || ctx.Err() != nil {
		return false
	}
	r.mu.Lock()
	usable := r.child == c && !c.invalid && !r.closed && r.life.Err() == nil
	r.mu.Unlock()
	if !usable {
		return false
	}
	resetCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := c.send(resetCtx, map[string]any{"type": "reset", "preserve_session": preserveSession}, r.opts.Limits.MaxProtocolBytes); err != nil {
		return false
	}
	select {
	case msg := <-c.messages:
		if msg.Type != "reset_ok" {
			return false
		}
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.child != c || c.invalid || r.closed {
			return false
		}
		r.generation++
		return true
	case <-c.readError:
		return false
	case <-c.exited:
		return false
	case <-resetCtx.Done():
		return false
	}
}

// Close revokes the lifetime, stops the guest, and waits for the execution and
// owned process cleanup. Repeated Close calls may retry an incomplete wait.
func (r *Runtime) Close(ctx context.Context) error {
	r.mu.Lock()
	r.closed = true
	r.humanSession = nil
	c := r.child
	r.mu.Unlock()
	r.cancel()
	if c != nil {
		r.invalidate(c)
	}
	select {
	case r.slot <- struct{}{}:
		defer func() { <-r.slot }()
	case <-ctx.Done():
		return errors.Join(ErrCleanupUnconfirmed, context.Cause(ctx))
	}
	if c != nil {
		return r.reapContext(ctx, c)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.poisoned
}

func (r *Runtime) invalidate(c *child) {
	r.mu.Lock()
	if r.child == c && !c.invalid {
		c.invalid = true
		r.generation++
	}
	r.mu.Unlock()
	c.stop()
}
func (r *Runtime) reap(c *child) error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return r.reapContext(ctx, c)
}
func (r *Runtime) reapContext(ctx context.Context, c *child) error {
	var err error
	var poison bool
	select {
	case <-c.exited:
		// process.Run joins cleanup failures. Only a direct exit error from an
		// intentionally stopped child is benign; a joined error remains unknown.
		// If cmd.Start failed before creating a child process, no orphan exists.
		if c.err != nil && c.err != context.Cause(c.ctx) { //nolint:errorlint // A wrapped cause may also contain a cleanup failure.
			if c.cmd.Process == nil {
				err = c.err
			} else if _, ok := c.err.(*exec.ExitError); !ok { //nolint:errorlint // Only a bare exit error confirms cleanup.
				err = errors.Join(ErrCleanupUnconfirmed, c.err)
				poison = true
			}
		}
	case <-ctx.Done():
		err = errors.Join(ErrCleanupUnconfirmed, context.Cause(ctx))
		poison = true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if poison {
		r.poisoned = err
		return err
	}
	if r.child == c {
		r.child = nil
	}
	return err
}

type message struct {
	Session       json.RawMessage   `json:"session"`
	Type          string            `json:"type"`
	Execution     uint64            `json:"execution"`
	ID            uint64            `json:"id"`
	Namespace     string            `json:"namespace"`
	Method        string            `json:"method"`
	Arguments     json.RawMessage   `json:"arguments"`
	Value         json.RawMessage   `json:"value"`
	Output        []json.RawMessage `json:"output"`
	Error         string            `json:"error"`
	Expectation   json.RawMessage   `json:"expectation"`
	DriverErrorID uint64            `json:"driver_error_id"`
	WindowObs     json.RawMessage   `json:"window_obs"`
	Settled       bool              `json:"settled"`
}
type child struct {
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	stdout    io.ReadCloser
	messages  chan message
	readError chan error
	exited    chan struct{}
	cancel    context.CancelFunc
	ctx       context.Context
	stopOnce  sync.Once
	invalid   bool  // guarded by Runtime.mu
	err       error // published by exited
}

func (c *child) stop() {
	c.stopOnce.Do(func() { _ = process.Signal(c.cmd, syscall.SIGKILL); c.cancel(); _ = c.stdin.Close() })
}

func (r *Runtime) ensureChild(hard, scheduling context.Context) (*child, error) {
	r.mu.Lock()
	c := r.child
	// A cancellation can invalidate the child after its last Exec returned.
	usable := c != nil && !c.invalid
	r.mu.Unlock()
	if c != nil {
		select {
		case <-c.exited:
			usable = false
		default:
		}
		if usable {
			return c, nil
		}
		r.invalidate(c)
		if err := r.reap(c); err != nil {
			return nil, err
		}
	}
	engineDir, err := finalpath.Resolve(r.opts.QuickJSDirectory)
	if err != nil {
		return nil, fmt.Errorf("open bundled UI engine: %w", err)
	}
	// Write the embedded wrapper to a private temp file instead of passing it
	// via -e on argv, which exceeds Windows CreateProcessW's 32,767-char limit.
	scriptDir, err := os.MkdirTemp("", "linger-ui-runtime-*")
	if err != nil {
		return nil, fmt.Errorf("create UI runtime script dir: %w", err)
	}
	scriptFile := filepath.Join(scriptDir, "runtime.mjs")
	if err := os.WriteFile(scriptFile, []byte(script), 0o600); err != nil {
		_ = os.RemoveAll(scriptDir)
		return nil, fmt.Errorf("write UI runtime script: %w", err)
	}
	scriptPath, err := finalpath.Resolve(scriptFile)
	if err != nil {
		_ = os.RemoveAll(scriptDir)
		return nil, fmt.Errorf("resolve UI runtime script: %w", err)
	}
	plat := r.platform
	if plat == "" {
		plat = runtime.GOOS
	}
	var sess *HumanSession
	if r.humanPageBGEnabled() {
		r.mu.Lock()
		sess = r.humanSession
		r.mu.Unlock()
		if sess != nil && r.opts.ValidateHumanSession != nil && !r.opts.ValidateHumanSession(hard, *sess) {
			r.mu.Lock()
			if r.humanSession == sess {
				r.humanSession = nil
			}
			r.mu.Unlock()
			sess = nil
		}
	}
	cfg := map[string]any{
		"initialHumanSession":  sess,
		"engineDirectory":      engineDir,
		"platform":             plat,
		"features":             r.opts.Features,
		"heapBytes":            r.opts.Limits.HeapMiB * 1024 * 1024,
		"maxProtocolBytes":     r.opts.Limits.MaxProtocolBytes,
		"maxOutputBytes":       r.opts.Limits.MaxOutputBytes,
		"maxReturnedTextBytes": r.opts.Limits.MaxReturnedTextBytes,
		"maxCalls":             r.opts.Limits.MaxCalls,
		"rssBytes":             r.opts.Limits.RSSMiB * 1024 * 1024,
		"pumpMs":               r.opts.Limits.PumpTimeout.Milliseconds(),
	}
	cmd := exec.Command(r.opts.NodePath, "--permission", "--allow-fs-read="+engineDir, "--allow-fs-read="+scriptPath, "--no-addons", "--max-old-space-size="+strconv.Itoa(r.opts.Limits.HeapMiB), scriptPath)
	cmd.Env = []string{}
	cmd.Stderr = io.Discard
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = os.RemoveAll(scriptDir)
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		_ = os.RemoveAll(scriptDir)
		return nil, err
	}
	childCtx, cancel := context.WithCancel(r.life)
	c = &child{cmd: cmd, stdin: stdin, stdout: stdout, messages: make(chan message, 2), readError: make(chan error, 1), exited: make(chan struct{}), cancel: cancel, ctx: childCtx}
	r.mu.Lock()
	r.child = c
	r.mu.Unlock()
	go c.read(r.opts.Limits.MaxProtocolBytes)
	go func() {
		c.err = process.Run(childCtx, cmd, time.Second)
		_ = stdin.Close()
		_ = stdout.Close()
		_ = os.RemoveAll(scriptDir)
		close(c.exited)
	}()
	// The startup frame keeps browser URLs out of the process command line.
	if err := c.send(hard, cfg, 64*1024); err != nil {
		r.invalidate(c)
		return nil, errors.Join(err, r.reap(c))
	}
	select {
	case msg := <-c.messages:
		if msg.Type == "ready" {
			return c, nil
		}
		err = errors.New("invalid UI child handshake")
	case err = <-c.readError:
	case <-c.exited:
		err = errors.New("UI child exited during startup")
	case <-hard.Done():
		err = context.Cause(hard)
	case <-scheduling.Done():
		err = context.Cause(scheduling)
	}
	r.invalidate(c)
	return nil, errors.Join(err, r.reap(c))
}
func (c *child) read(limit int) {
	scanner := bufio.NewScanner(c.stdout)
	scanner.Buffer(make([]byte, 4096), limit)
	for scanner.Scan() {
		var msg message
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			c.readError <- errors.New("invalid UI child JSON")
			return
		}
		select {
		case c.messages <- msg:
		case <-c.exited:
			return
		}
	}
	err := scanner.Err()
	if err == nil {
		err = io.ErrUnexpectedEOF
	}
	c.readError <- err
}
func (c *child) send(ctx context.Context, value any, limit int) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(data) >= limit {
		return errFrameTooLarge
	}
	done := make(chan error, 1)
	go func() { _, err := c.stdin.Write(append(data, '\n')); done <- err }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		c.stop()
		return context.Cause(ctx)
	case <-c.exited:
		return io.ErrClosedPipe
	}
}
