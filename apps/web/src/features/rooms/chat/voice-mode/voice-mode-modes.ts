import { cloudLiveSelection } from "@/features/rooms/voice-control/voice-control-storage";
import type {
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSpeechProvider,
} from "@/features/teamhub/teamhub-types";

import type { VoiceModeModes } from "./voice-mode-session";

/** Local speech takes precedence over both cloud Live engines. */
export function voiceModes(
  policy: TeamHubVoiceMediaPolicy | undefined,
  savedSpeechProvider?: TeamHubVoiceSpeechProvider,
  preferred: "xai" | "openai" = "xai",
): VoiceModeModes {
  const dictation = policy?.voice_media_supported === true;
  const speechProvider = policy?.speech_provider ?? savedSpeechProvider;
  const localSource =
    speechProvider === "local" || policy?.active_speech_provider === "local";
  if (!localSource && policy?.live_supported === true) {
    const { canChoose, selected } = cloudLiveSelection(policy, preferred);
    if (selected && (canChoose || selected === "openai")) {
      return { dictation, live: true, liveEngine: selected };
    }
    // Older TeamHub releases advertise only a boolean. Keep their default.
    return { dictation, live: true };
  }
  if (policy?.cascaded_live_supported === true) {
    return { dictation, live: true, liveEngine: "cascaded" };
  }
  return { dictation, live: false };
}

/** Whether a policy offers any Voice Mode. */
export function voiceModeAvailable(
  policy: TeamHubVoiceMediaPolicy,
  savedSpeechProvider?: TeamHubVoiceSpeechProvider,
) {
  const modes = voiceModes(policy, savedSpeechProvider);
  return modes.dictation || modes.live;
}
