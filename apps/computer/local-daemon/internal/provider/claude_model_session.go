package provider

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// ClaudeSessions holds resident headless Claude processes for session calls,
// with isolated per-session directories under Root.
type ClaudeSessions struct {
	Root string
	native.ClaudeModelSessions
}

func claudeModelInvokeEffort(installed ModelInvokeRuntime, requestedModel, requested string) string {
	effort := strings.TrimSpace(requested)
	if effort != "none" {
		// Claude CLI disables thinking via `--thinking disabled` rather than an
		// `--effort` level, so catalog effort lists never advertise "none".
		effort = clampModelInvokeEffort("claude", installed.Models, cmp.Or(requestedModel, installed.DefaultModel), effort)
	}
	return effort
}

func claudeAuthFingerprint(environment map[string]string) string {
	digest := sha256.New()
	configDir := environment["CLAUDE_CONFIG_DIR"]
	_, _ = fmt.Fprintf(digest, "dir:%d:%s", len(configDir), configDir)
	for _, name := range localworkspace.ClaudeAuthEnvironmentNames {
		val := environment[name]
		_, _ = fmt.Fprintf(digest, "%s:%d:%s", name, len(val), val)
	}
	if configDir != "" {
		if data, err := os.ReadFile(filepath.Join(configDir, ".credentials.json")); err == nil {
			_, _ = fmt.Fprintf(digest, "cred:%d:", len(data))
			_, _ = digest.Write(data)
		}
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func (m ModelInvoker) claudeSessionInvoke(
	ctx context.Context,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
) (ModelInvokeResult, bool) {
	sessions := m.ClaudeSessions
	if sessions == nil || sessions.Root == "" || request.SessionKey == "" || !wantsPersistentNodeSession(request) ||
		request.RuntimeType != "claude" ||
		(request.Mode != ModelInvokeStructured && request.Mode != ModelInvokeText) || request.Instructions == "" {
		return ModelInvokeResult{}, false
	}
	if request.Mode == ModelInvokeStructured && len(bytes.TrimSpace(request.OutputSchema)) == 0 {
		return ModelInvokeResult{}, false
	}
	scratch := filepath.Join(sessions.Root, "tmp")
	for _, directory := range []string{sessions.Root, scratch} {
		if err := privatefs.EnsureDir(directory); err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare model session directory: " + err.Error()}, true
		}
	}
	work, err := m.prepareSharedWorkDir(filepath.Join(sessions.Root, "work"))
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare model session directory: " + err.Error()}, true
	}
	environment := modelInvokeEnvironment(installed.Environment, scratch)
	configRoot := m.ClaudeConfigRoot
	if configRoot == "" {
		configRoot = filepath.Join(sessions.Root, "claude-config")
	}
	absConfigRoot, err := filepath.Abs(configRoot)
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare Claude credentials: " + err.Error()}, true
	}
	prepared, err := localworkspace.ClaudeModelInvokeEnvironment(absConfigRoot, environment)
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare Claude credentials: " + err.Error()}, true
	}
	prepared = native.ClaudeEnvironment(prepared)
	requestedModel := strings.TrimSpace(request.Model)
	effort := claudeModelInvokeEffort(installed, requestedModel, request.ReasoningEffort)
	var schema json.RawMessage
	if request.Mode == ModelInvokeStructured {
		schema = request.OutputSchema
	}
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, err := sessions.Run(invokeCtx, native.ClaudeModelRuntime{
		Executable:      installed.ExecutablePath,
		Version:         installed.Version,
		Model:           requestedModel,
		Environment:     prepared,
		Dir:             work,
		Root:            sessions.Root,
		AuthFingerprint: claudeAuthFingerprint(prepared),
	}, native.ClaudeModelCall{
		Session:                   request.SessionKey,
		ExpectedSessionInstanceID: request.ExpectedSessionInstanceID,
		Instructions:              request.Instructions,
		Input:                     request.Input,
		OutputSchema:              schema,
		Effort:                    effort,
		MaxOutputChars:            request.MaxOutputChars,
		OnDelta:                   request.OnDelta,
	})
	model := cmp.Or(answer.Model, requestedModel, installed.DefaultModel)
	answerOut := max(answer.Output, 0)
	answerUsage := &ModelInvokeUsage{
		InputTokens:           max(answer.Input, 0),
		CachedInputTokens:     max(answer.CachedInput, 0),
		CacheWriteInputTokens: max(answer.CacheWrite, 0),
		OutputTokens:          answerOut,
		ReasoningTokens:       min(max(answer.Reasoning, 0), answerOut),
	}
	switch {
	case errors.Is(err, native.ErrModelSessionMismatch):
		return ModelInvokeResult{
			Outcome:         ModelInvokeFailed,
			Reason:          "Resident model session is no longer active",
			SessionMismatch: true,
		}, true
	case errors.Is(err, native.ErrClaudeModelSessionBusy):
		return ModelInvokeResult{}, false
	case errors.Is(err, native.ErrClaudeModelOutputLimit):
		return ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Model reply exceeded its output limit",
			Text:    answer.Text,
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	case err != nil:
		var (
			stderrText  string
			reported    string
			failureCode string
			diag        native.RuntimeFailureDiagnostics
			sessionErr  *native.ClaudeModelFailureError
		)
		if errors.As(err, &sessionErr) {
			stderrText = sessionErr.Stderr
			reported = sessionErr.Message
			failureCode = sessionErr.FailureCode
			diag = sessionErr.Diagnostics
		} else {
			reported = err.Error()
		}
		result := classifyModelInvokeFailureWithDiagnostics(ctx, invokeCtx, "claude", err, stderrText, reported, failureCode, diag)
		if result.Outcome == ModelInvokeTimedOut || result.Outcome == ModelInvokeCanceled {
			result.Text = answer.Text
		}
		result.Model = model
		result.Usage = nonZeroModelInvokeUsage(answerUsage)
		return result, true
	case len(answer.Text) > ModelInvokeMaxTextBytes:
		return ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Claude background reply exceeds 1 MiB",
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	case strings.TrimSpace(answer.Text) == "":
		return ModelInvokeResult{
			Outcome: ModelInvokeFailed,
			Reason:  "Runtime exited without a reply",
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	}
	return ModelInvokeResult{
		Outcome:           ModelInvokeCompleted,
		Text:              answer.Text,
		Model:             model,
		Usage:             nonZeroModelInvokeUsage(answerUsage),
		StatefulSession:   answer.SessionRetained,
		SessionInstanceID: answer.SessionInstanceID,
	}, true
}
