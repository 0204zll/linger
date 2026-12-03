package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureLocalVoiceTts in runner.welcome's service_features says the
// Agent Service accepts runner.local_tts snapshots and sends local_tts_action /
// local_tts_synthesize / local_tts_stream commands.
const serviceFeatureLocalVoiceTts = "local_voice_tts"

// LocalTtsLibrary runs localmodels tts actions and loopback TTS synthesis on
// this Computer.
type LocalTtsLibrary interface {
	Act(ctx context.Context, action localmodels.TtsAction, deadline time.Time) (refusal *wire.LocalTtsActionRefusal, answered bool)
	Refresh(ctx context.Context) wire.LocalTtsSnapshot
	Synthesize(ctx context.Context, req localmodels.TtsSynthesizeRequest) (localmodels.TtsSynthesizeResult, error)
}

// LocalTtsStreamer is an optional extension of LocalTtsLibrary that streams
// mono PCM16 chunks as soon as the loopback TTS sidecar emits them.
type LocalTtsStreamer interface {
	SynthesizeStream(
		ctx context.Context,
		req localmodels.TtsSynthesizeRequest,
		onChunk func(meta localmodels.TtsStreamMeta, pcm []byte) error,
	) (localmodels.TtsStreamResult, error)
}

func (d *Daemon) refreshLocalTts(ctx context.Context) {
	if d.localTts == nil {
		return
	}
	go d.localTts.Refresh(ctx)
}

// PublishLocalTts sends one runner.local_tts snapshot on the live connection
// when its Agent Service announced local_voice_tts.
func (d *Daemon) PublishLocalTts(snapshot wire.LocalTtsSnapshot) {
	d.localTtsMu.Lock()
	defer d.localTtsMu.Unlock()
	d.connectionMu.Lock()
	stream := d.localTtsStream
	d.connectionMu.Unlock()
	if stream == nil {
		return
	}
	d.localTtsRevision++
	sentAt := time.Now().UTC()
	frame := wire.RunnerLocalTts{
		Type:            wire.TypeRunnerLocalTts,
		ProtocolVersion: d.protocolVersion,
		RunnerID:        d.computerID,
		SentAt:          sentAt.Format(time.RFC3339Nano),
		Revision:        d.localTtsRevision,
		LocalTts:        snapshot,
	}
	payload, err := json.Marshal(frame)
	if err == nil {
		err = stream.Send(context.Background(), protocol.Event{
			Type:            protocol.EventLocalTts,
			ProtocolVersion: d.protocolVersion,
			RunnerID:        d.computerID,
			Revision:        d.localTtsRevision,
			SentAt:          sentAt,
			Payload:         payload,
		})
	}
	if err != nil {
		slog.Warn("local_tts.snapshot_not_sent", "revision", d.localTtsRevision, "error", err)
	}
}

func (d *Daemon) acceptsLocalTts(stream transport.Stream) bool {
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	return d.localTtsStream != nil && d.localTtsStream == stream
}

func (d *Daemon) handleLocalTtsActionCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalTtsActionExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local TTS action command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local TTS action expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_tts.command_expired", "action", request.Action, "model", request.ModelID)
		return nil
	}
	action := localmodels.TtsAction{
		Name:              request.Action,
		Model:             request.ModelID,
		Voice:             request.Voice,
		Speed:             request.Speed,
		ResponseFormat:    request.ResponseFormat,
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		Language:          request.Language,
		IncludeGPUEngine:  request.IncludeGpuEngine,
	}
	var refusal *wire.LocalTtsActionRefusal
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		slog.Warn("local_tts.command_rejected", "reason", "owner", "action", request.Action)
		refusal = &wire.LocalTtsActionRefusal{Code: localmodels.CodeToolFailed, Detail: "the command does not name this Computer's owner"}
	case !validLocalTtsActionCommand(action):
		slog.Warn("local_tts.command_rejected", "reason", "shape", "action", request.Action)
		refusal = &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN", Detail: "the command names no valid TTS action"}
	case !d.acceptsLocalTts(stream):
		slog.Warn("local_tts.command_rejected", "reason", "service_features", "action", request.Action)
		refusal = &wire.LocalTtsActionRefusal{Code: localmodels.CodeToolFailed, Detail: "the Agent Service did not announce local_voice_tts on this connection"}
	case d.localTts == nil:
		refusal = &wire.LocalTtsActionRefusal{Code: localmodels.CodeToolNotInstalled}
	default:
		slog.Info("local_tts.command_received", "action", action.Name, "model", action.Model)
		var answered bool
		refusal, answered = d.localTts.Act(ctx, action, expiresAt)
		if !answered {
			slog.Info("local_tts.answer_missed_deadline", "action", action.Name, "model", action.Model)
			return nil
		}
	}
	route := protocol.EventCapabilityLocalTtsActionAccepted
	var frame any = wire.CapabilityLocalTtsActionAccepted{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalTtsAction,
		Action:          request.Action,
		ModelID:         request.ModelID,
		Outcome:         wire.OutcomeAccepted,
	}
	if refusal != nil {
		route = protocol.EventCapabilityLocalTtsActionRefused
		frame = wire.CapabilityLocalTtsActionRefused{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalTtsAction,
			Action:          request.Action,
			ModelID:         request.ModelID,
			Refusal:         *refusal,
			Outcome:         wire.OutcomeRefused,
		}
		slog.Info("local_tts.command_refused", "action", action.Name, "model", action.Model, "code", refusal.Code)
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            route,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func (d *Daemon) handleLocalTtsSynthesizeCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalTtsSynthesizeExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local TTS synthesize command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local TTS synthesize expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_tts.synthesize_expired", "command_id", request.CommandID)
		return nil
	}

	sendFailed := func(code, message string, retryable bool) error {
		retryFlag := retryable
		frame := wire.CapabilityLocalTtsSynthesizeFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalTtsSynthesize,
			Outcome:         wire.OutcomeFailed,
			ErrorCode:       code,
			ErrorMessage:    message,
			Retryable:       &retryFlag,
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityLocalTtsSynthesizeFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("OWNER_MISMATCH", "the command does not name this Computer's owner", false)
	case !d.acceptsLocalTts(stream):
		return sendFailed("LOCAL_VOICE_TTS_UNSUPPORTED", "the Agent Service did not announce local_voice_tts on this connection", false)
	case d.localTts == nil:
		return sendFailed(localmodels.CodeToolNotInstalled, "localmodels tool is not installed", false)
	case strings.TrimSpace(request.Input) == "":
		return sendFailed("INVALID_INPUT", "input text is required", false)
	}

	runCtx, cancel := context.WithDeadline(ctx, expiresAt)
	defer cancel()
	result, err := d.localTts.Synthesize(runCtx, localmodels.TtsSynthesizeRequest{
		Input:             request.Input,
		ModelID:           request.ModelID,
		Voice:             request.Voice,
		Speed:             request.Speed,
		ResponseFormat:    request.ResponseFormat,
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		Instructions:      request.Instructions,
	})
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) && !expiresAt.After(time.Now()) {
			return nil
		}
		var ttsErr *localmodels.TtsSynthesizeError
		if errors.As(err, &ttsErr) {
			return sendFailed(ttsErr.Code, ttsErr.Message, ttsErr.Retryable)
		}
		return sendFailed("SYNTHESIZE_FAILED", err.Error(), true)
	}
	frame := wire.CapabilityLocalTtsSynthesizeSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalTtsSynthesize,
		Outcome:         wire.OutcomeSucceeded,
		AudioWavBase64:  result.AudioWavBase64,
		ContentType:     result.ContentType,
		SampleRate:      result.SampleRate,
		DurationSeconds: result.DurationSeconds,
		Model:           result.Model,
		Voice:           result.Voice,
		RequestedDevice: result.RequestedDevice,
		EffectiveDevice: result.EffectiveDevice,
		FallbackReason:  result.FallbackReason,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalTtsSynthesizeSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func (d *Daemon) registerTtsStream(commandID string, cancel context.CancelFunc) {
	if commandID == "" || cancel == nil {
		return
	}
	d.ttsStreamsMu.Lock()
	if d.ttsStreams == nil {
		d.ttsStreams = make(map[string]context.CancelFunc)
	}
	if prev, exists := d.ttsStreams[commandID]; exists {
		prev()
	}
	d.ttsStreams[commandID] = cancel
	d.ttsStreamsMu.Unlock()
}

func (d *Daemon) unregisterTtsStream(commandID string) {
	if commandID == "" {
		return
	}
	d.ttsStreamsMu.Lock()
	delete(d.ttsStreams, commandID)
	d.ttsStreamsMu.Unlock()
}

func (d *Daemon) cancelAllTtsStreams() {
	d.ttsStreamsMu.Lock()
	cancels := make([]context.CancelFunc, 0, len(d.ttsStreams))
	for id, cancel := range d.ttsStreams {
		cancels = append(cancels, cancel)
		delete(d.ttsStreams, id)
	}
	d.ttsStreamsMu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (d *Daemon) startLocalTtsStreamCommand(ctx context.Context, stream transport.Stream, command protocol.Command) {
	streamCtx, cancel := context.WithCancel(ctx)
	d.registerTtsStream(command.CommandID, cancel)
	go func() {
		defer d.unregisterTtsStream(command.CommandID)
		defer cancel()
		if err := d.handleLocalTtsStreamCommand(ctx, streamCtx, stream, command); err != nil {
			slog.Warn("local_tts.stream_outcome_not_sent", "command_id", command.CommandID, "error", err)
		}
	}()
}

func (d *Daemon) handleLocalTtsStreamCommand(parentCtx, streamCtx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalTtsStreamExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local TTS stream command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local TTS stream expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_tts.stream_expired", "command_id", request.CommandID)
		return nil
	}

	sendFailed := func(code, message string, retryable bool) error {
		retryFlag := retryable
		frame := wire.CapabilityLocalTtsStreamFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalTtsStream,
			Outcome:         wire.OutcomeFailed,
			ErrorCode:       code,
			ErrorMessage:    message,
			Retryable:       &retryFlag,
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(parentCtx, protocol.Event{
			Type:            protocol.EventCapabilityLocalTtsStreamFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	var streamer LocalTtsStreamer
	if d.localTts != nil {
		streamer, _ = d.localTts.(LocalTtsStreamer)
	}
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("OWNER_MISMATCH", "the command does not name this Computer's owner", false)
	case !d.acceptsLocalTts(stream):
		return sendFailed("LOCAL_VOICE_TTS_UNSUPPORTED", "the Agent Service did not announce local_voice_tts on this connection", false)
	case d.localTts == nil:
		return sendFailed(localmodels.CodeToolNotInstalled, "localmodels tool is not installed", false)
	case streamer == nil:
		return sendFailed("LOCAL_TTS_STREAM_UNSUPPORTED", "local TTS backend does not support streaming PCM", false)
	case strings.TrimSpace(request.Input) == "":
		return sendFailed("INVALID_INPUT", "input text is required", false)
	}

	runCtx, cancel := context.WithDeadline(streamCtx, expiresAt)
	defer cancel()
	var seq uint64
	var sendErr error
	result, err := streamer.SynthesizeStream(runCtx, localmodels.TtsSynthesizeRequest{
		Input:             request.Input,
		ModelID:           request.ModelID,
		Voice:             request.Voice,
		Speed:             request.Speed,
		ResponseFormat:    "pcm",
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		Instructions:      request.Instructions,
	}, func(meta localmodels.TtsStreamMeta, pcm []byte) error {
		frame := wire.CapabilityLocalTtsStreamChunk{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeLocalTtsStreamChunk,
			Seq:             seq,
			SampleRate:      meta.SampleRate,
			PcmBase64:       base64.StdEncoding.EncodeToString(pcm),
		}
		if seq == 0 {
			frame.Model = meta.Model
			frame.Voice = meta.Voice
			frame.RequestedDevice = meta.RequestedDevice
			frame.EffectiveDevice = meta.EffectiveDevice
			frame.FallbackReason = meta.FallbackReason
		}
		seq++
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			sendErr = marshalErr
			return marshalErr
		}
		if err := stream.Send(runCtx, protocol.Event{
			Type:            protocol.EventCapabilityLocalTtsStreamChunk,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		}); err != nil {
			sendErr = err
			return err
		}
		return nil
	})
	if err != nil {
		if parentCtx.Err() != nil {
			return nil
		}
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) && !expiresAt.After(time.Now()) {
			return nil
		}
		if errors.Is(streamCtx.Err(), context.Canceled) || errors.Is(err, context.Canceled) {
			return sendFailed("STREAM_CANCELLED", "local TTS stream canceled", false)
		}
		if sendErr != nil {
			return sendErr
		}
		var ttsErr *localmodels.TtsSynthesizeError
		if errors.As(err, &ttsErr) {
			return sendFailed(ttsErr.Code, ttsErr.Message, ttsErr.Retryable)
		}
		return sendFailed("SYNTHESIZE_FAILED", err.Error(), true)
	}

	frame := wire.CapabilityLocalTtsStreamSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalTtsStream,
		Outcome:         wire.OutcomeSucceeded,
		SampleRate:      result.SampleRate,
		TotalBytes:      result.TotalBytes,
		ChunkCount:      result.ChunkCount,
		DurationSeconds: result.DurationSeconds,
		Model:           result.Model,
		Voice:           result.Voice,
		RequestedDevice: result.RequestedDevice,
		EffectiveDevice: result.EffectiveDevice,
		FallbackReason:  result.FallbackReason,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(parentCtx, protocol.Event{
		Type:            protocol.EventCapabilityLocalTtsStreamSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func (d *Daemon) handleLocalTtsStreamCancel(command protocol.Command) error {
	var request wire.LocalTtsStreamCancel
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local TTS stream cancel command")
	}
	if request.RunnerID != d.computerID || strings.TrimSpace(request.StreamCommandID) == "" {
		return nil
	}
	d.ttsStreamsMu.Lock()
	cancel := d.ttsStreams[request.StreamCommandID]
	d.ttsStreamsMu.Unlock()
	if cancel != nil {
		cancel()
	}
	return nil
}

func validLocalTtsActionCommand(action localmodels.TtsAction) bool {
	if action.Model != "" && !localmodels.ValidModelID(action.Model) {
		return false
	}
	if action.Voice != "" && !localmodels.ValidTtsVoiceID(action.Voice) {
		return false
	}
	if action.Speed != nil && (*action.Speed < 0.5 || *action.Speed > 2.0) {
		return false
	}
	if action.ResponseFormat != "" && action.ResponseFormat != "wav" && action.ResponseFormat != "pcm" {
		return false
	}
	if action.Language != "" && !localmodels.ValidSpeechLanguage(action.Language) {
		return false
	}
	if action.KeepLoadedSeconds != nil && (*action.KeepLoadedSeconds < -1 || *action.KeepLoadedSeconds > 86400) {
		return false
	}
	switch action.Name {
	case localmodels.TtsActionRefresh, localmodels.TtsActionUnload:
		return true
	case localmodels.TtsActionDownload, localmodels.TtsActionCancel,
		localmodels.TtsActionRemove, localmodels.TtsActionLoad:
		return action.Model != ""
	case localmodels.TtsActionConfigure:
		return action.Model != "" || action.Voice != "" || action.Speed != nil ||
			action.ResponseFormat != "" || action.UseGPU != nil ||
			action.KeepLoadedSeconds != nil || action.Language != ""
	default:
		return false
	}
}
