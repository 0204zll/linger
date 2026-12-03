package localtools

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMacDelayedFocusRestoreAndBackgroundBatchEfficiency(t *testing.T) {
	windowViewDelay = 0
	t.Cleanup(func() { windowViewDelay = 100 * time.Millisecond })

	origActivate := activateAppPID
	t.Cleanup(func() { activateAppPID = origActivate })

	// 1. Delayed self-activation: at T+0ms after click, frontmost is still 100;
	//    after finishInput's readback, target pid 42 stole frontmost -> restored to 100.
	var restored []int
	activateAppPID = func(_ context.Context, pid int) { restored = append(restored, pid) }
	marker := filepath.Join(t.TempDir(), "delayed.jsonl")
	c := cuaFixtureSession(t, "window-view", marker)
	stubFront(t, 100, 100, 42)
	if _, err := c.call(t.Context(), "click", json.RawMessage(`{"pid":42,"window_id":7,"x":10,"y":20}`)); err != nil {
		t.Fatalf("background click failed: %v", err)
	}
	if len(restored) != 1 || restored[0] != 100 {
		t.Fatalf("expected delayed self-activation to restore pid 100 once, got %v", restored)
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}

	// 2. If user switched to third-party app 99 instead of target 42, never steal focus back.
	restored = nil
	marker = filepath.Join(t.TempDir(), "user-switched.jsonl")
	c = cuaFixtureSession(t, "window-view", marker)
	stubFront(t, 100, 100, 99)
	if _, err := c.call(t.Context(), "click", json.RawMessage(`{"pid":42,"window_id":7,"x":10,"y":20}`)); err != nil {
		t.Fatalf("background click failed: %v", err)
	}
	if len(restored) != 0 {
		t.Fatalf("must not fight user switch to pid 99, restored=%v", restored)
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}

	// 3. Multi-step background run_actions checks desktop/permissions once across
	//    steps 1..N and captures/restores frontmost focus at batch boundaries.
	restored = nil
	desktopChecks := 0
	frontProbes := 0
	marker = filepath.Join(t.TempDir(), "batch.jsonl")
	c = cuaFixtureSession(t, "window-view", marker)
	origFront := frontmostPID
	t.Cleanup(func() { frontmostPID = origFront })
	frontSeq := []int{100, 100, 42}
	frontmostPID = func(context.Context) (int, error) {
		frontProbes++
		idx := frontProbes - 1
		if idx >= len(frontSeq) {
			idx = len(frontSeq) - 1
		}
		return frontSeq[idx], nil
	}
	c.desktopCheck = func() error {
		desktopChecks++
		return nil
	}
	batchArgs := json.RawMessage(`{"actions":[` +
		`{"tool":"click","pid":42,"window_id":7,"x":10,"y":10},` +
		`{"tool":"click","pid":42,"window_id":7,"x":20,"y":20},` +
		`{"tool":"click","pid":42,"window_id":7,"x":30,"y":30},` +
		`{"tool":"click","pid":42,"window_id":7,"x":40,"y":40}` +
		`]}`)
	if _, err := c.call(t.Context(), "run_actions", batchArgs); err != nil {
		t.Fatalf("background run_actions failed: %v", err)
	}
	// Step 0 + trailing get_window_state = 2 desktopChecks (not 5).
	if desktopChecks != 2 {
		t.Fatalf("expected 2 desktop checks (step 0 + final read), got %d", desktopChecks)
	}
	// Before batch (1) + post-loop (1) + post-read defer (1) = 3 probes (not 8).
	if frontProbes != 3 {
		t.Fatalf("expected 3 frontmost probes for 4-step background batch, got %d", frontProbes)
	}
	if len(restored) != 1 || restored[0] != 100 {
		t.Fatalf("expected batch post-read delayed focus restore to pid 100, got %v", restored)
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}

	// 4. Foreground/keyboard run_actions batches MUST keep running desktopCheck
	//    on every step (so a lock screen mid-batch refuses step 2 pre-dispatch).
	desktopChecks = 0
	marker = filepath.Join(t.TempDir(), "fg-batch.jsonl")
	c = cuaFixtureSession(t, "window-view", marker)
	stubFront(t, 42)
	c.desktopCheck = func() error {
		desktopChecks++
		if desktopChecks >= 2 {
			return errDesktopLocked
		}
		return nil
	}
	fgBatch := json.RawMessage(`{"actions":[` +
		`{"tool":"hotkey","pid":42,"keys":["cmd","f"]},` +
		`{"tool":"press_key","pid":42,"key":"return"}` +
		`]}`)
	res, err := c.call(t.Context(), "run_actions", fgBatch)
	if err != nil || !failed(res) || !strings.Contains(string(res), "COMPUTER_DESKTOP_LOCKED") || desktopChecks < 2 {
		t.Fatalf("expected step 2 foreground batch to refuse on COMPUTER_DESKTOP_LOCKED, res=%s err=%v checks=%d", res, err, desktopChecks)
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}

	// 5. If step 0 of a background run_actions batch is refused pre-dispatch
	//    (by real errDesktopLocked or by a non-errNotSent refusal such as
	//    requirePermissions), deferred restoreFocusIfStolen must not run.
	restored = nil
	marker = filepath.Join(t.TempDir(), "refused-batch.jsonl")
	c = cuaFixtureSession(t, "window-view", marker)
	stubFront(t, 100, 42)
	c.desktopCheck = func() error {
		return errDesktopLocked
	}
	if _, err := c.call(t.Context(), "run_actions", batchArgs); err == nil || !strings.Contains(err.Error(), "COMPUTER_DESKTOP_LOCKED") {
		t.Fatalf("expected step 0 refusal, got err=%v", err)
	}
	if len(restored) != 0 {
		t.Fatalf("must not restore focus when zero batch steps were dispatched, restored=%v", restored)
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}

	// 6. Non-errNotSent pre-dispatch refusal (COMPUTER_PERMISSION_REQUIRED) must
	//    also keep batchDispatched=false and skip deferred restoreFocusIfStolen.
	restored = nil
	marker = filepath.Join(t.TempDir(), "perm-refused-batch.jsonl")
	c = cuaFixtureSession(t, "wrong-permission-owner", marker)
	stubFront(t, 100, 42)
	if _, err := c.call(t.Context(), "run_actions", batchArgs); err == nil || !strings.Contains(err.Error(), "COMPUTER_PERMISSION_REQUIRED") {
		t.Fatalf("expected step 0 COMPUTER_PERMISSION_REQUIRED refusal, got err=%v", err)
	}
	if len(restored) != 0 {
		t.Fatalf("must not restore focus after non-errNotSent permission refusal, restored=%v", restored)
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}
}
