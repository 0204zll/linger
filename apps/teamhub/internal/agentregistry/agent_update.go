package agentregistry

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrAgentConfigurationConflict reports an Agent configuration revision that changed since the caller read it.
	ErrAgentConfigurationConflict = errors.New("Agent configuration revision changed")
	// ErrAgentUpdateUnavailable reports an Agent that cannot be edited from its current state.
	ErrAgentUpdateUnavailable = errors.New("Agent update is unavailable")
)

// ExecuteTenantAgentUpdate replaces an Agent's Runtime, and possibly moves it
// to another Computer or workspace grant, in one transaction. The target
// Computer may be offline: the Agent waits for it, and Agent Service places it
// there at its next Run. The previous Computer's CLI credentials end in the
// same transaction.
func (s *Service) ExecuteTenantAgentUpdate(
	ctx context.Context,
	accountID, tenantID, actorID string,
	request httpapi.TenantAgentUpdateRequest,
) (httpapi.TenantAgent, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	// The same lock the profile-only update takes.
	if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+actorID); err != nil {
		return httpapi.TenantAgent{}, err
	}
	creator, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{TenantID: tenantID, AccountID: textValue(accountID)})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+actorID); err != nil {
		return httpapi.TenantAgent{}, err
	}
	row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: actorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	switch {
	case row.CreatedByActorID != creator.ID:
		return httpapi.TenantAgent{}, collaboration.ErrAgentSponsorRequired
	case row.Status != "active",
		// Another Me keeps its product-owned description and instructions; its
		// Sponsor may only rename it or change its Runtime.
		row.AgentType == "anotherme" && (request.Description != nil || request.Instructions != nil):
		return httpapi.TenantAgent{}, ErrAgentUpdateUnavailable
	}
	runtime := *request.Runtime
	placement := runtime.Placement
	computerChanged := *placement.ComputerId != row.ComputerID.String
	workspaceGrantChanged := *placement.WorkspaceGrantId != row.WorkspaceGrantID.String
	if row.ConfigurationRevision != request.ExpectedConfigurationRevision {
		// Parallel client switches (such as Local Models switching Another Me
		// and its followers together) can race behind Another Me's automatic
		// follower sync; treat a stale runtime-only write that already matches
		// the synced Runtime as settled instead of failing with a conflict.
		if canTreatStaleFollowerUpdateAsSynced(row, request, computerChanged, workspaceGrantChanged) {
			resolved := runtime
			if computer, err := queries.GetAgentRuntimeLocalComputer(ctx, *placement.ComputerId); err == nil {
				resolved.ReasoningEffort = resolveRegistrationReasoningEffort(
					computer.RuntimeDiagnostics,
					string(*placement.RuntimeType),
					resolved.Model,
					resolved.ReasoningEffort,
				)
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return httpapi.TenantAgent{}, err
			}
			if followerRuntimeMatches(row, string(*placement.RuntimeType), resolved.Model, optionalAgentReasoningEffort(resolved.ReasoningEffort)) {
				return tenantAgentUpdateResponse(ctx, tx, queries, tenantID, actorID, row)
			}
		}
		return httpapi.TenantAgent{}, ErrAgentConfigurationConflict
	}
	var targetComputer store.RuntimeLocalComputer
	var hasTargetComputer bool
	if computerChanged || workspaceGrantChanged {
		var err error
		targetComputer, err = requireAgentPlacementTarget(ctx, queries, tenantID, creator.ID, *placement.ComputerId, *placement.WorkspaceGrantId)
		if err != nil {
			return httpapi.TenantAgent{}, err
		}
		hasTargetComputer = true
		// Work held by a Computer that is not online can never finish there.
		// End it before the pending-work gate so the move can proceed.
		previousOnline, err := agentComputerOnline(ctx, queries, row.ComputerID.String)
		if err != nil {
			return httpapi.TenantAgent{}, err
		}
		if !previousOnline {
			if _, err := agentruntimestate.TerminateLocalWorkForUnreachableComputer(ctx, queries, tenantID, actorID); err != nil {
				return httpapi.TenantAgent{}, err
			}
		}
	} else if computer, err := queries.GetAgentRuntimeLocalComputer(ctx, *placement.ComputerId); err == nil {
		targetComputer, hasTargetComputer = computer, true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return httpapi.TenantAgent{}, err
	}
	if hasTargetComputer {
		runtime.ReasoningEffort = resolveRegistrationReasoningEffort(
			targetComputer.RuntimeDiagnostics,
			string(*placement.RuntimeType),
			runtime.Model,
			runtime.ReasoningEffort,
		)
	}
	pendingLocalWork, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: tenantID, AgentActorID: actorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	if pendingLocalWork {
		return httpapi.TenantAgent{}, ErrAgentHasActiveRuns
	}
	description, instructions := row.Description, row.Instructions
	if request.Description != nil {
		description = *request.Description
	}
	if request.Instructions != nil {
		instructions = *request.Instructions
	}
	nextEffort := optionalAgentReasoningEffort(runtime.ReasoningEffort)
	updated, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
		ActorID: actorID, TenantID: tenantID,
		ExpectedRevision:        row.ConfigurationRevision,
		NextRevision:            row.ConfigurationRevision + 1,
		Description:             description,
		Instructions:            instructions,
		RuntimeModel:            runtime.Model,
		RuntimeReasoningEffort:  nextEffort,
		ComputerID:              *placement.ComputerId,
		LocalRuntimeType:        string(*placement.RuntimeType),
		WorkspaceGrantID:        *placement.WorkspaceGrantId,
		FollowsAnotherMeRuntime: false,
	})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	if updated != 1 {
		return httpapi.TenantAgent{}, ErrAgentConfigurationConflict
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
			computerID:       *placement.ComputerId,
			runtimeType:      string(*placement.RuntimeType),
			workspaceGrantID: *placement.WorkspaceGrantId,
			model:            runtime.Model,
			reasoningEffort:  nextEffort.String,
		},
	) {
		if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, tenantID, actorID); err != nil {
			return httpapi.TenantAgent{}, err
		}
	}
	if request.Name != nil {
		if updated, err := queries.UpdateAgentActorDisplayName(ctx, store.UpdateAgentActorDisplayNameParams{
			ID: actorID, TenantID: tenantID, DisplayName: *request.Name,
		}); err != nil || updated != 1 {
			if err == nil {
				err = errors.New("Agent Actor was not updated")
			}
			return httpapi.TenantAgent{}, err
		}
	}
	var syncedAgentIDs []string
	if row.AgentType == "anotherme" && !computerChanged && !workspaceGrantChanged {
		syncedAgentIDs, err = syncAnotherMeRuntimeFollowersTx(
			ctx, queries, tenantID, creator.ID,
			*placement.ComputerId, *placement.WorkspaceGrantId,
			string(*placement.RuntimeType), runtime.Model, nextEffort,
		)
		if err != nil {
			return httpapi.TenantAgent{}, err
		}
	}
	if err := createTenantAgentDirectoryDeliveries(ctx, queries, tenantID); err != nil {
		return httpapi.TenantAgent{}, err
	}
	current, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: actorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	agent, err := tenantAgentUpdateResponse(ctx, tx, queries, tenantID, actorID, current)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	notifiedIDs := make([]string, 0, 1+len(syncedAgentIDs))
	notifiedIDs = append(notifiedIDs, row.AgentManagementID.String)
	notifiedIDs = append(notifiedIDs, syncedAgentIDs...)
	s.NotifyAgentRegistrationsChanged(ctx, notifiedIDs)
	return agent, nil
}

// syncAnotherMeRuntimeFollowersTx mirrors an in-place Another Me Runtime
// update to the Sponsor's idle follower Agents on the same Computer and
// workspace grant. Busy followers stay on their active Run and keep following
// for subsequent updates. Locks are acquired in actor_id order after Another Me
// to match SwitchComputerRuntime and avoid lock-order deadlocks.
func syncAnotherMeRuntimeFollowersTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, computerID, workspaceGrantID, runtimeType, model string,
	reasoningEffort pgtype.Text,
) ([]string, error) {
	followerIDs, err := queries.ListSponsorRuntimeFollowerActorIDs(ctx, store.ListSponsorRuntimeFollowerActorIDsParams{
		TenantID:         tenantID,
		SponsorActorID:   sponsorActorID,
		ComputerID:       computerID,
		WorkspaceGrantID: workspaceGrantID,
	})
	if err != nil {
		return nil, err
	}
	var updated []string
	for _, followerID := range followerIDs {
		if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+followerID); err != nil {
			return nil, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+followerID); err != nil {
			return nil, err
		}
		follower, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{
			ActorID: followerID, TenantID: tenantID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if follower.Status != "active" || follower.AgentType != "general" ||
			follower.CreatedByActorID != sponsorActorID || !follower.FollowsAnotherMeRuntime ||
			follower.ComputerID.String != computerID || follower.WorkspaceGrantID.String != workspaceGrantID {
			continue
		}
		if followerRuntimeMatches(follower, runtimeType, model, reasoningEffort) {
			continue
		}
		pending, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{
			TenantID: tenantID, AgentActorID: followerID,
		})
		if err != nil {
			return nil, err
		}
		if pending {
			continue
		}
		changed, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
			ActorID: followerID, TenantID: tenantID,
			ExpectedRevision:        follower.ConfigurationRevision,
			NextRevision:            follower.ConfigurationRevision + 1,
			Description:             follower.Description,
			Instructions:            follower.Instructions,
			RuntimeModel:            model,
			RuntimeReasoningEffort:  reasoningEffort,
			ComputerID:              computerID,
			LocalRuntimeType:        runtimeType,
			WorkspaceGrantID:        workspaceGrantID,
			FollowsAnotherMeRuntime: true,
		})
		if err != nil {
			return nil, err
		}
		if changed != 1 {
			return nil, ErrAgentConfigurationConflict
		}
		updated = append(updated, follower.AgentManagementID.String)
	}
	return updated, nil
}

func canTreatStaleFollowerUpdateAsSynced(
	row store.GetAgentRegistrationForUpdateRow,
	request httpapi.TenantAgentUpdateRequest,
	computerChanged, workspaceGrantChanged bool,
) bool {
	return row.AgentType == "general" &&
		row.FollowsAnotherMeRuntime &&
		request.ExpectedConfigurationRevision < row.ConfigurationRevision &&
		!computerChanged && !workspaceGrantChanged &&
		request.Name == nil && request.Description == nil && request.Instructions == nil
}

func followerRuntimeMatches(
	row store.GetAgentRegistrationForUpdateRow,
	runtimeType, model string,
	reasoningEffort pgtype.Text,
) bool {
	return row.LocalRuntimeType.String == runtimeType &&
		row.RuntimeModel == model &&
		row.RuntimeReasoningEffort.Valid == reasoningEffort.Valid &&
		row.RuntimeReasoningEffort.String == reasoningEffort.String
}

// agentComputerOnline reports whether the Computer is online. A Computer that
// no longer exists is not.
func agentComputerOnline(ctx context.Context, queries *store.Queries, computerID string) (bool, error) {
	if computerID == "" {
		return false, nil
	}
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return computer.Status == "online", nil
}

// tenantAgentUpdateResponse commits tx and returns the changed Agent.
func tenantAgentUpdateResponse(ctx context.Context, tx pgx.Tx, queries *store.Queries, tenantID, actorID string, row store.GetAgentRegistrationForUpdateRow) (httpapi.TenantAgent, error) {
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: row.CreatedByActorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	bindings, err := listAgentRegistrationBindings(ctx, queries, []string{actorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	images, err := AgentAvatarImageVersions(ctx, queries, tenantID, []string{actorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	model := withAgentAvatarImage(tenantAgentModelWithBindings(actor, creator, agentRegistrationFromUpdateRow(row), bindings[actorID]), images)
	if err := tx.Commit(ctx); err != nil {
		return httpapi.TenantAgent{}, err
	}
	return model, nil
}

func agentRegistrationFromUpdateRow(row store.GetAgentRegistrationForUpdateRow) store.AgentRegistration {
	return store.AgentRegistration{
		ActorID: row.ActorID, TenantID: row.TenantID, AgentManagementID: row.AgentManagementID,
		Status: row.Status, Description: row.Description, AvatarKey: row.AvatarKey, ConfigurationRevision: row.ConfigurationRevision,
		RuntimeConfigurationRevision: row.RuntimeConfigurationRevision,
		Instructions:                 row.Instructions, RuntimeModel: row.RuntimeModel,
		RuntimeReasoningEffort: row.RuntimeReasoningEffort,
		ComputerID:             row.ComputerID, LocalRuntimeType: row.LocalRuntimeType, WorkspaceGrantID: row.WorkspaceGrantID,
		CreatedByActorID: row.CreatedByActorID, VisibilityScope: row.VisibilityScope, AgentType: row.AgentType,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt, FollowsAnotherMeRuntime: row.FollowsAnotherMeRuntime,
	}
}
