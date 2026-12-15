package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type handoffFixture struct {
	writes int
	lost   bool
	focus  string
}

func (f *handoffFixture) input(context.Context, string, float64, float64, float64, float64, string) error {
	f.writes++
	return nil
}
func (f *handoffFixture) frame(context.Context) (takeoverFrame, error) {
	return takeoverFrame{Image: []byte("same frame"), Width: 1024, Height: 768, Focus: f.focus}, nil
}
func (f *handoffFixture) validate(context.Context) error {
	if f.lost {
		return errTakeoverPageLost
	}
	return nil
}

func testHandoff(t *testing.T) (*takeoverBridge, *handoffFixture, takeoverRequest) {
	t.Helper()
	page := &handoffFixture{}
	run := takeoverRun{RunID: "run", ContextKey: "scope", AgentID: "agent", TenantID: "tenant", OwnerActorID: "owner", ComputerID: "computer"}
	h := &handoff{ctx: t.Context(), run: run, id: "id", status: "pending", done: make(chan struct{}), page: page, expires: time.Now().Add(time.Minute)}
	return &takeoverBridge{current: h, secret: "private"}, page, takeoverRequest{PhoneID: "one", SessionID: "session", RoomID: "room", ID: h.id, Runs: []takeoverRun{run}, Command: &takeoverCommand{Action: "claim"}}
}

func TestTakeoverScope(t *testing.T) {
	b, _, r := testHandoff(t)
	raw, _ := json.Marshal(r)
	w := httptest.NewRecorder()
	b.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/browser-takeover", bytes.NewReader(raw)))
	if w.Code != 403 {
		t.Fatal("accepted unauthenticated request")
	}
	run := r.Runs[0]
	r.Runs[0].RunID = "old"
	if _, code := b.handle(t.Context(), r); code != 403 {
		t.Fatal("accepted previous Run")
	}
	r.Runs[0] = run
	var wg sync.WaitGroup
	results := make(chan int, 2)
	for _, phone := range []string{"one", "two"} {
		wg.Go(func() {
			req := r
			req.PhoneID = phone
			_, code := b.handle(t.Context(), req)
			results <- code
		})
	}
	wg.Wait()
	if first, second := <-results, <-results; !(first == 200 && second == 409 || first == 409 && second == 200) {
		t.Fatalf("simultaneous claims: %d, %d", first, second)
	}
}

func TestTakeoverConsumeFrame(t *testing.T) {
	b, page, r := testHandoff(t)
	call := func(want int) {
		t.Helper()
		if _, code := b.handle(t.Context(), r); code != want {
			t.Fatalf("%s: %d, want %d", r.Command.Action, code, want)
		}
	}
	call(200)
	h := b.current
	r.Command = &takeoverCommand{Lease: h.lease, Action: "frame"}
	r.SessionID = "new"
	call(403)
	r.SessionID = "session"
	call(200)
	call(200)
	r.Command.Action = "text"
	r.Command.Text = "example"
	call(409)
	r.Command.Version = 1
	call(200)
	call(409)
	if page.writes != 1 {
		t.Fatal("replayed input")
	}
	h.last = time.Now().Add(-16 * time.Second)
	r.Command.Action = "frame"
	call(403)
	r.Command = &takeoverCommand{Action: "claim"}
	call(200)
	r.Command = &takeoverCommand{Action: "return", Lease: h.lease}
	call(200)
	call(410)
	b.revoke()
	if h.status != "returned" || h.page != nil || h.lease != "" {
		t.Fatal("revocation replaced a confirmed return")
	}
}

func TestTakeoverFocusChangesVersionEvenWithIdenticalImage(t *testing.T) {
	b, page, r := testHandoff(t)
	if _, code := b.handle(t.Context(), r); code != 200 {
		t.Fatal("claim failed")
	}
	r.Command = &takeoverCommand{Lease: b.current.lease, Action: "frame"}
	for _, step := range []struct {
		focus   string
		version uint64
	}{{"", 1}, {"first", 2}, {"first", 2}, {"second", 3}, {"", 4}} {
		page.focus = step.focus
		reply, code := b.handle(t.Context(), r)
		frame, ok := reply.(takeoverFrame)
		if code != 200 || !ok || frame.Version != step.version || frame.Focus != step.focus {
			t.Fatalf("wrong focus or version for frame %d", step.version)
		}
		encoded, _ := json.Marshal(frame)
		if !bytes.Contains(encoded, []byte(`"focus":"`+step.focus+`"`)) {
			t.Fatal("a blank focus must be distinguishable from an older daemon")
		}
	}
	r.Command = &takeoverCommand{Lease: b.current.lease, Action: "text", Text: "one", Version: 3}
	if _, code := b.handle(t.Context(), r); code != 409 || page.writes != 0 {
		t.Fatal("accepted an input for a previous editor")
	}
}

func TestTakeoverRevocation(t *testing.T) {
	for _, mode := range []string{"cancelled", "expired", "lost"} {
		t.Run(mode, func(t *testing.T) {
			b, page, r := testHandoff(t)
			_, _ = b.handle(t.Context(), r)
			h := b.current
			r.Command = &takeoverCommand{Action: "return", Lease: h.lease}
			switch mode {
			case "cancelled":
				b.revoke()
			case "expired":
				h.expires = time.Now()
			case "lost":
				page.lost = true
			}
			if _, code := b.handle(t.Context(), r); code != 410 || h.status != mode || h.page != nil {
				t.Fatalf("status %d after %s", code, mode)
			}
			select {
			case <-h.done:
			default:
				t.Fatal("reporter still blocked")
			}
		})
	}
}

func TestTakeoverWaitingAndIdleControlAreIndependent(t *testing.T) {
	b, page, r := testHandoff(t)
	h := b.current
	h.desktop = make(chan struct{}, 1)
	h.expires = time.Now().Add(phoneWaitLimit - 3*time.Hour)
	if _, code := b.handle(t.Context(), r); code != 200 || !h.hasDesktop {
		t.Fatal("late claim failed")
	}
	lease := h.lease
	h.lastInput = time.Now().Add(-phoneIdleLimit)
	h.last = time.Now()
	r.Command = &takeoverCommand{Action: "frame", Lease: lease}
	if _, code := b.handle(t.Context(), r); code != 403 || h.hasDesktop || h.status != "pending" || h.page != page {
		t.Fatal("idle control should release the desktop, not the page")
	}
	r.Command = &takeoverCommand{Action: "claim"}
	if _, code := b.handle(t.Context(), r); code != 200 || h.lease == lease {
		t.Fatal("cannot reclaim the page")
	}
	b.revoke()
	if len(h.desktop) != 0 {
		t.Fatal("cancelled handoff still holds desktop")
	}
}

func TestTakeoverHeartbeatKeepsOneJSONResponse(t *testing.T) {
	rec := httptest.NewRecorder()
	heartbeat := responseHeartbeat(rec)
	for range 3 {
		if err := heartbeat(); err != nil {
			t.Fatal(err)
		}
	}
	if !rec.Flushed || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatal("idle response wasn't flushed")
	}
	_, _ = rec.WriteString(`{"id":1,"result":"returned"}`)
	var result struct{ Result string }
	if json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Result != "returned" {
		t.Fatal("heartbeat changed the response")
	}
}
