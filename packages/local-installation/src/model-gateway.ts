/**
 * Retires legacy application model gateway descriptors and foundations
 * controller processes left by earlier releases. Current releases connect Pi
 * directly to local model servers and BYOK endpoints without a separate model
 * gateway process or descriptor.
 */
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { readPrivate, type Instance } from "./instance.js";
import type { SetupChoice, SetupSelection } from "./setup-plan.js";
import type { InstallerEvent } from "./events.js";

const MAX_LEGACY_CONTROL_BYTES = 64 * 1024;

// Reads a non-secret legacy descriptor (e.g. control.json written with default
// 0644 permissions) while refusing symlinks, oversized files, and foreign
// owners on POSIX.
async function readOwnedRegularFile(file: string): Promise<string | undefined> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) return undefined;
  if (info.size > MAX_LEGACY_CONTROL_BYTES) return undefined;
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    info.uid !== process.getuid()
  ) {
    return undefined;
  }
  return await readFile(file, "utf8");
}

const root = (instance: Instance) => path.join(instance.root, "model-gateway");
const gatewayStateFile = (instance: Instance) =>
  path.join(root(instance), "gateway.json");
const descriptorFile = (instance: Instance) =>
  path.join(instance.root, "model-gateway.json");

/**
 * Retires any legacy model gateway descriptor left by an earlier release.
 */
export async function prepareModelGateway(
  instance: Instance,
  _choice: SetupChoice | SetupSelection,
  options: {
    home: string;
    signal: AbortSignal;
    onEvent?: (event: InstallerEvent) => void;
  },
): Promise<void> {
  options.signal.throwIfAborted();
  const owned = await readPrivate(gatewayStateFile(instance));
  if (owned) {
    options.onEvent?.({
      kind: "log",
      stage: "runtime",
      message:
        "Removing the legacy application model gateway state from an earlier installation; this release no longer uses a model gateway.",
    });
    await stopModelGateway(instance, options.signal);
  }
  await rm(descriptorFile(instance), { force: true });
}

export async function stopModelGateway(
  instance: Instance,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  await rm(gatewayStateFile(instance), { force: true });
  await rm(descriptorFile(instance), { force: true });
}

/**
 * Best-effort retirement of a pre-direct-Pi foundations controller running
 * under `<home>/runtime/model-services` via its authenticated loopback stop
 * endpoint, freeing any GPU memory held by legacy foundation models across
 * macOS, Linux, and Windows even after `localmodels foundations` is removed.
 */
export async function retireLegacyFoundationsController(
  home: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const rootDir = path.join(path.resolve(home), "runtime", "model-services");
  const controlJson = path.join(rootDir, "control.json");
  const controlKey = path.join(rootDir, "control.key");
  const [configRaw, keyRaw] = await Promise.all([
    readOwnedRegularFile(controlJson).catch(() => undefined),
    readPrivate(controlKey).catch(() => undefined),
  ]);
  if (!configRaw || !keyRaw) return;
  signal?.throwIfAborted();
  let port: unknown;
  let key: unknown;
  try {
    const config = JSON.parse(configRaw) as {
      schema?: unknown;
      port?: unknown;
    };
    if (config?.schema !== "localmodels.service-controller/v1") return;
    port = config.port;
    key = JSON.parse(keyRaw);
  } catch {
    return;
  }
  if (
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof key !== "string" ||
    !key
  ) {
    return;
  }
  let shouldRemoveStale = false;
  try {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000);
    const response = await fetcher(
      `http://127.0.0.1:${port}/v1/controller/stop`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: "{}",
        redirect: "error",
        signal: requestSignal,
      },
    );
    if (response.ok) {
      shouldRemoveStale = true;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (isConnectionRefusedError(error)) {
      shouldRemoveStale = true;
    }
  }
  if (shouldRemoveStale) {
    await Promise.all([
      rm(controlJson, { force: true }),
      rm(controlKey, { force: true }),
    ]);
  }
}

function isConnectionRefusedError(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === "object";
    depth += 1
  ) {
    const record = current as { code?: unknown; cause?: unknown };
    if (record.code === "ECONNREFUSED") return true;
    current = record.cause;
  }
  return false;
}
