package voice

import "encoding/json"

// retiredLocalModelIDs names local speech and TTS models Linger no longer
// offers. localmodels 0.1.0.dev106 and later hide their status rows, but older
// kits still report them, every kit passes a runtime serving or failing on one
// through untouched, and saved settings may still name one, so TeamHub drops
// them from every list and dispatch. Their files stay on the Computer until the
// owner removes them.
const retiredKokoroID = "kokoro-v1.1-zh"
const kokoroInt8ID = "kokoro-v1.0-int8"
const mossTtsNanoID = "moss-tts-nano-100m"

var retiredLocalModelIDs = map[string]bool{
	retiredKokoroID:              true,
	"whisper-large-v3-turbo":     true,
	"qwen3-tts-0.6b-customvoice": true,
	"qwen3-tts-1.7b-customvoice": true,
}

// RetiredLocalModel reports whether modelID is a local speech or TTS model
// Linger no longer offers.
func RetiredLocalModel(modelID string) bool {
	return retiredLocalModelIDs[modelID]
}

// RetiredLocalVoice reports whether voiceID is retired for modelID, or for any
// local TTS model when modelID is empty.
func RetiredLocalVoice(modelID, voiceID string) bool {
	if modelID == "" {
		return isRetiredKokoroVoice(voiceID) || isRetiredMossVoice(voiceID)
	}
	return isRetiredVoiceForModel(modelID, voiceID)
}

// selectableModelID reports whether a saved speech or TTS choice may name
// modelID: a well-formed ID of a model Linger still offers.
func selectableModelID(modelID string) bool {
	return voiceModelIDPattern.MatchString(modelID) && !RetiredLocalModel(modelID)
}

// RetiredRuntime reports whether a local speech or TTS runtime belongs to a
// retired model: it serves one, or it failed with no active model while the
// Computer's config named one. A healthy runtime with a retired config is not
// serving that model, so its device and timing facts still hold.
func RetiredRuntime(activeModel *string, failed, configRetired bool) bool {
	if activeModel != nil && *activeModel != "" {
		return RetiredLocalModel(*activeModel)
	}
	return failed && configRetired
}

// SynthesisModel picks the model a local TTS request without one runs, from
// the Computer's stored TTS snapshot, the way dispatch does: the configured
// model when downloaded and offered, else another downloaded one, empty when
// none is left. A Computer left to choose could pick a retired model.
// keepVoice reports whether the requested voice belongs to that model: the
// model lists it, or, when the snapshot lists no voices for it, the model is
// the configured one the voice was saved with. known is false when the
// snapshot cannot say.
func SynthesisModel(snapshot []byte, voice string) (modelID string, keepVoice, known bool) {
	var snap speechSnapshotSummary
	if json.Unmarshal(snapshot, &snap) != nil || !snap.Available {
		return "", false, false
	}
	modelID = pickDownloadedSpeechModel(snap, "")
	if modelID == "" {
		return "", false, true
	}
	return modelID, !isRetiredVoiceForModel(modelID, voice) && modelHasVoice(snap, modelID, voice), true
}

// modelListsVoices reports whether snap explicitly enumerates voices for
// modelID.
func modelListsVoices(snap speechSnapshotSummary, modelID string) bool {
	for _, model := range snap.Models {
		if model.ID == modelID && len(model.Voices) > 0 {
			return true
		}
	}
	return false
}

// firstAllowedVoice returns the first non-retired voice advertised by modelID
// in snap, or empty when snap lists no selectable voices for modelID.
func firstAllowedVoice(snap speechSnapshotSummary, modelID string) string {
	for _, model := range snap.Models {
		if model.ID != modelID {
			continue
		}
		for _, v := range model.Voices {
			if v.ID != "" && !isRetiredVoiceForModel(modelID, v.ID) {
				return v.ID
			}
		}
	}
	return ""
}

// modelHasVoice reports whether voice belongs to modelID: the model lists it,
// or, when the snapshot lists no voices for it, the model is the configured
// one the voice was saved with.
func modelHasVoice(snap speechSnapshotSummary, modelID, voice string) bool {
	for _, model := range snap.Models {
		if model.ID != modelID || len(model.Voices) == 0 {
			continue
		}
		for _, v := range model.Voices {
			if v.ID == voice {
				return true
			}
		}
		return false
	}
	return snap.Config != nil && snap.Config.ModelID != nil && *snap.Config.ModelID == modelID
}
