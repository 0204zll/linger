package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

type downloadSourceComputerFake struct {
	fakeLocalComputerManagement
	calls int
	err   error
}

func (f *downloadSourceComputerFake) LocalComputerDownloadSource(context.Context, roomagent.ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error) {
	f.calls++
	return nodeservicesinternal.DownloadSourceState{}, f.err
}

func (f *downloadSourceComputerFake) SetLocalComputerDownloadSource(context.Context, roomagent.ModelSourceTarget, nodeservicesinternal.DownloadSourcePreference) (nodeservicesinternal.DownloadSourceState, error) {
	f.calls++
	return nodeservicesinternal.DownloadSourceState{}, f.err
}

func (f *downloadSourceComputerFake) RedetectLocalComputerDownloadSource(context.Context, roomagent.ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error) {
	f.calls++
	return nodeservicesinternal.DownloadSourceState{}, f.err
}

func TestDownloadSourceRejectsInvalidPreferenceBeforeTheComputer(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{logger: slog.New(slog.DiscardHandler)}
	management := &downloadSourceComputerFake{}
	app.localComputers = management
	app.agents = &agentregistry.Service{}
	lookupDownloadSourceComputer = func(*App, *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
		t.Fatal("invalid preference must not resolve the Computer")
		return agentruntimestate.LocalComputer{}, "", false
	}
	t.Cleanup(func() {
		lookupDownloadSourceComputer = func(a *App, c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
			return a.modelSourceComputer(c)
		}
	})

	for _, body := range []string{`{}`, `{"preference":"mars"}`, `{"preference":"cn","extra":true}`} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPut, "/download-source", strings.NewReader(body))
		c.Set("request_id", "request_1")
		app.setLocalComputerDownloadSource(c)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "INVALID_REQUEST") {
			t.Fatalf("body %s status=%d response=%s", body, recorder.Code, recorder.Body.String())
		}
	}
	if management.calls != 0 {
		t.Fatalf("agent calls=%d", management.calls)
	}
}

func TestDownloadSourceMutationsStayOfflineWhenTheComputerIsOffline(t *testing.T) {
	gin.SetMode(gin.TestMode)
	seen := time.Now().Add(-time.Minute)
	offline := agentruntimestate.LocalComputer{
		ComputerID: "computer_1",
		Status:     "offline",
		LastSeenAt: &seen,
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_1"},
	}
	onlineAt := time.Now()
	online := offline
	online.Status = "online"
	online.LastSeenAt = &onlineAt
	previous := lookupDownloadSourceComputer
	t.Cleanup(func() { lookupDownloadSourceComputer = previous })

	t.Run("get degrades", func(t *testing.T) {
		lookupDownloadSourceComputer = func(*App, *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
			return offline, "actor_1", true
		}
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, "/download-source", nil)
		c.Set("request_id", "request_1")
		app := &App{logger: slog.New(slog.DiscardHandler)}
		app.getLocalComputerDownloadSource(c)
		if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"online":false`) {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
	})

	for _, name := range []string{"put", "redetect"} {
		t.Run(name, func(t *testing.T) {
			lookupDownloadSourceComputer = func(*App, *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
				return offline, "actor_1", true
			}
			management := &downloadSourceComputerFake{}
			app := &App{
				logger:         slog.New(slog.DiscardHandler),
				localComputers: management,
				agents:         &agentregistry.Service{},
			}
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPut, "/download-source", strings.NewReader(`{"preference":"cn"}`))
			c.Set("request_id", "request_1")
			if name == "put" {
				app.setLocalComputerDownloadSource(c)
			} else {
				app.redetectLocalComputerDownloadSource(c)
			}
			if recorder.Code != http.StatusServiceUnavailable || !strings.Contains(recorder.Body.String(), "LOCAL_COMPUTER_OFFLINE") {
				t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
			}
			if management.calls != 0 {
				t.Fatalf("agent calls=%d", management.calls)
			}
		})
	}

	t.Run("put agent offline is not a saved preference", func(t *testing.T) {
		lookupDownloadSourceComputer = func(*App, *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
			return online, "actor_1", true
		}
		management := &downloadSourceComputerFake{err: roomagent.ErrLocalComputerOffline}
		app := &App{
			logger:         slog.New(slog.DiscardHandler),
			localComputers: management,
			agents:         &agentregistry.Service{},
		}
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPut, "/download-source", strings.NewReader(`{"preference":"global"}`))
		c.Set("request_id", "request_1")
		app.setLocalComputerDownloadSource(c)
		if recorder.Code != http.StatusServiceUnavailable || !strings.Contains(recorder.Body.String(), "LOCAL_COMPUTER_OFFLINE") {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil || body["preference"] != nil {
			t.Fatalf("body=%s", recorder.Body.String())
		}
	})
}
