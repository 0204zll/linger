import { AsyncLocalStorage } from "node:async_hooks";

import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- needs an implicit index signature
export type MemorySubjectFailure = {
  readonly error: string;
  readonly memory_subject_key: string;
  readonly daily_evidence_bytes?: number | null;
};

/** A Daily model call ran out of time. Its diagnostic includes only a size. */
export class DailyModelDeadlineError extends Error {
  override readonly name = "DailyModelDeadlineError";

  constructor(
    readonly evidenceBytes: number | null,
    cause?: unknown,
  ) {
    super(
      evidenceBytes === null
        ? "Daily model call exceeded its deadline"
        : `Daily model call exceeded its deadline (${evidenceBytes} bytes of collected evidence)`,
      { cause },
    );
  }
}

export function describeSubjectFailure(
  subject: string,
  error: unknown,
): MemorySubjectFailure {
  return {
    memory_subject_key: subject,
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof DailyModelDeadlineError
      ? { daily_evidence_bytes: error.evidenceBytes }
      : {}),
  };
}

export interface MemoryWikiRefresh {
  readonly id?: string;
  readonly memory_subject_key: string;
  readonly status: string;
}

export type MemoryLogLevel = "ERROR" | "INFO";

export const memorySubjectFailureLog = new AsyncLocalStorage<
  MemorySubjectFailure[]
>();
export const memoryWikiRefreshLog = new AsyncLocalStorage<
  MemoryWikiRefresh[]
>();

// Memory modules log through the host's role logger once the service starts;
// CLIs and tests keep the stderr default.
let logger: JsonLogger = createJsonLogger({ service: "node-services" }).child({
  role: "memory",
});

export function setMemoryLogger(next: JsonLogger): void {
  logger = next;
}

export const memoryLogger = (): JsonLogger => logger;

export function writeMemoryLog(
  event: string,
  fields: Record<string, unknown> = {},
  level: MemoryLogLevel = "INFO",
): void {
  logger.log(level === "ERROR" ? "error" : "info", event, fields);
}

export function recordSubjectFailure(failure: MemorySubjectFailure): void {
  memorySubjectFailureLog.getStore()?.push(failure);
  writeMemoryLog("memory_subject_refresh_failed", failure, "ERROR");
}

// A refresh receipt keeps its latest outcome, so a run that only skipped a
// failed refresh never reads as a published Wiki.
export function recordWikiRefresh(refresh: MemoryWikiRefresh): void {
  const values = memoryWikiRefreshLog.getStore();
  if (!values) return;
  const index = values.findIndex(
    (value) =>
      value.memory_subject_key === refresh.memory_subject_key &&
      (refresh.id
        ? value.id === refresh.id
        : !value.id && value.status === refresh.status),
  );
  if (index === -1) values.push(refresh);
  else values[index] = refresh;
}

export function memoryScheduleRunLevel(run: {
  readonly status: "failed" | "running" | "succeeded";
  readonly subjectFailures?: readonly unknown[];
}): MemoryLogLevel {
  if (run.status === "failed") return "ERROR";
  if ((run.subjectFailures?.length ?? 0) > 0) return "ERROR";
  return "INFO";
}
