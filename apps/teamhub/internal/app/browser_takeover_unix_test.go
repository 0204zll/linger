//go:build unix

package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestTakeoverUsesOnlyPrivateAuthenticatedLocalSocket(t *testing.T) {
	// A nested macOS TempDir can exceed the Unix socket path limit.
	dir, err := os.MkdirTemp("", "bt-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	path := filepath.Join(dir, "gateway")
	cfg := config.MobileConfig{BrowserTakeoverSocket: path, BrowserTakeoverSecret: rand.Text() + rand.Text()}
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	listening := make(chan struct{}, 1)
	var notice atomic.Value
	notice.Store(takeoverNotice{ID: "first", RunID: "run"})
	server := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+cfg.BrowserTakeoverSecret {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.Path == "/browser-takeover/wait" && r.Method == http.MethodGet {
			listening <- struct{}{}
			<-r.Context().Done()
			return
		}
		if r.URL.Path == "/browser-takeover/pending" && r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(notice.Load())
			return
		}
		if r.URL.Path != "/browser-takeover" || r.Method != http.MethodPost {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var req takeoverRequest
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.PhoneID != "phone" || req.SessionID != "connection" || len(req.Runs) != 1 || req.Runs[0].RunID != "run" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch req.ID {
		case "focused":
			_, _ = w.Write([]byte(`{"version":1,"focus":"opaque"}`))
		case "blurred":
			_, _ = w.Write([]byte(`{"version":1,"focus":""}`))
		case "legacy":
			_, _ = w.Write([]byte(`{"version":1}`))
		case "stale":
			w.WriteHeader(http.StatusConflict)
		case "redirect":
			http.Redirect(w, r, "/browser-takeover", http.StatusTemporaryRedirect)
		case "invalid":
			_, _ = w.Write([]byte(`{"image":"unexpected"}`))
		default:
			_, _ = w.Write([]byte(`{"takeover":null}`))
		}
	})}
	go func() { _ = server.Serve(l) }()
	t.Cleanup(func() { _ = server.Close() })
	req := takeoverRequest{PhoneID: "phone", SessionID: "connection", RoomID: "room", Runs: []pairedphone.TakeoverRun{{RunID: "run"}}}
	result, status := callTakeover(t.Context(), cfg, req)
	if status != http.StatusOK || result.(*httpapi.BrowserTakeoverState).Takeover != nil {
		t.Fatalf("unexpected state (%d)", status)
	}
	for id, want := range map[string]int{"invalid": 503, "stale": 409, "redirect": 307} {
		req.ID = id
		if v, status := callTakeover(t.Context(), cfg, req); v != nil || status != want {
			t.Errorf("%s: status %d, want %d", id, status, want)
		}
	}
	t.Run("frame preserves focus including explicit blur and legacy omission", func(t *testing.T) {
		frame := req
		frame.Command = &httpapi.BrowserTakeoverCommand{Action: httpapi.BrowserTakeoverFrame}
		for id, want := range map[string]string{"focused": `"opaque"`, "blurred": `""`, "legacy": ""} {
			frame.ID = id
			result, status := callTakeover(t.Context(), cfg, frame)
			body, err := json.Marshal(result)
			var fields map[string]json.RawMessage
			if status != http.StatusOK || err != nil || json.Unmarshal(body, &fields) != nil ||
				string(fields["version"]) != "1" || string(fields["focus"]) != want {
				t.Errorf("%s: did not preserve the frame response", id)
			}
		}
	})
	a := &App{cfg: config.Config{Mobile: cfg}, workerContext: t.Context()}
	var checks []string
	alert := func(_ context.Context, id, runID string, pending func() bool) error {
		if runID != "run" || !pending() {
			t.Fatal("missing pending notice")
		}
		checks = append(checks, id)
		notice.Store(takeoverNotice{})
		if pending() {
			t.Fatal("stale request still eligible")
		}
		return nil
	}
	a.deliverTakeoverNotice(pendingTakeover(t.Context(), cfg), alert)
	notice.Store(takeoverNotice{ID: "first", RunID: "run"})
	a.deliverTakeoverNotice(pendingTakeover(t.Context(), cfg), alert)
	notice.Store(takeoverNotice{ID: "second", RunID: "run"})
	a.deliverTakeoverNotice(pendingTakeover(t.Context(), cfg), alert)
	if len(checks) != 3 || checks[0] != "first" || checks[1] != "first" || checks[2] != "second" {
		t.Fatal("missing check for a late phone or a new request")
	}
	t.Run("gateway listens without job queue", func(t *testing.T) {
		notice.Store(takeoverNotice{})
		mobile := cfg
		mobile.RelayLinksOff = true
		mobile.PushServiceURL = "https://relay.invalid"
		mobile.StaticKeySecret = make([]byte, 32)
		_, _ = rand.Read(mobile.StaticKeySecret)
		ctx, stop := context.WithCancel(t.Context())
		gateway := &App{cfg: config.Config{Mobile: mobile}, workerContext: ctx, logger: slog.Default()}
		gateway.registerMobile(mobile)
		defer gateway.workerWG.Wait()
		defer stop()
		if err := gateway.StartWorkers(ctx, JobQueue, SkillInstall, SkillPackageProbe, PresentationLoop); err != nil {
			t.Fatal(err)
		}
		select {
		case <-listening:
		case <-time.After(6 * time.Second):
			t.Fatal("Gateway did not open the notification stream")
		}
	})
	req.ID = ""
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, status := callTakeover(t.Context(), cfg, req); status != http.StatusServiceUnavailable {
		t.Fatalf("access with shared directory: %d", status)
	}
}
