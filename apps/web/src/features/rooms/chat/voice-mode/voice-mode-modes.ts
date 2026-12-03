import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";

import type { VoiceModeModes } from "./voice-mode-session";

/** The Human's Voice Mode switches; each defaults to on. */
export interface VoiceModePreferences {
  readonly asrEnabled?: boolean;
  readonly liveEnabled?: boolean;
}

/** The Voice Mode kinds a policy offers: dictation, a live conversation. */
export function voiceModes(
  policy: TeamHubVoiceMediaPolicy | undefined,
  preferences?: VoiceModePreferences,
): VoiceModeModes {
  return {
    dictation:
      (preferences?.asrEnabled ?? true) &&
      policy?.voice_media_supported === true,
    live: (preferences?.liveEnabled ?? true) && policy?.live_supported === true,
  };
}

/** Whether a policy offers any Voice Mode the Human has switched on. */
export function voiceModeAvailable(
  policy: TeamHubVoiceMediaPolicy,
  preferences?: VoiceModePreferences,
) {
  const modes = voiceModes(policy, preferences);
  return modes.dictation || modes.live;
}
