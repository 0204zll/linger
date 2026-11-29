package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type stubDecisionAuthorityDB struct {
	row      store.GetDecisionAuthorityRow
	err      error
	calls    int
	lastArgs []any
}

func (db *stubDecisionAuthorityDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *stubDecisionAuthorityDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *stubDecisionAuthorityDB) QueryRow(_ context.Context, _ string, args ...any) pgx.Row {
	db.calls++
	db.lastArgs = append([]any(nil), args...)
	return stubDecisionAuthorityRow{row: db.row, err: db.err}
}

type stubDecisionAuthorityRow struct {
	row store.GetDecisionAuthorityRow
	err error
}

func (r stubDecisionAuthorityRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	*(dest[0].(*string)) = r.row.MessageID
	*(dest[1].(*string)) = r.row.DeciderActorID
	*(dest[2].(*string)) = r.row.CallerActorID
	*(dest[3].(*int64)) = r.row.CardVersion
	*(dest[4].(*string)) = r.row.Kind
	*(dest[5].(*string)) = r.row.TenantID
	*(dest[6].(*string)) = r.row.RoomID
	*(dest[7].(*string)) = r.row.RequestedByActorID
	*(dest[8].(*string)) = r.row.AlterEgoTaskID
	*(dest[9].(*[]byte)) = r.row.Request
	*(dest[10].(*[]byte)) = r.row.View
	*(dest[11].(*string)) = r.row.Status
	*(dest[12].(*bool)) = r.row.Open
	*(dest[13].(*string)) = r.row.RequesterVisibilityScope
	return nil
}

type skipCall struct {
	tenantID     string
	ownerActorID string
	computerID   string
}

type fakeBrowserConnectionSkipper struct {
	calls []skipCall
	err   error
}

func (f *fakeBrowserConnectionSkipper) SkipLocalBrowserConnection(_ context.Context, tenantID, ownerActorID, computerID string) error {
	f.calls = append(f.calls, skipCall{tenantID: tenantID, ownerActorID: ownerActorID, computerID: computerID})
	return f.err
}

func openBrowserConnectionAuthority(computerID string) store.GetDecisionAuthorityRow {
	view, _ := json.Marshal(connectionView{Prompt: "Connect Chrome", ComputerID: computerID})
	return store.GetDecisionAuthorityRow{
		MessageID:      "msg_1",
		DeciderActorID: "actor_alice",
		CallerActorID:  "actor_alice",
		CardVersion:    1,
		Kind:           DecisionKindBrowserConnection,
		TenantID:       "tenant_acme",
		RoomID:         "room_1",
		View:           view,
		Status:         "pending",
		Open:           true,
	}
}

func TestSkipBrowserConnectionBeforeDecisionInvokesSkipperAndNormalizesWhitespace(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		comment string
	}{
		{name: "empty comment", comment: ""},
		{name: "whitespace-only comment", comment: "  \t\n  "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			db := &stubDecisionAuthorityDB{
				row: openBrowserConnectionAuthority("computer-1"),
			}
			skipper := &fakeBrowserConnectionSkipper{}
			svc := New(nil)
			svc.SetBrowserConnectionSkipper(skipper)

			cmd := DecisionAnswerCommand{
				ExpectedVersion: 1,
				Decision:        "skipped",
				Comment:         tc.comment,
			}
			answer, status, normErr := normalizeDecisionAnswer(DecisionKindBrowserConnection, nil, cmd)
			if normErr != nil || status != "answered" || answer.Decision != "skipped" || answer.Comment != "" {
				t.Fatalf("normalizeDecisionAnswer() = (%+v, %q, %v), want skipped/answered/empty comment", answer, status, normErr)
			}

			if err := svc.skipBrowserConnectionBeforeDecision(t.Context(), db, "account_alice", "decision_1", cmd); err != nil {
				t.Fatalf("skipBrowserConnectionBeforeDecision() err = %v", err)
			}
			wantCalls := []skipCall{{tenantID: "tenant_acme", ownerActorID: "actor_alice", computerID: "computer-1"}}
			if !reflect.DeepEqual(skipper.calls, wantCalls) {
				t.Fatalf("skipper calls = %+v, want %+v", skipper.calls, wantCalls)
			}
		})
	}
}

func TestSkipBrowserConnectionBeforeDecisionPropagatesErrors(t *testing.T) {
	t.Parallel()
	dbErr := errors.New("connection reset by peer")
	skipperErr := errors.New("local computer offline")

	for _, tc := range []struct {
		name         string
		authority    store.GetDecisionAuthorityRow
		authorityErr error
		skipperErr   error
		wantErr      error
		wantSkipped  bool
	}{
		{
			name:         "no rows maps to ErrNotFound",
			authorityErr: pgx.ErrNoRows,
			wantErr:      ErrNotFound,
		},
		{
			name:         "GetDecisionAuthority DB error is propagated",
			authorityErr: dbErr,
			wantErr:      dbErr,
		},
		{
			name:        "skipper error is propagated",
			authority:   openBrowserConnectionAuthority("computer-1"),
			skipperErr:  skipperErr,
			wantErr:     skipperErr,
			wantSkipped: true,
		},
		{
			name:      "missing computer ID returns ErrInvalid",
			authority: openBrowserConnectionAuthority(""),
			wantErr:   ErrInvalid,
		},
		{
			name: "malformed view JSON returns ErrInvalid",
			authority: func() store.GetDecisionAuthorityRow {
				row := openBrowserConnectionAuthority("computer-1")
				row.View = []byte("{not-json")
				return row
			}(),
			wantErr: ErrInvalid,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			db := &stubDecisionAuthorityDB{row: tc.authority, err: tc.authorityErr}
			skipper := &fakeBrowserConnectionSkipper{err: tc.skipperErr}
			svc := New(nil)
			svc.SetBrowserConnectionSkipper(skipper)

			err := svc.skipBrowserConnectionBeforeDecision(t.Context(), db, "account_alice", "decision_1", DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped"})
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			if gotSkipped := len(skipper.calls) > 0; gotSkipped != tc.wantSkipped {
				t.Fatalf("skipper called = %v, want %v", gotSkipped, tc.wantSkipped)
			}
		})
	}
}

func TestSkipBrowserConnectionBeforeDecisionGuardsIneligibleRequests(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		authority store.GetDecisionAuthorityRow
		command   DecisionAnswerCommand
		wantQuery bool
	}{
		{
			name:      "non-empty comment skips pre-decision hook",
			authority: openBrowserConnectionAuthority("computer-1"),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped", Comment: "not allowed"},
			wantQuery: false,
		},
		{
			name:      "unexpected connection ID skips pre-decision hook",
			authority: openBrowserConnectionAuthority("computer-1"),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped", ConnectionID: "conn_1"},
			wantQuery: false,
		},
		{
			name:      "unexpected remember flag skips pre-decision hook",
			authority: openBrowserConnectionAuthority("computer-1"),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped", Remember: true},
			wantQuery: false,
		},
		{
			name:      "unexpected approval scope skips pre-decision hook",
			authority: openBrowserConnectionAuthority("computer-1"),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped", ApprovalScope: "always"},
			wantQuery: false,
		},
		{
			name: "non-browser decision kind does not call skipper",
			authority: func() store.GetDecisionAuthorityRow {
				row := openBrowserConnectionAuthority("computer-1")
				row.Kind = DecisionKindProfileSetupApps
				return row
			}(),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped"},
			wantQuery: true,
		},
		{
			name: "non-decider caller does not call skipper",
			authority: func() store.GetDecisionAuthorityRow {
				row := openBrowserConnectionAuthority("computer-1")
				row.CallerActorID = "actor_bob"
				return row
			}(),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped"},
			wantQuery: true,
		},
		{
			name: "stale version does not call skipper",
			authority: func() store.GetDecisionAuthorityRow {
				row := openBrowserConnectionAuthority("computer-1")
				row.CardVersion = 2
				return row
			}(),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped"},
			wantQuery: true,
		},
		{
			name: "closed decision does not call skipper",
			authority: func() store.GetDecisionAuthorityRow {
				row := openBrowserConnectionAuthority("computer-1")
				row.Open = false
				return row
			}(),
			command:   DecisionAnswerCommand{ExpectedVersion: 1, Decision: "skipped"},
			wantQuery: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			db := &stubDecisionAuthorityDB{row: tc.authority}
			skipper := &fakeBrowserConnectionSkipper{}
			svc := New(nil)
			svc.SetBrowserConnectionSkipper(skipper)

			if err := svc.skipBrowserConnectionBeforeDecision(t.Context(), db, "account_alice", "decision_1", tc.command); err != nil {
				t.Fatalf("skipBrowserConnectionBeforeDecision() err = %v", err)
			}
			if len(skipper.calls) != 0 {
				t.Fatalf("skipper was called for ineligible request: %+v", skipper.calls)
			}
			if gotQueried := db.calls > 0; gotQueried != tc.wantQuery {
				t.Fatalf("db queried = %v, want %v", gotQueried, tc.wantQuery)
			}
		})
	}
}
