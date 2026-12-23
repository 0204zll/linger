import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { decodeExecutionContextKey } from "../executor/context-ref.js";

const AGENT_REQUESTS_TAIL_BYTES = 1024 * 1024;
const MAX_AGENT_LOG_CACHE_ENTRIES = 128;
const MAX_CONCURRENT_AGENT_LOG_READS = 8;
const MAX_ALLOWED_AGENT_IDS = 500;
const SAFE_AGENT_DIR_ID_RE = /^agent_[A-Za-z0-9_-]{1,120}$/u;

export interface ParsedAgentModelRequest {
  readonly runId: string | null;
  readonly sequence: number | null;
  readonly modelRaw: string;
  readonly startedAtMs: number | null;
  readonly firstItemMs: number | null;
  readonly durationMs: number | null;
  readonly timestampMs: number;
  readonly usageInput: number;
  readonly usageCacheRead: number;
  readonly usageOutput: number;
  readonly promptTotal: number;
  readonly contextUsedTokens: number;
  readonly agentId: string | null;
  agentName: string | null;
  readonly roomId: string | null;
  readonly contextKind: string | null;
  readonly source: "chat" | "background";
}

interface CachedAgentRequestLog {
  readonly mtimeMs: number;
  readonly size: number;
  readonly rows: readonly ParsedAgentModelRequest[];
}

export interface ReadAgentModelRequestsOptions {
  readonly maxConcurrency?: number;
  readonly maxCacheEntries?: number;
}

const agentRequestLogCache = new Map<string, CachedAgentRequestLog>();

/** Clears the in-process LRU cache for agent request logs (primarily for tests). */
export function resetAgentRequestLogCache(): void {
  agentRequestLogCache.clear();
}

/** Exposes current cached file paths in LRU order (oldest first) for unit tests. */
export function getAgentRequestLogCacheKeys(): string[] {
  return [...agentRequestLogCache.keys()];
}

export function sanitizeAllowedAgentIds(
  allowedAgentIds: readonly string[] | undefined,
): string[] {
  if (!allowedAgentIds || allowedAgentIds.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of allowedAgentIds) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || !SAFE_AGENT_DIR_ID_RE.test(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_ALLOWED_AGENT_IDS) break;
  }
  return out;
}

/**
 * Parses `agent.model_request` entries from one Agent's `events.ndjson` tail.
 * Filters out zero/single-token warm-ups, prefers Node Services' server clock
 * (`obj.time`) for clock-skew-safe causal matching, and backfills the Agent's
 * latest renamed `agentName` across earlier rows in the same file.
 */
export function parseAgentModelRequests(
  text: string,
  fallbackAgentId: string | null = null,
): ParsedAgentModelRequest[] {
  if (!text) return [];
  const rows: ParsedAgentModelRequest[] = [];
  let latestAgentName: string | null = null;

  for (const rawLine of text.split(/\r?\n/u)) {
    if (!rawLine || rawLine[0] !== "{") continue;
    const isModelReq = rawLine.includes('"agent.model_request"');
    if (!isModelReq && !rawLine.includes('"agentName"')) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawLine);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof obj.agentName === "string" && obj.agentName.trim()) {
      latestAgentName = obj.agentName.trim();
    }
    if (!isModelReq || obj.event !== "agent.model_request") continue;

    const usageOutput = Number(obj.usage_output);
    if (!Number.isFinite(usageOutput) || usageOutput <= 1) continue;

    const usageInputRaw = Number(obj.usage_input);
    const usageInput = Number.isFinite(usageInputRaw)
      ? Math.max(0, Math.round(usageInputRaw))
      : 0;
    const usageCacheReadRaw = Number(obj.usage_cache_read);
    const usageCacheRead = Number.isFinite(usageCacheReadRaw)
      ? Math.max(0, Math.round(usageCacheReadRaw))
      : 0;
    const firstItemRaw = Number(obj.first_item_ms);
    const firstItemMs =
      Number.isFinite(firstItemRaw) && firstItemRaw > 0
        ? Math.round(firstItemRaw)
        : null;
    const durationRaw = Number(obj.duration_ms);
    const durationMs =
      Number.isFinite(durationRaw) && durationRaw > 0
        ? Math.round(durationRaw)
        : null;

    // Prefer Node Services' own server write clock (`obj.time`) so causal
    // matching against TeamHub's server-side message creation timestamp stays
    // in the same clock domain and cannot be broken by client clock skew.
    const serverTimeMs =
      typeof obj.time === "string" ? Date.parse(obj.time) : Number.NaN;
    const respondedRaw = Number(obj.responded_at_unix_ms);
    const clientRespondedAtMs =
      Number.isFinite(respondedRaw) && respondedRaw > 0
        ? Math.round(respondedRaw)
        : null;
    const startedRaw = Number(obj.started_at_unix_ms);
    const clientStartedAtMs =
      Number.isFinite(startedRaw) && startedRaw > 0
        ? Math.round(startedRaw)
        : null;

    let respondedAtMs: number;
    let startedAtMs: number | null;
    if (Number.isFinite(serverTimeMs) && serverTimeMs > 0) {
      respondedAtMs = Math.round(serverTimeMs);
      startedAtMs =
        durationMs !== null
          ? Math.max(0, respondedAtMs - durationMs)
          : respondedAtMs;
    } else if (clientRespondedAtMs !== null) {
      respondedAtMs = clientRespondedAtMs;
      startedAtMs =
        clientStartedAtMs ??
        (durationMs !== null ? Math.max(0, respondedAtMs - durationMs) : null);
    } else {
      continue;
    }

    const contextKind =
      typeof obj.contextKind === "string" && obj.contextKind.trim()
        ? obj.contextKind.trim()
        : null;
    const promptTotal = usageCacheRead + usageInput;
    const roundedOutput = Math.round(usageOutput);
    const sequenceRaw = Number(obj.sequence);

    rows.push({
      runId:
        typeof obj.run_id === "string" && obj.run_id.trim()
          ? obj.run_id.trim()
          : null,
      sequence: Number.isFinite(sequenceRaw) ? Math.round(sequenceRaw) : null,
      modelRaw: typeof obj.model === "string" ? obj.model.trim() : "",
      startedAtMs,
      firstItemMs,
      durationMs,
      timestampMs: respondedAtMs,
      usageInput,
      usageCacheRead,
      usageOutput: roundedOutput,
      promptTotal,
      contextUsedTokens: promptTotal + roundedOutput,
      agentId:
        typeof obj.agentId === "string" && obj.agentId.trim()
          ? obj.agentId.trim()
          : fallbackAgentId,
      agentName:
        typeof obj.agentName === "string" && obj.agentName.trim()
          ? obj.agentName.trim()
          : null,
      roomId: extractRoomIdFromLogEntry(obj),
      contextKind,
      source: contextKind === "meta" ? "chat" : "background",
    });
  }

  if (latestAgentName) {
    for (const row of rows) {
      row.agentName = latestAgentName;
    }
  }
  return rows;
}

function extractRoomIdFromLogEntry(
  obj: Readonly<Record<string, unknown>>,
): string | null {
  if (typeof obj.roomId === "string" && obj.roomId.trim()) {
    return obj.roomId.trim();
  }
  if (typeof obj.contextKey === "string" && obj.contextKey.trim()) {
    try {
      const ref = decodeExecutionContextKey(obj.contextKey);
      if (ref.kind === "meta") return ref.roomId;
    } catch {
      const match = /"room","([^"]+)"/u.exec(obj.contextKey);
      if (match?.[1]) return match[1];
    }
  }
  return null;
}

async function readFileTailUtf8(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  let handle;
  try {
    const preInfo = await lstat(filePath);
    if (preInfo.isSymbolicLink() || !preInfo.isFile() || preInfo.size <= 0) {
      return null;
    }
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(filePath, openFlags);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0) return null;
    const length = Math.min(info.size, maxBytes);
    const start = Math.max(0, info.size - length);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Reads bounded tails of `<logDirectory>/agents/<agentId>/events.ndjson`
 * strictly for the caller-authorized `allowedAgentIds` set (never scanning the
 * shared `agents/` directory across tenants or Computers). Uses bounded read
 * concurrency and an LRU mtime+size cache.
 */
export async function readAllAgentModelRequests(
  logDirectory: string | undefined,
  allowedAgentIds: readonly string[] | undefined,
  options: ReadAgentModelRequestsOptions = {},
): Promise<ParsedAgentModelRequest[]> {
  if (!logDirectory || !logDirectory.trim()) return [];
  const scopedIds = sanitizeAllowedAgentIds(allowedAgentIds);
  if (scopedIds.length === 0) return [];

  const root = join(logDirectory, "agents");
  const maxConcurrency = Math.max(
    1,
    Math.min(
      scopedIds.length,
      options.maxConcurrency ?? MAX_CONCURRENT_AGENT_LOG_READS,
    ),
  );
  const maxCacheEntries = Math.max(
    1,
    options.maxCacheEntries ?? MAX_AGENT_LOG_CACHE_ENTRIES,
  );

  const perAgent = new Array<readonly ParsedAgentModelRequest[]>(
    scopedIds.length,
  );
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < scopedIds.length) {
      const index = cursor;
      cursor += 1;
      const agentId = scopedIds[index]!;
      const filePath = join(root, agentId, "events.ndjson");
      try {
        const info = await lstat(filePath);
        if (info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
          perAgent[index] = [];
          continue;
        }
        const cached = agentRequestLogCache.get(filePath);
        if (
          cached &&
          cached.mtimeMs === info.mtimeMs &&
          cached.size === info.size
        ) {
          agentRequestLogCache.delete(filePath);
          agentRequestLogCache.set(filePath, cached);
          perAgent[index] = cached.rows;
          continue;
        }
        const tail = await readFileTailUtf8(
          filePath,
          AGENT_REQUESTS_TAIL_BYTES,
        );
        const rows = tail ? parseAgentModelRequests(tail, agentId) : [];
        agentRequestLogCache.delete(filePath);
        while (agentRequestLogCache.size >= maxCacheEntries) {
          const oldestKey = agentRequestLogCache.keys().next().value;
          if (oldestKey === undefined) break;
          agentRequestLogCache.delete(oldestKey);
        }
        agentRequestLogCache.set(filePath, {
          mtimeMs: info.mtimeMs,
          size: info.size,
          rows,
        });
        perAgent[index] = rows;
      } catch {
        perAgent[index] = [];
      }
    }
  };

  await Promise.all(Array.from({ length: maxConcurrency }, () => worker()));
  return perAgent.flat();
}
