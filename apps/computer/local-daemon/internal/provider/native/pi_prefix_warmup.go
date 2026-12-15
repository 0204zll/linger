package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"runtime"
	"strings"
)

const piStrataPinEnvKey = "LINGER_PI_STRATA_PIN"

// StrataPinSpec describes the PolyStrata `strata_pin` payload attached to a
// one-shot Pi prefix warm-up turn via LINGER_PI_STRATA_PIN. Resident uses the
// canonical values "ram" (kept in host RAM) and "disk" (persisted on SSD with
// lazy on-demand loading). Only fields accepted by PolyStrata's strict request
// validator are serialized.
type StrataPinSpec struct {
	Name        string `json:"name"`
	PrefillOnly bool   `json:"prefill_only"`
	Resident    string `json:"resident,omitempty"`
	Anchor      string `json:"anchor,omitempty"`
}

// WarmupPiPrefix runs one tool-0-matching Pi RPC turn with prefill-only KV
// pinning enabled through the managed Pi extension, without writing a session
// file on disk. When effort is non-empty, Pi is launched with the matching
// --thinking level and reconciled against get_state before sending the warm-up
// prompt. When mcpConfig configures managed MCP servers, Pi loads them and
// exposes mcp__* tools in the warm-up turn's tool declarations.
func WarmupPiPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model, effort string, pin StrataPinSpec, mcpConfig json.RawMessage) error {
	if err := piCheckExtension(profile.ManagedMCPExtension); err != nil {
		return err
	}
	if strings.TrimSpace(instructionsFile) == "" {
		return errors.New("Pi prefix warm-up requires an instructions file")
	}
	if strings.TrimSpace(model) == "" || model == piDefaultModel {
		return errors.New("Pi prefix warm-up requires a resolved model")
	}
	if strings.TrimSpace(pin.Name) == "" {
		return errors.New("Pi prefix warm-up requires a pin name")
	}
	if strings.TrimSpace(dir) == "" {
		return errors.New("Pi prefix warm-up requires a working directory")
	}
	thinking, err := piThinkingLevel(strings.ToLower(strings.TrimSpace(effort)))
	if err != nil {
		return err
	}
	pinJSON, err := json.Marshal(pin)
	if err != nil {
		return fmt.Errorf("encode Pi strata_pin payload: %w", err)
	}
	var mcp piMCPWiring
	if len(bytes.TrimSpace(mcpConfig)) > 0 {
		if mcp, err = piPrepareMCP(mcpConfig, profile.ManagedMCPExtension, dir); err != nil {
			return err
		}
		defer mcp.remove()
	}
	program, err := piResolveProgram(profile.Program)
	if err != nil {
		return err
	}
	if profile.Logger == nil {
		profile.Logger = slog.Default()
	}

	env := make(map[string]string, len(profile.Env)+4)
	for key, value := range profile.Env {
		env[key] = value
	}
	env[piStrataPinEnvKey] = string(pinJSON)
	piExtensionNodePath(env, profile.ManagedMCPExtension)
	hasWindowsGitBash := runtime.GOOS == "windows" && strings.TrimSpace(profile.WindowsGitBashPath) != ""
	if hasWindowsGitBash {
		env[piGitBashPathEnvKey] = strings.TrimSpace(profile.WindowsGitBashPath)
	}
	tools := piBaseToolsFor(runtime.GOOS, hasWindowsGitBash)
	if mcp.wired() {
		env[piMCPConfigEnvKey] = mcp.configPath
		tools += ",tool_search,mcp__*"
	}

	args := append([]string{"--mode", "rpc", "--no-session"}, PiRPCResourceArgs(instructionsFile)...)
	args = append(args, "--model", model)
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	args = append(args, "--extension", profile.ManagedMCPExtension, "--tools", tools)

	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	cmd := ownedCommand(procCtx, profileInvocation(program, nil, env), args...)
	cmd.Dir, cmd.WaitDelay = dir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		return err
	}
	proc.sessionDir, proc.cancel = dir, stop
	proc.strataPinActive = true
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.res.bind(dir, profile)
	proc.run()
	defer func() {
		if proc.stop() {
			piResidents.forget(proc)
		} else {
			piResidents.hold(proc)
		}
	}()

	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	if err != nil {
		cancelProbe()
		return fmt.Errorf("Pi prefix warm-up state could not be read: %w", err)
	}
	var catalog piCatalogState
	unmarshalErr := json.Unmarshal(state.Data, &catalog)
	if thinking != "" {
		if unmarshalErr != nil {
			cancelProbe()
			return fmt.Errorf("Pi prefix warm-up state could not be parsed for effort %q: %w", effort, unmarshalErr)
		}
		if err := reconcileExplicitWarmupThinking(probeCtx, proc, catalog, model, effort, thinking); err != nil {
			cancelProbe()
			return err
		}
	} else if unmarshalErr == nil {
		if clamped, ok := piStateThinkingLevel(catalog, ""); ok {
			if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
				cancelProbe()
				return fmt.Errorf("Pi prefix warm-up thinking level could not be applied: %w", err)
			}
		}
	}
	cancelProbe()

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	turn := newPiTurn(runCtx, cancel, proc, false, releaseFence{}, profile.Logger)
	turn.operationID = profile.TaskID
	turn.oneShot = true
	turn.strataPinActive = true
	turn.localEngine = normalizePiLocalEngine(profile.LocalEngine)
	// Prefill-only warm-up stops generation right after prefilling the static
	// prefix, so backends may legitimately emit stopReason="length".
	turn.prefillOnly = pin.PrefillOnly
	if err := proc.bind(turn); err != nil {
		return err
	}
	go turn.drive(".")
	for range turn.events {
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted {
		if outcome.Error != "" {
			return fmt.Errorf("Pi prefix warm-up %s: %s", outcome.Status, outcome.Error)
		}
		return fmt.Errorf("Pi prefix warm-up finished with status %s", outcome.Status)
	}
	return nil
}

// reconcileExplicitWarmupThinking fails closed when an explicit warm-up effort
// is unsupported or clamped by Pi's active model profile so a disk pin is never
// stored under a mismatched effort slot name.
func reconcileExplicitWarmupThinking(
	ctx context.Context,
	proc *piProcess,
	catalog piCatalogState,
	model, effort, requestedThinking string,
) error {
	if strings.TrimSpace(catalog.Model.ID) == "" {
		return fmt.Errorf("Pi prefix warm-up get_state omitted active model for effort %q", effort)
	}
	wantCanonical := canonicalEffortName(requestedThinking)
	if wantCanonical != "none" {
		if !catalog.Model.Reasoning {
			return fmt.Errorf("Pi model %q does not support reasoning for warm-up effort %q", model, effort)
		}
		support := piEffortSupport(catalog.Model.ThinkingLevelMap, "")
		if support == nil {
			return fmt.Errorf("Pi model %q has no thinking capability map for warm-up effort %q", model, effort)
		}
		clamped := piClampThinkingToSupport(requestedThinking, support)
		if canonicalEffortName(clamped) != wantCanonical {
			return fmt.Errorf("Pi model %q does not support warm-up effort %q (effective level %q)", model, effort, clamped)
		}
	}
	if canonicalEffortName(catalog.ThinkingLevel) == wantCanonical {
		return nil
	}
	if _, err := proc.call(ctx, "set_thinking_level", map[string]any{"level": requestedThinking}, nil); err != nil {
		return fmt.Errorf("Pi prefix warm-up thinking level %q could not be applied: %w", requestedThinking, err)
	}
	verifyState, err := proc.call(ctx, "get_state", nil, nil)
	if err != nil {
		return fmt.Errorf("Pi prefix warm-up state verification failed for effort %q: %w", effort, err)
	}
	var updated piCatalogState
	if err := json.Unmarshal(verifyState.Data, &updated); err != nil {
		return fmt.Errorf("Pi prefix warm-up state verification returned invalid JSON for effort %q: %w", effort, err)
	}
	if canonicalEffortName(updated.ThinkingLevel) != wantCanonical {
		return fmt.Errorf("Pi prefix warm-up thinking level mismatch: requested %q, effective %q", requestedThinking, updated.ThinkingLevel)
	}
	return nil
}
