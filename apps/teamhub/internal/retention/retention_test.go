package retention

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSweepReportsContextBeforeStartingRule(t *testing.T) {
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, release := context.WithDeadline(context.Background(), time.Unix(1, 0))
	defer release()
	for _, tc := range []struct {
		ctx  context.Context
		want error
	}{{canceled, context.Canceled}, {expired, context.DeadlineExceeded}} {
		t.Run(tc.want.Error(), func(t *testing.T) {
			rule := Rule{Table: "pending", Delete: func(*store.Queries, context.Context, int32) (int64, error) {
				t.Fatal("called delete after context ended")
				return 0, nil
			}}
			if err := NewSweeper(nil, []Rule{rule}).Sweep(tc.ctx); !errors.Is(err, tc.want) {
				t.Fatalf("Sweep returned %v, want %v", err, tc.want)
			}
		})
	}
}

func TestSweepPreservesEarlierFailureWhenCanceledBetweenBatches(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	earlier := errors.New("delete failed")
	calls := 0
	rules := []Rule{
		{Table: "failed", Delete: func(*store.Queries, context.Context, int32) (int64, error) { return 0, earlier }},
		{Table: "backlog", Delete: func(_ *store.Queries, _ context.Context, limit int32) (int64, error) {
			calls++
			cancel()
			return int64(limit), nil
		}},
		{Table: "later", Delete: func(*store.Queries, context.Context, int32) (int64, error) {
			t.Fatal("called a later rule after cancellation")
			return 0, nil
		}},
	}
	err := NewSweeper(nil, rules).Sweep(ctx)
	if calls != 1 || !errors.Is(err, earlier) || !errors.Is(err, context.Canceled) {
		t.Fatalf("backlog calls = %d, error = %v, want one call and both errors", calls, err)
	}
}

func TestSweepCancellationAfterLastShortBatch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rule := Rule{Table: "complete", Delete: func(*store.Queries, context.Context, int32) (int64, error) {
		cancel()
		return 0, nil
	}}
	if err := NewSweeper(nil, []Rule{rule}).Sweep(ctx); err != nil {
		t.Fatalf("completed sweep returned %v", err)
	}
}
