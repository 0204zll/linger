package runtimesetup

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func (m *Manager) login(ctx context.Context, runtimeKind, method string) (wire.RuntimeSetupStatus, error) {
	if err := validateLoginMethod(runtimeKind, method); err != nil {
		return wire.RuntimeSetupStatus{}, err
	}
	if m.checkAlreadyReadyForLogin(ctx, runtimeKind) {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
	}
	if existing, busyErr, ok := m.checkExistingLoginJob(runtimeKind, method); ok {
		return existing, busyErr
	}

	env := m.environment()
	executable, err := m.resolveExecutable(runtimeKind, env)
	if err != nil {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_NOT_INSTALLED",
			Message:   "Install the runtime before signing in",
			Retryable: false,
		}
	}

	gen, loginCtx, cancel, existing, busyErr, reused := m.reservePendingLogin(runtimeKind, method)
	if reused {
		return existing, busyErr
	}

	startCtx, startCancel := context.WithTimeout(ctx, oauthStartBudget)
	defer startCancel()

	// Cancel loginCtx if the caller cancels or oauthStartBudget expires before
	// starter returns an OAuth URL; disarm immediately once starter returns so
	// the long-lived OAuth subprocess outlives the start request.
	stopStartGuard := context.AfterFunc(startCtx, cancel)

	starter := m.opts.LoginStarter
	if starter == nil {
		starter = startOAuthFlow
	}
	session, startErr := starter(loginCtx, runtimeKind, executable, method, env)
	startGuardFired := !stopStartGuard()
	if startErr != nil || session == nil || startGuardFired || startCtx.Err() != nil {
		return wire.RuntimeSetupStatus{}, m.failPendingLogin(ctx, startCtx, runtimeKind, gen, cancel, session, startErr, startGuardFired)
	}

	effectiveMethod := session.Method
	if effectiveMethod == "" {
		effectiveMethod = method
	}
	if !validAuthURL(runtimeKind, effectiveMethod, session.AuthURL) {
		stillOwned := m.clearPendingLogin(runtimeKind, gen)
		cancel()
		if session.Stop != nil {
			session.Stop()
		}
		if !stillOwned {
			return wire.RuntimeSetupStatus{}, canceledLoginError()
		}
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Received an unexpected OAuth authorization URL",
			Retryable: true,
		}
	}

	status := buildAwaitingOAuthStatus(runtimeKind, session)
	if !m.activateLoginJob(runtimeKind, gen, effectiveMethod, status, cancel, session) {
		cancel()
		if session.Stop != nil {
			session.Stop()
		}
		return wire.RuntimeSetupStatus{}, canceledLoginError()
	}
	m.emit(status)

	go m.monitorOAuthSession(loginCtx, cancel, runtimeKind, gen, session)
	return cloneStatus(status), nil
}

func validateLoginMethod(runtimeKind, method string) error {
	if method != "" && method != "browser" && method != "device" {
		return &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Unsupported sign-in method",
			Retryable: false,
		}
	}
	if method == "device" && runtimeKind != "codex" {
		return &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Device code sign-in is only supported for Codex",
			Retryable: false,
		}
	}
	return nil
}

func (m *Manager) checkAlreadyReadyForLogin(ctx context.Context, runtimeKind string) bool {
	if m.currentDiscoveredStatus(runtimeKind) == "ready" {
		return true
	}
	if status := m.currentDiscoveredStatus(runtimeKind); (status == "error" || status == "unknown") && m.opts.RefreshDiagnostics != nil {
		refreshCtx, refreshCancel := context.WithTimeout(ctx, 20*time.Second)
		m.opts.RefreshDiagnostics(refreshCtx)
		refreshCancel()
		return m.currentDiscoveredStatus(runtimeKind) == "ready"
	}
	return false
}

func (m *Manager) checkExistingLoginJob(runtimeKind, method string) (wire.RuntimeSetupStatus, error, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "awaiting_oauth" && job.status.AuthURL != "" && (method == "" || job.method == method) {
		return cloneStatus(job.status), nil, true
	}
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_BUSY",
			Message:   "Wait for installation to finish before signing in",
			Retryable: true,
		}, true
	}
	return wire.RuntimeSetupStatus{}, nil, false
}

func (m *Manager) reservePendingLogin(runtimeKind, method string) (uint64, context.Context, context.CancelFunc, wire.RuntimeSetupStatus, error, bool) {
	loginCtx, cancel := context.WithTimeout(context.Background(), oauthWaitTimeout)
	var prevCancel context.CancelFunc
	var prevStop func()
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "awaiting_oauth" && job.status.AuthURL != "" && (method == "" || job.method == method) {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		cancel()
		return 0, nil, nil, current, nil, true
	}
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		m.mu.Unlock()
		cancel()
		return 0, nil, nil, wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_BUSY",
			Message:   "Wait for installation to finish before signing in",
			Retryable: true,
		}, true
	}
	if job := m.jobs[runtimeKind]; job != nil {
		prevCancel = job.cancel
		prevStop = job.stop
	}
	m.gen++
	gen := m.gen
	// Track a placeholder job before invoking starter so cancel, Close,
	// install, or a concurrent login can cancel loginCtx during startup.
	m.jobs[runtimeKind] = &runtimeJob{
		status:        wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "idle"},
		method:        method,
		startingLogin: true,
		cancel:        cancel,
		gen:           gen,
	}
	m.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	if prevStop != nil {
		prevStop()
	}
	return gen, loginCtx, cancel, wire.RuntimeSetupStatus{}, nil, false
}

func (m *Manager) clearPendingLogin(runtimeKind string, gen uint64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cur := m.jobs[runtimeKind]; cur != nil && cur.gen == gen {
		delete(m.jobs, runtimeKind)
		return true
	}
	return false
}

func (m *Manager) failPendingLogin(
	ctx context.Context,
	startCtx context.Context,
	runtimeKind string,
	gen uint64,
	cancel context.CancelFunc,
	session *OAuthSession,
	startErr error,
	startGuardFired bool,
) error {
	stillOwned := m.clearPendingLogin(runtimeKind, gen)
	cancel()
	if session != nil && session.Stop != nil {
		session.Stop()
	}
	if !stillOwned || errors.Is(ctx.Err(), context.Canceled) {
		return canceledLoginError()
	}
	var typed *SetupError
	if errors.As(startErr, &typed) {
		return typed
	}
	if startGuardFired || startCtx.Err() != nil {
		return &SetupError{
			Code:      "RUNTIME_LOGIN_TIMEOUT",
			Message:   "Timed out waiting for the OAuth authorization link",
			Retryable: true,
		}
	}
	message := "Could not start web OAuth sign-in"
	if startErr != nil {
		message += ": " + truncateMessage(redact.Text(startErr.Error()), 240)
	}
	return &SetupError{
		Code:      "RUNTIME_LOGIN_FAILED",
		Message:   message,
		Retryable: true,
	}
}

func canceledLoginError() error {
	return &SetupError{
		Code:      "RUNTIME_SETUP_CANCELED",
		Message:   "Sign-in was canceled",
		Retryable: true,
	}
}

func buildAwaitingOAuthStatus(runtimeKind string, session *OAuthSession) wire.RuntimeSetupStatus {
	var acceptsCode *bool
	if session.AcceptsCode {
		v := true
		acceptsCode = &v
	}
	return wire.RuntimeSetupStatus{
		Runtime:     runtimeKind,
		Phase:       "awaiting_oauth",
		AuthURL:     session.AuthURL,
		UserCode:    session.UserCode,
		AcceptsCode: acceptsCode,
	}
}

func (m *Manager) activateLoginJob(
	runtimeKind string,
	gen uint64,
	effectiveMethod string,
	status wire.RuntimeSetupStatus,
	cancel context.CancelFunc,
	session *OAuthSession,
) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cur := m.jobs[runtimeKind]; cur == nil || cur.gen != gen {
		return false
	}
	m.jobs[runtimeKind] = &runtimeJob{
		status:          status,
		method:          effectiveMethod,
		browserCaptured: session.BrowserCaptured,
		cancel:          cancel,
		stop:            session.Stop,
		submitCode:      session.SubmitCode,
		gen:             gen,
	}
	return true
}

func (m *Manager) monitorOAuthSession(
	loginCtx context.Context,
	cancel context.CancelFunc,
	runtimeKind string,
	gen uint64,
	session *OAuthSession,
) {
	defer cancel()
	defer func() {
		if session.Stop != nil {
			session.Stop()
		}
	}()
	var waitErr error
	if runtimeKind == "antigravity" && (m.opts.ProbeRuntimeReady != nil || (m.opts.RefreshDiagnostics != nil && m.opts.CurrentStatus != nil)) {
		waitErr = m.waitForOAuthWithPolling(loginCtx, runtimeKind, session.Wait, session.Stop)
	} else if session.Wait != nil {
		waitErr = session.Wait()
	}
	if waitErr != nil {
		if loginCtx.Err() == context.Canceled {
			return
		}
		slog.Warn("runtime_setup.login_failed", "runtime", runtimeKind, "error", redact.Text(waitErr.Error()))
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   "failed",
			Error: &wire.AgentRunnerError{
				Code:      "RUNTIME_LOGIN_FAILED",
				Message:   "Web OAuth sign-in did not complete: " + truncateMessage(redact.Text(waitErr.Error()), 240),
				Retryable: true,
			},
		})
		return
	}
	m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
		Runtime: runtimeKind,
		Phase:   "completing",
	})
	if m.opts.RefreshDiagnostics != nil {
		refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
		m.opts.RefreshDiagnostics(refreshCtx)
		refreshCancel()
	}
	if m.opts.CurrentStatus != nil {
		if discovered := m.currentDiscoveredStatus(runtimeKind); discovered != "ready" {
			code := "RUNTIME_DIAGNOSTIC_FAILED"
			message := "Sign-in completed, but the runtime check did not succeed yet. Try again."
			if discovered == "authentication_required" {
				code = "RUNTIME_LOGIN_FAILED"
				message = "Sign-in process exited before authorization completed. Try again."
			}
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      code,
					Message:   message,
					Retryable: true,
				},
			})
			return
		}
	}
	m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
		Runtime: runtimeKind,
		Phase:   "ready",
	})
}

func (m *Manager) waitForOAuthWithPolling(
	ctx context.Context,
	runtimeKind string,
	waitFn func() error,
	stopFn func(),
) error {
	waitCh := make(chan error, 1)
	go func() {
		if waitFn == nil {
			waitCh <- nil
			return
		}
		waitCh <- waitFn()
	}()
	ticker := time.NewTicker(antigravityPollEvery)
	defer ticker.Stop()
	for {
		select {
		case err := <-waitCh:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			probeCtx, probeCancel := context.WithTimeout(ctx, 10*time.Second)
			ready := false
			if m.opts.ProbeRuntimeReady != nil {
				ready = m.opts.ProbeRuntimeReady(probeCtx, runtimeKind)
			} else if m.opts.RefreshDiagnostics != nil && m.opts.CurrentStatus != nil {
				m.opts.RefreshDiagnostics(probeCtx)
				ready = m.currentDiscoveredStatus(runtimeKind) == "ready"
			}
			probeCancel()
			if ready {
				if stopFn != nil {
					stopFn()
				}
				return nil
			}
		}
	}
}
