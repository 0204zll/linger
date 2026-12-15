import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "@linger/service-kit";
import {
  sanitizeLiveKitProxyEnv,
  sha256Hex,
  type JsonLogger,
} from "@linger/service-kit/node";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";
import type { HttpHost } from "../http-host.js";
import {
  installModelPackages,
  modelPackageNames,
  modelPackagesInstalled,
  modelPackagesRoot,
} from "../model-packages.js";
import { hasBearerToken } from "../service-bearer-auth.js";
import { proxyVoiceBridge, VOICE_BRIDGE_PATH } from "./bridge-proxy.js";
import { readVoiceConfig, type VoiceConfig } from "./config.js";

export type VoiceWorker =
  | "asr"
  | "recorder"
  | "live"
  | "openai-live"
  | "bridge";
/** Workers that run on a provider key; the Bridge needs none. */
const PROVIDER_WORKERS = ["asr", "recorder", "live", "openai-live"] as const;
const VOICE_WORKERS = [...PROVIDER_WORKERS, "bridge"] as const;
// LiveKit drains for 2 s, then allows jobs 68 s to save their final media.
export const VOICE_DRAIN_MS = 72_000;
/** Catches a reconcile notification that TeamHub could not deliver. */
export const VOICE_RECONCILE_POLL_MS = 60_000;
/** Initial backoff for retrying a failed startup reconcile before the poll takes over. */
export const VOICE_STARTUP_RECONCILE_BASE_MS = 1_000;
const RECONCILE_PATH = "/v1/voice/workers:reconcile";
/** Bounds how long a reconcile request waits for the wanted workers. */
export const VOICE_READY_WAIT_MS = 20_000;
const VOICE_READY_POLL_MS = 250;

type ProviderKeys = components["schemas"]["VoiceRuntimeProviderKeys"];

export interface VoiceWorkerSpawn {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface VoiceWorkerActivation {
  readonly env: Readonly<Record<string, string>>;
  readonly digest: string;
}

/**
 * Computes which voice workers should run and the sanitized provider env each
 * receives. Soniox or local speech turns on both ASR and recorder workers;
 * Each cloud key starts only its own LiveKit dispatch target.
 */
export function workerKeys(
  keys: ProviderKeys,
): Map<VoiceWorker, VoiceWorkerActivation> {
  const soniox = keys.soniox_api_key?.trim() ?? "";
  const xai = keys.xai_api_key?.trim() ?? "";
  const openai = keys.openai_api_key?.trim() ?? "";
  const localAsrEnabled = keys.local_asr_enabled === true;
  const localAsrUrl = keys.local_asr_url?.trim() ?? "";
  const workers = new Map<VoiceWorker, VoiceWorkerActivation>();
  if (soniox || localAsrEnabled) {
    const asrEnv: Record<string, string> = {
      SONIOX_API_KEY: soniox,
      XAI_API_KEY: "",
      OPENAI_LIVE_API_KEY: "",
      VOICE_LOCAL_ASR_URL: localAsrUrl,
    };
    workers.set("asr", {
      env: asrEnv,
      digest: sha256Hex(JSON.stringify([soniox, localAsrUrl])),
    });
    const recorderEnv: Record<string, string> = {
      SONIOX_API_KEY: soniox,
      XAI_API_KEY: "",
      OPENAI_LIVE_API_KEY: "",
    };
    workers.set("recorder", {
      env: recorderEnv,
      digest: sha256Hex(JSON.stringify([soniox])),
    });
  }
  if (xai || soniox || localAsrEnabled) {
    workers.set("live", {
      env: {
        SONIOX_API_KEY: soniox,
        XAI_API_KEY: xai,
        OPENAI_LIVE_API_KEY: "",
        VOICE_LOCAL_ASR_URL: localAsrUrl,
      },
      digest: sha256Hex(JSON.stringify([xai, soniox, localAsrUrl])),
    });
  }
  if (openai) {
    workers.set("openai-live", {
      env: { SONIOX_API_KEY: "", XAI_API_KEY: "", OPENAI_LIVE_API_KEY: openai },
      digest: sha256Hex(openai),
    });
  }
  return workers;
}

type FetchResult =
  | { readonly ok: true; readonly keys: ProviderKeys }
  | { readonly ok: false; readonly reason: string; readonly status?: number };

async function fetchProviderKeys(
  config: VoiceConfig,
  fetchImpl: typeof fetch,
): Promise<FetchResult> {
  if (!config.teamHubCredential)
    return { ok: false, reason: "credential_missing" };
  let response: Response;
  try {
    response = await fetchImpl(
      new URL("/internal/v1/voice/provider-keys", config.teamHubBaseUrl),
      {
        headers: { authorization: `Bearer ${config.teamHubCredential}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
  } catch {
    return { ok: false, reason: "teamhub_unreachable" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "teamhub_status", status: response.status };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "invalid_response" };
  }
  if (!isRecord(body)) return { ok: false, reason: "invalid_response" };
  const {
    soniox_api_key: soniox,
    xai_api_key: xai,
    openai_api_key: openai,
    local_asr_enabled: localAsrEnabled,
    local_asr_url: localAsrUrl,
  } = body;
  if (
    (soniox !== undefined && typeof soniox !== "string") ||
    (xai !== undefined && typeof xai !== "string") ||
    (openai !== undefined && typeof openai !== "string") ||
    (localAsrEnabled !== undefined && typeof localAsrEnabled !== "boolean") ||
    (localAsrUrl !== undefined && typeof localAsrUrl !== "string")
  )
    return { ok: false, reason: "invalid_response" };
  return {
    ok: true,
    keys: {
      ...(soniox ? { soniox_api_key: soniox } : {}),
      ...(xai ? { xai_api_key: xai } : {}),
      ...(openai ? { openai_api_key: openai } : {}),
      ...(localAsrEnabled !== undefined
        ? { local_asr_enabled: localAsrEnabled }
        : {}),
      ...(localAsrUrl ? { local_asr_url: localAsrUrl } : {}),
    },
  };
}

/** Each worker process gets a port the system offers, so another program on a
 * fixed port never keeps a worker from starting. */
function freeWorkerPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

/** A LiveKit agents worker answers 2xx on its health port only once it is
 * registered with LiveKit, so this is when it can take a dispatched job. */
async function probeVoiceWorker(port: number): Promise<boolean> {
  try {
    return (
      await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(1_000),
      })
    ).ok;
  } catch {
    return false;
  }
}

/** Separate processes keep inference, recording and Agent work off each other's
 * event loops. Workers follow TeamHub's effective provider keys: a reconcile
 * starts, stops or replaces a worker, and only the failed worker restarts after
 * a crash. Both act on one entry per worker; a generation number makes every
 * pending start, restart or drain from a superseded process a no-op. */
export async function startVoiceService(options: {
  logger: JsonLogger;
  http: HttpHost;
  environment?: NodeJS.ProcessEnv;
  spawnWorker?: (worker: VoiceWorker, spec: VoiceWorkerSpawn) => ChildProcess;
  installModels?: () => Promise<void>;
  modelsInstalled?: () => boolean;
  fetch?: typeof fetch;
  probeWorker?: (port: number) => Promise<boolean>;
  allocatePort?: () => Promise<number>;
}) {
  const env = options.environment ?? process.env;
  const config = readVoiceConfig(env);
  const fetchImpl = options.fetch ?? fetch;
  const probeWorker = options.probeWorker ?? probeVoiceWorker;
  const allocatePort = options.allocatePort ?? freeWorkerPort;
  // The VAD model's native package, when the runtime ships it separately: the
  // workers wait for its first download and find it on NODE_PATH.
  const models = modelPackageNames("voice");
  const areModelsInstalled =
    options.modelsInstalled ?? (() => modelPackagesInstalled(models, env));
  const installModels =
    options.installModels ??
    (() => installModelPackages(models, env, { region: config.region }));
  // Worker starts share one download, so concurrent starts never fetch twice.
  let installing: Promise<void> | undefined;
  const install = () =>
    (installing ??= installModels().finally(() => {
      installing = undefined;
    }));
  const modelPath = models.length
    ? {
        NODE_PATH: [modelPackagesRoot(env), env.NODE_PATH]
          .filter(Boolean)
          .join(path.delimiter),
      }
    : {};
  let stopping = false;
  const stopped = new AbortController();
  const bridgeSockets = new Set<{ terminate(): void }>();
  const entries = new Map<
    VoiceWorker,
    {
      /** The activation env this worker should run with; absent means stopped. */
      activation?: VoiceWorkerActivation;
      digest?: string;
      generation: number;
      child?: ChildProcess;
      /** The generation that started `child`; an older one is draining. */
      childGeneration?: number;
      /** The health port of `child`. */
      port?: number;
      exited?: Promise<void>;
      retry?: NodeJS.Timeout;
      failures: number;
    }
  >(VOICE_WORKERS.map((worker) => [worker, { generation: 0, failures: 0 }]));
  const launch =
    options.spawnWorker ??
    ((_worker: VoiceWorker, spec: VoiceWorkerSpawn) =>
      spawn(process.execPath, spec.args, {
        env: spec.env,
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        detached: process.platform !== "win32",
        windowsHide: true,
      }));
  const killGroup = (child: ChildProcess) => {
    if (!child.pid) return;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        options.logger.log("error", "voice.worker_cleanup_failed", { error });
    }
  };
  const drain = async (
    child: ChildProcess,
    exited: Promise<void> | undefined,
  ) => {
    const timer = setTimeout(() => killGroup(child), VOICE_DRAIN_MS);
    if (process.platform === "win32" && child.connected) {
      try {
        child.send({ type: "linger.drain" });
      } catch {
        child.kill("SIGTERM");
      }
    } else {
      child.kill("SIGTERM");
    }
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  };
  const start = (worker: VoiceWorker) => {
    const entry = entries.get(worker)!;
    const activation = entry.activation;
    if (stopping || !activation) return;
    const generation = entry.generation;
    const current = () => !stopping && generation === entry.generation;
    const startedAt = Date.now();
    function restart(error: unknown) {
      if (!current()) return;
      options.logger.log("warn", "voice.worker_restarting", { worker, error });
      entry.failures = Date.now() - startedAt > 60_000 ? 0 : entry.failures + 1;
      entry.retry = setTimeout(
        () => {
          entry.retry = undefined;
          if (current()) start(worker);
        },
        Math.min(30_000, 1_000 * 2 ** Math.min(entry.failures - 1, 5)),
      );
    }
    if (worker !== "bridge" && !areModelsInstalled()) {
      install().then(() => {
        if (!current()) return;
        if (!areModelsInstalled()) {
          restart(new Error("Voice model packages are still not installed"));
          return;
        }
        start(worker);
      }, restart);
      return;
    }
    allocatePort().then((port) => {
      if (current()) spawnWorker(port, activation);
    }, restart);
    function spawnWorker(port: number, activation: VoiceWorkerActivation) {
      const workerEntry = fileURLToPath(
        import.meta.resolve("@linger/voice-runtime/worker"),
      );
      let child: ChildProcess;
      try {
        // Keys travel only in the child's environment. Provider variables are
        // set explicitly, so a key inherited by node-services never wins.
        const localRelayEnv =
          worker === "asr" || worker === "live"
            ? {
                ...(options.http.url
                  ? { NODE_SERVICES_INTERNAL_URL: options.http.url }
                  : {}),
                ...(config.managementCredential
                  ? {
                      NODE_SERVICES_INTERNAL_TOKEN: config.managementCredential,
                    }
                  : {}),
              }
            : {};
        child = launch(worker, {
          args: [
            ...(workerEntry.endsWith(".ts")
              ? ["--import", "tsx"]
              : ["--conditions=linger-production"]),
            workerEntry,
            "start",
            ...(worker === "asr" ? [] : [`--${worker}`]),
          ],
          env: sanitizeLiveKitProxyEnv(
            {
              ...env,
              ...modelPath,
              SONIOX_API_KEY: "",
              XAI_API_KEY: "",
              OPENAI_LIVE_API_KEY: "",
              ...localRelayEnv,
              ...activation.env,
              TEAMHUB_BASE_URL: config.teamHubBaseUrl,
              VOICE_WORKER_PORT: String(port),
            },
            config.livekitUrl,
          ),
        });
      } catch (error) {
        restart(error);
        return;
      }
      entry.child = child;
      entry.childGeneration = generation;
      entry.port = port;
      entry.exited = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          if (entry.child === child) entry.child = undefined;
          killGroup(child);
          resolve();
          restart(error);
        };
        child.once("error", finish);
        child.once("exit", (code, signal) => finish({ code, signal }));
      });
    }
  };
  const apply = (keys: ProviderKeys) => {
    const wanted = workerKeys(keys);
    for (const worker of PROVIDER_WORKERS) {
      const entry = entries.get(worker)!;
      const activation = wanted.get(worker);
      const digest = activation?.digest;
      // An unchanged activation leaves a running, restarting or installing worker alone.
      if (digest === entry.digest) continue;
      entry.generation += 1;
      const generation = entry.generation;
      clearTimeout(entry.retry);
      entry.retry = undefined;
      entry.activation = activation;
      entry.digest = digest;
      entry.failures = 0;
      options.logger.log("info", "voice.worker_reconciled", {
        worker,
        action: !activation ? "stop" : entry.child ? "replace" : "start",
      });
      const child = entry.child;
      if (!child) {
        start(worker);
        continue;
      }
      // The replacement starts after the old worker drains its jobs.
      void drain(child, entry.exited).then(() => {
        if (generation === entry.generation) start(worker);
      });
    }
  };
  let initialReconciled = false;
  let startupRetry: NodeJS.Timeout | undefined;
  let startupRetryDelayMs = VOICE_STARTUP_RECONCILE_BASE_MS;
  const clearStartupRetry = () => {
    if (!startupRetry) return;
    clearTimeout(startupRetry);
    startupRetry = undefined;
  };
  let running: Promise<boolean> | undefined;
  let again = false;
  /** Resolves whether the last key fetch succeeded and was applied. */
  const runReconcile = async () => {
    let applied: boolean;
    do {
      again = false;
      const result = await fetchProviderKeys(config, fetchImpl);
      if (stopping) return false;
      applied = result.ok;
      if (result.ok) {
        initialReconciled = true;
        clearStartupRetry();
        apply(result.keys);
      } else {
        options.logger.log("warn", "voice.reconcile_failed", {
          reason: result.reason,
          ...(result.status ? { status: result.status } : {}),
        });
      }
    } while (again && !stopping);
    if (
      !applied &&
      !initialReconciled &&
      !stopping &&
      !startupRetry &&
      startupRetryDelayMs < VOICE_RECONCILE_POLL_MS
    ) {
      const delay = startupRetryDelayMs;
      startupRetryDelayMs = delay * 2;
      startupRetry = setTimeout(() => {
        startupRetry = undefined;
        void reconcile();
      }, delay);
    }
    return applied;
  };
  /** One reconcile runs at a time; triggers during it coalesce into one more. */
  const reconcile = (): Promise<boolean> => {
    if (stopping) return Promise.resolve(false);
    if (running) {
      again = true;
      return running;
    }
    running = runReconcile().finally(() => {
      running = undefined;
    });
    return running;
  };
  // Download the models before any key exists, so the first worker start after
  // a key is saved fits TeamHub's media start timeout. A worker start retries.
  if (!areModelsInstalled())
    install().catch((error: unknown) => {
      options.logger.log("warn", "voice.model_install_failed", { error });
    });
  // TeamHub may still be starting; a failed first reconcile retries with
  // exponential backoff until the first success or the 60s poll takes over.
  void reconcile();
  const poll = setInterval(() => void reconcile(), VOICE_RECONCILE_POLL_MS);
  // The Bridge runs for as long as the role does, keyed by a token only this
  // process and the Bridge know; TeamHub's reconcile never touches it.
  const bridgeToken = randomBytes(32).toString("base64url");
  const bridge = entries.get("bridge")!;
  bridge.activation = {
    env: { VOICE_BRIDGE_TOKEN: bridgeToken },
    digest: "bridge",
  };
  start("bridge");
  const bridgeTarget = () =>
    bridge.child && bridge.childGeneration === bridge.generation
      ? { port: bridge.port!, token: bridgeToken }
      : undefined;
  const unmountBridge = options.http.mountUpgrade(
    VOICE_BRIDGE_PATH,
    proxyVoiceBridge({
      credential: config.managementCredential,
      target: bridgeTarget,
      logger: options.logger,
      sockets: bridgeSockets,
    }),
  );
  // Readiness and the reconcile answer track the provider workers that a
  // voice session dispatch needs.
  const wantedWorkers = () =>
    PROVIDER_WORKERS.filter((worker) => entries.get(worker)!.activation);
  const workersReady = async () =>
    (
      await Promise.all(
        wantedWorkers().map(async (worker) => {
          const entry = entries.get(worker)!;
          // A replaced worker may still answer until it exits, so only the
          // child of the current generation counts.
          return (
            Boolean(entry.child) &&
            entry.childGeneration === entry.generation &&
            (await probeWorker(entry.port!))
          );
        }),
      )
    ).every(Boolean);
  /** Reconciles, then waits until every wanted worker can take a job, so the
   * caller's next voice dispatch finds a registered worker. */
  const reconcileAndWait = async () => {
    if (!(await reconcile())) return false;
    const deadline = Date.now() + VOICE_READY_WAIT_MS;
    while (!stopping) {
      if (await workersReady()) return !stopping;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          stopped.signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(
          finish,
          Math.min(VOICE_READY_POLL_MS, remaining),
        );
        stopped.signal.addEventListener("abort", finish);
      });
    }
    return false;
  };
  // Readiness may fail while media reconnects; liveness continues to keep the
  // Agent and other media workers running. No provider credentials are returned.
  const unmount = options.http.mount({
    prefixes: ["/voice/health", RECONCILE_PATH],
    fetch: (request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/voice/health")
        return Response.json({ workers: wantedWorkers() });
      if (pathname !== RECONCILE_PATH)
        return new Response(null, { status: 404 });
      if (
        !config.managementCredential ||
        !hasBearerToken(
          request.headers.get("authorization") ?? undefined,
          config.managementCredential,
        )
      )
        return Response.json(
          {
            error: {
              code: "UNAUTHENTICATED",
              message: "Service bearer token is required",
              request_id: `request_${randomBytes(16).toString("hex")}`,
            },
          },
          { status: 401 },
        );
      if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      return reconcileAndWait().then((ready) => Response.json({ ready }));
    },
    readiness: async () => {
      // Optional voice inference model packages download asynchronously on
      // first use in offline desktop bundles. Keep /readyz ready while that
      // background download is pending or retrying so cold-restart waitHealthy
      // and warm-resume probes do not stall behind voice models;
      // reconcileAndWait() still checks workersReady() directly for voice
      // session dispatch.
      if (!areModelsInstalled()) return { ready: true };
      return (await workersReady())
        ? { ready: true }
        : { ready: false, reason: "voice_worker_reconnecting" };
    },
  });
  return {
    /** Runs one reconcile now, or joins the one in flight; resolves whether
     * the keys were read and applied. */
    reconcile,
    async stop() {
      stopping = true;
      stopped.abort();
      clearStartupRetry();
      clearInterval(poll);
      unmount();
      unmountBridge();
      for (const socket of bridgeSockets) socket.terminate();
      // Signal all workers together, so recorder flushing never waits for ASR.
      await Promise.all(
        [...entries.values()].map(async (entry) => {
          clearTimeout(entry.retry);
          const child = entry.child;
          if (child) await drain(child, entry.exited);
        }),
      );
    },
  };
}
