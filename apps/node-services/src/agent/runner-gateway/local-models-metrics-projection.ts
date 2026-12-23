import {
  managedPiModelSource,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { components as NodeServicesSchemas } from "@linger/wire-contracts/node-services-internal/types";
import type {
  LocalModelStaticMetricsLogRow,
  LocalModelStaticMetricsRaw,
  LocalModelsStaticMetricsSnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import type { ParsedAgentModelRequest } from "./local-models-agent-log-reader.js";

export type LocalModelMetricPoint =
  NodeServicesSchemas["schemas"]["InternalLocalModelMetricPoint"];
export type LocalModelStaticMetrics =
  NodeServicesSchemas["schemas"]["InternalLocalModelStaticMetrics"];
export type LocalModelsStaticMetricsResponse =
  NodeServicesSchemas["schemas"]["LocalModelsStaticMetricsResponse"];
export type LocalModelRequestMetrics =
  NodeServicesSchemas["schemas"]["LocalModelRequestMetrics"];
export type LocalModelRequestMetricsResponse =
  NodeServicesSchemas["schemas"]["LocalModelRequestMetricsResponse"];

const STATIC_METRICS_WINDOW = 50;
const MODELS_SPARKLINE_LIMIT = 24;
const MAX_CONFIRMED_KEYS = 500;
const MAX_CONFIRMED_KEYS_PER_MODEL = 200;
const MAX_CONFIRMED_MODELS = 64;
const MAX_CONFIRMED_MODEL_KEY_LEN = 160;
const BYTES_PER_GIB = 1024 ** 3;

export type KnownLocalModelRef = Pick<
  LocalModelStaticMetricsRaw,
  "id" | "catalog_id" | "pi_model" | "display_name"
>;

export interface RowAttribution {
  readonly agentId: string | null;
  readonly agentName: string | null;
}

export interface AttributedLogRow {
  readonly row: LocalModelStaticMetricsLogRow;
  readonly attribution: RowAttribution;
}

export interface ModelEngineRowIndex {
  readonly strataMap: ReadonlyMap<string, LocalModelStaticMetricsLogRow>;
  readonly llamaMap: ReadonlyMap<string, LocalModelStaticMetricsLogRow>;
  readonly strataServerMap: ReadonlyMap<string, LocalModelStaticMetricsLogRow>;
}

export type EngineRowIndex = ReadonlyMap<string, ModelEngineRowIndex>;

export interface MessageRequestMatchQuery {
  readonly roomId?: string | null;
  readonly messageCreatedAtMs: number;
  readonly agentId?: string | null;
  readonly agentName?: string | null;
  readonly modelLabel?: string | null;
}

/**
 * In-memory enriched request candidate used strictly for causal matching
 * before projecting down to the minimal 10-field HTTP `LocalModelRequestMetrics`.
 */
export interface RequestMatchCandidate {
  readonly timestampMs: number;
  readonly startedAtMs: number | null;
  readonly roomId: string | null;
  readonly agentId: string | null;
  readonly agentName: string | null;
  readonly source: "chat" | "background";
  readonly engineMatched: boolean;
  readonly ttftMs: number | null;
  readonly metrics: LocalModelRequestMetrics;
}

/**
 * Identifies whether a raw `agent.model_request` model identifier belongs to a
 * managed local library model (strictly excluding BYOK and cloud models, with
 * no catalog substring matching).
 */
export function isLocalLibraryModelRef(
  rawModel: string,
  installedModels: readonly KnownLocalModelRef[],
): boolean {
  const trimmed = rawModel.trim();
  if (!trimmed) return false;
  const source = managedPiModelSource(trimmed);
  if (source === "byok") return false;
  if (source === "local") return true;

  const normalized = normalizeLocalPiModel(trimmed).toLowerCase();
  for (const model of installedModels) {
    if (
      model.pi_model &&
      normalizeLocalPiModel(model.pi_model).toLowerCase() === normalized
    ) {
      return true;
    }
    if (model.id.toLowerCase() === normalized) return true;
  }
  return false;
}

export function matchInstalledModelForRaw<T extends KnownLocalModelRef>(
  rawModel: string,
  installedModels: readonly T[],
): T | null {
  const trimmed = rawModel.trim();
  if (!trimmed || installedModels.length === 0) return null;
  const source = managedPiModelSource(trimmed);
  if (source === "byok") return null;

  const lower = normalizeLocalPiModel(trimmed).toLowerCase();
  const byExact =
    installedModels.find(
      (model) =>
        model.pi_model &&
        normalizeLocalPiModel(model.pi_model).toLowerCase() === lower,
    ) ?? installedModels.find((model) => model.id.toLowerCase() === lower);
  if (byExact) return byExact;

  // Never match non-local (e.g. cloud/OpenRouter) selectors via fallbacks.
  if (source !== "local") return null;
  if (lower === "localmodels/localmodels-agent") {
    return installedModels.length === 1 ? installedModels[0]! : null;
  }

  const slashIdx = lower.indexOf("/");
  const served = slashIdx >= 0 ? lower.slice(slashIdx + 1).trim() : "";
  if (!served) return null;

  const byServedId = installedModels.filter(
    (model) => model.id.toLowerCase() === served,
  );
  if (byServedId.length === 1) return byServedId[0]!;

  const withoutPiModel = installedModels.filter((model) => !model.pi_model);
  const byServedCatalog = withoutPiModel.filter(
    (model) => model.catalog_id.toLowerCase() === served,
  );
  if (byServedCatalog.length === 1) return byServedCatalog[0]!;

  const byServedDisplay = withoutPiModel.filter(
    (model) => model.display_name.toLowerCase() === served,
  );
  if (byServedDisplay.length === 1) return byServedDisplay[0]!;

  return null;
}

/**
 * Attributes filtered engine/server log rows to chronological Agent requests
 * via one-time reverse-chronological token-tuple consumption plus a tight
 * timestamp-bracketed fuzzy rescue (<= 8 token drift). Unmatched/system rows
 * strictly receive null attribution and never fabricate an Agent identity.
 */
export function attributeModelRows(
  recentRows: readonly LocalModelStaticMetricsLogRow[],
  modelEvents: readonly ParsedAgentModelRequest[],
  isStrata: boolean,
): AttributedLogRow[] {
  if (recentRows.length === 0) return [];
  const sortedEvents = [...modelEvents].sort(
    (left, right) =>
      left.timestampMs - right.timestampMs ||
      (left.sequence ?? 0) - (right.sequence ?? 0),
  );

  const consumed = new Set<number>();
  const exactMap = new Map<string, number[]>();
  const exactTotalMap = new Map<string, number[]>();
  const pushIndex = (
    map: Map<string, number[]>,
    key: string,
    idx: number,
  ): void => {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(idx);
  };
  for (let index = 0; index < sortedEvents.length; index += 1) {
    const event = sortedEvents[index]!;
    if (isStrata) {
      pushIndex(
        exactMap,
        `${event.promptTotal}:${event.usageInput}:${event.usageOutput}`,
        index,
      );
    } else {
      pushIndex(exactMap, `${event.usageInput}:${event.usageOutput}`, index);
      pushIndex(
        exactTotalMap,
        `${event.promptTotal}:${event.usageOutput}`,
        index,
      );
    }
  }

  const matchedEvIdx = new Array<number>(recentRows.length).fill(-1);

  const pickUnconsumedEvent = (
    list: readonly number[] | undefined,
    upperBoundTs: number,
  ): number => {
    if (!list || list.length === 0) return -1;
    for (let k = list.length - 1; k >= 0; k -= 1) {
      const eventIdx = list[k]!;
      if (consumed.has(eventIdx)) continue;
      if (sortedEvents[eventIdx]!.timestampMs <= upperBoundTs + 30_000) {
        return eventIdx;
      }
    }
    for (let k = list.length - 1; k >= 0; k -= 1) {
      if (!consumed.has(list[k]!)) return list[k]!;
    }
    return -1;
  };

  // Pass 1: Reverse-chronological exact token-tuple match with 30s concurrency slack.
  // PolyStrata server.log-only fallback rows carry total prompt tokens with
  // read_tokens === 0, so match them against promptTotal first (then usageInput).
  let upperBoundTs = Number.POSITIVE_INFINITY;
  for (let index = recentRows.length - 1; index >= 0; index -= 1) {
    const row = recentRows[index]!;
    if (row.prompt_tokens === undefined) continue;
    let eventIdx: number;
    if (isStrata) {
      eventIdx = pickUnconsumedEvent(
        exactMap.get(
          `${row.prompt_tokens}:${row.read_tokens}:${row.gen_tokens}`,
        ),
        upperBoundTs,
      );
    } else if (row.read_tokens === 0) {
      const pairKey = `${row.prompt_tokens}:${row.gen_tokens}`;
      eventIdx = pickUnconsumedEvent(exactTotalMap.get(pairKey), upperBoundTs);
      if (eventIdx < 0) {
        eventIdx = pickUnconsumedEvent(exactMap.get(pairKey), upperBoundTs);
      }
    } else {
      eventIdx = pickUnconsumedEvent(
        exactMap.get(`${row.prompt_tokens}:${row.gen_tokens}`),
        upperBoundTs,
      );
    }
    if (eventIdx >= 0) {
      consumed.add(eventIdx);
      matchedEvIdx[index] = eventIdx;
      const matchedTs = sortedEvents[eventIdx]!.timestampMs;
      if (matchedTs < upperBoundTs) upperBoundTs = matchedTs;
    }
  }

  // Pass 2: Timestamp-bracketed <= 8 token fuzzy rescue for minor tokenization drift.
  for (let index = recentRows.length - 1; index >= 0; index -= 1) {
    if (matchedEvIdx[index]! >= 0) continue;
    const row = recentRows[index]!;
    if (row.prompt_tokens === undefined) continue;

    let prevTs = Number.NEGATIVE_INFINITY;
    for (let j = index - 1; j >= 0; j -= 1) {
      const matched = matchedEvIdx[j]!;
      if (matched >= 0) {
        prevTs = sortedEvents[matched]!.timestampMs - 30_000;
        break;
      }
    }
    let nextTs = Number.POSITIVE_INFINITY;
    for (let j = index + 1; j < recentRows.length; j += 1) {
      const matched = matchedEvIdx[j]!;
      if (matched >= 0) {
        nextTs = sortedEvents[matched]!.timestampMs + 30_000;
        break;
      }
    }

    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let eventIdx = sortedEvents.length - 1; eventIdx >= 0; eventIdx -= 1) {
      if (consumed.has(eventIdx)) continue;
      const event = sortedEvents[eventIdx]!;
      if (event.timestampMs < prevTs || event.timestampMs > nextTs) continue;
      if (event.usageOutput !== row.gen_tokens) continue;
      const promptDiff = isStrata
        ? Math.abs(event.promptTotal - row.prompt_tokens)
        : row.read_tokens === 0
          ? Math.min(
              Math.abs(event.promptTotal - row.prompt_tokens),
              Math.abs(event.usageInput - row.prompt_tokens),
            )
          : Math.abs(event.usageInput - row.prompt_tokens);
      if (promptDiff > 8) continue;
      if (isStrata && Math.abs(event.usageInput - row.read_tokens) > 8) {
        continue;
      }
      if (promptDiff < bestDelta) {
        bestDelta = promptDiff;
        bestIdx = eventIdx;
      }
    }
    if (bestIdx >= 0) {
      consumed.add(bestIdx);
      matchedEvIdx[index] = bestIdx;
    }
  }

  return recentRows.map((row, index) => {
    const eventIdx = matchedEvIdx[index]!;
    if (eventIdx < 0) {
      return { row, attribution: { agentId: null, agentName: null } };
    }
    const event = sortedEvents[eventIdx]!;
    return {
      row,
      attribution: { agentId: event.agentId, agentName: event.agentName },
    };
  });
}

export function buildEngineRowIndex(
  models: readonly LocalModelStaticMetricsRaw[],
): EngineRowIndex {
  const byModel = new Map<string, ModelEngineRowIndex>();
  for (const model of models) {
    const strataMap = new Map<string, LocalModelStaticMetricsLogRow>();
    const llamaMap = new Map<string, LocalModelStaticMetricsLogRow>();
    const strataServerMap = new Map<string, LocalModelStaticMetricsLogRow>();
    const isStrataEngine = model.log_source === "engine.log";
    for (const row of model.recent_rows) {
      if (row.prompt_tokens === undefined) continue;
      if (isStrataEngine) {
        strataMap.set(
          `${row.prompt_tokens}:${row.read_tokens}:${row.gen_tokens}`,
          row,
        );
      } else if (row.read_tokens === 0) {
        // PolyStrata server.log-only fallback: prompt_tokens is total prompt
        // tokens and read_tokens is 0 (distinguishable from llama.cpp).
        strataServerMap.set(`${row.prompt_tokens}:${row.gen_tokens}`, row);
      } else {
        llamaMap.set(`${row.prompt_tokens}:${row.gen_tokens}`, row);
      }
    }
    byModel.set(model.id, { strataMap, llamaMap, strataServerMap });
  }
  return byModel;
}

/**
 * Enriches one `agent.model_request` row with exact engine-log timings from
 * the matched model's bucket when available, falling back safely to
 * `(duration_ms - first_item_ms)` when `first_item_ms` is valid. Never blends
 * prefill latency into decode speed when `first_item_ms` is absent.
 */
export function buildRequestMatchCandidate(
  row: ParsedAgentModelRequest,
  installedModels: readonly LocalModelStaticMetricsRaw[],
  engineIndex: EngineRowIndex,
): RequestMatchCandidate {
  const matchedModel = matchInstalledModelForRaw(row.modelRaw, installedModels);
  const contextWindow = matchedModel?.context_window ?? null;

  const modelBucket = matchedModel
    ? engineIndex.get(matchedModel.id)
    : undefined;
  const strataKey = `${row.promptTotal}:${row.usageInput}:${row.usageOutput}`;
  const llamaKey = `${row.usageInput}:${row.usageOutput}`;
  const strataServerTotalKey = `${row.promptTotal}:${row.usageOutput}`;
  const engineRow = modelBucket
    ? (modelBucket.strataMap.get(strataKey) ??
      modelBucket.llamaMap.get(llamaKey) ??
      modelBucket.strataServerMap.get(strataServerTotalKey) ??
      modelBucket.strataServerMap.get(llamaKey) ??
      null)
    : null;

  let generationSpeed: number | null = null;
  if (
    engineRow &&
    Number.isFinite(engineRow.gen_tok_per_sec) &&
    engineRow.gen_tok_per_sec > 0
  ) {
    generationSpeed = round1(engineRow.gen_tok_per_sec);
  } else if (
    row.durationMs !== null &&
    row.firstItemMs !== null &&
    row.durationMs > row.firstItemMs
  ) {
    const tps = row.usageOutput / ((row.durationMs - row.firstItemMs) / 1000);
    if (Number.isFinite(tps) && tps > 0) {
      generationSpeed = round1(tps);
    }
  }

  let ttftMs: number | null = null;
  if (engineRow?.ttft_ms !== undefined && engineRow.ttft_ms > 0) {
    ttftMs = Math.round(engineRow.ttft_ms);
  } else if (row.firstItemMs !== null && row.firstItemMs > 0) {
    ttftMs = Math.round(row.firstItemMs);
  }
  const ttftSeconds = ttftMs !== null ? round1(ttftMs / 1000) : null;

  let prefillSpeed: number | null = null;
  if (
    engineRow?.prefill_tok_per_sec !== undefined &&
    Number.isFinite(engineRow.prefill_tok_per_sec) &&
    engineRow.prefill_tok_per_sec > 0 &&
    engineRow.read_tokens >= 2
  ) {
    prefillSpeed = round1(engineRow.prefill_tok_per_sec);
  } else if (row.usageInput >= 2 && ttftMs !== null && ttftMs > 0) {
    const pps = row.usageInput / (ttftMs / 1000);
    if (Number.isFinite(pps) && pps > 0) {
      prefillSpeed = round1(pps);
    }
  }

  const contextFillPct =
    contextWindow !== null && contextWindow > 0 && row.contextUsedTokens > 0
      ? Math.min(100, Math.round((row.contextUsedTokens / contextWindow) * 100))
      : null;

  return {
    timestampMs: row.timestampMs,
    startedAtMs: row.startedAtMs,
    roomId: row.roomId,
    agentId: row.agentId,
    agentName: row.agentName,
    source: row.source,
    engineMatched: engineRow !== null,
    ttftMs,
    metrics: {
      model_id: matchedModel?.id ?? row.modelRaw,
      model_name: matchedModel?.display_name ?? row.modelRaw,
      generation_speed: generationSpeed,
      ttft_seconds: ttftSeconds,
      prefill_speed: prefillSpeed,
      context_fill_pct: contextFillPct,
      context_used_tokens: row.contextUsedTokens,
      context_window: contextWindow,
      prompt_tokens: row.promptTotal,
      read_tokens: row.usageInput,
    },
  };
}

/**
 * Pure static causal matcher binding one chat message timestamp to the single
 * local LLM request that produced it. Enforces strict Room/Agent scoping and
 * causality (`startedAtMs <= messageCreatedAtMs + 3s`).
 */
export function matchMessageToRequest(
  requests: readonly RequestMatchCandidate[],
  query: MessageRequestMatchQuery,
): RequestMatchCandidate | null {
  if (requests.length === 0) return null;
  const msgMs = query.messageCreatedAtMs;
  if (!Number.isFinite(msgMs) || msgMs <= 0) return null;

  const roomId = query.roomId?.trim() || null;
  const agentId = query.agentId?.trim() || null;
  const agentName = query.agentName?.trim().toLowerCase() || null;
  const modelLabel = query.modelLabel?.trim().toLowerCase() || null;

  let scoped = requests;
  if (roomId) {
    scoped = scoped.filter((request) => request.roomId === roomId);
    if (scoped.length === 0) return null;
  }
  if (agentId) {
    scoped = scoped.filter((request) => request.agentId === agentId);
    if (scoped.length === 0) return null;
  } else if (agentName && !roomId) {
    scoped = scoped.filter(
      (request) => (request.agentName ?? "").toLowerCase() === agentName,
    );
    if (scoped.length === 0) return null;
  }

  const causal = scoped.filter(
    (request) =>
      request.startedAtMs === null || request.startedAtMs <= msgMs + 3_000,
  );
  if (causal.length === 0) return null;

  const scoreCandidate = (
    request: RequestMatchCandidate,
    deltaMs: number,
  ): number => {
    let score = Math.abs(deltaMs);
    if (deltaMs < 0) score += 4_000;
    if (request.source !== "chat") score += 12_000;
    if (
      agentName &&
      request.agentName &&
      request.agentName.toLowerCase() !== agentName
    ) {
      score += 5_000;
    }
    if (
      modelLabel &&
      request.metrics.model_name &&
      !request.metrics.model_name.toLowerCase().includes(modelLabel) &&
      !modelLabel.includes(request.metrics.model_name.toLowerCase())
    ) {
      score += 3_000;
    }
    return score;
  };

  for (const [minDelta, maxDelta] of [
    [-2_500, 15_000],
    [-10_000, 60_000],
  ] as const) {
    const matches: Array<{
      readonly request: RequestMatchCandidate;
      readonly score: number;
    }> = [];
    for (const request of causal) {
      const delta = msgMs - request.timestampMs;
      if (delta >= minDelta && delta <= maxDelta) {
        matches.push({ request, score: scoreCandidate(request, delta) });
      }
    }
    if (matches.length > 0) {
      matches.sort((left, right) => left.score - right.score);
      return matches[0]!.request;
    }
  }
  return null;
}

function projectSparklinePoints<T>(
  items: readonly T[],
  getValue: (item: T) => number,
  getAttribution: (item: T) => RowAttribution,
): LocalModelMetricPoint[] {
  return items.slice(-MODELS_SPARKLINE_LIMIT).map((item) => {
    const attr = getAttribution(item);
    return {
      value: round1(getValue(item)),
      agent_id: attr.agentId ?? null,
      agent_name: attr.agentId ? (attr.agentName ?? null) : null,
    };
  });
}

interface ProjectedModelMetrics {
  readonly sampleCount: number;
  readonly avgDecode: number | null;
  readonly avgTtftSeconds: number | null;
  readonly avgPrefill: number | null;
  readonly decodePoints: LocalModelMetricPoint[];
  readonly ttftPoints: LocalModelMetricPoint[];
  readonly prefillPoints: LocalModelMetricPoint[];
}

interface ModelVramSummary {
  readonly vramGb: number | null;
  readonly vramLimitGb: number | null;
  readonly vramPct: number | null;
  readonly vramPoolKind: LocalModelStaticMetrics["vram_pool_kind"] | null;
  readonly totalRamGb: number | null;
}

function projectModelEngineMetrics(
  raw: LocalModelStaticMetricsRaw,
  modelEvents: readonly ParsedAgentModelRequest[],
  recentRows: readonly LocalModelStaticMetricsLogRow[],
): ProjectedModelMetrics {
  const isStrata = raw.log_source === "engine.log";
  const attributed = attributeModelRows(recentRows, modelEvents, isStrata);

  const meanDecode = meanNumbers(
    attributed.map(({ row }) => round1(row.gen_tok_per_sec)),
  );
  const avgDecode = meanDecode !== null ? round1(meanDecode) : null;

  const ttftRows = attributed.filter(
    ({ row }) => row.ttft_ms !== undefined && row.ttft_ms > 0,
  );
  const meanTtftMs = meanNumbers(ttftRows.map(({ row }) => row.ttft_ms!));
  const avgTtftSeconds = meanTtftMs !== null ? round1(meanTtftMs / 1000) : null;

  let prefillRows = isStrata
    ? attributed.filter(
        ({ row }) =>
          row.read_tokens >= 2 &&
          row.prefill_tok_per_sec !== undefined &&
          Number.isFinite(row.prefill_tok_per_sec) &&
          row.prefill_tok_per_sec > 0,
      )
    : attributed.filter(
        ({ row }) =>
          row.prefill_tok_per_sec !== undefined &&
          Number.isFinite(row.prefill_tok_per_sec) &&
          row.prefill_tok_per_sec > 0,
      );
  if (isStrata && prefillRows.length === 0) {
    prefillRows = attributed.filter(
      ({ row }) =>
        row.read_tokens > 0 &&
        row.prefill_tok_per_sec !== undefined &&
        Number.isFinite(row.prefill_tok_per_sec) &&
        row.prefill_tok_per_sec > 0,
    );
  }
  const meanPrefill = meanNumbers(
    prefillRows.map(({ row }) => round1(row.prefill_tok_per_sec!)),
  );
  const avgPrefill = meanPrefill !== null ? round1(meanPrefill) : null;

  return {
    sampleCount: recentRows.length,
    avgDecode,
    avgTtftSeconds,
    avgPrefill,
    decodePoints: projectSparklinePoints(
      attributed,
      ({ row }) => row.gen_tok_per_sec,
      ({ attribution }) => attribution,
    ),
    ttftPoints: projectSparklinePoints(
      ttftRows,
      ({ row }) => (row.ttft_ms ?? 0) / 1000,
      ({ attribution }) => attribution,
    ),
    prefillPoints: projectSparklinePoints(
      prefillRows,
      ({ row }) => row.prefill_tok_per_sec ?? 0,
      ({ attribution }) => attribution,
    ),
  };
}

function projectModelEventFallbackMetrics(
  raw: LocalModelStaticMetricsRaw,
  modelEvents: readonly ParsedAgentModelRequest[],
): ProjectedModelMetrics {
  const engineIndex = buildEngineRowIndex([raw]);
  const recentCandidates = modelEvents
    .slice(-STATIC_METRICS_WINDOW)
    .map((event) => buildRequestMatchCandidate(event, [raw], engineIndex));

  const decodeRows = recentCandidates.filter(
    (item) => item.metrics.generation_speed != null,
  );
  const ttftRows = recentCandidates.filter((item) => item.ttftMs != null);
  const prefillRows = recentCandidates.filter(
    (item) => item.metrics.prefill_speed != null,
  );

  const meanDecode = meanNumbers(
    decodeRows.map((item) => item.metrics.generation_speed!),
  );
  const meanTtft = meanNumbers(ttftRows.map((item) => item.ttftMs!));
  const meanPrefill = meanNumbers(
    prefillRows.map((item) => item.metrics.prefill_speed!),
  );

  const candidateAttr = (item: RequestMatchCandidate): RowAttribution => ({
    agentId: item.agentId,
    agentName: item.agentName,
  });

  return {
    sampleCount: recentCandidates.length,
    avgDecode: meanDecode !== null ? round1(meanDecode) : null,
    avgTtftSeconds: meanTtft !== null ? round1(meanTtft / 1000) : null,
    avgPrefill: meanPrefill !== null ? round1(meanPrefill) : null,
    decodePoints: projectSparklinePoints(
      decodeRows,
      (item) => item.metrics.generation_speed!,
      candidateAttr,
    ),
    ttftPoints: projectSparklinePoints(
      ttftRows,
      (item) => item.ttftMs! / 1000,
      candidateAttr,
    ),
    prefillPoints: projectSparklinePoints(
      prefillRows,
      (item) => item.metrics.prefill_speed!,
      candidateAttr,
    ),
  };
}

function projectModelLibraryFallbackMetrics(
  raw: LocalModelStaticMetricsRaw,
): ProjectedModelMetrics {
  const avgDecode =
    raw.log_source === "library" &&
    raw.fallback_decode_tok_per_sec !== undefined &&
    Number.isFinite(raw.fallback_decode_tok_per_sec) &&
    raw.fallback_decode_tok_per_sec > 0
      ? round1(raw.fallback_decode_tok_per_sec)
      : null;
  const avgPrefill =
    raw.log_source === "library" &&
    raw.fallback_prefill_tok_per_sec !== undefined &&
    Number.isFinite(raw.fallback_prefill_tok_per_sec) &&
    raw.fallback_prefill_tok_per_sec > 0
      ? round1(raw.fallback_prefill_tok_per_sec)
      : null;
  return {
    sampleCount: 0,
    avgDecode,
    avgTtftSeconds: null,
    avgPrefill,
    decodePoints: [],
    ttftPoints: [],
    prefillPoints: [],
  };
}

function resolveModelVramSummary(
  raw: LocalModelStaticMetricsRaw,
  hostLimitBytes: number,
  hostPoolKind: LocalModelStaticMetrics["vram_pool_kind"],
  totalRamGb: number | null,
): ModelVramSummary {
  const vramBytes =
    raw.vram_bytes !== undefined && raw.vram_bytes > 0 ? raw.vram_bytes : null;
  const vramGb = vramBytes !== null ? round1(vramBytes / BYTES_PER_GIB) : null;
  const hasExplicitPerModelPool =
    raw.vram_limit_bytes !== undefined || raw.vram_pool_kind !== undefined;
  const vramLimitBytes = hasExplicitPerModelPool
    ? raw.vram_limit_bytes !== undefined && raw.vram_limit_bytes > 0
      ? raw.vram_limit_bytes
      : null
    : hostLimitBytes > 0
      ? hostLimitBytes
      : null;
  const vramLimitGb =
    vramLimitBytes !== null ? round1(vramLimitBytes / BYTES_PER_GIB) : null;
  const vramPct =
    vramBytes !== null && vramLimitBytes !== null && vramLimitBytes > 0
      ? Math.min(100, Math.round((vramBytes / vramLimitBytes) * 100))
      : null;
  const vramPoolKind =
    raw.vram_pool_kind ?? (vramLimitBytes !== null ? hostPoolKind : null);

  return { vramGb, vramLimitGb, vramPct, vramPoolKind, totalRamGb };
}

/**
 * Single aggregation point merging a Daemon's filtered static log rows with
 * computer-scoped `events.ndjson` Agent logs into the slim per-model HTTP view.
 */
export function buildModelsStaticMetricsResponse(
  snapshot: LocalModelsStaticMetricsSnapshot,
  allAgentReqs: readonly ParsedAgentModelRequest[],
): LocalModelsStaticMetricsResponse {
  const hostLimitBytes = snapshot.vram_budget.limit_bytes;
  const totalRamBytes = snapshot.vram_budget.total_ram_bytes;
  const totalRamGb =
    totalRamBytes > 0 ? round1(totalRamBytes / BYTES_PER_GIB) : null;

  const eventsByModelId = new Map<string, ParsedAgentModelRequest[]>();
  for (const row of allAgentReqs) {
    if (!isLocalLibraryModelRef(row.modelRaw, snapshot.models)) continue;
    const matched = matchInstalledModelForRaw(row.modelRaw, snapshot.models);
    if (!matched) continue;
    let bucket = eventsByModelId.get(matched.id);
    if (!bucket) {
      bucket = [];
      eventsByModelId.set(matched.id, bucket);
    }
    bucket.push(row);
  }
  for (const bucket of eventsByModelId.values()) {
    bucket.sort(
      (left, right) =>
        left.timestampMs - right.timestampMs ||
        (left.sequence ?? 0) - (right.sequence ?? 0),
    );
  }

  const models: LocalModelStaticMetrics[] = snapshot.models.map((raw) => {
    const modelEvents = eventsByModelId.get(raw.id) ?? [];
    const recentRows = raw.recent_rows.slice(-STATIC_METRICS_WINDOW);

    const projected =
      recentRows.length > 0
        ? projectModelEngineMetrics(raw, modelEvents, recentRows)
        : modelEvents.length > 0
          ? projectModelEventFallbackMetrics(raw, modelEvents)
          : projectModelLibraryFallbackMetrics(raw);

    const vram = resolveModelVramSummary(
      raw,
      hostLimitBytes,
      snapshot.vram_budget.pool_kind,
      totalRamGb,
    );

    return {
      id: raw.id,
      catalog_id: raw.catalog_id,
      pi_model: raw.pi_model ?? null,
      display_name: raw.display_name,
      sample_count: projected.sampleCount,
      avg_decode_tok_per_sec: projected.avgDecode,
      avg_ttft_seconds: projected.avgTtftSeconds,
      avg_prefill_tok_per_sec: projected.avgPrefill,
      vram_gb: vram.vramGb,
      vram_limit_gb: vram.vramLimitGb,
      vram_pct: vram.vramPct,
      ...(vram.vramPoolKind ? { vram_pool_kind: vram.vramPoolKind } : {}),
      total_ram_gb: vram.totalRamGb,
      decode_points: projected.decodePoints,
      ttft_points: projected.ttftPoints,
      prefill_points: projected.prefillPoints,
    };
  });

  return {
    available: true,
    captured_at: snapshot.captured_at,
    models,
  };
}

/**
 * Filters requests strictly to managed local library models first and groups
 * confirmed token tuples per model so cloud/BYOK traffic can never crowd out
 * the key budget and models never leak confirmed tuples into each other.
 */
export function collectConfirmedKeysByModel(
  requests: readonly ParsedAgentModelRequest[],
  knownModels: readonly KnownLocalModelRef[] = [],
): Record<string, string[]> {
  const byModel: Record<string, string[]> = {};
  const seenByModel = new Map<string, Set<string>>();
  const sorted = [...requests].sort(
    (left, right) => right.timestampMs - left.timestampMs,
  );
  let totalKeys = 0;

  for (const row of sorted) {
    if (totalKeys >= MAX_CONFIRMED_KEYS) break;
    if (!isLocalLibraryModelRef(row.modelRaw, knownModels)) continue;

    const matched = matchInstalledModelForRaw(row.modelRaw, knownModels);
    const modelKey = (matched?.id ?? normalizeLocalPiModel(row.modelRaw))
      .trim()
      .toLowerCase();
    if (!modelKey || modelKey.length > MAX_CONFIRMED_MODEL_KEY_LEN) continue;

    let bucket = byModel[modelKey];
    let seen = seenByModel.get(modelKey);
    if (!bucket || !seen) {
      if (seenByModel.size >= MAX_CONFIRMED_MODELS) continue;
      bucket = [];
      seen = new Set<string>();
      byModel[modelKey] = bucket;
      seenByModel.set(modelKey, seen);
    }

    const tuples = [
      `${row.promptTotal}:${row.usageInput}:${row.usageOutput}`,
      `${row.usageInput}:${row.usageOutput}`,
    ];
    if (row.usageCacheRead > 0 && row.promptTotal !== row.usageInput) {
      tuples.push(`${row.promptTotal}:${row.usageOutput}`);
    }
    for (const tuple of tuples) {
      if (
        bucket.length >= MAX_CONFIRMED_KEYS_PER_MODEL ||
        totalKeys >= MAX_CONFIRMED_KEYS
      ) {
        break;
      }
      if (seen.has(tuple)) continue;
      seen.add(tuple);
      bucket.push(tuple);
      totalKeys += 1;
    }
  }
  return byModel;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function meanNumbers(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}
