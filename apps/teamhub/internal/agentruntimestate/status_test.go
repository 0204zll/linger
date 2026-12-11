package agentruntimestate

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type activityLookup struct {
	store.DBTX
	latest string
	err    error
}

func (lookup activityLookup) QueryRow(context.Context, string, ...any) pgx.Row { return lookup }

func (lookup activityLookup) Scan(dest ...any) error {
	*dest[0].(*string) = lookup.latest
	return lookup.err
}

func TestPresentationActivityLifecycleConflicts(t *testing.T) {
	for _, tc := range []struct {
		latest string
		next   string
		err    error
		want   error
	}{
		{"", "activity.started", pgx.ErrNoRows, nil},
		{"activity.started", "activity.started", nil, ErrPresentationActivityLifecycle},
		{"", "activity.updated", pgx.ErrNoRows, ErrPresentationActivityLifecycle},
		{"activity.finished", "activity.finished", nil, ErrPresentationActivityLifecycle},
		{"activity.updated", "activity.finished", nil, nil},
		{"", "activity.updated", context.Canceled, context.Canceled},
		{"activity.finished", "activity.updated", context.Canceled, context.Canceled},
	} {
		queries := store.New(activityLookup{latest: tc.latest, err: tc.err})
		got := validatePresentationActivityLifecycle(t.Context(), queries, "run", normalizedPresentationEvent{EventType: tc.next, ActivityID: "activity"})
		if !errors.Is(got, tc.want) || errors.Is(got, ErrConflict) != errors.Is(tc.want, ErrPresentationActivityLifecycle) {
			t.Errorf("%q after %q: got %v, want %v", tc.next, tc.latest, got, tc.want)
		}
	}
	if !errors.Is(ErrPresentationLogStopped, ErrConflict) || errors.Is(ErrPresentationLogStopped, ErrPresentationActivityLifecycle) {
		t.Fatal("stopped status logs must be distinct from activity lifecycle conflicts")
	}
}
