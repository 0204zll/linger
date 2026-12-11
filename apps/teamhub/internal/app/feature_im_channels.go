package app

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

const (
	imChannelWakeTimeout     = 5 * time.Second
	imChannelWakeConcurrency = 8
)

// registerIMChannels wires the IM channel service using the shared secretbox
// and Node Services internal client. Without either, channels remain read-only
// and report available=false.
func (a *App) registerIMChannels(cfg config.Config) error {
	box, err := secretBox(cfg.ExternalApps.SecretEncryptionKey)
	if err != nil {
		return err
	}
	var nodeClient imchannel.NodeClient
	if cfg.NodeServicesURL != "" && cfg.NodeServicesInternalToken != "" {
		nodeClient, err = imchannel.NewHTTPNodeClient(cfg.NodeServicesURL, cfg.NodeServicesInternalToken)
		if err != nil {
			return err
		}
	}
	a.imChannels = imchannel.New(a.queries, a.collaboration, a.typedCards, box, nodeClient, a.logger)
	return nil
}

// runIMChannelWakeLoop listens to committed Room events on the in-process
// realtime broker and wakes Node Services for Rooms with an enabled IM binding.
func (a *App) runIMChannelWakeLoop(ctx context.Context) {
	if a.imChannels == nil || !a.imChannels.Available() || a.broker == nil {
		return
	}
	sub := a.broker.Subscribe(realtime.HumanEventsTopic)
	defer sub.Close()
	driveIMChannelWakes(ctx, sub, a.imChannels.WakeRoom, a.imChannels.WakeAllRooms)
}

func driveIMChannelWakes(
	ctx context.Context,
	sub *realtime.Subscription,
	wakeRoom func(context.Context, string),
	wakeAll func(context.Context),
) {
	var mu sync.Mutex
	dirtyRooms := make(map[string]struct{})
	dirtyAll := false
	notify := make(chan struct{}, 1)
	stopWorker := make(chan struct{})
	workerDone := make(chan struct{})

	signalWorker := func() {
		select {
		case notify <- struct{}{}:
		default:
		}
	}

	go func() {
		defer close(workerDone)
		sem := make(chan struct{}, imChannelWakeConcurrency)
		for {
			select {
			case <-stopWorker:
				return
			case <-notify:
			}
			for {
				mu.Lock()
				needAll := dirtyAll
				dirtyAll = false
				var rooms []string
				if needAll {
					clear(dirtyRooms)
				} else if len(dirtyRooms) > 0 {
					rooms = make([]string, 0, len(dirtyRooms))
					for id := range dirtyRooms {
						rooms = append(rooms, id)
					}
					clear(dirtyRooms)
				}
				mu.Unlock()

				if !needAll && len(rooms) == 0 {
					break
				}
				if ctx.Err() != nil {
					return
				}
				if needAll {
					wakeCtx, cancel := context.WithTimeout(ctx, imChannelWakeTimeout)
					wakeAll(wakeCtx)
					cancel()
					continue
				}
				var wg sync.WaitGroup
			roomLoop:
				for _, roomID := range rooms {
					select {
					case <-ctx.Done():
						break roomLoop
					case sem <- struct{}{}:
					}
					wg.Add(1)
					go func(id string) {
						defer wg.Done()
						defer func() { <-sem }()
						wakeCtx, cancel := context.WithTimeout(ctx, imChannelWakeTimeout)
						defer cancel()
						wakeRoom(wakeCtx, id)
					}(roomID)
				}
				wg.Wait()
			}
		}
	}()

	defer func() {
		close(stopWorker)
		<-workerDone
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-sub.Done():
			return
		case first := <-sub.Events():
			rooms, reconcile := collectIMChannelWakeRooms(sub.Drain(first))
			if !reconcile && len(rooms) == 0 {
				continue
			}
			mu.Lock()
			if reconcile {
				dirtyAll = true
				clear(dirtyRooms)
			} else if !dirtyAll {
				for _, id := range rooms {
					dirtyRooms[id] = struct{}{}
				}
			}
			mu.Unlock()
			signalWorker()
		}
	}
}

// collectIMChannelWakeRooms extracts unique Room IDs from a drained
// HumanEventsTopic burst. Committed Room notifications carry Kind "room.event",
// while LISTEN reconnects or queue collapses carry ReconcileKind.
func collectIMChannelWakeRooms(events []realtime.Event) ([]string, bool) {
	var rooms []string
	var seen map[string]struct{}
	for _, event := range events {
		if event.Kind == realtime.ReconcileKind {
			return nil, true
		}
		roomID, found := strings.CutPrefix(event.Topic, "room:")
		if !found || roomID == "" || event.Kind != "room.event" {
			continue
		}
		if seen == nil {
			seen = make(map[string]struct{}, 1)
		}
		if _, dup := seen[roomID]; dup {
			continue
		}
		seen[roomID] = struct{}{}
		rooms = append(rooms, roomID)
	}
	return rooms, false
}
