package voice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// createVoiceLiveAgent creates a General Agent of the user directly when asked
// in a Live call, matching Meta Agent creation. It opens the new Agent's Direct
// Room so the sidebar lists it immediately; in a group Room it also joins that
// Room, while in a Direct Room it posts the creation notice.
func (s *Service) createVoiceLiveAgent(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall) (string, error) {
	var args voicelive.CreateAgentArguments
	if voicelive.DecodeArguments(request.Arguments, &args) != nil {
		return "", voicelive.ErrInvalid
	}
	change := agentregistry.AgentProfileChange{
		Name: agentregistry.NormalizedAgentText(&args.Name), Description: agentregistry.NormalizedAgentText(&args.Description),
		Instructions: agentregistry.NormalizedAgentText(&args.Prompt),
	}
	if !agentregistry.ValidAgentProfileChange(change) {
		return voicelive.ErrorOutput("invalid_agent"), nil
	}
	// Only a General Agent or AnotherMe may create Agents, and only for its
	// own Sponsor: the Human on this call.
	caller, err := s.queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{ActorID: session.Agent.ID, TenantID: session.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && (caller.Status != "active" || caller.CreatedByActorID != session.HumanActorID ||
		caller.AgentType != "general" && caller.AgentType != "anotherme") {
		return voicelive.ErrorOutput("agent_unavailable"), nil
	}
	if err != nil {
		return "", err
	}
	direct, err := s.queries.IsTenantDirectRoom(ctx, store.IsTenantDirectRoomParams{RoomID: session.RoomID, TenantID: session.TenantID})
	if err != nil {
		return "", err
	}
	encoded, err := json.Marshal(change)
	if err != nil {
		return "", err
	}
	// The same Agent creation in one turn is one Agent even under new call IDs.
	key, _ := voiceLiveTurnKey(session, request, encoded)
	actorID, err := s.agents.CreateSponsorAgent(ctx, session.AccountID, session.TenantID, session.Agent.ID, change, key)
	switch {
	case errors.Is(err, agentregistry.ErrAgentLimitReached):
		return voicelive.ErrorOutput("agent_limit"), nil
	case errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable), errors.Is(err, collaboration.ErrAgentSponsorRequired):
		return voicelive.ErrorOutput("agent_unavailable"), nil
	case errors.Is(err, idempotency.ErrConflict):
		return voicelive.ErrorOutput("conflict"), nil
	case err != nil:
		return "", err
	}
	// The sidebar lists Agents by their Direct Room; open it whether the call
	// is in a Direct Room or a group Room so the new Agent appears outside.
	if _, err := s.collaboration.OpenDirectRoom(ctx, session.AccountID, session.TenantID, actorID); err != nil && s.logger != nil {
		s.logger.Warn("live Agent direct room not opened", "voice_session_id", session.ID, "error_type", fmt.Sprintf("%T", err))
	}
	output := map[string]any{"status": "created", "actor_id": actorID, "name": *change.Name, "joined_room": false, "next": voicelive.DoneNext}
	if !direct {
		_, _, err := s.collaboration.PutRoomMember(ctx, session.AccountID, session.RoomID, actorID, httpapi.Member, collaboration.AddedByAgent{ActorID: session.Agent.ID, Created: true})
		if err != nil && s.logger != nil {
			s.logger.Warn("live Agent not added to Room", "voice_session_id", session.ID, "error_type", fmt.Sprintf("%T", err))
		}
		output["joined_room"] = err == nil
		return voicelive.Output(output), nil
	}
	if err := s.announceVoiceLiveAgent(ctx, session, actorID); err != nil && s.logger != nil {
		s.logger.Warn("live Agent creation not announced", "voice_session_id", session.ID, "error_type", fmt.Sprintf("%T", err))
	}
	return voicelive.Output(output), nil
}

// announceVoiceLiveAgent posts the creation notice in the Direct Room, matching
// Meta Agent creation.
func (s *Service) announceVoiceLiveAgent(ctx context.Context, session voicelive.Session, actorID string) error {
	actor, err := s.queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: session.TenantID})
	if err != nil {
		return err
	}
	_, err = messagecreation.CreateNotice(ctx, s.queries, session.TenantID, session.RoomID, session.Agent, messagecreation.AgentCreated(actor, nil))
	return err
}
