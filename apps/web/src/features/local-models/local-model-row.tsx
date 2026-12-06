import {
  ArrowDown01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";
import { useId, type MouseEvent } from "react";
import { Link } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Hint } from "@/features/local-computer/computer-hint";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  type AssignableLocalModelAgent,
  isAgentUsingModel,
  primaryLocalModelAgent,
  usedByAgentNames,
} from "./local-model-agents";
import { ModelBrandIcon } from "./local-model-brand-icon";
import { ModelFacts } from "./local-model-details";
import { engineNameCopy, isAcceleratedEngine } from "./local-model-engine";
import {
  EngineUpgradeIndicatorDot,
  engineUpgradePillTooltip,
  hasVisibleEngineUpgrade,
} from "./local-model-engine-upgrade";
import {
  baselineSavingsCopy,
  degradedBadgeCopy,
  engineHintCopy,
  isMemoryLoadErrorCode,
  memoryLoadShortfallShortCopy,
  modelErrorShortCopy,
  offloadModeCopy,
  pressureWarningCopy,
  quantDisplayCopy,
  quantFidelityCopy,
  quantMethodHintCopy,
  unavailableShortCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelAction,
  LocalModelsView,
} from "./local-models-queries";
import {
  downloadPercent,
  downloadStatusDetail,
  downloadStopped,
  formatGigabytes,
  hasMemoryFitShortfall,
  isStandbyNoRoomModel,
  joinList,
  modelBaseName,
  placeName,
  placeTitle,
  poolFreeBytes,
  poolOf,
  poolOtherBytes,
  usedByBadge,
  type ModelEntry,
  type ModelStatus,
} from "./local-models-rules";

function rowTone(status: ModelStatus, expanded: boolean): string {
  if (status === "failed") {
    return cn(
      "bg-[var(--app-status-danger-surface)]/30",
      !expanded && "hover:bg-[var(--app-status-danger-surface)]/45",
    );
  }
  if (status === "download_only") {
    return cn(
      "bg-[var(--app-status-warning-surface)]/25",
      !expanded && "hover:bg-[var(--app-status-warning-surface)]/40",
    );
  }
  if (status === "unavailable") {
    return cn("bg-muted/20", !expanded && "hover:bg-muted/35");
  }
  return cn(expanded ? "bg-muted/[0.14]" : "bg-card hover:bg-muted/30");
}

/**
 * The status word every row shows under its name, with the dot that colors
 * it. Models not on the Computer carry no dot, like an unconnected Connector.
 */
const statusTags: Record<
  ModelStatus,
  { dot?: string; label: Message<string>; working?: boolean }
> = {
  available: { label: m.statusAvailable },
  download_only: { dot: "bg-app-warning", label: m.statusDownloadOnly },
  downloading: {
    dot: "bg-app-info",
    label: m.statusDownloading,
    working: true,
  },
  failed: { dot: "bg-app-danger", label: m.statusFailed },
  idle: { dot: "bg-muted-foreground/60", label: m.statusIdle },
  loaded: { dot: "bg-app-success", label: m.statusLoaded },
  loading: { dot: "bg-app-info", label: m.statusLoading, working: true },
  unavailable: { label: m.statusUnavailable },
};

/**
 * The label a row shows while an action that ends its current status is
 * under way: until a snapshot moves the model on, the status alone would
 * read as if nothing had happened.
 */
const endingLabels: Partial<Record<LocalModelAction, Message<string>>> = {
  cancel: m.endingCancel,
  remove: m.endingRemove,
  unload: m.endingUnload,
};

interface Handlers {
  onCancel: () => void;
  onDownload: () => void;
  onForceLoad?: () => void;
  onLoad: () => void;
  onRemove: () => void;
  onToggle: () => void;
  onUnload: () => void;
  onUseForAgents?: () => void;
}

function stopRowClick(event: MouseEvent) {
  event.stopPropagation();
}

function OpenChatLink({
  href,
  onClick,
}: {
  href: string;
  onClick: (event: MouseEvent) => void;
}) {
  const t = useT();
  return (
    <Link
      className={buttonClassName({
        className: "px-2.5",
        size: "compact",
        tone: "ghost",
      })}
      onClick={onClick}
      to={href}
    >
      {t(m.openChat)}
    </Link>
  );
}

function RowStatusLine({
  availableSummary,
  detail,
  downloadOnlyLabel,
  pressureWarning,
  slower,
  status,
  tag,
  warningDetail = false,
}: {
  availableSummary: string;
  detail: string | null;
  downloadOnlyLabel?: string;
  pressureWarning?: { detail: string; label: string };
  slower: boolean;
  status: ModelStatus;
  tag: { dot?: string; label: Message<string>; working?: boolean };
  warningDetail?: boolean;
}) {
  const t = useT();
  return (
    <span
      className="mt-0.5 flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground"
      data-status-line=""
    >
      {tag.dot ? (
        <span
          aria-hidden
          className={cn("mt-[5px] size-1.5 shrink-0 rounded-full", tag.dot)}
        />
      ) : null}
      <span
        className={cn(
          "min-w-0 leading-snug tabular-nums",
          tag.working && "town-shimmer-text",
        )}
      >
        <span
          className={
            status === "loaded"
              ? "font-medium text-app-success"
              : status === "failed"
                ? "text-app-danger"
                : status === "download_only"
                  ? "font-medium text-app-warning"
                  : tag.dot
                    ? "text-foreground"
                    : undefined
          }
        >
          {status === "available"
            ? availableSummary
            : status === "download_only" && downloadOnlyLabel
              ? downloadOnlyLabel
              : t(tag.label)}
        </span>
        {slower ? (
          <>
            {" · "}
            <span className="text-app-warning">{t(m.runsSlower)}</span>
          </>
        ) : detail && status !== "available" ? (
          warningDetail ? (
            <>
              {" · "}
              <span className="text-app-warning">{detail}</span>
            </>
          ) : (
            ` · ${detail}`
          )
        ) : null}
        {pressureWarning ? (
          <>
            {" · "}
            <span
              className="font-medium text-app-warning"
              data-pressure-warning=""
              title={pressureWarning.detail}
            >
              {pressureWarning.label}
            </span>
          </>
        ) : null}
      </span>
    </span>
  );
}

function availableDetailCopy(model: LocalModel, t: Translate): string {
  const parts = [formatGigabytes(model.download_bytes, t)];
  const savings = baselineSavingsCopy(model, t);
  if (savings) parts.push(savings);
  const offload = offloadModeCopy(model, t);
  if (offload) parts.push(offload);
  return parts.join(" · ");
}

function loadedMemoryCopy(model: LocalModel, t: Translate): string {
  const memory = formatGigabytes(model.memory_bytes, t);
  if (
    model.fit !== "unified" &&
    model.host_ram_bytes &&
    model.host_ram_bytes > 0
  ) {
    return t(m.loadedMemoryHybrid, {
      ram: formatGigabytes(model.host_ram_bytes, t),
      vram: memory,
    });
  }
  return memory;
}

function variantDetailCopy(entry: ModelEntry, t: Translate): string {
  const { model, status } = entry;
  if (status === "loaded") {
    const parts = [t(m.statusLoaded)];
    if (model.memory_bytes > 0) parts.push(loadedMemoryCopy(model, t));
    if (model.best_for_host) parts.push(t(m.recommended));
    return parts.join(" · ");
  }
  if (status === "idle") {
    return model.best_for_host
      ? `${t(m.statusIdle)} · ${t(m.recommended)}`
      : t(m.statusIdle);
  }
  if (status === "downloading") return t(m.statusDownloading);
  if (status === "loading") return t(m.statusLoading);
  if (status === "failed") {
    return t(downloadStopped(model) ? m.statusDownloadStopped : m.statusFailed);
  }
  if (status === "unavailable") {
    return (
      unavailableShortCopy(model.availability.reason, t) ??
      t(m.statusUnavailable)
    );
  }
  if (status === "download_only") {
    return [
      formatGigabytes(model.download_bytes, t),
      memoryLoadShortfallShortCopy(model, t),
      t(m.statusDownloadOnly),
    ].join(" · ");
  }
  const parts = [formatGigabytes(model.download_bytes, t)];
  const savings = baselineSavingsCopy(model, t);
  if (savings) parts.push(savings);
  if (model.recommended || model.best_for_host) parts.push(t(m.recommended));
  return parts.join(" · ");
}

function groupVariantsByEngine(
  variants: readonly ModelEntry[],
  t: Translate,
): Array<{ entry: ModelEntry; group?: string }> {
  const buckets = new Map<string, { label?: string; entries: ModelEntry[] }>();
  for (const entry of variants) {
    const label = engineNameCopy(entry.model) ?? entry.model.engine;
    const key = label ?? "";
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.entries.push(entry);
    } else {
      buckets.set(key, { label, entries: [entry] });
    }
  }
  if (buckets.size <= 1) {
    return variants.map((entry) => ({ entry }));
  }
  const hasRecommendedPick = (entries: readonly ModelEntry[]) =>
    entries.some(
      (variant) =>
        variant.status !== "unavailable" &&
        variant.status !== "download_only" &&
        (variant.model.best_for_host || variant.model.recommended),
    );
  const items: Array<{ entry: ModelEntry; group?: string }> = [];
  for (const { label, entries } of buckets.values()) {
    const group =
      label && hasRecommendedPick(entries)
        ? t(m.variantGroupRecommended, { engine: label })
        : label;
    for (const entry of entries) {
      items.push({ entry, group });
    }
  }
  return items;
}

function RowMetadataPills({
  acceleratedEngine,
  degradedBadge,
  engine,
  engineBadge,
  engineHint,
  engineTitle,
  engineUpgradeDot = false,
  featured,
  fidelityBadge,
  fidelityHint,
  inlineMeta,
  memoryRequirement,
  quantFidelity,
  status,
  usedBy,
  usedByTitle,
}: {
  acceleratedEngine: boolean;
  degradedBadge?: { label: string; title?: string };
  engine?: LocalModel["engine"];
  engineBadge?: string;
  engineHint?: string;
  engineTitle?: string;
  engineUpgradeDot?: boolean;
  featured: boolean;
  fidelityBadge?: string;
  fidelityHint?: string;
  inlineMeta: boolean;
  memoryRequirement?: string;
  quantFidelity?: LocalModel["quant_fidelity"];
  status: ModelStatus;
  usedBy?: string;
  usedByTitle?: string;
}) {
  const t = useT();
  const enginePill = engineBadge ? (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium",
        acceleratedEngine
          ? "border border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)] text-app-info"
          : "bg-muted/70 text-muted-foreground",
      )}
      data-accelerated={acceleratedEngine || undefined}
      data-engine={engine}
      title={engineHint ? undefined : engineTitle}
    >
      {engineBadge}
      {engineUpgradeDot ? <EngineUpgradeIndicatorDot /> : null}
    </span>
  ) : null;
  const fidelityPill = fidelityBadge ? (
    <span
      className="inline-flex h-5 items-center rounded-full border border-border/70 bg-muted/45 px-2 text-[11px] font-medium text-foreground/80"
      data-quant-fidelity={quantFidelity}
    >
      {fidelityBadge}
    </span>
  ) : null;
  return (
    <div
      className={cn(
        "col-span-2 row-start-2 flex flex-wrap items-center gap-1.5 pl-11",
        inlineMeta &&
          "@2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1 @2xl:justify-end @2xl:pl-0",
        status === "unavailable" && "opacity-60",
      )}
    >
      {memoryRequirement ? (
        <span className="inline-flex h-5 items-center rounded-full bg-muted/75 px-2 text-[11px] font-medium tabular-nums text-muted-foreground">
          {memoryRequirement}
        </span>
      ) : null}
      {featured ? (
        <span className="inline-flex h-5 items-center rounded-full bg-muted/80 px-2 text-[11px] font-medium text-foreground/80">
          {t(m.featured)}
        </span>
      ) : null}
      {degradedBadge ? (
        <span
          className="inline-flex h-[22px] items-center rounded-sm border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2 text-xs font-medium text-app-warning"
          data-degraded="true"
          title={degradedBadge.title}
        >
          {degradedBadge.label}
        </span>
      ) : null}
      {usedBy ? (
        <span
          className={cn(
            "inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium tabular-nums",
            status === "loaded"
              ? "bg-[var(--app-status-success-surface)] text-app-success"
              : "bg-muted/75 text-muted-foreground",
          )}
          title={usedByTitle}
        >
          {status === "loaded" ? (
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full bg-app-success"
            />
          ) : null}
          {usedBy}
        </span>
      ) : null}
      {fidelityPill ? (
        fidelityHint ? (
          <Hint
            align="end"
            floating
            focusable
            placement="top"
            text={fidelityHint}
          >
            {fidelityPill}
          </Hint>
        ) : (
          fidelityPill
        )
      ) : null}
      {enginePill ? (
        engineHint ? (
          <Hint
            align="end"
            floating
            focusable
            placement="top"
            text={engineHint}
          >
            {enginePill}
          </Hint>
        ) : (
          enginePill
        )
      ) : null}
    </div>
  );
}

function DownloadProgress({
  model,
  progress,
}: {
  model: LocalModel;
  progress: number;
}) {
  const t = useT();
  const shownProgress =
    model.download?.step === "verify" && !model.download.total_bytes
      ? 100
      : progress;
  return (
    <div className="px-4 pb-3">
      <span
        aria-label={t(m.downloadProgress, { name: model.name })}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={shownProgress}
        className="block h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <span
          className={cn(
            "block h-full origin-left rounded-full bg-app-info transition-transform duration-200 motion-reduce:transition-none",
            model.download?.step === "verify" &&
              "animate-pulse motion-reduce:animate-none",
          )}
          style={{ transform: `scaleX(${shownProgress / 100})` }}
        />
      </span>
    </div>
  );
}

/**
 * One catalog model on one Computer: a full-width Connectors-style card whose
 * header carries the status and one action, and which expands to the details.
 */
export function ModelRow({
  anotherMeChatHref,
  assignableAgents = [],
  assigningAgentId,
  computer,
  disabled,
  entry,
  expanded,
  inSpotlight = false,
  isLocalDesktop = false,
  onAssignAgent,
  onCancelEngineUpgrade,
  onRecheck,
  onSelectVariant,
  onUpdateDriver,
  onUpgradeEngine,
  rechecking = false,
  requested,
  selectedForAgents = false,
  showEngineBadge = true,
  switchingForAgents = false,
  variants,
  view,
  ...handlers
}: Handlers & {
  anotherMeChatHref?: string;
  assignableAgents?: readonly AssignableLocalModelAgent[];
  assigningAgentId?: string;
  computer?: TeamHubLocalComputerPage["items"][number];
  /** Actions are off: the Computer is offline, the viewer only reads, or one is pending. */
  disabled: boolean;
  entry: ModelEntry;
  expanded: boolean;
  /** Rendered inside `FeaturedModelSpotlight`, which already carries the partner header. */
  inSpotlight?: boolean;
  isLocalDesktop?: boolean;
  onAssignAgent?: (agent: AssignableLocalModelAgent) => void;
  onCancelEngineUpgrade?: () => void;
  onRecheck?: () => void;
  onSelectVariant?: (modelId: string) => void;
  onUpdateDriver?: () => void;
  onUpgradeEngine?: () => void;
  rechecking?: boolean;
  /** An action asked for and not yet in a snapshot. */
  requested?: LocalModelAction;
  /** Whether this model is currently selected as the Computer's active local model. */
  selectedForAgents?: boolean;
  /** Show non-accelerated engine pills (e.g. `llama.cpp`); accelerated engines always show. */
  showEngineBadge?: boolean;
  switchingForAgents?: boolean;
  /** Sibling versions of the same logical model when grouped into one card. */
  variants?: readonly ModelEntry[];
  view: LocalModelsView;
}) {
  const t = useT();
  const panelId = useId();
  const { model } = entry;
  // A requested load or download reads as started at once; the snapshot that
  // follows says how it went. A cancel can follow a download no snapshot
  // shows yet.
  const status: ModelStatus =
    requested === "load"
      ? "loading"
      : requested === "download" ||
          (requested === "cancel" &&
            (entry.status === "available" || entry.status === "download_only"))
        ? "downloading"
        : entry.status;
  const started = status !== entry.status;
  const stopped = status === "failed" && downloadStopped(model);
  const standbyNoRoom = status === "idle" && isStandbyNoRoomModel(model);
  const standbyMemoryShortfall = standbyNoRoom && hasMemoryFitShortfall(model);
  const availabilityKind =
    status === "available"
      ? "ready"
      : status === "download_only"
        ? "download_only"
        : status === "unavailable"
          ? "blocked"
          : standbyNoRoom
            ? "standby_no_room"
            : "active";
  const where = placeName(view, model.pool, t);
  const ending = requested && endingLabels[requested];
  const probingConcurrency =
    status === "loading" && !started && Boolean(model.concurrency_probing);
  const tag = ending
    ? {
        dot: statusTags[status].dot,
        label: stopped && requested === "cancel" ? m.endingDiscard : ending,
        working: true,
      }
    : probingConcurrency
      ? {
          ...statusTags.loading,
          label: m.statusProbingConcurrency,
        }
      : stopped
        ? { ...statusTags.failed, label: m.statusDownloadStopped }
        : standbyNoRoom
          ? { ...statusTags.idle, dot: "bg-app-warning" }
          : statusTags[status];
  const progress = downloadPercent(model);
  const availableSummary = availableDetailCopy(model, t);
  const downloadOnlyLabel =
    status === "download_only"
      ? memoryLoadShortfallShortCopy(model, t)
      : undefined;
  const recommended = status === "available" && model.recommended;
  const bestForHostLoaded = status === "loaded" && Boolean(model.best_for_host);
  const bestForHostStandby =
    status === "idle" && Boolean(model.best_for_host) && !recommended;
  const featured =
    isInkling2MiniModelId(model.id) || model.group_id === "inkling-2-mini";
  const showFeaturedPill = featured && !inSpotlight;
  const slower =
    status === "available" && !model.recommended && model.fit === "system";
  const hasVariants = Boolean(
    variants && variants.length > 1 && onSelectVariant,
  );
  const displayName = modelBaseName(model);
  const variantEngines = hasVariants
    ? new Set(
        variants!
          .map((variant) => engineNameCopy(variant.model))
          .filter(Boolean),
      )
    : undefined;
  const showVariantEngine = Boolean(variantEngines && variantEngines.size > 1);
  const hasDuplicateQuant = hasVariants
    ? new Set(
        variants!.map((variant) => variant.model.quant || variant.model.name),
      ).size < variants!.length
    : false;
  const groupedVariants =
    hasVariants && variants ? groupVariantsByEngine(variants, t) : undefined;
  const computerId = view.computer.computer_id;
  const usedNames = usedByAgentNames(entry, assignableAgents, computerId);
  const usedBy = usedByBadge({ ...entry, status }, t, usedNames);
  const usedByTitle = usedNames.length
    ? t(m.usedByNames, { names: joinList(usedNames, t) })
    : undefined;
  const primaryAgent = primaryLocalModelAgent(assignableAgents);
  const primaryUsing = primaryAgent
    ? isAgentUsingModel(entry, primaryAgent, computerId)
    : false;
  const canUsePrimary =
    status === "loaded" &&
    Boolean(model.pi_model) &&
    Boolean(primaryAgent) &&
    Boolean(onAssignAgent);
  const pool = poolOf(view, model.pool);
  const lowCurrentMemory =
    status === "available" &&
    (model.fits_now === false ||
      (model.fits_now === undefined &&
        pool !== undefined &&
        poolOtherBytes(pool) > 0 &&
        poolFreeBytes(pool) < model.memory_bytes));
  const installed =
    status === "loaded" || status === "idle" || status === "loading";
  const mutedRow = status === "unavailable";
  const memoryRequirement = lowCurrentMemory
    ? t(m.needsFreeMemory, { size: formatGigabytes(model.memory_bytes, t) })
    : undefined;
  const acceleratedEngine = isAcceleratedEngine(model);
  const engineUpgradeDot = hasVisibleEngineUpgrade(
    model,
    view.viewer_is_owner,
    view.computer.status === "offline",
  );
  const engineBadge =
    showEngineBadge || acceleratedEngine || engineUpgradeDot
      ? (engineNameCopy(model) ??
        model.engine_update?.installed_label ??
        model.engine_label)
      : undefined;
  const engineUpgradeTitle = engineUpgradeDot
    ? engineUpgradePillTooltip(model, t)
    : undefined;
  const engineTitle = engineUpgradeTitle ?? model.engine_label ?? engineBadge;
  const unifiedMemory =
    model.fit === "unified" ||
    pool?.kind === "unified" ||
    (model.fit === "none" && view.computer.host?.platform === "darwin");
  const engineHintDetail = acceleratedEngine
    ? unifiedMemory
      ? engineHintCopy(model.engine, "unified", t, view.computer.host?.platform)
      : model.engine === "polystrata" ||
          model.engine_display_name === "PolyStrata"
        ? t(m.engineHintPolystrataDetail)
        : engineHintCopy(
            model.engine,
            model.fit,
            t,
            view.computer.host?.platform,
          )
    : undefined;
  const engineHint =
    engineUpgradeTitle ??
    (engineHintDetail
      ? [model.engine_label, engineHintDetail].filter(Boolean).join(" — ")
      : undefined);
  const fidelityBadge = quantFidelityCopy(model.quant_fidelity, t);
  const fidelityHint = fidelityBadge
    ? [
        quantDisplayCopy(model, t),
        quantMethodHintCopy(model, t),
        baselineSavingsCopy(model, t),
      ]
        .filter(Boolean)
        .join(" — ")
    : undefined;
  const degradedBadge =
    status === "loaded" ? degradedBadgeCopy(model, t) : undefined;
  const pressureWarning =
    status === "loaded" && !ending
      ? pressureWarningCopy(model.memory_pressure_warning, t)
      : undefined;
  const hasMeta =
    Boolean(memoryRequirement) ||
    showFeaturedPill ||
    Boolean(degradedBadge) ||
    Boolean(usedBy) ||
    Boolean(fidelityBadge) ||
    Boolean(engineBadge);
  const damagedFiles =
    status === "failed" &&
    (model.error?.code === "CHECKSUM_MISMATCH" ||
      model.error?.code === "MODEL_FILES_MISSING" ||
      model.error?.code === "INVALID_STATE");
  const canForceNoRoom =
    status === "failed" &&
    !stopped &&
    isMemoryLoadErrorCode(model.error?.code) &&
    model.error?.can_force === true &&
    Boolean(handlers.onForceLoad);
  const detail = {
    available: availableSummary,
    download_only: [
      formatGigabytes(model.download_bytes, t),
      t(m.downloadsToStandby),
    ].join(" · "),
    downloading: started ? null : downloadStatusDetail(model, t),
    failed: modelErrorShortCopy(model.error, t) ?? null,
    idle: standbyMemoryShortfall
      ? memoryLoadShortfallShortCopy(model, t)
      : model.note
        ? t(m.noRoomYet)
        : usedNames.length
          ? t(m.standbyAutoLoad)
          : null,
    loaded: [
      placeTitle(view, model.pool, t),
      loadedMemoryCopy(model, t),
      offloadModeCopy(model, t),
    ]
      .filter(Boolean)
      .join(" · "),
    loading: where ?? null,
    unavailable: unavailableShortCopy(model.availability.reason, t),
  }[status];

  // The button's word, what it does, the action it asks for, and its name
  // with the model for assistive technology.
  const action = (
    {
      available: [
        m.actionDownload,
        handlers.onDownload,
        "download",
        m.downloadModel,
      ],
      download_only: [
        m.actionDownloadOnly,
        handlers.onDownload,
        "download",
        m.downloadOnlyModel,
      ],
      downloading: [
        commonMessages.cancel,
        handlers.onCancel,
        "cancel",
        m.cancelModel,
      ],
      failed: stopped
        ? ([
            m.actionResumeDownload,
            handlers.onDownload,
            "download",
            m.resumeDownloadModel,
          ] as const)
        : damagedFiles
          ? ([
              commonMessages.remove,
              handlers.onRemove,
              "remove",
              m.removeModel,
            ] as const)
          : ([
              commonMessages.retry,
              handlers.onLoad,
              "load",
              m.retryModel,
            ] as const),
      idle: [m.actionLoad, handlers.onLoad, "load", m.loadModel],
      loaded: [m.actionUnload, handlers.onUnload, "unload", m.unloadModel],
      loading: null,
      unavailable: null,
    } as const
  )[status];
  const showsPrimaryAssignButton =
    !(status === "loaded" && handlers.onUseForAgents) &&
    canUsePrimary &&
    Boolean(primaryAgent) &&
    !primaryUsing &&
    Boolean(onAssignAgent);
  const showsOpenChatLink =
    !showsPrimaryAssignButton &&
    !handlers.onUseForAgents &&
    canUsePrimary &&
    Boolean(primaryAgent?.isAnotherMe) &&
    primaryUsing &&
    Boolean(anotherMeChatHref);
  const showsSwitchButton =
    !selectedForAgents &&
    (status === "loaded" || status === "idle") &&
    Boolean(handlers.onUseForAgents);
  // Keep metadata pills on the second header row when a secondary CTA shares
  // the action bar, so the model title keeps room on dual-engine hosts.
  const inlineMeta =
    hasMeta &&
    !(showsPrimaryAssignButton || showsOpenChatLink || showsSwitchButton);
  // A stopped download has no record to remove; discarding it deletes the
  // kept partial instead.
  const removable =
    status === "loaded" ||
    status === "idle" ||
    (status === "failed" && !stopped);

  return (
    <article
      className={cn(
        "@container overflow-hidden transition-colors duration-150 has-[button:focus-visible]:bg-muted/35 motion-reduce:transition-none",
        rowTone(status, expanded),
      )}
      data-availability={availabilityKind}
      data-featured={featured || undefined}
      data-recommended={recommended || undefined}
      data-status={status}
    >
      <div
        className={cn(
          "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3",
          inlineMeta && "@2xl:grid-cols-[minmax(0,1fr)_auto_auto]",
        )}
      >
        <button
          aria-controls={panelId}
          aria-expanded={expanded}
          aria-label={displayName}
          className={cn(
            "col-span-2 col-start-1 row-start-1 flex min-w-0 items-center gap-3 rounded-md text-left transition-opacity duration-150 focus-visible:outline-none @md:col-span-1",
            mutedRow && "opacity-55 hover:opacity-85",
          )}
          onClick={handlers.onToggle}
          type="button"
        >
          <ModelBrandIcon model={model} muted={mutedRow} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
              {model.description ? (
                <Hint
                  align="start"
                  floating
                  placement="top"
                  text={model.description}
                >
                  <span
                    aria-hidden
                    className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/50 transition-colors hover:text-muted-foreground"
                  >
                    <Icon icon={InformationCircleIcon} size={13} />
                  </span>
                </Hint>
              ) : null}
              {installed ? (
                <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-muted/80 px-2 text-[11px] font-medium text-muted-foreground">
                  {t(m.installedBadge)}
                </span>
              ) : null}
              {!hasVariants &&
              model.quant &&
              (installed || status === "failed" || status === "downloading") ? (
                <span
                  className="inline-flex h-5 shrink-0 items-center rounded-full border border-border/70 bg-muted/40 px-2 font-mono text-[11px] text-muted-foreground"
                  data-row-quant=""
                >
                  {model.quant}
                </span>
              ) : null}
              {recommended ? (
                <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-[var(--app-mention-surface)] px-2 text-[11px] font-medium text-app-info">
                  {t(m.recommended)}
                </span>
              ) : bestForHostLoaded ? (
                <span
                  className="inline-flex h-5 shrink-0 items-center rounded-full bg-[var(--app-status-success-surface)] px-2 text-[11px] font-medium text-app-success"
                  data-best-for-host="true"
                >
                  {t(m.recommendedLoaded)}
                </span>
              ) : bestForHostStandby ? (
                <span
                  className="inline-flex h-5 shrink-0 items-center rounded-full bg-[var(--app-mention-surface)]/70 px-2 text-[11px] font-medium text-app-info"
                  data-best-for-host="true"
                >
                  {t(m.recommended)}
                </span>
              ) : null}
            </span>
            <RowStatusLine
              availableSummary={availableSummary}
              detail={ending ? null : detail}
              downloadOnlyLabel={downloadOnlyLabel}
              pressureWarning={pressureWarning}
              slower={slower}
              status={status}
              tag={tag}
              warningDetail={standbyNoRoom}
            />
          </span>
        </button>
        {hasMeta ? (
          <RowMetadataPills
            acceleratedEngine={acceleratedEngine}
            degradedBadge={degradedBadge}
            engine={model.engine}
            engineBadge={engineBadge}
            engineHint={engineHint}
            engineTitle={engineTitle}
            engineUpgradeDot={engineUpgradeDot}
            featured={showFeaturedPill}
            fidelityBadge={fidelityBadge}
            fidelityHint={fidelityHint}
            inlineMeta={inlineMeta}
            memoryRequirement={memoryRequirement}
            quantFidelity={model.quant_fidelity}
            status={status}
            usedBy={usedBy}
            usedByTitle={usedByTitle}
          />
        ) : null}
        <div
          className={cn(
            "col-span-2 mt-0.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-border/60 pt-2.5 @md:col-span-1 @md:col-start-2 @md:row-start-1 @md:mt-0 @md:flex-nowrap @md:border-t-0 @md:pt-0",
            hasMeta ? "row-start-3" : "row-start-2",
            inlineMeta && "@2xl:col-start-3",
          )}
        >
          {hasVariants && groupedVariants && onSelectVariant ? (
            <Select
              align="right"
              aria-label={t(m.chooseVersion, { name: displayName })}
              className={cn(
                "max-w-44 shrink-0",
                mutedRow && "opacity-65 hover:opacity-100",
              )}
              onValueChange={onSelectVariant}
              value={model.id}
              variant="subtle"
            >
              {groupedVariants.map(({ entry: variant, group }) => {
                const rawQuant = variant.model.quant || variant.model.name;
                const displayQuant = variant.model.quant
                  ? quantDisplayCopy(variant.model, t)
                  : variant.model.name;
                const engineCopy = showVariantEngine
                  ? engineNameCopy(variant.model)
                  : undefined;
                const optionLabel = engineCopy
                  ? t(m.variantLabelWithEngine, {
                      engine: engineCopy,
                      quant: displayQuant,
                    })
                  : displayQuant;
                const triggerLabel =
                  hasDuplicateQuant && engineCopy
                    ? t(m.variantLabelWithEngine, {
                        engine: engineCopy,
                        quant: rawQuant,
                      })
                    : rawQuant;
                return (
                  <SelectItem
                    group={group}
                    key={variant.model.id}
                    triggerLabel={triggerLabel}
                    value={variant.model.id}
                  >
                    {t(m.variantOptionDetail, {
                      detail: variantDetailCopy(variant, t),
                      label: optionLabel,
                    })}
                  </SelectItem>
                );
              })}
            </Select>
          ) : null}
          {selectedForAgents ? (
            <span className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[var(--app-status-success-surface)] px-2.5 text-xs font-medium text-app-success">
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-app-success"
              />
              {t(m.selectedModel)}
            </span>
          ) : showsSwitchButton ? (
            <Button
              aria-label={t(m.switchToModelNamed, { name: model.name })}
              className="px-2.5"
              disabled={disabled}
              loading={switchingForAgents}
              onClick={(event) => {
                stopRowClick(event);
                handlers.onUseForAgents?.();
              }}
              size="compact"
              tone="primary"
            >
              {t(m.switchModel)}
            </Button>
          ) : null}
          {showsPrimaryAssignButton && primaryAgent && onAssignAgent ? (
            <Button
              aria-label={t(m.useWithNamed, {
                agent: primaryAgent.name,
                model: model.name,
              })}
              className="px-2.5"
              disabled={
                disabled || primaryAgent.busy || Boolean(assigningAgentId)
              }
              loading={assigningAgentId === primaryAgent.actorId}
              onClick={(event) => {
                stopRowClick(event);
                onAssignAgent(primaryAgent);
              }}
              size="compact"
              title={
                primaryAgent.busy
                  ? t(m.waitForTurn, { agent: primaryAgent.name })
                  : undefined
              }
              tone="primary"
            >
              {t(m.useWith, { agent: primaryAgent.name })}
            </Button>
          ) : showsOpenChatLink && anotherMeChatHref ? (
            <OpenChatLink href={anotherMeChatHref} onClick={stopRowClick} />
          ) : null}
          {canForceNoRoom && handlers.onForceLoad ? (
            <Button
              aria-label={t(m.loadAnywayModel, { name: model.name })}
              className="px-2.5"
              disabled={disabled}
              onClick={(event) => {
                stopRowClick(event);
                handlers.onForceLoad?.();
              }}
              size="compact"
              title={t(m.loadAnywayWarning)}
              tone="ghost"
            >
              {t(m.actionLoadAnyway)}
            </Button>
          ) : null}
          {action ? (
            <Button
              aria-label={t(action[3], { name: model.name })}
              className={cn(
                "px-2.5",
                status === "download_only" &&
                  "border-[var(--app-status-warning-border)] bg-card text-foreground hover:border-[var(--app-status-warning-text)]/50 hover:bg-[var(--app-status-warning-surface)]/75",
              )}
              disabled={disabled}
              loading={requested === action[2]}
              onClick={(event) => {
                stopRowClick(event);
                action[1]();
              }}
              size="compact"
              title={
                status === "download_only"
                  ? t(m.downloadOnlyButtonHint)
                  : undefined
              }
              tone={
                status === "downloading"
                  ? "ghost"
                  : damagedFiles
                    ? "danger"
                    : recommended
                      ? "primary"
                      : status === "download_only"
                        ? "secondary"
                        : "subtle"
              }
            >
              {t(action[0])}
            </Button>
          ) : status === "unavailable" &&
            model.availability.reason?.code === "DRIVER_UPDATE_REQUIRED" &&
            onUpdateDriver ? (
            <Button
              aria-label={t(m.updateDriverNamed, { name: model.name })}
              className="px-2.5"
              onClick={(event) => {
                stopRowClick(event);
                onUpdateDriver();
              }}
              size="compact"
              tone={inSpotlight && !expanded ? "primary" : "subtle"}
            >
              {t(m.updateDriver)}
            </Button>
          ) : null}
          <button
            aria-hidden
            className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground/45 outline-none transition-colors duration-150 hover:bg-muted/70 hover:text-muted-foreground focus:outline-none focus-visible:outline-none motion-reduce:transition-none"
            onClick={handlers.onToggle}
            tabIndex={-1}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-200 motion-reduce:transition-none",
                !expanded && "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        </div>
      </div>
      {entry.status === "downloading" ? (
        <DownloadProgress model={model} progress={progress} />
      ) : null}
      {expanded ? (
        <AutoHeight appear>
          <div
            aria-label={t(m.detailsOf, { name: model.name })}
            className="border-t border-border/40 bg-muted/20 px-5 py-4"
            id={panelId}
            role="region"
          >
            <ModelFacts
              assignableAgents={assignableAgents}
              assigningAgentId={assigningAgentId}
              computer={computer}
              disabled={disabled}
              entry={entry}
              hasPrimaryAssignAction={showsPrimaryAssignButton}
              isLocalDesktop={isLocalDesktop}
              onAssignAgent={onAssignAgent}
              onCancelEngineUpgrade={onCancelEngineUpgrade}
              onForceLoad={handlers.onForceLoad}
              onRecheck={onRecheck}
              onRetryLoad={handlers.onLoad}
              onUpdateDriver={onUpdateDriver}
              onUpgradeEngine={onUpgradeEngine}
              rechecking={rechecking}
              view={view}
            />
            {removable || stopped ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/50 pt-3">
                {removable ? (
                  <Button
                    data-voice-risk="never"
                    disabled={disabled}
                    loading={requested === "remove"}
                    onClick={handlers.onRemove}
                    size="compact"
                    tone="danger"
                  >
                    {t(m.removeFromComputer)}
                  </Button>
                ) : null}
                {stopped ? (
                  <Button
                    data-voice-risk="never"
                    disabled={disabled}
                    loading={requested === "cancel"}
                    onClick={handlers.onCancel}
                    size="compact"
                    tone="danger"
                  >
                    {t(m.discardDownload)}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </AutoHeight>
      ) : null}
    </article>
  );
}
