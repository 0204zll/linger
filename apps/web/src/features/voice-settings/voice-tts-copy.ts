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

// Natural language-matched sample sentences so auditioning a voice never feeds
// mismatched UI-locale text to a single-language voice. Escaped code points
// keep source files English-only per repository policy.
const LANGUAGE_PREVIEW_SAMPLES: Readonly<Record<string, string>> = {
  ar: "\u0645\u0631\u062d\u0628\u064b\u0627! \u0647\u0630\u0647 \u0645\u0639\u0627\u064a\u0646\u0629 \u0635\u0648\u062a\u064a\u0629 \u0645\u0646 Linger.",
  de: "Hallo! Dies ist eine Stimmvorschau von Linger.",
  en: "Hello! This is a voice preview from Linger Read Aloud.",
  es: "\u00a1Hola! Esta es una muestra de voz de Linger.",
  fr: "Bonjour ! Voici un aper\u00e7u vocal de Linger.",
  hi: "\u0928\u092e\u0938\u094d\u0924\u0947! \u092f\u0939 Linger \u0915\u093e \u0935\u0949\u0907\u0938 \u092a\u094d\u0930\u0940\u0935\u094d\u092f\u0942 \u0939\u0948\u0964",
  it: "Ciao! Questa \u00e8 un'anteprima vocale di Linger.",
  ja: "\u3053\u3093\u306b\u3061\u306f\u3001Linger \u306e\u8aad\u307f\u4e0a\u3052\u97f3\u58f0\u30d7\u30ec\u30d3\u30e5\u30fc\u3067\u3059\u3002",
  ko: "\uc548\ub155\ud558\uc138\uc694, Linger \uc77d\uc5b4\uc8fc\uae30 \uc74c\uc131 \ubbf8\ub9ac\ub4e3\uae30\uc785\ub2c8\ub2e4.",
  pt: "Ol\u00e1! Esta \u00e9 uma pr\u00e9via de voz do Linger.",
  ru: "\u041f\u0440\u0438\u0432\u0435\u0442! \u042d\u0442\u043e \u043f\u0440\u0435\u0434\u043f\u0440\u043e\u0441\u043c\u043e\u0442\u0440 \u0433\u043e\u043b\u043e\u0441\u0430 Linger.",
  yue: "\u4f60\u597d\uff0c\u5462\u500b\u4fc2 Linger \u6717\u8b80\u5605\u8072\u7dda\u8a66\u807d\u793a\u4f8b\u3002",
  zh: "\u4f60\u597d\uff0c\u8fd9\u662f Linger \u6717\u8bfb\u7684\u97f3\u8272\u8bd5\u542c\u793a\u4f8b\u3002",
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

export function ttsModelRequiresGpuVram(
  model: TeamHubLocalTtsModel | undefined,
): boolean {
  return Boolean(model && model.gpu_supported && model.vram_estimate_bytes > 0);
}

export function isRecommendedTtsModel(
  model: TeamHubLocalTtsModel,
  models: readonly TeamHubLocalTtsModel[],
): boolean {
  const kokoro = models.find((item) =>
    item.id.toLowerCase().startsWith("kokoro"),
  );
  if (kokoro) return model.id === kokoro.id;
  const lightweight = models.find(
    (item) => !item.opt_in_only && !ttsModelRequiresGpuVram(item),
  );
  return Boolean(lightweight && model.id === lightweight.id);
}

export function formatTtsModelStatus(
  model: TeamHubLocalTtsModel,
  t: Translate,
  isInUse = false,
): string {
  switch (model.state) {
    case "loaded":
    case "idle":
      return isInUse ? t(m.ttsModelStatusInUse) : t(m.ttsModelStatusDownloaded);
    case "downloading":
      return t(m.ttsModelStatusDownloading);
    case "loading":
      return t(m.ttsModelStatusLoading);
    case "failed":
      return t(m.ttsModelStatusFailed);
    default:
      return t(m.ttsModelStatusNotDownloaded);
  }
}

export function formatTtsMemoryPill(
  model: TeamHubLocalTtsModel,
  t: Translate,
): string {
  if (!ttsModelRequiresGpuVram(model)) {
    return t(m.ttsModelPillCpuOnly);
  }
  return t(m.ttsModelPillGpuVram, {
    vram: formatSpeechSize(model.vram_estimate_bytes, t),
  });
}

export function formatTtsLanguagesSummary(
  model: TeamHubLocalTtsModel,
  t: Translate,
): string {
  const explicit: string[] = [];
  for (const lang of model.languages) {
    const normalized = lang.trim().toUpperCase();
    if (normalized.length > 0 && normalized !== "AUTO") {
      explicit.push(normalized);
    }
  }
  if (
    explicit.length > 0 &&
    explicit.length <= 4 &&
    model.language_count <= 4
  ) {
    return explicit.join(", ");
  }
  if (model.language_count > 10) {
    return t(m.modelLanguagesCount, { count: model.language_count });
  }
  if (model.language_count > 0) {
    return t(m.factLanguagesExact, { count: model.language_count });
  }
  return explicit.length > 0
    ? explicit.join(", ")
    : t(m.factLanguagesMultilingual);
}

export function formatTtsCoexistHint(
  model: TeamHubLocalTtsModel | undefined,
  policy: TeamHubVoiceTtsCoexistPolicy,
  t: Translate,
): string {
  if (!model || !ttsModelRequiresGpuVram(model)) {
    return t(m.ttsCoexistHintGenericYield);
  }
  const name = speechModelDisplayName(model.name);
  switch (policy) {
    case "keep_both":
      return t(m.ttsCoexistHintGpuKeepBoth, { name });
    default:
      return t(m.ttsCoexistHintGpuYield, { name });
  }
}

/** Extracts the normalized primary language key from a BCP-47 voice language tag. */
export function normalizeVoiceLanguageKey(
  tag: string | null | undefined,
): string | undefined {
  if (!tag) return undefined;
  const cleaned = tag.trim().replaceAll("_", "-").toLowerCase();
  if (
    !cleaned ||
    cleaned === "auto" ||
    cleaned === "multi" ||
    cleaned === "multilingual"
  ) {
    return undefined;
  }
  if (cleaned === "zh-hk" || cleaned === "yue" || cleaned.startsWith("yue-")) {
    return "yue";
  }
  const [primary] = cleaned.split("-");
  return primary || undefined;
}

/**
 * Picks a natural audition sample matching the selected voice's language so
 * previewing an English voice in Chinese UI (or vice versa) never feeds
 * mismatched text. Falls back to the UI locale sample for multilingual or
 * unspecified voices.
 */
export function resolveTtsPreviewSample(
  voiceLanguage: string | null | undefined,
  fallbackText: string,
): string {
  const key = normalizeVoiceLanguageKey(voiceLanguage);
  if (key && Object.hasOwn(LANGUAGE_PREVIEW_SAMPLES, key)) {
    return LANGUAGE_PREVIEW_SAMPLES[key]!;
  }
  return fallbackText;
}

const languageDisplayNamesCache = new Map<string, Intl.DisplayNames | null>();

function getLanguageDisplayNames(uiLocale: string): Intl.DisplayNames | null {
  if (languageDisplayNamesCache.has(uiLocale)) {
    return languageDisplayNamesCache.get(uiLocale) ?? null;
  }
  try {
    const formatter = new Intl.DisplayNames([uiLocale], { type: "language" });
    languageDisplayNamesCache.set(uiLocale, formatter);
    return formatter;
  } catch {
    languageDisplayNamesCache.set(uiLocale, null);
    return null;
  }
}

/** Formats a BCP-47 language tag into a localized human-readable label. */
export function formatVoiceLanguageName(
  languageTag: string | null | undefined,
  uiLocale: string,
): string | undefined {
  if (!languageTag) return undefined;
  const cleaned = languageTag.trim().replaceAll("_", "-");
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (lower === "auto" || lower === "multi" || lower === "multilingual") {
    return undefined;
  }
  try {
    const formatted = getLanguageDisplayNames(uiLocale)?.of(cleaned);
    if (formatted) return formatted;
  } catch {
    // Fall back to normalized code when Intl.DisplayNames rejects a non-standard tag.
  }
  return cleaned.toUpperCase();
}

function formatVoiceGender(
  gender: string | undefined,
  t: Translate | undefined,
): string | undefined {
  if (!gender || !t) return undefined;
  switch (gender.trim().toLowerCase()) {
    case "female":
      return t(m.ttsVoiceGenderFemale);
    case "male":
      return t(m.ttsVoiceGenderMale);
    case "neutral":
      return t(m.ttsVoiceGenderNeutral);
    default:
      return undefined;
  }
}

export function formatTtsVoiceLabel(
  voice: TeamHubLocalTtsVoice,
  t?: Translate,
  uiLocale = "en",
): string {
  const parts: string[] = [voice.name];
  const genderLabel = formatVoiceGender(voice.gender, t);
  if (genderLabel) parts.push(genderLabel);
  if (voice.is_clone && t) {
    parts.push(t(m.ttsVoiceCloneTag));
  }
  const languageLabel = formatVoiceLanguageName(voice.language, uiLocale);
  if (languageLabel) parts.push(languageLabel);
  return parts.join(" · ");
}

/** Whether the active voice triggers the voice cloning consent reminder. */
export function isCloningVoice(
  voice: TeamHubLocalTtsVoice | undefined,
): boolean {
  return voice?.is_clone === true;
}

export interface VoiceLanguageGroup<
  TOption extends {
    readonly label: string;
    readonly lang?: string;
    readonly value: string;
  },
> {
  readonly isCurrentUiLanguage: boolean;
  readonly key: string;
  readonly label: string;
  readonly options: readonly TOption[];
}

/**
 * Groups voice options by primary language display name and pins the group
 * matching the current UI language at the top.
 */
export function groupVoicesByLanguage<
  TOption extends {
    readonly label: string;
    readonly lang?: string;
    readonly value: string;
  },
>(
  options: readonly TOption[],
  uiLocale: string,
  otherGroupLabel: string,
): VoiceLanguageGroup<TOption>[] {
  const uiPrimary = normalizeVoiceLanguageKey(uiLocale);
  const buckets = new Map<
    string,
    { isCurrentUiLanguage: boolean; label: string; options: TOption[] }
  >();

  for (const option of options) {
    const primary = normalizeVoiceLanguageKey(option.lang);
    const key = primary ?? "__other__";
    let bucket = buckets.get(key);
    if (!bucket) {
      const label = primary
        ? (formatVoiceLanguageName(primary, uiLocale) ?? primary.toUpperCase())
        : otherGroupLabel;
      bucket = {
        isCurrentUiLanguage: Boolean(
          uiPrimary &&
          primary &&
          (primary === uiPrimary || (uiPrimary === "zh" && primary === "yue")),
        ),
        label,
        options: [],
      };
      buckets.set(key, bucket);
    }
    bucket.options.push(option);
  }

  return [...buckets.entries()]
    .map(([key, bucket]) => ({
      isCurrentUiLanguage: bucket.isCurrentUiLanguage,
      key,
      label: bucket.label,
      options: bucket.options,
    }))
    .sort((left, right) => {
      if (left.isCurrentUiLanguage !== right.isCurrentUiLanguage) {
        return left.isCurrentUiLanguage ? -1 : 1;
      }
      if (left.key === "__other__" && right.key !== "__other__") return 1;
      if (right.key === "__other__" && left.key !== "__other__") return -1;
      return left.label.localeCompare(right.label, uiLocale);
    });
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
  configModelId?: string | null,
): TeamHubLocalTtsModel | undefined {
  if (models.length === 0) return undefined;
  if (configuredModelId) {
    return models.find((item) => item.id === configuredModelId);
  }
  const active = models.find((item) => item.active && item.state !== "absent");
  if (active) return active;
  if (configModelId) {
    return models.find(
      (item) => item.id === configModelId && item.state !== "absent",
    );
  }
  return undefined;
}
