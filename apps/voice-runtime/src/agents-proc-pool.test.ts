import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";

// The pool is internal to @livekit/agents and absent from its export map; the
// repository patch changes it, so the test loads the patched file directly.
const { ProcPool } = (await import(
  new URL("./ipc/proc_pool.js", import.meta.resolve("@livekit/agents")).href
)) as {
  ProcPool: new (
    agent: string,
    numIdleProcesses: number,
    initializeTimeout: number,
    closeTimeout: number,
    inferenceExecutor: undefined,
    memoryWarnMB: number,
    memoryLimitMB: number,
  ) => {
    warmOnlyWhenIdle: boolean;
    start(): void;
    close(): Promise<void>;
    procWatchTask(unlock: () => void): Promise<void>;
    warmedProcQueue: {
      put(entry: { proc: unknown; unlock: () => void }): Promise<void>;
    };
    launchJob(info: unknown): Promise<void>;
  };
};

function warmedProcess(isAlive: boolean) {
  return { isAlive, launchJob: vi.fn(async () => undefined) };
}

// Keep the SDK's real scheduler, queue and locks. Each fake process lives
// until the test ends its job or the pool closes its idle slot.
function startPool(warmOnlyWhenIdle: boolean) {
  const pool = new ProcPool("agent", 1, 1_000, 1_000, undefined, 0, 0);
  pool.warmOnlyWhenIdle = warmOnlyWhenIdle;
  const exits: Array<() => void> = [];
  pool.procWatchTask = async (unlock) => {
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    exits.push(exit);
    const proc = { ...warmedProcess(true), close: exit };
    await pool.warmedProcQueue.put({ proc, unlock });
    await exited;
  };
  pool.start();
  return { pool, exits };
}

describe("patched LiveKit process pool", () => {
  it("keeps a spare during a server job", async () => {
    const { pool, exits } = startPool(false);
    await pool.launchJob({});
    await setImmediate();
    expect(exits).toHaveLength(2);
    exits[0]!();
    await pool.close();
  });

  it("warms once at startup and again only after the last local job exits", async () => {
    const { pool, exits } = startPool(true);
    await setImmediate();
    expect(exits).toHaveLength(1);
    await pool.launchJob({});
    await setImmediate();
    expect(exits).toHaveLength(1);

    // New dispatches cannot wait for a previous recording to finish saving.
    await Promise.all([pool.launchJob({}), pool.launchJob({})]);
    await setImmediate();
    expect(exits).toHaveLength(3);
    exits[1]!();
    exits[0]!();
    await setImmediate();
    expect(exits).toHaveLength(3);
    exits[2]!();
    await setImmediate();
    expect(exits).toHaveLength(4);
    await pool.close();
  });

  it("does not replenish the local pool during shutdown", async () => {
    const { pool, exits } = startPool(true);
    await pool.launchJob({});
    await setImmediate();
    const closing = pool.close();
    exits[0]!();
    await closing;
    expect(exits).toHaveLength(1);
  });

  it("skips a warmed process that died while idle and releases its slot", async () => {
    const pool = new ProcPool("agent", 1, 1_000, 1_000, undefined, 0, 0);
    const dead = warmedProcess(false);
    const live = warmedProcess(true);
    const unlockDead = vi.fn();
    const unlockLive = vi.fn();
    await pool.warmedProcQueue.put({ proc: dead, unlock: unlockDead });
    await pool.warmedProcQueue.put({ proc: live, unlock: unlockLive });
    const job = { job: { id: "job" } };

    await pool.launchJob(job);

    expect(dead.launchJob).not.toHaveBeenCalled();
    expect(unlockDead).toHaveBeenCalledTimes(1);
    expect(live.launchJob).toHaveBeenCalledWith(job);
    expect(unlockLive).toHaveBeenCalledTimes(1);
  });
});
