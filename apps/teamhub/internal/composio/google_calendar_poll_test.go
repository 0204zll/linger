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

func TestListGoogleCalendarChangesNormalizesExplicitlyZonedLocalTimes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":200,"headers":{},"data":{"items":[
			{"id":"evt_local","status":"confirmed","summary":"Local timed event",
			 "updated":"2026-12-06T16:00:00Z",
			 "start":{"dateTime":"2026-12-07T00:30:00","timeZone":"Asia/Shanghai"},
			 "end":{"dateTime":"2026-12-07T01:30:00.5","timeZone":"Asia/Shanghai"}},
			{"id":"evt_cancelled_local","status":"cancelled","summary":"Cancelled local instance",
			 "updated":"2026-12-06T16:00:00Z",
			 "originalStartTime":{"dateTime":"2026-12-07T00:30:00","timeZone":"America/New_York"}},
			{"id":"evt_dst_local","status":"confirmed","summary":"Summer DST local event",
			 "updated":"2026-07-06T16:00:00Z",
			 "start":{"dateTime":"2026-07-07T09:00:00","timeZone":"America/New_York"}},
			{"id":"evt_rfc3339","status":"confirmed","summary":"RFC3339 event",
			 "updated":"2026-12-06T16:00:00Z",
			 "start":{"dateTime":"2026-10-27T09:00:00+08:00","timeZone":"America/New_York"},
			 "end":{"dateTime":"2026-10-27T10:00:00+08:00","timeZone":"America/New_York"}},
			{"id":"evt_allday","status":"confirmed","summary":"All-day event",
			 "updated":"2026-12-06T16:00:00Z",
			 "start":{"date":"2026-12-07"},
			 "end":{"date":"2026-12-08"}},
			{"id":"evt_unparseable_local","status":"confirmed","summary":"Missing explicit zone",
			 "updated":"2026-12-06T16:00:00Z",
			 "start":{"dateTime":"2026-12-07T00:30:00"}},
			{"id":"evt_host_local_zone","status":"confirmed","summary":"Local keyword zone",
			 "updated":"2026-12-06T16:00:00Z",
			 "start":{"dateTime":"2026-12-07T00:30:00","timeZone":"Local"}},
			{"id":"evt_dst_gap","status":"confirmed","summary":"Spring forward gap",
			 "updated":"2026-03-07T16:00:00Z",
			 "start":{"dateTime":"2026-03-08T02:30:00","timeZone":"America/New_York"}},
			{"id":"evt_comma_frac","status":"confirmed","summary":"Comma fractional seconds",
			 "updated":"2026-12-06T16:00:00Z",
			 "start":{"dateTime":"2026-12-07T00:30:00,125","timeZone":"Asia/Shanghai"}}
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
	if err != nil || len(changes) != 9 {
		t.Fatalf("changes=%+v err=%v", changes, err)
	}
	if changes[0].Start != "2026-12-07T00:30:00+08:00" || changes[0].End != "2026-12-07T01:30:00.5+08:00" {
		t.Fatalf("local timed event=%+v", changes[0])
	}
	if changes[1].Start != "2026-12-07T00:30:00-05:00" || changes[1].Status != "cancelled" {
		t.Fatalf("cancelled local instance=%+v", changes[1])
	}
	if changes[2].Start != "2026-07-07T09:00:00-04:00" {
		t.Fatalf("summer DST local event=%+v", changes[2])
	}
	if changes[3].Start != "2026-10-27T09:00:00+08:00" || changes[3].End != "2026-10-27T10:00:00+08:00" {
		t.Fatalf("RFC3339 event changed=%+v", changes[3])
	}
	if changes[4].Start != "2026-12-07" || changes[4].End != "2026-12-08" {
		t.Fatalf("all-day event changed=%+v", changes[4])
	}
	if changes[5].Start != "2026-12-07T00:30:00" {
		t.Fatalf("missing zone fallback=%+v", changes[5])
	}
	if changes[6].Start != "2026-12-07T00:30:00" {
		t.Fatalf("Local zone fallback=%+v", changes[6])
	}
	if changes[7].Start != "2026-03-08T02:30:00" {
		t.Fatalf("DST gap fallback=%+v", changes[7])
	}
	if changes[8].Start != "2026-12-07T00:30:00,125" {
		t.Fatalf("comma fractional fallback=%+v", changes[8])
	}
}
