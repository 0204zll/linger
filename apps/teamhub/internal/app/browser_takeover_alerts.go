package app

import (
	"context"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
)

const takeoverWaitPath = "/browser-takeover/wait"

type takeoverNotice struct {
	ID    string `json:"id"`
	RunID string `json:"runId"`
}

func pendingTakeover(ctx context.Context, cfg config.MobileConfig) takeoverNotice {
	var notice takeoverNotice
	if takeoverExchange(ctx, cfg, http.MethodGet, "/browser-takeover/pending", nil, &notice, "") != http.StatusOK {
		return takeoverNotice{}
	}
	return notice
}

// The Daemon owns the transient event outside the database. Keep one
// cancellable local subscription even on a Gateway without River.
func (a *App) startBrowserTakeoverAlerts(push *mobilepush.Worker) {
	cfg := a.cfg.Mobile
	if cfg.BrowserTakeoverSocket == "" || len(cfg.BrowserTakeoverSecret) < 32 || cfg.PushServiceURL == "" {
		return
	}
	a.workerWG.Add(1)
	go func() {
		defer a.workerWG.Done()
		alerts := push.VerificationAlerts(cfg.PushServiceURL, func(phoneID, roomID string) bool {
			return a.phoneRoomPresence.presentFor(phoneID, roomID, time.Now())
		})
		ctx := a.workerContext
		var previous string
		var due time.Time
		retry := time.Second
		for ctx.Err() == nil {
			wait := ctx
			cancel := func() {}
			if !due.IsZero() {
				wait, cancel = context.WithDeadline(ctx, due)
			}
			var notice takeoverNotice
			status := takeoverExchange(wait, cfg, http.MethodGet, takeoverWaitPath, nil, &notice, previous)
			cancel()
			if ctx.Err() != nil {
				return
			}
			switch {
			case status == http.StatusOK:
				retry = time.Second
			case !due.IsZero() && !time.Now().Before(due):
				// The desktop presence grace period or a push retry is due.
				notice = pendingTakeover(ctx, cfg)
			case status == http.StatusNotFound:
				// An older Daemon only supports an immediate snapshot.
				notice = pendingTakeover(ctx, cfg)
			default:
				select {
				case <-ctx.Done():
					return
				case <-time.After(retry):
				}
				retry = min(time.Minute, 2*retry)
				continue
			}
			previous = notice.ID
			due = time.Time{}
			if notice.ID != "" && notice.RunID != "" {
				a.deliverTakeoverNotice(notice, alerts.BrowserTakeover)
				due = alerts.NextCheck()
			}
			if status == http.StatusNotFound {
				delay := time.Minute
				if !due.IsZero() {
					delay = min(delay, time.Until(due))
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(delay):
				}
			}
		}
	}()
}

func (a *App) deliverTakeoverNotice(notice takeoverNotice, alert func(context.Context, string, string, func() bool) error) {
	ctx, cfg := a.workerContext, a.cfg.Mobile
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := alert(ctx, notice.ID, notice.RunID, func() bool { return notice == pendingTakeover(ctx, cfg) }); err != nil && ctx.Err() != context.Canceled {
		a.logger.Warn("mobile.takeover_push_failed")
	}
}
