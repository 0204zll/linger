package agentruntimestate

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestTaskPresentationRequiresExactPrivateTaskSource(t *testing.T) {
	owner := contextRecord{ContextKind: "alter_ego", AgentActorID: "agent-a", TaskID: pgtype.Text{String: "task-a", Valid: true}}
	for _, sources := range [][]string{nil, {"meta:agent-b:task-a"}, {"meta:agent-a:task-b"}, {"meta:agent-a"}, {"meta:agent-a:task-a", "room:public"}} {
		if taskPresentationSourcesMatch(owner, sources) {
			t.Fatalf("accepted mismatched sources %v", sources)
		}
	}
	if !taskPresentationSourcesMatch(owner, []string{"meta:agent-a:task-a"}) {
		t.Fatal("rejected exact Task participant source")
	}
	owner.ContextKind = "meta"
	if taskPresentationSourcesMatch(owner, []string{"meta:agent-a:task-a"}) {
		t.Fatal("opened global Meta activity")
	}
}

func TestTaskPresentationOmitsPrivateContentWithoutChangingLifecycle(t *testing.T) {
	for _, raw := range []string{
		`{"type":"activity.started","activity_id":"tool-1","kind":"command","title":"Checking workspace","content":[{"format":"code","content":"private command"}]}`,
		`{"type":"activity.updated","activity_id":"tool-1","detail":"private detail"}`,
		`{"type":"activity.finished","activity_id":"tool-1","outcome":"failed","content":[{"format":"text","content":"private failure"}]}`,
	} {
		event, err := normalizeOfferedPresentationEvent(json.RawMessage(raw))
		if err != nil {
			t.Fatal(err)
		}
		original := string(event.Payload)
		public, err := taskPublicPresentationEvent(event)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(public.Payload), "private") || strings.Contains(string(public.Payload), `"content"`) {
			t.Fatalf("private payload: %s", public.Payload)
		}
		if string(event.Payload) != original {
			t.Fatal("filter mutated original request")
		}
		checked, err := normalizeOfferedPresentationEvent(public.Payload)
		if err != nil || checked.ActivityID != event.ActivityID || checked.EventType != event.EventType || checked.Outcome != event.Outcome {
			t.Fatalf("invalid public lifecycle: %+v %v", public, err)
		}
	}
}

func TestWaitingBackgroundStatusValidation(t *testing.T) {
	event, err := normalizeOfferedPresentationEvent(json.RawMessage(`{"type":"status.changed","status":"waiting_background"}`))
	if err != nil {
		t.Fatalf("expected valid waiting_background payload: %v", err)
	}
	if event.EventType != "status.changed" {
		t.Fatalf("event type = %q, want status.changed", event.EventType)
	}

	for _, invalid := range []string{
		`{"type":"status.changed","status":"waiting_background","title":"Waiting for scheduled task"}`,
		`{"type":"status.changed","status":"waiting_background","title":"   "}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Fatalf("expected waiting_background title payload %s to be rejected", invalid)
		}
	}
}

func TestActivityProgressValidationAndTaskRedaction(t *testing.T) {
	for _, raw := range []string{
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":450,"total":1000,"cached":100,"percent":45}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"done":750,"total":1000,"cached":100,"percent":75}}`,
	} {
		event, err := normalizeOfferedPresentationEvent(json.RawMessage(raw))
		if err != nil {
			t.Fatalf("valid progress payload rejected: %v", err)
		}
		if !strings.Contains(string(event.Payload), `"progress"`) {
			t.Fatalf("normalized payload dropped progress: %s", event.Payload)
		}
		original := string(event.Payload)
		public, err := taskPublicPresentationEvent(event)
		if err != nil {
			t.Fatalf("taskPublicPresentationEvent: %v", err)
		}
		if strings.Contains(string(public.Payload), `"progress"`) {
			t.Fatalf("task public payload leaked progress: %s", public.Payload)
		}
		if string(event.Payload) != original {
			t.Fatal("taskPublicPresentationEvent mutated original payload")
		}
		if _, err := normalizeOfferedPresentationEvent(public.Payload); err != nil {
			t.Fatalf("redacted payload invalid: %v (%s)", err, public.Payload)
		}
	}

	for _, invalid := range []string{
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":-1,"total":1000,"percent":10}}`,
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":10,"total":-1,"percent":10}}`,
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"cached":-5,"percent":10}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"percent":-1}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"percent":101}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"unknown":1}}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Fatalf("expected invalid progress payload %s to be rejected", invalid)
		}
	}
}
