package integration_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	teamhubinternal "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// fakeSearchProviders serves Brave's search API and Tavily's usage/search endpoints.
func fakeSearchProviders(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/brave/res/v1/web/search":
			if r.Header.Get("X-Subscription-Token") != "brave-good" {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"error":{"code":"SUBSCRIPTION_TOKEN_INVALID"}}`))
				return
			}
			w.Header().Set("X-RateLimit-Remaining", "0, 1999")
			_, _ = w.Write([]byte(`{"web":{"results":[{"title":"Rust","url":"https://rust.example/news","description":"release notes"}]}}`))
		case "/tavily/usage":
			if r.Header.Get("Authorization") != "Bearer tvly-good" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"key":{"usage":0},"account":{"current_plan":"Researcher","plan_usage":10,"plan_limit":1000}}`))
		case "/tavily/search":
			if r.Header.Get("Authorization") != "Bearer tvly-good" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"results":[{"title":"Tavily Rust","url":"https://tavily.example/rust","content":"tavily release"}]}`))
		default:
			t.Errorf("unexpected provider call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	registerIntegrationServerCleanup(t, server)
	return server
}

type agentSearchFailure struct {
	Error struct {
		Code    string `json:"code"`
		Details struct {
			Backend       string   `json:"backend"`
			Origin        string   `json:"origin"`
			Reason        string   `json:"reason"`
			MessageID     string   `json:"message_id"`
			InteractionID string   `json:"interaction_id"`
			Next          []string `json:"next"`
			ReadyBackends []string `json:"ready_backends"`
			TipPosted     bool     `json:"tip_posted"`
		} `json:"details"`
	} `json:"error"`
}

// A named search that needs a key posts one blocking card, reused and kept
// current while it waits. A key added from the card is proven by replaying
// the Agent's search, whose results wake the Agent; a key the provider refuses
// is not saved. A key saved from Connectors answers other waiting cards.
func TestWebSearchAsksForAKeyAndReplaysTheSearchWithIt(t *testing.T) {
	allowParallelIntegrationTest(t)
	providers := fakeSearchProviders(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t, withConfig(func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5}, 32))
	}), withDeps(func(deps *app.Deps) {
		deps.WebSearch = websearch.Endpoints{
			Tavily: providers.URL + "/tavily", Brave: providers.URL + "/brave",
			Client: providers.Client(),
		}
	}))
	search := func(body map[string]any) (int, []byte) {
		t.Helper()
		return postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search", body)
	}

	status, body := search(map[string]any{"query": "rust news", "backend": "exa"})
	var failure agentSearchFailure
	decode(t, body, &failure)
	details := failure.Error.Details
	if status != http.StatusConflict || failure.Error.Code != "search_key_requested" || details.Backend != "exa" ||
		details.Origin != "requested" || details.Reason != "missing" || details.InteractionID == "" {
		t.Fatalf("named search without key: %d %s", status, body)
	}
	cardID, cardMessage := details.InteractionID, details.MessageID

	status, body = search(map[string]any{"query": "rust releases", "backend": "brave"})
	decode(t, body, &failure)
	if status != http.StatusConflict || failure.Error.Details.InteractionID != cardID || failure.Error.Details.Origin != "requested" {
		t.Fatalf("second named search: %d %s", status, body)
	}
	var view, request string
	if err := env.pool.QueryRow(t.Context(), `SELECT view::text,request::text FROM decisions WHERE id=$1`, cardID).Scan(&view, &request); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(view, `"backend": "brave"`) || !strings.Contains(view, `"reason": "missing"`) || !strings.Contains(request, "rust releases") {
		t.Fatalf("reused card view=%s request=%s", view, request)
	}

	code, _, listed := env.request(alice, http.MethodGet, "/v0/web-search/backends", nil, "")
	var list websearch.List
	decode(t, listed, &list)
	if code != http.StatusOK || list.DefaultSearch != "" || !list.CanSaveKeys || list.AllowProviderOpen || len(list.Backends) != 5 {
		t.Fatalf("backends: %d %s", code, listed)
	}
	code, _, listed = env.request(alice, http.MethodGet, "/v0/web-search/backends?include_quota=false", nil, "")
	if code != http.StatusOK || strings.Contains(string(listed), `"quota"`) {
		t.Fatalf("backends without quota: %d %s", code, listed)
	}

	saveKey := func(backend, key, decisionID string) (int, []byte) {
		t.Helper()
		payload := map[string]any{"api_key": key}
		if decisionID != "" {
			payload["decision_id"] = decisionID
		}
		code, _, body := env.request(alice, http.MethodPut, "/v0/web-search/backends/"+backend+"/key", payload, "")
		return code, body
	}
	if code, body := saveKey("brave", "brave-bad", cardID); code != http.StatusBadRequest || !strings.Contains(string(body), "WEB_SEARCH_KEY_REJECTED") {
		t.Fatalf("refused key from the card: %d %s", code, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM web_search_keys`); got != 0 {
		t.Fatalf("a refused key was saved")
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE id=$1 AND status='pending'`, cardID); got != 1 {
		t.Fatalf("a refused key ended the card")
	}
	if code, body := saveKey("brave", "brave-good", cardID); code != http.StatusOK || !strings.Contains(string(body), `"key_state":"verified"`) {
		t.Fatalf("key from the card: %d %s", code, body)
	}
	assertBrowserCardHandoff(t, env, cardID, cardMessage, "answered", `"backend": "brave"`,
		`The user added a Brave Search API key. Results of your search for "rust releases" are in the payload below`)
	assertBrowserCardHandoff(t, env, cardID, cardMessage, "answered", `"decision": "configured"`, `"url":"https://rust.example/news"`)

	status, body = search(map[string]any{"query": "rust", "backend": "tavily"})
	decode(t, body, &failure)
	if status != http.StatusConflict || failure.Error.Details.InteractionID == cardID {
		t.Fatalf("tavily search without a key: %d %s", status, body)
	}
	tavilyCard, tavilyMessage := failure.Error.Details.InteractionID, failure.Error.Details.MessageID
	if code, body := saveKey("tavily", "tvly-good", ""); code != http.StatusOK || !strings.Contains(string(body), `"remaining":990`) {
		t.Fatalf("key from Connectors: %d %s", code, body)
	}
	assertBrowserCardHandoff(t, env, tavilyCard, tavilyMessage, "answered", `"backend": "tavily"`,
		"The user added a Tavily API key. Run the command again.\npayload={\"decision\":\"configured\",\"backend\":\"tavily\"}")

	status, body = search(map[string]any{"query": "rust", "backend": "brave", "limit": 5})
	if status != http.StatusOK || !strings.Contains(string(body), "release notes") {
		t.Fatalf("search with the saved key: %d %s", status, body)
	}
	if status, body = search(map[string]any{"query": "rust", "backend": "brave", "sites": []string{"a.example", "b.example"}}); status != http.StatusBadRequest {
		t.Fatalf("two sites on Brave: %d %s", status, body)
	}
	if code, body := saveKey("exa", "exa-key", ""); code != http.StatusOK || !strings.Contains(string(body), `"key_state":"unverified"`) {
		t.Fatalf("Exa key from Connectors: %d %s", code, body)
	}
	code, _, chosen := env.request(alice, http.MethodPut, "/v0/web-search/default", map[string]any{"backend": "exa"}, "")
	if code != http.StatusOK || !strings.Contains(string(chosen), `"chosen_default_search":"exa"`) {
		t.Fatalf("Exa as default: %d %s", code, chosen)
	}
}

// Default search without keys makes no external call, posts one non-waking
// setup_tip card per Human every 24h, and returns 503 + browser_search.
// Quota exhaustion posts a non-waking quota_tip card and returns 402 +
// browser_search; rate limit posts no card; deprecated you/duckduckgo return
// 400 + browser_search; allow_provider_open defaults false and toggles cleanly.
func TestWebSearchDefaultTipsDeprecatedAndSettings(t *testing.T) {
	allowParallelIntegrationTest(t)
	var tavilyMode atomic.Int32 // 0=ok, 1=quota(402), 2=rate(429)
	var providerCalls atomic.Int32
	providers := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/tavily/usage":
			_, _ = w.Write([]byte(`{"key":{"usage":0},"account":{"current_plan":"Free","plan_usage":0,"plan_limit":1000}}`))
		case "/tavily/search":
			switch tavilyMode.Load() {
			case 1:
				w.WriteHeader(http.StatusPaymentRequired)
				_, _ = w.Write([]byte(`{}`))
			case 2:
				w.Header().Set("Retry-After", "12")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{}`))
			default:
				_, _ = w.Write([]byte(`{"results":[{"title":"Tavily Hit","url":"https://t.example/hit","content":"ok"}]}`))
			}
		default:
			t.Errorf("unexpected provider call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	registerIntegrationServerCleanup(t, providers)

	env, alice, issued, roomID := newAgentCLIIdentity(t, withConfig(func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	}), withDeps(func(deps *app.Deps) {
		deps.WebSearch = websearch.Endpoints{
			Tavily: providers.URL + "/tavily",
			Client: providers.Client(),
		}
	}))
	search := func(body map[string]any) (int, []byte) {
		t.Helper()
		return postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/search", body)
	}

	// 1. Deprecated you/duckduckgo return 400 invalid_input + details.next=["browser_search"].
	for _, deprecated := range []string{"duckduckgo", "you"} {
		status, body := search(map[string]any{"query": "postgres", "backend": deprecated})
		var fail agentSearchFailure
		decode(t, body, &fail)
		if status != http.StatusBadRequest || fail.Error.Code != "invalid_input" || fail.Error.Details.Backend != deprecated ||
			len(fail.Error.Details.Next) != 1 || fail.Error.Details.Next[0] != "browser_search" {
			t.Fatalf("deprecated %s search: %d %s", deprecated, status, body)
		}
	}

	// 2. Default search with no keys makes 0 external calls, posts one setup_tip card, returns 503 + browser_search.
	status, body := search(map[string]any{"query": "postgres vacuum"})
	var fail agentSearchFailure
	decode(t, body, &fail)
	if status != http.StatusServiceUnavailable || fail.Error.Code != "dependency_unavailable" ||
		!fail.Error.Details.TipPosted || len(fail.Error.Details.Next) != 1 || fail.Error.Details.Next[0] != "browser_search" {
		t.Fatalf("default search without keys: %d %s", status, body)
	}
	if providerCalls.Load() != 0 {
		t.Fatalf("expected 0 provider calls without keys, got %d", providerCalls.Load())
	}
	var setupTipID, setupTipMsgID string
	if err := env.pool.QueryRow(t.Context(), `
SELECT id, message_id FROM decisions
WHERE kind = 'search_key' AND view->>'reason' = 'setup_tip' AND status = 'pending'`).Scan(&setupTipID, &setupTipMsgID); err != nil {
		t.Fatalf("expected one pending setup_tip card: %v", err)
	}

	// 3. Second default search within 24h returns 503 without posting a duplicate tip card.
	status, body = search(map[string]any{"query": "postgres analyze"})
	fail = agentSearchFailure{}
	decode(t, body, &fail)
	if status != http.StatusServiceUnavailable || fail.Error.Details.TipPosted {
		t.Fatalf("second default search within 24h: %d %s", status, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE kind='search_key'`); got != 1 {
		t.Fatalf("expected 1 search_key card within 24h, got %d", got)
	}

	// 4. Dismissing setup_tip marks it denied and posts ZERO Agent wake messages.
	code, _, denyBody := env.request(alice, http.MethodPost, "/v0/decisions/"+setupTipID, map[string]any{
		"expected_version": 1, "decision": "deny",
	}, "deny-setup-tip")
	if code != http.StatusOK {
		t.Fatalf("deny setup_tip: %d %s", code, denyBody)
	}
	if got := countRows(t, env, `SELECT count(*) FROM messages WHERE card_context_message_id=$1 AND message_kind='agent_runtime'`, setupTipMsgID); got != 0 {
		t.Fatalf("dismissing setup_tip must not wake Agent, got %d handoff messages", got)
	}

	// 5. Effective resources updates on saving a key.
	resourcePath := "/v0/agents/" + acmeOfficialAgentManagementID + "/effective-resources"
	code, _, beforeResBody := agentWorkItemRequest(t, env, http.MethodGet, resourcePath, teamHubInternalToken, "", nil)
	if code != http.StatusOK {
		t.Fatalf("effective-resources before save: %d %s", code, beforeResBody)
	}
	var beforeRes struct {
		EffectiveSHA256      string   `json:"effective_sha256"`
		WebSearchKeyBackends []string `json:"web_search_key_backends"`
	}
	decode(t, beforeResBody, &beforeRes)
	if len(beforeRes.WebSearchKeyBackends) != 0 {
		t.Fatalf("expected no web_search_key_backends before save, got %v", beforeRes.WebSearchKeyBackends)
	}

	if code, _, body := env.request(alice, http.MethodPut, "/v0/web-search/backends/tavily/key", map[string]any{"api_key": "tvly-good"}, ""); code != http.StatusOK {
		t.Fatalf("save tavily key: %d %s", code, body)
	}
	code, _, afterResBody := agentWorkItemRequest(t, env, http.MethodGet, resourcePath, teamHubInternalToken, "", nil)
	if code != http.StatusOK {
		t.Fatalf("effective-resources after save: %d %s", code, afterResBody)
	}
	var afterRes struct {
		EffectiveSHA256      string   `json:"effective_sha256"`
		WebSearchKeyBackends []string `json:"web_search_key_backends"`
	}
	decode(t, afterResBody, &afterRes)
	if len(afterRes.WebSearchKeyBackends) != 1 || afterRes.WebSearchKeyBackends[0] != "tavily" || afterRes.EffectiveSHA256 == beforeRes.EffectiveSHA256 {
		t.Fatalf("effective-resources after save: before=%+v after=%+v", beforeRes, afterRes)
	}

	// 6. Rate limit on default path posts NO tip card and returns 429 + browser_search.
	if _, err := env.pool.Exec(t.Context(), `UPDATE decisions SET created_at = created_at - interval '25 hours' WHERE id = $1`, setupTipID); err != nil {
		t.Fatal(err)
	}
	tavilyMode.Store(2)
	status, body = search(map[string]any{"query": "postgres wal"})
	fail = agentSearchFailure{}
	decode(t, body, &fail)
	if status != http.StatusTooManyRequests || fail.Error.Code != "provider_rate_limited" || fail.Error.Details.TipPosted ||
		len(fail.Error.Details.Next) != 1 || fail.Error.Details.Next[0] != "browser_search" {
		t.Fatalf("default rate limit: %d %s", status, body)
	}

	// 7. Quota exhausted on default path posts one non-waking quota_tip card and returns 402 + browser_search.
	tavilyMode.Store(1)
	status, body = search(map[string]any{"query": "postgres checkpoints"})
	fail = agentSearchFailure{}
	decode(t, body, &fail)
	if status != http.StatusPaymentRequired || fail.Error.Code != "search_quota_exhausted" || !fail.Error.Details.TipPosted ||
		len(fail.Error.Details.Next) != 1 || fail.Error.Details.Next[0] != "browser_search" {
		t.Fatalf("default quota exhausted: %d %s", status, body)
	}
	var quotaTipID, quotaTipMsgID string
	if err := env.pool.QueryRow(t.Context(), `
SELECT id, message_id FROM decisions
WHERE kind = 'search_key' AND view->>'reason' = 'quota_tip' AND status = 'pending'`).Scan(&quotaTipID, &quotaTipMsgID); err != nil {
		t.Fatalf("expected pending quota_tip card: %v", err)
	}
	// Saving another key settles quota_tip without waking Agent.
	if code, _, body := env.request(alice, http.MethodPut, "/v0/web-search/backends/exa/key", map[string]any{"api_key": "exa-key", "decision_id": quotaTipID}, ""); code != http.StatusOK {
		t.Fatalf("save exa key from quota_tip: %d %s", code, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE id=$1 AND status='answered'`, quotaTipID); got != 1 {
		t.Fatalf("expected quota_tip settled as answered")
	}
	if got := countRows(t, env, `SELECT count(*) FROM messages WHERE card_context_message_id=$1 AND message_kind='agent_runtime'`, quotaTipMsgID); got != 0 {
		t.Fatalf("settling quota_tip must not wake Agent, got %d handoff messages", got)
	}

	// 8. allow_provider_open defaults false and updates via PUT /v0/web-search/settings.
	status, agentListBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/backends/query", map[string]any{"include_quota": false})
	if status != http.StatusOK || !strings.Contains(string(agentListBody), `"allow_provider_open":false`) {
		t.Fatalf("agent backends query default allow_provider_open false: %d %s", status, agentListBody)
	}
	code, _, settingsBody := env.request(alice, http.MethodPut, "/v0/web-search/settings", map[string]any{"allow_provider_open": true}, "")
	if code != http.StatusOK || !strings.Contains(string(settingsBody), `"allow_provider_open":true`) {
		t.Fatalf("enable allow_provider_open: %d %s", code, settingsBody)
	}
	status, agentListBody = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/backends/query", map[string]any{"include_quota": false})
	if status != http.StatusOK || !strings.Contains(string(agentListBody), `"allow_provider_open":true`) {
		t.Fatalf("agent backends query allow_provider_open true: %d %s", status, agentListBody)
	}
	code, _, settingsBody = env.request(alice, http.MethodPut, "/v0/web-search/settings", map[string]any{"allow_provider_open": false}, "")
	if code != http.StatusOK || !strings.Contains(string(settingsBody), `"allow_provider_open":false`) {
		t.Fatalf("disable allow_provider_open: %d %s", code, settingsBody)
	}
}

// Local browser search works out of the box, so AnotherMe onboarding skips the
// legacy profile_setup_web_search boost card and advances directly from apps
// to profile_setup_sources.
func TestOnboardingIncludesSkippableWebSearchBoostStep(t *testing.T) {
	allowParallelIntegrationTest(t)
	f := newProfileSetupFixture(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	})
	f.decideApps(t, "skipped")

	var webSearchCards int
	if err := f.pool.QueryRow(t.Context(), `SELECT count(*) FROM decisions WHERE room_id=$1 AND kind=$2`, f.roomID, typedcard.DecisionKindProfileSetupWebSearch).Scan(&webSearchCards); err != nil {
		t.Fatal(err)
	}
	if webSearchCards != 0 {
		t.Fatalf("expected onboarding to skip profile_setup_web_search, found %d cards", webSearchCards)
	}
	sourcesID, _, _ := f.card(t, typedcard.DecisionKindProfileSetupSources)
	if sourcesID == "" {
		t.Fatal("expected profile_setup_sources card immediately after skipping apps")
	}
}

// Non-blocking search_key tip cards (setup_tip, quota_tip) must never inherit
// X-TeamHub-Run-Id onto messages.local_run_id or satisfy the Run's reply check.
func TestSearchTipCardDoesNotSatisfyRunReplyStatus(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, issued, roomID := newAgentCLIIdentity(t, withConfig(func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	}))

	const epoch = "search-tip-reply-epoch"
	code, _, body := agentWorkItemRequest(t, env, http.MethodPost, "/v0/agent-runtime/contexts", teamHubInternalToken, "", map[string]any{
		"target_residency": "active",
		"ref":              map[string]any{"kind": "meta", "agent_id": acmeOfficialAgentManagementID, "room_id": roomID},
	})
	if code != http.StatusOK {
		t.Fatalf("ensure context: %d %s", code, body)
	}
	var ensured struct {
		Context struct {
			ContextKey string `json:"context_key"`
		} `json:"context"`
	}
	decode(t, body, &ensured)
	contextKey := ensured.Context.ContextKey

	if code, _, body = agentWorkItemRequest(t, env, http.MethodPost, "/v0/agent-runtime/epochs", teamHubInternalToken, "", map[string]any{
		"epoch": epoch,
	}); code != http.StatusOK {
		t.Fatalf("start epoch: %d %s", code, body)
	}
	code, _, body = agentWorkItemRequest(t, env, http.MethodPost, "/v0/agent-runtime/trusted-turns", teamHubInternalToken, "", map[string]any{
		"context_key": contextKey,
		"epoch":       epoch,
		"inputs":      []any{runtimeHTTPInput("search-tip-input", "please search")},
	})
	if code != http.StatusOK {
		t.Fatalf("submit turn: %d %s", code, body)
	}
	var submitted teamhubinternal.SubmitAgentTrustedTurnResult
	decode(t, body, &submitted)
	runID := submitted.RunId
	if code, _, body = agentWorkItemRequest(t, env, http.MethodPost, "/v0/agent-runtime/runs/claim", teamHubInternalToken, "", map[string]any{
		"context_key": contextKey,
		"epoch":       epoch,
		"claim_id":    "claim-search-tip",
	}); code != http.StatusOK {
		t.Fatalf("claim run: %d %s", code, body)
	}

	reqBody, _ := json.Marshal(map[string]any{"query": "postgres vacuum"})
	req, err := http.NewRequest(http.MethodPost, env.server.URL+"/api/agent/v1/web/search", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TeamHub-Room-Id", roomID)
	req.Header.Set("X-TeamHub-Run-Id", runID)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var fail agentSearchFailure
	decode(t, raw, &fail)
	if resp.StatusCode != http.StatusServiceUnavailable || !fail.Error.Details.TipPosted {
		t.Fatalf("default search with X-TeamHub-Run-Id: %d %s", resp.StatusCode, raw)
	}

	var tipMsgID string
	var tipLocalRunID *string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT d.message_id, m.local_run_id
		FROM decisions d
		JOIN messages m ON m.id = d.message_id
		WHERE d.kind = 'search_key' AND d.view->>'reason' = 'setup_tip'`).Scan(&tipMsgID, &tipLocalRunID); err != nil {
		t.Fatalf("load setup_tip message: %v", err)
	}
	if tipMsgID == "" || tipLocalRunID != nil {
		t.Fatalf("setup_tip message=%q local_run_id=%v, want NULL", tipMsgID, tipLocalRunID)
	}

	replyStatusPath := "/v0/agent-runtime/runs/reply-status?context_key=" + url.QueryEscape(contextKey) + "&local_run_id=" + url.QueryEscape(runID)
	code, _, body = agentWorkItemRequest(t, env, http.MethodGet, replyStatusPath, teamHubInternalToken, "", nil)
	if code != http.StatusOK {
		t.Fatalf("reply-status: %d %s", code, body)
	}
	var replyStatus teamhubinternal.AgentLocalRunReplyStatus
	decode(t, body, &replyStatus)
	if replyStatus.Replied || (replyStatus.RepliedInboxIds != nil && len(*replyStatus.RepliedInboxIds) != 0) {
		t.Fatalf("reply-status after setup_tip = %s, want replied=false and empty inboxes", body)
	}
}
