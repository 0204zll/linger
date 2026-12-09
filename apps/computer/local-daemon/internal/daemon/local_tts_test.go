package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"sync"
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

type fakeStreamingLocalTtsLibrary struct {
	fakeLocalTtsLibrary
	streamFunc func(ctx context.Context, req localmodels.TtsSynthesizeRequest, onChunk func(meta localmodels.TtsStreamMeta, pcm []byte) error) (localmodels.TtsStreamResult, error)
}

func (f *fakeStreamingLocalTtsLibrary) SynthesizeStream(
	ctx context.Context,
	req localmodels.TtsSynthesizeRequest,
	onChunk func(meta localmodels.TtsStreamMeta, pcm []byte) error,
) (localmodels.TtsStreamResult, error) {
	return f.streamFunc(ctx, req, onChunk)
}

type syncedEventStream struct {
	mu     sync.Mutex
	events []protocol.Event
	ch     chan protocol.Event
}

func (s *syncedEventStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	s.events = append(s.events, event)
	s.mu.Unlock()
	if s.ch != nil {
		s.ch <- event
	}
	return nil
}

func (s *syncedEventStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, context.Canceled
}

func (s *syncedEventStream) Close() error { return nil }

func TestLocalTtsStreamAndCancelHandlers(t *testing.T) {
	stream := &syncedEventStream{ch: make(chan protocol.Event, 16)}
	meta := localmodels.TtsStreamMeta{
		SampleRate:      48000,
		Model:           "moss-tts-nano-100m",
		Voice:           "Zhiming",
		RequestedDevice: "cpu",
		EffectiveDevice: "cpu",
	}
	var capturedContextID string
	fake := &fakeStreamingLocalTtsLibrary{
		streamFunc: func(ctx context.Context, req localmodels.TtsSynthesizeRequest, onChunk func(localmodels.TtsStreamMeta, []byte) error) (localmodels.TtsStreamResult, error) {
			if req.ContextID != "" {
				capturedContextID = req.ContextID
			}
			if err := onChunk(meta, []byte{1, 2, 3, 4}); err != nil {
				return localmodels.TtsStreamResult{}, err
			}
			if req.Input == "cancel-now" {
				<-ctx.Done()
				return localmodels.TtsStreamResult{}, ctx.Err()
			}
			if err := onChunk(meta, []byte{5, 6, 7, 8}); err != nil {
				return localmodels.TtsStreamResult{}, err
			}
			return localmodels.TtsStreamResult{
				SampleRate:      48000,
				TotalBytes:      8,
				ChunkCount:      2,
				DurationSeconds: 8.0 / 96000.0,
				Model:           meta.Model,
				Voice:           meta.Voice,
				RequestedDevice: meta.RequestedDevice,
				EffectiveDevice: meta.EffectiveDevice,
			}, nil
		},
	}
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp_1",
		owners:          []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		localTts:        fake,
		localTtsStream:  stream,
	}

	// 1. Streaming success emits chunk 0 (with metadata), chunk 1, then succeeded.
	execPayload, _ := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsStream,
		ProtocolVersion: protocol.Version,
		CommandID:       "stream_cmd_1",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Input:           "Hello streaming world",
		ModelID:         "moss-tts-nano-100m",
		Voice:           "Zhiming",
		ContextID:       "vs_1:turn_2",
	})
	d.startLocalTtsStreamCommand(context.Background(), stream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsStream, ProtocolVersion: protocol.Version,
		CommandID: "stream_cmd_1", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: execPayload,
	})
	var received []protocol.Event
	for i := 0; i < 3; i++ {
		select {
		case ev := <-stream.ch:
			received = append(received, ev)
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for stream event %d", i)
		}
	}
	if received[0].Type != protocol.EventCapabilityLocalTtsStreamChunk ||
		received[1].Type != protocol.EventCapabilityLocalTtsStreamChunk ||
		received[2].Type != protocol.EventCapabilityLocalTtsStreamSucceeded {
		t.Fatalf("unexpected stream sequence: %s, %s, %s", received[0].Type, received[1].Type, received[2].Type)
	}
	if capturedContextID != "vs_1:turn_2" {
		t.Fatalf("expected ContextID vs_1:turn_2, got %q", capturedContextID)
	}
	var chunk0 wire.CapabilityLocalTtsStreamChunk
	if err := json.Unmarshal(received[0].Payload, &chunk0); err != nil {
		t.Fatal(err)
	}
	raw0, err := base64.StdEncoding.DecodeString(chunk0.PcmBase64)
	if err != nil || string(raw0) != string([]byte{1, 2, 3, 4}) || chunk0.Seq != 0 || chunk0.SampleRate != 48000 || chunk0.Model != "moss-tts-nano-100m" {
		t.Fatalf("unexpected chunk 0: %+v raw=%v err=%v", chunk0, raw0, err)
	}
	var chunk1 wire.CapabilityLocalTtsStreamChunk
	if err := json.Unmarshal(received[1].Payload, &chunk1); err != nil {
		t.Fatal(err)
	}
	if chunk1.Seq != 1 || chunk1.Model != "" {
		t.Fatalf("expected chunk 1 seq=1 without repeated model metadata, got %+v", chunk1)
	}

	// 2. Cancel command interrupts in-flight stream and sends STREAM_CANCELLED.
	cancelExecPayload, _ := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsStream,
		ProtocolVersion: protocol.Version,
		CommandID:       "stream_cmd_2",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Input:           "cancel-now",
	})
	d.startLocalTtsStreamCommand(context.Background(), stream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsStream, ProtocolVersion: protocol.Version,
		CommandID: "stream_cmd_2", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: cancelExecPayload,
	})
	select {
	case ev := <-stream.ch:
		if ev.Type != protocol.EventCapabilityLocalTtsStreamChunk {
			t.Fatalf("expected initial chunk before cancel, got %s", ev.Type)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first chunk before cancel")
	}
	cancelPayload, _ := json.Marshal(wire.LocalTtsStreamCancel{
		Type:            wire.TypeCancel,
		Target:          wire.TargetLocalTtsStream,
		CommandID:       "cancel_cmd_2",
		StreamCommandID: "stream_cmd_2",
		ProtocolVersion: protocol.Version,
		RunnerID:        "comp_1",
		ConnectionEpoch: 1,
	})
	if err := d.handleLocalTtsStreamCancel(protocol.Command{
		Type: protocol.CommandLocalTtsStreamCancel, ProtocolVersion: protocol.Version,
		CommandID: "cancel_cmd_2", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: cancelPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsStreamCancel failed: %v", err)
	}
	select {
	case ev := <-stream.ch:
		if ev.Type != protocol.EventCapabilityLocalTtsStreamFailed {
			t.Fatalf("expected failed event on cancel, got %s", ev.Type)
		}
		var failed wire.CapabilityLocalTtsStreamFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatal(err)
		}
		if failed.ErrorCode != "STREAM_CANCELLED" {
			t.Fatalf("expected STREAM_CANCELLED, got %+v", failed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for STREAM_CANCELLED event")
	}
}
