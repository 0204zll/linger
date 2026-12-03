import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { waitForVoiceDelay } from "@/features/teamhub/voice-request-scope";
import { refreshVoiceMediaPolicy } from "@/features/voice-settings/voice-settings-queries";

import type { VoiceModeModes } from "./voice-mode-session";

const localSpeechWaitMs = 15_000;
const localSpeechPollMs = 1_000;

/** The Voice Mode kinds a policy offers: dictation, a live conversation. */
export function voiceModes(
  policy: TeamHubVoiceMediaPolicy | undefined,
  options?: {
    readonly asrEnabled?: boolean;
    readonly liveEnabled?: boolean;
  },
): VoiceModeModes {
  const asrAllowed = options?.asrEnabled ?? true;
  const liveAllowed = options?.liveEnabled ?? true;
  return {
    dictation: asrAllowed && policy?.voice_media_supported === true,
    live: liveAllowed && policy?.live_supported === true,
  };
}

function voiceModeAvailable(
  policy: TeamHubVoiceMediaPolicy | undefined,
  options?: { readonly asrEnabled?: boolean; readonly liveEnabled?: boolean },
) {
  const modes = voiceModes(policy, options);
  return modes.dictation || modes.live;
}

/**
 * The policy a Voice Mode click starts with when the one the composer holds
 * offers no mode. Right after Linger starts, the composer can read the policy
 * before the Computer reconnects and reports its local speech, so a saved
 * local speech choice reads as no voice at all and the click would ask for a
 * cloud key. This reads the policy again and, while the saved choice is local
 * speech, waits for the Computer to report it. It resolves with the last
 * policy read; a policy that still offers no mode means asking for a key.
 */
export async function resolveVoiceModePolicy(input: {
  asrEnabled?: boolean;
  client: TeamHubClient;
  tenantId: string;
  liveEnabled?: boolean;
  signal?: AbortSignal;
  /** Called once when the click starts waiting for local speech. */
  onWaitingForLocalSpeech?: () => void;
}): Promise<TeamHubVoiceMediaPolicy | undefined> {
  const { asrEnabled, client, liveEnabled, signal, tenantId } = input;
  const options = { asrEnabled, liveEnabled };
  let policy = await refreshVoiceMediaPolicy(client, tenantId);
  if (!policy || voiceModeAvailable(policy, options)) return policy;
  if (asrEnabled === false || policy.local_speech_enabled !== true) {
    return policy;
  }
  const settings = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/voice-settings", {
      params: { path: { tenantId } },
      signal,
    }),
  ).catch(() => undefined);
  if (!settings || !savedLocalSpeech(settings)) return policy;
  input.onWaitingForLocalSpeech?.();
  const deadline = Date.now() + localSpeechWaitMs;
  while (Date.now() < deadline && !signal?.aborted) {
    await waitForVoiceDelay(localSpeechPollMs, signal);
    policy = (await refreshVoiceMediaPolicy(client, tenantId)) ?? policy;
    if (voiceModeAvailable(policy, options)) return policy;
  }
  return policy;
}

function savedLocalSpeech(settings: TeamHubVoiceSettings): boolean {
  if (settings.speech_provider === "local") return true;
  return (
    settings.speech_provider === "auto" &&
    Boolean(settings.local_model_id || settings.local_computer_id)
  );
}
