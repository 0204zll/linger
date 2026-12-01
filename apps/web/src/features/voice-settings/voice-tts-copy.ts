import type {
  TeamHubLocalTtsErrorCode,
  TeamHubLocalTtsFallbackReason,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubLocalTtsVoice,
  TeamHubVoiceTtsCoexistPolicy,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  fallbackReasonCopy,
  formatSpeechSize,
  speechModelDisplayName,
} from "./voice-speech-copy";

type KnownTtsErrorCode =
  | TeamHubLocalTtsErrorCode
  | "LOCAL_TTS_SYNTHESIZE_FAILED"
  | "LOCAL_TTS_UNSUPPORTED"
  | "LOCAL_TTS_VOICE_UNKNOWN";

const ttsActionErrorMessages: Record<KnownTtsErrorCode, Message<string>> = {
  LOCAL_COMPUTER_OFFLINE: m.errorComputerOffline,
  LOCAL_TTS_ACTION_FAILED: m.ttsErrorActionFailed,
  LOCAL_TTS_ACTION_FORBIDDEN: m.ttsErrorForbidden,
  LOCAL_TTS_ACTION_UNCONFIRMED: m.errorActionUnconfirmed,
  LOCAL_TTS_DISK_INSUFFICIENT: m.errorDiskInsufficient,
  LOCAL_TTS_INVALID_STATE: m.errorInvalidState,
  LOCAL_TTS_JOB_RUNNING: m.ttsErrorJobRunning,
  LOCAL_TTS_MEMORY_INSUFFICIENT: m.errorMemoryInsufficient,
  LOCAL_TTS_MODEL_UNKNOWN: m.ttsErrorModelUnknown,
  LOCAL_TTS_PLATFORM_UNSUPPORTED: m.ttsErrorPlatformUnsupported,
  LOCAL_TTS_SERVICE_UNAVAILABLE: m.ttsErrorServiceUnavailable,
  LOCAL_TTS_SYNTHESIZE_FAILED: m.ttsErrorSynthesizeFailed,
  LOCAL_TTS_UNAVAILABLE: m.ttsErrorUnavailable,
  LOCAL_TTS_UNSUPPORTED: m.ttsErrorUnsupported,
  LOCAL_TTS_VOICE_UNKNOWN: m.ttsErrorVoiceUnknown,
};

type TtsUnavailableCode = NonNullable<TeamHubLocalTtsView["reason"]>["code"];

const ttsUnavailableMessages: Record<TtsUnavailableCode, Message<string>> = {
  NOT_REPORTED: m.ttsUnavailableNotReported,
  TOOL_FAILED: m.ttsUnavailableToolFailed,
  TOOL_NOT_INSTALLED: m.ttsUnavailableToolNotInstalled,
  TTS_UNSUPPORTED: m.ttsUnavailableUnsupportedBody,
};

export function ttsFallbackReasonCopy(
  reason: TeamHubLocalTtsFallbackReason,
  t: Translate,
): string {
  if (reason === "yielded_to_stt") {
    return t(m.ttsFallbackYieldedToStt);
  }
  return fallbackReasonCopy(reason, t);
}

export function ttsActionErrorCopy(
  code: string | undefined,
  t: Translate,
): string {
  if (code && Object.hasOwn(ttsActionErrorMessages, code)) {
    return t(ttsActionErrorMessages[code as KnownTtsErrorCode]);
  }
  return t(m.ttsErrorActionFailed);
}

export function ttsUnavailableMessage(
  code: TtsUnavailableCode | undefined,
): Message<string> {
  if (code && Object.hasOwn(ttsUnavailableMessages, code)) {
    return ttsUnavailableMessages[code];
  }
  return m.ttsUnavailableToolNotInstalled;
}

const PERMISSIVE_TTS_LICENSES = new Set(["MIT", "APACHE-2.0"]);

export function requiresTtsLicenseDisclosure(
  model: TeamHubLocalTtsModel,
): boolean {
  return (
    Boolean(model.opt_in_only) ||
    Boolean(model.commercial_notice) ||
    !PERMISSIVE_TTS_LICENSES.has(model.license.toUpperCase())
  );
}

export function formatTtsModelStatus(
  model: TeamHubLocalTtsModel,
  t: Translate,
): string {
  const size = formatSpeechSize(model.disk_size_bytes, t);
  switch (model.state) {
    case "loaded":
      return t(m.ttsModelStatusLoaded, { size });
    case "idle":
      return t(m.ttsModelStatusDownloaded, { size });
    case "downloading":
      return t(m.ttsModelStatusDownloading);
    case "loading":
      return t(m.ttsModelStatusLoading);
    case "failed":
      return t(m.ttsModelStatusFailed);
    default:
      return t(m.ttsModelStatusNotDownloaded, { size });
  }
}

export function formatTtsMemoryPill(
  model: TeamHubLocalTtsModel,
  t: Translate,
): string {
  if (!model.gpu_supported || model.vram_estimate_bytes === 0) {
    return t(m.ttsModelPillCpuOnly);
  }
  return t(m.ttsModelPillGpuVram, {
    vram: formatSpeechSize(model.vram_estimate_bytes, t),
  });
}

export function formatTtsCoexistHint(
  model: TeamHubLocalTtsModel | undefined,
  policy: TeamHubVoiceTtsCoexistPolicy,
  t: Translate,
): string {
  if (!model) {
    return t(m.ttsCoexistHintGenericYield);
  }
  const name = speechModelDisplayName(model.name);
  if (!model.gpu_supported || model.vram_estimate_bytes === 0) {
    return t(m.ttsCoexistHintCpuOnly, { name });
  }
  switch (policy) {
    case "keep_both":
      return t(m.ttsCoexistHintGpuKeepBoth, { name });
    case "unload_chat":
      return t(m.ttsCoexistHintGpuUnloadChat, { name });
    default:
      return t(m.ttsCoexistHintGpuYield, { name });
  }
}

export function formatTtsVoiceLabel(voice: TeamHubLocalTtsVoice): string {
  const parts = [voice.name];
  if (voice.language) parts.push(voice.language.toUpperCase());
  return parts.length > 1 ? `${parts[0]} (${parts[1]})` : parts[0]!;
}

/** Whether the active voice triggers the GB 45438-2025 voice cloning reminder. */
export function isCloningVoice(
  voice: TeamHubLocalTtsVoice | undefined,
): boolean {
  return voice?.is_clone === true;
}

export function formatSpeedBadge(speed: number): string {
  return `${speed.toFixed(2)}x`;
}

export function formatVolumeBadge(volume: number): string {
  return `${Math.round(volume)}%`;
}

export function resolveSelectedTtsModel(
  models: readonly TeamHubLocalTtsModel[],
  configuredModelId: string | null | undefined,
): TeamHubLocalTtsModel | undefined {
  if (models.length === 0) return undefined;
  if (configuredModelId) {
    const match = models.find((item) => item.id === configuredModelId);
    if (match) return match;
  }
  return (
    models.find((item) => item.active) ??
    models.find((item) => item.state === "loaded" || item.state === "idle") ??
    models[0]
  );
}
