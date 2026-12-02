package daemon

import (
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type trackedWelcomeTracker struct {
	mu            sync.Mutex
	active        int32
	maxConcurrent int32
	order         []string
	done          chan string
}

func (tr *trackedWelcomeTracker) run(name string, delay time.Duration) {
	cur := atomic.AddInt32(&tr.active, 1)
	for {
		prev := atomic.LoadInt32(&tr.maxConcurrent)
		if cur <= prev || atomic.CompareAndSwapInt32(&tr.maxConcurrent, prev, cur) {
			break
		}
	}
	tr.mu.Lock()
	tr.order = append(tr.order, name)
	tr.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	atomic.AddInt32(&tr.active, -1)
	tr.done <- name
}

type bootstrapLocalModelsFake struct {
	fakeLocalModels
	tracker         *trackedWelcomeTracker
	delay           time.Duration
	publish         func(wire.LocalModelsSnapshot)
	cached          atomic.Bool
	bootstrapCalled atomic.Int32
	refreshCalls    atomic.Int32
}

func (f *bootstrapLocalModelsFake) BootstrapDiskFastPath(context.Context) {
	f.bootstrapCalled.Add(1)
}

func (f *bootstrapLocalModelsFake) PublishCachedIfFresh(context.Context) bool {
	if !f.cached.Load() {
		return false
	}
	f.publish(wire.LocalModelsSnapshot{Available: true})
	return true
}

func (f *bootstrapLocalModelsFake) Refresh(context.Context) wire.LocalModelsSnapshot {
	f.refreshCalls.Add(1)
	f.tracker.run("models", f.delay)
	snap := wire.LocalModelsSnapshot{Available: true}
	f.publish(snap)
	f.cached.Store(true)
	return snap
}

type bootstrapLocalSpeechFake struct {
	fakeLocalSpeechLibrary
	tracker      *trackedWelcomeTracker
	delay        time.Duration
	publish      func(wire.LocalSpeechSnapshot)
	cached       atomic.Bool
	refreshCalls atomic.Int32
}

func (f *bootstrapLocalSpeechFake) PublishCachedIfFresh(context.Context) bool {
	if !f.cached.Load() {
		return false
	}
	f.publish(wire.LocalSpeechSnapshot{Available: true, Models: []wire.LocalSpeechModel{}})
	return true
}

func (f *bootstrapLocalSpeechFake) Refresh(context.Context) wire.LocalSpeechSnapshot {
	f.refreshCalls.Add(1)
	f.tracker.run("speech", f.delay)
	snap := wire.LocalSpeechSnapshot{Available: true, Models: []wire.LocalSpeechModel{}}
	f.publish(snap)
	f.cached.Store(true)
	return snap
}

type bootstrapLocalTtsFake struct {
	fakeLocalTtsLibrary
	tracker      *trackedWelcomeTracker
	delay        time.Duration
	publish      func(wire.LocalTtsSnapshot)
	cached       atomic.Bool
	refreshCalls atomic.Int32
}

func (f *bootstrapLocalTtsFake) PublishCachedIfFresh(context.Context) bool {
	if !f.cached.Load() {
		return false
	}
	f.publish(wire.LocalTtsSnapshot{Available: true, Models: []wire.LocalTtsModel{}})
	return true
}

func (f *bootstrapLocalTtsFake) Refresh(context.Context) wire.LocalTtsSnapshot {
	f.refreshCalls.Add(1)
	f.tracker.run("tts", f.delay)
	snap := wire.LocalTtsSnapshot{Available: true, Models: []wire.LocalTtsModel{}}
	f.publish(snap)
	f.cached.Store(true)
	return snap
}

func TestWelcomeBootstrapStaggersColdConnectAndSkipsPythonOnReconnect(t *testing.T) {
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	features := []string{serviceFeatureLocalModels, serviceFeatureLocalVoiceAsr, serviceFeatureLocalVoiceTts}

	tracker := &trackedWelcomeTracker{done: make(chan string, 16)}
	modelsFake := &bootstrapLocalModelsFake{tracker: tracker, delay: 25 * time.Millisecond}
	speechFake := &bootstrapLocalSpeechFake{tracker: tracker, delay: 25 * time.Millisecond}
	ttsFake := &bootstrapLocalTtsFake{tracker: tracker, delay: 25 * time.Millisecond}

	stream1Release := make(chan struct{})
	stream1 := &fakeStream{
		commands: []protocol.Command{
			{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1, ServiceFeatures: features},
			{Type: protocol.CommandRunnerReconciled, RunnerID: "computer-1", ConnectionEpoch: 1},
		},
		wait: stream1Release,
	}
	stream2Release := make(chan struct{})
	stream2 := &fakeStream{
		commands: []protocol.Command{
			{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 2, ServiceFeatures: features},
			{Type: protocol.CommandRunnerReconciled, RunnerID: "computer-1", ConnectionEpoch: 2},
		},
		wait: stream2Release,
	}
	cp := &sequenceControlPlane{streams: []*fakeStream{stream1, stream2}}

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      cp,
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		LocalModels:       modelsFake,
		LocalSpeech:       speechFake,
		LocalTts:          ttsFake,
		Owners:            []ComputerOwner{{TenantID: "tenant", OwnerActorID: "owner"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.welcomeRefreshStagger = 10 * time.Millisecond
	modelsFake.publish = d.PublishLocalModels
	speechFake.publish = d.PublishLocalSpeech
	ttsFake.publish = d.PublishLocalTts

	// Connection 1 (cold start): all 3 refresh sequentially (max concurrency = 1),
	// never spawning a 3-way parallel burst.
	conn1Done := make(chan error, 1)
	go func() { conn1Done <- d.runConnection(t.Context(), device) }()
	for range 3 {
		select {
		case <-tracker.done:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cold welcome staggered refreshes")
		}
	}
	close(stream1Release)
	if err := <-conn1Done; !errors.Is(err, io.EOF) {
		t.Fatalf("conn1 ended with %v", err)
	}

	if got := atomic.LoadInt32(&tracker.maxConcurrent); got != 1 {
		t.Fatalf("cold welcome maxConcurrent refreshes = %d, want 1 (sequential, no 3-way parallel storm)", got)
	}
	tracker.mu.Lock()
	order := append([]string(nil), tracker.order...)
	tracker.mu.Unlock()
	if len(order) != 3 || order[0] != "models" || order[1] != "speech" || order[2] != "tts" {
		t.Fatalf("unexpected cold welcome refresh order: %v", order)
	}
	if modelsFake.bootstrapCalled.Load() != 1 {
		t.Fatalf("expected BootstrapDiskFastPath called once on cold welcome, got %d", modelsFake.bootstrapCalled.Load())
	}

	// Connection 2 (reconnect with fresh cache): all 3 snapshots are republished
	// immediately with 0 Refresh invocations.
	conn2Done := make(chan error, 1)
	go func() { conn2Done <- d.runConnection(t.Context(), device) }()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var lm, ls, lt int
		for _, ev := range stream2.snapshotEvents() {
			switch ev.Type {
			case protocol.EventLocalModels:
				lm++
			case protocol.EventLocalSpeech:
				ls++
			case protocol.EventLocalTts:
				lt++
			}
		}
		if lm == 1 && ls == 1 && lt == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(stream2Release)
	if err := <-conn2Done; !errors.Is(err, io.EOF) {
		t.Fatalf("conn2 ended with %v", err)
	}

	var lm, ls, lt int
	for _, ev := range stream2.snapshotEvents() {
		switch ev.Type {
		case protocol.EventLocalModels:
			lm++
		case protocol.EventLocalSpeech:
			ls++
		case protocol.EventLocalTts:
			lt++
		}
	}
	if lm != 1 || ls != 1 || lt != 1 {
		t.Fatalf("reconnect snapshots published = (models:%d, speech:%d, tts:%d), want (1, 1, 1)", lm, ls, lt)
	}
	if modelsFake.refreshCalls.Load() != 1 || speechFake.refreshCalls.Load() != 1 || ttsFake.refreshCalls.Load() != 1 {
		t.Fatalf("reconnect triggered extra Refresh calls: models=%d speech=%d tts=%d (want 1 each from cold connect only)",
			modelsFake.refreshCalls.Load(), speechFake.refreshCalls.Load(), ttsFake.refreshCalls.Load())
	}
}
