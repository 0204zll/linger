package voice

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

const (
	// SpeechProviderAuto uses cloud Soniox when configured unless a local speech
	// model is explicitly selected; otherwise it uses any ready local model.
	SpeechProviderAuto = "auto"
	// SpeechProviderLocal requires local speech transcription.
	SpeechProviderLocal = "local"
	// SpeechProviderCloud requires cloud Soniox transcription.
	SpeechProviderCloud = "cloud"

	// DefaultVoiceKeepLoadedSeconds is the fixed 15-minute idle unload default.
	DefaultVoiceKeepLoadedSeconds = 900
	// DefaultVoiceLanguage auto-detects spoken language.
	DefaultVoiceLanguage = "auto"

	// TtsEngineLocal runs Linger local TTS models on the owner's Computer.
	TtsEngineLocal = "local"
	// TtsEngineSystem uses OS/browser Web Speech synthesis without local downloads.
	TtsEngineSystem = "system"
	// TtsEngineCloud selects a cloud TTS API provider.
	TtsEngineCloud = "cloud"

	// TtsCoexistYieldToLlm lets local TTS automatically yield GPU memory to the
	// local chat LLM and fall back to CPU when VRAM is tight (recommended).
	TtsCoexistYieldToLlm = "yield_to_llm"
	// TtsCoexistKeepBoth keeps both chat LLM and TTS loaded when hardware allows.
	TtsCoexistKeepBoth = "keep_both"
	// TtsCoexistUnloadChat prioritizes TTS GPU residency while speaking.
	TtsCoexistUnloadChat = "unload_chat"

	// DefaultTtsSpeed is the normal 1.0x read-aloud playback speed.
	DefaultTtsSpeed = 1.0
	// DefaultTtsVolume is the default 100% read-aloud output volume.
	DefaultTtsVolume = 100
)

var (
	// ErrInvalidVoiceSettings reports an invalid voice settings request field.
	ErrInvalidVoiceSettings = errors.New("voice settings are invalid")

	voiceLanguagePattern            = regexp.MustCompile(`^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$`)
	voiceModelIDPattern             = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`)
	voiceIDPattern                  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	retiredKokoroNumericVoiceRegexp = regexp.MustCompile(`^z[fm]_[0-9]{3}$`)
)

// Settings holds per-account, per-tenant voice transcription and read-aloud
// preferences.
type Settings struct {
	SpeechProvider  string
	LocalComputerID *string
	LocalModelID    *string
	Language        string
	// SilenceTimeoutSeconds and KeepLoadedSeconds are kept in the wire schema
	// for backward compatibility and normalized to canonical defaults (0 and
	// DefaultVoiceKeepLoadedSeconds) so legacy rows cannot trap users.
	SilenceTimeoutSeconds int
	UseGPU                bool
	KeepLoadedSeconds     int
	TtsShowReadButton     bool
	TtsAutoReadReply      bool
	TtsEngine             string
	TtsModelID            *string
	TtsVoice              *string
	TtsSpeed              float64
	TtsVolume             int
	TtsCoexistPolicy      string
	UpdatedAt             *time.Time
}

// SettingsUpdate describes fields to change on Settings. Set* booleans allow
// distinguishing an omitted field from an explicit null reset.
type SettingsUpdate struct {
	SpeechProvider        *string
	SetLocalComputerID    bool
	LocalComputerID       *string
	SetLocalModelID       bool
	LocalModelID          *string
	Language              *string
	SilenceTimeoutSeconds *int
	UseGPU                *bool
	KeepLoadedSeconds     *int
	TtsShowReadButton     *bool
	TtsAutoReadReply      *bool
	TtsEngine             *string
	SetTtsModelID         bool
	TtsModelID            *string
	SetTtsVoice           bool
	TtsVoice              *string
	TtsSpeed              *float64
	TtsVolume             *int
	TtsCoexistPolicy      *string
}

// SpeechResolution is the effective transcription backend for one Human Actor
// in one Tenant at a point in time.
type SpeechResolution struct {
	Settings             Settings
	LocalSpeechAvailable bool
	LocalSpeechReady     bool
	PreloadLocalSpeech   bool
	ActiveSpeechProvider string
	Dispatch             *voicemedia.SpeechDispatchConfig
}

type speechSnapshotSummary struct {
	ObservedAt string `json:"observed_at"`
	Available  bool   `json:"available"`
	Config     *struct {
		ModelID *string `json:"model_id"`
	} `json:"config"`
	Models []struct {
		ID     string `json:"id"`
		State  string `json:"state"`
		Voices []struct {
			ID string `json:"id"`
		} `json:"voices"`
	} `json:"models"`
}

func defaultVoiceSettings() Settings {
	return Settings{
		SpeechProvider:        SpeechProviderAuto,
		Language:              DefaultVoiceLanguage,
		SilenceTimeoutSeconds: 0,
		UseGPU:                true,
		KeepLoadedSeconds:     DefaultVoiceKeepLoadedSeconds,
		TtsShowReadButton:     true,
		TtsAutoReadReply:      false,
		TtsEngine:             TtsEngineLocal,
		TtsSpeed:              DefaultTtsSpeed,
		TtsVolume:             DefaultTtsVolume,
		TtsCoexistPolicy:      TtsCoexistYieldToLlm,
	}
}

func validTtsEngine(engine string) bool {
	return engine == TtsEngineLocal || engine == TtsEngineSystem || engine == TtsEngineCloud
}

func validTtsCoexistPolicy(policy string) bool {
	return policy == TtsCoexistYieldToLlm || policy == TtsCoexistKeepBoth || policy == TtsCoexistUnloadChat
}

func isRetiredKokoroVoice(voice string) bool {
	switch voice {
	case "zf_xiaoni", "zf_xiaoyi", "zf_xiaobei", "zm_yunxia", "af_maple", "af_sol", "bf_vale":
		return true
	default:
		return retiredKokoroNumericVoiceRegexp.MatchString(voice)
	}
}

func isRetiredMossVoice(voice string) bool {
	normalized := strings.ToLower(strings.TrimSpace(voice))
	if strings.HasPrefix(normalized, "studio-") {
		return true
	}
	switch normalized {
	case "trump", "junhao", "zhiming", "weiguo", "sakura", "yui", "aoi", "hina":
		return true
	default:
		return false
	}
}

func isRetiredVoiceForModel(modelID, voice string) bool {
	switch modelID {
	case kokoroInt8ID:
		return isRetiredKokoroVoice(voice)
	case mossTtsNanoID:
		return isRetiredMossVoice(voice)
	default:
		return false
	}
}

func settingsFromRow(row store.VoiceSetting) Settings {
	ttsEngine := row.TtsEngine
	if !validTtsEngine(ttsEngine) {
		ttsEngine = TtsEngineLocal
	}
	ttsSpeed := row.TtsSpeed
	if ttsSpeed < 0.5 || ttsSpeed > 2.0 {
		ttsSpeed = DefaultTtsSpeed
	}
	ttsVolume := int(row.TtsVolume)
	if ttsVolume < 0 || ttsVolume > 100 {
		ttsVolume = DefaultTtsVolume
	}
	ttsCoexist := row.TtsCoexistPolicy
	if !validTtsCoexistPolicy(ttsCoexist) {
		ttsCoexist = TtsCoexistYieldToLlm
	}
	settings := Settings{
		SpeechProvider:        row.SpeechProvider,
		Language:              row.Language,
		SilenceTimeoutSeconds: 0,
		UseGPU:                row.UseGpu,
		KeepLoadedSeconds:     DefaultVoiceKeepLoadedSeconds,
		TtsShowReadButton:     row.TtsShowReadButton,
		TtsAutoReadReply:      row.TtsAutoReadReply,
		TtsEngine:             ttsEngine,
		TtsSpeed:              ttsSpeed,
		TtsVolume:             ttsVolume,
		TtsCoexistPolicy:      ttsCoexist,
	}
	if row.LocalComputerID.Valid && row.LocalComputerID.String != "" {
		v := row.LocalComputerID.String
		settings.LocalComputerID = &v
	}
	// A saved retired model reads as no choice, so dispatch falls back to
	// another downloaded model; its voice belonged to that model.
	if row.LocalModelID.Valid && row.LocalModelID.String != "" && !RetiredLocalModel(row.LocalModelID.String) {
		v := row.LocalModelID.String
		settings.LocalModelID = &v
	}
	ttsModelRetired := row.TtsModelID.Valid && RetiredLocalModel(row.TtsModelID.String)
	if row.TtsModelID.Valid && row.TtsModelID.String == retiredKokoroID && ttsEngine == TtsEngineLocal {
		v := kokoroInt8ID
		settings.TtsModelID = &v
	} else if row.TtsModelID.Valid && row.TtsModelID.String != "" && !ttsModelRetired {
		v := row.TtsModelID.String
		settings.TtsModelID = &v
	}
	// A System speech voice outlives a stale local model choice.
	ttsModelUnset := !row.TtsModelID.Valid || row.TtsModelID.String == ""
	ttsVoiceRetired := ((ttsModelUnset || row.TtsModelID.String == kokoroInt8ID) && isRetiredKokoroVoice(row.TtsVoice.String)) ||
		((ttsModelUnset || row.TtsModelID.String == mossTtsNanoID) && isRetiredMossVoice(row.TtsVoice.String))
	if row.TtsVoice.Valid && row.TtsVoice.String != "" && (!(ttsModelRetired || ttsVoiceRetired) || ttsEngine != TtsEngineLocal) {
		v := row.TtsVoice.String
		settings.TtsVoice = &v
	}
	if row.UpdatedAt.Valid {
		t := row.UpdatedAt.Time.UTC()
		settings.UpdatedAt = &t
	}
	return settings
}

// VoiceSettings reads the caller's voice settings in tenantID, returning defaults
// when no row has been saved yet.
func (s *Service) VoiceSettings(ctx context.Context, accountID, tenantID string) (Settings, error) {
	row, err := s.queries.GetVoiceSettings(ctx, store.GetVoiceSettingsParams{
		AccountID: accountID,
		TenantID:  tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultVoiceSettings(), nil
	}
	if err != nil {
		return Settings{}, err
	}
	return settingsFromRow(row), nil
}

// UpdateVoiceSettings validates and saves the caller's voice settings in tenantID.
func (s *Service) UpdateVoiceSettings(ctx context.Context, accountID, tenantID string, update SettingsUpdate) (Settings, error) {
	current, err := s.VoiceSettings(ctx, accountID, tenantID)
	if err != nil {
		return Settings{}, err
	}
	if update.SpeechProvider != nil {
		provider := strings.TrimSpace(*update.SpeechProvider)
		if provider != SpeechProviderAuto && provider != SpeechProviderLocal && provider != SpeechProviderCloud {
			return Settings{}, ErrInvalidVoiceSettings
		}
		current.SpeechProvider = provider
	}
	if update.SetLocalComputerID {
		if update.LocalComputerID == nil || strings.TrimSpace(*update.LocalComputerID) == "" {
			current.LocalComputerID = nil
		} else {
			v := strings.TrimSpace(*update.LocalComputerID)
			if !voiceIDPattern.MatchString(v) {
				return Settings{}, ErrInvalidVoiceSettings
			}
			current.LocalComputerID = &v
		}
	}
	if update.SetLocalModelID {
		if update.LocalModelID == nil || strings.TrimSpace(*update.LocalModelID) == "" {
			current.LocalModelID = nil
		} else {
			v := strings.TrimSpace(*update.LocalModelID)
			if !selectableModelID(v) {
				return Settings{}, ErrInvalidVoiceSettings
			}
			current.LocalModelID = &v
		}
	}
	if update.Language != nil {
		lang := strings.TrimSpace(*update.Language)
		if len(lang) > 32 || !voiceLanguagePattern.MatchString(lang) {
			return Settings{}, ErrInvalidVoiceSettings
		}
		current.Language = lang
	}
	// Validate legacy request fields for backward compatibility, but normalize
	// persisted values to canonical defaults (no silence auto-stop, 15m TTL).
	if update.SilenceTimeoutSeconds != nil {
		if *update.SilenceTimeoutSeconds < 0 || *update.SilenceTimeoutSeconds > 300 {
			return Settings{}, ErrInvalidVoiceSettings
		}
	}
	current.SilenceTimeoutSeconds = 0
	if update.UseGPU != nil {
		current.UseGPU = *update.UseGPU
	}
	if update.KeepLoadedSeconds != nil {
		if *update.KeepLoadedSeconds < -1 || *update.KeepLoadedSeconds > 86400 {
			return Settings{}, ErrInvalidVoiceSettings
		}
	}
	current.KeepLoadedSeconds = DefaultVoiceKeepLoadedSeconds

	if update.TtsShowReadButton != nil {
		current.TtsShowReadButton = *update.TtsShowReadButton
	}
	if update.TtsAutoReadReply != nil {
		current.TtsAutoReadReply = *update.TtsAutoReadReply
	}
	if update.TtsEngine != nil {
		engine := strings.TrimSpace(*update.TtsEngine)
		if !validTtsEngine(engine) {
			return Settings{}, ErrInvalidVoiceSettings
		}
		current.TtsEngine = engine
	}
	if update.SetTtsModelID {
		if update.TtsModelID == nil || strings.TrimSpace(*update.TtsModelID) == "" {
			current.TtsModelID = nil
		} else {
			v := strings.TrimSpace(*update.TtsModelID)
			if !selectableModelID(v) {
				return Settings{}, ErrInvalidVoiceSettings
			}
			current.TtsModelID = &v
		}
	}
	if update.SetTtsVoice {
		if update.TtsVoice == nil || strings.TrimSpace(*update.TtsVoice) == "" {
			current.TtsVoice = nil
		} else {
			v := strings.TrimSpace(*update.TtsVoice)
			if len(v) > 200 {
				return Settings{}, ErrInvalidVoiceSettings
			}
			current.TtsVoice = &v
		}
	}
	if update.TtsSpeed != nil {
		speed := *update.TtsSpeed
		if speed < 0.5 || speed > 2.0 {
			return Settings{}, ErrInvalidVoiceSettings
		}
		current.TtsSpeed = speed
	}
	if update.TtsVolume != nil {
		volume := *update.TtsVolume
		if volume < 0 || volume > 100 {
			return Settings{}, ErrInvalidVoiceSettings
		}
		current.TtsVolume = volume
	}
	if update.TtsCoexistPolicy != nil {
		policy := strings.TrimSpace(*update.TtsCoexistPolicy)
		if !validTtsCoexistPolicy(policy) {
			return Settings{}, ErrInvalidVoiceSettings
		}
		current.TtsCoexistPolicy = policy
	}

	var localComputerID pgtype.Text
	if current.LocalComputerID != nil {
		localComputerID = pgtype.Text{String: *current.LocalComputerID, Valid: true}
	}
	var localModelID pgtype.Text
	if current.LocalModelID != nil {
		localModelID = pgtype.Text{String: *current.LocalModelID, Valid: true}
	}
	var ttsModelID pgtype.Text
	if current.TtsModelID != nil {
		ttsModelID = pgtype.Text{String: *current.TtsModelID, Valid: true}
	}
	var ttsVoice pgtype.Text
	if current.TtsVoice != nil {
		ttsVoice = pgtype.Text{String: *current.TtsVoice, Valid: true}
	}
	row, err := s.queries.UpsertVoiceSettings(ctx, store.UpsertVoiceSettingsParams{
		AccountID:             accountID,
		TenantID:              tenantID,
		SpeechProvider:        current.SpeechProvider,
		LocalComputerID:       localComputerID,
		LocalModelID:          localModelID,
		Language:              current.Language,
		SilenceTimeoutSeconds: int32(current.SilenceTimeoutSeconds),
		UseGpu:                current.UseGPU,
		KeepLoadedSeconds:     int32(current.KeepLoadedSeconds),
		TtsShowReadButton:     current.TtsShowReadButton,
		TtsAutoReadReply:      current.TtsAutoReadReply,
		TtsEngine:             current.TtsEngine,
		TtsModelID:            ttsModelID,
		TtsVoice:              ttsVoice,
		TtsSpeed:              current.TtsSpeed,
		TtsVolume:             int32(current.TtsVolume),
		TtsCoexistPolicy:      current.TtsCoexistPolicy,
	})
	if err != nil {
		return Settings{}, err
	}
	return settingsFromRow(row), nil
}

// ResolveSpeechState computes whether local speech is available/ready and which
// transcription backend (local, cloud, or none) is active for the caller.
// With localSpeech off no Computer is read and the answer is cloud Soniox or
// none.
func (s *Service) ResolveSpeechState(
	ctx context.Context,
	accountID, tenantID, actorID string,
	sonioxConfigured, localSpeech bool,
	localASRURL string,
	now time.Time,
) (SpeechResolution, error) {
	settings, err := s.VoiceSettings(ctx, accountID, tenantID)
	if err != nil {
		return SpeechResolution{}, err
	}
	var computers []store.ListOwnedLocalSpeechComputersRow
	if localSpeech {
		computers, err = s.queries.ListOwnedLocalSpeechComputers(ctx, store.ListOwnedLocalSpeechComputersParams{
			TenantID:     tenantID,
			OwnerActorID: actorID,
		})
		if err != nil {
			return SpeechResolution{}, err
		}
	}
	res := evaluateSpeechResolution(settings, computers, tenantID, actorID, sonioxConfigured, localSpeech, localASRURL, now)
	if res.Dispatch != nil && localSpeech && len(computers) > 0 && settings.TtsEngine == TtsEngineLocal {
		ttsSnapshots := make(map[string][]byte, len(computers))
		for _, computer := range computers {
			if !computerIsOnline(computer.Status, computer.LastSeenAt, now) {
				continue
			}
			snapshot, snapErr := s.queries.GetLocalComputerTtsSnapshot(ctx, computer.ComputerID)
			if snapErr == nil && len(snapshot) > 0 {
				ttsSnapshots[computer.ComputerID] = snapshot
			}
		}
		res.Dispatch.Tts = evaluateLocalTtsDispatch(settings, computers, ttsSnapshots, tenantID, actorID, now)
	}
	return res, nil
}

// HasLocalSpeechEnabled reports whether any non-removed Computer has reported
// available local speech or any account selected local speech mode.
func (s *Service) HasLocalSpeechEnabled(ctx context.Context) (bool, error) {
	enabled, err := s.queries.HasAnyAvailableLocalSpeechComputer(ctx)
	if err != nil {
		return false, err
	}
	return enabled.Valid && enabled.Bool, nil
}

// RoomAccountContext resolves the Tenant and Human Actor ID for an authorized Room.
func (s *Service) RoomAccountContext(ctx context.Context, accountID, roomID string) (tenantID, actorID string, err error) {
	row, err := s.queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID:        roomID,
		AccountID: pgtype.Text{String: accountID, Valid: true},
	})
	if err != nil {
		return "", "", err
	}
	policy, err := s.queries.GetVoiceMediaPolicyForAccount(ctx, store.GetVoiceMediaPolicyForAccountParams{
		AccountID:     accountID,
		TenantID:      row.TenantID,
		AuthSessionID: "",
	})
	if err != nil {
		return "", "", err
	}
	return row.TenantID, policy.ActorID, nil
}

func evaluateSpeechResolution(
	settings Settings,
	computers []store.ListOwnedLocalSpeechComputersRow,
	tenantID, actorID string,
	sonioxConfigured, localSpeech bool,
	localASRURL string,
	now time.Time,
) SpeechResolution {
	if !localSpeech {
		// A local choice saved while local speech was on falls back to cloud
		// Soniox like auto, so it never leaves the caller without
		// transcription.
		computers, localASRURL = nil, ""
		if settings.SpeechProvider == SpeechProviderLocal {
			settings.SpeechProvider = SpeechProviderAuto
		}
	}
	res := SpeechResolution{
		Settings:             settings,
		ActiveSpeechProvider: "none",
	}

	preferredComputerID := ""
	if settings.LocalComputerID != nil {
		preferredComputerID = *settings.LocalComputerID
	}
	preferredModelID := ""
	if settings.LocalModelID != nil {
		preferredModelID = *settings.LocalModelID
	}

	var chosenComputerID, chosenModelID string
	var chosenSnapshot speechSnapshotSummary
	for _, computer := range computers {
		if !computerIsOnline(computer.Status, computer.LastSeenAt, now) || len(computer.SpeechSnapshot) == 0 {
			continue
		}
		var snap speechSnapshotSummary
		if err := json.Unmarshal(computer.SpeechSnapshot, &snap); err != nil || !snap.Available {
			continue
		}
		res.LocalSpeechAvailable = true
		if preferredComputerID != "" && computer.ComputerID != preferredComputerID {
			continue
		}
		modelID := pickDownloadedSpeechModel(snap, preferredModelID)
		if modelID == "" {
			continue
		}
		if chosenComputerID == "" {
			chosenComputerID = computer.ComputerID
			chosenModelID = modelID
			chosenSnapshot = snap
		}
	}

	if chosenComputerID != "" {
		res.LocalSpeechReady = true
	} else if strings.TrimSpace(localASRURL) != "" {
		// Headless server-level override allows local speech without an enrolled Computer.
		res.LocalSpeechAvailable = true
		res.LocalSpeechReady = true
		chosenModelID = preferredModelID
		if chosenModelID == "" {
			chosenModelID = "default"
		}
	}

	explicitLocalModel := preferredModelID != ""
	switch settings.SpeechProvider {
	case SpeechProviderLocal:
		if res.LocalSpeechReady {
			res.ActiveSpeechProvider = "local"
		}
	case SpeechProviderCloud:
		if sonioxConfigured {
			res.ActiveSpeechProvider = "cloud"
		}
	default:
		// Downloading a local speech model must not silently take over from a
		// configured Soniox key until the user explicitly selects a local model.
		if res.LocalSpeechReady && (!sonioxConfigured || explicitLocalModel) {
			res.ActiveSpeechProvider = "local"
		} else if sonioxConfigured {
			res.ActiveSpeechProvider = "cloud"
		}
	}

	useGPU := settings.UseGPU
	keepLoaded := DefaultVoiceKeepLoadedSeconds
	switch res.ActiveSpeechProvider {
	case "local":
		res.PreloadLocalSpeech = chosenComputerID != "" && chosenSnapshot.canPreloadSpeech(now)
		res.Dispatch = &voicemedia.SpeechDispatchConfig{
			Provider:          "local",
			ComputerID:        chosenComputerID,
			ModelID:           chosenModelID,
			Language:          settings.Language,
			UseGPU:            &useGPU,
			KeepLoadedSeconds: &keepLoaded,
			TenantID:          tenantID,
			OwnerActorID:      actorID,
		}
	case "cloud":
		res.Dispatch = &voicemedia.SpeechDispatchConfig{
			Provider: "cloud",
			Language: settings.Language,
		}
	}
	return res
}

// A Computer has a single speech worker. Never preempt a load or switch
// a resident model just to warm up a Meeting. An idle unload need not
// publish a new snapshot, so a loaded report is only a hint for one TTL.
func (s speechSnapshotSummary) canPreloadSpeech(now time.Time) bool {
	for _, model := range s.Models {
		switch model.State {
		case "loading":
			return false
		case "loaded":
			observed, err := time.Parse(time.RFC3339Nano, s.ObservedAt)
			if err != nil || now.Sub(observed) < DefaultVoiceKeepLoadedSeconds*time.Second {
				return false
			}
		}
	}
	return true
}

func computerIsOnline(status string, lastSeen pgtype.Timestamptz, now time.Time) bool {
	if status != "online" || !lastSeen.Valid {
		return false
	}
	t := lastSeen.Time
	return !t.After(now) && now.Sub(t) <= agentregistry.LocalComputerObservationFreshness
}

func speechModelDownloaded(state string) bool {
	return state == "idle" || state == "loading" || state == "loaded"
}

func pickDownloadedSpeechModel(snap speechSnapshotSummary, preferredModelID string) string {
	usable := func(id, state string) bool {
		return speechModelDownloaded(state) && !RetiredLocalModel(id)
	}
	if preferredModelID != "" {
		for _, m := range snap.Models {
			if m.ID == preferredModelID && usable(m.ID, m.State) {
				return m.ID
			}
		}
		return ""
	}
	if snap.Config != nil && snap.Config.ModelID != nil && *snap.Config.ModelID != "" {
		for _, m := range snap.Models {
			if m.ID == *snap.Config.ModelID && usable(m.ID, m.State) {
				return m.ID
			}
		}
	}
	for _, m := range snap.Models {
		if usable(m.ID, m.State) {
			return m.ID
		}
	}
	return ""
}

func evaluateLocalTtsDispatch(
	settings Settings,
	computers []store.ListOwnedLocalSpeechComputersRow,
	ttsSnapshots map[string][]byte,
	tenantID, actorID string,
	now time.Time,
) *voicemedia.TtsDispatchConfig {
	if settings.TtsEngine != TtsEngineLocal {
		return nil
	}
	preferredComputerID := ""
	if settings.LocalComputerID != nil {
		preferredComputerID = *settings.LocalComputerID
	}
	preferredModelID := ""
	if settings.TtsModelID != nil {
		preferredModelID = *settings.TtsModelID
	}

	// Dispatch only to a Computer with a downloaded model to speak with;
	// without one the worker would publish a reply track and warm a model
	// that cannot load.
	var chosenComputerID, chosenModelID string
	var chosenSnap speechSnapshotSummary
	for _, computer := range computers {
		if !computerIsOnline(computer.Status, computer.LastSeenAt, now) {
			continue
		}
		if preferredComputerID != "" && computer.ComputerID != preferredComputerID {
			continue
		}
		rawSnap := ttsSnapshots[computer.ComputerID]
		if len(rawSnap) == 0 {
			continue
		}
		var snap speechSnapshotSummary
		if err := json.Unmarshal(rawSnap, &snap); err != nil || !snap.Available {
			continue
		}
		modelID := pickDownloadedSpeechModel(snap, preferredModelID)
		if modelID != "" {
			chosenComputerID = computer.ComputerID
			chosenModelID = modelID
			chosenSnap = snap
			break
		}
	}
	if chosenComputerID == "" {
		return nil
	}
	useGPU := settings.UseGPU
	keepLoaded := DefaultVoiceKeepLoadedSeconds
	speed := settings.TtsSpeed
	cfg := &voicemedia.TtsDispatchConfig{
		Engine:            TtsEngineLocal,
		ComputerID:        chosenComputerID,
		ModelID:           chosenModelID,
		Speed:             &speed,
		UseGPU:            &useGPU,
		KeepLoadedSeconds: &keepLoaded,
		TenantID:          tenantID,
		OwnerActorID:      actorID,
	}
	// Validate the saved voice against the chosen model's advertised voices
	// when the snapshot lists them; snapshots without voice lists only keep a
	// voice saved alongside an explicit or matching configured model.
	if settings.TtsVoice != nil {
		voice := *settings.TtsVoice
		voiceAllowed := modelHasVoice(chosenSnap, chosenModelID, voice) ||
			(preferredModelID != "" && !modelListsVoices(chosenSnap, chosenModelID))
		if !isRetiredVoiceForModel(chosenModelID, voice) && voiceAllowed {
			cfg.Voice = voice
		}
	}
	if cfg.Voice == "" {
		cfg.Voice = firstAllowedVoice(chosenSnap, chosenModelID)
	}
	return cfg
}

// SupportsCascadedLiveTts reports whether a resolved TTS dispatch target can
// synthesize Cascaded Live replies onto the LiveKit reply audio track.
func SupportsCascadedLiveTts(tts *voicemedia.TtsDispatchConfig) bool {
	return tts != nil && tts.Engine == TtsEngineLocal
}
