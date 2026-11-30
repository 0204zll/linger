import { realpath } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { resolveSourceDaemonExecutable } from "@linger/local-installation/daemon-executable";
import { loadInstance } from "@linger/local-installation/instance";
import {
  localModelsDegradedFromError,
  localModelsDegradedFromOutcome,
  restoreByokSource,
  restoreLocalModels,
  type LocalModelsDegraded,
} from "@linger/local-installation/local-models";
import { userEnvironmentPending } from "@linger/local-installation/user-environment";
import type {
  InstallerEvent,
  InstallOutcome,
} from "@linger/local-installation/events";
import type { RuntimeDescriptor } from "@linger/local-installation/managed-runtimes";
import {
  installNativeSource,
  probeNativeSourceServices,
} from "@linger/local-installation/native-source";

export interface ResumeTimings {
  path: "warm" | "cold";
  probeMs: number;
  restoreLocalModelsMs?: number;
  restoreByokGatewayMs?: number;
  coldStartMs?: number;
  totalMs: number;
}

export interface ResumeOptions {
  home: string;
  sourceRepo: string;
  instanceName: string;
  externalComputer?: boolean;
  signal: AbortSignal;
  log: (message: string) => void;
  onRuntimeDescriptors?: (descriptors: RuntimeDescriptor[]) => void;
  onTimings?: (timings: ResumeTimings) => void;
}

type Instance = NonNullable<Awaited<ReturnType<typeof loadInstance>>>;

export interface ResumeEngine {
  run: (
    options: Parameters<typeof installNativeSource>[0],
  ) => Promise<InstallOutcome>;
  probe: (
    instance: Instance,
    signal: AbortSignal,
  ) => Promise<{ ready: boolean }[]>;
}

// How an installed instance starts again: its native processes.
const ENGINES: Partial<Record<Instance["mode"], ResumeEngine>> = {
  "source-native": {
    run: installNativeSource,
    probe: probeNativeSourceServices,
  },
};

// A download can emit thousands of byte-progress ticks; logging at most one
// line per step per stage keeps resume.log within its 512 KiB cap so failure
// details and the final outcome are never truncated away.
function createResumeEventLogger(
  log: (message: string) => void,
): (event: InstallerEvent) => void {
  const activeByteStepByStage = new Map<string, string>();
  return (event) => {
    if (!event.message) return;
    if (event.kind === "stage" && event.progress?.unit === "bytes") {
      const stage = event.stage ?? "";
      // Unknown-total byte ticks embed the growing byte count in message, so
      // identify those steps by their structured fields instead.
      const step = [
        event.state ?? "",
        event.progress.subject ?? "",
        event.progress.name ?? "",
        event.progress.total === undefined ? "" : event.message,
      ].join("\0");
      if (activeByteStepByStage.get(stage) === step) return;
      activeByteStepByStage.set(stage, step);
    } else if (event.stage) {
      activeByteStepByStage.delete(event.stage);
    } else {
      activeByteStepByStage.clear();
    }
    log(event.message);
  };
}

/**
 * Starts the services of an installed source instance again, for example
 * after a reboot. It reuses the Harness and accounts saved by the first
 * install and asks for nothing; the services outlive this process.
 */
export async function resumeSourceInstance(
  options: ResumeOptions,
  {
    load = loadInstance,
    engines = ENGINES,
    pending = userEnvironmentPending,
    restore = restoreLocalModels,
    restoreByok = restoreByokSource,
    resolveDaemonExecutable = resolveSourceDaemonExecutable,
  } = {},
): Promise<InstallOutcome> {
  const startedAt = performance.now();
  const instance = await load({
    name: options.instanceName,
    home: options.home,
  });
  const engine = instance && engines[instance.mode];
  if (!instance?.source || !engine)
    return {
      code: 4,
      state: "action_required",
      message: `No source instance named ${options.instanceName}.`,
    };
  const timings: ResumeTimings = {
    path: "cold",
    probeMs: 0,
    totalMs: 0,
  };
  try {
    // A desktop update ships a new source tree, and a changed user.env new
    // keys; running services keep the old ones until they restart.
    const repo = await realpath(options.sourceRepo).catch(() =>
      path.resolve(options.sourceRepo),
    );
    // The instance names the checkout its services last became ready on, so
    // services that still run from an earlier one never count as running.
    const sameCheckout = instance.source.repo === repo;
    let warm = false;
    if (sameCheckout) {
      const probeStartedAt = performance.now();
      try {
        warm =
          (await engine.probe(instance, options.signal)).every(
            (check) => check.ready,
          ) && !(await pending(instance));
      } finally {
        timings.probeMs = Math.max(
          0,
          Math.round(performance.now() - probeStartedAt),
        );
      }
    }
    const onEvent = createResumeEventLogger(options.log);
    if (warm) {
      timings.path = "warm";
      // A quit stops the local models while leaving the services running, so
      // they come back here rather than with the services.
      const daemonExecutable = resolveDaemonExecutable(instance);
      const home = path.resolve(instance.root, "../..");
      // Reconcile any saved BYOK profile first, then restore previously loaded
      // library models so both coexist in the unified managed Pi profile and a
      // failure in one never blocks restoring the other.
      let byokGateway: Awaited<ReturnType<typeof restoreByok>> | undefined;
      const byokStartedAt = performance.now();
      try {
        byokGateway = daemonExecutable
          ? await restoreByok(
              home,
              { signal: options.signal, onEvent },
              { daemonExecutable },
            )
          : await restoreByok(home, {
              signal: options.signal,
              onEvent,
            });
      } finally {
        timings.restoreByokGatewayMs = Math.max(
          0,
          Math.round(performance.now() - byokStartedAt),
        );
      }
      // A local model stack or library model that did not come back is reported,
      // not a failed resume: the person can still reach the workspace and the
      // Models page to manage local models or choose another AI runtime.
      let localModelsDegraded: LocalModelsDegraded | undefined;
      let localModelsRestored = false;
      const restoredLocalModels = new Set<string>();
      const restoreStartedAt = performance.now();
      try {
        const restoreOptions = {
          signal: options.signal,
          onEvent,
          onRestored: (models: string[]) => {
            localModelsRestored = true;
            for (const id of models) restoredLocalModels.add(id);
          },
        };
        const restored = daemonExecutable
          ? await restore(instance, restoreOptions, { daemonExecutable })
          : await restore(instance, restoreOptions);
        if (restored)
          localModelsDegraded = localModelsDegradedFromOutcome(restored);
      } catch (error) {
        if (options.signal.aborted) throw error;
        localModelsDegraded = localModelsDegradedFromError(error);
      } finally {
        timings.restoreLocalModelsMs = Math.max(
          0,
          Math.round(performance.now() - restoreStartedAt),
        );
      }
      if (localModelsDegraded)
        options.log(
          `${localModelsDegraded.message} (${localModelsDegraded.code}) Linger is opening without local models; open the Models page to manage local models or switch to another AI runtime.\n`,
        );
      return {
        code: 0,
        state: "ready",
        message: "Services are already running.",
        details: {
          origin: instance.origin,
          source: instance.source.repo,
          ...(byokGateway ? { byokGateway } : {}),
          ...(localModelsDegraded ? { localModelsDegraded } : {}),
          ...(localModelsRestored ? { localModelsRestored: true } : {}),
          ...(restoredLocalModels.size
            ? { restoredLocalModels: [...restoredLocalModels] }
            : {}),
        },
      };
    }
    const coldStartedAt = performance.now();
    let outcome: InstallOutcome;
    try {
      outcome = await engine.run({
        name: instance.name,
        home: options.home,
        repo: options.sourceRepo,
        externalComputer: options.externalComputer,
        // A different checkout may pin newer runtimes, so only a resume on the
        // same checkout reuses the installed runtime unconditionally; a
        // cross-version update reuses it when compatible with the pinned baseline.
        ...(sameCheckout
          ? { resume: true }
          : { reuseInstalledIfCompatible: true }),
        // An app update onto a new checkout may find a local model stack it
        // cannot bring back as saved (for example, one an earlier release
        // stopped); the person still reaches the workspace and the Models page.
        degradeLocalModels: true,
        onRuntimeDescriptors: options.onRuntimeDescriptors,
        signal: options.signal,
        onEvent,
      });
    } finally {
      timings.coldStartMs = Math.max(
        0,
        Math.round(performance.now() - coldStartedAt),
      );
    }
    if (outcome.code !== 0) return outcome;
    // The instance names a checkout only once its services serve from it, and
    // the origin they serve at: the run moves the web port off one another
    // program took.
    const serving = await load({
      name: options.instanceName,
      home: options.home,
    });
    return {
      ...outcome,
      details: {
        ...(outcome.details as object | undefined),
        origin: serving?.origin,
        source: serving?.source?.repo,
      },
    };
  } finally {
    timings.totalMs = Math.max(0, Math.round(performance.now() - startedAt));
    options.onTimings?.(timings);
    const parts = [`probe ${timings.probeMs}`];
    if (timings.restoreLocalModelsMs !== undefined)
      parts.push(`restoreLocalModels ${timings.restoreLocalModelsMs}`);
    if (timings.restoreByokGatewayMs !== undefined)
      parts.push(`restoreByokGateway ${timings.restoreByokGatewayMs}`);
    if (timings.coldStartMs !== undefined)
      parts.push(`coldStart ${timings.coldStartMs}`);
    parts.push(`total ${timings.totalMs}`);
    options.log(`Resume timings (${timings.path}, ms): ${parts.join(", ")}.\n`);
  }
}
