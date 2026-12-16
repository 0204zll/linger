package collaboration

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestDeriveBackgroundTaskLiveStatus(t *testing.T) {
	event := func(ordinal int64, eventType, payload string) store.ListBackgroundTaskRunLiveEventsRow {
		return store.ListBackgroundTaskRunLiveEventsRow{
			LocalRunID:   "run-1",
			EventOrdinal: ordinal,
			EventType:    eventType,
			Payload:      []byte(payload),
		}
	}

	t.Run("waiting_for_approval takes precedence over run state", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("waiting_for_approval", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"working"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusWaitingForApproval || got.QueueAhead != nil || got.ActivityPhase != nil || got.ActivityKind != nil {
			t.Fatalf("got=%+v, want waiting_for_approval", got)
		}
	})

	t.Run("no active run reports pending", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "", nil)
		if got.Status != httpapi.RoomBackgroundTaskStatusPending {
			t.Fatalf("status=%q, want pending", got.Status)
		}
	})

	t.Run("queued run without queue_ahead or stage reports pending", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "queued", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"queued"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusPending || got.QueueAhead != nil {
			t.Fatalf("got=%+v, want pending", got)
		}
	})

	t.Run("queued run with stale working status from earlier attempt stays pending", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "queued", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"working"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusPending {
			t.Fatalf("status=%q, want pending", got.Status)
		}
	})

	t.Run("queued run loading local model", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "queued", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"queued","stage":"loading_local_model"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusLoadingLocalModel {
			t.Fatalf("status=%q, want loading_local_model", got.Status)
		}
	})

	t.Run("claimed run waiting in model queue reports queued with queue_ahead", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"queued","queue_ahead":2}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusQueued || got.QueueAhead == nil || *got.QueueAhead != 2 {
			t.Fatalf("got=%+v, want queued with queue_ahead=2", got)
		}
	})

	t.Run("claimed run with queue_ahead zero reports pending", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(3, "status.changed", `{"type":"status.changed","status":"queued","queue_ahead":0}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusPending || got.QueueAhead != nil {
			t.Fatalf("got=%+v, want pending without queue_ahead", got)
		}
	})

	t.Run("yielded run reports yielded with optional queue_ahead", func(t *testing.T) {
		withoutAhead := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(4, "status.changed", `{"type":"status.changed","status":"queued","stage":"yielded"}`),
		})
		if withoutAhead.Status != httpapi.RoomBackgroundTaskStatusYielded || withoutAhead.QueueAhead != nil {
			t.Fatalf("withoutAhead=%+v, want yielded without queue_ahead", withoutAhead)
		}

		withAhead := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(5, "status.changed", `{"type":"status.changed","status":"queued","stage":"yielded","queue_ahead":1}`),
		})
		if withAhead.Status != httpapi.RoomBackgroundTaskStatusYielded || withAhead.QueueAhead == nil || *withAhead.QueueAhead != 1 {
			t.Fatalf("withAhead=%+v, want yielded with queue_ahead=1", withAhead)
		}
	})

	t.Run("waiting_background status", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(3, "status.changed", `{"type":"status.changed","status":"waiting_background"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusWaitingBackground {
			t.Fatalf("status=%q, want waiting_background", got.Status)
		}
	})

	t.Run("running phases and open tool priority", func(t *testing.T) {
		prefill := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"working"}`),
			event(3, "activity.started", `{"type":"activity.started","activity_id":"p1","kind":"response","title":"prefilling_context"}`),
		})
		if prefill.Status != httpapi.RoomBackgroundTaskStatusRunning || prefill.ActivityPhase == nil || *prefill.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhasePrefillingContext {
			t.Fatalf("prefill=%+v", prefill)
		}

		tool := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"working"}`),
			event(3, "activity.started", `{"type":"activity.started","activity_id":"t1","kind":"command","title":"Running command"}`),
		})
		if tool.Status != httpapi.RoomBackgroundTaskStatusRunning || tool.ActivityKind == nil || *tool.ActivityKind != httpapi.AgentRuntimeActivityKindCommand {
			t.Fatalf("tool=%+v", tool)
		}

		compose := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"working"}`),
			event(3, "activity.started", `{"type":"activity.started","activity_id":"phase-1","kind":"tool","title":"compose_read"}`),
		})
		if compose.Status != httpapi.RoomBackgroundTaskStatusRunning || compose.ActivityPhase == nil || *compose.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseComposeRead {
			t.Fatalf("compose=%+v", compose)
		}

		nonPhaseCompose := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"working"}`),
			event(3, "activity.started", `{"type":"activity.started","activity_id":"tool-1","kind":"tool","title":"compose_read"}`),
		})
		if nonPhaseCompose.Status != httpapi.RoomBackgroundTaskStatusRunning || nonPhaseCompose.ActivityPhase != nil || nonPhaseCompose.ActivityKind == nil || *nonPhaseCompose.ActivityKind != httpapi.AgentRuntimeActivityKindTool {
			t.Fatalf("nonPhaseCompose=%+v, want running/tool", nonPhaseCompose)
		}

		recoveryOverTool := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"working"}`),
			event(3, "activity.started", `{"type":"activity.started","activity_id":"t1","kind":"command","title":"cmd"}`),
			event(4, "activity.started", `{"type":"activity.started","activity_id":"r1","kind":"recovery","title":"model_retry"}`),
		})
		if recoveryOverTool.ActivityPhase == nil || *recoveryOverTool.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseModelRetry {
			t.Fatalf("recoveryOverTool=%+v", recoveryOverTool)
		}

		thinking := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(3, "status.changed", `{"type":"status.changed","status":"thinking","title":"Planning"}`),
		})
		if thinking.Status != httpapi.RoomBackgroundTaskStatusRunning || thinking.ActivityPhase == nil || *thinking.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseThinking {
			t.Fatalf("thinking=%+v", thinking)
		}
	})

	t.Run("activity started after queued overrides stale queued status", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"queued","queue_ahead":1}`),
			event(2, "activity.started", `{"type":"activity.started","activity_id":"t1","kind":"search","title":"Searching"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusRunning || got.ActivityKind == nil || *got.ActivityKind != httpapi.AgentRuntimeActivityKindSearch {
			t.Fatalf("got=%+v, want running/search", got)
		}
	})

	t.Run("newer queued yielded event overrides earlier unclosed activity", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "activity.started", `{"type":"activity.started","activity_id":"p1","kind":"response","title":"awaiting_model"}`),
			event(3, "status.changed", `{"type":"status.changed","status":"queued","stage":"yielded","queue_ahead":2}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusYielded || got.QueueAhead == nil || *got.QueueAhead != 2 {
			t.Fatalf("got=%+v, want yielded with queue_ahead=2", got)
		}
		if got.EventOrdinal == nil || *got.EventOrdinal != "3" {
			t.Fatalf("eventOrdinal=%v, want 3", got.EventOrdinal)
		}
	})

	t.Run("completed activity or plan watermark after yielded does not resurrect yielded state", func(t *testing.T) {
		afterFinished := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"queued","stage":"yielded","queue_ahead":2}`),
			event(3, "progress.watermark", `{}`),
		})
		if afterFinished.Status != httpapi.RoomBackgroundTaskStatusRunning ||
			afterFinished.ActivityPhase == nil ||
			*afterFinished.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseWorking {
			t.Fatalf("afterFinished=%+v, want running/working", afterFinished)
		}
		if afterFinished.EventOrdinal == nil || *afterFinished.EventOrdinal != "3" {
			t.Fatalf("eventOrdinal=%v, want 3", afterFinished.EventOrdinal)
		}

		afterPlan := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(2, "status.changed", `{"type":"status.changed","status":"waiting_background"}`),
			event(4, "plan.updated", `{"type":"plan.updated","steps":[]}`),
		})
		if afterPlan.Status != httpapi.RoomBackgroundTaskStatusRunning ||
			afterPlan.ActivityPhase == nil ||
			*afterPlan.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseWorking {
			t.Fatalf("afterPlan=%+v, want running/working", afterPlan)
		}

		// Completing one pre-wait tool during waiting_background keeps waiting_background
		// while still advancing EventOrdinal to the finished event's ordinal.
		duringWaitFinish := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "progress.watermark", `{}`),
			event(2, "status.changed", `{"type":"status.changed","status":"waiting_background"}`),
			event(3, "ordinal.watermark", `{}`),
		})
		if duringWaitFinish.Status != httpapi.RoomBackgroundTaskStatusWaitingBackground {
			t.Fatalf("duringWaitFinish=%+v, want waiting_background", duringWaitFinish)
		}
		if duringWaitFinish.EventOrdinal == nil || *duringWaitFinish.EventOrdinal != "3" {
			t.Fatalf("duringWaitFinish ordinal=%v, want 3", duringWaitFinish.EventOrdinal)
		}
	})

	t.Run("queued run surfaces open prestart recovery activity and returns to queued once closed", func(t *testing.T) {
		openRecovery := deriveBackgroundTaskLiveStatus("running", "queued", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"queued","stage":"loading_local_model"}`),
			event(2, "activity.started", `{"type":"activity.started","activity_id":"startup-1","kind":"recovery","title":"model_retry"}`),
		})
		if openRecovery.Status != httpapi.RoomBackgroundTaskStatusRunning ||
			openRecovery.ActivityPhase == nil ||
			*openRecovery.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseModelRetry {
			t.Fatalf("openRecovery=%+v, want running/model_retry", openRecovery)
		}

		closedRecovery := deriveBackgroundTaskLiveStatus("running", "queued", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"queued","stage":"loading_local_model"}`),
			event(2, "progress.watermark", `{}`),
			event(3, "ordinal.watermark", `{}`),
		})
		if closedRecovery.Status != httpapi.RoomBackgroundTaskStatusLoadingLocalModel {
			t.Fatalf("closedRecovery=%+v, want loading_local_model", closedRecovery)
		}
	})

	t.Run("completed activity after thinking falls back to working instead of stale thinking", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "status.changed", `{"type":"status.changed","status":"thinking"}`),
			event(2, "progress.watermark", `{}`),
			event(3, "ordinal.watermark", `{}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusRunning ||
			got.ActivityPhase == nil ||
			*got.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseWorking {
			t.Fatalf("got=%+v, want running/working", got)
		}
	})

	t.Run("stopped status event settles to running working without stale open activities", func(t *testing.T) {
		got := deriveBackgroundTaskLiveStatus("running", "running", []store.ListBackgroundTaskRunLiveEventsRow{
			event(1, "activity.started", `{"type":"activity.started","activity_id":"cmd-1","kind":"command","title":"pytest"}`),
			event(2, "status.changed", `{"type":"status.changed","status":"stopped","outcome":"completed"}`),
		})
		if got.Status != httpapi.RoomBackgroundTaskStatusRunning ||
			got.ActivityPhase == nil ||
			*got.ActivityPhase != httpapi.RoomBackgroundTaskActivityPhaseWorking ||
			got.ActivityKind != nil {
			t.Fatalf("got=%+v, want running/working", got)
		}
	})
}
