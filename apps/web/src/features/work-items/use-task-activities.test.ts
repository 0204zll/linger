import { describe, expect, it } from "vitest";

import { taskExecutionLifecycle } from "./use-task-activities";

describe("Task execution lifecycle", () => {
  it.each([
    ["running", "active", true, false, false],
    ["waiting_for_approval", "paused", false, true, false],
    ["completed", "ended", false, false, false],
    ["idle", "ended", false, false, false],
    ["failed", "interrupted", false, false, true],
    ["canceled", "interrupted", false, false, true],
  ] as const)(
    "maps a %s execution on an active Run to %s",
    (status, lifecycle, active, paused, stopped) => {
      expect(taskExecutionLifecycle({ status }, { status: "active" })).toEqual({
        active,
        paused,
        stopped,
        lifecycle,
      });
    },
  );

  it.each(["running", "waiting_for_approval", "failed", "canceled"] as const)(
    "keeps completed Runs settled when the Task is %s",
    (status) => {
      expect(
        taskExecutionLifecycle({ status }, { status: "completed" }),
      ).toEqual({
        active: false,
        paused: false,
        stopped: false,
        lifecycle: "ended",
      });
    },
  );

  it("keeps an older aborted Run settled while its Task waits for approval", () => {
    const execution = { status: "waiting_for_approval" } as const;
    expect(
      taskExecutionLifecycle(execution, { status: "aborted" }).lifecycle,
    ).toBe("interrupted");
    expect(
      taskExecutionLifecycle(execution, {
        status: "aborted",
        stop_reason: "task_terminal",
      }).lifecycle,
    ).toBe("ended");
    expect(taskExecutionLifecycle(execution).lifecycle).toBe("paused");
    expect(
      taskExecutionLifecycle(undefined, { status: "active" }).lifecycle,
    ).toBe("active");
  });
});
