package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPauseGateWaitResumeAndRevisionBump(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()

	// Fast path when unpaused does not block or bump revision.
	if _, resumed, err := gate.Wait(context.Background()); err != nil || resumed {
		t.Fatalf("unpaused Wait = (%v, %v), want (false, nil)", resumed, err)
	}
	if got := gate.Revision(); got != 0 {
		t.Fatalf("initial revision = %d, want 0", got)
	}

	// Pause blocks waiter until Resume, then bumps revision and returns resumed=true.
	gate.SetPaused(true)
	if !gate.IsPaused() {
		t.Fatal("expected IsPaused()=true")
	}
	done := make(chan struct{})
	var resumedFlag bool
	var waitErr error
	go func() {
		defer close(done)
		_, resumedFlag, waitErr = gate.Wait(context.Background())
	}()

	time.Sleep(25 * time.Millisecond)
	select {
	case <-done:
		t.Fatal("Wait returned early while still paused")
	default:
	}

	gate.SetPaused(false)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Wait did not unblock after Resume")
	}
	if waitErr != nil || !resumedFlag {
		t.Fatalf("Wait after Resume = (resumed=%v, err=%v), want (true, nil)", resumedFlag, waitErr)
	}
	if got := gate.Revision(); got != 1 {
		t.Fatalf("revision after Resume = %d, want 1", got)
	}
}

func TestPauseAwareBudgetExtendsAcrossPauseWithoutKillingSandbox(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(2 * time.Second)
	defer gate.Close()

	// Active budget is 100ms, pause lasts 180ms (> active budget).
	// The context MUST survive the pause and remain live after resume.
	ctx, cancel := pauseAwareBudgetContext(context.Background(), 100*time.Millisecond, 2*time.Second, gate)
	defer cancel()

	time.Sleep(20 * time.Millisecond)
	gate.SetPaused(true)
	time.Sleep(180 * time.Millisecond)
	if err := ctx.Err(); err != nil {
		t.Fatalf("context expired during pause: %v", err)
	}
	gate.SetPaused(false)

	// Right after resume, remaining active budget (~80ms) must still keep ctx alive.
	time.Sleep(15 * time.Millisecond)
	if err := ctx.Err(); err != nil {
		t.Fatalf("context expired immediately after resume: %v", err)
	}

	// Once remaining active budget finishes, context expires with DeadlineExceeded.
	select {
	case <-ctx.Done():
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			t.Fatalf("ctx.Err() = %v, want DeadlineExceeded", ctx.Err())
		}
	case <-time.After(1 * time.Second):
		t.Fatal("context did not expire after remaining active budget elapsed")
	}
}

func TestPauseGateEnforcesMaxPauseBudgetAndUnblocksOnCancel(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(60 * time.Millisecond)
	defer gate.Close()

	gate.SetPaused(true)
	_, resumed, err := gate.Wait(context.Background())
	if !errors.Is(err, errPauseBudgetExceeded) || resumed {
		t.Fatalf("Wait over maxPause = (resumed=%v, err=%v), want errPauseBudgetExceeded", resumed, err)
	}

	// Cancellation unblocks immediately.
	gate2 := newPauseGate(5 * time.Second)
	defer gate2.Close()
	gate2.SetPaused(true)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	_, resumed, err = gate2.Wait(ctx)
	if !errors.Is(err, context.Canceled) || resumed {
		t.Fatalf("Wait after cancel = (resumed=%v, err=%v), want context.Canceled", resumed, err)
	}
}

func TestSnapshotRowsInvalidateAllBumpsGenerationAndRejectsOldTokens(t *testing.T) {
	t.Parallel()
	var gen atomic.Uint64
	s := newSnapshotRows(&gen)
	s.record(windowRead{
		Snapshot: "snap-1",
		PID:      100,
		Window:   200,
		Tree:     "[1] AXButton \"Save\"\n",
	})
	if !s.hasBaseline(float64(100), float64(200)) {
		t.Fatal("expected recorded baseline")
	}
	beforeGen := gen.Load()
	s.invalidateAll()
	if gen.Load() <= beforeGen {
		t.Fatalf("expected generation bump after invalidateAll, before=%d after=%d", beforeGen, gen.Load())
	}
	if s.hasBaseline(float64(100), float64(200)) {
		t.Fatal("expected baseline cleared after invalidateAll")
	}
	if !s.staleWindowToken(map[string]any{"pid": float64(100), "window_id": float64(200), "element_token": "snap-1:1"}) {
		t.Fatal("expected pre-pause element_token to be treated as stale after invalidateAll")
	}
}

func TestCuaSessionBatchCallAbortsOnMidBatchPauseWithoutBlocking(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()

	var gen atomic.Uint64
	reads := newSnapshotRows(&gen)
	reads.record(windowRead{Snapshot: "snap-1", PID: 100, Window: 200, Tree: "[1] AXButton \"OK\"\n"})
	op := &operation{
		pauseGate: gate,
	}
	sess := &cuaSession{
		op:        op,
		snapshots: reads,
	}
	batchCtx := context.WithValue(context.Background(), cuaInternalInput{}, cuaBatchContext{journaled: true})

	// Case 1: Paused mid-batch -> must return errNotSent immediately without blocking on pauseGate.Wait.
	gate.SetPaused(true)
	start := time.Now()
	_, err := sess.call(batchCtx, "click", json.RawMessage(`{"pid":100,"window_id":200}`))
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("batch call blocked for %v while paused, want immediate abort", elapsed)
	}
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("mid-batch paused call err = %v, want COMPUTER_STALE_SNAPSHOT wrapping errNotSent", err)
	}
	if reads.hasBaseline(100, 200) {
		t.Fatal("expected snapshots invalidated on mid-batch pause abort")
	}

	// Case 2: Paused and resumed mid-batch -> revision advanced past lastPauseRev, must still abort without dispatching.
	reads.record(windowRead{Snapshot: "snap-2", PID: 100, Window: 200, Tree: "[1] AXButton \"OK\"\n"})
	gate.SetPaused(false)
	if gate.Revision() == sess.lastPauseRev.Load() {
		t.Fatalf("expected gate revision (%d) to advance past lastPauseRev (%d)", gate.Revision(), sess.lastPauseRev.Load())
	}
	_, err = sess.call(batchCtx, "click", json.RawMessage(`{"pid":100,"window_id":200}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("mid-batch resumed call err = %v, want COMPUTER_STALE_SNAPSHOT wrapping errNotSent", err)
	}
	if reads.hasBaseline(100, 200) {
		t.Fatal("expected snapshots invalidated on mid-batch revision-change abort")
	}
}
