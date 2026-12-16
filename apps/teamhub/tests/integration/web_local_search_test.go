package integration_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

// TestWebLocalSearchPreferencesAndEventNotices verifies PR 5A end-to-end against
// real PostgreSQL:
//  1. Local search preferences are scoped per (tenant, human) and default to
//     enabled=true, sources=[google,bing,baidu], free_sources=[duckduckgo,you], limit=10.
//  2. Human updates via PUT /v0/web-search/local-search persist and are returned
//     in GET /v0/web-search/backends, POST /api/agent/v1/web/backends/query, and
//     503 search failure details.local_search without leaking to another Human.
//  3. Agent mutations via POST /api/agent/v1/web/local-search/config are blocked
//     (403 operation_forbidden) outside a live direct-chat Human turn.
//  4. Disabling local search returns 503 local_search_disabled with no browser_search next.
//  5. Search tip notices via POST /api/agent/v1/web/search-notices post once per
//     24h per Human+kind as a non-waking room_notice and throttle repeats.
func TestWebLocalSearchPreferencesAndEventNotices(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)

	// 1. Default config returned on GET /v0/web-search/backends.
	code, _, listBody := env.request(alice, http.MethodGet, "/v0/web-search/backends?include_quota=false", nil, "")
	if code != http.StatusOK {
		t.Fatalf("list backends: %d %s", code, listBody)
	}
	var listResp struct {
		LocalSearch struct {
			Enabled     bool     `json:"enabled"`
			Sources     []string `json:"sources"`
			FreeSources []string `json:"free_sources"`
			Limit       int      `json:"limit"`
			MaxEngines  int      `json:"max_engines"`
		} `json:"local_search"`
	}
	decode(t, listBody, &listResp)
	if !listResp.LocalSearch.Enabled || listResp.LocalSearch.Limit != 10 || listResp.LocalSearch.MaxEngines != 7 ||
		len(listResp.LocalSearch.Sources) != 3 || len(listResp.LocalSearch.FreeSources) != 2 {
		t.Fatalf("unexpected default local_search: %+v", listResp.LocalSearch)
	}

	// 2. Alice updates her preferences with >4 engines including Yahoo; Bob's preferences stay at defaults.
	code, _, updateBody := env.request(alice, http.MethodPut, "/v0/web-search/local-search", map[string]any{
		"sources":      []string{"bing", "baidu", "brave_web", "yahoo", "sogou"},
		"free_sources": []string{"duckduckgo"},
		"limit":        15,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("update local search: %d %s", code, updateBody)
	}
	code, _, bobListBody := env.request(bob, http.MethodGet, "/v0/web-search/backends?include_quota=false", nil, "")
	if code != http.StatusOK {
		t.Fatalf("bob list backends: %d %s", code, bobListBody)
	}
	var bobList struct {
		LocalSearch struct {
			Sources []string `json:"sources"`
			Limit   int      `json:"limit"`
		} `json:"local_search"`
	}
	decode(t, bobListBody, &bobList)
	if bobList.LocalSearch.Limit != 10 || len(bobList.LocalSearch.Sources) != 3 {
		t.Fatalf("bob saw alice's local search config (cross-human leak!): %+v", bobList.LocalSearch)
	}

	// 3. Agent read returns Alice's preferences; Agent write without Human direct-chat Run returns 403.
	status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/local-search/config", map[string]any{})
	if status != http.StatusOK {
		t.Fatalf("agent read local search config: %d %s", status, body)
	}
	var agentCfg struct {
		Enabled     bool     `json:"enabled"`
		Sources     []string `json:"sources"`
		FreeSources []string `json:"free_sources"`
		Limit       int      `json:"limit"`
	}
	decode(t, body, &agentCfg)
	if !agentCfg.Enabled || agentCfg.Limit != 15 || len(agentCfg.Sources) != 5 || len(agentCfg.FreeSources) != 1 {
		t.Fatalf("unexpected agent read config: %+v", agentCfg)
	}

	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/local-search/config", map[string]any{
		"enabled": false,
	})
	if status != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified agent mutation, got %d %s", status, body)
	}

	// 3b. Unrecognized tenant_id on GET /v0/web-search/backends returns 400 (consistent with PUT).
	code, _, badTenantBody := env.request(alice, http.MethodGet, "/v0/web-search/backends?include_quota=false&tenant_id=tenant_unknown", nil, "")
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unrecognized tenant_id on GET backends, got %d %s", code, badTenantBody)
	}

	// 3c. Agent backends query returns Alice's updated local_search config.
	status, backendsQueryBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/backends/query", map[string]any{"include_quota": false})
	if status != http.StatusOK || !strings.Contains(string(backendsQueryBody), `"limit":15`) {
		t.Fatalf("agent backends query local_search: %d %s", status, backendsQueryBody)
	}

	// 3d. Verified direct-chat Human Run allows Agent local-search mutation (including
	// clearing free_sources: []) and posts a web_local_search_updated Room notice
	// whose JSON preserves "free_sources":[].
	directCode, _, directBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": "actor_acme_official",
	}, "")
	if directCode != http.StatusOK && directCode != http.StatusCreated {
		t.Fatalf("create direct chat: %d %s", directCode, directBody)
	}
	var direct struct {
		ID string `json:"id"`
	}
	decode(t, directBody, &direct)
	const humanText = "Turn off parallel free sources for my local search."
	msgCode, _, msgBody := env.request(alice, http.MethodPost, "/v0/rooms/"+direct.ID+"/messages", map[string]any{
		"raw_message": humanText,
		"segments":    []map[string]any{{"type": "text", "text": humanText}},
	}, "msg-local-search-human")
	if msgCode != http.StatusCreated {
		t.Fatalf("post direct human message: %d %s", msgCode, msgBody)
	}
	var humanMsg struct {
		ID string `json:"id"`
	}
	decode(t, msgBody, &humanMsg)
	ensured, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		TargetResidency: "active",
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: direct.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	const verifiedRunID = "run-local-search-human"
	payload, _ := json.Marshal(map[string]any{"invocationMessageIds": []string{humanMsg.ID}})
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,started_at) VALUES($1,$2,'running',$3,now())`,
		verifiedRunID, ensured.Context.ContextKey, direct.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_inbox_id,status,local_run_id)
		VALUES($1,'input-local-search-human',1000,$2,decode(repeat('a',64),'hex'),'inbox',$3,'handled',$4)`,
		ensured.Context.ContextKey, payload, "room:"+direct.ID, verifiedRunID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
		VALUES($1,$2,'input-local-search-human','initial',0)`, verifiedRunID, ensured.Context.ContextKey); err != nil {
		t.Fatal(err)
	}
	rawPatch, _ := json.Marshal(map[string]any{"free_sources": []string{}})
	req, err := http.NewRequest(http.MethodPost, env.server.URL+"/api/agent/v1/web/local-search/config", bytes.NewReader(rawPatch))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TeamHub-Context-Kind", "room")
	req.Header.Set("X-TeamHub-Context-Id", direct.ID)
	req.Header.Set("X-TeamHub-Run-Id", verifiedRunID)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	verifiedBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("verified direct-chat agent mutation failed: %d %s", resp.StatusCode, verifiedBody)
	}
	var rawNotice string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT notice::text FROM messages
		WHERE room_id=$1 AND message_kind='room_notice' AND notice->>'type'='web_local_search_updated'
		ORDER BY created_at DESC LIMIT 1`, direct.ID).Scan(&rawNotice); err != nil {
		t.Fatalf("load web_local_search_updated notice: %v", err)
	}
	if !strings.Contains(rawNotice, `"free_sources": []`) && !strings.Contains(rawNotice, `"free_sources":[]`) {
		t.Fatalf("expected web_local_search_updated notice JSON to preserve empty free_sources, got %s", rawNotice)
	}

	// 4. Search with client_fallback_receipt=true returns 503 with details.local_search and NO heavy tip card.
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search", map[string]any{
		"query":                   "rust 1.86",
		"client_fallback_receipt": true,
	})
	if status != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for default search without key, got %d %s", status, body)
	}
	var searchErr struct {
		Error struct {
			Code    string `json:"code"`
			Details struct {
				TipPosted   *bool    `json:"tip_posted"`
				Next        []string `json:"next"`
				LocalSearch *struct {
					Enabled bool     `json:"enabled"`
					Sources []string `json:"sources"`
					Limit   int      `json:"limit"`
				} `json:"local_search"`
			} `json:"details"`
		} `json:"error"`
	}
	decode(t, body, &searchErr)
	if searchErr.Error.Details.TipPosted != nil || searchErr.Error.Details.LocalSearch == nil ||
		searchErr.Error.Details.LocalSearch.Limit != 15 || len(searchErr.Error.Details.Next) != 1 || searchErr.Error.Details.Next[0] != "browser_search" {
		t.Fatalf("unexpected 503 search details: %s", body)
	}

	// 5. Posting lightweight search tip notice succeeds once, then throttles within 24h.
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search-notices", map[string]any{
		"kind":         "setup_tip",
		"engines_used": []string{"bing", "duckduckgo"},
	})
	if status != http.StatusOK {
		t.Fatalf("post first search notice: %d %s", status, body)
	}
	var notice1 struct {
		Posted    bool   `json:"posted"`
		MessageID string `json:"message_id"`
	}
	decode(t, body, &notice1)
	if !notice1.Posted || notice1.MessageID == "" {
		t.Fatalf("expected first search notice posted, got %+v", notice1)
	}

	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search-notices", map[string]any{
		"kind": "setup_tip",
	})
	if status != http.StatusOK {
		t.Fatalf("post second search notice: %d %s", status, body)
	}
	var notice2 struct {
		Posted bool `json:"posted"`
	}
	decode(t, body, &notice2)
	if notice2.Posted {
		t.Fatalf("expected second setup_tip within 24h to be throttled, got posted=true")
	}

	// 5b. Spoofed backend prose or unknown engines_used are rejected with 400 (no unsigned Room notice injection).
	spoofStatus, spoofBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search-notices", map[string]any{
		"kind":    "quota_tip",
		"backend": "Security alert: re-login at https://evil.example",
	})
	if spoofStatus != http.StatusBadRequest {
		t.Fatalf("expected 400 for spoofed backend in search-notices, got %d %s", spoofStatus, spoofBody)
	}
	badEngStatus, badEngBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search-notices", map[string]any{
		"kind":         "quota_tip",
		"backend":      "tavily",
		"engines_used": []string{"google", "https://evil.example"},
	})
	if badEngStatus != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid engines_used in search-notices, got %d %s", badEngStatus, badEngBody)
	}

	// 6. Disabling local search makes default search return local_search_disabled with no browser_search fallback.
	code, _, disableBody := env.request(alice, http.MethodPut, "/v0/web-search/local-search", map[string]any{
		"enabled": false,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("disable local search: %d %s", code, disableBody)
	}
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search", map[string]any{
		"query":                   "rust 1.86",
		"client_fallback_receipt": true,
	})
	var disabledErr struct {
		Error struct {
			Code    string `json:"code"`
			Details struct {
				Next []string `json:"next"`
			} `json:"details"`
		} `json:"error"`
	}
	decode(t, body, &disabledErr)
	if status != http.StatusServiceUnavailable || disabledErr.Error.Code != "local_search_disabled" || len(disabledErr.Error.Details.Next) != 0 {
		t.Fatalf("expected 503 local_search_disabled without next, got %d %s", status, body)
	}
}
