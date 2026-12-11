package mobilegateway

import "testing"

func TestAllowedVoiceMediaPolicyReadOnly(t *testing.T) {
	if !allowed("GET", "/v0/tenants/tenant_1/voice-media-policy") {
		t.Fatal("GET /v0/tenants/:tenantId/voice-media-policy should be allowed on mobile")
	}
	if allowed("PUT", "/v0/tenants/tenant_1/voice-media-policy") {
		t.Fatal("PUT /v0/tenants/:tenantId/voice-media-policy must not be allowed on mobile")
	}
	if allowed("PUT", "/v0/tenants/tenant_1/voice-settings") {
		t.Fatal("PUT /v0/tenants/:tenantId/voice-settings must not be allowed on mobile")
	}
}

func TestAllowedRoomAndAgentManagement(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"POST", "/v0/tenants/tenant_1/rooms", true},
		{"PUT", "/v0/rooms/room_1/members/actor_1", true},
		{"PATCH", "/v0/tenants/tenant_1/agents/agent_1", true},
		{"PUT", "/v0/tenants/tenant_1/agents/agent_1/avatar", true},
		{"DELETE", "/v0/rooms/room_1/members/actor_1", false},
		{"PUT", "/v0/rooms/room_1/pin", true},
		{"DELETE", "/v0/rooms/room_1", true},
		{"DELETE", "/v0/tenants/tenant_1/agents/agent_1", true},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedExternalConnectionDisconnects(t *testing.T) {
	if !allowed("POST", "/v0/external-connections/conn_1/disconnects") {
		t.Fatal("POST /v0/external-connections/:id/disconnects should be allowed on mobile")
	}
	if allowed("DELETE", "/v0/external-connections/conn_1") {
		t.Fatal("DELETE /v0/external-connections/:id must not be allowed on mobile")
	}
}
