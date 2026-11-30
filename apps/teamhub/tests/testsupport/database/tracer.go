package database

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// SerializationFailureTracer counts statements PostgreSQL aborted with a
// serialization failure (40001) or deadlock (40P01), including those a retry
// recovered.
type SerializationFailureTracer struct {
	failures atomic.Int64
}

// TraceQueryStart implements pgx.QueryTracer.
func (*SerializationFailureTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}

// TraceQueryEnd records any SQLSTATE 40001 or 40P01 error returned by PostgreSQL.
func (tracer *SerializationFailureTracer) TraceQueryEnd(_ context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	var postgresError *pgconn.PgError
	if errors.As(data.Err, &postgresError) && (postgresError.Code == "40001" || postgresError.Code == "40P01") {
		tracer.failures.Add(1)
	}
}

// Failures returns the total number of serialization or deadlock errors observed.
func (tracer *SerializationFailureTracer) Failures() int64 {
	return tracer.failures.Load()
}

// Reset clears the observed failure count.
func (tracer *SerializationFailureTracer) Reset() {
	tracer.failures.Store(0)
}

// TracedPool opens a pgxpool against pool's database with maxConns connections
// and an attached SerializationFailureTracer, registering pool cleanup on t.
func TracedPool(t *testing.T, pool *pgxpool.Pool, maxConns int32) (*pgxpool.Pool, *SerializationFailureTracer) {
	t.Helper()
	config := pool.Config()
	tracer := &SerializationFailureTracer{}
	config.ConnConfig.Tracer = tracer
	config.MaxConns = maxConns
	traced, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(traced.Close)
	return traced, tracer
}
