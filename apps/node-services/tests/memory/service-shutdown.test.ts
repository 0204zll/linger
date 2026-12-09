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
