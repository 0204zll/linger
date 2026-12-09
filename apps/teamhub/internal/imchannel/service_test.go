package imchannel

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeStore struct {
	bindings          map[string]store.ImChannelBinding
	anotherMeRoom     string
	anotherMeActor    string
	channelRooms      map[string]store.GetChannelRoomForActorRow
	decisions         map[string]store.GetIMChannelDecisionStateRow
	decisionsByMsg    map[string]store.ListDecisionsByMessagesRow
	decisionsByMsgErr error
	roomDocuments     map[string]bool
	wakeRooms         []string
	wakeRoomListCalls int
	hasBindingCalls   int
	mergeStateCalls   int
	mergeStateErr     error
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		bindings:       map[string]store.ImChannelBinding{},
		anotherMeRoom:  "room_channel_wechat",
		anotherMeActor: "act_am",
		channelRooms: map[string]store.GetChannelRoomForActorRow{
			"ten_1:act_1:wechat": {
				RoomID:       "room_channel_wechat",
				AgentActorID: pgtype.Text{String: "act_am", Valid: true},
			},
		},
		decisions:      map[string]store.GetIMChannelDecisionStateRow{},
		decisionsByMsg: map[string]store.ListDecisionsByMessagesRow{},
		roomDocuments:  map[string]bool{},
	}
}

func (f *fakeStore) ListIMChannelBindingsForActor(_ context.Context, arg store.ListIMChannelBindingsForActorParams) ([]store.ImChannelBinding, error) {
	var out []store.ImChannelBinding
	for _, b := range f.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID {
			out = append(out, b)
		}
	}
	return out, nil
}

func (f *fakeStore) GetIMChannelBindingForActor(_ context.Context, arg store.GetIMChannelBindingForActorParams) (store.ImChannelBinding, error) {
	for _, b := range f.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID && b.Provider == arg.Provider {
			return b, nil
		}
	}
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (f *fakeStore) GetIMChannelBindingByID(_ context.Context, id string) (store.ImChannelBinding, error) {
	b, ok := f.bindings[id]
	if !ok {
		return store.ImChannelBinding{}, pgx.ErrNoRows
	}
	return b, nil
}

func (f *fakeStore) ListEnabledIMChannelBindings(_ context.Context) ([]store.ListEnabledIMChannelBindingsRow, error) {
	var out []store.ListEnabledIMChannelBindingsRow
	for _, b := range f.bindings {
		if !b.Enabled {
			continue
		}
		out = append(out, store.ListEnabledIMChannelBindingsRow{
			ID:                b.ID,
			TenantID:          b.TenantID,
			AccountID:         b.AccountID,
			HumanActorID:      b.HumanActorID,
			Provider:          b.Provider,
			Enabled:           b.Enabled,
			SealedCredentials: b.SealedCredentials,
			ConfigJson:        b.ConfigJson,
			AdapterStateJson:  b.AdapterStateJson,
			OutboundRoomID:    b.OutboundRoomID,
			OutboundRoomSeq:   b.OutboundRoomSeq,
			PendingCardJson:   b.PendingCardJson,
			RuntimeStatus:     b.RuntimeStatus,
			RuntimeErrorCode:  b.RuntimeErrorCode,
			CooldownUntil:     b.CooldownUntil,
			AnotherMeActorID:  pgtype.Text{String: f.anotherMeActor, Valid: f.anotherMeActor != ""},
			AnotherMeRoomID:   pgtype.Text{String: f.anotherMeRoom, Valid: f.anotherMeRoom != ""},
		})
	}
	return out, nil
}

func (f *fakeStore) ListEnabledIMChannelWakeRoomIDs(_ context.Context) ([]string, error) {
	f.wakeRoomListCalls++
	if len(f.wakeRooms) > 0 {
		return append([]string(nil), f.wakeRooms...), nil
	}
	seen := map[string]struct{}{}
	var out []string
	for _, b := range f.bindings {
		if !b.Enabled {
			continue
		}
		id := f.anotherMeRoom
		if id == "" {
			id = b.OutboundRoomID.String
		}
		if id != "" {
			if _, dup := seen[id]; !dup {
				seen[id] = struct{}{}
				out = append(out, id)
			}
		}
	}
	return out, nil
}

func (f *fakeStore) HasEnabledIMChannelBindingForRoom(_ context.Context, roomID string) (bool, error) {
	f.hasBindingCalls++
	for _, b := range f.bindings {
		if b.Enabled && (b.OutboundRoomID.String == roomID || f.anotherMeRoom == roomID) {
			return true, nil
		}
	}
	return false, nil
}

func (f *fakeStore) GetChannelRoomForActor(_ context.Context, arg store.GetChannelRoomForActorParams) (store.GetChannelRoomForActorRow, error) {
	key := arg.TenantID + ":" + arg.HumanActorID + ":" + arg.ChannelKind
	row, ok := f.channelRooms[key]
	if !ok {
		return store.GetChannelRoomForActorRow{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeStore) GetIMChannelDecisionState(_ context.Context, decisionID string) (store.GetIMChannelDecisionStateRow, error) {
	row, ok := f.decisions[decisionID]
	if !ok {
		return store.GetIMChannelDecisionStateRow{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeStore) IsDocumentBoundToRoom(_ context.Context, arg store.IsDocumentBoundToRoomParams) (bool, error) {
	return f.roomDocuments[arg.RoomID+":"+arg.DocumentID], nil
}

func (f *fakeStore) UpsertIMChannelBinding(_ context.Context, arg store.UpsertIMChannelBindingParams) (store.ImChannelBinding, error) {
	now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	for id, b := range f.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID && b.Provider == arg.Provider {
			delete(f.bindings, id)
			b.ID = arg.ID
			b.AccountID = arg.AccountID
			b.Enabled = true
			b.SealedCredentials = arg.SealedCredentials
			b.ConfigJson = arg.ConfigJson
			b.AdapterStateJson = []byte("{}")
			b.OutboundRoomID = arg.OutboundRoomID
			b.OutboundRoomSeq = arg.OutboundRoomSeq
			b.PendingCardJson = nil
			b.RuntimeStatus = "starting"
			b.RuntimeErrorCode = pgtype.Text{}
			b.CooldownUntil = pgtype.Timestamptz{}
			b.LastInboundAt = pgtype.Timestamptz{}
			b.LastOutboundAt = pgtype.Timestamptz{}
			b.UpdatedAt = now
			f.bindings[b.ID] = b
			return b, nil
		}
	}
	b := store.ImChannelBinding{
		ID:                arg.ID,
		TenantID:          arg.TenantID,
		AccountID:         arg.AccountID,
		HumanActorID:      arg.HumanActorID,
		Provider:          arg.Provider,
		Enabled:           true,
		SealedCredentials: arg.SealedCredentials,
		ConfigJson:        arg.ConfigJson,
		AdapterStateJson:  []byte("{}"),
		OutboundRoomID:    arg.OutboundRoomID,
		OutboundRoomSeq:   arg.OutboundRoomSeq,
		RuntimeStatus:     "starting",
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	f.bindings[b.ID] = b
	return b, nil
}

func (f *fakeStore) SetIMChannelBindingEnabled(_ context.Context, arg store.SetIMChannelBindingEnabledParams) (store.ImChannelBinding, error) {
	for id, b := range f.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID && b.Provider == arg.Provider {
			if b.ID != arg.ExpectedID || b.Enabled == arg.Enabled {
				return store.ImChannelBinding{}, pgx.ErrNoRows
			}
			delete(f.bindings, id)
			if !b.Enabled && arg.Enabled && arg.NewID.Valid && strings.TrimSpace(arg.NewID.String) != "" {
				b.ID = arg.NewID.String
			}
			b.Enabled = arg.Enabled
			b.OutboundRoomID = arg.OutboundRoomID
			b.OutboundRoomSeq = arg.OutboundRoomSeq
			b.PendingCardJson = nil
			if arg.Enabled {
				b.RuntimeStatus = "starting"
			} else {
				b.RuntimeStatus = "disconnected"
			}
			f.bindings[b.ID] = b
			return b, nil
		}
	}
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (f *fakeStore) DeleteIMChannelBinding(_ context.Context, arg store.DeleteIMChannelBindingParams) (int64, error) {
	for id, b := range f.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID && b.Provider == arg.Provider {
			delete(f.bindings, id)
			return 1, nil
		}
	}
	return 0, nil
}

func (f *fakeStore) UpdateIMChannelRuntimeState(_ context.Context, arg store.UpdateIMChannelRuntimeStateParams) (int64, error) {
	b, ok := f.bindings[arg.ID]
	if !ok || !b.Enabled {
		return 0, nil
	}
	if arg.RuntimeStatus.Valid {
		b.RuntimeStatus = arg.RuntimeStatus.String
	}
	if len(arg.AdapterStatePatch) > 0 {
		b.AdapterStateJson = mergeAdapterStatePreservingRemoteUser(b.ConfigJson, b.AdapterStateJson, arg.AdapterStatePatch)
	}
	if arg.OutboundRoomID.Valid && arg.OutboundRoomID.String != b.OutboundRoomID.String {
		b.OutboundRoomID = arg.OutboundRoomID
		b.OutboundRoomSeq = arg.OutboundRoomSeq.Int64
		b.PendingCardJson = arg.PendingCardJson
	} else {
		if arg.OutboundRoomSeq.Valid && arg.OutboundRoomSeq.Int64 > b.OutboundRoomSeq {
			b.OutboundRoomSeq = arg.OutboundRoomSeq.Int64
		}
		if arg.ClearPendingCard {
			if !arg.ClearPendingCardDecisionID.Valid {
				b.PendingCardJson = nil
			} else {
				var cur map[string]any
				if json.Unmarshal(b.PendingCardJson, &cur) == nil && cur["decisionId"] == arg.ClearPendingCardDecisionID.String {
					b.PendingCardJson = nil
				}
			}
		} else if len(arg.PendingCardJson) > 0 {
			b.PendingCardJson = arg.PendingCardJson
		}
	}
	f.bindings[arg.ID] = b
	return 1, nil
}

func (f *fakeStore) ClearIMChannelPendingCardByDecision(_ context.Context, arg store.ClearIMChannelPendingCardByDecisionParams) error {
	if b, ok := f.bindings[arg.ID]; ok {
		var cur map[string]any
		if json.Unmarshal(b.PendingCardJson, &cur) == nil && cur["decisionId"] == arg.DecisionID {
			b.PendingCardJson = nil
			f.bindings[arg.ID] = b
		}
	}
	return nil
}

func (f *fakeStore) MergeIMChannelAdapterState(_ context.Context, arg store.MergeIMChannelAdapterStateParams) error {
	f.mergeStateCalls++
	if f.mergeStateErr != nil {
		return f.mergeStateErr
	}
	if b, ok := f.bindings[arg.ID]; ok && b.Enabled {
		if len(arg.AdapterStatePatch) > 0 {
			b.AdapterStateJson = mergeAdapterStatePreservingRemoteUser(b.ConfigJson, b.AdapterStateJson, arg.AdapterStatePatch)
		}
		f.bindings[arg.ID] = b
	}
	return nil
}

func mergeAdapterStatePreservingRemoteUser(configJSON, existingJSON, patchJSON []byte) []byte {
	cur := decodeObjectJSON(existingJSON)
	patch := decodeObjectJSON(patchJSON)
	existingRemote, _ := cur["remote_user_id"].(string)
	existingRemote = strings.TrimSpace(existingRemote)
	cfg := decodeObjectJSON(configJSON)
	cfgRemote, _ := cfg["remote_user_id"].(string)
	cfgRemote = strings.TrimSpace(cfgRemote)
	for k, v := range patch {
		cur[k] = v
	}
	if existingRemote != "" {
		cur["remote_user_id"] = existingRemote
	} else if cfgRemote != "" {
		delete(cur, "remote_user_id")
	}
	encoded, err := json.Marshal(cur)
	if err != nil {
		return existingJSON
	}
	return encoded
}

func (f *fakeStore) ListDecisionsByMessages(_ context.Context, messageIDs []string) ([]store.ListDecisionsByMessagesRow, error) {
	if f.decisionsByMsgErr != nil {
		return nil, f.decisionsByMsgErr
	}
	var out []store.ListDecisionsByMessagesRow
	for _, id := range messageIDs {
		if row, ok := f.decisionsByMsg[id]; ok {
			out = append(out, row)
		}
	}
	return out, nil
}

func (f *fakeStore) GetAnotherMeChat(_ context.Context, _ store.GetAnotherMeChatParams) (store.GetAnotherMeChatRow, error) {
	if f.anotherMeRoom == "" {
		return store.GetAnotherMeChatRow{}, pgx.ErrNoRows
	}
	return store.GetAnotherMeChatRow{
		AgentActorID: f.anotherMeActor,
		RoomID:       pgtype.Text{String: f.anotherMeRoom, Valid: true},
	}, nil
}

type fakeCollab struct {
	channelRoom   string
	openCalls     int
	openErr       error
	roomIDs       []string
	messages      []string
	contextIDs    [][]string
	keys          []string
	latest        int64
	eventsErr     error
	createErr     error
	eventsFn      func(after int64, limit int32) collaboration.RoomEventPage
	history       []httpapi.Message
	nextMessageID string
	rejectContext bool
}

func (f *fakeCollab) OpenAnotherMeChannel(_ context.Context, _, _ string, channel httpapi.RoomChannel) (collaboration.DirectRoom, error) {
	f.openCalls++
	if f.openErr != nil {
		return collaboration.DirectRoom{}, f.openErr
	}
	roomID := f.channelRoom
	if roomID == "" {
		roomID = "room_channel_" + string(channel)
	}
	return collaboration.DirectRoom{Status: 200, Room: httpapi.Room{Id: roomID}}, nil
}

func (f *fakeCollab) CreateMessage(_ context.Context, _, roomID string, req httpapi.MessageCreateRequest, _ collaboration.MessageContent, key string) (idempotency.Result, error) {
	if f.createErr != nil {
		return idempotency.Result{}, f.createErr
	}
	if f.rejectContext && req.ContextMessageIds != nil && len(*req.ContextMessageIds) > 0 {
		return idempotency.Result{}, collaboration.ErrInvalidMessageContext
	}
	f.roomIDs = append(f.roomIDs, roomID)
	if req.RawMessage != "" {
		f.messages = append(f.messages, req.RawMessage)
	}
	if req.ContextMessageIds != nil {
		f.contextIDs = append(f.contextIDs, append([]string(nil), (*req.ContextMessageIds)...))
	} else {
		f.contextIDs = append(f.contextIDs, nil)
	}
	f.keys = append(f.keys, key)
	id := f.nextMessageID
	if id == "" {
		id = "message_created_1"
	}
	return idempotency.Result{Status: 201, Body: []byte(`{"id":"` + id + `"}`)}, nil
}

func (f *fakeCollab) ListMessages(_ context.Context, _, _ string, _ collaboration.Page, _ collaboration.MessageReadStages) (httpapi.MessagePage, error) {
	return httpapi.MessagePage{Items: f.history}, nil
}

func (f *fakeCollab) ListRoomEvents(_ context.Context, _, _ string, after int64, limit int32) (collaboration.RoomEventPage, error) {
	if f.eventsErr != nil {
		return collaboration.RoomEventPage{}, f.eventsErr
	}
	if f.eventsFn != nil {
		return f.eventsFn(after, limit), nil
	}
	return collaboration.RoomEventPage{LatestRoomSeq: f.latest}, nil
}

type fakeDecisions struct {
	lastID   string
	lastCmd  typedcard.DecisionAnswerCommand
	returnEr error
}

func (f *fakeDecisions) DecideDecision(_ context.Context, _, decisionID string, cmd typedcard.DecisionAnswerCommand) (typedcard.CreateResult, error) {
	f.lastID = decisionID
	f.lastCmd = cmd
	return typedcard.CreateResult{Status: 200}, f.returnEr
}

type fakeNode struct {
	mu         sync.Mutex
	pollResult NodePairingResult
	pollErr    error
	verifyErr  error
	reconciles int
	wakes      []string
	wakeDelay  time.Duration
	lastPollID string
}

func (f *fakeNode) Reconcile(_ context.Context) (int, error) {
	f.mu.Lock()
	f.reconciles++
	f.mu.Unlock()
	return 1, nil
}

func (f *fakeNode) WakeRoom(ctx context.Context, roomID string) error {
	if f.wakeDelay > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(f.wakeDelay):
		}
	}
	f.mu.Lock()
	f.wakes = append(f.wakes, roomID)
	f.mu.Unlock()
	return nil
}

func (f *fakeNode) wakeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.wakes)
}

func (f *fakeNode) StartPairing(_ context.Context, provider string) (NodePairingResult, error) {
	return NodePairingResult{
		PairingID: "node_pair_1",
		Provider:  provider,
		Status:    "waiting_scan",
		QRCodeURL: "https://weixin.qq.com/qr/test",
	}, nil
}

func (f *fakeNode) PollPairing(_ context.Context, pairingID string) (NodePairingResult, error) {
	f.lastPollID = pairingID
	if f.pollErr != nil {
		return NodePairingResult{}, f.pollErr
	}
	return f.pollResult, nil
}

func (f *fakeNode) SubmitPairingVerifyCode(_ context.Context, pairingID, _ string) (NodePairingResult, error) {
	f.lastPollID = pairingID
	if f.verifyErr != nil {
		return NodePairingResult{}, f.verifyErr
	}
	return NodePairingResult{PairingID: pairingID, Provider: "wechat", Status: "scanned"}, nil
}

func testSecretBox(t *testing.T) *secretbox.Box {
	t.Helper()
	key := base64.StdEncoding.EncodeToString([]byte("01234567890123456789012345678901"))
	box, err := secretbox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	return box
}

func makeTestRoomEventPage(t *testing.T, raw string) collaboration.RoomEventPage {
	t.Helper()
	var page collaboration.RoomEventPage
	if err := json.Unmarshal([]byte(raw), &page); err != nil {
		t.Fatalf("unmarshal test room event page: %v", err)
	}
	return page
}

func TestStatelessMultiPodPairingTokenAndCredentialSealing(t *testing.T) {
	fs := newFakeStore()
	fc := &fakeCollab{latest: 42}
	fn := &fakeNode{
		pollResult: NodePairingResult{
			PairingID:   "node_pair_1",
			Provider:    "wechat",
			Status:      "confirmed",
			Credentials: map[string]any{"bot_token": "tok_secret", "base_url": "https://ilinkai.weixin.qq.com"},
			Config:      map[string]any{"bot_id": "bot@im.bot", "remote_user_id": "u@im.wechat", "display_label": "WeChat"},
		},
	}
	box := testSecretBox(t)
	podA := New(fs, fc, &fakeDecisions{}, box, fn, nil)
	podB := New(fs, fc, &fakeDecisions{}, box, fn, nil)

	started, err := podA.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "wechat")
	if err != nil || started.QRCodeURL != "https://weixin.qq.com/qr/test" {
		t.Fatalf("StartPairing = %+v, %v", started, err)
	}
	// Another actor must not open this pairing token on any pod.
	if _, err := podB.PollPairing(context.Background(), "ten_1", "acc_2", "act_2", started.PairingID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for non-owner, got %v", err)
	}

	// Polling on a different replica (podB) succeeds without shared memory state.
	polled, err := podB.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", started.PairingID)
	if err != nil || polled.Status != "confirmed" || polled.Binding == nil {
		t.Fatalf("PollPairing on podB = %+v, %v", polled, err)
	}
	if fn.lastPollID != "node_pair_1" {
		t.Fatalf("expected inner node pairing ID node_pair_1, got %q", fn.lastPollID)
	}
	if polled.Binding.RemoteUserID != "u@im.wechat" {
		t.Fatalf("unexpected remote user id: %+v", polled.Binding)
	}

	internal, err := podB.ListEnabledInternal(context.Background())
	if err != nil || len(internal) != 1 || internal[0].Credentials["bot_token"] != "tok_secret" || internal[0].OutboundRoomSeq != 42 {
		t.Fatalf("ListEnabledInternal = %+v, %v", internal, err)
	}

	// Expired pairing token is rejected.
	podB.now = func() time.Time { return time.Now().Add(pairingTTL + time.Minute) }
	if _, err := podB.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", started.PairingID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for expired token, got %v", err)
	}
}

func TestSecurityScopingForSenderDecisionsAndDocuments(t *testing.T) {
	fs := newFakeStore()
	fc := &fakeCollab{}
	fd := &fakeDecisions{}
	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID:           "imc_1",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "wechat",
		Enabled:      true,
		ConfigJson:   []byte(`{"remote_user_id":"owner@im.wechat"}`),
	}
	fs.decisions["dec_in_room"] = store.GetIMChannelDecisionStateRow{RoomID: "room_channel_wechat", Status: "pending", Open: true}
	fs.decisions["dec_other_room"] = store.GetIMChannelDecisionStateRow{RoomID: "room_private_other", Status: "pending", Open: true}
	fs.roomDocuments["room_channel_wechat:doc_allowed"] = true

	svc := New(fs, fc, fd, testSecretBox(t), &fakeNode{}, nil)

	// Spoofed external sender is rejected with ErrForbidden.
	if _, err := svc.IngestInbound(context.Background(), "imc_1", InboundInput{
		ExternalID: "e1", SenderExternalID: "attacker@im.wechat", Text: "spoof",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for mismatched sender, got %v", err)
	}
	// Matching sender succeeds.
	if res, err := svc.IngestInbound(context.Background(), "imc_1", InboundInput{
		ExternalID: "e2", SenderExternalID: "owner@im.wechat", Text: "legit",
	}); err != nil || res.Kind != "message" {
		t.Fatalf("expected legit inbound message, got %+v, %v", res, err)
	}

	// Foreign room decision is rejected with ErrNotFound.
	if _, err := svc.CheckDecisionOpen(context.Background(), "imc_1", "dec_other_room"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for foreign decision check, got %v", err)
	}
	if err := svc.DecideCard(context.Background(), "imc_1", "dec_other_room", typedcard.DecisionAnswerCommand{ExpectedVersion: 1, Decision: "approve"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for foreign decision decide, got %v", err)
	}
	if err := svc.DecideCard(context.Background(), "imc_1", "dec_in_room", typedcard.DecisionAnswerCommand{ExpectedVersion: 1, Decision: "approve"}); err != nil || fd.lastID != "dec_in_room" {
		t.Fatalf("expected in-room decision to succeed, got err=%v lastID=%q", err, fd.lastID)
	}

	// Foreign room document is rejected with ErrNotFound, while bound document succeeds.
	if _, _, err := svc.ResolveDocumentAccess(context.Background(), "imc_1", "doc_secret_other_room"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for foreign document, got %v", err)
	}
	if acc, room, err := svc.ResolveDocumentAccess(context.Background(), "imc_1", "doc_allowed"); err != nil || acc != "acc_1" || room != "room_channel_wechat" {
		t.Fatalf("expected bound document access, got acc=%q room=%q err=%v", acc, room, err)
	}
}

func TestListOutboundReadOnlyPaginationAndDisabledGuards(t *testing.T) {
	fs := newFakeStore()
	fs.bindings["imc_paused"] = store.ImChannelBinding{
		ID:            "imc_paused",
		TenantID:      "ten_1",
		AccountID:     "acc_1",
		HumanActorID:  "act_1",
		Provider:      "wechat",
		Enabled:       false,
		RuntimeStatus: "disconnected",
	}
	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID:           "imc_1",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "wechat",
		Enabled:      true,
	}

	var cursors []int64
	fc := &fakeCollab{
		eventsFn: func(after int64, _ int32) collaboration.RoomEventPage {
			cursors = append(cursors, after)
			if after == 0 {
				return makeTestRoomEventPage(t, `{
					"latest_room_seq": 120,
					"has_more": true,
					"items": [{"room_seq": 50, "event_type": "agent_run.status_changed", "payload": {}}]
				}`)
			}
			return makeTestRoomEventPage(t, `{
				"latest_room_seq": 120,
				"has_more": true,
				"items": [
					{"room_seq": 75, "event_type": "message.created", "payload": {"kind": "message.created", "message": {"id": "msg_75", "message_kind": "conversation", "raw_message": "Done!", "author": {"id": "act_am", "kind": "agent"}}}},
					{"room_seq": 90, "event_type": "agent_run.status_changed", "payload": {}}
				]
			}`)
		},
	}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	if _, err := svc.ListOutbound(context.Background(), "imc_paused", 0, 50); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for disabled ListOutbound, got %v", err)
	}
	connected := "connected"
	if err := svc.ReportStatus(context.Background(), "imc_paused", StatusUpdate{RuntimeStatus: &connected}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for disabled ReportStatus, got %v", err)
	}

	page, err := svc.ListOutbound(context.Background(), "imc_1", 0, 50)
	if err != nil {
		t.Fatalf("ListOutbound: %v", err)
	}
	if fc.openCalls != 0 {
		t.Fatalf("expected read-only ListOutbound without OpenAnotherMeChannel write tx, got %d calls", fc.openCalls)
	}
	if len(cursors) != 2 || cursors[0] != 0 || cursors[1] != 50 {
		t.Fatalf("expected pagination past empty non-projected page, cursors=%v", cursors)
	}
	if len(page.Items) != 1 || page.Items[0].RoomSeq != 75 || !page.HasMore || page.LatestRoomSeq != 90 {
		t.Fatalf("unexpected outbound page: %+v", page)
	}
}

func TestLongInboundIdempotencyKeysDoNotCollide(t *testing.T) {
	prefix := strings.Repeat("x", 140)
	k1 := buildInboundIdempotencyKey("wechat", prefix+"-1")
	k2 := buildInboundIdempotencyKey("wechat", prefix+"-2")
	if len(k1) > 128 || len(k2) > 128 || k1 == k2 {
		t.Fatalf("expected distinct <=128 char keys, got %q and %q", k1, k2)
	}
}

func TestWakeAllRoomsUsesLightweightRoomList(t *testing.T) {
	fs := newFakeStore()
	fs.wakeRooms = []string{"room_a", "room_b"}
	fn := &fakeNode{}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	svc.WakeAllRooms(context.Background())

	if len(fn.wakes) != 2 {
		t.Fatalf("expected 2 wake calls, got %v", fn.wakes)
	}
}

func TestListOutboundEnrichesCardChangedWithDecision(t *testing.T) {
	fs := newFakeStore()
	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID: "imc_1", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
		Provider: "wechat", Enabled: true, ConfigJson: []byte(`{}`),
	}
	fs.decisionsByMsg["msg_card_old"] = store.ListDecisionsByMessagesRow{
		ID: "dec_old", RoomID: "room_channel_wechat", MessageID: "msg_card_old", Status: "approved",
	}
	fs.decisionsByMsg["msg_other_room"] = store.ListDecisionsByMessagesRow{
		ID: "dec_foreign", RoomID: "room_other", MessageID: "msg_other_room", Status: "approved",
	}
	fc := &fakeCollab{
		eventsFn: func(_ int64, _ int32) collaboration.RoomEventPage {
			return makeTestRoomEventPage(t, `{
				"latest_room_seq": 12,
				"has_more": false,
				"items": [
					{"room_seq": 10, "event_type": "card.changed", "payload": {"kind": "card.changed", "message_id": "msg_card_old", "version": 2}},
					{"room_seq": 11, "event_type": "card.changed", "payload": {"kind": "card.changed", "message_id": "msg_non_decision", "version": 2}},
					{"room_seq": 12, "event_type": "card.changed", "payload": {"kind": "card.changed", "message_id": "msg_other_room", "version": 2}}
				]
			}`)
		},
	}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)
	page, err := svc.ListOutbound(context.Background(), "imc_1", 0, 50)
	if err != nil {
		t.Fatalf("ListOutbound: %v", err)
	}
	if len(page.Items) != 3 {
		t.Fatalf("expected 3 card_changed events, got %+v", page.Items)
	}
	if page.Items[0].Card["decision_id"] != "dec_old" || page.Items[0].Card["status"] != "approved" {
		t.Fatalf("expected enriched decision card on matching room message, got %+v", page.Items[0].Card)
	}
	if page.Items[1].Card != nil {
		t.Fatalf("expected nil card for non-decision card.changed, got %+v", page.Items[1].Card)
	}
	if page.Items[2].Card != nil {
		t.Fatalf("expected nil card for cross-room decision lookup, got %+v", page.Items[2].Card)
	}
}

func TestPollAndVerifyPairingPropagateNodeNotFound(t *testing.T) {
	fs := newFakeStore()
	fn := &fakeNode{pollErr: ErrNotFound, verifyErr: ErrNotFound}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	started, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "wechat")
	if err != nil {
		t.Fatalf("StartPairing: %v", err)
	}
	if _, err := svc.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", started.PairingID); !errors.Is(err, ErrNotFound) || errors.Is(err, ErrNodeServicesError) {
		t.Fatalf("expected plain ErrNotFound from PollPairing, got %v", err)
	}
	if _, err := svc.SubmitPairingVerifyCode(context.Background(), "ten_1", "acc_1", "act_1", started.PairingID, "123456"); !errors.Is(err, ErrNotFound) || errors.Is(err, ErrNodeServicesError) {
		t.Fatalf("expected plain ErrNotFound from SubmitPairingVerifyCode, got %v", err)
	}
}

func TestIngestInboundMapsPermanentDomainErrorsAndSkipsStateMergeOnFailure(t *testing.T) {
	cases := []struct {
		name      string
		createErr error
		wantErr   error
	}{
		{"peer_inactive", collaboration.ErrDirectRoomPeerInactive, ErrConflict},
		{"upload_unavailable", collaboration.ErrAttachmentUploadUnavailable, ErrConflict},
		{"idempotency_conflict", idempotency.ErrConflict, ErrConflict},
		{"room_left", collaboration.ErrRoomParticipationLeft, ErrForbidden},
		{"invalid_attachment", collaboration.ErrInvalidMessageAttachment, ErrInvalid},
		{"invalid_document_ref", collaboration.ErrInvalidDocumentReference, ErrInvalid},
		{"room_missing", pgx.ErrNoRows, ErrNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fs := newFakeStore()
			fs.bindings["imc_1"] = store.ImChannelBinding{
				ID: "imc_1", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
				Provider: "wechat", Enabled: true, ConfigJson: []byte(`{"remote_user_id":"wx_u1"}`),
			}
			fc := &fakeCollab{createErr: tc.createErr}
			svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)
			_, err := svc.IngestInbound(context.Background(), "imc_1", InboundInput{
				ExternalID:        "ext_1",
				SenderExternalID:  "wx_u1",
				Text:              "hello",
				AdapterStatePatch: map[string]any{"last_context_token": "tok_new"},
			})
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("expected %v, got %v", tc.wantErr, err)
			}
			if fs.mergeStateCalls != 0 {
				t.Fatalf("expected adapter state merge to be skipped on failed CreateMessage, got %d calls", fs.mergeStateCalls)
			}
		})
	}
}

func TestSetEnabledChecksBindingBeforeOpeningRoomAndReportStatusValidates(t *testing.T) {
	fs := newFakeStore()
	fc := &fakeCollab{}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	if _, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "wechat", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing binding, got %v", err)
	}
	if fc.openCalls != 0 {
		t.Fatalf("expected SetEnabled not to open Channel Room when binding does not exist, got %d calls", fc.openCalls)
	}

	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID: "imc_1", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
		Provider: "wechat", Enabled: true, ConfigJson: []byte(`{}`),
	}
	badStatus := "bogus"
	if err := svc.ReportStatus(context.Background(), "imc_1", StatusUpdate{RuntimeStatus: &badStatus}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad RuntimeStatus, got %v", err)
	}
	emptyRoom := "  "
	if err := svc.ReportStatus(context.Background(), "imc_1", StatusUpdate{OutboundRoomID: &emptyRoom}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty OutboundRoomID, got %v", err)
	}
	negSeq := int64(-1)
	if err := svc.ReportStatus(context.Background(), "imc_1", StatusUpdate{OutboundRoomSeq: &negSeq}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for negative OutboundRoomSeq, got %v", err)
	}
}

func TestListOutboundPropagatesCardEnrichmentErrors(t *testing.T) {
	fs := newFakeStore()
	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID: "imc_1", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
		Provider: "wechat", Enabled: true, ConfigJson: []byte(`{}`),
	}
	fs.decisionsByMsgErr = errors.New("db timeout")
	fc := &fakeCollab{
		eventsFn: func(_ int64, _ int32) collaboration.RoomEventPage {
			return makeTestRoomEventPage(t, `{
				"latest_room_seq": 10,
				"has_more": false,
				"items": [
					{"room_seq": 10, "event_type": "card.changed", "payload": {"kind": "card.changed", "message_id": "msg_1", "version": 2}}
				]
			}`)
		},
	}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)
	if _, err := svc.ListOutbound(context.Background(), "imc_1", 0, 50); err == nil {
		t.Fatalf("expected DB error from ListDecisionsByMessages to propagate")
	}
}

func TestInboundIdempotencyKeyAvoidsUnsafeCharCollisions(t *testing.T) {
	slash := buildInboundIdempotencyKey("wechat", "a/b")
	query := buildInboundIdempotencyKey("wechat", "a?b")
	dash := buildInboundIdempotencyKey("wechat", "a-b")
	if dash != "im:wechat:a-b" {
		t.Fatalf("expected plain safe key, got %q", dash)
	}
	if slash == query || slash == dash || query == dash {
		t.Fatalf("expected distinct keys, got %q %q %q", slash, query, dash)
	}
	if !strings.HasPrefix(slash, "im:wechat:h:") {
		t.Fatalf("expected hashed key for unsafe chars, got %q", slash)
	}
	rawDigest := strings.TrimPrefix(slash, "im:wechat:h:")
	if got := buildInboundIdempotencyKey("wechat", "h:"+rawDigest); got == slash {
		t.Fatalf("h: prefix collided with hashed namespace: %q", got)
	}
	if got := buildInboundIdempotencyKey("my  bot", "id-1"); got != "im:my-bot:h:d02caabd5fdfbc049d6e290271d8d677" {
		t.Fatalf("expected exact parity with TS channelIdempotencyKey, got %q", got)
	}
	if got := buildInboundIdempotencyKey("my  bot", "id/1"); !strings.HasPrefix(got, "im:my-bot:h:") {
		t.Fatalf("expected hashed key with collapsed provider prefix, got %q", got)
	}
}

func TestRepairingRotatesBindingIDAndFencesStaleWorkerCallbacks(t *testing.T) {
	fs := newFakeStore()
	box := testSecretBox(t)
	fn := &fakeNode{
		pollResult: NodePairingResult{
			PairingID:   "node_pair_1",
			Provider:    "wechat",
			Status:      "confirmed",
			Credentials: map[string]any{"bot_token": "tok_old"},
			Config:      map[string]any{"remote_user_id": "wx_old"},
		},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, box, fn, nil)

	firstStart, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "wechat")
	if err != nil {
		t.Fatalf("StartPairing 1: %v", err)
	}
	firstDone, err := svc.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", firstStart.PairingID)
	if err != nil || firstDone.Binding == nil {
		t.Fatalf("PollPairing 1: err=%v binding=%+v", err, firstDone.Binding)
	}
	oldID := firstDone.Binding.ID

	fn.pollResult = NodePairingResult{
		PairingID:   "node_pair_2",
		Provider:    "wechat",
		Status:      "confirmed",
		Credentials: map[string]any{"bot_token": "tok_new"},
		Config:      map[string]any{"remote_user_id": "wx_new"},
	}
	secondStart, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "wechat")
	if err != nil {
		t.Fatalf("StartPairing 2: %v", err)
	}
	secondDone, err := svc.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", secondStart.PairingID)
	if err != nil || secondDone.Binding == nil {
		t.Fatalf("PollPairing 2: err=%v binding=%+v", err, secondDone.Binding)
	}
	newID := secondDone.Binding.ID
	if newID == oldID {
		t.Fatalf("expected rotated binding ID on re-pair, both were %q", newID)
	}

	expired := "auth_expired"
	if err := svc.ReportStatus(context.Background(), oldID, StatusUpdate{
		RuntimeStatus:     &expired,
		AdapterStatePatch: map[string]any{"get_updates_buf": "stale_buf"},
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected stale worker ReportStatus on old ID to fail with ErrNotFound, got %v", err)
	}
	if _, err := svc.IngestInbound(context.Background(), oldID, InboundInput{
		ExternalID:       "msg_stale",
		SenderExternalID: "wx_old",
		Text:             "stale",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected stale worker IngestInbound on old ID to fail with ErrNotFound, got %v", err)
	}

	saved, err := fs.GetIMChannelBindingByID(context.Background(), newID)
	if err != nil {
		t.Fatalf("GetIMChannelBindingByID(newID): %v", err)
	}
	if saved.RuntimeStatus != "starting" || string(saved.AdapterStateJson) != "{}" {
		t.Fatalf("new binding was polluted by stale worker: status=%q state=%s", saved.RuntimeStatus, string(saved.AdapterStateJson))
	}
}

func TestRemoteUserIDCannotBeOverwrittenOnceLearned(t *testing.T) {
	fs := newFakeStore()
	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID: "imc_1", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
		Provider: "wechat", Enabled: true, ConfigJson: []byte(`{}`), AdapterStateJson: []byte(`{}`),
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	if err := svc.ReportStatus(context.Background(), "imc_1", StatusUpdate{
		AdapterStatePatch: map[string]any{"remote_user_id": "wx_first", "get_updates_buf": "b1"},
	}); err != nil {
		t.Fatalf("ReportStatus 1: %v", err)
	}
	if err := svc.ReportStatus(context.Background(), "imc_1", StatusUpdate{
		AdapterStatePatch: map[string]any{"remote_user_id": "wx_attacker", "get_updates_buf": "b2"},
	}); err != nil {
		t.Fatalf("ReportStatus 2: %v", err)
	}
	state := decodeObjectJSON(fs.bindings["imc_1"].AdapterStateJson)
	if state["remote_user_id"] != "wx_first" || state["get_updates_buf"] != "b2" {
		t.Fatalf("expected remote_user_id=wx_first and buf=b2, got %+v", state)
	}
}

func TestPairingTokenRequiresDomainKindAndSupportedProvider(t *testing.T) {
	box := testSecretBox(t)
	svc := New(newFakeStore(), &fakeCollab{}, &fakeDecisions{}, box, &fakeNode{}, nil)
	exp := svc.now().Add(5 * time.Minute).Unix()

	noKindRaw, _ := json.Marshal(map[string]any{
		"pid": "node_pair_1", "tid": "ten_1", "aid": "acc_1", "hid": "act_1", "p": "wechat", "exp": exp,
	})
	noKindSealed, _ := box.Seal(noKindRaw)
	noKindToken := base64.RawURLEncoding.EncodeToString(noKindSealed)
	if _, err := svc.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", noKindToken); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected token missing kind discriminator to be rejected, got %v", err)
	}

	badProviderToken, err := svc.sealPairingToken(pairingTokenPayload{
		Kind: pairingTokenKind, NodePairingID: "node_pair_1", TenantID: "ten_1",
		AccountID: "acc_1", HumanActorID: "act_1", Provider: "telegram", ExpiresUnix: exp,
	})
	if err != nil {
		t.Fatalf("sealPairingToken: %v", err)
	}
	if _, err := svc.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", badProviderToken); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected token with unsupported provider to be rejected, got %v", err)
	}
}

func TestWakeRoomFiltersUnwatchedRoomsInMemoryAndWakeAllRespectsCancel(t *testing.T) {
	fs := newFakeStore()
	fs.wakeRooms = []string{"room_channel_wechat"}
	fn := &fakeNode{}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	for range 50 {
		svc.WakeRoom(context.Background(), "room_ordinary_collab")
	}
	if fn.wakeCount() != 0 {
		t.Fatalf("expected 0 wakes for ordinary room, got %d", fn.wakeCount())
	}
	if fs.wakeRoomListCalls != 1 || fs.hasBindingCalls != 0 {
		t.Fatalf("expected 1 cached wake-room snapshot load and 0 per-room DB queries, got list=%d has=%d", fs.wakeRoomListCalls, fs.hasBindingCalls)
	}
	svc.WakeRoom(context.Background(), "room_channel_wechat")
	if fn.wakeCount() != 1 || fs.wakeRoomListCalls != 1 {
		t.Fatalf("expected cached watched room to wake immediately without extra DB query, wakes=%d list=%d", fn.wakeCount(), fs.wakeRoomListCalls)
	}

	// Verify WakeAllRooms stops acquiring semaphore slots immediately on cancelled context.
	manyRooms := make([]string, 20)
	for i := range manyRooms {
		manyRooms[i] = "room_bulk"
	}
	fs.wakeRooms = manyRooms
	fnSlow := &fakeNode{wakeDelay: 500 * time.Millisecond}
	svcSlow := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fnSlow, nil)
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	svcSlow.WakeAllRooms(canceledCtx)
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("WakeAllRooms blocked for %v after context cancellation", elapsed)
	}
}

func TestChannelRoomDeletingMapsToConflict(t *testing.T) {
	fs := newFakeStore()
	delete(fs.channelRooms, "ten_1:act_1:wechat")
	fs.bindings["imc_1"] = store.ImChannelBinding{
		ID: "imc_1", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
		Provider: "wechat", Enabled: false, ConfigJson: []byte(`{"remote_user_id":"wx_1"}`),
	}
	fc := &fakeCollab{openErr: roomcreation.ErrChannelRoomDeleting}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	if _, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "wechat", true); !errors.Is(err, ErrRoomDeleting) || !errors.Is(err, ErrConflict) {
		t.Fatalf("expected SetEnabled to wrap ErrRoomDeleting/ErrConflict, got %v", err)
	}
	b := fs.bindings["imc_1"]
	b.Enabled = true
	fs.bindings["imc_1"] = b
	if _, err := svc.IngestInbound(context.Background(), "imc_1", InboundInput{
		ExternalID: "m1", SenderExternalID: "wx_1", Text: "hi",
	}); !errors.Is(err, ErrRoomDeleting) || !errors.Is(err, ErrConflict) {
		t.Fatalf("expected IngestInbound to wrap ErrRoomDeleting/ErrConflict, got %v", err)
	}
}

func TestSetEnabledFencesWorkersAndShortCircuitsNoOpAndIngestPinsSender(t *testing.T) {
	fs := newFakeStore()
	fs.bindings["imc_init"] = store.ImChannelBinding{
		ID:               "imc_init",
		TenantID:         "ten_1",
		AccountID:        "acc_1",
		HumanActorID:     "act_1",
		Provider:         "wechat",
		Enabled:          true,
		RuntimeStatus:    "connected",
		PendingCardJson:  []byte(`{"decisionId":"dec_1"}`),
		ConfigJson:       []byte(`{}`),
		AdapterStateJson: []byte(`{}`),
	}
	box := testSecretBox(t)
	fn := &fakeNode{
		pollResult: NodePairingResult{
			PairingID:   "node_pair_1",
			Provider:    "wechat",
			Status:      "confirmed",
			Credentials: map[string]any{"bot_token": "tok"},
			Config:      map[string]any{"display_label": "WeChat"},
		},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, box, fn, nil)

	// No-op SetEnabled(true) preserves ID, connected status, and pending card.
	noop, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "wechat", true)
	if err != nil || noop.ID != "imc_init" || noop.RuntimeStatus != "connected" {
		t.Fatalf("expected no-op SetEnabled(true) to preserve state, got %+v, err=%v", noop, err)
	}
	if len(fs.bindings["imc_init"].PendingCardJson) == 0 {
		t.Fatal("expected no-op SetEnabled(true) to preserve PendingCardJson")
	}

	// Disable -> re-enable rotates binding ID to fence stale pre-disable workers.
	if _, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "wechat", false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	reenabled, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "wechat", true)
	if err != nil || reenabled.ID == "imc_init" || !strings.HasPrefix(reenabled.ID, "imc_") {
		t.Fatalf("expected re-enable to rotate binding ID, got %+v, err=%v", reenabled, err)
	}
	errStatus := "error"
	if err := svc.ReportStatus(context.Background(), "imc_init", StatusUpdate{RuntimeStatus: &errStatus}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected stale pre-disable binding ID to be fenced with ErrNotFound, got %v", err)
	}

	// IngestInbound rejects mismatched remote_user_id in patch, propagates merge failure, and auto-pins sender.
	if _, err := svc.IngestInbound(context.Background(), reenabled.ID, InboundInput{
		ExternalID:        "e_mismatch",
		SenderExternalID:  "wx_real",
		Text:              "hello",
		AdapterStatePatch: map[string]any{"remote_user_id": "wx_other"},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected mismatched patch remote_user_id to fail with ErrForbidden, got %v", err)
	}
	fs.mergeStateErr = errors.New("transient db timeout")
	if _, err := svc.IngestInbound(context.Background(), reenabled.ID, InboundInput{
		ExternalID:       "e_db_fail",
		SenderExternalID: "wx_real",
		Text:             "hello",
	}); err == nil {
		t.Fatal("expected MergeIMChannelAdapterState error to propagate from IngestInbound")
	}
	fs.mergeStateErr = nil
	if _, err := svc.IngestInbound(context.Background(), reenabled.ID, InboundInput{
		ExternalID:       "e_pin",
		SenderExternalID: "wx_real",
		Text:             "hello",
	}); err != nil {
		t.Fatalf("IngestInbound pin: %v", err)
	}
	if _, err := svc.IngestInbound(context.Background(), reenabled.ID, InboundInput{
		ExternalID:       "e_spoof_after_pin",
		SenderExternalID: "wx_attacker",
		Text:             "spoof",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected auto-pinned remote_user_id to reject later spoofed sender, got %v", err)
	}

	// PollPairing survives canceled caller context and derives deterministic ID per NodePairingID.
	started, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "wechat")
	if err != nil {
		t.Fatalf("StartPairing: %v", err)
	}
	canceledCaller, cancel := context.WithCancel(context.Background())
	cancel()
	p1, err := svc.PollPairing(canceledCaller, "ten_1", "acc_1", "act_1", started.PairingID)
	if err != nil || p1.Binding == nil {
		t.Fatalf("expected PollPairing to persist binding even after caller cancel, got %+v, %v", p1, err)
	}
	p2, err := svc.PollPairing(context.Background(), "ten_1", "acc_1", "act_1", started.PairingID)
	if err != nil || p2.Binding == nil || p2.Binding.ID != p1.Binding.ID {
		t.Fatalf("expected duplicate completion of same pairing session to keep binding ID %q, got %+v, %v", p1.Binding.ID, p2, err)
	}
}
