import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";

import { voiceSpeechSwitchMessages } from "./voice-speech-switch.messages";

const cloudAsrSwitchableFailureCodes = new Set([
  "asr_auth_rejected",
  "asr_balance_exhausted",
  "asr_connect_timeout",
  "asr_key_missing",
  "asr_permission_denied",
  "asr_transport_timeout",
  "network_dns",
  "network_pipe",
  "network_proxy",
  "network_refused",
  "network_reset",
  "network_timeout",
  "network_tls",
  "runtime_not_ready",
]);

/**
 * Whether an ASR failure code represents a cloud speech provider or network
 * failure that switching to an on-device speech model can resolve. Local ASR,
 * microphone, and recorder/media/materialization codes always return false.
 */
export function isCloudAsrSwitchableFailure(code: string | undefined): boolean {
  if (!code) return false;
  if (code.startsWith("local_asr_")) return false;
  return (
    cloudAsrSwitchableFailureCodes.has(code) ||
    code.startsWith("asr_http_") ||
    code.startsWith("asr_provider_")
  );
}

/**
 * Capability gate for offering the "Switch to Local Speech Model" CTA. Returns
 * false on SaaS (`local_speech_enabled: false`), when no online Computer offers
 * local speech (`local_speech_available: false`), when local speech is already
 * active, or when the failure is not a switchable cloud ASR failure.
 */
export function canOfferSwitchToLocalSpeech(
  policy: TeamHubVoiceMediaPolicy | undefined,
  errorCode: string | undefined,
): boolean {
  return Boolean(
    policy?.local_speech_enabled &&
    policy.local_speech_available &&
    policy.active_speech_provider !== "local" &&
    isCloudAsrSwitchableFailure(errorCode),
  );
}

/** Picks shorter "Switch to Local Speech" copy once a local model is already downloaded. */
export function switchToLocalSpeechMessage(
  policy: TeamHubVoiceMediaPolicy | undefined,
) {
  return policy?.local_speech_ready
    ? voiceSpeechSwitchMessages.switchToLocal
    : voiceSpeechSwitchMessages.switchToLocalModel;
}

export function voiceLocalSettingsPath(tenantId: string) {
  return `/t/${tenantId}/settings/voice?tab=local`;
}
