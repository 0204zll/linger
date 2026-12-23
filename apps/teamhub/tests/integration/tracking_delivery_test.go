package integration_test

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func waitForTrackingLock(t *testing.T, env *testEnv, tx pgx.Tx) {
	t.Helper()
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); {
		var waiting bool
		if err := env.pool.QueryRow(t.Context(), "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid)))", tx.Conn().PgConn().PID()).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("transaction never reached the expected lock")
}

func TestTrackingItemsDeliveryLockOrder(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	ctx := t.Context()
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	room := anotherMeRoomID(t, pool, owner.ActorID)
	agent := anotherMeActorID(t, env, acmeTenant, owner.ActorID)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	svc := reminder.NewTrackingService(pool)
	fields := reminder.TrackingFields{Kind: "todo", Content: "Check status", SourceRef: "message:initial", SourceDate: "2026-12-22", SourceTimezone: "UTC"}
	result, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{
		{TrackingFields: fields, IdempotencyKey: "flight"}, {TrackingFields: fields, IdempotencyKey: "train"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	a, b := result.Items[0], result.Items[1]
	if a.ID > b.ID {
		a, b = b, a
	}

	exec(`INSERT INTO proactive_pending_wakes
 (id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source,tracking_item_id,plan_item_ids,created_at)
 VALUES ('wake_b',$1,$2,$3,$4,'Check train','routine',$5,NULL,now()-interval '1 second'),
 ('wake_a',$1,$2,$3,$4,'Plan flight','plan',NULL,ARRAY[$6]::text[],now())`, acmeTenant, room, owner.ActorID, agent, b.ID, a.ID)

	// Hold A as a Memory writer would. The worker cannot hold B while
	// waiting for A, even though B is the first delivery in its queue.
	{
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		if _, err := tx.Exec(ctx, "SELECT id FROM memory_index.tracking_items WHERE id=$1 FOR NO KEY UPDATE", a.ID); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			_, err := reminder.Deliver(ctx, pool, "wake_b", time.Now().Add(reminder.Window+time.Minute), reminder.Window)
			done <- err
		}()
		waitForTrackingLock(t, env, tx)
		if _, err := tx.Exec(ctx, "SELECT id FROM memory_index.tracking_items WHERE id=$1 FOR NO KEY UPDATE NOWAIT", b.ID); err != nil {
			t.Fatalf("worker held B while waiting for A: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	// Pause a scheduled fire between its Routine lock and its FK insert.
	// Memory must wait for the Routine without blocking that insert.
	due := pgtype.Timestamptz{Time: time.Now().UTC().Add(-time.Minute).Truncate(time.Microsecond), Valid: true}
	exec(`INSERT INTO room_reminders
 (id,tenant_id,room_id,created_by_actor_id,name,instruction,mention_actor_id,cadence_kind,timezone,run_at,enabled,next_run_at,tracking_item_id,tracking_purpose)
 VALUES ('firing',$1,$2,$3,'Flight','Check flight',$3,'once','UTC',$4,true,$4,$5,'check again')`, acmeTenant, room, agent, due, a.ID)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if _, err := q.LockDueRoomReminderOccurrence(ctx, store.LockDueRoomReminderOccurrenceParams{ID: "firing", DueAt: due}); err != nil {
		t.Fatal(err)
	}
	closed := make(chan error, 1)
	go func() {
		_, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{{
			TrackingVersion: reminder.TrackingVersion{ID: a.ID, ExpectedRevision: a.Revision}, TrackingFields: a.TrackingFields, Status: "done",
		}}})
		closed <- err
	}()
	waitForTrackingLock(t, env, tx)
	if _, err := q.FinishRoomReminderSchedule(ctx, store.FinishRoomReminderScheduleParams{ID: "firing", ExpectedNextRunAt: due}); err != nil {
		t.Fatal(err)
	}
	if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{TenantID: acmeTenant, RoomID: room, Author: store.Actor{ID: owner.ActorID}, Agent: store.Actor{ID: agent}, Source: reminder.SourceRoutine, Body: "Check flight", TrackingItemID: a.ID}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	if countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE tracking_item_id=$1 AND delivered_at IS NULL", a.ID) != 0 ||
		countRows(t, env, "SELECT count(*) FROM room_reminders WHERE id='firing'") != 0 {
		t.Fatal("the scheduled fire survived closure")
	}
}
