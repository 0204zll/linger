package app

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBuildVoiceMediaPolicyResponseGatesLiveForLocalMode(t *testing.T) {
	xaiStored := voicekey.Status{Source: voicekey.SourceStored, CanSave: true}
	sonioxNone := voicekey.Status{Source: voicekey.SourceNone, CanSave: true}

	localPolicy := buildVoiceMediaPolicyResponse(
		true,
		true,
		voice.SpeechResolution{
			Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderLocal},
			LocalSpeechAvailable: true,
			LocalSpeechReady:     false,
			ActiveSpeechProvider: "none",
		},
		sonioxNone,
		xaiStored,
		xaiStored,
		"",
	)
	if localPolicy.SpeechProvider == nil || *localPolicy.SpeechProvider != httpapi.VoiceSpeechProviderLocal {
		t.Fatalf("SpeechProvider = %v, want %q", localPolicy.SpeechProvider, httpapi.VoiceSpeechProviderLocal)
	}
	if localPolicy.LiveSupported == nil || *localPolicy.LiveSupported {
		t.Fatalf("LiveSupported = %v, want false under explicit local mode", localPolicy.LiveSupported)
	}
	if localPolicy.LiveEnabled == nil || *localPolicy.LiveEnabled {
		t.Fatalf("LiveEnabled = %v, want false under explicit local mode", localPolicy.LiveEnabled)
	}

	cloudPolicy := buildVoiceMediaPolicyResponse(
		true,
		true,
		voice.SpeechResolution{
			Settings:             voice.Settings{SpeechProvider: voice.SpeechProviderCloud},
			ActiveSpeechProvider: "none",
		},
		sonioxNone,
		xaiStored,
		sonioxNone,
		"",
	)
	if cloudPolicy.SpeechProvider == nil || *cloudPolicy.SpeechProvider != httpapi.VoiceSpeechProviderCloud {
		t.Fatalf("SpeechProvider = %v, want %q", cloudPolicy.SpeechProvider, httpapi.VoiceSpeechProviderCloud)
	}
	if cloudPolicy.LiveSupported == nil || !*cloudPolicy.LiveSupported {
		t.Fatalf("LiveSupported = %v, want true under cloud mode with xAI key", cloudPolicy.LiveSupported)
	}
}
