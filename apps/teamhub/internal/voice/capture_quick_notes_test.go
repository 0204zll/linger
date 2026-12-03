package voice

import (
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
)

func TestCaptureQuickNotesRetrySchedule(t *testing.T) {
	if got := (CaptureQuickNotesArgs{}).InsertOpts().MaxAttempts; got != 4 {
		t.Fatalf("MaxAttempts=%d want 4", got)
	}
	worker := &captureQuickNotesWorker{}
	cases := []struct {
		attempt int
		want    time.Duration
	}{
		{attempt: 1, want: time.Second},
		{attempt: 2, want: 10 * time.Second},
		{attempt: 3, want: 20 * time.Second},
		{attempt: 4, want: 20 * time.Second},
	}
	for _, tc := range cases {
		if got := captureQuickNotesRetryDelay(tc.attempt); got != tc.want {
			t.Fatalf("attempt %d delay=%s want %s", tc.attempt, got, tc.want)
		}
		job := &river.Job[CaptureQuickNotesArgs]{JobRow: &rivertype.JobRow{Attempt: tc.attempt}}
		delay := time.Until(worker.NextRetry(job))
		if delay < tc.want-200*time.Millisecond || delay > tc.want+200*time.Millisecond {
			t.Fatalf("attempt %d NextRetry delay=%s want ~%s", tc.attempt, delay, tc.want)
		}
	}
}
