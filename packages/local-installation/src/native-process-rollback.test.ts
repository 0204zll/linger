import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, onTestFinished, test, vi } from "vitest";

// The supervisor's identity is never proved, so every start fails before its
// record is kept and rolls back; the lease listing is scripted per test.
const listing = vi.hoisted(() => ({
  next: async (): Promise<Array<{ pid: number; birth: string }>> => [],
}));
vi.mock("./native-process-identity.js", async (original) => ({
  ...(await original<typeof import("./native-process-identity.js")>()),
  nativeProcessIdentity: async () => undefined,
  nativeLeaseProcesses: () => listing.next(),
}));
const { startNativeProcess } = await import("./native-process.js");

vi.setConfig({ testTimeout: 30_000 });

// A PID no test process holds; with identity unproved it is never signalled.
const leftover = { pid: 2 ** 22 + 7, birth: "linux:0:0" };

// Each listing takes longer than the whole rollback deadline, as a /proc scan
// did on a host with a load average in the thousands.
function slowListings(results: Array<typeof leftover>[]) {
  let skew = 0;
  const now = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
  let calls = 0;
  listing.next = async () => {
    skew += 60_000;
    return results[Math.min(calls++, results.length - 1)]!;
  };
  onTestFinished(() => {
    vi.restoreAllMocks();
    listing.next = async () => [];
  });
  return () => calls;
}

async function start() {
  const root = await mkdtemp(path.join(tmpdir(), "native-rollback-"));
  onTestFinished(async () => {
    try {
      execFileSync("pkill", ["-KILL", "-f", root]);
    } catch {
      // pkill exits 1 when nothing matched.
    }
    await rm(root, { recursive: true, force: true });
  });
  return startNativeProcess({
    root,
    name: "node-services",
    executable: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)", root],
    cwd: root,
    env: process.env,
  });
}

(process.platform === "win32" ? test.skip : test)(
  "a rollback whose first listing outlasts the deadline checks again before failing",
  async () => {
    const calls = slowListings([[leftover], []]);
    await expect(start()).rejects.toThrow(
      "Native node-services identity could not be verified.",
    );
    expect(calls()).toBe(2);
  },
);

(process.platform === "win32" ? test.skip : test)(
  "a rollback that still finds the lease after a kill pass past the deadline fails",
  async () => {
    const calls = slowListings([[leftover]]);
    const failure = await start().then(
      () => new Error("started"),
      (error: unknown) => error as Error,
    );
    expect(failure.message).toBe(
      "Native node-services failed to stop after identity persistence failed.",
    );
    expect((failure.cause as Error).message).toBe(
      "Native node-services identity could not be verified.",
    );
    expect(calls()).toBe(2);
  },
);
