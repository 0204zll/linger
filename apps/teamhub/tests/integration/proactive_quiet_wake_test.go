package integration_test

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestProactiveWindowsAndQuietWakes covers the AnotherMe direct Room review:
// a Room seen first starts after its history, a window opens at twenty new
// ordinary messages and is judged once; queued wakes wait for three quiet
// minutes, then go out in order as hidden messages spoken by the Human, and
// wake-answer exclusions are covered by TestProactiveRecordsOnlyAnotherMesWakeAnswers.
func TestProactiveWindowsAndQuietWakes(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	roomID := anotherMeRoomID(t, pool, "actor_acme_alice")
	var managementID, agentID string
	if err := pool.QueryRow(t.Context(), `SELECT agent_management_id, actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&managementID, &agentID); err != nil {
		t.Fatal(err)
	}
	service := proactive.New(pool, nil, nil)
	ctx := t.Context()

	if _, err := service.NextWindow(ctx, "agent_not_anotherme", roomID); !errors.Is(err, proactive.ErrNotAnotherMeRoom) {
		t.Fatalf("foreign Agent read the window: %v", err)
	}
	postConversation(t, pool, "actor_acme_alice", roomID, "old message")
	if window, err := service.NextWindow(ctx, managementID, roomID); err != nil || window != nil {
		t.Fatalf("first sight must start after history: %+v %v", window, err)
	}
	for i := range proactive.WindowSize - 1 {
		author := "actor_acme_alice"
		if i%2 == 1 {
			author = agentID
		}
		postConversation(t, pool, author, roomID, "message "+strconv.Itoa(i))
	}
	if window, err := service.NextWindow(ctx, managementID, roomID); err != nil || window != nil {
		t.Fatalf("nineteen messages opened a window: %+v %v", window, err)
	}
	postConversation(t, pool, "actor_acme_alice", roomID, "tomorrow remind me to submit the report")
	window, err := service.NextWindow(ctx, managementID, roomID)
	if err != nil || window == nil || len(window.Messages) != proactive.WindowSize ||
		window.Messages[19].Text != "tomorrow remind me to submit the report" || window.Messages[1].Author != "agent" || window.Guideline.Version != proactive.DefaultGuideline().Version {
		t.Fatalf("window=%+v err=%v", window, err)
	}
	if err := service.FinishWindow(ctx, managementID, roomID, window.JudgedCount); err != nil {
		t.Fatal(err)
	}
	if err := service.FinishWindow(ctx, managementID, roomID, window.JudgedCount); !errors.Is(err, proactive.ErrWindowMoved) {
		t.Fatalf("a window was judged twice: %v", err)
	}
	if next, err := service.NextWindow(ctx, managementID, roomID); err != nil || next != nil {
		t.Fatalf("judged window reopened: %+v %v", next, err)
	}

	for _, body := range []string{"[Proactive review] first item", "[Proactive review] second item"} {
		if err := service.QueueWake(ctx, managementID, roomID, body); err != nil {
			t.Fatal(err)
		}
	}
	first := pendingWakeID(t, pool, roomID)
	if wait, err := reminder.Deliver(ctx, pool, first, time.Now(), reminder.Window); err != nil || wait <= 0 || pendingWakeID(t, pool, roomID) != first {
		t.Fatalf("a wake interrupted the conversation: wait=%v err=%v", wait, err)
	}
	later := time.Now().Add(reminder.Window + time.Minute)
	if wait, err := reminder.Deliver(ctx, pool, first, later, reminder.Window); err != nil || wait != 0 {
		t.Fatalf("quiet Room did not deliver: wait=%v err=%v", wait, err)
	}
	// Messages of one delivery share a timestamp; the Room sequence is the order people see.
	rows, err := pool.Query(ctx, `SELECT m.body FROM messages m
		JOIN room_events e ON e.room_id=m.room_id AND e.resource_id=m.id AND e.event_type='message.created'
		WHERE m.room_id=$1 AND m.message_kind='agent_runtime'
		AND m.author_actor_id='actor_acme_alice' AND m.body LIKE '%[Proactive review]%' ORDER BY e.room_seq`, roomID)
	if err != nil {
		t.Fatal(err)
	}
	var delivered []string
	for rows.Next() {
		var body string
		if err := rows.Scan(&body); err != nil {
			t.Fatal(err)
		}
		delivered = append(delivered, body)
	}
	if rows.Err() != nil || len(delivered) != 2 || !strings.Contains(delivered[0], "first item") || !strings.Contains(delivered[1], "second item") {
		t.Fatalf("delivered=%q", delivered)
	}
	if countRows(t, env, `SELECT count(*) FROM messages m
		WHERE m.room_id=$1 AND m.message_kind='agent_runtime' AND $2=ANY(m.mentioned_actor_ids)`, roomID, agentID) < 2 {
		t.Fatal("hidden wakes do not mention AnotherMe")
	}

}

// The first wake has no prior wake answer to exclude. A recent ordinary Agent
// reply must keep the Room busy even when the Human last spoke long ago.
func TestFirstQuietWakeWaitsForOrdinaryAgentReply(t *testing.T) {
	allowParallelIntegrationTest(t)
	_, pool := newConnectedAnotherMeEnv(t, nil)
	ctx := t.Context()
	roomID := anotherMeRoomID(t, pool, "actor_acme_alice")
	var managementID, agentID string
	if err := pool.QueryRow(ctx, `SELECT agent_management_id, actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&managementID, &agentID); err != nil {
		t.Fatal(err)
	}
	postConversation(t, pool, "actor_acme_alice", roomID, "please investigate")
	postConversation(t, pool, agentID, roomID, "investigation finished")
	now := time.Now().UTC().Truncate(time.Microsecond)
	if _, err := pool.Exec(ctx, `UPDATE messages SET created_at=$2 WHERE room_id=$1`, roomID, now.Add(-10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE messages SET created_at=$2 WHERE room_id=$1 AND author_actor_id=$3`, roomID, now.Add(-time.Minute), agentID); err != nil {
		t.Fatal(err)
	}
	if err := proactive.New(pool, nil, nil).QueueWake(ctx, managementID, roomID, "[Proactive review] first reminder"); err != nil {
		t.Fatal(err)
	}
	id := pendingWakeID(t, pool, roomID)
	if wait, err := reminder.Deliver(ctx, pool, id, now, reminder.Window); err != nil || wait != 2*time.Minute {
		t.Fatalf("ordinary Agent reply must hold first wake for two more minutes: wait=%v err=%v", wait, err)
	}
	if pendingWakeID(t, pool, roomID) != id {
		t.Fatal("first wake was delivered before the Room became quiet")
	}
	if wait, err := reminder.Deliver(ctx, pool, id, now.Add(2*time.Minute), reminder.Window); err != nil || wait != 0 {
		t.Fatalf("quiet Room did not release its first wake: wait=%v err=%v", wait, err)
	}
}

// A mail and a calendar change about the same meeting arrive as separate
// events from separate polls. Their wakes wait before delivery, so the first
// delivery sends both and AnotherMe reads them in one Run.
func TestEventWakesQueuedTogetherShareOneRun(t *testing.T) {
	allowParallelIntegrationTest(t)
	judge := func(context.Context, proactive.EventJudgeRequest) (string, error) {
		return "[Proactive event: decide yourself]", nil
	}
	f := newListenerGrantFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unexpected", http.StatusInternalServerError)
	}, judge)
	ctx := t.Context()
	service := proactive.New(f.pool, judge, nil)
	started := time.Now()
	for _, event := range []proactive.Event{
		{Source: reminder.ListenerGCal, ExternalID: "evt_1on1", Kind: "event_updated", Summary: "1:1 with Sam (Priya covering)"},
		{Source: reminder.ListenerGmail, ExternalID: "mail_sam", Kind: "new_mail", Summary: "Sam is out today; Priya runs the 1:1 and has the agenda"},
	} {
		event.TenantID, event.OwnerActorID, event.Urgent, event.Grant = acmeTenant, "actor_acme_alice", true, &f.grant
		if out, err := service.HandleEvent(ctx, event); err != nil || out.Skipped != "" {
			t.Fatalf("event %s: %+v %v", event.ExternalID, out, err)
		}
	}
	if early := countRows(t, f.env, `SELECT count(*) FROM river_job job
		JOIN proactive_pending_wakes wake ON wake.id=job.args->>'wake_id'
		WHERE job.kind='proactive.quiet_wake' AND wake.room_id=$1
		AND (job.state<>'scheduled' OR job.scheduled_at<$2)`, f.room, started.Add(reminder.EventSettle)); early != 0 {
		t.Fatalf("%d event wakes may be delivered before the settle time", early)
	}
	if _, err := reminder.Deliver(ctx, f.pool, pendingWakeID(t, f.pool, f.room), time.Now().Add(48*time.Hour), reminder.Window); err != nil {
		t.Fatal(err)
	}
	var inputs, runs int
	if err := f.pool.QueryRow(ctx, `SELECT count(*), count(DISTINCT relation.run_id)
		FROM proactive_pending_wakes wake
		JOIN agent_runtime_inputs input ON input.source_message_id=wake.message_id
		JOIN agent_local_run_inputs relation ON relation.context_key=input.context_key AND relation.input_id=input.input_id
		WHERE wake.room_id=$1 AND wake.source='event' AND wake.delivered_at IS NOT NULL`, f.room).Scan(&inputs, &runs); err != nil {
		t.Fatal(err)
	}
	if inputs != 2 || runs != 1 {
		t.Fatalf("event wakes reached AnotherMe as %d inputs in %d Runs", inputs, runs)
	}
}

func pendingWakeID(t *testing.T, pool *pgxpool.Pool, roomID string) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(t.Context(), `SELECT id FROM proactive_pending_wakes
		WHERE room_id=$1 AND delivered_at IS NULL ORDER BY created_at, id LIMIT 1`, roomID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func postConversation(t *testing.T, pool *pgxpool.Pool, actorID, roomID, body string) {
	t.Helper()
	queries := store.New(pool)
	author, err := queries.GetActor(t.Context(), store.GetActorParams{ID: actorID, TenantID: acmeTenant})
	if err != nil {
		t.Fatal(err)
	}
	content, err := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: body}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := messagecreation.Create(t.Context(), queries, messagecreation.Draft{
		TenantID: acmeTenant, RoomID: roomID, Author: author, Content: content,
	}); err != nil {
		t.Fatal(err)
	}
}

// TestQuietHoursOvernightWakeDeferralAndUrgentSeparation proves against real
// Postgres that overnight non-urgent wakes persist deliver_at until 08:00, skip
// live-voice notifications, stay deferred even when urgent or routine wakes
// fire earlier, and order urgent due wakes ahead of non-urgent ones.
func TestQuietHoursOvernightWakeDeferralAndUrgentSeparation(t *testing.T) {
	allowParallelIntegrationTest(t)
	judge := func(context.Context, proactive.EventJudgeRequest) (string, error) {
		return "[Proactive event: decide yourself]", nil
	}
	f := newListenerGrantFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unexpected", http.StatusInternalServerError)
	}, judge)
	ctx := t.Context()

	nowLocal := time.Now().In(time.Local)
	tomorrow := time.Date(nowLocal.Year(), nowLocal.Month(), nowLocal.Day()+1, 0, 0, 0, 0, time.Local)
	night := time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 23, 0, 0, 0, time.Local)
	morning := time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day()+1, 8, 0, 0, 0, time.Local)
	earlyMeeting := time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day()+1, 7, 30, 0, 0, time.Local)

	listenConn, err := f.pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer listenConn.Release()
	if _, err := listenConn.Exec(ctx, "LISTEN "+pgx.Identifier{realtime.ChannelName}.Sanitize()); err != nil {
		t.Fatal(err)
	}

	service := proactive.New(f.pool, judge, nil).WithClock(func() time.Time { return night })
	out, err := service.HandleEvent(ctx, proactive.Event{
		Source: reminder.ListenerGmail, ExternalID: "mail_nonurgent", Kind: "new_mail",
		Summary: "Weekly newsletter", TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", Grant: &f.grant,
	})
	if err != nil || out.Skipped != "gated_to_tracking" {
		t.Fatalf("non-urgent night event: %+v %v", out, err)
	}
	deferredID := pendingWakeID(t, f.pool, f.room)

	var deferredUrgent bool
	var deferredDeliverAt, deferredDeliveredAt pgtype.Timestamptz
	var deferredBody string
	if err := f.pool.QueryRow(ctx, `SELECT urgent, deliver_at, delivered_at, body FROM proactive_pending_wakes WHERE id=$1`, deferredID).
		Scan(&deferredUrgent, &deferredDeliverAt, &deferredDeliveredAt, &deferredBody); err != nil {
		t.Fatal(err)
	}
	if deferredUrgent || !deferredDeliverAt.Valid || !deferredDeliverAt.Time.Equal(morning) || deferredDeliveredAt.Valid || strings.Contains(deferredBody, "Priority: urgent") {
		t.Fatalf("deferred row unexpected: urgent=%t deliverAt=%+v deliveredAt=%+v body=%q", deferredUrgent, deferredDeliverAt, deferredDeliveredAt, deferredBody)
	}
	if unscheduled := countRows(t, f.env, `SELECT count(*) FROM river_job
		WHERE kind='proactive.quiet_wake' AND args->>'wake_id'=$1 AND state='scheduled' AND scheduled_at>=$2`, deferredID, morning); unscheduled != 1 {
		t.Fatalf("deferred job not scheduled for morning=%s", morning)
	}

	waitShort, cancelShort := context.WithTimeout(ctx, 100*time.Millisecond)
	note, noteErr := listenConn.Conn().WaitForNotification(waitShort)
	cancelShort()
	if noteErr == nil && strings.Contains(note.Payload, "voice.tasks.changed") && strings.Contains(note.Payload, f.room) {
		t.Fatalf("deferred wake emitted live voice alert: %s", note.Payload)
	} else if noteErr != nil && !errors.Is(noteErr, context.DeadlineExceeded) {
		t.Fatal(noteErr)
	}

	out, err = service.HandleEvent(ctx, proactive.Event{
		Source: reminder.ListenerGCal, ExternalID: "cal_early_cancel", Kind: "calendar_cancelled",
		Summary: "07:30 client review", OccursAt: &earlyMeeting,
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", Grant: &f.grant,
	})
	if err != nil || out.Skipped != "" {
		t.Fatalf("urgent night cancellation: %+v %v", out, err)
	}

	waitAlert, cancelAlert := context.WithTimeout(ctx, 2*time.Second)
	defer cancelAlert()
	gotVoiceAlert := false
	for !gotVoiceAlert {
		note, err := listenConn.Conn().WaitForNotification(waitAlert)
		if err != nil {
			t.Fatalf("urgent wake did not emit voice.tasks.changed: %v", err)
		}
		if strings.Contains(note.Payload, "voice.tasks.changed") && strings.Contains(note.Payload, f.room) {
			gotVoiceAlert = true
		}
	}

	var urgentID, urgentBody string
	var urgentFlag bool
	var urgentDeliverAt pgtype.Timestamptz
	if err := f.pool.QueryRow(ctx, `SELECT id, urgent, deliver_at, body FROM proactive_pending_wakes
		WHERE room_id=$1 AND id<>$2 AND delivered_at IS NULL`, f.room, deferredID).
		Scan(&urgentID, &urgentFlag, &urgentDeliverAt, &urgentBody); err != nil {
		t.Fatal(err)
	}
	if !urgentFlag || urgentDeliverAt.Valid || !strings.Contains(urgentBody, "Priority: urgent\n") {
		t.Fatalf("urgent row unexpected: flag=%t deliverAt=%+v body=%q", urgentFlag, urgentDeliverAt, urgentBody)
	}

	// Delivering while deferredID is target delivers the due urgent wake, returns positive snooze,
	// and never flushes deferredID early.
	deliveryNow := time.Now().Add(reminder.Window + time.Minute)
	if wait, err := reminder.Deliver(ctx, f.pool, deferredID, deliveryNow, reminder.Window); err != nil || wait <= 0 {
		t.Fatalf("deferred target with due urgent wake: wait=%v err=%v", wait, err)
	}
	var urgentDelivered, deferredStillPending pgtype.Timestamptz
	if err := f.pool.QueryRow(ctx, `SELECT
		(SELECT delivered_at FROM proactive_pending_wakes WHERE id=$1),
		(SELECT delivered_at FROM proactive_pending_wakes WHERE id=$2)`, urgentID, deferredID).
		Scan(&urgentDelivered, &deferredStillPending); err != nil {
		t.Fatal(err)
	}
	if !urgentDelivered.Valid || deferredStillPending.Valid {
		t.Fatalf("urgent=%+v deferred=%+v (urgent wake must deliver without flushing deferred wake)", urgentDelivered, deferredStillPending)
	}

	// Queue an older due routine and a newer due urgent wake; urgent must deliver first in Room sequence.
	queries := store.New(f.pool)
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: "actor_acme_alice", TenantID: acmeTenant})
	if err != nil {
		t.Fatal(err)
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: f.agent, TenantID: acmeTenant})
	if err != nil {
		t.Fatal(err)
	}
	enqueueInTx := func(w reminder.Wake) {
		t.Helper()
		tx, err := f.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := reminder.EnqueueTx(ctx, tx, w); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	enqueueInTx(reminder.Wake{
		Source: reminder.SourceRoutine, TenantID: acmeTenant, RoomID: f.room,
		Author: author, Agent: agent, Body: "[Proactive routine] batch test routine",
	})
	enqueueInTx(reminder.Wake{
		Source: reminder.SourceEvent, TenantID: acmeTenant, RoomID: f.room,
		Author: author, Agent: agent, Body: "[Proactive event: decide yourself]\n<event>\nPriority: urgent\nlater urgent event\n</event>",
		Grant: &f.grant, Urgent: true,
	})
	var routineID string
	if err := f.pool.QueryRow(ctx, `SELECT id FROM proactive_pending_wakes WHERE room_id=$1 AND source='routine' AND delivered_at IS NULL`, f.room).Scan(&routineID); err != nil {
		t.Fatal(err)
	}
	if wait, err := reminder.Deliver(ctx, f.pool, routineID, deliveryNow, reminder.Window); err != nil || wait != 0 {
		t.Fatalf("routine/urgent batch delivery: wait=%v err=%v", wait, err)
	}
	if err := f.pool.QueryRow(ctx, `SELECT delivered_at FROM proactive_pending_wakes WHERE id=$1`, deferredID).Scan(&deferredStillPending); err != nil {
		t.Fatal(err)
	}
	if deferredStillPending.Valid {
		t.Fatalf("deferred wake was flushed before morning: %+v", deferredStillPending)
	}

	rows, err := f.pool.Query(ctx, `SELECT m.body FROM messages m
		JOIN room_events e ON e.room_id=m.room_id AND e.resource_id=m.id AND e.event_type='message.created'
		WHERE m.room_id=$1 AND (m.body LIKE '%batch test routine%' OR m.body LIKE '%later urgent event%')
		ORDER BY e.room_seq`, f.room)
	if err != nil {
		t.Fatal(err)
	}
	var orderedBodies []string
	for rows.Next() {
		var body string
		if err := rows.Scan(&body); err != nil {
			t.Fatal(err)
		}
		orderedBodies = append(orderedBodies, body)
	}
	if rows.Err() != nil || len(orderedBodies) != 2 ||
		!strings.Contains(orderedBodies[0], "later urgent event") ||
		!strings.Contains(orderedBodies[1], "batch test routine") {
		t.Fatalf("due urgent wake must deliver ahead of older routine wake: %q", orderedBodies)
	}

	if wait, err := reminder.Deliver(ctx, f.pool, deferredID, morning.Add(time.Second), reminder.Window); err != nil || wait != 0 {
		t.Fatalf("morning delivery failed: wait=%v err=%v", wait, err)
	}
	var finalDelivered pgtype.Timestamptz
	if err := f.pool.QueryRow(ctx, `SELECT delivered_at FROM proactive_pending_wakes WHERE id=$1`, deferredID).Scan(&finalDelivered); err != nil {
		t.Fatal(err)
	}
	if !finalDelivered.Valid {
		t.Fatal("deferred wake was not marked delivered at morning")
	}
}
