package daemon

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestNegotiatedActivityProgressStripsWhenFeatureDisabled(t *testing.T) {
	d := &Daemon{}
	startEvent := protocol.Event{
		Type:    protocol.EventOperationEvent,
		Payload: json.RawMessage(`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":500,"total":1000,"cached":100,"percent":50}}`),
	}
	updateEvent := protocol.Event{
		Type:    protocol.EventOperationEvent,
		Payload: json.RawMessage(`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"done":750,"total":1000,"cached":100,"percent":75}}`),
	}
	otherEvent := protocol.Event{
		Type:    protocol.EventOperationEvent,
		Payload: json.RawMessage(`{"type":"status.changed","status":"working"}`),
	}

	// Feature disabled (default): progress field must be stripped for backward compatibility.
	for _, tc := range []struct {
		name  string
		event protocol.Event
	}{
		{"activity.started", startEvent},
		{"activity.updated", updateEvent},
	} {
		got := d.negotiatedActivityProgress(tc.event)
		if strings.Contains(string(got.Payload), `"progress"`) {
			t.Fatalf("%s retained progress when feature disabled: %s", tc.name, got.Payload)
		}
		var parsed map[string]any
		if err := json.Unmarshal(got.Payload, &parsed); err != nil {
			t.Fatalf("%s invalid JSON: %v", tc.name, err)
		}
		if parsed["activity_id"] != "phase-1" {
			t.Fatalf("%s lost activity_id: %#v", tc.name, parsed)
		}
	}
	if got := d.negotiatedActivityProgress(otherEvent); string(got.Payload) != string(otherEvent.Payload) {
		t.Fatalf("non-activity event mutated: %s", got.Payload)
	}

	// Feature enabled: progress field passes through intact.
	d.activityProgress.Store(true)
	if got := d.negotiatedActivityProgress(startEvent); string(got.Payload) != string(startEvent.Payload) {
		t.Fatalf("enabled activity.started mutated: %s", got.Payload)
	}
	if got := d.negotiatedActivityProgress(updateEvent); string(got.Payload) != string(updateEvent.Payload) {
		t.Fatalf("enabled activity.updated mutated: %s", got.Payload)
	}
}
