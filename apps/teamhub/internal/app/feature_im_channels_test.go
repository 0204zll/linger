package app

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

func TestCollectIMChannelWakeRooms(t *testing.T) {
	rooms, reconcile := collectIMChannelWakeRooms([]realtime.Event{
		{Topic: "room:room_a", Kind: "room.event", ResourceID: "ev_1", Sequence: 1},
		{Topic: "room:room_a", Kind: "room.event", ResourceID: "ev_2", Sequence: 2},
		{Topic: "room:room_b", Kind: "room.event", ResourceID: "ev_3", Sequence: 1},
		{Topic: "room:room_draft", Kind: "message.draft.changed", ResourceID: "d_1", Revision: 1},
		{Topic: "tenant:ten_1", Kind: "invalidate.room", ResourceID: "room_c", Sequence: 3},
	})
	if reconcile {
		t.Fatal("expected reconcile=false")
	}
	if !reflect.DeepEqual(rooms, []string{"room_a", "room_b"}) {
		t.Fatalf("rooms = %v, want [room_a room_b]", rooms)
	}

	rooms, reconcile = collectIMChannelWakeRooms([]realtime.Event{
		{Topic: "room:room_a", Kind: "room.event", ResourceID: "ev_1", Sequence: 1},
		{Topic: realtime.HumanEventsTopic, Kind: realtime.ReconcileKind},
	})
	if !reconcile || len(rooms) != 0 {
		t.Fatalf("expected reconcile=true with empty rooms, got rooms=%v reconcile=%t", rooms, reconcile)
	}
}

func TestDriveIMChannelWakesFollowsBrokerRoomEventsAndReconcile(t *testing.T) {
	broker := realtime.NewBroker(8)
	sub := broker.Subscribe(realtime.HumanEventsTopic)
	defer sub.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	wokenRooms := make(chan string, 4)
	wokenAll := make(chan struct{}, 2)
	done := make(chan struct{})
	go func() {
		defer close(done)
		driveIMChannelWakes(
			ctx,
			sub,
			func(_ context.Context, roomID string) { wokenRooms <- roomID },
			func(_ context.Context) { wokenAll <- struct{}{} },
		)
	}()

	// Non-room events on HumanEventsTopic must not trigger room wakes.
	broker.Publish(realtime.Event{Topic: "tenant:ten_1", Kind: "invalidate.computers", ResourceID: "ten_1"})
	// Committed Room events arrive with Kind "room.event" and must wake immediately.
	broker.Publish(realtime.Event{Topic: "room:room_wx", Kind: "room.event", ResourceID: "ev_1", Sequence: 4})

	select {
	case roomID := <-wokenRooms:
		if roomID != "room_wx" {
			t.Fatalf("woke room %q, want room_wx", roomID)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for room.event wake")
	}

	// LISTEN reconnect publishes ReconcileKind on HumanEventsTopic and must trigger wakeAll.
	broker.PublishAll()
	select {
	case <-wokenAll:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for reconcile wakeAll")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("wake loop did not exit on context cancel")
	}
}
