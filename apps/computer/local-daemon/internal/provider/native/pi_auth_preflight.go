package native

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// PiAuthCheckStatus classifies `pi auth check --json` output for both the
// runtime probe (which reports Runtime readiness to TeamHub) and the pre-launch
// pre-flight (which decides whether a Run may start). Keeping one classifier
// means the two never disagree about the same Pi answer.
type PiAuthCheckStatus int

const (
	// PiAuthReady is Pi's definitive "credentials exist" verdict.
	PiAuthReady PiAuthCheckStatus = iota
	// PiAuthCredentialsMissing is Pi's definitive "this provider has no
	// credentials" verdict. The user must configure a key or log in.
	PiAuthCredentialsMissing
	// PiAuthInconclusive covers everything that says nothing about the
	// user's credentials: Pi's own runtime is in a bad state (`invalid`),
	// the provider is unknown (`provider_not_found`), the output did not
	// parse, or the command failed in a way that is not a verdict.
	PiAuthInconclusive
)

// PiAuthCheckVerdict is the parsed `pi auth check --json` result.
type PiAuthCheckVerdict struct {
	Status PiAuthCheckStatus
	Reason string
}

// ClassifyPiAuthCheck turns raw `pi auth check` stdout plus its exit error into
// a verdict. exitErr is the command's exit error, or nil. Pi exits 0 for ready,
// 1 for not_ready and 2 for invalid; the payload is authoritative when it
// parses, and the exit code only breaks a tie for `ready`.
func ClassifyPiAuthCheck(stdout string, exitErr error) PiAuthCheckVerdict {
	var payload struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if json.Unmarshal([]byte(strings.TrimSpace(stdout)), &payload) != nil {
		return PiAuthCheckVerdict{Status: PiAuthInconclusive}
	}
	switch payload.Status {
	case "ready":
		if exitErr == nil {
			return PiAuthCheckVerdict{Status: PiAuthReady}
		}
	case "not_ready":
		if payload.Reason == "provider_not_found" {
			// Pi does not know this provider, so nothing can be said about
			// credentials. Let the Run surface the real model error itself.
			return PiAuthCheckVerdict{Status: PiAuthInconclusive, Reason: payload.Reason}
		}
		// credentials_not_configured / credential_not_available / invalid_state
		// are all "this provider has no usable credential" from Pi's view.
		return PiAuthCheckVerdict{Status: PiAuthCredentialsMissing, Reason: payload.Reason}
	}
	// "invalid" means Pi's own model runtime is in a bad state, which says
	// nothing about the user's credentials, so it is inconclusive.
	return PiAuthCheckVerdict{Status: PiAuthInconclusive, Reason: payload.Reason}
}

// checkModelAuthentication asks Pi whether this Run's selected model has
// credentials. The runtime-level probe can only validate its catalog default,
// while an explicit model can select another provider. A probe that cannot
// produce a definitive missing-credential answer is advisory only.
func (p *piRuntime) checkModelAuthentication(ctx context.Context, plan piLaunchPlan) error {
	model := plan.spec.Model
	if model == "" || model == piDefaultModel || (plan.spec.DefaultModel != "" && model == plan.spec.DefaultModel) {
		return nil
	}

	checkCtx, cancel := context.WithTimeout(ctx, piAuthCheckTimeout)
	defer cancel()
	// --no-refresh keeps the Run pre-flight offline so Pi can still refresh
	// expired OAuth tokens on launch instead of blocking healthy users.
	command := ownedCommand(
		checkCtx,
		profileInvocation(plan.program, nil, p.profile.Env),
		"auth", "check", "--model", model, "--json", "--no-refresh",
	)
	command.Dir = plan.spec.Dir
	// The helper output is the credential verdict; discard stderr so a
	// provider's diagnostic text cannot leak credentials into Daemon logs.
	command.Stderr = io.Discard
	stdout, runErr := runOutput(checkCtx, command)
	if ctx.Err() != nil {
		// The caller cancelled the Operation. That is not an inconclusive
		// credential verdict, so it must not be swallowed as advisory.
		return ctx.Err()
	}
	if runErr != nil && checkCtx.Err() != nil {
		// The probe's own budget ran out while the caller is still live. It
		// made no definitive claim about the credentials, even if it emitted
		// partial output before it stopped.
		p.profile.Logger.Warn("pi.auth_check_unavailable", "model", model, "error", runErr)
		return nil
	}
	verdict := ClassifyPiAuthCheck(string(stdout), runErr)
	switch verdict.Status {
	case PiAuthReady:
		return nil
	case PiAuthCredentialsMissing:
		return fmt.Errorf("%w: Pi model %q has no credentials on this Computer: configure the provider's API key as the Computer user or run pi /login", ErrPiModelAuthenticationRequired, model)
	}
	p.profile.Logger.Warn("pi.auth_check_unavailable", "model", model, "status", verdict.Status, "reason", verdict.Reason, "error", runErr)
	return nil
}
