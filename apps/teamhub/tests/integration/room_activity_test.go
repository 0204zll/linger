package integration_test

import (
	"bufio"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

func TestTenantRoomActivityAuthorizationAndLifecycle(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://unused-agent.invalid")
	seedRegisteredAgentComputers(t, env.pool)
	runtime := agentruntimestate.New(env.pool)
	createRun := func(client *http.Client, label, agentID, actorID string) (string, string) {
		t.Helper()
		roomID := createPrivateRoom(t, env, client, label, label)
		if code, body := putRoomMember(t, env, client, roomID, actorID, "member"); code != 200 {
			t.Fatalf("member %d %s", code, body)
		}
		ensured, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: agentID, RoomID: roomID}, TargetResidency: "active"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id) VALUES($1,$2,'queued',$3)`, label, ensured.Context.ContextKey, roomID); err != nil {
			t.Fatal(err)
		}
		return roomID, ensured.Context.ContextKey
	}
	roomID, contextKey := createRun(alice, "activity-visible", acmeOfficialAgentManagementID, "actor_acme_official")
	request := func(client *http.Client, tenantID string, expectedCode int) (running []string, failed []string) {
		t.Helper()
		response, err := client.Get(env.server.URL + "/v0/tenants/" + tenantID + "/room-activity")
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != expectedCode {
			t.Fatalf("activity status = %d, want %d", response.StatusCode, expectedCode)
		}
		if expectedCode != 200 {
			return nil, nil
		}
		var result struct {
			FailedRoomIDs  []string `json:"failed_room_ids"`
			RunningRoomIDs []string `json:"running_room_ids"`
		}
		if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
			t.Fatal(err)
		}
		if result.RunningRoomIDs == nil {
			t.Fatal("running_room_ids must be an array")
		}
		if result.FailedRoomIDs == nil {
			t.Fatal("failed_room_ids must be an array")
		}
		return result.RunningRoomIDs, result.FailedRoomIDs
	}
	assertRooms := func(want ...string) {
		t.Helper()
		got, _ := request(alice, "tenant_acme", 200)
		if !slices.Equal(got, want) {
			t.Fatalf("running rooms = %v, want %v", got, want)
		}
	}
	assertFailed := func(want ...string) {
		t.Helper()
		_, got := request(alice, "tenant_acme", 200)
		if !slices.Equal(got, want) {
			t.Fatalf("failed rooms = %v, want %v", got, want)
		}
	}
	request(http.DefaultClient, "tenant_acme", 401)
	request(alice, "tenant-does-not-exist", 404)
	assertRooms(roomID) // Queued visible Runs light the Room 1:1 with the Dock; hidden Rooms do not leak.
	assertFailed()
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='running',started_at=clock_timestamp() WHERE run_id IN ('activity-visible','activity-hidden')`); err != nil {
		t.Fatal(err)
	}
	assertRooms(roomID) // Running work lights the Room; another member's private Room must not leak.
	assertRooms(roomID) // A fresh read reconstructs the same persisted snapshot.
	// Multiple Agents in one Room still produce one ID; one finishing must not clear the other.
	insertRuntimeRegistrationFixture(t, env.pool, "activity-second-agent", "active")
	if code, body := putRoomMember(t, env, alice, roomID, "actor-activity-second-agent", "member"); code != 200 {
		t.Fatalf("second Agent %d %s", code, body)
	}
	second, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: "activity-second-agent", RoomID: roomID}, TargetResidency: "active"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,started_at) VALUES('activity-second',$1,'running',$2,clock_timestamp())`, second.Context.ContextKey, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=clock_timestamp() WHERE run_id='activity-second'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=clock_timestamp() WHERE run_id='activity-visible'`); err != nil {
		t.Fatal(err)
	}
	assertRooms()
	assertFailed()
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='failed',terminal='{"type":"failed"}',finished_at=clock_timestamp() WHERE run_id='activity-second'`); err != nil {
		t.Fatal(err)
	}
	assertRooms()
	assertFailed(roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='canceled',terminal='{"type":"canceled"}',finished_at=clock_timestamp() WHERE run_id='activity-second'`); err != nil {
		t.Fatal(err)
	}
	assertRooms()
	assertFailed()
	// Soft-leaving a Room hides its failed indicator until rejoin, and a deleted
	// Thread's failed Run does not leak onto its parent Room.
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='failed',terminal='{"type":"failed"}',finished_at=clock_timestamp() WHERE run_id='activity-second'`); err != nil {
		t.Fatal(err)
	}
	assertFailed(roomID)
	if code, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "left"}, "activity-leave-failed"); code != http.StatusOK {
		t.Fatalf("leave Room %d %s", code, body)
	}
	assertFailed()
	if code, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "joined"}, "activity-rejoin-failed"); code != http.StatusOK {
		t.Fatalf("rejoin Room %d %s", code, body)
	}
	assertFailed(roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='canceled',terminal='{"type":"canceled"}',finished_at=clock_timestamp() WHERE run_id='activity-second'`); err != nil {
		t.Fatal(err)
	}
	assertFailed()
	const failedThreadID = "room_activity_failed_thread"
	insertRuntimeStatusMessageFixture(t, env.pool, roomID, "message_activity_failed_thread_root", "failed thread root")
	createThreadRoomFixture(t, env.pool, roomID, failedThreadID, "message_activity_failed_thread_root")
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,terminal,started_at,finished_at) VALUES('activity-thread-failed',$1,'failed',$2,'{"type":"failed"}',clock_timestamp(),clock_timestamp())`, contextKey, failedThreadID); err != nil {
		t.Fatal(err)
	}
	assertFailed(roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deletion_started_at=clock_timestamp(),deletion_started_by_actor_id='actor_acme_alice' WHERE id=$1`, failedThreadID); err != nil {
		t.Fatal(err)
	}
	assertFailed()
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='canceled',terminal='{"type":"canceled"}' WHERE run_id='activity-thread-failed'`); err != nil {
		t.Fatal(err)
	}
	// A new run can become active after a terminal one without reviving history.
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,started_at) VALUES('activity-next',$1,'running',$2,clock_timestamp())`, contextKey, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(roomID)
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'`, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms()
	direct := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
	if direct.err != nil || (direct.status != 200 && direct.status != 201) {
		t.Fatalf("Direct Room %d %s %v", direct.status, direct.body, direct.err)
	}
	directContext, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: direct.roomID}, TargetResidency: "active"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,started_at) VALUES('activity-direct',$1,'running',$2,clock_timestamp())`, directContext.Context.ContextKey, direct.roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(direct.roomID)
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_official'`, direct.roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms()
	deletedRoom, _ := createRun(alice, "activity-deleted", acmeOfficialAgentManagementID, "actor_acme_official")
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='running',started_at=clock_timestamp() WHERE run_id='activity-deleted'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(deletedRoom)
	if code, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+deletedRoom, nil, "activity-delete-group"); code != http.StatusNoContent {
		t.Fatalf("delete Room %d %s", code, body)
	}
	assertRooms()

	// Queued Runs waiting on an offline Local Computer must not spin the sidebar indefinitely;
	// bringing that Computer online lights the Room 1:1 with the Dock.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computers(
			computer_id,display_name,status,owner_tenant_id,owner_actor_id,runtime_inventory,workspace_grants,runtime_diagnostics
		) VALUES(
			'computer-activity-offline','Offline Mac','offline','tenant_acme','actor_acme_alice','["codex"]','[]','[]'
		)`); err != nil {
		t.Fatal(err)
	}
	insertRuntimeRegistrationFixture(t, env.pool, "activity-offline-agent", "active")
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET computer_id='computer-activity-offline' WHERE actor_id='actor-activity-offline-agent'`); err != nil {
		t.Fatal(err)
	}
	offlineRoom, _ := createRun(alice, "activity-offline-queued", "activity-offline-agent", "actor-activity-offline-agent")
	assertRooms()
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='online',last_seen_at=clock_timestamp() WHERE computer_id='computer-activity-offline'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(offlineRoom)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=clock_timestamp() WHERE run_id='activity-offline-queued'`); err != nil {
		t.Fatal(err)
	}
	assertRooms()
}

func TestTenantRoomActivityIncludesBackgroundTasks(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	seedRegisteredAgentComputers(t, env.pool)

	readActivity := func(client *http.Client, tenantID string) (running []string, failed []string) {
		t.Helper()
		code, _, body := env.request(client, http.MethodGet, "/v0/tenants/"+tenantID+"/room-activity", nil, "")
		if code != http.StatusOK {
			t.Fatalf("room-activity status=%d body=%s", code, body)
		}
		var result struct {
			FailedRoomIDs  []string `json:"failed_room_ids"`
			RunningRoomIDs []string `json:"running_room_ids"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		return result.RunningRoomIDs, result.FailedRoomIDs
	}
	assertRooms := func(client *http.Client, want ...string) {
		t.Helper()
		got, _ := readActivity(client, acmeTenant)
		if !slices.Equal(got, want) {
			t.Fatalf("running rooms = %v, want %v", got, want)
		}
	}
	assertFailed := func(client *http.Client, want ...string) {
		t.Helper()
		_, got := readActivity(client, acmeTenant)
		if !slices.Equal(got, want) {
			t.Fatalf("failed rooms = %v, want %v", got, want)
		}
	}
	taskWorkRoomID := func(taskID string) string {
		t.Helper()
		var workRoomID string
		if err := env.pool.QueryRow(t.Context(), `SELECT room_id FROM work_item_room_links WHERE work_item_id=$1 AND link_type='work'`, taskID).Scan(&workRoomID); err != nil {
			t.Fatalf("work Room for %s: %v", taskID, err)
		}
		return workRoomID
	}
	roomSeq := func(targetRoomID string) int64 {
		t.Helper()
		var seq int64
		if err := env.pool.QueryRow(t.Context(), `SELECT next_room_seq FROM rooms WHERE id=$1`, targetRoomID).Scan(&seq); err != nil {
			t.Fatalf("next_room_seq for %s: %v", targetRoomID, err)
		}
		return seq
	}

	// Open two SSE streams: one viewing an unrelated Room (receives resource
	// hints) and one following the origin Room by cursor (receives Room Events
	// for origin changes and work-Room hints for execution transitions).
	otherRoomID := createPrivateRoom(t, env, alice, "Other Room", "activity-bg-other-room")
	otherSeq := currentEventWatermark(t, env, alice, "/v0/rooms/"+otherRoomID+"/events", "latest_room_seq")
	otherStream := openSSE(t, alice, env.server.URL+"/v0/events?room="+otherRoomID+":"+strconv.FormatInt(otherSeq, 10), 30*time.Second)
	defer otherStream.Body.Close()
	otherReader := bufio.NewReader(otherStream.Body)
	if resync := nextSSEEvent(t, otherReader, "stream.resync"); resync.Data != `{"reason":"connected"}` {
		t.Fatalf("other resync=%+v", resync)
	}
	originSeq := currentEventWatermark(t, env, alice, "/v0/rooms/"+roomID+"/events", "latest_room_seq")
	originStream := openSSE(t, alice, env.server.URL+"/v0/events?room="+roomID+":"+strconv.FormatInt(originSeq, 10), 30*time.Second)
	defer originStream.Body.Close()
	originReader := bufio.NewReader(originStream.Body)
	if resync := nextSSEEvent(t, originReader, "stream.resync"); resync.Data != `{"reason":"connected"}` {
		t.Fatalf("origin resync=%+v", resync)
	}
	waitHintAfter := func(r *bufio.Reader, resource, id string, afterSeq int64) {
		t.Helper()
		for {
			record := readSSERecord(t, r)
			if record.Event != "resource.invalidated" {
				continue
			}
			var hint eventsStreamHint
			decode(t, []byte(record.Data), &hint)
			if hint.TenantID == acmeTenant && hint.Resource == resource && hint.ID == id && hint.RoomSeq > afterSeq {
				return
			}
		}
	}
	waitRoomWorkItemEvent := func(r *bufio.Reader, targetRoomID, taskID string) {
		t.Helper()
		for {
			record := readSSERecord(t, r)
			if record.Event != "room.event" {
				continue
			}
			var event struct {
				EventType string `json:"event_type"`
				RoomID    string `json:"room_id"`
				Payload   struct {
					WorkItemID string `json:"work_item_id"`
				} `json:"payload"`
			}
			decode(t, []byte(record.Data), &event)
			if event.RoomID == targetRoomID && event.EventType == "work_item.changed" && event.Payload.WorkItemID == taskID {
				return
			}
		}
	}

	// Seed a failed Meta Run in roomID so we also verify a running background
	// Task suppresses failed_room_ids until the Task stops.
	runtime := agentruntimestate.New(env.pool)
	metaContext, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,terminal,started_at,finished_at)
		VALUES('activity-bg-prior-failed',$1,'failed',$2,'{"type":"failed"}',clock_timestamp(),clock_timestamp())`,
		metaContext.Context.ContextKey, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	assertFailed(alice, roomID)

	settleMetaRuns := func() {
		t.Helper()
		if _, err := env.pool.Exec(t.Context(), `
			UPDATE agent_local_runs
			SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=clock_timestamp()
			WHERE context_key=$1 AND status IN ('queued','running')`, metaContext.Context.ContextKey); err != nil {
			t.Fatal(err)
		}
	}
	finishPendingCleanup := func(taskID string) {
		t.Helper()
		if _, err := env.pool.Exec(t.Context(), `
			UPDATE task_effects
			SET status='succeeded', dispatch_started_at=clock_timestamp(), completed_at=clock_timestamp(),
				observation='{}'::jsonb, observation_hash=decode(repeat('00',32),'hex')
			WHERE task_id=$1 AND operation='cleanup_runtime' AND status='pending'`, taskID); err != nil {
			t.Fatal(err)
		}
	}

	// Delegating a background Task lights its origin Room immediately (even
	// before an AlterEgo Local Run exists) and notifies both browsers viewing
	// other Rooms and browsers following the origin Room by cursor.
	bob := seedPeerHuman(t, env)
	originBefore := roomSeq(roomID)
	first := createDelegatedTask(t, env, issued, "activity-bg-first", "Research competitors", "Compare pricing.", roomID)
	firstWorkRoomID := taskWorkRoomID(first.TaskID)
	waitHintAfter(otherReader, "room", roomID, originBefore)
	waitRoomWorkItemEvent(originReader, roomID, first.TaskID)
	assertRooms(alice, roomID)
	assertFailed(alice)
	assertRooms(bob)

	// Pausing for approval emits a work-Room invalidation without any Meta
	// callback, clears running_room_ids (restoring failed_room_ids), and
	// approving wakes the Task and lights the Room again.
	firstWorkBefore := roomSeq(firstWorkRoomID)
	worker := claimDelegatedTask(t, env, first.TaskID, "worker-activity-bg-wait")
	effectID := worker.startTurn("run-activity-bg-wait")
	contextKey := insertAlterEgoLocalRun(t, env, first.TaskID, "run-activity-bg-wait", "Waiting for approval.")
	insertPendingRuntimePermission(t, env, roomID, contextKey, "decision_activity_bg_wait")
	worker.endTurn(effectID, "run-activity-bg-wait", "succeeded", "")
	worker.advance()
	assertDelegatedTaskState(t, env, first.TaskID, "waiting_for_approval", "pending_approval")
	waitHintAfter(otherReader, "room", firstWorkRoomID, firstWorkBefore)
	waitHintAfter(originReader, "room", firstWorkRoomID, firstWorkBefore)
	assertRooms(alice)
	assertFailed(alice, roomID)

	if _, err := env.pool.Exec(t.Context(), `UPDATE decisions SET status='approved',decided_at=clock_timestamp(),decided_by_actor_id='actor_acme_alice',answer='{"decision":"approve"}' WHERE id='decision_activity_bg_wait'`); err != nil {
		t.Fatal(err)
	}
	firstWorkBefore = roomSeq(firstWorkRoomID)
	delegation := taskdelegation.New(env.pool, agentauth.New(env.pool))
	if _, err := delegation.SendSystemInput(t.Context(), acmeOfficialAgentManagementID, first.TaskID, "Approved."); err != nil {
		t.Fatal(err)
	}
	waitHintAfter(otherReader, "room", firstWorkRoomID, firstWorkBefore)
	assertRooms(alice, roomID)

	// Simultaneous active Meta Run and background Task deduplicate to one ID,
	// and ending the Meta Run keeps the Room lit while the Task still runs.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,started_at)
		VALUES('activity-bg-concurrent-meta',$1,'running',$2,clock_timestamp())`,
		metaContext.Context.ContextKey, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, roomID)
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_local_runs SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=clock_timestamp()
		WHERE run_id='activity-bg-concurrent-meta'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, roomID)

	// A second concurrent background Task in the same Room deduplicates to one
	// Room ID; canceling one keeps the Room lit while the other Task still runs.
	second := createDelegatedTask(t, env, issued, "activity-bg-second", "Draft summary", "Summarize findings.", roomID)
	secondWorkRoomID := taskWorkRoomID(second.TaskID)
	assertRooms(alice, roomID)
	secondWorkBefore := roomSeq(secondWorkRoomID)
	code, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/background-tasks/"+second.TaskID+"/cancel", nil, "")
	if code != http.StatusOK {
		t.Fatalf("cancel second task=%d %s", code, body)
	}
	waitHintAfter(otherReader, "room", secondWorkRoomID, secondWorkBefore)
	settleMetaRuns()
	assertRooms(alice, roomID)

	// Finishing (idle) emits a work-Room invalidation and queues the Meta
	// callback Run; once that Meta Run settles, running_room_ids clears.
	// Resuming from idle lights the Room and emits both SSE signals again.
	firstWorkBefore = roomSeq(firstWorkRoomID)
	worker2 := claimDelegatedTask(t, env, first.TaskID, "worker-activity-bg-idle")
	effectID2 := worker2.startTurn("run-activity-bg-idle")
	insertAlterEgoLocalRun(t, env, first.TaskID, "run-activity-bg-idle", "Done.")
	worker2.endTurn(effectID2, "run-activity-bg-idle", "succeeded", "")
	worker2.advance()
	assertDelegatedTaskState(t, env, first.TaskID, "idle", "run_succeeded")
	waitHintAfter(otherReader, "room", firstWorkRoomID, firstWorkBefore)
	assertRooms(alice, roomID)
	settleMetaRuns()
	assertRooms(alice)

	originBefore = roomSeq(roomID)
	sendDelegatedTask(t, env, issued, roomID, "activity-bg-resume-idle", first.TaskID, "Check one more competitor.", false)
	waitHintAfter(otherReader, "room", roomID, originBefore)
	waitRoomWorkItemEvent(originReader, roomID, first.TaskID)
	assertRooms(alice, roomID)
	firstWorkBefore = roomSeq(firstWorkRoomID)
	if code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/background-tasks/"+first.TaskID+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("cancel resumed idle task=%d %s", code, body)
	}
	waitHintAfter(otherReader, "room", firstWorkRoomID, firstWorkBefore)
	finishPendingCleanup(first.TaskID)
	settleMetaRuns()
	assertRooms(alice)

	// Failing a Task clears once its Meta callback settles, and resuming from
	// failed lights the Room again.
	failing := createDelegatedTask(t, env, issued, "activity-bg-fail", "Broken step", "Run broken step.", roomID)
	failingWorkRoomID := taskWorkRoomID(failing.TaskID)
	assertRooms(alice, roomID)
	failingWorkBefore := roomSeq(failingWorkRoomID)
	failWorker := claimDelegatedTask(t, env, failing.TaskID, "worker-activity-bg-fail")
	failEffectID := failWorker.startTurn("run-activity-bg-fail")
	failWorker.endTurn(failEffectID, "run-activity-bg-fail", "failed", "upstream failure")
	failWorker.advance()
	assertDelegatedTaskState(t, env, failing.TaskID, "failed", "agent_run_failed")
	waitHintAfter(otherReader, "room", failingWorkRoomID, failingWorkBefore)
	settleMetaRuns()
	assertRooms(alice)

	originBefore = roomSeq(roomID)
	sendDelegatedTask(t, env, issued, roomID, "activity-bg-resume-failed", failing.TaskID, "Retry with fallback.", false)
	waitHintAfter(otherReader, "room", roomID, originBefore)
	assertRooms(alice, roomID)
	failingWorkBefore = roomSeq(failingWorkRoomID)
	if code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/background-tasks/"+failing.TaskID+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("cancel resumed failed task=%d %s", code, body)
	}
	waitHintAfter(otherReader, "room", failingWorkRoomID, failingWorkBefore)
	settleMetaRuns()
	assertRooms(alice)

	// Quiet proactive Tasks and archived Tasks never spin the sidebar.
	quietTask := createDelegatedTask(t, env, issued, "activity-bg-quiet", "Quiet check", "Quiet proactive task.", roomID)
	assertRooms(alice, roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET quiet=true WHERE id=$1`, quietTask.TaskID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET quiet=false, archived_at=clock_timestamp() WHERE id=$1`, quietTask.TaskID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)

	// A hidden Voice Live Task started from a shared call Room lights only its
	// private home Room (never the shared call Room or non-members). Canceling
	// it through the Room endpoint queues no Meta callback, pushes a work-Room
	// invalidation, and clears running_room_ids immediately; resuming it from
	// the home Room's Meta lights home_room_id again even though canceled_at
	// remains recorded on voice_live_tasks.
	if code, body := putRoomMember(t, env, alice, otherRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add agent to otherRoom %d %s", code, body)
	}
	callRoomID := createPrivateRoom(t, env, alice, "Shared Call", "activity-bg-shared-call")
	if code, body := putRoomMember(t, env, alice, callRoomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add bob to callRoom %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, callRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add agent to callRoom %d %s", code, body)
	}
	liveTask := createDelegatedTask(t, env, issued, "activity-bg-live", "Book dinner", "Book dinner.", otherRoomID)
	liveWorkRoomID := taskWorkRoomID(liveTask.TaskID)
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM work_item_room_links WHERE work_item_id=$1 AND link_type='origin'`, liveTask.TaskID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_live_tasks(work_item_id,room_id,owner_actor_id,home_room_id,ordinal,goal,surface)
		VALUES($1,$2,'actor_acme_alice',$3,1,'Book dinner','web')`, liveTask.TaskID, callRoomID, otherRoomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, otherRoomID)
	assertRooms(bob)
	liveWorkBefore := roomSeq(liveWorkRoomID)
	if code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+otherRoomID+"/background-tasks/"+liveTask.TaskID+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("cancel live task=%d %s", code, body)
	}
	waitHintAfter(otherReader, "room", liveWorkRoomID, liveWorkBefore)
	// No Meta callback is enqueued for Voice Live cancel: running_room_ids clears directly.
	assertRooms(alice)
	if got := countRows(t, env, `SELECT count(*) FROM voice_live_tasks WHERE work_item_id=$1 AND canceled_at IS NOT NULL`, liveTask.TaskID); got != 1 {
		t.Fatal("live task cancel did not stamp voice_live_tasks.canceled_at")
	}
	liveWorkBefore = roomSeq(liveWorkRoomID)
	sendDelegatedTask(t, env, issued, otherRoomID, "activity-bg-live-resume", liveTask.TaskID, "Actually book for 8pm.", false)
	waitHintAfter(otherReader, "room", liveWorkRoomID, liveWorkBefore)
	if got := countRows(t, env, `SELECT count(*) FROM voice_live_tasks WHERE work_item_id=$1 AND canceled_at IS NOT NULL`, liveTask.TaskID); got != 1 {
		t.Fatal("expected voice_live_tasks.canceled_at to stay set across Meta resume")
	}
	assertRooms(alice, otherRoomID)
	liveWorkBefore = roomSeq(liveWorkRoomID)
	if code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+otherRoomID+"/background-tasks/"+liveTask.TaskID+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("re-cancel live task=%d %s", code, body)
	}
	waitHintAfter(otherReader, "room", liveWorkRoomID, liveWorkBefore)
	assertRooms(alice)

	// A background Task originating in a Thread lights the Thread's parent Room
	// and disappears if either the Thread or its parent is deleted or pending deletion.
	const threadID = "room_activity_bg_thread"
	insertRuntimeStatusMessageFixture(t, env.pool, otherRoomID, "message_activity_bg_thread_root", "thread root")
	createThreadRoomFixture(t, env.pool, otherRoomID, threadID, "message_activity_bg_thread_root")
	threadTask := createDelegatedTask(t, env, issued, "activity-bg-thread", "Thread work", "Work in thread.", roomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_item_room_links SET room_id=$2 WHERE work_item_id=$1 AND link_type='origin'`, threadTask.TaskID, threadID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, otherRoomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deletion_started_at=clock_timestamp(),deletion_started_by_actor_id='actor_acme_alice' WHERE id=$1`, threadID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deleted_at=clock_timestamp(),deleted_by_actor_id='actor_acme_alice' WHERE id=$1`, threadID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deletion_started_at=NULL,deletion_started_by_actor_id=NULL,deleted_at=NULL,deleted_by_actor_id=NULL WHERE id=$1`, threadID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, otherRoomID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deletion_started_at=clock_timestamp(),deletion_started_by_actor_id='actor_acme_alice' WHERE id=$1`, otherRoomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deletion_started_at=NULL,deletion_started_by_actor_id=NULL WHERE id=$1`, otherRoomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, otherRoomID)
	code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+threadID+"/background-tasks/"+threadTask.TaskID+"/cancel", nil, "")
	if code != http.StatusOK {
		t.Fatalf("cancel thread task=%d %s", code, body)
	}
	settleMetaRuns()
	assertRooms(alice)

	// Soft-leaving a Room hides its running background Task (and failed state)
	// until the Human rejoins; removing the Agent from the origin Room keeps
	// the running Task visible so the Human can see and cancel it.
	leaveTask := createDelegatedTask(t, env, issued, "activity-bg-leave", "Long audit", "Run audit.", roomID)
	assertRooms(alice, roomID)
	if code, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "left"}, "activity-bg-leave-room"); code != http.StatusOK {
		t.Fatalf("soft-leave Room=%d %s", code, body)
	}
	assertRooms(alice)
	assertFailed(alice)
	if code, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "joined"}, "activity-bg-rejoin-room"); code != http.StatusOK {
		t.Fatalf("rejoin Room=%d %s", code, body)
	}
	assertRooms(alice, roomID)
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_official'`, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, roomID)
	if code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/background-tasks/"+leaveTask.TaskID+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("cancel leave task=%d %s", code, body)
	}
	settleMetaRuns()
	assertRooms(alice)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("re-add agent %d %s", code, body)
	}

	// Two distinct Tenants with concurrent running background Tasks stay
	// strictly isolated per Tenant.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO accounts(id,email,password_hash)
		VALUES('account_other_activity','other-activity@example.com',$1)`,
		lowCostIntegrationPasswordHash("other-activity@example.com", "teamhub-dev-other-activity")); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,account_id)
		VALUES('actor_other_activity_human','tenant_other','human','Other Human','account_other_activity')`); err != nil {
		t.Fatal(err)
	}
	otherHuman := env.login("other-activity", "teamhub-dev-other-activity")
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		VALUES('actor_other_activity_agent','tenant_other','agent','Other Agent','@other-activity-agent')`); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computers(
			computer_id,display_name,status,owner_tenant_id,owner_actor_id,runtime_inventory,workspace_grants,runtime_diagnostics
		) VALUES(
			'computer_other_tenant','Other Mac','online','tenant_other','actor_other_activity_human','["codex"]','[]','[]'
		)`); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,description,instructions,
			runtime_model,created_by_actor_id,visibility_scope,agent_type,
			computer_id,local_runtime_type,workspace_grant_id
		) VALUES('actor_other_activity_agent','tenant_other','agent_other_activity','active',
			'fixture','fixture','gpt-test','actor_other_activity_human','workspace','general',
			'computer_other_tenant','codex','grant_files')`); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
		VALUES('room_other_tenant_bg','tenant_other','Other Tenant Room','actor_other_activity_human')`); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id)
		VALUES('room_other_tenant_bg','tenant_other','actor_other_activity_human','owner','actor_other_activity_human','epoch_other_human')`); err != nil {
		t.Fatal(err)
	}
	insertRunningTaskFixture := func(taskID, tenantID, targetRoomID, agentActorID, agentManagementID string, number int) {
		t.Helper()
		tx, err := env.pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(t.Context())
		if _, err := tx.Exec(t.Context(), `
			INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,created_by_actor_id,updated_by_actor_id)
			VALUES($1,$2,$3,'task',$1,'Work','medium','open',$4,$4)`, taskID, tenantID, number, agentActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), `
			INSERT INTO task_execution_generations(task_id,tenant_id,generation,result_agent_actor_id,spec,spec_hash)
			VALUES($1,$2,1,$3,'{}'::jsonb,decode(repeat('ab',32),'hex'))`, taskID, tenantID, agentActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), `
			INSERT INTO task_execution_participants(task_id,tenant_id,generation,actor_id,agent_management_id,execution_context_ref)
			VALUES($1,$2,1,$3,$4,'{}'::jsonb)`, taskID, tenantID, agentActorID, agentManagementID); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), `
			UPDATE work_items
			SET state='in_progress',task_execution_generation=1,task_execution_revision=1,task_execution_status='running',
				task_desired_control='run',task_control_revision=0,task_control_settled_revision=0,
				task_execution_updated_at=clock_timestamp(),task_next_reconcile_at=clock_timestamp(),task_lease_generation=0
			WHERE id=$1`, taskID); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), `
			INSERT INTO work_item_room_links(work_item_id,tenant_id,link_type,room_id,linked_by_actor_id)
			VALUES($1,$2,'origin',$3,$4)`, taskID, tenantID, targetRoomID, agentActorID); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	insertRunningTaskFixture("task_other_tenant_bg", "tenant_other", "room_other_tenant_bg", "actor_other_activity_agent", "agent_other_activity", 901)
	tenantCheckTask := createDelegatedTask(t, env, issued, "activity-bg-tenant-check", "Acme task", "Work in acme.", roomID)
	assertRooms(alice, roomID)
	if otherTenantRunning, _ := readActivity(otherHuman, "tenant_other"); !slices.Equal(otherTenantRunning, []string{"room_other_tenant_bg"}) {
		t.Fatalf("tenant_other running rooms = %v, want [room_other_tenant_bg]", otherTenantRunning)
	}
	if code, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/background-tasks/"+tenantCheckTask.TaskID+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("cancel tenant check task=%d %s", code, body)
	}
	settleMetaRuns()
	assertRooms(alice)

	// An orphaned running Task whose Agent has no registration row does not spin.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		VALUES('actor_acme_orphan_agent','tenant_acme','agent','Orphan','@orphan-agent')`); err != nil {
		t.Fatal(err)
	}
	insertRunningTaskFixture("task_acme_orphan_bg", "tenant_acme", roomID, "actor_acme_orphan_agent", "agent_acme_orphan", 902)
	assertRooms(alice)

	// A pending background Task whose Local Computer is offline stays off the
	// sidebar until either an AlterEgo Local Run is actively running or the
	// Computer comes online.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computers(
			computer_id,display_name,status,owner_tenant_id,owner_actor_id,runtime_inventory,workspace_grants,runtime_diagnostics
		) VALUES(
			'computer-activity-bg-offline','Offline Mac','offline','tenant_acme','actor_acme_alice','["codex"]','[]','[]'
		)`); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET computer_id='computer-activity-bg-offline' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	offlineTask := createDelegatedTask(t, env, issued, "activity-bg-offline", "Offline work", "Wait for computer.", roomID)
	assertRooms(alice)

	// Once an AlterEgo Local Run is running, it lights the Room even before
	// computer status flips online.
	offlineContextKey := alterEgoContextKey(offlineTask.TaskID)
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_execution_contexts(context_key,context_kind,agent_management_id,agent_actor_id,tenant_id,task_id,target_residency)
		VALUES($1,'alter_ego',$2,'actor_acme_official',$3,$4,'active') ON CONFLICT (context_key) DO NOTHING`,
		offlineContextKey, acmeOfficialAgentManagementID, acmeTenant, offlineTask.TaskID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_local_runs(run_id,context_key,status,started_at)
		VALUES('run-activity-bg-offline',$1,'running',clock_timestamp())`, offlineContextKey); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, roomID)

	// A queued AlterEgo Local Run on an offline Computer stays off until the
	// Computer comes online.
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='queued',started_at=NULL WHERE run_id='run-activity-bg-offline'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='online',last_seen_at=clock_timestamp() WHERE computer_id='computer-activity-bg-offline'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, roomID)

	// Revoking the Task's Agent or removing the caller clears the Room immediately.
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET status='revoked' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET status='active' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice, roomID)
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'`, roomID); err != nil {
		t.Fatal(err)
	}
	assertRooms(alice)
}
