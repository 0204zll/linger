package integration_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestAgentSameRunDuplicateVisibleMessageGuard(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, credential, roomA := newAgentCLIIdentity(t, skipping(app.PresentationLoop))
	ctx := t.Context()
	token := credential.AccessToken

	// Enable AnotherMe on the Agent so presentation-sequences can also be tested
	// against the same active Run guard.
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET agent_type='anotherme', receives_all_messages=false, represented_human_actor_id='actor_acme_alice'
		WHERE actor_id='actor_acme_official'
	`); err != nil {
		t.Fatal(err)
	}

	roomB := createPrivateRoom(t, env, alice, "Second Room", "dup-guard-room-b")
	if code, body := putRoomMember(t, env, alice, roomB, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent to roomB: %d %s", code, body)
	}

	runtime := agentruntimestate.New(env.pool)
	const fence = "dup-guard-epoch"
	startRuntimeEpoch(t, runtime, fence)

	startRunningRoomRun := func(roomID, tag string) (string, string) {
		t.Helper()
		askID := createHumanMessage(t, env, alice, roomID, "Please build the animation "+tag, "dup-ask-"+tag)
		ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
			Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID},
			TargetResidency: "active",
		})
		if err != nil {
			t.Fatalf("ensure context %s: %v", tag, err)
		}
		claimed, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
			ClaimID: "dup-claim-pre-" + tag, ContextKey: ensured.Context.ContextKey, Epoch: fence,
		})
		if err != nil {
			t.Fatalf("pre-claim run %s: %v", tag, err)
		}
		var runID string
		if claimed.Run != nil {
			runID = claimed.Run.RunID
		} else {
			input := runtimeInput("dup-input-"+tag, "trusted_turn", "room:"+roomID, "Build "+tag)
			input.SourceMessageID = askID
			submitted, err := runtime.SubmitTrustedTurn(ctx, agentruntimestate.SubmitTrustedTurnInput{
				ContextKey: ensured.Context.ContextKey,
				Epoch:      fence,
				Inputs:     []agentruntimestate.RuntimeInput{input},
			})
			if err != nil {
				t.Fatalf("submit turn %s: %v", tag, err)
			}
			claimed, err = runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
				ClaimID: "dup-claim-" + tag, ContextKey: ensured.Context.ContextKey, Epoch: fence,
			})
			if err != nil || claimed.Run == nil || claimed.Run.RunID != submitted.RunID {
				t.Fatalf("claim run %s: claimed=%+v want=%q err=%v", tag, claimed, submitted.RunID, err)
			}
			runID = claimed.Run.RunID
		}
		opened, err := runtime.OpenRuntimeStatus(ctx, agentruntimestate.OpenStatusInput{
			ContextKey: ensured.Context.ContextKey, Epoch: fence,
			LocalRunID: runID, InitialSourceIDs: []string{"room:" + roomID},
		})
		if err != nil || !opened.Opened || opened.RoomID != roomID {
			t.Fatalf("open status %s: opened=%+v want room=%q err=%v", tag, opened, roomID, err)
		}
		return ensured.Context.ContextKey, runID
	}

	finishRun := func(contextKey, runID string) {
		t.Helper()
		if _, err := runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
			ContextKey: contextKey, Epoch: fence, RunID: runID,
			Terminal: json.RawMessage(`{"type":"succeeded"}`),
		}); err != nil {
			t.Fatalf("finish run %s: %v", runID, err)
		}
	}

	decodeMessageID := func(body []byte) string {
		t.Helper()
		var receipt struct {
			Accepted  bool   `json:"accepted"`
			MessageID string `json:"message_id"`
		}
		decode(t, body, &receipt)
		if !receipt.Accepted || receipt.MessageID == "" {
			t.Fatalf("unexpected commit receipt: %s", body)
		}
		return receipt.MessageID
	}

	assertDuplicateError := func(code int, body []byte, wantExistingID string) {
		t.Helper()
		if code != http.StatusConflict {
			t.Fatalf("status=%d want=409 body=%s", code, body)
		}
		var envelope teamhubagentapi.AgentApiErrorEnvelope
		decode(t, body, &envelope)
		if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeDuplicateMessage {
			t.Fatalf("error.code=%q want=%q body=%s", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeDuplicateMessage, body)
		}
		if !strings.Contains(envelope.Error.Message, "teamhub task create") {
			t.Fatalf("duplicate_message guidance missing actionable task hint: %q", envelope.Error.Message)
		}
		if wantExistingID != "" {
			if envelope.Error.Details == nil || envelope.Error.Details.ExistingMessageId == nil || *envelope.Error.Details.ExistingMessageId != wantExistingID {
				t.Fatalf("existing_message_id=%+v want=%q body=%s", envelope.Error.Details, wantExistingID, body)
			}
		}
	}

	postJSONWithRun := func(path, roomID, runID string, payload any) (int, []byte) {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-TeamHub-Context-Kind", "room")
		req.Header.Set("X-TeamHub-Context-Id", roomID)
		if runID != "" {
			req.Header.Set("X-TeamHub-Run-Id", runID)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, body
	}

	contextA, run1 := startRunningRoomRun(roomA, "run1")

	// 1. Exact duplicate in same Run + same Room is rejected, while exact
	// idempotent retry of the original invocation still succeeds as replay.
	ackText := "Got it, I will build the Three.js animation now."
	firstMeta := agentTextMessage("room:"+roomA, "dup-exact-1", ackText)
	code, firstBody := commitAgentMessageForRun(t, env, token, "room", roomA, run1, firstMeta)
	if code != http.StatusOK {
		t.Fatalf("first send failed: %d %s", code, firstBody)
	}
	firstMessageID := decodeMessageID(firstBody)
	if countRows(t, env, `SELECT count(*) FROM messages WHERE id=$1 AND local_run_id=$2`, firstMessageID, run1) != 1 {
		t.Fatalf("first message %s was not attributed to run %s", firstMessageID, run1)
	}

	code, replayBody := commitAgentMessageForRun(t, env, token, "room", roomA, run1, firstMeta)
	if code != http.StatusOK || !agentMessageReplayMatches(t, firstBody, replayBody) {
		t.Fatalf("idempotent replay must still succeed: %d %s", code, replayBody)
	}

	beforeCount := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND author_actor_id='actor_acme_official'`, roomA)
	code, body := commitAgentMessageForRun(t, env, token, "room", roomA, run1, agentTextMessage("room:"+roomA, "dup-exact-2", ackText))
	assertDuplicateError(code, body, firstMessageID)
	if afterCount := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND author_actor_id='actor_acme_official'`, roomA); afterCount != beforeCount {
		t.Fatalf("rejected duplicate persisted message: before=%d after=%d", beforeCount, afterCount)
	}

	// 2. Whitespace, punctuation, case, Markdown, and unspaced-script normalized
	// duplicates (including across --continuing changes) are rejected.
	normMeta := agentTextMessage("room:"+roomA, "dup-norm-1", "> **GOT IT** — I will `build` the Three.js animation now!\n")
	normMeta["continues"] = true
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, normMeta)
	assertDuplicateError(code, body, firstMessageID)

	unspacedAckA := "\u6536\u5230\uff0c\u5148\u786e\u8ba4\u4e00\u4e0b\u65b9\u5411\uff0c\u518d\u52a8\u624b\u3002"
	unspacedAckB := "\u6536\u5230, \u5148\u786e\u8ba4\u4e00\u4e0b\u65b9\u5411, \u518d\u52a8\u624b!"
	unspacedMeta := agentTextMessage("room:"+roomA, "dup-unspaced-1", unspacedAckA)
	unspacedMeta["continues"] = true
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, unspacedMeta)
	if code != http.StatusOK {
		t.Fatalf("first unspaced send failed: %d %s", code, body)
	}
	unspacedMsgID := decodeMessageID(body)
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, agentTextMessage("room:"+roomA, "dup-unspaced-2", unspacedAckB))
	assertDuplicateError(code, body, unspacedMsgID)

	// 3. Distinct progress updates in the same Run are allowed.
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, agentTextMessage("room:"+roomA, "dup-distinct-1", "Step 1: created animation.html."))
	if code != http.StatusOK {
		t.Fatalf("distinct step 1 failed: %d %s", code, body)
	}
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, agentTextMessage("room:"+roomA, "dup-distinct-2", "Step 2: verified animation.html."))
	if code != http.StatusOK {
		t.Fatalf("distinct step 2 failed: %d %s", code, body)
	}

	// 4. Same message in a Thread Inbox of the same Room (same Run) is allowed
	// once, then blocked on a repeat in that Thread.
	code, _, threadBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomA+"/messages/"+firstMessageID+"/thread", map[string]any{}, "dup-thread")
	if code != http.StatusCreated && code != http.StatusOK {
		t.Fatalf("create Thread: %d %s", code, threadBody)
	}
	var threadResp struct {
		Room struct {
			ID string `json:"id"`
		} `json:"room"`
	}
	decode(t, threadBody, &threadResp)
	threadID := threadResp.Room.ID

	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, agentTextMessage("thread:"+threadID, "dup-thread-1", ackText))
	if code != http.StatusOK {
		t.Fatalf("same text in Thread Inbox should be allowed: %d %s", code, body)
	}
	threadMsgID := decodeMessageID(body)
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run1, agentTextMessage("thread:"+threadID, "dup-thread-2", ackText))
	assertDuplicateError(code, body, threadMsgID)

	// Same message in a different Room (different Run) is allowed.
	contextB, runB := startRunningRoomRun(roomB, "runB")
	code, body = commitAgentMessageForRun(t, env, token, "room", roomB, runB, agentTextMessage("room:"+roomB, "dup-roomB-1", ackText))
	if code != http.StatusOK {
		t.Fatalf("same text in different Room should be allowed: %d %s", code, body)
	}
	finishRun(contextB, runB)

	// 5. Same message in a different Run of the same Room is allowed.
	finishRun(contextA, run1)
	contextA, run2 := startRunningRoomRun(roomA, "run2")
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("room:"+roomA, "dup-run2-1", ackText))
	if code != http.StatusOK {
		t.Fatalf("same text in a new Run should be allowed: %d %s", code, body)
	}

	// 6. Non-text / attachment-differentiated messages are not falsely rejected,
	// while an identical re-upload of the exact same bytes + text IS rejected.
	deliverText := "Here is the build."
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("room:"+roomA, "dup-attach-text", deliverText))
	if code != http.StatusOK {
		t.Fatalf("text-only deliverable failed: %d %s", code, body)
	}
	attachMeta := func(seed string) map[string]any {
		return map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte(seed)),
			"inbox_id":      "room:" + roomA,
			"segments": []map[string]any{
				{"type": "text", "content": deliverText},
				{"type": "document", "upload_id": "upload_0", "mode": "file"},
			},
		}
	}
	uploadV1 := agentCommitUpload{ID: "upload_0", Filename: "app.html", Format: "html", MediaType: "text/html", Content: []byte("<html>v1</html>")}
	uploadV2 := agentCommitUpload{ID: "upload_0", Filename: "app.html", Format: "html", MediaType: "text/html", Content: []byte("<html>v2</html>")}

	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, attachMeta("dup-attach-v1"), uploadV1)
	if code != http.StatusOK {
		t.Fatalf("text+attachment v1 should not collide with text-only: %d %s", code, body)
	}
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, attachMeta("dup-attach-v2"), uploadV2)
	if code != http.StatusOK {
		t.Fatalf("attachment v2 with different bytes should be allowed: %d %s", code, body)
	}
	attachV2MsgID := decodeMessageID(body)
	docsBeforeDupUpload := countRows(t, env, `SELECT count(*) FROM documents WHERE creator_actor_id='actor_acme_official'`)
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, attachMeta("dup-attach-v2-repeat"), uploadV2)
	assertDuplicateError(code, body, attachV2MsgID)
	if docsAfter := countRows(t, env, `SELECT count(*) FROM documents WHERE creator_actor_id='actor_acme_official'`); docsAfter != docsBeforeDupUpload {
		t.Fatalf("rejected duplicate upload leaked Document rows: before=%d after=%d", docsBeforeDupUpload, docsAfter)
	}

	fragmentMeta := func(seed, html string) map[string]any {
		return map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte(seed)),
			"inbox_id":      "room:" + roomA,
			"segments": []map[string]any{
				{"type": "fragment", "title": "Preview", "content": html},
			},
		}
	}
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, fragmentMeta("dup-frag-1", "<div>v1</div>"))
	if code != http.StatusOK {
		t.Fatalf("fragment v1 failed: %d %s", code, body)
	}
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, fragmentMeta("dup-frag-2", "<div>v2</div>"))
	if code != http.StatusOK {
		t.Fatalf("fragment v2 with different HTML should be allowed: %d %s", code, body)
	}
	fragV2MsgID := decodeMessageID(body)
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, fragmentMeta("dup-frag-2-repeat", "<div>v2</div>"))
	assertDuplicateError(code, body, fragV2MsgID)

	// Native Markdown uploads stay guarded even after native import clears
	// documents.current_version_id and retains native_import_source_version_id.
	markdownMeta := func(seed string) map[string]any {
		return map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte(seed)),
			"inbox_id":      "room:" + roomA,
			"segments": []map[string]any{
				{"type": "text", "content": "Here is the Markdown report."},
				{"type": "document", "upload_id": "upload_0"},
			},
		}
	}
	markdownV1 := agentCommitUpload{ID: "upload_0", Filename: "report.md", Format: "markdown", MediaType: "text/markdown", Content: []byte("# Report\n\nVersion 1.\n")}
	markdownV2 := agentCommitUpload{ID: "upload_0", Filename: "report.md", Format: "markdown", MediaType: "text/markdown", Content: []byte("# Report\n\nVersion 2.\n")}
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, markdownMeta("dup-md-v1"), markdownV1)
	if code != http.StatusOK {
		t.Fatalf("native Markdown upload v1 failed: %d %s", code, body)
	}
	var mdReceipt struct {
		MessageID string `json:"message_id"`
		Resources []struct {
			DocumentID string `json:"document_id"`
		} `json:"resources"`
	}
	decode(t, body, &mdReceipt)
	if mdReceipt.MessageID == "" || len(mdReceipt.Resources) != 1 || mdReceipt.Resources[0].DocumentID == "" {
		t.Fatalf("unexpected Markdown receipt: %s", body)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE documents
		SET current_version_id = NULL, native_import_status = 'completed'
		WHERE id = $1 AND native_import_source_version_id IS NOT NULL
	`, mdReceipt.Resources[0].DocumentID); err != nil {
		t.Fatal(err)
	}
	docsBeforeDupMarkdown := countRows(t, env, `SELECT count(*) FROM documents WHERE creator_actor_id='actor_acme_official'`)
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, markdownMeta("dup-md-v1-repeat"), markdownV1)
	assertDuplicateError(code, body, mdReceipt.MessageID)
	if docsAfter := countRows(t, env, `SELECT count(*) FROM documents WHERE creator_actor_id='actor_acme_official'`); docsAfter != docsBeforeDupMarkdown {
		t.Fatalf("rejected duplicate native Markdown upload leaked Document rows: before=%d after=%d", docsBeforeDupMarkdown, docsAfter)
	}
	code, body = commitAgentMessageForRun(t, env, token, "room", roomA, run2, markdownMeta("dup-md-v2"), markdownV2)
	if code != http.StatusOK {
		t.Fatalf("modified native Markdown upload v2 should be allowed: %d %s", code, body)
	}

	// 7. Concurrent duplicate sends (parent Room, Thread Inbox, and
	// attachment/fragment writes upgrading agent_registrations and rooms locks)
	// serialize without PostgreSQL deadlocks.
	assertConcurrentDuplicatePair := func(name string, sendA, sendB func() (int, []byte)) {
		t.Helper()
		var wg sync.WaitGroup
		results := make([]int, 2)
		bodies := make([][]byte, 2)
		for index, fn := range []func() (int, []byte){sendA, sendB} {
			wg.Add(1)
			go func(i int, call func() (int, []byte)) {
				defer wg.Done()
				results[i], bodies[i] = call()
			}(index, fn)
		}
		wg.Wait()
		okCount, conflictCount := 0, 0
		for index, status := range results {
			switch status {
			case http.StatusOK:
				okCount++
			case http.StatusConflict:
				assertDuplicateError(status, bodies[index], "")
				conflictCount++
			default:
				t.Fatalf("%s concurrent send %d returned unexpected status=%d body=%s", name, index, status, bodies[index])
			}
		}
		if okCount != 1 || conflictCount != 1 {
			t.Fatalf("%s concurrent duplicate sends got ok=%d conflict=%d want 1/1", name, okCount, conflictCount)
		}
	}

	assertConcurrentDuplicatePair(
		"parent-room text",
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("room:"+roomA, "dup-concurrent-a", "Concurrent confirmation."))
		},
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("room:"+roomA, "dup-concurrent-b", "Concurrent confirmation."))
		},
	)

	assertConcurrentDuplicatePair(
		"thread text",
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("thread:"+threadID, "dup-concurrent-thread-a", "Concurrent thread confirmation."))
		},
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("thread:"+threadID, "dup-concurrent-thread-b", "Concurrent thread confirmation."))
		},
	)

	concurrentUpload := agentCommitUpload{ID: "upload_0", Filename: "bundle.html", Format: "html", MediaType: "text/html", Content: []byte("<html>concurrent</html>")}
	concurrentAttachMeta := func(seed string) map[string]any {
		return map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte(seed)),
			"inbox_id":      "room:" + roomA,
			"segments": []map[string]any{
				{"type": "text", "content": "Concurrent artifact delivery."},
				{"type": "document", "upload_id": "upload_0", "mode": "file"},
			},
		}
	}
	assertConcurrentDuplicatePair(
		"room attachment",
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, concurrentAttachMeta("dup-concurrent-file-a"), concurrentUpload)
		},
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, concurrentAttachMeta("dup-concurrent-file-b"), concurrentUpload)
		},
	)

	// Distinct concurrent fragment + plain text sends in the same Run both commit
	// cleanly without deadlocking on agent_registrations lock upgrades.
	var mixedWG sync.WaitGroup
	mixedCodes := make([]int, 2)
	mixedBodies := make([][]byte, 2)
	mixedCalls := []func() (int, []byte){
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, fragmentMeta("dup-concurrent-mixed-frag", "<div>concurrent-mixed</div>"))
		},
		func() (int, []byte) {
			return commitAgentMessageForRun(t, env, token, "room", roomA, run2, agentTextMessage("room:"+roomA, "dup-concurrent-mixed-text", "Distinct concurrent text update."))
		},
	}
	for index, call := range mixedCalls {
		mixedWG.Add(1)
		go func(i int, fn func() (int, []byte)) {
			defer mixedWG.Done()
			mixedCodes[i], mixedBodies[i] = fn()
		}(index, call)
	}
	mixedWG.Wait()
	for index, status := range mixedCodes {
		if status != http.StatusOK {
			t.Fatalf("mixed concurrent send %d failed: status=%d body=%s", index, status, mixedBodies[index])
		}
	}

	// 8. Presentation sequences also block bubbles that duplicate an already-sent
	// visible message in the same Run.
	code, body = postJSONWithRun("/api/agent/v1/presentation-sequences", roomA, run2, map[string]any{
		"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("dup-seq-1")),
		"inbox_id":      "room:" + roomA,
		"messages": []map[string]string{
			{"content": "Got it — I will build the Three.js animation now!", "pause_before": "none"},
			{"content": "Starting now.", "pause_before": "brief"},
		},
	})
	assertDuplicateError(code, body, "")

	finishRun(contextA, run2)

	// 9. Direct messages in a Direct Room Run also reject same-Run duplicates
	// and serialize concurrent duplicate sends cleanly without deadlocks.
	directRoom := createDirectRoomFixture(t, env, alice, "actor_acme_official")
	contextDirect, runDirect := startRunningRoomRun(directRoom, "runDirect")
	code, body = postJSONWithRun("/api/agent/v1/direct-messages", directRoom, runDirect, map[string]any{
		"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("dup-dm-1")),
		"messages":      []string{"Direct confirmation."},
	})
	if code != http.StatusOK {
		t.Fatalf("first direct message failed: %d %s", code, body)
	}
	code, body = postJSONWithRun("/api/agent/v1/direct-messages", directRoom, runDirect, map[string]any{
		"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("dup-dm-2")),
		"messages":      []string{"Direct confirmation!"},
	})
	assertDuplicateError(code, body, "")

	assertConcurrentDuplicatePair(
		"direct-message",
		func() (int, []byte) {
			return postJSONWithRun("/api/agent/v1/direct-messages", directRoom, runDirect, map[string]any{
				"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("dup-dm-concurrent-a")),
				"messages":      []string{"Concurrent direct update."},
			})
		},
		func() (int, []byte) {
			return postJSONWithRun("/api/agent/v1/direct-messages", directRoom, runDirect, map[string]any{
				"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("dup-dm-concurrent-b")),
				"messages":      []string{"Concurrent direct update."},
			})
		},
	)
	finishRun(contextDirect, runDirect)
}

func createDirectRoomFixture(t *testing.T, env *testEnv, human *http.Client, agentActorID string) string {
	t.Helper()
	code, _, body := env.request(human, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": agentActorID,
	}, "")
	if code != http.StatusOK && code != http.StatusCreated {
		t.Fatalf("open direct room: %d %s", code, body)
	}
	var room struct {
		ID string `json:"id"`
	}
	decode(t, body, &room)
	if room.ID == "" {
		t.Fatalf("direct room missing id: %s", body)
	}
	return room.ID
}
