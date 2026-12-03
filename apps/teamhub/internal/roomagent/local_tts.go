package roomagent

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// Errors of a local-tts action or synthesis besides the Computer's own refusals.
var (
	// ErrLocalTtsUnsupported reports that the connected Computer has not
	// reported local TTS capability on this connection.
	ErrLocalTtsUnsupported = errors.New("Local Computer does not support local TTS")
	// ErrLocalTtsTimeout reports that the Computer did not answer the
	// local-tts action or synthesis before its deadline.
	ErrLocalTtsTimeout = errors.New("Local Computer did not answer the local-tts request")
)

// LocalTtsManagement forwards local-tts commands and synthesis requests to an
// owned Computer.
type LocalTtsManagement interface {
	ActOnLocalTts(ctx context.Context, command LocalTtsActionCommand) (*LocalTtsActionRefusal, error)
	SynthesizeLocalTts(ctx context.Context, command LocalTtsSynthesizeCommand) (LocalTtsSynthesizeResult, error)
}

// LocalTtsActionCommand asks the owner's connected Computer to act on its
// localmodels tts catalog or runtime settings.
type LocalTtsActionCommand struct {
	TenantID, OwnerActorID, ComputerID string
	RequestID                          string
	Action                             string
	ModelID                            string
	Voice                              string
	Speed                              *float32
	ResponseFormat                     string
	UseGPU                             *bool
	KeepLoadedSeconds                  *int
	Language                           string
	IncludeGPUEngine                   *bool
	ExpiresAt                          time.Time
}

// LocalTtsActionRefusal is the Computer's reason for not starting a TTS action.
type LocalTtsActionRefusal struct {
	Code, Detail string
}

// LocalTtsSynthesizeCommand asks the owner's connected Computer to synthesize
// speech audio on its localmodels tts sidecar.
type LocalTtsSynthesizeCommand struct {
	TenantID, OwnerActorID, ComputerID string
	Input                              string
	ModelID                            string
	Voice                              string
	Speed                              *float32
	ResponseFormat                     string
	UseGPU                             *bool
	KeepLoadedSeconds                  *int
	Instructions                       string
}

// LocalTtsSynthesizeResult holds synthesized speech audio and runtime metadata
// returned by the Computer's local TTS sidecar.
type LocalTtsSynthesizeResult struct {
	AudioWavBase64  string
	ContentType     string
	SampleRate      int
	DurationSeconds float32
	Model           string
	Voice           string
	RequestedDevice string
	EffectiveDevice *string
	FallbackReason  *string
}

// LocalTtsSynthesizeError carries a structured failure code returned by the
// Computer's local TTS sidecar or Agent Service.
type LocalTtsSynthesizeError struct {
	Code    string
	Message string
}

func (e *LocalTtsSynthesizeError) Error() string {
	if e.Message != "" {
		return e.Code + ": " + e.Message
	}
	return e.Code
}

// ActOnLocalTts forwards one local-tts action and returns the Computer's
// immediate answer: nil when accepted, else its refusal.
func (g *HTTPGateway) ActOnLocalTts(ctx context.Context, command LocalTtsActionCommand) (*LocalTtsActionRefusal, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return nil, ErrLocalComputerNotFound
	}
	request := nodeservicesinternal.LocalTtsActionCommand{
		RequestId:         command.RequestID,
		Action:            nodeservicesinternal.LocalTtsActionKind(command.Action),
		Speed:             command.Speed,
		UseGpu:            command.UseGPU,
		KeepLoadedSeconds: command.KeepLoadedSeconds,
		IncludeGpuEngine:  command.IncludeGPUEngine,
		ExpiresAt:         command.ExpiresAt.UTC(),
	}
	if command.ModelID != "" {
		request.ModelId = &command.ModelID
	}
	if command.Voice != "" {
		request.Voice = &command.Voice
	}
	if command.ResponseFormat != "" {
		rf := nodeservicesinternal.LocalTtsResponseFormat(command.ResponseFormat)
		request.ResponseFormat = &rf
	}
	if command.Language != "" {
		request.Language = &command.Language
	}
	response, err := g.localModelsClient.ActOnLocalComputerTtsWithResponse(ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request)
	if err != nil {
		return nil, fmt.Errorf("local-tts %s: %w", command.Action, err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil && response.JSON200.RequestId == command.RequestID:
		ack := response.JSON200
		if ack.Outcome == nodeservicesinternal.LocalTtsActionAcceptedOutcome && ack.Refusal == nil {
			return nil, nil
		}
		if ack.Outcome == nodeservicesinternal.LocalTtsActionRefusedOutcome && ack.Refusal != nil {
			detail := ""
			if ack.Refusal.Detail != nil {
				detail = *ack.Refusal.Detail
			}
			return &LocalTtsActionRefusal{Code: string(ack.Refusal.Code), Detail: detail}, nil
		}
	case code == http.StatusNotFound:
		return nil, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return nil, ErrLocalTtsUnsupported
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return nil, ErrLocalComputerOffline
		case "LOCAL_TTS_ACTION_TIMEOUT":
			return nil, ErrLocalTtsTimeout
		}
	}
	return nil, fmt.Errorf("AgentManagement returned status %d for local-tts %s", response.StatusCode(), command.Action)
}

// SynthesizeLocalTts forwards one speech synthesis request to the owner's
// connected Computer and returns its WAV audio and runtime metadata.
func (g *HTTPGateway) SynthesizeLocalTts(ctx context.Context, command LocalTtsSynthesizeCommand) (LocalTtsSynthesizeResult, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return LocalTtsSynthesizeResult{}, ErrLocalComputerNotFound
	}
	request := nodeservicesinternal.LocalTtsSynthesizeCommand{
		Input:             command.Input,
		Speed:             command.Speed,
		UseGpu:            command.UseGPU,
		KeepLoadedSeconds: command.KeepLoadedSeconds,
	}
	if command.ModelID != "" {
		request.ModelId = &command.ModelID
	}
	if command.Voice != "" {
		request.Voice = &command.Voice
	}
	if command.ResponseFormat != "" {
		rf := nodeservicesinternal.LocalTtsResponseFormat(command.ResponseFormat)
		request.ResponseFormat = &rf
	}
	if command.Instructions != "" {
		request.Instructions = &command.Instructions
	}
	synthClient := g.localTtsSynthesizeClient
	if synthClient == nil {
		synthClient = g.localModelsClient
	}
	response, err := synthClient.SynthesizeLocalComputerTtsWithResponse(ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request)
	if err != nil {
		if isLocalTtsTimeoutError(err) {
			return LocalTtsSynthesizeResult{}, ErrLocalTtsTimeout
		}
		return LocalTtsSynthesizeResult{}, fmt.Errorf("local-tts synthesize: %w", err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil:
		res := response.JSON200
		out := LocalTtsSynthesizeResult{
			AudioWavBase64:  res.AudioWavBase64,
			ContentType:     res.ContentType,
			SampleRate:      res.SampleRate,
			DurationSeconds: res.DurationSeconds,
			Model:           res.Model,
			Voice:           res.Voice,
			RequestedDevice: string(res.RequestedDevice),
		}
		if res.EffectiveDevice != nil {
			v := string(*res.EffectiveDevice)
			out.EffectiveDevice = &v
		}
		if res.FallbackReason != nil {
			v := string(*res.FallbackReason)
			out.FallbackReason = &v
		}
		return out, nil
	case code == http.StatusNotFound:
		return LocalTtsSynthesizeResult{}, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return LocalTtsSynthesizeResult{}, ErrLocalTtsUnsupported
	case code == http.StatusBadGateway && response.JSON502 != nil:
		return LocalTtsSynthesizeResult{}, &LocalTtsSynthesizeError{
			Code:    response.JSON502.Error.Code,
			Message: response.JSON502.Error.Message,
		}
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return LocalTtsSynthesizeResult{}, ErrLocalComputerOffline
		case "LOCAL_TTS_SYNTHESIZE_TIMEOUT":
			return LocalTtsSynthesizeResult{}, ErrLocalTtsTimeout
		}
	case code == http.StatusGatewayTimeout:
		return LocalTtsSynthesizeResult{}, ErrLocalTtsTimeout
	}
	return LocalTtsSynthesizeResult{}, fmt.Errorf("AgentManagement returned status %d for local-tts synthesize", response.StatusCode())
}

func isLocalTtsTimeoutError(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}
