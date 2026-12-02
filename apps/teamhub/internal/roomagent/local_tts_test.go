package roomagent

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestHTTPGatewaySynthesizeLocalTtsUses65sBudgetAndMapsTimeout(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	gateway, err := NewHTTPGateway(server.URL, "secret-token", nil)
	if err != nil {
		t.Fatalf("NewHTTPGateway failed: %v", err)
	}
	if gateway.localTtsSynthesizeClient == nil {
		t.Fatal("expected dedicated localTtsSynthesizeClient")
	}
	if localTtsSynthesizeRequestTimeout != 65*time.Second {
		t.Fatalf("localTtsSynthesizeRequestTimeout = %v, want 65s", localTtsSynthesizeRequestTimeout)
	}

	// Verify client-side deadline expiration maps to ErrLocalTtsTimeout rather
	// than falling through to a generic 503 service error.
	shortClient := &http.Client{Timeout: 40 * time.Millisecond}
	shortSynth, err := NewAgentManagementClient(server.URL, "secret-token", shortClient)
	if err != nil {
		t.Fatalf("NewAgentManagementClient failed: %v", err)
	}
	gateway.localTtsSynthesizeClient = shortSynth

	_, err = gateway.SynthesizeLocalTts(context.Background(), LocalTtsSynthesizeCommand{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
		Input:        "Hello Linger",
	})
	if !errors.Is(err, ErrLocalTtsTimeout) {
		t.Fatalf("expected ErrLocalTtsTimeout on client timeout, got %v", err)
	}
}
