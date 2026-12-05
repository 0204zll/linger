package localtools

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

// The fixed driver source, never supplied by a model or a wire request.
//
//go:embed local_linux.py
var nativeLinuxProgram string

// linuxHost reports whether this process runs on Linux; a test seam.
var linuxHost = func() bool { return runtime.GOOS == "linux" }

// localLinux reports the signed-in user's own X11 desktop.
func (m *Manager) localLinux() bool { return linuxHost() }

// linuxClientIdle is how long an idle, cleanly reset local_linux.py driver
// stays warm between Operations to avoid Python + pyatspi cold starts.
var linuxClientIdle = 5 * time.Minute

type pooledLinuxClient struct {
	client *mcpClient
	idle   *time.Timer
}

func (m *Manager) checkoutIdleLinux() *mcpClient {
	m.mu.Lock()
	entry := m.idleLinux
	if entry == nil {
		m.mu.Unlock()
		return nil
	}
	m.idleLinux = nil
	if entry.idle != nil {
		entry.idle.Stop()
	}
	m.mu.Unlock()
	if entry.client == nil || entry.client.closed() {
		if entry.client != nil {
			_ = entry.client.close()
		}
		return nil
	}
	return entry.client
}

func (m *Manager) releaseIdleLinux(client *mcpClient) error {
	if client == nil {
		return nil
	}
	if client.closed() {
		return client.close()
	}
	m.mu.Lock()
	if m.closingLinux || m.idleLinux != nil {
		m.mu.Unlock()
		return client.close()
	}
	entry := &pooledLinuxClient{client: client}
	entry.idle = time.AfterFunc(linuxClientIdle, func() { m.expireIdleLinux(entry) })
	m.idleLinux = entry
	m.mu.Unlock()
	return nil
}

func (m *Manager) expireIdleLinux(entry *pooledLinuxClient) {
	m.mu.Lock()
	if m.idleLinux != entry {
		m.mu.Unlock()
		return
	}
	m.idleLinux = nil
	m.mu.Unlock()
	_ = entry.client.close()
}

func (m *Manager) closeIdleLinux(final bool) error {
	m.mu.Lock()
	if final {
		m.closingLinux = true
	}
	entry := m.idleLinux
	m.idleLinux = nil
	m.mu.Unlock()
	if entry == nil {
		return nil
	}
	if entry.idle != nil {
		entry.idle.Stop()
	}
	return entry.client.close()
}

func linuxPythonPath() string {
	// Prefer system /usr/bin/python3 because distro python3-pyatspi packages
	// install into system site-packages rather than user virtualenvs.
	if _, err := os.Stat("/usr/bin/python3"); err == nil {
		return "/usr/bin/python3"
	}
	if path, err := exec.LookPath("python3"); err == nil {
		return path
	}
	return "/usr/bin/python3"
}

func (op *operation) ensureLinux(ctx context.Context) (*mcpClient, error) {
	op.cuaMu.Lock()
	defer op.cuaMu.Unlock()
	if op.linux != nil && (op.linux.closed() || op.linuxUnconfirmed) {
		// The driver exited after a lost accessibility bus or a hung read, or
		// an earlier start/probe/cleanup failed to confirm exit. Confirm
		// cleanup before starting a replacement.
		if err := op.linux.close(); err != nil {
			op.linuxUnconfirmed = true
			return nil, err
		}
		op.linux = nil
		op.linuxUnconfirmed = false
	}
	if op.linux != nil {
		return op.linux, nil
	}
	if op.manager != nil {
		if pooled := op.manager.checkoutIdleLinux(); pooled != nil {
			op.linux = pooled
			op.linuxUnconfirmed = false
			return pooled, nil
		}
	}
	cwd := op.spec.WorkingDirectory
	if op.manager != nil && op.manager.options.StateDirectory != "" {
		cwd = op.manager.options.StateDirectory
	}
	client, err := startClient(ctx, linuxPythonPath(), []string{"-u", "-c", nativeLinuxProgram}, cwd, op.manager.env)
	// Retain even a failed launch until its owned process cleanup is confirmed.
	op.linux = client
	if err != nil {
		if client == nil {
			op.linuxUnconfirmed = false
			return nil, err
		}
		cleanup := client.close()
		if cleanup == nil {
			op.linux = nil
			op.linuxUnconfirmed = false
		} else {
			op.linuxUnconfirmed = true
		}
		return nil, errors.Join(err, cleanup)
	}
	if _, err = linuxAction(ctx, client, "probe"); err != nil {
		cleanup := client.close()
		if cleanup == nil {
			op.linux = nil
			op.linuxUnconfirmed = false
		} else {
			op.linuxUnconfirmed = true
		}
		return nil, errors.Join(err, cleanup)
	}
	op.linuxUnconfirmed = false
	return client, nil
}

func isReadOnlyLinuxAction(command string, args ...string) bool {
	if command == "probe" || command == "reset" || command == "screenshot" || command == "active-window" || command == "window-title" || command == "window-pid" || command == "accessibility" || command == "launch-error" || command == "list-windows" {
		return true
	}
	if command == "semantic-ui" && len(args) == 1 {
		var request struct {
			Kind string `json:"kind"`
		}
		_ = json.Unmarshal([]byte(args[0]), &request)
		return request.Kind == "state" || request.Kind == "observe"
	}
	return false
}

func isLinuxPipeDisconnect(client *mcpClient, err error) bool {
	return (client != nil && client.closed()) ||
		errors.Is(err, io.ErrClosedPipe) ||
		errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, io.EOF) ||
		errors.Is(err, os.ErrClosed) ||
		errors.Is(err, syscall.EPIPE)
}

// stripOutcomeUnknown removes errOutcomeUnknown from read-only transport
// errors so a failed read never latches write-blocking on the Operation or
// action journal, while preserving all other sentinels (such as
// mcpproxy.ErrCleanupUnconfirmed or context cancellation) and error details.
func stripOutcomeUnknown(err error) error {
	if err == nil || !errors.Is(err, errOutcomeUnknown) {
		return err
	}
	if err == errOutcomeUnknown { //nolint:errorlint // inspects direct sentinel identity while walking the unwrap tree
		return errors.New("native Linux read failed")
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		var kept []error
		for _, sub := range multi.Unwrap() {
			if sub == nil || sub == errOutcomeUnknown { //nolint:errorlint // inspects direct sentinel identity while walking the unwrap tree
				continue
			}
			if cleaned := stripOutcomeUnknown(sub); cleaned != nil {
				kept = append(kept, cleaned)
			}
		}
		if len(kept) > 0 {
			return errors.Join(kept...)
		}
		return errors.New("native Linux read failed")
	}
	if wrapped := errors.Unwrap(err); wrapped != nil && errors.Is(wrapped, errOutcomeUnknown) {
		cleaned := stripOutcomeUnknown(wrapped)
		if errors.Is(err, mcpproxy.ErrCleanupUnconfirmed) && !errors.Is(cleaned, mcpproxy.ErrCleanupUnconfirmed) {
			return errors.Join(mcpproxy.ErrCleanupUnconfirmed, cleaned)
		}
		return cleaned
	}
	msg := strings.TrimSpace(strings.ReplaceAll(err.Error(), errOutcomeUnknown.Error(), ""))
	if msg == "" {
		msg = "native Linux read failed"
	}
	return errors.New(msg)
}

func (op *operation) closeExitedLinux(dead *mcpClient) error {
	if dead == nil {
		return nil
	}
	op.cuaMu.Lock()
	defer op.cuaMu.Unlock()
	if op.linux != dead {
		return nil
	}
	if err := dead.close(); err != nil {
		op.linuxUnconfirmed = true
		return err
	}
	op.linux = nil
	op.linuxUnconfirmed = false
	return nil
}

func linuxAction(ctx context.Context, client *mcpClient, command string, args ...string) ([]byte, error) {
	raw, err := client.request(ctx, "tools/call", map[string]any{"name": "action", "arguments": map[string]any{"command": command, "args": args}})
	readOnly := isReadOnlyLinuxAction(command, args...)
	failure := func(err error) ([]byte, error) {
		if readOnly {
			return nil, stripOutcomeUnknown(err)
		}
		return nil, fmt.Errorf("%w: %v", errOutcomeUnknown, err) //nolint:errorlint // the input may have run; the call classifies as an unknown outcome only
	}
	if err != nil {
		return failure(err)
	}
	var result struct{ Content []struct{ Type, Text string } }
	if json.Unmarshal(raw, &result) != nil || len(result.Content) != 1 || result.Content[0].Type != "text" {
		return failure(errors.New("native Linux driver returned an invalid receipt"))
	}
	data := []byte(result.Content[0].Text)
	var receipt struct {
		Status, Error string
		Output        string `json:"output_base64"`
		Restart       bool   `json:"restart"`
	}
	if json.Unmarshal(data, &receipt) != nil {
		return failure(errors.New("native Linux driver returned invalid JSON"))
	}
	if receipt.Restart && client != nil && client.done != nil {
		// The helper exits right after writing a restart receipt; wait briefly
		// for EOF so subsequent read-only calls on the same lease observe
		// client.closed() and respawn cleanly instead of racing a closing pipe.
		select {
		case <-client.done:
		case <-time.After(250 * time.Millisecond):
		}
	}
	if receipt.Status == "unknown" {
		return failure(errors.New(receipt.Error))
	}
	if command == "semantic-ui" {
		return data, nil
	}
	if receipt.Error != "" {
		return nil, errors.New(receipt.Error)
	}
	if receipt.Status != "confirmed" {
		return failure(errors.New("native Linux action was not confirmed"))
	}
	return base64.StdEncoding.DecodeString(receipt.Output)
}

type localLinuxLease struct {
	ctx     context.Context
	op      *operation
	client  *mcpClient
	receipt *actionReceipt
	release func()
	once    sync.Once
}

func (l *localLinuxLease) ToolContext() context.Context { return l.ctx }
func (l *localLinuxLease) Action(command string, args ...string) ([]byte, error) {
	readOnly := isReadOnlyLinuxAction(command, args...)
	if readOnly && l.op != nil && (l.client == nil || l.client.closed()) {
		client, err := l.op.ensureLinux(l.ctx)
		if err != nil {
			return nil, stripOutcomeUnknown(err)
		}
		l.client = client
	}
	data, err := linuxAction(l.ctx, l.client, command, args...)
	if err != nil && readOnly && l.op != nil && isLinuxPipeDisconnect(l.client, err) {
		// A persistent helper that exited mid-lease (e.g. after a restart
		// receipt or accessibility bus reset) must not poison subsequent
		// read-only observation steps on the same lease.
		if closeErr := l.op.closeExitedLinux(l.client); closeErr != nil {
			return nil, stripOutcomeUnknown(errors.Join(err, closeErr))
		}
		client, ensureErr := l.op.ensureLinux(l.ctx)
		if ensureErr != nil {
			return nil, stripOutcomeUnknown(errors.Join(err, ensureErr))
		}
		l.client = client
		return linuxAction(l.ctx, l.client, command, args...)
	}
	return data, err
}
func (l *localLinuxLease) Finish(confirmed bool) {
	l.once.Do(func() {
		err := l.receipt.finish(confirmed)
		if !confirmed || err != nil {
			l.op.mu.Lock()
			l.op.linuxUnknown = l.receipt
			l.op.unknown = true
			l.op.mu.Unlock()
		}
		l.release()
	})
}

// beginDesktop holds the screen for one call. Only input is journaled: a
// read that a daemon crash interrupts sent nothing, so it must not leave a
// durable block on later input.
func (op *operation) beginDesktop(ctx context.Context, input bool) (*localLinuxLease, error) {
	if !op.manager.localLinux() {
		return nil, errors.New("native Linux desktop unavailable")
	}
	ctx, releaseLane, err := op.manager.holdLane(ctx, desktopLane)
	if err != nil {
		return nil, err
	}
	release := releaseLane
	var receipt *actionReceipt
	if input {
		// X11 input goes to the active window, which a browser call could
		// change; see focusGate.
		var releaseFocus func()
		if ctx, releaseFocus, err = op.manager.holdFocusedInput(ctx); err != nil {
			releaseLane()
			return nil, err
		}
		release = func() { releaseFocus(); releaseLane() }
		receipt, err = op.manager.journal.begin(ctx, actionIdentity{AgentID: op.spec.AgentID, OperationID: op.identity.OperationID, Session: op.label + "-linux"})
		if err != nil {
			release()
			return nil, err
		}
	}
	client, err := op.ensureLinux(ctx)
	if err != nil {
		op.cuaMu.Lock()
		unconfirmed := op.linuxUnconfirmed
		op.cuaMu.Unlock()
		var finishErr error
		if receipt != nil {
			finishErr = receipt.finish(!unconfirmed)
			if unconfirmed || finishErr != nil {
				op.mu.Lock()
				op.linuxUnknown = receipt
				op.mu.Unlock()
			}
		}
		release()
		return nil, errors.Join(err, finishErr)
	}
	return &localLinuxLease{ctx: ctx, op: op, client: client, receipt: receipt, release: release}, nil
}

func (op *operation) closeLinux() error {
	op.cuaMu.Lock()
	defer op.cuaMu.Unlock()
	op.mu.Lock()
	linuxUnknown := op.linuxUnknown
	hasUnknown := linuxUnknown != nil || op.unknown
	op.mu.Unlock()
	if op.linux == nil {
		if linuxUnknown != nil {
			if err := linuxUnknown.finish(true); err != nil {
				op.linuxUnconfirmed = true
				return errors.Join(err, mcpproxy.ErrCleanupUnconfirmed)
			}
			op.mu.Lock()
			if op.linuxUnknown == linuxUnknown {
				op.linuxUnknown = nil
			}
			op.mu.Unlock()
		}
		op.linuxUnconfirmed = false
		return nil
	}
	if !hasUnknown && !op.linuxUnconfirmed && op.manager != nil && !op.linux.closed() {
		resetCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, resetErr := linuxAction(resetCtx, op.linux, "reset")
		cancel()
		if resetErr == nil {
			client := op.linux
			if releaseErr := op.manager.releaseIdleLinux(client); releaseErr != nil {
				return errors.Join(releaseErr, mcpproxy.ErrCleanupUnconfirmed)
			}
			op.linux = nil
			op.linuxUnconfirmed = false
			return nil
		}
	}
	if err := op.linux.close(); err != nil {
		op.linuxUnconfirmed = true
		return errors.Join(err, mcpproxy.ErrCleanupUnconfirmed)
	}
	op.linux = nil
	if linuxUnknown != nil {
		if err := linuxUnknown.finish(true); err != nil {
			op.linuxUnconfirmed = true
			return errors.Join(err, mcpproxy.ErrCleanupUnconfirmed)
		}
		op.mu.Lock()
		if op.linuxUnknown == linuxUnknown {
			op.linuxUnknown = nil
		}
		op.mu.Unlock()
	}
	op.linuxUnconfirmed = false
	return nil
}

// NativeLinuxToolGuide describes Linux desktop and browser entry points.
const NativeLinuxToolGuide = `UI automation (computer.ui_exec): ui.page for live web pages (use ui.page when asked to search in a browser), ui.computer (get_window_state, screenshot, run_actions, open_url) for X11 apps (humanlike-browse for watched/signed-in sites); finish explicit desktop tasks with app defaults. Never use ui_exec for chat, math/coding/writing, ask-user cards, web search (` + "`teamhub web search`" + `), or HTML/reports (attach file).`
