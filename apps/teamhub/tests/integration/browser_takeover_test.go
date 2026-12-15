package integration_test

import (
	"crypto/rand"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestBrowserTakeoverRechecksRunAndPhone(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	ctx := t.Context()
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id)
		VALUES('computer_acme_alice','Browser Computer','online','tenant_acme','actor_acme_alice')
	`); err != nil {
		t.Fatal(err)
	}
	phones := pairedphone.New(env.pool)
	const account = "account_alice"
	invite, err := phones.CreateInvite(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	phone, err := phones.Pair(ctx, mobilegateway.PairRequest{Invite: invite.Token, Platform: "ios", PublicKey: key})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = phones.Approve(ctx, account, phone.ID); err != nil {
		t.Fatal(err)
	}
	args := store.ListBrowserTakeoverRunsParams{PhoneID: phone.ID, AccountID: account, RoomID: testRuntimeInboxRoom}
	if err := env.pool.QueryRow(ctx, "SELECT session_id FROM paired_phones WHERE id=$1", phone.ID).Scan(&args.SessionID); err != nil {
		t.Fatal(err)
	}
	submitted, err := env.service.SubmitTrustedTurn(ctx, agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey, Epoch: env.epoch,
		Inputs: []agentruntimestate.RuntimeInput{runtimeInput("browser-input", "trusted_turn", "", "work")},
	})
	if err != nil {
		t.Fatal(err)
	}
	check := func(params store.ListBrowserTakeoverRunsParams, want int) {
		t.Helper()
		runs, err := phones.BrowserTakeoverRuns(ctx, params.AccountID, params.SessionID, params.PhoneID, params.RoomID)
		if err != nil || len(runs) != want {
			t.Fatalf("authorized %d Runs, want %d: %v", len(runs), want, err)
		}
		if want > 0 && (runs[0].RunID != submitted.RunID || runs[0].ContextKey != env.contextKey || runs[0].AgentID != testRuntimeAgentID) {
			t.Fatal("wrong execution context")
		}
	}
	var delivered atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Handle mobilepush.Handle `json:"handle"`
			Grant  string            `json:"grant"`
			Kind   string            `json:"kind"`
		}
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		if decoder.Decode(&req) != nil || req.Kind != "verification" || req.Handle.HostID != "host" || req.Handle.RoomID != testRuntimeInboxRoom || !strings.HasPrefix(req.Handle.EventID, "verification_") || strings.Contains(req.Handle.EventID, submitted.RunID) {
			t.Error("invalid or overbroad push payload")
		}
		delivered.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	present := false
	worker := mobilepush.NewWorker(env.pool, "host", server.Client(), slog.Default(), func(accountID, roomID string) bool {
		return present && accountID == account && roomID == testRuntimeInboxRoom
	})
	alerts := worker.VerificationAlerts(server.URL, func(string, string) bool { return false })
	requestID := "first"
	alert := func(pending bool, want int32) {
		t.Helper()
		if err := alerts.BrowserTakeover(ctx, requestID, submitted.RunID, func() bool { return pending }); err != nil {
			t.Fatal(err)
		}
		if got := delivered.Load(); got != want {
			t.Fatalf("delivered %d alerts, want %d", got, want)
		}
	}
	check(args, 0)
	alert(true, 0)
	if _, err := env.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{ClaimID: "browser-run", ContextKey: env.contextKey, Epoch: env.epoch}); err != nil {
		t.Fatal(err)
	}
	check(args, 1)
	alert(true, 0)
	if err := phones.SetPushGrant(ctx, phone.ID, "test", server.URL); err != nil {
		t.Fatal(err)
	}
	alert(false, 0)
	present = true
	alert(true, 0)
	present = false
	alert(true, 1)
	alert(true, 1)
	// A second phone approved while the same request is pending gets
	// its own alert. The first phone must not get a second one.
	secondInvite, err := phones.CreateInvite(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = rand.Read(key)
	second, err := phones.Pair(ctx, mobilegateway.PairRequest{Invite: secondInvite.Token, Platform: "ios", PublicKey: key})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := phones.Approve(ctx, account, second.ID); err != nil {
		t.Fatal(err)
	}
	if err := phones.SetPushGrant(ctx, second.ID, "second", server.URL); err != nil {
		t.Fatal(err)
	}
	alert(true, 2)
	alert(true, 2)
	if err := phones.Remove(ctx, account, second.ID); err != nil {
		t.Fatal(err)
	}
	requestID = "next"
	if err := phones.SetPushPreferences(ctx, phone.ID, pairedphone.PushPreferences{}); err != nil {
		t.Fatal(err)
	}
	alert(true, 2)
	if err := phones.SetPushPreferences(ctx, phone.ID, pairedphone.PushPreferences{Decisions: true, WhenActive: true}); err != nil {
		t.Fatal(err)
	}
	present = true
	alert(true, 3)
	wrong := args
	wrong.RoomID = "other"
	check(wrong, 0)
	wrong = args
	wrong.SessionID = "other"
	check(wrong, 0)
	if err := phones.Remove(ctx, account, phone.ID); err != nil {
		t.Fatal(err)
	}
	check(args, 0)
	requestID = "after-remove"
	alert(true, 3)
}
