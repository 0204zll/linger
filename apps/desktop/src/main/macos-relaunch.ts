import { spawn as spawnProcess } from "node:child_process";

// LaunchServices registration utility and launcher on macOS.
export const DEFAULT_LSREGISTER_PATH =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
export const DEFAULT_OPEN_PATH = "/usr/bin/open";

const DEFAULT_MAX_WAIT_STEPS = 300;
const SHELL_PATH = "/bin/sh";

// Development and test isolation overrides that must survive a LaunchServices
// relaunch when explicitly set on the outgoing process.
const RELAUNCH_ENV_KEYS = [
  "LINGER_HOME",
  "LINGER_DESKTOP_USER_DATA",
  "LINGER_BRIDGE_STATE_DIR",
  "LINGER_SERVER_URL",
  "LINGER_CHECKOUT",
  "LINGER_LOCAL_SPEECH",
  "LINGER_COMPUTER_DAEMON",
  "LINGER_LOCALMODELS_DEV_PYTHON",
  "LINGER_LOCALMODELS_DEV_MODULE_DIR",
  "LOCALMODELS_DEBUG",
] as const;

// Positional parameters keep paths and environment overrides out of shell
// interpolation. Waiting for the outgoing PID lets Electron release its
// single-instance lock and lets LaunchServices assign a fresh TCC identity to
// the newly launched bundle via `open -n`.
const RELAUNCH_SCRIPT = [
  'pid="$1"',
  'bundle="$2"',
  'lsregister="$3"',
  'open_bin="$4"',
  'max_wait="$5"',
  "shift 5",
  "i=0",
  'while [ "$i" -lt "$max_wait" ] && kill -0 "$pid" 2>/dev/null; do',
  "  sleep 0.1",
  "  i=$((i + 1))",
  "done",
  'if kill -0 "$pid" 2>/dev/null; then',
  "  exit 1",
  "fi",
  'if [ -n "$lsregister" ] && [ -x "$lsregister" ]; then',
  '  "$lsregister" -f "$bundle" >/dev/null 2>&1 || true',
  "fi",
  'exec "$open_bin" -n "$@" "$bundle"',
].join("\n");

export interface MacRelaunchProcess {
  once(event: "spawn", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  unref(): void;
}

export type MacRelaunchSpawn = (
  file: string,
  args: readonly string[],
  options: {
    readonly detached: true;
    readonly stdio: "ignore";
    readonly cwd: string;
  },
) => MacRelaunchProcess;

export interface MacRelaunchOptions {
  readonly appBundle: string;
  readonly parentPid?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly lsregisterPath?: string;
  readonly openPath?: string;
  readonly maxWaitSteps?: number;
  readonly spawn?: MacRelaunchSpawn;
}

export function macRelaunchEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const key of RELAUNCH_ENV_KEYS) {
    const value = env[key];
    if (value) forwarded[key] = value;
  }
  return forwarded;
}

// Spawns a detached macOS helper that waits for the current process to exit,
// refreshes LaunchServices metadata for the bundle, and cold-launches it via
// `open -n` so macOS assigns a fresh TCC audit context instead of inheriting
// one from a moved or exiting bundle.
export async function scheduleMacAppRelaunch(
  options: MacRelaunchOptions,
): Promise<void> {
  const bundle = options.appBundle.trim();
  if (!bundle || !bundle.endsWith(".app"))
    throw new Error(`Invalid macOS app bundle path: ${options.appBundle}`);
  const parentPid = options.parentPid ?? process.pid;
  if (!Number.isInteger(parentPid) || parentPid <= 0)
    throw new Error(`Invalid parent PID: ${parentPid}`);
  const maxWaitSteps = options.maxWaitSteps ?? DEFAULT_MAX_WAIT_STEPS;
  if (!Number.isInteger(maxWaitSteps) || maxWaitSteps < 0)
    throw new Error(`Invalid max wait steps: ${maxWaitSteps}`);

  const envArgs: string[] = [];
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (!key || !value) continue;
      envArgs.push("--env", `${key}=${value}`);
    }
  }

  const args = [
    "-c",
    RELAUNCH_SCRIPT,
    "linger-relaunch",
    String(parentPid),
    bundle,
    options.lsregisterPath ?? DEFAULT_LSREGISTER_PATH,
    options.openPath ?? DEFAULT_OPEN_PATH,
    String(maxWaitSteps),
    ...envArgs,
  ];
  const spawnFn = options.spawn ?? (spawnProcess as MacRelaunchSpawn);
  const child = spawnFn(SHELL_PATH, args, {
    detached: true,
    stdio: "ignore",
    cwd: "/",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}
