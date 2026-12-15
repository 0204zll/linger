package mobilepush

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// VerificationAlerts belongs to one serial Gateway listener. The Daemon keeps
// one page at a time, including while control is briefly held and released.
type VerificationAlerts struct {
	worker     *Worker
	serviceURL string
	onPhone    func(phoneID, roomID string) bool

	requestID string
	eventID   string
	firstSeen time.Time
	// Absent means untried, zero means sent or delivery unknown.
	attempts map[string]verificationAttempt
}

type verificationAttempt struct {
	retryAt time.Time
	delay   time.Duration
}

// Keep a long outage from spending the phone's quota every thirty seconds.
func (v *VerificationAlerts) retry(phoneID string) {
	delay := min(15*time.Minute, max(ReplyDelay, 2*v.attempts[phoneID].delay))
	v.attempts[phoneID] = verificationAttempt{retryAt: v.worker.now().Add(delay), delay: delay}
}

// VerificationAlerts shares the sender but needs no published Room message.
func (w *Worker) VerificationAlerts(serviceURL string, onPhone func(phoneID, roomID string) bool) *VerificationAlerts {
	return &VerificationAlerts{worker: w, serviceURL: strings.TrimRight(serviceURL, "/"), onPhone: onPhone}
}

// NextCheck lets a pending delivery wake the listener before the next
// fallback snapshot. Grants and presence are rechecked before every send.
func (v *VerificationAlerts) NextCheck() time.Time {
	now := v.worker.now()
	var next time.Time
	if grace := v.firstSeen.Add(ReplyDelay); grace.After(now) {
		next = grace
	}
	for _, attempt := range v.attempts {
		if attempt.retryAt.After(now) && (next.IsZero() || attempt.retryAt.Before(next)) {
			next = attempt.retryAt
		}
	}
	return next
}

// BrowserTakeover checks late grants and changing presence while the request
// waits. Only the public random event ID travels outside the computer.
func (v *VerificationAlerts) BrowserTakeover(ctx context.Context, requestID, runID string, pending func() bool) error {
	w := v.worker
	if requestID != v.requestID {
		v.requestID, v.eventID, v.firstSeen = requestID, ids.New("verification"), w.now()
		v.attempts = make(map[string]verificationAttempt)
	}
	room, err := w.queries.GetBrowserTakeoverAlertRoom(ctx, runID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	targets, err := w.queries.ListPushTargetsForRoom(ctx, store.ListPushTargetsForRoomParams{TenantID: room.TenantID, RoomID: room.RoomID})
	if err != nil {
		return err
	}
	var failed error
	for _, target := range targets {
		if target.HumanActorID != room.OwnerActorID || !v.ready(target, room.RoomID) {
			continue
		}
		runs, err := w.queries.ListBrowserTakeoverRuns(ctx, store.ListBrowserTakeoverRunsParams{
			PhoneID: target.ID, SessionID: target.SessionID, AccountID: target.AccountID, RoomID: room.RoomID,
		})
		if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		for _, run := range runs {
			if run.RunID == runID {
				failed = errors.Join(failed, v.notify(ctx, target, room.RoomID, pending))
				break
			}
		}
	}
	return failed
}

func (v *VerificationAlerts) ready(target store.ListPushTargetsForRoomRow, roomID string) bool {
	if !target.PushDecisions || strings.TrimRight(target.PushServiceUrl, "/") != v.serviceURL {
		return false
	}
	now := v.worker.now()
	if attempt, tried := v.attempts[target.ID]; tried && (attempt.retryAt.IsZero() || now.Before(attempt.retryAt)) {
		return false
	}
	// Give an active chat a chance to handle the request. A desktop left
	// open cannot suppress alerts forever. The target phone still can.
	if target.PushWhenActive {
		return true
	}
	if v.onPhone != nil && v.onPhone(target.ID, roomID) {
		return false
	}
	return now.Sub(v.firstSeen) >= ReplyDelay || !v.worker.present(target.AccountID, roomID)
}

func (v *VerificationAlerts) notify(ctx context.Context, target store.ListPushTargetsForRoomRow, roomID string, pending func() bool) error {
	w := v.worker
	request := sendRequest{Grant: target.PushGrant, Kind: KindVerification, Handle: Handle{HostID: w.hostID, RoomID: roomID, EventID: v.eventID}}
	if !pending() {
		return nil
	}
	status, err := w.send(ctx, v.serviceURL, request)
	if status == http.StatusBadRequest {
		// Older Relays reject unknown kinds before delivering anything.
		if !pending() {
			return nil
		}
		request.Kind = KindDecision
		status, err = w.send(ctx, v.serviceURL, request)
	}
	switch {
	case status == http.StatusGone || status == http.StatusUnauthorized:
		return w.dropGrant(ctx, target, status)
	case status == http.StatusBadGateway || status == http.StatusGatewayTimeout:
		// A provider or proxy may have lost the receipt after delivery.
		v.attempts[target.ID] = verificationAttempt{}
		return fmt.Errorf("push delivery unconfirmed (%d)", status)
	case status >= 300:
		v.retry(target.ID)
		return fmt.Errorf("push service answered %d", status)
	case err != nil:
		// A dial failure is safe to retry. A lost response might follow
		// successful delivery, so never replay an uncertain request.
		var op *net.OpError
		if errors.As(err, &op) && op.Op == "dial" {
			v.retry(target.ID)
			return err
		}
	}
	v.attempts[target.ID] = verificationAttempt{}
	return err
}
