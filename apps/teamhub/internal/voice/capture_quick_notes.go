package voice

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicequicknotes"
)

const (
	captureQuickNotesKind = "voice.capture_quick_notes"
	// captureQuickNotesMaxAttempts allows three retries after the initial
	// attempt; past them the notes are given up and the Message keeps the
	// recording and transcript.
	captureQuickNotesMaxAttempts = 4
)

var captureQuickNotesRetryDelays = []time.Duration{
	time.Second,
	10 * time.Second,
	20 * time.Second,
}

// CaptureQuickNotesArgs names a recording whose completion Message promised
// quick notes.
type CaptureQuickNotesArgs struct {
	CaptureSessionID string `json:"capture_session_id"`
}

// Kind names the River job.
func (CaptureQuickNotesArgs) Kind() string { return captureQuickNotesKind }

// InsertOpts keeps one unfinished job per recording.
func (CaptureQuickNotesArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue: jobs.QueueDefault, MaxAttempts: captureQuickNotesMaxAttempts,
		UniqueOpts: river.UniqueOpts{ByArgs: true, ByState: []rivertype.JobState{
			rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRetryable,
			rivertype.JobStateRunning, rivertype.JobStateScheduled,
		}},
	}
}

// AddCaptureQuickNotesWorker registers the job that writes quick notes. The job
// is queued only when a model writes them.
func (s *Service) AddCaptureQuickNotesWorker(workers *river.Workers) {
	river.AddWorker(workers, &captureQuickNotesWorker{service: s})
}

type captureQuickNotesWorker struct {
	river.WorkerDefaults[CaptureQuickNotesArgs]
	service *Service
}

func (w *captureQuickNotesWorker) Timeout(*river.Job[CaptureQuickNotesArgs]) time.Duration {
	return roomagent.ModelCallWait + 30*time.Second
}

func (w *captureQuickNotesWorker) NextRetry(job *river.Job[CaptureQuickNotesArgs]) time.Time {
	return time.Now().Add(captureQuickNotesRetryDelay(job.Attempt))
}

func captureQuickNotesRetryDelay(attempt int) time.Duration {
	index := max(attempt-1, 0)
	if index >= len(captureQuickNotesRetryDelays) {
		return captureQuickNotesRetryDelays[len(captureQuickNotesRetryDelays)-1]
	}
	return captureQuickNotesRetryDelays[index]
}

func (w *captureQuickNotesWorker) Work(ctx context.Context, job *river.Job[CaptureQuickNotesArgs]) error {
	return w.service.writeCaptureQuickNotes(ctx, job.Args.CaptureSessionID, job.Attempt >= captureQuickNotesMaxAttempts)
}

// writeCaptureQuickNotes writes a pending recording's quick notes onto its
// Capture and tells the Room. Failures retry with stepped backoff; the last
// attempt gives the notes up so the Message stops waiting for them.
func (s *Service) writeCaptureQuickNotes(ctx context.Context, captureID string, lastAttempt bool) error {
	session, err := s.queries.GetPendingCaptureQuickNotes(ctx, captureID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	started := time.Now()
	notes, err := s.composeCaptureQuickNotes(ctx, session)
	if err != nil {
		if !lastAttempt {
			return err
		}
		s.logger.Error("give up recording quick notes", "capture_session_id", captureID, "duration_ms", time.Since(started).Milliseconds(), "error", err)
		return s.settleCaptureQuickNotes(ctx, session, "failed", nil, "")
	}
	encoded, err := json.Marshal(notes)
	if err != nil {
		return err
	}
	s.logger.Info("recording quick notes written", "capture_session_id", captureID, "duration_ms", time.Since(started).Milliseconds(), "sections", len(notes.Sections))
	return s.settleCaptureQuickNotes(ctx, session, "ready", encoded, notes.Title)
}

func (s *Service) composeCaptureQuickNotes(ctx context.Context, session store.CaptureSession) (voicequicknotes.Notes, error) {
	if s.quickNotes == nil {
		return voicequicknotes.Notes{}, errors.New("no model writes recording quick notes")
	}
	transcript, err := s.renderCaptureTranscript(ctx, session, session.UpdatedAt.Time)
	if err != nil {
		return voicequicknotes.Notes{}, err
	}
	return s.quickNotes.Write(ctx, roomagent.ModelCallOwner{TenantID: session.TenantID, OwnerActorID: session.CreatedByActorID}, session.ID, transcript)
}

func (s *Service) settleCaptureQuickNotes(ctx context.Context, session store.CaptureSession, state string, notes []byte, title string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		queries := s.queries.WithTx(tx)
		settled, err := queries.SettleCaptureQuickNotes(ctx, store.SettleCaptureQuickNotesParams{ID: session.ID, State: textValue(state), Notes: notes})
		if err != nil || settled == 0 {
			return err
		}
		if label := strings.TrimSpace(title); state == "ready" && label != "" {
			if err := queries.LabelCaptureMeetingNotesMessage(ctx, store.LabelCaptureMeetingNotesMessageParams{
				CaptureID: session.ID,
				Label:     "Meeting summary: " + label,
				TenantID:  session.TenantID,
				RoomID:    session.RoomID,
			}); err != nil {
				return err
			}
		}
		return roomevent.AppendCaptureSessionChanged(ctx, queries, session.TenantID, session.RoomID, session.CreatedByActorID, session.ID, "finalized")
	})
}
