import type {
  TeamHubRoomBackgroundTask,
  TeamHubRoomBackgroundTaskActivityKind,
  TeamHubRoomBackgroundTaskActivityPhase,
  TeamHubRoomBackgroundTaskStatus,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTaskExecution,
} from "@/features/teamhub/teamhub-types";

import {
  isRuntimePhaseNotice,
  livePhasePriority,
  runtimeStoppedEvent,
} from "./runtime-presentation-events";
import { isCompositionPhase } from "./runtime-tool-presentation";

export interface BackgroundTaskLiveStatus {
  status: TeamHubRoomBackgroundTaskStatus;
  queueAhead?: number;
  activityPhase?: TeamHubRoomBackgroundTaskActivityPhase;
  activityKind?: TeamHubRoomBackgroundTaskActivityKind;
}

const KNOWN_BACKGROUND_TASK_STATUSES = new Set<TeamHubRoomBackgroundTaskStatus>(
  [
    "pending",
    "queued",
    "loading_local_model",
    "yielded",
    "waiting_for_approval",
    "waiting_background",
    "running",
  ],
);

export function normalizeBackgroundTaskStatus(
  status?: string,
): TeamHubRoomBackgroundTaskStatus {
  if (
    status &&
    KNOWN_BACKGROUND_TASK_STATUSES.has(
      status as TeamHubRoomBackgroundTaskStatus,
    )
  ) {
    return status as TeamHubRoomBackgroundTaskStatus;
  }
  return "running";
}

function parseEventOrdinal(value?: string | number): bigint {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? BigInt(Math.floor(value)) : 0n;
  }
  if (!value) return 0n;
  try {
    const parsed = BigInt(value);
    return parsed > 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

const ISO_FRACTIONAL_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Compares two RFC3339/ISO-8601 timestamps with nanosecond precision so Web
 * Run ordering matches PostgreSQL timestamptz ordering without Date.parse
 * millisecond truncation.
 */
function compareIsoTimestamps(left: string, right: string): number {
  const leftParts = parseIsoNanoseconds(left);
  const rightParts = parseIsoNanoseconds(right);
  if (leftParts !== undefined && rightParts !== undefined) {
    return leftParts < rightParts ? -1 : leftParts > rightParts ? 1 : 0;
  }
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs)
    return leftMs - rightMs;
  return left.localeCompare(right);
}

function parseIsoNanoseconds(value: string): bigint | undefined {
  const match = ISO_FRACTIONAL_PATTERN.exec(value.trim());
  if (!match) return undefined;
  const wholeMs = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(wholeMs)) return undefined;
  const fraction = (match[2] ?? "").slice(0, 9).padEnd(9, "0");
  return BigInt(wholeMs) * 1_000_000n + BigInt(fraction);
}

function positiveQueueAhead(value?: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

/**
 * Selects the primary active Run for a Task, matching TeamHub's summary rule:
 * prefer the currently executing (non-queued) Run, otherwise the oldest queued
 * Run in arrival order.
 */
export function selectPrimaryActiveTaskRun<
  R extends Pick<TeamHubRunStatus, "status" | "queued" | "created_at" | "id">,
>(runStatuses: readonly R[]): R | undefined {
  const active = runStatuses.filter((run) => run.status === "active");
  if (active.length <= 1) return active[0];
  return [...active].sort((left, right) => {
    const leftQueued = left.queued ? 1 : 0;
    const rightQueued = right.queued ? 1 : 0;
    if (leftQueued !== rightQueued) return leftQueued - rightQueued;
    const byCreatedAt = compareIsoTimestamps(left.created_at, right.created_at);
    if (byCreatedAt !== 0) return byCreatedAt;
    return left.id.localeCompare(right.id);
  })[0];
}

/**
 * Reports whether a matching background Task summary carries a strictly newer
 * presentation event ordinal than the currently cached Run event stream.
 */
export function isSummaryFresherThanEvents(
  fallback:
    | Pick<TeamHubRoomBackgroundTask, "active_run_id" | "event_ordinal">
    | undefined,
  runStatus: Pick<TeamHubRunStatus, "run_id"> | undefined,
  publishedThroughOrdinal?: string,
): boolean {
  if (!fallback || !runStatus) return false;
  if (fallback.active_run_id && fallback.active_run_id !== runStatus.run_id) {
    return false;
  }
  const fallbackOrdinal = parseEventOrdinal(fallback.event_ordinal);
  if (fallbackOrdinal <= 0n) return false;
  return fallbackOrdinal > parseEventOrdinal(publishedThroughOrdinal);
}

export function isBackgroundTaskWaitingStatus(
  status: TeamHubRoomBackgroundTaskStatus,
): boolean {
  return (
    status === "pending" ||
    status === "queued" ||
    status === "loading_local_model" ||
    status === "yielded" ||
    status === "waiting_background"
  );
}

/** Reads the structured live status carried by a RoomBackgroundTask summary. */
export function backgroundTaskStatusFromSummary(
  task: Pick<
    TeamHubRoomBackgroundTask,
    "status" | "queue_ahead" | "activity_phase" | "activity_kind"
  >,
): BackgroundTaskLiveStatus {
  const queueAhead = positiveQueueAhead(task.queue_ahead);
  return {
    status: normalizeBackgroundTaskStatus(task.status),
    ...(queueAhead !== undefined ? { queueAhead } : {}),
    ...(task.activity_phase ? { activityPhase: task.activity_phase } : {}),
    ...(task.activity_kind ? { activityKind: task.activity_kind } : {}),
  };
}

/**
 * Derives a Task's live status from its execution projection, active Run
 * status, and published presentation events (matching TeamHub's summary rules).
 */
export function deriveTaskRunLiveStatus({
  execution,
  fallback,
  publishedThroughOrdinal,
  records,
  runStatus,
}: {
  execution?: Pick<TeamHubTaskExecution, "status"> | null;
  fallback?: Pick<
    TeamHubRoomBackgroundTask,
    | "status"
    | "active_run_id"
    | "event_ordinal"
    | "queue_ahead"
    | "activity_phase"
    | "activity_kind"
  >;
  publishedThroughOrdinal?: string;
  records?: readonly TeamHubRuntimePresentationEventRecord[];
  runStatus?: Pick<
    TeamHubRunStatus,
    "run_id" | "status" | "queued" | "queue_ahead" | "revision"
  >;
}): BackgroundTaskLiveStatus | undefined {
  if (execution?.status === "waiting_for_approval") {
    return { status: "waiting_for_approval" };
  }
  if (execution && execution.status !== "running") {
    return undefined;
  }
  const matchingFallback =
    fallback &&
    (!fallback.active_run_id ||
      !runStatus ||
      fallback.active_run_id === runStatus.run_id)
      ? fallback
      : undefined;
  if (!runStatus) {
    if (matchingFallback) {
      return backgroundTaskStatusFromSummary(matchingFallback);
    }
    return execution?.status === "running" ? { status: "pending" } : undefined;
  }
  if (runStatus.status !== "active") {
    return undefined;
  }
  // Once a Run emits a terminal stopped event, match TeamHub's summary rule
  // (`running / working`) while the Task itself finishes settling, and ignore
  // any pre-stop open activities or older waiting summaries.
  if (runtimeStoppedEvent(records)) {
    return { status: "running", activityPhase: "working" };
  }
  const cachedThrough =
    publishedThroughOrdinal ?? records?.at(-1)?.event_ordinal;
  const fallbackIsFresher = isSummaryFresherThanEvents(
    matchingFallback,
    runStatus,
    cachedThrough,
  );

  if (records === undefined || fallbackIsFresher) {
    if (matchingFallback) {
      return backgroundTaskStatusFromSummary(matchingFallback);
    }
    const ahead = positiveQueueAhead(runStatus.queue_ahead);
    if (runStatus.queued) {
      return ahead !== undefined
        ? { status: "queued", queueAhead: ahead }
        : { status: "pending" };
    }
    if (ahead !== undefined) {
      return { status: "queued", queueAhead: ahead };
    }
    return { status: "running", activityPhase: "working" };
  }

  type StatusEvent = Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "status.changed" }
  >;
  type StartedEvent = Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.started" }
  >;

  let lastQueuedOrdinal = 0n;
  let latestProgressOrdinal = 0n;
  let latestStatus: { ordinal: bigint; event: StatusEvent } | undefined;
  for (const record of records) {
    const ordinal = parseEventOrdinal(record.event_ordinal);
    if (record.event.type === "status.changed") {
      latestStatus = { ordinal, event: record.event };
      if (record.event.status === "queued") {
        lastQueuedOrdinal = ordinal;
      }
    } else if (
      // Track only events proving newly started progress; finishing a pre-wait
      // background tool must not clear waiting_background.
      record.event.type === "activity.started" ||
      record.event.type === "plan.updated" ||
      record.event.type === "presentation.output_created"
    ) {
      if (ordinal > latestProgressOrdinal) {
        latestProgressOrdinal = ordinal;
      }
    }
  }

  const openActivities = new Map<
    string,
    { ordinal: bigint; event: StartedEvent }
  >();
  for (const record of records) {
    const ordinal = parseEventOrdinal(record.event_ordinal);
    if (record.event.type === "activity.started") {
      if (ordinal > lastQueuedOrdinal) {
        openActivities.set(record.event.activity_id, {
          ordinal,
          event: record.event,
        });
      }
    } else if (record.event.type === "activity.finished") {
      openActivities.delete(record.event.activity_id);
    }
  }

  const openList = [...openActivities.values()].sort((left, right) =>
    left.ordinal < right.ordinal ? -1 : left.ordinal > right.ordinal ? 1 : 0,
  );

  const queuedFromEvent = (
    event: Exclude<StatusEvent, { status: "stopped" }>,
  ): BackgroundTaskLiveStatus => {
    if (event.stage === "loading_local_model") {
      return { status: "loading_local_model" };
    }
    const ahead = positiveQueueAhead(event.queue_ahead);
    if (event.stage === "yielded") {
      return ahead !== undefined
        ? { status: "yielded", queueAhead: ahead }
        : { status: "yielded" };
    }
    if (ahead !== undefined) {
      return { status: "queued", queueAhead: ahead };
    }
    return { status: "pending" };
  };

  if (
    runStatus.queued &&
    latestStatus?.event.status !== "working" &&
    latestStatus?.event.status !== "thinking"
  ) {
    if (!latestStatus || latestStatus.event.status === "queued") {
      const preStartActivity = selectOpenActivityStatus(openList);
      if (preStartActivity) return preStartActivity;
      if (latestStatus?.event.status === "queued") {
        return queuedFromEvent(latestStatus.event);
      }
    }
    const ahead = positiveQueueAhead(runStatus.queue_ahead);
    return ahead !== undefined
      ? { status: "queued", queueAhead: ahead }
      : { status: "pending" };
  }

  if (
    latestStatus?.event.status === "queued" &&
    latestProgressOrdinal <= latestStatus.ordinal
  ) {
    return queuedFromEvent(latestStatus.event);
  }
  if (
    latestStatus?.event.status === "waiting_background" &&
    latestProgressOrdinal <= latestStatus.ordinal
  ) {
    return { status: "waiting_background" };
  }

  const activityStatus = selectOpenActivityStatus(openList);
  if (activityStatus) return activityStatus;

  if (
    latestStatus?.event.status === "thinking" &&
    latestProgressOrdinal <= latestStatus.ordinal
  ) {
    return { status: "running", activityPhase: "thinking" };
  }
  if (latestStatus?.event.status === "working") {
    return { status: "running", activityPhase: "working" };
  }
  if (records.length === 0) {
    if (matchingFallback) {
      return backgroundTaskStatusFromSummary(matchingFallback);
    }
    const ahead = positiveQueueAhead(runStatus.queue_ahead);
    if (ahead !== undefined) {
      return { status: "queued", queueAhead: ahead };
    }
  }
  return { status: "running", activityPhase: "working" };
}

function selectOpenActivityStatus(
  openList: readonly {
    ordinal: bigint;
    event: Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.started" }
    >;
  }[],
): BackgroundTaskLiveStatus | undefined {
  let bestRank = 0;
  let best: BackgroundTaskLiveStatus | undefined;

  for (const { event } of openList) {
    const activity = {
      activityId: event.activity_id,
      kind: event.kind,
      title: event.title,
    };
    let rank = 0;
    let candidate: BackgroundTaskLiveStatus | undefined;

    if (event.kind === "interaction") {
      rank = livePhasePriority(activity);
      candidate = { status: "running", activityKind: "interaction" };
    } else if (isRuntimePhaseNotice(activity)) {
      rank = livePhasePriority(activity);
      candidate = {
        status: "running",
        activityPhase: event.title as TeamHubRoomBackgroundTaskActivityPhase,
      };
    } else if (event.kind !== "response") {
      // Concrete work beats response phases (priority 1) while yielding to
      // recovery (2), review (3), and interaction (4).
      rank = 1.5;
      candidate =
        event.kind === "tool" &&
        event.activity_id.startsWith("phase-") &&
        isCompositionPhase(event.title)
          ? { status: "running", activityPhase: event.title }
          : { status: "running", activityKind: event.kind };
    }

    if (candidate && rank >= bestRank) {
      bestRank = rank;
      best = candidate;
    }
  }

  return best;
}
