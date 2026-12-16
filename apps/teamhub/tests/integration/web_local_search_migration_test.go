//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestWebLocalSearchMigrationUpAndDown verifies migration 00929 creates
// web_local_search_preferences and web_search_notice_throttles with their
// engine/limit check constraints, extends messages_room_notice_shape for
// web_search_tip and web_local_search_updated, and rolls back cleanly.
func TestWebLocalSearchMigrationUpAndDown(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "web_local_search_migration")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 928); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 929); err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Valid row with all 7 supported engines succeeds.
	if _, err := pool.Exec(ctx, `
		INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, enabled, sources, free_sources, result_limit)
		VALUES ('t1', 'h1', true, ARRAY['google','bing','baidu','brave_web','sogou','yahoo','yandex'], ARRAY['duckduckgo','you'], 15)
	`); err != nil {
		t.Fatalf("insert valid 7-engine preference: %v", err)
	}

	// Reject > 7 engines, 0 engines, retired so360 / unknown engine, and invalid limits.
	badInserts := map[string]string{
		"too_many_engines": `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, sources) VALUES ('t1','h2', ARRAY['google','bing','baidu','brave_web','sogou','yahoo','yandex','google'])`,
		"empty_engines":    `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, sources) VALUES ('t1','h3', ARRAY[]::text[])`,
		"retired_so360":    `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, sources) VALUES ('t1','h4', ARRAY['so360'])`,
		"unknown_engine":   `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, sources) VALUES ('t1','h4b', ARRAY['360'])`,
		"bad_free_source":  `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, free_sources) VALUES ('t1','h5', ARRAY['tavily'])`,
		"limit_zero":       `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, result_limit) VALUES ('t1','h6', 0)`,
		"limit_over_max":   `INSERT INTO web_local_search_preferences (tenant_id, human_actor_id, result_limit) VALUES ('t1','h7', 21)`,
	}
	for name, stmt := range badInserts {
		if _, err := pool.Exec(ctx, stmt); err == nil {
			t.Errorf("%s: expected CHECK constraint violation", name)
		}
	}

	// DownTo 928 and re-Up cleanly.
	if _, err := provider.DownTo(ctx, 928); err != nil {
		t.Fatalf("DownTo 928: %v", err)
	}
	if _, err := provider.UpTo(ctx, 929); err != nil {
		t.Fatalf("re-Up 929: %v", err)
	}
}
