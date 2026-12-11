package daemon

import (
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestReplayRetainsPrestartStageSequenceAcrossHandshakes(t *testing.T) {
	ledger, id := begunLedger(t, "prestart")
	d := &Daemon{ledger: ledger}
	var persisted []protocol.Event
	for _, stage := range []string{"retrying_model", "compacting_context"} {
		e := operationEventFromIdentity(id)
		e.Type = protocol.EventOperationEvent
		e.Payload = mustJSON(map[string]string{"type": "status.changed", "status": "queued", "stage": stage})
		e, err := ledger.Append(t.Context(), id, e)
		if err != nil {
			t.Fatal(err)
		}
		persisted = append(persisted, e)
	}
	for _, enabled := range []bool{false, true} {
		d.prestartRuntimeStages.Store(enabled)
		stream := &fakeStream{}
		if err := d.replayRetainedEvents(t.Context(), stream, []string{id.OperationID}); err != nil {
			t.Fatal(err)
		}
		got := stream.snapshotEvents()
		if len(got) != len(persisted) {
			t.Fatal(got)
		}
		for i, e := range got {
			want := persisted[i].Payload
			if !enabled {
				want = json.RawMessage(`{"type":"status.changed","status":"working"}`)
			}
			if string(e.Payload) != string(want) || e.Sequence != persisted[i].Sequence {
				t.Fatal(e)
			}
		}
	}
}
