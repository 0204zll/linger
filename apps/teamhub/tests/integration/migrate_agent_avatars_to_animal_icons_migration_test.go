package integration_test

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func TestMigrateAgentAvatarsToAnimalIcons(t *testing.T) {
	allowParallelIntegrationTest(t)
	data, err := migrations.Files.ReadFile("00902_migrate_agent_avatars_to_animal_icons.sql")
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
			('actor_avatar_sponsor', 'tenant_avatar_45', 'human', 'Sponsor', NULL),
			('actor_avatar_colored', 'tenant_avatar_45', 'agent', 'Colored Retired', 'colored_retired'),
			('actor_avatar_default', 'tenant_avatar_45', 'agent', 'Default Retired', 'default_retired'),
			('actor_avatar_renamed', 'tenant_avatar_45', 'agent', 'Renamed Sea Turtle', 'renamed_sea_turtle'),
			('actor_avatar_kept', 'tenant_avatar_45', 'agent', 'Kept Fox', 'kept_fox'),
			('actor_avatar_image', 'tenant_avatar_45', 'agent', 'Uploaded Image', 'uploaded_image'),
			('actor_avatar_null', 'tenant_avatar_45', 'agent', 'Unset Avatar', 'unset_avatar');
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, description, instructions,
			runtime_model, created_by_actor_id, visibility_scope, agent_type,
			computer_id, local_runtime_type, workspace_grant_id, avatar_key
		) VALUES
			('actor_avatar_colored', 'tenant_avatar_45', 'mgmt_avatar_colored', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_avatar_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:dog:112233'),
			('actor_avatar_default', 'tenant_avatar_45', 'mgmt_avatar_default', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_avatar_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:humpback'),
			('actor_avatar_renamed', 'tenant_avatar_45', 'mgmt_avatar_renamed', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_avatar_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:sea_turtle:AABBCC'),
			('actor_avatar_kept', 'tenant_avatar_45', 'mgmt_avatar_kept', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_avatar_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:fox:4167B0'),
			('actor_avatar_image', 'tenant_avatar_45', 'mgmt_avatar_image', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_avatar_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'image:FFFFFF'),
			('actor_avatar_null', 'tenant_avatar_45', 'mgmt_avatar_null', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_avatar_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', NULL);
	`); err != nil {
		t.Fatal(err)
	}

	want := map[string]string{
		"actor_avatar_colored": "figure:fox:112233",
		"actor_avatar_default": "figure:whale:B79931",
		"actor_avatar_renamed": "figure:turtle:AABBCC",
		"actor_avatar_kept":    "figure:fox:4167B0",
		"actor_avatar_image":   "image:FFFFFF",
		"actor_avatar_null":    "",
	}

	for attempt := range 2 {
		if _, err := pool.Exec(t.Context(), migration); err != nil {
			t.Fatalf("migration attempt %d: %v", attempt+1, err)
		}

		rows, err := pool.Query(t.Context(), `
			SELECT actor_id, coalesce(avatar_key, '')
			FROM agent_registrations
			WHERE tenant_id = 'tenant_avatar_45'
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
	if _, err := pool.Exec(t.Context(), `
		UPDATE agent_registrations SET avatar_key = 'figure:hamster:112233' WHERE actor_id = 'actor_avatar_kept';
		UPDATE agent_registrations SET avatar_key = 'figure:dog:112233' WHERE actor_id = 'actor_avatar_colored';
	`); err != nil {
		t.Fatal(err)
	}
	repair, err := migrations.Files.ReadFile("00907_mobile_preview_handoff_repair.sql")
	if err != nil {
		t.Fatal(err)
	}
	up, _, found := strings.Cut(string(repair), "-- +goose Down")
	if !found {
		t.Fatal("preview repair migration has no Down boundary")
	}
	if _, err := pool.Exec(t.Context(), up); err != nil {
		t.Fatal(err)
	}
	var kept, remapped string
	if err := pool.QueryRow(t.Context(), `SELECT avatar_key FROM agent_registrations WHERE actor_id='actor_avatar_kept'`).Scan(&kept); err != nil || kept != "figure:hamster:112233" {
		t.Fatalf("preview repair changed a current avatar: %q, err=%v", kept, err)
	}
	if err := pool.QueryRow(t.Context(), `SELECT avatar_key FROM agent_registrations WHERE actor_id='actor_avatar_colored'`).Scan(&remapped); err != nil || remapped != "figure:fox:112233" {
		t.Fatalf("preview repair did not remap retired avatar: %q, err=%v", remapped, err)
	}
}
