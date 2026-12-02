import { revokeFoundationGpuSharing } from "./foundation-services.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { sleep } from "@linger/service-kit";
import { isLocalModelId } from "@linger/service-kit/local-model-id";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import { isLibraryModel } from "./setup-models.js";
import {
  atomicPrivate,
  INSTANCE_BUSY,
  privateDirectory,
  readPrivate,
  type Instance,
} from "./instance.js";
import {
  hasLocalModelsState,
  LOCAL_MODELS_LOCK_WAIT_MS,
  localModelsLockFile,
  localModelsLockRoot,
  withExistingLocalModelsLock,
  withLocalModelsLock,
} from "./local-models-lock.js";
export {
  hasLocalModelsState,
  LOCAL_MODELS_LOCK_WAIT_MS,
  localModelsLockFile,
  withExistingLocalModelsLock,
  withLocalModelsLock,
};
import type { InstallOutcome, InstallerEvent } from "./events.js";
import {
  applyNativeSource,
  isDirectPiByokSource,
  lastJsonObject,
  mountSavedByokSource,
  readByokEnvironment,
  type ByokGatewayFailure,
} from "./byok-source.js";
import type { runDaemonModelSource } from "./daemon-model-source.js";
import {
  formatLocalmodelsFailureMessage,
  type GpuMemoryShortfall,
  gpuMemoryShortfall,
  localmodelsFailure,
  redactLocalmodelsOutput,
} from "./localmodels-failure.js";
import {
  clearResumeLocalModels,
  isLibraryModelId,
  isNonRecoverableFailedErrorCode,
  isStoppedDownloadErrorCode,
  localmodelsBaseDirectory,
  localmodelsPlanFile,
  readOnDiskLoadedLibraryModels,
  readResumeLocalModels,
  runLocalmodels,
  uniqueLibraryModelIds,
  writeResumeLocalModels,
} from "./localmodels-tool.js";
import {
  readSetupChoice,
  DEFAULT_GPU_SHARING,
  readGpuSharing,
  writeGpuSharing,
} from "./setup-selection.js";

export interface LocalModelsPlanSummary {
  planId: string;
  gpuIndex: number;
  gpuName: string;
  llm: string;
  contextWindow: number;
  downloadBytes: number;
  diskBytes: number;
  memoryBytes: number;
  components: string[];
  warnings: string[];
}

export interface LocalModelsDegraded {
  code: string;
  message: string;
  reasons?: string[];
}

const PLAN_SCHEMA = "linger.local-model-plan/v1";
const LEGACY_STACK_PLAN_SCHEMA = "localmodels.stack-plan/v1";
const REASON_CODE = /^[a-z][a-z0-9-]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const LIBRARY_LOAD_IDLE_TIMEOUT_MS = 240_000;
const LOCK_WAIT_MS = LOCAL_MODELS_LOCK_WAIT_MS;

interface SavedLocalModelPlan {
  schema: typeof PLAN_SCHEMA;
  plan_id: string;
  model_id: string;
  pi_model: string;
  share_gpu: boolean;
  approved: boolean;
  summary: LocalModelsPlanSummary;
}

interface Options {
  shareGpu?: boolean;
  /**
   * The model the person picked in setup, as a library id
   * (`<catalog id>:<quant>`); the plan installs exactly that model.
   */
  localModel?: string;
  localModelsApproval?: string;
  localModelsReplan?: boolean;
  /** Maximum milliseconds to wait for the local-models lock before failing busy. */
  lockWaitMs?: number;
  signal: AbortSignal;
  onEvent: (e: InstallerEvent) => void;
}

interface Dependencies {
  localmodels?: typeof runLocalmodels;
  runDaemon?: typeof runDaemonModelSource;
  daemonExecutable?: string;
  platform?: NodeJS.Platform;
  loadingPollMs?: number;
  loadingTimeoutMs?: number;
}

interface RestoreDependencies extends Dependencies {
  // How long a restore waits for another holder of the lock, and how often it
  // tries again.
  lockWaitMs?: number;
  lockRetryMs?: number;
  withLock?: typeof withLocalModelsLock;
}

interface ObservedLibraryModel {
  id: string;
  piModel: string;
  name: string;
  contextTokens: number;
  downloadBytes: number;
  memoryBytes: number;
  pool: string;
  recommended: boolean;
  downloadable: boolean;
  fitsNow: boolean;
  license?: string;
}

interface ObservedFailedLibraryModel extends ObservedLibraryModel {
  errorCode?: string;
  errorDetail?: string;
  errorGpuMemory?: GpuMemoryShortfall;
}

interface ObservedLibraryHost {
  gpus: { index: number; name: string }[];
}

interface ObservedLibraryState {
  host: ObservedLibraryHost;
  loadedModels: ObservedLibraryModel[];
  loadingIds: string[];
  idleModels: ObservedLibraryModel[];
  absentModels: ObservedLibraryModel[];
  failedModels: ObservedFailedLibraryModel[];
  allModels: ObservedLibraryModel[];
}

interface LibraryEventError {
  code?: string;
  detail?: string;
  message?: string;
  gpuMemory?: GpuMemoryShortfall;
}

// Library refusals that say a memory pool lacks room; on a `gpu:<index>` pool
// that memory is the graphics card's.
const NO_ROOM_CODES = new Set(["LOAD_NO_ROOM", "MEMORY_INSUFFICIENT"]);

// The free and needed GPU memory of a library error object (an error event or
// a failed status row's `error`), when it refused for room on a GPU pool.
function libraryGpuShortfall(
  record: Record<string, unknown>,
): GpuMemoryShortfall | undefined {
  return typeof record.code === "string" &&
    NO_ROOM_CODES.has(record.code.trim()) &&
    typeof record.pool === "string" &&
    /^gpu:\d+$/.test(record.pool)
    ? gpuMemoryShortfall(record.free_bytes, record.need_bytes)
    : undefined;
}

export function reasonCodeList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === "string" && REASON_CODE.test(item),
      )
    : [];
}

export function localModelsDegradedFromOutcome(
  outcome: InstallOutcome,
): LocalModelsDegraded {
  const details =
    outcome.details && typeof outcome.details === "object"
      ? (outcome.details as { code?: unknown; reasons?: unknown })
      : undefined;
  const code =
    typeof details?.code === "string" && details.code.trim()
      ? details.code.trim()
      : "LOCAL_MODELS_RECOVERY_REQUIRED";
  const reasons = reasonCodeList(details?.reasons);
  return {
    code,
    message: outcome.message || "The local model is not ready.",
    ...(reasons.length ? { reasons } : {}),
  };
}

export function localModelsDegradedFromError(
  error: unknown,
): LocalModelsDegraded {
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : "The local model is not ready.";
  return { code: "LOCAL_MODELS_RECOVERY_REQUIRED", message };
}

/**
 * Maps a `localmodels.library-event/v1` progress event from `library download`
 * or `library load` into an installer runtime stage event.
 */
export function stackProgress(value: unknown): InstallerEvent | undefined {
  const event = value as Record<string, unknown> | null;
  if (event?.event !== "progress") return undefined;
  if (event.phase === "load" || event.phase === "warm") {
    return {
      kind: "stage",
      stage: "runtime",
      state: "running",
      message:
        event.phase === "warm"
          ? "Warming up the local model…"
          : "Loading the local model…",
    };
  }
  const count = (key: string) => {
    const n = event?.[key];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
      ? n
      : undefined;
  };
  const done = count("done");
  const total = count("total");
  if (done === undefined || total === undefined || done > total)
    return undefined;
  const rawRate = event.bytes_per_second;
  const rate =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate >= 0
      ? Math.round(rawRate)
      : undefined;
  if (event.phase === "download" || event.phase === "verify") {
    const engine = event.step === "engine";
    return {
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: `${event.phase === "download" ? "Downloading" : "Checking"} ${engine ? "the inference engine" : "the local model"}…`,
      progress: {
        completed: done,
        total,
        unit: "bytes",
        subject: engine ? "engine" : "model",
        ...(rate !== undefined && event.phase === "download"
          ? { bytesPerSecond: rate }
          : {}),
      },
    };
  }
  return undefined;
}

/**
 * Returns the isolated Pi environment for an active local model source,
 * derived from Go Daemon's authoritative `model-source.json`. Bundled Pi
 * discovery stays with the daemon so volatile app-bundle paths are never pinned.
 */
export async function localModelsEnvironment(
  instance: Instance,
): Promise<NodeJS.ProcessEnv> {
  const home = path.resolve(instance.root, "../..");
  const source = await readByokEnvironment(home);
  if (source?.mode !== "local") return {};
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        runtimeModel: source.runtimeModel,
        environment: source.environment,
      }),
    )
    .digest("hex");
  return {
    ...source.environment,
    LINGER_LOCAL_MODELS_REVISION: revision,
  };
}

function isSafeString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === "string" &&
    value.length < maxLen &&
    ![...value].some((c) => c.charCodeAt(0) < 32 && c !== "\t" && c !== "\n")
  );
}

function parseSavedPlan(raw: string): SavedLocalModelPlan {
  const parsed = JSON.parse(raw) as Partial<SavedLocalModelPlan>;
  const summary = parsed?.summary;
  if (
    parsed?.schema !== PLAN_SCHEMA ||
    typeof parsed.plan_id !== "string" ||
    !/^[a-f0-9]{64}$/.test(parsed.plan_id) ||
    typeof parsed.model_id !== "string" ||
    !isLocalModelId(parsed.model_id) ||
    typeof parsed.share_gpu !== "boolean" ||
    typeof parsed.approved !== "boolean" ||
    !summary ||
    typeof summary !== "object" ||
    summary.planId !== parsed.plan_id ||
    !Number.isSafeInteger(summary.gpuIndex) ||
    summary.gpuIndex < 0 ||
    !isSafeString(summary.gpuName, 1024) ||
    !summary.gpuName ||
    !isSafeString(summary.llm, 1024) ||
    !summary.llm ||
    ![
      summary.contextWindow,
      summary.downloadBytes,
      summary.diskBytes,
      summary.memoryBytes,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !Array.isArray(summary.components) ||
    !summary.components.every((x) => isSafeString(x, 4000)) ||
    !Array.isArray(summary.warnings) ||
    !summary.warnings.every((x) => isSafeString(x, 4000))
  )
    throw new Error("Invalid saved local model plan.");
  return {
    schema: PLAN_SCHEMA,
    plan_id: parsed.plan_id,
    model_id: parsed.model_id,
    pi_model: typeof parsed.pi_model === "string" ? parsed.pi_model : "",
    share_gpu: parsed.share_gpu,
    approved: parsed.approved,
    summary,
  };
}

interface LegacyStackPlan {
  readonly modelId?: string;
}

function parseLegacyStackPlan(raw: string): LegacyStackPlan | undefined {
  try {
    const parsed = JSON.parse(raw) as {
      schema?: unknown;
      llm?: { model?: { id?: unknown; quant?: unknown } };
    };
    if (parsed?.schema !== LEGACY_STACK_PLAN_SCHEMA) return undefined;
    const id = parsed.llm?.model?.id;
    const quant = parsed.llm?.model?.quant;
    const candidate =
      typeof id === "string" &&
      typeof quant === "string" &&
      id.trim() !== "" &&
      quant.trim() !== ""
        ? `${id.trim()}:${quant.trim()}`
        : undefined;
    return {
      ...(candidate && isLocalModelId(candidate) ? { modelId: candidate } : {}),
    };
  } catch {
    return undefined;
  }
}

function sameLocalPiModel(a: string, b: string): boolean {
  const na = normalizeLocalPiModel(a);
  const nb = normalizeLocalPiModel(b);
  return na !== "" && na === nb;
}

async function adoptLegacyStackPlan(
  home: string,
  legacyPlan: LegacyStackPlan,
  library: ObservedLibraryState,
  shareGpu: boolean,
): Promise<SavedLocalModelPlan | undefined> {
  const installed = new Map<string, ObservedLibraryModel>();
  for (const model of [
    ...library.loadedModels,
    ...library.allModels.filter((m) => library.loadingIds.includes(m.id)),
    ...library.idleModels,
    ...library.failedModels.filter(
      (m) => !isNonRecoverableFailedErrorCode(m.errorCode),
    ),
  ]) {
    if (!installed.has(model.id)) installed.set(model.id, model);
  }
  if (installed.size === 0) return undefined;

  let adoptedId: string | undefined;
  if (legacyPlan.modelId && installed.has(legacyPlan.modelId)) {
    adoptedId = legacyPlan.modelId;
  }
  if (!adoptedId) {
    const resumeIds = uniqueLibraryModelIds([
      ...((await readResumeLocalModels(home)) ?? []),
      ...(await readOnDiskLoadedLibraryModels(home)),
    ]);
    adoptedId = resumeIds.find((id) => installed.has(id));
  }
  if (!adoptedId) {
    const source = await readByokEnvironment(home);
    if (source?.mode === "local" && source.runtimeModel) {
      adoptedId = [...installed.values()].find((m) =>
        sameLocalPiModel(m.piModel, source.runtimeModel),
      )?.id;
    }
  }
  adoptedId ??=
    library.loadedModels[0]?.id ??
    library.loadingIds.find((id) => installed.has(id)) ??
    library.idleModels[0]?.id;
  if (!adoptedId) return undefined;

  const migrated = buildPlanFromLibrary(library, shareGpu, true, adoptedId);
  return migrated ? { ...migrated, approved: true } : undefined;
}

async function readSavedPlan(
  home: string,
): Promise<SavedLocalModelPlan | undefined> {
  const raw = await readPrivate(localmodelsPlanFile(home));
  if (!raw) return undefined;
  return parseSavedPlan(raw);
}

export async function hasSavedLocalModelsPlan(home: string): Promise<boolean> {
  try {
    return (await readSavedPlan(home)) !== undefined;
  } catch {
    return false;
  }
}

export async function readSavedLocalModelId(
  home: string,
): Promise<string | undefined> {
  try {
    return (await readSavedPlan(home))?.model_id;
  } catch {
    return undefined;
  }
}

/**
 * Reports whether this home has local library models recorded for restoration
 * after a quit/upgrade stop or marked `loaded` on disk (e.g. after a reboot or
 * crash).
 */
export async function hasPendingLibraryModelsToRestore(
  home: string,
): Promise<boolean> {
  const resumeModels = await readResumeLocalModels(home);
  if (resumeModels && resumeModels.length > 0) return true;
  return (await readOnDiskLoadedLibraryModels(home)).length > 0;
}
function validErrorCode(value: unknown, fallback: string): string {
  return typeof value === "string" && ERROR_CODE_PATTERN.test(value)
    ? value
    : fallback;
}

function cleanUserCause(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = redactLocalmodelsOutput(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 300 ? `${cleaned.slice(0, 299)}…` : cleaned;
}

function parseLibraryError(value: unknown): LibraryEventError | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const isError =
    record.event === "error" ||
    record.kind === "error" ||
    record.ok === false ||
    (typeof record.code === "string" &&
      (typeof record.detail === "string" ||
        typeof record.message === "string"));
  if (!isError) return undefined;
  const read = (key: string) => {
    const field = record[key];
    return typeof field === "string" && field.trim() ? field.trim() : undefined;
  };
  const code = read("code");
  const message = read("message");
  const detail = read("detail");
  if (!code && !message && !detail) return undefined;
  const gpuMemory = libraryGpuShortfall(record);
  return { code, message, detail, ...(gpuMemory ? { gpuMemory } : {}) };
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

// Inspects the model library to see host GPUs and every model's fit,
// recommendation, and runtime state.
async function observeLibraryModels(
  home: string,
  invoke: typeof runLocalmodels,
  signal: AbortSignal,
): Promise<ObservedLibraryState | undefined> {
  const result = await invoke(
    home,
    [
      "library",
      "status",
      "--base-dir",
      localmodelsBaseDirectory(home),
      "--json",
    ],
    { signal, timeoutMs: 30_000 },
  );
  if (result.code !== 0) return undefined;
  const parsed = lastJsonObject(result.stdout);
  if (!Array.isArray(parsed?.models)) return undefined;
  const rawHost =
    parsed?.host && typeof parsed.host === "object"
      ? (parsed.host as { gpus?: unknown })
      : undefined;
  const gpus: { index: number; name: string }[] = Array.isArray(rawHost?.gpus)
    ? rawHost.gpus.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const gpu = entry as { index?: unknown; name?: unknown };
        if (
          typeof gpu.index === "number" &&
          Number.isSafeInteger(gpu.index) &&
          gpu.index >= 0 &&
          typeof gpu.name === "string" &&
          gpu.name.trim()
        )
          return [{ index: gpu.index, name: gpu.name.trim() }];
        return [];
      })
    : [];
  const loadedModels: ObservedLibraryModel[] = [];
  const loadingIds: string[] = [];
  const idleModels: ObservedLibraryModel[] = [];
  const absentModels: ObservedLibraryModel[] = [];
  const failedModels: ObservedFailedLibraryModel[] = [];
  const allModels: ObservedLibraryModel[] = [];
  for (const entry of parsed.models as Record<string, unknown>[]) {
    if (!isLibraryModelId(entry?.id)) continue;
    const availability =
      entry.availability && typeof entry.availability === "object"
        ? (entry.availability as { downloadable?: unknown })
        : undefined;
    const model: ObservedLibraryModel = {
      id: entry.id,
      piModel: typeof entry.pi_model === "string" ? entry.pi_model : "",
      name:
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : entry.id,
      contextTokens: nonNegativeInt(entry.context_tokens),
      downloadBytes: nonNegativeInt(entry.download_bytes),
      memoryBytes: nonNegativeInt(entry.memory_bytes),
      pool: typeof entry.pool === "string" ? entry.pool : "",
      recommended: entry.recommended === true,
      downloadable: availability?.downloadable === true,
      fitsNow: entry.fits_now === true,
      ...(typeof entry.license === "string" && entry.license.trim()
        ? { license: entry.license.trim() }
        : {}),
    };
    allModels.push(model);
    if (entry.state === "loaded") {
      loadedModels.push(model);
    } else if (entry.state === "loading") {
      loadingIds.push(entry.id);
    } else if (entry.state === "idle") {
      idleModels.push(model);
    } else if (entry.state === "absent") {
      absentModels.push(model);
    } else if (entry.state === "failed") {
      const err =
        entry.error &&
        typeof entry.error === "object" &&
        !Array.isArray(entry.error)
          ? (entry.error as Record<string, unknown>)
          : undefined;
      const errorGpuMemory = err ? libraryGpuShortfall(err) : undefined;
      failedModels.push({
        ...model,
        ...(typeof err?.code === "string" && err.code.trim()
          ? { errorCode: err.code.trim() }
          : {}),
        ...(typeof err?.detail === "string" && err.detail.trim()
          ? { errorDetail: err.detail.trim() }
          : {}),
        ...(errorGpuMemory ? { errorGpuMemory } : {}),
      });
    }
  }
  return {
    host: { gpus },
    loadedModels,
    loadingIds,
    idleModels,
    absentModels,
    failedModels,
    allModels,
  };
}

function buildPlanFromLibrary(
  library: ObservedLibraryState,
  shareGpu: boolean,
  preferExisting: boolean,
  localModel?: string,
): SavedLocalModelPlan | undefined {
  const picked = localModel
    ? isLibraryModel(localModel)
      ? library.allModels.find((m) => m.id === localModel)
      : undefined
    : ((preferExisting ? library.loadedModels[0] : undefined) ??
      library.allModels.find((m) => m.recommended) ??
      library.idleModels.find((m) => m.fitsNow) ??
      library.absentModels.find((m) => m.downloadable && m.fitsNow) ??
      library.loadedModels[0]);
  if (!picked) return undefined;

  let gpuIndex = 0;
  let gpuName = "Unified Memory";
  const gpuMatch = /^gpu:(\d+)$/.exec(picked.pool);
  if (gpuMatch) {
    gpuIndex = Number(gpuMatch[1]);
    gpuName =
      library.host.gpus.find((g) => g.index === gpuIndex)?.name ??
      `GPU ${gpuIndex}`;
  } else if (picked.pool === "system") {
    gpuName = "CPU";
  } else if (library.host.gpus.length > 0 && picked.pool !== "unified") {
    gpuIndex = library.host.gpus[0]!.index;
    gpuName = library.host.gpus[0]!.name;
  }

  const warnings = picked.license ? [`${picked.id}: ${picked.license}`] : [];
  const digestPayload = {
    modelId: picked.id,
    gpuIndex,
    gpuName,
    contextWindow: picked.contextTokens,
    downloadBytes: picked.downloadBytes,
    diskBytes: picked.downloadBytes,
    memoryBytes: picked.memoryBytes,
    shareGpu,
  };
  const planId = createHash("sha256")
    .update(JSON.stringify(digestPayload))
    .digest("hex");
  const summary: LocalModelsPlanSummary = {
    planId,
    gpuIndex,
    gpuName,
    llm: picked.id,
    contextWindow: picked.contextTokens,
    downloadBytes: picked.downloadBytes,
    diskBytes: picked.downloadBytes,
    memoryBytes: picked.memoryBytes,
    components: [picked.id, "Pi"],
    warnings,
  };
  return {
    schema: PLAN_SCHEMA,
    plan_id: planId,
    model_id: picked.id,
    pi_model: picked.piModel,
    share_gpu: shareGpu,
    approved: false,
    summary,
  };
}

function selectLibraryModel<T extends ObservedLibraryModel>(
  models: readonly T[],
  runtimeModel: string,
  modelId?: string,
): T | undefined {
  if (runtimeModel) {
    const byPi = models.find((model) =>
      sameLocalPiModel(model.piModel, runtimeModel),
    );
    if (byPi) return byPi;
  }
  if (modelId) {
    return models.find((model) => model.id === modelId);
  }
  return undefined;
}

function libraryFailureOutcome(
  verb: "download" | "load" | "unload",
  modelId: string,
  result: { code: number; stdout: string; stderr: string },
  errEvent: LibraryEventError | undefined,
  onEvent: (e: InstallerEvent) => void,
  actionPrefix = `Could not ${verb} local model ${modelId}`,
): InstallOutcome {
  if (errEvent) {
    const code = validErrorCode(errEvent.code, "LOCAL_MODEL_LOAD_FAILED");
    const cause = cleanUserCause(errEvent.message ?? errEvent.detail);
    onEvent({
      kind: "log",
      stage: "runtime",
      message: `localmodels library ${verb} exited with code ${result.code} (${code})${cause ? `: ${cause}` : ""}.\n`,
    });
    return {
      code: 1,
      state: "failed",
      message: formatLocalmodelsFailureMessage(actionPrefix, cause),
      details: {
        code,
        ...(errEvent.gpuMemory ? { gpuMemory: errEvent.gpuMemory } : {}),
      },
    };
  }
  const { code, cause, log } = localmodelsFailure(["library", verb], result);
  for (const message of log)
    onEvent({ kind: "log", stage: "runtime", message });
  return {
    code: 1,
    state: "failed",
    message: formatLocalmodelsFailureMessage(actionPrefix, cause),
    details: { code: validErrorCode(code, "LOCAL_MODEL_LOAD_FAILED") },
  };
}

// The cause code and any GPU memory shortfall of a failed library action, for
// the outcome that asks the person to recover.
function libraryFailureCause(outcome: InstallOutcome): {
  causeCode?: string;
  gpuMemory?: GpuMemoryShortfall;
} {
  const details = outcome.details as
    | { code?: string; gpuMemory?: GpuMemoryShortfall }
    | undefined;
  return {
    ...(details?.code ? { causeCode: details.code } : {}),
    ...(details?.gpuMemory ? { gpuMemory: details.gpuMemory } : {}),
  };
}

async function runUnloadLibraryModel(
  home: string,
  modelId: string,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  invoke: typeof runLocalmodels,
): Promise<InstallOutcome | undefined> {
  const result = await invoke(
    home,
    [
      "library",
      "unload",
      modelId,
      "--base-dir",
      localmodelsBaseDirectory(home),
      "--json",
    ],
    { signal: options.signal, timeoutMs: 120_000 },
  );
  if (result.code === 0) return undefined;
  return libraryFailureOutcome(
    "unload",
    modelId,
    result,
    parseLibraryError(lastJsonObject(result.stdout)),
    options.onEvent,
    `Could not reload local model ${modelId}`,
  );
}

async function runStreamingLibraryAction(
  verb: "download" | "load",
  home: string,
  modelId: string,
  stageMessage: string,
  failurePrefix: string,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  invoke: typeof runLocalmodels,
): Promise<{
  outcome?: InstallOutcome;
  resultRow?: Record<string, unknown>;
}> {
  options.onEvent({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: stageMessage,
  });
  let buffer = "";
  let tail = "";
  let lastErrorEvent: LibraryEventError | undefined;
  let resultRow: Record<string, unknown> | undefined;
  const handleLine = (rawLine: string, emitProgress: boolean) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      tail = `${tail}${rawLine}\n`.slice(-8000);
      return;
    }
    const errEvent = parseLibraryError(parsed);
    if (errEvent) {
      lastErrorEvent = errEvent;
      return;
    }
    const doc = parsed as Record<string, unknown>;
    if (
      doc?.event === "result" &&
      doc.model &&
      typeof doc.model === "object" &&
      !Array.isArray(doc.model)
    ) {
      resultRow = doc.model as Record<string, unknown>;
      return;
    }
    if (emitProgress) {
      const progress = stackProgress(parsed);
      if (progress) options.onEvent(progress);
    }
  };
  const result = await invoke(
    home,
    [
      "library",
      verb,
      modelId,
      "--base-dir",
      localmodelsBaseDirectory(home),
      "--jsonl",
    ],
    {
      signal: options.signal,
      idleTimeoutMs: LIBRARY_LOAD_IDLE_TIMEOUT_MS,
      capture: false,
      onEvent: options.onEvent,
      onOutput: (chunk) => {
        buffer += chunk;
        if (buffer.length > 128000) buffer = buffer.slice(-64000);
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          handleLine(line, true);
        }
      },
    },
  );
  if (buffer.trim()) handleLine(buffer, false);
  if (result.code === 0) return { resultRow };
  if (!lastErrorEvent && result.stdout.trim()) {
    lastErrorEvent = parseLibraryError(lastJsonObject(result.stdout));
  }
  return {
    outcome: libraryFailureOutcome(
      verb,
      modelId,
      { ...result, stderr: tail || result.stderr },
      lastErrorEvent,
      options.onEvent,
      failurePrefix,
    ),
  };
}

async function runLoadLibraryModel(
  home: string,
  modelId: string,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  invoke: typeof runLocalmodels,
): Promise<InstallOutcome | undefined> {
  const { outcome } = await runStreamingLibraryAction(
    "load",
    home,
    modelId,
    `Restoring local model ${modelId}…`,
    `Could not reload local model ${modelId}`,
    options,
    invoke,
  );
  return outcome;
}

async function runDownloadLibraryModel(
  home: string,
  modelId: string,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  invoke: typeof runLocalmodels,
): Promise<{
  outcome?: InstallOutcome;
  resultRow?: Record<string, unknown>;
}> {
  return runStreamingLibraryAction(
    "download",
    home,
    modelId,
    `Downloading local model ${modelId}…`,
    `Could not download local model ${modelId}`,
    options,
    invoke,
  );
}

/**
 * Plans and installs the recommended local model directly through
 * `localmodels library` without a Bifrost gateway or stack binding.
 * Unapproved plans return `LOCAL_MODELS_APPROVAL_REQUIRED` with the review
 * summary; approved plans download/load the model so the Computer Daemon can
 * expose it directly to Pi.
 */
export async function prepareLocalModels(
  instance: Instance,
  options: Options,
  dependencies: Dependencies = {},
): Promise<InstallOutcome | undefined> {
  options.signal.throwIfAborted();
  const action = (
    code: string,
    message: string,
    extra: {
      summary?: LocalModelsPlanSummary;
      causeCode?: string;
      gpuMemory?: GpuMemoryShortfall;
      reasons?: string[];
    } = {},
  ): InstallOutcome => ({
    code: 4,
    state: "action_required",
    message,
    details: {
      code,
      ...(extra.causeCode ? { causeCode: extra.causeCode } : {}),
      ...(extra.gpuMemory ? { gpuMemory: extra.gpuMemory } : {}),
      ...(extra.summary ? { localModelsPlan: extra.summary } : {}),
      ...(extra.reasons?.length ? { reasons: extra.reasons } : {}),
    },
  });
  if (options.localModelsReplan && options.localModelsApproval)
    return action(
      "LOCAL_MODELS_RECOVERY_REQUIRED",
      "Reviewing a new plan and approving it must be separate requests.",
    );

  const home = path.resolve(instance.root, "../..");
  const root = localModelsLockRoot(home);
  const planFile = localmodelsPlanFile(home);
  await privateDirectory(root);
  await privateDirectory(localmodelsBaseDirectory(home));

  return withLocalModelsLock(
    home,
    async () => {
      let saved: SavedLocalModelPlan | undefined;
      let legacyPlan: LegacyStackPlan | undefined;
      let corruptSavedPlan = false;
      const rawSaved = await readPrivate(planFile);
      if (rawSaved !== undefined) {
        try {
          saved = parseSavedPlan(rawSaved);
        } catch {
          legacyPlan = parseLegacyStackPlan(rawSaved);
          if (!legacyPlan) corruptSavedPlan = true;
        }
      }

      if (options.shareGpu === false) {
        try {
          await revokeFoundationGpuSharing(
            instance,
            { home, mainPlan: saved !== undefined, signal: options.signal },
            { run: dependencies.localmodels },
          );
        } catch {
          options.signal.throwIfAborted();
          return action(
            "GPU_SHARING_REVOCATION_FAILED",
            "GPU sharing revocation could not be confirmed. Existing models were not stopped; retry before approving a plan.",
          );
        }
      }
      if (options.shareGpu !== undefined)
        await writeGpuSharing(instance, options.shareGpu);
      const shareGpu =
        options.shareGpu ??
        (await readGpuSharing(instance)) ??
        DEFAULT_GPU_SHARING;
      const invoke = dependencies.localmodels ?? runLocalmodels;

      if (corruptSavedPlan && !options.localModelsReplan) {
        return action(
          "LOCAL_MODELS_RECOVERY_REQUIRED",
          "The saved local model plan could not be read with the current release. Review a new plan; existing resources were preserved.",
          { causeCode: "STACK_PLAN_INVALID" },
        );
      }
      if (!saved && options.localModelsApproval) {
        return action(
          "LOCAL_MODELS_APPROVAL_REQUIRED",
          "The approved local model plan does not exist. Generate and review a plan first.",
        );
      }

      const library = await observeLibraryModels(home, invoke, options.signal);
      if (!library) {
        return action(
          "LOCAL_MODELS_UNAVAILABLE",
          "Could not inspect the local model library. Existing resources were preserved.",
        );
      }

      if (
        !saved &&
        legacyPlan &&
        !options.localModelsReplan &&
        !options.localModel &&
        !options.localModelsApproval
      ) {
        const migrated = await adoptLegacyStackPlan(
          home,
          legacyPlan,
          library,
          shareGpu,
        );
        if (migrated) {
          await atomicPrivate(planFile, JSON.stringify(migrated, null, 2));
          saved = migrated;
        }
      }

      const otherModel =
        !!options.localModel &&
        !options.localModelsApproval &&
        saved?.model_id !== options.localModel;
      if (!saved || options.localModelsReplan || otherModel) {
        const nextPlan = buildPlanFromLibrary(
          library,
          shareGpu,
          !options.localModelsReplan && !options.localModel,
          options.localModel,
        );
        if (!nextPlan) {
          return action(
            "LOCAL_MODELS_UNAVAILABLE",
            options.localModel
              ? "The chosen local model is not available in the local model library. Existing resources were preserved."
              : "No verified local model fits this computer right now. Existing resources were preserved.",
          );
        }
        await atomicPrivate(planFile, JSON.stringify(nextPlan, null, 2));
        return action(
          "LOCAL_MODELS_APPROVAL_REQUIRED",
          "Review the local model plan before installing.",
          { summary: nextPlan.summary },
        );
      }

      if (saved.share_gpu !== shareGpu) {
        return action(
          "LOCAL_MODELS_RECOVERY_REQUIRED",
          "Local model resource choices changed since the plan was approved. Review a new plan; existing resources were preserved.",
        );
      }

      if (!saved.approved && options.localModelsApproval !== saved.plan_id) {
        return action(
          "LOCAL_MODELS_APPROVAL_REQUIRED",
          "Review the local model plan before installing.",
          { summary: saved.summary },
        );
      }

      const modelId = saved.model_id;
      const alreadyLoaded = library.loadedModels.find((m) => m.id === modelId);
      if (alreadyLoaded) {
        if (!saved.approved || saved.pi_model !== alreadyLoaded.piModel) {
          await atomicPrivate(
            planFile,
            JSON.stringify(
              { ...saved, approved: true, pi_model: alreadyLoaded.piModel },
              null,
              2,
            ),
          );
        }
        return undefined;
      }

      if (library.loadingIds.includes(modelId)) {
        if (!saved.approved) {
          await atomicPrivate(
            planFile,
            JSON.stringify({ ...saved, approved: true }, null, 2),
          );
        }
        options.onEvent({
          kind: "stage",
          stage: "runtime",
          state: "running",
          message: "Loading the local model…",
        });
        // Wait for the in-flight load to settle so the subsequent
        // `model-source apply --mode local` does not spawn a second concurrent
        // `library load` and collide with JOB_RUNNING.
        const pollMs = dependencies.loadingPollMs ?? 1_000;
        const deadline =
          Date.now() +
          (dependencies.loadingTimeoutMs ?? LIBRARY_LOAD_IDLE_TIMEOUT_MS);
        for (;;) {
          options.signal.throwIfAborted();
          if (Date.now() >= deadline) {
            return action(
              "LOCAL_MODELS_RECOVERY_REQUIRED",
              `Timed out waiting for local model ${modelId} to finish loading.`,
            );
          }
          await sleep(pollMs, options.signal);
          const observed = await observeLibraryModels(
            home,
            invoke,
            options.signal,
          );
          if (!observed || observed.loadingIds.includes(modelId)) continue;
          const loaded = observed.loadedModels.find((m) => m.id === modelId);
          if (loaded) {
            if (saved.pi_model !== loaded.piModel) {
              await atomicPrivate(
                planFile,
                JSON.stringify(
                  { ...saved, approved: true, pi_model: loaded.piModel },
                  null,
                  2,
                ),
              );
            }
            options.onEvent({
              kind: "stage",
              stage: "runtime",
              state: "succeeded",
              message: "The local model and Pi connection are ready.",
            });
            return undefined;
          }
          const failed = observed.failedModels.find((m) => m.id === modelId);
          return action(
            "LOCAL_MODELS_RECOVERY_REQUIRED",
            failed?.errorDetail ||
              `Local model ${modelId} did not finish loading.`,
            {
              ...(failed?.errorCode ? { causeCode: failed.errorCode } : {}),
              ...(failed?.errorGpuMemory
                ? { gpuMemory: failed.errorGpuMemory }
                : {}),
            },
          );
        }
      }

      const idleModel = library.idleModels.find((m) => m.id === modelId);
      const failedModel = library.failedModels.find((m) => m.id === modelId);

      if (idleModel) {
        const loadFailure = await runLoadLibraryModel(
          home,
          modelId,
          options,
          invoke,
        );
        if (loadFailure) {
          return action(
            "LOCAL_MODELS_RECOVERY_REQUIRED",
            loadFailure.message,
            libraryFailureCause(loadFailure),
          );
        }
      } else if (failedModel?.errorCode === "INVALID_STATE") {
        return action(
          "LOCAL_MODELS_RECOVERY_REQUIRED",
          failedModel.errorDetail ||
            `Local model ${modelId} is no longer available in this runtime and cannot be loaded. Remove it from the Models page.`,
          { causeCode: "INVALID_STATE" },
        );
      } else if (
        failedModel &&
        !isStoppedDownloadErrorCode(failedModel.errorCode)
      ) {
        const unloadFailure = await runUnloadLibraryModel(
          home,
          modelId,
          options,
          invoke,
        );
        if (unloadFailure) {
          return action(
            "LOCAL_MODELS_RECOVERY_REQUIRED",
            unloadFailure.message,
            libraryFailureCause(unloadFailure),
          );
        }
        const loadFailure = await runLoadLibraryModel(
          home,
          modelId,
          options,
          invoke,
        );
        if (loadFailure) {
          return action(
            "LOCAL_MODELS_RECOVERY_REQUIRED",
            loadFailure.message,
            libraryFailureCause(loadFailure),
          );
        }
      } else {
        const { outcome: downloadFailure, resultRow } =
          await runDownloadLibraryModel(home, modelId, options, invoke);
        if (downloadFailure) {
          return action(
            "LOCAL_MODELS_RECOVERY_REQUIRED",
            downloadFailure.message,
            libraryFailureCause(downloadFailure),
          );
        }
        if (resultRow?.state === "idle") {
          await atomicPrivate(
            planFile,
            JSON.stringify({ ...saved, approved: true }, null, 2),
          );
          const rawNote = resultRow.note;
          const note =
            typeof rawNote === "string"
              ? rawNote
              : rawNote &&
                  typeof rawNote === "object" &&
                  typeof (rawNote as { code?: unknown }).code === "string"
                ? (rawNote as { code: string }).code
                : undefined;
          // The download's note names no pool or byte counts; loading once
          // more either succeeds now or refuses with them.
          const loadFailure =
            note === "NO_ROOM_TO_LOAD"
              ? await runLoadLibraryModel(home, modelId, options, invoke)
              : undefined;
          if (note !== "NO_ROOM_TO_LOAD" || loadFailure) {
            const { gpuMemory } = loadFailure
              ? libraryFailureCause(loadFailure)
              : {};
            return action(
              "LOCAL_MODELS_RECOVERY_REQUIRED",
              "The local model finished downloading, but there was not enough free memory to load it right now. Free memory and retry.",
              {
                ...(note ? { causeCode: note } : {}),
                ...(gpuMemory ? { gpuMemory } : {}),
              },
            );
          }
        }
      }

      await atomicPrivate(
        planFile,
        JSON.stringify({ ...saved, approved: true }, null, 2),
      );
      options.onEvent({
        kind: "stage",
        stage: "runtime",
        state: "succeeded",
        message: "The local model and Pi connection are ready.",
      });
      return undefined;
    },
    {
      ...(options.lockWaitMs !== undefined
        ? { busyWindowMs: options.lockWaitMs }
        : {}),
      signal: options.signal,
    },
  );
}

// Runs `callback` under the local model lock, waiting for another holder.
// Returns undefined when the wait runs out.
async function waitForLocalModelsLock<T>(
  home: string,
  callback: () => Promise<T>,
  signal: AbortSignal,
  dependencies: RestoreDependencies,
): Promise<{ value: T } | undefined> {
  const lock = dependencies.withLock ?? withLocalModelsLock;
  const deadline = Date.now() + (dependencies.lockWaitMs ?? LOCK_WAIT_MS);
  for (;;) {
    try {
      // This loop is the wait; the lock's own short retry adds nothing.
      return { value: await lock(home, callback, { busyWindowMs: 0 }) };
    } catch (error) {
      if ((error as { code?: unknown }).code !== INSTANCE_BUSY) throw error;
      if (Date.now() >= deadline) return undefined;
      await sleep(dependencies.lockRetryMs ?? 1000, signal);
    }
  }
}

/**
 * Reconciles a saved BYOK source on resume. Direct-Pi BYOK needs no separate
 * gateway process, so a state already targeting direct Pi returns immediately
 * without acquiring the local models lock. Legacy Bifrost or non-Pi BYOK state
 * is migrated once under the lock.
 */
export async function restoreByokSource(
  home: string,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  dependencies: RestoreDependencies = {},
): Promise<ByokGatewayFailure | undefined> {
  const source = await readByokEnvironment(home);
  if (source?.mode !== "byok") return undefined;
  if (isDirectPiByokSource(home, source, dependencies.platform))
    return undefined;
  const held = await waitForLocalModelsLock(
    home,
    async () => {
      const onDiskLoaded = await readOnDiskLoadedLibraryModels(home);
      if (onDiskLoaded.length > 0) {
        const existing = await readResumeLocalModels(home);
        await writeResumeLocalModels(home, [
          ...(existing ?? []),
          ...onDiskLoaded,
        ]).catch(() => undefined);
      }
      return mountSavedByokSource(home, source, options, dependencies);
    },
    options.signal,
    dependencies,
  );
  const failure: ByokGatewayFailure | undefined = held
    ? held.value
    : {
        code: "LOCAL_MODELS_BUSY",
        message: "Another local model operation is still running.",
      };
  if (failure)
    options.onEvent({
      kind: "log",
      message: `${failure.message} (${failure.code}) The Computer reconciles the BYOK profile before the next Run once the endpoint is reachable.`,
    });
  return failure;
}

/**
 * Reports whether a saved `runtime_model` names a local model managed by the
 * localmodels library (`localmodels-lib-...`, or legacy `localmodels/...` and
 * `localmodels-library/...`, excluding BYOK sentinel IDs).
 */
export function isLocalRuntimeModel(runtimeModel: string): boolean {
  if (
    runtimeModel === "localmodels-byok" ||
    runtimeModel.startsWith("localmodels-byok/") ||
    runtimeModel.endsWith("/localmodels-byok")
  )
    return false;
  return (
    runtimeModel.startsWith("localmodels-lib-") ||
    runtimeModel.startsWith("localmodels/") ||
    runtimeModel.startsWith("localmodels-library/")
  );
}

function stoppedDownloadOutcome(
  failedTarget: ObservedFailedLibraryModel,
): InstallOutcome {
  const code = validErrorCode(
    failedTarget.errorCode,
    "LOCAL_MODEL_LOAD_FAILED",
  );
  const cause = cleanUserCause(failedTarget.errorDetail);
  return {
    code: 1,
    state: "failed",
    message: formatLocalmodelsFailureMessage(
      `Could not reload local model ${failedTarget.id}`,
      cause,
    ),
    details: { code },
  };
}

interface LibraryRestorePlan {
  isLocalSource: boolean;
  savedRuntimeModel: string;
  savedPlanModelId?: string;
  wantedModelIds: string[];
  wantsFallbackSavedRuntimeModel: boolean;
  resumeFileModels: string[] | undefined;
  applyIfAlreadyLoaded: boolean;
}

// Checks whether target local models are loaded, loading, idle, or failed
// while the caller holds the local models lock, reloading any idle or crashed
// targets and (only in local mode) re-applying the local source.
async function restoreLibraryModelsUnderLock(
  home: string,
  plan: LibraryRestorePlan,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  dependencies: RestoreDependencies,
): Promise<{
  handled: boolean;
  outcome?: InstallOutcome;
  restoredIds: string[];
}> {
  if (
    plan.wantedModelIds.length === 0 &&
    !plan.wantsFallbackSavedRuntimeModel
  ) {
    return { handled: false, restoredIds: [] };
  }
  const invoke = dependencies.localmodels ?? runLocalmodels;
  const library = await observeLibraryModels(home, invoke, options.signal);
  if (!library) {
    return {
      handled: true,
      outcome: {
        code: 4,
        state: "action_required",
        message:
          "Could not inspect the local model library while resuming. Open the Models page to manage local models.",
        details: { code: "LOCAL_MODELS_RECOVERY_REQUIRED" },
      },
      restoredIds: [],
    };
  }

  const loadedById = new Map(library.loadedModels.map((m) => [m.id, m]));
  const loadingSet = new Set(library.loadingIds);
  const idleById = new Map(library.idleModels.map((m) => [m.id, m]));
  const failedById = new Map(library.failedModels.map((m) => [m.id, m]));

  let targetIds: string[];
  if (plan.wantedModelIds.length > 0) {
    targetIds = plan.wantedModelIds;
  } else {
    // Legacy fallback (no resume-models.json and no on-disk loaded records):
    // match the single saved runtime_model or saved plan model in local mode.
    const loaded = selectLibraryModel(
      library.loadedModels,
      plan.savedRuntimeModel,
      plan.savedPlanModelId,
    );
    if (loaded) {
      if (
        !plan.applyIfAlreadyLoaded &&
        plan.savedRuntimeModel !== "" &&
        loaded.piModel === plan.savedRuntimeModel
      )
        return { handled: true, restoredIds: [] };
      const applied = await applyNativeSource(
        home,
        "local",
        "pi",
        { signal: options.signal, onEvent: options.onEvent, model: loaded.id },
        dependencies,
      );
      return applied
        ? { handled: true, outcome: applied, restoredIds: [] }
        : { handled: true, restoredIds: [] };
    }
    if (library.loadingIds.length > 0)
      return { handled: true, restoredIds: [] };
    const idleTarget = selectLibraryModel(
      library.idleModels,
      plan.savedRuntimeModel,
      plan.savedPlanModelId,
    );
    const failedTarget = idleTarget
      ? undefined
      : selectLibraryModel(
          library.failedModels,
          plan.savedRuntimeModel,
          plan.savedPlanModelId,
        );
    const target = idleTarget ?? failedTarget;
    if (!target) {
      if (plan.savedPlanModelId) {
        return {
          handled: true,
          outcome: {
            code: 4,
            state: "action_required",
            message: `The saved local model ${plan.savedPlanModelId} is not downloaded on this computer. Open the Models page to download or select a model.`,
            details: { code: "LOCAL_MODELS_RECOVERY_REQUIRED" },
          },
          restoredIds: [],
        };
      }
      return { handled: false, restoredIds: [] };
    }
    targetIds = [target.id];
  }

  const hasResumeRecord = plan.resumeFileModels !== undefined;
  const remainingPending = new Set(plan.resumeFileModels ?? []);
  const settlePending = async (modelId: string) => {
    if (!hasResumeRecord) return;
    const removed = remainingPending.delete(modelId);
    if (!removed) return;
    try {
      if (remainingPending.size > 0) {
        await writeResumeLocalModels(home, [...remainingPending]);
      } else {
        await clearResumeLocalModels(home);
      }
    } catch {
      // Updating the resume record is best-effort; restore already completed.
    }
  };

  const restoredIds: string[] = [];
  const activeLoaded: ObservedLibraryModel[] = [];
  let firstFailure: InstallOutcome | undefined;
  let matchedAnyInLibrary = false;

  for (const modelId of targetIds) {
    options.signal.throwIfAborted();
    const loaded = loadedById.get(modelId);
    if (loaded) {
      matchedAnyInLibrary = true;
      activeLoaded.push(loaded);
      await settlePending(modelId);
      continue;
    }
    if (loadingSet.has(modelId)) {
      matchedAnyInLibrary = true;
      await settlePending(modelId);
      continue;
    }
    const idle = idleById.get(modelId);
    const failed = idle ? undefined : failedById.get(modelId);
    if (!idle && !failed) {
      // Model was removed from the library since the stop; drop it from pending.
      await settlePending(modelId);
      continue;
    }
    matchedAnyInLibrary = true;
    if (failed && isNonRecoverableFailedErrorCode(failed.errorCode)) {
      firstFailure ??= stoppedDownloadOutcome(failed);
      await settlePending(modelId);
      continue;
    }
    if (failed) {
      const unloadOutcome = await runUnloadLibraryModel(
        home,
        failed.id,
        options,
        invoke,
      );
      options.signal.throwIfAborted();
      if (unloadOutcome) {
        firstFailure ??= unloadOutcome;
        await settlePending(modelId);
        continue;
      }
    }
    const loadOutcome = await runLoadLibraryModel(
      home,
      modelId,
      options,
      invoke,
    );
    options.signal.throwIfAborted();
    if (loadOutcome) {
      firstFailure ??= loadOutcome;
      await settlePending(modelId);
      continue;
    }
    restoredIds.push(modelId);
    activeLoaded.push(idle ?? failed!);
    await settlePending(modelId);
  }

  if (hasResumeRecord && remainingPending.size === 0) {
    await clearResumeLocalModels(home).catch(() => undefined);
  }

  if (!matchedAnyInLibrary) {
    return { handled: false, restoredIds };
  }

  // Only local mode binds `model-source.json` to a loaded local model. When
  // the user's active source is `subscription` or `byok`, `library load` has
  // already started the model server without switching sources.
  if (
    plan.isLocalSource &&
    activeLoaded.length > 0 &&
    (restoredIds.length > 0 || plan.applyIfAlreadyLoaded)
  ) {
    const primary =
      activeLoaded.find((model) =>
        sameLocalPiModel(model.piModel, plan.savedRuntimeModel),
      ) ?? activeLoaded[0]!;
    const applied = await applyNativeSource(
      home,
      "local",
      "pi",
      { signal: options.signal, onEvent: options.onEvent, model: primary.id },
      dependencies,
    );
    if (applied) {
      return { handled: true, outcome: firstFailure ?? applied, restoredIds };
    }
  }

  return firstFailure
    ? { handled: true, outcome: firstFailure, restoredIds }
    : { handled: true, restoredIds };
}

/**
 * Brings back previously loaded local library models after a quit, crash,
 * reboot, or app update. Restores any models recorded in `resume-models.json`
 * or left `loaded` on disk regardless of active model source mode (`local`,
 * `subscription`, or `byok`) without switching away from a `subscription` or
 * `byok` source. When no post-stop record exists and the active source is
 * `local` (or unset on a `local-models` setup), falls back to the saved
 * `runtime_model` or saved plan model ID without ever guessing an arbitrary
 * idle model. Returns an outcome when library restoration fails, which resume
 * callers surface via `details.localModelsDegraded`.
 */
export async function restoreLocalModels(
  instance: Instance,
  options: {
    signal: AbortSignal;
    onEvent: (e: InstallerEvent) => void;
    onRestored?: (models: string[]) => void;
  },
  dependencies: RestoreDependencies = {},
): Promise<InstallOutcome | undefined> {
  const setupChoice = await readSetupChoice(instance);
  const home = path.resolve(instance.root, "../..");
  const source = await readByokEnvironment(home);
  const resumeFileModels = await readResumeLocalModels(home);
  const onDiskLoaded = await readOnDiskLoadedLibraryModels(home);
  let savedPlanModelIdFromFile: string | undefined;
  const rawPlan = await readPrivate(localmodelsPlanFile(home)).catch(
    () => undefined,
  );
  if (rawPlan) {
    try {
      savedPlanModelIdFromFile = parseSavedPlan(rawPlan).model_id;
    } catch {
      savedPlanModelIdFromFile = parseLegacyStackPlan(rawPlan)?.modelId;
    }
  }

  // Installs from earlier releases may have no model source saved yet; their
  // source is the local model they set up. Conversely, a non-local setup that
  // later switched to local mode on the Models page still counts as local.
  const isLocalSource =
    source?.mode === "local" || (!source && setupChoice === "local-models");
  const explicitlyEmptyResume =
    resumeFileModels !== undefined && resumeFileModels.length === 0;
  const wantedModelIds = uniqueLibraryModelIds([
    ...(resumeFileModels ?? []),
    ...onDiskLoaded,
  ]);

  const savedRuntimeModel = source?.mode === "local" ? source.runtimeModel : "";
  const savedPlanModelId =
    isLocalSource && !explicitlyEmptyResume
      ? savedPlanModelIdFromFile
      : undefined;
  const wantsFallbackSavedRuntimeModel =
    isLocalSource &&
    !explicitlyEmptyResume &&
    wantedModelIds.length === 0 &&
    (isLocalRuntimeModel(savedRuntimeModel) || Boolean(savedPlanModelId));
  const wantsLocalModel =
    wantedModelIds.length > 0 || wantsFallbackSavedRuntimeModel;
  if (!wantsLocalModel) return undefined;

  const needsLegacySourceMigration =
    isLocalSource &&
    (!source ||
      source.runtime !== "pi" ||
      Boolean(source.gatewayUrl) ||
      source.runtimeModel.startsWith("localmodels-library/") ||
      source.runtimeModel.startsWith("localmodels/"));

  const held = await waitForLocalModelsLock(
    home,
    async (): Promise<InstallOutcome | undefined> => {
      const restored = await restoreLibraryModelsUnderLock(
        home,
        {
          isLocalSource,
          savedRuntimeModel,
          ...(savedPlanModelId ? { savedPlanModelId } : {}),
          wantedModelIds,
          wantsFallbackSavedRuntimeModel,
          resumeFileModels,
          applyIfAlreadyLoaded: needsLegacySourceMigration,
        },
        options,
        dependencies,
      );
      if (restored.restoredIds.length > 0) {
        options.onRestored?.(restored.restoredIds);
      }
      return restored.outcome;
    },
    options.signal,
    dependencies,
  );
  if (!held)
    return {
      code: 4,
      state: "action_required",
      message:
        "Another local model operation is still running. Try again once it ends.",
      details: {
        code:
          wantedModelIds.length > 0 || isLocalRuntimeModel(savedRuntimeModel)
            ? "LOCAL_MODELS_BUSY"
            : "LOCAL_MODELS_RECOVERY_REQUIRED",
      },
    };
  return held.value;
}
