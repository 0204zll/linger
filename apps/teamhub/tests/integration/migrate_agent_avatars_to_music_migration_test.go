package integration_test

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func TestMigrateAgentAvatarsToMusic(t *testing.T) {
	allowParallelIntegrationTest(t)
	data, err := migrations.Files.ReadFile("00922_migrate_agent_avatars_to_music.sql")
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
			('actor_music_sponsor', 'tenant_avatar_music', 'human', 'Sponsor', NULL),
			('actor_music_drawn', 'tenant_avatar_music', 'agent', 'Drawn Background', 'music_drawn'),
			('actor_music_chosen', 'tenant_avatar_music', 'agent', 'Chosen Background', 'music_chosen'),
			('actor_music_bare', 'tenant_avatar_music', 'agent', 'No Background', 'music_bare'),
			('actor_music_kept', 'tenant_avatar_music', 'agent', 'Already Music', 'music_kept'),
			('actor_music_image', 'tenant_avatar_music', 'agent', 'Uploaded Image', 'music_image'),
			('actor_music_null', 'tenant_avatar_music', 'agent', 'Unset Avatar', 'music_null');
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, description, instructions,
			runtime_model, created_by_actor_id, visibility_scope, agent_type,
			computer_id, local_runtime_type, workspace_grant_id, avatar_key
		) VALUES
			('actor_music_drawn', 'tenant_avatar_music', 'mgmt_music_drawn', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_music_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:fox:356b70'),
			('actor_music_chosen', 'tenant_avatar_music', 'mgmt_music_chosen', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_music_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:panther:112233'),
			('actor_music_bare', 'tenant_avatar_music', 'mgmt_music_bare', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_music_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:frog'),
			('actor_music_kept', 'tenant_avatar_music', 'mgmt_music_kept', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_music_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'figure:note_02:C5AFDC'),
			('actor_music_image', 'tenant_avatar_music', 'mgmt_music_image', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_music_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', 'image:FFFFFF'),
			('actor_music_null', 'tenant_avatar_music', 'mgmt_music_null', 'active', '', 'Assist the team', 'openai/gpt-5.4', 'actor_music_sponsor', 'workspace', 'general', 'computer_fixture', 'codex', 'grant_files', NULL);
	`); err != nil {
		t.Fatal(err)
	}

	want := map[string]string{
		"actor_music_drawn":  "figure:beat_27:698470",
		"actor_music_chosen": "figure:band_04:698470",
		"actor_music_bare":   "figure:note_04:698470",
		"actor_music_kept":   "figure:note_02:C5AFDC",
		"actor_music_image":  "image:FFFFFF",
		"actor_music_null":   "",
	}

	for attempt := range 2 {
		if _, err := pool.Exec(t.Context(), migration); err != nil {
			t.Fatalf("migration attempt %d: %v", attempt+1, err)
		}

		rows, err := pool.Query(t.Context(), `
			SELECT actor_id, coalesce(avatar_key, '')
			FROM agent_registrations
			WHERE tenant_id = 'tenant_avatar_music'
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
