package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ListOutbound reads Room events in the bound Human's isolated Channel Room after afterSeq
// using a read-only Room lookup without taking Channel Room creation write locks.
func (s *Service) ListOutbound(ctx context.Context, bindingID string, afterSeq int64, limit int32) (OutboundPage, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return OutboundPage{}, err
	}
	roomID, agentActorID, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return OutboundPage{}, err
	}

	// Advance past pages of non-projected Room events (such as agent status
	// updates) so callers neither stall on empty pages nor skip uninspected
	// messages when HasMore is true.
	cursor := afterSeq
	items := make([]OutboundEvent, 0, limit)
	var latestSeq int64
	var hasMore bool
	for range maxEmptyOutboundPages {
		page, err := s.collab.ListRoomEvents(ctx, binding.AccountID, roomID, cursor, limit)
		if errors.Is(err, pgx.ErrNoRows) {
			return OutboundPage{}, ErrNotFound
		}
		if err != nil {
			return OutboundPage{}, err
		}
		for _, env := range page.Items {
			if projected, ok := projectRoomEvent(env.RoomSeq, env.EventType, env.Payload); ok {
				items = append(items, projected)
			}
		}
		latestSeq = page.LatestRoomSeq
		hasMore = page.HasMore
		if hasMore && len(page.Items) > 0 {
			latestSeq = page.Items[len(page.Items)-1].RoomSeq
		}
		if len(items) > 0 || !hasMore || len(page.Items) == 0 {
			break
		}
		nextCursor := page.Items[len(page.Items)-1].RoomSeq
		if nextCursor <= cursor {
			hasMore = false
			break
		}
		cursor = nextCursor
	}
	if err := s.enrichCardChangedEvents(ctx, roomID, items); err != nil {
		return OutboundPage{}, err
	}
	return OutboundPage{
		RoomID:           roomID,
		AnotherMeActorID: agentActorID,
		HumanActorID:     binding.HumanActorID,
		LatestRoomSeq:    latestSeq,
		HasMore:          hasMore,
		Items:            items,
	}, nil
}

// WakeRoom notifies Node Services to drain outbound events for roomID if any enabled binding watches it.
func (s *Service) WakeRoom(ctx context.Context, roomID string) {
	roomID = strings.TrimSpace(roomID)
	if s.node == nil || roomID == "" {
		return
	}
	if !s.isWatchedRoom(ctx, roomID) {
		return
	}
	if err := s.node.WakeRoom(ctx, roomID); err != nil {
		s.logger.Debug("imchannel.wake_failed", "room_id", roomID, "error", err)
	}
}

// WakeAllRooms notifies Node Services for every Room watched by an enabled binding,
// fetching only Room IDs without reading or decrypting credentials.
func (s *Service) WakeAllRooms(ctx context.Context) {
	if s.node == nil {
		return
	}
	s.watchMu.Lock()
	gen := s.watchGen
	s.watchMu.Unlock()

	roomIDs, err := s.store.ListEnabledIMChannelWakeRoomIDs(ctx)
	if err != nil {
		return
	}
	s.storeWatchedRoomSnapshot(gen, roomIDs)
	if len(roomIDs) == 0 {
		return
	}
	sem := make(chan struct{}, maxWakeConcurrency)
	var wg sync.WaitGroup
loop:
	for _, roomID := range roomIDs {
		if strings.TrimSpace(roomID) == "" {
			continue
		}
		select {
		case <-ctx.Done():
			break loop
		case sem <- struct{}{}:
		}
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			defer func() { <-sem }()
			wakeCtx, cancel := context.WithTimeout(ctx, wakePerRoomTimeout)
			defer cancel()
			if err := s.node.WakeRoom(wakeCtx, id); err != nil {
				s.logger.Debug("imchannel.wake_failed", "room_id", id, "error", err)
			}
		}(roomID)
	}
	wg.Wait()
}

func (s *Service) watchRoom(roomID string) {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return
	}
	s.watchMu.Lock()
	s.watchGen++
	if s.watchedRooms != nil {
		s.watchedRooms[roomID] = struct{}{}
	}
	s.watchMu.Unlock()
}

func (s *Service) invalidateWatchedRooms() {
	s.watchMu.Lock()
	s.watchGen++
	s.watchedRooms = nil
	s.watchedRoomsExpires = time.Time{}
	s.watchMu.Unlock()
}

func (s *Service) storeWatchedRoomSnapshot(gen uint64, roomIDs []string) (map[string]struct{}, bool) {
	next := make(map[string]struct{}, len(roomIDs))
	for _, id := range roomIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			next[trimmed] = struct{}{}
		}
	}
	s.watchMu.Lock()
	stored := s.watchGen == gen
	if stored {
		s.watchedRooms = next
		s.watchedRoomsExpires = s.now().Add(watchedRoomsCacheTTL)
	}
	s.watchMu.Unlock()
	return next, stored
}

func (s *Service) isWatchedRoom(ctx context.Context, roomID string) bool {
	now := s.now()
	s.watchMu.Lock()
	if s.watchedRooms != nil && now.Before(s.watchedRoomsExpires) {
		_, ok := s.watchedRooms[roomID]
		s.watchMu.Unlock()
		return ok
	}
	gen := s.watchGen
	s.watchMu.Unlock()

	roomIDs, err := s.store.ListEnabledIMChannelWakeRoomIDs(ctx)
	if err != nil {
		hasBinding, fallbackErr := s.store.HasEnabledIMChannelBindingForRoom(ctx, roomID)
		return fallbackErr == nil && hasBinding
	}
	next, stored := s.storeWatchedRoomSnapshot(gen, roomIDs)
	_, ok := next[roomID]
	if !ok && !stored {
		var hasSnapshot bool
		s.watchMu.Lock()
		if s.watchedRooms != nil {
			hasSnapshot = true
			_, ok = s.watchedRooms[roomID]
		}
		s.watchMu.Unlock()
		if !hasSnapshot {
			hasBinding, fallbackErr := s.store.HasEnabledIMChannelBindingForRoom(ctx, roomID)
			return fallbackErr == nil && hasBinding
		}
	}
	return ok
}

type messageCreatedPayload struct {
	Message struct {
		ID          string         `json:"id"`
		MessageKind string         `json:"message_kind"`
		RawMessage  string         `json:"raw_message"`
		Card        map[string]any `json:"card"`
		Attachments []struct {
			DocumentID string `json:"document_id"`
			Filename   string `json:"filename"`
			MediaType  string `json:"media_type"`
			Available  bool   `json:"available"`
		} `json:"attachments"`
		Segments []struct {
			Type         string `json:"type"`
			Content      string `json:"content"`
			Filename     string `json:"filename"`
			MediaType    string `json:"media_type"`
			DocumentID   string `json:"document_id"`
			Presentation string `json:"presentation"`
		} `json:"segments"`
		Author struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"author"`
	} `json:"message"`
}

func projectRoomEvent(roomSeq int64, eventType string, rawPayload json.RawMessage) (OutboundEvent, bool) {
	switch eventType {
	case "message.created":
		return projectMessageCreated(roomSeq, rawPayload)
	case "card.changed":
		var payload struct {
			MessageID string `json:"message_id"`
		}
		if json.Unmarshal(rawPayload, &payload) != nil || payload.MessageID == "" {
			return OutboundEvent{}, false
		}
		return OutboundEvent{
			RoomSeq:   roomSeq,
			EventType: "card_changed",
			MessageID: payload.MessageID,
		}, true
	default:
		return OutboundEvent{}, false
	}
}

func projectMessageCreated(roomSeq int64, rawPayload json.RawMessage) (OutboundEvent, bool) {
	var payload messageCreatedPayload
	if json.Unmarshal(rawPayload, &payload) != nil || payload.Message.ID == "" {
		return OutboundEvent{}, false
	}
	seenDocs := map[string]struct{}{}
	docs := make([]OutboundDocument, 0)
	addDoc := func(docID, filename, mediaType string) {
		if docID == "" {
			return
		}
		if _, dup := seenDocs[docID]; dup {
			return
		}
		seenDocs[docID] = struct{}{}
		docs = append(docs, OutboundDocument{
			DocumentID: docID,
			Filename:   filename,
			MediaType:  mediaType,
		})
	}
	for _, att := range payload.Message.Attachments {
		if att.Available {
			addDoc(att.DocumentID, att.Filename, att.MediaType)
		}
	}
	hasHTML := false
	omittedCard := false
	bodyParts := make([]string, 0, len(payload.Message.Segments))
	for _, seg := range payload.Message.Segments {
		if seg.Type == "html_fragment" {
			hasHTML = true
		}
		if seg.Type == "file" && seg.DocumentID != "" {
			name := seg.Filename
			if name == "" {
				name = seg.Content
			}
			addDoc(seg.DocumentID, name, seg.MediaType)
			omittedCard = true
			continue
		}
		if seg.Type == "document" && seg.DocumentID != "" {
			addDoc(seg.DocumentID, seg.Content, "")
			if seg.Presentation == "card" || seg.Presentation == "canvas" {
				omittedCard = true
				continue
			}
		}
		bodyParts = append(bodyParts, seg.Content)
	}
	rawMsg := payload.Message.RawMessage
	if omittedCard {
		rawMsg = strings.TrimSpace(strings.Join(bodyParts, ""))
	}
	return OutboundEvent{
		RoomSeq:         roomSeq,
		EventType:       "message_created",
		MessageID:       payload.Message.ID,
		AuthorActorID:   payload.Message.Author.ID,
		AuthorKind:      payload.Message.Author.Kind,
		MessageKind:     payload.Message.MessageKind,
		RawMessage:      rawMsg,
		Card:            payload.Message.Card,
		Documents:       docs,
		HasHTMLFragment: hasHTML,
	}, true
}

// enrichCardChangedEvents resolves TeamHub's minimal card.changed payloads
// ({"kind","message_id","version"}) into decision_id and status for CAS card
// clearing in Node Services.
func (s *Service) enrichCardChangedEvents(ctx context.Context, roomID string, items []OutboundEvent) error {
	if s.store == nil {
		return nil
	}
	var changedMsgIDs []string
	for _, ev := range items {
		if ev.EventType == "card_changed" && ev.MessageID != "" {
			changedMsgIDs = append(changedMsgIDs, ev.MessageID)
		}
	}
	if len(changedMsgIDs) == 0 {
		return nil
	}
	decisions, err := s.store.ListDecisionsByMessages(ctx, changedMsgIDs)
	if err != nil {
		return err
	}
	if len(decisions) == 0 {
		return nil
	}
	byMsg := make(map[string]store.ListDecisionsByMessagesRow, len(decisions))
	for _, d := range decisions {
		if d.RoomID == roomID {
			byMsg[d.MessageID] = d
		}
	}
	for i := range items {
		if items[i].EventType != "card_changed" {
			continue
		}
		if d, ok := byMsg[items[i].MessageID]; ok {
			items[i].Card = map[string]any{
				"decision_id": d.ID,
				"status":      d.Status,
			}
		}
	}
	return nil
}
