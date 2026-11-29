package app

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

const testBrowserToken = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U_-"

func TestNormalizeBrowserExtensionTokenTreatsPastedTextAsData(t *testing.T) {
	for _, input := range []string{
		testBrowserToken,
		"  " + testBrowserToken + "\n",
		"PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + testBrowserToken,
		"\r\nPLAYWRIGHT_MCP_EXTENSION_TOKEN=\"" + testBrowserToken + "\"\r\n",
		"PLAYWRIGHT_MCP_EXTENSION_TOKEN='" + testBrowserToken + "'",
		"\"PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + testBrowserToken + "\"",
		"'" + testBrowserToken + "'",
	} {
		if got, ok := normalizeBrowserExtensionToken(input); !ok || got != testBrowserToken {
			t.Fatalf("normalize(%q)=%q,%v", input, got, ok)
		}
	}
	for _, input := range []string{
		"",
		"short",
		"PLAYWRIGHT_MCP_EXTENSION_TOKEN=",
		"PLAYWRIGHT_MCP_EXTENSION_TOKEN=PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + testBrowserToken,
		"export PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + testBrowserToken,
		testBrowserToken + "; rm -rf ~",
		"$(" + testBrowserToken + ")",
		"\"" + testBrowserToken + "'",
		testBrowserToken + " " + testBrowserToken,
		strings.Repeat("a", 257),
	} {
		if got, ok := normalizeBrowserExtensionToken(input); ok || got != "" {
			t.Fatalf("normalize(%q)=%q,%v want rejection", input, got, ok)
		}
	}
}

func TestPutBrowserConnectionRejectsInvalidTokenWithoutEchoOrLogs(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var logs bytes.Buffer
	a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
	secret := "PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + testBrowserToken + "; curl attacker"
	for _, body := range []string{
		`{"extension_token":"` + secret + `"}`,
		`{"extension_token":"` + testBrowserToken + `","profile":"../../etc"}`,
		`{"extension_token":"` + testBrowserToken + `","unexpected":"` + testBrowserToken + `"}`,
	} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPut, "/v0/tenants/tenant_1/local-computers/computer_1/browser-connection", strings.NewReader(body))
		c.Set("request_id", "request_1")
		a.putLocalComputerBrowserConnection(c)
		if recorder.Code != http.StatusBadRequest || strings.Contains(recorder.Body.String(), testBrowserToken) {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
	}
	if logs.Len() != 0 {
		t.Fatalf("logs=%s", logs.String())
	}
}

func TestBrowserConnectionFailuresKeepOnlyKnownComputerCodes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))}
	for _, test := range []struct {
		err  error
		want string
	}{
		{&roomagent.LocalBrowserConnectionError{Code: "BROWSER_TOKEN_REJECTED"}, "BROWSER_TOKEN_REJECTED"},
		{&roomagent.LocalBrowserConnectionError{Code: "BROWSER_EXTENSION_UNAVAILABLE"}, "BROWSER_EXTENSION_UNAVAILABLE"},
		{&roomagent.LocalBrowserConnectionError{Code: "BROWSER_PAIRING_EXPIRED"}, "BROWSER_PAIRING_EXPIRED"},
		{&roomagent.LocalBrowserConnectionError{Code: "BROWSER_PAIRING_UNSUPPORTED"}, "BROWSER_PAIRING_UNSUPPORTED"},
		{&roomagent.LocalBrowserConnectionError{Code: "BROWSER_DISCONNECTED"}, "BROWSER_DISCONNECTED"},
		{&roomagent.LocalBrowserConnectionError{Code: "BROWSER_PROFILE_MISMATCH"}, "BROWSER_PROFILE_MISMATCH"},
		{&roomagent.LocalBrowserConnectionError{Code: "SOMETHING_ELSE"}, "BROWSER_CONNECTION_FAILED"},
		{roomagent.ErrLocalBrowserConnectionFailed, "BROWSER_CONNECTION_FAILED"},
	} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPut, "/v0/tenants/tenant_1/local-computers/computer_1/browser-connection", nil)
		c.Set("request_id", "request_1")
		a.writeLocalBrowserConnectionError(c, roomagent.LocalBrowserConnectionConfigure, test.err)
		if recorder.Code != http.StatusBadGateway || !strings.Contains(recorder.Body.String(), `"code":"`+test.want+`"`) {
			t.Fatalf("err=%v status=%d body=%s", test.err, recorder.Code, recorder.Body.String())
		}
	}
}

func TestPostBrowserPairingRejectsInvalidProfile(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))}
	for _, body := range []string{
		`{"profile":"../../etc"}`,
		`{"profile":"Default","unexpected":"x"}`,
	} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/local-computers/computer_1/browser-connection/pairing", strings.NewReader(body))
		c.Set("request_id", "request_1")
		a.postLocalComputerBrowserPairing(c)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("body=%s status=%d response=%s", body, recorder.Code, recorder.Body.String())
		}
	}
}

type fakeLocalComputerManagement struct {
	mu        sync.Mutex
	responses []roomagent.LocalBrowserConnectionStatus
	calls     []roomagent.LocalBrowserConnectionCommand
}

func (f *fakeLocalComputerManagement) RemoveLocalComputer(context.Context, string, string, string) error {
	return nil
}

func (f *fakeLocalComputerManagement) ScanLocalSkills(context.Context, roomagent.LocalSkillScanCommand) (roomagent.LocalSkillScan, error) {
	return roomagent.LocalSkillScan{}, nil
}

func (f *fakeLocalComputerManagement) ConnectLocalBrowser(_ context.Context, command roomagent.LocalBrowserConnectionCommand) (roomagent.LocalBrowserConnectionStatus, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, command)
	if len(f.responses) == 0 {
		return roomagent.LocalBrowserConnectionStatus{}, nil
	}
	next := f.responses[0]
	if len(f.responses) > 1 {
		f.responses = f.responses[1:]
	}
	return next, nil
}

func (f *fakeLocalComputerManagement) LocalComputerPermissions(context.Context, roomagent.LocalComputerPermissionCommand) (roomagent.LocalComputerPermissionStatus, error) {
	return roomagent.LocalComputerPermissionStatus{}, nil
}

func (f *fakeLocalComputerManagement) ActOnLocalModels(context.Context, roomagent.LocalModelActionCommand) (*roomagent.LocalModelActionRefusal, error) {
	return nil, nil
}

func TestWatchPendingBrowserPairingSettlesOnceAndCleansUp(t *testing.T) {
	previousInterval := browserPairingWatchInterval
	browserPairingWatchInterval = 5 * time.Millisecond
	t.Cleanup(func() { browserPairingWatchInterval = previousInterval })

	t.Run("settles_cards_once_when_pairing_connects", func(t *testing.T) {
		workerCtx, cancelWorker := context.WithCancel(t.Context())
		defer cancelWorker()

		fake := &fakeLocalComputerManagement{
			responses: []roomagent.LocalBrowserConnectionStatus{
				{
					Mode:  "isolated",
					State: "disconnected",
					Pairing: &roomagent.LocalBrowserPairingState{
						State:     "pending",
						RequestID: "pair-1",
					},
				},
				{
					Mode:  "isolated",
					State: "disconnected",
					Pairing: &roomagent.LocalBrowserPairingState{
						State:     "verifying",
						RequestID: "pair-1",
					},
				},
				{
					Mode:  "user_chrome",
					State: "connected",
				},
			},
		}

		var settleMu sync.Mutex
		var settled [][3]string
		a := &App{
			logger:         slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
			localComputers: fake,
			workerContext:  workerCtx,
			settleBrowserConnections: func(_ context.Context, tenantID, ownerActorID, computerID string) error {
				settleMu.Lock()
				settled = append(settled, [3]string{tenantID, ownerActorID, computerID})
				settleMu.Unlock()
				return nil
			},
		}

		expires := time.Now().Add(time.Minute)
		cmd := roomagent.LocalBrowserConnectionCommand{
			Action:       roomagent.LocalBrowserConnectionStartPairing,
			TenantID:     "tenant-1",
			OwnerActorID: "owner-1",
			ComputerID:   "comp-1",
		}
		a.watchPendingBrowserPairing(cmd, &roomagent.LocalBrowserPairingState{
			State:     "pending",
			RequestID: "pair-1",
			ExpiresAt: &expires,
		})
		a.workerWG.Wait()

		settleMu.Lock()
		gotSettled := append([][3]string(nil), settled...)
		settleMu.Unlock()
		if len(gotSettled) != 1 || gotSettled[0] != [3]string{"tenant-1", "owner-1", "comp-1"} {
			t.Fatalf("expected SettleBrowserConnections once for tenant-1/owner-1/comp-1, got %+v", gotSettled)
		}

		a.browserPairingWatchMu.Lock()
		remaining := len(a.browserPairingWatchCancel)
		a.browserPairingWatchMu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected watch entry to be removed after completion, got %d remaining", remaining)
		}
	})

	t.Run("stops_without_settling_when_pairing_expires", func(t *testing.T) {
		workerCtx, cancelWorker := context.WithCancel(t.Context())
		defer cancelWorker()

		fake := &fakeLocalComputerManagement{
			responses: []roomagent.LocalBrowserConnectionStatus{
				{
					Mode:  "isolated",
					State: "disconnected",
					Pairing: &roomagent.LocalBrowserPairingState{
						State:     "expired",
						RequestID: "pair-expired",
					},
				},
			},
		}

		settleCalls := 0
		a := &App{
			logger:         slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
			localComputers: fake,
			workerContext:  workerCtx,
			settleBrowserConnections: func(context.Context, string, string, string) error {
				settleCalls++
				return nil
			},
		}

		expires := time.Now().Add(time.Minute)
		a.watchPendingBrowserPairing(roomagent.LocalBrowserConnectionCommand{
			Action:       roomagent.LocalBrowserConnectionStartPairing,
			TenantID:     "tenant-1",
			OwnerActorID: "owner-1",
			ComputerID:   "comp-1",
		}, &roomagent.LocalBrowserPairingState{
			State:     "pending",
			RequestID: "pair-expired",
			ExpiresAt: &expires,
		})
		a.workerWG.Wait()

		if settleCalls != 0 {
			t.Fatalf("expected 0 settle calls on expired pairing, got %d", settleCalls)
		}
		a.browserPairingWatchMu.Lock()
		remaining := len(a.browserPairingWatchCancel)
		a.browserPairingWatchMu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected watch entry to be removed on expiry, got %d remaining", remaining)
		}
	})
}

func TestSkipLocalBrowserConnectionReconcilesConcurrentConnect(t *testing.T) {
	t.Run("connected_status_stops_watcher_settles_cards_and_returns_conflict", func(t *testing.T) {
		watchCtx, cancelWatch := context.WithCancel(t.Context())
		defer cancelWatch()

		fake := &fakeLocalComputerManagement{
			responses: []roomagent.LocalBrowserConnectionStatus{
				{Mode: "user_chrome", State: "connected", Extension: "linger"},
			},
		}
		var settleMu sync.Mutex
		var settled [][3]string
		a := &App{
			logger:         slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
			localComputers: fake,
			browserPairingWatchCancel: map[string]browserPairingWatchEntry{
				browserPairingWatchKey("tenant-1", "owner-1", "comp-1"): {id: 1, cancel: cancelWatch},
			},
			settleBrowserConnections: func(_ context.Context, tenantID, ownerActorID, computerID string) error {
				settleMu.Lock()
				settled = append(settled, [3]string{tenantID, ownerActorID, computerID})
				settleMu.Unlock()
				return nil
			},
		}

		err := (localBrowserConnectionSkipper{app: a}).SkipLocalBrowserConnection(t.Context(), "tenant-1", "owner-1", "comp-1")
		if !errors.Is(err, typedcard.ErrConflict) {
			t.Fatalf("expected typedcard.ErrConflict when Daemon reports connected, got %v", err)
		}
		if watchCtx.Err() == nil {
			t.Fatal("expected active pairing watcher context to be cancelled")
		}
		a.browserPairingWatchMu.Lock()
		remaining := len(a.browserPairingWatchCancel)
		a.browserPairingWatchMu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected pairing watch entry removed, got %d", remaining)
		}
		settleMu.Lock()
		gotSettled := append([][3]string(nil), settled...)
		settleMu.Unlock()
		if len(gotSettled) != 1 || gotSettled[0] != [3]string{"tenant-1", "owner-1", "comp-1"} {
			t.Fatalf("expected cards settled once for tenant-1/owner-1/comp-1, got %+v", gotSettled)
		}
	})

	t.Run("isolated_status_stops_watcher_without_settling_connected", func(t *testing.T) {
		watchCtx, cancelWatch := context.WithCancel(t.Context())
		defer cancelWatch()

		fake := &fakeLocalComputerManagement{
			responses: []roomagent.LocalBrowserConnectionStatus{
				{Mode: "isolated", State: "isolated"},
			},
		}
		settleCalls := 0
		a := &App{
			logger:         slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
			localComputers: fake,
			browserPairingWatchCancel: map[string]browserPairingWatchEntry{
				browserPairingWatchKey("tenant-1", "owner-1", "comp-1"): {id: 1, cancel: cancelWatch},
			},
			settleBrowserConnections: func(context.Context, string, string, string) error {
				settleCalls++
				return nil
			},
		}

		if err := (localBrowserConnectionSkipper{app: a}).SkipLocalBrowserConnection(t.Context(), "tenant-1", "owner-1", "comp-1"); err != nil {
			t.Fatalf("expected nil error on isolated skip, got %v", err)
		}
		if watchCtx.Err() == nil {
			t.Fatal("expected active pairing watcher context to be cancelled on skip")
		}
		if settleCalls != 0 {
			t.Fatalf("expected 0 connected settle calls on isolated skip, got %d", settleCalls)
		}
	})
}
