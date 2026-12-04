import { afterEach, expect, test, vi } from "vitest";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { INSTANCE_BUSY } from "@linger/local-installation/instance";
import { withLocalModelsLock } from "@linger/local-installation/local-models";

import { parseInstallerArguments } from "../main.js";
import { launchInstaller } from "./launch.js";
import { privateDirectory, privateWrite } from "./storage.js";
import {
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

test("holds each home's local model lock during stopDesktopInstallation localmodels teardown", async () => {
  const value = await home();
  await mkdir(path.join(value, "runtime/localmodels"), { recursive: true });
  let held: unknown;
  const outcome = await stopDesktopInstallation(options(value), {
    load: async () => undefined,
    stopModels: async (at) => {
      // A reopen restore or ComputerDaemon awaitInstallerIdle sees the lock held.
      held = await withLocalModelsLock(at, async () => "free", {
        busyWindowMs: 0,
      }).catch((error: { code?: unknown }) => error.code);
    },
  });
  expect(held).toBe(INSTANCE_BUSY);
  expect(outcome.failed).toEqual([]);
});

test("retries INSTANCE_BUSY on the local model lock until another holder releases it", async () => {
  const value = await home();
  await mkdir(path.join(value, "runtime/localmodels"), { recursive: true });
  let releaseHolder!: () => void;
  const holderReady = new Promise<void>((resolve) => {
    const wait = new Promise<void>((done) => {
      releaseHolder = done;
    });
    void withLocalModelsLock(value, async () => {
      resolve();
      await wait;
    });
  });
  await holderReady;

  const stopped: string[] = [];
  const stopPromise = stopDesktopInstallation(options(value), {
    load: async () => undefined,
    stopModels: async (at) => {
      stopped.push(at);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(stopped).toEqual([]);
  releaseHolder();
  const outcome = await stopPromise;
  expect(outcome.failed).toEqual([]);
  expect(stopped).toEqual([value]);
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

test("passes bounded lock-wait options to stopInstance and also locks subscription/BYOK homes with runtime/model-services", async () => {
  const value = await home();
  await mkdir(path.join(value, "runtime/model-services"), { recursive: true });
  let receivedLock: unknown;
  let heldDuringModelsStop: unknown;
  const outcome = await stopDesktopInstallation(options(value), {
    load: async ({ home: at }) => instance(path.join(at!, "instances/desktop")),
    stopInstance: async (_target, _signal, stopOptions) => {
      receivedLock = stopOptions?.lock;
    },
    stopModels: async (at) => {
      heldDuringModelsStop = await withLocalModelsLock(at, async () => "free", {
        busyWindowMs: 0,
      }).catch((error: { code?: unknown }) => error.code);
    },
  });
  expect(receivedLock).toEqual(
    expect.objectContaining({
      waitMs: 3_000,
      retryMs: 200,
      signal: expect.any(AbortSignal),
    }),
  );
  expect(heldDuringModelsStop).toBe(INSTANCE_BUSY);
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
