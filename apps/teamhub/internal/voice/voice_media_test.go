package voice

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

func TestVoiceSessionModelProjectsRuntimeFailureFields(t *testing.T) {
	terminal := true
	withFailure := VoiceSessionModel(voicemedia.VoiceSession{
		ID:                     "voice_session_1",
		Status:                 "connected",
		Purpose:                voicemedia.PurposeHardwareControl,
		RuntimeFailureCode:     "asr_balance_exhausted",
		RuntimeFailureTerminal: &terminal,
	})
	if withFailure.RuntimeFailureCode == nil || *withFailure.RuntimeFailureCode != "asr_balance_exhausted" {
		t.Fatalf("RuntimeFailureCode = %v, want asr_balance_exhausted", withFailure.RuntimeFailureCode)
	}
	if withFailure.RuntimeFailureTerminal == nil || !*withFailure.RuntimeFailureTerminal {
		t.Fatalf("RuntimeFailureTerminal = %v, want true", withFailure.RuntimeFailureTerminal)
	}

	withoutFailure := VoiceSessionModel(voicemedia.VoiceSession{
		ID:                     "voice_session_2",
		Status:                 "connected",
		Purpose:                voicemedia.PurposeHardwareControl,
		RuntimeFailureTerminal: &terminal,
	})
	if withoutFailure.RuntimeFailureCode != nil || withoutFailure.RuntimeFailureTerminal != nil {
		t.Fatalf("expected runtime failure fields omitted without code, got code=%v terminal=%v", withoutFailure.RuntimeFailureCode, withoutFailure.RuntimeFailureTerminal)
	}
}
