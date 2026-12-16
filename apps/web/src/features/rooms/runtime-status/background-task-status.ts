import type {
  TeamHubRoomBackgroundTask,
  TeamHubRoomBackgroundTaskActivityPhase,
  TeamHubRoomBackgroundTaskStatus,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import {
  type BackgroundTaskLiveStatus,
  normalizeBackgroundTaskStatus,
} from "./background-task-status-derive";
import { runtimeQueuedStatusLabel } from "./runtime-live-status";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import {
  activityPhaseLabel,
  toolPresentation,
} from "./runtime-tool-presentation";

export type BackgroundTaskPillIndicator = "spinner" | "clock" | "approval";

export interface BackgroundTaskPillSummary {
  indicator: BackgroundTaskPillIndicator;
  label: string;
  statusDescription: string;
}

/**
 * Whether a background Task is in one of the user-facing waiting states
 * (queued/yielded/pending or loading the local model) that use the soft
 * warning indicator and replace the brief line in the compact popover.
 */
export function isBackgroundTaskQueuedOrLoadingStatus(
  status: TeamHubRoomBackgroundTaskStatus,
): boolean {
  return (
    status === "pending" ||
    status === "queued" ||
    status === "yielded" ||
    status === "loading_local_model"
  );
}

function formatActivityPhaseLabel(
  t: Translate,
  phase: TeamHubRoomBackgroundTaskActivityPhase,
): string | undefined {
  if (phase === "working") return undefined;
  if (phase === "thinking") return t(m.stateThinking);
  for (const kind of ["recovery", "review", "response", "tool"] as const) {
    const label = activityPhaseLabel(t, {
      kind,
      title: phase,
      ...(kind === "tool" ? { activityId: "phase-" } : {}),
    });
    if (label) return label;
  }
  return undefined;
}

/**
 * Compact second-line status label for the expanded background-task popover.
 * Only waiting states (queued, loading local model, or approval) show a status
 * line; running tasks keep the compact two-line title + brief layout.
 */
export function backgroundTaskPopoverStatusLabel(
  t: Translate,
  live: BackgroundTaskLiveStatus,
): string | undefined {
  switch (live.status) {
    case "pending":
    case "queued":
    case "yielded":
      return runtimeQueuedStatusLabel(t, live.queueAhead);
    case "loading_local_model":
      return t(m.loadingLocalModel);
    case "waiting_for_approval":
      return t(m.taskStatusNeedsApproval);
    case "waiting_background":
    case "running":
    default:
      return undefined;
  }
}

/** Localized live status line for task detail notices and run headers. */
export function backgroundTaskStatusLabel(
  t: Translate,
  live: BackgroundTaskLiveStatus,
): string {
  switch (live.status) {
    case "pending":
    case "queued":
    case "yielded":
      return runtimeQueuedStatusLabel(t, live.queueAhead);
    case "loading_local_model":
      return t(m.loadingLocalModel);
    case "waiting_for_approval":
      return t(m.taskStatusNeedsApproval);
    case "waiting_background":
      return t(m.stateWaitingBackground);
    case "running":
    default: {
      if (live.activityPhase) {
        const phaseLabel = formatActivityPhaseLabel(t, live.activityPhase);
        if (phaseLabel) return phaseLabel;
      }
      if (live.activityKind) {
        return toolPresentation(t, live.activityKind, undefined, undefined, {
          active: true,
        }).summary;
      }
      return t(m.taskStatusRunning);
    }
  }
}

/** Concise badge label for TaskStatusPill in detail headers. */
export function backgroundTaskStatusBadgeLabel(
  t: Translate,
  live: BackgroundTaskLiveStatus,
): string {
  switch (live.status) {
    case "pending":
    case "queued":
    case "yielded":
      return runtimeQueuedStatusLabel(t, live.queueAhead);
    case "loading_local_model":
      return t(m.loadingLocalModel);
    case "waiting_for_approval":
      return t(m.taskStatusNeedsApproval);
    case "waiting_background":
    case "running":
    default:
      return t(m.taskStatusRunning);
  }
}

/** Summarizes all active background Tasks for the floating bottom pill. */
export function backgroundTaskPillSummary(
  t: Translate,
  tasks: readonly TeamHubRoomBackgroundTask[],
): BackgroundTaskPillSummary {
  let hasRunning = false;
  let hasApproval = false;
  let hasQueued = false;
  let hasLoadingModel = false;

  for (const task of tasks) {
    const status = normalizeBackgroundTaskStatus(task.status);
    if (status === "waiting_for_approval") {
      hasApproval = true;
    } else if (
      status === "pending" ||
      status === "queued" ||
      status === "yielded"
    ) {
      hasQueued = true;
    } else if (status === "loading_local_model") {
      hasLoadingModel = true;
    } else if (status !== "waiting_background") {
      hasRunning = true;
      break;
    }
  }

  const indicator: BackgroundTaskPillIndicator = hasRunning
    ? "spinner"
    : hasApproval
      ? "approval"
      : hasQueued || hasLoadingModel
        ? "clock"
        : "spinner";
  const statusDescription = hasRunning
    ? t(m.taskStatusRunning)
    : hasApproval
      ? t(m.taskStatusNeedsApproval)
      : hasQueued
        ? t(m.taskStatusQueued)
        : hasLoadingModel
          ? t(m.loadingLocalModel)
          : t(m.taskStatusRunning);

  return {
    indicator,
    label: t(m.backgroundTasksCount, { count: tasks.length }),
    statusDescription,
  };
}
