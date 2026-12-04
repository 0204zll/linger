import { existsSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";

import {
  resolveDaemonExecutable as resolveConfiguredDaemonExecutable,
  resolveSourceDaemonExecutable,
} from "@linger/local-installation/daemon-executable";
import { stopLocalmodelsWithDaemon } from "@linger/local-installation/daemon-localmodels";
import {
  loadInstance,
  withInstanceLock,
  type InstanceLockOptions,
} from "@linger/local-installation/instance";
import {
  windowsProcesses,
  type WindowsProcess,
} from "@linger/local-installation/native-process-identity";
import { stopNativeSource } from "@linger/local-installation/native-source";
import {
  isStopCoveredByCompletion,
  readStopCompletion,
  writeStopCompletion,
} from "@linger/local-installation/stop-completion";
import { sleep } from "@linger/service-kit";

import { privateDirectory, privateRead } from "./storage.js";

type Instance = NonNullable<Awaited<ReturnType<typeof loadInstance>>>;

export interface StopOptions {
  // The default home; the desktop records a custom install location in it.
  home: string;
  // Additional homes to stop (for example a custom install folder chosen in
  // Setup before desktop/local-server.json has been written).
  extraHomes?: readonly string[];
  // App install folder on Windows, used to clear orphaned bundled Cua drivers
  // locking `$INSTDIR\resources` during upgrade or uninstall.
  appDir?: string;
  instanceName: string;
  signal: AbortSignal;
  deadlineAt?: number;
  // When true, stops only the installation manager and native services
  // because the Desktop shell already stopped local models through the Go
  // Computer Daemon before terminating the Daemon.
  skipLocalModels?: boolean;
  // Optional resident Computer Daemon state directory so `localmodels stop`
  // delegates to its owner-only control endpoint when running.
  daemonStateDirectory?: string;
  // Epoch ms when the caller initiated shutdown; used to coalesce duplicate
  // concurrent `--stop` runs (for example a preserved older Windows uninstaller
  // running `--stop` alongside an explicit-quit teardown).
  requestedAt?: number;
  log: (message: string) => void;
  onFailure?: (
    stage: "manager" | "services" | "localmodels" | "helper",
    error: unknown,
  ) => void;
}

export interface StopOutcome {
  failed: { home: string; message: string }[];
}

export interface StopDependencies {
  load?: typeof loadInstance;
  stopInstance?: (
    instance: Instance,
    signal: AbortSignal,
    options?: { log?: (message: string) => void; lock?: InstanceLockOptions },
  ) => Promise<void>;
  stopModels?: (
    home: string,
    options: {
      signal: AbortSignal;
      log: (message: string) => void;
      deadlineAt?: number;
      daemonStateDirectory?: string;
      daemonExecutable?: string;
    },
  ) => Promise<unknown>;
  resolveDaemonExecutable?: typeof resolveSourceDaemonExecutable;
  resolveBundledDaemonExecutable?: () => string | undefined;
  fetch?: typeof fetch;
  listWindowsProcesses?: () => Promise<WindowsProcess[]>;
  killProcess?: (pid: number) => void;
}

/**
 * Resolves the Desktop-bundled `linger-computer-daemon` located beside the
 * running `Linger` executable (for example when Windows NSIS uninstall or
 * replacement setup invokes `Linger.exe installer.js --instance desktop --stop`
 * without `LINGER_COMPUTER_DAEMON` set).
 */
export function resolveBundledDesktopDaemonExecutable(
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!execPath) return undefined;
  const pathApi = platform === "win32" ? path.win32 : path;
  const exeDir = pathApi.dirname(execPath);
  const binary =
    platform === "win32"
      ? "linger-computer-daemon.exe"
      : "linger-computer-daemon";
  const candidates =
    platform === "darwin"
      ? [
          pathApi.join(exeDir, "..", "Resources", "computer", binary),
          pathApi.join(exeDir, "resources", "computer", binary),
        ]
      : [pathApi.join(exeDir, "resources", "computer", binary)];
  for (const candidate of candidates) {
    const resolved = resolveConfiguredDaemonExecutable({}, candidate, platform);
    if (resolved) return resolved;
  }
  return undefined;
}

/**
 * Stops what the desktop's installation runs (for explicit Quit, Windows
 * replacement setup, and uninstall): the installation manager it owns (a
 * running job is cancelled), the instance's services, and (unless
 * `skipLocalModels` is set) local models via `linger-computer-daemon
 * localmodels stop`. Nothing is deleted, and stopped services are left as they
 * are. Every home is tried even when one fails.
 */
export async function stopDesktopInstallation(
  options: StopOptions,
  {
    load = loadInstance,
    stopInstance = stopNativeSource,
    stopModels = stopLocalmodelsWithDaemon,
    resolveDaemonExecutable = resolveSourceDaemonExecutable,
    resolveBundledDaemonExecutable = () =>
      resolveBundledDesktopDaemonExecutable(),
    fetch: fetcher = fetch,
    listWindowsProcesses,
    killProcess,
  }: StopDependencies = {},
): Promise<StopOutcome> {
  const requestedAt = options.requestedAt ?? Date.now();
  const homes = await installationHomes(options.home, options.extraHomes);
  const lockHome = await stopDiagnosticsHome(options.home, options.extraHomes);
  const lockDir = path.join(lockHome, "installer");

  const runTeardown = async (): Promise<StopOutcome> => {
    const { failed, attempt } = attempts(
      options.log,
      "the installation",
      options.onFailure,
    );
    for (const home of homes) {
      const stageTimings: [string, string][] = [];
      const runStage = async (
        stage: "manager" | "services" | "localmodels",
        step: () => Promise<void>,
      ) => {
        const startedAt = Date.now();
        let stageFailed = false;
        await attempt(
          home,
          async () => {
            try {
              await step();
            } catch (error) {
              stageFailed = true;
              throw error;
            }
          },
          stage,
        );
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        stageTimings.push([stage, elapsed]);
        options.log(
          stageFailed
            ? `Stop stage ${stage} failed after ${elapsed}s.`
            : `Stop stage ${stage} completed in ${elapsed}s.`,
        );
      };
      // The services stop even when the manager could not: an earlier release's
      // manager has no /api/stop, and a stale session may name another server.
      await runStage("manager", () => stopManager(home, options, fetcher));
      let loadedInstance: Instance | undefined;
      await runStage("services", async () => {
        const instance = await load({ name: options.instanceName, home });
        loadedInstance = instance;
        if (!instance) return;
        options.log(`Stopping the services in ${instance.root}.`);
        await stopInstance(instance, options.signal, {
          log: options.log,
          lock: {
            waitMs: INSTANCE_BUSY_MAX_WAIT_MS,
            retryMs: INSTANCE_BUSY_RETRY_MS,
            signal: options.signal,
          },
        });
      });
      if (!options.skipLocalModels) {
        await runStage("localmodels", async () => {
          const daemonExecutable =
            (loadedInstance
              ? resolveDaemonExecutable(loadedInstance)
              : (resolveConfiguredDaemonExecutable(process.env) ??
                undefined)) ?? resolveBundledDaemonExecutable();
          await stopModels(home, {
            signal: options.signal,
            log: options.log,
            ...(options.deadlineAt === undefined
              ? {}
              : { deadlineAt: options.deadlineAt }),
            ...(options.daemonStateDirectory
              ? { daemonStateDirectory: options.daemonStateDirectory }
              : {}),
            ...(daemonExecutable ? { daemonExecutable } : {}),
          });
        });
      }
      options.log(
        `Stop timings (s): ${stageTimings.map(([stage, elapsed]) => `${stage} ${elapsed}`).join(", ")}.`,
      );
    }
    if (!options.signal.aborted) {
      await stopOrphanedWindowsCuaDrivers(options, {
        listWindowsProcesses,
        killProcess,
      });
    }
    return { failed };
  };

  // Serialize concurrent `--stop` invocations under `<active home>/installer`
  // when that home exists and can hold a private lock directory, so an
  // explicit quit and a preserved older Windows uninstaller never race on
  // `withInstanceLock` (3 s). If the lock home is absent or inaccessible (for
  // example a remote-only install or an unmounted custom volume), fall back to
  // unlocked teardown without writing a completion record so remaining homes,
  // CUA cleanup, and uninstall still run.
  let lockReady = false;
  if (await exists(lockHome)) {
    try {
      await privateDirectory(lockDir);
      lockReady = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log(
        `Could not prepare stop lock in ${lockDir}; running teardown unlocked: ${message}`,
      );
    }
  }
  if (!lockReady) {
    return runTeardown();
  }
  try {
    return await withInstanceLock(
      { root: lockDir } as Instance,
      async () => {
        const completion = await readStopCompletion(lockDir);
        if (
          isStopCoveredByCompletion(
            completion,
            options.instanceName,
            homes,
            requestedAt,
            Date.now(),
            { requireLocalModels: !options.skipLocalModels },
          )
        ) {
          options.log(
            "Another stop already completed cleanly; skipping duplicate teardown.",
          );
          return { failed: [] };
        }
        const outcome = await runTeardown();
        if (outcome.failed.length === 0 && !options.signal.aborted) {
          await writeStopCompletion(lockDir, {
            instanceName: options.instanceName,
            homes,
            completedAt: Date.now(),
            includesLocalModels: !options.skipLocalModels,
          }).catch(() => undefined);
        }
        return outcome;
      },
      {
        retryMs: INSTANCE_BUSY_RETRY_MS,
        signal: options.signal,
        ...(options.deadlineAt !== undefined
          ? { deadline: options.deadlineAt }
          : { waitMs: STOP_LOCK_WAIT_MS }),
      },
    );
  } catch (error) {
    options.onFailure?.("helper", error);
    const message = error instanceof Error ? error.message : String(error);
    options.log(`Could not stop the installation in ${lockHome}: ${message}`);
    return { failed: [{ home: lockHome, message }] };
  }
}

function defaultWindowsAppDir(): string | undefined {
  if (process.platform !== "win32") return undefined;
  return path.basename(process.execPath).toLowerCase() === "linger.exe"
    ? path.dirname(process.execPath)
    : undefined;
}

function matchesWindowsExecutable(command: string, target: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    const quoted = (end > 1 ? trimmed.slice(1, end) : trimmed.slice(1))
      .replaceAll("\\", "/")
      .toLowerCase();
    return quoted === target;
  }
  const normalized = trimmed.replaceAll("\\", "/").toLowerCase();
  return (
    normalized === target ||
    normalized.startsWith(`${target} `) ||
    normalized.startsWith(`${target}\t`)
  );
}

async function stopOrphanedWindowsCuaDrivers(
  options: Pick<StopOptions, "appDir" | "signal" | "log">,
  dependencies: Pick<StopDependencies, "listWindowsProcesses" | "killProcess">,
): Promise<void> {
  const appDir = options.appDir ?? defaultWindowsAppDir();
  if (!appDir) return;
  if (process.platform !== "win32" && !dependencies.listWindowsProcesses)
    return;
  options.signal.throwIfAborted();
  const target = path
    .join(appDir, "resources", "cli", "computer-tools", "cua", "cua-driver.exe")
    .replaceAll("\\", "/")
    .toLowerCase();
  const list = dependencies.listWindowsProcesses ?? windowsProcesses;
  const kill =
    dependencies.killProcess ?? ((pid: number) => process.kill(pid, "SIGKILL"));
  let processes: WindowsProcess[];
  try {
    processes = await list();
  } catch {
    return;
  }
  for (const candidate of processes) {
    if (!matchesWindowsExecutable(candidate.command, target)) continue;
    try {
      kill(candidate.pid);
      options.log(`Stopped orphaned cua-driver.exe (PID ${candidate.pid}).`);
    } catch {
      // Already exited or not permitted.
    }
  }
}

// Runs each step and records the ones that failed, so every home is tried.
function attempts(
  log: (message: string) => void,
  target = "the installation",
  onFailure?: StopOptions["onFailure"],
) {
  const failed: StopOutcome["failed"] = [];
  const attempt = async (
    home: string,
    step: () => Promise<void>,
    stage: "manager" | "services" | "localmodels" = "localmodels",
  ) => {
    try {
      await step();
    } catch (error) {
      onFailure?.(stage, error);
      const message = error instanceof Error ? error.message : String(error);
      log(`Could not stop ${target} in ${home}: ${message}`);
      failed.push({ home, message });
    }
  };
  return { failed, attempt };
}

async function readRecordedHome(home: string): Promise<string | undefined> {
  try {
    const record = JSON.parse(
      await readFile(path.join(home, "desktop", "local-server.json"), "utf8"),
    ) as { home?: unknown };
    return typeof record.home === "string" && path.isAbsolute(record.home)
      ? path.resolve(record.home)
      : undefined;
  } catch {
    return undefined;
  }
}

// Keep stop diagnostics in the active installation home so a custom install
// folder does not create `<default home>/installer/stop-latest.json` on quit.
export async function stopDiagnosticsHome(
  home: string,
  extraHomes?: readonly string[],
): Promise<string> {
  const recorded = await readRecordedHome(home);
  if (recorded) return recorded;
  const firstExtra = extraHomes?.find((candidate) =>
    path.isAbsolute(candidate),
  );
  if (
    firstExtra &&
    !existsSync(path.join(home, "instances")) &&
    !existsSync(path.join(home, "runtime"))
  ) {
    return path.resolve(firstExtra);
  }
  return home;
}

// The default home, the install location the desktop chose under Customize
// (desktop/local-server.json), and any extra homes passed explicitly.
async function installationHomes(
  home: string,
  extraHomes?: readonly string[],
): Promise<string[]> {
  const homes: string[] = [home];
  const seen = new Set<string>([path.resolve(home)]);
  const addHome = (candidate: unknown) => {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    homes.push(resolved);
  };
  addHome(await readRecordedHome(home));
  for (const extra of extraHomes ?? []) addHome(extra);
  return homes;
}

// Only a manager the desktop started for this instance; one the person
// opened for another installation keeps running.
async function stopManager(
  home: string,
  options: StopOptions,
  fetcher: typeof fetch,
): Promise<void> {
  const file = path.join(home, "installer", "session.json");
  if (!(await exists(file))) return;
  const session = (await privateRead(file)) as {
    origin?: unknown;
    controlToken?: unknown;
    externalComputer?: unknown;
    instanceName?: unknown;
  };
  if (
    session.externalComputer !== true ||
    session.instanceName !== options.instanceName ||
    typeof session.origin !== "string" ||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(session.origin) ||
    typeof session.controlToken !== "string"
  )
    return;
  options.log("Stopping the installation manager.");
  try {
    const response = await fetcher(`${session.origin}/api/stop`, {
      method: "POST",
      headers: { Origin: session.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ token: session.controlToken }),
      redirect: "error",
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok)
      throw new Error(`The installation manager refused (${response.status}).`);
  } catch (error) {
    options.signal.throwIfAborted();
    // Nothing listens: the session is left from a manager that ended.
    if (connectionRefused(error)) return;
    throw error;
  }
  // It removes its session once its job is cancelled and its files closed.
  while (await exists(file)) {
    options.signal.throwIfAborted();
    await sleep(200, options.signal);
  }
}

function connectionRefused(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause;
  return cause?.code === "ECONNREFUSED";
}

const INSTANCE_BUSY_RETRY_MS = 200;
const INSTANCE_BUSY_MAX_WAIT_MS = 3_000;
const STOP_LOCK_WAIT_MS = 120_000;

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}
