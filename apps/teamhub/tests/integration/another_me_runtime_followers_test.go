package integration_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func connectAnotherMeComputerWithDiagnostics(
	t *testing.T,
	env *testEnv,
	tenantID, humanActorID string,
	diagnostics []map[string]any,
) (string, string) {
	t.Helper()
	seedAnotherMeComputers(t, env.pool)
	computerID := anotherMeFixtureComputerID(tenantID, humanActorID)
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='offline',last_seen_at=now()-interval '1 minute' WHERE computer_id=$1`, computerID); err != nil {
		t.Fatal(err)
	}
	touchAnotherMeComputer(t, env, computerID, diagnostics)
	actorID := anotherMeActorID(t, env, tenantID, humanActorID)
	if actorID == "" {
		t.Fatal("connecting the Computer created no Another Me")
	}
	return actorID, computerID
}

type runtimeSnapshotRow struct {
	ActorID                 string
	AgentManagementID       string
	RuntimeType             string
	Model                   string
	Effort                  string
	ComputerID              string
	WorkspaceGrantID        string
	ConfigurationRevision   int64
	RuntimeRevision         int64
	FollowsAnotherMeRuntime bool
}

func readAgentRuntimeRow(t *testing.T, env *testEnv, actorID string) runtimeSnapshotRow {
	t.Helper()
	var row runtimeSnapshotRow
	if err := env.pool.QueryRow(t.Context(), `
		SELECT actor_id, coalesce(agent_management_id,''), coalesce(local_runtime_type,''),
		       runtime_model, coalesce(runtime_reasoning_effort,''),
		       coalesce(computer_id,''), coalesce(workspace_grant_id,''),
		       configuration_revision, runtime_configuration_revision, follows_another_me_runtime
		FROM agent_registrations
		WHERE actor_id=$1 AND tenant_id=$2
	`, actorID, acmeTenant).Scan(
		&row.ActorID, &row.AgentManagementID, &row.RuntimeType,
		&row.Model, &row.Effort,
		&row.ComputerID, &row.WorkspaceGrantID,
		&row.ConfigurationRevision, &row.RuntimeRevision, &row.FollowsAnotherMeRuntime,
	); err != nil {
		t.Fatalf("read runtime row for %s: %v", actorID, err)
	}
	return row
}

func findSponsorAgentIDByName(t *testing.T, env *testEnv, displayName string) string {
	t.Helper()
	var actorID string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT registration.actor_id
		FROM agent_registrations registration
		JOIN actors actor ON actor.id=registration.actor_id AND actor.tenant_id=registration.tenant_id
		WHERE registration.tenant_id=$1
		  AND registration.created_by_actor_id='actor_acme_alice'
		  AND registration.status='active'
		  AND actor.display_name=$2
	`, acmeTenant, displayName).Scan(&actorID); err != nil {
		t.Fatalf("find Agent %q: %v", displayName, err)
	}
	return actorID
}

func byokPiDiagnostics() []map[string]any {
	return []map[string]any{
		{
			"type": "pi", "status": "ready", "protocol": "pi-rpc", "checked_at": time.Now().UTC(), "preferred": true,
			"models": []map[string]any{
				{
					"id":                       "localmodels-byok",
					"label":                    "BYOK Model",
					"is_default":               true,
					"allowed_reasoning_effort": []string{"none", "low", "medium", "high"},
					"default_reasoning_effort": "none",
				},
				{
					"id":                       "localmodels-byok-v2",
					"label":                    "BYOK Model v2",
					"allowed_reasoning_effort": []string{"none", "low", "medium", "high"},
					"default_reasoning_effort": "none",
				},
			},
		},
		{
			"type": "codex", "status": "ready", "protocol": "app-server", "checked_at": time.Now().UTC(),
			"models": []map[string]any{
				{
					"id":                       anotherMeFixtureModel,
					"label":                    "GPT-5.4",
					"is_default":               true,
					"allowed_reasoning_effort": []string{"low", "medium", "high"},
					"default_reasoning_effort": "medium",
				},
			},
		},
	}
}

// Updating Another Me's model, reasoning effort, or Runtime on the same
// placement mirrors to idle follower Agents (starter Agents and Agents spawned
// from Another Me), while explicit per-Agent runtime edits detach that Agent
// and Web-created Agents remain independent.
func TestAnotherMeRuntimeUpdateSyncsStarterAgentsAndRespectsCustomization(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, management := newAnotherMeEnv(t)
	anotherMeID, computerID := connectAnotherMeComputerWithDiagnostics(t, env, acmeTenant, "actor_acme_alice", byokPiDiagnostics())

	analystID := findSponsorAgentIDByName(t, env, "Research Analyst")
	reviewerID := findSponsorAgentIDByName(t, env, "Code Reviewer")

	for _, id := range []string{analystID, reviewerID} {
		row := readAgentRuntimeRow(t, env, id)
		if row.RuntimeType != "pi" || row.Model != "localmodels-byok" || row.Effort != "none" || !row.FollowsAnotherMeRuntime {
			t.Fatalf("initial starter Agent %s=%+v", id, row)
		}
	}

	// Create one independent Web Agent and one Agent spawned from Another Me.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name": "Custom Web Agent", "instructions": "Work independently.",
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "none",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "web-independent-agent")
	if status != http.StatusCreated {
		t.Fatalf("create Web Agent status=%d body=%s", status, body)
	}
	var webAgent tenantAgentUpdateView
	decode(t, body, &webAgent)
	if readAgentRuntimeRow(t, env, webAgent.Actor.ID).FollowsAnotherMeRuntime {
		t.Fatal("Web-created Agent should not follow Another Me runtime")
	}

	var aliceAccountID string
	if err := env.pool.QueryRow(t.Context(), `SELECT account_id FROM actors WHERE id='actor_acme_alice' AND tenant_id=$1`, acmeTenant).Scan(&aliceAccountID); err != nil {
		t.Fatal(err)
	}
	registry := agentregistry.New(env.pool, nil, nil, nil, nil)
	spawnedName, spawnedDesc, spawnedPrompt := "Spawned Teammate", "Spawned by Linger", "Help with tasks."
	spawnedID, err := registry.CreateSponsorAgent(t.Context(), aliceAccountID, acmeTenant, anotherMeID, agentregistry.AgentProfileChange{
		Name: &spawnedName, Description: &spawnedDesc, Instructions: &spawnedPrompt,
	}, "spawned-teammate-key")
	if err != nil {
		t.Fatalf("CreateSponsorAgent err=%v", err)
	}
	if !readAgentRuntimeRow(t, env, spawnedID).FollowsAnotherMeRuntime {
		t.Fatal("Agent spawned from Another Me should follow Another Me runtime")
	}

	// Raise Another Me's reasoning effort from "none" to "medium".
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "medium",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("update Another Me effort status=%d body=%s", status, body)
	}

	anotherMeRow := readAgentRuntimeRow(t, env, anotherMeID)
	analystRow := readAgentRuntimeRow(t, env, analystID)
	reviewerRow := readAgentRuntimeRow(t, env, reviewerID)
	spawnedRow := readAgentRuntimeRow(t, env, spawnedID)
	webRow := readAgentRuntimeRow(t, env, webAgent.Actor.ID)

	for _, row := range []runtimeSnapshotRow{anotherMeRow, analystRow, reviewerRow, spawnedRow} {
		if row.Effort != "medium" || row.ConfigurationRevision != 2 || row.RuntimeRevision != 2 {
			t.Fatalf("expected synced medium effort at rev 2: %+v", row)
		}
	}
	if !analystRow.FollowsAnotherMeRuntime || !reviewerRow.FollowsAnotherMeRuntime || !spawnedRow.FollowsAnotherMeRuntime {
		t.Fatal("synced followers should continue following Another Me")
	}
	if webRow.Effort != "none" || webRow.ConfigurationRevision != 1 {
		t.Fatalf("independent Web Agent changed unexpectedly: %+v", webRow)
	}

	notified := management.notifiedSnapshot()
	for _, id := range []string{anotherMeRow.AgentManagementID, analystRow.AgentManagementID, reviewerRow.AgentManagementID, spawnedRow.AgentManagementID} {
		if !slices.Contains(notified, id) {
			t.Fatalf("missing Agent Service notification for %s (got %v)", id, notified)
		}
	}
	if slices.Contains(notified, webRow.AgentManagementID) {
		t.Fatalf("independent Web Agent should not be notified: %v", notified)
	}

	// A parallel client PATCH with the pre-sync revision that targets the exact
	// synced Runtime succeeds without conflict and keeps following enabled.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+analystID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "medium",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("stale identical follower runtime PATCH status=%d body=%s", status, body)
	}
	if row := readAgentRuntimeRow(t, env, analystID); !row.FollowsAnotherMeRuntime || row.ConfigurationRevision != 2 {
		t.Fatalf("stale identical follower PATCH mutated state: %+v", row)
	}

	// A stale PATCH with a different Runtime still conflicts.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+analystID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "high",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusConflict || !containsJSONText(body, "AGENT_CONFIGURATION_CONFLICT") {
		t.Fatalf("stale conflicting follower PATCH status=%d body=%s", status, body)
	}

	// Profile-only rename on Research Analyst keeps following enabled.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+analystID, map[string]any{
		"expected_configuration_revision": 2,
		"name":                            "Market Analyst",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("rename Research Analyst status=%d body=%s", status, body)
	}
	if !readAgentRuntimeRow(t, env, analystID).FollowsAnotherMeRuntime {
		t.Fatal("profile-only edit should not detach follower")
	}

	// Explicitly customizing Code Reviewer's Runtime detaches it from Another Me.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+reviewerID, map[string]any{
		"expected_configuration_revision": 2,
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "high",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("customize Code Reviewer status=%d body=%s", status, body)
	}
	if row := readAgentRuntimeRow(t, env, reviewerID); row.FollowsAnotherMeRuntime || row.Effort != "high" {
		t.Fatalf("customized Code Reviewer=%+v", row)
	}

	// Switching Another Me to Codex + GPT-5.4 + low syncs remaining followers
	// (renamed Research Analyst and Spawned Teammate) but preserves customized Code Reviewer.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 2,
		"runtime": map[string]any{
			"model": anotherMeFixtureModel, "reasoning_effort": "low",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "codex", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("switch Another Me runtime status=%d body=%s", status, body)
	}

	for _, id := range []string{analystID, spawnedID} {
		row := readAgentRuntimeRow(t, env, id)
		if row.RuntimeType != "codex" || row.Model != anotherMeFixtureModel || row.Effort != "low" || !row.FollowsAnotherMeRuntime {
			t.Fatalf("follower %s did not follow second Another Me update: %+v", id, row)
		}
	}
	if row := readAgentRuntimeRow(t, env, reviewerID); row.RuntimeType != "pi" || row.Model != "localmodels-byok" || row.Effort != "high" {
		t.Fatalf("customized Code Reviewer was overwritten: %+v", row)
	}
}

// A follower with running local work does not block Another Me's update, keeps
// following enabled, and catches up on a later Another Me update once idle.
func TestAnotherMeRuntimeUpdateSkipsBusyFollowerAndCatchesUpLater(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _ := newAnotherMeEnv(t)
	anotherMeID, computerID := connectAnotherMeComputerWithDiagnostics(t, env, acmeTenant, "actor_acme_alice", byokPiDiagnostics())

	analystID := findSponsorAgentIDByName(t, env, "Research Analyst")
	reviewerID := findSponsorAgentIDByName(t, env, "Code Reviewer")
	analystRow := readAgentRuntimeRow(t, env, analystID)

	const roomID = "room_busy_follower_sync"
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomID, analystID)
	ensured, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: analystRow.AgentManagementID, RoomID: roomID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_local_runs(run_id,context_key,status,started_at)
		VALUES('busy-follower-run',$1,'running',clock_timestamp())
	`, ensured.Context.ContextKey); err != nil {
		t.Fatal(err)
	}

	status, _, body := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "medium",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("Another Me update with busy follower status=%d body=%s", status, body)
	}
	if row := readAgentRuntimeRow(t, env, reviewerID); row.Effort != "medium" {
		t.Fatalf("idle Code Reviewer did not sync: %+v", row)
	}
	if row := readAgentRuntimeRow(t, env, analystID); row.Effort != "none" || !row.FollowsAnotherMeRuntime || row.ConfigurationRevision != 1 {
		t.Fatalf("busy Research Analyst changed mid-run: %+v", row)
	}

	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_local_runs
		SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=clock_timestamp()
		WHERE run_id='busy-follower-run'
	`); err != nil {
		t.Fatal(err)
	}

	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 2,
		"runtime": map[string]any{
			"model": "localmodels-byok", "reasoning_effort": "high",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("second Another Me update status=%d body=%s", status, body)
	}
	for _, id := range []string{analystID, reviewerID} {
		if row := readAgentRuntimeRow(t, env, id); row.Effort != "high" || !row.FollowsAnotherMeRuntime {
			t.Fatalf("follower %s did not catch up once idle: %+v", id, row)
		}
	}
}

// A Computer-wide model-source switch preserves starter Agents' follower flag
// so a subsequent Another Me reasoning-effort update still syncs them.
func TestSwitchComputerRuntimePreservesStarterAgentFollowing(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _ := newAnotherMeEnv(t)
	anotherMeID, computerID := connectAnotherMeComputerWithDiagnostics(t, env, acmeTenant, "actor_acme_alice", byokPiDiagnostics())

	analystID := findSponsorAgentIDByName(t, env, "Research Analyst")
	reviewerID := findSponsorAgentIDByName(t, env, "Code Reviewer")

	registry := agentregistry.New(env.pool, nil, nil, nil, nil)
	switched, err := registry.SwitchComputerRuntime(t.Context(), agentregistry.ComputerRuntimeSwitch{
		TenantID:        acmeTenant,
		OwnerActorID:    "actor_acme_alice",
		ComputerID:      computerID,
		RuntimeType:     "pi",
		Model:           "localmodels-byok-v2",
		ReasoningEffort: "none",
	})
	if err != nil {
		t.Fatalf("SwitchComputerRuntime err=%v", err)
	}
	if switched.UpdatedAgents != 3 {
		t.Fatalf("SwitchComputerRuntime updated=%d want=3", switched.UpdatedAgents)
	}
	for _, id := range []string{analystID, reviewerID} {
		if row := readAgentRuntimeRow(t, env, id); !row.FollowsAnotherMeRuntime || row.Model != "localmodels-byok-v2" || row.Effort != "none" {
			t.Fatalf("starter Agent %s after model source switch: %+v", id, row)
		}
	}

	status, _, body := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 2,
		"runtime": map[string]any{
			"model": "localmodels-byok-v2", "reasoning_effort": "medium",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "pi", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("Another Me effort update after SwitchComputerRuntime status=%d body=%s", status, body)
	}
	for _, id := range []string{analystID, reviewerID} {
		if row := readAgentRuntimeRow(t, env, id); row.Effort != "medium" || row.Model != "localmodels-byok-v2" || !row.FollowsAnotherMeRuntime {
			t.Fatalf("starter Agent %s did not follow after SwitchComputerRuntime: %+v", id, row)
		}
	}
}

// Moving Another Me to a different Computer does not silently move starter
// Agents off their current Computer.
func TestAnotherMeMoveToAnotherComputerLeavesStarterAgentsInPlace(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, management := newAnotherMeEnv(t)
	anotherMeID, firstComputerID := connectAnotherMeComputerWithDiagnostics(t, env, acmeTenant, "actor_acme_alice", byokPiDiagnostics())

	analystID := findSponsorAgentIDByName(t, env, "Research Analyst")
	reviewerID := findSponsorAgentIDByName(t, env, "Code Reviewer")
	seedOwnedFixtureComputer(t, env.pool, "computer_second_mac", acmeTenant, "actor_acme_alice")

	status, _, body := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "codex-default",
			"placement": map[string]any{
				"type": "local", "computer_id": "computer_second_mac", "runtime_type": "codex", "workspace_grant_id": "grant_files",
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("move Another Me status=%d body=%s", status, body)
	}
	anotherMeRow := readAgentRuntimeRow(t, env, anotherMeID)
	for _, id := range []string{analystID, reviewerID} {
		if row := readAgentRuntimeRow(t, env, id); row.ComputerID != firstComputerID || row.Model != "localmodels-byok" || row.Effort != "none" {
			t.Fatalf("starter Agent %s moved unexpectedly: %+v", id, row)
		}
	}
	if notified := management.notifiedSnapshot(); len(notified) != 1 || notified[0] != anotherMeRow.AgentManagementID {
		t.Fatalf("unexpected notifications on Computer move: %v", notified)
	}
}

// Re-running the follower migration marks existing untouched starter Agents and
// brings stale revision-1 starter Agents up to Another Me's current Runtime
// while leaving customized starter Agents alone.
func TestAgentFollowsAnotherMeRuntimeMigrationBackfill(t *testing.T) {
	allowParallelIntegrationTest(t)
	data, err := migrations.Files.ReadFile("00910_agent_follows_another_me_runtime.sql")
	if err != nil {
		t.Fatal(err)
	}
	upSQL, _, found := strings.Cut(string(data), "-- +goose Down")
	if !found {
		t.Fatal("migration has no Down boundary")
	}

	env, _, _ := newAnotherMeEnv(t)
	anotherMeID, _ := connectAnotherMeComputerWithDiagnostics(t, env, acmeTenant, "actor_acme_alice", byokPiDiagnostics())
	analystID := findSponsorAgentIDByName(t, env, "Research Analyst")
	reviewerID := findSponsorAgentIDByName(t, env, "Code Reviewer")

	// Simulate pre-migration state: Another Me is on "medium", Research Analyst
	// was never edited (still rev 1, "none"), and Code Reviewer was explicitly
	// customized to "high" (rev 2).
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET runtime_reasoning_effort='medium', configuration_revision=2, runtime_configuration_revision=2
		WHERE actor_id=$1
	`, anotherMeID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET follows_another_me_runtime=false
		WHERE actor_id IN ($1, $2)
	`, analystID, reviewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET runtime_reasoning_effort='high', configuration_revision=2, runtime_configuration_revision=2
		WHERE actor_id=$1
	`, reviewerID); err != nil {
		t.Fatal(err)
	}

	for attempt := 0; attempt < 2; attempt++ {
		if _, err := env.pool.Exec(t.Context(), upSQL); err != nil {
			t.Fatalf("migration attempt %d: %v", attempt+1, err)
		}
		analyst := readAgentRuntimeRow(t, env, analystID)
		if !analyst.FollowsAnotherMeRuntime || analyst.Effort != "medium" || analyst.ConfigurationRevision != 2 || analyst.RuntimeRevision != 2 {
			t.Fatalf("attempt %d Research Analyst=%+v", attempt+1, analyst)
		}
		reviewer := readAgentRuntimeRow(t, env, reviewerID)
		if reviewer.FollowsAnotherMeRuntime || reviewer.Effort != "high" || reviewer.ConfigurationRevision != 2 || reviewer.RuntimeRevision != 2 {
			t.Fatalf("attempt %d Code Reviewer=%+v", attempt+1, reviewer)
		}
	}
}
