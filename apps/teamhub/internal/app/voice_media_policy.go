package app

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// getVoiceMediaPolicy reports what voice can do now: each provider's key and
// owned online local speech readiness are read at request time, so a key save
// or speech model download already counts.
func (a *App) getVoiceMediaPolicy(c *gin.Context) {
	accountID := currentPrincipal(c).Session.AccountID
	tenantID := c.Param("tenantId")
	policy, err := a.voice.MediaPolicy(c.Request.Context(), store.GetVoiceMediaPolicyForAccountParams{
		AccountID: accountID, TenantID: tenantID,
		AuthSessionID: currentPrincipal(c).Session.ID,
	})
	if a.writeVoiceMediaError(c, "resolve Voice media policy", err) {
		return
	}
	soniox, err := a.voiceKeys.Status(c.Request.Context(), voicekey.Soniox)
	if a.writeVoiceMediaError(c, "resolve Soniox key status", err) {
		return
	}
	xai, err := a.voiceKeys.Status(c.Request.Context(), voicekey.XAI)
	if a.writeVoiceMediaError(c, "resolve xAI key status", err) {
		return
	}
	openAI, err := a.voiceKeys.Status(c.Request.Context(), voicekey.OpenAI)
	if a.writeVoiceMediaError(c, "resolve OpenAI key status", err) {
		return
	}
	available := a.voiceMedia != nil && a.voiceKeys.Enabled()
	sonioxConfigured := soniox.Source != voicekey.SourceNone
	speech, err := a.voice.ResolveSpeechState(
		c.Request.Context(), accountID, tenantID, policy.ActorID,
		sonioxConfigured, a.voiceLocalSpeech, a.voiceLocalASRURL, time.Now(),
	)
	if a.writeVoiceMediaError(c, "resolve local speech state", err) {
		return
	}
	response := buildVoiceMediaPolicyResponse(
		available, a.voiceLocalSpeech, speech, soniox, xai, openAI, policy.LivekitRoomID,
	)
	c.JSON(http.StatusOK, response)
}

func buildVoiceMediaPolicyResponse(
	available, localSpeechEnabled bool,
	speech voice.SpeechResolution,
	soniox, xai, openAI voicekey.Status,
	activeRoomID string,
) httpapi.VoiceMediaPolicy {
	activeProvider := httpapi.VoiceMediaActiveSpeechProviderNone
	if available {
		switch speech.ActiveSpeechProvider {
		case "local":
			activeProvider = httpapi.VoiceMediaActiveSpeechProviderLocal
		case "cloud":
			activeProvider = httpapi.VoiceMediaActiveSpeechProviderCloud
		}
	}
	transcription := available && activeProvider != httpapi.VoiceMediaActiveSpeechProviderNone
	localSpeechAvailable := available && speech.LocalSpeechAvailable
	localSpeechReady := available && speech.LocalSpeechReady
	configuredSpeechProvider := speech.Settings.SpeechProvider
	if configuredSpeechProvider == "" {
		configuredSpeechProvider = voice.SpeechProviderAuto
	}
	usingLocalSource := localSpeechEnabled &&
		(configuredSpeechProvider == voice.SpeechProviderLocal ||
			(configuredSpeechProvider == voice.SpeechProviderAuto && activeProvider == httpapi.VoiceMediaActiveSpeechProviderLocal))
	live := available && !usingLocalSource && (xai.Source != voicekey.SourceNone || openAI.Source != voicekey.SourceNone)
	openAIStatus := voiceProviderKeyModel(openAI)
	cascadedLive := transcription && speech.Dispatch != nil && voice.SupportsCascadedLiveTts(speech.Dispatch.Tts)
	sonioxStatus, xaiStatus := voiceProviderKeyModel(soniox), voiceProviderKeyModel(xai)
	speechProvider := httpapi.VoiceSpeechProvider(configuredSpeechProvider)
	response := httpapi.VoiceMediaPolicy{
		LiveSupported:         &live,
		CascadedLiveSupported: &cascadedLive,
		LiveEnabled:           &live,
		VoiceMediaSupported:   transcription,
		ActiveSpeechProvider:  &activeProvider,
		SpeechProvider:        &speechProvider,
		LocalSpeechEnabled:    &localSpeechEnabled,
		LocalSpeechAvailable:  &localSpeechAvailable,
		LocalSpeechReady:      &localSpeechReady,
		VoiceAvailable:        &available,
		SonioxKey:             &sonioxStatus,
		XaiKey:                &xaiStatus,
		OpenaiKey:             &openAIStatus,
	}
	if activeRoomID != "" {
		response.ActiveRoomId = &activeRoomID
	}
	return response
}
