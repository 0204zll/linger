import type { JsonLogger } from "@linger/service-kit/node";
import { createTeamHubAgentRuntimeStateClient } from "@linger/wire-contracts/teamhub-internal/client";
import type {
  ModelInvoked,
  RunTokenCounts,
  SessionCompacted,
  SessionCompactedUsageEntry,
} from "@linger/wire-contracts/runner-gateway/types";

export type UsageLocalRuntimeType = "codex" | "claude" | "pi" | "antigravity";

export type UsageProviderName = "openai" | "anthropic" | "antigravity" | "pi";

export interface UsageTotalsTokenCounts {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
  readonly reasoning?: number;
}

export interface UsageTotalsEntry extends UsageTotalsTokenCounts {
  readonly provider: UsageProviderName;
  readonly model: string;
  readonly compaction_count?: number;
}

export interface StandaloneUsageTotalsRecorder {
  recordUsageTotals(
    body: {
      readonly runtime_type: UsageLocalRuntimeType;
      readonly usage: Record<string, unknown>[];
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

const RUN_USAGE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const STANDALONE_USAGE_REPORT_TIMEOUT_MS = 10_000;

export function usageProviderForRuntime(
  runtimeType: UsageLocalRuntimeType,
): UsageProviderName {
  switch (runtimeType) {
    case "codex":
      return "openai";
    case "claude":
      return "anthropic";
    case "antigravity":
      return "antigravity";
    case "pi":
      return "pi";
  }
}

export function sanitizeUsageModel(
  model: string | undefined,
  fallbackRuntime: UsageLocalRuntimeType,
): string {
  const trimmed = model?.trim() ?? "";
  return trimmed && RUN_USAGE_MODEL_PATTERN.test(trimmed)
    ? trimmed
    : fallbackRuntime;
}

function clampNonNegativeInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(Math.trunc(value), 0);
}

export interface CompactionUsageInput {
  readonly outcome: SessionCompacted["outcome"];
  readonly model?: string;
  readonly usage?: Partial<RunTokenCounts>;
  readonly usageEntries?: readonly SessionCompactedUsageEntry[];
}

export interface SessionCompactUsageReport extends CompactionUsageInput {
  readonly runtimeType: UsageLocalRuntimeType;
}

/**
 * Reports whether `ModelInvoked.usage.input_tokens` includes cached reads and
 * cache writes. New Daemons set `input_includes_cached: true`; older Daemons
 * already reported total input on Codex/Antigravity and uncached input on
 * Claude/Pi.
 */
export function modelInvokeInputIncludesCached(
  runtimeType: UsageLocalRuntimeType,
  usage: Pick<NonNullable<ModelInvoked["usage"]>, "input_includes_cached">,
): boolean {
  return (
    usage.input_includes_cached === true ||
    runtimeType === "codex" ||
    runtimeType === "antigravity"
  );
}

/**
 * Converts a ModelInvoked usage payload into a TeamHub RunUsage entry,
 * normalizing `input` to uncached input tokens while handling legacy uncached
 * Claude/Pi payloads safely.
 */
export function normalizeModelInvokeUsageToRunUsage(
  runtimeType: UsageLocalRuntimeType,
  model: string | undefined,
  usage: NonNullable<ModelInvoked["usage"]>,
): UsageTotalsEntry {
  const cacheRead = clampNonNegativeInt(usage.cached_input_tokens);
  const cacheWrite = clampNonNegativeInt(usage.cache_write_input_tokens);
  const rawInput = clampNonNegativeInt(usage.input_tokens);
  const input = modelInvokeInputIncludesCached(runtimeType, usage)
    ? Math.max(rawInput - cacheRead - cacheWrite, 0)
    : rawInput;
  const output = clampNonNegativeInt(usage.output_tokens);
  const rawReasoning = clampNonNegativeInt(usage.reasoning_tokens);
  const reasoning =
    usage.reasoning_tokens !== undefined
      ? Math.min(rawReasoning, output)
      : undefined;
  return {
    provider: usageProviderForRuntime(runtimeType),
    model: sanitizeUsageModel(model, runtimeType),
    input,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    ...(reasoning !== undefined && reasoning > 0 ? { reasoning } : {}),
  };
}

/**
 * Converts one compaction token count payload into a TeamHub RunUsage entry.
 */
export function normalizeCompactionUsageToRunUsage(
  runtimeType: UsageLocalRuntimeType,
  model: string | undefined,
  usage?: Partial<RunTokenCounts>,
  options: { readonly includeCompactionCount?: boolean } = {},
): UsageTotalsEntry {
  const input = clampNonNegativeInt(usage?.input);
  const cacheRead = clampNonNegativeInt(usage?.cache_read);
  const cacheWrite = clampNonNegativeInt(usage?.cache_write);
  const output = clampNonNegativeInt(usage?.output);
  const reasoning =
    usage?.reasoning !== undefined
      ? Math.min(clampNonNegativeInt(usage.reasoning), output)
      : undefined;
  const includeCount = options.includeCompactionCount ?? true;
  return {
    provider: usageProviderForRuntime(runtimeType),
    model: sanitizeUsageModel(model, runtimeType),
    input,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    ...(reasoning !== undefined && reasoning > 0 ? { reasoning } : {}),
    ...(includeCount ? { compaction_count: 1 } : {}),
  };
}

/** Reports whether any billable token counter in counts is strictly positive. */
export function hasNonZeroUsageCounts(counts: UsageTotalsTokenCounts): boolean {
  return (
    counts.input > 0 ||
    counts.cache_read > 0 ||
    counts.cache_write > 0 ||
    counts.output > 0
  );
}

/**
 * Normalizes a compaction result into zero or more TeamHub RunUsage entries.
 * Only `outcome === "compacted"` increments `compaction_count` on the session's
 * primary model; unsuccessful attempts with token counts still record spent tokens.
 */
export function normalizeCompactionResultToRunUsage(
  runtimeType: UsageLocalRuntimeType,
  fallbackModel: string | undefined,
  result: CompactionUsageInput,
): UsageTotalsEntry[] {
  const compacted = result.outcome === "compacted";
  const primaryModel = sanitizeUsageModel(
    result.model ?? fallbackModel,
    runtimeType,
  );
  const provider = usageProviderForRuntime(runtimeType);
  if (result.usageEntries && result.usageEntries.length > 0) {
    const byModel = new Map<
      string,
      {
        input: number;
        cache_read: number;
        cache_write: number;
        output: number;
        reasoning: number;
        hasReasoning: boolean;
      }
    >();
    for (const rawEntry of result.usageEntries) {
      const normalized = normalizeCompactionUsageToRunUsage(
        runtimeType,
        rawEntry.model,
        rawEntry,
        { includeCompactionCount: false },
      );
      if (!hasNonZeroUsageCounts(normalized)) continue;
      const existing = byModel.get(normalized.model);
      if (existing) {
        existing.input += normalized.input;
        existing.cache_read += normalized.cache_read;
        existing.cache_write += normalized.cache_write;
        existing.output += normalized.output;
        if (normalized.reasoning !== undefined) {
          existing.reasoning += normalized.reasoning;
          existing.hasReasoning = true;
        }
      } else {
        byModel.set(normalized.model, {
          input: normalized.input,
          cache_read: normalized.cache_read,
          cache_write: normalized.cache_write,
          output: normalized.output,
          reasoning: normalized.reasoning ?? 0,
          hasReasoning: normalized.reasoning !== undefined,
        });
      }
    }
    if (compacted && !byModel.has(primaryModel)) {
      byModel.set(primaryModel, {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        hasReasoning: false,
      });
    }
    return [...byModel.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([model, counts]) => {
        const reasoning = counts.hasReasoning
          ? Math.min(counts.reasoning, counts.output)
          : 0;
        return {
          provider,
          model,
          input: counts.input,
          cache_read: counts.cache_read,
          cache_write: counts.cache_write,
          output: counts.output,
          ...(reasoning > 0 ? { reasoning } : {}),
          ...(compacted && model === primaryModel
            ? { compaction_count: 1 }
            : {}),
        };
      });
  }
  const single = normalizeCompactionUsageToRunUsage(
    runtimeType,
    result.model ?? fallbackModel,
    result.usage,
    { includeCompactionCount: compacted },
  );
  if (!compacted && !hasNonZeroUsageCounts(single)) {
    return [];
  }
  return [single];
}

/**
 * Fire-and-forget standalone usage reporter to TeamHub's usage-totals route.
 * Never throws or blocks the caller; failures are logged as warnings.
 */
export function reportStandaloneUsageTotals(options: {
  readonly client: StandaloneUsageTotalsRecorder;
  readonly logger: Pick<JsonLogger, "log">;
  readonly failureEvent: string;
  readonly runtimeType: UsageLocalRuntimeType;
  readonly entry?: UsageTotalsEntry;
  readonly entries?: readonly UsageTotalsEntry[];
  readonly logFields?: Readonly<Record<string, unknown>>;
}): void {
  const usageEntries =
    options.entries && options.entries.length > 0
      ? options.entries
      : options.entry
        ? [options.entry]
        : [];
  if (usageEntries.length === 0) return;
  const fail = (fields: Record<string, unknown>) =>
    options.logger.log("warn", options.failureEvent, {
      runtime_type: options.runtimeType,
      model: usageEntries[0]!.model,
      ...options.logFields,
      ...fields,
    });
  try {
    void options.client
      .recordUsageTotals(
        {
          runtime_type: options.runtimeType,
          usage: usageEntries.map((entry) => ({ ...entry })),
        },
        AbortSignal.timeout(STANDALONE_USAGE_REPORT_TIMEOUT_MS),
      )
      .then(
        (result) => {
          if (result instanceof Response) {
            void result.body?.cancel().catch(() => undefined);
            if (!result.ok) fail({ status: result.status });
          }
        },
        (error: unknown) => fail({ error }),
      );
  } catch (error) {
    fail({ error });
  }
}

/**
 * Reports matched SessionCompacted receipts (including canceled, failed, or
 * nothing_to_compact attempts that spent tokens) to TeamHub's standalone
 * agent_usage_totals endpoint. Nobody waits on a report; failures only log a
 * warning.
 */
export function createTeamHubSessionCompactUsageReporter(options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly logger: Pick<JsonLogger, "log">;
  readonly fetch?: typeof fetch;
}): (report: SessionCompactUsageReport) => void {
  const client = createTeamHubAgentRuntimeStateClient({
    baseUrl: options.baseUrl,
    serviceToken: options.serviceToken,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return (report) => {
    const entries = normalizeCompactionResultToRunUsage(
      report.runtimeType,
      undefined,
      report,
    );
    if (entries.length === 0) return;
    reportStandaloneUsageTotals({
      client,
      logger: options.logger,
      failureEvent: "runtime.compaction_usage_report_failed",
      runtimeType: report.runtimeType,
      entries,
      logFields: { outcome: report.outcome },
    });
  };
}
