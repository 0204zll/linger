import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createJsonLogger } from "@linger/service-kit/node";
import { startHttpHost } from "../../src/http-host.js";
import * as config from "../../src/memory/config.js";
import { closeMemoryDatabase } from "../../src/memory/database.js";
import { startMemoryService } from "../../src/memory/main.js";
import * as state from "../../src/memory/scheduler-state.js";
import type { MemoryCalendarState } from "../../src/memory/scheduler.js";
import * as server from "../../src/memory/server.js";
import * as tasks from "../../src/memory/tasks.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";

vi.mock("../../src/memory/database.js", () => ({
  memoryDatabase: () => async () => [],
  closeMemoryDatabase: vi.fn(async () => {}),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it("aborts an active Wiki wait and retains queued calendar work and retry budgets", async () => {
  vi.stubEnv(
    "LINGER_SECRET_SEED",
    "memory-service-shutdown-test-0123456789abcdef",
  );
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-stop-"));
  const http = await startHttpHost({ host: "127.0.0.1", port: 0 });
  vi.spyOn(config, "readMemoryConfig").mockReturnValue({
    dataRoot: root,
    serviceToken: "memory-test-token",
    schedule: { timeZone: "UTC", weeklyDay: 1, concurrency: 1 },
  });
  const date = new Date().toISOString().slice(0, 10);
  const period = date + "T00";
  const saved: MemoryCalendarState = {
    timeZone: "UTC",
    hour: Math.floor(Date.now() / 3_600_000),
    completed: [],
    failed: [],
    pending: [
      {
        input: { task: "wiki", date, concurrency: 1 },
        period,
        reason: "hourly",
        attempts: 2,
      },
      {
        input: { task: "daily", date, concurrency: 1 },
        period: date,
        reason: "daily",
        dependsOn: `wiki:${period}`,
      },
    ],
  };
  let checkpoint = saved;
  vi.spyOn(state, "openPostgresCalendarStore").mockResolvedValue({
    saved,
    save: async (next) => {
      checkpoint = structuredClone(next);
    },
  });
  vi.spyOn(state, "postgresSessionTriggerStore").mockReturnValue(
    new SessionTriggerFixture(),
  );
  const run = vi
    .spyOn(tasks, "runMemoryTask")
    .mockImplementation(async (_root, input, _steps, _state, runtime) => {
      expect(input.task).toBe("wiki");
      const signal = runtime?.signal;
      if (!signal) throw new Error("Expected a Memory shutdown signal");
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
  let role: Awaited<ReturnType<typeof startMemoryService>> | undefined;
  try {
    role = await startMemoryService({
      http,
      logger: createJsonLogger({ service: "test", write: () => {} }),
      modelCall: () => undefined,
    });
    role.started();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    role.stopping();
    await role.stop();
    role = undefined;

    expect(run).toHaveBeenCalledOnce();
    expect(
      checkpoint.pending.map(({ input, attempts }) => [input.task, attempts]),
    ).toEqual([
      ["wiki", 2],
      ["daily", undefined],
    ]);
    expect(checkpoint.failed).toEqual([]);
    expect(closeMemoryDatabase).toHaveBeenCalledOnce();
  } finally {
    await role?.stop();
    await http.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["periodic discovery checkpoint", "trigger acknowledgement"])(
  "keeps the database open until the running %s settles",
  async (work) => {
    vi.stubEnv(
      "LINGER_SECRET_SEED",
      "memory-service-shutdown-test-0123456789abcdef",
    );
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-stop-"));
    const http = await startHttpHost({ host: "127.0.0.1", port: 0 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const access = vi.fn(async () => {
      await gate;
      return vi.mocked(closeMemoryDatabase).mock.calls.length;
    });
    vi.spyOn(config, "readMemoryConfig").mockReturnValue({
      dataRoot: root,
      serviceToken: "memory-test-token",
      schedule: { timeZone: "UTC", weeklyDay: 1, concurrency: 1 },
    });
    vi.spyOn(state, "openPostgresCalendarStore").mockResolvedValue({
      saved: {
        timeZone: "UTC",
        hour: Math.floor(Date.now() / 3_600_000),
        completed: [],
        pending: [],
        failed: [],
      },
      save: async () => {},
    });
    const store = new SessionTriggerFixture();
    const mounted = vi.spyOn(server, "startMemoryServer");
    vi.spyOn(state, "postgresSessionTriggerStore").mockReturnValue(store);
    if (work === "periodic discovery checkpoint") {
      vi.spyOn(store, "saveCursor").mockImplementation(async (cursor) => {
        if (cursor.scannedAt) await access();
        store.cursor = { ...cursor };
      });
    } else {
      const date = "2026-09-15";
      const stamp = date + "T10:00:00Z";
      vi.spyOn(store, "loadPending").mockResolvedValue([
        {
          target: {
            tenantId: "tenant_1",
            memorySubjectKey: "agent_1",
            roomId: "room_1",
            date,
            version: "message_1",
            messageId: "message_1",
            messageCreatedAt: stamp,
            lastActivityAt: stamp,
          },
          started: true,
          attempts: 1,
          nextAttemptAt: "1970-01-01T00:00:00Z",
        },
      ]);
      vi.spyOn(tasks, "runMemoryTask").mockResolvedValue(undefined);
      vi.spyOn(store, "removePending").mockImplementation(async () => {
        await access();
      });
    }
    let stop: Promise<void> | undefined;
    let role: Awaited<ReturnType<typeof startMemoryService>> | undefined;
    try {
      role = await startMemoryService({
        http,
        logger: createJsonLogger({ service: "test", write: () => {} }),
        modelCall: () => undefined,
      });
      role.started();
      await vi.waitFor(() => expect(access).toHaveBeenCalledOnce());
      // Isolate the acknowledgement after all scheduled work has settled.
      if (work === "trigger acknowledgement")
        await mounted.mock.calls[0]![0].scheduler.idle();
      role.stopping();
      stop = role.stop();
      await nextTurn();
      release();
      await stop;
      expect(await access.mock.results[0]!.value).toBe(0);
      expect(closeMemoryDatabase).toHaveBeenCalledOnce();
    } finally {
      release();
      await (stop ?? role?.stop());
      await http.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
