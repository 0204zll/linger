package integration_test

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func TestMigrateAgentAvatarsToCurated24(t *testing.T) {
	allowParallelIntegrationTest(t)
	data, err := migrations.Files.ReadFile("00916_migrate_agent_avatars_to_curated_24.sql")
	if err != nil {
		t.Fatal(err)
	}
	migration, _, found := strings.Cut(string(data), "-- +goose Down")
	if !found {
		t.Fatal("migration has no Down boundary")
	}

	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	if _, err := pool.Exec(t.Context(), `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle) VALUES
			('actor_curated_sponsor', 'tenant_avatar_24', 'human', 'Sponsor', NULL),
			('actor_curated_colored', 'tenant_avatar_24', 'agent', 'Colored Retired', 'curated_colored'),
			('actor_curated_default', 'tenant_avatar_24', 'agent', 'Default Retired', 'curated_default'),
			('actor_curated_plant', 'tenant_avatar_24', 'agent', 'Bee To Dandelion', 'curated_plant'),
			('actor_curated_kept', 'tenant_avatar_24', 'agent', 'Kept Fox', 'curated_kept'),
			('actor_curated_image', 'tenant_avatar_24', 'agent', 'Uploaded Image', 'curated_image'),
			('actor_curated_null', 'tenant_avatar_24', 'agent', 'Unset Avatar', 'curated_null');
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, description, instructions,
			runtime_model, created_by_actor_id, visibility_scope, agent_type,
			computer_id, local_runtime_type, workspace_grant_id, avatar_key
		) VALUES
			('actor_curated_colored', 'tenant_avatar_24', 'mgmt_curated_colored', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_curated_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:cat:112233'),
			('actor_curated_default', 'tenant_avatar_24', 'mgmt_curated_default', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_curated_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:red_panda'),
			('actor_curated_plant', 'tenant_avatar_24', 'mgmt_curated_plant', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_curated_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:bee:AABBCC'),
			('actor_curated_kept', 'tenant_avatar_24', 'mgmt_curated_kept', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_curated_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:fox:356B70'),
			('actor_curated_image', 'tenant_avatar_24', 'mgmt_curated_image', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_curated_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'image:FFFFFF'),
			('actor_curated_null', 'tenant_avatar_24', 'mgmt_curated_null', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_curated_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', NULL);
	`); err != nil {
		t.Fatal(err)
	}

	want := map[string]string{
		"actor_curated_colored": "figure:panther:112233",
		"actor_curated_default": "figure:fox:698CA1",
		"actor_curated_plant":   "figure:dandelion:AABBCC",
		"actor_curated_kept":    "figure:fox:356B70",
		"actor_curated_image":   "image:FFFFFF",
		"actor_curated_null":    "",
	}

	for attempt := range 2 {
		if _, err := pool.Exec(t.Context(), migration); err != nil {
			t.Fatalf("migration attempt %d: %v", attempt+1, err)
		}

		rows, err := pool.Query(t.Context(), `
			SELECT actor_id, coalesce(avatar_key, '')
			FROM agent_registrations
			WHERE tenant_id = 'tenant_avatar_24'
			ORDER BY actor_id
		`)
		if err != nil {
			t.Fatal(err)
		}

		got := make(map[string]string)
		for rows.Next() {
			var actorID, avatarKey string
			if err := rows.Scan(&actorID, &avatarKey); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			got[actorID] = avatarKey
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		rows.Close()

		for actorID, wantKey := range want {
			if got[actorID] != wantKey {
				t.Errorf("attempt %d: %s avatar_key = %q, want %q", attempt+1, actorID, got[actorID], wantKey)
			}
		}
	}
}
