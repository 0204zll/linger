import { afterEach, describe, expect, it } from "vitest";

import type {
  TeamHubRoomBackgroundTask,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  backgroundTaskPillSummary,
  backgroundTaskPopoverStatusLabel,
  backgroundTaskStatusBadgeLabel,
  backgroundTaskStatusLabel,
} from "./background-task-status";
import {
  backgroundTaskStatusFromSummary,
  deriveTaskRunLiveStatus,
  isBackgroundTaskWaitingStatus,
  selectPrimaryActiveTaskRun,
} from "./background-task-status-derive";

function task(
  overrides: Partial<TeamHubRoomBackgroundTask> = {},
): TeamHubRoomBackgroundTask {
  return {
    id: "task-1",
    title: "Audit dependencies",
    requirement: "Inspect workspace packages.",
    created_at: "2026-10-28T14:00:00Z",
    ...overrides,
  };
}

function activeRun(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    id: "run-1",
    run_id: "run-1",
    room_id: "room-work",
    agent: { id: "agent-1", kind: "agent", display_name: "Codex" },
    status: "active",
    replied: false,
    revision: 1,
    created_at: "2026-10-28T14:00:00Z",
    updated_at: "2026-10-28T14:00:00Z",
    ...overrides,
  };
}

function record(
  ordinal: string,
  event: TeamHubRuntimePresentationEventRecord["event"],
): TeamHubRuntimePresentationEventRecord {
  return { event_ordinal: ordinal, segment_id: "run-1", event };
}

describe("background-task-status", () => {
  afterEach(resetLanguageForTest);

  it("extracts live status from background task summaries and normalizes queue_ahead", () => {
    expect(backgroundTaskStatusFromSummary(task())).toEqual({
      status: "running",
    });
    expect(
      backgroundTaskStatusFromSummary(
        task({ status: "queued", queue_ahead: 0 }),
      ),
    ).toEqual({ status: "queued" });
    expect(
      backgroundTaskStatusFromSummary(
        task({ status: "yielded", queue_ahead: 2 }),
      ),
    ).toEqual({ status: "yielded", queueAhead: 2 });
    expect(
      backgroundTaskStatusFromSummary(
        task({ status: "running", activity_phase: "prefilling_context" }),
      ),
    ).toEqual({ status: "running", activityPhase: "prefilling_context" });

    // Unknown future status values normalize safely without rendering blank labels.
    const futureLive = backgroundTaskStatusFromSummary(
      task({
        status:
          "paused_by_scheduler" as unknown as TeamHubRoomBackgroundTask["status"],
      }),
    );
    expect(futureLive).toEqual({ status: "running" });
    expect(backgroundTaskStatusLabel(translate, futureLive)).toBe("Running");
    expect(backgroundTaskStatusBadgeLabel(translate, futureLive)).toBe(
      "Running",
    );
  });

  it("selects the executing active run ahead of newer queued follow-ups, otherwise oldest queued", () => {
    const runningOlder = activeRun({
      id: "run-1",
      run_id: "run-1",
      created_at: "2026-10-28T14:00:00Z",
      queued: false,
    });
    const queuedNewer = activeRun({
      id: "run-2",
      run_id: "run-2",
      created_at: "2026-10-28T14:01:00Z",
      queued: true,
    });
    const queuedOlder = activeRun({
      id: "run-0",
      run_id: "run-0",
      created_at: "2026-10-28T13:59:00Z",
      queued: true,
    });
    // API returns active_items newest-first.
    expect(selectPrimaryActiveTaskRun([queuedNewer, runningOlder])?.id).toBe(
      "run-1",
    );
    expect(selectPrimaryActiveTaskRun([queuedNewer, queuedOlder])?.id).toBe(
      "run-0",
    );
    // Microsecond precision matches PostgreSQL timestamptz ordering even with reverse-sorted IDs.
    const earlierMicros = activeRun({
      id: "run-z",
      run_id: "run-z",
      created_at: "2026-10-28T14:00:00.001020Z",
      queued: true,
    });
    const laterMicros = activeRun({
      id: "run-a",
      run_id: "run-a",
      created_at: "2026-10-28T14:00:00.001200Z",
      queued: true,
    });
    expect(selectPrimaryActiveTaskRun([laterMicros, earlierMicros])?.id).toBe(
      "run-z",
    );
  });

  it("classifies waiting statuses distinctly from running and approval", () => {
    expect(isBackgroundTaskWaitingStatus("pending")).toBe(true);
    expect(isBackgroundTaskWaitingStatus("queued")).toBe(true);
    expect(isBackgroundTaskWaitingStatus("loading_local_model")).toBe(true);
    expect(isBackgroundTaskWaitingStatus("yielded")).toBe(true);
    expect(isBackgroundTaskWaitingStatus("waiting_background")).toBe(true);
    expect(isBackgroundTaskWaitingStatus("running")).toBe(false);
    expect(isBackgroundTaskWaitingStatus("waiting_for_approval")).toBe(false);
  });

  it("derives live status from execution, run status, and presentation events", () => {
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "waiting_for_approval" },
        runStatus: activeRun(),
        records: [record("1", { type: "status.changed", status: "working" })],
      }),
    ).toEqual({ status: "waiting_for_approval" });

    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "idle" },
        runStatus: activeRun(),
      }),
    ).toBeUndefined();

    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
      }),
    ).toEqual({ status: "pending" });

    // Pre-yield open tool activity must not mask a subsequent yielded status.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", { type: "status.changed", status: "working" }),
          record("2", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "Running tests",
          }),
          record("3", {
            type: "status.changed",
            status: "queued",
            stage: "yielded",
            queue_ahead: 2,
          }),
        ],
      }),
    ).toEqual({ status: "yielded", queueAhead: 2 });

    // Resumed activity after yield overrides the earlier yielded event.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "status.changed",
            status: "queued",
            stage: "yielded",
            queue_ahead: 1,
          }),
          record("2", { type: "status.changed", status: "working" }),
          record("3", {
            type: "activity.started",
            activity_id: "phase-1",
            kind: "response",
            title: "prefilling_context",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityPhase: "prefilling_context" });

    // Tool activity takes priority over response phase when both are open.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "activity.started",
            activity_id: "phase-1",
            kind: "response",
            title: "awaiting_model",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "tool-1",
            kind: "command",
            title: "pytest",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityKind: "command" });

    // Completing an activity or emitting a plan after yielded does not resurrect yielded.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "status.changed",
            status: "queued",
            stage: "yielded",
            queue_ahead: 2,
          }),
          record("2", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "pytest",
          }),
          record("3", {
            type: "activity.finished",
            activity_id: "cmd-1",
            outcome: "succeeded",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityPhase: "working" });

    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "status.changed",
            status: "queued",
            stage: "yielded",
            queue_ahead: 1,
          }),
          record("2", {
            type: "plan.updated",
            steps: [{ content: "Resume", status: "in_progress" }],
          }),
        ],
      }),
    ).toEqual({ status: "running", activityPhase: "working" });

    // A fresher matching fallback overrides stale cached events; mismatched active_run_id does not.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", revision: 2 }),
        publishedThroughOrdinal: "1",
        records: [record("1", { type: "status.changed", status: "working" })],
        fallback: task({
          status: "yielded",
          active_run_id: "run-1",
          event_ordinal: "2",
          queue_ahead: 1,
        }),
      }),
    ).toEqual({ status: "yielded", queueAhead: 1 });

    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-2", revision: 2 }),
        publishedThroughOrdinal: "1",
        records: [record("1", { type: "status.changed", status: "working" })],
        fallback: task({
          status: "yielded",
          active_run_id: "run-1",
          event_ordinal: "5",
          queue_ahead: 2,
        }),
      }),
    ).toEqual({ status: "running", activityPhase: "working" });

    // Finishing a pre-wait background tool during waiting_background keeps waiting_background.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "activity.started",
            activity_id: "bg-1",
            kind: "command",
            title: "bg-1",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "bg-2",
            kind: "command",
            title: "bg-2",
          }),
          record("3", {
            type: "status.changed",
            status: "waiting_background",
          }),
          record("4", {
            type: "activity.finished",
            activity_id: "bg-1",
            outcome: "succeeded",
          }),
        ],
      }),
    ).toEqual({ status: "waiting_background" });

    // Older summaries must not override newer cached events even on higher revision or refetch failure.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", revision: 3 }),
        publishedThroughOrdinal: "2",
        records: [record("2", { type: "status.changed", status: "working" })],
        fallback: task({
          status: "yielded",
          active_run_id: "run-1",
          event_ordinal: "1",
          queue_ahead: 2,
        }),
      }),
    ).toEqual({ status: "running", activityPhase: "working" });

    // A terminal stopped event matches TeamHub's running/working summary and ignores stale summaries.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", revision: 3 }),
        publishedThroughOrdinal: "3",
        records: [
          record("1", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "pytest",
          }),
          record("3", {
            type: "status.changed",
            status: "stopped",
            outcome: "completed",
          }),
        ],
        fallback: task({
          status: "yielded",
          active_run_id: "run-1",
          event_ordinal: "1",
          queue_ahead: 1,
        }),
      }),
    ).toEqual({ status: "running", activityPhase: "working" });

    // Newer working event overrides a stale runStatus.queued flag.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", queued: true, revision: 1 }),
        publishedThroughOrdinal: "2",
        records: [record("2", { type: "status.changed", status: "working" })],
      }),
    ).toEqual({ status: "running", activityPhase: "working" });

    // Queued run surfaces open prestart recovery activity and returns to queued once closed.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", queued: true }),
        records: [
          record("1", {
            type: "status.changed",
            status: "queued",
            stage: "loading_local_model",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "startup-1",
            kind: "recovery",
            title: "model_retry",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityPhase: "model_retry" });

    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", queued: true }),
        records: [
          record("1", {
            type: "status.changed",
            status: "queued",
            stage: "loading_local_model",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "startup-1",
            kind: "recovery",
            title: "model_retry",
          }),
          record("3", {
            type: "activity.finished",
            activity_id: "startup-1",
            outcome: "succeeded",
          }),
        ],
      }),
    ).toEqual({ status: "loading_local_model" });

    // A queued status.changed event omitting queue_ahead does not inherit runStatus.queue_ahead.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun({ run_id: "run-1", queued: true, queue_ahead: 3 }),
        records: [record("1", { type: "status.changed", status: "queued" })],
      }),
    ).toEqual({ status: "pending" });

    // Only phase-* tool activities map to compose_* activity phases.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "activity.started",
            activity_id: "phase-1",
            kind: "tool",
            title: "compose_read",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityPhase: "compose_read" });

    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", {
            type: "activity.started",
            activity_id: "tool-1",
            kind: "tool",
            title: "compose_read",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityKind: "tool" });

    // Stale thinking does not reappear after a later activity completes.
    expect(
      deriveTaskRunLiveStatus({
        execution: { status: "running" },
        runStatus: activeRun(),
        records: [
          record("1", { type: "status.changed", status: "thinking" }),
          record("2", {
            type: "activity.started",
            activity_id: "read-1",
            kind: "read",
            title: "Read file",
          }),
          record("3", {
            type: "activity.finished",
            activity_id: "read-1",
            outcome: "succeeded",
          }),
        ],
      }),
    ).toEqual({ status: "running", activityPhase: "working" });
  });

  it("formats status labels, badges, and pill summaries in English", () => {
    expect(
      backgroundTaskStatusLabel(translate, { status: "queued", queueAhead: 2 }),
    ).toBe("Queued · 2 ahead");
    expect(
      backgroundTaskStatusLabel(translate, {
        status: "yielded",
        queueAhead: 1,
      }),
    ).toBe("Queued · 1 ahead");
    expect(backgroundTaskStatusLabel(translate, { status: "yielded" })).toBe(
      "Queued",
    );
    expect(backgroundTaskStatusLabel(translate, { status: "pending" })).toBe(
      "Queued",
    );
    expect(
      backgroundTaskStatusLabel(translate, {
        status: "running",
        activityPhase: "prefilling_context",
      }),
    ).toBe("Prefilling your context");

    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "queued",
        queueAhead: 2,
      }),
    ).toBe("Queued · 2 ahead");
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "yielded",
        queueAhead: 1,
      }),
    ).toBe("Queued · 1 ahead");
    expect(
      backgroundTaskPopoverStatusLabel(translate, { status: "pending" }),
    ).toBe("Queued");
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "loading_local_model",
      }),
    ).toBe("Loading local model…");
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "waiting_for_approval",
      }),
    ).toBe("Needs approval");
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "running",
        activityKind: "command",
      }),
    ).toBeUndefined();
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "waiting_background",
      }),
    ).toBeUndefined();

    expect(
      backgroundTaskStatusBadgeLabel(translate, {
        status: "queued",
        queueAhead: 2,
      }),
    ).toBe("Queued · 2 ahead");
    expect(
      backgroundTaskStatusBadgeLabel(translate, {
        status: "yielded",
        queueAhead: 1,
      }),
    ).toBe("Queued · 1 ahead");
    expect(
      backgroundTaskStatusBadgeLabel(translate, {
        status: "loading_local_model",
      }),
    ).toBe("Loading local model…");
    expect(
      backgroundTaskStatusBadgeLabel(translate, {
        status: "waiting_background",
      }),
    ).toBe("Running");

    expect(
      backgroundTaskPillSummary(translate, [
        task({ status: "queued", queue_ahead: 2 }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "1 task",
      statusDescription: "Queued",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ status: "yielded", queue_ahead: 1 }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "1 task",
      statusDescription: "Queued",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ status: "running", activity_phase: "prefilling_context" }),
      ]),
    ).toEqual({
      indicator: "spinner",
      label: "1 task",
      statusDescription: "Running",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "queued", queue_ahead: 1 }),
        task({ id: "t2", status: "pending" }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "2 tasks",
      statusDescription: "Queued",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "pending" }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "1 task",
      statusDescription: "Queued",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "loading_local_model" }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "1 task",
      statusDescription: "Loading local model…",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "yielded" }),
        task({ id: "t2", status: "queued", queue_ahead: 1 }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "2 tasks",
      statusDescription: "Queued",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "running" }),
        task({ id: "t2", status: "queued", queue_ahead: 1 }),
      ]),
    ).toEqual({
      indicator: "spinner",
      label: "2 tasks",
      statusDescription: "Running",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "running" }),
        task({ id: "t2", status: "queued", queue_ahead: 1 }),
        task({ id: "t3", status: "waiting_for_approval" }),
      ]),
    ).toEqual({
      indicator: "spinner",
      label: "3 tasks",
      statusDescription: "Running",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "waiting_background" }),
        task({ id: "t2", status: "waiting_background" }),
      ]),
    ).toEqual({
      indicator: "spinner",
      label: "2 tasks",
      statusDescription: "Running",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "waiting_background" }),
        task({ id: "t2", status: "waiting_for_approval" }),
      ]),
    ).toEqual({
      indicator: "approval",
      label: "2 tasks",
      statusDescription: "Needs approval",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "waiting_background" }),
        task({ id: "t2", status: "queued", queue_ahead: 1 }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: "2 tasks",
      statusDescription: "Queued",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "queued" }),
        task({ id: "t2", status: "waiting_for_approval" }),
      ]),
    ).toEqual({
      indicator: "approval",
      label: "2 tasks",
      statusDescription: "Needs approval",
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "running" }),
        task({ id: "t2", status: "queued", queue_ahead: 1 }),
        task({ id: "t3", status: "waiting_background" }),
        task({ id: "t4", status: "waiting_for_approval" }),
      ]),
    ).toEqual({
      indicator: "spinner",
      label: "4 tasks",
      statusDescription: "Running",
    });
  });

  it("formats status labels, badges, and pill summaries in Simplified Chinese", async () => {
    await setLanguage("zh-CN");
    const m = zhCN.runtimeStatus;
    expect(
      backgroundTaskStatusLabel(translate, { status: "queued", queueAhead: 2 }),
    ).toBe(m.queuedAhead.replace("{count}", "2"));
    expect(
      backgroundTaskStatusLabel(translate, {
        status: "yielded",
        queueAhead: 1,
      }),
    ).toBe(m.queuedAhead.replace("{count}", "1"));
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "loading_local_model",
      }),
    ).toBe(m.loadingLocalModel);
    expect(
      backgroundTaskPopoverStatusLabel(translate, {
        status: "running",
        activityKind: "command",
      }),
    ).toBeUndefined();
    expect(
      backgroundTaskStatusBadgeLabel(translate, {
        status: "queued",
        queueAhead: 2,
      }),
    ).toBe(m.queuedAhead.replace("{count}", "2"));
    expect(
      backgroundTaskPillSummary(translate, [
        task({ status: "queued", queue_ahead: 2 }),
      ]),
    ).toEqual({
      indicator: "clock",
      label: m.backgroundTasksCount.other.replace("{count}", "1"),
      statusDescription: m.taskStatusQueued,
    });
    expect(
      backgroundTaskPillSummary(translate, [
        task({ id: "t1", status: "running" }),
        task({ id: "t2", status: "yielded" }),
      ]),
    ).toEqual({
      indicator: "spinner",
      label: m.backgroundTasksCount.other.replace("{count}", "2"),
      statusDescription: m.taskStatusRunning,
    });
  });
});
