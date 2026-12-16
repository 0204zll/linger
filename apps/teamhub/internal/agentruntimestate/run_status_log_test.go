package agentruntimestate

import (
	"encoding/json"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestOutputsAndTheStoppedEventCloseTheirSegment(t *testing.T) {
	for _, test := range []struct {
		eventType string
		payload   string
		closes    bool
	}{
		{"presentation.output_created", `{"type":"presentation.output_created"}`, true},
		{"status.changed", `{"type":"status.changed","status":"stopped","outcome":"completed"}`, true},
		{"status.changed", `{"type":"status.changed","status":"working"}`, false},
		{"status.changed", `{"type":"status.changed","status":"queued"}`, false},
		{"status.changed", `{"type":"status.changed","status":"waiting_background"}`, false},
		{"activity.finished", `{"type":"activity.finished","activity_id":"a","outcome":"succeeded"}`, false},
		{"plan.updated", `{"type":"plan.updated","steps":[]}`, false},
	} {
		if got := closesSegment(test.eventType, json.RawMessage(test.payload)); got != test.closes {
			t.Fatalf("%s %s closes=%t want %t", test.eventType, test.payload, got, test.closes)
		}
	}
}

func TestPublicRunStatusShowsUnfinishedRunsAsActive(t *testing.T) {
	for status, want := range map[string]httpapi.RoomRunStatusState{
		"queued": httpapi.RoomRunStatusStateActive, "running": httpapi.RoomRunStatusStateActive,
		"succeeded": httpapi.RoomRunStatusStateCompleted,
		"failed":    httpapi.RoomRunStatusStateAborted, "canceled": httpapi.RoomRunStatusStateAborted,
	} {
		if got := PublicRunStatus(status); got != want {
			t.Fatalf("%s -> %s, want %s", status, got, want)
		}
	}
}

func TestSegmentIDsAreStablePerRunAndOrdinal(t *testing.T) {
	first, again, second := deriveSegmentID("run-1", 1), deriveSegmentID("run-1", 1), deriveSegmentID("run-1", 2)
	if first != again || first == second || first == deriveSegmentID("run-2", 1) {
		t.Fatalf("segment IDs %s %s %s", first, again, second)
	}
}

func TestNormalizeOfferedPresentationEventLoadingLocalModelStage(t *testing.T) {
	normalized, err := normalizeOfferedPresentationEvent(json.RawMessage(`{"type":"status.changed","status":"queued","stage":"loading_local_model"}`))
	if err != nil {
		t.Fatalf("valid loading_local_model status rejected: %v", err)
	}
	if normalized.EventType != "status.changed" {
		t.Fatalf("event type = %q", normalized.EventType)
	}
	var payload map[string]any
	if err := json.Unmarshal(normalized.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload["status"] != "queued" || payload["stage"] != "loading_local_model" {
		t.Fatalf("normalized payload = %v", payload)
	}

	for _, invalid := range []string{
		`{"type":"status.changed","status":"working","stage":"loading_local_model"}`,
		`{"type":"status.changed","status":"working","stage":"yielded"}`,
		`{"type":"status.changed","status":"queued","stage":"unknown_stage"}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Errorf("invalid event accepted: %s", invalid)
		}
	}

	for _, valid := range []string{
		`{"type":"status.changed","status":"queued","stage":"yielded"}`,
		`{"type":"status.changed","status":"queued","stage":"yielded","queue_ahead":2}`,
	} {
		got, err := normalizeOfferedPresentationEvent(json.RawMessage(valid))
		if err != nil {
			t.Fatalf("valid yielded status rejected (%s): %v", valid, err)
		}
		var body map[string]any
		if err := json.Unmarshal(got.Payload, &body); err != nil {
			t.Fatal(err)
		}
		if body["status"] != "queued" || body["stage"] != "yielded" {
			t.Fatalf("normalized yielded payload = %v", body)
		}
	}
}

func TestRoomRunStatusIncludesVisibilityAndActiveStartingQueueAhead(t *testing.T) {
	ahead := int32(3)
	for _, kind := range []httpapi.RoomRunVisibilityKind{
		httpapi.Foreground,
		httpapi.Starting,
		httpapi.BackgroundCallback,
		httpapi.BackgroundCheck,
		httpapi.BackgroundProactive,
		httpapi.BackgroundRoutine,
	} {
		status := RoomRunStatus(RoomRunStatusFields{
			RunID: "run-1", RoomID: "room-1", RunStatus: "queued",
			AgentActorID: "actor-1", AgentKind: "agent", AgentDisplayName: "Codex",
			VisibilityKind: string(kind), QueueAhead: &ahead, VisibilityTitle: "Voxel pelican",
		})
		if status.VisibilityKind == nil || *status.VisibilityKind != kind {
			t.Fatalf("kind=%s got %v", kind, status.VisibilityKind)
		}
		if kind == httpapi.Starting {
			if status.QueueAhead == nil || *status.QueueAhead != 3 {
				t.Fatalf("starting status omitted queue_ahead: %v", status.QueueAhead)
			}
		} else if status.QueueAhead != nil {
			t.Fatalf("kind=%s unexpectedly carried queue_ahead=%d", kind, *status.QueueAhead)
		}
		if status.VisibilityTitle == nil || *status.VisibilityTitle != "Voxel pelican" {
			t.Fatalf("visibility_title=%v", status.VisibilityTitle)
		}
	}

	terminal := RoomRunStatus(RoomRunStatusFields{
		RunID: "run-1", RoomID: "room-1", RunStatus: "canceled",
		AgentActorID: "actor-1", AgentKind: "agent", AgentDisplayName: "Codex",
		VisibilityKind: string(httpapi.Starting), QueueAhead: &ahead,
	})
	if terminal.QueueAhead != nil {
		t.Fatalf("terminal status kept queue_ahead=%d", *terminal.QueueAhead)
	}
}

func TestRoomRunStatusMarksQueuedRunsOnlyWhileQueued(t *testing.T) {
	queued := RoomRunStatus(RoomRunStatusFields{
		RunID: "run-queued", RoomID: "room-1", RunStatus: "queued",
		AgentActorID: "actor-1", AgentKind: "agent", AgentDisplayName: "Codex",
	})
	if queued.Queued == nil || !*queued.Queued {
		t.Fatalf("queued run status Queued=%v, want true", queued.Queued)
	}

	for _, status := range []string{"running", "succeeded", "failed", "canceled"} {
		got := RoomRunStatus(RoomRunStatusFields{
			RunID: "run-" + status, RoomID: "room-1", RunStatus: status,
			AgentActorID: "actor-1", AgentKind: "agent", AgentDisplayName: "Codex",
		})
		if got.Queued != nil {
			t.Fatalf("status=%s unexpectedly set Queued=%t", status, *got.Queued)
		}
	}
}

func TestNormalizeOfferedQueuedStatusWithQueueAhead(t *testing.T) {
	if _, err := normalizeOfferedPresentationEvent(json.RawMessage(`{"type":"status.changed","status":"queued","queue_ahead":2}`)); err != nil {
		t.Fatalf("expected queued status with queue_ahead=2 to normalize: %v", err)
	}
	if _, err := normalizeOfferedPresentationEvent(json.RawMessage(`{"type":"status.changed","status":"queued","queue_ahead":0}`)); err != nil {
		t.Fatalf("expected queued status with queue_ahead=0 to normalize: %v", err)
	}
	for _, invalid := range []string{
		`{"type":"status.changed","status":"queued","queue_ahead":-1}`,
		`{"type":"status.changed","status":"working","queue_ahead":1}`,
		`{"type":"status.changed","status":"thinking","queue_ahead":0}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Fatalf("expected %s to fail validation", invalid)
		}
	}
}
