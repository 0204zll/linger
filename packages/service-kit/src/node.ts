import { createHash, hkdfSync } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export { renameRetrying, type RenameRetryOptions } from "./rename-retrying.js";
export {
  createJsonLogger,
  type JsonLogLevel,
  type JsonLogger,
  type JsonLoggerOptions,
} from "./json-logger.js";
export {
  applyLiveKitProxyEnv,
  isLoopbackLiveKitUrl,
  sanitizeLiveKitProxyEnv,
} from "./livekit-proxy.js";

/** Lowercase hex SHA-256; strings hash as UTF-8. */
export const sha256Hex = (input: string | Uint8Array): string =>
  createHash("sha256").update(input).digest("hex");

/**
 * Returns true when `argvEntry` (typically `process.argv[1]`) refers to the
 * same canonical file on disk as `moduleUrl` (`import.meta.url`), resolving
 * symlinks so symlinked V2 bundles and temp paths match reliably.
 */
export function isDirectEntrypoint(
  argvEntry: string | undefined,
  moduleUrl: string,
): boolean {
  if (!argvEntry) return false;
  const canonical = (target: string): string => {
    const resolved = path.resolve(target);
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  return canonical(argvEntry) === canonical(fileURLToPath(moduleUrl));
}

/**
 * One service link's credential, derived from LINGER_SECRET_SEED exactly as
 * TeamHub derives it. Without a seed the link stays off. Callers
 * pass the environment so this package never reads process state itself.
 */
export function serviceCredential(
  label: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const seed = environment.LINGER_SECRET_SEED?.trim();
  if (!seed) return undefined;
  if (Buffer.byteLength(seed) < 32) {
    throw new TypeError("LINGER_SECRET_SEED must be at least 32 characters");
  }
  return Buffer.from(
    hkdfSync("sha256", seed, "simplexai/service-credential/v1", label, 32),
  ).toString("base64url");
}
