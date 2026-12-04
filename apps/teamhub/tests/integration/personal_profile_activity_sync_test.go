package integration_test

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
)

type fakeActivitySyncer func(context.Context, personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error)

func (f fakeActivitySyncer) SyncFromActivity(ctx context.Context, input personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
	return f(ctx, input)
}

func seedOnlineAnotherMeForActivitySync(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()
	for _, stmt := range []string{
		`INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,runtime_inventory,workspace_grants,runtime_diagnostics,last_seen_at)
		 VALUES('computer_activity_sync','Activity Mac','online','tenant_acme','actor_acme_alice','["codex"]','[]','[]',now() - interval '5 seconds')
		 ON CONFLICT (computer_id) DO UPDATE SET status='online', removed_at=NULL, last_seen_at=excluded.last_seen_at`,
		`INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		 VALUES('actor_acme_alice_anotherme','tenant_acme','agent','Alice AnotherMe','@alice-anotherme')
		 ON CONFLICT (id) DO NOTHING`,
		`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,description,instructions,
			runtime_model,created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,
			computer_id,local_runtime_type,workspace_grant_id
		) VALUES(
			'actor_acme_alice_anotherme','tenant_acme','mgmt_alice_anotherme','active','Delegate','Help Alice',
			'openai/gpt-5.4','actor_acme_alice','sponsor','anotherme','actor_acme_alice',
			'computer_activity_sync','codex','grant_files'
		)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
}

func insertUserMemoryRevision(t *testing.T, pool *pgxpool.Pool, version int, source, markdown, evidence string, baseProfileRevisionID *string) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO user_memory_revisions(tenant_id,owner_actor_id,version,sections,markdown,base_profile_revision_id,change_note,source,evidence)
		VALUES('tenant_acme','actor_acme_alice',$1,'{}',$2,$3,'sync test',$4,$5::jsonb)
	`, version, markdown, baseProfileRevisionID, source, evidence); err != nil {
		t.Fatal(err)
	}
}

func clearActivitySyncCooldown(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		UPDATE river_job
		SET finalized_at = now() - interval '2 hours'
		WHERE kind = 'personal_profile.activity_sync'
		  AND finalized_at IS NOT NULL
	`); err != nil {
		t.Fatal(err)
	}
}

func TestPersonalProfileActivitySyncColdStartAndDurableWatermarks(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedOnlineAnotherMeForActivitySync(t, pool)

	var calls atomic.Int32
	var handler func(personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error)
	service := personalprofile.New(pool, nil, nil, personalprofile.Options{
		ActivitySyncer: fakeActivitySyncer(func(_ context.Context, req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
			calls.Add(1)
			return handler(req)
		}),
	})
	register := func(workers *river.Workers) {
		personalprofile.AddActivitySyncWorker(workers, service)
	}

	// 1. Cold-start daily revision with empty edits advances durable watermark
	// without calling the model or looping on subsequent sweeps.
	insertUserMemoryRevision(t, pool, 1, "daily", "# Memory\n\n## Profile\n- Alice [2026-12-01]\n", `[{"edits":[]}]`, nil)
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 model calls for empty-edits daily revision, got %d", calls.Load())
	}
	var syncedVersion int
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedVersion); err != nil {
		t.Fatal(err)
	}
	if syncedVersion != 1 {
		t.Fatalf("synced_memory_version = %d, want 1", syncedVersion)
	}
	clearActivitySyncCooldown(t, pool)
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	var available int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.activity_sync' AND state='available'`).Scan(&available); err != nil {
		t.Fatal(err)
	}
	if available != 0 {
		t.Fatalf("expected 0 jobs enqueued after advancing cold-start empty-edits watermark, got %d", available)
	}

	// 2. Cold-start tentative daily edit with changed=false advances watermark
	// without creating a Profile Revision or spinning on the next sweep.
	insertUserMemoryRevision(t, pool, 2, "daily", "# Memory\n\n## Interests\n- Mentions hiking [2026-12-02]\n",
		`[{"edits":[{"op":"add","section":"interests","old":"","text":"Mentions hiking"}]}]`, nil)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if req.RevisionID != "" || len(req.MemoryDelta) != 1 {
			t.Fatalf("unexpected cold-start request: revision=%q delta=%+v", req.RevisionID, req.MemoryDelta)
		}
		return personalprofile.ActivitySyncResult{Changed: false, Profile: req.BaselineProfile}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 model call, got %d", calls.Load())
	}
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedVersion); err != nil {
		t.Fatal(err)
	}
	if syncedVersion != 2 {
		t.Fatalf("synced_memory_version = %d, want 2", syncedVersion)
	}
	var currents int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&currents); err != nil {
		t.Fatal(err)
	}
	if currents != 0 {
		t.Fatalf("expected no personal_profile_currents row after changed=false, got %d", currents)
	}
	clearActivitySyncCooldown(t, pool)
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.activity_sync' AND state='available'`).Scan(&available); err != nil {
		t.Fatal(err)
	}
	if available != 0 {
		t.Fatalf("expected 0 jobs enqueued after cold-start changed=false, got %d", available)
	}

	// 3. Cold-start durable edit publishes a partial Profile with syncMemory=false
	// and advances v3.base_profile_revision_id from NULL to the new revision.
	insertUserMemoryRevision(t, pool, 3, "daily", "# Memory\n\n## Career\n- Staff engineer at Acme [2026-12-03]\n",
		`[{"edits":[{"op":"add","section":"career","old":"","text":"Staff engineer at Acme"}]}]`, nil)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		doc := req.BaselineProfile
		doc.Background.Overview = "Alice is a staff engineer at Acme."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Initial chat profile.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var newRevID, promptVersion string
	if err := pool.QueryRow(ctx, `
		SELECT c.revision_id, r.prompt_version
		FROM personal_profile_currents c
		JOIN personal_profile_revisions r ON r.id = c.revision_id
		WHERE c.tenant_id='tenant_acme' AND c.owner_actor_id='actor_acme_alice'
	`).Scan(&newRevID, &promptVersion); err != nil {
		t.Fatal(err)
	}
	if promptVersion != personalprofile.ActivitySyncPromptVersion {
		t.Fatalf("prompt_version = %q, want %q", promptVersion, personalprofile.ActivitySyncPromptVersion)
	}
	var echoJobs int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.memory_sync'`).Scan(&echoJobs); err != nil {
		t.Fatal(err)
	}
	if echoJobs != 0 {
		t.Fatalf("expected 0 memory_sync echo jobs for activity sync publish, got %d", echoJobs)
	}
	var baseProfileRev *string
	if err := pool.QueryRow(ctx, `SELECT base_profile_revision_id FROM user_memory_revisions WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=3`).Scan(&baseProfileRev); err != nil {
		t.Fatal(err)
	}
	if baseProfileRev == nil || *baseProfileRev != newRevID {
		t.Fatalf("v3 base_profile_revision_id = %v, want %q", baseProfileRev, newRevID)
	}
}

func TestPersonalProfileActivitySyncBaseGuardConcurrencyCASSnoozeAndRollback(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedOnlineAnotherMeForActivitySync(t, pool)

	// Seed rev_1 (reconciled in memory.md v1) and a newer manual edit rev_2 whose
	// memory_sync has not finished yet (so memory.md still points at rev_1).
	seedDoc := func(overview string) string {
		return fmt.Sprintf(`{"name":"Alice","background":{"overview":%q,"points":[],"timeline":[]},"communication_style":{"overview":"Direct.","points":[]},"working_style":{"overview":"","points":[]},"preferences":{"overview":"","points":[]},"writing_style":{"overview":"","points":[]}}`, overview)
	}
	for _, stmt := range []string{
		`INSERT INTO personal_profile_revisions(id,tenant_id,owner_actor_id,prompt_version,markdown,profile)
		 VALUES('rev_1','tenant_acme','actor_acme_alice','user-profile-v1','# Alice\n\n## Background\n\nInitial.',` + "'" + seedDoc("Initial.") + "'" + `::jsonb),
		       ('rev_2','tenant_acme','actor_acme_alice','human-edit-v1','# Alice\n\n## Background\n\nManual edit.',` + "'" + seedDoc("Manual edit.") + "'" + `::jsonb)`,
		`INSERT INTO personal_profile_currents(tenant_id,owner_actor_id,revision_id)
		 VALUES('tenant_acme','actor_acme_alice','rev_2')`,
		`INSERT INTO personal_profile_activity_sync_state(tenant_id,owner_actor_id,synced_memory_version)
		 VALUES('tenant_acme','actor_acme_alice',1)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	rev1 := "rev_1"
	insertUserMemoryRevision(t, pool, 1, "profile", "# Memory\n", `[]`, &rev1)
	insertUserMemoryRevision(t, pool, 2, "daily", "# Memory\n\n## Career\n- Joined Acme [2026-12-03]\n",
		`[{"edits":[{"op":"add","section":"career","old":"","text":"Joined Acme"}]}]`, &rev1)

	var handler func(personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error)
	service := personalprofile.New(pool, nil, nil, personalprofile.Options{
		ActivitySyncer: fakeActivitySyncer(func(_ context.Context, req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
			return handler(req)
		}),
	})
	register := func(workers *river.Workers) {
		personalprofile.AddActivitySyncWorker(workers, service)
	}

	// 1. Pending Profile-to-memory sync guard: v2.base_profile_revision_id is rev_1
	// while activity_sync ran on rev_2 -> must NOT advance v2's base_profile_revision_id.
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		doc := req.BaselineProfile
		doc.Background.Overview = "Manual edit. Alice joined Acme."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added Acme.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var rev3 string
	if err := pool.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&rev3); err != nil {
		t.Fatal(err)
	}
	if rev3 == "rev_2" {
		t.Fatalf("expected activity sync to publish a new revision beyond rev_2")
	}
	var v2Base string
	if err := pool.QueryRow(ctx, `SELECT base_profile_revision_id FROM user_memory_revisions WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=2`).Scan(&v2Base); err != nil {
		t.Fatal(err)
	}
	if v2Base != "rev_1" {
		t.Fatalf("v2 base_profile_revision_id = %q, want rev_1 so pending rev_2 memory_sync is not swallowed", v2Base)
	}

	// 2. Channel 2 style-only run + concurrent daily memory revision v3:
	// synced_style_at must advance, while synced_memory_version must stay at 2
	// so concurrent v3 is NOT skipped.
	if _, err := pool.Exec(ctx, `UPDATE user_memory_revisions SET base_profile_revision_id=$1 WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=2`, rev3); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES('room_activity_style_direct','tenant_acme','Alice Direct','actor_acme_alice','actor_acme_alice','actor_acme_alice_anotherme')
	`); err != nil {
		t.Fatal(err)
	}
	longMsg := strings.Repeat("Please keep the architecture summary crisp and actionable. ", 3)
	for i := 0; i < personalprofile.StyleWeeklyMinCount; i++ {
		if _, err := pool.Exec(ctx, `
			INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at)
			VALUES($1,'tenant_acme','room_activity_style_direct','actor_acme_alice',$2,'[]','conversation',$3)
		`, fmt.Sprintf("msg_style_%d", i), longMsg, time.Now().UTC().Add(-time.Duration(20-i)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	clearActivitySyncCooldown(t, pool)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if len(req.MemoryDelta) != 0 || len(req.HumanMessages) != personalprofile.StyleWeeklyMinCount {
			t.Fatalf("expected style-only run with %d messages, got delta=%d msgs=%d",
				personalprofile.StyleWeeklyMinCount, len(req.MemoryDelta), len(req.HumanMessages))
		}
		if req.HumanMessages[0].Context != "direct" {
			t.Fatalf("expected direct context tag, got %q", req.HumanMessages[0].Context)
		}
		// Simulate nightly dreaming committing v3 concurrently while model runs.
		insertUserMemoryRevision(t, pool, 3, "daily", "# Memory\n\n## Interests\n- Likes bouldering [2026-12-04]\n",
			`[{"edits":[{"op":"add","section":"interests","old":"","text":"Likes bouldering"}]}]`, &rev3)
		doc := req.BaselineProfile
		doc.WritingStyle.Overview = "Alice writes concise, action-oriented messages."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added writing style.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var syncedMem int
	var syncedStyle *time.Time
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version, synced_style_at FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedMem, &syncedStyle); err != nil {
		t.Fatal(err)
	}
	if syncedMem != 2 || syncedStyle == nil {
		t.Fatalf("after concurrent v3 style sync: synced_memory_version=%d (want 2) synced_style_at=%v (want non-nil)", syncedMem, syncedStyle)
	}

	// 3. CAS conflict snooze: a concurrent Profile revision while the model runs
	// snoozes the job instead of overwriting the concurrent edit.
	clearActivitySyncCooldown(t, pool)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if _, execErr := pool.Exec(ctx, `
			INSERT INTO personal_profile_revisions(id,tenant_id,owner_actor_id,prompt_version,markdown,profile)
			VALUES('rev_concurrent','tenant_acme','actor_acme_alice','human-edit-v1','# Alice\n\n## Background\n\nConcurrent edit.',`+"'"+seedDoc("Concurrent edit.")+"'"+`::jsonb)
		`); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := pool.Exec(ctx, `UPDATE personal_profile_currents SET revision_id='rev_concurrent' WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`); execErr != nil {
			t.Fatal(execErr)
		}
		doc := req.BaselineProfile
		doc.Preferences.Overview = "Alice enjoys bouldering."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added bouldering.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var currentAfterCAS string
	if err := pool.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&currentAfterCAS); err != nil {
		t.Fatal(err)
	}
	if currentAfterCAS != "rev_concurrent" {
		t.Fatalf("current revision = %q, want rev_concurrent preserved on CAS conflict", currentAfterCAS)
	}
	var snoozed int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.activity_sync' AND state='scheduled'`).Scan(&snoozed); err != nil {
		t.Fatal(err)
	}
	if snoozed != 1 {
		t.Fatalf("expected 1 snoozed (scheduled) job after CAS conflict, got %d", snoozed)
	}

	// 4. Rollback suppression: cancel the snoozed job, add a rollback v4, and
	// verify v3's undone edit is dropped while synced_memory_version advances to 4.
	if _, err := pool.Exec(ctx, `DELETE FROM river_job WHERE kind='personal_profile.activity_sync'`); err != nil {
		t.Fatal(err)
	}
	insertUserMemoryRevision(t, pool, 4, "rollback", "# Memory\n", `[]`, &rev3)
	modelCalledOnRollback := false
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		modelCalledOnRollback = true
		return personalprofile.ActivitySyncResult{Changed: false, Profile: req.BaselineProfile}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	if modelCalledOnRollback {
		t.Fatalf("expected rollback to suppress v3 edits without calling the model")
	}
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedMem); err != nil {
		t.Fatal(err)
	}
	if syncedMem != 4 {
		t.Fatalf("synced_memory_version = %d after rollback, want 4", syncedMem)
	}
}
