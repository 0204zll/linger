import { expect, test, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JobManager } from "./jobs.js";
import { privateWrite } from "./storage.js";
// Each job persist calls fsync via atomicPrivate; allow headroom on loaded CI disks.
vi.setConfig({ testTimeout: 20_000 });
// Windows reports 0666 for every writable file; its private access is the
// DACL that the Windows private-path tests check.
const posixModes = process.platform !== "win32";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function setup(run: ConstructorParameters<typeof JobManager>[1]) {
  const dir = await mkdtemp(path.join(tmpdir(), "installer-jobs-"));
  const jobs = new JobManager(dir, run);
  // Cleanup runs in reverse order: drain in-flight job writes before deleting dir.
  cleanup.push(() => rm(dir, { force: true, recursive: true, maxRetries: 5 }));
  cleanup.push(() => jobs.shutdown().catch(() => {}));
  await jobs.load();
  return { jobs, dir };
}
const input = {
  instance: "default",
  password: "private-password-not-logged",
  model: {
    baseUrl: "https://example.test/v1",
    model: "test",
    apiKey: "secret-api-key",
  },
};
test("the live completed job hands off runtime paths without retaining them in job history", async () => {
  const runtime = {
    setupChoice: "pi" as const,
    environment: { LINGER_PI_PATH: "/managed/pi" },
  };
  const { jobs, dir } = await setup(
    async (_input, _signal, _emit, publishRuntime) => {
      publishRuntime?.(runtime);
      return { code: 0, state: "ready", message: "Ready" };
    },
  );
  const job = await jobs.start(input);
  await jobs.wait(job.id);
  expect(jobs.get(job.id)?.runtime).toEqual(runtime);
  expect(jobs.list()[0]?.runtime).toBeUndefined();
  expect(
    await readFile(path.join(dir, job.id + ".json"), "utf8"),
  ).not.toContain("/managed/pi");
});

test("dependency preparation can run while product installation awaits runtime and deduplicates independently", async () => {
  const { jobs } = await setup(async (value) =>
    value.preparation
      ? { code: 0, state: "ready", message: "Codex installed" }
      : { code: 4, state: "action_required", message: "Configure a runtime" },
  );
  const install = await jobs.start(input);
  await jobs.wait(install.id);
  const prepared = await jobs.start({
    instance: "default",
    preparation: "codex",
  });
  expect(prepared.id).not.toBe(install.id);
  expect(prepared.preparation).toBe("codex");
  await jobs.wait(prepared.id);
  expect(jobs.get(prepared.id)?.state).toBe("succeeded");
  expect(jobs.get(install.id)?.state).toBe("waiting_user");
});
test("late log events after a terminal state do not overwrite job message or stage", async () => {
  let emitLate!: Parameters<ConstructorParameters<typeof JobManager>[1]>[2];

  const { jobs } = await setup(async (value, _signal, emit) => {
    emitLate = emit;
    emit({ kind: "stage", stage: "runtime", message: "Installing runtime" });
    if (value.instance === "ok") {
      return { code: 0, state: "ready", message: "Install succeeded" };
    }
    return { code: 5, state: "failed", message: "Terminal failure reason" };
  });

  const failed = await jobs.start({ ...input, instance: "fail" });
  await jobs.wait(failed.id);
  emitLate({
    kind: "log",
    stage: "services",
    message: "late parallel log line",
  });
  await jobs.wait(failed.id);
  expect(jobs.get(failed.id)?.state).toBe("failed");
  expect(jobs.get(failed.id)?.stage).toBe("runtime");
  expect(jobs.get(failed.id)?.message).toBe("Terminal failure reason");

  const succeeded = await jobs.start({ ...input, instance: "ok" });
  await jobs.wait(succeeded.id);
  emitLate({
    kind: "log",
    stage: "images",
    message: "another late parallel log line",
  });
  await jobs.wait(succeeded.id);
  expect(jobs.get(succeeded.id)?.state).toBe("succeeded");
  expect(jobs.get(succeeded.id)?.stage).toBe("runtime");
  expect(jobs.get(succeeded.id)?.message).toBe("Install succeeded");
});

test("runtime model keys are removed from persisted events and job snapshots", async () => {
  const { jobs, dir } = await setup(async (_value, _signal, emit) => {
    emit({ kind: "log", message: "provider said runtime-private-key" });
    return { code: 5, state: "failed", message: "runtime-private-key" };
  });
  const job = await jobs.start({
    instance: "default",
    runtimeModel: {
      baseUrl: "https://example.test/v1",
      model: "x",
      apiKey: "runtime-private-key",
    },
  });
  await jobs.wait(job.id);
  expect(
    await readFile(path.join(dir, job.id + ".json"), "utf8"),
  ).not.toContain("runtime-private-key");
});
test("duplicate starts return current job and task survives subscriber disconnect", async () => {
  let release!: () => void;
  let count = 0;
  const { jobs } = await setup(async (_input, _signal, emit) => {
    count++;
    emit({
      kind: "stage",
      stage: "images",
      state: "running",
      message: "working",
    });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { state: "ready", code: 0, message: "Complete" };
  });
  const first = await jobs.start(input);
  cleanup.push(async () => {
    release?.();
    await jobs.wait(first.id);
  });
  const second = await jobs.start(input);
  expect(second.id).toBe(first.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(count).toBe(1);
  release();
  await jobs.wait(first.id);
  expect(jobs.get(first.id)?.state).toBe("succeeded");
});
test("public snapshots/events remove secrets and restart marks pending job interrupted", async () => {
  const { jobs, dir } = await setup(async (_input, signal, emit) => {
    emit({ kind: "log", message: `${input.password} ${input.model.apiKey}` });
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("stopped")), {
        once: true,
      }),
    );
  });
  const job = await jobs.start(input);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const raw =
    JSON.stringify(jobs.get(job.id)) + JSON.stringify(jobs.replay(job.id, 0));
  expect(raw).not.toContain(input.password);
  expect(raw).not.toContain(input.model.apiKey);
  const saved = await readFile(path.join(dir, `${job.id}.json`), "utf8");
  expect(saved).not.toContain(input.password);
  if (posixModes)
    expect((await stat(path.join(dir, `${job.id}.json`))).mode & 0o777).toBe(
      0o600,
    );
  const restarted = new JobManager(dir, async () => {});
  await restarted.load();
  expect(restarted.get(job.id)?.state).toBe("interrupted");
});
test("bounded replay returns snapshot when cursor predates retained events", async () => {
  const { jobs } = await setup(async (_input, _signal, emit) => {
    for (let i = 0; i < 550; i++) emit({ kind: "log", message: `event ${i}` });
    return { state: "ready", code: 0, message: "Done" };
  });
  const job = await jobs.start(input);
  await jobs.wait(job.id);
  const events = jobs.replay(job.id, 1);
  expect(events[0]?.kind).toBe("snapshot");
  expect(events[0]?.job?.state).toBe("succeeded");
  expect(jobs.replay(job.id, job.lastSequence).length).toBeLessThanOrEqual(501);
});

test("cancel waits through account mutation and stops at the next safe stage", async () => {
  let next!: () => void;
  let signal!: AbortSignal;
  const { jobs } = await setup(async (_input, current, emit) => {
    signal = current;
    emit({
      kind: "stage",
      stage: "account",
      state: "running",
      message: "Creating account",
    });
    await new Promise<void>((resolve) => {
      next = resolve;
    });
    emit({
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: "Checking tools",
    });
    current.throwIfAborted();
  });
  const job = await jobs.start({ instance: "default" });
  cleanup.push(async () => {
    next?.();
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const canceled = await jobs.cancel(job.id);
  expect(canceled?.state).toBe("waiting_user");
  expect(signal.aborted).toBe(false);
  next();
  await jobs.wait(job.id);
  expect(jobs.get(job.id)?.state).toBe("canceled");
});
test("waiting-user jobs retry by rechecking and can be canceled after their operation settles", async () => {
  let runs = 0;
  const { jobs } = await setup(async () => {
    runs++;
    return {
      state: "action_required",
      code: 4,
      message: "Sign in to the model tool",
    };
  });
  const first = await jobs.start({ instance: "default" });
  await jobs.wait(first.id);
  expect(jobs.get(first.id)?.state).toBe("waiting_user");
  const retried = await jobs.retry(first.id);
  await jobs.wait(retried!.id);
  expect(runs).toBe(2);
  expect((await jobs.cancel(retried!.id))?.state).toBe("canceled");
});

test("a new start replaces a job waiting for the person and checks again", async () => {
  let runs = 0;
  const { jobs, dir } = await setup(async () => {
    runs++;
    return runs === 1
      ? {
          state: "action_required",
          code: 4,
          message: "No local model fits now",
          details: { code: "LOCAL_MODELS_UNAVAILABLE" },
        }
      : { state: "ready", code: 0, message: "Complete" };
  });
  const first = await jobs.start({ instance: "default" });
  await jobs.wait(first.id);
  expect(jobs.get(first.id)?.state).toBe("waiting_user");
  // Also after a restart, which keeps a local-model wait as it was.
  const restarted = new JobManager(dir, async () => {
    runs++;
    return { state: "ready", code: 0, message: "Complete" };
  });
  await restarted.load();
  expect(restarted.get(first.id)?.state).toBe("waiting_user");
  const second = await restarted.start({ instance: "default" });
  expect(second.id).not.toBe(first.id);
  await restarted.wait(second.id);
  expect(restarted.get(first.id)?.state).toBe("canceled");
  expect(restarted.get(second.id)?.state).toBe("succeeded");
  expect(runs).toBe(2);
});

test("concurrent starts replace a waiting job with one new job", async () => {
  let runs = 0;
  const { jobs } = await setup(async () => {
    runs++;
    return runs === 1
      ? {
          state: "action_required",
          code: 4,
          message: "No local model fits now",
          details: { code: "LOCAL_MODELS_UNAVAILABLE" },
        }
      : { state: "ready", code: 0, message: "Complete" };
  });
  const first = await jobs.start({ instance: "default" });
  await jobs.wait(first.id);
  const [a, b] = await Promise.all([
    jobs.start({ instance: "default" }),
    jobs.start({ instance: "default" }),
  ]);
  expect(a.id).not.toBe(first.id);
  expect(b.id).toBe(a.id);
  await jobs.wait(a.id);
  expect(runs).toBe(2);
  expect(jobs.get(a.id)?.state).toBe("succeeded");
});

// A run that keeps working on the first choice until it is stopped, as the
// local model download does, and finishes any later one.
function switchingRun() {
  const runs: Array<string | undefined> = [];
  const signals: AbortSignal[] = [];
  let firstEnded = false;
  const startedAfterFirstEnded: boolean[] = [];
  const run: ConstructorParameters<typeof JobManager>[1] = async (
    input,
    signal,
    emit,
  ) => {
    runs.push(input.setupChoice);
    signals.push(signal);
    if (runs.length === 1) {
      emit({
        kind: "stage",
        stage: "runtime",
        state: "running",
        message:
          input.setupChoice === "local-models"
            ? "Downloading the local model…"
            : "Installing the runtime…",
        progress: { completed: 232, total: 16_100, unit: "bytes" },
      });
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () =>
          // Stopping takes a moment; the next choice waits for it.
          setTimeout(() => {
            firstEnded = true;
            reject(signal.reason);
          }, 20),
        ),
      );
    }
    startedAfterFirstEnded.push(firstEnded);
    return { state: "ready", code: 0, message: "Complete" };
  };
  return { run, runs, signals, startedAfterFirstEnded };
}

test("choosing a subscription stops the local model job instead of following it", async () => {
  const fake = switchingRun();
  const { jobs } = await setup(fake.run);
  const local = await jobs.start({
    instance: "default",
    setupChoice: "local-models",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(jobs.get(local.id)?.message).toBe("Downloading the local model…");
  // The same choice again, or a start that names none, follows the running
  // job.
  expect(
    (await jobs.start({ instance: "default", setupChoice: "local-models" })).id,
  ).toBe(local.id);
  expect((await jobs.start({ instance: "default" })).id).toBe(local.id);
  // The person quits part way, reopens and picks the subscription.
  const [codex, again] = await Promise.all([
    jobs.start({ instance: "default", setupChoice: "codex" }),
    jobs.start({ instance: "default", setupChoice: "codex" }),
  ]);
  expect(codex.id).not.toBe(local.id);
  expect(codex.setupChoice).toBe("codex");
  expect(again.id).toBe(codex.id);
  await jobs.wait(codex.id);
  expect(fake.signals[0]?.aborted).toBe(true);
  expect(jobs.get(local.id)?.state).toBe("canceled");
  expect(jobs.get(codex.id)?.state).toBe("succeeded");
  // The subscription ran once, after the local model work had ended, and no
  // later run was for the local model.
  expect(fake.runs).toEqual(["local-models", "codex"]);
  expect(fake.startedAfterFirstEnded).toEqual([true]);
  expect(jobs.list()[0]?.id).toBe(codex.id);
});

test("choosing the local model after a subscription replaces the subscription job", async () => {
  const fake = switchingRun();
  const { jobs } = await setup(fake.run);
  const codex = await jobs.start({ instance: "default", setupChoice: "codex" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const local = await jobs.start({
    instance: "default",
    setupChoice: "local-models",
  });
  expect(local.id).not.toBe(codex.id);
  expect(local.setupChoice).toBe("local-models");
  await jobs.wait(local.id);
  expect(jobs.get(codex.id)?.state).toBe("canceled");
  expect(jobs.get(local.id)?.state).toBe("succeeded");
  expect(fake.runs).toEqual(["codex", "local-models"]);
  expect(fake.startedAfterFirstEnded).toEqual([true]);
});

// A run whose first job is starting the services, a step that only stops at
// its end, and stays there until `finish` is called.
function servicesRun() {
  const runs: Array<string | undefined> = [];
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let markEnteredServices!: () => void;
  const enteredServices = new Promise<void>(
    (resolve) => (markEnteredServices = resolve),
  );
  let firstEnded = false;
  const startedAfterFirstEnded: boolean[] = [];
  const run: ConstructorParameters<typeof JobManager>[1] = async (
    input,
    _signal,
    emit,
  ) => {
    runs.push(input.setupChoice);
    if (runs.length === 1) {
      emit({
        kind: "stage",
        stage: "services",
        state: "running",
        message: "Starting the services…",
      });
      markEnteredServices();
      await finished;
      firstEnded = true;
    } else startedAfterFirstEnded.push(firstEnded);
    return { state: "ready", code: 0, message: "Complete" };
  };
  return {
    run,
    runs,
    finish,
    enteredServices,
    get firstEnded() {
      return firstEnded;
    },
    startedAfterFirstEnded,
  };
}

// Guard against deadlocking on the blocked services job, with enough headroom
// for multiple real atomicPrivate fsync calls on loaded CI disks.
const settled = <T>(value: Promise<T>, ms = 10_000) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    value,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`not settled in ${ms} ms`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
};

test("a start that replaces a job starting its services answers at once and runs after it", async () => {
  const fake = servicesRun();
  const { jobs } = await setup(fake.run);
  cleanup.push(async () => fake.finish());
  const codex = await jobs.start({ instance: "default", setupChoice: "codex" });
  await fake.enteredServices;
  expect(jobs.get(codex.id)?.stage).toBe("services");
  // The person quit while the services were starting, reopened and chose
  // the local model. The request is answered while the Codex job goes on.
  const [local, again] = await settled(
    Promise.all([
      jobs.start({ instance: "default", setupChoice: "local-models" }),
      jobs.start({ instance: "default", setupChoice: "local-models" }),
    ]),
  );
  expect(fake.firstEnded).toBe(false);
  expect(local.id).not.toBe(codex.id);
  expect(local).toMatchObject({ state: "queued", setupChoice: "local-models" });
  expect(again.id).toBe(local.id);
  expect((await settled(jobs.start({ instance: "default" }))).id).toBe(
    local.id,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(jobs.get(codex.id)).toMatchObject({
    state: "waiting_user",
    message: "Stopping after the current step.",
  });
  expect(jobs.get(local.id)?.state).toBe("queued");
  expect(jobs.busy).toBe(true);
  expect(fake.runs).toEqual(["codex"]);
  fake.finish();
  await jobs.wait(local.id);
  expect(jobs.get(codex.id)?.state).toBe("canceled");
  expect(jobs.get(local.id)?.state).toBe("succeeded");
  expect(fake.runs).toEqual(["codex", "local-models"]);
  expect(fake.startedAfterFirstEnded).toEqual([true]);
  expect(jobs.busy).toBe(false);
});

test("choosing again while a replacement waits still runs after the first job", async () => {
  const fake = servicesRun();
  const { jobs } = await setup(fake.run);
  cleanup.push(async () => fake.finish());
  const codex = await jobs.start({ instance: "default", setupChoice: "codex" });
  await fake.enteredServices;
  const local = await settled(
    jobs.start({ instance: "default", setupChoice: "local-models" }),
  );
  // Back to the subscription before the Codex job has ended.
  const claude = await settled(
    jobs.start({ instance: "default", setupChoice: "claude" }),
  );
  expect(fake.firstEnded).toBe(false);
  expect(claude.id).not.toBe(local.id);
  expect(jobs.get(local.id)?.state).toBe("canceled");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(jobs.get(claude.id)?.state).toBe("queued");
  expect(fake.runs).toEqual(["codex"]);
  fake.finish();
  await jobs.wait(claude.id);
  expect(jobs.get(claude.id)?.state).toBe("succeeded");
  expect(jobs.get(codex.id)?.state).toBe("canceled");
  // The canceled local model job never ran.
  expect(fake.runs).toEqual(["codex", "claude"]);
  expect(fake.startedAfterFirstEnded).toEqual([true]);
});

test("shutdown stops a replacement that is still waiting before it runs", async () => {
  const fake = servicesRun();
  const { jobs } = await setup(fake.run);
  cleanup.push(async () => fake.finish());
  const codex = await jobs.start({ instance: "default", setupChoice: "codex" });
  await fake.enteredServices;
  const local = await settled(
    jobs.start({ instance: "default", setupChoice: "local-models" }),
  );
  expect(fake.firstEnded).toBe(false);
  const stopped = jobs.shutdown();
  await new Promise((resolve) => setTimeout(resolve, 20));
  fake.finish();
  await settled(stopped);
  expect(jobs.get(codex.id)?.state).toBe("canceled");
  expect(jobs.get(local.id)?.state).toBe("canceled");
  expect(fake.runs).toEqual(["codex"]);
});

test("shutdown cancels owned work and flushes final state before releasing ownership", async () => {
  const { jobs, dir } = await setup(async (_input, signal) => {
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("stopped")), {
        once: true,
      }),
    );
  });
  const job = await jobs.start({ instance: "default" });
  await jobs.shutdown();
  expect(jobs.get(job.id)?.state).toBe("canceled");
  expect(
    JSON.parse(await readFile(path.join(dir, `${job.id}.json`), "utf8")).job
      .state,
  ).toBe("canceled");
});

test.each([
  undefined,
  { state: "unexpected", code: 0 },
  { state: "ready", code: 5 },
])(
  "does not claim success for malformed installation outcome %#",
  async (outcome) => {
    const { jobs } = await setup(async () => outcome);
    const job = await jobs.start({ instance: "default" });
    await jobs.wait(job.id);
    expect(jobs.get(job.id)?.state).toBe("failed");
    expect(jobs.get(job.id)?.errorCode).toBe("INSTALL_RESULT_INVALID");
  },
);

test.each([
  ["RUNTIME_PLAN_REFUSED", "RUNTIME_PLAN_REFUSED"],
  ["RUNTIME_ACTION_FAILED", "RUNTIME_ACTION_FAILED"],
  ["RUNTIME_EXTENSIONS_FAILED", "RUNTIME_EXTENSIONS_FAILED"],
  ["NATIVE_SOURCE_INSTALLATION_FAILED", "INSTALL_FAILED"],
])(
  "a failed installation with runtime cause %s reports it as %s",
  async (code, errorCode) => {
    const { jobs } = await setup(async () => ({
      code: 5,
      state: "failed",
      message: "The runtime could not be installed.",
      details: { code, stage: "runtime" },
    }));
    const job = await jobs.start({ instance: "default" });
    await jobs.wait(job.id);
    expect(jobs.get(job.id)).toMatchObject({ state: "failed", errorCode });
  },
);

test("a runtime failure stays on the persisted job after checkout cleanup logs", async () => {
  const { jobs, dir } = await setup(async (_input, _signal, emit) => {
    emit({
      kind: "stage",
      stage: "runtime",
      state: "failed",
      message: "Could not mount the model endpoint.",
    });
    emit({
      kind: "log",
      stage: "services",
      message: "Stopping PostgreSQL after the installation failure.",
    });
    return {
      code: 1,
      state: "failed",
      message: "Could not mount the model endpoint.",
      details: { stage: "runtime" },
    };
  });
  const job = await jobs.start({ instance: "default" });
  await jobs.wait(job.id);
  const saved: unknown = JSON.parse(
    await readFile(path.join(dir, `${job.id}.json`), "utf8"),
  );
  expect(saved).toMatchObject({
    job: {
      state: "failed",
      stage: "runtime",
      stages: expect.arrayContaining([
        expect.objectContaining({
          id: "runtime",
          state: "failed",
          message: "Could not mount the model endpoint.",
        }),
      ]),
    },
    events: expect.arrayContaining([
      expect.objectContaining({
        kind: "stage",
        stage: "runtime",
        state: "failed",
      }),
    ]),
  });
});

const localPlan = {
  planId: "a".repeat(64),
  gpuIndex: 1,
  gpuName: "NVIDIA Test",
  llm: "Qwen",
  contextWindow: 32768,
  downloadBytes: 123,
  diskBytes: 456,
  memoryBytes: 789,
  components: ["Qwen", "Pi"],
  warnings: ["Review resources"],
};
test("local model approval survives snapshots and exposes only public plan fields", async () => {
  const { jobs, dir } = await setup(async () => ({
    state: "action_required",
    code: 4,
    message: "Review plan",
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: {
        ...localPlan,
        secret: "hidden",
        deploy_dir: "/private/models",
      },
    },
  }));
  const job = await jobs.start({ instance: "default" });
  await jobs.wait(job.id);
  expect(jobs.get(job.id)).toMatchObject({
    state: "waiting_user",
    errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
    localModelsPlan: localPlan,
  });
  expect(JSON.stringify(jobs.get(job.id))).not.toContain("/private/models");
  const restarted = new JobManager(dir, async () => {});
  await restarted.load();
  expect(restarted.get(job.id)).toMatchObject({
    state: "waiting_user",
    localModelsPlan: localPlan,
  });
});
test("malformed or secret-bearing local plan is never published", async () => {
  const { jobs } = await setup(async () => ({
    state: "action_required",
    code: 4,
    message: "Review",
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { ...localPlan, gpuName: "token=private-key" },
    },
  }));
  const job = await jobs.start(input);
  await jobs.wait(job.id);
  expect(jobs.get(job.id)).not.toHaveProperty("localModelsPlan");
  expect(JSON.stringify(jobs.get(job.id))).not.toContain("private-key");
});
test("local plan keeps its approval id when a review line carries a URL or path", async () => {
  const { jobs } = await setup(async () => ({
    state: "action_required",
    code: 4,
    message: "Review",
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: {
        ...localPlan,
        components: [...localPlan.components, "/home/user/models"],
        warnings: [
          "qwen3.8-27b: Apache-2.0 https://huggingface.co/Qwen/Qwen3.8-27B/blob/main/LICENSE",
          ...localPlan.warnings,
        ],
      },
    },
  }));
  const job = await jobs.start(input);
  await jobs.wait(job.id);
  expect(jobs.get(job.id)?.localModelsPlan).toEqual(localPlan);
  expect(JSON.stringify(jobs.get(job.id))).not.toContain("huggingface");
});
test("local model recovery uses an explicit safe code and retries discard spent approval", async () => {
  const values: unknown[] = [];
  const { jobs } = await setup(async (value) => {
    values.push(value);
    return {
      state: "action_required",
      code: 4,
      message: "Review updated plan",
      details: {
        code: "LOCAL_MODELS_RECOVERY_REQUIRED",
        causeCode: "STACK_COMPONENT_FAILED",
        reasons: ["binding-unavailable", "INVALID REASON"],
      },
    };
  });
  const job = await jobs.start({
    instance: "default",
    localModelsApproval: localPlan.planId,
  });
  await jobs.wait(job.id);
  expect(jobs.get(job.id)).toMatchObject({
    state: "waiting_user",
    errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
    errorCauseCode: "STACK_COMPONENT_FAILED",
    errorReasons: ["binding-unavailable"],
  });
  const retry = await jobs.retry(job.id);
  await jobs.wait(retry!.id);
  expect(values[1]).not.toHaveProperty("localModelsApproval");
});
test("local model recovery keeps valid GPU memory counts and drops others", async () => {
  for (const [gpuMemory, want] of [
    [
      { freeBytes: 8_268_000_000, requiredBytes: 6_442_450_944 },
      { freeBytes: 8_268_000_000, requiredBytes: 6_442_450_944 },
    ],
    [{ freeBytes: -1, requiredBytes: 6_442_450_944 }, undefined],
    [{ freeBytes: "7.7 GB", requiredBytes: 6_442_450_944 }, undefined],
    [undefined, undefined],
  ] as const) {
    const { jobs } = await setup(async () => ({
      state: "action_required",
      code: 4,
      message: "Local model installation or verification did not finish",
      details: {
        code: "LOCAL_MODELS_RECOVERY_REQUIRED",
        causeCode: "STACK_VRAM_INSUFFICIENT",
        ...(gpuMemory ? { gpuMemory } : {}),
      },
    }));
    const job = await jobs.start({ instance: "default" });
    await jobs.wait(job.id);
    expect(jobs.get(job.id)).toMatchObject({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      errorCauseCode: "STACK_VRAM_INSUFFICIENT",
    });
    expect(jobs.get(job.id)?.errorGpuMemory).toEqual(want);
  }
});
test("drops invalid causeCode values from public job snapshots", async () => {
  const { jobs } = await setup(async () => ({
    state: "action_required",
    code: 4,
    message: "Planner stopped",
    details: {
      code: "LOCAL_MODELS_UNAVAILABLE",
      causeCode: "not valid /path",
    },
  }));
  const job = await jobs.start({ instance: "default" });
  await jobs.wait(job.id);
  expect(jobs.get(job.id)).toMatchObject({
    state: "waiting_user",
    errorCode: "LOCAL_MODELS_UNAVAILABLE",
  });
  expect(jobs.get(job.id)?.errorCauseCode).toBeUndefined();
});
test("local model runtime byte and component progress replays after manager reload", async () => {
  const { jobs, dir } = await setup(async (_input, _signal, emit) => {
    emit({
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: "Downloading local models",
      progress: { completed: 50, total: 100, unit: "bytes" },
    });
    emit({
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: "Verifying local models",
      progress: { completed: 2, total: 7, unit: "components" },
    });
    return {
      code: 4,
      state: "action_required",
      message: "Review",
      details: { code: "LOCAL_MODELS_RECOVERY_REQUIRED" },
    };
  });
  const job = await jobs.start({ instance: "default" });
  await jobs.wait(job.id);
  const restarted = new JobManager(dir, async () => {});
  await restarted.load();
  expect(
    restarted
      .replay(job.id, 0)
      .filter((event) => event.progress)
      .map((event) => event.progress),
  ).toEqual([
    { completed: 50, total: 100, unit: "bytes" },
    { completed: 2, total: 7, unit: "components" },
  ]);
});

test("model continuation after manager reload preserves private advanced settings and replaces only authority", async () => {
  const original = {
    ...input,
    email: "private-owner@example.test",
    computerName: "Owner computer",
    shareGpu: false,
    port: 8099,
    runtimeModel: {
      baseUrl: "https://runtime.example.test/v1",
      model: "runtime-model",
      apiKey: "private-runtime-key",
    },
    localModelsApproval: "b".repeat(64),
  };
  const { jobs, dir } = await setup(async () => ({
    state: "action_required",
    code: 4,
    message: "Review",
    details: { code: "LOCAL_MODELS_RECOVERY_REQUIRED" },
  }));
  const first = await jobs.start(original);
  await jobs.wait(first.id);
  expect(first).toMatchObject({ shareGpu: false });
  const received: unknown[] = [];
  const restarted = new JobManager(dir, async (value) => {
    received.push(value);
    return {
      state: "action_required",
      code: 4,
      message: "Review",
      details: {
        code: "LOCAL_MODELS_APPROVAL_REQUIRED",
        localModelsPlan: localPlan,
      },
    };
  });
  await restarted.load();
  const reviewed = await restarted.retry(first.id, { localModelsReplan: true });
  await restarted.wait(reviewed!.id);
  const settings = { ...original };
  delete (settings as Partial<typeof original>).localModelsApproval;
  expect(received[0]).toEqual({ ...settings, localModelsReplan: true });
  expect(restarted.get(first.id)?.state).toBe("canceled");
  const approved = await restarted.retry(reviewed!.id, {
    localModelsApproval: localPlan.planId,
  });
  await restarted.wait(approved!.id);
  expect(received[1]).toEqual({
    ...settings,
    localModelsApproval: localPlan.planId,
  });
  expect(restarted.get(reviewed!.id)?.state).toBe("canceled");
  const publicState =
    JSON.stringify(restarted.list()) +
    JSON.stringify(restarted.replay(approved!.id, 0));
  for (const secret of [
    original.password,
    original.model.apiKey,
    original.runtimeModel.apiKey,
  ])
    expect(publicState).not.toContain(secret);
});

test("lists the latest successor before its canceled plan across manager reload", async () => {
  const { jobs, dir } = await setup(async () => ({
    state: "action_required",
    code: 4,
    message: "Review",
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: localPlan,
    },
  }));
  const first = await jobs.start({ instance: "default" });
  await jobs.wait(first.id);
  const successor = await jobs.retry(first.id, {
    localModelsApproval: localPlan.planId,
  });
  await jobs.wait(successor!.id);
  // Equal wall-clock timestamps can occur during immediate continuations. UUID/file order is not chronological.
  for (const [id, state, createdAt] of [
    [first.id, "canceled", "2026-01-01T00:00:00.000Z"],
    [successor!.id, "succeeded", "2026-01-01T00:00:00.001Z"],
  ] as const) {
    const filename = path.join(dir, `${id}.json`);
    const saved = JSON.parse(await readFile(filename, "utf8"));
    saved.job.state = state;
    saved.job.createdAt = createdAt;
    saved.job.updatedAt = "2026-01-01T00:00:00.002Z";
    await privateWrite(filename, saved);
  }
  const restarted = new JobManager(dir, async () => {});
  await restarted.load();
  expect(restarted.list().map((job) => job.id)).toEqual([
    successor!.id,
    first.id,
  ]);
  const restartedAgain = new JobManager(dir, async () => {});
  await restartedAgain.load();
  expect(restartedAgain.list().map((job) => job.id)).toEqual([
    successor!.id,
    first.id,
  ]);
});

test("lists a running successor before its canceled model plan immediately", async () => {
  let calls = 0;
  const { jobs } = await setup(async (_input, signal) => {
    if (++calls === 1)
      return {
        state: "action_required",
        code: 4,
        message: "Review",
        details: {
          code: "LOCAL_MODELS_APPROVAL_REQUIRED",
          localModelsPlan: localPlan,
        },
      };
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("Stopped")), {
        once: true,
      }),
    );
  });
  const first = await jobs.start({ instance: "default" });
  await jobs.wait(first.id);
  const successor = await jobs.retry(first.id, {
    localModelsApproval: localPlan.planId,
  });
  expect(jobs.list()[0]).toMatchObject({ id: successor!.id, state: "running" });
  await jobs.shutdown();
});
test("auth wait and stage byte progress survive reload and retry preserves private selected configuration", async () => {
  const { jobs, dir } = await setup(async (_value, _signal, emit) => {
    emit({
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: "Installing runtime",
      progress: { completed: 128, total: 1024, unit: "bytes" },
    });
    emit({
      kind: "stage",
      stage: "images",
      state: "running",
      message: "Pulling images",
      progress: { completed: 256, unit: "bytes" },
    });
    return {
      code: 4,
      state: "action_required",
      message: "Sign in",
      details: {
        code: "RUNTIME_AUTH_REQUIRED",
        runtime: "claude",
        executable: "/private/secret",
        loginCommand: "claude auth login",
        loginInstructions: "Complete sign-in in your browser.",
      },
    };
  });
  const job = await jobs.start({ ...input, setupChoice: "claude" });
  await jobs.wait(job.id);
  const calls: unknown[] = [];
  const loaded = new JobManager(dir, async (value) => {
    calls.push(value);
    return { code: 0, state: "ready", message: "Ready" };
  });
  await loaded.load();
  expect(loaded.get(job.id)).toMatchObject({
    state: "waiting_user",
    setupChoice: "claude",
    runtimeAuth: { runtime: "claude", loginCommand: "claude auth login" },
  });
  expect(
    loaded.get(job.id)?.stages.find((stage) => stage.id === "runtime")
      ?.progress,
  ).toEqual({ completed: 128, total: 1024, unit: "bytes" });
  expect(
    loaded.get(job.id)?.stages.find((stage) => stage.id === "images")?.progress,
  ).toEqual({ completed: 256, unit: "bytes" });
  expect(JSON.stringify(loaded.get(job.id))).not.toContain("/private/secret");
  const retry = await loaded.retry(job.id);
  await loaded.wait(retry!.id);
  expect(calls).toEqual([{ ...input, setupChoice: "claude" }]);
});
test("a long failure keeps its first line and the cause at its end", async () => {
  const noise = Array.from(
    { length: 80 },
    (_, i) => ` Volume linger_source-modules-${i} Created`,
  ).join("\n");
  const { jobs } = await setup(async () => ({
    code: 1,
    state: "failed",
    message: `Source Docker up failed.${noise}\npostgres log:\nls: cannot open directory '/docker-entrypoint-initdb.d/': Permission denied`,
  }));
  const job = await jobs.start({ instance: "default" });
  await jobs.wait(job.id);
  const message = jobs.get(job.id)!.message ?? "";
  expect(message.length).toBeLessThanOrEqual(2000);
  expect(message.startsWith("Source Docker up failed.")).toBe(true);
  expect(message.endsWith("Permission denied")).toBe(true);
});
test("chunk progress replaces the previous update and keeps the log lines", async () => {
  const { jobs, dir } = await setup(async (_input, _signal, emit) => {
    for (const step of ["Copying bundled PostgreSQL", "Copying bundled Go"])
      for (let chunk = 1; chunk <= 400; chunk++) {
        emit({
          kind: "stage",
          stage: "release",
          state: "running",
          message: step,
          progress: { completed: chunk, total: 400, unit: "bytes" },
        });
        if (chunk % 100 === 0)
          emit({ kind: "log", message: `${step}: ${chunk} chunks` });
      }
    return { code: 0, state: "ready", message: "Ready" };
  });
  const job = await jobs.start({ instance: "default" });
  await jobs.wait(job.id);
  const events = jobs.replay(job.id, 0);
  expect(events.filter((event) => event.kind === "log")).toHaveLength(8);
  // One update per run of chunks between two log lines.
  const updates = events.filter((event) => event.progress);
  expect(updates).toHaveLength(8);
  expect(updates.at(-1)?.progress).toEqual({
    completed: 400,
    total: 400,
    unit: "bytes",
  });
  const sequences = events.map((event) => event.sequence);
  expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  const loaded = new JobManager(dir, async () => {});
  await loaded.load();
  expect(loaded.replay(job.id, 0)).toHaveLength(events.length);
});
test("a step update without a counter clears the finished download's bytes", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { jobs } = await setup(async (_input, _signal, emit) => {
    emit({
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: "Downloading the local model…",
      progress: { completed: 5, total: 10, unit: "bytes", bytesPerSecond: 2 },
    });
    emit({
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: "Installing the selected Harness…",
    });
    await held;
    return { code: 0, state: "ready", message: "Ready" };
  });
  const job = await jobs.start({ instance: "default" });
  cleanup.push(async () => release());
  await vi.waitFor(() =>
    expect(jobs.get(job.id)?.message).toBe("Installing the selected Harness…"),
  );
  expect(
    jobs.get(job.id)?.stages.find((stage) => stage.id === "runtime")?.progress,
  ).toBeUndefined();
  release();
  await jobs.wait(job.id);
});

test("cancel aborts parallel runtimeSignal immediately during account while deferring main signal until runtime stage", async () => {
  let releaseAccount!: () => void;
  const accountHeld = new Promise<void>(
    (resolve) => (releaseAccount = resolve),
  );
  let mainSignal!: AbortSignal;
  let parallelRuntimeSignal!: AbortSignal;
  let markInAccount!: () => void;
  const inAccount = new Promise<void>((resolve) => (markInAccount = resolve));
  const { jobs } = await setup(
    async (_input, signal, emit, _publishRuntime, runtimeSignal) => {
      mainSignal = signal;
      parallelRuntimeSignal = runtimeSignal!;
      emit({
        kind: "stage",
        stage: "account",
        state: "running",
        message: "Preparing local account and workspace…",
      });
      markInAccount();
      await accountHeld;
      emit({
        kind: "stage",
        stage: "runtime",
        state: "running",
        message: "Finishing AI runtime setup…",
      });
      signal.throwIfAborted();
      return { code: 0, state: "ready", message: "Ready" };
    },
  );
  const job = await jobs.start({
    instance: "default",
    setupChoice: "local-models",
  });
  cleanup.push(async () => releaseAccount());
  await inAccount;

  const canceled = await jobs.cancel(job.id);
  expect(canceled?.state).toBe("waiting_user");
  expect(parallelRuntimeSignal.aborted).toBe(true);
  expect(mainSignal.aborted).toBe(false);

  releaseAccount();
  await jobs.wait(job.id);
  expect(mainSignal.aborted).toBe(true);
  expect(jobs.get(job.id)?.state).toBe("canceled");
});

test("shutdown immediately aborts both runtimeSignal and main signal during account even after an earlier cancel", async () => {
  let mainSignal!: AbortSignal;
  let parallelRuntimeSignal!: AbortSignal;
  let markInAccount!: () => void;
  const inAccount = new Promise<void>((resolve) => (markInAccount = resolve));
  const { jobs } = await setup(
    async (_input, signal, emit, _publishRuntime, runtimeSignal) => {
      mainSignal = signal;
      parallelRuntimeSignal = runtimeSignal!;
      emit({
        kind: "stage",
        stage: "account",
        state: "running",
        message: "Preparing local account and workspace…",
      });
      markInAccount();
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stopped")), {
          once: true,
        }),
      );
      return { code: 0, state: "ready", message: "Ready" };
    },
  );
  const job = await jobs.start({
    instance: "default",
    setupChoice: "local-models",
  });
  await inAccount;

  const canceled = await jobs.cancel(job.id);
  expect(canceled?.state).toBe("waiting_user");
  expect(parallelRuntimeSignal.aborted).toBe(true);
  expect(mainSignal.aborted).toBe(false);

  await settled(jobs.shutdown());
  expect(mainSignal.aborted).toBe(true);
  expect(jobs.get(job.id)?.state).toBe("canceled");
});
