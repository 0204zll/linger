import type { InstallerEvent } from "./events.js";
import { resolveDaemonExecutable } from "./daemon-executable.js";
import {
  ensureLocalmodelsTool,
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
  type LocalmodelsToolLocation,
} from "./localmodels-tool.js";
import { runProcess } from "./process.js";

export const SETUP_INSPECT_SCHEMA = "linger.localmodels-setup-inspect/v1";
export const SETUP_CHECK_SCHEMA = "linger.localmodels-setup-check/v1";
export const PREPARE_EVENT_SCHEMA = "linger.localmodels-prepare/v1";

const UNSUPPORTED_LOCALMODELS_SUBCOMMAND =
  /requires --config|unknown command|flag provided but not defined|Unsupported localmodels subcommand/i;

export interface DaemonSetupRun {
  (
    executable: string,
    args: string[],
    options: {
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
      timeoutMs?: number;
      idleTimeoutMs?: number;
      onOutput?: (chunk: string) => void;
      capture?: boolean;
    },
  ): Promise<{ stdout: string; stderr: string; code: number }>;
}

export interface DaemonSetupOptions {
  readonly home: string;
  readonly baseDir?: string;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly daemonExecutable?: string;
  readonly daemonStateDirectory?: string;
  readonly shareGpu?: boolean;
  readonly tool?: LocalmodelsToolLocation;
  readonly run?: DaemonSetupRun;
  readonly onEvent?: (event: InstallerEvent) => void;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly onOutput?: (chunk: string) => void;
  readonly capture?: boolean;
}

export interface DaemonSetupInspectPayload {
  readonly ok: boolean;
  readonly forks?: number;
  readonly report?: Record<string, unknown>;
  readonly library?: Record<string, unknown>;
  readonly hardware?: Record<string, unknown>;
  readonly error?: { code?: string; message?: string };
}

export async function runDaemonSetup(
  args: string[],
  options: DaemonSetupOptions,
): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
  options.signal?.throwIfAborted();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const daemon = options.run
    ? (options.daemonExecutable ??
      env.LINGER_COMPUTER_DAEMON ??
      "linger-computer-daemon")
    : resolveDaemonExecutable(env, options.daemonExecutable, platform);
  if (!daemon) return undefined;
  let tool = options.tool;
  if (!options.run && !tool) {
    tool = await ensureLocalmodelsTool(options.home, {
      signal: options.signal,
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
  }
  if (!options.run && !tool) return undefined;
  const stateDir = localmodelsStateDirectory(options.home);
  const baseDir = options.baseDir ?? localmodelsBaseDirectory(options.home);
  const tail = ["--state-dir", stateDir, "--base-dir", baseDir];
  if (tool) {
    tail.push("--python", tool.python, "--module-dir", tool.moduleDir);
  }
  if (options.daemonStateDirectory) {
    tail.push("--daemon-state-dir", options.daemonStateDirectory);
  }
  if (options.shareGpu === false) tail.push("--no-share-gpu");
  const command = setupCommand(args, tail);
  const run = options.run ?? runProcess;
  const result = await run(daemon, command, {
    env,
    signal: options.signal,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
    ...(options.capture === undefined ? {} : { capture: options.capture }),
  });
  const combined = `${result.stdout}\n${result.stderr}`;
  if (
    result.code !== 0 &&
    UNSUPPORTED_LOCALMODELS_SUBCOMMAND.test(combined) &&
    !result.stdout.includes(SETUP_INSPECT_SCHEMA) &&
    !result.stdout.includes(SETUP_CHECK_SCHEMA) &&
    !result.stdout.includes(PREPARE_EVENT_SCHEMA)
  ) {
    return undefined;
  }
  return result;
}

// Every flag, including path flags, precedes the model id. Go's flag parser
// stops at the first positional argument.
function setupCommand(args: string[], tail: string[]): string[] {
  const command = args[0] ?? "localmodels";
  const flags: string[] = [];
  const positionals: string[] = [];
  for (const arg of args.slice(1)) {
    if (arg.startsWith("-")) flags.push(arg);
    else positionals.push(arg);
  }
  return ["localmodels", command, ...flags, ...tail, ...positionals];
}

export function parseSetupInspect(
  stdout: string,
): DaemonSetupInspectPayload | undefined {
  const value = lastJson(stdout);
  if (!value || value.schema !== SETUP_INSPECT_SCHEMA) return undefined;
  return {
    ok: value.ok === true,
    ...(typeof value.forks === "number" ? { forks: value.forks } : {}),
    ...(record(value.report) ? { report: record(value.report) } : {}),
    ...(record(value.library) ? { library: record(value.library) } : {}),
    ...(record(value.hardware) ? { hardware: record(value.hardware) } : {}),
    ...(record(value.error)
      ? {
          error: {
            ...(typeof record(value.error)?.code === "string"
              ? { code: record(value.error)?.code as string }
              : {}),
            ...(typeof record(value.error)?.message === "string"
              ? { message: record(value.error)?.message as string }
              : {}),
          },
        }
      : {}),
  };
}

function lastJson(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return record(value);
  } catch {
    const start = trimmed.lastIndexOf("\n{");
    if (start < 0) return undefined;
    try {
      return record(JSON.parse(trimmed.slice(start + 1)));
    } catch {
      return undefined;
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
