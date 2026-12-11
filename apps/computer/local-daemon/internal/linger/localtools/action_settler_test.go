package localtools

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestActionSettlerAppAndWindowMaxAndLockFreeWait(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var mu sync.Mutex
	s := &actionSettler{
		nowFn: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	// Cmd+S on window 10 records an app-level 300ms settle deadline.
	s.DeferApp(42, 300*time.Millisecond)
	// A smaller window-level deadline on newly spawned sheet window 20 must not
	// shadow the app-level deadline (Trap #9).
	s.DeferWindow(42, 20, 50*time.Millisecond)
	advance(100 * time.Millisecond)

	if rem := s.Remaining(42, 20); rem != 200*time.Millisecond {
		t.Fatalf("Remaining(42, 20) = %v, want 200ms", rem)
	}

	var slept []time.Duration
	sleep := func(_ context.Context, d time.Duration) error {
		// Verify s.mu is NOT held while sleeping by calling DeferWindow from inside sleep.
		s.DeferWindow(99, 1, 10*time.Millisecond)
		slept = append(slept, d)
		advance(d)
		return nil
	}
	if err := s.Wait(t.Context(), 42, 20, sleep, nil); err != nil {
		t.Fatalf("Wait failed: %v", err)
	}
	if len(slept) != 1 || slept[0] != 200*time.Millisecond {
		t.Fatalf("slept = %v, want [200ms]", slept)
	}
	// Second wait on the same target should be a 0ms no-op.
	if err := s.Wait(t.Context(), 42, 20, sleep, nil); err != nil {
		t.Fatalf("second Wait failed: %v", err)
	}
	if len(slept) != 1 {
		t.Fatalf("second Wait should not sleep, got %v", slept)
	}
}

func TestActionSettlerEarlyReadyExitsBeforeFullDeadline(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	s := &actionSettler{nowFn: func() time.Time { return now }}
	s.DeferApp(42, 300*time.Millisecond)

	checks := 0
	var totalSlept time.Duration
	sleep := func(_ context.Context, d time.Duration) error {
		totalSlept += d
		now = now.Add(d)
		return nil
	}
	earlyReady := func(_ context.Context) bool {
		checks++
		return checks >= 3 // ready after 2 * 25ms = 50ms
	}
	if err := s.Wait(t.Context(), 42, 0, sleep, earlyReady); err != nil {
		t.Fatalf("Wait failed: %v", err)
	}
	if totalSlept != 50*time.Millisecond {
		t.Fatalf("totalSlept = %v, want 50ms early exit", totalSlept)
	}
	if rem := s.Remaining(42, 0); rem != 0 {
		t.Fatalf("deadline should be cleared after early exit, remaining=%v", rem)
	}
}

func TestActionSettlerPreservesNewerDeadlineDuringWait(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var mu sync.Mutex
	s := &actionSettler{
		nowFn: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	}
	s.DeferApp(42, 100*time.Millisecond)

	sleep := func(_ context.Context, d time.Duration) error {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
		// A concurrent action extends the deadline while Wait is sleeping.
		s.DeferApp(42, 250*time.Millisecond)
		return nil
	}
	if err := s.Wait(t.Context(), 42, 0, sleep, nil); err != nil {
		t.Fatalf("Wait failed: %v", err)
	}
	if rem := s.Remaining(42, 0); rem != 250*time.Millisecond {
		t.Fatalf("newer concurrent deadline was clobbered: remaining=%v, want 250ms", rem)
	}
}
