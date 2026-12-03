package reminder

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestEventWakeRequiresGrant(t *testing.T) {
	err := EnqueueTx(t.Context(), nil, Wake{Source: SourceEvent, TenantID: "tenant", RoomID: "room", Body: "event"})
	if !errors.Is(err, ErrGrantRevoked) {
		t.Fatalf("unscoped event wake enqueued: %v", err)
	}
}

func TestDeliverInsertOpts(t *testing.T) {
	now := time.Date(2026, 12, 1, 23, 15, 0, 0, time.UTC)
	morning := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)

	if opts := deliverInsertOpts(Wake{Source: SourceEvent, DeliverAt: &morning}, now); opts == nil || !opts.ScheduledAt.Equal(morning) {
		t.Fatalf("explicit DeliverAt on event: opts=%+v, want ScheduledAt=%s", opts, morning)
	}
	nearMorning := morning.Add(-5 * time.Second)
	if opts := deliverInsertOpts(Wake{Source: SourceEvent, DeliverAt: &morning}, nearMorning); opts == nil || !opts.ScheduledAt.Equal(nearMorning.Add(EventSettle)) {
		t.Fatalf("event just before morning boundary must preserve EventSettle: opts=%+v, want %s", opts, nearMorning.Add(EventSettle))
	}
	if opts := deliverInsertOpts(Wake{Source: SourceEvent}, now); opts == nil || !opts.ScheduledAt.Equal(now.Add(EventSettle)) {
		t.Fatalf("event without DeliverAt must preserve EventSettle: opts=%+v", opts)
	}
	for _, src := range []string{SourceRoutine, SourceScheduled, SourceReview, SourcePlan} {
		if opts := deliverInsertOpts(Wake{Source: src}, now); opts != nil {
			t.Errorf("%s without DeliverAt: got %+v, want nil", src, opts)
		}
		if opts := deliverInsertOpts(Wake{Source: src, DeliverAt: &morning}, now); opts == nil || !opts.ScheduledAt.Equal(morning) {
			t.Errorf("%s with DeliverAt: got %+v, want ScheduledAt=%s", src, opts, morning)
		}
	}
}

func TestDeliverWaitDefersUntilQuietAndDeliverAt(t *testing.T) {
	now := time.Date(2026, 12, 1, 23, 30, 0, 0, time.UTC)
	deferred := func(id string, at time.Time) store.ProactivePendingWake {
		return store.ProactivePendingWake{ID: id, Source: SourceEvent, DeliverAt: pgtype.Timestamptz{Time: at, Valid: true}}
	}
	due := func(id, source string) store.ProactivePendingWake {
		return store.ProactivePendingWake{ID: id, Source: source}
	}

	onlyDeferred := []store.ProactivePendingWake{
		deferred("w2", now.Add(3*time.Hour)),
		deferred("w1", now.Add(5*time.Second)),
	}
	if wait := deliverWait(onlyDeferred, now, 0); wait != 5*time.Second {
		t.Fatalf("only deferred in quiet room: wait=%v, want 5s", wait)
	}
	if wait := deliverWait(onlyDeferred, now, 2*time.Minute); wait != 2*time.Minute {
		t.Fatalf("only deferred with longer quiet wait: wait=%v, want 2m", wait)
	}
	if wait := deliverWait([]store.ProactivePendingWake{deferred("w2", now.Add(3*time.Hour))}, now, 2*time.Minute); wait != 3*time.Hour {
		t.Fatalf("only deferred with shorter quiet wait: wait=%v, want 3h", wait)
	}

	mixed := []store.ProactivePendingWake{deferred("w1", now.Add(3*time.Hour)), due("w2", SourceRoutine)}
	if wait := deliverWait(mixed, now, 2*time.Minute); wait != 2*time.Minute {
		t.Fatalf("mixed wakes with active chat: wait=%v, want 2m", wait)
	}
	if wait := deliverWait(mixed, now, 0); wait != 0 {
		t.Fatalf("mixed wakes in quiet room: wait=%v, want 0", wait)
	}
}

func TestPlanWakeDeliveryDefersNonUrgentAndPrioritizesUrgent(t *testing.T) {
	now := time.Date(2026, 12, 2, 2, 0, 0, 0, time.UTC)
	morning := now.Add(6 * time.Hour)
	deferredTrack := store.ProactivePendingWake{
		ID: "w_track", Source: SourceEvent,
		DeliverAt: pgtype.Timestamptz{Time: morning, Valid: true},
	}
	revokedTrack := store.ProactivePendingWake{
		ID: "w_revoked_track", Source: SourceEvent,
		DeliverAt: pgtype.Timestamptz{Time: morning, Valid: true},
	}
	routine := store.ProactivePendingWake{ID: "w_routine", Source: SourceRoutine}
	normalDue := store.ProactivePendingWake{ID: "w_normal", Source: SourceEvent}
	review := store.ProactivePendingWake{ID: "w_review", Source: SourceReview}
	urgent := store.ProactivePendingWake{ID: "w_urgent", Source: SourceEvent, Urgent: true}
	urgentLater := store.ProactivePendingWake{ID: "w_urgent_later", Source: SourceEvent, Urgent: true}
	revokedUrgent := store.ProactivePendingWake{ID: "w_revoked_urgent", Source: SourceEvent, Urgent: true}

	allowAll := func(item store.ProactivePendingWake) (bool, error) {
		return item.ID != "w_revoked_track" && item.ID != "w_revoked_urgent", nil
	}

	// Non-urgent due wakes must not flush deferred overnight wakes.
	deliver, snooze, err := planWakeDelivery([]store.ProactivePendingWake{deferredTrack, routine, review}, routine.ID, now, allowAll)
	if err != nil || snooze != 0 || len(deliver) != 2 || deliver[0].ID != routine.ID || deliver[1].ID != review.ID {
		t.Fatalf("routine/review flushed deferred: deliver=%+v snooze=%v err=%v", deliver, snooze, err)
	}

	// Early run of the deferred wake's own job while a Routine is due delivers the Routine and snoozes the deferred wake.
	deliver, snooze, err = planWakeDelivery([]store.ProactivePendingWake{deferredTrack, routine}, deferredTrack.ID, now, allowAll)
	if err != nil || snooze != 6*time.Hour || len(deliver) != 1 || deliver[0].ID != routine.ID {
		t.Fatalf("deferred target with due routine: deliver=%+v snooze=%v err=%v", deliver, snooze, err)
	}

	// A revoked urgent wake must not deliver.
	deliver, snooze, err = planWakeDelivery([]store.ProactivePendingWake{deferredTrack, revokedUrgent}, deferredTrack.ID, now, allowAll)
	if err != nil || snooze != 6*time.Hour || len(deliver) != 0 {
		t.Fatalf("revoked urgent wake delivered: deliver=%+v snooze=%v err=%v", deliver, snooze, err)
	}

	// Authorized urgent wakes must NOT flush deferred non-urgent wakes, and must order ahead of due non-urgent wakes.
	pending := []store.ProactivePendingWake{deferredTrack, revokedTrack, routine, urgent, normalDue, urgentLater}
	deliver, snooze, err = planWakeDelivery(pending, urgent.ID, now, allowAll)
	if err != nil || snooze != 0 || len(deliver) != 4 ||
		deliver[0].ID != urgent.ID || deliver[1].ID != urgentLater.ID ||
		deliver[2].ID != routine.ID || deliver[3].ID != normalDue.ID {
		t.Fatalf("due urgent/normal separation: deliver=%+v snooze=%v err=%v", deliver, snooze, err)
	}

	// Once morning arrives, all authorized wakes are due and delivered together.
	deliver, snooze, err = planWakeDelivery([]store.ProactivePendingWake{deferredTrack, revokedTrack}, deferredTrack.ID, morning, allowAll)
	if err != nil || snooze != 0 || len(deliver) != 1 || deliver[0].ID != deferredTrack.ID {
		t.Fatalf("morning delivery: deliver=%+v snooze=%v err=%v", deliver, snooze, err)
	}
}
