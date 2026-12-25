import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SESSION_TRIGGER_ATTEMPTS,
  SessionTriggerMonitor,
  type SessionTriggerTarget,
} from "../../src/memory/session-triggers.js";
import { MemoryScheduler } from "../../src/memory/scheduler.js";
import {
  readSessionlyCheckpoint,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import { sessionPath } from "../../src/memory/session-source.js";
import { memoryFilePath } from "../../src/memory/paths.js";
import { filesystemMemoryTaskState } from "../../src/memory/task-state.js";
import type { MemoryScheduleConfig } from "../../src/memory/config.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";

const config: MemoryScheduleConfig = {
  weeklyDay: 1,
  timeZone: "Asia/Shanghai",
  concurrency: 4,
};
const target = (time = "10:00", id = "message_1"): SessionTriggerTarget => ({
  tenantId: "tenant_1",
  memorySubjectKey: "agent_1",
  roomId: "room_1",
  date: "2026-09-15",
  version: id,
  messageId: id,
  messageCreatedAt: `2026-09-15T${time}:00+08:00`,
  lastActivityAt: `2026-09-15T${time}:00+08:00`,
});
const at = (time: string) => new Date(`2026-09-15T${time}+08:00`);
let root: string;
let store: SessionTriggerFixture;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-triggers-"));
  store = new SessionTriggerFixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function complete(value: SessionTriggerTarget) {
  const file = memoryFilePath(
    root,
    value.memorySubjectKey,
    sessionPath(value.date, value.roomId, value.recordingId),
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "# Published Session\n");
  await writeSessionlyCheckpoint(root, {
    ...value,
    lastMessage: {
      messageId: value.messageId,
      createdAt: value.messageCreatedAt,
    },
    ...(value.recordingId ? { sourceVersion: value.version } : {}),
  });
}

function subjectWriter() {
  let tail = Promise.resolve();
  return (capture: SessionTriggerTarget) => {
    tail = tail.then(() => complete(capture));
    return tail;
  };
}

describe("source-triggered Sessionly", () => {
  it("runs once at ten idle minutes and rearms only for new messages", async () => {
    let current = target();
    const run = vi.fn(async () => complete(current));
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:09:59"));
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    await monitor.poll(at("10:10:15"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]).toBeDefined();
    current = target("10:20", "message_2");
    await monitor.poll(at("10:29:59"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    await monitor.poll(at("10:30:00"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not regenerate an hourly-completed cursor and recovers after restart", async () => {
    const current = target();
    await complete(current);
    const run = vi.fn();
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    const restarted = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await restarted.poll(at("11:10:00"));
    await restarted.idle();
    expect(run).not.toHaveBeenCalled();
  });

  it("restores pending work across midnight even when no new source is discovered", async () => {
    const current = target("23:55");
    const run = vi.fn(async () => complete(current));
    await new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]).poll(at("23:59:00"));
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [],
    );
    await restarted.poll(new Date("2026-09-16T00:05:00+08:00"));
    await restarted.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(await readSessionlyCheckpoint(root, current)).toMatchObject({
      date: "2026-09-15",
    });
  });

  it("persists backoff and retries without requiring another message", async () => {
    const current = target();
    let now = at("10:10:00");
    const failing = vi.fn<SessionTriggerMonitor["run"]>(
      async (_input, _period, _reason, ready) => {
        if (await ready?.()) throw new Error("temporary failure");
      },
    );
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      failing,
      async () => [current],
      () => now,
    );
    await monitor.poll(now);
    await monitor.idle();
    now = at("10:10:15");
    await monitor.poll(now);
    await monitor.idle();
    expect(failing).toHaveBeenCalledTimes(1);
    const run = vi.fn(async () => complete(current));
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [],
      () => now,
    );
    now = at("10:11:00");
    await restarted.poll(now);
    await restarted.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips a version after the attempt limit until new activity arrives", async () => {
    let current = target();
    let now = at("09:59:00");
    const failing = vi.fn<SessionTriggerMonitor["run"]>(
      async (_input, _period, _reason, ready) => {
        if (await ready?.()) throw new Error("still failing");
      },
    );
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      failing,
      async (_now, since) =>
        Date.parse(current.messageCreatedAt) >= Date.parse(since)
          ? [current]
          : [],
      () => now,
    );
    for (const time of [
      "09:59:00",
      "10:10:00",
      "10:11:00",
      "10:13:00",
      "10:17:00",
      "10:25:00",
      "12:00:00",
    ]) {
      now = at(time);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(failing).toHaveBeenCalledTimes(MAX_SESSION_TRIGGER_ATTEMPTS);

    current = target("12:00", "message_2");
    now = at("12:10:00");
    await monitor.poll(now);
    await monitor.idle();
    expect(failing).toHaveBeenCalledTimes(MAX_SESSION_TRIGGER_ATTEMPTS + 1);
  });

  it("retries pending downstream publication after the Session checkpoint committed", async () => {
    const current = target();
    await complete(current);
    await filesystemMemoryTaskState.markWikiPending(
      root,
      current.date,
      current.memorySubjectKey,
    );
    const run = vi.fn(async () =>
      filesystemMemoryTaskState.clearWikiPending(
        root,
        current.date,
        current.memorySubjectKey,
      ),
    );
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    await monitor.poll(at("10:10:15"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge messages arriving while the previous version is running", async () => {
    let current = target();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const run = vi.fn(async () => {
      const snapshot = { ...current };
      markStarted();
      await gate;
      await complete(snapshot);
    });
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:10:00"));
    await started;
    current = target("10:11", "message_2");
    await monitor.poll(at("10:11:00"));
    release();
    await monitor.idle();
    expect(
      (await readSessionlyCheckpoint(root, current))?.lastMessage.messageId,
    ).toBe("message_1");
    await monitor.poll(at("10:20:59"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    await monitor.poll(at("10:21:00"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("restores dispatched downstream work even after hourly CRM clears its shared marker", async () => {
    const current = target();
    let now = at("10:10:00");
    let startedAtGeneration: boolean | undefined;
    const failAfterCheckpoint = vi.fn(async () => {
      startedAtGeneration = [...store.pending.values()][0]?.started;
      await complete(current);
      await filesystemMemoryTaskState.markWikiPending(
        root,
        current.date,
        current.memorySubjectKey,
      );
      throw new Error("Wiki unavailable");
    });
    const scheduler = new MemoryScheduler(config, failAfterCheckpoint);
    const first = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, ready) =>
        scheduler.runTarget(input, period, reason, ready),
      async () => [current],
      () => now,
    );
    await first.poll(now);
    await first.idle();
    expect(startedAtGeneration).toBe(true);
    await filesystemMemoryTaskState.clearWikiPending(root, current.date);
    const run = vi.fn<SessionTriggerMonitor["run"]>(
      async (input, _period, _reason, isReady) => {
        expect(input.resumeDownstream).toBe(true);
        expect(await isReady!()).toBe(true);
      },
    );
    now = at("10:11:00");
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [current],
      () => now,
    );
    await restarted.poll(now);
    await restarted.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps generation pending until its start can be saved", async () => {
    const current = target();
    let failStart = true;
    const save = store.savePending.bind(store);
    vi.spyOn(store, "savePending").mockImplementation(async (key, pending) => {
      if (pending.started && failStart)
        throw new Error("temporary write failure");
      await save(key, pending);
    });
    const run = vi.fn(async () => complete(current));
    const scheduler = new MemoryScheduler(config, run);
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, ready) =>
        scheduler.runTarget(input, period, reason, ready),
      async () => [current],
      () => at("10:11:00"),
    );
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    expect([...store.pending.values()][0]?.attempts).toBe(0);
    failStart = false;
    await monitor.poll(at("10:11:00"));
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
    expect(store.pending.size).toBe(0);
  });

  it("keeps an unadmitted target pending when the writer rejects its dispatch", async () => {
    const current = target();
    const now = at("10:10:00");
    const rejectDispatch = vi
      .fn<SessionTriggerMonitor["run"]>()
      .mockRejectedValue(new Error("writer unavailable"));
    const first = new SessionTriggerMonitor(
      root,
      store,
      rejectDispatch,
      async () => [current],
      () => now,
    );
    await first.poll(now);
    await first.idle();
    expect(rejectDispatch).toHaveBeenCalledOnce();
    expect(await store.loadPending()).toEqual([
      { target: current, attempts: 0, nextAttemptAt: now.toISOString() },
    ]);

    const run = vi.fn(async () => complete(current));
    const scheduler = new MemoryScheduler(config, run);
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, ready) =>
        scheduler.runTarget(input, period, reason, ready),
      async () => [current],
      () => now,
    );
    await restarted.poll(now);
    await restarted.idle();
    expect(run).toHaveBeenCalledOnce();
    expect(await store.loadPending()).toEqual([]);
  });

  it("publishes independent recordings immediately when ready, without Room idle", async () => {
    const captures = ["capture_1", "capture_2"].map((recordingId) => ({
      ...target("10:00"),
      recordingId,
      version: `${recordingId}:hash`,
    }));
    const run = vi.fn(async (input) =>
      complete(
        captures.find((value) => value.recordingId === input.recordingId)!,
      ),
    );
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => captures,
    );
    await monitor.poll(at("10:00:00"));
    await monitor.idle();
    await monitor.poll(at("10:00:15"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map((call) => call[0].recordingId).sort()).toEqual([
      "capture_1",
      "capture_2",
    ]);
  });

  it("keeps pending claims but frees slots once recordings have been staged", async () => {
    const captures = Array.from({ length: 5 }, (_, i) => ({
      ...target("10:00"),
      recordingId: `capture_${i}`,
      version: `version_${i}:hash`,
    }));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const staged: string[] = [];
    const publish = subjectWriter();
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (input, _period, _reason, isReady) => {
        expect(await isReady!()).toBe(true);
        const capture = captures.find(
          (entry) => entry.recordingId === input.recordingId,
        )!;
        await publish(capture);
        staged.push(capture.recordingId);
        await blocked;
      },
      async () => captures,
    );
    try {
      await monitor.poll(at("10:00:00"));
      await vi.waitFor(() => expect(staged).toHaveLength(4));
      await filesystemMemoryTaskState.markWikiPending(
        root,
        "2026-09-15",
        "agent_1",
      );
      await monitor.poll(at("10:00:01"));
      await vi.waitFor(() => expect(staged).toHaveLength(5));
      expect(new Set(staged).size).toBe(5);
      expect(store.pending.size).toBe(5);
    } finally {
      release();
      await monitor.idle();
    }
    expect(store.pending.size).toBe(0);
    await monitor.poll(at("10:00:02"));
    await monitor.idle();
    expect(staged).toHaveLength(5);
  });

  it("bounds blocked Wiki work while continuing to stage summaries and recovers the deferred claims", async () => {
    const captures = Array.from({ length: 24 }, (_, i) => ({
      ...target("10:00"),
      recordingId: `capture_${i}`,
      version: `version_${i}:hash`,
    }));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const summaries: string[] = [];
    const publish = subjectWriter();
    const followUps: string[] = [];
    let peak = 0;
    let active = 0;
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (input, _period, _reason, isReady) => {
        expect(await isReady!()).toBe(true);
        peak = Math.max(peak, ++active);
        const capture = captures.find(
          (item) => item.recordingId === input.recordingId,
        )!;
        await publish(capture);
        summaries.push(capture.recordingId);
        if (!input.stageOnly) {
          followUps.push(capture.recordingId);
          await blocked;
        }
        active--;
      },
      async () => captures,
    );
    try {
      for (let i = 1; i <= 6; i++) {
        await monitor.poll(at("10:00:00"));
        await vi.waitFor(() => expect(summaries).toHaveLength(4 * i));
      }
      await monitor.poll(at("10:00:01"));
      expect(new Set(summaries).size).toBe(captures.length);
      expect(peak).toBeLessThanOrEqual(16);
      expect(followUps).toHaveLength(12);
      expect(store.pending.size).toBe(captures.length);
    } finally {
      release();
      await monitor.idle();
    }
    expect(store.pending.size).toBe(12);
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      async (input, _period, _reason, isReady) => {
        expect(await isReady!()).toBe(true);
        followUps.push(input.recordingId!);
      },
      async () => [],
    );
    for (let i = 0; i < 3; i++) {
      await restarted.poll(at("10:01:00"));
      await restarted.idle();
    }
    expect(store.pending.size).toBe(0);
    expect(followUps.sort()).toEqual(
      captures.map((item) => item.recordingId).sort(),
    );
  });

  it("shares the subject lane with hourly tasks and uses the resulting checkpoint", async () => {
    const current = target("09:40");
    let generations = 0;
    // Like runMemoryTask, hourly work runs each subject's share on its lane.
    const scheduler = new MemoryScheduler(config, async (task, _, lane) =>
      lane(current.memorySubjectKey, async () => {
        if (await readSessionlyCheckpoint(root, current)) return;
        generations += 1;
        await complete(current);
      }),
    );
    scheduler.runDueTasks(at("10:00:00"));
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, isReady) =>
        scheduler.runTarget(input, period, reason, isReady),
      async () => [current],
    );
    await monitor.poll(at("10:00:00"));
    await monitor.idle();
    await scheduler.idle();
    expect(generations).toBe(1);
  });

  it("rechecks Room quietness after waiting for the subject's writer, including new-day messages", async () => {
    let current = target("23:40");
    let now = at("23:50:00");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async () => complete(current));
    const scheduler = new MemoryScheduler(config, run);
    void scheduler.enqueue(() => gate, current.memorySubjectKey);
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, isReady) =>
        scheduler.runTarget(input, period, reason, isReady),
      async () => [current],
      () => now,
    );
    await monitor.poll(now);
    current = {
      ...current,
      date: "2026-09-16",
      messageId: "new_day",
      version: "new_day",
      messageCreatedAt: "2026-09-16T00:01:00+08:00",
      lastActivityAt: "2026-09-16T00:01:00+08:00",
    };
    now = new Date("2026-09-16T00:02:00+08:00");
    release();
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    now = new Date("2026-09-16T00:11:00+08:00");
    await monitor.poll(now);
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("retains the discovery watermark through a downtime longer than two days", async () => {
    const first = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async () => [],
    );
    await first.poll(at("10:00:00"));
    const load = vi
      .fn<(now: Date, since: string) => Promise<SessionTriggerTarget[]>>()
      .mockResolvedValue([]);
    const restarted = new SessionTriggerMonitor(root, store, vi.fn(), load);
    await restarted.poll(new Date("2026-09-20T10:00:00+08:00"));
    expect(load.mock.calls[0]?.[1]).toBe(at("10:00:00").toISOString());
  });

  it.each(["queued at shutdown", "readiness lookup failed"])(
    "rechecks Room activity after restart when the trigger was %s",
    async (interruption) => {
      const previous = target("23:40");
      let now = at("23:50:00");
      let recentActivity = previous.lastActivityAt;
      const load = vi.fn(async () => [
        { ...previous, lastActivityAt: recentActivity },
      ]);
      const scheduler = new MemoryScheduler(config, vi.fn());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let queued!: () => void;
      const enqueued = new Promise<void>((resolve) => {
        queued = resolve;
      });
      if (interruption === "queued at shutdown")
        void scheduler.enqueue(() => gate, previous.memorySubjectKey);
      else
        load
          .mockResolvedValueOnce([previous])
          .mockRejectedValueOnce(new Error("Room activity lookup unavailable"));
      const first = new SessionTriggerMonitor(
        root,
        store,
        (input, period, reason, ready) => {
          queued();
          return scheduler.runTarget(input, period, reason, ready);
        },
        load,
        () => now,
      );
      try {
        await first.poll(now);
        await enqueued;
        if (interruption === "readiness lookup failed") await first.idle();
        // A fresh process sees only the durable snapshot taken at interruption.
        const saved = new SessionTriggerFixture();
        saved.cursor = await store.loadCursor();
        for (const [key, value] of store.pending)
          await saved.savePending(key, value);
        const run = vi.fn();
        const restartedScheduler = new MemoryScheduler(config, run);
        const restarted = new SessionTriggerMonitor(
          root,
          saved,
          (input, period, reason, ready) =>
            restartedScheduler.runTarget(input, period, reason, ready),
          load,
          () => now,
        );
        now = new Date("2026-09-16T00:02:00+08:00");
        recentActivity = "2026-09-16T00:01:00+08:00";
        await restarted.poll(now);
        await restarted.idle();
        expect(run).not.toHaveBeenCalled();
        now = new Date("2026-09-16T00:11:00+08:00");
        await restarted.poll(now);
        await restarted.idle();
        expect(run).toHaveBeenCalledOnce();
      } finally {
        release();
        await first.idle();
      }
    },
  );
});
