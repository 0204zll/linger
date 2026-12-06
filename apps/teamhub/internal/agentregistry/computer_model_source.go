package agentregistry

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// matchesModelSourceSwitchScope reports whether an Agent should participate in
// a model-source switch. When onlyRuntimeType is "pi" (direct-Pi BYOK/local),
// legacy BYOK Agents still parked on claude/codex with a localmodels-byok
// sentinel model are also included so upgrading users can migrate them without
// disturbing native subscription Agents.
func matchesModelSourceSwitchScope(onlyRuntimeType, runtimeType, runtimeModel string) bool {
	if onlyRuntimeType == "" || runtimeType == onlyRuntimeType {
		return true
	}
	if onlyRuntimeType == "pi" {
		return isLegacyByokSentinelModel(runtimeModel)
	}
	return false
}

func isLegacyByokSentinelModel(model string) bool {
	trimmed := strings.TrimSpace(model)
	return trimmed == "localmodels-byok" || strings.HasSuffix(trimmed, "/localmodels-byok")
}

// LegacyLocalAgentPiModel is the pre-direct-Pi sentinel model ID stored on
// Agents that route to whichever local library model is currently loaded.
const LegacyLocalAgentPiModel = "localmodels/localmodels-agent"

// LocalPiProviderPrefix is the provider prefix used by direct local library Pi
// model selectors.
const LocalPiProviderPrefix = "localmodels-lib-"

// NormalizeLocalPiModel strips the legacy localmodels-library/ prefix from a
// localmodels-lib-* Pi model selector so runtime_model comparisons stay
// consistent across display and active-run guards.
func NormalizeLocalPiModel(piModel string) string {
	trimmed := strings.TrimSpace(piModel)
	if rest, ok := strings.CutPrefix(trimmed, "localmodels-library/"); ok && strings.HasPrefix(rest, LocalPiProviderPrefix) {
		return rest
	}
	return trimmed
}

func matchesLocalModelTarget(runtimeType, runtimeModel, targetPiModel string, includeLegacySentinel bool) bool {
	if runtimeType != "pi" {
		return false
	}
	target := NormalizeLocalPiModel(targetPiModel)
	if target == "" {
		return false
	}
	normalized := NormalizeLocalPiModel(runtimeModel)
	if normalized == target {
		return true
	}
	return includeLegacySentinel && normalized == LegacyLocalAgentPiModel
}

// BusyComputerAgent is an Agent on a Computer with running work that a
// model-source switch would end.
type BusyComputerAgent struct {
	AgentID, Name string
}

// ComputerRuntimeSwitch moves active Agents the owner placed on one Computer
// to the Runtime and model the Computer serves after a model-source switch.
// When OnlyRuntimeType is non-empty (e.g. "pi" for BYOK and local model
// switches), only Agents already on that Runtime are inspected or updated;
// Agents on other Runtimes (Codex, Claude, Antigravity) stay untouched.
// TerminateWork ends running work on targeted Agents; without it an Agent with
// running work stays where it is.
type ComputerRuntimeSwitch struct {
	TenantID, OwnerActorID, ComputerID  string
	OnlyRuntimeType                     string
	RuntimeType, Model, ReasoningEffort string
	TerminateWork                       bool
}

// ComputerRuntimeSwitchResult counts the Agents moved, lists the Runs that
// were ended for the switch, and names the Agents left behind because they
// have running work.
type ComputerRuntimeSwitchResult struct {
	UpdatedAgents  int
	TerminatedRuns []agentruntimestate.TerminatedLocalRun
	BusyAgents     []BusyComputerAgent
}

// BusyComputerAgents lists the owner's Agents on a Computer that hold running
// work, so a switch can be refused before the Computer changes. When
// onlyRuntimeType is non-empty, only Agents on that Runtime are checked.
func (s *Service) BusyComputerAgents(ctx context.Context, tenantID, ownerActorID, computerID, onlyRuntimeType string) ([]BusyComputerAgent, error) {
	placements, err := s.queries.ListAgentRunnerPlacementsOnComputer(ctx, computerID)
	if err != nil {
		return nil, err
	}
	var busy []BusyComputerAgent
	for _, placement := range placements {
		if placement.TenantID != tenantID || placement.CreatedByActorID != ownerActorID {
			continue
		}
		if !matchesModelSourceSwitchScope(onlyRuntimeType, placement.LocalRuntimeType, placement.RuntimeModel) {
			continue
		}
		pending, err := s.queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: tenantID, AgentActorID: placement.ActorID})
		if err != nil {
			return nil, err
		}
		if !pending {
			continue
		}
		agent, err := busyComputerAgent(ctx, s.queries, tenantID, placement.ActorID, placement.AgentManagementID)
		if err != nil {
			return nil, err
		}
		busy = append(busy, agent)
	}
	return busy, nil
}

// BusyComputerModelAgents lists the owner's Pi Agents on computerID whose
// runtime model matches targetPiModel (and optionally the legacy
// localmodels/localmodels-agent sentinel) and that currently hold running work.
func (s *Service) BusyComputerModelAgents(ctx context.Context, tenantID, ownerActorID, computerID, targetPiModel string, includeLegacySentinel bool) ([]BusyComputerAgent, error) {
	if NormalizeLocalPiModel(targetPiModel) == "" {
		return nil, nil
	}
	placements, err := s.queries.ListAgentRunnerPlacementsOnComputer(ctx, computerID)
	if err != nil {
		return nil, err
	}
	var busy []BusyComputerAgent
	for _, placement := range placements {
		if placement.TenantID != tenantID || placement.CreatedByActorID != ownerActorID {
			continue
		}
		if !matchesLocalModelTarget(placement.LocalRuntimeType, placement.RuntimeModel, targetPiModel, includeLegacySentinel) {
			continue
		}
		pending, err := s.queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: tenantID, AgentActorID: placement.ActorID})
		if err != nil {
			return nil, err
		}
		if !pending {
			continue
		}
		agent, err := busyComputerAgent(ctx, s.queries, tenantID, placement.ActorID, placement.AgentManagementID)
		if err != nil {
			return nil, err
		}
		busy = append(busy, agent)
	}
	return busy, nil
}

// TerminateComputerModelWork stops active local work for the owner's Pi Agents
// on computerID targeting targetPiModel (and optionally the legacy sentinel),
// so an owner-confirmed immediate inference engine upgrade can proceed safely.
func (s *Service) TerminateComputerModelWork(ctx context.Context, tenantID, ownerActorID, computerID, targetPiModel string, includeLegacySentinel bool) ([]agentruntimestate.TerminatedLocalRun, error) {
	if NormalizeLocalPiModel(targetPiModel) == "" {
		return nil, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	placements, err := queries.ListAgentRunnerPlacementsOnComputer(ctx, computerID)
	if err != nil {
		return nil, err
	}
	sortPlacementsForUpdateLocks(placements)
	var terminated []agentruntimestate.TerminatedLocalRun
	for _, placement := range placements {
		if placement.TenantID != tenantID || placement.CreatedByActorID != ownerActorID {
			continue
		}
		if !matchesLocalModelTarget(placement.LocalRuntimeType, placement.RuntimeModel, targetPiModel, includeLegacySentinel) {
			continue
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+placement.ActorID); err != nil {
			return nil, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+placement.ActorID); err != nil {
			return nil, err
		}
		row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: placement.ActorID, TenantID: tenantID})
		if err != nil {
			return nil, err
		}
		if row.Status != "active" || row.ComputerID.String != computerID {
			continue
		}
		if !matchesLocalModelTarget(row.LocalRuntimeType.String, row.RuntimeModel, targetPiModel, includeLegacySentinel) {
			continue
		}
		ended, err := agentruntimestate.TerminateLocalWorkForModelSourceSwitch(ctx, queries, tenantID, placement.ActorID)
		if err != nil {
			return nil, err
		}
		terminated = append(terminated, ended...)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return terminated, nil
}

// SwitchComputerRuntime applies a model-source switch to the targeted Agents on
// the Computer in one transaction: each keeps its Computer and workspace grant,
// and a new Runtime type starts a new Runtime Assignment. An Agent that is
// outside OnlyRuntimeType, already runs the target, or still has running work
// is left alone; the Computer has already switched, so the others move
// regardless.
func (s *Service) SwitchComputerRuntime(ctx context.Context, input ComputerRuntimeSwitch) (ComputerRuntimeSwitchResult, error) {
	if input.TenantID == "" || input.OwnerActorID == "" || input.ComputerID == "" || input.RuntimeType == "" || input.Model == "" {
		return ComputerRuntimeSwitchResult{}, errors.New("invalid Computer Runtime switch")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ComputerRuntimeSwitchResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	// Lock Another Me first and then General Agents by actor_id so concurrent
	// switches and Another Me follower syncs acquire Agent locks in the same
	// order.
	placements, err := queries.ListAgentRunnerPlacementsOnComputer(ctx, input.ComputerID)
	if err != nil {
		return ComputerRuntimeSwitchResult{}, err
	}
	sortPlacementsForUpdateLocks(placements)
	var (
		result  ComputerRuntimeSwitchResult
		updated []string
	)
	for _, placement := range placements {
		if placement.TenantID != input.TenantID || placement.CreatedByActorID != input.OwnerActorID {
			continue
		}
		if !matchesModelSourceSwitchScope(input.OnlyRuntimeType, placement.LocalRuntimeType, placement.RuntimeModel) {
			continue
		}
		// The locks the Agent update takes, in its order.
		if err := queries.AcquireAdvisoryTransactionLock(ctx, input.TenantID+"|agent-update|"+placement.ActorID); err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+placement.ActorID); err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: placement.ActorID, TenantID: input.TenantID})
		if err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if row.Status != "active" || row.ComputerID.String != input.ComputerID {
			continue
		}
		if !matchesModelSourceSwitchScope(input.OnlyRuntimeType, row.LocalRuntimeType.String, row.RuntimeModel) {
			continue
		}
		if input.TerminateWork {
			ended, err := agentruntimestate.TerminateLocalWorkForModelSourceSwitch(ctx, queries, input.TenantID, placement.ActorID)
			if err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
			result.TerminatedRuns = append(result.TerminatedRuns, ended...)
		}
		pending, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: input.TenantID, AgentActorID: placement.ActorID})
		if err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if pending {
			agent, err := busyComputerAgent(ctx, queries, input.TenantID, placement.ActorID, row.AgentManagementID.String)
			if err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
			result.BusyAgents = append(result.BusyAgents, agent)
			continue
		}
		if row.LocalRuntimeType.String == input.RuntimeType && row.RuntimeModel == input.Model &&
			row.RuntimeReasoningEffort.String == input.ReasoningEffort {
			// Re-applying the same BYOK runtime, model, and effort (for example
			// after fixing an API key or endpoint URL) clears stale Another Me
			// background failures without bumping ConfigurationRevision.
			if row.AgentType == "anotherme" {
				if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, input.TenantID, placement.ActorID); err != nil {
					return ComputerRuntimeSwitchResult{}, err
				}
			}
			continue
		}
		changed, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
			ActorID: placement.ActorID, TenantID: input.TenantID,
			ExpectedRevision: row.ConfigurationRevision, NextRevision: row.ConfigurationRevision + 1,
			Description: row.Description, Instructions: row.Instructions,
			RuntimeModel: input.Model, RuntimeReasoningEffort: textValue(input.ReasoningEffort),
			ComputerID: input.ComputerID, LocalRuntimeType: input.RuntimeType, WorkspaceGrantID: row.WorkspaceGrantID.String,
			FollowsAnotherMeRuntime: row.FollowsAnotherMeRuntime,
		})
		if err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if changed != 1 {
			return ComputerRuntimeSwitchResult{}, ErrAgentConfigurationConflict
		}
		if shouldClearAnotherMeBackgroundFailures(
			row.AgentType,
			anotherMeRuntimeTarget{
				computerID:       row.ComputerID.String,
				runtimeType:      row.LocalRuntimeType.String,
				workspaceGrantID: row.WorkspaceGrantID.String,
				model:            row.RuntimeModel,
				reasoningEffort:  row.RuntimeReasoningEffort.String,
			},
			anotherMeRuntimeTarget{
				computerID:       input.ComputerID,
				runtimeType:      input.RuntimeType,
				workspaceGrantID: row.WorkspaceGrantID.String,
				model:            input.Model,
				reasoningEffort:  input.ReasoningEffort,
			},
		) {
			if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, input.TenantID, placement.ActorID); err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
		}
		updated = append(updated, row.AgentManagementID.String)
	}
	if len(updated) > 0 {
		if err := createTenantAgentDirectoryDeliveries(ctx, queries, input.TenantID); err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return ComputerRuntimeSwitchResult{}, err
	}
	s.NotifyAgentRegistrationsChanged(ctx, updated)
	result.UpdatedAgents = len(updated)
	return result, nil
}

func sortPlacementsForUpdateLocks(placements []store.ListAgentRunnerPlacementsOnComputerRow) {
	slices.SortFunc(placements, func(left, right store.ListAgentRunnerPlacementsOnComputerRow) int {
		leftRank, rightRank := 1, 1
		if left.AgentType == "anotherme" {
			leftRank = 0
		}
		if right.AgentType == "anotherme" {
			rightRank = 0
		}
		if leftRank != rightRank {
			return leftRank - rightRank
		}
		return strings.Compare(left.ActorID, right.ActorID)
	})
}

func busyComputerAgent(ctx context.Context, queries *store.Queries, tenantID, actorID, agentID string) (BusyComputerAgent, error) {
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: tenantID})
	if err != nil {
		return BusyComputerAgent{}, err
	}
	return BusyComputerAgent{AgentID: agentID, Name: actor.DisplayName}, nil
}
