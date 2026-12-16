package typedcard

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
)

// WebSearchNoticeResult reports whether a throttled Room search tip notice was posted.
type WebSearchNoticeResult struct {
	Posted    bool
	MessageID string
}

// GetWebLocalSearchConfig loads the Human's per-tenant local search preferences.
func (s *Service) GetWebLocalSearchConfig(ctx context.Context, tenantID, humanActorID string) (websearch.LocalSearchConfig, error) {
	return websearch.GetLocalSearchConfig(ctx, store.New(s.pool), tenantID, humanActorID)
}

// GetWebLocalSearchConfigForAccount loads the signed-in account's local search
// preferences, scoped to tenantID when supplied.
func (s *Service) GetWebLocalSearchConfigForAccount(ctx context.Context, accountID, tenantID string) (websearch.LocalSearchConfig, error) {
	return websearch.GetLocalSearchConfigForAccount(ctx, store.New(s.pool), accountID, tenantID)
}

// UpdateWebLocalSearchConfigForAccount validates and atomically saves local
// search preferences for the signed-in account's Human actor.
func (s *Service) UpdateWebLocalSearchConfigForAccount(
	ctx context.Context, accountID, tenantID string, patch websearch.LocalSearchPatch,
) (websearch.LocalSearchConfig, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	updated, err := websearch.UpdateLocalSearchConfigForAccount(ctx, store.New(tx), accountID, tenantID, patch)
	if err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	return updated, nil
}

// UpdateWebLocalSearchConfigByAgent verifies that the current running direct
// chat turn was initiated by sponsorHumanActorID, updates only that Human's
// local search preferences, and posts a non-waking Room notice in directRoomID.
func (s *Service) UpdateWebLocalSearchConfigByAgent(
	ctx context.Context, tenantID, directRoomID, agentActorID, sponsorHumanActorID string, patch websearch.LocalSearchPatch,
) (websearch.LocalSearchConfig, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(directRoomID) == "" ||
		strings.TrimSpace(agentActorID) == "" || strings.TrimSpace(sponsorHumanActorID) == "" {
		return websearch.LocalSearchConfig{}, ErrForbidden
	}
	runID := messagecreation.RunClaim(ctx)
	if runID == "" {
		return websearch.LocalSearchConfig{}, ErrForbidden
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	txQueries := store.New(tx)
	startedByHuman, err := txQueries.IsRunStartedByDirectChatHuman(ctx, store.IsRunStartedByDirectChatHumanParams{
		RoomID:       directRoomID,
		RunID:        runID,
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		HumanActorID: sponsorHumanActorID,
	})
	if err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	if !startedByHuman {
		return websearch.LocalSearchConfig{}, ErrForbidden
	}
	updated, err := websearch.UpdateLocalSearchConfig(ctx, txQueries, tenantID, sponsorHumanActorID, patch)
	if errors.Is(err, websearch.ErrInvalid) {
		return websearch.LocalSearchConfig{}, ErrInvalid
	}
	if err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	author, err := txQueries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: tenantID})
	if err == nil {
		notice := messagecreation.WebLocalSearchUpdated(updated.Enabled, updated.Sources, updated.FreeSources, updated.Limit)
		if _, err := messagecreation.CreateNotice(ctx, txQueries, tenantID, directRoomID, author, notice); err != nil {
			return websearch.LocalSearchConfig{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return websearch.LocalSearchConfig{}, err
	}
	return updated, nil
}

// RecordWebSearchTipNotice atomically enforces a 24-hour per-Human throttle and
// posts a non-waking web_search_tip room_notice in roomID.
func (s *Service) RecordWebSearchTipNotice(
	ctx context.Context, tenantID, roomID, agentActorID, sponsorHumanActorID, kind, backendName string, enginesUsed []string,
) (WebSearchNoticeResult, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(roomID) == "" ||
		strings.TrimSpace(agentActorID) == "" || strings.TrimSpace(sponsorHumanActorID) == "" {
		return WebSearchNoticeResult{Posted: false}, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return WebSearchNoticeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	txQueries := store.New(tx)
	_, err = txQueries.ClaimWebSearchNoticeThrottle(ctx, store.ClaimWebSearchNoticeThrottleParams{
		TenantID:     tenantID,
		HumanActorID: sponsorHumanActorID,
		NoticeKind:   kind,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return WebSearchNoticeResult{Posted: false}, nil
	}
	if err != nil {
		return WebSearchNoticeResult{}, err
	}
	author, err := txQueries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: tenantID})
	if err != nil {
		return WebSearchNoticeResult{Posted: false}, nil
	}
	notice := messagecreation.WebSearchTip(kind, backendName, enginesUsed)
	created, err := messagecreation.CreateNotice(ctx, txQueries, tenantID, roomID, author, notice)
	if err != nil {
		return WebSearchNoticeResult{}, err
	}
	if created.Message.ID == "" {
		return WebSearchNoticeResult{Posted: false}, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return WebSearchNoticeResult{}, err
	}
	return WebSearchNoticeResult{Posted: true, MessageID: created.Message.ID}, nil
}
