import { type ReactNode, useId } from "react";

import { localModelsMessages } from "@/features/local-models/local-models.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { formatSpeechSize } from "./voice-speech-copy";

/** Small enough to call a model Tiny when it reports no quality tier. */
const TINY_MODEL_BYTES = 300 * 1024 * 1024;
/** Compact high-multilingual speech models (e.g. Cohere Nano) take the Tiny slot instead of colliding with Accurate. */
export const COMPACT_MULTILINGUAL_MAX_BYTES = 550 * 1024 * 1024;
/** Language count from which a model reads as Multilingual. */
const MULTILINGUAL_LANGUAGE_COUNT = 10;

interface VoiceModelTraits {
  readonly disk_size_bytes: number;
  readonly id: string;
  readonly language_count: number;
  readonly languages?: readonly string[];
  readonly quality_rating?: string;
}

const LANGUAGE_NAME_MESSAGES: Readonly<Record<string, Message<string>>> = {
  ar: m.languageAr,
  de: m.languageDe,
  en: m.languageEn,
  es: m.languageEs,
  fr: m.languageFr,
  hi: m.languageHi,
  ja: m.languageJa,
  ko: m.languageKo,
  pt: m.languagePt,
  ru: m.languageRu,
  yue: m.languageYue,
  zh: m.languageZh,
};

type CapabilityMessage =
  | typeof m.capabilityAccurate
  | typeof m.capabilityLegacy
  | typeof m.capabilityMultilingual
  | typeof m.capabilityStandard
  | typeof m.capabilityTiny;

export function isCompactMultilingualSpeechModel(
  model: Pick<VoiceModelTraits, "disk_size_bytes" | "quality_rating">,
): boolean {
  return (
    model.quality_rating === "high-multilingual" &&
    model.disk_size_bytes > 0 &&
    model.disk_size_bytes < COMPACT_MULTILINGUAL_MAX_BYTES
  );
}

/**
 * True when the catalog advertises both a full-size `high-multilingual` model
 * (Accurate) and a compact `< 550 MiB` `high-multilingual` peer (Tiny, such as
 * Cohere Nano). Requiring both peers keeps single-model catalogs and older kits
 * on `Accurate` + `Tiny` without hiding `fast-cjk`.
 */
export function hasCompactMultilingualPeer(
  models: readonly Pick<
    VoiceModelTraits,
    "disk_size_bytes" | "quality_rating"
  >[],
): boolean {
  let hasLarge = false;
  let hasCompact = false;
  for (const model of models) {
    if (model.quality_rating !== "high-multilingual") continue;
    if (isCompactMultilingualSpeechModel(model)) {
      hasCompact = true;
    } else {
      hasLarge = true;
    }
  }
  return hasLarge && hasCompact;
}

function baseCapability(
  model: VoiceModelTraits,
  compactPeerPresent: boolean,
): CapabilityMessage {
  if (model.quality_rating === "fast-cjk") {
    return compactPeerPresent ? m.capabilityLegacy : m.capabilityTiny;
  }
  if (compactPeerPresent && isCompactMultilingualSpeechModel(model))
    return m.capabilityTiny;
  if (model.quality_rating === "high-multilingual") return m.capabilityAccurate;
  if (model.language_count >= MULTILINGUAL_LANGUAGE_COUNT)
    return m.capabilityMultilingual;
  if (model.disk_size_bytes > 0 && model.disk_size_bytes < TINY_MODEL_BYTES)
    return m.capabilityTiny;
  return m.capabilityStandard;
}

/**
 * What the Human chooses each local voice model by: one trait from the
 * Computer's structured fields, never the model's name. Models sharing a
 * trait are told apart by size, the larger reading as higher quality.
 */
export function voiceModelCapabilityLabels(
  models: readonly VoiceModelTraits[],
  t: Translate,
): ReadonlyMap<string, string> {
  const compactPeerPresent = hasCompactMultilingualPeer(models);
  const groups = new Map<CapabilityMessage, VoiceModelTraits[]>();
  for (const model of models) {
    const base = baseCapability(model, compactPeerPresent);
    groups.set(base, [...(groups.get(base) ?? []), model]);
  }
  const labels = new Map<string, string>();
  for (const [base, group] of groups) {
    const label = t(base);
    const bySize = [...group].sort(
      (a, b) => a.disk_size_bytes - b.disk_size_bytes,
    );
    bySize.forEach((model, index) => {
      labels.set(
        model.id,
        index === 0
          ? label
          : t(
              index === bySize.length - 1
                ? m.capabilityBestQuality
                : m.capabilityHigherQuality,
              { label },
            ),
      );
    });
  }
  return labels;
}

function resolveNamedLanguages(
  model: VoiceModelTraits,
  t: Translate,
): string | undefined {
  if (
    model.language_count < 1 ||
    model.language_count > 2 ||
    !model.languages ||
    model.languages.length === 0
  ) {
    return undefined;
  }
  const codes: string[] = [];
  for (const raw of model.languages) {
    const primary = raw.trim().toLowerCase().split(/[-_]/u)[0] ?? "";
    if (!primary || !Object.hasOwn(LANGUAGE_NAME_MESSAGES, primary)) {
      return undefined;
    }
    if (!codes.includes(primary)) {
      codes.push(primary);
    }
  }
  if (codes.length !== model.language_count) {
    return undefined;
  }
  codes.sort((left, right) => Number(right === "en") - Number(left === "en"));
  const names = codes.map((code) => t(LANGUAGE_NAME_MESSAGES[code]!));
  if (names.length === 1) {
    return names[0];
  }
  return t(m.languagePair, { first: names[0]!, second: names[1]! });
}

/** The one line under a model's trait: named languages (up to 2) or count, and its size. */
export function voiceModelSummary(model: VoiceModelTraits, t: Translate) {
  const size = formatSpeechSize(model.disk_size_bytes, t);
  const namedLanguages = resolveNamedLanguages(model, t);
  if (namedLanguages) {
    return t(m.modelSummaryNamed, {
      languages: namedLanguages,
      size,
    });
  }
  return t(m.modelSummary, {
    count: model.language_count,
    size,
  });
}

/**
 * One option in a Settings › Voice model list. The row itself is the radio
 * that picks the model; Download, Cancel, Retry, or Delete sit at its end.
 */
export function ModelChoiceRow({
  action,
  alert,
  attributes,
  checked,
  danger = false,
  detail,
  detailDot,
  detailTone = "muted",
  label,
  onSelect,
  progress,
  selectable,
}: {
  readonly action?: ReactNode;
  readonly alert?: string;
  readonly attributes: Readonly<Record<`data-${string}`, string>>;
  readonly checked: boolean;
  readonly danger?: boolean;
  readonly detail: ReactNode;
  readonly detailDot?: string;
  readonly detailTone?: "busy" | "danger" | "muted";
  readonly label: string;
  readonly onSelect: () => void;
  readonly progress?: ReactNode;
  readonly selectable: boolean;
}) {
  const t = useT();
  const detailId = useId();
  return (
    <article
      {...attributes}
      className={cn(
        "transition-colors duration-150 motion-reduce:transition-none",
        danger
          ? "bg-[var(--app-status-danger-surface)]/30"
          : "bg-card hover:bg-muted/30",
      )}
    >
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          aria-checked={checked}
          aria-describedby={detailId}
          aria-label={label}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
          disabled={!checked && !selectable}
          onClick={() => {
            if (!checked) onSelect();
          }}
          role="radio"
          type="button"
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-4 shrink-0 rounded-full transition-[border-width,border-color] duration-150 motion-reduce:transition-none",
              checked
                ? "border-[5px] border-primary"
                : "border-[1.5px] border-border",
            )}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">
              {label}
            </span>
            <span
              className={cn(
                "mt-0.5 flex min-w-0 items-start gap-1.5 text-xs leading-snug tabular-nums",
                detailTone === "danger"
                  ? "text-app-danger"
                  : "text-muted-foreground",
              )}
              id={detailId}
            >
              {detailDot ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-[5px] size-1.5 shrink-0 rounded-full",
                    detailDot,
                  )}
                />
              ) : null}
              <span
                className={cn(
                  "min-w-0",
                  detailTone === "busy" && "town-shimmer-text",
                )}
              >
                {detail}
              </span>
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {checked ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-app-success">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-app-success"
              />
              {t(m.statusInUse)}
            </span>
          ) : null}
          {action}
        </div>
      </div>

      {progress ? <div className="px-4 pb-3 pl-11">{progress}</div> : null}

      {alert ? (
        <p className="px-4 pb-3 pl-11 text-xs text-app-danger" role="alert">
          {alert}
        </p>
      ) : null}
    </article>
  );
}

/** Matches Local Models' downloading row line with status dot and percent only. */
export function ModelDownloadingDetail({
  percent,
}: {
  readonly percent?: number;
}) {
  const t = useT();
  return (
    <>
      <span className="text-foreground">
        {t(localModelsMessages.statusDownloading)}
      </span>
      {percent !== undefined
        ? ` · ${t(localModelsMessages.percent, { percent })}`
        : null}
    </>
  );
}

/** The bar under a downloading model's row, matching Local Models. */
export function ModelDownloadProgress({
  announcement,
  label,
  percent,
  verifying = false,
}: {
  readonly announcement?: string;
  readonly label: string;
  readonly percent: number;
  readonly verifying?: boolean;
}) {
  return (
    <>
      <div
        aria-label={label}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <div
          className={cn(
            "h-full origin-left rounded-full bg-app-info transition-transform duration-200 motion-reduce:transition-none",
            verifying && "animate-pulse motion-reduce:animate-none",
          )}
          data-download-step={verifying ? "verify" : "download"}
          style={{ transform: `scaleX(${percent / 100})` }}
        />
      </div>
      {announcement !== undefined ? (
        <span aria-live="polite" className="sr-only">
          {announcement}
        </span>
      ) : null}
    </>
  );
}
