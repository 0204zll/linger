package document

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestRetryDocumentTransaction(t *testing.T) {
	serialization := &pgconn.PgError{
		Code: "40001", Message: "could not serialize access due to concurrent update",
	}
	deadlock := &pgconn.PgError{
		Code: "40P01", Message: "deadlock detected",
	}
	mismatch := errors.New("owner/grant mismatch")
	cases := []struct {
		name      string
		errors    []error
		wantCalls int
		wantErr   error
	}{
		{
			name:      "serialization then success",
			errors:    []error{serialization, nil},
			wantCalls: 2,
		},
		{
			name:      "wrapped serialization then success",
			errors:    []error{fmt.Errorf("settle latest: %w", serialization), nil},
			wantCalls: 2,
		},
		{
			name:      "deadlock then success",
			errors:    []error{deadlock, nil},
			wantCalls: 2,
		},
		{
			name:      "owner grant mismatch fails immediately",
			errors:    []error{mismatch},
			wantCalls: 1,
			wantErr:   mismatch,
		},
		{
			name:      "exhausted serialization failures",
			errors:    []error{serialization, serialization, serialization},
			wantCalls: 3,
			wantErr:   serialization,
		},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			err := retryDocumentTransaction(t.Context(), documentTransactionAttempts, func() error {
				index := calls
				calls++
				if index >= len(test.errors) {
					return nil
				}
				return test.errors[index]
			})
			if calls != test.wantCalls {
				t.Fatalf("calls=%d want=%d", calls, test.wantCalls)
			}
			if test.wantErr == nil {
				if err != nil {
					t.Fatalf("err=%v want nil", err)
				}
				return
			}
			if !errors.Is(err, test.wantErr) {
				t.Fatalf("err=%v want=%v", err, test.wantErr)
			}
		})
	}

	t.Run("canceled context stops retry", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		calls := 0
		err := retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
			calls++
			return serialization
		})
		if calls != 1 || !errors.Is(err, context.Canceled) {
			t.Fatalf("calls=%d err=%v want calls=1 err=context.Canceled", calls, err)
		}
	})
}
