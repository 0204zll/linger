package native

import (
	"bufio"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestModelStreamStopsReadingOversizedLineBeforeNewline(t *testing.T) {
	for _, limit := range []int{10, 30, 32} {
		r, w := io.Pipe()
		// Keep the producer open after the first excess byte.
		timeout := time.AfterFunc(2*time.Second, func() { _ = w.CloseWithError(context.DeadlineExceeded) })
		go func() {
			_, _ = io.WriteString(w, strings.Repeat("x", limit+1))
		}()
		_, oversized, err := readModelStreamLine(bufio.NewReaderSize(r, 16), limit)
		stopped := timeout.Stop()
		_ = r.Close()
		_ = w.Close()
		if !stopped || !oversized || err != nil {
			t.Fatalf("limit %d: oversized=%v timeout=%v err=%v", limit, oversized, !stopped, err)
		}
	}
}

func TestModelStreamFrameBoundary(t *testing.T) {
	for _, limit := range []int{10, 30, 32} {
		for _, frame := range []string{strings.Repeat("x", limit), strings.Repeat("x", limit-1) + "\n", strings.Repeat("x", limit) + "\n"} {
			line, oversized, err := readModelStreamLine(bufio.NewReaderSize(strings.NewReader(frame), 16), limit)
			if err != nil || oversized != (len(frame) > limit) || (!oversized && string(line) != strings.TrimSuffix(frame, "\n")) {
				t.Fatalf("limit=%d frame=%q line=%q oversized=%v err=%v", limit, frame, line, oversized, err)
			}
		}
	}
}

func TestSessionCancelWatcherDisarmAndConcurrentRace(t *testing.T) {
	t.Run("disarm_before_cancel_prevents_callback", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		var ran atomic.Bool
		watcher := watchSessionCancel(ctx, func() {
			ran.Store(true)
		})
		if watcher.disarm() {
			t.Fatal("disarm() = true before cancel, want false")
		}
		cancel()
		time.Sleep(20 * time.Millisecond)
		if ran.Load() {
			t.Fatal("onCancel ran after disarm() returned false")
		}
	})

	t.Run("disarm_after_cancel_waits_for_teardown_completion", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		started := make(chan struct{})
		release := make(chan struct{})
		var finished atomic.Bool
		watcher := watchSessionCancel(ctx, func() {
			close(started)
			<-release
			finished.Store(true)
		})
		cancel()
		<-started

		disarmDone := make(chan bool, 1)
		go func() {
			disarmDone <- watcher.disarm()
		}()
		select {
		case got := <-disarmDone:
			t.Fatalf("disarm returned early (%v) while teardown was still running", got)
		case <-time.After(30 * time.Millisecond):
		}
		close(release)
		select {
		case triggered := <-disarmDone:
			if !triggered || !finished.Load() {
				t.Fatalf("disarm=(%v), finished=%v, want (true, true)", triggered, finished.Load())
			}
		case <-time.After(3 * time.Second):
			t.Fatal("disarm did not return after teardown finished")
		}
	})

	t.Run("concurrent_cancel_and_disarm_invariant", func(t *testing.T) {
		for range 200 {
			ctx, cancel := context.WithCancel(t.Context())
			var finished atomic.Bool
			watcher := watchSessionCancel(ctx, func() {
				time.Sleep(100 * time.Microsecond)
				finished.Store(true)
			})
			go cancel()
			triggered := watcher.disarm()
			if triggered {
				if !finished.Load() {
					t.Fatal("disarm returned true before onCancel completed")
				}
			} else {
				// If disarm won, onCancel must never execute even after cancel runs.
				time.Sleep(500 * time.Microsecond)
				if finished.Load() {
					t.Fatal("onCancel executed despite disarm returning false")
				}
			}
		}
	})
}

type fakePooledSession struct {
	id      int
	alive   atomic.Bool
	stopped atomic.Bool
	stopLag time.Duration
}

func (f *fakePooledSession) stop() {
	if f.stopLag > 0 {
		time.Sleep(f.stopLag)
	}
	f.alive.Store(false)
	f.stopped.Store(true)
}

func TestModelSessionPoolCancelAtTurnEndDoesNotKillNextTurn(t *testing.T) {
	var pool modelSessionPool[*fakePooledSession]
	var nextID atomic.Int32
	cfg := modelSessionPoolConfig[*fakePooledSession]{
		idle:     time.Minute,
		maxProcs: 2,
		busyErr:  errors.New("busy"),
		alive:    func(s *fakePooledSession) bool { return s != nil && s.alive.Load() },
		stop:     func(s *fakePooledSession) { s.stop() },
	}
	defer pool.close(cfg.stop)

	startFn := func() (*fakePooledSession, error) {
		s := &fakePooledSession{id: int(nextID.Add(1)), stopLag: 25 * time.Millisecond}
		s.alive.Store(true)
		return s, nil
	}

	// Turn 1: context cancels right at turn end while teardown takes 25ms.
	entry1, err := pool.acquire(cfg, "sess-1", "", "sig-1", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	ctx1, cancel1 := context.WithCancel(t.Context())
	watcher := watchSessionCancel(ctx1, entry1.session.stop)
	cancel1()
	// Wait until watcher triggers, then disarm before releasing.
	cancelTriggered := watcher.disarm()
	if !cancelTriggered {
		// Cancellation may not have reached AfterFunc yet in rare scheduling; wait via direct stop.
		cancelTriggered = ctx1.Err() != nil
	}
	retained1, inst1 := pool.release(cfg, entry1, cancelTriggered, nil)
	if retained1 || inst1 != "" {
		t.Fatalf("turn 1 retained=(%v,%q), want (false, \"\")", retained1, inst1)
	}
	if !entry1.session.stopped.Load() {
		t.Fatal("turn 1 session was not stopped before release returned")
	}

	// Turn 2 must acquire a brand-new live session that survives undisturbed.
	entry2, err := pool.acquire(cfg, "sess-1", "", "sig-1", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	if entry2.session.id == entry1.session.id {
		t.Fatalf("turn 2 reused retired session %d", entry2.session.id)
	}
	retained2, inst2 := pool.release(cfg, entry2, false, nil)
	if !retained2 || inst2 == "" || !entry2.session.alive.Load() {
		t.Fatalf("turn 2 retained=(%v,%q) alive=%v, want live retained session", retained2, inst2, entry2.session.alive.Load())
	}
}

func TestModelSessionPoolLRUEvictionMismatchAndCloseRace(t *testing.T) {
	var pool modelSessionPool[*fakePooledSession]
	var nextID atomic.Int32
	cfg := modelSessionPoolConfig[*fakePooledSession]{
		idle:     50 * time.Millisecond,
		maxProcs: 2,
		busyErr:  errors.New("busy"),
		alive:    func(s *fakePooledSession) bool { return s != nil && s.alive.Load() },
		stop:     func(s *fakePooledSession) { s.stop() },
	}
	defer pool.close(cfg.stop)

	startFn := func() (*fakePooledSession, error) {
		s := &fakePooledSession{id: int(nextID.Add(1))}
		s.alive.Store(true)
		return s, nil
	}

	// Populate 2 idle sessions, then acquire a 3rd to evict the oldest idle (s1).
	e1, err := pool.acquire(cfg, "s1", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	ret1, inst1 := pool.release(cfg, e1, false, nil)
	if !ret1 || inst1 == "" {
		t.Fatalf("s1 release = (%v,%q)", ret1, inst1)
	}
	time.Sleep(5 * time.Millisecond)

	e2, err := pool.acquire(cfg, "s2", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	ret2, inst2 := pool.release(cfg, e2, false, nil)
	if !ret2 || inst2 == "" {
		t.Fatalf("s2 release = (%v,%q)", ret2, inst2)
	}

	// Wrong expected instance ID fails fast without evicting s2.
	if _, err := pool.acquire(cfg, "s2", "wrong-id", "sig", "", nil, startFn); !errors.Is(err, ErrModelSessionMismatch) {
		t.Fatalf("mismatch err = %v, want ErrModelSessionMismatch", err)
	}
	if !e2.session.alive.Load() {
		t.Fatal("mismatch check unexpectedly stopped s2")
	}

	// 3rd session evicts s1 (oldest idle) and keeps s2.
	e3, err := pool.acquire(cfg, "s3", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	pool.release(cfg, e3, false, nil)
	if !e1.session.stopped.Load() {
		t.Fatal("expected oldest idle session s1 to be LRU-evicted")
	}
	if !e2.session.alive.Load() {
		t.Fatal("expected newer idle session s2 to survive LRU eviction")
	}

	// Close racing with in-flight start stops the started session and returns Canceled.
	startEntered := make(chan struct{})
	releaseStart := make(chan struct{})
	var racedSession *fakePooledSession
	var wg sync.WaitGroup
	wg.Add(1)
	var raceErr error
	go func() {
		defer wg.Done()
		_, raceErr = pool.acquire(cfg, "s-race", "", "sig", "", nil, func() (*fakePooledSession, error) {
			close(startEntered)
			<-releaseStart
			racedSession = &fakePooledSession{id: 99}
			racedSession.alive.Store(true)
			return racedSession, nil
		})
	}()
	<-startEntered
	pool.close(cfg.stop)
	close(releaseStart)
	wg.Wait()
	if !errors.Is(raceErr, context.Canceled) {
		t.Fatalf("close-during-start err = %v, want context.Canceled", raceErr)
	}
	if racedSession == nil || !racedSession.stopped.Load() {
		t.Fatal("expected session started during Close() to be stopped immediately")
	}
}

func TestOutputLimitTrackerCapsAndBlankRun(t *testing.T) {
	// Byte cap truncates cleanly on a UTF-8 boundary and triggers overflow.
	tracker := newOutputLimitTracker(5, 0, 10)
	if tracker.observe("ab") {
		t.Fatal("unexpected overflow on first chunk")
	}
	// Multi-byte emoji (4 bytes) exceeds remaining 3 bytes.
	if !tracker.observe("\U0001F600z") {
		t.Fatal("expected byte cap overflow")
	}
	if tracker.text() != "ab" {
		t.Fatalf("partial text = %q, want %q (no split UTF-8 rune)", tracker.text(), "ab")
	}

	// Whitespace run inside a single chunk followed by non-space still triggers blankStop.
	blankTracker := newOutputLimitTracker(1024, 0, 8)
	if !blankTracker.observe(strings.Repeat(" ", 8) + "x") {
		t.Fatal("expected blank run overflow even when followed by non-space in same chunk")
	}
	if !blankTracker.blankStop {
		t.Fatal("expected blankStop=true")
	}

	// Partial-only mode caps stored partial bytes without triggering overflow until maxChars.
	partialTracker := newPartialOutputLimitTracker(4, 10, 100)
	if partialTracker.observe("123456") {
		t.Fatal("partial-only tracker must not overflow on partial buffer cap alone")
	}
	if partialTracker.text() != "1234" {
		t.Fatalf("partial text = %q, want 1234", partialTracker.text())
	}
	if !partialTracker.observe("78901") {
		t.Fatal("expected maxChars overflow on 11th rune")
	}

	// Exact 1 MiB fits within modelSessionMaxBuffer; 1 MiB + 1 byte overflows
	// inside the session tracker so oversized replies retire the resident session.
	if ModelSessionMaxBuffer != 1<<20 || modelSessionMaxBuffer != ModelSessionMaxBuffer {
		t.Fatalf("ModelSessionMaxBuffer=%d modelSessionMaxBuffer=%d, want %d", ModelSessionMaxBuffer, modelSessionMaxBuffer, 1<<20)
	}
	exactLimit := newOutputLimitTracker(modelSessionMaxBuffer, 0, 0)
	if exactLimit.observe(strings.Repeat("x", ModelSessionMaxBuffer)) {
		t.Fatal("exact 1 MiB reply unexpectedly overflowed modelSessionMaxBuffer")
	}
	if !exactLimit.observe("y") {
		t.Fatal("1 MiB + 1 byte reply must overflow modelSessionMaxBuffer")
	}
}

func TestModelSessionPoolIdleTimerSurvivesActiveSiblingTurn(t *testing.T) {
	var pool modelSessionPool[*fakePooledSession]
	var nextID atomic.Int32
	cfg := modelSessionPoolConfig[*fakePooledSession]{
		idle:     60 * time.Millisecond,
		maxProcs: 4,
		busyErr:  errors.New("busy"),
		alive:    func(s *fakePooledSession) bool { return s != nil && s.alive.Load() },
		stop:     func(s *fakePooledSession) { s.stop() },
	}
	defer pool.close(cfg.stop)

	startFn := func() (*fakePooledSession, error) {
		s := &fakePooledSession{id: int(nextID.Add(1))}
		s.alive.Store(true)
		return s, nil
	}

	// Seed two idle sessions: A and B.
	eA, err := pool.acquire(cfg, "sess-a", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	pool.release(cfg, eA, false, nil)

	eB, err := pool.acquire(cfg, "sess-b", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	pool.release(cfg, eB, false, nil)

	// Re-acquire existing session A and also start a brand-new session C; hold
	// both busy past the idle TTL. Idle session B must still expire on schedule.
	eA2, err := pool.acquire(cfg, "sess-a", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}
	eC, err := pool.acquire(cfg, "sess-c", "", "sig", "", nil, startFn)
	if err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for !eB.session.stopped.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !eB.session.stopped.Load() {
		t.Fatal("idle session B was not evicted while sibling sessions A and C remained busy")
	}
	if !eA2.session.alive.Load() || !eC.session.alive.Load() {
		t.Fatalf("active sibling sessions were disturbed: A.alive=%v C.alive=%v", eA2.session.alive.Load(), eC.session.alive.Load())
	}
	if got := pool.count(); got != 2 {
		t.Fatalf("pool count = %d, want 2 (A and C still active, B evicted)", got)
	}

	pool.release(cfg, eA2, false, nil)
	pool.release(cfg, eC, false, nil)
}
