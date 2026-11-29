package integration_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// TestComputerAppApprovalsMetaTaskAlterEgoAndPersistentGrants exercises the
// PostgreSQL paths behind macOS per-app Computer Use approvals: meta-Room
// "task" approval decided after the asking Run ends and claimed by the resumed
// Run (without leaking to unrelated later Runs), pending-card reuse by bundle,
// single-use "once" approvals, alter_ego task-wide approvals, and persistent
// "always" grants (owner check, partial-index ON CONFLICT upsert, list/revoke).
func TestComputerAppApprovalsMetaTaskAlterEgoAndPersistentGrants(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://127.0.0.1:1")
	const (
		roomID     = "computer-app-grants-room"
		computerID = "computer_app_grants_mac"
		fence      = "computer-app-grants-instance"
	)
	insertRuntimeRoomMembership(t, env.pool, roomID)
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at)
VALUES($1,'Alice Mac','online','tenant_acme','actor_acme_alice',clock_timestamp())`, computerID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations SET computer_id=$1 WHERE actor_id='actor_acme_official' AND tenant_id='tenant_acme'`, computerID); err != nil {
		t.Fatal(err)
	}

	service := agentruntimestate.New(env.pool)
	ensured, err := service.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: testRuntimeAgentID, RoomID: roomID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	startRuntimeEpoch(t, service, fence)
	metaKey := ensured.Context.ContextKey

	runSeq := 0
	startRun := func(contextKey, prompt string) string {
		t.Helper()
		runSeq++
		claimed, err := service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
			ClaimID:    fmt.Sprintf("claim-queued-%d", runSeq),
			ContextKey: contextKey,
			Epoch:      fence,
		})
		if err != nil {
			t.Fatal(err)
		}
		if claimed.Run != nil {
			return claimed.Run.RunID
		}
		if _, err := service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
			ContextKey: contextKey,
			Epoch:      fence,
			Inputs: []agentruntimestate.RuntimeInput{
				runtimeInput(fmt.Sprintf("input-%d", runSeq), "trusted_turn", "", prompt),
			},
		}); err != nil {
			t.Fatal(err)
		}
		claimed, err = service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
			ClaimID:    fmt.Sprintf("claim-%d", runSeq),
			ContextKey: contextKey,
			Epoch:      fence,
		})
		if err != nil || claimed.Run == nil {
			t.Fatalf("claim run=%+v err=%v", claimed, err)
		}
		return claimed.Run.RunID
	}
	finishRun := func(contextKey, runID string) {
		t.Helper()
		if _, err := service.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
			ContextKey: contextKey,
			Epoch:      fence,
			RunID:      runID,
			Terminal:   json.RawMessage(`{"type":"succeeded"}`),
		}); err != nil {
			t.Fatal(err)
		}
	}

	type reviewOutcome struct {
		Decision      string `json:"decision"`
		ApprovalScope string `json:"approval_scope"`
		InteractionID string `json:"interaction_id"`
		Message       string `json:"message"`
	}
	reviewApp := func(contextKey, runID, requestID, tool, input, bundleID, appName string) (int, reviewOutcome) {
		t.Helper()
		status, body := agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodPost, "/v0/agent-runtime/permission-reviews", teamHubInternalToken, map[string]any{
			"context_key":       contextKey,
			"execution_run_ref": runID,
			"operation_id":      "op-" + requestID,
			"request_id":        requestID,
			"environment":       map[string]any{"platform": "darwin"},
			"action": map[string]any{
				"runtime": "codex",
				"surface": "computer",
				"tool":    tool,
				"input":   input,
			},
			"evidence": map[string]any{
				"desktop": map[string]any{
					"bundle_id": bundleID,
					"app":       appName,
				},
			},
		})
		var out reviewOutcome
		if status == http.StatusOK {
			decode(t, body, &out)
		}
		return status, out
	}
	decide := func(decisionID, decision, scope, key string) (int, []byte) {
		t.Helper()
		payload := map[string]any{"expected_version": 1, "decision": decision}
		if scope != "" {
			payload["approval_scope"] = scope
		}
		code, _, body := env.request(alice, http.MethodPost, "/v0/decisions/"+decisionID, payload, key)
		return code, body
	}

	// 1. Meta Room "Allow for this task" decided AFTER Run 1 ends covers Run 2
	// without re-prompting, and does not leak to a later unrelated Run 3.
	run1 := startRun(metaKey, "Open Safari and read tabs")
	status, first := reviewApp(metaKey, run1, "safari-1", "mcp__computer__launch_app", `{"bundle_id":"com.apple.Safari"}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || first.Decision != "needs_approval" || first.InteractionID == "" {
		t.Fatalf("run1 first review=%d %+v", status, first)
	}
	// A different Safari tool call while the card is pending reuses it by bundle.
	status, pendingReuse := reviewApp(metaKey, run1, "safari-2", "mcp__computer__get_window_state", `{"pid":42}`, "com.apple.safari", "Safari")
	if status != http.StatusOK || pendingReuse.Decision != "needs_approval" || pendingReuse.InteractionID != first.InteractionID {
		t.Fatalf("pending bundle reuse=%d %+v want=%s", status, pendingReuse, first.InteractionID)
	}
	// Run 1 finishes before the sponsor clicks the card.
	finishRun(metaKey, run1)
	if code, body := decide(first.InteractionID, "approve", "task", "approve-meta-task"); code != http.StatusOK {
		t.Fatalf("approve meta task=%d %s", code, body)
	}

	// Approval wakes Run 2: two concurrent retries on Safari both succeed with
	// ApprovalScope "task" without opening a second card.
	run2 := startRun(metaKey, "Continue after Safari approval")
	var wg sync.WaitGroup
	results := make([]reviewOutcome, 2)
	statuses := make([]int, 2)
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			statuses[idx], results[idx] = reviewApp(
				metaKey, run2, fmt.Sprintf("safari-run2-concurrent-%d", idx),
				"mcp__computer__click", fmt.Sprintf(`{"pid":42,"x":%d}`, 10+idx),
				"com.apple.Safari", "Safari",
			)
		}(i)
	}
	wg.Wait()
	for i := range 2 {
		if statuses[i] != http.StatusOK || results[i].Decision != "allow" || results[i].ApprovalScope != "task" || results[i].InteractionID != first.InteractionID {
			t.Fatalf("run2 concurrent retry[%d]=%d %+v want allow/task/%s", i, statuses[i], results[i], first.InteractionID)
		}
	}
	// Another Safari call later in Run 2 continues to match the claimed grant.
	status, run2More := reviewApp(metaKey, run2, "safari-run2-more", "mcp__computer__type_text", `{"pid":42,"text":"hello"}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || run2More.Decision != "allow" || run2More.ApprovalScope != "task" {
		t.Fatalf("run2 second Safari call=%d %+v", status, run2More)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE kind='runtime_permission' AND request->>'context_key'=$1 AND lower(view->'computer_app'->>'bundle_id')='com.apple.safari'`, metaKey); got != 1 {
		t.Fatalf("expected exactly 1 Safari card across Run 1 and Run 2, got %d", got)
	}
	finishRun(metaKey, run2)

	// An unrelated Run 3 in the same Meta Room must NOT inherit Run 2's claimed
	// task approval; it opens a fresh approval card.
	run3 := startRun(metaKey, "Unrelated later request")
	status, run3Res := reviewApp(metaKey, run3, "safari-run3", "mcp__computer__launch_app", `{"bundle_id":"com.apple.Safari"}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || run3Res.Decision != "needs_approval" || run3Res.InteractionID == "" || run3Res.InteractionID == first.InteractionID {
		t.Fatalf("run3 must open a new card: %d %+v", status, run3Res)
	}
	finishRun(metaKey, run3)

	// 2. Single-use "once" approval covers only the exact retried action.
	if code, body := decide(run3Res.InteractionID, "approve", "once", "approve-meta-once"); code != http.StatusOK {
		t.Fatalf("approve once=%d %s", code, body)
	}
	run4 := startRun(metaKey, "Retry exact once action")
	status, onceAllowed := reviewApp(metaKey, run4, "safari-once-retry", "mcp__computer__launch_app", `{"bundle_id":"com.apple.Safari"}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || onceAllowed.Decision != "allow" || onceAllowed.ApprovalScope != "once" || onceAllowed.InteractionID != run3Res.InteractionID {
		t.Fatalf("once retry=%d %+v", status, onceAllowed)
	}
	// A different Safari call in the same Run is not covered by "once".
	status, onceMiss := reviewApp(metaKey, run4, "safari-once-other", "mcp__computer__click", `{"pid":42,"x":99}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || onceMiss.Decision != "needs_approval" || onceMiss.InteractionID == "" {
		t.Fatalf("different action after once=%d %+v", status, onceMiss)
	}

	// 3. Persistent "always" grant checks Computer ownership, upserts idempotently
	// on the active partial unique index, and is listable/revocable via HTTP.
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET owner_actor_id='actor_acme_official' WHERE computer_id=$1`, computerID); err != nil {
		t.Fatal(err)
	}
	if code, body := decide(onceMiss.InteractionID, "approve", "always", "approve-always-wrong-owner"); code != http.StatusForbidden {
		t.Fatalf("non-owner always approval=%d %s, want 403", code, body)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET owner_actor_id='actor_acme_alice' WHERE computer_id=$1`, computerID); err != nil {
		t.Fatal(err)
	}
	if code, body := decide(onceMiss.InteractionID, "approve", "always", "approve-always-owner"); code != http.StatusOK {
		t.Fatalf("owner always approval=%d %s", code, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE id=$1 AND expires_at IS NULL`, onceMiss.InteractionID); got != 1 {
		t.Fatalf("expected persistent always decision %s to clear expires_at", onceMiss.InteractionID)
	}
	status, alwaysAllow := reviewApp(metaKey, run4, "safari-always-1", "mcp__computer__type_text", `{"pid":42,"text":"world"}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || alwaysAllow.Decision != "allow" || alwaysAllow.ApprovalScope != "always" {
		t.Fatalf("always grant lookup=%d %+v", status, alwaysAllow)
	}
	finishRun(metaKey, run4)

	// A second "always" approval for the same bundle (different casing + name)
	// exercises the partial unique index ON CONFLICT DO UPDATE path cleanly.
	run5 := startRun(metaKey, "Open Notes then upsert Safari grant")
	status, notesCard := reviewApp(metaKey, run5, "notes-always-upsert", "mcp__computer__launch_app", `{"bundle_id":"com.apple.Notes"}`, "com.apple.Notes", "Notes")
	if status != http.StatusOK || notesCard.Decision != "needs_approval" {
		t.Fatalf("notes card=%d %+v", status, notesCard)
	}
	// Rewrite the pending card's bundle to upper-case Safari so deciding it
	// "always" collides with the active com.apple.safari grant.
	if _, err := env.pool.Exec(t.Context(), `
UPDATE decisions
SET view = jsonb_set(jsonb_set(view, '{computer_app,bundle_id}', '"COM.APPLE.SAFARI"'), '{computer_app,app_name}', '"Safari Preview"')
WHERE id=$1`, notesCard.InteractionID); err != nil {
		t.Fatal(err)
	}
	if code, body := decide(notesCard.InteractionID, "approve", "always", "approve-always-upsert"); code != http.StatusOK {
		t.Fatalf("always upsert=%d %s", code, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM local_computer_app_grants WHERE tenant_id='tenant_acme' AND computer_id=$1 AND agent_actor_id='actor_acme_official' AND lower(bundle_id)='com.apple.safari' AND status='active'`, computerID); got != 1 {
		t.Fatalf("active safari grant count after upsert=%d, want 1", got)
	}
	grantsPath := "/v0/tenants/tenant_acme/local-computers/" + computerID + "/app-grants"
	code, _, listBody := env.request(alice, http.MethodGet, grantsPath, nil, "")
	if code != http.StatusOK {
		t.Fatalf("list app grants=%d %s", code, listBody)
	}
	var grantList struct {
		Items []struct {
			ID       string `json:"id"`
			BundleID string `json:"bundle_id"`
			AppName  string `json:"app_name"`
		} `json:"items"`
	}
	decode(t, listBody, &grantList)
	if len(grantList.Items) != 1 || grantList.Items[0].BundleID != "com.apple.safari" || grantList.Items[0].AppName != "Safari Preview" {
		t.Fatalf("unexpected grant list=%+v", grantList.Items)
	}
	grantID := grantList.Items[0].ID
	if code, _, body := env.request(alice, http.MethodDelete, grantsPath+"/"+grantID, nil, ""); code != http.StatusNoContent {
		t.Fatalf("revoke app grant=%d %s", code, body)
	}
	if code, _, body := env.request(alice, http.MethodDelete, grantsPath+"/"+grantID, nil, ""); code != http.StatusNotFound {
		t.Fatalf("double revoke app grant=%d %s, want 404", code, body)
	}
	// After revocation, Safari requires approval again.
	status, afterRevoke := reviewApp(metaKey, run5, "safari-after-revoke", "mcp__computer__click", `{"pid":42,"x":5}`, "com.apple.Safari", "Safari")
	if status != http.StatusOK || afterRevoke.Decision != "needs_approval" {
		t.Fatalf("after revoke=%d %+v, want needs_approval", status, afterRevoke)
	}
	finishRun(metaKey, run5)

	// 4. Alter-ego Task "task" approval covers every Run of that delegated Task.
	const taskID = "task_computer_app_scope"
	seedTaskActivityParticipant(t, env, taskID, roomID)
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO work_item_room_links(work_item_id,tenant_id,link_type,room_id,linked_by_actor_id)
VALUES($1,'tenant_acme','origin',$2,'actor_acme_alice')`, taskID, roomID); err != nil {
		t.Fatal(err)
	}
	alterEgoEnsured, err := service.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "alter_ego", AgentID: testRuntimeAgentID, TaskID: taskID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	alterKey := alterEgoEnsured.Context.ContextKey
	aeRun1 := startRun(alterKey, "Open Notes in delegated task")
	status, aeCard := reviewApp(alterKey, aeRun1, "ae-notes-1", "mcp__computer__launch_app", `{"bundle_id":"com.apple.Notes"}`, "com.apple.Notes", "Notes")
	if status != http.StatusOK || aeCard.Decision != "needs_approval" || aeCard.InteractionID == "" {
		t.Fatalf("alter_ego first review=%d %+v", status, aeCard)
	}
	finishRun(alterKey, aeRun1)
	if code, body := decide(aeCard.InteractionID, "approve", "task", "approve-alter-ego-task"); code != http.StatusOK {
		t.Fatalf("approve alter_ego task=%d %s", code, body)
	}
	for i := range 2 {
		aeRun := startRun(alterKey, fmt.Sprintf("Alter-ego resumed run %d", i+2))
		status, aeAllow := reviewApp(alterKey, aeRun, fmt.Sprintf("ae-notes-run-%d", i+2), "mcp__computer__click", fmt.Sprintf(`{"pid":88,"x":%d}`, i+1), "com.apple.Notes", "Notes")
		if status != http.StatusOK || aeAllow.Decision != "allow" || aeAllow.ApprovalScope != "task" {
			t.Fatalf("alter_ego run %d=%d %+v, want allow/task", i+2, status, aeAllow)
		}
		finishRun(alterKey, aeRun)
	}

	// 5. A newer denied decision for the same context and bundle invalidates
	// an already-claimed task approval for its claiming Run.
	cards := typedcard.New(env.pool)
	denyRun1 := startRun(metaKey, "Open TextEdit")
	status, textEditCard := reviewApp(metaKey, denyRun1, "textedit-1", "mcp__computer__launch_app", `{"bundle_id":"com.apple.TextEdit"}`, "com.apple.TextEdit", "TextEdit")
	if status != http.StatusOK || textEditCard.Decision != "needs_approval" || textEditCard.InteractionID == "" {
		t.Fatalf("textedit first review=%d %+v", status, textEditCard)
	}
	finishRun(metaKey, denyRun1)
	if code, body := decide(textEditCard.InteractionID, "approve", "task", "approve-textedit-task"); code != http.StatusOK {
		t.Fatalf("approve textedit task=%d %s", code, body)
	}
	denyRun2 := startRun(metaKey, "Claim TextEdit task approval")
	status, claimedAllow := reviewApp(metaKey, denyRun2, "textedit-claim", "mcp__computer__click", `{"pid":77,"x":1}`, "com.apple.TextEdit", "TextEdit")
	if status != http.StatusOK || claimedAllow.Decision != "allow" || claimedAllow.ApprovalScope != "task" {
		t.Fatalf("claim textedit task=%d %+v", status, claimedAllow)
	}
	claimedID, err := cards.ClaimRuntimeComputerTaskApproval(t.Context(), metaKey, "com.apple.TextEdit", denyRun2)
	if err != nil || claimedID != textEditCard.InteractionID {
		t.Fatalf("ClaimRuntimeComputerTaskApproval before deny=(%q, %v), want %q", claimedID, err, textEditCard.InteractionID)
	}
	finishRun(metaKey, denyRun2)

	denyRun3 := startRun(metaKey, "Open TextEdit again to deny")
	status, denyCard := reviewApp(metaKey, denyRun3, "textedit-deny-card", "mcp__computer__launch_app", `{"bundle_id":"com.apple.TextEdit"}`, "com.apple.TextEdit", "TextEdit")
	if status != http.StatusOK || denyCard.Decision != "needs_approval" || denyCard.InteractionID == "" {
		t.Fatalf("textedit second card=%d %+v", status, denyCard)
	}
	if code, body := decide(denyCard.InteractionID, "deny", "", "deny-textedit-newer"); code != http.StatusOK {
		t.Fatalf("deny textedit=%d %s", code, body)
	}
	finishRun(metaKey, denyRun3)

	afterDenyID, err := cards.ClaimRuntimeComputerTaskApproval(t.Context(), metaKey, "com.apple.TextEdit", denyRun2)
	if err != nil || afterDenyID != "" {
		t.Fatalf("ClaimRuntimeComputerTaskApproval after newer deny=(%q, %v), want empty", afterDenyID, err)
	}
}
