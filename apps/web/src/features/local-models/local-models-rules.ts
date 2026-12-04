import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";

import type { Translate } from "@/i18n/language";
import { formatBytes } from "@/lib/format-bytes";

import {
  engineNameCopy,
  isAcceleratedEngine,
  stripEngineSuffix,
} from "./local-model-engine";
import { downloadSourceMessage } from "./download-source-label";
import { architectureCopy } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelPool,
  LocalModelsView,
  LocalModelView,
} from "./local-models-queries";

/**
 * Presentation rules of the Local models page. The Computer decides fit,
 * availability, placement, the recommendation and every memory figure; these
 * rules only order, label and add up what it reported.
 */

/**
 * Every status a model has on one Computer, in list order. The first five
 * are on the Computer (or downloading to it); the last three are not.
 */
export const modelStatuses = [
  "loaded",
  "loading",
  "failed",
  "idle",
  "downloading",
  "available",
  "download_only",
  "unavailable",
] as const;

export type ModelStatus = (typeof modelStatuses)[number];

/**
 * Structured availability and standby classification for a catalog model row.
 *
 * - `ready`: absent, downloadable, and fits this Computer's memory.
 * - `download_only`: absent, downloadable (`downloadable === true`), and cannot
 *   currently fit in VRAM/RAM (`fit === "none"` or `MEMORY_INSUFFICIENT`).
 * - `standby_no_room`: on disk in `idle` standby waiting on VRAM/RAM headroom
 *   (`note.code === "NO_ROOM_TO_LOAD"`, `fit === "none"`, or
 *   `MEMORY_INSUFFICIENT`).
 * - `blocked`: absent and `downloadable === false` (disk space, unsupported
 *   platform/GPU/driver/runtime, or an older localmodels release blocking it).
 * - `active`: on the Computer and not in memory-constrained standby.
 */
export type ModelAvailabilityState =
  | { kind: "ready" }
  | {
      kind: "download_only";
      reason: LocalModel["availability"]["reason"] | undefined;
    }
  | {
      kind: "standby_no_room";
      hasMemoryShortfall: boolean;
      hasNote: boolean;
      reason: LocalModel["availability"]["reason"] | undefined;
    }
  | {
      kind: "blocked";
      reason: LocalModel["availability"]["reason"] | undefined;
    }
  | { kind: "active"; state: Exclude<LocalModel["state"], "absent"> };

export interface ModelEntry extends LocalModelView {
  status: ModelStatus;
}

/** Whether the Computer reports a memory/VRAM fit shortfall on this model. */
export function hasMemoryFitShortfall(model: LocalModel): boolean {
  return (
    model.fit === "none" ||
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
  );
}

/**
 * Whether an absent model can be downloaded to standby even though it cannot
 * currently fit in VRAM/RAM. Strictly gated on `availability.downloadable === true`
 * so older localmodels releases that still block download on memory shortfalls
 * stay blocked instead of exposing a failing button.
 */
export function isDownloadOnlyModel(model: LocalModel): boolean {
  return (
    model.state === "absent" &&
    model.availability.downloadable &&
    hasMemoryFitShortfall(model)
  );
}

/**
 * Whether an installed `idle` model is waiting in standby because memory/VRAM
 * is currently insufficient to load it.
 */
export function isStandbyNoRoomModel(model: LocalModel): boolean {
  return (
    model.state === "idle" &&
    (model.note?.code === "NO_ROOM_TO_LOAD" || hasMemoryFitShortfall(model))
  );
}

/** Classifies a catalog model into its availability or standby state. */
export function modelAvailabilityState(
  model: LocalModel,
): ModelAvailabilityState {
  if (model.state === "absent") {
    if (!model.availability.downloadable) {
      return { kind: "blocked", reason: model.availability.reason };
    }
    if (hasMemoryFitShortfall(model)) {
      return { kind: "download_only", reason: model.availability.reason };
    }
    return { kind: "ready" };
  }
  if (isStandbyNoRoomModel(model)) {
    return {
      hasMemoryShortfall: hasMemoryFitShortfall(model),
      hasNote: model.note?.code === "NO_ROOM_TO_LOAD",
      kind: "standby_no_room",
      reason: model.availability.reason,
    };
  }
  return { kind: "active", state: model.state };
}

export function modelStatus(model: LocalModel): ModelStatus {
  if (model.state !== "absent") return model.state;
  if (!model.availability.downloadable) return "unavailable";
  return isDownloadOnlyModel(model) ? "download_only" : "available";
}

/**
 * Whether a failed model is a download that stopped rather than a load that
 * failed. The library reports a failed model without a record only for a
 * download job that ended and kept its partial, and gives it one of these
 * download codes; such a model resumes with download and is discarded with
 * cancel, while load and remove are refused. Decided by the structured code,
 * never by the error detail.
 */
export function downloadStopped(model: LocalModel): boolean {
  return (
    model.state === "failed" &&
    (model.error?.code === "DOWNLOAD_FAILED" ||
      model.error?.code === "NETWORK_UNAVAILABLE" ||
      model.error?.code === "DISK_INSUFFICIENT")
  );
}

/**
 * Whether the Computer currently holds a model record (loaded, loading, idle,
 * or a failed load, excluding absent rows and stopped partial downloads).
 */
export function isModelOnComputer(
  model: LocalModel,
  status: ModelStatus,
): boolean {
  return (
    status !== "available" &&
    status !== "download_only" &&
    status !== "unavailable" &&
    !downloadStopped(model)
  );
}

const fitOrder: Record<LocalModel["fit"], number> = {
  gpu: 0,
  none: 2,
  system: 1,
  unified: 0,
};

const PREFERRED_POLY_GSQ_IQ3S_INKLING_ID =
  "inkling-2-mini-gsq-iq3s-poly:gsq-rco-iq3_s";
const PREFERRED_GSQ_IQ3S_INKLING_ID = "inkling-2-mini-gsq-iq3s:gsq-rco-iq3_s";
const PREFERRED_GSQ_IQ3S_QUANT = "GSQ-RCO-IQ3_S";
const PREFERRED_POLY_Q4_INKLING_ID = "inkling-2-mini-q4-poly:ud-q4_k_xl";
const PREFERRED_POLY_Q4_INKLING_QUANT = "UD-Q4_K_XL";
const PREFERRED_INKLING_Q4_ID = "inkling-2-mini:ud-q4_k_m";
const PREFERRED_INKLING_Q4_QUANT = "UD-Q4_K_M";
const PREFERRED_POLY_Q3_INKLING_ID = "inkling-2-mini-q3-poly:ud-q3_k_xl";
const PREFERRED_POLY_Q3_INKLING_QUANT = "UD-Q3_K_XL";
const PREFERRED_INKLING_IQ3_ID = "inkling-2-mini-iq3xxs:ud-iq3_xxs";
const PREFERRED_INKLING_IQ3_QUANT = "UD-IQ3_XXS";
const PREFERRED_POLY_Q2_INKLING_ID = "inkling-2-mini-q2-poly:ud-q2_k_xl";
const PREFERRED_POLY_Q2_INKLING_QUANT = "UD-Q2_K_XL";

/**
 * Fallback Inkling 2 Mini tier order used only when an older Computer does not
 * report structured `suitability_rank` / `best_for_host`. Keeps GSQ-RCO IQ3_S
 * on PolyStrata ahead of legacy tiers rather than falling to rank 0.
 */
function fallbackInklingRank(model: LocalModel): number {
  const id = model.id.toLowerCase();
  const isPoly = isAcceleratedEngine(model);
  const isGsqIq3s =
    id === PREFERRED_POLY_GSQ_IQ3S_INKLING_ID ||
    id === PREFERRED_GSQ_IQ3S_INKLING_ID ||
    model.quant === PREFERRED_GSQ_IQ3S_QUANT ||
    (model.quant_method === "gsq_rco" &&
      model.quant_fidelity === "high_fidelity_compact");
  if (isPoly && isGsqIq3s) return 7;
  if (
    id === PREFERRED_POLY_Q4_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q4_INKLING_QUANT)
  ) {
    return 6;
  }
  if (
    id === PREFERRED_INKLING_Q4_ID ||
    model.quant === PREFERRED_INKLING_Q4_QUANT
  ) {
    return 5;
  }
  if (isGsqIq3s) return 4;
  if (
    id === PREFERRED_POLY_Q3_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q3_INKLING_QUANT)
  ) {
    return 3;
  }
  if (
    id === PREFERRED_INKLING_IQ3_ID ||
    model.quant === PREFERRED_INKLING_IQ3_QUANT
  ) {
    return 2;
  }
  if (
    id === PREFERRED_POLY_Q2_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q2_INKLING_QUANT)
  ) {
    return 1;
  }
  return 0;
}

/** Compares structured `suitability_rank` values (1-based; lower wins). */
function compareSuitabilityRank(left: LocalModel, right: LocalModel): number {
  const aRank = left.suitability_rank;
  const bRank = right.suitability_rank;
  if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
  if (aRank !== undefined) return -1;
  if (bRank !== undefined) return 1;
  return 0;
}

function groupVariantTier(entry: ModelEntry): number {
  switch (entry.status) {
    case "loaded":
      return 0;
    case "loading":
      return 1;
    case "failed":
      return 2;
    case "idle":
      return 3;
    case "downloading":
      return 4;
    case "available":
      return 5;
    case "unavailable":
      return isActionableUnavailableReason(entry.model) ? 6 : 8;
    case "download_only":
      return 7;
  }
}

function compareGroupVariants(
  a: ModelEntry,
  b: ModelEntry,
  isInklingGroup: boolean,
): number {
  const tierDiffByStatus = groupVariantTier(a) - groupVariantTier(b);
  if (tierDiffByStatus !== 0) return tierDiffByStatus;
  if (a.status === "unavailable" && b.status === "unavailable") {
    if (
      isActionableUnavailableReason(a.model) &&
      isActionableUnavailableReason(b.model)
    ) {
      return compareSuitabilityRank(a.model, b.model);
    }
    const shortfallDiff =
      memoryShortfallBytes(a.model) - memoryShortfallBytes(b.model);
    if (shortfallDiff !== 0) return shortfallDiff;
    const aNeed =
      a.model.availability.reason?.need_bytes ?? a.model.memory_bytes;
    const bNeed =
      b.model.availability.reason?.need_bytes ?? b.model.memory_bytes;
    if (aNeed !== bNeed) return aNeed - bNeed;
  }
  if (a.status === "download_only" && b.status === "download_only") {
    const shortfallDiff =
      memoryShortfallBytes(a.model) - memoryShortfallBytes(b.model);
    if (shortfallDiff !== 0) return shortfallDiff;
    const aNeed =
      a.model.availability.reason?.need_bytes ?? a.model.memory_bytes;
    const bNeed =
      b.model.availability.reason?.need_bytes ?? b.model.memory_bytes;
    if (aNeed !== bNeed) return aNeed - bNeed;
    return compareSuitabilityRank(a.model, b.model);
  }
  const fitDiff = fitOrder[a.model.fit] - fitOrder[b.model.fit];
  if (fitDiff !== 0) return fitDiff;
  // The catalog's per-tier presentation pick (an 8-16 GiB card's compact
  // build) outranks the one-click default, which stays `recommended`; older
  // Computers omit the field, so the order below is theirs unchanged.
  const tierDiff =
    Number(Boolean(b.model.best_for_tier)) -
    Number(Boolean(a.model.best_for_tier));
  if (tierDiff !== 0) return tierDiff;
  const bestDiff =
    Number(Boolean(b.model.best_for_host)) -
    Number(Boolean(a.model.best_for_host));
  if (bestDiff !== 0) return bestDiff;
  const recDiff = Number(b.model.recommended) - Number(a.model.recommended);
  if (recDiff !== 0) return recDiff;
  const rankDiff = compareSuitabilityRank(a.model, b.model);
  if (rankDiff !== 0) return rankDiff;
  if (isInklingGroup) {
    return fallbackInklingRank(b.model) - fallbackInklingRank(a.model);
  }
  return 0;
}

function isActionableUnavailableReason(model: LocalModel): boolean {
  const code = model.availability.reason?.code;
  return (
    code === "DRIVER_UPDATE_REQUIRED" || code === "RUNTIME_DEPENDENCY_MISSING"
  );
}

function memoryShortfallBytes(model: LocalModel): number {
  const reason = model.availability.reason;
  if (
    reason?.code === "MEMORY_INSUFFICIENT" &&
    reason.need_bytes !== undefined &&
    reason.have_bytes !== undefined
  ) {
    return Math.max(0, reason.need_bytes - reason.have_bytes);
  }
  return reason?.need_bytes ?? model.memory_bytes;
}

/**
 * Picks the best Inkling 2 Mini entry from a Computer's library for the
 * featured spotlight: highest status first, then better hardware fit, then the
 * catalog's per-tier pick (`best_for_tier`), then Computer `best_for_host` /
 * `recommended` / `suitability_rank`, falling back to `fallbackInklingRank`
 * only for older Computers that omit structured ranks. When all variants are
 * unavailable, actionable driver/runtime upgrades come first, followed by the
 * smallest memory shortfall.
 */
export function featuredInklingEntry(
  entries: readonly ModelEntry[],
): ModelEntry | undefined {
  const matching = entries.filter(
    (entry) =>
      isInkling2MiniModelId(entry.model.id) ||
      entry.model.group_id === "inkling-2-mini",
  );
  if (matching.length <= 1) return matching[0];
  return [...matching].sort((a, b) => compareGroupVariants(a, b, true))[0];
}

/**
 * Whether a model is active on the Computer (installed, loading, downloading,
 * or failed), as opposed to absent from disk (`available`, `download_only`, or
 * `unavailable`).
 */
export function isActiveOnComputer(status: ModelStatus): boolean {
  return (
    status !== "available" &&
    status !== "download_only" &&
    status !== "unavailable"
  );
}

const FEATURED_INKLING_GROUP_KEY = "featured:inkling-2-mini";

/**
 * Stable grouping key uniting sibling quantizations or engines of the same
 * logical model. Prefers `localmodels`'s structured `group_id`, uniting the
 * featured Inkling 2 Mini family under its spotlight key, and falls back to
 * validated `source_url` or full `id` for older Computers.
 */
export function modelGroupKey(model: LocalModel): string {
  if (isInkling2MiniModelId(model.id) || model.group_id === "inkling-2-mini") {
    return FEATURED_INKLING_GROUP_KEY;
  }
  if (model.group_id) return `group:${model.group_id.toLowerCase()}`;
  const sourceUrl = safeModelSourceUrl(model.source_url);
  if (sourceUrl) return `source:${sourceUrl.toLowerCase()}`;
  return `id:${model.id.toLowerCase()}`;
}

/**
 * Clean model title for a grouped multi-version card: prefers `display_name`
 * from localmodels when present, else removes the trailing `(<quant>)` suffix
 * (tolerating hyphen/space differences such as `GSQ-RCO-IQ3_S` vs
 * `GSQ-RCO IQ3_S`) and any ` · <engine>` suffix.
 */
export function modelBaseName(
  model: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "id" | "name" | "quant"
  >,
): string {
  const explicit = model.display_name?.trim();
  if (explicit) return explicit;
  const name = stripEngineSuffix(model.name.trim(), model);
  if (model.quant) {
    const suffix = ` (${model.quant})`;
    if (
      name.length > suffix.length &&
      name.toLowerCase().endsWith(suffix.toLowerCase())
    ) {
      return name.slice(0, -suffix.length).trimEnd();
    }
    const open = name.lastIndexOf(" (");
    if (open > 0 && name.endsWith(")")) {
      const trailing = name.slice(open + 2, -1);
      const normalize = (value: string) =>
        value.toLowerCase().replace(/[\s_-]+/g, "");
      if (normalize(trailing) === normalize(model.quant)) {
        return name.slice(0, open).trimEnd();
      }
    }
  }
  if (
    isInkling2MiniModelId(model.id) &&
    name.startsWith("Inkling 2 Mini (") &&
    name.endsWith(")")
  ) {
    return "Inkling 2 Mini";
  }
  return name;
}

export interface ModelCardGroup {
  /** Stable key for React rendering, expand state, and variant selection. */
  key: string;
  /** Best-fit variant for this Computer, shown by default. */
  defaultEntry: ModelEntry;
  /** All selectable variants in descending suitability order. */
  variants: ModelEntry[];
}

export interface LibrarySections {
  spotlight?: ModelCardGroup;
  spotlightPosition: "top" | "afterAvailable";
  onComputer: ModelCardGroup[];
  available: ModelCardGroup[];
  downloadOnly: ModelCardGroup[];
  unavailable: ModelCardGroup[];
  /** Show per-row engine pills when multiple engines or an accelerated engine exist. */
  showEngineBadge: boolean;
  /** True when every unavailable model failed solely for insufficient memory. */
  unavailableAllMemory: boolean;
}

/**
 * Groups ordered entries into logical model cards and page sections:
 * Spotlight (Inkling 2 Mini), On this computer, Available to download, and
 * Unavailable. Extra active variants of the same model stay visible as their
 * own cards in On this computer so nothing installed or downloading is hidden.
 */
export function buildModelGroups(
  entries: readonly ModelEntry[],
): LibrarySections {
  const engines = new Set(
    entries.map((entry) => engineNameCopy(entry.model)).filter(Boolean),
  );
  const showEngineBadge =
    engines.size > 1 ||
    entries.some((entry) => isAcceleratedEngine(entry.model));

  const grouped = new Map<string, ModelEntry[]>();
  for (const entry of entries) {
    const key = modelGroupKey(entry.model);
    const list = grouped.get(key);
    if (list) list.push(entry);
    else grouped.set(key, [entry]);
  }

  let spotlight: ModelCardGroup | undefined;
  const onComputer: ModelCardGroup[] = [];
  const available: ModelCardGroup[] = [];
  const downloadOnly: ModelCardGroup[] = [];
  const unavailable: ModelCardGroup[] = [];

  for (const [key, members] of grouped.entries()) {
    const isInklingGroup = key === FEATURED_INKLING_GROUP_KEY;
    const ordered =
      members.length > 1
        ? [...members].sort((a, b) =>
            compareGroupVariants(a, b, isInklingGroup),
          )
        : members;
    const best = ordered[0]!;
    const extraActive = ordered
      .slice(1)
      .filter((item) => isActiveOnComputer(item.status));
    const extraSet = new Set(extraActive);
    const primaryVariants = extraActive.length
      ? ordered.filter((item) => !extraSet.has(item))
      : ordered;
    const primaryGroup: ModelCardGroup = {
      defaultEntry: best,
      key,
      variants: primaryVariants,
    };

    if (key === FEATURED_INKLING_GROUP_KEY) {
      spotlight = primaryGroup;
    } else if (isActiveOnComputer(best.status)) {
      onComputer.push(primaryGroup);
    } else if (best.status === "available") {
      available.push(primaryGroup);
    } else if (best.status === "download_only") {
      downloadOnly.push(primaryGroup);
    } else {
      unavailable.push(primaryGroup);
    }

    for (const extra of extraActive) {
      onComputer.push({
        defaultEntry: extra,
        key: `active:${extra.model.id}`,
        variants: [extra],
      });
    }
  }

  const spotlightPosition =
    spotlight &&
    (spotlight.defaultEntry.status === "unavailable" ||
      spotlight.defaultEntry.status === "download_only") &&
    (onComputer.length > 0 || available.length > 0)
      ? "afterAvailable"
      : "top";

  const unavailableAllMemory =
    unavailable.length > 0 &&
    unavailable.every(
      (group) =>
        group.defaultEntry.model.availability.reason?.code ===
        "MEMORY_INSUFFICIENT",
    );

  return {
    available,
    downloadOnly,
    onComputer,
    showEngineBadge,
    spotlight,
    spotlightPosition,
    unavailable,
    unavailableAllMemory,
  };
}

/** The library as one list: by status, then recommended / best_for_host, then featured, then fit. */
export function modelEntries(view: LocalModelsView): ModelEntry[] {
  return view.models
    .map((item) => ({ ...item, status: modelStatus(item.model) }))
    .sort(
      (a, b) =>
        modelStatuses.indexOf(a.status) - modelStatuses.indexOf(b.status) ||
        Number(b.model.recommended) - Number(a.model.recommended) ||
        Number(Boolean(b.model.best_for_host)) -
          Number(Boolean(a.model.best_for_host)) ||
        Number(
          isInkling2MiniModelId(b.model.id) ||
            b.model.group_id === "inkling-2-mini",
        ) -
          Number(
            isInkling2MiniModelId(a.model.id) ||
              a.model.group_id === "inkling-2-mini",
          ) ||
        fitOrder[a.model.fit] - fitOrder[b.model.fit],
    );
}

/** The pool a model lives in; none when it fits nowhere or the pool is unreported. */
export function poolOf(view: LocalModelsView, poolId: string | undefined) {
  return poolId === undefined
    ? undefined
    : view.pools.find((pool) => pool.id === poolId);
}

function gpuName(view: LocalModelsView, pool: LocalModelPool) {
  return view.computer.host?.gpus.find((gpu) => gpu.index === pool.gpu_index)
    ?.name;
}

/** A pool's full name: "GPU 0 · RTX 4090", "System memory", "Unified memory". */
export function poolLabel(
  view: LocalModelsView,
  pool: LocalModelPool,
  t: Translate,
) {
  if (pool.kind === "system") return t(m.poolSystem);
  if (pool.kind === "unified") return t(m.poolUnified);
  const name = gpuName(view, pool);
  return name
    ? t(m.gpuIndexNamed, { index: gpuIndex(pool), name })
    : t(m.gpuIndex, { index: gpuIndex(pool) });
}

/** A GPU's number as the Computer reports it, never grouped like a count. */
function gpuIndex(pool: LocalModelPool) {
  return String(pool.gpu_index);
}

/**
 * A pool's short name for status lines: "GPU 0", "system memory", "memory".
 * Undefined without a pool, so no placement is shown.
 */
export function placeName(
  view: LocalModelsView,
  poolId: string | undefined,
  t: Translate,
) {
  const pool = poolOf(view, poolId);
  if (!pool) return undefined;
  if (pool.kind === "gpu") return t(m.gpuIndex, { index: gpuIndex(pool) });
  return t(pool.kind === "system" ? m.placeSystem : m.placeMemory);
}

/** The same short name where it stands alone: "GPU 0", "System memory", "Memory". */
export function placeTitle(
  view: LocalModelsView,
  poolId: string | undefined,
  t: Translate,
) {
  const pool = poolOf(view, poolId);
  if (!pool) return undefined;
  if (pool.kind === "gpu") return t(m.gpuIndex, { index: gpuIndex(pool) });
  return t(pool.kind === "system" ? m.poolSystem : m.placeMemoryTitle);
}

/**
 * Model and memory sizes always read in GB with at most one decimal, so a
 * small model and an empty pool compare at a glance with the rest: 0.6 GB and
 * 0 GB, not 614.4 MB and 0 B.
 */
export function formatGigabytes(bytes: number, t: Translate) {
  return t(m.gigabytes, { value: Math.round((bytes / 1024 ** 3) * 10) / 10 });
}

export function poolFreeBytes(pool: LocalModelPool) {
  return Math.max(0, pool.total_bytes - pool.used_bytes);
}

/** Memory held by known models and foundation components in one pool. */
export function poolHolderBytes(pool: LocalModelPool) {
  return pool.holders.reduce((sum, holder) => sum + holder.bytes, 0);
}

function poolResidualBytes(pool: LocalModelPool) {
  return Math.max(0, pool.used_bytes - poolHolderBytes(pool));
}

/**
 * Memory in the pool held by other apps (games, browsers, video players)
 * that the user could close. When localmodels lists those apps, only they
 * count; an older localmodels lists none, so the whole residual counts.
 */
export function poolOtherBytes(pool: LocalModelPool) {
  const residual = poolResidualBytes(pool);
  if (pool.external_holders === undefined) return residual;
  const listed = pool.external_holders.reduce(
    (sum, holder) => sum + holder.bytes,
    0,
  );
  return Math.min(residual, listed);
}

/**
 * Used memory that no holder or listed app accounts for, such as an engine
 * holding more than its catalog estimate or the driver and desktop. Closing
 * other apps does not free it.
 */
export function poolUnaccountedBytes(pool: LocalModelPool) {
  return poolResidualBytes(pool) - poolOtherBytes(pool);
}

/** Free memory plus memory currently held by external apps in one pool. */
export function poolReclaimableBytes(pool: LocalModelPool) {
  return poolFreeBytes(pool) + poolOtherBytes(pool);
}

function maxHardwareCapacity(view: LocalModelsView) {
  const gpus = view.pools.filter((pool) => pool.kind === "gpu");
  if (gpus.length) {
    return Math.max(
      ...gpus.map((pool) => pool.total_bytes),
      ...(view.computer.host?.gpus.map((gpu) => gpu.total_bytes) ?? [0]),
    );
  }
  const unifiedOrSystem = view.pools.map((pool) => pool.total_bytes);
  return Math.max(
    view.computer.host?.ram_total_bytes ?? 0,
    ...unifiedOrSystem,
    0,
  );
}

/**
 * Whether an unavailable model failed only because external apps currently
 * hold memory on hardware that could otherwise fit it.
 */
export function memoryReclaimable(
  view: LocalModelsView,
  model: LocalModel,
): boolean {
  const reason = model.availability.reason;
  if (
    reason?.code !== "MEMORY_INSUFFICIENT" ||
    reason.need_bytes === undefined
  ) {
    return false;
  }
  if (reason.memory_kind === "ram") {
    const systemPools = view.pools.filter((pool) => pool.kind === "system");
    const ramCapacity = Math.max(
      view.computer.host?.ram_total_bytes ?? 0,
      ...systemPools.map((pool) => pool.total_bytes),
      0,
    );
    return (
      systemPools.some((pool) => poolOtherBytes(pool) > 0) &&
      reason.need_bytes <= ramCapacity
    );
  }
  const gpus = view.pools.filter((pool) => pool.kind === "gpu");
  const pools = gpus.length ? gpus : view.pools;
  return (
    pools.some((pool) => poolOtherBytes(pool) > 0) &&
    reason.need_bytes <= maxHardwareCapacity(view)
  );
}

export type HostBlockerReason = NonNullable<
  LocalModel["availability"]["reason"]
> & {
  code:
    | "DRIVER_UPDATE_REQUIRED"
    | "RUNTIME_DEPENDENCY_MISSING"
    | "GPU_UNSUPPORTED";
};

const hostBlockerPriority = [
  "DRIVER_UPDATE_REQUIRED",
  "RUNTIME_DEPENDENCY_MISSING",
  "GPU_UNSUPPORTED",
] as const;

/**
 * Host-wide blocker explaining why no local model can be downloaded on this
 * Computer right now (outdated NVIDIA driver, missing runtime library, or
 * unsupported GPU). Null once any model is downloadable or active.
 */
export function hostBlocker(view: LocalModelsView): HostBlockerReason | null {
  if (!view.available || !view.models.length) return null;
  const hasDownloadableOrActive = view.models.some(({ model }) => {
    const status = modelStatus(model);
    return (
      status === "available" ||
      status === "loaded" ||
      status === "loading" ||
      status === "downloading"
    );
  });
  if (hasDownloadableOrActive) return null;
  for (const code of hostBlockerPriority) {
    const match = view.models.find(
      ({ model }) => model.availability.reason?.code === code,
    )?.model.availability.reason;
    if (match && match.code === code) {
      return match as HostBlockerReason;
    }
  }
  return null;
}

export interface LocalModelRefusalDetails {
  canForce?: boolean;
  detail?: string;
  freeBytes?: number;
  needBytes?: number;
  pool?: string;
  shortfallBytes?: number;
}

/** Extracts structured refusal fields from TeamHub error details. */
export function parseLocalModelRefusalDetails(
  details: readonly { field: string; reason: string }[] | undefined,
): LocalModelRefusalDetails | undefined {
  if (!details?.length) return undefined;
  const parsed: LocalModelRefusalDetails = {};
  let hasAny = false;
  for (const entry of details) {
    if (entry.field === "pool" && entry.reason.trim()) {
      parsed.pool = entry.reason.trim();
      hasAny = true;
    } else if (entry.field === "detail" && entry.reason.trim()) {
      parsed.detail = entry.reason.trim();
      hasAny = true;
    } else if (
      entry.field === "need_bytes" ||
      entry.field === "free_bytes" ||
      entry.field === "shortfall_bytes"
    ) {
      const value = Number(entry.reason);
      if (Number.isSafeInteger(value) && value >= 0) {
        if (entry.field === "need_bytes") parsed.needBytes = value;
        else if (entry.field === "free_bytes") parsed.freeBytes = value;
        else parsed.shortfallBytes = value;
        hasAny = true;
      }
    } else if (entry.field === "can_force") {
      if (entry.reason === "true") {
        parsed.canForce = true;
        hasAny = true;
      } else if (entry.reason === "false") {
        parsed.canForce = false;
        hasAny = true;
      }
    }
  }
  return hasAny ? parsed : undefined;
}

/** Additional free memory required to load a model, from structured error or refusal fields. */
export function loadNoRoomShortfallBytes(input?: {
  freeBytes?: number;
  needBytes?: number;
  shortfallBytes?: number;
}): number | undefined {
  if (!input) return undefined;
  if (input.shortfallBytes !== undefined && input.shortfallBytes > 0) {
    return input.shortfallBytes;
  }
  if (
    input.needBytes !== undefined &&
    input.freeBytes !== undefined &&
    input.needBytes > input.freeBytes
  ) {
    return input.needBytes - input.freeBytes;
  }
  return undefined;
}

/** Minimum memory needed for the elastic posture ladder to load a model. */
export function requiredLoadBytes(
  model: Pick<LocalModel, "memory_bytes" | "minimum_memory_bytes">,
): number {
  if (
    model.minimum_memory_bytes !== undefined &&
    model.minimum_memory_bytes > 0
  ) {
    return model.minimum_memory_bytes;
  }
  return model.memory_bytes;
}

export interface LoadCheck {
  canForce?: boolean;
  pool: LocalModelPool;
  needBytes: number;
  freeBytes: number;
  /** Loaded models in the same pool, the ones the user could unload. */
  loaded: ModelEntry[];
  /**
   * What else holds the pool that Make room cannot unload: components and
   * models in another state, by holder.
   */
  kept: LocalModelPool["holders"];
  shortfallBytes?: number;
}

/**
 * Why a model cannot load now, or `null` when its pool reports room for at
 * least its lowest elastic posture rung (`minimum_memory_bytes ?? memory_bytes`).
 */
export function loadCheck(
  view: LocalModelsView,
  model: LocalModel,
): LoadCheck | null {
  const pool = poolOf(view, model.pool);
  const needBytes = requiredLoadBytes(model);
  if (!pool || poolFreeBytes(pool) >= needBytes) return null;
  const loaded = modelEntries(view).filter(
    (entry) =>
      entry.status === "loaded" &&
      entry.model.pool === pool.id &&
      entry.model.id !== model.id,
  );
  return {
    ...(model.error?.can_force !== undefined
      ? { canForce: model.error.can_force }
      : {}),
    freeBytes: poolFreeBytes(pool),
    kept: pool.holders.filter(
      (holder) => !loaded.some((entry) => entry.model.id === holder.id),
    ),
    loaded,
    needBytes,
    pool,
    ...(model.error?.shortfall_bytes !== undefined
      ? { shortfallBytes: model.error.shortfall_bytes }
      : {}),
  };
}

function freedBytes(entries: ModelEntry[]) {
  return entries.reduce((sum, entry) => sum + entry.model.memory_bytes, 0);
}

/**
 * The models Make room preselects: the fewest that free enough memory, and
 * among those the fewest an Agent uses. Empty when unloading all of them is
 * still not enough.
 */
export function makeRoomSelection(check: LoadCheck): string[] {
  const deficit = check.needBytes - check.freeBytes;
  const largestFirst = (a: ModelEntry, b: ModelEntry) =>
    b.model.memory_bytes - a.model.memory_bytes;
  const unused = check.loaded
    .filter((entry) => entry.used_by.length === 0)
    .sort(largestFirst);
  const used = check.loaded
    .filter((entry) => entry.used_by.length > 0)
    .sort(largestFirst);
  // For a count and a number of used models, the largest of each group free
  // the most, so checking those picks is exhaustive.
  for (let count = 1; count <= check.loaded.length; count += 1) {
    for (let usedCount = 0; usedCount <= count; usedCount += 1) {
      const pick = [
        ...unused.slice(0, count - usedCount),
        ...used.slice(0, usedCount),
      ];
      if (pick.length === count && freedBytes(pick) >= deficit)
        return pick.map((entry) => entry.model.id);
    }
  }
  return [];
}

/** Whether unloading the selected models makes room. */
export function makesRoom(check: LoadCheck, selectedIds: ReadonlySet<string>) {
  const freed = freedBytes(
    check.loaded.filter((entry) => selectedIds.has(entry.model.id)),
  );
  return check.freeBytes + freed >= check.needBytes;
}

/** Whole-percent download progress. */
export function downloadPercent(model: LocalModel) {
  const download = model.download;
  if (!download?.total_bytes) return 0;
  return Math.min(
    100,
    Math.floor((download.done_bytes / download.total_bytes) * 100),
  );
}

/** Context length in thousands of tokens, or undefined below 1K, so every context label rounds alike. */
export function contextThousands(tokens: number) {
  return tokens < 1024 ? undefined : Math.round(tokens / 1024);
}

/** Context length in thousands of tokens, as model cards write it: 128K. */
export function contextLabel(tokens: number, t: Translate) {
  const thousands = contextThousands(tokens);
  return thousands === undefined
    ? t(m.contextTokens, { tokens })
    : t(m.contextKiloTokens, { thousands });
}

/** Compact slot and context summary for an elastic posture: "1 slot · 32K". */
export function postureSummary(
  posture: NonNullable<LocalModel["effective_posture"]>,
  t: Translate,
) {
  const thousands = contextThousands(posture.context_tokens);
  return t(m.postureSummary, {
    context:
      thousands === undefined
        ? String(posture.context_tokens)
        : t(m.postureContext, { thousands }),
    slots: t(m.postureSlotCount, { count: posture.slots }),
  });
}

/** Names in one line, separated the way the language lists them. */
export function joinList(items: readonly string[], t: Translate) {
  return items.join(t(m.listSeparator));
}

/** Compact Agent count chip for a model on the Computer, or undefined when unused. */
export function usedByBadge(
  entry: Pick<ModelEntry, "model" | "status" | "used_by">,
  t: Translate,
  names?: readonly string[],
): string | undefined {
  const count = names ? names.length : entry.used_by.length;
  if (!isModelOnComputer(entry.model, entry.status) || !count) {
    return undefined;
  }
  return t(m.agentCount, { count });
}

export type LocalModelCapability = NonNullable<
  LocalModel["capabilities"]
>[number];

export const capabilityOrder: readonly LocalModelCapability[] = [
  "vision",
  "tool_use",
  "reasoning",
  "coding",
  "multilingual",
];

/** Ordered capabilities of a model, uniting `capabilities` with legacy `vision`. */
export function modelCapabilities(model: LocalModel): LocalModelCapability[] {
  const present = new Set<LocalModelCapability>(model.capabilities ?? []);
  if (model.vision) present.add("vision");
  return capabilityOrder.filter((capability) => present.has(capability));
}

/** Parameter scale and activation topology for details: "30B · 3B active (MoE)". */
export function parametersLabel(model: LocalModel, t: Translate) {
  const scale = [
    model.parameters,
    model.active_parameters
      ? t(m.activeParameters, { parameters: model.active_parameters })
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  if (!scale) return undefined;
  const architecture = model.architecture
    ? architectureCopy(model.architecture, t)
    : undefined;
  if (architecture)
    return t(m.parametersWithArchitecture, { architecture, scale });
  return scale;
}

/** Time left as the Models page words it: "45s left", "5m left", "1h 5m left". */
export function formatRemainingTime(seconds: number, t: Translate) {
  if (seconds < 60) return t(m.secondsLeft, { seconds });
  const totalMinutes = Math.ceil(seconds / 60);
  if (totalMinutes < 60) return t(m.minutesLeft, { minutes: totalMinutes });
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0
    ? t(m.hoursMinutesLeft, { hours, minutes })
    : t(m.hoursLeft, { hours });
}

/** Live download progress summary: "checking file", or "25% · 50 MB/s · 5m left". */
export function downloadStatusDetail(model: LocalModel, t: Translate) {
  const download = model.download;
  const source = downloadSourceMessage(download?.source);
  const withSource = (text: string) =>
    source ? `${text} · ${t(source)}` : text;
  if (download?.step === "verify") return withSource(t(m.checkingFile));
  const parts = [t(m.percent, { percent: downloadPercent(model) })];
  if (download?.bytes_per_second && download.bytes_per_second > 0) {
    parts.push(
      t(m.perSecond, { size: formatBytes(download.bytes_per_second) }),
    );
    const remaining = download.total_bytes - download.done_bytes;
    if (remaining > 0) {
      parts.push(
        formatRemainingTime(
          Math.ceil(remaining / download.bytes_per_second),
          t,
        ),
      );
    }
  }
  return withSource(parts.join(" · "));
}

/** Measured generation and prompt-processing throughput for model details. */
export function speedLabel(model: LocalModel, t: Translate) {
  const parts: string[] = [];
  if (model.tokens_per_second && model.tokens_per_second > 0) {
    parts.push(
      t(m.tokensPerSecond, { speed: Math.round(model.tokens_per_second) }),
    );
  }
  if (model.prompt_tokens_per_second && model.prompt_tokens_per_second > 0) {
    parts.push(
      t(m.promptTokensPerSecond, {
        speed: Math.round(model.prompt_tokens_per_second),
      }),
    );
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** Returns `url` only when it parses as an `https:` URL. */
export function safeModelSourceUrl(url: string | undefined) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** Compact display label for a validated `https:` model card URL. */
export function modelSourceLabel(url: string) {
  const parsed = new URL(url);
  return `${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

/**
 * Candidate local models on disk ordered loaded-first, then host pick
 * (`best_for_host` / `recommended`), then `suitability_rank`, then accelerated
 * engine (`PolyStrata` / `Strata`), falling back to largest memory footprint
 * only for legacy snapshots without structured ranks.
 */
export function localSwitchTargets(view: LocalModelsView): LocalModel[] {
  return view.models
    .map((item) => item.model)
    .filter((model) => model.state === "loaded" || model.state === "idle")
    .sort((left, right) => {
      if (left.state !== right.state) {
        return left.state === "loaded" ? -1 : 1;
      }
      const leftFits = left.fit !== "none";
      const rightFits = right.fit !== "none";
      if (leftFits !== rightFits) {
        return leftFits ? -1 : 1;
      }
      const leftPick = Boolean(left.best_for_host || left.recommended);
      const rightPick = Boolean(right.best_for_host || right.recommended);
      if (leftPick !== rightPick) {
        return leftPick ? -1 : 1;
      }
      const rankDiff = compareSuitabilityRank(left, right);
      if (rankDiff !== 0) return rankDiff;
      const leftAccel = isAcceleratedEngine(left);
      const rightAccel = isAcceleratedEngine(right);
      if (leftAccel !== rightAccel) {
        return leftAccel ? -1 : 1;
      }
      return right.memory_bytes - left.memory_bytes;
    });
}

/**
 * The model a switch to Local model runs by default: a loaded one, else one
 * on disk. None when the Computer has no model downloaded yet.
 */
export function localSwitchTarget(view: LocalModelsView) {
  return localSwitchTargets(view)[0];
}
