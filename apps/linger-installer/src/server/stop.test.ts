import { afterEach, expect, test, vi } from "vitest";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { parseInstallerArguments } from "../main.js";
import { launchInstaller } from "./launch.js";
import { privateDirectory, privateWrite } from "./storage.js";
import {
  resolveBundledDesktopDaemonExecutable,
  stopDesktopInstallation,
  stopDiagnosticsHome,
  type StopDependencies,
} from "./stop.js";

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});

const home = async () => {
  const value = await mkdtemp(path.join(tmpdir(), "installer-stop-"));
  clean.push(() => rm(value, { recursive: true, force: true }));
  return value;
};
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );
const options = (value: string) => ({
  home: value,
  instanceName: "desktop",
  signal: AbortSignal.timeout(10_000),
  log: () => {},
});
const instance = (root: string) =>
  ({ name: "desktop", root }) as unknown as NonNullable<
    Awaited<ReturnType<NonNullable<StopDependencies["load"]>>>
  >;

test("the uninstall stop needs only the instance", () => {
  expect(
    parseInstallerArguments(["--instance", "desktop", "--stop"]),
  ).toMatchObject({ stop: true, instanceName: "desktop" });
  expect(() => parseInstallerArguments(["--stop"])).toThrow(/instance/);
});

test("the stop command accepts repeatable --extra-home and rejects it without --stop", () => {
  expect(
    parseInstallerArguments([
      "--instance",
      "desktop",
      "--stop",
      "--extra-home",
      "/tmp/custom-one",
      "--extra-home",
      "/tmp/custom-two",
    ]),
  ).toMatchObject({
    stop: true,
    instanceName: "desktop",
    extraHomes: [
      path.resolve("/tmp/custom-one"),
      path.resolve("/tmp/custom-two"),
    ],
  });
  expect(() =>
    parseInstallerArguments([
      "--source-repo",
      "/tmp/repo",
      "--extra-home",
      "/tmp/custom-one",
    ]),
  ).toThrow(/--extra-home requires --stop/);
});

test("the stop command accepts --skip-localmodels and --daemon-state-dir, and setup accepts --daemon-state-dir", () => {
  expect(
    parseInstallerArguments([
      "--instance",
      "desktop",
      "--stop",
      "--skip-localmodels",
      "--daemon-state-dir",
      "/tmp/daemon/state",
    ]),
  ).toMatchObject({
    stop: true,
    instanceName: "desktop",
    skipLocalModels: true,
    daemonStateDirectory: path.resolve("/tmp/daemon/state"),
  });
  expect(() =>
    parseInstallerArguments([
      "--source-repo",
      "/tmp/repo",
      "--skip-localmodels",
    ]),
  ).toThrow(/--skip-localmodels requires --stop/);
  expect(
    parseInstallerArguments([
      "--source-repo",
      "/tmp/repo",
      "--daemon-state-dir",
      "/tmp/daemon/state",
    ]),
  ).toMatchObject({
    daemonStateDirectory: path.resolve("/tmp/daemon/state"),
  });
});

test("stops the desktop's manager while a job runs, then the instance's services", async () => {
  const value = await home();
  let cancelled = false;
  const manager = await launchInstaller({
    home: value,
    sourceRepo: "/source/one",
    externalComputer: true,
    instanceName: "desktop",
    noOpen: true,
    dependencies: {
      run: async (_input: unknown, signal: AbortSignal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        cancelled = true;
        return { state: "cancelled", code: 130, message: "Cancelled" };
      },
    },
  });
  clean.push(manager.close);
  const session = await fetch(`${manager.origin}/api/session`, {
    method: "POST",
    headers: { Origin: manager.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: manager.bootstrapToken }),
  });
  const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  await fetch(`${manager.origin}/api/jobs`, {
    method: "POST",
    headers: {
      Origin: manager.origin,
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify({ instance: "desktop" }),
  });
  const stopped: string[] = [];
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async (target) => {
      stopped.push(target.root);
    },
  });
  expect(outcome.failed).toEqual([]);
  await manager.closed;
  expect(cancelled).toBe(true);
  expect(await exists(path.join(value, "installer/session.json"))).toBe(false);
  expect(stopped).toEqual([path.join(value, "instances/desktop")]);
});

test("leaves a manager the person opened for another installation", async () => {
  const value = await home();
  const manager = await launchInstaller({
    home: value,
    sourceRepo: "/source/one",
    instanceName: "default",
    noOpen: true,
  });
  clean.push(manager.close);
  const outcome = await stopDesktopInstallation(options(value), {
    load: async () => undefined,
  });
  expect(outcome.failed).toEqual([]);
  expect(await exists(path.join(value, "installer/session.json"))).toBe(true);
});

test("an uninstall with nothing running or installed stops nothing", async () => {
  const value = await home();
  // The session of a manager that ended without removing it.
  await privateDirectory(path.join(value, "installer"));
  await privateWrite(path.join(value, "installer/session.json"), {
    origin: "http://127.0.0.1:9",
    controlToken: "x".repeat(43),
    externalComputer: true,
    instanceName: "desktop",
  });
  const stopInstance = vi.fn(async () => {});
  const outcome = await stopDesktopInstallation(options(value), {
    load: async () => undefined,
    stopInstance,
    fetch: (async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: { code: "ECONNREFUSED" },
      });
    }) as typeof fetch,
  });
  expect(outcome.failed).toEqual([]);
  expect(stopInstance).not.toHaveBeenCalled();
});

test("stops the services even when the manager refuses to stop", async () => {
  const value = await home();
  // An earlier release's manager, or another server on a stale session's port.
  await privateDirectory(path.join(value, "installer"));
  await privateWrite(path.join(value, "installer/session.json"), {
    origin: "http://127.0.0.1:9",
    controlToken: "x".repeat(43),
    externalComputer: true,
    instanceName: "desktop",
  });
  const stopped: string[] = [];
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async (target) => {
      stopped.push(target.root);
    },
    fetch: (async () => new Response("", { status: 404 })) as typeof fetch,
  });
  expect(stopped).toEqual([path.join(value, "instances/desktop")]);
  expect(outcome.failed).toEqual([
    { home: value, message: "The installation manager refused (404)." },
  ]);
});

test("also stops the installation in the location chosen under Customize, even when another fails", async () => {
  const value = await home();
  const custom = await home();
  await mkdir(path.join(value, "desktop"), { recursive: true });
  await writeFile(
    path.join(value, "desktop/local-server.json"),
    JSON.stringify({
      home: custom,
      repo: "/r",
      origin: "http://localhost:3000",
    }),
  );
  const stopped: string[] = [];
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(at!),
    stopInstance: async (target) => {
      if (target.root === value)
        throw new Error("Native postgres still has live descendants");
      stopped.push(target.root);
    },
  });
  expect(stopped).toEqual([custom]);
  expect(outcome.failed).toEqual([
    { home: value, message: "Native postgres still has live descendants" },
  ]);
});

test("gives up on a stop that does not finish in time", async () => {
  const value = await home();
  const controller = new AbortController();
  const outcome = await stopDesktopInstallation(
    { ...options(value), signal: controller.signal },
    {
      load: async ({ home: at }) => instance(at!),
      stopInstance: (_target, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          controller.abort(new Error("The stop timed out"));
        }),
    },
  );
  expect(outcome.failed).toEqual([
    { home: value, message: "The stop timed out" },
  ]);
});

test("stops the local models in every home, even where the services did not stop", async () => {
  const value = await home();
  const custom = await home();
  await mkdir(path.join(value, "desktop"), { recursive: true });
  await writeFile(
    path.join(value, "desktop/local-server.json"),
    JSON.stringify({ home: custom }),
  );
  const models: string[] = [];
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(at!),
    stopInstance: async (target) => {
      if (target.root === value) throw new Error("services still running");
    },
    stopModels: async (at) => {
      models.push(at);
      if (at === custom)
        throw new Error("localmodels stack down: gateway still running");
    },
  });
  expect(models).toEqual([value, custom]);
  expect(outcome.failed).toEqual([
    { home: value, message: "services still running" },
    { home: custom, message: "localmodels stack down: gateway still running" },
  ]);
});

test("also stops extraHomes passed explicitly before desktop/local-server.json exists", async () => {
  const value = await home();
  const custom = await home();
  const stoppedInstances: string[] = [];
  const stoppedModels: string[] = [];
  const outcome = await stopDesktopInstallation(
    { ...options(value), extraHomes: [custom, custom, value] },
    {
      load: async ({ home: at }) => instance(at!),
      stopInstance: async (target) => {
        stoppedInstances.push(target.root);
      },
      stopModels: async (at) => {
        stoppedModels.push(at);
      },
    },
  );
  expect(outcome.failed).toEqual([]);
  expect(stoppedInstances).toEqual([value, custom]);
  expect(stoppedModels).toEqual([value, custom]);
});

test("skips the localmodels stage when skipLocalModels is true", async () => {
  const value = await home();
  const stopModels = vi.fn(async () => undefined);
  const logs: string[] = [];
  const outcome = await stopDesktopInstallation(
    {
      ...options(value),
      skipLocalModels: true,
      log: (message) => logs.push(message),
    },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {},
      stopModels,
    },
  );
  expect(outcome.failed).toEqual([]);
  expect(stopModels).not.toHaveBeenCalled();
  expect(logs.at(-1)).toMatch(
    /^Stop timings \(s\): manager [\d.]+, services [\d.]+\.$/,
  );
});

test("does not create operation.sqlite and forwards daemonStateDirectory and daemonExecutable to stopModels", async () => {
  const value = await home();
  await mkdir(path.join(value, "runtime/localmodels"), { recursive: true });
  const daemonStateDirectory = path.join(value, "computer", "state");
  const received: unknown[] = [];
  const outcome = await stopDesktopInstallation(
    { ...options(value), daemonStateDirectory },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {},
      resolveDaemonExecutable: () => "/bin/linger-computer-daemon",
      stopModels: async (_at, stopOptions) => {
        received.push(stopOptions);
      },
    },
  );
  expect(outcome.failed).toEqual([]);
  expect(received).toEqual([
    expect.objectContaining({
      daemonStateDirectory,
      daemonExecutable: "/bin/linger-computer-daemon",
    }),
  ]);
  expect(
    await exists(path.join(value, "runtime/localmodels/operation.sqlite")),
  ).toBe(false);
});

test("passes options.log to stopInstance and logs durations for manager, services, and localmodels stages", async () => {
  const value = await home();
  const logs: string[] = [];
  const receivedLog = vi.fn();
  const outcome = await stopDesktopInstallation(
    { ...options(value), log: (message) => logs.push(message) },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async (_target, _signal, stopOptions) => {
        stopOptions?.log?.("Stopped native web in 0.1s.");
        receivedLog(stopOptions?.log);
      },
      stopModels: async () => {
        throw new Error("localmodels stack down: timeout");
      },
    },
  );
  expect(receivedLog).toHaveBeenCalledWith(expect.any(Function));
  expect(outcome.failed).toEqual([
    { home: value, message: "localmodels stack down: timeout" },
  ]);
  expect(logs).toContain("Stopped native web in 0.1s.");
  expect(logs).toContainEqual(
    expect.stringMatching(/^Stop stage manager completed in [\d.]+s\.$/),
  );
  expect(logs).toContainEqual(
    expect.stringMatching(/^Stop stage services completed in [\d.]+s\.$/),
  );
  expect(logs).toContainEqual(
    expect.stringMatching(/^Stop stage localmodels failed after [\d.]+s\.$/),
  );
  expect(logs.at(-1)).toMatch(
    /^Stop timings \(s\): manager [\d.]+, services [\d.]+, localmodels [\d.]+\.$/,
  );
});

test("passes bounded lock-wait options to stopInstance without creating operation.sqlite", async () => {
  const value = await home();
  await mkdir(path.join(value, "runtime/model-services"), { recursive: true });
  let receivedLock: unknown;
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async (_target, _signal, stopOptions) => {
      receivedLock = stopOptions?.lock;
    },
    stopModels: async () => undefined,
  });
  expect(receivedLock).toEqual(
    expect.objectContaining({
      waitMs: 3_000,
      retryMs: 200,
      signal: expect.any(AbortSignal),
    }),
  );
  expect(
    await exists(path.join(value, "runtime/localmodels/operation.sqlite")),
  ).toBe(false);
  expect(outcome.failed).toEqual([]);
});

test("forwards deadlineAt to stopModels", async () => {
  const value = await home();
  const deadlineAt = Date.now() + 45_000;
  let receivedDeadlineAt: number | undefined;
  const outcome = await stopDesktopInstallation(
    { ...options(value), deadlineAt },
    {
      load: async () => undefined,
      stopModels: async (_home, stopOptions) => {
        receivedDeadlineAt = stopOptions.deadlineAt;
      },
    },
  );
  expect(outcome.failed).toEqual([]);
  expect(receivedDeadlineAt).toBe(deadlineAt);
});

test("stops orphaned Windows cua-driver.exe under appDir without touching other processes", async () => {
  const value = await home();
  const appDir = "C:\\Program Files\\Linger";
  const killed: number[] = [];
  const logs: string[] = [];
  const outcome = await stopDesktopInstallation(
    { ...options(value), appDir, log: (line) => logs.push(line) },
    {
      load: async () => undefined,
      stopModels: async () => {},
      listWindowsProcesses: async () => [
        {
          pid: 5100,
          parent: 1,
          created: 100,
          command: `"${appDir}\\resources\\cli\\computer-tools\\cua\\cua-driver.exe" mcp --direct`,
        },
        {
          pid: 5101,
          parent: 1,
          created: 100,
          command: `${appDir}\\resources\\cli\\computer-tools\\cua\\cua-driver.exe mcp --direct`,
        },
        {
          pid: 5150,
          parent: 1,
          created: 101,
          command: `powershell.exe -Command "${appDir}\\resources\\cli\\computer-tools\\cua\\cua-driver.exe"`,
        },
        {
          pid: 5200,
          parent: 1,
          created: 101,
          command: '"C:\\Other\\cua-driver.exe" mcp --direct',
        },
      ],
      killProcess: (pid) => {
        killed.push(pid);
      },
    },
  );
  expect(outcome.failed).toEqual([]);
  expect(killed).toEqual([5100, 5101]);
  expect(logs).toContain("Stopped orphaned cua-driver.exe (PID 5100).");
  expect(logs).toContain("Stopped orphaned cua-driver.exe (PID 5101).");
});

test("stopDiagnosticsHome prefers the recorded or active custom home over an unused default home", async () => {
  const defaultHome = await home();
  const customHome = await home();

  expect(await stopDiagnosticsHome(defaultHome)).toBe(defaultHome);
  expect(await stopDiagnosticsHome(defaultHome, [customHome])).toBe(
    path.resolve(customHome),
  );

  await mkdir(path.join(defaultHome, "desktop"), { recursive: true });
  await writeFile(
    path.join(defaultHome, "desktop", "local-server.json"),
    JSON.stringify({ home: customHome }),
  );
  expect(await stopDiagnosticsHome(defaultHome)).toBe(path.resolve(customHome));
});

test("resolves sibling bundled desktop daemon beside execPath for uninstall/replacement stop", async () => {
  const appRoot = await home();
  const exePath = path.join(appRoot, "Linger");
  const bundledDaemon = path.join(
    appRoot,
    "resources",
    "computer",
    "linger-computer-daemon",
  );
  await mkdir(path.dirname(bundledDaemon), { recursive: true });
  await writeFile(bundledDaemon, "#!/bin/sh\n");
  await chmod(bundledDaemon, 0o755);

  const resolved = resolveBundledDesktopDaemonExecutable(exePath, "linux");
  expect(resolved).toBe(await realpath(bundledDaemon));

  const value = await home();
  const received: unknown[] = [];
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async () => {},
    resolveDaemonExecutable: () => undefined,
    resolveBundledDaemonExecutable: () => resolved,
    stopModels: async (_home, stopOptions) => {
      received.push(stopOptions);
    },
  });
  expect(outcome.failed).toEqual([]);
  expect(received).toEqual([
    expect.objectContaining({
      daemonExecutable: resolved,
    }),
  ]);
});

test("parses --requested-at with --stop and rejects invalid or standalone values", () => {
  expect(
    parseInstallerArguments([
      "--instance",
      "desktop",
      "--stop",
      "--requested-at",
      "1700000001234",
    ]),
  ).toMatchObject({
    stop: true,
    instanceName: "desktop",
    requestedAt: 1_700_000_001_234,
  });
  expect(() =>
    parseInstallerArguments([
      "--source-repo",
      "/tmp/repo",
      "--requested-at",
      "1700000001234",
    ]),
  ).toThrow(/--requested-at requires --stop/);
  expect(() =>
    parseInstallerArguments([
      "--instance",
      "desktop",
      "--stop",
      "--requested-at",
      "not-a-timestamp",
    ]),
  ).toThrow(/Invalid requested-at timestamp/);
});

test("serializes concurrent stops and coalesces the waiting stop once the first succeeds", async () => {
  const value = await home();
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstInProgress = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let instanceStops = 0;
  let modelStops = 0;

  const first = stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async () => {
      instanceStops += 1;
      firstStarted();
      await firstGate;
    },
    stopModels: async () => {
      modelStops += 1;
    },
  });
  await firstInProgress;

  const secondLogs: string[] = [];
  const second = stopDesktopInstallation(
    {
      ...options(value),
      requestedAt: Date.now() - 50,
      log: (line) => secondLogs.push(line),
    },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {
        instanceStops += 1;
      },
      stopModels: async () => {
        modelStops += 1;
      },
    },
  );

  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(instanceStops).toBe(1);
  expect(modelStops).toBe(0);

  releaseFirst();
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  expect(firstOutcome.failed).toEqual([]);
  expect(secondOutcome.failed).toEqual([]);
  expect(instanceStops).toBe(1);
  expect(modelStops).toBe(1);
  expect(secondLogs).toContain(
    "Another stop already completed cleanly; skipping duplicate teardown.",
  );

  // A subsequent stop initiated after completion runs teardown again.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const thirdOutcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async () => {
      instanceStops += 1;
    },
    stopModels: async () => {
      modelStops += 1;
    },
  });
  expect(thirdOutcome.failed).toEqual([]);
  expect(instanceStops).toBe(2);
  expect(modelStops).toBe(2);
});

test("runs teardown on a waiting stop when the first concurrent stop fails", async () => {
  const value = await home();
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstInProgress = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let attemptsCount = 0;

  const first = stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async () => {
      attemptsCount += 1;
      firstStarted();
      await firstGate;
      throw new Error("transient service stop failure");
    },
    stopModels: async () => {},
  });
  await firstInProgress;

  const second = stopDesktopInstallation(
    { ...options(value), requestedAt: Date.now() - 50 },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {
        attemptsCount += 1;
      },
      stopModels: async () => {},
    },
  );

  releaseFirst();
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  expect(firstOutcome.failed).toEqual([
    { home: value, message: "transient service stop failure" },
  ]);
  expect(secondOutcome.failed).toEqual([]);
  expect(attemptsCount).toBe(2);
});

test("falls back to unlocked teardown when lockHome is missing or cannot hold a private lock directory", async () => {
  // Missing home (for example a remote-only install): succeeds without creating it.
  const parent = await home();
  const absentHome = path.join(parent, "never-installed");
  const killedAbsent: number[] = [];
  const absentOutcome = await stopDesktopInstallation(
    {
      ...options(absentHome),
      appDir: "C:\\Program Files\\Linger",
    },
    {
      load: async () => undefined,
      stopModels: async () => {},
      listWindowsProcesses: async () => [
        {
          pid: 6100,
          parent: 1,
          created: 100,
          command:
            '"C:\\Program Files\\Linger\\resources\\cli\\computer-tools\\cua\\cua-driver.exe" mcp --direct',
        },
      ],
      killProcess: (pid) => {
        killedAbsent.push(pid);
      },
    },
  );
  expect(absentOutcome.failed).toEqual([]);
  expect(await exists(absentHome)).toBe(false);
  expect(killedAbsent).toEqual([6100]);

  // Recorded custom home whose `installer` path is blocked by a regular file:
  // logs a warning, still stops options.home and orphaned CUA drivers, and does
  // not block uninstall or write a completion record.
  const defaultHome = await home();
  const blockedCustomHome = await home();
  await writeFile(path.join(blockedCustomHome, "installer"), "not-a-directory");
  await mkdir(path.join(defaultHome, "desktop"), { recursive: true });
  await writeFile(
    path.join(defaultHome, "desktop", "local-server.json"),
    JSON.stringify({ home: blockedCustomHome }),
  );
  const stoppedHomes: string[] = [];
  const killedBlocked: number[] = [];
  const logs: string[] = [];
  const blockedOutcome = await stopDesktopInstallation(
    {
      ...options(defaultHome),
      appDir: "C:\\Program Files\\Linger",
      log: (line) => logs.push(line),
    },
    {
      load: async ({ home: at }) =>
        at === defaultHome
          ? instance(path.join(at, "instances/desktop"))
          : undefined,
      stopInstance: async (target) => {
        stoppedHomes.push(target.root);
      },
      stopModels: async () => {},
      listWindowsProcesses: async () => [
        {
          pid: 6200,
          parent: 1,
          created: 100,
          command:
            '"C:\\Program Files\\Linger\\resources\\cli\\computer-tools\\cua\\cua-driver.exe" mcp --direct',
        },
      ],
      killProcess: (pid) => {
        killedBlocked.push(pid);
      },
    },
  );
  expect(blockedOutcome.failed).toEqual([]);
  expect(stoppedHomes).toEqual([path.join(defaultHome, "instances/desktop")]);
  expect(killedBlocked).toEqual([6200]);
  expect(logs).toContainEqual(
    expect.stringMatching(
      /Could not prepare stop lock.*running teardown unlocked/,
    ),
  );
});

test("does not write stop-completed.json when aborted before CUA cleanup", async () => {
  const value = await home();
  const controller = new AbortController();
  const killed: number[] = [];
  const outcome = await stopDesktopInstallation(
    {
      ...options(value),
      signal: controller.signal,
      appDir: "C:\\Program Files\\Linger",
    },
    {
      load: async () => undefined,
      stopModels: async () => {
        controller.abort(new Error("aborted before CUA cleanup"));
      },
      listWindowsProcesses: async () => [
        {
          pid: 6300,
          parent: 1,
          created: 100,
          command:
            '"C:\\Program Files\\Linger\\resources\\cli\\computer-tools\\cua\\cua-driver.exe" mcp --direct',
        },
      ],
      killProcess: (pid) => {
        killed.push(pid);
      },
    },
  );
  expect(outcome.failed).toEqual([]);
  expect(killed).toEqual([]);
  expect(
    await exists(path.join(value, "installer", "stop-completed.json")),
  ).toBe(false);
});

test("coalesces skipLocalModels behind a full stop, but never skips a full stop behind skipLocalModels", async () => {
  const value = await home();
  let instanceStops = 0;
  let modelStops = 0;
  const requestedAt = Date.now() - 100;

  // Services-only stop (`--skip-localmodels`) writes `includesLocalModels: false`.
  const servicesOnly = await stopDesktopInstallation(
    { ...options(value), skipLocalModels: true },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {
        instanceStops += 1;
      },
      stopModels: async () => {
        modelStops += 1;
      },
    },
  );
  expect(servicesOnly.failed).toEqual([]);
  expect(instanceStops).toBe(1);
  expect(modelStops).toBe(0);

  // A full stop (such as a preserved Windows uninstaller) must NOT skip
  // teardown because local models were not stopped by the earlier run.
  const fullStop = await stopDesktopInstallation(
    { ...options(value), requestedAt },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {
        instanceStops += 1;
      },
      stopModels: async () => {
        modelStops += 1;
      },
    },
  );
  expect(fullStop.failed).toEqual([]);
  expect(instanceStops).toBe(2);
  expect(modelStops).toBe(1);

  // A subsequent `--skip-localmodels` stop for the same quit IS covered by the
  // full stop's completion record and skips duplicate teardown.
  const lateServicesOnlyLogs: string[] = [];
  const lateServicesOnly = await stopDesktopInstallation(
    {
      ...options(value),
      skipLocalModels: true,
      requestedAt,
      log: (line) => lateServicesOnlyLogs.push(line),
    },
    {
      load: async ({ home: at }) =>
        instance(path.join(at!, "instances/desktop")),
      stopInstance: async () => {
        instanceStops += 1;
      },
      stopModels: async () => {
        modelStops += 1;
      },
    },
  );
  expect(lateServicesOnly.failed).toEqual([]);
  expect(instanceStops).toBe(2);
  expect(modelStops).toBe(1);
  expect(lateServicesOnlyLogs).toContain(
    "Another stop already completed cleanly; skipping duplicate teardown.",
  );
});
