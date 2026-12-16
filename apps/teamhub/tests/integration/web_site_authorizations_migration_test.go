//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// Migration 00928 creates web_site_authorizations and web_site_access_receipts
// with their uniqueness and scope/expiry invariants and adds web_site_auth to
// decisions_kind_check, rolling back cleanly on Down.
func TestWebSiteAuthorizationsMigrationUpAndDown(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "web_site_auth_migration")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 927); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Verify scope/expires_at check constraint rejects once without expires_at.
	if _, err := pool.Exec(ctx, `
		INSERT INTO web_site_authorizations (id, tenant_id, human_actor_id, agent_actor_id, site_domain, scope, status, expires_at)
		VALUES ('wsa_bad_1', 't1', 'h1', 'a1', 'github.com', 'once', 'active', NULL)
	`); err == nil {
		t.Fatal("expected CHECK constraint to reject once grant without expires_at")
	}
	// Verify always grant with NULL expires_at succeeds and duplicates fail.
	if _, err := pool.Exec(ctx, `
		INSERT INTO web_site_authorizations (id, tenant_id, human_actor_id, agent_actor_id, site_domain, scope, status, expires_at)
		VALUES ('wsa_ok_1', 't1', 'h1', 'a1', 'github.com', 'always', 'active', NULL)
	`); err != nil {
		t.Fatalf("insert active always grant: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO web_site_authorizations (id, tenant_id, human_actor_id, agent_actor_id, site_domain, scope, status, expires_at)
		VALUES ('wsa_dup_1', 't1', 'h1', 'a1', 'GITHUB.COM', 'always', 'active', NULL)
	`); err == nil {
		t.Fatal("expected partial unique index to reject duplicate active grant")
	}

	// Verify DownTo 927 and re-Up cleanly.
	if _, err := provider.DownTo(ctx, 927); err != nil {
		t.Fatalf("DownTo 927: %v", err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("re-Up: %v", err)
	}
}
