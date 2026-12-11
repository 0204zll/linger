package imchannel

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	keyUnsafeRe    = regexp.MustCompile(`[^A-Za-z0-9._:-]+`)
	keySafeExactRe = regexp.MustCompile(`^[A-Za-z0-9._:-]+$`)
)

// ResolveBindingAccess validates an enabled binding and returns its owner account
// ID and isolated Channel Room ID, creating the Channel Room on first upload.
func (s *Service) ResolveBindingAccess(ctx context.Context, bindingID string) (string, string, error) {
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return "", "", err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, true)
	if err != nil {
		return "", "", err
	}
	return binding.AccountID, roomID, nil
}

// ResolveDocumentAccess validates that bindingID is enabled AND that documentID is
// actively bound to the binding's isolated Channel Room before serving bytes.
func (s *Service) ResolveDocumentAccess(ctx context.Context, bindingID, documentID string) (string, string, error) {
	if strings.TrimSpace(documentID) == "" {
		return "", "", ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return "", "", err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return "", "", err
	}
	bound, err := s.store.IsDocumentBoundToRoom(ctx, store.IsDocumentBoundToRoomParams{
		DocumentID: documentID,
		RoomID:     roomID,
	})
	if err != nil {
		return "", "", err
	}
	if !bound {
		return "", "", ErrNotFound
	}
	return binding.AccountID, roomID, nil
}

// IngestInbound validates the bound sender and posts an inbound IM message into
// the Human's isolated Channel Room.
func (s *Service) IngestInbound(ctx context.Context, bindingID string, input InboundInput) (InboundResult, error) {
	text := strings.TrimSpace(input.Text)
	sender := strings.TrimSpace(input.SenderExternalID)
	if (text == "" && len(input.AttachmentUploadIDs) == 0) || strings.TrimSpace(input.ExternalID) == "" || sender == "" {
		return InboundResult{}, ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return InboundResult{}, err
	}
	expected := expectedRemoteUserID(binding)
	if expected != "" && sender != expected {
		return InboundResult{}, ErrForbidden
	}
	if expected == "" {
		if rawRemote, hasRemote := input.AdapterStatePatch["remote_user_id"]; hasRemote && rawRemote != nil {
			strRemote, ok := rawRemote.(string)
			if !ok {
				return InboundResult{}, ErrInvalid
			}
			if trimmedRemote := strings.TrimSpace(strRemote); trimmedRemote != "" && trimmedRemote != sender {
				return InboundResult{}, ErrForbidden
			}
		}
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, true)
	if errors.Is(err, ErrNotFound) {
		return InboundResult{Accepted: false, Kind: "no_another_me"}, nil
	}
	if err != nil {
		return InboundResult{}, err
	}

	segments := []httpapi.MessageSegment{}
	if text != "" {
		var textSeg httpapi.MessageSegment
		if err := textSeg.FromTextSegment(httpapi.TextSegment{Type: "text", Content: text}); err != nil {
			return InboundResult{}, ErrInvalid
		}
		segments = append(segments, textSeg)
	}
	req := httpapi.MessageCreateRequest{
		RawMessage: text,
		Segments:   segments,
	}
	if len(input.AttachmentUploadIDs) > 0 {
		ids := append([]string(nil), input.AttachmentUploadIDs...)
		req.AttachmentUploadIds = &ids
	}
	if contextIDs := dedupeTrimmed(input.ContextMessageIDs); len(contextIDs) > 0 {
		req.ContextMessageIds = &contextIDs
	}
	content, err := collaboration.NormalizeMessageCreateRequest(req)
	if err != nil && req.ContextMessageIds != nil {
		req.ContextMessageIds = nil
		content, err = collaboration.NormalizeMessageCreateRequest(req)
	}
	if err != nil {
		return InboundResult{}, ErrInvalid
	}
	key := buildInboundIdempotencyKey(binding.Provider, input.ExternalID)
	created, err := s.collab.CreateMessage(ctx, binding.AccountID, roomID, req, content, key)
	if errors.Is(err, collaboration.ErrInvalidMessageContext) && req.ContextMessageIds != nil {
		req.ContextMessageIds = nil
		if fallbackContent, normErr := collaboration.NormalizeMessageCreateRequest(req); normErr == nil {
			created, err = s.collab.CreateMessage(ctx, binding.AccountID, roomID, req, fallbackContent, key)
		}
	}
	if err != nil {
		return InboundResult{}, s.mapCreateMessageError(binding.ID, key, err)
	}
	var patchBytes []byte
	sanitized := sanitizeAdapterStatePatch(input.AdapterStatePatch, expected != "")
	if expected == "" {
		merged := make(map[string]any, len(sanitized)+1)
		for k, v := range sanitized {
			merged[k] = v
		}
		merged["remote_user_id"] = sender
		sanitized = merged
	}
	if len(sanitized) > 0 {
		encoded, marshalErr := json.Marshal(sanitized)
		if marshalErr != nil {
			return InboundResult{}, marshalErr
		}
		patchBytes = encoded
	}
	if err := s.store.MergeIMChannelAdapterState(ctx, store.MergeIMChannelAdapterStateParams{
		ID:                binding.ID,
		AdapterStatePatch: patchBytes,
	}); err != nil {
		return InboundResult{}, err
	}
	return InboundResult{
		Accepted:  true,
		Kind:      "message",
		RoomID:    roomID,
		MessageID: extractCreatedMessageID(created.Body),
	}, nil
}

func (s *Service) mapCreateMessageError(bindingID, key string, err error) error {
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return ErrNotFound
	case errors.Is(err, idempotency.ErrConflict):
		s.logger.Warn("imchannel.inbound_idempotency_conflict", "binding_id", bindingID, "idempotency_key", key)
		return ErrConflict
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive),
		errors.Is(err, collaboration.ErrAttachmentUploadUnavailable):
		return ErrConflict
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		return ErrForbidden
	case errors.Is(err, collaboration.ErrInvalidMention),
		errors.Is(err, collaboration.ErrInvalidMessageSkill),
		errors.Is(err, collaboration.ErrInvalidMessageContext),
		errors.Is(err, collaboration.ErrInvalidDocumentReference),
		errors.Is(err, collaboration.ErrInvalidMessageAttachment):
		return ErrInvalid
	default:
		return err
	}
}

// CheckDecisionOpen reports whether decisionID belongs to bindingID's Channel Room and is still open.
func (s *Service) CheckDecisionOpen(ctx context.Context, bindingID, decisionID string) (bool, error) {
	if strings.TrimSpace(decisionID) == "" {
		return false, ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return false, err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return false, err
	}
	state, err := s.store.GetIMChannelDecisionState(ctx, decisionID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && state.RoomID != roomID) {
		return false, ErrNotFound
	}
	if err != nil {
		return false, err
	}
	return state.Open, nil
}

// DecideCard validates that decisionID belongs to bindingID's Channel Room, submits the
// answer/approval through TeamHub's decision engine, and clears the matching pending card.
func (s *Service) DecideCard(ctx context.Context, bindingID, decisionID string, cmd typedcard.DecisionAnswerCommand) error {
	if s.decisions == nil {
		return ErrUnavailable
	}
	if strings.TrimSpace(decisionID) == "" {
		return ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return err
	}
	state, err := s.store.GetIMChannelDecisionState(ctx, decisionID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && state.RoomID != roomID) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	_, err = s.decisions.DecideDecision(ctx, binding.AccountID, decisionID, cmd)
	switch {
	case err == nil:
		_ = s.store.ClearIMChannelPendingCardByDecision(ctx, store.ClearIMChannelPendingCardByDecisionParams{
			ID:         binding.ID,
			DecisionID: decisionID,
		})
		return nil
	case errors.Is(err, typedcard.ErrConflict):
		_ = s.store.ClearIMChannelPendingCardByDecision(ctx, store.ClearIMChannelPendingCardByDecisionParams{
			ID:         binding.ID,
			DecisionID: decisionID,
		})
		return ErrDecisionConflict
	case errors.Is(err, typedcard.ErrNotFound):
		_ = s.store.ClearIMChannelPendingCardByDecision(ctx, store.ClearIMChannelPendingCardByDecisionParams{
			ID:         binding.ID,
			DecisionID: decisionID,
		})
		return ErrNotFound
	case errors.Is(err, typedcard.ErrForbidden):
		return ErrForbidden
	case errors.Is(err, typedcard.ErrInvalid):
		return ErrInvalid
	default:
		return err
	}
}

// ListRecentMessages reads recent messages in bindingID's Channel Room so Node Services
// can resolve quoted replies using the shared channel-bridge matcher.
func (s *Service) ListRecentMessages(ctx context.Context, bindingID string, limit int) ([]RecentMessage, error) {
	if limit <= 0 || limit > 50 {
		limit = 50
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return nil, err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return nil, err
	}
	page, err := s.collab.ListMessages(ctx, binding.AccountID, roomID, collaboration.Page{Limit: int32(limit)}, nil)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	items := make([]RecentMessage, 0, len(page.Items))
	for _, msg := range page.Items {
		atts := make([]string, 0, len(msg.Attachments))
		for _, att := range msg.Attachments {
			if name := strings.TrimSpace(att.Filename); name != "" {
				atts = append(atts, name)
			}
		}
		items = append(items, RecentMessage{
			ID:                  msg.Id,
			RawMessage:          msg.RawMessage,
			AttachmentFilenames: atts,
		})
	}
	return items, nil
}

func expectedRemoteUserID(binding store.ImChannelBinding) string {
	cfg := decodeObjectJSON(binding.ConfigJson)
	if v, ok := cfg["remote_user_id"].(string); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	state := decodeObjectJSON(binding.AdapterStateJson)
	if v, ok := state["remote_user_id"].(string); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return ""
}

func dedupeTrimmed(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, raw := range values {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func extractCreatedMessageID(body []byte) string {
	if len(body) == 0 {
		return ""
	}
	var payload struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return ""
	}
	return strings.TrimSpace(payload.ID)
}

func buildInboundIdempotencyKey(provider, externalID string) string {
	safeProvider := strings.TrimLeft(keyUnsafeRe.ReplaceAllString(provider, "-"), "-._:")
	if len(safeProvider) > 32 {
		safeProvider = safeProvider[:32]
	}
	if safeProvider == "" {
		safeProvider = "im"
	}
	providerExact := len(provider) > 0 && len(provider) <= 32 && keySafeExactRe.MatchString(provider) && provider == safeProvider
	if providerExact && externalID != "" && keySafeExactRe.MatchString(externalID) && !strings.HasPrefix(externalID, "h:") {
		plain := "im:" + safeProvider + ":" + externalID
		if len(plain) >= 8 && len(plain) <= 128 {
			return plain
		}
	}
	sum := sha256.Sum256([]byte(provider + "\x00" + externalID))
	digest := hex.EncodeToString(sum[:16])
	return "im:" + safeProvider + ":h:" + digest
}
