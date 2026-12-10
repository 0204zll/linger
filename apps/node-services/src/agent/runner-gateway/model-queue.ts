import {
  managedPiModelSource,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import {
  admissionLimit,
  INTERACTIVE_PRIORITY,
  isBackgroundModelCall,
  RunPriority,
  type ModelLease,
  type ModelLeaseResult,
} from "../../model-tasks.js";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  AdaptiveLimit,
  BATCH_MIN_OUTPUT_TOKENS,
  Occupancy,
  type ConcurrencyRange,
  type ModelSignal,
} from "./adaptive-limit.js";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";
import {
  findRuntimeModel,
  type LocalComputerModel,
  type LocalRuntimeModelCatalog,
  type LocalRuntimeType,
} from "./local-computer-management.js";

/** One Runtime on one Computer, which model work queues for. */
export interface ModelEndpoint {
  readonly computerId: string;
  readonly runtimeType: LocalRuntimeType;
  /** Optional target model ID when a Runtime (e.g. Pi) serves both local and BYOK models. */
  readonly model?: string;
}

/** Whether two endpoints map to the same model-queue lane. */
export function sameModelEndpoint(a: ModelEndpoint, b: ModelEndpoint): boolean {
  return endpointKey(a) === endpointKey(b);
}

/**
 * Resolves a caller-supplied model selector (including `"pi-default"` and
 * legacy local/BYOK Pi aliases) against the Computer's Runtime catalog so
 * operations, model invocations, and session compactions share one lane.
 */
export function resolveQueueEndpoint(
  computerId: string,
  runtimeType: LocalRuntimeType,
  requestedModel: string | undefined,
  catalog: LocalRuntimeModelCatalog,
): ModelEndpoint {
  const resolvedModel = requestedModel
    ? (findRuntimeModel(catalog, runtimeType, requestedModel)?.id ??
      requestedModel)
    : undefined;
  return {
    computerId,
    runtimeType,
    ...(resolvedModel ? { model: resolvedModel } : {}),
  };
}

export interface ModelWork {
  /** Lowest first; see model-tasks. A raised Run priority re-ranks the wait. */
  readonly priority: number | RunPriority;
  /** A call kind, a Run kind or compaction. */
  readonly kind: string;
  /** Names the work in the log. */
  readonly key: string;
  /** Comparable background workload key for BYOK batch throughput probing. */
  readonly batchKey?: string;
  /** A chain's steps share this signal, which aborts when the chain ends. */
  readonly chain?: AbortSignal;
}

/** How long interactive work waits for a place before the log says who
 * holds the places and why none of them yields. */
export const INTERACTIVE_STALL_MS = 30_000;

/** How long a place stays kept for the next step of the background chain whose
 * step just completed where its priority has one place. A chain asks for its
 * next step right after reading the last answer, so this only bounds a chain
 * that turns to other work first; a step already waiting keeps the place. */
export const CHAIN_NEXT_STEP_MS = 1_000;

/** Cache protection between interactive turns on constrained local models. */
export const CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS = 20_000;
export const CONSTRAINED_LOCAL_VRAM_MAX_BYTES = 16 * 1024 ** 3;

/** A Runtime whose every model is on the signed-in account. */
const SUBSCRIPTION_CONCURRENCY: ConcurrencyRange = { initial: 10, max: 10 };
/** A Runtime that reaches its models through an API link, or whose models
 * are unknown. */
const API_CONCURRENCY: ConcurrencyRange = { initial: 1, max: 8 };
/** An unfixed BYOK endpoint starts at 1 and probes up to 8 via batch TPS. */
const BYOK_AUTO_CONCURRENCY: ConcurrencyRange = {
  initial: 1,
  max: 8,
  strategy: "batch_tps",
};
const GATE_BACKOFF_INITIAL_MS = 5_000;
const GATE_BACKOFF_MAX_MS = 60_000;
/** Outcomes that prove a half-open recovery probe reached and completed on the endpoint. */
const HALF_OPEN_SUCCESS_OUTCOMES: ReadonlySet<string> = new Set([
  "completed",
  "output_limited",
  "operation.completed",
  "compacted",
  "nothing_to_compact",
]);
/** Maximum age of already-active matching background leases that may join a
 * freshly formed comparable batch cohort (e.g., Promise.all fan-out). */
const COHORT_JOIN_WINDOW_MS = 250;

/** Whether a Pi Runtime model ID belongs to the BYOK model source. */
export function isByokModelId(id: string | undefined): boolean {
  if (!id) return false;
  return (
    id === "localmodels-byok" ||
    id === "localmodels/localmodels-byok" ||
    id.startsWith("localmodels-byok/")
  );
}

function isValidConcurrency(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1;
}

function isByokManagedRange(range: ConcurrencyRange): boolean {
  return Boolean(range.fixed) || range.strategy === "batch_tps";
}

function pinnedLocalConcurrency(limit: number): ConcurrencyRange {
  return { initial: limit, max: limit, pinned: true };
}

/**
 * Units an endpoint runs at once, from where it starts to how far probing may
 * take it. The signed-in account serves many requests and starts high.
 * BYOK endpoints follow three buckets: pinned manual or trusted private
 * `/props` concurrency (`fixed: true`), or unfixed auto probing (`1..8` via
 * comparable batch TPS). Verified local library concurrency stays pinned at
 * the reported slot count.
 */
export function endpointConcurrency(
  models:
    | readonly (Pick<
        LocalComputerModel,
        "link" | "concurrency" | "concurrencyFixed"
      > & {
        readonly id?: string;
        readonly isDefault?: boolean;
      })[]
    | undefined,
  localModels?: LocalModelsSnapshot,
  targetModel?: string,
): ConcurrencyRange {
  if (models?.length && models.every(({ link }) => link === "subscription")) {
    return SUBSCRIPTION_CONCURRENCY;
  }
  const defaultModel = models?.length
    ? (models.find((model) => model.isDefault) ??
      (models.every((model) => isByokModelId(model.id))
        ? models[0]
        : undefined))
    : undefined;
  const targetIsLocal =
    targetModel !== undefined && managedPiModelSource(targetModel) === "local";
  const targetIsByok = isByokModelId(targetModel);
  if (
    targetIsByok ||
    (!targetIsLocal && defaultModel && isByokModelId(defaultModel.id))
  ) {
    const byokModel = targetIsByok
      ? (models?.find((model) => model.id === targetModel) ??
        (defaultModel && isByokModelId(defaultModel.id)
          ? defaultModel
          : undefined) ??
        models?.find((model) => isByokModelId(model.id)))
      : defaultModel;
    if (isValidConcurrency(byokModel?.concurrency)) {
      return {
        initial: byokModel.concurrency,
        max: byokModel.concurrency,
        fixed: true,
      };
    }
    return BYOK_AUTO_CONCURRENCY;
  }
  const localCatalog = models?.filter(
    (model) =>
      model.link !== "subscription" &&
      !isByokModelId(model.id) &&
      (!model.concurrencyFixed || managedPiModelSource(model.id) === "local"),
  );
  if (targetIsLocal) {
    const matchedLocal = localCatalog?.find((model) =>
      sameLocalPiModel(model.id, targetModel),
    );
    if (isValidConcurrency(matchedLocal?.concurrency)) {
      return pinnedLocalConcurrency(matchedLocal.concurrency);
    }
    const libraryRows = localModels?.available ? localModels.models : undefined;
    const matchedRow = libraryRows?.find(
      (row) =>
        row.state === "loaded" && sameLocalPiModel(row.pi_model, targetModel),
    );
    if (isValidConcurrency(matchedRow?.concurrency)) {
      return pinnedLocalConcurrency(matchedRow.concurrency);
    }
    // A specific local model without measured concurrency must not inherit
    // another loaded local model's slot pin; only the legacy generic local
    // sentinel falls through to the catalog/snapshot summary below.
    if (
      normalizeLocalPiModel(targetModel) !== "localmodels/localmodels-agent"
    ) {
      return API_CONCURRENCY;
    }
  }
  const explicitConcurrencies =
    localCatalog
      ?.map((model) => model.concurrency)
      .filter(isValidConcurrency) ?? [];
  if (explicitConcurrencies.length > 0) {
    return pinnedLocalConcurrency(Math.min(...explicitConcurrencies));
  }
  const libraryRows = localModels?.available ? localModels.models : undefined;
  if (libraryRows?.length) {
    const modelIds = new Set(
      localCatalog?.map((model) => normalizeLocalPiModel(model.id)),
    );
    const loadedConcurrencies = libraryRows
      .filter(
        (row) =>
          row.state === "loaded" &&
          (!models?.length ||
            (row.pi_model &&
              modelIds.has(normalizeLocalPiModel(row.pi_model)))),
      )
      .map((row) => row.concurrency)
      .filter(isValidConcurrency);
    if (loadedConcurrencies.length > 0) {
      return pinnedLocalConcurrency(Math.min(...loadedConcurrencies));
    }
  }
  return API_CONCURRENCY;
}

/** Quiet time for a Pi endpoint serving models from the local library. */
export function endpointForegroundQuietWindowMs(
  models:
    | readonly (Pick<LocalComputerModel, "link" | "isDefault"> & {
        readonly id?: string;
      })[]
    | undefined,
  localModels?: LocalModelsSnapshot,
  targetModel?: string,
): number {
  const model = targetModel
    ? models?.find(
        (entry) =>
          entry.id === targetModel || sameLocalPiModel(entry.id, targetModel),
      )
    : (models?.find(({ isDefault }) => isDefault) ?? models?.[0]);
  const modelId = model?.id ?? targetModel;
  if (
    !localModels?.available ||
    model?.link === "subscription" ||
    isByokModelId(modelId)
  ) {
    return 0;
  }

  const selected = localModels.models.find((row) =>
    sameLocalPiModel(row.pi_model, modelId),
  );
  if (
    !selected &&
    managedPiModelSource(modelId) !== "local" &&
    !modelId?.startsWith("localmodels-library/")
  ) {
    return 0;
  }

  const rows = selected?.state === "loaded" ? [selected] : localModels.models;
  return rows.some((row) => {
    if (row.state !== "loaded") return false;
    const pool = localModels.pools.find(({ id, kind }) =>
      row.pool ? id === row.pool : kind === "gpu",
    );
    const totalBytes =
      pool?.total_bytes ||
      localModels.host?.gpus.find(
        ({ index }) => !row.pool || row.pool === `gpu:${index}`,
      )?.total_bytes ||
      0;
    return totalBytes > 0 && totalBytes <= CONSTRAINED_LOCAL_VRAM_MAX_BYTES;
  })
    ? CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS
    : 0;
}

interface Waiter {
  readonly kind: string;
  readonly batchKey?: string;
  readonly priority: () => number;
  readonly seq: number;
  readonly signal?: AbortSignal;
  readonly chain?: AbortSignal;
  readonly resumeLeaseId?: symbol;
  readonly onQueuePosition?: (queueAhead: number) => void;
  lastQueueAhead: number;
  readonly admit: (leaseId: symbol) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
}

interface ProbeWave {
  readonly target: number;
  /** True once the wave reached `target` concurrent units; further
   * admissions stay at steady-state admissionLimit until the wave finishes. */
  filled: boolean;
  /** Active leases belonging to this probe wave. */
  readonly leases: Set<symbol>;
}

interface BatchCohort {
  readonly mode: "baseline" | "trial";
  readonly batchKey: string;
  readonly concurrency: number;
  readonly targetSize: number;
  readonly readyAt: number;
  admitted: number;
  sampled: number;
  completed: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  lastEndedAt: number;
  readonly leases: Set<symbol>;
}

interface EndpointCooldownGate {
  cooldownUntil: number;
  backoffMs: number;
  halfOpenPending: boolean;
  halfOpenLeaseId?: symbol;
  timer?: ReturnType<typeof setTimeout>;
}

interface EndpointState {
  readonly key: string;
  readonly endpoint: ModelEndpoint;
  active: number;
  /** Operations temporarily suspended while waiting on background tools. */
  suspended: number;
  /** Active units that are not yieldable background calls. */
  activeNonBackground: number;
  readonly activeLeases: Set<symbol>;
  /** Active yieldable background leases carrying a batchKey, with admit time. */
  readonly activeBatchLeases: Map<
    symbol,
    { readonly batchKey: string; readonly startedAt: number }
  >;
  probeWave?: ProbeWave;
  batchCohort?: BatchCohort;
  /** A timed request lies within its unit's place, so the history never
   * needs to outlive an idle endpoint. */
  readonly occupancy: Occupancy;
  readonly waiting: Waiter[];
  /** The background chain whose step last completed here and may send its next one. */
  kept?: KeptPlace;
}

interface KeptPlace {
  readonly chain: AbortSignal;
  readonly priority: number;
  /** CHAIN_NEXT_STEP_MS passed; the place is now kept only while the
   * chain's next step is waiting. */
  timedOut: boolean;
  readonly release: () => void;
}

/**
 * Admits model work per endpoint. A Run Operation, a model attempt and a
 * compaction each occupy one place. Smaller priority numbers start first,
 * in arrival order within a priority. When the confirmed limit exceeds one,
 * interactive work may fill the last place. When it cannot start, it asks
 * lower-priority work holding places to yield. Where a background chain's
 * priority has one place, a chain whose step completed sends its next step
 * before other work of its priority or below, so consecutive steps keep prompt
 * cache locality; work above it, such as a chat, still starts first.
 * The confirmed limit grows only through silent background probes while no
 * higher work is active or waiting, and backs off when requests slow down or
 * fail. Admission only; it never picks, orders or retries a Run.
 */
export class ModelQueue {
  readonly #endpoints = new Map<string, EndpointState>();
  /** Outlives idle endpoints, so what was learned is kept. */
  readonly #limits = new Map<string, AdaptiveLimit>();
  /** Endpoint descriptor for each cached limit key so runtime-wide refreshes re-evaluate every lane. */
  readonly #limitEndpoints = new Map<string, ModelEndpoint>();
  /** Shared BYOK overload cooldown gate per endpoint. */
  readonly #gates = new Map<string, EndpointCooldownGate>();
  /** A quiet window survives pruning an idle endpoint with no waiters. */
  readonly #foregroundQuietUntil = new Map<string, number>();
  readonly #foregroundQuietTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  #seq = 0;

  constructor(
    private readonly concurrency: (endpoint: ModelEndpoint) => ConcurrencyRange,
    private readonly now: () => number = Date.now,
    private readonly onInteractiveWait?: (
      endpoint: ModelEndpoint,
      priority: number,
      count: number,
    ) => void,
    /** The Runs holding places on endpoint and why each cannot yield. */
    private readonly describeHolders?: (
      endpoint: ModelEndpoint,
    ) => readonly Record<string, unknown>[],
    /** Whether background calls on endpoint can be stopped for interactive work. */
    private readonly canYieldBackground: (
      endpoint: ModelEndpoint,
    ) => boolean = () => true,
    private readonly foregroundQuietWindowMs: (
      endpoint: ModelEndpoint,
    ) => number = () => 0,
  ) {}

  /** A model request on endpoint finished, whoever holds its place. Pass
   * `deferDrain: true` when the finishing call is about to release its lease
   * immediately afterward so a newly eligible probe wave starts after that
   * lease leaves `activeLeases`. */
  observe(
    endpoint: ModelEndpoint,
    signal: ModelSignal,
    options?: { readonly deferDrain?: boolean },
  ): void {
    const key = endpointKey(endpoint);
    const limit = this.#limit(key, endpoint);
    const state = this.#endpoints.get(key);
    const active = state?.active ?? 0;
    const saturated = (state?.waiting.length ?? 0) > 0;
    const now = this.now();
    const ended = now - (signal.type === "latency" ? signal.endedMsAgo : 0);
    const started = ended - (signal.type === "latency" ? signal.latencyMs : 0);
    const concurrency = state?.occupancy.over(
      started,
      ended,
      limit.probing,
    ) ?? {
      mean: 0,
      peak: 0,
    };
    const { change, probeFailure, latency } = limit.observe(signal, {
      concurrency,
      saturated,
      now,
    });
    if (state && limit.probing === undefined) state.probeWave = undefined;
    let gateCleared = false;
    if (isByokManagedRange(limit.range)) {
      if (signal.type === "overload") {
        if (state?.batchCohort) state.batchCohort = undefined;
        this.#recordGateOverload(key, state, endpoint, signal, now);
      } else {
        const gate = this.#gates.get(key);
        if (gate && now >= gate.cooldownUntil) {
          gateCleared = this.#clearGate(key, endpoint);
        }
      }
    }
    if (state?.batchCohort && limit.range.strategy === "batch_tps") {
      if (signal.type === "latency") {
        if (
          signal.source === "call" &&
          signal.batchKey === state.batchCohort.batchKey
        ) {
          const outputTokens = signal.outputTokens ?? 0;
          if (outputTokens < BATCH_MIN_OUTPUT_TOKENS) {
            this.#abortBatchCohort(state, limit);
          } else {
            state.batchCohort.sampled += 1;
            state.batchCohort.totalInputTokens += signal.inputTokens ?? 0;
            state.batchCohort.totalOutputTokens += outputTokens;
            state.batchCohort.lastEndedAt = Math.max(
              state.batchCohort.lastEndedAt,
              ended,
            );
          }
        } else if (signal.source !== "call") {
          this.#abortBatchCohort(state, limit);
        }
      }
    }
    if (latency)
      logAgentEvent("debug", "model_queue.latency_sampled", {
        computer_id: endpoint.computerId,
        runtime_type: endpoint.runtimeType,
        source: latency.source,
        ms_per_thousand: Math.round(latency.perThousand),
        ...(latency.baseline === undefined
          ? {}
          : { baseline_ms_per_thousand: Math.round(latency.baseline) }),
        ...(latency.window === undefined
          ? {}
          : { window_ms_per_thousand: Math.round(latency.window) }),
        concurrency: Math.round(concurrency.mean * 10) / 10,
        peak_concurrency: concurrency.peak,
        active,
        waiting: state?.waiting.length ?? 0,
        limit: limit.value,
        ...(limit.probing === undefined ? {} : { probing: limit.probing }),
        ...(limit.ceiling === undefined ? {} : { ceiling: limit.ceiling }),
      });
    if (probeFailure)
      logAgentEvent("info", "model_queue.probe_stopped", {
        computer_id: endpoint.computerId,
        runtime_type: endpoint.runtimeType,
        limit: limit.value,
        probing: probeFailure.probing,
        outcome: "failed",
        reason: probeFailure.reason,
        ...(limit.ceiling === undefined ? {} : { ceiling: limit.ceiling }),
        ...(probeFailure.ratio === undefined
          ? {}
          : { ratio: Math.round(probeFailure.ratio * 100) / 100 }),
      });
    if (change) {
      logAgentEvent("info", "model_queue.limit_changed", {
        computer_id: endpoint.computerId,
        runtime_type: endpoint.runtimeType,
        from: change.from,
        to: change.to,
        reason: change.reason,
        ...(limit.ceiling === undefined ? {} : { ceiling: limit.ceiling }),
        ...(change.ratio === undefined
          ? {}
          : { ratio: Math.round(change.ratio * 100) / 100 }),
      });
      if (state && !options?.deferDrain) this.#drain(state);
      return;
    }
    if (
      state &&
      !options?.deferDrain &&
      (gateCleared || (!limit.probing && limit.canStartProbe(now)))
    )
      this.#drain(state);
  }

  /** Waits for the work's turn; aborting stops waiting. */
  async acquire(
    endpoint: ModelEndpoint,
    work: ModelWork,
    signal: AbortSignal,
    onQueueWait?: (queueAhead: number) => void,
  ): Promise<ModelLease> {
    signal.throwIfAborted();
    const queuedAt = Date.now();
    const seq = this.#seq++;
    const state = this.#state(endpoint);
    const { priority } = work;
    // A raise keeps the arrival order within the new priority.
    const unsubscribe =
      priority instanceof RunPriority
        ? priority.onRaise(() => this.#drain(state))
        : undefined;
    const value = () => priorityOf(work);
    let stall: ReturnType<typeof setTimeout> | undefined;
    const watchStall = () => {
      stall = setTimeout(() => {
        if (value() > INTERACTIVE_PRIORITY) return watchStall();
        logAgentEvent("warn", "model_queue.interactive_waiting", {
          kind: work.kind,
          key: work.key.slice(0, 200),
          priority: value(),
          computer_id: endpoint.computerId,
          runtime_type: endpoint.runtimeType,
          waited_ms: Date.now() - queuedAt,
          active: state.active,
          waiting: state.waiting.length,
          limit: this.#limits.get(state.key)?.value,
          holders: this.describeHolders?.(endpoint) ?? [],
        });
      }, INTERACTIVE_STALL_MS);
      stall.unref?.();
    };
    if (priority instanceof RunPriority || priority <= INTERACTIVE_PRIORITY)
      watchStall();
    let leaseId: symbol;
    try {
      leaseId = await new Promise<symbol>((resolve, reject) => {
        const onAbort = () => {
          if (this.#removeWaiter(state, waiter)) {
            this.#notifyQueuePositions(state);
          }
          if (state.kept?.timedOut) this.#drain(state);
          else this.#prune(state);
          reject(signal.reason);
        };
        const waiter: Waiter = {
          kind: work.kind,
          ...(work.batchKey ? { batchKey: work.batchKey } : {}),
          priority: value,
          seq,
          signal,
          ...(work.chain ? { chain: work.chain } : {}),
          ...(onQueueWait ? { onQueuePosition: onQueueWait } : {}),
          lastQueueAhead: -1,
          admit: (id) => {
            if (waiter.lastQueueAhead > 0) {
              waiter.lastQueueAhead = 0;
              waiter.onQueuePosition?.(0);
            }
            resolve(id);
          },
          reject,
          onAbort,
        };
        state.waiting.push(waiter);
        signal.addEventListener("abort", onAbort, { once: true });
        this.#drain(state);
      });
    } finally {
      clearTimeout(stall);
      unsubscribe?.();
    }
    return this.#lease(state, work, queuedAt, seq, leaseId);
  }

  /** Waiting work first in line and blocked asks lower work holding places to
   * yield: interactive work clears a place, and non-background work trims
   * background calls left above its steady-state cap after a probe aborts. */
  recheckInteractiveWait(endpoint: ModelEndpoint): void {
    const state = this.#endpoints.get(endpointKey(endpoint));
    if (!state) return;
    const quietUntil = this.#foregroundQuietUntil.get(state.key);
    const quiet = quietUntil !== undefined && quietUntil > this.now();
    const next = state.waiting.find((waiter) =>
      isWaiterEligible(waiter, quiet),
    );
    const priority = next?.priority();
    if (!next || priority === undefined) return;
    const confirmed = this.#limit(state.key, endpoint).value;
    const cap = admissionLimit(confirmed, priority);
    if (priority <= INTERACTIVE_PRIORITY) {
      if (state.active >= cap) {
        this.onInteractiveWait?.(endpoint, priority, state.active - cap + 1);
      }
      return;
    }
    if (
      !isBackgroundModelCall(next.kind) &&
      state.activeNonBackground === 0 &&
      state.active > cap
    ) {
      this.onInteractiveWait?.(endpoint, priority, state.active - cap);
    }
  }

  /** Re-evaluates the endpoint limit after models or local-model probe state change and wakes waiters. */
  refreshEndpoint(endpoint: ModelEndpoint): void {
    const keys = new Map<string, ModelEndpoint>();
    if (endpoint.model !== undefined) {
      keys.set(endpointKey(endpoint), endpoint);
    } else {
      const base = endpointKey(endpoint);
      const prefix = `${base}\n`;
      const matches = (key: string): boolean =>
        key === base || key.startsWith(prefix);
      for (const [key, state] of this.#endpoints) {
        if (matches(key)) keys.set(key, state.endpoint);
      }
      for (const [key, cachedEndpoint] of this.#limitEndpoints) {
        if (matches(key) && !keys.has(key)) keys.set(key, cachedEndpoint);
      }
      for (const key of this.#foregroundQuietUntil.keys()) {
        if (matches(key) && !keys.has(key)) keys.set(key, endpoint);
      }
      if (keys.size === 0) keys.set(base, endpoint);
    }
    for (const [key, target] of keys) {
      const quietUntil = this.#foregroundQuietUntil.get(key);
      if (
        quietUntil !== undefined &&
        (quietUntil <= this.now() || this.foregroundQuietWindowMs(target) <= 0)
      ) {
        this.#clearForegroundQuietWindow(key);
      }
      const state = this.#endpoints.get(key);
      if (state) {
        this.#drain(state);
        continue;
      }
      if (this.#limits.has(key)) {
        this.#limit(key, target);
      }
    }
  }

  /** The Computer is gone; work waiting for it fails with error. */
  rejectWaiters(computerId: string, error: unknown): void {
    for (const state of [...this.#endpoints.values()]) {
      if (state.endpoint.computerId !== computerId) continue;
      for (const waiter of state.waiting.splice(0)) {
        waiter.signal?.removeEventListener("abort", waiter.onAbort);
        waiter.reject(error);
      }
      state.kept?.release();
      this.#clearGate(state.key);
      this.#prune(state);
    }
    for (const key of [...this.#gates.keys()]) {
      if (key.startsWith(`${computerId}\n`)) {
        this.#clearGate(key);
      }
    }
    for (const key of this.#foregroundQuietUntil.keys()) {
      if (key.startsWith(`${computerId}\n`)) {
        this.#clearForegroundQuietWindow(key);
      }
    }
  }

  #state(endpoint: ModelEndpoint): EndpointState {
    const key = endpointKey(endpoint);
    let state = this.#endpoints.get(key);
    if (!state) {
      state = {
        key,
        endpoint,
        active: 0,
        suspended: 0,
        activeNonBackground: 0,
        activeLeases: new Set(),
        activeBatchLeases: new Map(),
        occupancy: new Occupancy(this.now()),
        waiting: [],
      };
      this.#endpoints.set(key, state);
    }
    return state;
  }

  /** The endpoint's limit; it starts over when its models change link. */
  #limit(key: string, endpoint: ModelEndpoint): AdaptiveLimit {
    this.#limitEndpoints.set(key, endpoint);
    const range = this.concurrency(endpoint);
    let limit = this.#limits.get(key);
    if (
      !limit ||
      limit.range.initial !== range.initial ||
      limit.range.max !== range.max ||
      Boolean(limit.range.fixed) !== Boolean(range.fixed) ||
      Boolean(limit.range.pinned) !== Boolean(range.pinned) ||
      (limit.range.strategy ?? "latency") !== (range.strategy ?? "latency")
    ) {
      limit = new AdaptiveLimit(range);
      this.#limits.set(key, limit);
      this.#clearGate(key);
    }
    return limit;
  }

  /** Admission already counted the unit as active. */
  #lease(
    state: EndpointState,
    work: ModelWork,
    queuedAt: number,
    seq: number,
    leaseId: symbol,
  ): ModelLease {
    const startedAt = Date.now();
    const nonBackground = !isBackgroundModelCall(work.kind);
    let result: ModelLeaseResult | undefined;
    let borrowers = 0;
    let suspended = false;
    let pendingResume:
      | { promise: Promise<void>; cancel: () => void }
      | undefined;
    const finish = () => {
      if (!result || borrowers > 0) return;
      if (suspended) {
        state.suspended -= 1;
        this.#releaseHalfOpenLease(state, leaseId, result.outcome);
      } else {
        state.active -= 1;
        state.activeLeases.delete(leaseId);
        state.activeBatchLeases.delete(leaseId);
        if (nonBackground) state.activeNonBackground -= 1;
        this.#releaseHalfOpenLease(state, leaseId, result.outcome);
        this.#releaseBatchCohortLease(state, leaseId, result.outcome);
        this.#releaseProbeWaveLease(state, leaseId);
        const now = this.now();
        state.occupancy.record(now, state.active);
        if (nonBackground && priorityOf(work) <= INTERACTIVE_PRIORITY) {
          this.#extendForegroundQuietWindow(state, now);
        }
      }
      logAgentEvent("info", "model_queue.finished", {
        kind: work.kind,
        key: work.key.slice(0, 200),
        computer_id: state.endpoint.computerId,
        runtime_type: state.endpoint.runtimeType,
        outcome: result.outcome,
        queued_ms: startedAt - queuedAt,
        run_ms: Date.now() - startedAt,
        limit: this.#limits.get(state.key)?.value,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      });
      if (
        !suspended &&
        result.outcome === "completed" &&
        work.chain &&
        isBackgroundModelCall(work.kind)
      ) {
        this.#keepForChain(state, work.chain, priorityOf(work));
      }
      this.#drain(state);
    };
    return {
      get suspended() {
        return suspended;
      },
      borrow() {
        if (result) throw new Error("The model lease was released");
        borrowers++;
        let held = true;
        return {
          release() {
            if (!held) return;
            held = false;
            borrowers--;
            finish();
          },
        };
      },
      suspend: () => {
        if (result) return;
        if (suspended) {
          if (pendingResume) {
            pendingResume.cancel();
            this.#drain(state);
          }
          return;
        }
        suspended = true;
        state.active -= 1;
        state.activeLeases.delete(leaseId);
        state.activeBatchLeases.delete(leaseId);
        state.suspended += 1;
        if (nonBackground) state.activeNonBackground -= 1;
        const gate = this.#gates.get(state.key);
        if (gate?.halfOpenLeaseId === leaseId) {
          gate.halfOpenLeaseId = undefined;
        }
        if (state.batchCohort?.leases.has(leaseId)) {
          const limit = this.#limits.get(state.key);
          if (limit) this.#abortBatchCohort(state, limit);
          else state.batchCohort = undefined;
        }
        this.#releaseProbeWaveLease(state, leaseId);
        state.occupancy.record(this.now(), state.active);
        this.#drain(state);
      },
      resume: (signal) => {
        if (result || !suspended) return Promise.resolve();
        if (pendingResume) return pendingResume.promise;
        const waitSignal =
          work.chain && signal
            ? AbortSignal.any([work.chain, signal])
            : (signal ?? work.chain);
        if (waitSignal?.aborted) return Promise.reject(waitSignal.reason);

        let waiter!: Waiter & { cancel: () => void };
        const promise = new Promise<void>((resolve, reject) => {
          const unsubscribe =
            work.priority instanceof RunPriority
              ? work.priority.onRaise(() => this.#drain(state))
              : undefined;
          const clear = () => {
            unsubscribe?.();
            pendingResume = undefined;
          };
          waiter = {
            kind: work.kind,
            priority: () => priorityOf(work),
            seq,
            signal: waitSignal,
            chain: work.chain,
            resumeLeaseId: leaseId,
            lastQueueAhead: -1,
            admit: () => {
              suspended = false;
              state.suspended -= 1;
              clear();
              resolve();
            },
            reject: (error) => {
              clear();
              reject(error);
            },
            onAbort: () => {
              this.#removeWaiter(state, waiter);
              waiter.reject(waitSignal?.reason);
              this.#drain(state);
            },
            cancel: () => {
              this.#removeWaiter(state, waiter);
              clear();
              resolve();
            },
          };
          state.waiting.push(waiter);
          waitSignal?.addEventListener("abort", waiter.onAbort, { once: true });
        });
        pendingResume = { promise, cancel: waiter.cancel };
        try {
          this.#drain(state);
        } catch (error) {
          if (pendingResume?.promise === promise) {
            this.#removeWaiter(state, waiter);
            waiter.reject(error);
          }
        }
        return promise;
      },
      release: (outcome) => {
        if (result) return;
        result = outcome;
        if (pendingResume) {
          pendingResume.cancel();
          if (borrowers > 0) this.#drain(state);
        }
        finish();
      },
    };
  }

  /** Keeps the freed place for a background chain's next step, until that step
   * is admitted, the chain ends, probing or a cooldown gate takes over, or
   * CHAIN_NEXT_STEP_MS pass. */
  #keepForChain(
    state: EndpointState,
    chain: AbortSignal,
    priority: number,
  ): void {
    state.kept?.release();
    if (chain.aborted) return;
    const limit = this.#limit(state.key, state.endpoint);
    if (
      admissionLimit(limit.value, priority) !== 1 ||
      limit.probing !== undefined ||
      state.batchCohort !== undefined ||
      (isByokManagedRange(limit.range) && this.#gates.has(state.key))
    ) {
      return;
    }
    const endFromTimer = () => {
      release();
      if (this.#endpoints.get(state.key) === state) this.#drain(state);
    };
    // Defer drain after chain abort so sibling abort listeners on a shared
    // parent AbortSignal remove their waiters before admission runs.
    const endFromAbort = () => {
      release();
      queueMicrotask(() => {
        if (this.#endpoints.get(state.key) === state) this.#drain(state);
      });
    };
    // A step already waiting, behind work above the chain, keeps the place
    // however long that work runs.
    const timer = setTimeout(() => {
      kept.timedOut = true;
      if (
        !state.waiting.some(
          (waiter) => !isWaiterAborted(waiter) && waiter.chain === chain,
        )
      )
        endFromTimer();
    }, CHAIN_NEXT_STEP_MS);
    timer.unref?.();
    const release = () => {
      clearTimeout(timer);
      chain.removeEventListener("abort", endFromAbort);
      if (state.kept === kept) state.kept = undefined;
    };
    const kept: KeptPlace = { chain, priority, timedOut: false, release };
    chain.addEventListener("abort", endFromAbort, { once: true });
    state.kept = kept;
  }

  #extendForegroundQuietWindow(state: EndpointState, now: number): void {
    const quietMs = this.foregroundQuietWindowMs(state.endpoint);
    if (quietMs <= 0) return;
    const until = now + quietMs;
    if (until <= (this.#foregroundQuietUntil.get(state.key) ?? 0)) return;
    this.#clearForegroundQuietWindow(state.key);
    this.#foregroundQuietUntil.set(state.key, until);
  }

  #clearForegroundQuietWindow(key: string): void {
    clearTimeout(this.#foregroundQuietTimers.get(key));
    this.#foregroundQuietTimers.delete(key);
    this.#foregroundQuietUntil.delete(key);
  }

  #checkForegroundQuietWindow(state: EndpointState, now: number): boolean {
    const { key } = state;
    const until = this.#foregroundQuietUntil.get(key);
    if (until === undefined) return false;
    const remainingQuietMs = until - now;
    if (remainingQuietMs <= 0) {
      this.#clearForegroundQuietWindow(key);
      return false;
    }
    if (
      !this.#foregroundQuietTimers.has(key) &&
      state.waiting.some(
        (waiter) =>
          !isWaiterAborted(waiter) && isBackgroundModelCall(waiter.kind),
      )
    ) {
      const timer = setTimeout(() => {
        this.#foregroundQuietTimers.delete(key);
        if (until <= this.now()) this.#foregroundQuietUntil.delete(key);
        const current = this.#endpoints.get(key);
        if (current) this.#drain(current);
      }, remainingQuietMs);
      timer.unref?.();
      this.#foregroundQuietTimers.set(key, timer);
    }
    return true;
  }

  /** A chain can reserve the next place behind higher-priority work. */
  #next(state: EndpointState, foregroundQuiet: boolean): Waiter | undefined {
    const first = state.waiting.find((waiter) =>
      isWaiterEligible(waiter, foregroundQuiet),
    );
    const kept = state.kept;
    if (foregroundQuiet || !kept || !first || first.priority() < kept.priority)
      return first;
    return state.waiting.find(
      (waiter) => !isWaiterAborted(waiter) && waiter.chain === kept.chain,
    );
  }

  #abortProbe(state: EndpointState, limit: AdaptiveLimit): void {
    state.probeWave = undefined;
    const aborted = limit.abortProbe();
    if (aborted !== undefined)
      logAgentEvent("info", "model_queue.probe_stopped", {
        computer_id: state.endpoint.computerId,
        runtime_type: state.endpoint.runtimeType,
        limit: limit.value,
        probing: aborted,
        outcome: "aborted",
      });
  }

  #abortBatchCohort(state: EndpointState, limit: AdaptiveLimit): void {
    state.batchCohort = undefined;
    if (limit.probing !== undefined) {
      this.#abortProbe(state, limit);
    }
  }

  #releaseBatchCohortLease(
    state: EndpointState,
    leaseId: symbol,
    outcome: string,
  ): void {
    const cohort = state.batchCohort;
    if (!cohort?.leases.has(leaseId)) return;
    cohort.leases.delete(leaseId);
    cohort.completed += 1;
    const limit = this.#limits.get(state.key);
    if (
      (outcome !== "completed" && outcome !== "output_limited") ||
      cohort.sampled < cohort.completed
    ) {
      if (limit) this.#abortBatchCohort(state, limit);
      else state.batchCohort = undefined;
      return;
    }
    if (cohort.completed === cohort.targetSize && cohort.leases.size === 0) {
      state.batchCohort = undefined;
      if (!limit) return;
      const now = this.now();
      const wallMs = Math.max(1, cohort.lastEndedAt - cohort.readyAt);
      const decision = limit.observeBatch({
        batchKey: cohort.batchKey,
        concurrency: cohort.concurrency,
        sampleCount: cohort.completed,
        totalInputTokens: cohort.totalInputTokens,
        totalOutputTokens: cohort.totalOutputTokens,
        wallMs,
        now,
      });
      logAgentEvent("debug", "model_queue.batch_observed", {
        computer_id: state.endpoint.computerId,
        runtime_type: state.endpoint.runtimeType,
        mode: cohort.mode,
        batch_key: cohort.batchKey,
        concurrency: cohort.concurrency,
        sample_count: cohort.completed,
        wall_ms: wallMs,
        outcome: decision.outcome,
        ...(decision.batchTps === undefined
          ? {}
          : { batch_tps: Math.round(decision.batchTps * 10) / 10 }),
        ...(decision.baselineTps === undefined
          ? {}
          : { baseline_tps: Math.round(decision.baselineTps * 10) / 10 }),
        ...(decision.ratio === undefined
          ? {}
          : { ratio: Math.round(decision.ratio * 100) / 100 }),
        limit: limit.value,
      });
      if (decision.probeFailure) {
        logAgentEvent("info", "model_queue.probe_stopped", {
          computer_id: state.endpoint.computerId,
          runtime_type: state.endpoint.runtimeType,
          limit: limit.value,
          probing: decision.probeFailure.probing,
          outcome: "failed",
          reason: decision.probeFailure.reason,
          ...(limit.ceiling === undefined ? {} : { ceiling: limit.ceiling }),
          ...(decision.probeFailure.ratio === undefined
            ? {}
            : { ratio: Math.round(decision.probeFailure.ratio * 100) / 100 }),
        });
      }
      if (decision.change) {
        logAgentEvent("info", "model_queue.limit_changed", {
          computer_id: state.endpoint.computerId,
          runtime_type: state.endpoint.runtimeType,
          from: decision.change.from,
          to: decision.change.to,
          reason: decision.change.reason,
          ...(limit.ceiling === undefined ? {} : { ceiling: limit.ceiling }),
          ...(decision.change.ratio === undefined
            ? {}
            : { ratio: Math.round(decision.change.ratio * 100) / 100 }),
        });
      }
    }
  }

  #recordGateOverload(
    key: string,
    state: EndpointState | undefined,
    endpoint: ModelEndpoint,
    signal: Extract<ModelSignal, { readonly type: "overload" }>,
    now: number,
  ): void {
    state?.kept?.release();
    const reason = signal.reason ?? "transient";
    let gate = this.#gates.get(key);
    if (!gate) {
      gate = {
        cooldownUntil: 0,
        backoffMs: GATE_BACKOFF_INITIAL_MS,
        halfOpenPending: false,
      };
      this.#gates.set(key, gate);
    }
    let delayMs: number;
    if (now < gate.cooldownUntil) {
      delayMs = gate.backoffMs;
    } else {
      if (gate.halfOpenPending) {
        gate.backoffMs = Math.min(gate.backoffMs * 2, GATE_BACKOFF_MAX_MS);
      } else {
        gate.backoffMs = GATE_BACKOFF_INITIAL_MS;
      }
      delayMs = gate.backoffMs;
    }
    gate.cooldownUntil = Math.max(gate.cooldownUntil, now + delayMs);
    gate.halfOpenPending = true;
    gate.halfOpenLeaseId = undefined;
    logAgentEvent("info", "model_queue.cooldown_activated", {
      computer_id: endpoint.computerId,
      runtime_type: endpoint.runtimeType,
      reason,
      cooldown_ms: Math.max(0, gate.cooldownUntil - now),
    });
    if (state && state.waiting.some((waiter) => !isWaiterAborted(waiter))) {
      this.#armCooldownTimer(state, gate, now);
    } else if (state) {
      this.#prune(state);
    }
  }

  #armCooldownTimer(
    state: EndpointState,
    gate: EndpointCooldownGate,
    now: number,
  ): void {
    if (gate.timer) clearTimeout(gate.timer);
    const delayMs = Math.max(1, gate.cooldownUntil - now);
    const timer = setTimeout(() => {
      gate.timer = undefined;
      if (this.#endpoints.get(state.key) === state) {
        this.#drain(state);
      }
    }, delayMs);
    timer.unref?.();
    gate.timer = timer;
  }

  #releaseHalfOpenLease(
    state: EndpointState,
    leaseId: symbol,
    outcome: string,
  ): void {
    const gate = this.#gates.get(state.key);
    if (!gate || gate.halfOpenLeaseId !== leaseId) return;
    gate.halfOpenLeaseId = undefined;
    if (HALF_OPEN_SUCCESS_OUTCOMES.has(outcome)) {
      this.#clearGate(state.key, state.endpoint);
    }
  }

  #clearGate(key: string, endpoint?: ModelEndpoint): boolean {
    const gate = this.#gates.get(key);
    if (!gate) return false;
    if (gate.timer) {
      clearTimeout(gate.timer);
      gate.timer = undefined;
    }
    this.#gates.delete(key);
    if (endpoint) {
      logAgentEvent("info", "model_queue.cooldown_cleared", {
        computer_id: endpoint.computerId,
        runtime_type: endpoint.runtimeType,
      });
    }
    return true;
  }

  #releaseProbeWaveLease(state: EndpointState, leaseId: symbol): void {
    if (!state.probeWave) return;
    state.probeWave.leases.delete(leaseId);
    if (state.probeWave.filled && state.probeWave.leases.size === 0) {
      const limit = this.#limits.get(state.key);
      if (limit) this.#abortProbe(state, limit);
      else state.probeWave = undefined;
    }
  }

  #removeWaiter(state: EndpointState, waiter: Waiter): boolean {
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
    const index = state.waiting.indexOf(waiter);
    if (index < 0) return false;
    state.waiting.splice(index, 1);
    return true;
  }

  #admitWaiter(state: EndpointState, next: Waiter, now: number): symbol {
    const leaseId = next.resumeLeaseId ?? Symbol();
    state.active += 1;
    state.activeLeases.add(leaseId);
    if (isBackgroundModelCall(next.kind) && next.batchKey) {
      state.activeBatchLeases.set(leaseId, {
        batchKey: next.batchKey,
        startedAt: now,
      });
    } else if (!isBackgroundModelCall(next.kind)) {
      state.activeNonBackground += 1;
    }
    state.occupancy.record(now, state.active);
    this.#removeWaiter(state, next);
    if (next.chain && next.chain === state.kept?.chain) state.kept.release();
    next.admit(leaseId);
    return leaseId;
  }

  #drain(state: EndpointState): void {
    state.waiting.sort((a, b) => a.priority() - b.priority() || a.seq - b.seq);
    const kept = state.kept;
    if (
      kept?.timedOut &&
      !state.waiting.some(
        (waiter) => !isWaiterAborted(waiter) && waiter.chain === kept.chain,
      )
    ) {
      kept.release();
    }
    const limit = this.#limit(state.key, state.endpoint);
    const now = this.now();
    const foregroundQuiet = this.#checkForegroundQuietWindow(state, now);
    const gate = isByokManagedRange(limit.range)
      ? this.#gates.get(state.key)
      : undefined;
    if (gate) {
      state.kept?.release();
      if (now < gate.cooldownUntil) {
        if (state.batchCohort) this.#abortBatchCohort(state, limit);
        if (state.waiting.some((waiter) => !isWaiterAborted(waiter)))
          this.#armCooldownTimer(state, gate, now);
        this.#notifyQueuePositions(state);
        this.#prune(state);
        return;
      }
      if (gate.halfOpenPending) {
        if (gate.timer) {
          clearTimeout(gate.timer);
          gate.timer = undefined;
        }
        if (state.batchCohort) this.#abortBatchCohort(state, limit);
        if (gate.halfOpenLeaseId !== undefined) {
          this.#notifyQueuePositions(state);
          this.#prune(state);
          return;
        }
        const next = this.#next(state, foregroundQuiet);
        if (next) {
          const cap = admissionLimit(limit.value, next.priority());
          if (state.active < cap) {
            gate.halfOpenLeaseId = this.#admitWaiter(state, next, now);
          }
        }
        this.#notifyQueuePositions(state);
        this.recheckInteractiveWait(state.endpoint);
        this.#prune(state);
        return;
      }
    }
    const eligibleWaiting = state.waiting.filter(
      (waiter) => !isWaiterAborted(waiter),
    );
    // A resumed lease uses confirmed capacity and stays out of probe samples.
    const backgroundOnly =
      !foregroundQuiet &&
      state.activeNonBackground === 0 &&
      !eligibleWaiting.some(
        (waiter) =>
          waiter.resumeLeaseId !== undefined ||
          !isBackgroundModelCall(waiter.kind),
      ) &&
      this.canYieldBackground(state.endpoint);
    if (limit.range.strategy === "batch_tps") {
      if (!backgroundOnly && state.batchCohort) {
        this.#abortBatchCohort(state, limit);
      }
      if (state.batchCohort?.mode === "trial" && limit.probing === undefined) {
        state.batchCohort = undefined;
      }
      if (
        backgroundOnly &&
        !state.batchCohort &&
        limit.value < limit.range.max &&
        state.active + eligibleWaiting.length >= limit.value + 1
      ) {
        const targetSize = limit.value + 1;
        const firstKey = eligibleWaiting[0]?.batchKey;
        const neededWaiters = targetSize - state.active;
        let earliestActive = now;
        const activeMatch =
          state.activeBatchLeases.size === state.active &&
          [...state.activeBatchLeases.values()].every((entry) => {
            if (entry.startedAt < earliestActive) {
              earliestActive = entry.startedAt;
            }
            return (
              entry.batchKey === firstKey &&
              now - entry.startedAt <= COHORT_JOIN_WINDOW_MS
            );
          });
        if (
          firstKey &&
          neededWaiters > 0 &&
          activeMatch &&
          eligibleWaiting
            .slice(0, neededWaiters)
            .every(
              (waiter) =>
                isBackgroundModelCall(waiter.kind) &&
                waiter.batchKey === firstKey,
            )
        ) {
          const readyAt = state.active > 0 ? earliestActive : now;
          if (!limit.hasBatchBaseline(firstKey)) {
            state.batchCohort = {
              mode: "baseline",
              batchKey: firstKey,
              concurrency: limit.value,
              targetSize,
              readyAt,
              admitted: state.active,
              sampled: 0,
              completed: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0,
              lastEndedAt: readyAt,
              leases: new Set(state.activeLeases),
            };
          } else if (limit.canStartBatchProbe(now, firstKey)) {
            const probing = limit.startProbe();
            if (probing !== undefined) {
              state.batchCohort = {
                mode: "trial",
                batchKey: firstKey,
                concurrency: probing,
                targetSize: probing,
                readyAt,
                admitted: state.active,
                sampled: 0,
                completed: 0,
                totalInputTokens: 0,
                totalOutputTokens: 0,
                lastEndedAt: readyAt,
                leases: new Set(state.activeLeases),
              };
              logAgentEvent("info", "model_queue.probe_started", {
                computer_id: state.endpoint.computerId,
                runtime_type: state.endpoint.runtimeType,
                strategy: "batch_tps",
                batch_key: firstKey,
                limit: limit.value,
                probing,
              });
            }
          }
        }
      }
      if (state.batchCohort) {
        state.kept?.release();
      } else if (
        state.kept &&
        (admissionLimit(limit.value, state.kept.priority) !== 1 ||
          limit.probing !== undefined)
      ) {
        state.kept.release();
      }
      while (state.waiting.length > 0) {
        if (state.batchCohort) {
          const next = state.waiting.find((waiter) => !isWaiterAborted(waiter));
          if (!next) break;
          if (state.batchCohort.admitted >= state.batchCohort.targetSize) break;
          if (
            !isBackgroundModelCall(next.kind) ||
            next.batchKey !== state.batchCohort.batchKey
          ) {
            this.#abortBatchCohort(state, limit);
          } else {
            if (state.active >= state.batchCohort.concurrency) break;
            const leaseId = this.#admitWaiter(state, next, now);
            state.batchCohort.admitted += 1;
            state.batchCohort.leases.add(leaseId);
            continue;
          }
        }
        const next = this.#next(state, foregroundQuiet);
        if (!next) break;
        const cap = admissionLimit(limit.value, next.priority());
        if (state.active >= cap) break;
        this.#admitWaiter(state, next, now);
      }
      this.#notifyQueuePositions(state);
      this.recheckInteractiveWait(state.endpoint);
      this.#prune(state);
      return;
    }
    if (!backgroundOnly && limit.probing !== undefined) {
      this.#abortProbe(state, limit);
    }
    if (limit.probing === undefined) state.probeWave = undefined;
    if (
      backgroundOnly &&
      limit.probing === undefined &&
      state.active + eligibleWaiting.length >= limit.value + 1 &&
      limit.canStartProbe(now)
    ) {
      const probing = limit.startProbe();
      if (probing !== undefined) {
        state.probeWave = {
          target: probing,
          filled: state.active >= probing,
          leases: new Set(state.activeLeases),
        };
        logAgentEvent("info", "model_queue.probe_started", {
          computer_id: state.endpoint.computerId,
          runtime_type: state.endpoint.runtimeType,
          limit: limit.value,
          probing,
        });
      }
    }
    const confirmed = limit.value;
    const probing = limit.probing;
    // More than one place or an active probe serves other work beside the chain.
    if (
      state.kept &&
      (admissionLimit(confirmed, state.kept.priority) !== 1 ||
        probing !== undefined)
    ) {
      state.kept.release();
    }
    while (state.waiting.length > 0) {
      const next = this.#next(state, foregroundQuiet);
      if (!next) break;
      const probeAdmitting =
        probing !== undefined &&
        state.probeWave !== undefined &&
        !state.probeWave.filled &&
        isBackgroundModelCall(next.kind);
      const cap = probeAdmitting
        ? probing
        : admissionLimit(confirmed, next.priority());
      if (state.active >= cap) break;
      const leaseId = this.#admitWaiter(state, next, now);
      if (state.probeWave && !state.probeWave.filled) {
        state.probeWave.leases.add(leaseId);
        if (state.active >= state.probeWave.target)
          state.probeWave.filled = true;
      }
    }
    this.#notifyQueuePositions(state);
    this.recheckInteractiveWait(state.endpoint);
    this.#prune(state);
  }

  #notifyQueuePositions(state: EndpointState): void {
    for (let index = 0; index < state.waiting.length; index += 1) {
      const waiter = state.waiting[index]!;
      const ahead = index + 1;
      if (waiter.onQueuePosition && ahead !== waiter.lastQueueAhead) {
        waiter.lastQueueAhead = ahead;
        waiter.onQueuePosition(ahead);
      }
    }
  }

  #prune(state: EndpointState): void {
    if (
      state.active === 0 &&
      state.suspended === 0 &&
      state.waiting.length === 0 &&
      !state.kept &&
      this.#endpoints.get(state.key) === state
    ) {
      const limit = this.#limits.get(state.key);
      if (limit) {
        if (state.batchCohort) this.#abortBatchCohort(state, limit);
        else this.#abortProbe(state, limit);
      } else {
        state.probeWave = undefined;
        state.batchCohort = undefined;
      }
      const gate = this.#gates.get(state.key);
      if (gate?.timer) {
        clearTimeout(gate.timer);
        gate.timer = undefined;
      }
      this.#endpoints.delete(state.key);
    }
  }
}

/** Whether a waiter is no longer asking for a place. A chain's step waits on
 * its own signal, which aborts a moment after the chain's signal does, so a
 * step of an ended chain counts as gone at once. */
function isWaiterAborted(waiter: Waiter): boolean {
  return Boolean(waiter.signal?.aborted || waiter.chain?.aborted);
}

function isWaiterEligible(waiter: Waiter, foregroundQuiet: boolean): boolean {
  return (
    !isWaiterAborted(waiter) &&
    (!foregroundQuiet || !isBackgroundModelCall(waiter.kind))
  );
}

function priorityOf(work: ModelWork): number {
  return work.priority instanceof RunPriority
    ? work.priority.value
    : work.priority;
}

function endpointModelLane(endpoint: ModelEndpoint): string | undefined {
  if (endpoint.runtimeType !== "pi" || !endpoint.model) return undefined;
  if (isByokModelId(endpoint.model)) return "byok";
  if (managedPiModelSource(endpoint.model) === "local") {
    return `local:${normalizeLocalPiModel(endpoint.model)}`;
  }
  return undefined;
}

function endpointKey(endpoint: ModelEndpoint): string {
  const lane = endpointModelLane(endpoint);
  return lane
    ? `${endpoint.computerId}\n${endpoint.runtimeType}\n${lane}`
    : `${endpoint.computerId}\n${endpoint.runtimeType}`;
}
