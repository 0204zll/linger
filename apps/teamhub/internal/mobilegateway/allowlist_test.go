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
