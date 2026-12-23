package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestHTTPGatewayReadsLocalModelsStaticMetrics(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/local-models/static-metrics" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var body struct {
			AllowedAgentIds []string `json:"allowed_agent_ids"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request body: %v", err)
		}
		if !reflect.DeepEqual(body.AllowedAgentIds, []string{"agent_a", "agent_b"}) {
			t.Fatalf("allowed_agent_ids = %v, want [agent_a agent_b]", body.AllowedAgentIds)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"available": true,
			"captured_at": "2026-12-22T09:00:00Z",
			"models": [
				{
					"id": "qwen35-9b",
					"catalog_id": "qwen35-9b-gsq",
					"display_name": "Qwen3.5 9B",
					"sample_count": 12,
					"avg_decode_tok_per_sec": 26.4,
					"avg_ttft_seconds": 1.2,
					"avg_prefill_tok_per_sec": 340.5,
					"vram_gb": 7.8,
					"vram_limit_gb": 11.8,
					"vram_pct": 66,
					"vram_pool_kind": "metal",
					"total_ram_gb": 16,
					"decode_points": [],
					"ttft_points": [],
					"prefill_points": []
				}
			]
		}`))
	}))
	t.Cleanup(server.Close)

	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	res, err := gateway.LocalComputerModelsStaticMetrics(context.Background(), ModelSourceTarget{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
	}, []string{"agent_a", "agent_b"})
	if err != nil {
		t.Fatalf("LocalComputerModelsStaticMetrics error: %v", err)
	}
	if !res.Available || len(res.Models) != 1 || res.Models[0].Id != "qwen35-9b" {
		t.Fatalf("unexpected static metrics response: %+v", res)
	}
}

func TestHTTPGatewayReadsLocalModelRequestMetricsAndMapsErrors(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/local-models/request-metrics" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var body struct {
			RoomId             string   `json:"room_id"`
			MessageCreatedAtMs int64    `json:"message_created_at_ms"`
			AgentId            string   `json:"agent_id"`
			AllowedAgentIds    []string `json:"allowed_agent_ids"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request body: %v", err)
		}
		if body.RoomId != "room_1" || body.MessageCreatedAtMs != 1700000010000 || body.AgentId != "agent_1" {
			t.Fatalf("unexpected body: %+v", body)
		}
		if !reflect.DeepEqual(body.AllowedAgentIds, []string{"agent_1"}) {
			t.Fatalf("allowed_agent_ids = %v, want [agent_1]", body.AllowedAgentIds)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"available": true,
			"captured_at": "2026-12-22T09:00:00Z",
			"matched": {
				"model_id": "qwen35-9b",
				"model_name": "Qwen3.5 9B",
				"generation_speed": 27.3,
				"ttft_seconds": 1.1,
				"prefill_speed": 412.5,
				"context_fill_pct": 14,
				"context_used_tokens": 4500,
				"context_window": 32768,
				"prompt_tokens": 4300,
				"read_tokens": 300
			}
		}`))
	}))
	t.Cleanup(server.Close)

	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	res, err := gateway.LocalComputerModelRequestMetrics(context.Background(), ModelSourceTarget{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
	}, LocalModelRequestMetricsQuery{
		RoomID: "room_1", MessageCreatedAtMs: 1700000010000, AgentID: "agent_1",
		AllowedAgentIDs: []string{"agent_1"},
	})
	if err != nil {
		t.Fatalf("LocalComputerModelRequestMetrics error: %v", err)
	}
	if !res.Available || res.Matched == nil || res.Matched.ModelId != "qwen35-9b" {
		t.Fatalf("unexpected request metrics response: %+v", res)
	}

	offlineServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"offline","request_id":"r"}}`))
	}))
	t.Cleanup(offlineServer.Close)
	offlineGW, err := NewHTTPGateway(offlineServer.URL, "service-secret", offlineServer.Client())
	if err != nil {
		t.Fatal(err)
	}
	_, err = offlineGW.LocalComputerModelsStaticMetrics(context.Background(), ModelSourceTarget{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
	}, nil)
	if !errors.Is(err, ErrLocalComputerOffline) {
		t.Fatalf("expected ErrLocalComputerOffline, got %v", err)
	}
}
