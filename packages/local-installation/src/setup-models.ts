import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";
import {
  LOCAL_MODEL_ID_PATTERN,
  MAX_LOCAL_MODEL_ID_LENGTH,
  isLocalModelId,
} from "@linger/service-kit/local-model-id";
import {
  localmodelsBaseDirectory,
  runLocalmodels,
} from "./localmodels-tool.js";
import { DEFAULT_GPU_SHARING } from "./setup-selection.js";

/** The id `localmodels` uses for a model (aligned with Go `ValidModelID`). */
export const LIBRARY_MODEL_ID = LOCAL_MODEL_ID_PATTERN;
export const LIBRARY_MODEL_ID_MAX = MAX_LOCAL_MODEL_ID_LENGTH;

export function isLibraryModel(value: unknown): value is string {
  return isLocalModelId(value);
}

/** `inkling-2-mini:UD-Q4_K_M` -> the catalog id and quant `stack plan` takes. */
export function splitLibraryModel(value: string): {
  id: string;
  quant: string;
} {
  if (!isLibraryModel(value)) throw new Error("Invalid local model id.");
  const at = value.indexOf(":");
  if (at < 0) return { id: value, quant: "" };
  return { id: value.slice(0, at), quant: value.slice(at + 1) };
}

export type SetupModelEngine = "llama.cpp" | "polystrata" | "strata" | "mlx";
export type SetupModelEngineDisplayName =
  | "llama.cpp"
  | "PolyStrata"
  | "Strata"
  | "MLX";
export type SetupModelFit = "gpu" | "unified" | "system" | "none";
export type SetupModelQuantMethod =
  | "gsq_rco"
  | "unsloth_dynamic"
  | "qat"
  | "mlx"
  | "standard";
export type SetupModelQuantFidelity =
  | "near_lossless"
  | "high_fidelity_compact"
  | "balanced"
  | "compact"
  | "ultra_compact";
export type SetupModelOffloadMode =
  | "gpu_resident"
  | "hybrid_gpu_ram"
  | "unified"
  | "cpu";
export type SetupModelRecommendationReason =
  | "polystrata_engine"
  | "high_fidelity_compact_quant"
  | "near_lossless_quant"
  | "hybrid_gpu_ram_offload"
  | "fits_low_vram"
  | "smaller_footprint"
  | "long_context"
  | "best_quality_for_hardware"
  | "prefix_cache";

export interface SetupModelBaselineComparison {
  readonly referenceQuant: string;
  readonly downloadSavedBytes: number;
  readonly memorySavedBytes: number;
  readonly contextDeltaTokens: number;
}

/**
 * One model the setup page can offer, from the kit's own data: the library
 * (`library status`: name, publisher, sizes, engine, quant metadata, whether it
 * fits) joined with the hardware report's estimates (`stack hardware`: quality
 * score and decode speed, both estimates the kit derives for this computer).
 */
export interface SetupModelOption {
  /** Library id, `<catalog id>:<quant>`; what Install passes back. */
  library: string;
  name: string;
  /** Clean base model title without trailing quantization label. */
  displayName?: string;
  /** Stable base-model group identifier uniting sibling quantizations/engines. */
  groupId?: string;
  publisher?: string;
  quant: string;
  /** The kit's model family (`qwen`, `llama`, …, `other`), for its icon. */
  family?: string;
  /** Whether it is the featured release (Inkling 2 Mini), drawn apart. */
  featured?: boolean;
  /**
   * The Hugging Face organization of its `source_url`, lowercased: the
   * publisher's logo when the family has none, as on the Local models page.
   */
  sourceOrg?: string;
  /** Inference engine family serving this build (`polystrata`, `llama.cpp`, …). */
  engine?: SetupModelEngine;
  /** Human-readable engine + version/backend label for tooltips/details. */
  engineLabel?: string;
  /** Display name of the inference engine (`PolyStrata`, `llama.cpp`, …). */
  engineDisplayName?: SetupModelEngineDisplayName;
  /** Additional host RAM used alongside GPU VRAM for hybrid offload engines. */
  hostRamBytes?: number;
  /** Context window in tokens. */
  contextTokens?: number;
  /** Hardware placement fit (`gpu`, `unified`, `system`, `none`). */
  fit?: SetupModelFit;
  /** Memory offload mode (`gpu_resident`, `hybrid_gpu_ram`, `unified`, `cpu`). */
  offloadMode?: SetupModelOffloadMode;
  /** 1-based monotonic per-group preference rank for this host. */
  suitabilityRank?: number;
  /** True on the host's top pick even after download/load. */
  bestForHost?: boolean;
  /** True on the row localmodels presents first for this card's tier. */
  bestForTier?: boolean;
  /** Quantization method family (`gsq_rco`, `unsloth_dynamic`, …). */
  quantMethod?: SetupModelQuantMethod;
  /** Average bits per weight of this quantization. */
  bitsPerWeight?: number;
  /** Plain-language fidelity tier from localmodels. */
  quantFidelity?: SetupModelQuantFidelity;
  /** Structured reason codes explaining this build's fit on this host. */
  recommendationReasons?: SetupModelRecommendationReason[];
  /** Savings compared with the larger Q4-class sibling in the same group. */
  baselineComparison?: SetupModelBaselineComparison;
  /** The kit's quality score for this model, when it has one (0 = unscored). */
  quality?: number;
  /** Estimated single-stream decode speed on this computer, tokens/s. */
  decodeTokS?: number;
  downloadBytes: number;
  memoryBytes: number;
  /** Whether it fits this computer now. */
  fits: boolean;
  /** For a model that does not fit: the memory it needs. */
  needsMemoryBytes?: number;
  /** Whether it can never fit this computer, rather than not fitting now. */
  tooLarge?: boolean;
  recommended?: boolean;
  role?: "smartest" | "fastest";
}

export interface SetupModels {
  totalMemoryBytes?: number;
  /** Memory free now: the rest is held by the system and other apps. */
  availableMemoryBytes?: number;
  models: SetupModelOption[];
}

interface ModelsOptions {
  shareGpu?: boolean;
  /** The model library of the installation; default the tool home's. */
  baseDir?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  localmodels?: typeof runLocalmodels;
}

const byteCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown, max = 120): string | undefined =>
  typeof value === "string" && value.trim() && value.trim().length <= max
    ? value.trim()
    : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
export const GROUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const SETUP_ENGINES: ReadonlySet<SetupModelEngine> = new Set([
  "llama.cpp",
  "polystrata",
  "strata",
  "mlx",
]);
export const SETUP_ENGINE_DISPLAY_NAMES: ReadonlySet<SetupModelEngineDisplayName> =
  new Set(["llama.cpp", "PolyStrata", "Strata", "MLX"]);
export const SETUP_FITS: ReadonlySet<SetupModelFit> = new Set([
  "gpu",
  "unified",
  "system",
  "none",
]);
export const SETUP_QUANT_METHODS: ReadonlySet<SetupModelQuantMethod> = new Set([
  "gsq_rco",
  "unsloth_dynamic",
  "qat",
  "mlx",
  "standard",
]);
export const SETUP_QUANT_FIDELITIES: ReadonlySet<SetupModelQuantFidelity> =
  new Set([
    "near_lossless",
    "high_fidelity_compact",
    "balanced",
    "compact",
    "ultra_compact",
  ]);
export const SETUP_OFFLOAD_MODES: ReadonlySet<SetupModelOffloadMode> = new Set([
  "gpu_resident",
  "hybrid_gpu_ram",
  "unified",
  "cpu",
]);
export const SETUP_RECOMMENDATION_REASONS: ReadonlySet<SetupModelRecommendationReason> =
  new Set([
    "polystrata_engine",
    "high_fidelity_compact_quant",
    "near_lossless_quant",
    "hybrid_gpu_ram_offload",
    "fits_low_vram",
    "smaller_footprint",
    "long_context",
    "best_quality_for_hardware",
    "prefix_cache",
  ]);

export function parseSetupModelEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
): T | undefined {
  const str = text(value, 64);
  return str && allowed.has(str as T) ? (str as T) : undefined;
}

function validateBaselineComparison(
  referenceQuant: unknown,
  downloadSavedBytes: unknown,
  memorySavedBytes: unknown,
  contextDeltaTokens: unknown,
): SetupModelBaselineComparison | undefined {
  const ref = text(referenceQuant, 64);
  if (
    !ref ||
    !byteCount(downloadSavedBytes) ||
    !byteCount(memorySavedBytes) ||
    typeof contextDeltaTokens !== "number" ||
    !Number.isSafeInteger(contextDeltaTokens)
  ) {
    return undefined;
  }
  return {
    referenceQuant: ref,
    downloadSavedBytes,
    memorySavedBytes,
    contextDeltaTokens,
  };
}

function parseBaselineComparison(
  value: unknown,
): SetupModelBaselineComparison | undefined {
  const row = record(value);
  if (!row) return undefined;
  return validateBaselineComparison(
    row.reference_quant,
    row.download_saved_bytes,
    row.memory_saved_bytes,
    row.context_delta_tokens,
  );
}

/** Validates a camelCase `SetupModelBaselineComparison` across desktop IPC. */
export function sanitizeBaselineComparison(
  value: unknown,
): SetupModelBaselineComparison | undefined {
  const row = record(value);
  if (!row) return undefined;
  return validateBaselineComparison(
    row.referenceQuant,
    row.downloadSavedBytes,
    row.memorySavedBytes,
    row.contextDeltaTokens,
  );
}

/** Filters and deduplicates structured recommendation reason codes (max 16). */
export function parseRecommendationReasons(
  value: unknown,
): SetupModelRecommendationReason[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const reasons: SetupModelRecommendationReason[] = [];
  for (const item of value) {
    const parsed = parseSetupModelEnum(item, SETUP_RECOMMENDATION_REASONS);
    if (parsed && !reasons.includes(parsed)) {
      reasons.push(parsed);
      if (reasons.length === 16) break;
    }
  }
  return reasons.length ? reasons : undefined;
}
// `https://huggingface.co/<org>/<repo>` -> `<org>`, lowercased.
const HUGGING_FACE_HOSTS = new Set([
  "huggingface.co",
  "www.huggingface.co",
  "hf.co",
]);
const huggingFaceOrg = (value: unknown): string | undefined => {
  const url = text(value, 500);
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (!HUGGING_FACE_HOSTS.has(parsed.hostname.toLowerCase()))
      return undefined;
    const org = parsed.pathname.split("/").find(Boolean)?.toLowerCase();
    return org && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(org) ? org : undefined;
  } catch {
    return undefined;
  }
};

async function json(
  tool: typeof runLocalmodels,
  home: string,
  args: string[],
  options: ModelsOptions,
): Promise<Record<string, unknown> | undefined> {
  const result = await tool(home, args, {
    signal: options.signal,
    ...(options.env ? { env: options.env } : {}),
    timeoutMs: 60000,
    bundledPi: null,
  });
  if (result.code !== 0) return undefined;
  try {
    return record(JSON.parse(result.stdout));
  } catch {
    return undefined;
  }
}

/**
 * Every model in the kit's catalog for this computer, fitting or not. Reads
 * only; a missing or failing report leaves the list empty, and the page then
 * keeps the planned model alone.
 */
export async function listSetupModels(
  home: string,
  options: Omit<ModelsOptions, "shareGpu"> = {},
): Promise<SetupModels> {
  const tool = options.localmodels ?? runLocalmodels;
  const [library, hardware] = await Promise.all([
    json(
      tool,
      home,
      [
        "library",
        "status",
        "--base-dir",
        options.baseDir ?? localmodelsBaseDirectory(home),
        "--json",
      ],
      options,
    ).catch(() => undefined),
    json(
      tool,
      home,
      // The hardware report takes no GPU-sharing flag: its estimates are
      // for the model alone.
      ["stack", "hardware", "--json"],
      options,
    ).catch(() => undefined),
  ]);
  options.signal?.throwIfAborted();
  if (library?.schema !== "localmodels.library-status/v1" || !library)
    return { models: [] };
  // Estimates per `<catalog id>:<quant>`: the best card's, which on a Mac is
  // the one unified pool.
  const estimates = new Map<string, { quality?: number; tokS?: number }>();
  const roles = new Map<string, "smartest" | "fastest">();
  const cards = Array.isArray(hardware?.cards) ? hardware.cards : [];
  for (const card of cards) {
    const rows = record(card)?.llm;
    if (!Array.isArray(rows)) continue;
    for (const raw of rows) {
      const row = record(raw);
      const id = text(row?.id, 160);
      const quant = text(row?.quant, 60);
      if (!row || !id || !quant) continue;
      const key = `${id}:${quant}`;
      // The kit scores an unbenchmarked model 0.
      const quality =
        byteCount(row.quality) && row.quality > 0 ? row.quality : undefined;
      const tokS = byteCount(row.decode_tok_s) ? row.decode_tok_s : undefined;
      const known = estimates.get(key);
      if (!known || (tokS ?? 0) > (known.tokS ?? 0))
        estimates.set(key, { quality, tokS });
    }
  }
  for (const raw of Array.isArray(hardware?.picks) ? hardware.picks : []) {
    const pick = record(raw);
    const id = text(pick?.id, 160);
    const quant = text(pick?.quant, 60);
    if (
      id &&
      quant &&
      (pick?.role === "smartest" || pick?.role === "fastest") &&
      !roles.has(`${id}:${quant}`)
    )
      roles.set(`${id}:${quant}`, pick.role);
  }
  const host = record(library.host);
  const models: SetupModelOption[] = [];
  for (const raw of Array.isArray(library.models) ? library.models : []) {
    const model = record(raw);
    if (!model || !isLibraryModel(model.id)) continue;
    const library = model.id;
    const quant = text(model.quant, 60) ?? splitLibraryModel(library).quant;
    if (!byteCount(model.download_bytes)) continue;
    const availability = record(model.availability);
    const reason = record(availability?.reason);
    const tooLarge =
      model.fit === "none" || availability?.downloadable === false;
    const fits = !tooLarge && model.fits_now !== false;
    const needs = byteCount(reason?.need_bytes)
      ? reason.need_bytes
      : byteCount(model.minimum_memory_bytes)
        ? model.minimum_memory_bytes
        : undefined;
    const memoryBytes = byteCount(model.memory_bytes)
      ? model.memory_bytes
      : (needs ?? 0);
    const name = text(model.name) ?? library;
    const displayName = text(model.display_name, 120);
    const rawGroupId = text(model.group_id, 120);
    const groupId =
      rawGroupId && GROUP_ID_PATTERN.test(rawGroupId) ? rawGroupId : undefined;
    const estimate = estimates.get(library);
    const role = roles.get(library);
    const publisher = text(model.publisher, 80);
    const family = text(model.family, 20);
    const sourceOrg = huggingFaceOrg(model.source_url);
    const engine = parseSetupModelEnum(model.engine, SETUP_ENGINES);
    const engineLabel = text(model.engine_label, 120);
    const engineDisplayName = parseSetupModelEnum(
      model.engine_display_name,
      SETUP_ENGINE_DISPLAY_NAMES,
    );
    const hostRamBytes =
      byteCount(model.host_ram_bytes) && model.host_ram_bytes > 0
        ? model.host_ram_bytes
        : undefined;
    const contextTokens =
      byteCount(model.context_tokens) && model.context_tokens > 0
        ? model.context_tokens
        : undefined;
    const fit = parseSetupModelEnum(model.fit, SETUP_FITS);
    const offloadMode = parseSetupModelEnum(
      model.offload_mode,
      SETUP_OFFLOAD_MODES,
    );
    const suitabilityRank =
      typeof model.suitability_rank === "number" &&
      Number.isSafeInteger(model.suitability_rank) &&
      model.suitability_rank >= 1
        ? model.suitability_rank
        : undefined;
    const quantMethod = parseSetupModelEnum(
      model.quant_method,
      SETUP_QUANT_METHODS,
    );
    const bitsPerWeight =
      typeof model.bits_per_weight === "number" &&
      Number.isFinite(model.bits_per_weight) &&
      model.bits_per_weight > 0 &&
      model.bits_per_weight <= 32
        ? model.bits_per_weight
        : undefined;
    const quantFidelity = parseSetupModelEnum(
      model.quant_fidelity,
      SETUP_QUANT_FIDELITIES,
    );
    const recommendationReasons = parseRecommendationReasons(
      model.recommendation_reasons,
    );
    const baselineComparison = parseBaselineComparison(
      model.baseline_comparison,
    );
    const qualityScore =
      typeof model.quality_score === "number" &&
      Number.isSafeInteger(model.quality_score) &&
      model.quality_score > 0 &&
      model.quality_score <= 100
        ? model.quality_score
        : undefined;
    const estimatedTokS =
      typeof model.estimated_tokens_per_second === "number" &&
      Number.isFinite(model.estimated_tokens_per_second) &&
      model.estimated_tokens_per_second > 0
        ? model.estimated_tokens_per_second
        : undefined;
    const quality = estimate?.quality ?? qualityScore;
    const decodeTokS = estimate?.tokS ?? estimatedTokS;
    models.push({
      library,
      name,
      ...(displayName ? { displayName } : {}),
      ...(groupId ? { groupId } : {}),
      ...(publisher ? { publisher } : {}),
      quant,
      ...(family ? { family } : {}),
      ...(isInkling2MiniModelId(splitLibraryModel(library).id) ||
      groupId === "inkling-2-mini"
        ? { featured: true }
        : {}),
      ...(sourceOrg ? { sourceOrg } : {}),
      ...(engine ? { engine } : {}),
      ...(engineLabel ? { engineLabel } : {}),
      ...(engineDisplayName ? { engineDisplayName } : {}),
      ...(hostRamBytes !== undefined ? { hostRamBytes } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(fit ? { fit } : {}),
      ...(offloadMode ? { offloadMode } : {}),
      ...(suitabilityRank !== undefined ? { suitabilityRank } : {}),
      ...(model.best_for_host === true ? { bestForHost: true } : {}),
      ...(model.best_for_tier === true ? { bestForTier: true } : {}),
      ...(quantMethod ? { quantMethod } : {}),
      ...(bitsPerWeight !== undefined ? { bitsPerWeight } : {}),
      ...(quantFidelity ? { quantFidelity } : {}),
      ...(recommendationReasons ? { recommendationReasons } : {}),
      ...(baselineComparison ? { baselineComparison } : {}),
      ...(quality !== undefined ? { quality } : {}),
      ...(decodeTokS !== undefined ? { decodeTokS } : {}),
      downloadBytes: model.download_bytes,
      memoryBytes,
      fits,
      ...(!fits && needs !== undefined ? { needsMemoryBytes: needs } : {}),
      ...(tooLarge ? { tooLarge: true } : {}),
      ...(model.recommended === true ? { recommended: true } : {}),
      ...(role ? { role } : {}),
    });
  }
  return {
    ...(byteCount(host?.ram_total_bytes)
      ? { totalMemoryBytes: host.ram_total_bytes }
      : {}),
    ...(byteCount(host?.ram_available_bytes)
      ? { availableMemoryBytes: host.ram_available_bytes }
      : {}),
    models,
  };
}

export interface StackPlanResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const QUANT_RETRYABLE_REFUSALS = new Set([
  "MEMORY_INSUFFICIENT",
  "DISK_INSUFFICIENT",
]);

function parseStackPlanErrorCode(stdout: string): string | undefined {
  try {
    const refusal = record(JSON.parse(stdout));
    const named = text(refusal?.code, 60);
    return named && /^[A-Z0-9_]+$/.test(named) ? named : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Plans one chosen `<id>:<quant>` library model.
 *
 * Calls `runPlan(["--llm", id])` first (without `--quant`) because upstream
 * `localmodels stack plan` rejects `--quant` on Strata/PolyStrata recipes,
 * while single-variant llama.cpp entries and default variants already match
 * without marking the plan as a debug override. Retries with
 * `["--llm", id, "--quant", quant]` only when the first call planned another
 * quant of the same model id or refused with `MEMORY_INSUFFICIENT` /
 * `DISK_INSUFFICIENT` (where a smaller or cached variant may fit). If that
 * refusal retry fails with `STACK_PLAN_FAILED` or no structured error code,
 * preserves the first call's refusal so real hardware/disk errors are never
 * masked.
 */
export async function planChosenLibraryModel(
  chosen: { readonly id: string; readonly quant: string },
  runPlan: (modelArgs: string[]) => Promise<StackPlanResult>,
  readPlanText: () => Promise<string | undefined>,
  clearPlanFile?: () => Promise<void>,
): Promise<
  | { readonly ok: true; readonly raw: string }
  | { readonly ok: false; readonly substituted: true }
  | {
      readonly ok: false;
      readonly substituted: false;
      readonly result: StackPlanResult;
    }
> {
  const inspect = (
    raw: string | undefined,
  ): "match" | "quant_mismatch" | "id_mismatch" => {
    if (!raw) throw new Error("The upstream planner did not save a plan.");
    const plan = record(JSON.parse(raw));
    const model = record(record(plan?.llm)?.model);
    if (model?.id !== chosen.id) return "id_mismatch";
    return !chosen.quant || model?.quant === chosen.quant
      ? "match"
      : "quant_mismatch";
  };

  const tryPinned = async (fallback?: StackPlanResult) => {
    if (!chosen.quant) {
      return fallback
        ? ({ ok: false, substituted: false, result: fallback } as const)
        : ({ ok: false, substituted: true } as const);
    }
    await clearPlanFile?.();
    const pinned = await runPlan(["--llm", chosen.id, "--quant", chosen.quant]);
    if (pinned.code !== 0) {
      if (fallback) {
        const pinnedCode = parseStackPlanErrorCode(pinned.stdout);
        if (!pinnedCode || pinnedCode === "STACK_PLAN_FAILED")
          return { ok: false, substituted: false, result: fallback } as const;
      }
      return { ok: false, substituted: false, result: pinned } as const;
    }
    const pinnedRaw = await readPlanText();
    const pinnedState = inspect(pinnedRaw);
    if (pinnedState === "match") return { ok: true, raw: pinnedRaw! } as const;
    return { ok: false, substituted: true } as const;
  };

  const first = await runPlan(["--llm", chosen.id]);
  if (first.code === 0) {
    const raw = await readPlanText();
    const state = inspect(raw);
    if (state === "match") return { ok: true, raw: raw! };
    if (state === "quant_mismatch") return tryPinned();
    return { ok: false, substituted: true };
  }
  const firstCode = parseStackPlanErrorCode(first.stdout);
  if (firstCode && QUANT_RETRYABLE_REFUSALS.has(firstCode))
    return tryPinned(first);
  return { ok: false, substituted: false, result: first };
}

/** Whether one model fits now, priced by an offline install plan. */
export interface SetupModelCheck {
  library: string;
  fits: boolean;
  /** The kit's refusal code when it does not fit, e.g. MEMORY_INSUFFICIENT. */
  code?: string;
  memoryBytes?: number;
  ramAvailableBytes?: number;
  downloadBytes?: number;
  diskBytes?: number;
  diskFreeBytes?: number;
}

/**
 * Plans the install for one picked model, offline and without writing the
 * installation's plan: the same `stack plan` the install runs, into a private
 * temporary file that is removed afterwards. A model the kit would swap for
 * another, or a plan short of disk, does not fit.
 */
export async function checkSetupModel(
  home: string,
  library: string,
  options: ModelsOptions = {},
): Promise<SetupModelCheck> {
  const chosen = splitLibraryModel(library);
  const tool = options.localmodels ?? runLocalmodels;
  const directory = await mkdtemp(path.join(tmpdir(), "linger-model-check-"));
  const out = path.join(directory, "plan.json");
  try {
    const planned = await planChosenLibraryModel(
      chosen,
      async (modelArgs) => {
        const result = await tool(
          home,
          [
            "stack",
            "plan",
            ...modelArgs,
            "--decision",
            "none",
            "--defer-services",
            ...((options.shareGpu ?? DEFAULT_GPU_SHARING)
              ? ["--share-gpu"]
              : []),
            "--offline",
            "--base-dir",
            options.baseDir ?? localmodelsBaseDirectory(home),
            "--out",
            out,
            "--json",
          ],
          {
            signal: options.signal,
            ...(options.env ? { env: options.env } : {}),
            timeoutMs: 60000,
            bundledPi: null,
          },
        );
        options.signal?.throwIfAborted();
        return result;
      },
      () => readFile(out, "utf8").catch(() => undefined),
      () => rm(out, { force: true }),
    );
    if (!planned.ok) {
      if (planned.substituted)
        return { library, fits: false, code: "MODEL_SUBSTITUTED" };
      const code =
        parseStackPlanErrorCode(planned.result.stdout) ?? "PLAN_FAILED";
      return { library, fits: false, code };
    }
    const plan = record(JSON.parse(planned.raw));
    const budget = record(plan?.budget);
    const numbers = {
      ...(byteCount(budget?.ram_needed_bytes)
        ? { memoryBytes: budget.ram_needed_bytes }
        : {}),
      ...(byteCount(budget?.ram_available_bytes)
        ? { ramAvailableBytes: budget.ram_available_bytes }
        : {}),
      ...(byteCount(budget?.download_bytes)
        ? { downloadBytes: budget.download_bytes }
        : {}),
      ...(byteCount(budget?.disk_needed_bytes)
        ? { diskBytes: budget.disk_needed_bytes }
        : {}),
      ...(byteCount(budget?.disk_free_bytes)
        ? { diskFreeBytes: budget.disk_free_bytes }
        : {}),
    };
    const diskShort =
      numbers.diskBytes !== undefined &&
      numbers.diskFreeBytes !== undefined &&
      numbers.diskBytes > numbers.diskFreeBytes;
    return {
      library,
      fits: !diskShort,
      ...(diskShort ? { code: "DISK_INSUFFICIENT" } : {}),
      ...numbers,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
