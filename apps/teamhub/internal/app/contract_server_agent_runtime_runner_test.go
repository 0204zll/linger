package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/permissionreview"
	nodeapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

type fakeFeishuComputer struct{}

func (fakeFeishuComputer) CallLocalComputerToolResult(context.Context, nodeapi.LocalComputerToolCall) (map[string]any, error) {
	return nil, nil
}

func TestConnectAgentRuntimeLocalComputerResultCarriesDeploymentFlags(t *testing.T) {
	computer := teamhubinternal.AgentRuntimeLocalComputer{ComputerId: "computer-1"}
	placements := []teamhubinternal.AgentRuntimeRunnerPlacement{}

	withBoth := externalsource.New(nil, nil)
	withBoth.ConfigureFeishu(fakeFeishuComputer{}, nil, nil)

	for _, tc := range []struct {
		name                 string
		app                  *App
		wantConnectedApps    bool
		wantPermissionReview bool
	}{
		{
			name:                 "neither configured",
			app:                  &App{},
			wantConnectedApps:    false,
			wantPermissionReview: false,
		},
		{
			name:                 "connected apps only",
			app:                  &App{externalSources: withBoth},
			wantConnectedApps:    true,
			wantPermissionReview: false,
		},
		{
			name:                 "permission review only",
			app:                  &App{permissionReviews: &permissionreview.Service{Judge: allowingJudge{}}},
			wantConnectedApps:    false,
			wantPermissionReview: true,
		},
		{
			name: "both configured",
			app: &App{
				externalSources:   withBoth,
				permissionReviews: &permissionreview.Service{Judge: allowingJudge{}},
			},
			wantConnectedApps:    true,
			wantPermissionReview: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.app.connectAgentRuntimeLocalComputerResult(computer, placements)
			if got.ConnectedApps == nil || *got.ConnectedApps != tc.wantConnectedApps {
				t.Fatalf("ConnectedApps = %v, want %v", got.ConnectedApps, tc.wantConnectedApps)
			}
			if got.PermissionReview == nil || *got.PermissionReview != tc.wantPermissionReview {
				t.Fatalf("PermissionReview = %v, want %v", got.PermissionReview, tc.wantPermissionReview)
			}
		})
	}
}

func TestRecordAgentRuntimeUsageTotalsRejectsEmptyUsage(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{agentRuntimeState: &agentruntimestate.Service{}}
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "usage-totals-test") })
	engine.POST("/v0/agent-runtime/usage-totals", a.recordAgentRuntimeUsageTotals)

	for _, tc := range []struct {
		name string
		body string
	}{
		{name: "empty array", body: `{"runtime_type":"codex","usage":[]}`},
		{name: "omitted usage", body: `{"runtime_type":"codex"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/v0/agent-runtime/usage-totals", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"code":"INVALID_REQUEST"`) {
				t.Fatalf("status=%d body=%s, want 400 INVALID_REQUEST", rec.Code, rec.Body.String())
			}
		})
	}
}
