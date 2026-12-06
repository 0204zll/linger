package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestHTTPGatewayForwardsLocalModelsKitActionAndReadsTheAnswer(t *testing.T) {
	answer := `{"request_id":"request_1","outcome":"accepted","status":{"state":"downloading","current_version":"0.1.0","current_origin":"bundled","available_version":"0.2.0","auto_check_enabled":true}}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/local-models-kit-actions" {
			t.Fatalf("%s %s", r.Method, r.URL.Path)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["request_id"] != "request_1" || body["action"] != "apply" || body["force_retry"] != true ||
			body["channel"] != "stable" || body["expires_at"] != "2026-12-06T10:00:00Z" {
			t.Fatalf("body=%v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(answer))
	}))
	t.Cleanup(server.Close)

	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	forceRetry := true
	command := LocalModelsKitActionCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
		RequestID: "request_1", Action: "apply", ForceRetry: &forceRetry, Channel: "stable",
		ExpiresAt: time.Date(2026, 12, 6, 18, 0, 0, 0, time.FixedZone("CST", 8*3600)),
	}
	result, err := gateway.ActOnLocalModelsKit(context.Background(), command)
	if err != nil || !result.Accepted || result.Status == nil || result.Status.State != "downloading" {
		t.Fatalf("accepted result=%+v err=%v", result, err)
	}

	answer = `{"request_id":"request_1","outcome":"refused","refusal":{"code":"KIT_UPDATE_IN_PROGRESS","detail":"already downloading"}}`
	result, err = gateway.ActOnLocalModelsKit(context.Background(), command)
	if err != nil || result.Accepted || result.Refusal == nil ||
		result.Refusal.Code != "KIT_UPDATE_IN_PROGRESS" || result.Refusal.Detail != "already downloading" {
		t.Fatalf("refused result=%+v err=%v", result, err)
	}

	answer = `{"request_id":"request_other","outcome":"accepted"}`
	if result, err = gateway.ActOnLocalModelsKit(context.Background(), command); err == nil {
		t.Fatalf("mismatched request_id was accepted: %+v", result)
	}
}

func TestHTTPGatewayMapsLocalModelsKitActionFailures(t *testing.T) {
	for _, test := range []struct {
		status int
		body   string
		want   error
	}{
		{http.StatusNotFound, `{"error":{"code":"LOCAL_COMPUTER_NOT_FOUND","message":"x","request_id":"r"}}`, ErrLocalComputerNotFound},
		{http.StatusConflict, `{"error":{"code":"LOCAL_MODELS_KIT_UNSUPPORTED","message":"x","request_id":"r"}}`, ErrLocalModelsKitUnsupported},
		{http.StatusServiceUnavailable, `{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"x","request_id":"r"}}`, ErrLocalComputerOffline},
		{http.StatusServiceUnavailable, `{"error":{"code":"LOCAL_MODELS_KIT_ACTION_TIMEOUT","message":"x","request_id":"r"}}`, ErrLocalModelsKitTimeout},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(test.status)
			_, _ = w.Write([]byte(test.body))
		}))
		gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
		if err != nil {
			server.Close()
			t.Fatal(err)
		}
		_, err = gateway.ActOnLocalModelsKit(context.Background(), LocalModelsKitActionCommand{
			TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
			RequestID: "request_1", Action: "check", ExpiresAt: time.Now().UTC().Add(time.Minute),
		})
		server.Close()
		if !errors.Is(err, test.want) {
			t.Fatalf("status=%d body=%s err=%v want=%v", test.status, test.body, err, test.want)
		}
	}
}
