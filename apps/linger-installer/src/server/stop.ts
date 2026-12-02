import { access, readFile } from "node:fs/promises";
import path from "node:path";

import {
  loadInstance,
  type InstanceLockOptions,
} from "@linger/local-installation/instance";
import { withExistingLocalModelsLock } from "@linger/local-installation/local-models";
import { stopLocalmodels } from "@linger/local-installation/localmodels-tool";
import { stopNativeSource } from "@linger/local-installation/native-source";
import { sleep } from "@linger/service-kit";

import { privateRead } from "./storage.js";

type Instance = NonNullable<Awaited<ReturnType<typeof loadInstance>>>;

export interface StopOptions {
  // The default home; the desktop records a custom install location in it.
  home: string;
  // Additional homes to stop (for example a custom install folder chosen in
  // Setup before desktop/local-server.json has been written).
  extraHomes?: readonly string[];
  instanceName: string;
  signal: AbortSignal;
  deadlineAt?: number;
  log: (message: string) => void;
  onFailure?: (
    stage: "manager" | "services" | "localmodels",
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
    },
  ) => Promise<void>;
  fetch?: typeof fetch;
}

/**
 * Stops what the desktop's installation runs (for explicit Quit, Windows
 * replacement setup, and uninstall): the installation manager it owns (a
 * running job is cancelled), the instance's services, and the local models'
 * controller and stack the localmodels tool started. Nothing is deleted, and
 * stopped services are left as they are. Every home is tried even when one
 * fails.
 */
export async function stopDesktopInstallation(
  options: StopOptions,
  {
    load = loadInstance,
    stopInstance = stopNativeSource,
    stopModels = stopLocalmodels,
    fetch: fetcher = fetch,
  }: StopDependencies = {},
): Promise<StopOutcome> {
  const { failed, attempt } = attempts(
    options.log,
    "the installation",
    options.onFailure,
  );
  for (const home of await installationHomes(
    options.home,
    options.extraHomes,
  )) {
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
    await runStage("services", async () => {
      const instance = await load({ name: options.instanceName, home });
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
    await runStage("localmodels", async () => {
      const stop = () =>
        stopModels(home, {
          signal: options.signal,
          log: options.log,
          deadlineAt: options.deadlineAt,
        });
      // Hold the home's local-models lock (when localmodels or foundation state
      // exists) so a quick reopen's cold/warm resume, foundations ensure, or
      // ComputerDaemon's awaitInstallerIdle waits until teardown completes.
      await withExistingLocalModelsLock(home, stop, {
        busyWindowMs: LOCAL_MODELS_BUSY_MAX_WAIT_MS,
        busyRetryMs: INSTANCE_BUSY_RETRY_MS,
        signal: options.signal,
      });
    });
    options.log(
      `Stop timings (s): ${stageTimings.map(([stage, elapsed]) => `${stage} ${elapsed}`).join(", ")}.`,
    );
  }
  return { failed };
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
  try {
    const record = JSON.parse(
      await readFile(path.join(home, "desktop", "local-server.json"), "utf8"),
    ) as { home?: unknown };
    addHome(record.home);
  } catch {
    // No record: nothing was installed elsewhere yet.
  }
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
const LOCAL_MODELS_BUSY_MAX_WAIT_MS = 15_000;

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}
