package composio

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestListGoogleCalendarChangesFallsBackToOriginalStartTime(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"status":200,"headers":{},"data":{"items":[
			{"id":"evt_timed","status":"cancelled","summary":"Cancelled timed instance",
			 "updated":"2026-10-26T23:30:00+08:00",
			 "originalStartTime":{"dateTime":"2026-10-27T07:30:00+08:00"}},
			{"id":"evt_allday","status":"cancelled","summary":"Cancelled all-day instance",
			 "updated":"2026-10-26T23:30:00+08:00",
			 "originalStartTime":{"date":"2026-10-27"}},
			{"id":"evt_explicit","status":"confirmed","summary":"Normal timed event",
			 "start":{"dateTime":"2026-10-27T09:00:00+08:00"},
			 "end":{"dateTime":"2026-10-27T10:00:00+08:00"},
			 "originalStartTime":{"dateTime":"2026-10-27T08:00:00+08:00"}}
		]}}`))
	}))
	defer server.Close()

	client, err := New(Config{BaseURL: server.URL, APIKey: "restricted-key", EnvironmentKey: "test", HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(context.Context, string) (ConnectionBinding, error) {
		return ConnectionBinding{UserID: client.UserIDForAccount("account_1"), ToolkitSlug: "googlecalendar", AuthConfigID: "ac_1"}, nil
	})

	changes, _, err := client.ListGoogleCalendarChanges(context.Background(), "ca_1", "primary", time.Time{}, "")
	if err != nil || len(changes) != 3 {
		t.Fatalf("changes=%+v err=%v", changes, err)
	}
	if changes[0].Start != "2026-10-27T07:30:00+08:00" || changes[0].Status != "cancelled" {
		t.Fatalf("timed recurring cancellation=%+v", changes[0])
	}
	if changes[1].Start != "2026-10-27" || changes[1].Status != "cancelled" {
		t.Fatalf("all-day recurring cancellation=%+v", changes[1])
	}
	if changes[2].Start != "2026-10-27T09:00:00+08:00" || changes[2].End != "2026-10-27T10:00:00+08:00" {
		t.Fatalf("explicit start/end overwritten=%+v", changes[2])
	}
}
