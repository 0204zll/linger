package integration_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func emailChangeRequest(currentPassword, newEmail string) map[string]any {
	return map[string]any{"current_password": currentPassword, "new_email": newEmail}
}

func TestAccountEmailChange(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newPersistentSessionEnv(t)
	current := env.login("alice", alicePassword)

	var expires time.Time
	if err := env.pool.QueryRow(t.Context(), "select expires_at from auth_sessions where account_id='account_alice' order by created_at limit 1").Scan(&expires); err != nil {
		t.Fatal(err)
	}

	// Seed a second account to verify duplicate email conflict handling (409).
	if _, err := env.pool.Exec(
		t.Context(),
		`insert into accounts (id, email, password_hash, created_at) values ('account_taken', 'taken@example.com', 'not-a-hash', now())`,
	); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name    string
		client  *http.Client
		payload map[string]any
		want    int
		code    string
	}{
		{"unauthenticated", newClient(t), emailChangeRequest(alicePassword, "alice.new@example.com"), 401, "UNAUTHENTICATED"},
		{"wrong current password", current, emailChangeRequest("wrong-password", "alice.new@example.com"), 400, "INVALID_CURRENT_PASSWORD"},
		{"invalid email syntax", current, emailChangeRequest(alicePassword, "not-an-email"), 400, "INVALID_REQUEST"},
		{"domain missing dot", current, emailChangeRequest(alicePassword, "alice@localhost"), 400, "INVALID_REQUEST"},
		{"missing password", current, map[string]any{"new_email": "alice.new@example.com"}, 400, "INVALID_REQUEST"},
		{"foreign account selector", current, map[string]any{"current_password": alicePassword, "new_email": "alice.new@example.com", "account_id": "account_taken"}, 400, "INVALID_REQUEST"},
		{"same email case-insensitive", current, emailChangeRequest(alicePassword, "ALICE@EXAMPLE.COM"), 400, "EMAIL_UNCHANGED"},
		{"duplicate email conflict", current, emailChangeRequest(alicePassword, "TAKEN@example.com"), 409, "EMAIL_ALREADY_IN_USE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, _, body := env.request(tc.client, http.MethodPost, "/v0/account/email", tc.payload, "")
			if status != tc.want || !containsJSONText(body, tc.code) {
				t.Fatalf("status=%d want=%d code=%s body=%s", status, tc.want, tc.code, body)
			}
		})
	}

	// Reset the rate-limit counter accumulated by the negative subtests above
	// before testing the happy path.
	if _, err := env.pool.Exec(t.Context(), "update accounts set password_change_attempts=null, password_change_window_started_at=null where id='account_alice'"); err != nil {
		t.Fatal(err)
	}

	status, headers, body := env.request(current, http.MethodPost, "/v0/account/email", emailChangeRequest(alicePassword, "  Alice.New@Example.COM "), "")
	if status != 200 || len(headers.Values("Set-Cookie")) != 0 {
		t.Fatalf("change=%d headers=%v body=%s", status, headers, body)
	}
	var changed struct {
		Email string `json:"email"`
	}
	if err := json.Unmarshal(body, &changed); err != nil || changed.Email != "alice.new@example.com" {
		t.Fatalf("response=%s err=%v", body, err)
	}

	// The current session remains active with the same expiry and immediately
	// reflects the updated email on session and account-profile reads.
	var actual time.Time
	if err := env.pool.QueryRow(t.Context(), "select expires_at from auth_sessions where account_id='account_alice' and revoked_at is null").Scan(&actual); err != nil {
		t.Fatal(err)
	}
	if !actual.Equal(expires) {
		t.Fatalf("expiry=%s want=%s", actual, expires)
	}
	status, _, body = env.request(current, http.MethodGet, "/v0/session", nil, "")
	if status != 200 || !containsJSONText(body, "alice.new@example.com") {
		t.Fatalf("session=%d body=%s", status, body)
	}
	status, _, body = env.request(current, http.MethodGet, "/v0/tenants/"+acmeTenant+"/account-profile", nil, "")
	if status != 200 || !containsJSONText(body, "alice.new@example.com") {
		t.Fatalf("account-profile=%d body=%s", status, body)
	}

	// Old email no longer logs in; new email logs in with the existing password.
	status, _, body = env.request(newClient(t), http.MethodPost, "/v0/auth/login", map[string]any{"identifier": "alice@example.com", "password": alicePassword}, "")
	if status != 401 {
		t.Fatalf("old email login=%d %s", status, body)
	}
	status, _, body = env.request(newClient(t), http.MethodPost, "/v0/auth/login", map[string]any{"identifier": "alice.new@example.com", "password": alicePassword}, "")
	if status != 200 || !containsJSONText(body, "alice.new@example.com") {
		t.Fatalf("new email login=%d %s", status, body)
	}
}

func TestAccountEmailChangeSharesPasswordRateLimit(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newPersistentSessionEnv(t)
	current := env.login("alice", alicePassword)

	for i := 0; i < 5; i++ {
		status, _, body := env.request(current, http.MethodPost, "/v0/account/email", emailChangeRequest("wrong-password", "alice.next@example.com"), "")
		if status != 400 || !containsJSONText(body, "INVALID_CURRENT_PASSWORD") {
			t.Fatalf("attempt %d=%d %s", i, status, body)
		}
	}
	status, headers, body := env.request(current, http.MethodPost, "/v0/account/email", emailChangeRequest(alicePassword, "alice.next@example.com"), "")
	if status != 429 || headers.Get("Retry-After") == "" || !containsJSONText(body, "RATE_LIMITED") {
		t.Fatalf("email rate limit=%d headers=%v body=%s", status, headers, body)
	}
	status, headers, body = env.request(current, http.MethodPost, "/v0/account/password", passwordChangeRequest(alicePassword, "replacement-password"), "")
	if status != 429 || headers.Get("Retry-After") == "" || !containsJSONText(body, "RATE_LIMITED") {
		t.Fatalf("shared password rate limit=%d headers=%v body=%s", status, headers, body)
	}
}
