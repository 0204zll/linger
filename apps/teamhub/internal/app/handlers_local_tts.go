package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const localTtsActionLifetime = 30 * time.Second

var localTtsVoiceIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`)

var localTtsRefusalCodes = map[string]httpapi.LocalTtsErrorCode{
	"TOOL_NOT_INSTALLED":   httpapi.LocalTtsErrorCodeUnavailable,
	"TTS_UNSUPPORTED":      httpapi.LocalTtsErrorCodeUnavailable,
	"TOOL_FAILED":          httpapi.LocalTtsErrorCodeUnavailable,
	"MODEL_UNKNOWN":        httpapi.LocalTtsErrorCodeModelUnknown,
	"VOICE_UNKNOWN":        httpapi.LocalTtsErrorCodeVoiceUnknown,
	"INVALID_STATE":        httpapi.LocalTtsErrorCodeInvalidState,
	"JOB_RUNNING":          httpapi.LocalTtsErrorCodeJobRunning,
	"DISK_INSUFFICIENT":    httpapi.LocalTtsErrorCodeDiskInsufficient,
	"MEMORY_INSUFFICIENT":  httpapi.LocalTtsErrorCodeMemoryInsufficient,
	"PLATFORM_UNSUPPORTED": httpapi.LocalTtsErrorCodePlatformUnsupported,
}

var localTtsErrorMessages = map[httpapi.LocalTtsErrorCode]string{
	httpapi.LocalTtsErrorCodeLocalComputerOffline: "Local Computer is offline",
	httpapi.LocalTtsErrorCodeActionForbidden:      "Only the Computer's owner can change its local TTS models",
	httpapi.LocalTtsErrorCodeUnavailable:          "The Computer has no usable local TTS runtime",
	httpapi.LocalTtsErrorCodeModelUnknown:         "The Computer does not know this TTS model",
	httpapi.LocalTtsErrorCodeVoiceUnknown:         "The Computer does not know this TTS voice",
	httpapi.LocalTtsErrorCodeInvalidState:         "The TTS model cannot do that in its current state",
	httpapi.LocalTtsErrorCodeJobRunning:           "The Computer is already working on a TTS model job",
	httpapi.LocalTtsErrorCodeDiskInsufficient:     "The Computer does not have enough disk space for this TTS model",
	httpapi.LocalTtsErrorCodeMemoryInsufficient:   "The Computer does not have enough memory for this TTS model",
	httpapi.LocalTtsErrorCodePlatformUnsupported:  "This TTS model does not run on this Computer",
	httpapi.LocalTtsErrorCodeActionFailed:         "The Computer could not complete this TTS action",
	httpapi.LocalTtsErrorCodeActionUnconfirmed:    "The Computer did not confirm the TTS action in time",
	httpapi.LocalTtsErrorCodeServiceUnavailable:   "Local TTS management is unavailable",
}

var localTtsErrorStatuses = map[httpapi.LocalTtsErrorCode]int{
	httpapi.LocalTtsErrorCodeLocalComputerOffline: http.StatusServiceUnavailable,
	httpapi.LocalTtsErrorCodeActionForbidden:      http.StatusForbidden,
	httpapi.LocalTtsErrorCodeActionFailed:         http.StatusBadGateway,
	httpapi.LocalTtsErrorCodeActionUnconfirmed:    http.StatusGatewayTimeout,
	httpapi.LocalTtsErrorCodeServiceUnavailable:   http.StatusServiceUnavailable,
}

type storedLocalTtsSnapshot struct {
	Available   bool                                   `json:"available"`
	Reason      *httpapi.LocalTtsViewUnavailableReason `json:"reason"`
	ObservedAt  *time.Time                             `json:"observed_at"`
	ToolVersion *string                                `json:"tool_version"`
	Config      *httpapi.LocalTtsConfig                `json:"config"`
	Runtime     *httpapi.LocalTtsRuntime               `json:"runtime"`
	Models      []httpapi.LocalTtsModel                `json:"models"`
}

// requireLocalTts answers the public local TTS routes unavailable while
// LINGER_LOCAL_SPEECH is off, matching the local speech gate.
func (a *App) requireLocalTts(c *gin.Context) {
	if !a.voiceLocalSpeech {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeServiceUnavailable)
		c.Abort()
	}
}

// getLocalComputerTts reads a Computer's last reported local TTS snapshot for
// any member of its Tenant.
func (a *App) getLocalComputerTts(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.agentRuntimeState == nil {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeServiceUnavailable)
		return
	}
	record, err := a.agentRuntimeState.LocalTts(c.Request.Context(), tenantID, viewerID, computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer TTS status", err)
		return
	}
	view, err := localTtsView(record, viewerID, time.Now())
	if err != nil {
		a.internalError(c, "project Local Computer TTS status", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func localTtsView(record agentruntimestate.LocalTtsRecord, viewerID string, now time.Time) (httpapi.LocalTtsView, error) {
	view := httpapi.LocalTtsView{
		Computer: httpapi.LocalModelsComputer{
			ComputerId:  record.ComputerID,
			DisplayName: record.DisplayName,
			Status:      httpapi.LocalModelsComputerOffline,
			LastSeenAt:  record.LastSeenAt,
		},
		ViewerIsOwner: record.Owner.OwnerActorID == viewerID,
		Models:        []httpapi.LocalTtsModel{},
	}
	if localComputerOnline(record.Status, record.LastSeenAt, now) {
		view.Computer.Status = httpapi.LocalModelsComputerOnline
	}
	host, err := decodePublicLocalModelHost(record.Host, view.ViewerIsOwner)
	if err != nil {
		return httpapi.LocalTtsView{}, err
	}
	view.Computer.Host = host
	if len(record.Snapshot) == 0 {
		view.Reason = &httpapi.LocalTtsViewUnavailableReason{Code: httpapi.LocalTtsViewNotReported}
		return view, nil
	}
	var snapshot storedLocalTtsSnapshot
	if err := json.Unmarshal(record.Snapshot, &snapshot); err != nil {
		return httpapi.LocalTtsView{}, err
	}
	view.Available = snapshot.Available
	view.Reason = snapshot.Reason
	view.ObservedAt = snapshot.ObservedAt
	view.ToolVersion = snapshot.ToolVersion
	view.Config = snapshot.Config
	configRetired := view.Config != nil && view.Config.ModelId != nil && voice.RetiredLocalModel(*view.Config.ModelId)
	if configRetired {
		view.Config.ModelId, view.Config.Voice = nil, nil
	} else if view.Config != nil && view.Config.Voice != nil {
		modelID := ""
		if view.Config.ModelId != nil {
			modelID = *view.Config.ModelId
		}
		if voice.RetiredLocalVoice(modelID, *view.Config.Voice) {
			view.Config.Voice = nil
		}
	}
	if rt := snapshot.Runtime; rt == nil ||
		!voice.RetiredRuntime(rt.ActiveModel, rt.State == httpapi.LocalSpeechRuntimeStateError, configRetired) {
		view.Runtime = rt
	}
	for _, model := range snapshot.Models {
		if !voice.RetiredLocalModel(model.Id) {
			if model.Voices != nil {
				filtered := make([]httpapi.LocalTtsVoice, 0, len(*model.Voices))
				for _, v := range *model.Voices {
					if !voice.RetiredLocalVoice(model.Id, v.Id) {
						filtered = append(filtered, v)
					}
				}
				model.Voices = &filtered
				count := len(filtered)
				model.VoiceCount = &count
				if count > 0 {
					first := filtered[0].Id
					model.DefaultVoice = &first
				} else {
					model.DefaultVoice = nil
				}
			} else if model.DefaultVoice != nil && voice.RetiredLocalVoice(model.Id, *model.DefaultVoice) {
				model.DefaultVoice = nil
			}
			view.Models = append(view.Models, model)
		}
	}
	return view, nil
}

// refreshLocalComputerTts asks an owned online Computer to refresh its TTS status.
func (a *App) refreshLocalComputerTts(c *gin.Context) {
	a.forwardLocalTtsAction(c, roomagent.LocalTtsActionCommand{Action: "refresh"}, func(computerID string) {
		c.JSON(http.StatusAccepted, httpapi.LocalTtsRefreshAccepted{
			ComputerId: computerID,
			Action:     httpapi.LocalTtsRefreshAcceptedRefresh,
		})
	})
}

// actOnLocalComputerTts forwards an owner-chosen TTS action to their connected Computer.
func (a *App) actOnLocalComputerTts(c *gin.Context) {
	var request httpapi.LocalTtsActionRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalTtsAction(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local TTS action is invalid")
		return
	}
	// A retired model can still be cancelled or removed, never fetched or used.
	if request.ModelId != nil && voice.RetiredLocalModel(*request.ModelId) &&
		request.Action != httpapi.LocalTtsActionRequestCancel && request.Action != httpapi.LocalTtsActionRequestRemove {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeModelUnknown)
		return
	}
	if request.Voice != nil &&
		request.Action != httpapi.LocalTtsActionRequestCancel && request.Action != httpapi.LocalTtsActionRequestRemove {
		modelID := ""
		if request.ModelId != nil {
			modelID = *request.ModelId
		}
		if voice.RetiredLocalVoice(modelID, *request.Voice) {
			a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeVoiceUnknown)
			return
		}
	}
	cmd := roomagent.LocalTtsActionCommand{
		Action:            string(request.Action),
		Speed:             request.Speed,
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		IncludeGPUEngine:  request.IncludeGpuEngine,
	}
	if request.ModelId != nil {
		cmd.ModelID = *request.ModelId
	}
	if request.Voice != nil {
		cmd.Voice = *request.Voice
	}
	if request.ResponseFormat != nil {
		cmd.ResponseFormat = string(*request.ResponseFormat)
	}
	if request.Language != nil {
		cmd.Language = *request.Language
	}
	a.forwardLocalTtsAction(c, cmd, func(computerID string) {
		c.JSON(http.StatusAccepted, httpapi.LocalTtsActionAccepted{
			ComputerId: computerID,
			Action:     httpapi.LocalTtsActionAcceptedAction(request.Action),
			ModelId:    request.ModelId,
		})
	})
}

// localTtsSynthesisModel names the model a synthesis request runs, so the
// Computer never falls back to a retired one. A retired model is refused.
// Without a model TeamHub names the downloaded model the snapshot offers, or
// refuses when none is left so the client falls back to System speech.
// keepVoice is false when the request's voice does not belong to that model;
// the sidecar then uses the model's default voice.
func (a *App) localTtsSynthesisModel(c *gin.Context, requested, voiceID *string, tenantID, viewerID, computerID string) (modelID string, keepVoice, ok bool) {
	if requested != nil {
		if voice.RetiredLocalModel(*requested) {
			a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeModelUnknown)
			return "", false, false
		}
		keep := voiceID == nil || !voice.RetiredLocalVoice(*requested, *voiceID)
		return *requested, keep, true
	}
	record, err := a.agentRuntimeState.LocalTts(c.Request.Context(), tenantID, viewerID, computerID)
	if err != nil {
		return "", true, true
	}
	requestedVoice := ""
	if voiceID != nil {
		requestedVoice = *voiceID
	}
	modelID, keepVoice, known := voice.SynthesisModel(record.Snapshot, requestedVoice)
	switch {
	case !known:
		return "", true, true
	case modelID == "":
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeModelUnknown)
		return "", false, false
	}
	return modelID, keepVoice, true
}

// synthesizeLocalComputerTts synthesizes text via the owner's connected Computer's
// local TTS sidecar.
func (a *App) synthesizeLocalComputerTts(c *gin.Context) {
	var request httpapi.LocalTtsSynthesizeRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalTtsSynthesize(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local TTS synthesis request is invalid")
		return
	}
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	ttsGateway, hasGateway := a.localComputers.(roomagent.LocalTtsManagement)
	if a.agentRuntimeState == nil || !hasGateway {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeServiceUnavailable)
		return
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer for TTS synthesis", err)
		return
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeActionForbidden)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeLocalComputerOffline)
		return
	}
	modelID, keepVoice, ok := a.localTtsSynthesisModel(c, request.ModelId, request.Voice, tenantID, viewerID, computerID)
	if !ok {
		return
	}
	cmd := roomagent.LocalTtsSynthesizeCommand{
		TenantID:          tenantID,
		OwnerActorID:      viewerID,
		ComputerID:        computerID,
		Input:             request.Input,
		Speed:             request.Speed,
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		ModelID:           modelID,
	}
	if request.Voice != nil && keepVoice {
		cmd.Voice = *request.Voice
	}
	if request.ResponseFormat != nil {
		cmd.ResponseFormat = string(*request.ResponseFormat)
	}
	if request.Instructions != nil {
		cmd.Instructions = *request.Instructions
	}

	result, err := ttsGateway.SynthesizeLocalTts(c.Request.Context(), cmd)
	if err != nil {
		var synthErr *roomagent.LocalTtsSynthesizeError
		switch {
		case errors.As(err, &synthErr):
			code, known := localTtsRefusalCodes[synthErr.Code]
			if !known {
				code = httpapi.LocalTtsErrorCodeActionFailed
			}
			a.writeLocalTtsError(c, code)
		case errors.Is(err, roomagent.ErrLocalComputerNotFound):
			a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		case errors.Is(err, roomagent.ErrLocalComputerOffline):
			a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeLocalComputerOffline)
		case errors.Is(err, roomagent.ErrLocalTtsTimeout):
			a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeActionUnconfirmed)
		case errors.Is(err, roomagent.ErrLocalTtsUnsupported):
			a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeUnavailable)
		default:
			a.logger.Error("local_tts.synthesize_failed", "computer_id", computerID, "error", err)
			a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeServiceUnavailable)
		}
		return
	}
	out := httpapi.LocalTtsSynthesizeResponse{
		AudioWavBase64:  result.AudioWavBase64,
		ContentType:     result.ContentType,
		SampleRate:      result.SampleRate,
		DurationSeconds: result.DurationSeconds,
		Model:           result.Model,
		Voice:           result.Voice,
		RequestedDevice: httpapi.LocalSpeechRequestedDevice(result.RequestedDevice),
	}
	if result.EffectiveDevice != nil {
		dev := httpapi.LocalSpeechEffectiveDevice(*result.EffectiveDevice)
		out.EffectiveDevice = &dev
	}
	if result.FallbackReason != nil {
		reason := httpapi.LocalTtsFallbackReason(*result.FallbackReason)
		out.FallbackReason = &reason
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, out)
}

func (a *App) forwardLocalTtsAction(c *gin.Context, command roomagent.LocalTtsActionCommand, onAccepted func(computerID string)) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	ttsGateway, hasGateway := a.localComputers.(roomagent.LocalTtsManagement)
	if a.agentRuntimeState == nil || !hasGateway {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeServiceUnavailable)
		return
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer for a TTS action", err)
		return
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeActionForbidden)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeLocalComputerOffline)
		return
	}
	command.TenantID = tenantID
	command.OwnerActorID = viewerID
	command.ComputerID = computerID
	command.RequestID = ids.New("local_tts_action")
	command.ExpiresAt = time.Now().UTC().Add(localTtsActionLifetime)

	refusal, err := ttsGateway.ActOnLocalTts(c.Request.Context(), command)
	switch {
	case err == nil && refusal == nil:
		onAccepted(computerID)
	case err == nil:
		code, known := localTtsRefusalCodes[refusal.Code]
		if !known {
			a.logger.Warn("local_tts.action_refused", "computer_id", computerID, "action", command.Action, "refusal_code", refusal.Code)
			code = httpapi.LocalTtsErrorCodeActionFailed
		}
		a.writeLocalTtsError(c, code)
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeLocalComputerOffline)
	case errors.Is(err, roomagent.ErrLocalTtsTimeout):
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeActionUnconfirmed)
	case errors.Is(err, roomagent.ErrLocalTtsUnsupported):
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeUnavailable)
	default:
		a.logger.Error("local_tts.action_failed", "computer_id", computerID, "action", command.Action, "error", err)
		a.writeLocalTtsError(c, httpapi.LocalTtsErrorCodeServiceUnavailable)
	}
}

func validLocalTtsAction(request httpapi.LocalTtsActionRequest) bool {
	if !request.Action.Valid() {
		return false
	}
	if request.ModelId != nil && !localSpeechModelIDPattern.MatchString(*request.ModelId) {
		return false
	}
	if request.Voice != nil && !localTtsVoiceIDPattern.MatchString(*request.Voice) {
		return false
	}
	if request.Speed != nil && (*request.Speed < 0.5 || *request.Speed > 2.0) {
		return false
	}
	if request.ResponseFormat != nil && !request.ResponseFormat.Valid() {
		return false
	}
	if request.Language != nil && (len(*request.Language) > 32 || !localSpeechLanguagePattern.MatchString(*request.Language)) {
		return false
	}
	if request.KeepLoadedSeconds != nil && (*request.KeepLoadedSeconds < -1 || *request.KeepLoadedSeconds > 86400) {
		return false
	}
	switch request.Action {
	case httpapi.LocalTtsActionRequestDownload,
		httpapi.LocalTtsActionRequestCancel,
		httpapi.LocalTtsActionRequestRemove,
		httpapi.LocalTtsActionRequestLoad:
		return request.ModelId != nil && *request.ModelId != ""
	case httpapi.LocalTtsActionRequestUnload:
		return true
	case httpapi.LocalTtsActionRequestConfigure:
		return request.ModelId != nil || request.Voice != nil || request.Speed != nil ||
			request.ResponseFormat != nil || request.UseGpu != nil ||
			request.KeepLoadedSeconds != nil || request.Language != nil
	default:
		return false
	}
}

func validLocalTtsSynthesize(request httpapi.LocalTtsSynthesizeRequest) bool {
	trimmed := strings.TrimSpace(request.Input)
	if trimmed == "" || utf8.RuneCountInString(request.Input) > 4096 {
		return false
	}
	if request.ModelId != nil && !localSpeechModelIDPattern.MatchString(*request.ModelId) {
		return false
	}
	if request.Voice != nil && !localTtsVoiceIDPattern.MatchString(*request.Voice) {
		return false
	}
	if request.Speed != nil && (*request.Speed < 0.5 || *request.Speed > 2.0) {
		return false
	}
	if request.ResponseFormat != nil && !request.ResponseFormat.Valid() {
		return false
	}
	if request.KeepLoadedSeconds != nil && (*request.KeepLoadedSeconds < -1 || *request.KeepLoadedSeconds > 86400) {
		return false
	}
	if request.Instructions != nil && utf8.RuneCountInString(*request.Instructions) > 1000 {
		return false
	}
	return true
}

func (a *App) writeLocalTtsError(c *gin.Context, code httpapi.LocalTtsErrorCode) {
	status, found := localTtsErrorStatuses[code]
	if !found {
		status = http.StatusConflict
	}
	a.writeError(c, status, string(code), localTtsErrorMessages[code])
}

// recordAgentRuntimeLocalTts stores a Computer's latest local TTS snapshot
// forwarded by the Agent Service.
func (a *App) recordAgentRuntimeLocalTts(c *gin.Context) {
	var request teamhubinternal.RecordLocalTtsRequest
	if !a.decodeAgentRuntimeStateBody(c, &request) {
		return
	}
	sanitizeLocalTtsSnapshot(&request.Snapshot)
	if !validLocalTtsSnapshot(request.Snapshot) {
		a.writeAgentRuntimeStateError(c, "decode Local Computer TTS", agentruntimestate.ErrInvalid)
		return
	}
	snapshot, err := json.Marshal(request.Snapshot)
	if err != nil {
		a.writeAgentRuntimeStateError(c, "encode Local Computer TTS", err)
		return
	}
	if err := a.recordLocalTtsSnapshot(c.Request.Context(), agentruntimestate.RecordLocalTtsInput{
		ComputerID: request.ComputerId,
		Snapshot:   snapshot,
		ObservedAt: request.Snapshot.ObservedAt,
	}); a.writeAgentRuntimeStateError(c, "record Local Computer TTS", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) recordLocalTtsSnapshot(ctx context.Context, input agentruntimestate.RecordLocalTtsInput) error {
	if a.recordLocalTts != nil {
		return a.recordLocalTts(ctx, input)
	}
	return a.agentRuntimeState.RecordLocalTts(ctx, input)
}

func sanitizeLocalTtsSnapshot(snapshot *teamhubinternal.LocalTtsSnapshot) {
	if snapshot.Config != nil {
		if snapshot.Config.KeepLoadedSeconds < -1 || snapshot.Config.KeepLoadedSeconds > 86400 {
			snapshot.Config.KeepLoadedSeconds = 600
		}
		if snapshot.Config.Speed < 0.5 || snapshot.Config.Speed > 2.0 {
			snapshot.Config.Speed = 1.0
		}
		if !snapshot.Config.ResponseFormat.Valid() {
			snapshot.Config.ResponseFormat = teamhubinternal.LocalTtsResponseFormatWav
		}
		if !localSpeechLanguagePattern.MatchString(snapshot.Config.Language) {
			snapshot.Config.Language = "auto"
		}
		if snapshot.Config.ModelId != nil && !localSpeechModelIDPattern.MatchString(*snapshot.Config.ModelId) {
			snapshot.Config.ModelId = nil
		}
	}
	if snapshot.Runtime != nil {
		rt := snapshot.Runtime
		if !rt.State.Valid() {
			rt.State = teamhubinternal.LocalSpeechRuntimeStateError
		}
		if !rt.RequestedDevice.Valid() {
			rt.RequestedDevice = teamhubinternal.LocalSpeechRequestedDeviceCpu
		}
		if rt.EffectiveDevice != nil && !rt.EffectiveDevice.Valid() {
			rt.EffectiveDevice = nil
		}
		if rt.FallbackReason != nil && !rt.FallbackReason.Valid() {
			rt.FallbackReason = nil
		}
		if rt.KeepLoadedSeconds < -1 || rt.KeepLoadedSeconds > 86400 {
			rt.KeepLoadedSeconds = 600
		}
	}
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if model.Download != nil && !model.Download.Step.Valid() {
			model.Download.Step = teamhubinternal.LocalSpeechDownloadStepDownload
		}
	}
}

func validLocalTtsSnapshot(snapshot teamhubinternal.LocalTtsSnapshot) bool {
	if snapshot.ObservedAt.IsZero() || len(snapshot.Models) > 64 ||
		snapshot.Available != (snapshot.Reason == nil) ||
		(snapshot.Reason != nil && !snapshot.Reason.Code.Valid()) {
		return false
	}
	seen := make(map[string]bool, len(snapshot.Models))
	for _, model := range snapshot.Models {
		if !localSpeechModelIDPattern.MatchString(model.Id) || seen[model.Id] ||
			strings.TrimSpace(model.Engine) == "" || !model.State.Valid() {
			return false
		}
		seen[model.Id] = true
	}
	return true
}
