package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeRuntimeSetupComputerManager struct {
	roomagent.LocalComputerManagement
	commands []roomagent.LocalRuntimeSetupCommand
	status   nodeservicesinternal.RuntimeSetupStatus
	err      error
}

func (f *fakeRuntimeSetupComputerManager) LocalComputerRuntimeSetup(
	_ context.Context,
	command roomagent.LocalRuntimeSetupCommand,
) (nodeservicesinternal.RuntimeSetupStatus, error) {
	f.commands = append(f.commands, command)
	if f.err != nil {
		return nodeservicesinternal.RuntimeSetupStatus{}, f.err
	}
	return f.status, nil
}

type fakeRuntimeSetupComputerReader struct {
	computer agentruntimestate.LocalComputer
	err      error
}

func (f *fakeRuntimeSetupComputerReader) GetLocalComputer(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
	if f.err != nil {
		return agentruntimestate.LocalComputer{}, f.err
	}
	return f.computer, nil
}

func (f *fakeRuntimeSetupComputerReader) LocalModels(_ context.Context, _, _, _ string) (agentruntimestate.LocalModelsRecord, error) {
	return agentruntimestate.LocalModelsRecord{}, nil
}

func TestLocalComputerRuntimeSetupHandlerOwnershipAndValidation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	seen := time.Now().UTC().Add(-5 * time.Second)
	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID: "computer_1",
		Status:     "online",
		LastSeenAt: &seen,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_owner",
		},
	}

	callPost := func(app *App, viewerTenantID, viewerActorID, body string) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/local-computers/computer_1/runtime-setup", bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		c.Request = req
		c.Params = gin.Params{
			{Key: "tenantId", Value: "tenant_1"},
			{Key: "computerId", Value: "computer_1"},
		}
		c.Set("request_id", "req-rs-test")
		c.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{HumanTenantID: viewerTenantID, HumanActorID: viewerActorID},
		})
		app.actOnLocalComputerRuntimeSetup(c)
		return rec
	}

	callGet := func(app *App, viewerActorID, runtimeType string) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/runtime-setup/"+runtimeType, nil)
		c.Params = gin.Params{
			{Key: "tenantId", Value: "tenant_1"},
			{Key: "computerId", Value: "computer_1"},
			{Key: "runtimeType", Value: runtimeType},
		}
		c.Set("request_id", "req-rs-get")
		c.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{HumanTenantID: "tenant_1", HumanActorID: viewerActorID},
		})
		app.getLocalComputerRuntimeSetup(c)
		return rec
	}

	t.Run("cross_tenant_computer_returns_404_before_checking_online_state", func(t *testing.T) {
		otherTenantOffline := onlineComputer
		otherTenantOffline.Status = "offline"
		otherTenantOffline.Owner.TenantID = "tenant_other"
		mgr := &fakeRuntimeSetupComputerManager{}
		app := &App{
			logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
			localModelRuntimeReader: &fakeRuntimeSetupComputerReader{computer: otherTenantOffline},
			localComputers:          mgr,
		}
		rec := callPost(app, "tenant_1", "actor_owner", `{"runtime":"codex","action":"install"}`)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status=%d want=404 body=%s", rec.Code, rec.Body.String())
		}
		if len(mgr.commands) != 0 {
			t.Fatal("cross-tenant request must not reach Node-Services")
		}
	})

	t.Run("missing_computer_returns_404_not_503", func(t *testing.T) {
		mgr := &fakeRuntimeSetupComputerManager{}
		app := &App{
			logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
			localModelRuntimeReader: &fakeRuntimeSetupComputerReader{err: agentruntimestate.ErrNotFound},
			localComputers:          mgr,
		}
		rec := callGet(app, "actor_owner", "codex")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status=%d want=404 body=%s", rec.Code, rec.Body.String())
		}
		if len(mgr.commands) != 0 {
			t.Fatal("missing computer must not reach Node-Services")
		}
	})

	t.Run("non_owner_in_same_tenant_is_forbidden_even_when_offline", func(t *testing.T) {
		offline := onlineComputer
		offline.Status = "offline"
		mgr := &fakeRuntimeSetupComputerManager{}
		app := &App{
			logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
			localModelRuntimeReader: &fakeRuntimeSetupComputerReader{computer: offline},
			localComputers:          mgr,
		}
		rec := callPost(app, "tenant_1", "actor_member", `{"runtime":"claude","action":"login"}`)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d want=403 body=%s", rec.Code, rec.Body.String())
		}
		if len(mgr.commands) != 0 {
			t.Fatal("non-owner request must not reach Node-Services")
		}
	})

	t.Run("rejects_pi_and_mismatched_action_fields_with_400", func(t *testing.T) {
		mgr := &fakeRuntimeSetupComputerManager{}
		app := &App{
			logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
			localModelRuntimeReader: &fakeRuntimeSetupComputerReader{computer: onlineComputer},
			localComputers:          mgr,
		}
		for name, body := range map[string]string{
			"pi runtime":          `{"runtime":"pi","action":"install"}`,
			"code on install":     `{"runtime":"codex","action":"install","code":"abc"}`,
			"method on install":   `{"runtime":"codex","action":"install","method":"device"}`,
			"empty submit_code":   `{"runtime":"claude","action":"submit_code","code":"   "}`,
			"overlong submitCode": `{"runtime":"claude","action":"submit_code","code":"` + strings.Repeat("a", 4097) + `"}`,
		} {
			rec := callPost(app, "tenant_1", "actor_owner", body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s: status=%d want=400 body=%s", name, rec.Code, rec.Body.String())
			}
		}
		if rec := callGet(app, "actor_owner", "pi"); rec.Code != http.StatusBadRequest {
			t.Fatalf("GET pi: status=%d want=400 body=%s", rec.Code, rec.Body.String())
		}
		if len(mgr.commands) != 0 {
			t.Fatal("invalid requests must not reach Node-Services")
		}
	})

	t.Run("sanitizes_status_auth_url_and_error_fields", func(t *testing.T) {
		badURL := "javascript:alert(1)"
		mgr := &fakeRuntimeSetupComputerManager{
			status: nodeservicesinternal.RuntimeSetupStatus{
				Runtime: "antigravity",
				Phase:   "failed",
				AuthUrl: &badURL,
				Error: &nodeservicesinternal.RuntimeSetupError{
					Code:      "UNTRUSTED_DAEMON_CODE",
					Message:   `failed reading /Users/alice/.secret with Bearer tok_secret ` + strings.Repeat("x", 600),
					Retryable: true,
				},
			},
		}
		app := &App{
			logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
			localModelRuntimeReader: &fakeRuntimeSetupComputerReader{computer: onlineComputer},
			localComputers:          mgr,
		}
		rec := callGet(app, "actor_owner", "antigravity")
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d want=200 body=%s", rec.Code, rec.Body.String())
		}
		var body httpapi.RuntimeSetupStatus
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if body.AuthUrl != nil {
			t.Fatalf("non-https auth_url must be stripped, got %q", *body.AuthUrl)
		}
		if body.Error == nil || body.Error.Code != "RUNTIME_SETUP_FAILED" {
			t.Fatalf("untrusted status error code must collapse to RUNTIME_SETUP_FAILED, got %+v", body.Error)
		}
		if strings.Contains(body.Error.Message, "/Users/alice") || strings.Contains(body.Error.Message, "tok_secret") {
			t.Fatalf("status error message leaked secrets: %q", body.Error.Message)
		}
	})
}

func TestWriteLocalComputerRuntimeSetupErrorWhitelistsRedactsAndHandlesCancel(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var logBuf bytes.Buffer
	app := &App{logger: slog.New(slog.NewTextHandler(&logBuf, nil))}

	run := func(cancelReq bool, err error) (int, httpapi.ErrorResponse) {
		t.Helper()
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Set("request_id", "req-rs-err")
		ctx, cancel := context.WithCancel(context.Background())
		if cancelReq {
			cancel()
		} else {
			defer cancel()
		}
		c.Request = httptest.NewRequest(http.MethodPost, "/runtime-setup", nil).WithContext(ctx)
		app.writeLocalComputerRuntimeSetupError(c, roomagent.LocalRuntimeSetupLoginAction, err)
		var body httpapi.ErrorResponse
		if decErr := json.Unmarshal(w.Body.Bytes(), &body); decErr != nil {
			t.Fatalf("decode %q: %v", w.Body.String(), decErr)
		}
		return w.Code, body
	}

	if code, body := run(false, roomagent.ErrLocalComputerRuntimeSetupInvalid); code != http.StatusBadRequest || body.Error.Code != "INVALID_RUNTIME_SETUP_REQUEST" {
		t.Fatalf("400 mapping got %d %+v", code, body)
	}

	if code, body := run(false, &roomagent.LocalRuntimeSetupError{
		Code:    "ARBITRARY_DAEMON_CODE",
		Message: "private stack trace /Users/alice/secret",
	}); code != http.StatusBadGateway || body.Error.Code != "RUNTIME_SETUP_FAILED" || strings.Contains(body.Error.Message, "alice") {
		t.Fatalf("unknown daemon code must collapse cleanly, got %d %+v", code, body)
	}

	code, body := run(false, &roomagent.LocalRuntimeSetupError{
		Code:    "RUNTIME_LOGIN_FAILED",
		Message: `failed reading /Users/alice/.config/key with Bearer tok_secret ` + strings.Repeat("a", 700),
	})
	if code != http.StatusBadGateway || body.Error.Code != "RUNTIME_LOGIN_FAILED" {
		t.Fatalf("whitelisted error got %d %+v", code, body)
	}
	if len(body.Error.Message) > maxRuntimeSetupMessageLength {
		t.Fatalf("message length %d exceeded %d", len(body.Error.Message), maxRuntimeSetupMessageLength)
	}
	for _, secret := range []string{"/Users/alice", "tok_secret"} {
		if strings.Contains(body.Error.Message, secret) {
			t.Fatalf("message leaked %q: %q", secret, body.Error.Message)
		}
	}

	if code, body := run(false, &roomagent.LocalRuntimeSetupError{
		Code:    "RUNTIME_SETUP_UNSUPPORTED",
		Message: "One-click Antigravity sign-in is not supported on Windows",
	}); code != http.StatusConflict || body.Error.Code != "RUNTIME_SETUP_UNSUPPORTED" {
		t.Fatalf("unsupported daemon code should map to 409, got %d %+v", code, body)
	}

	for _, tc := range []struct {
		daemonCode string
		wantStatus int
		message    string
	}{
		{"RUNTIME_SETUP_BUSY", http.StatusConflict, "Another runtime setup task is already running"},
		{"RUNTIME_NOT_INSTALLED", http.StatusConflict, "Install Codex before signing in"},
		{"RUNTIME_PLAN_REFUSED", http.StatusBadGateway, "Not enough free disk space in /Users/alice/.linger"},
		{"RUNTIME_ACTION_FAILED", http.StatusBadGateway, "Archive checksum mismatch"},
		{"LOCALMODELS_RUNTIME_UNAVAILABLE", http.StatusBadGateway, "Active localmodels kit is unavailable"},
		{"RUNTIME_DIAGNOSTIC_FAILED", http.StatusBadGateway, "Binary exited with status 1"},
	} {
		gotStatus, gotBody := run(false, &roomagent.LocalRuntimeSetupError{
			Code:    tc.daemonCode,
			Message: tc.message,
		})
		if gotStatus != tc.wantStatus || gotBody.Error.Code != tc.daemonCode {
			t.Fatalf("%s: got status=%d body=%+v, want status=%d code=%s", tc.daemonCode, gotStatus, gotBody, tc.wantStatus, tc.daemonCode)
		}
		if strings.Contains(gotBody.Error.Message, "/Users/alice") {
			t.Fatalf("%s: message leaked path: %q", tc.daemonCode, gotBody.Error.Message)
		}
		statusModel := runtimeSetupStatusModel(nodeservicesinternal.RuntimeSetupStatus{
			Runtime: "codex",
			Phase:   "failed",
			Error: &nodeservicesinternal.RuntimeSetupError{
				Code:      tc.daemonCode,
				Message:   tc.message,
				Retryable: true,
			},
		})
		if statusModel.Error == nil || statusModel.Error.Code != tc.daemonCode {
			t.Fatalf("%s statusModel: got %+v, want code %s", tc.daemonCode, statusModel.Error, tc.daemonCode)
		}
		if strings.Contains(statusModel.Error.Message, "/Users/alice") {
			t.Fatalf("%s statusModel: message leaked path: %q", tc.daemonCode, statusModel.Error.Message)
		}
	}

	logBuf.Reset()
	if code, body := run(true, context.Canceled); code != http.StatusServiceUnavailable || body.Error.Code != "RUNTIME_SETUP_TIMEOUT" {
		t.Fatalf("client cancel got %d %+v", code, body)
	}
	if strings.Contains(logBuf.String(), "level=ERROR") {
		t.Fatalf("client cancel must not log ERROR, got %s", logBuf.String())
	}
}
