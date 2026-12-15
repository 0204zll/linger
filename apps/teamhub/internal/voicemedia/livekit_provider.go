package voicemedia

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/twitchtv/twirp"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type LiveKitConfig struct {
	APIURL          string
	PublicURL       string
	APIKey          string
	APISecret       string
	CredentialTTL   time.Duration
	SegmentDuration uint32
	StartTimeout    time.Duration
	StopTimeout     time.Duration
}

// LiveKitProvider owns the LiveKit Room, the Voice Runtime dispatch, and the
// recording directive. Voice Runtime records Capture media itself: TeamHub
// names the epoch to record in the Room metadata and observes the recorder
// reports it stores through the Voice Runtime API.
type LiveKitProvider struct {
	cfg      LiveKitConfig
	epochs   recordingEpochs
	rooms    *lksdk.RoomServiceClient
	dispatch *lksdk.AgentDispatchClient
	now      func() time.Time
	poll     time.Duration
}

const voiceRuntimeAgentName = "linger-voice-runtime"

// voiceRecorderAgentName is the separate Voice Runtime worker that records
// Capture media, so recording never shares an ASR job process.
const voiceRecorderAgentName = "linger-voice-recorder"

// recordingEpochs reads the recorder reports Voice Runtime stores for an epoch.
type recordingEpochs interface {
	GetVoiceMediaEpochByStagingPrefix(context.Context, string) (store.VoiceMediaEpoch, error)
}

func NewLiveKitProvider(cfg LiveKitConfig, pool *pgxpool.Pool) (*LiveKitProvider, error) {
	if err := validateLiveKitConfig(&cfg); err != nil {
		return nil, err
	}
	return &LiveKitProvider{
		cfg:      cfg,
		epochs:   store.New(pool),
		rooms:    lksdk.NewRoomServiceClient(cfg.APIURL, cfg.APIKey, cfg.APISecret),
		dispatch: lksdk.NewAgentDispatchServiceClient(cfg.APIURL, cfg.APIKey, cfg.APISecret),
		now:      time.Now, poll: 200 * time.Millisecond,
	}, nil
}

func validateLiveKitConfig(cfg *LiveKitConfig) error {
	for name, value := range map[string]string{
		"API URL": cfg.APIURL, "public URL": cfg.PublicURL, "API key": cfg.APIKey, "API secret": cfg.APISecret,
	} {
		if strings.TrimSpace(value) == "" {
			return fmt.Errorf("LiveKit %s is required", name)
		}
	}
	for _, raw := range []string{cfg.APIURL, cfg.PublicURL} {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Host == "" {
			return errors.New("LiveKit URLs must be absolute")
		}
	}
	if cfg.CredentialTTL <= 0 {
		cfg.CredentialTTL = 10 * time.Minute
	}
	if cfg.SegmentDuration == 0 {
		cfg.SegmentDuration = 2
	}
	if cfg.StartTimeout <= 0 {
		cfg.StartTimeout = 15 * time.Second
	}
	if cfg.StopTimeout <= 0 {
		cfg.StopTimeout = 30 * time.Second
	}
	return nil
}

func (p *LiveKitProvider) EnsureSession(ctx context.Context, session providerSession) error {
	if !session.RequirePublisher {
		if _, err := p.rooms.CreateRoom(ctx, &livekit.CreateRoomRequest{
			Name: session.RoomName, EmptyTimeout: 300, DepartureTimeout: 10, MaxParticipants: 8,
		}); err != nil {
			return err
		}
	}
	participants, err := p.rooms.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: session.RoomName})
	if session.RequirePublisher && isLiveKitNotFound(err) {
		return errPublisherAbsent
	}
	if err != nil {
		return err
	}
	participantIdentities := make(map[string]struct{}, len(participants.Participants))
	for _, participant := range participants.Participants {
		if participant != nil && participant.Identity != "" && participant.State == livekit.ParticipantInfo_ACTIVE {
			participantIdentities[participant.Identity] = struct{}{}
		}
	}
	if session.RequirePublisher {
		if _, present := participantIdentities[session.ParticipantIdentity]; !present {
			return errPublisherAbsent
		}
	}
	dispatches, err := p.dispatch.ListDispatch(ctx, &livekit.ListAgentDispatchRequest{Room: session.RoomName})
	if err != nil {
		return err
	}
	metadata := voiceRuntimeDispatchMetadata(session.CreatedAt, session.Purpose, session.SpeechConfig)
	agentName, err := voiceDispatchAgent(session.Purpose, session.SpeechConfig)
	if err != nil {
		return err
	}
	if err = p.ensureAgentDispatch(ctx, session.RoomName, agentName, dispatches.AgentDispatches, metadata, participantIdentities, session.LastInputStartedAt); err != nil {
		return err
	}
	if session.Purpose != "" && session.Purpose != PurposeHardwareControl {
		return nil
	}
	// Only hardware Captures are recorded. The recorder consumes no ASR input,
	// so it keeps the initial join grace rather than the ASR input evidence.
	return p.ensureAgentDispatch(ctx, session.RoomName, voiceRecorderAgentName, dispatches.AgentDispatches, metadata, participantIdentities, time.Time{})
}

// Older Live workers default unknown engines to Grok. Give GPT-Live its
// own dispatch target so a rolling upgrade cannot route audio to xAI.
func voiceDispatchAgent(purpose string, speech json.RawMessage) (string, error) {
	if purpose != PurposeChatLive {
		return voiceRuntimeAgentName, nil
	}
	var config SpeechDispatchConfig
	if len(speech) != 0 {
		if err := json.Unmarshal(speech, &config); err != nil {
			return "", fmt.Errorf("decode Live dispatch config: %w", err)
		}
	}
	switch config.LiveEngine {
	case "", LiveEngineXAI, LiveEngineCascaded:
		return "linger-live-runtime", nil
	case LiveEngineOpenAI:
		return "linger-openai-live-runtime", nil
	default:
		return "", errors.New("unknown Live dispatch engine")
	}
}

func (p *LiveKitProvider) ensureAgentDispatch(
	ctx context.Context,
	roomName, agent string,
	dispatches []*livekit.AgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) error {
	if hasVoiceRuntimeDispatch(agent, dispatches, metadata, participantIdentities, lastInputStartedAt) {
		return nil
	}
	for _, dispatchID := range staleVoiceRuntimeDispatches(agent, dispatches, metadata, participantIdentities, lastInputStartedAt) {
		_, deleteErr := p.dispatch.DeleteDispatch(ctx, &livekit.DeleteAgentDispatchRequest{
			DispatchId: dispatchID,
			Room:       roomName,
		})
		if deleteErr != nil && !isLiveKitNotFound(deleteErr) {
			return deleteErr
		}
	}
	_, err := p.dispatch.CreateDispatch(ctx, &livekit.CreateAgentDispatchRequest{
		Room: roomName, AgentName: agent, Metadata: metadata,
	})
	return err
}

func voiceRuntimeDispatchMetadata(createdAt time.Time, purpose string, speechConfig json.RawMessage) string {
	if purpose == "" {
		purpose = PurposeHardwareControl
	}
	encoded, _ := json.Marshal(struct {
		VoiceSessionCreatedAt string          `json:"voice_session_created_at"`
		VoicePurpose          string          `json:"voice_purpose"`
		Speech                json.RawMessage `json:"speech,omitempty"`
	}{VoiceSessionCreatedAt: createdAt.UTC().Format(time.RFC3339Nano), VoicePurpose: purpose, Speech: speechConfig})
	return string(encoded)
}

func (p *LiveKitProvider) CommitDictationTurn(ctx context.Context, session providerSession, requestID string) error {
	if session.Purpose != PurposeChatDictation {
		return ErrCaptureConflict
	}
	data, err := json.Marshal(httpapi.VoiceDictationCommitRequest{RequestId: requestID})
	if err != nil {
		return err
	}
	topic := "linger.voice.dictation.commit"
	_, err = p.rooms.SendData(ctx, &livekit.SendDataRequest{
		Room: session.RoomName, Data: data, Kind: livekit.DataPacket_RELIABLE, Topic: &topic,
	})
	return err
}

type publisherPhoneIDKey struct{}

// WithPublisherPhoneID binds a Paired Phone ID into the context so publisher
// LiveKit grants issued for a phone carry that device identity to the Voice
// Bridge.
func WithPublisherPhoneID(ctx context.Context, phoneID string) context.Context {
	if phoneID == "" {
		return ctx
	}
	return context.WithValue(ctx, publisherPhoneIDKey{}, phoneID)
}

func publisherPhoneID(ctx context.Context) string {
	id, _ := ctx.Value(publisherPhoneIDKey{}).(string)
	return id
}

func (p *LiveKitProvider) IssuePublisherGrant(
	ctx context.Context,
	session providerSession,
	generation int64,
) (PublisherGrant, error) {
	// Live and interactive Voice Mode dictation subscribe to the runtime's reply
	// audio track and exchange control packets over the room's data channel;
	// hardware_control recording sessions remain strictly publish-only.
	interactive := session.Purpose == PurposeChatLive || session.Purpose == PurposeChatDictation
	canPublish, canSubscribe, canPublishData := true, interactive, interactive
	grant := &auth.VideoGrant{
		RoomJoin: true, Room: session.RoomName,
		CanPublish: &canPublish, CanSubscribe: &canSubscribe, CanPublishData: &canPublishData,
		CanPublishSources: []string{"microphone"},
	}
	attributes := map[string]string{
		"linger.voice_generation": strconv.FormatInt(generation, 10),
		"linger.voice_purpose":    session.Purpose,
	}
	if phoneID := publisherPhoneID(ctx); phoneID != "" {
		attributes["linger.voice_phone_id"] = phoneID
	}
	token, err := auth.NewAccessToken(p.cfg.APIKey, p.cfg.APISecret).
		SetIdentity(session.ParticipantIdentity).
		SetValidFor(p.cfg.CredentialTTL).
		SetAttributes(attributes).
		SetVideoGrant(grant).
		ToJWT()
	if err != nil {
		return PublisherGrant{}, err
	}
	return PublisherGrant{
		Endpoint: p.cfg.PublicURL, Credential: token,
		ExpiresAt: p.now().Add(p.cfg.CredentialTTL), Generation: generation,
	}, nil
}

// RuntimeInputStatus reads live readiness and ASR failure attributes from the
// active Voice Runtime agent participant for one publisher generation.
func (p *LiveKitProvider) RuntimeInputStatus(ctx context.Context, session providerSession, generation int64) (RuntimeInputStatus, error) {
	if generation <= 0 {
		return RuntimeInputStatus{}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	participants, err := p.rooms.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: session.RoomName})
	if isLiveKitNotFound(err) {
		return RuntimeInputStatus{}, nil
	}
	if err != nil {
		return RuntimeInputStatus{}, err
	}
	generationStr := strconv.FormatInt(generation, 10)
	publisherTracks := make(map[string]bool)
	for _, participant := range participants.Participants {
		if participant == nil || participant.State != livekit.ParticipantInfo_ACTIVE || participant.Identity != session.ParticipantIdentity ||
			participant.Attributes["linger.voice_generation"] != generationStr {
			continue
		}
		for _, track := range participant.Tracks {
			if track != nil && track.Sid != "" && track.Source == livekit.TrackSource_MICROPHONE {
				publisherTracks[track.Sid] = true
			}
		}
	}
	var failureCode string
	var failureTerminal bool
	for _, participant := range participants.Participants {
		if participant == nil || participant.State != livekit.ParticipantInfo_ACTIVE || participant.Kind != livekit.ParticipantInfo_AGENT {
			continue
		}
		if len(publisherTracks) > 0 {
			readyAt, timestampErr := strconv.ParseInt(participant.Attributes["linger.voice_ready_at"], 10, 64)
			age := p.now().Sub(time.UnixMilli(readyAt))
			if timestampErr == nil && readyAt > 0 && age >= -time.Second && age < 5*time.Second {
				ready, readyErr := strconv.ParseInt(participant.Attributes["linger.voice_ready_generation"], 10, 64)
				if readyErr == nil && ready == generation && publisherTracks[participant.Attributes["linger.voice_ready_track"]] {
					return RuntimeInputStatus{InputReadyGeneration: ready}, nil
				}
			}
		}
		if code, terminal := agentAsrFailure(participant.Attributes, generationStr); code != "" {
			if failureCode == "" || (terminal && !failureTerminal) {
				failureCode = code
				failureTerminal = terminal
			}
		}
	}
	return RuntimeInputStatus{
		RuntimeFailureCode:     failureCode,
		RuntimeFailureTerminal: failureTerminal,
	}, nil
}

func agentAsrFailure(attributes map[string]string, generationStr string) (string, bool) {
	if code := strings.TrimSpace(attributes["linger.voice_asr_failure_code"]); code != "" &&
		attributes["linger.voice_asr_failure_generation"] == generationStr {
		if len(code) > 128 {
			code = code[:128]
		}
		return code, attributes["linger.voice_asr_failure_terminal"] == "true"
	}
	if code := strings.TrimSpace(attributes["linger.voice_dictation_failure_code"]); code != "" &&
		attributes["linger.voice_dictation_failure_generation"] == generationStr {
		if len(code) > 128 {
			code = code[:128]
		}
		return code, true
	}
	return "", false
}

func (p *LiveKitProvider) RevokePublisher(ctx context.Context, session providerSession) error {
	_, err := p.rooms.DeleteRoom(ctx, &livekit.DeleteRoomRequest{
		Room: session.RoomName,
	})
	if isLiveKitNotFound(err) {
		return nil
	}
	return err
}

// DisconnectPublisher removes only the human publisher from the LiveKit Room so
// recorder and ASR workers can finish draining after Stop without deleting the
// Room prematurely.
func (p *LiveKitProvider) DisconnectPublisher(ctx context.Context, session providerSession) error {
	_, err := p.rooms.RemoveParticipant(ctx, &livekit.RoomParticipantIdentity{
		Room:     session.RoomName,
		Identity: session.ParticipantIdentity,
	})
	if isLiveKitNotFound(err) {
		return nil
	}
	return err
}

func hasVoiceRuntimeDispatch(
	agent string,
	dispatches []*livekit.AgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) bool {
	for _, dispatch := range dispatches {
		if activeVoiceRuntimeDispatch(agent, dispatch, metadata, participantIdentities, lastInputStartedAt) {
			return true
		}
	}
	return false
}

func activeVoiceRuntimeDispatch(
	agent string,
	dispatch *livekit.AgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) bool {
	if dispatch == nil || dispatch.AgentName != agent || dispatch.Metadata != metadata {
		return false
	}
	state := dispatch.State
	if state == nil || len(state.Jobs) == 0 {
		return dispatchAwaitingAssignment(state, unassignedDispatchGrace)
	}
	for _, job := range state.Jobs {
		if job == nil || job.State == nil || job.State.Status == livekit.JobStatus_JS_PENDING {
			if dispatchAwaitingAssignment(state, time.Minute) {
				return true
			}
			continue
		}
		if job.State.Status == livekit.JobStatus_JS_RUNNING {
			if job.State.ParticipantIdentity == "" {
				if dispatchAwaitingAssignment(state, time.Minute) {
					return true
				}
				continue
			}
			if _, ok := participantIdentities[job.State.ParticipantIdentity]; ok {
				return true
			}
			// A job that already consumed input is no longer eligible for initial join grace.
			startedAt := time.Unix(0, job.State.StartedAt)
			age := time.Since(startedAt)
			joined := !lastInputStartedAt.IsZero() && !lastInputStartedAt.Before(startedAt)
			if !joined && job.State.StartedAt > 0 && age >= -5*time.Second && age < time.Minute {
				return true
			}
		}
	}
	return false
}

// unassignedDispatchGrace bounds how long a dispatch may hold no job at all.
// LiveKit appends a job once a registered worker accepts it, which takes at
// most its 10 s assignment timeout. A job-less dispatch older than that was
// dropped because no worker was available, and a worker that registers later
// is not offered it, so the reconcile loop recreates it. Keeping this short
// lets a restarted worker get the job back within seconds of registering.
const unassignedDispatchGrace = 15 * time.Second

// dispatchAwaitingAssignment reports whether a dispatch without a joined job
// is still young enough to keep waiting for a worker.
func dispatchAwaitingAssignment(state *livekit.AgentDispatchState, grace time.Duration) bool {
	if state == nil || state.CreatedAt <= 0 {
		return false
	}
	age := time.Since(time.Unix(0, state.CreatedAt))
	return age >= -5*time.Second && age < grace
}

func staleVoiceRuntimeDispatches(
	agent string,
	dispatches []*livekit.AgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) []string {
	stale := make([]string, 0, len(dispatches))
	for _, dispatch := range dispatches {
		if dispatch != nil && dispatch.AgentName == agent &&
			!activeVoiceRuntimeDispatch(agent, dispatch, metadata, participantIdentities, lastInputStartedAt) && dispatch.Id != "" {
			stale = append(stale, dispatch.Id)
		}
	}
	return stale
}

// isLiveKitNotFound reads the structured error code only. The LiveKit client
// surfaces a plain Twirp error, or a gRPC status when the response carries
// error details.
func isLiveKitNotFound(err error) bool {
	if err == nil {
		return false
	}
	var twirpErr twirp.Error
	if errors.As(err, &twirpErr) {
		return twirpErr.Code() == twirp.NotFound
	}
	return status.Code(err) == codes.NotFound
}

// recordingDirective is the Room metadata Voice Runtime follows: while it names
// an epoch, the runtime records that epoch's staging prefix. TeamHub is the
// only metadata writer.
type recordingDirective struct {
	Recording *recordingDirectiveEpoch `json:"recording,omitempty"`
}

type recordingDirectiveEpoch struct {
	StagingPrefix  string `json:"staging_prefix"`
	SegmentSeconds uint32 `json:"segment_seconds"`
}

func (p *LiveKitProvider) StartCapture(ctx context.Context, capture providerCapture) (providerObservation, error) {
	started := time.Now()
	if err := p.setRecordingDirective(ctx, capture.RoomName, &recordingDirectiveEpoch{
		StagingPrefix: capture.StagingPrefix, SegmentSeconds: p.cfg.SegmentDuration,
	}); err != nil {
		slog.WarnContext(ctx, "voice recording start failed", "phase", "directive", "error_code", providerFailureCode(err), "capture_session_id", capture.CaptureSessionID)
		return providerObservation{}, err
	}
	observation, err := p.waitForRecorderStart(ctx, capture)
	if err != nil {
		slog.WarnContext(ctx, "voice recording start failed", "phase", "activation", "error_code", providerFailureCode(err), "capture_session_id", capture.CaptureSessionID, "elapsed_ms", time.Since(started).Milliseconds())
	}
	return observation, err
}

func providerFailureCode(err error) string {
	var rpcError twirp.Error
	if errors.As(err, &rpcError) {
		return string(rpcError.Code())
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "deadline_exceeded"
	}
	if errors.Is(err, context.Canceled) {
		return "canceled"
	}
	return "provider_failed"
}

func (p *LiveKitProvider) ObserveCapture(ctx context.Context, capture providerCapture) (providerObservation, error) {
	epoch, err := p.epochs.GetVoiceMediaEpochByStagingPrefix(ctx, capture.StagingPrefix)
	if errors.Is(err, pgx.ErrNoRows) {
		return providerObservation{State: "unknown", Missing: true}, nil
	}
	if err != nil {
		return providerObservation{}, err
	}
	return observationFromRecorder(epoch, p.now()), nil
}

// StopCapture withdraws the directive. The recorder seals its playlist and
// reports available; the next reconciliation observes that.
func (p *LiveKitProvider) StopCapture(ctx context.Context, capture providerCapture) (providerObservation, error) {
	requestCtx, cancel := context.WithTimeout(ctx, p.cfg.StopTimeout)
	defer cancel()
	current, err := p.recordingDirective(requestCtx, capture.RoomName)
	if err != nil && !isLiveKitNotFound(err) {
		return providerObservation{}, err
	}
	// A recovery epoch may already own the directive; never clear its recording.
	if err == nil && current.Recording != nil && current.Recording.StagingPrefix == capture.StagingPrefix {
		if err = p.setRecordingDirective(requestCtx, capture.RoomName, nil); err != nil {
			return providerObservation{}, err
		}
	}
	observation, err := p.ObserveCapture(ctx, capture)
	if err != nil {
		return providerObservation{}, err
	}
	if observation.State == "active" {
		observation.State = "sealing"
	}
	return observation, nil
}

func (p *LiveKitProvider) recordingDirective(ctx context.Context, roomName string) (recordingDirective, error) {
	response, err := p.rooms.ListRooms(ctx, &livekit.ListRoomsRequest{Names: []string{roomName}})
	if err != nil {
		return recordingDirective{}, err
	}
	if len(response.Rooms) == 0 {
		return recordingDirective{}, twirp.NotFoundError("room does not exist")
	}
	var directive recordingDirective
	if raw := response.Rooms[0].Metadata; raw != "" {
		if err := json.Unmarshal([]byte(raw), &directive); err != nil {
			return recordingDirective{}, fmt.Errorf("voice Room metadata is invalid: %w", err)
		}
	}
	return directive, nil
}

func (p *LiveKitProvider) setRecordingDirective(ctx context.Context, roomName string, epoch *recordingDirectiveEpoch) error {
	encoded, err := json.Marshal(recordingDirective{Recording: epoch})
	if err != nil {
		return err
	}
	_, err = p.rooms.UpdateRoomMetadata(ctx, &livekit.UpdateRoomMetadataRequest{Room: roomName, Metadata: string(encoded)})
	return err
}

func (p *LiveKitProvider) waitForRecorderStart(ctx context.Context, capture providerCapture) (providerObservation, error) {
	deadlineCtx, cancel := context.WithTimeout(ctx, p.cfg.StartTimeout)
	defer cancel()
	last := providerObservation{State: "unknown", Missing: true}
	for {
		observation, err := p.ObserveCapture(deadlineCtx, capture)
		if err != nil {
			return last, err
		}
		last = observation
		if observation.State == "active" && !observation.StartedAt.IsZero() {
			return observation, nil
		}
		if observation.State == "failed" {
			return observation, errors.New("voice recorder failed")
		}
		select {
		case <-deadlineCtx.Done():
			return last, deadlineCtx.Err()
		case <-time.After(p.poll):
		}
	}
}

// observationFromRecorder maps the recorder reports. An epoch the recorder has
// not reported on is absent: recovery starts it and a finalizing epoch without
// media expires.
// A recording recorder reports after every uploaded segment. One silent for
// this long was killed without reporting, so it can no longer seal its epoch.
const recorderLostAfter = 20 * time.Second

func observationFromRecorder(epoch store.VoiceMediaEpoch, now time.Time) providerObservation {
	observation := providerObservation{State: "unknown", Missing: true, EgressID: epoch.StagingPrefix}
	if epoch.RecorderState.Valid {
		observation.Missing = false
	}
	switch epoch.RecorderState.String {
	case "active":
		observation.State = "active"
		if epoch.RecorderReportedAt.Valid && now.Sub(epoch.RecorderReportedAt.Time) > recorderLostAfter {
			observation.State = "failed"
		}
	case "available":
		observation.State = "available"
		observation.PlaylistObjectKey = epoch.StagingPrefix + ".m3u8"
	case "failed":
		observation.State = "failed"
	}
	if epoch.RecorderStartedAt.Valid {
		observation.StartedAt = epoch.RecorderStartedAt.Time
	}
	if epoch.RecorderArchivedThroughMs.Valid {
		observation.ArchivedThroughMS = epoch.RecorderArchivedThroughMs.Int64
	}
	return observation
}
