package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHTTPGatewayLocalComputerRuntimeSetup(t *testing.T) {
	var (
		gotMethod string
		gotPath   string
		gotBody   map[string]any
		status    int
		answer    string
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotBody = nil
		if r.Body != nil {
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(answer))
	}))
	defer server.Close()

	gateway, err := NewHTTPGateway(server.URL, "secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	status = http.StatusOK
	answer = `{"runtime":"codex","phase":"awaiting_oauth","auth_url":"https://auth.openai.com/codex/device","user_code":"ABCD-EFGH"}`
	got, err := gateway.LocalComputerRuntimeSetup(context.Background(), LocalRuntimeSetupCommand{
		TenantID:     "tenant-1",
		OwnerActorID: "actor-1",
		ComputerID:   "computer-1",
		Runtime:      "codex",
		Action:       LocalRuntimeSetupLoginAction,
	})
	if err != nil {
		t.Fatalf("login setup err = %v", err)
	}
	if gotMethod != http.MethodPost || gotPath != "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/runtime-setup" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if gotBody["runtime"] != "codex" || gotBody["action"] != "login" {
		t.Fatalf("body = %#v", gotBody)
	}
	if got.Phase != "awaiting_oauth" || got.UserCode == nil || *got.UserCode != "ABCD-EFGH" {
		t.Fatalf("status = %+v", got)
	}

	status = http.StatusOK
	answer = `{"runtime":"codex","phase":"ready"}`
	got, err = gateway.LocalComputerRuntimeSetup(context.Background(), LocalRuntimeSetupCommand{
		TenantID:     "tenant-1",
		OwnerActorID: "actor-1",
		ComputerID:   "computer-1",
		Runtime:      "codex",
		Action:       LocalRuntimeSetupStatusAction,
	})
	if err != nil {
		t.Fatalf("status setup err = %v", err)
	}
	if gotMethod != http.MethodGet || gotPath != "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/runtime-setup/codex" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if got.Phase != "ready" {
		t.Fatalf("phase = %q want ready", got.Phase)
	}

	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   error
		code   string
	}{
		{"bad request", http.StatusBadRequest, `{"error":{"code":"invalid_runtime_setup_request","message":"invalid","request_id":"r"}}`, ErrLocalComputerRuntimeSetupInvalid, ""},
		{"not found", http.StatusNotFound, `{"error":{"code":"local_computer_not_found","message":"missing","request_id":"r"}}`, ErrLocalComputerNotFound, ""},
		{"unsupported", http.StatusConflict, `{"error":{"code":"runtime_setup_capability_unavailable","message":"upgrade","request_id":"r"}}`, ErrLocalComputerRuntimeSetupUnsupported, ""},
		{"offline lower", http.StatusServiceUnavailable, `{"error":{"code":"local_computer_offline","message":"offline","request_id":"r"}}`, ErrLocalComputerOffline, ""},
		{"timeout", http.StatusServiceUnavailable, `{"error":{"code":"RUNTIME_SETUP_TIMEOUT","message":"timeout","request_id":"r"}}`, ErrLocalComputerRuntimeSetupTimeout, ""},
		{"failed typed", http.StatusBadGateway, `{"error":{"code":"RUNTIME_LOGIN_FAILED","message":"rejected","request_id":"r"}}`, ErrLocalComputerRuntimeSetupFailed, "RUNTIME_LOGIN_FAILED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status = tc.status
			answer = tc.body
			_, callErr := gateway.LocalComputerRuntimeSetup(context.Background(), LocalRuntimeSetupCommand{
				TenantID:     "tenant-1",
				OwnerActorID: "actor-1",
				ComputerID:   "computer-1",
				Runtime:      "codex",
				Action:       LocalRuntimeSetupInstallAction,
			})
			if !errors.Is(callErr, tc.want) {
				t.Fatalf("err = %v, want %v", callErr, tc.want)
			}
			if tc.code != "" {
				var typed *LocalRuntimeSetupError
				if !errors.As(callErr, &typed) || typed.Code != tc.code {
					t.Fatalf("typed = %+v, want code %q", typed, tc.code)
				}
			}
		})
	}
}
