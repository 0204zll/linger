package mobilepush

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestVerificationPresenceAndPreferences(t *testing.T) {
	now := time.Unix(100, 0)
	phone := store.ListPushTargetsForRoomRow{ID: "phone", PushDecisions: true, PushServiceUrl: "https://relay"}
	desktop, mobile := true, false
	w := &Worker{now: func() time.Time { return now }, present: func(string, string) bool { return desktop }}
	alerts := w.VerificationAlerts(phone.PushServiceUrl+"/", func(string, string) bool { return mobile })
	alerts.firstSeen = now
	if !alerts.NextCheck().Equal(now.Add(ReplyDelay)) {
		t.Fatal("desktop presence must not delay the alert until the fallback")
	}
	check := func(want bool) {
		t.Helper()
		if alerts.ready(phone, "room") != want {
			t.Fatalf("ready = %t, want %t", !want, want)
		}
	}
	check(false)
	desktop = false
	check(true)
	desktop = true
	now = now.Add(ReplyDelay)
	if !alerts.NextCheck().IsZero() {
		t.Fatal("expired grace kept listener awake")
	}
	check(true)
	mobile = true
	check(false)
	phone.PushWhenActive = true
	check(true)
	phone.PushDecisions = false
	check(false)
	phone.PushDecisions = true
	phone.PushServiceUrl = "https://old-relay"
	check(false)
}

type verificationTransport func(*http.Request) (*http.Response, error)

func (f verificationTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestVerificationDelivery(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status []int
		err    error
		retry  bool
	}{
		{"current Relay", []int{204}, nil, false},
		{"older Relay", []int{400, 204}, nil, false},
		{"explicit rejection", []int{503}, nil, true},
		{"provider receipt lost", []int{502}, nil, false},
		{"proxy timeout", []int{504}, nil, false},
		{"older Relay receipt lost", []int{400, 502}, nil, false},
		{"older Relay unavailable", []int{400, 503}, nil, true},
		{"rate limited", []int{429}, nil, true},
		{"connection refused", nil, &net.OpError{Op: "dial", Err: errors.New("refused")}, true},
		{"unknown delivery", nil, io.ErrUnexpectedEOF, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Unix(100, 0)
			phone := store.ListPushTargetsForRoomRow{ID: "phone", PushDecisions: true, PushWhenActive: true, PushServiceUrl: "https://relay"}
			var sent []string
			client := &http.Client{Transport: verificationTransport(func(r *http.Request) (*http.Response, error) {
				var request sendRequest
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
					t.Fatal(err)
				}
				if request.Handle.EventID != "verification_opaque" || request.Handle.RoomID != "room" || r.URL.Path != "/v1/push/send" {
					t.Fatal("wrong notification handle")
				}
				sent = append(sent, request.Kind)
				if tc.err != nil {
					return nil, tc.err
				}
				return &http.Response{StatusCode: tc.status[len(sent)-1], Body: io.NopCloser(strings.NewReader(""))}, nil
			})}
			w := &Worker{now: func() time.Time { return now }, client: client}
			alerts := w.VerificationAlerts(phone.PushServiceUrl, nil)
			alerts.attempts = make(map[string]verificationAttempt)
			alerts.eventID = "verification_opaque"
			err := alerts.notify(t.Context(), phone, "room", func() bool { return true })
			want := []string{KindVerification}
			if len(tc.status) == 2 {
				want = append(want, KindDecision)
			}
			wantError := tc.err != nil || tc.status[len(tc.status)-1] >= 300
			if !slices.Equal(sent, want) || (err != nil) != wantError {
				t.Fatalf("kinds %v, error %v", sent, err)
			}
			if alerts.ready(phone, "room") {
				t.Fatal("retried immediately")
			}
			now = now.Add(ReplyDelay)
			if alerts.ready(phone, "room") != tc.retry {
				t.Fatal("incorrect retry after delay")
			}
			if tc.retry {
				alerts.retry(phone.ID)
				now = now.Add(ReplyDelay)
				if alerts.ready(phone, "room") {
					t.Fatal("repeated failures did not back off")
				}
			}
		})
	}
}
