import path from "node:path";

import {
  atomicPrivate,
  privateDirectory,
  readPrivate,
} from "./private-files.js";

export const STOP_COMPLETION_FILENAME = "stop-completed.json";

export interface StopCompletionRecord {
  readonly instanceName: string;
  readonly homes: readonly string[];
  readonly completedAt: number;
  readonly includesLocalModels?: boolean;
}

function normalizeHomeKey(home: string): string {
  const resolved = path.resolve(home);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function stopCompletionFile(installerDirectory: string): string {
  return path.join(installerDirectory, STOP_COMPLETION_FILENAME);
}

export async function writeStopCompletion(
  installerDirectory: string,
  record: StopCompletionRecord,
): Promise<void> {
  await privateDirectory(installerDirectory);
  await atomicPrivate(
    stopCompletionFile(installerDirectory),
    JSON.stringify({
      instanceName: record.instanceName,
      homes: record.homes.map((entry) => path.resolve(entry)),
      completedAt: record.completedAt,
      includesLocalModels: record.includesLocalModels !== false,
    }),
  );
}

export async function readStopCompletion(
  installerDirectory: string,
): Promise<StopCompletionRecord | undefined> {
  const file = stopCompletionFile(installerDirectory);
  try {
    const raw = await readPrivate(file);
    if (raw === undefined) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    const value = parsed as {
      instanceName?: unknown;
      homes?: unknown;
      completedAt?: unknown;
      includesLocalModels?: unknown;
    };
    if (
      typeof value.instanceName !== "string" ||
      typeof value.completedAt !== "number" ||
      !Number.isFinite(value.completedAt) ||
      !Array.isArray(value.homes) ||
      !value.homes.every(
        (entry): entry is string => typeof entry === "string",
      ) ||
      (value.includesLocalModels !== undefined &&
        typeof value.includesLocalModels !== "boolean")
    )
      return undefined;
    return {
      instanceName: value.instanceName,
      homes: value.homes,
      completedAt: value.completedAt,
      includesLocalModels: value.includesLocalModels ?? true,
    };
  } catch {
    return undefined;
  }
}

// Rejects stale records from before the caller requested a stop and future
// timestamps from a wall-clock step backward, and requires every target home
// the caller would tear down to have been covered by the completed stop.
// Callers that need local models stopped (`requireLocalModels !== false`) are
// never satisfied by a `--skip-localmodels` completion record.
export function isStopCoveredByCompletion(
  record: StopCompletionRecord | undefined,
  instanceName: string,
  homes: readonly string[],
  requestedAt: number,
  now = Date.now(),
  options?: { readonly requireLocalModels?: boolean },
): boolean {
  if (!record || record.instanceName !== instanceName) return false;
  if (
    options?.requireLocalModels !== false &&
    record.includesLocalModels === false
  )
    return false;
  if (
    !Number.isFinite(requestedAt) ||
    !Number.isFinite(now) ||
    record.completedAt < requestedAt ||
    record.completedAt > now
  )
    return false;
  const covered = new Set(record.homes.map(normalizeHomeKey));
  return homes.every((target) => covered.has(normalizeHomeKey(target)));
}
