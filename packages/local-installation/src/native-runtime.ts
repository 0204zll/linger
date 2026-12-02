import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The services Native runs, built by a desktop release from the source package
// it ships (apps/desktop/scripts/build-native-runtime.mjs): Web's production
// files and static host, Node Services bundled with the node_modules it loads
// at runtime. The desktop unpacks them here; with them Native installs no
// packages and runs no development servers. Every target shares the layout.
export const NATIVE_RUNTIME_DIRECTORY = ".simplexai-runtime/offline";
export const NATIVE_RUNTIME_FILES = "files.json";
export const NATIVE_RUNTIME_SCHEMA = 1;
// Records that the runtime matched files.json once, keyed by that file's
// sha256: the desktop writes it after unpacking an archive it verified, and
// checkNativeRuntime after hashing every file. A runtime with a matching
// record is checked by size only; hashing its ~11k files took Windows
// (with Defender scanning each read) about six minutes on every install.
export const NATIVE_RUNTIME_VERIFIED = "verified.json";
// Files hashed or checked at once.
const CONCURRENCY = 16;

class NativeRuntimeVerificationError extends Error {}

function runtimeFileLabel(file: string): string {
  return `Native runtime file ${JSON.stringify(file)}`;
}

export interface NativeRuntimeFile {
  bytes: number;
  sha256: string;
}
export interface NativeRuntime {
  schema: number;
  target: string;
  sourceCommit?: string;
  sourceArchiveSha256?: string;
  /** V2 modular bundle identifiers (decoupled from the 45 MB source archive). */
  artifactId?: string;
  nativeDepsHash?: string;
  files: Record<string, NativeRuntimeFile>;
}

/** V2 runtime schema for decoupled web / node-services / node-native-deps bundles. */
export const BUNDLE_RUNTIME_SCHEMA = 2;

// Entries the services start from; a runtime without them is not one.
const ENTRIES = [
  "web/static-host.mjs",
  "web/dist/index.html",
  "node-services/dist/main.js",
  "node-services/dist/supervisor.js",
];

const safePath = (file: string) =>
  file.length > 0 &&
  !file.includes("\\") &&
  !file.includes("\0") &&
  !path.posix.isAbsolute(file) &&
  !/^[A-Za-z]:/.test(file) &&
  file.split("/").every((part) => part !== "" && part !== "." && part !== "..");

export function parseNativeRuntime(value: unknown): NativeRuntime {
  const manifest = value as NativeRuntime;
  const isV1 =
    manifest?.schema === NATIVE_RUNTIME_SCHEMA &&
    /^[0-9a-f]{40}$/.test(manifest.sourceCommit ?? "") &&
    /^[0-9a-f]{64}$/.test(manifest.sourceArchiveSha256 ?? "");
  const isV2 =
    manifest?.schema === BUNDLE_RUNTIME_SCHEMA &&
    typeof manifest.artifactId === "string" &&
    manifest.artifactId.length > 0;
  const valid =
    !!manifest &&
    typeof manifest === "object" &&
    (isV1 || isV2) &&
    typeof manifest.target === "string" &&
    !!manifest.files &&
    typeof manifest.files === "object" &&
    Object.entries(manifest.files).every(
      ([file, item]) =>
        safePath(file) &&
        file !== NATIVE_RUNTIME_FILES &&
        file !== NATIVE_RUNTIME_VERIFIED &&
        !!item &&
        /^[0-9a-f]{64}$/.test(item.sha256 ?? "") &&
        Number.isSafeInteger(item.bytes) &&
        item.bytes >= 0,
    ) &&
    (!isV1 || ENTRIES.every((entry) => entry in manifest.files));
  if (!valid) throw new Error("Invalid Native runtime manifest.");
  return {
    schema: manifest.schema,
    target: manifest.target,
    ...(manifest.sourceCommit ? { sourceCommit: manifest.sourceCommit } : {}),
    ...(manifest.sourceArchiveSha256
      ? { sourceArchiveSha256: manifest.sourceArchiveSha256 }
      : {}),
    ...(manifest.artifactId ? { artifactId: manifest.artifactId } : {}),
    ...(manifest.nativeDepsHash
      ? { nativeDepsHash: manifest.nativeDepsHash }
      : {}),
    files: Object.fromEntries(
      Object.entries(manifest.files).map(([file, { bytes, sha256 }]) => [
        file,
        { bytes, sha256 },
      ]),
    ),
  };
}

export const V2_ESM_RESOLVE_FILENAME = "v2-esm-resolve.mjs";

/**
 * Resolves the absolute path to the V2 Node 26 `module.registerHooks()` ESM
 * loader script. Prefers the script packaged inside `<nodeServicesDir>/dist/`,
 * falling back to the co-located script next to `@linger/local-installation` /
 * `installer.js`.
 */
export function resolveV2EsmResolveHookPath(nodeServicesDir?: string): string {
  if (nodeServicesDir) {
    const bundled = path.join(nodeServicesDir, "dist", V2_ESM_RESOLVE_FILENAME);
    if (existsSync(bundled)) return bundled;
  }
  return fileURLToPath(
    new URL(`./${V2_ESM_RESOLVE_FILENAME}`, import.meta.url),
  );
}

/**
 * Converts a local filesystem path (POSIX or Windows drive/UNC path) or an
 * existing `file:` / `data:` / `node:` URL into a valid Node ESM `--import`
 * specifier.
 *
 * On Windows, Node's ESM loader rejects raw drive-letter paths such as
 * `C:\...` with `ERR_UNSUPPORTED_ESM_URL_SCHEME`; `file:///` URLs are accepted
 * uniformly across Windows, macOS, and Linux and percent-encode spaces in user
 * profile directories for `NODE_OPTIONS`.
 */
export function toNodeImportSpecifier(hookPath: string): string {
  if (/^(?:file|data|node):/i.test(hookPath)) return hookPath;
  if (process.platform !== "win32" && /^[A-Za-z]:[\\/]/.test(hookPath)) {
    const normalized = path.win32.normalize(hookPath).replace(/\\/g, "/");
    const encoded = normalized
      .split("/")
      .map((segment, index) =>
        index === 0 ? segment : encodeURIComponent(segment),
      )
      .join("/");
    return `file:///${encoded}`;
  }
  return pathToFileURL(path.resolve(hookPath)).href;
}

function mergeNodeImportOption(
  existing: string | undefined,
  hookPath: string,
): string {
  const flag = `--import=${toNodeImportSpecifier(hookPath)}`;
  if (!existing?.trim()) return flag;
  if (existing.includes(flag)) return existing;
  return `${flag} ${existing.trim()}`;
}

/**
 * Builds the process environment that wires a decoupled V2 node-services JS
 * bundle directory (`store/backend/<id>/node-services`) to its shared native
 * dependency cache (`infra/node-deps/<hash>/node_modules`) and sibling
 * `@linger/voice-runtime` bundle.
 *
 * Uses `NODE_PATH` for CommonJS `require()` / `createRequire()` AND
 * `LINGER_NODE_DEPS_DIR` + `NODE_OPTIONS=--import=<fileURL>` so Node 26 ESM
 * `import` statements work in both the supervisor and every spawned worker
 * process without symlinks or Windows NTFS junctions.
 */
export function resolveBundleRuntimeEnv(options: {
  readonly nodeDepsDir: string;
  readonly fallbackNodeDepsDir?: string;
  readonly voiceRuntimeDir?: string;
  readonly esmResolveHookPath?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  const resolvedDepsDir = path.resolve(options.nodeDepsDir);
  const depsNodeModules = path.join(resolvedDepsDir, "node_modules");
  const resolvedFallbackDir = options.fallbackNodeDepsDir
    ? path.resolve(options.fallbackNodeDepsDir)
    : undefined;
  const fallbackNodeModules =
    resolvedFallbackDir && resolvedFallbackDir !== resolvedDepsDir
      ? path.join(resolvedFallbackDir, "node_modules")
      : undefined;
  const existingNodePath = options.baseEnv?.NODE_PATH;
  const nodePathEntries = [
    depsNodeModules,
    ...(fallbackNodeModules ? [fallbackNodeModules] : []),
    ...(existingNodePath ? [existingNodePath] : []),
  ];
  const nodePath = nodePathEntries.join(path.delimiter);
  const env: Record<string, string> = {
    NODE_PATH: nodePath,
    LINGER_NODE_DEPS_DIR: resolvedDepsDir,
  };
  if (resolvedFallbackDir && resolvedFallbackDir !== resolvedDepsDir) {
    env.LINGER_FALLBACK_NODE_DEPS_DIR = resolvedFallbackDir;
  }
  if (options.voiceRuntimeDir) {
    env.LINGER_VOICE_RUNTIME_DIR = path.resolve(options.voiceRuntimeDir);
  }
  if (options.esmResolveHookPath) {
    env.NODE_OPTIONS = mergeNodeImportOption(
      options.baseEnv?.NODE_OPTIONS,
      options.esmResolveHookPath,
    );
  }
  return env;
}

async function readManifest(
  directory: string,
): Promise<{ manifest: NativeRuntime; sha256: string } | undefined> {
  let bytes;
  try {
    bytes = await readFile(path.join(directory, NATIVE_RUNTIME_FILES));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  return {
    manifest: parseNativeRuntime(JSON.parse(bytes.toString("utf8"))),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

// The manifest of the runtime in `directory`, or undefined when it has none.
export async function readNativeRuntime(
  directory: string,
): Promise<NativeRuntime | undefined> {
  return (await readManifest(directory))?.manifest;
}

// Records that the runtime in `directory` matches its current files.json.
export async function markNativeRuntimeVerified(
  directory: string,
): Promise<void> {
  const sha256 = createHash("sha256")
    .update(await readFile(path.join(directory, NATIVE_RUNTIME_FILES)))
    .digest("hex");
  const file = path.join(directory, NATIVE_RUNTIME_VERIFIED);
  const staged = `${file}.${process.pid}.tmp`;
  await writeFile(staged, JSON.stringify({ files: sha256 }));
  await rename(staged, file);
}

// Whether the runtime in `directory` was completely unpacked or checked for
// its current files.json. The record is written last, so a runtime whose
// unpacking stopped partway has none.
export async function nativeRuntimeVerified(
  directory: string,
): Promise<boolean> {
  const recorded = await verifiedFor(directory);
  const manifest = await readManifest(directory).catch(() => undefined);
  return recorded !== undefined && recorded === manifest?.sha256;
}

async function verifiedFor(directory: string): Promise<string | undefined> {
  try {
    const record = JSON.parse(
      await readFile(path.join(directory, NATIVE_RUNTIME_VERIFIED), "utf8"),
    ) as { files?: unknown };
    return typeof record.files === "string" ? record.files : undefined;
  } catch {
    return undefined;
  }
}

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Throws unless every file the manifest lists has its size and, unless
// sizesOnly, its sha256.
export async function verifyNativeRuntime(
  directory: string,
  manifest: NativeRuntime,
  signal?: AbortSignal,
  sizesOnly = false,
): Promise<void> {
  const entries = Object.entries(manifest.files);
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      signal?.throwIfAborted();
      const [file, item] = entries[next++]!;
      const location = path.join(directory, ...file.split("/"));
      const info = await stat(location).catch(() => undefined);
      if (!info?.isFile())
        throw new NativeRuntimeVerificationError(
          `${runtimeFileLabel(file)} is missing, unreadable or not a regular file.`,
        );
      if (info.size !== item.bytes)
        throw new NativeRuntimeVerificationError(
          `${runtimeFileLabel(file)} has ${info.size} bytes, expected ${item.bytes}.`,
        );
      if (!sizesOnly) {
        const actual = await digest(location).catch(() => undefined);
        if (actual === undefined)
          throw new NativeRuntimeVerificationError(
            `${runtimeFileLabel(file)} could not be read.`,
          );
        if (actual !== item.sha256)
          throw new NativeRuntimeVerificationError(
            `${runtimeFileLabel(file)} has SHA-256 ${actual}, expected ${item.sha256}.`,
          );
      }
    }
  };
  // Stop assigning files after a mismatch, then drain the active reads before
  // the caller can remove or replace this runtime directory.
  let failure: { reason: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, entries.length) }, () =>
      worker().catch((error: unknown) => {
        next = entries.length;
        failure ??= { reason: error };
      }),
    ),
  );
  if (failure) throw failure.reason;
}

// Whether the checkout has a runtime for this computer, built from its own
// source package, that verifies. One that does not is removed, so Native
// installs the checkout's packages and runs its development servers instead.
// A runtime recorded as verified for this files.json is checked by size.
export async function checkNativeRuntime(
  repo: string,
  expected: {
    target?: string;
    signal?: AbortSignal;
    // How the runtime was checked, for the install log.
    checked?: (how: "sizes" | "hashes", files: number) => void;
    // A safe diagnostic for a runtime that failed verification and was removed.
    rejected?: (reason: string) => void;
  } = {},
): Promise<"absent" | "verified" | "removed"> {
  const directory = path.join(repo, NATIVE_RUNTIME_DIRECTORY);
  const target = expected.target ?? `${process.platform}-${process.arch}`;
  try {
    const current = await readManifest(directory);
    if (!current) return "absent";
    const { manifest, sha256 } = current;
    if (manifest.target !== target)
      throw new NativeRuntimeVerificationError(
        "The Native runtime was built for another platform.",
      );
    const recorded = (await verifiedFor(directory)) === sha256;
    await verifyNativeRuntime(directory, manifest, expected.signal, recorded);
    if (!recorded)
      await markNativeRuntimeVerified(directory).catch(() => undefined);
    expected.checked?.(
      recorded ? "sizes" : "hashes",
      Object.keys(manifest.files).length,
    );
    return "verified";
  } catch (error) {
    expected.signal?.throwIfAborted();
    await rm(directory, { recursive: true, force: true });
    expected.rejected?.(
      error instanceof NativeRuntimeVerificationError
        ? error.message
        : "The Native runtime manifest or its files could not be read or validated.",
    );
    return "removed";
  }
}
