import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import {
  hasSavedLocalModelsPlan,
  isLocalRuntimeModel,
  localModelsDegradedFromError,
  localModelsDegradedFromOutcome,
  localModelsEnvironment,
  localModelsLockFile,
  prepareLocalModels,
  reasonCodeList,
  restoreByokSource,
  restoreLocalModels,
  stackProgress,
  withLocalModelsLock,
  type LocalModelsPlanSummary,
} from "./local-models.js";
import { lastJsonObject } from "./byok-source.js";
import { writeSetupChoice } from "./setup-selection.js";
import {
  localmodelsStateDirectory,
  readResumeLocalModels,
  writeResumeLocalModels,
  type runLocalmodels,
} from "./localmodels-tool.js";
import { expectPrivate } from "./test-support/private.js";
import {
  atomicPrivate,
  INSTANCE_BUSY,
  privateDirectory,
  type Instance,
} from "./instance.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});

const MODEL_ID = "qwen3.8-27b-iq3s:UD-IQ3_S";
const PI_MODEL = "localmodels-lib-qwen3-8-27b-iq3s-ud-iq3-s/qwen3.8-27b";

interface FakeModelRow {
  id: string;
  name?: string;
  pi_model?: string;
  state: string;
  pool?: string;
  context_tokens?: number;
  download_bytes?: number;
  memory_bytes?: number;
  recommended?: boolean;
  fits_now?: boolean;
  availability?: { downloadable: boolean; reason?: { code: string } };
  license?: string;
  error?: {
    code?: string;
    detail?: string;
    pool?: string;
    need_bytes?: number;
    free_bytes?: number;
  };
}

function libraryStatusOutput(
  models: FakeModelRow[],
  gpus: { index: number; name: string }[] = [{ index: 0, name: "RTX 4090" }],
) {
  return JSON.stringify({
    schema: "localmodels.library-status/v1",
    host: {
      platform: "linux",
      arch: "x86_64",
      gpus,
    },
    models: models.map((m) => ({
      id: m.id,
      name: m.name ?? "Qwen 3.8 27B",
      pi_model: m.pi_model ?? PI_MODEL,
      state: m.state,
      pool: m.pool ?? "gpu:0",
      context_tokens: m.context_tokens ?? 131072,
      download_bytes: m.download_bytes ?? 14_000_000_000,
      memory_bytes: m.memory_bytes ?? 18_000_000_000,
      recommended: m.recommended ?? false,
      fits_now: m.fits_now ?? true,
      availability: m.availability ?? { downloadable: true },
      ...(m.license ? { license: m.license } : {}),
      ...(m.error ? { error: m.error } : {}),
    })),
  });
}

async function fixture(
  initialModels: FakeModelRow[] = [
    {
      id: MODEL_ID,
      state: "absent",
      recommended: true,
      fits_now: true,
      license: "Apache-2.0",
    },
  ],
) {
  const home = await mkdtemp(path.join(os.tmpdir(), "model-library-"));
  roots.push(home);
  const root = path.join(home, "instances/test");
  await mkdir(root, { recursive: true });
  let models = initialModels;
  const setModels = (next: FakeModelRow[]) => {
    models = next;
  };
  const call = vi.fn<typeof runLocalmodels>(async (_home, args, options) => {
    if (args[0] === "library" && args[1] === "status") {
      return { code: 0, stdout: libraryStatusOutput(models), stderr: "" };
    }
    if (args[0] === "library" && args[1] === "download") {
      options?.onOutput?.(
        `${JSON.stringify({
          schema: "localmodels.library-event/v1",
          event: "progress",
          model: args[2],
          phase: "download",
          done: 500,
          total: 1000,
          bytes_per_second: 250,
        })}\n`,
      );
      const resultLine = JSON.stringify({
        schema: "localmodels.library-event/v1",
        event: "result",
        ok: true,
        model: { id: args[2], state: "loaded", pi_model: PI_MODEL },
      });
      options?.onOutput?.(`${resultLine}\n`);
      models = models.map((m) =>
        m.id === args[2] ? { ...m, state: "loaded" } : m,
      );
      return { code: 0, stdout: `${resultLine}\n`, stderr: "" };
    }
    if (args[0] === "library" && args[1] === "load") {
      models = models.map((m) =>
        m.id === args[2] ? { ...m, state: "loaded" } : m,
      );
      return {
        code: 0,
        stdout: `${JSON.stringify({
          schema: "localmodels.library-event/v1",
          event: "result",
          ok: true,
          model: { id: args[2], state: "loaded", pi_model: PI_MODEL },
        })}\n`,
        stderr: "",
      };
    }
    if (args[0] === "library" && args[1] === "unload") {
      models = models.map((m) =>
        m.id === args[2] ? { ...m, state: "idle", error: undefined } : m,
      );
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  return {
    home,
    instance: { root } as Instance,
    call,
    setModels,
    options: { signal: new AbortController().signal, onEvent: vi.fn() },
  };
}

test("plans directly via library status without --direct or stack commands and requires approval", async () => {
  const f = await fixture();
  const result = await prepareLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  expect(result).toMatchObject({
    code: 4,
    state: "action_required",
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: {
        llm: MODEL_ID,
        gpuIndex: 0,
        gpuName: "RTX 4090",
        contextWindow: 131072,
        downloadBytes: 14_000_000_000,
        diskBytes: 14_000_000_000,
        memoryBytes: 18_000_000_000,
        components: [MODEL_ID, "Pi"],
        warnings: [`${MODEL_ID}: Apache-2.0`],
      },
    },
  });
  const plan = (result?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan;
  expect(plan.planId).toMatch(/^[a-f0-9]{64}$/);
  expect(f.call).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls[0]?.[1]).toEqual([
    "library",
    "status",
    "--base-dir",
    path.join(f.home, "runtime", "localmodels", "models"),
    "--json",
  ]);
  expect(await hasSavedLocalModelsPlan(f.home)).toBe(true);
  await expectPrivate(path.join(f.home, "runtime/localmodels/plan.json"));
});

test("plans exactly the model picked in setup and keeps it through approval", async () => {
  const f = await fixture([
    { id: MODEL_ID, state: "absent", recommended: true, fits_now: true },
    {
      id: "inkling-2-mini:UD-Q4_K_M",
      pi_model: "localmodels-lib-inkling/inkling",
      state: "absent",
      recommended: false,
      fits_now: true,
    },
  ]);
  const picked = { ...f.options, localModel: "inkling-2-mini:UD-Q4_K_M" };
  const first = await prepareLocalModels(f.instance, picked, {
    localmodels: f.call,
  });
  const plan = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan;
  expect(plan.llm).toBe("inkling-2-mini:UD-Q4_K_M");
  expect(
    await prepareLocalModels(
      f.instance,
      { ...picked, localModelsApproval: plan.planId },
      { localmodels: f.call },
    ),
  ).toBeUndefined();
  expect(
    f.call.mock.calls.some(
      ([, args]) =>
        args[1] === "download" && args[2] === "inkling-2-mini:UD-Q4_K_M",
    ),
  ).toBe(true);
  // Picking another model replans for it; an unknown model returns unavailable.
  const replanned = await prepareLocalModels(
    f.instance,
    { ...f.options, localModel: MODEL_ID },
    { localmodels: f.call },
  );
  expect(
    (replanned?.details as { localModelsPlan: LocalModelsPlanSummary })
      .localModelsPlan.llm,
  ).toBe(MODEL_ID);
  const missing = await prepareLocalModels(
    f.instance,
    { ...f.options, localModel: "unknown-model:Q4_K_M" },
    { localmodels: f.call },
  );
  expect(missing).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_UNAVAILABLE" },
  });
});

test("wrong approval never downloads and returns the saved plan summary", async () => {
  const f = await fixture();
  const first = await prepareLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  const savedPlan = (
    first?.details as { localModelsPlan: LocalModelsPlanSummary }
  ).localModelsPlan;
  f.call.mockClear();

  const second = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsApproval: "c".repeat(64) },
    { localmodels: f.call },
  );
  expect(second).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: savedPlan,
    },
  });
  expect(f.call.mock.calls.some(([, args]) => args[1] === "download")).toBe(
    false,
  );
});

test("downloads and loads the approved model with streaming byte progress, then skips re-download on repeat", async () => {
  const f = await fixture();
  const events: unknown[] = [];
  const first = await prepareLocalModels(
    f.instance,
    { ...f.options, onEvent: (e) => events.push(e) },
    { localmodels: f.call },
  );
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockClear();

  expect(
    await prepareLocalModels(
      f.instance,
      {
        ...f.options,
        localModelsApproval: planId,
        onEvent: (e) => events.push(e),
      },
      { localmodels: f.call },
    ),
  ).toBeUndefined();

  expect(f.call.mock.calls.map(([, args]) => args)).toEqual([
    [
      "library",
      "status",
      "--base-dir",
      path.join(f.home, "runtime", "localmodels", "models"),
      "--json",
    ],
    [
      "library",
      "download",
      MODEL_ID,
      "--base-dir",
      path.join(f.home, "runtime", "localmodels", "models"),
      "--jsonl",
    ],
  ]);
  expect(events).toContainEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the local model…",
    progress: {
      completed: 500,
      total: 1000,
      unit: "bytes",
      subject: "model",
      bytesPerSecond: 250,
    },
  });

  const persisted = JSON.parse(
    await readFile(path.join(f.home, "runtime/localmodels/plan.json"), "utf8"),
  ) as { approved: boolean };
  expect(persisted.approved).toBe(true);

  // Subsequent run sees the approved plan's model already loaded and returns immediately.
  f.call.mockClear();
  expect(
    await prepareLocalModels(f.instance, f.options, { localmodels: f.call }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args[1])).toEqual(["status"]);
});

test("reloads an idle approved model instead of re-downloading", async () => {
  const f = await fixture([
    { id: MODEL_ID, state: "idle", recommended: true, fits_now: true },
  ]);
  const first = await prepareLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockClear();

  expect(
    await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: planId },
      { localmodels: f.call },
    ),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args[1])).toEqual([
    "status",
    "load",
  ]);
});

test("carries the free and needed GPU memory when a library load has no room on a GPU", async () => {
  const freeBytes = Math.round(7.7 * 1024 ** 3);
  const needBytes = 6 * 1024 ** 3;
  for (const [pool, gpuMemory] of [
    ["gpu:0", { freeBytes, requiredBytes: needBytes }],
    ["system", undefined],
    ["unified", undefined],
  ] as const) {
    const f = await fixture([
      { id: MODEL_ID, state: "idle", recommended: true, fits_now: true },
    ]);
    const first = await prepareLocalModels(f.instance, f.options, {
      localmodels: f.call,
    });
    const planId = (
      first?.details as { localModelsPlan: LocalModelsPlanSummary }
    ).localModelsPlan.planId;
    const original = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (...a) => {
      if (a[1][1] !== "load") return original(...a);
      const line = JSON.stringify({
        schema: "localmodels.library-event/v1",
        event: "error",
        code: "LOAD_NO_ROOM",
        detail: "not enough free memory to load the model",
        model: MODEL_ID,
        pool,
        need_bytes: needBytes,
        free_bytes: freeBytes,
        min_need_bytes: needBytes,
        shortfall_bytes: 0,
        can_force: false,
      });
      a[2]?.onOutput?.(`${line}\n`);
      return { code: 2, stdout: `${line}\n`, stderr: "" };
    });
    const outcome = await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: planId },
      { localmodels: f.call },
    );
    expect(outcome).toMatchObject({
      code: 4,
      details: {
        code: "LOCAL_MODELS_RECOVERY_REQUIRED",
        causeCode: "LOAD_NO_ROOM",
      },
    });
    expect(
      (outcome?.details as { gpuMemory?: unknown } | undefined)?.gpuMemory,
    ).toEqual(gpuMemory);
  }
});

// A `library load` that refuses for lack of room in a memory pool.
function noRoom(pool: string) {
  const line = JSON.stringify({
    schema: "localmodels.library-event/v1",
    event: "error",
    code: "LOAD_NO_ROOM",
    detail: "not enough free memory to load the model",
    pool,
    need_bytes: 6 * 1024 ** 3,
    free_bytes: Math.round(7.7 * 1024 ** 3),
  });
  return { code: 2, stdout: `${line}\n`, stderr: "" };
}

test("loads once more after a download stays idle for room, keeping a GPU refusal's counts", async () => {
  for (const [load, gpuMemory] of [
    [
      noRoom("gpu:0"),
      { freeBytes: Math.round(7.7 * 1024 ** 3), requiredBytes: 6 * 1024 ** 3 },
    ],
    [noRoom("system"), undefined],
    [noRoom("unified"), undefined],
    ["loaded", undefined],
  ] as const) {
    const f = await fixture();
    const first = await prepareLocalModels(f.instance, f.options, {
      localmodels: f.call,
    });
    const planId = (
      first?.details as { localModelsPlan: LocalModelsPlanSummary }
    ).localModelsPlan.planId;
    f.call.mockImplementation(async (_home, args, options) => {
      if (args[1] === "status") {
        return {
          code: 0,
          stdout: libraryStatusOutput([
            {
              id: MODEL_ID,
              state: "absent",
              recommended: true,
              fits_now: true,
            },
          ]),
          stderr: "",
        };
      }
      if (args[1] === "load") {
        if (load !== "loaded") return load;
        return { code: 0, stdout: "", stderr: "" };
      }
      const line = JSON.stringify({
        schema: "localmodels.library-event/v1",
        event: "result",
        ok: true,
        model: {
          id: MODEL_ID,
          state: "idle",
          note: { code: "NO_ROOM_TO_LOAD" },
        },
      });
      options?.onOutput?.(`${line}\n`);
      return { code: 0, stdout: `${line}\n`, stderr: "" };
    });
    const outcome = await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: planId },
      { localmodels: f.call },
    );
    expect(f.call.mock.calls.map(([, args]) => args[1])).toContain("load");
    if (load === "loaded") {
      expect(outcome).toBeUndefined();
      continue;
    }
    expect(outcome).toMatchObject({
      code: 4,
      details: {
        code: "LOCAL_MODELS_RECOVERY_REQUIRED",
        causeCode: "NO_ROOM_TO_LOAD",
      },
    });
    expect(
      (outcome?.details as { gpuMemory?: unknown } | undefined)?.gpuMemory,
    ).toEqual(gpuMemory);
  }
});

test("keeps the GPU counts of a joined load that fails for room", async () => {
  const f = await fixture([
    { id: MODEL_ID, state: "idle", recommended: true, fits_now: true },
  ]);
  const first = await prepareLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  let checks = 0;
  f.call.mockImplementation(async (_home, args) => {
    if (args[1] !== "status") return { code: 0, stdout: "{}", stderr: "" };
    checks += 1;
    return {
      code: 0,
      stdout: libraryStatusOutput([
        checks === 1
          ? { id: MODEL_ID, state: "loading", recommended: true }
          : {
              id: MODEL_ID,
              state: "failed",
              recommended: true,
              error: {
                code: "LOAD_NO_ROOM",
                detail: "not enough free memory to load the model",
                pool: "gpu:0",
                need_bytes: 6 * 1024 ** 3,
                free_bytes: 7 * 1024 ** 3,
              },
            },
      ]),
      stderr: "",
    };
  });
  const outcome = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsApproval: planId },
    { localmodels: f.call, loadingPollMs: 1 },
  );
  expect(outcome).toMatchObject({
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "LOAD_NO_ROOM",
      gpuMemory: { freeBytes: 7 * 1024 ** 3, requiredBytes: 6 * 1024 ** 3 },
    },
  });
});

test("reports recovery required when download finishes idle with NO_ROOM_TO_LOAD", async () => {
  const f = await fixture();
  const first = await prepareLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockImplementation(async (_home, args, options) => {
    if (args[1] === "status") {
      return {
        code: 0,
        stdout: libraryStatusOutput([
          { id: MODEL_ID, state: "absent", recommended: true, fits_now: true },
        ]),
        stderr: "",
      };
    }
    if (args[1] === "load") return noRoom("system");
    const line = JSON.stringify({
      schema: "localmodels.library-event/v1",
      event: "result",
      ok: true,
      model: { id: MODEL_ID, state: "idle", note: "NO_ROOM_TO_LOAD" },
    });
    options?.onOutput?.(`${line}\n`);
    return { code: 0, stdout: `${line}\n`, stderr: "" };
  });

  const outcome = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsApproval: planId },
    { localmodels: f.call },
  );
  expect(outcome).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "NO_ROOM_TO_LOAD",
    },
  });
});

test("refuses simultaneous replan and approval, and refuses approval without a saved plan", async () => {
  const f = await fixture();
  expect(
    await prepareLocalModels(
      f.instance,
      {
        ...f.options,
        localModelsReplan: true,
        localModelsApproval: "a".repeat(64),
      },
      { localmodels: f.call },
    ),
  ).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_RECOVERY_REQUIRED" },
  });
  expect(
    await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: "a".repeat(64) },
      { localmodels: f.call },
    ),
  ).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_APPROVAL_REQUIRED" },
  });
  expect(f.call).not.toHaveBeenCalled();
});

test("reports STACK_PLAN_INVALID on corrupt saved plan until replanned", async () => {
  const f = await fixture();
  const root = path.join(f.home, "runtime/localmodels");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "plan.json"),
    JSON.stringify({
      schema: "linger.local-model-plan/v1",
      plan_id: "not-a-valid-sha256",
    }),
  );
  expect(
    await prepareLocalModels(f.instance, f.options, { localmodels: f.call }),
  ).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "STACK_PLAN_INVALID",
    },
  });

  const replanned = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsReplan: true },
    { localmodels: f.call },
  );
  expect(replanned).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_APPROVAL_REQUIRED" },
  });
});

test("migrates legacy localmodels.stack-plan/v1 seamlessly during upgrade without STACK_PLAN_INVALID", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      state: "idle",
      pi_model: "localmodels-lib-qwen3-6-35b-a3b/qwen3.6-35b-a3b",
    },
  ]);
  const root = path.join(f.home, "runtime/localmodels");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "a".repeat(64),
      llm: { model: { id: "qwen3.6-35b-a3b", quant: "UD-IQ4_XS" } },
    }),
  );

  const outcome = await prepareLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  expect(outcome).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "load", MODEL_ID],
  ]);

  const migrated = JSON.parse(
    await readFile(path.join(root, "plan.json"), "utf8"),
  ) as { schema: string; model_id: string; approved: boolean };
  expect(migrated).toMatchObject({
    schema: "linger.local-model-plan/v1",
    model_id: MODEL_ID,
    approved: true,
  });
});

test("returns LOCAL_MODELS_UNAVAILABLE when no catalog model fits", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      state: "absent",
      recommended: false,
      fits_now: false,
      availability: { downloadable: false },
    },
  ]);
  expect(
    await prepareLocalModels(f.instance, f.options, { localmodels: f.call }),
  ).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_UNAVAILABLE" },
  });
});

test("localModelsEnvironment derives Pi env and revision from model-source.json only in local mode", async () => {
  const f = await fixture();
  const stateDir = localmodelsStateDirectory(f.home);
  const piDir = path.join(stateDir, "pi-home", ".pi", "agent");
  await privateDirectory(stateDir);
  await privateDirectory(piDir);

  expect(await localModelsEnvironment(f.instance)).toEqual({});

  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/gpt-4o",
      model_label: "gpt-4o",
      gateway_url: null,
      environment: { PI_CODING_AGENT_DIR: piDir },
    }),
  );
  expect(await localModelsEnvironment(f.instance)).toEqual({});

  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: PI_MODEL,
      model_label: null,
      gateway_url: null,
      environment: { PI_CODING_AGENT_DIR: piDir },
    }),
  );
  const env1 = await localModelsEnvironment(f.instance);
  expect(env1).toEqual({
    PI_CODING_AGENT_DIR: piDir,
    LINGER_LOCAL_MODELS_REVISION: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(env1.LINGER_PI_PATH).toBeUndefined();
});

test("restoreLocalModels reloads an idle saved local model and applies native local source via daemon", async () => {
  const f = await fixture([
    { id: MODEL_ID, pi_model: PI_MODEL, state: "idle" },
  ]);
  await writeSetupChoice(f.instance, "local-models");
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: PI_MODEL,
      model_label: null,
      gateway_url: null,
      environment: {
        PI_CODING_AGENT_DIR: path.join(stateDir, "pi-home", ".pi", "agent"),
      },
    }),
  );
  const runDaemon = vi.fn(async () => ({
    code: 0,
    stdout: "{}",
    stderr: "",
  }));

  expect(
    await restoreLocalModels(f.instance, f.options, {
      localmodels: f.call,
      runDaemon,
    }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args)).toEqual([
    [
      "library",
      "status",
      "--base-dir",
      path.join(f.home, "runtime", "localmodels", "models"),
      "--json",
    ],
    [
      "library",
      "load",
      MODEL_ID,
      "--base-dir",
      path.join(f.home, "runtime", "localmodels", "models"),
      "--jsonl",
    ],
  ]);
  expect(runDaemon).toHaveBeenCalledWith(
    expect.arrayContaining([
      "apply",
      "--mode",
      "local",
      "--runtime",
      "pi",
      "--model",
      MODEL_ID,
    ]),
    expect.anything(),
  );
});

test("restoreLocalModels unloads a failed server record before reloading and skips stopped downloads", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      pi_model: PI_MODEL,
      state: "failed",
      error: { code: "HEALTH_CHECK_FAILED", detail: "crashed" },
    },
  ]);
  await writeSetupChoice(f.instance, "local-models");
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: PI_MODEL,
      model_label: null,
      gateway_url: null,
      environment: {},
    }),
  );
  const runDaemon = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  expect(
    await restoreLocalModels(f.instance, f.options, {
      localmodels: f.call,
      runDaemon,
    }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args[1])).toEqual([
    "status",
    "unload",
    "load",
  ]);

  f.call.mockClear();
  f.setModels([
    {
      id: MODEL_ID,
      pi_model: PI_MODEL,
      state: "failed",
      error: { code: "NETWORK_UNAVAILABLE", detail: "offline" },
    },
  ]);
  const stopped = await restoreLocalModels(f.instance, f.options, {
    localmodels: f.call,
    runDaemon,
  });
  expect(stopped).toMatchObject({
    code: 1,
    state: "failed",
    details: { code: "NETWORK_UNAVAILABLE" },
  });
  expect(f.call.mock.calls.map(([, args]) => args[1])).toEqual(["status"]);
});

test("restoreLocalModels does nothing when the user switched to subscription or BYOK", async () => {
  const f = await fixture([{ id: MODEL_ID, state: "idle" }]);
  await writeSetupChoice(f.instance, "local-models");
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  for (const mode of ["subscription", "byok"]) {
    await atomicPrivate(
      path.join(stateDir, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode,
        runtime: "pi",
        runtime_model: "",
        model_label: null,
        gateway_url: null,
        environment: {},
      }),
    );
    expect(
      await restoreLocalModels(f.instance, f.options, { localmodels: f.call }),
    ).toBeUndefined();
  }
  expect(f.call).not.toHaveBeenCalled();
});

test("stackProgress maps library download, verify, load, and warm events and rejects invalid input", () => {
  const base = {
    schema: "localmodels.library-event/v1",
    event: "progress",
    model: MODEL_ID,
    phase: "download",
    done: 20,
    total: 100,
  };
  expect(stackProgress({ ...base, bytes_per_second: 3 })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the local model…",
    progress: {
      completed: 20,
      total: 100,
      unit: "bytes",
      subject: "model",
      bytesPerSecond: 3,
    },
  });
  expect(stackProgress({ ...base, step: "engine" })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the inference engine…",
    progress: { completed: 20, total: 100, unit: "bytes", subject: "engine" },
  });
  expect(
    stackProgress({ ...base, phase: "verify", bytes_per_second: 5 }),
  ).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Checking the local model…",
    progress: { completed: 20, total: 100, unit: "bytes", subject: "model" },
  });
  expect(stackProgress({ ...base, phase: "load", done: 3, total: 7 })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Loading the local model…",
  });
  expect(stackProgress({ ...base, phase: "warm", done: 1, total: 2 })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Warming up the local model…",
  });
  expect(stackProgress({ ...base, done: 101 })).toBeUndefined();
  expect(stackProgress({ event: "other" })).toBeUndefined();
  expect(stackProgress(null)).toBeUndefined();
});

test("helpers classify local runtime models, lock paths, reason codes, and degraded summaries", async () => {
  expect(isLocalRuntimeModel(PI_MODEL)).toBe(true);
  expect(isLocalRuntimeModel("localmodels/agent")).toBe(true);
  expect(isLocalRuntimeModel("localmodels-library/qwen")).toBe(true);
  expect(isLocalRuntimeModel("localmodels-byok")).toBe(false);
  expect(isLocalRuntimeModel("localmodels-byok/gpt-4o")).toBe(false);
  expect(isLocalRuntimeModel("anthropic/claude-sonnet-4")).toBe(false);

  expect(reasonCodeList(["plan-invalid", "BAD_CODE", 42])).toEqual([
    "plan-invalid",
  ]);
  expect(
    localModelsDegradedFromOutcome({
      code: 4,
      state: "action_required",
      message: "Need recovery",
      details: { code: "LOCAL_MODELS_BUSY", reasons: ["plan-invalid"] },
    }),
  ).toEqual({
    code: "LOCAL_MODELS_BUSY",
    message: "Need recovery",
    reasons: ["plan-invalid"],
  });
  expect(localModelsDegradedFromError(new Error("boom"))).toEqual({
    code: "LOCAL_MODELS_RECOVERY_REQUIRED",
    message: "boom",
  });
  expect(lastJsonObject('{"a":1}\n{"b":2}')).toEqual({ b: 2 });

  const home = await mkdtemp(path.join(os.tmpdir(), "model-lock-"));
  roots.push(home);
  await mkdir(path.join(home, "runtime/localmodels"), { recursive: true });
  expect(localModelsLockFile(home)).toContain("localmodels");
  let release!: () => void;
  let held!: () => void;
  const ready = new Promise<void>((r) => (held = r));
  const first = withLocalModelsLock(home, async () => {
    held();
    await new Promise<void>((r) => (release = r));
  });
  await ready;
  await expect(
    withLocalModelsLock(home, async () => {}, {
      busyWindowMs: 20,
      busyRetryMs: 5,
    }),
  ).rejects.toMatchObject({ code: INSTANCE_BUSY });
  release();
  await first;
  await writeFile(path.join(home, "runtime/localmodels/marker"), "ok");
});

async function setupSourceMode(
  mode: "local" | "subscription" | "byok",
  extra: Record<string, unknown> = {},
) {
  const f = await fixture([]);
  await writeSetupChoice(f.instance, "local-models");
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode,
      runtime: mode === "subscription" ? "claude" : "pi",
      runtime_model: "",
      model_label: null,
      gateway_url: null,
      environment: {},
      ...extra,
    }),
  );
  return f;
}

function commands(f: {
  call: { mock: { calls: ReadonlyArray<[string, string[], ...unknown[]]> } };
}): string[] {
  return f.call.mock.calls.map(([, args]) => `${args[0]} ${args[1]}`);
}

test.each(["subscription", "byok"] as const)(
  "restores multiple previously loaded library models in %s mode without switching model-source.json",
  async (mode) => {
    const f = await setupSourceMode(mode);
    await writeResumeLocalModels(f.home, [
      "spark-x2.6-4b:Q4_K_M",
      "qwen3.8-27b:UD-Q4_K_M",
    ]);
    const restored: string[][] = [];
    const runDaemon = vi.fn(async () => ({
      code: 0,
      stdout: "{}",
      stderr: "",
    }));
    f.call.mockImplementation(async (...a) => {
      if (a[1][0] === "library" && a[1][1] === "status") {
        return {
          code: 0,
          stdout: JSON.stringify({
            schema: "localmodels.library-status/v1",
            models: [
              { id: "spark-x2.6-4b:Q4_K_M", state: "idle" },
              { id: "qwen3.8-27b:UD-Q4_K_M", state: "idle" },
            ],
          }),
          stderr: "",
        };
      }
      if (a[1][0] === "library" && a[1][1] === "load") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    });
    expect(
      await restoreLocalModels(
        f.instance,
        {
          ...f.options,
          onRestored: (models) => restored.push(models),
        },
        { localmodels: f.call, runDaemon },
      ),
    ).toBeUndefined();
    expect(commands(f)).toEqual([
      "library status",
      "library load",
      "library load",
    ]);
    expect(runDaemon).not.toHaveBeenCalled();
    expect(
      f.call.mock.calls
        .filter(([, args]) => args[0] === "library" && args[1] === "load")
        .map(([, args]) => args[2]),
    ).toEqual(["spark-x2.6-4b:Q4_K_M", "qwen3.8-27b:UD-Q4_K_M"]);
    expect(restored).toEqual([
      ["spark-x2.6-4b:Q4_K_M", "qwen3.8-27b:UD-Q4_K_M"],
    ]);
    expect(await readResumeLocalModels(f.home)).toBeUndefined();
  },
);

test("recovers crashed loaded models from on-disk library records after a reboot in subscription mode", async () => {
  const f = await fixture();
  await writeSetupChoice(f.instance, "claude");
  const state = localmodelsStateDirectory(f.home);
  const modelsDir = path.join(state, "library", "models");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(state, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "subscription",
      runtime: "claude",
      runtime_model: "",
      model_label: null,
      gateway_url: null,
      environment: {},
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(modelsDir, "spark.json"),
    JSON.stringify({ id: "spark-x2.6-4b:Q4_K_M", state: "loaded" }),
    { mode: 0o644 },
  );
  const restored: string[][] = [];
  f.call.mockImplementation(async (...a) => {
    if (a[1][0] === "library" && a[1][1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [
            {
              id: "spark-x2.6-4b:Q4_K_M",
              state: "failed",
              error: {
                code: "HEALTH_CHECK_FAILED",
                detail: "the model server does not answer",
              },
            },
          ],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  expect(
    await restoreLocalModels(
      f.instance,
      { ...f.options, onRestored: (models) => restored.push(models) },
      { localmodels: f.call },
    ),
  ).toBeUndefined();
  expect(commands(f)).toEqual([
    "library status",
    "library unload",
    "library load",
  ]);
  expect(restored).toEqual([["spark-x2.6-4b:Q4_K_M"]]);
});

test("restores multiple models in local mode, preserves savedRuntimeModel as primary, and ignores unrelated loading models", async () => {
  const primaryPiModel = "localmodels-lib-model-b-q8-0/Model-B";
  const f = await setupSourceMode("local", {
    runtime_model: primaryPiModel,
    model_label: "Model B",
  });
  await writeResumeLocalModels(f.home, ["model-a:Q4_K_M", "model-b:Q8_0"]);
  const runDaemon = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  f.call.mockImplementation(async (...a) => {
    if (a[1][0] === "library" && a[1][1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [
            {
              id: "model-a:Q4_K_M",
              state: "idle",
              pi_model: "localmodels-lib-model-a-q4-k-m/Model-A",
            },
            {
              id: "model-b:Q8_0",
              state: "idle",
              pi_model: primaryPiModel,
            },
            { id: "model-c:Q4_K_M", state: "loading" },
          ],
        }),
        stderr: "",
      };
    }
    if (a[1][0] === "library" && a[1][1] === "load") {
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const restored: string[][] = [];
  expect(
    await restoreLocalModels(
      f.instance,
      { ...f.options, onRestored: (models) => restored.push(models) },
      { localmodels: f.call, runDaemon },
    ),
  ).toBeUndefined();
  expect(commands(f)).toEqual([
    "library status",
    "library load",
    "library load",
  ]);
  expect(runDaemon).toHaveBeenCalledWith(
    expect.arrayContaining([
      "apply",
      "--mode",
      "local",
      "--runtime",
      "pi",
      "--model",
      "model-b:Q8_0",
    ]),
    expect.anything(),
  );
  expect(restored).toEqual([["model-a:Q4_K_M", "model-b:Q8_0"]]);
  expect(await readResumeLocalModels(f.home)).toBeUndefined();
});

test("respects an explicit empty resume record from an intentional unload", async () => {
  const f = await setupSourceMode("local", {
    runtime_model: "localmodels-lib-model-a-q4-k-m/Model-A",
  });
  await writeResumeLocalModels(f.home, []);
  expect(
    await restoreLocalModels(f.instance, f.options, {
      localmodels: f.call,
    }),
  ).toBeUndefined();
  expect(f.call).not.toHaveBeenCalled();
  expect(await readResumeLocalModels(f.home)).toEqual([]);
});

test("snapshots on-disk loaded library models in restoreByokSource during legacy BYOK migration", async () => {
  const f = await fixture();
  await writeSetupChoice(f.instance, "claude");
  const state = localmodelsStateDirectory(f.home);
  const modelsDir = path.join(state, "library", "models");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(state, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/my-model",
      model_label: "my-model",
      gateway_url: "http://127.0.0.1:18480",
      environment: {},
    }),
    { mode: 0o600 },
  );
  const recordFile = path.join(modelsDir, "spark.json");
  await writeFile(
    recordFile,
    JSON.stringify({ id: "spark-x2.6-4b:Q4_K_M", state: "loaded" }),
    { mode: 0o644 },
  );
  const runDaemon = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  f.call.mockImplementation(async (...a) => {
    if (a[1][0] === "library" && a[1][1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [{ id: "spark-x2.6-4b:Q4_K_M", state: "idle" }],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });

  const byokFailure = await restoreByokSource(f.home, f.options, {
    runDaemon,
  });
  expect(byokFailure).toBeUndefined();
  expect(runDaemon).toHaveBeenCalledWith(
    expect.arrayContaining(["apply", "--mode", "byok", "--runtime", "pi"]),
    expect.anything(),
  );
  expect(await readResumeLocalModels(f.home)).toEqual(["spark-x2.6-4b:Q4_K_M"]);

  const restored: string[][] = [];
  expect(
    await restoreLocalModels(
      f.instance,
      { ...f.options, onRestored: (models) => restored.push(models) },
      { localmodels: f.call, runDaemon },
    ),
  ).toBeUndefined();
  expect(commands(f)).toEqual(["library status", "library load"]);
  expect(restored).toEqual([["spark-x2.6-4b:Q4_K_M"]]);
  expect(await readResumeLocalModels(f.home)).toBeUndefined();
});

test("continues restoring remaining models after a partial failure and preserves pending models on abort", async () => {
  const f = await setupSourceMode("subscription");
  await writeResumeLocalModels(f.home, [
    "model-fail:Q4_K_M",
    "model-ok:Q4_K_M",
  ]);
  f.call.mockImplementation(async (...a) => {
    if (a[1][0] === "library" && a[1][1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [
            { id: "model-fail:Q4_K_M", state: "idle" },
            { id: "model-ok:Q4_K_M", state: "idle" },
          ],
        }),
        stderr: "",
      };
    }
    if (a[1][0] === "library" && a[1][1] === "load") {
      if (a[1][2] === "model-fail:Q4_K_M") {
        return {
          code: 1,
          stdout: JSON.stringify({
            event: "error",
            code: "LOAD_NO_ROOM",
            detail: "Not enough memory.",
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const restored: string[][] = [];
  const outcome = await restoreLocalModels(
    f.instance,
    { ...f.options, onRestored: (models) => restored.push(models) },
    { localmodels: f.call },
  );
  expect(outcome).toMatchObject({
    code: 1,
    state: "failed",
    details: { code: "LOAD_NO_ROOM" },
  });
  expect(restored).toEqual([["model-ok:Q4_K_M"]]);
  expect(await readResumeLocalModels(f.home)).toBeUndefined();

  // Aborting mid-restore retains unloaded models in resume-models.json.
  const controller = new AbortController();
  await writeResumeLocalModels(f.home, ["model-1:Q4_K_M", "model-2:Q4_K_M"]);
  f.call.mockImplementation(async (...a) => {
    if (a[1][0] === "library" && a[1][1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [
            { id: "model-1:Q4_K_M", state: "idle" },
            { id: "model-2:Q4_K_M", state: "idle" },
          ],
        }),
        stderr: "",
      };
    }
    if (a[1][0] === "library" && a[1][1] === "load") {
      if (a[1][2] === "model-1:Q4_K_M")
        return { code: 0, stdout: "", stderr: "" };
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  await expect(
    restoreLocalModels(
      f.instance,
      { ...f.options, signal: controller.signal },
      { localmodels: f.call },
    ),
  ).rejects.toThrow();
  expect(await readResumeLocalModels(f.home)).toEqual(["model-2:Q4_K_M"]);
});

test("hasSavedLocalModelsPlan returns false on legacy or corrupt plan files", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-legacy-plan-"));
  roots.push(home);
  const lmDir = path.join(home, "runtime", "localmodels");
  await privateDirectory(lmDir);
  await atomicPrivate(
    path.join(lmDir, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "a".repeat(64),
    }),
  );
  expect(await hasSavedLocalModelsPlan(home)).toBe(false);
});

test("prepareLocalModels extracts structured note.code on idle download and persists approval while loading", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-note-code-"));
  roots.push(home);
  const instance = {
    name: "default",
    root: path.join(home, "instances", "default"),
  } as Instance;
  await privateDirectory(instance.root);
  const events: unknown[] = [];
  const baseStatus = {
    schema: "localmodels.library-status/v1",
    host: { gpus: [{ index: 0, name: "Test GPU" }] },
    models: [
      {
        id: "qwen3-4b:Q4_K_M",
        name: "Qwen3 4B",
        state: "absent",
        pi_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
        context_tokens: 32768,
        download_bytes: 1000,
        memory_bytes: 2000,
        recommended: true,
        fits_now: true,
      },
    ],
  };
  const planOutcome = await prepareLocalModels(
    instance,
    { signal: new AbortController().signal, onEvent: (e) => events.push(e) },
    {
      localmodels: vi.fn(async () => ({
        code: 0,
        stdout: JSON.stringify(baseStatus),
        stderr: "",
      })),
    },
  );
  const planId = (
    planOutcome?.details as { localModelsPlan?: LocalModelsPlanSummary }
  )?.localModelsPlan?.planId;
  expect(planId).toBeTruthy();

  const idleNoteOutcome = await prepareLocalModels(
    instance,
    {
      signal: new AbortController().signal,
      localModelsApproval: planId,
      onEvent: (e) => events.push(e),
    },
    {
      localmodels: vi.fn(async (_h, args, opts) => {
        if (args[1] === "status") {
          return { code: 0, stdout: JSON.stringify(baseStatus), stderr: "" };
        }
        if (args[1] === "load") return noRoom("system");
        const line = JSON.stringify({
          event: "result",
          model: {
            id: "qwen3-4b:Q4_K_M",
            state: "idle",
            note: { code: "NO_ROOM_TO_LOAD", detail: "not enough free memory" },
          },
        });
        opts?.onOutput?.(`${line}\n`);
        return {
          code: 0,
          stdout: "",
          stderr: "",
        };
      }),
    },
  );
  expect(idleNoteOutcome?.details).toMatchObject({
    code: "LOCAL_MODELS_RECOVERY_REQUIRED",
    causeCode: "NO_ROOM_TO_LOAD",
  });
  const idleSavedPlan = JSON.parse(
    await readFile(
      path.join(home, "runtime", "localmodels", "plan.json"),
      "utf8",
    ),
  ) as { approved?: boolean };
  expect(idleSavedPlan.approved).toBe(true);

  // Approving while the model is already loading persists approved: true and
  // waits until the in-flight load reaches loaded so applyNativeSource does not
  // collide with JOB_RUNNING.
  const loadingStatus = {
    ...baseStatus,
    models: [{ ...baseStatus.models[0], state: "loading" }],
  };
  const loadedStatus = {
    ...baseStatus,
    models: [{ ...baseStatus.models[0], state: "loaded" }],
  };
  let statusChecks = 0;
  const loadingOutcome = await prepareLocalModels(
    instance,
    {
      signal: new AbortController().signal,
      localModelsApproval: planId,
      onEvent: (e) => events.push(e),
    },
    {
      loadingPollMs: 5,
      localmodels: vi.fn(async () => {
        statusChecks += 1;
        return {
          code: 0,
          stdout: JSON.stringify(
            statusChecks === 1 ? loadingStatus : loadedStatus,
          ),
          stderr: "",
        };
      }),
    },
  );
  expect(loadingOutcome).toBeUndefined();
  expect(statusChecks).toBe(2);
  const savedPlan = JSON.parse(
    await readFile(
      path.join(home, "runtime", "localmodels", "plan.json"),
      "utf8",
    ),
  ) as { approved?: boolean };
  expect(savedPlan.approved).toBe(true);

  // Verify stackProgress emits load/warm events even when done/total are absent.
  expect(stackProgress({ event: "progress", phase: "load" })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Loading the local model…",
  });
  expect(stackProgress({ event: "progress", phase: "warm" })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Warming up the local model…",
  });
});

test("restoreLocalModels matches legacy localmodels-library/ runtime_model and legacy stack-plan/v1", async () => {
  const secondId = "gemma3-4b:Q4_K_M";
  const secondPiModel = "localmodels-lib-gemma3-4b/Gemma-3-4B";
  const f = await fixture([
    { id: MODEL_ID, pi_model: PI_MODEL, state: "idle" },
    { id: secondId, pi_model: secondPiModel, state: "idle" },
  ]);
  await writeSetupChoice(f.instance, "local-models");
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: `localmodels-library/${secondPiModel}`,
      model_label: null,
      gateway_url: "http://127.0.0.1:18080",
      environment: {},
    }),
  );
  const runDaemon = vi.fn(async () => ({
    code: 0,
    stdout: "{}",
    stderr: "",
  }));

  expect(
    await restoreLocalModels(f.instance, f.options, {
      localmodels: f.call,
      runDaemon,
    }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "load", secondId],
  ]);
  expect(runDaemon).toHaveBeenCalledWith(
    expect.arrayContaining(["apply", "--mode", "local", "--model", secondId]),
    expect.anything(),
  );

  // Also restore from a legacy localmodels.stack-plan/v1 when no resume file
  // exists and model-source.json holds the old localmodels/localmodels-agent alias.
  const fLegacyPlan = await fixture([
    { id: MODEL_ID, pi_model: PI_MODEL, state: "idle" },
    { id: secondId, pi_model: secondPiModel, state: "idle" },
  ]);
  await writeSetupChoice(fLegacyPlan.instance, "local-models");
  const legacyRoot = path.join(fLegacyPlan.home, "runtime", "localmodels");
  await privateDirectory(legacyRoot);
  await atomicPrivate(
    path.join(legacyRoot, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "b".repeat(64),
      llm: { model: { id: "gemma3-4b", quant: "Q4_K_M" } },
    }),
  );
  const legacyStateDir = localmodelsStateDirectory(fLegacyPlan.home);
  await privateDirectory(legacyStateDir);
  await atomicPrivate(
    path.join(legacyStateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels/localmodels-agent",
      model_label: null,
      gateway_url: "http://127.0.0.1:18080",
      environment: {},
    }),
  );
  const runDaemonLegacy = vi.fn(async () => ({
    code: 0,
    stdout: "{}",
    stderr: "",
  }));

  expect(
    await restoreLocalModels(fLegacyPlan.instance, fLegacyPlan.options, {
      localmodels: fLegacyPlan.call,
      runDaemon: runDaemonLegacy,
    }),
  ).toBeUndefined();
  expect(
    fLegacyPlan.call.mock.calls.map(([, args]) => args.slice(0, 3)),
  ).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "load", secondId],
  ]);
  expect(runDaemonLegacy).toHaveBeenCalledWith(
    expect.arrayContaining(["apply", "--mode", "local", "--model", secondId]),
    expect.anything(),
  );
});

test("prepareLocalModels legacy plan adoption matches legacy localmodels-library/ runtime_model", async () => {
  const secondId = "gemma3-4b:Q4_K_M";
  const secondPiModel = "localmodels-lib-gemma3-4b/Gemma-3-4B";
  const f = await fixture([
    { id: MODEL_ID, pi_model: PI_MODEL, state: "idle" },
    { id: secondId, pi_model: secondPiModel, state: "idle" },
  ]);
  const root = path.join(f.home, "runtime", "localmodels");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "c".repeat(64),
    }),
  );
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: `localmodels-library/${secondPiModel}`,
      model_label: null,
      gateway_url: "http://127.0.0.1:18080",
      environment: {},
    }),
  );

  expect(
    await prepareLocalModels(f.instance, f.options, {
      localmodels: f.call,
    }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "load", secondId],
  ]);
  const migrated = JSON.parse(
    await readFile(path.join(root, "plan.json"), "utf8"),
  ) as { model_id: string; approved: boolean };
  expect(migrated).toMatchObject({ model_id: secondId, approved: true });
});

test("restoreLocalModels skips unload and load for retired INVALID_STATE failed models", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      pi_model: PI_MODEL,
      state: "failed",
      error: {
        code: "INVALID_STATE",
        detail: "Model is retired and must be removed.",
      },
    },
  ]);
  await writeSetupChoice(f.instance, "local-models");
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: PI_MODEL,
      model_label: null,
      gateway_url: null,
      environment: {
        PI_CODING_AGENT_DIR: path.join(stateDir, "pi-home", ".pi", "agent"),
      },
    }),
  );

  const outcome = await restoreLocalModels(f.instance, f.options, {
    localmodels: f.call,
  });
  expect(outcome?.state).toBe("failed");
  expect(outcome?.details).toMatchObject({ code: "INVALID_STATE" });
  expect(outcome?.message).toContain("Model is retired and must be removed.");
  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([
    ["library", "status"],
  ]);
});
