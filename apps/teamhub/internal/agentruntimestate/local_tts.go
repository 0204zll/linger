package agentruntimestate

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// RecordLocalTtsInput is the latest local TTS snapshot a Computer reported.
type RecordLocalTtsInput struct {
	ComputerID string
	Snapshot   json.RawMessage
	ObservedAt time.Time
}

// LocalTtsRecord is what TeamHub keeps about a Computer's local TTS status:
// the Computer row, its latest TTS snapshot (nil when it never sent one), and
// the last host recorded by local-models if present.
type LocalTtsRecord struct {
	ComputerID  string
	DisplayName string
	Owner       LocalComputerOwner
	Status      string
	LastSeenAt  *time.Time
	Snapshot    json.RawMessage
	Host        json.RawMessage
}

// RecordLocalTts replaces a Computer's stored local TTS snapshot and tells the
// owner's Tenant to refetch it.
func (s *Service) RecordLocalTts(ctx context.Context, input RecordLocalTtsInput) error {
	if !validComputerID(input.ComputerID) || input.ObservedAt.IsZero() || !jsonObject(input.Snapshot) {
		return ErrInvalid
	}
	_, err := executeLocalComputerTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (struct{}, *LocalComputerOwner, error) {
		computer, err := queries.LockAgentRuntimeLocalComputer(ctx, input.ComputerID)
		if isNoRows(err) || (err == nil && computer.Status == "removed") {
			return struct{}{}, nil, ErrNotFound
		}
		if err != nil {
			return struct{}{}, nil, err
		}
		if err := queries.UpsertLocalComputerTtsSnapshot(ctx, store.UpsertLocalComputerTtsSnapshotParams{
			ComputerID: input.ComputerID, Snapshot: input.Snapshot, ObservedAt: timestamptz(input.ObservedAt),
		}); err != nil {
			return struct{}{}, nil, err
		}
		if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
			TenantID: computer.OwnerTenantID, Resource: realtime.InvalidateLocalTts, ID: input.ComputerID,
		}); err != nil {
			return struct{}{}, nil, err
		}
		return struct{}{}, nil, nil
	})
	return err
}

// LocalTts reads a Computer's stored local TTS status for a member of the
// Computer's Tenant. A Computer of another Tenant, or a removed one, is
// ErrNotFound.
func (s *Service) LocalTts(ctx context.Context, tenantID, viewerActorID, computerID string) (LocalTtsRecord, error) {
	if s == nil || s.pool == nil || !validComputerID(computerID) || tenantID == "" || viewerActorID == "" {
		return LocalTtsRecord{}, ErrInvalid
	}
	queries := store.New(s.pool)
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if isNoRows(err) || (err == nil && (computer.Status == "removed" || computer.OwnerTenantID != tenantID)) {
		return LocalTtsRecord{}, ErrNotFound
	}
	if err != nil {
		return LocalTtsRecord{}, err
	}
	record := LocalTtsRecord{
		ComputerID: computer.ComputerID, DisplayName: computer.DisplayName, Status: computer.Status,
		Owner: LocalComputerOwner{TenantID: computer.OwnerTenantID, OwnerActorID: computer.OwnerActorID},
	}
	if computer.LastSeenAt.Valid {
		lastSeenAt := computer.LastSeenAt.Time.UTC()
		record.LastSeenAt = &lastSeenAt
	}
	ttsSnapshot, err := queries.GetLocalComputerTtsSnapshot(ctx, computerID)
	if err != nil && !isNoRows(err) {
		return LocalTtsRecord{}, err
	}
	if err == nil {
		record.Snapshot = ttsSnapshot
	}
	if modelSnapshot, err := queries.GetLocalComputerModelSnapshot(ctx, computerID); err == nil {
		record.Host = modelSnapshot.Host
	} else if !isNoRows(err) {
		return LocalTtsRecord{}, err
	}
	return record, nil
}
