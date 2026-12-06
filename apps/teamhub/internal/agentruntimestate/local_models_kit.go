package agentruntimestate

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// RecordLocalModelsKitInput is the latest decoupled localmodels kit update
// status a Computer reported.
type RecordLocalModelsKitInput struct {
	ComputerID string
	Snapshot   json.RawMessage
	ObservedAt time.Time
}

// LocalModelsKitRecord is what TeamHub keeps about a Computer's localmodels
// kit update status: the Computer row and its latest status JSON (nil when the
// Computer has not reported kit update support).
type LocalModelsKitRecord struct {
	ComputerID string
	Owner      LocalComputerOwner
	Status     string
	LastSeenAt *time.Time
	ObservedAt *time.Time
	Snapshot   json.RawMessage
}

// RecordLocalModelsKit replaces a Computer's stored localmodels kit update
// status and tells the owner's Tenant to refetch local-models queries.
func (s *Service) RecordLocalModelsKit(ctx context.Context, input RecordLocalModelsKitInput) error {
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
		if err := queries.UpsertLocalComputerKitUpdateSnapshot(ctx, store.UpsertLocalComputerKitUpdateSnapshotParams{
			ComputerID: input.ComputerID,
			Snapshot:   input.Snapshot,
			ObservedAt: timestamptz(input.ObservedAt),
		}); err != nil {
			return struct{}{}, nil, err
		}
		return struct{}{}, nil, realtime.Invalidate(ctx, queries, realtime.Invalidation{
			TenantID: computer.OwnerTenantID, Resource: realtime.InvalidateLocalModels, ID: input.ComputerID,
		})
	})
	return err
}

// LocalModelsKit reads a Computer's stored localmodels kit update status for a
// member of the Computer's Tenant. A Computer of another Tenant, or a removed
// one, returns ErrNotFound.
func (s *Service) LocalModelsKit(ctx context.Context, tenantID, computerID string) (LocalModelsKitRecord, error) {
	if s == nil || s.pool == nil || !validComputerID(computerID) || tenantID == "" {
		return LocalModelsKitRecord{}, ErrInvalid
	}
	queries := store.New(s.pool)
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if isNoRows(err) || (err == nil && (computer.Status == "removed" || computer.OwnerTenantID != tenantID)) {
		return LocalModelsKitRecord{}, ErrNotFound
	}
	if err != nil {
		return LocalModelsKitRecord{}, err
	}
	record := LocalModelsKitRecord{
		ComputerID: computer.ComputerID,
		Status:     computer.Status,
		Owner:      LocalComputerOwner{TenantID: computer.OwnerTenantID, OwnerActorID: computer.OwnerActorID},
	}
	if computer.LastSeenAt.Valid {
		lastSeenAt := computer.LastSeenAt.Time.UTC()
		record.LastSeenAt = &lastSeenAt
	}
	snapshot, err := queries.GetLocalComputerKitUpdateSnapshot(ctx, computerID)
	if err != nil && !isNoRows(err) {
		return LocalModelsKitRecord{}, err
	}
	if err == nil {
		record.Snapshot = snapshot.Snapshot
		if snapshot.ObservedAt.Valid {
			observedAt := snapshot.ObservedAt.Time.UTC()
			record.ObservedAt = &observedAt
		}
	}
	return record, nil
}
