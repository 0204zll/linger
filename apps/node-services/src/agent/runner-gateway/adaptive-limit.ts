/** How an unfixed endpoint probes and adapts its concurrency. */
export type AdaptiveStrategy = "latency" | "batch_tps";

/** Structured reason carried by an overload signal. */
export type OverloadReason =
  | "rate_limit"
  | "concurrency"
  | "quota_exhausted"
  | "transient";

/** Where an endpoint's concurrency starts and how far it may grow. */
export interface ConcurrencyRange {
  readonly initial: number;
  readonly max: number;
  /** True when the concurrency is pinned by a user override or a trusted
   * server slot count, keeping adaptive probing and limit drops disabled. */
  readonly fixed?: boolean;
  /** Probing strategy for unfixed endpoints; defaults to `"latency"`. */
  readonly strategy?: AdaptiveStrategy;
}

/**
 * What one finished model request says about its endpoint. Latency is
 * compared per thousand tokens of work, so a long prompt is not mistaken for
 * a busy endpoint.
 */
export type ModelSignal =
  | {
      readonly type: "latency";
      /** Run requests and one-shot calls time different spans, so each is
       * compared only with its own kind. */
      readonly source: "run" | "call";
      readonly latencyMs: number;
      /** How long before the report the timed span ended. */
      readonly endedMsAgo: number;
      readonly workTokens: number;
      /** Comparable workload key for batch throughput probing. */
      readonly batchKey?: string;
      /** Uncached prompt tokens reported by the call, when known. */
      readonly inputTokens?: number;
      /** Generated output tokens reported by the call, when known. */
      readonly outputTokens?: number;
    }
  | {
      readonly type: "overload";
      readonly reason?: OverloadReason;
      readonly retryAfterMs?: number;
    };

/** One completed comparable background batch observed under `batch_tps`. */
export interface BatchSample {
  readonly batchKey: string;
  readonly concurrency: number;
  readonly sampleCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly wallMs: number;
  readonly now: number;
}

/** Result of evaluating one completed background batch under `batch_tps`. */
export interface BatchDecision {
  readonly outcome:
    | "baseline_recorded"
    | "win_recorded"
    | "promoted"
    | "failed"
    | "unknown";
  readonly batchTps?: number;
  readonly baselineTps?: number;
  readonly ratio?: number;
  readonly change?: LimitChange;
  readonly probeFailure?: ProbeFailure;
}

/** Units running on the endpoint while one request was timed, the request
 * itself included. */
export interface Concurrency {
  /** Weighted by how long each count lasted. */
  readonly mean: number;
  readonly peak: number;
  /** Fraction of the timed span spent at or above a queried target concurrency. */
  readonly targetOverlap?: number;
}

/** One latency sample beside what it is compared with, in ms per thousand
 * tokens; a median is missing until enough samples arrived. */
export interface LatencySample {
  readonly source: "run" | "call";
  readonly perThousand: number;
  readonly baseline?: number;
  readonly window?: number;
}

export interface ProbeFailure {
  readonly probing: number;
  readonly reason: "overload" | "slower";
  readonly ratio?: number;
}

export interface Observation {
  readonly change?: LimitChange;
  readonly probeFailure?: ProbeFailure;
  readonly latency?: LatencySample;
}

export interface LimitChange {
  readonly from: number;
  readonly to: number;
  readonly reason: "overload" | "slower" | "faster";
  readonly ratio?: number;
}

/** Samples that ran at one confirmed limit before it drops. */
const WINDOW = 4;
/** Samples that ran alone, which set the baseline. */
const BASELINE_SAMPLES = 10;
const BASELINE_MIN_SAMPLES = 3;
/** Sample and probe-wave max ratio over baseline at or below which a probe promotes the limit. */
const RAISE_AT_MOST = 1.3;
/** Minimum fraction of a probe sample's timed span at concurrency >= probing
 * needed to admit a clean sample for promotion. Any FIFO wait behind
 * probing - 1 slots that stays within RAISE_AT_MOST has overlap fraction at
 * most (RAISE_AT_MOST - 1) / RAISE_AT_MOST (~0.231), so 0.3 guarantees that a
 * queued call either crosses RAISE_AT_MOST (failing fast) or lacks enough
 * overlap to promote. */
const MIN_PROBE_OVERLAP_FRACTION = 0.3;
/** Ratio above which a steady limit drops. */
const LOWER_ABOVE = 1.8;
/** No probe for this long after the endpoint refused work. */
const OVERLOAD_COOLDOWN_MS = 60_000;
/** First wait before a limit found too slow or refused is tried again; each
 * failed retry doubles it, up to the most. */
const RETRY_CEILING_MS = 5 * 60_000;
const RETRY_CEILING_MAX_MS = 30 * 60_000;
/** Below this, fixed per-request overhead dominates the latency. */
const MIN_WORK_TOKENS = 1_000;
/** Minimum generated output tokens per call required to trust a batch TPS sample. */
export const BATCH_MIN_OUTPUT_TOKENS = 32;
/** Minimum batch throughput gain (10%) needed for a trial batch to beat baseline. */
const BATCH_TPS_MIN_GAIN = 1.1;
/** Maximum allowed ratio between trial and baseline average prompt/output sizes. */
const BATCH_SCALE_TOLERANCE = 2.0;
/** Consecutive winning trial batches required before promoting the limit. */
const BATCH_CONFIRM_WINS = 2;
/** Deduplication window for concurrency-overload step-downs within one wave. */
const CONCURRENCY_DROP_DEDUPE_MS = 10_000;
/** Consecutive transient overloads required before stepping down a confirmed limit. */
const TRANSIENT_DROP_THRESHOLD = 2;

interface Latencies {
  readonly baseline: number[];
  window: number[];
  probeWindow: number[];
}

interface BatchBaseline {
  readonly level: number;
  readonly batchTps: number;
  readonly avgInputTokens: number;
  readonly avgOutputTokens: number;
  wins: number;
}

/**
 * An endpoint's confirmed concurrency, grown only by silent background probes
 * and backed off fast. While idle of foreground work, the queue may probe
 * one unit above the confirmed limit using a fixed wave of yieldable
 * background calls: the limit promotes only when every call in the probe wave
 * stays within RAISE_AT_MOST of the lone-unit baseline, and fails fast when
 * any colliding sample exceeds RAISE_AT_MOST or the endpoint refuses work.
 * Steady-state work shrinks by one when clearly slower and halves on overload.
 * Running units are never interrupted by a limit drop.
 *
 * A limit it had to come down from or failed to probe is the ceiling: it is
 * not tried again until the retry time. A retry that promotes clears the
 * ceiling; one that fails waits twice as long for the next.
 */
export class AdaptiveLimit {
  #limit: number;
  #probing: number | undefined;
  #cooldownUntil = 0;
  #ceiling: number | undefined;
  #retryAt = 0;
  #retryAfterMs = RETRY_CEILING_MS;
  #probingPaused = false;
  #lastConcurrencyDropAt = -Infinity;
  #consecutiveTransientOverloads = 0;
  readonly #latencies = new Map<string, Latencies>();
  readonly #batchBaselines = new Map<string, BatchBaseline>();

  constructor(readonly range: ConcurrencyRange) {
    this.#limit = range.initial;
  }

  get value(): number {
    return this.#limit;
  }

  /** The next concurrency currently being probed by background calls, if any. */
  get probing(): number | undefined {
    return this.#probing;
  }

  /** The lowest limit found too slow or refused, until a retry holds. */
  get ceiling(): number | undefined {
    return this.#ceiling;
  }

  /** Whether a comparable baseline batch has been recorded at the current limit. */
  hasBatchBaseline(batchKey: string): boolean {
    return this.#batchBaselines.get(batchKey)?.level === this.#limit;
  }

  /** Whether a background probe for one more unit may start now. */
  canStartProbe(now: number): boolean {
    if (this.range.fixed || this.range.strategy === "batch_tps") return false;
    if (this.#probing !== undefined || this.#limit >= this.range.max)
      return false;
    const calls = this.#latencies.get("call");
    if (!calls || calls.baseline.length < BASELINE_MIN_SAMPLES) return false;
    if (now < this.#cooldownUntil) return false;
    const next = this.#limit + 1;
    return (
      this.#ceiling === undefined ||
      next < this.#ceiling ||
      now >= this.#retryAt
    );
  }

  /** Whether a `batch_tps` trial cohort may start for `batchKey` now. */
  canStartBatchProbe(now: number, batchKey: string): boolean {
    if (this.range.fixed || this.range.strategy !== "batch_tps") return false;
    if (
      this.#probing !== undefined ||
      this.#limit >= this.range.max ||
      this.#probingPaused
    )
      return false;
    if (now < this.#cooldownUntil) return false;
    if (!this.hasBatchBaseline(batchKey)) return false;
    const next = this.#limit + 1;
    return (
      this.#ceiling === undefined ||
      next < this.#ceiling ||
      now >= this.#retryAt
    );
  }

  /** Enters a background probe for one more unit above the confirmed limit. */
  startProbe(): number | undefined {
    if (
      this.range.fixed ||
      this.#probing !== undefined ||
      this.#limit >= this.range.max
    )
      return undefined;
    this.#probing = this.#limit + 1;
    this.#clearProbeWindows();
    return this.#probing;
  }

  /** Ends an in-progress probe without recording a ceiling, e.g. when higher
   * work arrives or the endpoint goes idle. */
  abortProbe(): number | undefined {
    const probing = this.#probing;
    if (probing === undefined) return undefined;
    this.#probing = undefined;
    this.#clearProbeWindows();
    return probing;
  }

  /** Evaluates one completed comparable background batch under `batch_tps`. */
  observeBatch(sample: BatchSample): BatchDecision {
    if (this.range.fixed || this.range.strategy !== "batch_tps") {
      return { outcome: "unknown" };
    }
    if (
      sample.sampleCount <= 0 ||
      sample.wallMs <= 0 ||
      sample.totalOutputTokens < BATCH_MIN_OUTPUT_TOKENS * sample.sampleCount
    ) {
      if (this.#probing !== undefined && sample.concurrency === this.#probing) {
        this.abortProbe();
      }
      return { outcome: "unknown" };
    }
    this.#consecutiveTransientOverloads = 0;
    const batchTps = sample.totalOutputTokens / (sample.wallMs / 1000);
    const avgInputTokens = sample.totalInputTokens / sample.sampleCount;
    const avgOutputTokens = sample.totalOutputTokens / sample.sampleCount;

    if (sample.concurrency === this.#limit && this.#probing === undefined) {
      this.#batchBaselines.set(sample.batchKey, {
        level: this.#limit,
        batchTps,
        avgInputTokens,
        avgOutputTokens,
        wins: 0,
      });
      return { outcome: "baseline_recorded", batchTps };
    }

    if (this.#probing !== undefined && sample.concurrency === this.#probing) {
      const baseline = this.#batchBaselines.get(sample.batchKey);
      if (!baseline || baseline.level !== this.#limit) {
        this.abortProbe();
        return { outcome: "unknown", batchTps };
      }
      const outputScale = avgOutputTokens / baseline.avgOutputTokens;
      const outputComparable =
        outputScale >= 1 / BATCH_SCALE_TOLERANCE &&
        outputScale <= BATCH_SCALE_TOLERANCE;
      let inputComparable: boolean;
      if (baseline.avgInputTokens === 0 && avgInputTokens === 0) {
        inputComparable = true;
      } else if (baseline.avgInputTokens > 0 && avgInputTokens > 0) {
        const inputScale = avgInputTokens / baseline.avgInputTokens;
        inputComparable =
          inputScale >= 1 / BATCH_SCALE_TOLERANCE &&
          inputScale <= BATCH_SCALE_TOLERANCE;
      } else {
        inputComparable = false;
      }
      if (!outputComparable || !inputComparable) {
        this.abortProbe();
        return {
          outcome: "unknown",
          batchTps,
          baselineTps: baseline.batchTps,
        };
      }
      const ratio = batchTps / baseline.batchTps;
      if (ratio >= BATCH_TPS_MIN_GAIN) {
        baseline.wins += 1;
        if (baseline.wins >= BATCH_CONFIRM_WINS) {
          const target = this.#probing;
          this.#probing = undefined;
          this.#clearProbeWindows();
          if (this.#ceiling !== undefined && target >= this.#ceiling) {
            this.#ceiling = undefined;
            this.#retryAfterMs = RETRY_CEILING_MS;
          }
          const change = this.#set(target, "faster", ratio);
          return {
            outcome: "promoted",
            batchTps,
            baselineTps: baseline.batchTps,
            ratio,
            ...(change ? { change } : {}),
          };
        }
        this.#probing = undefined;
        this.#clearProbeWindows();
        return {
          outcome: "win_recorded",
          batchTps,
          baselineTps: baseline.batchTps,
          ratio,
        };
      }
      baseline.wins = 0;
      return {
        outcome: "failed",
        batchTps,
        baselineTps: baseline.batchTps,
        ratio,
        probeFailure: this.#failProbe("slower", sample.now, ratio),
      };
    }

    return { outcome: "unknown", batchTps };
  }

  observe(
    signal: ModelSignal,
    endpoint: {
      /** Over a latency signal's timed span; an overload ignores it. */
      readonly concurrency: Concurrency;
      readonly saturated: boolean;
      readonly now: number;
    },
  ): Observation {
    if (this.range.fixed) {
      if (signal.type === "overload") return {};
      return { latency: this.#recordTelemetry(signal, endpoint.concurrency) };
    }
    if (this.range.strategy === "batch_tps") {
      if (signal.type === "overload") {
        return this.#observeBatchOverload(signal, endpoint.now);
      }
      this.#consecutiveTransientOverloads = 0;
      return { latency: this.#recordTelemetry(signal, endpoint.concurrency) };
    }
    if (signal.type === "overload") {
      this.#cooldownUntil = endpoint.now + OVERLOAD_COOLDOWN_MS;
      if (this.#probing !== undefined) {
        return { probeFailure: this.#failProbe("overload", endpoint.now) };
      }
      return {
        change: this.#lower(
          Math.max(1, Math.floor(this.#limit / 2)),
          "overload",
          endpoint.now,
        ),
      };
    }
    const perThousand =
      signal.latencyMs / (Math.max(signal.workTokens, MIN_WORK_TOKENS) / 1000);
    let latencies = this.#latencies.get(signal.source);
    if (!latencies) {
      latencies = { baseline: [], window: [], probeWindow: [] };
      this.#latencies.set(signal.source, latencies);
    }
    const { mean, peak } = endpoint.concurrency;
    if (peak <= 1) keepLast(latencies.baseline, perThousand, BASELINE_SAMPLES);
    const baseline =
      latencies.baseline.length >= BASELINE_MIN_SAMPLES
        ? median(latencies.baseline)
        : undefined;

    // A background probe evaluates samples that collided at the probed
    // concurrency against the lone-unit baseline. On a K-slot server probing
    // K + 1, K calls finish fast while only the queued tail call slows down,
    // so any colliding sample past RAISE_AT_MOST fails the probe at once and
    // promotion requires all probing calls to spend enough of their timed span
    // at the probed concurrency while staying within RAISE_AT_MOST.
    if (
      this.#probing !== undefined &&
      signal.source === "call" &&
      baseline !== undefined &&
      peak >= this.#probing
    ) {
      const sampleRatio = perThousand / baseline;
      if (sampleRatio > RAISE_AT_MOST) {
        const latency: LatencySample = {
          source: signal.source,
          perThousand,
          baseline,
        };
        return {
          latency,
          probeFailure: this.#failProbe("slower", endpoint.now, sampleRatio),
        };
      }
      if (
        (endpoint.concurrency.targetOverlap ?? 0) < MIN_PROBE_OVERLAP_FRACTION
      ) {
        return {
          latency: {
            source: signal.source,
            perThousand,
            baseline,
          },
        };
      }
      const needed = this.#probing;
      keepLast(latencies.probeWindow, perThousand, needed);
      const probeWindow =
        latencies.probeWindow.length >= needed
          ? Math.max(...latencies.probeWindow)
          : undefined;
      const latency: LatencySample = {
        source: signal.source,
        perThousand,
        baseline,
        ...(probeWindow === undefined ? {} : { window: probeWindow }),
      };
      if (probeWindow !== undefined) {
        const ratio = probeWindow / baseline;
        if (ratio <= RAISE_AT_MOST) {
          const target = this.#probing;
          this.#probing = undefined;
          this.#clearProbeWindows();
          if (this.#ceiling !== undefined && target >= this.#ceiling) {
            this.#ceiling = undefined;
            this.#retryAfterMs = RETRY_CEILING_MS;
          }
          return { latency, change: this.#set(target, "faster", ratio) };
        }
        return {
          latency,
          probeFailure: this.#failProbe("slower", endpoint.now, ratio),
        };
      }
      return { latency };
    }

    // Background work leaves the last place free, so a confirmed limit's
    // requests often run with fewer units and would show a lower limit's speed.
    // After a lower limit the units already running drain first; until then
    // requests still show the old limit's load.
    if (Math.round(mean) === this.#limit)
      keepLast(latencies.window, perThousand, WINDOW);
    const window =
      latencies.window.length >= WINDOW ? median(latencies.window) : undefined;
    const latency: LatencySample = {
      source: signal.source,
      perThousand,
      ...(baseline === undefined ? {} : { baseline }),
      ...(window === undefined ? {} : { window }),
    };
    if (baseline === undefined || window === undefined) return { latency };
    const ratio = window / baseline;
    if (ratio > LOWER_ABOVE) {
      this.abortProbe();
      return {
        latency,
        change: this.#lower(
          Math.max(1, this.#limit - 1),
          "slower",
          endpoint.now,
          ratio,
        ),
      };
    }
    return { latency };
  }

  #failProbe(
    reason: ProbeFailure["reason"],
    now: number,
    ratio?: number,
  ): ProbeFailure {
    const probing = this.#probing!;
    this.#probing = undefined;
    this.#clearProbeWindows();
    this.#recordCeiling(probing, now);
    return { probing, reason, ...(ratio === undefined ? {} : { ratio }) };
  }

  #lower(
    to: number,
    reason: LimitChange["reason"],
    now: number,
    ratio?: number,
  ): LimitChange | undefined {
    const from = this.#limit;
    const change = this.#set(to, reason, ratio);
    if (!change) return undefined;
    this.#recordCeiling(from, now);
    return change;
  }

  #recordCeiling(ceiling: number, now: number): void {
    if (this.#ceiling !== undefined && ceiling >= this.#ceiling)
      this.#retryAfterMs = Math.min(
        this.#retryAfterMs * 2,
        RETRY_CEILING_MAX_MS,
      );
    this.#ceiling = ceiling;
    this.#retryAt = now + this.#retryAfterMs;
  }

  #clearProbeWindows(): void {
    for (const latencies of this.#latencies.values())
      latencies.probeWindow = [];
  }

  #recordTelemetry(
    signal: Extract<ModelSignal, { readonly type: "latency" }>,
    concurrency: Concurrency,
  ): LatencySample {
    const perThousand =
      signal.latencyMs / (Math.max(signal.workTokens, MIN_WORK_TOKENS) / 1000);
    let latencies = this.#latencies.get(signal.source);
    if (!latencies) {
      latencies = { baseline: [], window: [], probeWindow: [] };
      this.#latencies.set(signal.source, latencies);
    }
    if (concurrency.peak <= 1) {
      keepLast(latencies.baseline, perThousand, BASELINE_SAMPLES);
    }
    if (Math.round(concurrency.mean) === this.#limit) {
      keepLast(latencies.window, perThousand, WINDOW);
    }
    const baseline =
      latencies.baseline.length >= BASELINE_MIN_SAMPLES
        ? median(latencies.baseline)
        : undefined;
    const window =
      latencies.window.length >= WINDOW ? median(latencies.window) : undefined;
    return {
      source: signal.source,
      perThousand,
      ...(baseline === undefined ? {} : { baseline }),
      ...(window === undefined ? {} : { window }),
    };
  }

  #observeBatchOverload(
    signal: Extract<ModelSignal, { readonly type: "overload" }>,
    now: number,
  ): Observation {
    const reason = signal.reason ?? "transient";
    if (reason === "quota_exhausted") {
      this.#probingPaused = true;
      this.abortProbe();
      return {};
    }
    const cooldownMs = Math.max(OVERLOAD_COOLDOWN_MS, signal.retryAfterMs ?? 0);
    this.#cooldownUntil = Math.max(this.#cooldownUntil, now + cooldownMs);
    if (reason === "rate_limit") {
      this.abortProbe();
      return {};
    }
    if (reason === "concurrency") {
      this.#consecutiveTransientOverloads = 0;
      if (this.#probing !== undefined) {
        return { probeFailure: this.#failProbe("overload", now) };
      }
      if (
        this.#limit > 1 &&
        now - this.#lastConcurrencyDropAt >= CONCURRENCY_DROP_DEDUPE_MS
      ) {
        this.#lastConcurrencyDropAt = now;
        return {
          change: this.#lower(this.#limit - 1, "overload", now),
        };
      }
      return {};
    }
    if (this.#probing !== undefined) {
      this.#consecutiveTransientOverloads = 0;
      return { probeFailure: this.#failProbe("overload", now) };
    }
    this.#consecutiveTransientOverloads += 1;
    if (
      this.#consecutiveTransientOverloads >= TRANSIENT_DROP_THRESHOLD &&
      this.#limit > 1
    ) {
      this.#consecutiveTransientOverloads = 0;
      return {
        change: this.#lower(this.#limit - 1, "overload", now),
      };
    }
    return {};
  }

  #set(
    to: number,
    reason: LimitChange["reason"],
    ratio?: number,
  ): LimitChange | undefined {
    if (to === this.#limit) return undefined;
    const from = this.#limit;
    this.#limit = to;
    this.#batchBaselines.clear();
    this.#consecutiveTransientOverloads = 0;
    // Requests timed at the old limit say nothing about the new one.
    for (const latencies of this.#latencies.values()) latencies.window = [];
    return { from, to, reason, ...(ratio === undefined ? {} : { ratio }) };
  }
}

/** Longer than any timed request; a longer one counts from here. */
const OCCUPANCY_HISTORY_MS = 30 * 60_000;

/** How many units an endpoint ran, and since when. */
export class Occupancy {
  /** Each count holds from its time until the next one. */
  readonly #counts: { readonly at: number; readonly active: number }[];

  constructor(now: number) {
    this.#counts = [{ at: now, active: 0 }];
  }

  record(now: number, active: number): void {
    this.#counts.push({ at: now, active });
    // The newest count before the horizon still holds at it.
    let stale = 0;
    while (this.#counts[stale + 1]!.at <= now - OCCUPANCY_HISTORY_MS) stale++;
    this.#counts.splice(0, stale);
  }

  /** Units running from one time to another, which start no earlier than
   * the history does. */
  over(from: number, to: number, target?: number): Concurrency {
    const counts = this.#counts;
    const start = Math.max(from, counts[0]!.at);
    const end = Math.max(to, start);
    let i = 0;
    while (i + 1 < counts.length && counts[i + 1]!.at <= start) i++;
    if (end === start) {
      const active = counts[i]!.active;
      return {
        mean: active,
        peak: active,
        ...(target === undefined
          ? {}
          : { targetOverlap: active >= target ? 1 : 0 }),
      };
    }
    let area = 0;
    let peak = 0;
    let targetMs = 0;
    for (let at = start; i < counts.length && at < end; i++) {
      const until = Math.min(counts[i + 1]?.at ?? end, end);
      if (until <= at) continue;
      const duration = until - at;
      const active = counts[i]!.active;
      area += active * duration;
      peak = Math.max(peak, active);
      if (target !== undefined && active >= target) targetMs += duration;
      at = until;
    }
    const span = end - start;
    return {
      mean: area / span,
      peak,
      ...(target === undefined ? {} : { targetOverlap: targetMs / span }),
    };
  }
}

function keepLast(values: number[], value: number, size: number): void {
  values.push(value);
  if (values.length > size) values.splice(0, values.length - size);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
