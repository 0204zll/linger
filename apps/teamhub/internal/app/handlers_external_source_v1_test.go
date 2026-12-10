package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

func TestExternalConnectionAuthContextOmitsLoopbackCallbackForPhone(t *testing.T) {
	got := make(chan map[string]any, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		got <- body
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"connected_account_id":"ca_1","redirect_url":"https://connect.example/link","expires_at":"2026-08-05T12:00:00Z"}`))
	}))
	defer server.Close()

	client, err := composio.New(composio.Config{
		BaseURL:        server.URL,
		APIKey:         "restricted-key",
		EnvironmentKey: "test",
		CallbackURL:    composio.OAuthCallbackURL("http://localhost:3100"),
		HTTPClient:     server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	phoneCtx, err := externalConnectionAuthContext(mobilegateway.WithPhoneSession(context.Background(), []byte("digest")), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateConnectionLink(phoneCtx, "gmail-auth", "account_1"); err != nil {
		t.Fatal(err)
	}
	if body := <-got; body["callback_url"] != nil {
		t.Fatalf("phone callback_url = %v, want omitted", body["callback_url"])
	}

	webCtx, err := externalConnectionAuthContext(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateConnectionLink(webCtx, "gmail-auth", "account_1"); err != nil {
		t.Fatal(err)
	}
	if body := <-got; body["callback_url"] != "http://localhost:3100/oauth/composio-complete" {
		t.Fatalf("web callback_url = %v, want http://localhost:3100/oauth/composio-complete", body["callback_url"])
	}
}
