package app

import (
	"context"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
)

type takeoverNotice struct {
	ID    string `json:"id"`
	RunID string `json:"runId"`
}

func pendingTakeover(ctx context.Context, cfg config.MobileConfig) takeoverNotice {
	var notice takeoverNotice
	if takeoverExchange(ctx, cfg, http.MethodGet, "/browser-takeover/pending", nil, &notice) != http.StatusOK {
		return takeoverNotice{}
	}
	return notice
}

// The Gateway also runs without River. Keep the poller on its lifecycle.
func (a *App) startBrowserTakeoverAlerts(push *mobilepush.Worker) {
	cfg := a.cfg.Mobile
	if cfg.BrowserTakeoverSocket == "" || len(cfg.BrowserTakeoverSecret) < 32 || cfg.PushServiceURL == "" {
		return
	}
	a.workerWG.Add(1)
	go func() {
		defer a.workerWG.Done()
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		alerts := push.VerificationAlerts(cfg.PushServiceURL, func(phoneID, roomID string) bool {
			return a.phoneRoomPresence.presentFor(phoneID, roomID, time.Now())
		})
		for {
			select {
			case <-a.workerContext.Done():
				return
			case <-ticker.C:
				a.pollTakeoverNotice(alerts.BrowserTakeover)
			}
		}
	}()
}

func (a *App) pollTakeoverNotice(alert func(context.Context, string, string, func() bool) error) {
	ctx, cfg := a.workerContext, a.cfg.Mobile
	notice := pendingTakeover(ctx, cfg)
	if notice.ID == "" || notice.RunID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := alert(ctx, notice.ID, notice.RunID, func() bool { return notice == pendingTakeover(ctx, cfg) }); err != nil && ctx.Err() != context.Canceled {
		a.logger.Warn("mobile.takeover_push_failed")
	}
}
