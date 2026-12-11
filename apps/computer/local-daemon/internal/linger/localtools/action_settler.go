package localtools

import (
	"context"
	"sync"
	"time"
)

type settlerWindowKey struct {
	pid      int
	windowID uint32
}

// actionSettler tracks deferred post-action settle deadlines per process and
// per window across macOS, Windows, and Linux so reads wait only for the
// remaining unelapsed delta (and never hold any lock while sleeping).
//
// For keyed waits, Wait(pid, wid) takes max(appDeadline[pid], winDeadline[pid, wid])
// so app-level actions such as Cmd+S or launch_app properly settle newly spawned
// sheets or modal windows belonging to the same pid.
type actionSettler struct {
	mu           sync.Mutex
	nowFn        func() time.Time
	deadline     time.Time
	appDeadlines map[int]time.Time
	winDeadlines map[settlerWindowKey]time.Time
}

func (s *actionSettler) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn()
	}
	return time.Now()
}

// deferSettle records a global settle deadline for Linux active-window reads.
func (s *actionSettler) deferSettle(duration time.Duration) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if duration <= 0 {
		s.deadline = time.Time{}
		return
	}
	target := s.now().Add(duration)
	if target.After(s.deadline) {
		s.deadline = target
	}
}

// wait sleeps for the remaining global settle deadline without holding s.mu.
func (s *actionSettler) wait(ctx context.Context, sleep func(context.Context, time.Duration) error) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	deadline := s.deadline
	s.deadline = time.Time{}
	s.mu.Unlock()
	if deadline.IsZero() {
		return nil
	}
	remaining := deadline.Sub(s.now())
	if remaining <= 0 {
		return nil
	}
	return sleep(ctx, remaining)
}

// DeferApp records an app-level settle deadline for pid (keyed as (pid, 0)) so
// reading any existing or newly spawned window of pid honors the settle window.
func (s *actionSettler) DeferApp(pid int, duration time.Duration) {
	if s == nil || pid <= 0 || duration <= 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.appDeadlines == nil {
		s.appDeadlines = map[int]time.Time{}
	}
	target := s.now().Add(duration)
	if target.After(s.appDeadlines[pid]) {
		s.appDeadlines[pid] = target
	}
}

// DeferWindow records a window-level settle deadline for (pid, windowID). When
// windowID is 0, it falls back to DeferApp.
func (s *actionSettler) DeferWindow(pid int, windowID uint32, duration time.Duration) {
	if s == nil || pid <= 0 || duration <= 0 {
		return
	}
	if windowID == 0 {
		s.DeferApp(pid, duration)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.winDeadlines == nil {
		s.winDeadlines = map[settlerWindowKey]time.Time{}
	}
	key := settlerWindowKey{pid: pid, windowID: windowID}
	target := s.now().Add(duration)
	if target.After(s.winDeadlines[key]) {
		s.winDeadlines[key] = target
	}
}

// Remaining returns the unelapsed settle duration for (pid, windowID) computed
// as max(appDeadline[pid], winDeadline[pid, windowID]) - now.
func (s *actionSettler) Remaining(pid int, windowID uint32) time.Duration {
	if s == nil || pid <= 0 {
		return 0
	}
	s.mu.Lock()
	target := s.effectiveDeadlineLocked(pid, windowID)
	s.mu.Unlock()
	if target.IsZero() {
		return 0
	}
	remaining := target.Sub(s.now())
	if remaining <= 0 {
		return 0
	}
	return remaining
}

func (s *actionSettler) effectiveDeadlineLocked(pid int, windowID uint32) time.Time {
	var target time.Time
	if s.appDeadlines != nil {
		target = s.appDeadlines[pid]
	}
	if windowID > 0 && s.winDeadlines != nil {
		if winTarget := s.winDeadlines[settlerWindowKey{pid: pid, windowID: windowID}]; winTarget.After(target) {
			target = winTarget
		}
	}
	return target
}

func (s *actionSettler) clearUpToLocked(pid int, windowID uint32, consumed time.Time) {
	if s.appDeadlines != nil {
		if cur, ok := s.appDeadlines[pid]; ok && !cur.After(consumed) {
			delete(s.appDeadlines, pid)
		}
	}
	if windowID > 0 && s.winDeadlines != nil {
		key := settlerWindowKey{pid: pid, windowID: windowID}
		if cur, ok := s.winDeadlines[key]; ok && !cur.After(consumed) {
			delete(s.winDeadlines, key)
		}
	}
}

const settlerEarlyPollInterval = 25 * time.Millisecond

// Wait sleeps without holding any lock for max(appDeadline[pid], winDeadline[pid, windowID]).
// If earlyReady is non-nil and returns true between bounded poll slices, Wait
// exits early without burning the remaining settle budget.
func (s *actionSettler) Wait(
	ctx context.Context,
	pid int,
	windowID uint32,
	sleep func(context.Context, time.Duration) error,
	earlyReady func(context.Context) bool,
) error {
	if s == nil || pid <= 0 {
		return nil
	}
	if sleep == nil {
		sleep = sleepContext
	}
	s.mu.Lock()
	target := s.effectiveDeadlineLocked(pid, windowID)
	s.mu.Unlock()
	if target.IsZero() {
		return nil
	}
	for {
		remaining := target.Sub(s.now())
		if remaining <= 0 {
			s.mu.Lock()
			s.clearUpToLocked(pid, windowID, target)
			s.mu.Unlock()
			return nil
		}
		if earlyReady != nil && earlyReady(ctx) {
			s.mu.Lock()
			s.clearUpToLocked(pid, windowID, target)
			s.mu.Unlock()
			return nil
		}
		step := remaining
		if earlyReady != nil && step > settlerEarlyPollInterval {
			step = settlerEarlyPollInterval
		}
		if err := sleep(ctx, step); err != nil {
			return err
		}
		if earlyReady == nil {
			s.mu.Lock()
			s.clearUpToLocked(pid, windowID, target)
			s.mu.Unlock()
			return nil
		}
	}
}
