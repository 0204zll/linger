package voice

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// The Runtime offers page tools only when the live context names web, so a
// session the Mobile App created must reach it as mobile.
func TestLiveContextNamesTheSessionClient(t *testing.T) {
	for _, tc := range []struct {
		client string
		want   teamhubinternal.VoiceLiveContextClient
	}{
		{voicemedia.ClientWeb, teamhubinternal.VoiceLiveContextClientWeb},
		{voicemedia.ClientMobile, teamhubinternal.VoiceLiveContextClientMobile},
		{"", teamhubinternal.VoiceLiveContextClientWeb},
	} {
		got := liveContextClient(voicelive.Session{Client: tc.client})
		if got == nil || *got != tc.want {
			t.Fatalf("client %q = %v, want %q", tc.client, got, tc.want)
		}
	}
}

func TestBuildLiveContextBaseProjectsCascadedFields(t *testing.T) {
	session := voicelive.Session{
		ID:           "vs_cascaded_1",
		TenantID:     "ten_1",
		RoomID:       "room_1",
		HumanActorID: "act_human",
		Agent:        store.Actor{ID: "act_agent", DisplayName: "Linger"},
		AgentType:    "anotherme",
		Client:       voicemedia.ClientWeb,
		LiveEngine:   voicemedia.LiveEngineCascaded,
	}
	ctx := buildLiveContextBase(
		session,
		"Private",
		voicelive.UserMemory{Name: "Bo"},
		nil,
		[]voicelive.HistoryMessage{{Role: "user", Text: "Hello"}},
	)
	if ctx.LiveEngine == nil || *ctx.LiveEngine != teamhubinternal.Cascaded {
		t.Fatalf("LiveEngine = %v, want cascaded", ctx.LiveEngine)
	}
	if ctx.TenantId == nil || *ctx.TenantId != "ten_1" {
		t.Fatalf("TenantId = %v, want ten_1", ctx.TenantId)
	}
	if ctx.OwnerActorId == nil || *ctx.OwnerActorId != "act_human" {
		t.Fatalf("OwnerActorId = %v, want act_human", ctx.OwnerActorId)
	}
	if ctx.AgentActorId == nil || *ctx.AgentActorId != "act_agent" {
		t.Fatalf("AgentActorId = %v, want act_agent", ctx.AgentActorId)
	}
	if !strings.Contains(ctx.Instructions, "Cascaded Speech Pipeline Constraints") {
		t.Fatalf("expected cascaded instructions, got: %s", ctx.Instructions)
	}
	if len(ctx.History) != 1 || ctx.History[0].Text != "Hello" {
		t.Fatalf("unexpected history: %+v", ctx.History)
	}

	// Direct Rooms with non-AnotherMe Agents must omit AgentActorId so Node
	// Services routes via OwnerActorId instead of failing placement lookup.
	for _, agentType := range []string{"general", ""} {
		directSession := session
		directSession.Agent = store.Actor{ID: "act_general", DisplayName: "Planner"}
		directSession.AgentType = agentType
		directCtx := buildLiveContextBase(directSession, "Planner", voicelive.UserMemory{Name: "Bo"}, nil, nil)
		if directCtx.AgentActorId != nil {
			t.Fatalf("agentType=%q: AgentActorId = %v, want nil", agentType, *directCtx.AgentActorId)
		}
		if directCtx.TenantId == nil || *directCtx.TenantId != "ten_1" {
			t.Fatalf("agentType=%q: TenantId = %v, want ten_1", agentType, directCtx.TenantId)
		}
		if directCtx.OwnerActorId == nil || *directCtx.OwnerActorId != "act_human" {
			t.Fatalf("agentType=%q: OwnerActorId = %v, want act_human", agentType, directCtx.OwnerActorId)
		}
		if directCtx.AgentName != "Planner" {
			t.Fatalf("agentType=%q: AgentName = %q, want Planner", agentType, directCtx.AgentName)
		}
	}

	// Default / xAI session selects xai engine and non-cascaded instructions.
	session.LiveEngine = ""
	xaiCtx := buildLiveContextBase(session, "Private", voicelive.UserMemory{Name: "Bo"}, nil, nil)
	if xaiCtx.LiveEngine == nil || *xaiCtx.LiveEngine != teamhubinternal.Xai {
		t.Fatalf("default LiveEngine = %v, want xai", xaiCtx.LiveEngine)
	}
	if strings.Contains(xaiCtx.Instructions, "Cascaded Speech Pipeline Constraints") {
		t.Fatalf("unexpected cascaded instructions on xAI session")
	}
}

func TestVoiceLiveToolsForEngineUsesCascadedDescriptionsOnlyForCascaded(t *testing.T) {
	sample := append([]voicelive.Tool{}, voicelive.Tools...)
	sample = append(sample, voicelive.BrowserTool)
	sample = append(sample, voicelive.AppTools...)

	xaiTools := voiceLiveToolsForEngine(sample, voicemedia.LiveEngineXAI)
	cascadedTools := voiceLiveToolsForEngine(sample, voicemedia.LiveEngineCascaded)
	if len(xaiTools) != len(sample) || len(cascadedTools) != len(sample) {
		t.Fatalf("tool lengths xai=%d cascaded=%d want %d", len(xaiTools), len(cascadedTools), len(sample))
	}
	condensed := 0
	for i, tool := range sample {
		if xaiTools[i].Description != tool.Description {
			t.Fatalf("xai tool %q description changed unexpectedly", tool.Name)
		}
		if cascadedTools[i].Description != voicelive.CascadedDescription(tool) {
			t.Fatalf("cascaded tool %q description mismatch", tool.Name)
		}
		if len(cascadedTools[i].Description) < len(xaiTools[i].Description) {
			condensed++
		}
	}
	if condensed == 0 {
		t.Fatal("expected cascaded engine to condense verbose tool descriptions")
	}
}

func TestQueryVoiceLiveMemoryOmitsOutputBudgetAfterHTTP400Fallback(t *testing.T) {
	var (
		mu       sync.Mutex
		requests []map[string]any
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		requests = append(requests, payload)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if _, hasBudget := payload["output_budget_chars"]; hasBudget {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"invalid_request","message":"unknown field output_budget_chars"}}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"grounded","facts":[{"text":"Budget cap is 500k","mentionedAt":"2026-12-01T00:00:00Z"}]}`))
	}))
	defer server.Close()

	client, err := memoryclient.New(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	svc := &Service{memory: client}
	baseBody := map[string]any{
		"tenant_id":                    "ten_1",
		"user_artifact_owner_actor_id": "act_human",
		"agent_id":                     "agent_1",
		"agent_actor_id":               "act_agent",
	}

	first, ok := svc.queryVoiceLiveMemory(t.Context(), baseBody, "budget cap")
	if !ok || len(first.Facts) != 1 || first.Facts[0].Text != "Budget cap is 500k" {
		t.Fatalf("first recall = (%+v, %v), want grounded fact", first, ok)
	}
	mu.Lock()
	if len(requests) != 2 {
		mu.Unlock()
		t.Fatalf("expected 2 requests on first recall (initial 400 + retry), got %d", len(requests))
	}
	if budget, ok := requests[0]["output_budget_chars"].(float64); !ok || int(budget) != voicelive.RecallBudgetChars {
		mu.Unlock()
		t.Fatalf("first attempt output_budget_chars = %#v, want %d", requests[0]["output_budget_chars"], voicelive.RecallBudgetChars)
	}
	if _, hasBudget := requests[1]["output_budget_chars"]; hasBudget {
		mu.Unlock()
		t.Fatalf("retry request still included output_budget_chars: %#v", requests[1])
	}
	mu.Unlock()

	second, ok := svc.queryVoiceLiveMemory(t.Context(), baseBody, "follow-up query")
	if !ok || len(second.Facts) != 1 {
		t.Fatalf("second recall = (%+v, %v), want grounded fact", second, ok)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 3 {
		t.Fatalf("expected subsequent recall to skip HTTP 400 with 1 request (total 3), got %d", len(requests))
	}
	if _, hasBudget := requests[2]["output_budget_chars"]; hasBudget {
		t.Fatalf("subsequent recall sent output_budget_chars after fallback was cached: %#v", requests[2])
	}
	if requests[2]["query"] != "follow-up query" {
		t.Fatalf("subsequent recall query = %#v, want follow-up query", requests[2]["query"])
	}
}

func TestQueryVoiceLiveMemoryDoesNotCacheFallbackOnUnrelatedHTTP400(t *testing.T) {
	var (
		mu       sync.Mutex
		requests []map[string]any
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		requests = append(requests, payload)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if payload["query"] == "bad" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"invalid_request","message":"bad query"}}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"grounded","facts":[{"text":"Valid result"}]}`))
	}))
	defer server.Close()

	client, err := memoryclient.New(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	svc := &Service{memory: client}
	baseBody := map[string]any{"tenant_id": "ten_1"}

	if _, ok := svc.queryVoiceLiveMemory(t.Context(), baseBody, "bad"); ok {
		t.Fatal("expected unrelated HTTP 400 to fail")
	}
	got, ok := svc.queryVoiceLiveMemory(t.Context(), baseBody, "good")
	if !ok || len(got.Facts) != 1 {
		t.Fatalf("subsequent good recall = (%+v, %v), want grounded fact", got, ok)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 3 {
		t.Fatalf("expected 3 requests total, got %d", len(requests))
	}
	if budget, ok := requests[2]["output_budget_chars"].(float64); !ok || int(budget) != voicelive.RecallBudgetChars {
		t.Fatalf("subsequent good recall lost output_budget_chars after unrelated 400: %#v", requests[2])
	}
}

func TestOpenAILiveToolParity(t *testing.T) {
	tools := append([]voicelive.Tool{voicelive.BrowserTool}, voicelive.Tools...)
	tools = append(tools, voicelive.AppTools...)
	want := voiceLiveToolsForEngine(tools, voicemedia.LiveEngineXAI)
	got := voiceLiveToolsForEngine(tools, voicemedia.LiveEngineOpenAI)
	if len(got) != len(tools) || !reflect.DeepEqual(got, want) {
		t.Fatal("cloud engines must receive identical tool names, descriptions and schemas")
	}
	session := voicelive.Session{LiveEngine: voicemedia.LiveEngineOpenAI}
	result := buildLiveContextBase(session, "Room", voicelive.UserMemory{}, nil, nil)
	if result.LiveEngine == nil || *result.LiveEngine != teamhubinternal.Openai {
		t.Fatal("lost OpenAI engine in live context")
	}
}
