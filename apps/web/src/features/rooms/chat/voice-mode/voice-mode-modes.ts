import type {
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSpeechProvider,
} from "@/features/teamhub/teamhub-types";

import type { VoiceModeModes } from "./voice-mode-session";

/** The Voice Mode kinds a policy offers: dictation, or live (xAI or cascaded). */
export function voiceModes(
  policy: TeamHubVoiceMediaPolicy | undefined,
  savedSpeechProvider?: TeamHubVoiceSpeechProvider,
): VoiceModeModes {
  const dictation = policy?.voice_media_supported === true;
  const speechProvider = policy?.speech_provider ?? savedSpeechProvider;
  const localSource =
    speechProvider === "local" || policy?.active_speech_provider === "local";
  const xaiLive = !localSource && policy?.live_supported === true;
  if (xaiLive) {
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
