package daemon

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeLocalTtsLibrary struct {
	actRefusal     *wire.LocalTtsActionRefusal
	actAnswered    bool
	lastAction     localmodels.TtsAction
	synthesizeRes  localmodels.TtsSynthesizeResult
	synthesizeErr  error
	lastSynthesize localmodels.TtsSynthesizeRequest
	refreshCount   int
}

func (f *fakeLocalTtsLibrary) Act(_ context.Context, action localmodels.TtsAction, _ time.Time) (*wire.LocalTtsActionRefusal, bool) {
	f.lastAction = action
	return f.actRefusal, f.actAnswered
}

func (f *fakeLocalTtsLibrary) Refresh(_ context.Context) wire.LocalTtsSnapshot {
	f.refreshCount++
	return wire.LocalTtsSnapshot{Available: true, ObservedAt: time.Now().UTC().Format(time.RFC3339Nano), Models: []wire.LocalTtsModel{}}
}

func (f *fakeLocalTtsLibrary) Synthesize(_ context.Context, req localmodels.TtsSynthesizeRequest) (localmodels.TtsSynthesizeResult, error) {
	f.lastSynthesize = req
	return f.synthesizeRes, f.synthesizeErr
}

func TestLocalTtsFeatureGateAndHandlers(t *testing.T) {
	stream := &captureEventStream{}
	fake := &fakeLocalTtsLibrary{
		actAnswered: true,
		synthesizeRes: localmodels.TtsSynthesizeResult{
			AudioWavBase64:  "UklGRg==",
			ContentType:     "audio/wav",
			SampleRate:      24000,
			DurationSeconds: 1.25,
			Model:           "kokoro-v1.1-zh",
			Voice:           "zf_001",
			RequestedDevice: "cpu",
			EffectiveDevice: "cpu",
		},
	}
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp_1",
		owners:          []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		localTts:        fake,
	}

	// Without local_voice_tts announced in runner.welcome, PublishLocalTts sends nothing.
	d.PublishLocalTts(wire.LocalTtsSnapshot{Available: true, ObservedAt: "2026-12-01T00:00:00Z", Models: []wire.LocalTtsModel{}})
	if len(stream.events) != 0 {
		t.Fatalf("expected 0 events before feature gate, got %d", len(stream.events))
	}

	// Activate local_voice_tts stream.
	d.localTtsStream = stream
	d.PublishLocalTts(wire.LocalTtsSnapshot{Available: true, ObservedAt: "2026-12-01T00:00:00Z", Models: []wire.LocalTtsModel{}})
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventLocalTts {
		t.Fatalf("expected runner.local_tts event, got %+v", stream.events)
	}

	// Action command accepted.
	actionPayload, _ := json.Marshal(wire.CapabilityLocalTtsActionExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsAction,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_1",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Action:          localmodels.TtsActionDownload,
		ModelID:         "kokoro-v1.1-zh",
	})
	if err := d.handleLocalTtsActionCommand(context.Background(), stream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsAction, ProtocolVersion: protocol.Version,
		CommandID: "cmd_1", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: actionPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsActionCommand failed: %v", err)
	}
	if len(stream.events) != 2 || stream.events[1].Type != protocol.EventCapabilityLocalTtsActionAccepted {
		t.Fatalf("expected accepted event, got %+v", stream.events[len(stream.events)-1])
	}

	// Synthesize command rejected for wrong owner.
	badOwnerPayload, _ := json.Marshal(wire.CapabilityLocalTtsSynthesizeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsSynthesize,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_2",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_other",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Input:           "Hello",
	})
	if err := d.handleLocalTtsSynthesizeCommand(context.Background(), stream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsSynthesize, ProtocolVersion: protocol.Version,
		CommandID: "cmd_2", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: badOwnerPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsSynthesizeCommand failed: %v", err)
	}
	if len(stream.events) != 3 || stream.events[2].Type != protocol.EventCapabilityLocalTtsSynthesizeFailed {
		t.Fatalf("expected failed event for wrong owner, got %+v", stream.events[len(stream.events)-1])
	}

	// Synthesize command succeeded for owner.
	speed := 1.0
	okPayload, _ := json.Marshal(wire.CapabilityLocalTtsSynthesizeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsSynthesize,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_3",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Input:           "Hello Linger",
		ModelID:         "kokoro-v1.1-zh",
		Voice:           "zf_001",
		Speed:           &speed,
	})
	if err := d.handleLocalTtsSynthesizeCommand(context.Background(), stream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsSynthesize, ProtocolVersion: protocol.Version,
		CommandID: "cmd_3", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: okPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsSynthesizeCommand failed: %v", err)
	}
	if len(stream.events) != 4 || stream.events[3].Type != protocol.EventCapabilityLocalTtsSynthesizeSucceeded {
		t.Fatalf("expected succeeded event, got %+v", stream.events[len(stream.events)-1])
	}
}
