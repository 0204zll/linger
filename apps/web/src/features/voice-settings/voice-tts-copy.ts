import type {
  TeamHubLocalTtsErrorCode,
  TeamHubLocalTtsFallbackReason,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubLocalTtsVoice,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  fallbackReasonCopy,
  type SpeechModelDetailsMeta,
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

const knownTtsModelMeta: Readonly<Record<string, SpeechModelDetailsMeta>> = {
  "kokoro-v1.1-zh": {
    parameters: "82M",
    publisher: "Hexgrad",
    quant: "FP32",
    sourceLabel: "huggingface.co/hexgrad/Kokoro-82M-v1.1-zh",
    sourceUrl: "https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh",
  },
  "moss-tts-nano-100m": {
    parameters: "100M",
    publisher: "OpenMOSS",
    quant: "ONNX",
    sourceLabel: "huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano",
    sourceUrl: "https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano",
  },
  "qwen3-tts-0.6b-customvoice": {
    parameters: "600M",
    publisher: "Qwen",
    quant: "GGUF",
    sourceLabel: "huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
    sourceUrl: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
  },
  "qwen3-tts-1.7b-customvoice": {
    parameters: "1.7B",
    publisher: "Qwen",
    quant: "GGUF",
    sourceLabel: "huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
    sourceUrl: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
  },
};

function extractTtsQuantFromName(name: string): string | undefined {
  const match = /\(([A-Za-z0-9_.-]+)\)\s*$/u.exec(name.trim());
  return match?.[1];
}

export function ttsModelDetailsMeta(
  model: TeamHubLocalTtsModel,
): SpeechModelDetailsMeta {
  if (Object.hasOwn(knownTtsModelMeta, model.id)) {
    return knownTtsModelMeta[model.id]!;
  }
  return {
    quant: extractTtsQuantFromName(model.name),
  };
}

export function ttsModelDescription(
  model: TeamHubLocalTtsModel,
  t: Translate,
): string {
  if (model.id === "kokoro-v1.1-zh") {
    return t(m.modelKokoroDescription);
  }
  if (model.id === "moss-tts-nano-100m") {
    return t(m.modelMossTtsDescription);
  }
  if (model.id.startsWith("qwen3-tts-")) {
    return t(m.modelQwen3TtsDescription);
  }
  return t(m.modelLanguagesCount, { count: model.language_count });
}

export function formatTtsVoiceLabel(voice: TeamHubLocalTtsVoice): string {
  return voice.name;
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

export interface SystemVoiceDescriptor {
  readonly default?: boolean;
  readonly lang?: string;
  readonly localService?: boolean;
  readonly name: string;
  readonly voiceURI?: string;
}

export interface SystemVoiceOption {
  readonly label: string;
  readonly value: string;
}

export interface GroupedSystemVoices {
  readonly other: readonly SystemVoiceOption[];
  readonly preferred: readonly SystemVoiceOption[];
}

const MAX_CURATED_SYSTEM_VOICES = 6;

// macOS exposes 120+ legacy robotic Eloquence voices and novelty sound effects.
// Safari exposes them under bundle URI prefixes, while Chrome and Electron set
// voiceURI === name (often with localized parenthetical locale suffixes).
const LOW_PRIORITY_SYSTEM_URI_PREFIXES = [
  "com.apple.eloquence.",
  "com.apple.speech.synthesis.voice.",
];

const LOW_PRIORITY_SYSTEM_VOICE_NAMES = new Set([
  "albert",
  "bad news",
  "bahh",
  "bells",
  "boing",
  "bubbles",
  "cellos",
  "eddy",
  "flo",
  "fred",
  "good news",
  "grandma",
  "grandpa",
  "jester",
  "junior",
  "kathy",
  "organ",
  "ralph",
  "reed",
  "rocko",
  "sandy",
  "shelley",
  "superstar",
  "trinoids",
  "whisper",
  "wobble",
  "zarvox",
]);

// Well-sounding OS voices on Windows (Natural neural + OneCore/SAPI) and macOS
// (built-in + optional enhanced). The order only breaks ties among voices of
// the same language; the Human's languages decide which languages come first.
const CURATED_SYSTEM_VOICE_KEYS: readonly string[] = [
  "microsoft xiaoxiao",
  "microsoft yunxi",
  "microsoft xiaoyi",
  "microsoft yunjian",
  "tingting",
  "limu",
  "yushu",
  "yue",
  "meijia",
  "sinji",
  "microsoft huihui",
  "microsoft kangkang",
  "microsoft yaoyao",
  "microsoft yunyang",
  "microsoft hsiaochen",
  "microsoft hiumaan",
  "microsoft hanhan",
  "microsoft tracy",
  "microsoft danny",
  "microsoft zhiwei",
  "microsoft wanlung",
  "lili",
  "han",
  "shanshan",
  "microsoft aria",
  "microsoft jenny",
  "microsoft guy",
  "microsoft zira",
  "microsoft david",
  "samantha",
  "daniel",
  "karen",
  "moira",
  "tessa",
  "alex",
];

function extractSystemVoiceBaseName(name: string): string {
  // Strip ASCII "(" or fullwidth "\uFF08" parenthetical suffixes and Windows
  // " - <Locale>" suffixes so OS voice matching stays independent of OS locale.
  const beforeParen = name.split(/[(\uFF08]/u)[0] ?? name;
  const beforeDash = beforeParen.split(/\s+-\s+/u)[0] ?? beforeParen;
  return beforeDash.trim().toLowerCase().replace(/\s+/gu, " ");
}

function normalizeSystemVoiceSpeakerKey(name: string): string {
  return extractSystemVoiceBaseName(name)
    .replace(/\b(?:desktop|online|natural)\b/gu, " ")
    .replace(/-/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Whether a SpeechSynthesis voice is a legacy Eloquence or novelty voice. */
export function isLowPrioritySystemVoice(
  voice: Pick<SystemVoiceDescriptor, "name" | "voiceURI">,
): boolean {
  const uri = voice.voiceURI;
  if (
    uri &&
    LOW_PRIORITY_SYSTEM_URI_PREFIXES.some((prefix) => uri.startsWith(prefix))
  ) {
    return true;
  }
  return LOW_PRIORITY_SYSTEM_VOICE_NAMES.has(
    extractSystemVoiceBaseName(voice.name),
  );
}

function isMicrosoftNaturalVoice(voice: SystemVoiceDescriptor): boolean {
  const lower = voice.name.toLowerCase();
  return lower.startsWith("microsoft ") && /\bnatural\b/u.test(lower);
}

function isReliableOsVoice(voice: SystemVoiceDescriptor): boolean {
  return voice.localService !== false || isMicrosoftNaturalVoice(voice);
}

function voiceQualityRank(voice: SystemVoiceDescriptor): number {
  const uri = voice.voiceURI ?? "";
  const lowerName = voice.name.toLowerCase();
  if (
    uri.startsWith("com.apple.voice.premium.") ||
    /\bpremium\b/u.test(lowerName)
  ) {
    return 0;
  }
  if (
    uri.startsWith("com.apple.voice.enhanced.") ||
    /\benhanced\b/u.test(lowerName)
  ) {
    return 1;
  }
  if (isMicrosoftNaturalVoice(voice)) {
    return 2;
  }
  if (voice.localService !== false) {
    return 3;
  }
  return 4;
}

function primaryLangSubtag(tag: string | undefined): string {
  if (!tag) return "";
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
}

function normalizedLangTag(tag: string | undefined): string {
  return (tag ?? "").trim().toLowerCase().replace(/_/gu, "-");
}

function curatedKeyRank(
  voice: SystemVoiceDescriptor,
  curatedKeys: readonly string[],
): number {
  const key = normalizeSystemVoiceSpeakerKey(voice.name);
  const index = curatedKeys.indexOf(key);
  return index >= 0 ? index : Number.POSITIVE_INFINITY;
}

function deduplicateSystemVoiceVariants<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
): T[] {
  const bestBySpeaker = new Map<string, T>();
  for (const voice of voices) {
    const speakerKey = normalizeSystemVoiceSpeakerKey(voice.name);
    const langKey = normalizedLangTag(voice.lang);
    const dedupeKey = speakerKey
      ? `${speakerKey}|${langKey}`
      : voice.voiceURI || voice.name;
    const existing = bestBySpeaker.get(dedupeKey);
    if (!existing) {
      bestBySpeaker.set(dedupeKey, voice);
      continue;
    }
    const qualityDiff = voiceQualityRank(voice) - voiceQualityRank(existing);
    if (
      qualityDiff < 0 ||
      (qualityDiff === 0 &&
        voice.localService !== false &&
        existing.localService === false)
    ) {
      bestBySpeaker.set(dedupeKey, voice);
    }
  }
  return [...bestBySpeaker.values()];
}

function rankCuratedSystemVoices<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
  preferredLanguages?: readonly string[],
): T[] {
  const { activePool, langRank } = curatedSystemVoicePool(
    voices,
    preferredLanguages,
  );
  const preferredMatches = activePool.filter((voice) =>
    Number.isFinite(langRank(voice.lang)),
  );
  const candidates =
    preferredMatches.length > 0 ? preferredMatches : activePool;

  return [...candidates]
    .sort((left, right) => {
      const rankDiff = langRank(left.lang) - langRank(right.lang);
      if (rankDiff !== 0) return rankDiff;
      const curatedDiff =
        curatedKeyRank(left, CURATED_SYSTEM_VOICE_KEYS) -
        curatedKeyRank(right, CURATED_SYSTEM_VOICE_KEYS);
      if (curatedDiff !== 0) return curatedDiff;
      const qualityDiff = voiceQualityRank(left) - voiceQualityRank(right);
      if (qualityDiff !== 0) return qualityDiff;
      const localDiff =
        Number(right.localService !== false) -
        Number(left.localService !== false);
      if (localDiff !== 0) return localDiff;
      const defaultDiff =
        Number(Boolean(right.default)) - Number(Boolean(left.default));
      if (defaultDiff !== 0) return defaultDiff;
      const langDiff = normalizedLangTag(left.lang).localeCompare(
        normalizedLangTag(right.lang),
      );
      if (langDiff !== 0) return langDiff;
      return left.name.localeCompare(right.name);
    })
    .slice(0, MAX_CURATED_SYSTEM_VOICES);
}

/**
 * The deduplicated, reliable OS voices worth offering, and each language's
 * rank among the Human's preferred languages followed by the OS default
 * voice's language, so no language is favored by name.
 */
function curatedSystemVoicePool<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
  preferredLanguages?: readonly string[],
): {
  readonly activePool: T[];
  readonly langRank: (lang: string | undefined) => number;
} {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const voice of voices) {
    const id = voice.voiceURI || voice.name;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(voice);
  }
  const modernVoices = unique.filter(
    (voice) => !isLowPrioritySystemVoice(voice),
  );
  const pool = deduplicateSystemVoiceVariants(
    modernVoices.length > 0 ? modernVoices : unique,
  );
  const reliablePool = pool.filter(isReliableOsVoice);
  const activePool = reliablePool.length > 0 ? reliablePool : pool;

  const preferredSubtags: string[] = [];
  const languages = [
    ...(preferredLanguages ?? []),
    ...unique.filter((voice) => voice.default).map((voice) => voice.lang),
  ];
  for (const lang of languages) {
    const subtag = primaryLangSubtag(lang);
    if (subtag && !preferredSubtags.includes(subtag)) {
      preferredSubtags.push(subtag);
    }
  }
  const langRank = (lang: string | undefined): number => {
    const subtag = primaryLangSubtag(lang);
    const index = subtag ? preferredSubtags.indexOf(subtag) : -1;
    return index >= 0 ? index : Number.POSITIVE_INFINITY;
  };
  return { activePool, langRank };
}

/**
 * The languages the Human reads in, most preferred first: the interface
 * language, then the browser's.
 */
export function preferredSystemVoiceLanguages(): string[] {
  const langs: string[] = [];
  if (typeof document !== "undefined" && document.documentElement.lang) {
    langs.push(document.documentElement.lang);
  }
  if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) {
      langs.push(...navigator.languages);
    }
    if (navigator.language) langs.push(navigator.language);
  }
  return langs;
}

/**
 * Selects the default browser SpeechSynthesis voice when no explicit voice is
 * configured: a curated OS voice in the Human's first language that has one,
 * never a legacy Eloquence or novelty voice.
 */
export function selectDefaultSystemVoice<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
  preferredLanguages?: readonly string[],
): T | undefined {
  return rankCuratedSystemVoices(voices, preferredLanguages)[0];
}

function formatSystemVoiceLabel(voice: SystemVoiceDescriptor): string {
  // Drop trailing Windows " - <Language (Region)>" suffixes while preserving
  // speaker names and quality markers such as "Online (Natural)" or "(Enhanced)".
  const trimmed = voice.name.split(/\s+-\s+/u)[0]?.trim();
  return trimmed || voice.name;
}

/**
 * Deduplicates, strips macOS Eloquence/novelty clutter, and curates a concise
 * set of OS voices in the Human's languages, listing the reliable voices of
 * every other language after them. A saved voice is always listed.
 */
export function groupSystemVoices(
  voices: readonly SystemVoiceDescriptor[],
  options?: {
    readonly preferredLanguages?: readonly string[];
    readonly selectedVoiceId?: string | null;
  },
): GroupedSystemVoices {
  const curated = rankCuratedSystemVoices(voices, options?.preferredLanguages);
  const { activePool } = curatedSystemVoicePool(
    voices,
    options?.preferredLanguages,
  );
  const shownLanguages = new Set(
    curated.map((voice) => primaryLangSubtag(voice.lang)),
  );
  const curatedIds = new Set(curated.map(systemVoiceId));
  const otherVoices = activePool
    .filter(
      (voice) =>
        !curatedIds.has(systemVoiceId(voice)) &&
        !shownLanguages.has(primaryLangSubtag(voice.lang)),
    )
    .sort(
      (left, right) =>
        normalizedLangTag(left.lang).localeCompare(
          normalizedLangTag(right.lang),
        ) || left.name.localeCompare(right.name),
    );
  const preferredVoices = [...curated];

  const selectedId = options?.selectedVoiceId;
  const selected = selectedId
    ? voices.find(
        (voice) => voice.voiceURI === selectedId || voice.name === selectedId,
      )
    : undefined;
  if (
    selected &&
    !isLowPrioritySystemVoice(selected) &&
    ![...preferredVoices, ...otherVoices].some(
      (voice) => systemVoiceId(voice) === systemVoiceId(selected),
    )
  ) {
    (shownLanguages.has(primaryLangSubtag(selected.lang))
      ? preferredVoices
      : otherVoices
    ).push(selected);
  }

  const toOption = (voice: SystemVoiceDescriptor): SystemVoiceOption => ({
    label: formatSystemVoiceLabel(voice),
    value: systemVoiceId(voice),
  });
  return {
    other: otherVoices.map(toOption),
    preferred: preferredVoices.map(toOption),
  };
}

function systemVoiceId(voice: SystemVoiceDescriptor): string {
  return voice.voiceURI || voice.name;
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
