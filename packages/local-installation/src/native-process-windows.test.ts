import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parseWindowsListeners,
  windowsLeaseTree,
  type WindowsProcess,
} from "./native-process-identity.js";
import { windowsOrphans, windowsTerminationOrder } from "./native-process.js";

const lease = "a".repeat(64);
const row = (pid: number, parent: number, created: number, command = "") => ({
  pid,
  parent,
  created,
  command,
});
const inspection = (pid: number, parent: number, created: number) =>
  row(
    pid,
    parent,
    created,
    `powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference = 'Stop'\nGet-CimInstance Win32_Process | ForEach-Object { }"`,
  );

describe("windowsLeaseTree", () => {
  it("starts at the supervisor whose job carries the lease", () => {
    const tree = windowsLeaseTree(
      [
        row(10, 1, 100, `node worker.mjs C:\\x\\postgres.${lease}.job`),
        row(11, 10, 101, "postgres.exe"),
        row(12, 11, 102, "postgres.exe"),
        row(13, 1, 103, "unrelated.exe"),
      ],
      lease,
    );
    expect(tree.map((candidate) => candidate.pid)).toEqual([10, 11, 12]);
  });

  it("rejects a reused PID that is older than its claimed parent", () => {
    const tree = windowsLeaseTree(
      [
        row(10, 1, 100, `worker postgres.${lease}.job`),
        row(11, 10, 50, "stale.exe"),
      ],
      lease,
    );
    expect(tree.map((candidate) => candidate.pid)).toEqual([10]);
  });

  it("finds nothing without the lease", () => {
    expect(
      windowsLeaseTree(
        [row(10, 1, 100, `worker postgres.${"b".repeat(64)}.job`)],
        lease,
      ),
    ).toEqual([]);
  });

  it("does not count the supervisor's own process inspection as its service", () => {
    // The supervisor whose LiveKit died: only the PowerShell of its own
    // check (and that one's console host) runs under it.
    const tree = windowsLeaseTree(
      [
        row(10, 1, 100, `node native-process-worker.mjs livekit.${lease}.job`),
        inspection(20, 10, 200),
        row(
          22,
          10,
          202,
          `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine"`,
        ),
        row(21, 20, 201, "\\??\\C:\\WINDOWS\\system32\\conhost.exe 0xffffffff"),
        // Protected or exiting processes whose CreationDate was null get created=0.
        row(0, 0, 0, ""),
        row(4, 0, 0, ""),
        row(25, 10, 0, "exiting.exe"),
      ],
      lease,
    );
    expect(tree.map((candidate) => candidate.pid)).toEqual([10]);
  });
});

describe("parseWindowsListeners", () => {
  it("finds IPv4 listeners without interpreting localized states", async () => {
    const listeners = await parseWindowsListeners([
      "  TCP    127.0.0.1:55641  0.0.0.0:0  ÉCOUTE  7644",
      "  TCP    [::1]:3000      [::]:0     LISTENING   29644",
      "  TCP    127.0.0.1:3000   0.0.0.0:0  LISTENING   16588",
      "  TCP    0.0.0.0:3000     0.0.0.0:0  LISTENING   31000",
      "  TCP    0.0.0.0:5432     0.0.0.0:0  LISTENING   1632",
      "  TCP    127.0.0.1:55641  127.0.0.1:34500  ESTABLISHED  4600",
      "  TCP    192.0.2.4:2345   0.0.0.0:0  LISTENING   8000",
      "  UDP    0.0.0.0:53      *:*        1000",
      "  TCP    0.0.0.0:65536    0.0.0.0:0  LISTENING   1",
      "  TCP    0.0.0.0:65534    0.0.0.0:0  LISTENING   0",
    ]);
    expect(listeners).toEqual(
      new Map([
        [55641, 7644],
        [3000, 16588],
        [5432, 1632],
      ]),
    );
  });
});

it("ends leaves before the processes that started them", () => {
  expect(
    windowsTerminationOrder([
      row(10, 1, 100),
      row(11, 10, 101),
      row(12, 11, 102),
    ]),
  ).toEqual([12, 11, 10]);
});

describe("windowsOrphans", () => {
  const home = "C:\\Users\\Ada\\.simplexai";
  const root = `${home}\\instances\\desktop`;
  const node = `${home}\\desktop\\node\\v26.5.0\\node.exe`;
  const oldSource = `${home}\\desktop\\source\\f1e089bacd8b0bd7`;
  const newSource = `${home}\\desktop\\source\\e91b1008ba80087b`;
  const worker = (name: string, key: string) =>
    `${node} C:\\Users\\Ada\\AppData\\Local\\Programs\\Linger\\resources\\app\\dist\\installer\\native-process-worker.mjs ${root}\\native\\processes\\${name}.${key}.job`;
  const ports = { teamhub: 55640, nodeServices: 55641, web: 3000, pg: 55643 };
  const postgresLease = "c".repeat(64);
  const liveKitLease = "d".repeat(64);
  const strayLease = "e".repeat(64);
  // What WIN-10 left after the 0.1.3 setup stopped 0.1.2: its TeamHub, web
  // and node-services without their supervisors, a LiveKit supervisor whose
  // LiveKit is gone, and a PostgreSQL its supervisor still owns.
  const processes: WindowsProcess[] = [
    row(1, 0, 1, "wininit.exe"),
    row(
      500,
      1,
      50,
      `"C:\\Users\\Ada\\AppData\\Local\\Programs\\Linger\\Linger.exe"`,
    ),
    row(600, 500, 60, `${node} installer.js --home ${home} --resume`),
    row(27876, 1, 100, worker("postgres", postgresLease)),
    row(
      9324,
      27876,
      101,
      `${home}\\tools\\native\\bin\\postgres.exe -D ${root}\\native\\postgres-data`,
    ),
    row(
      9330,
      9324,
      102,
      `"${home}/tools/native/bin/postgres.exe" --forkchild="backend" 5604`,
    ),
    row(31196, 1, 110, worker("livekit", liveKitLease)),
    inspection(38584, 31196, 900),
    row(
      18248,
      42964,
      120,
      `C:\\WINDOWS\\system32\\cmd.exe /d /s /c "${oldSource}\\.simplexai-runtime\\prebuilt\\teamhub.exe"`,
    ),
    row(
      26340,
      18248,
      121,
      `${oldSource}\\.simplexai-runtime\\prebuilt\\teamhub.exe`,
    ),
    row(
      16588,
      33136,
      130,
      `${node} ${oldSource}\\.simplexai-runtime\\offline\\web\\static-host.mjs`,
    ),
    row(
      41828,
      38688,
      140,
      `${node} --conditions=linger-production ${oldSource}\\.simplexai-runtime\\offline\\node-services\\dist\\supervisor.js --compiled`,
    ),
    row(
      7644,
      41828,
      141,
      `${node} --conditions=linger-production ${oldSource}\\.simplexai-runtime\\offline\\node-services\\dist\\main.js`,
    ),
    row(7700, 1, 150, worker("web", strayLease)),
    row(42372, 13172, 160, "C:\\bench\\llama-server.exe --port 18910"),
    row(44444, 1, 170, `${newSource}\\scripts\\source-native.mjs web`),
  ];
  const listeners = new Map([
    [ports.teamhub, 26340],
    [ports.nodeServices, 7644],
    [ports.web, 16588],
    [ports.pg, 9324],
    [18910, 42372],
  ]);
  const records = [
    {
      pid: 27876,
      birth: "win32:27876:100",
      lease: postgresLease,
    },
    { pid: 31196, birth: "win32:31196:110", lease: liveKitLease },
  ];
  const options = {
    root,
    ports: Object.values(ports),
    paths: [home, root, newSource],
    self: 600,
  };

  it("finds what an earlier release left running, deepest first", () => {
    const order = windowsOrphans({ processes, listeners }, records, options);
    // LiveKit's supervisor without LiveKit; a supervisor no record holds.
    expect(order).toEqual(
      expect.arrayContaining([31196, 7700, 26340, 18248, 16588, 7644, 41828]),
    );
    expect(order.indexOf(26340)).toBeLessThan(order.indexOf(18248));
    expect(order.indexOf(7644)).toBeLessThan(order.indexOf(41828));
    // The stale supervisor's inspection ends with it.
    expect(order.indexOf(38584)).toBeLessThan(order.indexOf(31196));
    // The serving PostgreSQL tree, another program on its own port, a
    // process on no port, and the running installer stay.
    for (const kept of [27876, 9324, 9330, 42372, 44444, 600, 500])
      expect(order).not.toContain(kept);
  });

  it("leaves a program outside this installation alone, even on its port", () => {
    const order = windowsOrphans(
      {
        processes: [...processes, row(8080, 1, 180, "C:\\tools\\other.exe")],
        listeners: new Map([[ports.web, 8080]]),
      },
      records,
      options,
    );
    expect(order).not.toContain(8080);
  });

  it("never ends this process or what started it", () => {
    // The installer itself runs from the home and could hold a port.
    const order = windowsOrphans(
      { processes, listeners: new Map([[ports.web, 600]]) },
      [],
      options,
    );
    expect(order).not.toContain(600);
    expect(order).not.toContain(500);
  });

  it("leaves a serving supervisor's tree to its own stop", () => {
    const order = windowsOrphans(
      {
        processes: [
          row(31196, 1, 110, worker("livekit", liveKitLease)),
          row(
            31668,
            31196,
            111,
            `${home}\\tools\\native\\bin\\livekit-server.exe`,
          ),
        ],
        listeners: new Map([[7880, 31668]]),
      },
      [records[1]!],
      { ...options, ports: [7880] },
    );
    expect(order).toEqual([]);
  });
});

describe("native-process-worker Windows stop_requested fast exit", () => {
  async function runSimulatedWin32Worker(options: {
    name: string;
    withStopFile: boolean;
    restart?: {
      delaysMs: number[];
      windowMs: number;
      limit: number;
      armAfterMs: number;
    };
  }) {
    const root = await mkdtemp(path.join(tmpdir(), "worker-win32-"));
    try {
      const processesDir = path.join(root, "native", "processes");
      const logsDir = path.join(root, "native", "logs");
      await mkdir(processesDir, { recursive: true, mode: 0o700 });
      await mkdir(logsDir, { recursive: true, mode: 0o700 });
      const jobFile = path.join(processesDir, `${options.name}.${lease}.job`);
      const stopFile = path.join(processesDir, `${options.name}.${lease}.stop`);
      const logFile = path.join(logsDir, `${options.name}.log`);
      const probeFile = path.join(root, "lease-probe.log");
      await writeFile(
        jobFile,
        JSON.stringify({
          name: options.name,
          executable: process.execPath,
          args: ["-e", "setTimeout(() => process.exit(0), 25)"],
          cwd: root,
          env: {
            PATH: process.env.PATH ?? "",
            LINGER_NATIVE_PROCESS_LEASE: lease,
          },
          ...(options.restart ? { restart: options.restart } : {}),
          log: logFile,
          redactions: [],
        }),
        { mode: 0o600 },
      );
      if (options.withStopFile) {
        await writeFile(stopFile, "", { mode: 0o600 });
      }
      const workerUrl = new URL("./native-process-worker.mjs", import.meta.url)
        .href;
      const identityUrl = new URL(
        "./native-process-identity.ts",
        import.meta.url,
      ).href;
      const harness = `
        import { registerHooks } from "node:module";
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        const identityUrl = ${JSON.stringify(identityUrl)};
        const probeFile = ${JSON.stringify(probeFile)};
        registerHooks({
          load(url, context, nextLoad) {
            if (url === identityUrl) {
              return {
                format: "module",
                shortCircuit: true,
                source: \`
                  import { appendFileSync } from "node:fs";
                  export async function nativeLeaseProcesses() {
                    appendFileSync(\${JSON.stringify(probeFile)}, "checked\\\\n");
                    return [];
                  }
                  export async function nativeProcessIdentity() {
                    return undefined;
                  }
                \`,
              };
            }
            return nextLoad(url, context);
          },
        });
        process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(workerUrl))}, ${JSON.stringify(jobFile)}];
        await import(${JSON.stringify(workerUrl)});
      `;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", harness],
        {
          env: {
            ...process.env,
            LINGER_NATIVE_PROCESS_LEASE: lease,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      const log = await readFile(logFile, "utf8").catch(() => "");
      const probe = await readFile(probeFile, "utf8").catch(() => "");
      return { code, stderr, log, leaseChecked: probe.length > 0 };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("skips nativeLeaseProcesses on win32 when .stop is present for supervised services", async () => {
    const result = await runSimulatedWin32Worker({
      name: "web",
      withStopFile: true,
      restart: { delaysMs: [100], windowMs: 10_000, limit: 3, armAfterMs: 0 },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.log).toContain("restart=no reason=stop_requested");
    expect(result.leaseChecked).toBe(false);
  });

  it("skips nativeLeaseProcesses on win32 when .stop is present for unsupervised services", async () => {
    const result = await runSimulatedWin32Worker({
      name: "postgres",
      withStopFile: true,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.log).toContain("restart=no reason=not_supervised");
    expect(result.leaseChecked).toBe(false);
  });

  it("runs nativeLeaseProcesses on win32 when exiting without a .stop file", async () => {
    const result = await runSimulatedWin32Worker({
      name: "postgres",
      withStopFile: false,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.log).toContain("restart=no reason=not_supervised");
    expect(result.leaseChecked).toBe(true);
  });

  it("stops a live win32 child via stopPoll and does not restart when .stop is removed mid-shutdown", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "worker-win32-poll-"));
    try {
      const processesDir = path.join(root, "native", "processes");
      const logsDir = path.join(root, "native", "logs");
      await mkdir(processesDir, { recursive: true, mode: 0o700 });
      await mkdir(logsDir, { recursive: true, mode: 0o700 });
      const jobFile = path.join(processesDir, `web.${lease}.job`);
      const stopFile = path.join(processesDir, `web.${lease}.stop`);
      const logFile = path.join(logsDir, "web.log");
      const probeFile = path.join(root, "lease-probe.log");
      // Keep the child alive until signaled; on POSIX wait briefly until the
      // test removes `.stop` so exit settles after `.stop` disappears.
      const childScript = `
        const fs = require("node:fs");
        const stopFile = ${JSON.stringify(stopFile)};
        process.on("SIGTERM", () => {
          const deadline = Date.now() + 2000;
          const wait = () => {
            if (!fs.existsSync(stopFile) || Date.now() >= deadline) process.exit(0);
            setTimeout(wait, 20);
          };
          wait();
        });
        setTimeout(() => process.exit(0), 10000);
      `;
      await writeFile(
        jobFile,
        JSON.stringify({
          name: "web",
          executable: process.execPath,
          args: ["-e", childScript],
          cwd: root,
          env: {
            PATH: process.env.PATH ?? "",
            LINGER_NATIVE_PROCESS_LEASE: lease,
          },
          restart: {
            delaysMs: [50],
            windowMs: 10_000,
            limit: 3,
            armAfterMs: 0,
          },
          log: logFile,
          redactions: [],
        }),
        { mode: 0o600 },
      );
      const workerUrl = new URL("./native-process-worker.mjs", import.meta.url)
        .href;
      const identityUrl = new URL(
        "./native-process-identity.ts",
        import.meta.url,
      ).href;
      const harness = `
        import { registerHooks } from "node:module";
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        const identityUrl = ${JSON.stringify(identityUrl)};
        const probeFile = ${JSON.stringify(probeFile)};
        registerHooks({
          load(url, context, nextLoad) {
            if (url === identityUrl) {
              return {
                format: "module",
                shortCircuit: true,
                source: \`
                  import { appendFileSync } from "node:fs";
                  export async function nativeLeaseProcesses() {
                    appendFileSync(\${JSON.stringify(probeFile)}, "checked\\\\n");
                    return [];
                  }
                  export async function nativeProcessIdentity() {
                    return undefined;
                  }
                \`,
              };
            }
            return nextLoad(url, context);
          },
        });
        process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(workerUrl))}, ${JSON.stringify(jobFile)}];
        await import(${JSON.stringify(workerUrl)});
      `;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", harness],
        {
          env: {
            ...process.env,
            LINGER_NATIVE_PROCESS_LEASE: lease,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const waitForLog = async (needle: string) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const text = await readFile(logFile, "utf8").catch(() => "");
          if (text.includes(needle)) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`Timed out waiting for log entry: ${needle}`);
      };
      await waitForLog("started pid=");
      await writeFile(stopFile, "", { mode: 0o600 });
      await waitForLog("reason=stop_requested");
      await rm(stopFile, { force: true });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      const log = await readFile(logFile, "utf8");
      const probe = await readFile(probeFile, "utf8").catch(() => "");
      expect(code, stderr).toBe(0);
      expect(log).toContain("stopping pid=");
      expect(log).toContain("restart=no reason=stop_requested");
      expect(log).not.toContain("restarting_in_ms");
      expect(probe).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  async function spawnSimulatedWin32LiveWorker(options: {
    name: string;
    childScript: string;
  }) {
    const root = await mkdtemp(path.join(tmpdir(), "worker-win32-live-"));
    const processesDir = path.join(root, "native", "processes");
    const logsDir = path.join(root, "native", "logs");
    await mkdir(processesDir, { recursive: true, mode: 0o700 });
    await mkdir(logsDir, { recursive: true, mode: 0o700 });
    const jobFile = path.join(processesDir, `${options.name}.${lease}.job`);
    const stopFile = path.join(processesDir, `${options.name}.${lease}.stop`);
    const logFile = path.join(logsDir, `${options.name}.log`);
    await writeFile(
      jobFile,
      JSON.stringify({
        name: options.name,
        executable: process.execPath,
        args: ["-e", options.childScript],
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          LINGER_NATIVE_PROCESS_LEASE: lease,
        },
        restart: {
          delaysMs: [50],
          windowMs: 10_000,
          limit: 3,
          armAfterMs: 0,
        },
        log: logFile,
        redactions: [],
      }),
      { mode: 0o600 },
    );
    const workerUrl = new URL("./native-process-worker.mjs", import.meta.url)
      .href;
    const identityUrl = new URL("./native-process-identity.ts", import.meta.url)
      .href;
    const harness = `
      import { registerHooks } from "node:module";
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const identityUrl = ${JSON.stringify(identityUrl)};
      registerHooks({
        load(url, context, nextLoad) {
          if (url === identityUrl) {
            return {
              format: "module",
              shortCircuit: true,
              source: \`
                export async function nativeLeaseProcesses() { return []; }
                export async function nativeProcessIdentity() { return undefined; }
              \`,
            };
          }
          return nextLoad(url, context);
        },
      });
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(workerUrl))}, ${JSON.stringify(jobFile)}];
      await import(${JSON.stringify(workerUrl)});
    `;
    const worker = spawn(
      process.execPath,
      ["--input-type=module", "-e", harness],
      {
        env: {
          ...process.env,
          LINGER_NATIVE_PROCESS_LEASE: lease,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    worker.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const waitForLog = async (
      predicate: (text: string) => boolean,
      label: string,
    ) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const text = await readFile(logFile, "utf8").catch(() => "");
        if (predicate(text)) return text;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for log condition: ${label}`);
    };
    const exited = new Promise<number | null>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("close", resolve);
    });
    return {
      root,
      stopFile,
      logFile,
      worker,
      exited,
      getStderr: () => stderr,
      waitForLog,
    };
  }

  it.skipIf(process.platform === "win32")(
    "exits after bounded stdio drain when a grandchild keeps stdout/stderr open during stop_requested",
    async () => {
      const pidFile = path.join(
        tmpdir(),
        `worker-win32-grandchild-${Date.now()}-${Math.random().toString(16).slice(2)}.pid`,
      );
      const childScript = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        detached: true,
        stdio: ["ignore", 1, 2],
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
      holder.unref();
      console.log("grandchild-ready");
      process.on("SIGTERM", () => process.exit(0));
      setTimeout(() => process.exit(0), 15000);
    `;
      const ctx = await spawnSimulatedWin32LiveWorker({
        name: "postgres",
        childScript,
      });
      try {
        await ctx.waitForLog(
          (text) => text.includes("grandchild-ready"),
          "grandchild-ready",
        );
        await writeFile(ctx.stopFile, "", { mode: 0o600 });
        const code = await Promise.race([
          ctx.exited,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("Supervisor hung on inherited pipe")),
              4_500,
            ),
          ),
        ]);
        const log = await readFile(ctx.logFile, "utf8");
        expect(code, ctx.getStderr()).toBe(0);
        expect(log).toContain("stdio drain timeout after exit pid=");
        expect(log).toContain("restart=no reason=stop_requested");
      } finally {
        const rawPid = await readFile(pidFile, "utf8").catch(() => "");
        const holderPid = Number.parseInt(rawPid.trim(), 10);
        if (Number.isSafeInteger(holderPid) && holderPid > 0) {
          try {
            process.kill(holderPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
        await rm(pidFile, { force: true });
        try {
          ctx.worker.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await rm(ctx.root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "exits when .stop arrives after child already exited with a grandchild holding pipes",
    async () => {
      const pidFile = path.join(
        tmpdir(),
        `worker-win32-postexit-${Date.now()}-${Math.random().toString(16).slice(2)}.pid`,
      );
      const childScript = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        detached: true,
        stdio: ["ignore", 1, 2],
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
      holder.unref();
      console.log("exiting-now");
      process.exit(1);
    `;
      const ctx = await spawnSimulatedWin32LiveWorker({
        name: "postgres",
        childScript,
      });
      try {
        const initialLog = await ctx.waitForLog(
          (text) =>
            text.includes("exiting-now") && /started pid=\d+/.test(text),
          "exiting-now",
        );
        const childPidMatch = /started pid=(\d+)/.exec(initialLog);
        expect(childPidMatch).not.toBeNull();
        const childPid = Number.parseInt(childPidMatch![1]!, 10);
        const reapDeadline = Date.now() + 4_000;
        while (Date.now() < reapDeadline) {
          try {
            process.kill(childPid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(() => process.kill(childPid, 0)).toThrow();
        await writeFile(ctx.stopFile, "", { mode: 0o600 });
        const code = await Promise.race([
          ctx.exited,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("Supervisor hung after post-exit .stop")),
              4_500,
            ),
          ),
        ]);
        const log = await readFile(ctx.logFile, "utf8");
        expect(code, ctx.getStderr()).toBe(0);
        expect(log).toContain("stdio drain timeout after exit pid=");
        expect(log).toContain("restart=no reason=stop_requested");
        expect(log).not.toContain("stopping pid=");
      } finally {
        const rawPid = await readFile(pidFile, "utf8").catch(() => "");
        const holderPid = Number.parseInt(rawPid.trim(), 10);
        if (Number.isSafeInteger(holderPid) && holderPid > 0) {
          try {
            process.kill(holderPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
        await rm(pidFile, { force: true });
        try {
          ctx.worker.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await rm(ctx.root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "retries stopping a live win32 child when .stop is removed and rewritten on retry",
    async () => {
      const childScript = `
      let terms = 0;
      process.on("SIGTERM", () => {
        terms += 1;
        console.log("sigterm-" + terms);
        if (terms >= 2) process.exit(0);
      });
      console.log("child-ready");
      setTimeout(() => process.exit(0), 15000);
    `;
      const ctx = await spawnSimulatedWin32LiveWorker({
        name: "postgres",
        childScript,
      });
      try {
        await ctx.waitForLog(
          (text) => text.includes("child-ready"),
          "child-ready",
        );
        // First stop attempt: child ignores SIGTERM, then caller deletes `.stop` on timeout.
        await writeFile(ctx.stopFile, "", { mode: 0o600 });
        await ctx.waitForLog((text) => text.includes("sigterm-1"), "sigterm-1");
        await rm(ctx.stopFile, { force: true });
        // Wait at least one 250ms poll interval so the supervisor observes `.stop` absence.
        await new Promise((resolve) => setTimeout(resolve, 350));

        // Retry: caller writes `.stop` again; supervisor must re-attempt immediately.
        await writeFile(ctx.stopFile, "", { mode: 0o600 });
        const code = await Promise.race([
          ctx.exited,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("Supervisor ignored retried .stop")),
              4_500,
            ),
          ),
        ]);
        const log = await readFile(ctx.logFile, "utf8");
        const stopAttempts = (log.match(/stopping pid=/g) ?? []).length;
        expect(code, ctx.getStderr()).toBe(0);
        expect(stopAttempts).toBeGreaterThanOrEqual(2);
        expect(log).toContain("sigterm-2");
        expect(log).toContain("restart=no reason=stop_requested");
      } finally {
        try {
          ctx.worker.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await rm(ctx.root, { recursive: true, force: true });
      }
    },
  );
});
