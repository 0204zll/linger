package personalprofile

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ActivitySyncPromptVersion identifies Profile Revisions published by
// dual-channel activity sync (memory.md deltas + Human style message samples).
const ActivitySyncPromptVersion = "activity-sync-v1"

// Dual-channel activity sync thresholds and bounds.
const (
	// StyleMinMessageBytes is the language-agnostic minimum trimmed UTF-8 byte
	// length for a Human message to count as substantive style evidence.
	StyleMinMessageBytes = 24
	// StyleMaxMessageBytes caps any single Human message included in a style
	// sample so one long paste cannot consume the entire budget.
	StyleMaxMessageBytes = 600
	// StyleSampleMaxBytes caps the combined UTF-8 byte length of a style sample.
	StyleSampleMaxBytes = 16 << 10
	// StyleSampleLimit bounds how many newest substantive messages are queried.
	StyleSampleLimit = 80
	// StyleMinCount and StyleMinTotalBytes gate routine volume-based style sync.
	StyleMinCount      = 25
	StyleMinTotalBytes = 2400
	// StyleWeeklyInterval, StyleWeeklyMinCount, and StyleWeeklyMinTotalBytes
	// provide a weekly floor for lower-volume users.
	StyleWeeklyInterval      = 7 * 24 * time.Hour
	StyleWeeklyMinCount      = 10
	StyleWeeklyMinTotalBytes = 1200
	// StyleInitialLookback bounds the first style scan when no watermark exists.
	StyleInitialLookback = 30 * 24 * time.Hour
	// MemoryDeltaRevisionLimit bounds how many unsynced user_memory_revisions
	// rows one activity sync run inspects so large backlogs drain incrementally.
	MemoryDeltaRevisionLimit = 25
	// MemoryDeltaMaxEdits and MemoryDeltaMaxBytes bound the Channel 1 payload
	// sent in one activity sync call so long offline backlogs cannot overflow
	// local model context windows.
	MemoryDeltaMaxEdits           = 60
	MemoryDeltaMaxBytes           = 12 << 10
	MemoryDeltaMaxChangeNoteBytes = 200

	// ActivitySyncTargetBytes is the rendered Markdown size target for automated
	// activity sync; crossing it sets capacity.compact=true.
	ActivitySyncTargetBytes = 10 << 10
	// ActivitySyncMaxBytes is the rendered Markdown ceiling for automated
	// activity sync growth. Existing Profiles already above this size may stay
	// or shrink, but automated sync cannot grow them further.
	ActivitySyncMaxBytes = 12 << 10
	// ActivitySyncMaxModulePoints is the per-module point cap for non-background
	// modules during automated activity sync.
	ActivitySyncMaxModulePoints = 3
	// ActivitySyncMaxBackgroundOverviewBytes triggers compaction when
	// background.overview drifts past roughly 100 English words.
	ActivitySyncMaxBackgroundOverviewBytes = 700

	activitySyncKind           = "personal_profile.activity_sync"
	activitySyncMaxAttempts    = 2
	activitySyncPriority       = 4
	activitySyncTimeout        = roomagent.ModelCallWait + time.Minute
	activitySyncCallTimeout    = 2 * time.Minute
	activitySyncBuildWaitDelay = 2 * time.Minute
	activitySyncWaitMax        = 2 * time.Hour
	activitySyncCooldown       = time.Hour
	activitySyncSweepLimit     = 50
)

// MemoryDeltaEdit is one structured edit previously applied to memory.md on a
// daily or weekly cadence.
type MemoryDeltaEdit struct {
	Op         string   `json:"op"`
	Section    string   `json:"section"`
	Old        []string `json:"old,omitempty"`
	Text       string   `json:"text"`
	Date       string   `json:"date"`
	ChangeNote string   `json:"change_note,omitempty"`
}

// HumanStyleMessage is one substantive original-language message authored by
// the represented Human.
type HumanStyleMessage struct {
	ID        string
	Body      string
	CreatedAt time.Time
	IsDirect  bool
}

// StyleSampleMessage is one bounded, chronologically ordered Human message
// passed to the incremental Profile merger.
type StyleSampleMessage struct {
	Context   string `json:"context"`
	CreatedAt string `json:"created_at"`
	Text      string `json:"text"`
}

// ActivitySyncRequest supplies one Human's current Profile, unsynced memory.md
// edits, current memory.md context, and optional Human message sample.
type ActivitySyncRequest struct {
	TenantID, OwnerActorID, RevisionID string
	SubjectDisplayName                 string
	BaselineProfile                    Document
	MemoryDelta                        []MemoryDeltaEdit
	CurrentMemory                      string
	HumanMessages                      []StyleSampleMessage
}

// ActivitySyncResult is the incremental merger's structured decision.
type ActivitySyncResult struct {
	Changed       bool
	ChangeSummary string
	Profile       Document
}

// ActivitySyncCapacity reports a Profile's rendered size and structural counts
// relative to the activity sync budget so the merger knows when to compact.
type ActivitySyncCapacity struct {
	CurrentBytes      int      `json:"current_bytes"`
	TargetBytes       int      `json:"target_bytes"`
	MaxBytes          int      `json:"max_bytes"`
	MaxModulePoints   int      `json:"max_module_points"`
	Compact           bool     `json:"compact"`
	OverBudgetModules []string `json:"over_budget_modules"`
}

// EvaluateActivitySyncCapacity inspects a baseline Profile against the activity
// sync target size and per-module point caps.
func EvaluateActivitySyncCapacity(doc Document) ActivitySyncCapacity {
	currentBytes := len(renderProfileMarkdown(doc))
	over := []string{}
	if len(doc.Background.Points) > 0 || len(doc.Background.Overview) > ActivitySyncMaxBackgroundOverviewBytes {
		over = append(over, "background")
	}
	for _, mod := range []struct {
		name string
		mod  Module
	}{
		{"communication_style", doc.CommunicationStyle},
		{"working_style", doc.WorkingStyle},
		{"preferences", doc.Preferences},
		{"writing_style", doc.WritingStyle},
	} {
		if len(mod.mod.Points) > ActivitySyncMaxModulePoints {
			over = append(over, mod.name)
		}
	}
	return ActivitySyncCapacity{
		CurrentBytes:      currentBytes,
		TargetBytes:       ActivitySyncTargetBytes,
		MaxBytes:          ActivitySyncMaxBytes,
		MaxModulePoints:   ActivitySyncMaxModulePoints,
		Compact:           currentBytes > ActivitySyncTargetBytes || len(over) > 0,
		OverBudgetModules: over,
	}
}

func validateActivitySyncBudget(baseline, next Document) error {
	baselineBytes := len(renderProfileMarkdown(baseline))
	nextBytes := len(renderProfileMarkdown(next))
	allowedMaxBytes := max(ActivitySyncMaxBytes, baselineBytes)
	if nextBytes > allowedMaxBytes {
		return fmt.Errorf("activity sync profile is %d bytes, exceeding budget %d", nextBytes, allowedMaxBytes)
	}
	if len(next.Background.Points) > 0 && len(next.Background.Points) > len(baseline.Background.Points) {
		return fmt.Errorf("activity sync background.points grew to %d (must stay empty)", len(next.Background.Points))
	}
	for _, mod := range []struct {
		name    string
		basePts int
		nextPts int
	}{
		{"communication_style", len(baseline.CommunicationStyle.Points), len(next.CommunicationStyle.Points)},
		{"working_style", len(baseline.WorkingStyle.Points), len(next.WorkingStyle.Points)},
		{"preferences", len(baseline.Preferences.Points), len(next.Preferences.Points)},
		{"writing_style", len(baseline.WritingStyle.Points), len(next.WritingStyle.Points)},
	} {
		if mod.nextPts > ActivitySyncMaxModulePoints && mod.nextPts > mod.basePts {
			return fmt.Errorf("activity sync %s.points grew to %d, exceeding limit %d", mod.name, mod.nextPts, ActivitySyncMaxModulePoints)
		}
	}
	return nil
}

// ActivitySyncer merges incremental memory.md deltas and optional Human style
// samples into an existing Personal Profile.
type ActivitySyncer interface {
	SyncFromActivity(ctx context.Context, input ActivitySyncRequest) (ActivitySyncResult, error)
}

// ActivitySyncArgs queues one owner's dual-channel Profile activity sync.
type ActivitySyncArgs struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
}

// Kind names the River job.
func (ActivitySyncArgs) Kind() string { return activitySyncKind }

// InsertOpts deduplicates unfinished and retrying sync jobs per owner at low
// priority on QueueGeneration so interactive Profile generations run first.
func (ActivitySyncArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueGeneration,
		Priority:    activitySyncPriority,
		MaxAttempts: activitySyncMaxAttempts,
		UniqueOpts:  jobs.UniqueUnfinishedOrRetrying,
	}
}

// HasActivitySyncer reports whether an ActivitySyncer is configured.
func (s *Service) HasActivitySyncer() bool { return s.activitySyncer != nil }

// AddActivitySyncWorker registers the dual-channel Profile activity sync worker.
func AddActivitySyncWorker(workers *river.Workers, service *Service) {
	river.AddWorker(workers, &activitySyncWorker{service: service})
}

type activitySyncWorker struct {
	river.WorkerDefaults[ActivitySyncArgs]
	service *Service
}

func (w *activitySyncWorker) Timeout(*river.Job[ActivitySyncArgs]) time.Duration {
	return activitySyncTimeout
}

func (w *activitySyncWorker) Work(ctx context.Context, job *river.Job[ActivitySyncArgs]) error {
	return w.service.runActivitySync(ctx, job.Args, job.CreatedAt)
}

// EnqueuePendingActivitySyncs queues dual-channel Profile sync for online
// AnotherMe owners with unsynced memory.md edits or accumulated Human messages.
func (s *Service) EnqueuePendingActivitySyncs(ctx context.Context) error {
	if s.activitySyncer == nil {
		return nil
	}
	targets, err := store.New(s.pool).ListPendingPersonalProfileActivitySyncs(ctx, store.ListPendingPersonalProfileActivitySyncsParams{
		FreshnessSeconds:            agentregistry.LocalComputerObservationFreshness.Seconds(),
		StyleMaxMessageBytes:        StyleMaxMessageBytes,
		StyleMinMessageBytes:        StyleMinMessageBytes,
		StyleInitialLookbackSeconds: StyleInitialLookback.Seconds(),
		StyleMinCount:               StyleMinCount,
		StyleMinTotalBytes:          StyleMinTotalBytes,
		StyleWeeklyIntervalSeconds:  StyleWeeklyInterval.Seconds(),
		StyleWeeklyMinCount:         StyleWeeklyMinCount,
		StyleWeeklyMinTotalBytes:    StyleWeeklyMinTotalBytes,
		CooldownSeconds:             activitySyncCooldown.Seconds(),
		BatchLimit:                  activitySyncSweepLimit,
	})
	if err != nil || len(targets) == 0 {
		return err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, target := range targets {
		if err := jobs.InsertTx(ctx, tx, ActivitySyncArgs{
			TenantID: target.TenantID, OwnerActorID: target.OwnerActorID,
		}, nil); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// StyleThresholdMet reports whether accumulated Human messages meet either the
// routine volume threshold or the weekly low-volume floor.
func StyleThresholdMet(count int, totalBytes int64, lastSyncedAt *time.Time, now time.Time) bool {
	if count >= StyleMinCount && totalBytes >= StyleMinTotalBytes {
		return true
	}
	weeklyDue := lastSyncedAt == nil || !now.Before(lastSyncedAt.Add(StyleWeeklyInterval))
	return weeklyDue && count >= StyleWeeklyMinCount && totalBytes >= StyleWeeklyMinTotalBytes
}

// BuildStyleSample takes newest-first Human messages, truncates each to
// maxMessageBytes without splitting UTF-8 runes, stops at maxTotalBytes, and
// returns the selected messages in chronological order.
func BuildStyleSample(messages []HumanStyleMessage, maxMessageBytes, maxTotalBytes int) []StyleSampleMessage {
	if maxMessageBytes <= 0 || maxTotalBytes <= 0 || len(messages) == 0 {
		return nil
	}
	selected := make([]StyleSampleMessage, 0, len(messages))
	usedBytes := 0
	for _, msg := range messages {
		text := truncateUTF8Bytes(strings.TrimSpace(msg.Body), maxMessageBytes)
		if text == "" {
			continue
		}
		n := len(text)
		if usedBytes+n > maxTotalBytes {
			break
		}
		usedBytes += n
		ctxLabel := "group"
		if msg.IsDirect {
			ctxLabel = "direct"
		}
		selected = append(selected, StyleSampleMessage{
			Context:   ctxLabel,
			CreatedAt: msg.CreatedAt.UTC().Format(time.RFC3339),
			Text:      text,
		})
	}
	slices.Reverse(selected)
	return selected
}

func truncateUTF8Bytes(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	return strings.TrimSpace(text[:end])
}

// ExtractMemoryEdits parses bounded structured edits from daily and weekly
// user_memory_revisions rows in ascending version order. Revisions written by
// profile sync or rollback drop earlier edits in the batch so undone or
// superseded edits are never replayed. Large backlogs stop on a revision
// boundary so remaining versions drain on subsequent runs.
func ExtractMemoryEdits(revisions []store.ListUnsyncedUserMemoryRevisionsRow) ([]MemoryDeltaEdit, int32, string) {
	if len(revisions) == 0 {
		return nil, 0, ""
	}
	startIdx := 0
	var (
		consumedVersion int32
		latestMarkdown  string
	)
	for i, rev := range revisions {
		if rev.Source == "rollback" || rev.Source == "profile" {
			startIdx = i + 1
			consumedVersion = rev.Version
			latestMarkdown = rev.Markdown
		}
	}
	var (
		edits     []MemoryDeltaEdit
		usedBytes int
	)
	for _, rev := range revisions[startIdx:] {
		if rev.Source != "daily" && rev.Source != "weekly" {
			consumedVersion = rev.Version
			latestMarkdown = rev.Markdown
			continue
		}
		revEdits, revBytes := parseRevisionMemoryEdits(rev)
		if len(edits) > 0 && (len(edits)+len(revEdits) > MemoryDeltaMaxEdits || usedBytes+revBytes > MemoryDeltaMaxBytes) {
			break
		}
		if len(edits) == 0 && (len(revEdits) > MemoryDeltaMaxEdits || revBytes > MemoryDeltaMaxBytes) {
			revEdits, revBytes = capRevisionMemoryEdits(revEdits, MemoryDeltaMaxEdits, MemoryDeltaMaxBytes)
		}
		edits = append(edits, revEdits...)
		usedBytes += revBytes
		consumedVersion = rev.Version
		latestMarkdown = rev.Markdown
	}
	return edits, consumedVersion, latestMarkdown
}

func parseRevisionMemoryEdits(rev store.ListUnsyncedUserMemoryRevisionsRow) ([]MemoryDeltaEdit, int) {
	date := ""
	if rev.CreatedAt.Valid {
		date = rev.CreatedAt.Time.UTC().Format("2006-01-02")
	}
	changeNote := truncateUTF8Bytes(strings.TrimSpace(rev.ChangeNote), MemoryDeltaMaxChangeNoteBytes)
	var evidence []json.RawMessage
	if err := json.Unmarshal(rev.Evidence, &evidence); err != nil {
		return nil, 0
	}
	var (
		edits      []MemoryDeltaEdit
		totalBytes int
	)
	for _, item := range evidence {
		var envelope struct {
			Edits []struct {
				Op      string          `json:"op"`
				Section string          `json:"section"`
				Old     json.RawMessage `json:"old"`
				Text    string          `json:"text"`
			} `json:"edits"`
		}
		if err := json.Unmarshal(item, &envelope); err != nil || len(envelope.Edits) == 0 {
			continue
		}
		for _, raw := range envelope.Edits {
			if raw.Op == "" || raw.Section == "" {
				continue
			}
			edit := MemoryDeltaEdit{
				Op:         raw.Op,
				Section:    raw.Section,
				Old:        decodeEditOld(raw.Old),
				Text:       strings.TrimSpace(raw.Text),
				Date:       date,
				ChangeNote: changeNote,
			}
			totalBytes += memoryDeltaEditBytes(edit)
			edits = append(edits, edit)
		}
	}
	return edits, totalBytes
}

func capRevisionMemoryEdits(edits []MemoryDeltaEdit, maxEdits, maxBytes int) ([]MemoryDeltaEdit, int) {
	if len(edits) == 0 {
		return nil, 0
	}
	capped := make([]MemoryDeltaEdit, 0, min(len(edits), maxEdits))
	usedBytes := 0
	for _, edit := range edits {
		if len(capped) >= maxEdits {
			break
		}
		n := memoryDeltaEditBytes(edit)
		if len(capped) > 0 && usedBytes+n > maxBytes {
			break
		}
		capped = append(capped, edit)
		usedBytes += n
	}
	return capped, usedBytes
}

func memoryDeltaEditBytes(edit MemoryDeltaEdit) int {
	n := len(edit.Op) + len(edit.Section) + len(edit.Text) + len(edit.Date) + len(edit.ChangeNote)
	for _, old := range edit.Old {
		n += len(old)
	}
	return n
}

func decodeEditOld(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		if trimmed := strings.TrimSpace(single); trimmed != "" {
			return []string{trimmed}
		}
		return nil
	}
	var many []string
	if err := json.Unmarshal(raw, &many); err == nil {
		out := make([]string, 0, len(many))
		for _, item := range many {
			if trimmed := strings.TrimSpace(item); trimmed != "" {
				out = append(out, trimmed)
			}
		}
		return out
	}
	return nil
}

func (s *Service) runActivitySync(ctx context.Context, args ActivitySyncArgs, createdAt time.Time) error {
	if s.activitySyncer == nil {
		return river.JobCancel(errors.New("activity syncer is not configured"))
	}
	if building, err := buildingSince(ctx, s.pool, args.TenantID, args.OwnerActorID); err != nil {
		return err
	} else if building != nil {
		return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, errors.New("profile build in progress"))
	}

	queries := store.New(s.pool)
	var (
		baseRevisionID      string
		baselineProfile     Document
		syncedMemoryVersion int32
		syncedStyleAt       pgtype.Timestamptz
	)
	if state, stateErr := queries.GetPersonalProfileActivitySyncState(ctx, store.GetPersonalProfileActivitySyncStateParams{
		TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
	}); stateErr == nil {
		syncedMemoryVersion = state.SyncedMemoryVersion
		syncedStyleAt = state.SyncedStyleAt
	} else if !errors.Is(stateErr, pgx.ErrNoRows) {
		return stateErr
	}

	currentRevisionID, err := queries.GetPersonalProfileCurrentRevisionID(ctx, store.GetPersonalProfileCurrentRevisionIDParams{
		TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		actor, actorErr := queries.GetActor(ctx, store.GetActorParams{
			ID: args.OwnerActorID, TenantID: args.TenantID,
		})
		if errors.Is(actorErr, pgx.ErrNoRows) {
			return nil
		}
		if actorErr != nil {
			return actorErr
		}
		displayName := strings.TrimSpace(actor.DisplayName)
		if displayName == "" {
			return nil
		}
		baselineProfile = emptyProfileDocument(displayName)
	case err != nil:
		return err
	default:
		current, loadErr := loadRevision(ctx, s.pool, args.TenantID, args.OwnerActorID, currentRevisionID)
		if errors.Is(loadErr, ErrNotFound) {
			return nil
		}
		if loadErr != nil {
			return loadErr
		}
		baseRevisionID = current.ID
		baselineProfile = current.Profile
	}

	unsyncedMemory, err := queries.ListUnsyncedUserMemoryRevisions(ctx, store.ListUnsyncedUserMemoryRevisionsParams{
		TenantID:      args.TenantID,
		OwnerActorID:  args.OwnerActorID,
		Version:       syncedMemoryVersion,
		RevisionLimit: MemoryDeltaRevisionLimit,
	})
	if err != nil {
		return err
	}
	memoryDelta, consumedVersion, currentMemory := ExtractMemoryEdits(unsyncedMemory)
	targetMemoryVersion := syncedMemoryVersion
	if consumedVersion > targetMemoryVersion {
		targetMemoryVersion = consumedVersion
	}
	if currentMemory == "" {
		// Read-only context only: never advance targetMemoryVersion from a
		// concurrent revision that ListUnsyncedUserMemoryRevisions did not read.
		if latestMem, memErr := queries.GetLatestUserMemoryRevision(ctx, store.GetLatestUserMemoryRevisionParams{
			TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
		}); memErr == nil {
			currentMemory = latestMem.Markdown
		} else if !errors.Is(memErr, pgx.ErrNoRows) {
			return memErr
		}
	}

	var styleSample []StyleSampleMessage
	var targetStyleAt *time.Time
	if baseRevisionID != "" || len(memoryDelta) > 0 {
		now := time.Now().UTC()
		var lastStyleAt *time.Time
		sinceAt := now.Add(-StyleInitialLookback)
		if syncedStyleAt.Valid {
			t := syncedStyleAt.Time.UTC()
			lastStyleAt = &t
			sinceAt = t
		}
		styleStats, countErr := queries.CountHumanStyleMessages(ctx, store.CountHumanStyleMessagesParams{
			MaxMessageBytes: StyleMaxMessageBytes,
			TenantID:        args.TenantID,
			OwnerActorID:    args.OwnerActorID,
			MinMessageBytes: StyleMinMessageBytes,
			SinceAt:         pgtype.Timestamptz{Time: sinceAt, Valid: true},
		})
		if countErr != nil {
			return countErr
		}
		if StyleThresholdMet(int(styleStats.MsgCount), styleStats.TotalBytes, lastStyleAt, now) && styleStats.NewestAt.Valid {
			rows, listErr := queries.ListHumanStyleMessages(ctx, store.ListHumanStyleMessagesParams{
				TenantID:        args.TenantID,
				OwnerActorID:    args.OwnerActorID,
				MinMessageBytes: StyleMinMessageBytes,
				SinceAt:         pgtype.Timestamptz{Time: sinceAt, Valid: true},
				SampleLimit:     StyleSampleLimit,
			})
			if listErr != nil {
				return listErr
			}
			msgs := make([]HumanStyleMessage, 0, len(rows))
			for _, row := range rows {
				if !row.CreatedAt.Valid {
					continue
				}
				msgs = append(msgs, HumanStyleMessage{
					ID: row.ID, Body: row.Body, CreatedAt: row.CreatedAt.Time.UTC(), IsDirect: row.IsDirect,
				})
			}
			styleSample = BuildStyleSample(msgs, StyleMaxMessageBytes, StyleSampleMaxBytes)
			newest := styleStats.NewestAt.Time.UTC()
			targetStyleAt = &newest
		}
	}

	// If neither channel produced actionable input (for example empty-edits
	// daily revisions, profile syncs, or rollbacks), persist the memory
	// watermark (including for cold-start owners) without calling the model.
	if len(memoryDelta) == 0 && len(styleSample) == 0 {
		if targetMemoryVersion > syncedMemoryVersion {
			return queries.AdvancePersonalProfileActivityWatermarks(ctx, store.AdvancePersonalProfileActivityWatermarksParams{
				SyncedMemoryVersion: targetMemoryVersion,
				TenantID:            args.TenantID,
				OwnerActorID:        args.OwnerActorID,
			})
		}
		return nil
	}

	result, err := s.activitySyncer.SyncFromActivity(ctx, ActivitySyncRequest{
		TenantID:           args.TenantID,
		OwnerActorID:       args.OwnerActorID,
		RevisionID:         baseRevisionID,
		SubjectDisplayName: baselineProfile.Name,
		BaselineProfile:    baselineProfile,
		MemoryDelta:        memoryDelta,
		CurrentMemory:      currentMemory,
		HumanMessages:      styleSample,
	})
	if errors.Is(err, roomagent.ErrModelCallComputerOffline) || errors.Is(err, roomagent.ErrModelCallPending) {
		return snoozeOrCancelActivitySync(createdAt, jobs.ComputerOfflineRetryDelay, err)
	}
	if err != nil {
		slog.Default().Warn("personal_profile.activity_sync_failed",
			"tenant_id", args.TenantID, "owner_actor_id", args.OwnerActorID, "revision_id", baseRevisionID, "error", err)
		return err
	}
	return s.commitActivitySync(ctx, args, createdAt, baseRevisionID, targetMemoryVersion, targetStyleAt, result)
}

func snoozeOrCancelActivitySync(createdAt time.Time, delay time.Duration, reason error) error {
	if !createdAt.IsZero() && time.Since(createdAt) >= activitySyncWaitMax {
		return river.JobCancel(reason)
	}
	return river.JobSnooze(delay)
}

func (s *Service) commitActivitySync(
	ctx context.Context,
	args ActivitySyncArgs,
	createdAt time.Time,
	baseRevisionID string,
	targetMemoryVersion int32,
	targetStyleAt *time.Time,
	result ActivitySyncResult,
) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	currentID, err := lockCurrentRevision(ctx, tx, args.TenantID, args.OwnerActorID)
	if err != nil {
		return err
	}
	if currentID != baseRevisionID {
		return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, ErrConflict)
	}
	if building, err := buildingSince(ctx, tx, args.TenantID, args.OwnerActorID); err != nil {
		return err
	} else if building != nil {
		return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, errors.New("profile build started during activity sync"))
	}
	var (
		currentProfile Document
		sourceApps     []string
	)
	if currentID != "" {
		current, loadErr := loadRevision(ctx, tx, args.TenantID, args.OwnerActorID, currentID)
		if errors.Is(loadErr, ErrNotFound) {
			return nil
		}
		if loadErr != nil {
			return loadErr
		}
		currentProfile = current.Profile
		sourceApps = current.SourceApps
	}

	qtx := store.New(tx)
	newRevisionID := ""
	if result.Changed {
		normalized, normErr := NormalizeDocument(result.Profile)
		if normErr != nil {
			return normErr
		}
		if currentID == "" || !bytes.Equal(CanonicalJSON(currentProfile), CanonicalJSON(normalized)) {
			publishedID, published, pubErr := publishRevisionWithOptions(
				ctx, tx, args.TenantID, args.OwnerActorID, currentID, normalized,
				ActivitySyncPromptVersion, "", sourceApps, false,
			)
			if pubErr != nil {
				return pubErr
			}
			if !published {
				return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, ErrConflict)
			}
			newRevisionID = publishedID
		}
	}

	// Persist durable watermarks even for cold-start changed=false runs so the
	// hourly sweep does not re-run the same memory revision forever. Only advance
	// synced_style_at once a Profile Revision exists.
	styleParam := pgtype.Timestamptz{}
	if targetStyleAt != nil && (currentID != "" || newRevisionID != "") {
		styleParam = pgtype.Timestamptz{Time: *targetStyleAt, Valid: true}
	}
	if targetMemoryVersion > 0 || styleParam.Valid {
		if err := qtx.AdvancePersonalProfileActivityWatermarks(ctx, store.AdvancePersonalProfileActivityWatermarksParams{
			SyncedMemoryVersion: targetMemoryVersion,
			SyncedStyleAt:       styleParam,
			TenantID:            args.TenantID,
			OwnerActorID:        args.OwnerActorID,
		}); err != nil {
			return err
		}
	}

	// Keep user_memory_revisions.base_profile_revision_id aligned with the newly
	// published Profile Revision only when memory.md was already reconciled with
	// baseRevisionID; never swallow a pending Profile-to-memory sync.
	if newRevisionID != "" {
		if err := qtx.AcquireAdvisoryTransactionLock(ctx, "user-memory:"+args.TenantID+":"+args.OwnerActorID); err != nil {
			return err
		}
		latestMem, memErr := qtx.GetLatestUserMemoryRevision(ctx, store.GetLatestUserMemoryRevisionParams{
			TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
		})
		baseMatches := (!latestMem.BaseProfileRevisionID.Valid && baseRevisionID == "") ||
			(latestMem.BaseProfileRevisionID.Valid && latestMem.BaseProfileRevisionID.String == baseRevisionID)
		if memErr == nil && latestMem.Version <= targetMemoryVersion && baseMatches {
			if err := qtx.AdvanceUserMemoryBaseProfileRevision(ctx, store.AdvanceUserMemoryBaseProfileRevisionParams{
				BaseProfileRevisionID: pgtype.Text{String: newRevisionID, Valid: true},
				TenantID:              args.TenantID,
				OwnerActorID:          args.OwnerActorID,
				Version:               latestMem.Version,
			}); err != nil {
				return err
			}
		} else if memErr != nil && !errors.Is(memErr, pgx.ErrNoRows) {
			return memErr
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	slog.Default().Info("personal_profile.activity_sync_completed",
		"tenant_id", args.TenantID, "owner_actor_id", args.OwnerActorID,
		"changed", newRevisionID != "", "revision_id", newRevisionID,
		"synced_memory_version", targetMemoryVersion, "style_sampled", targetStyleAt != nil)
	return nil
}

// SyncFromActivity merges incremental memory.md edits and optional Human style
// messages into an existing Personal Profile using KindProfile structured output.
func (g *HTTPGenerator) SyncFromActivity(ctx context.Context, input ActivitySyncRequest) (ActivitySyncResult, error) {
	capacity := EvaluateActivitySyncCapacity(input.BaselineProfile)
	payload, err := json.Marshal(struct {
		SubjectDisplayName string               `json:"subject_display_name"`
		BaselineProfile    Document             `json:"baseline_profile"`
		Capacity           ActivitySyncCapacity `json:"capacity"`
		MemoryDelta        []MemoryDeltaEdit    `json:"memory_delta"`
		CurrentMemory      string               `json:"current_memory"`
		HumanMessages      []StyleSampleMessage `json:"human_messages"`
	}{
		SubjectDisplayName: input.SubjectDisplayName,
		BaselineProfile:    input.BaselineProfile,
		Capacity:           capacity,
		MemoryDelta:        nonNilSlice(input.MemoryDelta),
		CurrentMemory:      input.CurrentMemory,
		HumanMessages:      nonNilSlice(input.HumanMessages),
	})
	if err != nil {
		return ActivitySyncResult{}, err
	}
	schema := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"required":             []string{"changed", "change_summary", "profile"},
		"properties": map[string]any{
			"changed":        map[string]any{"type": "boolean"},
			"change_summary": map[string]any{"type": "string"},
			"profile":        documentSchema(),
		},
	}
	timeout := activitySyncCallTimeout
	if g.timeout > 0 && g.timeout < timeout {
		timeout = g.timeout
	}
	output, _, err := g.models.Structured(ctx, roomagent.ModelCallRequest{
		Kind:         roomagent.KindProfile,
		Key:          "profile-activity-sync:" + input.TenantID + ":" + input.OwnerActorID + ":" + input.RevisionID,
		Owner:        roomagent.ModelCallOwner{TenantID: input.TenantID, OwnerActorID: input.OwnerActorID},
		Instructions: promptFile("activity-sync.md"),
		Input:        string(payload),
		Timeout:      timeout,
	}, "personal_profile_activity_sync", schema)
	if err != nil {
		return ActivitySyncResult{}, errors.Join(ErrGeneratorUnavailable, err)
	}
	var raw struct {
		Changed       bool     `json:"changed"`
		ChangeSummary string   `json:"change_summary"`
		Profile       Document `json:"profile"`
	}
	if err := json.Unmarshal(output, &raw); err != nil {
		return ActivitySyncResult{}, errors.New("invalid activity sync output JSON")
	}
	if !raw.Changed {
		return ActivitySyncResult{Changed: false, ChangeSummary: strings.TrimSpace(raw.ChangeSummary), Profile: input.BaselineProfile}, nil
	}
	raw.Profile.Background.Timeline = datedTimeline(raw.Profile.Background.Timeline)
	normalized, err := NormalizeDocument(raw.Profile)
	if err != nil {
		return ActivitySyncResult{}, err
	}
	if err := validateActivitySyncBudget(input.BaselineProfile, normalized); err != nil {
		return ActivitySyncResult{}, err
	}
	return ActivitySyncResult{
		Changed:       true,
		ChangeSummary: strings.TrimSpace(raw.ChangeSummary),
		Profile:       normalized,
	}, nil
}

func nonNilSlice[T any](values []T) []T {
	if values == nil {
		return []T{}
	}
	return values
}

func emptyProfileDocument(name string) Document {
	return Document{
		Name:               name,
		Background:         Background{Points: []Point{}, Timeline: []TimelineEntry{}},
		CommunicationStyle: Module{Points: []Point{}},
		WorkingStyle:       Module{Points: []Point{}},
		Preferences:        Module{Points: []Point{}},
		WritingStyle:       Module{Points: []Point{}},
	}
}
