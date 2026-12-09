package imchannel

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	pairingTokenKind         = "im_channel_pairing_v1"
	pairingCompletionTimeout = 45 * time.Second
	pairingPersistTimeout    = 15 * time.Second
)

// pairingTokenPayload is authenticated-encrypted with secretbox so any TeamHub
// replica can authorize pairing polls without in-memory session affinity.
type pairingTokenPayload struct {
	Kind          string `json:"k"`
	NodePairingID string `json:"pid"`
	BindingID     string `json:"bid,omitempty"`
	TenantID      string `json:"tid"`
	AccountID     string `json:"aid"`
	HumanActorID  string `json:"hid"`
	Provider      string `json:"p"`
	ExpiresUnix   int64  `json:"exp"`
}

// StartPairing starts an interactive pairing session for provider under the signed-in Human
// and returns a stateless secretbox-sealed pairing token usable across any TeamHub replica.
func (s *Service) StartPairing(ctx context.Context, tenantID, accountID, humanActorID, provider string) (PairingSession, error) {
	if !IsSupportedProvider(provider) {
		return PairingSession{}, ErrUnsupported
	}
	if !s.Available() {
		return PairingSession{}, ErrUnavailable
	}
	result, err := s.node.StartPairing(ctx, provider)
	if err != nil {
		return PairingSession{}, fmt.Errorf("%w: %w", ErrNodeServicesError, err)
	}
	token, err := s.sealPairingToken(pairingTokenPayload{
		Kind:          pairingTokenKind,
		NodePairingID: result.PairingID,
		BindingID:     idgen.New("imc"),
		TenantID:      tenantID,
		AccountID:     accountID,
		HumanActorID:  humanActorID,
		Provider:      provider,
		ExpiresUnix:   s.now().Add(pairingTTL).Unix(),
	})
	if err != nil {
		return PairingSession{}, err
	}
	return PairingSession{
		PairingID: token,
		Provider:  result.Provider,
		Status:    result.Status,
		QRCodeURL: result.QRCodeURL,
		ErrorCode: result.ErrorCode,
	}, nil
}

// PollPairing polls an active pairing session owned by humanActorID and persists the binding on confirmation.
func (s *Service) PollPairing(ctx context.Context, tenantID, accountID, humanActorID, pairingToken string) (PairingSession, error) {
	if !s.Available() {
		return PairingSession{}, ErrUnavailable
	}
	owner, ok := s.openPairingToken(tenantID, accountID, humanActorID, pairingToken)
	if !ok {
		return PairingSession{}, ErrNotFound
	}
	// Detach from browser tab aborts so a confirmed one-time credential deleted
	// from Node Services' session map is still persisted to PostgreSQL.
	pollCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), pairingCompletionTimeout)
	defer cancel()
	result, err := s.node.PollPairing(pollCtx, owner.NodePairingID)
	if errors.Is(err, ErrNotFound) {
		return PairingSession{}, ErrNotFound
	}
	if err != nil {
		return PairingSession{}, fmt.Errorf("%w: %w", ErrNodeServicesError, err)
	}
	return s.handlePairingOutcome(pollCtx, owner, pairingToken, result)
}

// SubmitPairingVerifyCode forwards a verification code for an active pairing session.
func (s *Service) SubmitPairingVerifyCode(ctx context.Context, tenantID, accountID, humanActorID, pairingToken, verifyCode string) (PairingSession, error) {
	verifyCode = strings.TrimSpace(verifyCode)
	if verifyCode == "" || len(verifyCode) > 32 {
		return PairingSession{}, ErrInvalid
	}
	if !s.Available() {
		return PairingSession{}, ErrUnavailable
	}
	owner, ok := s.openPairingToken(tenantID, accountID, humanActorID, pairingToken)
	if !ok {
		return PairingSession{}, ErrNotFound
	}
	verifyCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), pairingCompletionTimeout)
	defer cancel()
	result, err := s.node.SubmitPairingVerifyCode(verifyCtx, owner.NodePairingID, verifyCode)
	if errors.Is(err, ErrNotFound) {
		return PairingSession{}, ErrNotFound
	}
	if err != nil {
		return PairingSession{}, fmt.Errorf("%w: %w", ErrNodeServicesError, err)
	}
	return s.handlePairingOutcome(verifyCtx, owner, pairingToken, result)
}

func (s *Service) handlePairingOutcome(ctx context.Context, owner pairingTokenPayload, publicToken string, result NodePairingResult) (PairingSession, error) {
	session := PairingSession{
		PairingID: publicToken,
		Provider:  owner.Provider,
		Status:    result.Status,
		QRCodeURL: result.QRCodeURL,
		ErrorCode: result.ErrorCode,
	}
	if result.Status == "confirmed" {
		// The one-time credential is already gone from Node Services, so the
		// write gets its own budget instead of the long poll's leftover time.
		persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), pairingPersistTimeout)
		defer cancel()
		binding, err := s.persistConfirmedBinding(persistCtx, owner, result.Credentials, result.Config)
		if err != nil {
			return PairingSession{}, err
		}
		session.Binding = &binding
		s.reconcileBestEffort(persistCtx)
	}
	return session, nil
}

func (s *Service) persistConfirmedBinding(ctx context.Context, owner pairingTokenPayload, credentials, cfg map[string]any) (Binding, error) {
	if len(credentials) == 0 {
		return Binding{}, ErrInvalid
	}
	rawCreds, err := json.Marshal(credentials)
	if err != nil {
		return Binding{}, err
	}
	sealed, err := s.box.Seal(rawCreds)
	if err != nil {
		return Binding{}, err
	}
	if cfg == nil {
		cfg = map[string]any{}
	}
	rawCfg, err := json.Marshal(cfg)
	if err != nil {
		return Binding{}, err
	}
	roomID, latestSeq, err := s.resolveOutboundWatermark(ctx, owner.TenantID, owner.AccountID, owner.Provider)
	if err != nil {
		return Binding{}, err
	}
	row, err := s.store.UpsertIMChannelBinding(ctx, store.UpsertIMChannelBindingParams{
		ID:                deterministicPairingBindingID(owner),
		TenantID:          owner.TenantID,
		AccountID:         owner.AccountID,
		HumanActorID:      owner.HumanActorID,
		Provider:          owner.Provider,
		SealedCredentials: sealed,
		ConfigJson:        rawCfg,
		OutboundRoomID:    nullableText(roomID),
		OutboundRoomSeq:   latestSeq,
	})
	if err != nil {
		return Binding{}, err
	}
	if roomID != "" {
		s.watchRoom(roomID)
	} else {
		s.invalidateWatchedRooms()
	}
	return bindingFromRow(row), nil
}

func deterministicPairingBindingID(owner pairingTokenPayload) string {
	if trimmed := strings.TrimSpace(owner.BindingID); trimmed != "" {
		return trimmed
	}
	if strings.TrimSpace(owner.NodePairingID) == "" {
		return idgen.New("imc")
	}
	sum := sha256.Sum256([]byte(owner.TenantID + "\x00" + owner.HumanActorID + "\x00" + owner.Provider + "\x00" + owner.NodePairingID))
	return "imc_" + hex.EncodeToString(sum[:12])
}

func (s *Service) sealPairingToken(payload pairingTokenPayload) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sealed, err := s.box.Seal(raw)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (s *Service) openPairingToken(tenantID, accountID, humanActorID, token string) (pairingTokenPayload, bool) {
	sealed, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(token))
	if err != nil {
		return pairingTokenPayload{}, false
	}
	raw, err := s.box.Open(sealed)
	if err != nil {
		return pairingTokenPayload{}, false
	}
	var payload pairingTokenPayload
	if json.Unmarshal(raw, &payload) != nil || payload.Kind != pairingTokenKind || payload.NodePairingID == "" || !IsSupportedProvider(payload.Provider) {
		return pairingTokenPayload{}, false
	}
	if payload.TenantID != tenantID || payload.AccountID != accountID || payload.HumanActorID != humanActorID {
		return pairingTokenPayload{}, false
	}
	if s.now().Unix() > payload.ExpiresUnix {
		return pairingTokenPayload{}, false
	}
	return payload, true
}
