// Package imchannel manages encrypted network IM channel bindings, stateless
// pairing tokens, Room-scoped inbound/outbound proxying, and wake dispatch.
package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrUnavailable reports that secret storage or Node Services supervision is not configured.
	ErrUnavailable = errors.New("im channels unavailable")
	// ErrUnsupported reports a provider name that is not implemented in this build.
	ErrUnsupported = errors.New("im channel provider unsupported")
	// ErrNotFound reports a missing binding, Room, Document, Decision, or pairing session.
	ErrNotFound = errors.New("im channel not found")
	// ErrInvalid reports malformed or out-of-range request input.
	ErrInvalid = errors.New("im channel input invalid")
	// ErrForbidden reports an unauthorized external sender or forbidden decision action.
	ErrForbidden = errors.New("im channel access forbidden")
	// ErrConflict reports a conflicting state (stale decision, reused idempotency key, or inactive peer).
	ErrConflict = errors.New("im channel conflict")
	// ErrDecisionConflict wraps ErrConflict when a decision card is no longer pending.
	ErrDecisionConflict = fmt.Errorf("%w: decision is no longer pending", ErrConflict)
	// ErrRoomDeleting wraps ErrConflict when the Channel Room is currently being deleted.
	ErrRoomDeleting = fmt.Errorf("%w: channel room is being deleted", ErrConflict)
	// ErrNodeServicesError reports an upstream error talking to the Node Services channels role.
	ErrNodeServicesError = errors.New("node services channels error")
)

const (
	pairingTTL            = 10 * time.Minute
	maxEmptyOutboundPages = 20
	wakePerRoomTimeout    = 2 * time.Second
	maxWakeConcurrency    = 8
	watchedRoomsCacheTTL  = 5 * time.Second
)

// SupportedProviders lists the network IM providers currently implemented in this build.
var SupportedProviders = []string{"wechat"}

// Store is the minimal persistence contract required by Service.
type Store interface {
	ListIMChannelBindingsForActor(ctx context.Context, arg store.ListIMChannelBindingsForActorParams) ([]store.ImChannelBinding, error)
	GetIMChannelBindingForActor(ctx context.Context, arg store.GetIMChannelBindingForActorParams) (store.ImChannelBinding, error)
	GetIMChannelBindingByID(ctx context.Context, id string) (store.ImChannelBinding, error)
	ListEnabledIMChannelBindings(ctx context.Context) ([]store.ListEnabledIMChannelBindingsRow, error)
	ListEnabledIMChannelWakeRoomIDs(ctx context.Context) ([]string, error)
	HasEnabledIMChannelBindingForRoom(ctx context.Context, roomID string) (bool, error)
	GetChannelRoomForActor(ctx context.Context, arg store.GetChannelRoomForActorParams) (store.GetChannelRoomForActorRow, error)
	GetIMChannelDecisionState(ctx context.Context, decisionID string) (store.GetIMChannelDecisionStateRow, error)
	ListDecisionsByMessages(ctx context.Context, messageIds []string) ([]store.ListDecisionsByMessagesRow, error)
	IsDocumentBoundToRoom(ctx context.Context, arg store.IsDocumentBoundToRoomParams) (bool, error)
	UpsertIMChannelBinding(ctx context.Context, arg store.UpsertIMChannelBindingParams) (store.ImChannelBinding, error)
	SetIMChannelBindingEnabled(ctx context.Context, arg store.SetIMChannelBindingEnabledParams) (store.ImChannelBinding, error)
	DeleteIMChannelBinding(ctx context.Context, arg store.DeleteIMChannelBindingParams) (int64, error)
	UpdateIMChannelRuntimeState(ctx context.Context, arg store.UpdateIMChannelRuntimeStateParams) (int64, error)
	ClearIMChannelPendingCardByDecision(ctx context.Context, arg store.ClearIMChannelPendingCardByDecisionParams) error
	MergeIMChannelAdapterState(ctx context.Context, arg store.MergeIMChannelAdapterStateParams) error
	GetAnotherMeChat(ctx context.Context, arg store.GetAnotherMeChatParams) (store.GetAnotherMeChatRow, error)
}

// Collaboration is the TeamHub Room/Message service surface used by Service.
type Collaboration interface {
	OpenAnotherMeChannel(ctx context.Context, accountID, tenantID string, channel httpapi.RoomChannel) (collaboration.DirectRoom, error)
	CreateMessage(ctx context.Context, accountID, roomID string, request httpapi.MessageCreateRequest, content collaboration.MessageContent, key string) (idempotency.Result, error)
	ListMessages(ctx context.Context, accountID, roomID string, page collaboration.Page, stages collaboration.MessageReadStages) (httpapi.MessagePage, error)
	ListRoomEvents(ctx context.Context, accountID, roomID string, after int64, limit int32) (collaboration.RoomEventPage, error)
}

// Decisions is the TeamHub Decision Card service surface used to submit IM answers.
type Decisions interface {
	DecideDecision(ctx context.Context, accountID, decisionID string, command typedcard.DecisionAnswerCommand) (typedcard.CreateResult, error)
}

// NodePairingResult mirrors a pairing response returned by Node Services.
type NodePairingResult struct {
	PairingID   string
	Provider    string
	Status      string
	QRCodeURL   string
	ErrorCode   string
	Credentials map[string]any
	Config      map[string]any
}

// NodeClient talks to the Node Services channels role over the internal HTTP API.
type NodeClient interface {
	Reconcile(ctx context.Context) (int, error)
	WakeRoom(ctx context.Context, roomID string) error
	StartPairing(ctx context.Context, provider string) (NodePairingResult, error)
	PollPairing(ctx context.Context, pairingID string) (NodePairingResult, error)
	SubmitPairingVerifyCode(ctx context.Context, pairingID, verifyCode string) (NodePairingResult, error)
}

// Binding is the public safe view of one IM channel binding (never exposes credentials).
type Binding struct {
	ID               string
	Provider         string
	Enabled          bool
	DisplayLabel     string
	RemoteUserID     string
	RuntimeStatus    string
	RuntimeErrorCode string
	CooldownUntil    *time.Time
	LastInboundAt    *time.Time
	LastOutboundAt   *time.Time
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// ListResult is returned to the Web Settings UI.
type ListResult struct {
	Available          bool
	SupportedProviders []string
	Bindings           []Binding
}

// PairingSession is the public view of an interactive pairing flow.
type PairingSession struct {
	PairingID string
	Provider  string
	Status    string
	QRCodeURL string
	ErrorCode string
	Binding   *Binding
}

// InternalBinding carries decrypted credentials and live cursors for Node Services.
type InternalBinding struct {
	ID               string
	TenantID         string
	AccountID        string
	HumanActorID     string
	Provider         string
	Enabled          bool
	Credentials      map[string]any
	Config           map[string]any
	AdapterState     map[string]any
	AnotherMeActorID string
	AnotherMeRoomID  string
	OutboundRoomID   string
	OutboundRoomSeq  int64
	PendingCard      map[string]any
	RuntimeStatus    string
	RuntimeErrorCode string
	CooldownUntil    *time.Time
}

// StatusUpdate describes one runtime status/cursor update from Node Services.
type StatusUpdate struct {
	RuntimeStatus              *string
	RuntimeErrorCode           *string
	ClearErrorCode             bool
	CooldownUntil              *time.Time
	ClearCooldown              bool
	AdapterStatePatch          map[string]any
	OutboundRoomID             *string
	OutboundRoomSeq            *int64
	PendingCard                map[string]any
	ClearPendingCard           bool
	ClearPendingCardDecisionID *string
	TouchInbound               bool
	TouchOutbound              bool
}

// InboundInput carries one inbound IM message from Node Services.
type InboundInput struct {
	ExternalID          string
	SenderExternalID    string
	Text                string
	AttachmentUploadIDs []string
	ContextMessageIDs   []string
	AdapterStatePatch   map[string]any
}

// InboundResult reports how an inbound IM message was handled.
type InboundResult struct {
	Accepted  bool
	Kind      string
	RoomID    string
	MessageID string
}

// RecentMessage is a minimal chronological message projection for quote matching.
type RecentMessage struct {
	ID                  string
	RawMessage          string
	AttachmentFilenames []string
}

// OutboundDocument identifies one document attached to an outbound Room event.
type OutboundDocument struct {
	DocumentID string
	Filename   string
	MediaType  string
}

// OutboundEvent is a projected Room event ready for external IM delivery.
type OutboundEvent struct {
	RoomSeq         int64
	EventType       string
	MessageID       string
	AuthorActorID   string
	AuthorKind      string
	MessageKind     string
	RawMessage      string
	Card            map[string]any
	Documents       []OutboundDocument
	HasHTMLFragment bool
}

// OutboundPage is one page of projected Room events for a bound Human's Channel Room.
type OutboundPage struct {
	RoomID           string
	AnotherMeActorID string
	HumanActorID     string
	LatestRoomSeq    int64
	HasMore          bool
	Items            []OutboundEvent
}

// Service coordinates IM channel bindings, stateless pairing tokens, Room-scoped
// inbound/outbound proxying, and wake dispatch.
type Service struct {
	store     Store
	collab    Collaboration
	decisions Decisions
	box       *secretbox.Box
	node      NodeClient
	logger    *slog.Logger
	now       func() time.Time

	watchMu             sync.Mutex
	watchGen            uint64
	watchedRooms        map[string]struct{}
	watchedRoomsExpires time.Time
}

// New builds an IM channel service. A nil box or node client keeps channels unavailable.
func New(s Store, collab Collaboration, decisions Decisions, box *secretbox.Box, node NodeClient, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		store:     s,
		collab:    collab,
		decisions: decisions,
		box:       box,
		node:      node,
		logger:    logger,
		now:       time.Now,
	}
}

// Available reports whether secret encryption and Node Services channel supervision are configured.
func (s *Service) Available() bool {
	return s.box != nil && s.node != nil
}

// IsSupportedProvider reports whether provider is implemented in this build.
func IsSupportedProvider(provider string) bool {
	for _, p := range SupportedProviders {
		if p == provider {
			return true
		}
	}
	return false
}

// ListForActor returns supported providers and the Human Actor's current bindings.
func (s *Service) ListForActor(ctx context.Context, tenantID, humanActorID string) (ListResult, error) {
	rows, err := s.store.ListIMChannelBindingsForActor(ctx, store.ListIMChannelBindingsForActorParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
	})
	if err != nil {
		return ListResult{}, err
	}
	bindings := make([]Binding, 0, len(rows))
	for _, row := range rows {
		bindings = append(bindings, bindingFromRow(row))
	}
	return ListResult{
		Available:          s.Available(),
		SupportedProviders: append([]string(nil), SupportedProviders...),
		Bindings:           bindings,
	}, nil
}

// SetEnabled enables or disables an existing binding and resets the outbound watermark on re-enable.
func (s *Service) SetEnabled(ctx context.Context, tenantID, accountID, humanActorID, provider string, enabled bool) (Binding, error) {
	if !IsSupportedProvider(provider) {
		return Binding{}, ErrUnsupported
	}
	existing, err := s.store.GetIMChannelBindingForActor(ctx, store.GetIMChannelBindingForActorParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		Provider:     provider,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, ErrNotFound
	}
	if err != nil {
		return Binding{}, err
	}
	if existing.Enabled == enabled {
		return bindingFromRow(existing), nil
	}
	var roomID string
	var latestSeq int64
	var newID string
	if enabled {
		newID = idgen.New("imc")
		roomID, latestSeq, err = s.resolveOutboundWatermark(ctx, tenantID, accountID, provider)
		if err != nil {
			return Binding{}, err
		}
	}
	row, err := s.store.SetIMChannelBindingEnabled(ctx, store.SetIMChannelBindingEnabledParams{
		NewID:           nullableText(newID),
		Enabled:         enabled,
		OutboundRoomID:  nullableText(roomID),
		OutboundRoomSeq: latestSeq,
		TenantID:        tenantID,
		HumanActorID:    humanActorID,
		Provider:        provider,
		ExpectedID:      existing.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// A concurrent toggle or re-pair won; report the current row instead.
		current, getErr := s.store.GetIMChannelBindingForActor(ctx, store.GetIMChannelBindingForActorParams{
			TenantID:     tenantID,
			HumanActorID: humanActorID,
			Provider:     provider,
		})
		if errors.Is(getErr, pgx.ErrNoRows) {
			return Binding{}, ErrNotFound
		}
		if getErr != nil {
			return Binding{}, getErr
		}
		return bindingFromRow(current), nil
	}
	if err != nil {
		return Binding{}, err
	}
	if enabled && roomID != "" {
		s.watchRoom(roomID)
	} else {
		s.invalidateWatchedRooms()
	}
	s.reconcileBestEffort(ctx)
	return bindingFromRow(row), nil
}

// Disconnect deletes an IM channel binding and reconciles Node Services.
func (s *Service) Disconnect(ctx context.Context, tenantID, humanActorID, provider string) error {
	if !IsSupportedProvider(provider) {
		return ErrUnsupported
	}
	affected, err := s.store.DeleteIMChannelBinding(ctx, store.DeleteIMChannelBindingParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		Provider:     provider,
	})
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	s.invalidateWatchedRooms()
	s.reconcileBestEffort(ctx)
	return nil
}

// ListEnabledInternal decrypts all enabled bindings for Node Services channel supervision.
func (s *Service) ListEnabledInternal(ctx context.Context) ([]InternalBinding, error) {
	if s.box == nil {
		return []InternalBinding{}, nil
	}
	rows, err := s.store.ListEnabledIMChannelBindings(ctx)
	if err != nil {
		return nil, err
	}
	items := make([]InternalBinding, 0, len(rows))
	for _, row := range rows {
		plaintext, err := s.box.Open(row.SealedCredentials)
		if err != nil {
			s.logger.Warn("imchannel.credentials_unreadable", "binding_id", row.ID, "provider", row.Provider)
			continue
		}
		var creds map[string]any
		if err := json.Unmarshal(plaintext, &creds); err != nil {
			s.logger.Warn("imchannel.credentials_malformed", "binding_id", row.ID, "provider", row.Provider)
			continue
		}
		items = append(items, InternalBinding{
			ID:               row.ID,
			TenantID:         row.TenantID,
			AccountID:        row.AccountID,
			HumanActorID:     row.HumanActorID,
			Provider:         row.Provider,
			Enabled:          row.Enabled,
			Credentials:      creds,
			Config:           decodeObjectJSON(row.ConfigJson),
			AdapterState:     decodeObjectJSON(row.AdapterStateJson),
			AnotherMeActorID: row.AnotherMeActorID.String,
			AnotherMeRoomID:  row.AnotherMeRoomID.String,
			OutboundRoomID:   row.OutboundRoomID.String,
			OutboundRoomSeq:  row.OutboundRoomSeq,
			PendingCard:      decodeOptionalObjectJSON(row.PendingCardJson),
			RuntimeStatus:    row.RuntimeStatus,
			RuntimeErrorCode: row.RuntimeErrorCode.String,
			CooldownUntil:    nullableTime(row.CooldownUntil),
		})
	}
	return items, nil
}

// ReportStatus updates runtime observability, adapter state, pending card, and outbound progress for one binding.
func (s *Service) ReportStatus(ctx context.Context, bindingID string, update StatusUpdate) error {
	var patchBytes []byte
	if sanitized := sanitizeAdapterStatePatch(update.AdapterStatePatch, false); len(sanitized) > 0 {
		encoded, err := json.Marshal(sanitized)
		if err != nil {
			return ErrInvalid
		}
		patchBytes = encoded
	}
	var pendingCardBytes []byte
	if len(update.PendingCard) > 0 {
		encoded, err := json.Marshal(update.PendingCard)
		if err != nil {
			return ErrInvalid
		}
		pendingCardBytes = encoded
	}
	params := store.UpdateIMChannelRuntimeStateParams{
		ID:                bindingID,
		ClearCooldown:     update.ClearCooldown,
		ClearPendingCard:  update.ClearPendingCard,
		TouchInbound:      update.TouchInbound,
		TouchOutbound:     update.TouchOutbound,
		AdapterStatePatch: patchBytes,
		PendingCardJson:   pendingCardBytes,
	}
	if update.ClearPendingCardDecisionID != nil && strings.TrimSpace(*update.ClearPendingCardDecisionID) != "" {
		params.ClearPendingCardDecisionID = pgtype.Text{String: strings.TrimSpace(*update.ClearPendingCardDecisionID), Valid: true}
	}
	if update.RuntimeStatus != nil {
		if !isValidRuntimeStatus(*update.RuntimeStatus) {
			return ErrInvalid
		}
		params.RuntimeStatus = pgtype.Text{String: *update.RuntimeStatus, Valid: true}
	}
	if update.ClearErrorCode {
		params.SetRuntimeErrorCode = true
	} else if update.RuntimeErrorCode != nil {
		params.SetRuntimeErrorCode = true
		params.RuntimeErrorCode = pgtype.Text{String: *update.RuntimeErrorCode, Valid: true}
	}
	if update.CooldownUntil != nil {
		params.CooldownUntil = pgtype.Timestamptz{Time: update.CooldownUntil.UTC(), Valid: true}
	}
	if update.OutboundRoomID != nil {
		trimmed := strings.TrimSpace(*update.OutboundRoomID)
		if trimmed == "" {
			return ErrInvalid
		}
		params.OutboundRoomID = pgtype.Text{String: trimmed, Valid: true}
	}
	if update.OutboundRoomSeq != nil {
		if *update.OutboundRoomSeq < 0 {
			return ErrInvalid
		}
		params.OutboundRoomSeq = pgtype.Int8{Int64: *update.OutboundRoomSeq, Valid: true}
	}
	affected, err := s.store.UpdateIMChannelRuntimeState(ctx, params)
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	if params.OutboundRoomID.Valid {
		s.watchRoom(params.OutboundRoomID.String)
	}
	return nil
}

func isValidRuntimeStatus(status string) bool {
	switch status {
	case "starting", "connected", "cooldown", "conflict", "auth_expired", "disconnected", "error":
		return true
	default:
		return false
	}
}

func (s *Service) loadEnabledBinding(ctx context.Context, bindingID string) (store.ImChannelBinding, error) {
	binding, err := s.store.GetIMChannelBindingByID(ctx, bindingID)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.ImChannelBinding{}, ErrNotFound
	}
	if err != nil {
		return store.ImChannelBinding{}, err
	}
	if !binding.Enabled {
		return store.ImChannelBinding{}, ErrNotFound
	}
	return binding, nil
}

// resolveChannelRoom looks up the isolated Channel Room via a read-only query
// first, only opening/creating it when createIfMissing is true.
func (s *Service) resolveChannelRoom(ctx context.Context, binding store.ImChannelBinding, createIfMissing bool) (string, string, error) {
	row, err := s.store.GetChannelRoomForActor(ctx, store.GetChannelRoomForActorParams{
		TenantID:     binding.TenantID,
		HumanActorID: binding.HumanActorID,
		ChannelKind:  binding.Provider,
	})
	if err == nil && row.RoomID != "" && row.AgentActorID.Valid && row.AgentActorID.String != "" {
		s.watchRoom(row.RoomID)
		return row.RoomID, row.AgentActorID.String, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", "", err
	}
	if !createIfMissing {
		return "", "", ErrNotFound
	}
	opened, err := s.collab.OpenAnotherMeChannel(ctx, binding.AccountID, binding.TenantID, httpapi.RoomChannel(binding.Provider))
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", ErrNotFound
	}
	if errors.Is(err, roomcreation.ErrChannelRoomDeleting) {
		return "", "", ErrRoomDeleting
	}
	if err != nil {
		return "", "", err
	}
	chat, err := s.store.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID:     binding.TenantID,
		HumanActorID: binding.HumanActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || chat.AgentActorID == "" {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", err
	}
	s.watchRoom(opened.Room.Id)
	return opened.Room.Id, chat.AgentActorID, nil
}

func (s *Service) resolveOutboundWatermark(ctx context.Context, tenantID, accountID, provider string) (string, int64, error) {
	opened, err := s.collab.OpenAnotherMeChannel(ctx, accountID, tenantID, httpapi.RoomChannel(provider))
	if errors.Is(err, pgx.ErrNoRows) {
		// Another Me has not been set up yet; the binding is allowed to save
		// without a Room and will pick up the Room once Another Me exists.
		return "", 0, nil
	}
	if errors.Is(err, roomcreation.ErrChannelRoomDeleting) {
		return "", 0, ErrRoomDeleting
	}
	if err != nil {
		return "", 0, err
	}
	if opened.Room.Id == "" {
		return "", 0, nil
	}
	page, err := s.collab.ListRoomEvents(ctx, accountID, opened.Room.Id, 0, 1)
	if err != nil {
		return "", 0, err
	}
	return opened.Room.Id, page.LatestRoomSeq, nil
}

func sanitizeAdapterStatePatch(patch map[string]any, dropRemoteUserID bool) map[string]any {
	if len(patch) == 0 {
		return nil
	}
	raw, hasRemote := patch["remote_user_id"]
	if !hasRemote {
		return patch
	}
	str, ok := raw.(string)
	trimmed := strings.TrimSpace(str)
	if !dropRemoteUserID && ok && trimmed != "" && trimmed == str {
		return patch
	}
	cloned := make(map[string]any, len(patch))
	for k, v := range patch {
		if k == "remote_user_id" {
			if !dropRemoteUserID && ok && trimmed != "" {
				cloned[k] = trimmed
			}
			continue
		}
		cloned[k] = v
	}
	return cloned
}

func (s *Service) reconcileBestEffort(ctx context.Context) {
	if s.node == nil {
		return
	}
	reconcileCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	go func() {
		defer cancel()
		if _, err := s.node.Reconcile(reconcileCtx); err != nil {
			s.logger.Warn("imchannel.reconcile_failed", "error", err)
		}
	}()
}

func bindingFromRow(row store.ImChannelBinding) Binding {
	cfg := decodeObjectJSON(row.ConfigJson)
	label, _ := cfg["display_label"].(string)
	remoteUser, _ := cfg["remote_user_id"].(string)
	if remoteUser == "" {
		state := decodeObjectJSON(row.AdapterStateJson)
		remoteUser, _ = state["remote_user_id"].(string)
	}
	return Binding{
		ID:               row.ID,
		Provider:         row.Provider,
		Enabled:          row.Enabled,
		DisplayLabel:     label,
		RemoteUserID:     remoteUser,
		RuntimeStatus:    row.RuntimeStatus,
		RuntimeErrorCode: row.RuntimeErrorCode.String,
		CooldownUntil:    nullableTime(row.CooldownUntil),
		LastInboundAt:    nullableTime(row.LastInboundAt),
		LastOutboundAt:   nullableTime(row.LastOutboundAt),
		CreatedAt:        row.CreatedAt.Time,
		UpdatedAt:        row.UpdatedAt.Time,
	}
}

func decodeObjectJSON(raw []byte) map[string]any {
	out := map[string]any{}
	if len(raw) == 0 {
		return out
	}
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return map[string]any{}
	}
	return out
}

func decodeOptionalObjectJSON(raw []byte) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var out map[string]any
	if json.Unmarshal(raw, &out) != nil || len(out) == 0 {
		return nil
	}
	return out
}

func nullableText(value string) pgtype.Text {
	if value == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: value, Valid: true}
}

func nullableTime(ts pgtype.Timestamptz) *time.Time {
	if !ts.Valid {
		return nil
	}
	t := ts.Time.UTC()
	return &t
}
