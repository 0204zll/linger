package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type staticMetricsComputerFake struct {
	fakeLocalComputerManagement
	staticCalls       int
	requestCalls      int
	lastStaticAllowed []string
	lastQuery         roomagent.LocalModelRequestMetricsQuery
	staticResp        nodeservicesinternal.LocalModelsStaticMetricsResponse
	requestResp       nodeservicesinternal.LocalModelRequestMetricsResponse
	err               error
}

func (f *staticMetricsComputerFake) LocalComputerModelsStaticMetrics(_ context.Context, _ roomagent.ModelSourceTarget, allowedAgentIDs []string) (nodeservicesinternal.LocalModelsStaticMetricsResponse, error) {
	f.staticCalls++
	f.lastStaticAllowed = append([]string(nil), allowedAgentIDs...)
	return f.staticResp, f.err
}

func (f *staticMetricsComputerFake) LocalComputerModelRequestMetrics(_ context.Context, _ roomagent.ModelSourceTarget, query roomagent.LocalModelRequestMetricsQuery) (nodeservicesinternal.LocalModelRequestMetricsResponse, error) {
	f.requestCalls++
	f.lastQuery = query
	return f.requestResp, f.err
}

func TestStaticMetricsHandlerEnforcesOwnerComputerScopeAndAttribution(t *testing.T) {
	gin.SetMode(gin.TestMode)
	now := time.Now().UTC()
	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID: "computer_1",
		Status:     "online",
		LastSeenAt: &now,
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	t.Run("non-owner receives available=false without calling node-services", func(t *testing.T) {
		t.Parallel()
		fake := &staticMetricsComputerFake{}
		a := &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: fake,
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					return onlineComputer, "actor_other", true
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/static-metrics", nil)
		a.getLocalComputerModelsStaticMetrics(c)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var view httpapi.LocalModelsStaticMetricsView
		if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if view.ViewerIsOwner || view.Available || fake.staticCalls != 0 {
			t.Fatalf("unexpected non-owner response: view=%+v calls=%d", view, fake.staticCalls)
		}
	})

	t.Run("owner gets computer-scoped allowed_agent_ids, authoritative actor_id enrichment, and foreign agent stripping", func(t *testing.T) {
		t.Parallel()
		avgDecode := float32(26.5)
		agentID := "agent_linger"
		foreignAgentID := "agent_other_computer"
		oldName := "Linger Old"
		foreignName := "Foreign"
		fake := &staticMetricsComputerFake{
			staticResp: nodeservicesinternal.LocalModelsStaticMetricsResponse{
				Available:  true,
				CapturedAt: now,
				Models: []nodeservicesinternal.InternalLocalModelStaticMetrics{
					{
						Id:                 "qwen35-9b",
						CatalogId:          "qwen35-9b-gsq",
						DisplayName:        "Qwen3.5 9B",
						SampleCount:        8,
						AvgDecodeTokPerSec: &avgDecode,
						DecodePoints: []nodeservicesinternal.InternalLocalModelMetricPoint{
							{Value: 24.1},
							{Value: 28.7, AgentId: &agentID, AgentName: &oldName},
							{Value: 22.0, AgentId: &foreignAgentID, AgentName: &foreignName},
						},
						TtftPoints: []nodeservicesinternal.InternalLocalModelMetricPoint{
							{Value: 1.1, AgentId: &agentID},
						},
						PrefillPoints: []nodeservicesinternal.InternalLocalModelMetricPoint{
							{Value: 350.0},
						},
					},
				},
			},
		}
		a := &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: fake,
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					return onlineComputer, "actor_owner", true
				},
				listAgents: func(*gin.Context, string) ([]agentregistry.TenantAgentAttribution, error) {
					return []agentregistry.TenantAgentAttribution{
						{AgentID: "agent_linger", ActorID: "actor_linger_auth", DisplayName: "Linger Renamed", ComputerID: "computer_1"},
						{AgentID: "agent_other_computer", ActorID: "actor_other_computer", DisplayName: "Other Computer Agent", ComputerID: "computer_2"},
					}, nil
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/static-metrics", nil)
		a.getLocalComputerModelsStaticMetrics(c)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("expected Cache-Control: no-store, got %q", rec.Header().Get("Cache-Control"))
		}
		if !reflect.DeepEqual(fake.lastStaticAllowed, []string{"agent_linger"}) {
			t.Fatalf("expected computer-scoped allowed_agent_ids=[agent_linger], got %v", fake.lastStaticAllowed)
		}
		var view httpapi.LocalModelsStaticMetricsView
		if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if !view.ViewerIsOwner || !view.Online || !view.Available || len(view.Models) != 1 || view.Models[0].Id != "qwen35-9b" {
			t.Fatalf("unexpected owner view: %+v", view)
		}
		pts := view.Models[0].DecodePoints
		if len(pts) != 3 {
			t.Fatalf("expected 3 decode points, got %d", len(pts))
		}
		if pts[0].AgentId != nil || pts[0].ActorId != nil {
			t.Fatalf("unattributed point must keep nil ids, got %+v", pts[0])
		}
		if pts[1].ActorId == nil || *pts[1].ActorId != "actor_linger_auth" {
			t.Fatalf("expected actor_linger_auth, got %+v", pts[1])
		}
		if pts[1].AgentName == nil || *pts[1].AgentName != "Linger Renamed" {
			t.Fatalf("expected renamed agent display name, got %+v", pts[1])
		}
		if pts[2].AgentId != nil || pts[2].ActorId != nil || pts[2].AgentName != nil {
			t.Fatalf("foreign computer agent attribution must be stripped, got %+v", pts[2])
		}
		if view.Models[0].TtftPoints[0].ActorId == nil || *view.Models[0].TtftPoints[0].ActorId != "actor_linger_auth" {
			t.Fatalf("expected ttft point actor_id enrichment, got %+v", view.Models[0].TtftPoints[0])
		}
	})

	t.Run("returns 500 without calling node-services when agent attribution query fails", func(t *testing.T) {
		t.Parallel()
		fake := &staticMetricsComputerFake{}
		a := &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: fake,
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					return onlineComputer, "actor_owner", true
				},
				listAgents: func(*gin.Context, string) ([]agentregistry.TenantAgentAttribution, error) {
					return nil, errors.New("db unavailable")
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/static-metrics", nil)
		c.Set("request_id", "req_db_fail_static")
		a.getLocalComputerModelsStaticMetrics(c)

		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 on DB error, got status=%d body=%s", rec.Code, rec.Body.String())
		}
		if fake.staticCalls != 0 {
			t.Fatalf("DB failure must not forward empty allowed_agent_ids to node-services, got %d calls", fake.staticCalls)
		}
	})
}

func TestRequestMetricsHandlerEnforcesRoomAuthFailClosedAndSingleAgentNarrowing(t *testing.T) {
	gin.SetMode(gin.TestMode)
	now := time.Now().UTC()
	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID: "computer_1",
		Status:     "online",
		LastSeenAt: &now,
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}
	offlineComputer := agentruntimestate.LocalComputer{
		ComputerID: "computer_1",
		Status:     "offline",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	t.Run("rejects invalid query before resolving computer", func(t *testing.T) {
		t.Parallel()
		a := &App{
			logger: slog.New(slog.DiscardHandler),
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					t.Fatal("invalid query must not resolve computer")
					return agentruntimestate.LocalComputer{}, "", false
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/request-metrics?room_id=room_1&message_created_at_ms=0", nil)
		c.Set("request_id", "req_1")
		a.getLocalComputerModelRequestMetrics(c)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "INVALID_REQUEST") {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("denies unauthorized room with 404 without calling node-services even when computer is offline", func(t *testing.T) {
		t.Parallel()
		fake := &staticMetricsComputerFake{}
		var a *App
		a = &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: fake,
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					return offlineComputer, "actor_owner", true
				},
				authorizeRoom: func(c *gin.Context, _ string, _ string) bool {
					a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
					return false
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/request-metrics?room_id=room_secret&message_created_at_ms=1700000010000", nil)
		c.Set("request_id", "req_idor")
		a.getLocalComputerModelRequestMetrics(c)

		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "ROOM_NOT_FOUND") {
			t.Fatalf("expected 404 ROOM_NOT_FOUND, got status=%d body=%s", rec.Code, rec.Body.String())
		}
		if fake.requestCalls != 0 {
			t.Fatalf("unauthorized room must not call node-services, got %d calls", fake.requestCalls)
		}
	})

	t.Run("fails closed without calling node-services when agent filter does not match computer", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name string
			url  string
		}{
			{
				name: "unknown agent_actor_id",
				url:  "/request-metrics?room_id=room_1&message_created_at_ms=1700000010000&agent_actor_id=actor_missing",
			},
			{
				name: "agent_actor_id on another computer",
				url:  "/request-metrics?room_id=room_1&message_created_at_ms=1700000010000&agent_actor_id=actor_other",
			},
			{
				name: "agent_id on another computer",
				url:  "/request-metrics?room_id=room_1&message_created_at_ms=1700000010000&agent_id=agent_other",
			},
			{
				name: "conflicting agent_actor_id and agent_id",
				url:  "/request-metrics?room_id=room_1&message_created_at_ms=1700000010000&agent_actor_id=actor_agent_1&agent_id=agent_other",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				fake := &staticMetricsComputerFake{}
				a := &App{
					logger:         slog.New(slog.DiscardHandler),
					localComputers: fake,
					staticMetricsDeps: &staticMetricsHandlerDeps{
						lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
							return onlineComputer, "actor_owner", true
						},
						authorizeRoom: func(*gin.Context, string, string) bool { return true },
						listAgents: func(*gin.Context, string) ([]agentregistry.TenantAgentAttribution, error) {
							return []agentregistry.TenantAgentAttribution{
								{AgentID: "agent_1", ActorID: "actor_agent_1", DisplayName: "Linger", ComputerID: "computer_1"},
								{AgentID: "agent_other", ActorID: "actor_other", DisplayName: "Other", ComputerID: "computer_2"},
							}, nil
						},
					},
				}
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Request = httptest.NewRequest(http.MethodGet, tc.url, nil)
				a.getLocalComputerModelRequestMetrics(c)

				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
				}
				if fake.requestCalls != 0 {
					t.Fatalf("%s must fail closed without calling node-services, got %d calls", tc.name, fake.requestCalls)
				}
				var view httpapi.LocalModelRequestMetricsView
				if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
					t.Fatal(err)
				}
				if !view.Available || view.Matched != nil {
					t.Fatalf("%s expected available=true matched=nil, got %+v", tc.name, view)
				}
			})
		}
	})

	t.Run("narrows allowed_agent_ids to single resolved agent_id when agent_actor_id is supplied", func(t *testing.T) {
		t.Parallel()
		genSpeed := float32(27.2)
		fake := &staticMetricsComputerFake{
			requestResp: nodeservicesinternal.LocalModelRequestMetricsResponse{
				Available:  true,
				CapturedAt: now,
				Matched: &nodeservicesinternal.LocalModelRequestMetrics{
					ModelId:         "qwen35-9b",
					ModelName:       "Qwen3.5 9B",
					GenerationSpeed: &genSpeed,
				},
			},
		}
		a := &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: fake,
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					return onlineComputer, "actor_owner", true
				},
				authorizeRoom: func(*gin.Context, string, string) bool { return true },
				listAgents: func(*gin.Context, string) ([]agentregistry.TenantAgentAttribution, error) {
					return []agentregistry.TenantAgentAttribution{
						{AgentID: "agent_1", ActorID: "actor_agent_1", DisplayName: "Linger", ComputerID: "computer_1"},
						{AgentID: "agent_sibling", ActorID: "actor_sibling", DisplayName: "Sibling", ComputerID: "computer_1"},
						{AgentID: "agent_2", ActorID: "actor_agent_2", DisplayName: "Other Box", ComputerID: "computer_2"},
					}, nil
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/request-metrics?room_id=room_1&message_created_at_ms=1700000010000&agent_actor_id=actor_agent_1", nil)
		a.getLocalComputerModelRequestMetrics(c)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if fake.requestCalls != 1 || fake.lastQuery.RoomID != "room_1" || fake.lastQuery.AgentID != "agent_1" || fake.lastQuery.AgentName != "Linger" {
			t.Fatalf("unexpected forwarded query: calls=%d query=%+v", fake.requestCalls, fake.lastQuery)
		}
		// P2-1 narrowing: must NOT include sibling agent_sibling when agent_1 is already resolved!
		if !reflect.DeepEqual(fake.lastQuery.AllowedAgentIDs, []string{"agent_1"}) {
			t.Fatalf("expected narrowed allowed_agent_ids=[agent_1], got %v", fake.lastQuery.AllowedAgentIDs)
		}
		var view httpapi.LocalModelRequestMetricsView
		if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if !view.Available || view.Matched == nil || view.Matched.ModelId != "qwen35-9b" {
			t.Fatalf("unexpected view: %+v", view)
		}
	})

	t.Run("returns 500 without calling node-services when agent attribution query fails", func(t *testing.T) {
		t.Parallel()
		fake := &staticMetricsComputerFake{}
		a := &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: fake,
			staticMetricsDeps: &staticMetricsHandlerDeps{
				lookupComputer: func(*gin.Context) (agentruntimestate.LocalComputer, string, bool) {
					return onlineComputer, "actor_owner", true
				},
				authorizeRoom: func(*gin.Context, string, string) bool { return true },
				listAgents: func(*gin.Context, string) ([]agentregistry.TenantAgentAttribution, error) {
					return nil, errors.New("db unavailable")
				},
			},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/request-metrics?room_id=room_1&message_created_at_ms=1700000010000&agent_actor_id=actor_agent_1", nil)
		c.Set("request_id", "req_db_fail_request")
		a.getLocalComputerModelRequestMetrics(c)

		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 on DB error, got status=%d body=%s", rec.Code, rec.Body.String())
		}
		if fake.requestCalls != 0 {
			t.Fatalf("DB failure must not forward request to node-services, got %d calls", fake.requestCalls)
		}
	})
}
