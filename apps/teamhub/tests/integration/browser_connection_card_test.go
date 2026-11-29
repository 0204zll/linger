package integration_test

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

// browserLocalComputers answers browser connection reads with a settable state;
// a configure connects Chrome and a skip switches to isolated mode unless
// skipErr is configured.
type browserLocalComputers struct {
	recordingLocalComputers
	mu        sync.Mutex
	state     string
	skipErr   error
	skipCalls []roomagent.LocalBrowserConnectionCommand
}

func (c *browserLocalComputers) setState(state string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = state
}

func (c *browserLocalComputers) setSkipErr(err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.skipErr = err
}

func (c *browserLocalComputers) recordedSkipCalls() []roomagent.LocalBrowserConnectionCommand {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]roomagent.LocalBrowserConnectionCommand(nil), c.skipCalls...)
}

func (c *browserLocalComputers) ConnectLocalBrowser(_ context.Context, command roomagent.LocalBrowserConnectionCommand) (roomagent.LocalBrowserConnectionStatus, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch command.Action {
	case roomagent.LocalBrowserConnectionConfigure:
		c.state = "connected"
	case roomagent.LocalBrowserConnectionSkip:
		c.skipCalls = append(c.skipCalls, command)
		if c.skipErr != nil {
			return roomagent.LocalBrowserConnectionStatus{}, c.skipErr
		}
		c.state = "isolated"
		return roomagent.LocalBrowserConnectionStatus{Mode: "isolated", State: c.state, Platform: "darwin"}, nil
	}
	return roomagent.LocalBrowserConnectionStatus{Mode: "user_chrome", State: c.state, Platform: "darwin"}, nil
}

// An Agent whose owner has not connected Chrome posts one browser connection
// card, reused while pending. The owner's connection resolves it and wakes the
// Agent; a decline resolves the next one and tells the Agent to stop.
func TestBrowserConnectionCardSettlesOnConnectAndDecline(t *testing.T) {
	allowParallelIntegrationTest(t)
	computers := &browserLocalComputers{state: "not_connected"}
	env, alice, issued, roomID := newAgentCLIIdentity(t, withLocalComputers(computers))
	var computerID string
	if err := env.pool.QueryRow(t.Context(), `SELECT computer_id FROM agent_registrations WHERE actor_id='actor_acme_official'`).Scan(&computerID); err != nil {
		t.Fatal(err)
	}
	request := func() (int, string) {
		t.Helper()
		status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/computer/browser-connection", map[string]any{})
		return status, string(body)
	}
	// The fixture Agent runs on Alice's Local Computer.
	if got := countRows(t, env, `SELECT count(*) FROM local_computers WHERE computer_id=$1 AND owner_tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`, computerID); got != 1 {
		t.Fatalf("fixture Computer owner rows=%d", got)
	}

	status, body := request()
	if status != http.StatusOK || !strings.Contains(body, `"status":"connection_requested"`) {
		t.Fatalf("first request: %d %s", status, body)
	}
	var first struct {
		InteractionID string `json:"interaction_id"`
		MessageID     string `json:"message_id"`
	}
	decode(t, []byte(body), &first)
	if status, body := request(); status != http.StatusOK || !strings.Contains(body, first.InteractionID) {
		t.Fatalf("pending card was not reused: %d %s", status, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE room_id=$1 AND status='pending'
 AND kind='browser_connection' AND view->>'computer_id'=$2 AND decider_actor_id='actor_acme_alice'`, roomID, computerID); got != 1 {
		t.Fatalf("pending browser connection cards=%d", got)
	}

	code, _, response := env.request(alice, http.MethodPut, "/v0/tenants/tenant_acme/local-computers/"+computerID+"/browser-connection",
		map[string]any{"extension_token": "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U_-"}, "")
	if code != http.StatusOK || strings.Contains(string(response), "A1b2C3d4") {
		t.Fatalf("connect: %d %s", code, response)
	}
	assertBrowserCardHandoff(t, env, first.InteractionID, first.MessageID, "answered", `"decision": "connected"`, "the user connected their everyday Chrome")
	if status, body := request(); status != http.StatusOK || body != `{"status":"ready"}` {
		t.Fatalf("connected request: %d %s", status, body)
	}

	computers.setState("token_invalid")
	status, body = request()
	var second struct {
		InteractionID string `json:"interaction_id"`
		MessageID     string `json:"message_id"`
	}
	decode(t, []byte(body), &second)
	if status != http.StatusOK || second.InteractionID == "" || second.InteractionID == first.InteractionID {
		t.Fatalf("second request: %d %s", status, body)
	}
	if code, _, body := env.request(alice, http.MethodPost, "/v0/decisions/"+second.InteractionID, map[string]any{
		"expected_version": 1, "decision": "approve",
	}, "browser-approve-"+second.InteractionID); code != http.StatusBadRequest {
		t.Fatalf("approve is not a browser connection decision: %d %s", code, body)
	}
	if code, _, body := env.request(alice, http.MethodPost, "/v0/decisions/"+second.InteractionID, map[string]any{
		"expected_version": 1, "decision": "deny",
	}, "browser-deny-"+second.InteractionID); code != http.StatusOK {
		t.Fatalf("decline: %d %s", code, body)
	}
	assertBrowserCardHandoff(t, env, second.InteractionID, second.MessageID, "denied", `"decision": "deny"`, "the user declined to connect their everyday Chrome")
}

// Skipping a browser connection card persists the owner's skip preference on
// the Local Computer before settling the card; a stale version never calls the
// Daemon, and a failed skip leaves the card open without waking the Agent.
func TestBrowserConnectionCardSettlesOnSkipAndAbortsOnSkipFailure(t *testing.T) {
	allowParallelIntegrationTest(t)
	computers := &browserLocalComputers{state: "not_connected"}
	env, alice, issued, roomID := newAgentCLIIdentity(t, withLocalComputers(computers))
	var computerID string
	if err := env.pool.QueryRow(t.Context(), `SELECT computer_id FROM agent_registrations WHERE actor_id='actor_acme_official'`).Scan(&computerID); err != nil {
		t.Fatal(err)
	}
	status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/computer/browser-connection", map[string]any{})
	if status != http.StatusOK || !strings.Contains(string(body), `"status":"connection_requested"`) {
		t.Fatalf("request card: %d %s", status, body)
	}
	var card struct {
		InteractionID string `json:"interaction_id"`
		MessageID     string `json:"message_id"`
	}
	decode(t, body, &card)

	// Stale expected_version must be rejected without calling the Daemon's skip action.
	if code, _, resp := env.request(alice, http.MethodPost, "/v0/decisions/"+card.InteractionID, map[string]any{
		"expected_version": 99, "decision": "skipped",
	}, "browser-skip-stale-"+card.InteractionID); code != http.StatusConflict {
		t.Fatalf("stale skip status=%d body=%s, want 409", code, resp)
	}
	if calls := computers.recordedSkipCalls(); len(calls) != 0 {
		t.Fatalf("stale skip invoked Daemon: %+v", calls)
	}

	// A Daemon skip failure must fail the request and leave the card pending with no handoff.
	computers.setSkipErr(roomagent.ErrLocalBrowserConnectionFailed)
	if code, _, resp := env.request(alice, http.MethodPost, "/v0/decisions/"+card.InteractionID, map[string]any{
		"expected_version": 1, "decision": "skipped",
	}, "browser-skip-fail-"+card.InteractionID); code != http.StatusBadGateway {
		t.Fatalf("failing skip status=%d body=%s, want 502", code, resp)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE id=$1 AND status='pending'`, card.InteractionID); got != 1 {
		t.Fatalf("card did not stay pending after failed skip: rows=%d", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM messages WHERE card_context_message_id=$1 AND message_kind='agent_runtime'`, card.MessageID); got != 0 {
		t.Fatalf("handoff message was emitted despite failed skip: rows=%d", got)
	}

	// Once the Daemon accepts skip, the card settles as answered/skipped and wakes the Agent.
	computers.setSkipErr(nil)
	if code, _, resp := env.request(alice, http.MethodPost, "/v0/decisions/"+card.InteractionID, map[string]any{
		"expected_version": 1, "decision": "skipped",
	}, "browser-skip-ok-"+card.InteractionID); code != http.StatusOK {
		t.Fatalf("skip status=%d body=%s, want 200", code, resp)
	}
	calls := computers.recordedSkipCalls()
	if len(calls) != 2 {
		t.Fatalf("skip calls=%d, want 2 (1 failed + 1 succeeded)", len(calls))
	}
	last := calls[len(calls)-1]
	if last.TenantID != "tenant_acme" || last.OwnerActorID != "actor_acme_alice" || last.ComputerID != computerID {
		t.Fatalf("unexpected skip command: %+v", last)
	}
	assertBrowserCardHandoff(t, env, card.InteractionID, card.MessageID, "answered", `"decision": "skipped"`, "chose to skip connecting their Chrome and use Linger's built-in browser. Continue the browser task now.")
}

func assertBrowserCardHandoff(t *testing.T, env *testEnv, decisionID, cardMessageID, wantStatus, answer, handoff string) {
	t.Helper()
	var status, stored string
	if err := env.pool.QueryRow(t.Context(), `SELECT status,answer::text FROM decisions WHERE id=$1`, decisionID).Scan(&status, &stored); err != nil {
		t.Fatal(err)
	}
	if status != wantStatus || !strings.Contains(stored, answer) {
		t.Fatalf("card %s status=%s answer=%s", decisionID, status, stored)
	}
	var text, disposition string
	if err := env.pool.QueryRow(t.Context(), `SELECT message.body,
 (SELECT disposition FROM agent_inbox_message_disposition('tenant_acme','actor_acme_official',NULL,'room:'||message.room_id,message.id))
 FROM messages message WHERE message.card_context_message_id=$1 AND message.message_kind='agent_runtime'`, cardMessageID).Scan(&text, &disposition); err != nil {
		t.Fatal(err)
	}
	if disposition != "notify" || !strings.Contains(text, handoff) {
		t.Fatalf("handoff disposition=%s body=%q", disposition, text)
	}
}
