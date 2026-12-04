import type {
  TeamHubLocalSpeechEffectiveDevice,
  TeamHubLocalSpeechErrorCode,
  TeamHubLocalSpeechFallbackReason,
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { downloadSourceMessage } from "@/features/local-models/download-source-label";
import { formatRemainingTime } from "@/features/local-models/local-models-rules";

import { voiceSettingsMessages as m } from "./voice-settings.messages";

const fallbackMessages: Record<
  TeamHubLocalSpeechFallbackReason,
  Message<string>
> = {
  cpu_optimal_for_int8: m.fallbackCpuOptimalForInt8,
  driver_update_required: m.fallbackDriverUpdateRequired,
  gpu_engine_unavailable: m.fallbackGpuEngineUnavailable,
  gpu_init_failed: m.fallbackGpuInitFailed,
  gpu_unsupported_platform: m.fallbackGpuUnsupportedPlatform,
  insufficient_unified_memory: m.fallbackInsufficientUnifiedMemory,
  insufficient_vram: m.fallbackInsufficientVram,
  memory_pressure_critical: m.fallbackMemoryPressureCritical,
  memory_pressure_warn: m.fallbackMemoryPressureWarn,
  no_supported_gpu: m.fallbackNoSupportedGpu,
  runtime_oom_fallback: m.fallbackRuntimeOomFallback,
  vulkan_unavailable: m.fallbackVulkanUnavailable,
  yielded_to_llm: m.fallbackYieldedToLlm,
};

const actionErrorMessages: Record<
  TeamHubLocalSpeechErrorCode,
  Message<string>
> = {
  LOCAL_COMPUTER_OFFLINE: m.errorComputerOffline,
  LOCAL_SPEECH_ACTION_FAILED: m.errorActionFailed,
  LOCAL_SPEECH_ACTION_FORBIDDEN: m.errorForbidden,
  LOCAL_SPEECH_ACTION_UNCONFIRMED: m.errorActionUnconfirmed,
  LOCAL_SPEECH_DISK_INSUFFICIENT: m.errorDiskInsufficient,
  LOCAL_SPEECH_INVALID_STATE: m.errorInvalidState,
  LOCAL_SPEECH_JOB_RUNNING: m.errorJobRunning,
  LOCAL_SPEECH_MEMORY_INSUFFICIENT: m.errorMemoryInsufficient,
  LOCAL_SPEECH_MODEL_UNKNOWN: m.errorModelUnknown,
  LOCAL_SPEECH_PLATFORM_UNSUPPORTED: m.errorPlatformUnsupported,
  LOCAL_SPEECH_SERVICE_UNAVAILABLE: m.errorServiceUnavailable,
  LOCAL_SPEECH_UNAVAILABLE: m.errorUnavailable,
};

type UnavailableCode = NonNullable<TeamHubLocalSpeechView["reason"]>["code"];

const unavailableMessages: Record<UnavailableCode, Message<string>> = {
  NOT_REPORTED: m.unavailableNotReported,
  SPEECH_UNSUPPORTED: m.unavailableSpeechUnsupported,
  TOOL_FAILED: m.unavailableToolFailed,
  TOOL_NOT_INSTALLED: m.unavailableToolNotInstalled,
};

export function fallbackReasonCopy(
  reason: TeamHubLocalSpeechFallbackReason,
  t: Translate,
): string {
  return t(fallbackMessages[reason]);
}

export function isGpuDevice(
  device: TeamHubLocalSpeechEffectiveDevice | null | undefined,
): boolean {
  return Boolean(device && device !== "cpu");
}

export function speechActionErrorCopy(
  code: string | undefined,
  t: Translate,
): string {
  if (code && Object.hasOwn(actionErrorMessages, code)) {
    return t(actionErrorMessages[code as TeamHubLocalSpeechErrorCode]);
  }
  return t(m.errorActionFailed);
}

export function speechUnavailableMessage(
  code: UnavailableCode | undefined,
): Message<string> {
  if (code && Object.hasOwn(unavailableMessages, code)) {
    return unavailableMessages[code];
  }
  return m.unavailableToolNotInstalled;
}

export function formatSpeechSize(bytes: number, t: Translate): string {
  const kb = Math.max(1, Math.round(bytes / 1024));
  // On a slow link the first megabyte and the speed stay below 1 MB.
  if (kb < 1024) {
    return t(m.sizeKb, { kb });
  }
  const mb = bytes / (1024 * 1024);
  const roundedMb = Math.round(mb);
  if (roundedMb < 1024) {
    return t(m.sizeMb, { mb: roundedMb });
  }
  return t(m.sizeGb, { gb: (mb / 1024).toFixed(1) });
}

/** Match TeamHub dispatch, including a configured model that has unloaded while idle. */
export function resolveSelectedSpeechModel(
  models: readonly TeamHubLocalSpeechModel[],
  preferredModelId?: string | null,
  configuredModelId?: string | null,
): TeamHubLocalSpeechModel | undefined {
  const downloaded = models.filter(
    (model) =>
      model.state === "idle" ||
      model.state === "loading" ||
      model.state === "loaded",
  );
  if (preferredModelId) {
    return downloaded.find((model) => model.id === preferredModelId);
  }
  return (
    downloaded.find((model) => model.id === configuredModelId) ?? downloaded[0]
  );
}

export function formatSpeechDownloadPercent(
  download: TeamHubLocalSpeechModel["download"],
): number {
  if (!download) return 0;
  if (download.step === "verify" && download.total_bytes === 0) return 100;
  if (download.total_bytes <= 0) return 0;
  return Math.min(
    100,
    Math.max(0, Math.round((download.done_bytes / download.total_bytes) * 100)),
  );
}

function withDownloadSource(
  text: string,
  source: string | undefined,
  t: Translate,
) {
  const label = downloadSourceMessage(source);
  return label ? `${text} · ${t(label)}` : text;
}

export function formatSpeechDownloadStats(
  download: NonNullable<TeamHubLocalSpeechModel["download"]>,
  t: Translate,
): string {
  if (download.step === "verify") {
    return withDownloadSource(t(m.downloadStepVerify), download.source, t);
  }
  // Until the first bytes arrive the kit is still resolving the source.
  if (download.done_bytes === 0) {
    return withDownloadSource(t(m.downloadStarting), download.source, t);
  }
  const percent = formatSpeechDownloadPercent(download);
  const done = formatSpeechSize(download.done_bytes, t);
  const total = formatSpeechSize(download.total_bytes, t);
  if (download.bytes_per_second > 0) {
    const speed = formatSpeechSize(download.bytes_per_second, t);
    const remaining = download.total_bytes - download.done_bytes;
    if (remaining > 0) {
      const left = formatRemainingTime(
        Math.ceil(remaining / download.bytes_per_second),
        t,
      );
      return withDownloadSource(
        t(m.downloadProgressStatsWithTimeLeft, {
          done,
          left,
          percent,
          speed,
          total,
        }),
        download.source,
        t,
      );
    }
    return withDownloadSource(
      t(m.downloadProgressStatsWithSpeed, { done, percent, speed, total }),
      download.source,
      t,
    );
  }
  return withDownloadSource(
    t(m.downloadProgressStats, { done, percent, total }),
    download.source,
    t,
  );
}

/**
 * Monotonic download progress state so bars never run backwards when a kit
 * restarts byte counts while verifying a downloaded model file.
 */
export interface SteadyModelDownload {
  readonly bytesPerSecond: number;
  readonly doneBytes: number;
  readonly verifying: boolean;
}

export function steadyModelDownload(
  previous: SteadyModelDownload | null,
  state: string,
  download: TeamHubLocalSpeechModel["download"],
): SteadyModelDownload | null {
  if (state !== "downloading" || !download) return null;
  const doneBytes = Math.max(previous?.doneBytes ?? 0, download.done_bytes);
  const verifying =
    download.step === "verify" ||
    Boolean(previous?.verifying && download.done_bytes < previous.doneBytes);
  const bytesPerSecond =
    download.bytes_per_second > 0
      ? download.bytes_per_second
      : (previous?.bytesPerSecond ?? 0);
  if (
    previous &&
    previous.doneBytes === doneBytes &&
    previous.verifying === verifying &&
    previous.bytesPerSecond === bytesPerSecond
  ) {
    return previous;
  }
  return { bytesPerSecond, doneBytes, verifying };
}

/**
 * Throttles screen-reader live download announcements to milestone buckets
 * (starting, 25% steps, verifying) instead of reading every 1.5s poll.
 */
export function formatDownloadLiveAnnouncement({
  displayName,
  download,
  isDownloading,
  progressPercent,
  statusDownloadingText,
  t,
}: {
  readonly displayName: string;
  readonly download: TeamHubLocalSpeechModel["download"];
  readonly isDownloading: boolean;
  readonly progressPercent: number;
  readonly statusDownloadingText: string;
  readonly t: Translate;
}): string {
  if (!isDownloading) return "";
  if (download?.step === "verify") {
    return `${displayName}: ${t(m.downloadStepVerify)}`;
  }
  if (download && download.done_bytes > 0) {
    const bucket = Math.floor(progressPercent / 25) * 25;
    return `${displayName}: ${bucket}%`;
  }
  return `${displayName}: ${statusDownloadingText}`;
}

export function speechModelDescription(
  model: TeamHubLocalSpeechModel,
  t: Translate,
): string {
  if (model.id === "sensevoice-small" || model.quality_rating === "fast-cjk") {
    return t(m.modelSensevoiceDescription);
  }
  if (model.id === "qwen3-asr-0.6b") {
    return t(m.modelQwen3AsrDescription);
  }
  return t(m.modelLanguagesCount, { count: model.language_count });
}

export interface SpeechModelDetailsMeta {
  readonly parameters?: string;
  readonly publisher?: string;
  readonly quant?: string;
  readonly sourceLabel?: string;
  readonly sourceUrl?: string;
}

const knownSpeechModelMeta: Readonly<Record<string, SpeechModelDetailsMeta>> = {
  "qwen3-asr-0.6b": {
    parameters: "600M",
    publisher: "Qwen",
    quant: "INT8",
    sourceLabel: "huggingface.co/Qwen/Qwen3-ASR-0.6B",
    sourceUrl: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B",
  },
  "sensevoice-small": {
    parameters: "234M",
    publisher: "FunAudioLLM",
    quant: "INT8",
    sourceLabel: "huggingface.co/FunAudioLLM/SenseVoiceSmall",
    sourceUrl: "https://huggingface.co/FunAudioLLM/SenseVoiceSmall",
  },
};

function extractQuantFromModelName(name: string): string | undefined {
  const match = /\(([A-Za-z0-9_.-]+)\)\s*$/u.exec(name.trim());
  return match?.[1];
}

interface VoiceModelPresentation {
  readonly name: string;
  readonly feature: Message<string>;
  readonly tone: "accuracy" | "efficiency" | "multilingual";
}

const knownVoiceModels: Readonly<Record<string, VoiceModelPresentation>> = {
  "qwen3-asr-0.6b": {
    name: "Qwen3",
    feature: m.modelFeatureAccuracy,
    tone: "accuracy",
  },
  "sensevoice-small": {
    name: "SenseVoice",
    feature: m.modelFeatureEfficiency,
    tone: "efficiency",
  },
  "kokoro-v1.0-int8": {
    name: "Kokoro",
    feature: m.modelFeatureEfficiency,
    tone: "efficiency",
  },
  "moss-tts-nano-100m": {
    name: "MOSS",
    feature: m.modelFeatureMultilingual,
    tone: "multilingual",
  },
};

export function speechModelFeatureTone(
  modelId: string,
): VoiceModelPresentation["tone"] | undefined {
  return Object.hasOwn(knownVoiceModels, modelId)
    ? knownVoiceModels[modelId]!.tone
    : undefined;
}

export function speechModelFeatureLabel(
  model: Pick<TeamHubLocalSpeechModel, "id">,
  t: Translate,
): string | undefined {
  const presentation = Object.hasOwn(knownVoiceModels, model.id)
    ? knownVoiceModels[model.id]
    : undefined;
  return presentation ? t(presentation.feature) : undefined;
}

export function speechModelDisplayName(name: string, modelId?: string): string {
  if (modelId && Object.hasOwn(knownVoiceModels, modelId)) {
    return knownVoiceModels[modelId]!.name;
  }
  const cleaned = name.replace(/\s*\([A-Za-z0-9_.-]+\)\s*$/u, "").trim();
  return cleaned || name;
}

export function speechModelDetailsMeta(
  model: TeamHubLocalSpeechModel,
): SpeechModelDetailsMeta {
  if (Object.hasOwn(knownSpeechModelMeta, model.id)) {
    return knownSpeechModelMeta[model.id]!;
  }
  return {
    quant: extractQuantFromModelName(model.name),
  };
}

/** Formats canonical license identifiers into human-readable display names. */
export function formatLicenseDisplayName(license: string): string {
  if (license === "FunASR-MODEL-LICENSE-1.1") {
    return "FunASR MODEL_LICENSE v1.1";
  }
  return license;
}

const PERMISSIVE_SPEECH_LICENSES = new Set(["MIT", "APACHE-2.0"]);

/** Whether a speech model requires prominent opt-in license disclosure. */
export function requiresLicenseDisclosure(
  model: TeamHubLocalSpeechModel,
): boolean {
  return (
    Boolean(model.commercial_notice) ||
    !PERMISSIVE_SPEECH_LICENSES.has(model.license.toUpperCase())
  );
}

export interface SelectOption<T extends string | number = string> {
  label: string;
  value: T;
}

export function speechLanguageOptions(t: Translate): readonly SelectOption[] {
  return [
    { label: t(m.languageAuto), value: "auto" },
    { label: t(m.languageZh), value: "zh" },
    { label: t(m.languageEn), value: "en" },
    { label: t(m.languageJa), value: "ja" },
    { label: t(m.languageKo), value: "ko" },
    { label: t(m.languageYue), value: "yue" },
    { label: t(m.languageEs), value: "es" },
    { label: t(m.languageFr), value: "fr" },
    { label: t(m.languageDe), value: "de" },
    { label: t(m.languagePt), value: "pt" },
    { label: t(m.languageRu), value: "ru" },
    { label: t(m.languageAr), value: "ar" },
    { label: t(m.languageHi), value: "hi" },
  ];
}
