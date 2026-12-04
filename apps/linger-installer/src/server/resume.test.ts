import path from "node:path";
import { expect, test, vi } from "vitest";
import type { Instance } from "@linger/local-installation/instance";
import type { installNativeSource } from "@linger/local-installation/native-source";
import {
  resumeSourceInstance,
  type ResumeEngine,
  type ResumeTimings,
} from "./resume.js";

// Resume compares the resolved checkout, so the fixtures use resolved paths
// (a drive-letter path on Windows).
const home = path.resolve("/home");
const source = path.resolve("/source");
const oldSource = path.resolve("/old-source");

const instance = {
  name: "desktop",
  mode: "source-native",
  origin: "http://localhost:3000",
  root: path.join(home, "instances", "desktop"),
  source: { repo: source },
} as Instance;
const options = {
  home,
  sourceRepo: source,
  instanceName: "desktop",
  externalComputer: true,
  signal: new AbortController().signal,
  log: () => {},
};

const native = (run: ResumeEngine["run"], ready: boolean) => ({
  "source-native": { run, probe: async () => [{ ready }] },
});

test("starts the saved instance again without new input", async () => {
  const run = vi.fn<typeof installNativeSource>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  const outcome = await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(run, false),
  });
  expect(outcome).toMatchObject({
    code: 0,
    details: { origin: "http://localhost:3000" },
  });
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "desktop",
      home,
      repo: source,
      externalComputer: true,
      resume: true,
      degradeLocalModels: true,
    }),
  );
  expect(run.mock.calls[0]![0]).not.toHaveProperty("password");
  expect(run.mock.calls[0]![0]).not.toHaveProperty(
    "reuseInstalledIfCompatible",
  );
});

test("an app update onto a new checkout starts in full but keeps local models optional", async () => {
  const run = vi.fn<typeof installNativeSource>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(
    { ...options, sourceRepo: "/source-next" },
    {
      load: async () => instance,
      engines: native(run, true),
    },
  );
  const started = run.mock.calls[0]![0];
  expect(started).toMatchObject({
    repo: "/source-next",
    reuseInstalledIfCompatible: true,
    degradeLocalModels: true,
  });
  expect(started).not.toHaveProperty("resume");
});

test("forwards runtime descriptors reported during resume", async () => {
  const onRuntimeDescriptors = vi.fn();
  const descriptor = {
    runtime: "pi" as const,
    executable: "/mock/pi",
    argvPrefix: [],
    installed: true,
    authenticated: true,
    authMode: "api_key",
    loginCommand: null,
  };
  const run = vi.fn<typeof installNativeSource>(async (opts) => {
    opts.onRuntimeDescriptors?.([descriptor]);
    return { code: 0, state: "ready", message: "ok" };
  });
  const outcome = await resumeSourceInstance(
    { ...options, onRuntimeDescriptors },
    {
      load: async () => instance,
      engines: native(run, false),
    },
  );
  expect(outcome.code).toBe(0);
  expect(onRuntimeDescriptors).toHaveBeenCalledWith([descriptor]);
});

test("leaves running services alone", async () => {
  const run = vi.fn();
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(run, true),
      pending: async () => false,
      restoreByok: async () => undefined,
    }),
  ).toMatchObject({ code: 0, details: { origin: instance.origin } });
  expect(run).not.toHaveBeenCalled();
});

test("reconciles a saved BYOK source while leaving local model startup restore to the Go daemon", async () => {
  const run = vi.fn();
  const restoreByok = vi.fn(async () => undefined);
  const outcome = await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(run, true),
    pending: async () => false,
    restoreByok,
  });
  expect(outcome).toMatchObject({
    code: 0,
    state: "ready",
    message: "Services are already running.",
  });
  expect(outcome.details).not.toHaveProperty("localModelsRestored");
  expect(outcome.details).not.toHaveProperty("restoredLocalModels");
  expect(restoreByok).toHaveBeenCalledWith(
    home,
    expect.objectContaining({ signal: options.signal }),
  );
  expect(run).not.toHaveBeenCalled();
});

test("reports a BYOK gateway that did not come back on a ready resume", async () => {
  const byokGateway = {
    code: "BYOK_UNREACHABLE",
    message: "Endpoint did not answer.",
  };
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async () => byokGateway,
    }),
  ).toMatchObject({ code: 0, state: "ready", details: { byokGateway } });
});

test("leaves BYOK recovery to a full start when services are not running", async () => {
  const restoreByok = vi.fn(async () => undefined);
  await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(
      vi.fn<ResumeEngine["run"]>(async () => ({
        code: 0,
        state: "ready",
        message: "ok",
      })),
      false,
    ),
    restoreByok,
  });
  expect(restoreByok).not.toHaveBeenCalled();
});

test("restarts running services for a changed user.env", async () => {
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(options, {
    load: async () => instance,
    engines: native(run, true),
    pending: async () => true,
  });
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ repo: source }));
});

test("moves running services to a new source tree", async () => {
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(options, {
    load: async () =>
      ({ ...instance, source: { repo: oldSource } }) as Instance,
    engines: native(run, true),
  });
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ repo: source }));
});

test("prepares the runtime in full when resuming onto another checkout", async () => {
  const onRuntimeDescriptors = vi.fn();
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  await resumeSourceInstance(
    { ...options, onRuntimeDescriptors },
    {
      load: async () =>
        ({ ...instance, source: { repo: oldSource } }) as Instance,
      engines: native(run, false),
    },
  );
  expect(run.mock.calls[0]![0]).not.toHaveProperty("resume");
  expect(run.mock.calls[0]![0]).toMatchObject({
    repo: source,
    onRuntimeDescriptors,
  });
});

test("preserves structured local-model upgrade failure details when moving to a new source tree", async () => {
  const failed = {
    code: 4,
    state: "action_required" as const,
    message:
      "Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved.",
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "STACK_REPLAN_FAILED",
      reasons: ["deployment-unavailable"],
    },
  };
  const run = vi.fn<ResumeEngine["run"]>(async () => failed);
  expect(
    await resumeSourceInstance(options, {
      load: async () =>
        ({ ...instance, source: { repo: oldSource } }) as Instance,
      engines: native(run, true),
    }),
  ).toEqual(failed);
});

test("reports the source the services serve from", async () => {
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async () => undefined,
    }),
  ).toMatchObject({ code: 0, details: { source } });
  // The instance names a new checkout only once its services became ready
  // on it, so a run that never restarted them reports the old one.
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
  }));
  const old = { ...instance, source: { repo: oldSource } } as Instance;
  expect(
    await resumeSourceInstance(options, {
      load: async () => old,
      engines: native(run, true),
    }),
  ).toMatchObject({ code: 0, details: { source: oldSource } });
});

test("reports the origin the services moved to", async () => {
  const moved = { ...instance, origin: "http://localhost:3001" } as Instance;
  const load = vi
    .fn<() => Promise<Instance>>()
    .mockResolvedValueOnce(instance)
    .mockResolvedValue(moved);
  const run = vi.fn<ResumeEngine["run"]>(async () => ({
    code: 0,
    state: "ready",
    message: "ok",
    details: { origin: moved.origin },
  }));
  expect(
    await resumeSourceInstance(options, {
      load,
      engines: native(run, false),
    }),
  ).toMatchObject({ code: 0, details: { origin: "http://localhost:3001" } });
});

test("needs an installed source instance", async () => {
  expect(
    await resumeSourceInstance(options, {
      load: async () => ({ ...instance, source: undefined }),
    }),
  ).toMatchObject({ code: 4 });
  expect(
    await resumeSourceInstance(options, { load: async () => undefined }),
  ).toMatchObject({ code: 4 });
});

test("reports warm and cold resume timings via onTimings and log summary", async () => {
  const warmLogs: string[] = [];
  let warmTimings: ResumeTimings | undefined;
  await resumeSourceInstance(
    {
      ...options,
      log: (message) => warmLogs.push(message),
      onTimings: (timings) => {
        warmTimings = timings;
      },
    },
    {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async () => undefined,
    },
  );
  expect(warmTimings).toBeDefined();
  expect(warmTimings?.path).toBe("warm");
  expect(warmTimings?.probeMs).toBeGreaterThanOrEqual(0);
  expect(warmTimings?.restoreByokGatewayMs).toBeGreaterThanOrEqual(0);
  expect(warmTimings?.coldStartMs).toBeUndefined();
  expect(warmTimings?.totalMs).toBeGreaterThanOrEqual(0);
  expect(warmLogs.join("")).toMatch(
    /Resume timings \(warm, ms\): probe \d+, restoreByokGateway \d+, total \d+\./,
  );

  const coldLogs: string[] = [];
  let coldTimings: ResumeTimings | undefined;
  await resumeSourceInstance(
    {
      ...options,
      sourceRepo: "/source-next",
      log: (message) => coldLogs.push(message),
      onTimings: (timings) => {
        coldTimings = timings;
      },
    },
    {
      load: async () => instance,
      engines: native(
        vi.fn<ResumeEngine["run"]>(async () => ({
          code: 0,
          state: "ready",
          message: "ok",
        })),
        true,
      ),
    },
  );
  expect(coldTimings).toBeDefined();
  expect(coldTimings?.path).toBe("cold");
  expect(coldTimings?.probeMs).toBe(0);
  expect(coldTimings?.coldStartMs).toBeGreaterThanOrEqual(0);
  expect(coldTimings?.restoreByokGatewayMs).toBeUndefined();
  expect(coldTimings?.totalMs).toBeGreaterThanOrEqual(0);
  expect(coldLogs.join("")).toMatch(
    /Resume timings \(cold, ms\): probe 0, coldStart \d+, total \d+\./,
  );

  // Timings still flush on failure.
  const failedLogs: string[] = [];
  let failedTimings: ResumeTimings | undefined;
  await expect(
    resumeSourceInstance(
      {
        ...options,
        log: (message) => failedLogs.push(message),
        onTimings: (timings) => {
          failedTimings = timings;
        },
      },
      {
        load: async () => instance,
        engines: native(
          vi.fn<ResumeEngine["run"]>(async () => {
            throw new Error("cold start aborted");
          }),
          false,
        ),
      },
    ),
  ).rejects.toThrow("cold start aborted");
  expect(failedTimings?.path).toBe("cold");
  expect(failedTimings?.coldStartMs).toBeGreaterThanOrEqual(0);
  expect(failedLogs.join("")).toMatch(/Resume timings \(cold, ms\):/);
});

test("warm resume forwards resolved daemonExecutable to restoreByok", async () => {
  const restoreByok = vi.fn(async () => undefined);
  const daemonExecutable = "/home/instances/local/computer/daemon";
  expect(
    await resumeSourceInstance(options, {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok,
      resolveDaemonExecutable: () => daemonExecutable,
    }),
  ).toMatchObject({ code: 0, state: "ready" });
  expect(restoreByok).toHaveBeenCalledWith(
    home,
    expect.objectContaining({ signal: options.signal }),
    { daemonExecutable },
  );
});

test("logs repeated byte-progress stage ticks at most once per step on warm and cold resumes", async () => {
  const warmLogs: string[] = [];
  await resumeSourceInstance(
    { ...options, log: (message) => warmLogs.push(message) },
    {
      load: async () => instance,
      engines: native(vi.fn(), true),
      pending: async () => false,
      restoreByok: async (_home, opts) => {
        for (let i = 1; i <= 5; i += 1)
          opts.onEvent({
            kind: "stage",
            stage: "runtime",
            state: "running",
            message: `Downloading gateway (${i} MB)…`,
            progress: {
              completed: i * 1_000_000,
              unit: "bytes",
              subject: "gateway",
            },
          });
        opts.onEvent({
          kind: "stage",
          stage: "runtime",
          state: "running",
          message: "Starting gateway…",
        });
        return undefined;
      },
    },
  );
  expect(warmLogs.slice(0, -1)).toEqual([
    "Downloading gateway (1 MB)…",
    "Starting gateway…",
  ]);

  const coldLogs: string[] = [];
  await resumeSourceInstance(
    { ...options, log: (message) => coldLogs.push(message) },
    {
      load: async () => instance,
      engines: native(
        vi.fn<ResumeEngine["run"]>(async (opts) => {
          for (let i = 1; i <= 100; i += 1) {
            opts.onEvent({
              kind: "stage",
              stage: "release",
              state: "running",
              message: "Downloading private Node.js",
              progress: {
                completed: i * 100,
                total: 10_000,
                unit: "bytes",
                subject: "dependency",
              },
            });
            opts.onEvent({
              kind: "stage",
              stage: "runtime",
              state: "running",
              message: "Downloading the local model files…",
              progress: {
                completed: i * 1000,
                total: 100_000,
                unit: "bytes",
                subject: "model",
              },
            });
          }
          opts.onEvent({
            kind: "log",
            stage: "runtime",
            message: "model download failed: checksum mismatch\n",
          });
          return {
            code: 1,
            state: "failed",
            message: "Could not start local models.",
          };
        }),
        false,
      ),
    },
  );
  expect(coldLogs.slice(0, -1)).toEqual([
    "Downloading private Node.js",
    "Downloading the local model files…",
    "model download failed: checksum mismatch\n",
  ]);
});
