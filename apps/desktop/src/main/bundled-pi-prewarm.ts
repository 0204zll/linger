import { spawn, type SpawnOptions } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

import { windowsTreeTermination } from "@linger/local-installation/process";

export interface BundledPiPrewarmHost {
  prewarm(reason: string): void;
}

export interface BundledPiPrewarmLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface BundledPiChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: "error", listener: (error: Error) => void): this;
}

export type BundledPiSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => BundledPiChild;

export interface BundledPiPrewarmerOptions {
  readonly computerToolsDir: string | (() => string);
  readonly log?: BundledPiPrewarmLogger;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly timeoutMs?: number;
  readonly stopWaitMs?: number;
  readonly isRegularFile?: (filePath: string) => boolean;
  readonly spawn?: BundledPiSpawn;
}

interface InFlightRun {
  readonly done: Promise<void>;
  abort(): void;
  forceFinishOnStopTimeout(): void;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_STOP_WAIT_MS = 2_500;
const POSIX_SIGKILL_DELAY_MS = 2_000;

// Electron and host-shell Node flags must never leak into the bundled Pi CLI
// or its bundled node executable.
const STRIPPED_ENV_KEYS = new Set([
  "electron_run_as_node",
  "node_path",
  "node_options",
]);

function defaultIsRegularFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sanitizeChildEnv(
  source: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_KEYS.has(key.toLowerCase())) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function windowsSystemRoot(env: Readonly<NodeJS.ProcessEnv>): string {
  let windir: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const lower = key.toLowerCase();
    if (lower === "systemroot") return trimmed;
    if (lower === "windir" && windir === undefined) windir = trimmed;
  }
  return windir ?? "C:\\Windows";
}

/**
 * Runs the bundled Pi CLI (`pi.exe --version` on Windows, `pi --version` on
 * POSIX) at most once per app session when the user expresses intent to use
 * Local Model, BYOK, or Pi. Warms OS/AV scanning and V8 bytecode compile cache
 * in the background without ever touching Codex/Claude/Subscription paths.
 */
export class BundledPiPrewarmer implements BundledPiPrewarmHost {
  readonly #computerToolsDir: string | (() => string);
  readonly #log: BundledPiPrewarmLogger | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<NodeJS.ProcessEnv>;
  readonly #timeoutMs: number;
  readonly #stopWaitMs: number;
  readonly #isRegularFile: (filePath: string) => boolean;
  readonly #spawn: BundledPiSpawn;
  #stopped = false;
  #settled = false;
  #inFlight: InFlightRun | undefined;
  #stopPromise: Promise<void> | undefined;

  constructor(options: BundledPiPrewarmerOptions) {
    this.#computerToolsDir = options.computerToolsDir;
    this.#log = options.log;
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#stopWaitMs = options.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    this.#isRegularFile = options.isRegularFile ?? defaultIsRegularFile;
    this.#spawn = options.spawn ?? spawn;
  }

  prewarm(reason: string): void {
    if (this.#stopped || this.#settled || this.#inFlight) return;

    let toolsDir: string;
    try {
      toolsDir =
        typeof this.#computerToolsDir === "function"
          ? this.#computerToolsDir()
          : this.#computerToolsDir;
    } catch {
      this.#settled = true;
      return;
    }
    if (!toolsDir) {
      this.#settled = true;
      return;
    }

    const platformPath = this.#platform === "win32" ? path.win32 : path.posix;
    const binaryName = this.#platform === "win32" ? "pi.exe" : "pi";
    const executable = platformPath.join(toolsDir, "bin", binaryName);

    let exists: boolean;
    try {
      exists = this.#isRegularFile(executable);
    } catch {
      exists = false;
    }
    if (!exists) {
      // Dev checkouts without bundled computer tools settle once rather than
      // re-probing the filesystem on every tab switch.
      this.#settled = true;
      return;
    }

    const startedAt = Date.now();
    let child: BundledPiChild;
    try {
      child = this.#spawn(executable, ["--version"], {
        env: sanitizeChildEnv(this.#env),
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      this.#settled = true;
      this.#warn("pi_prewarm.failed", {
        reason,
        elapsed_ms: elapsedSince(startedAt),
        timed_out: false,
        error: errorMessage(error),
      });
      return;
    }

    this.#info("pi_prewarm.started", {
      reason,
      platform: this.#platform,
    });

    let finished = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let childError: unknown;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
    };

    const terminate = (): void => {
      if (finished || terminating) return;
      terminating = true;
      if (this.#platform === "win32") {
        let directKillSent = false;
        const fallbackKill = (): void => {
          if (finished || directKillSent) return;
          directKillSent = true;
          try {
            child.kill();
          } catch {
            // Already exited.
          }
        };
        if (child.pid !== undefined) {
          try {
            const termination = windowsTreeTermination(
              { pid: child.pid, exitCode: null, signalCode: null },
              windowsSystemRoot(this.#env),
            );
            if (termination) {
              const killer = this.#spawn(
                termination.command,
                termination.args,
                {
                  stdio: "ignore",
                  windowsHide: true,
                  shell: false,
                },
              );
              killer.once("error", fallbackKill);
              killer.once("close", (code) => {
                if (!finished && code !== 0) {
                  fallbackKill();
                }
              });
              return;
            }
          } catch {
            // Fall back to direct termination if taskkill cannot be spawned.
          }
        }
        fallbackKill();
        return;
      }

      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      escalationTimer = setTimeout(() => {
        escalationTimer = undefined;
        if (finished) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, POSIX_SIGKILL_DELAY_MS);
      escalationTimer.unref?.();
    };

    const run: InFlightRun = {
      done,
      abort: () => {
        if (finished) return;
        aborted = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        terminate();
      },
      forceFinishOnStopTimeout: () => {
        if (finished) return;
        try {
          if (this.#platform === "win32") {
            // Direct kill triggers linger-pi-launcher's Job Object teardown if
            // taskkill is still pending or failed to terminate the tree.
            child.kill();
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Already exited.
        }
        finish({});
      },
    };

    const finish = (outcome: {
      readonly code?: number | null;
      readonly signal?: NodeJS.Signals | null;
      readonly error?: unknown;
    }): void => {
      if (finished) return;
      finished = true;
      clearTimers();
      this.#settled = true;
      if (this.#inFlight === run) {
        this.#inFlight = undefined;
      }
      const effectiveError = outcome.error ?? childError;
      const elapsedMs = elapsedSince(startedAt);
      if (aborted) {
        this.#info("pi_prewarm.aborted", {
          reason,
          elapsed_ms: elapsedMs,
        });
      } else if (
        !timedOut &&
        effectiveError === undefined &&
        outcome.code === 0 &&
        (outcome.signal === null || outcome.signal === undefined)
      ) {
        this.#info("pi_prewarm.completed", {
          reason,
          elapsed_ms: elapsedMs,
        });
      } else {
        this.#warn("pi_prewarm.failed", {
          reason,
          elapsed_ms: elapsedMs,
          timed_out: timedOut,
          ...(outcome.code !== null && outcome.code !== undefined
            ? { code: outcome.code }
            : {}),
          ...(outcome.signal !== null && outcome.signal !== undefined
            ? { signal: outcome.signal }
            : {}),
          ...(effectiveError !== undefined
            ? { error: errorMessage(effectiveError) }
            : {}),
        });
      }
      resolveDone();
    };

    this.#inFlight = run;

    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      if (finished || aborted) return;
      timedOut = true;
      terminate();
    }, this.#timeoutMs);
    timeoutTimer.unref?.();

    child.once("error", (error) => {
      if (finished) return;
      if (child.pid === undefined) {
        finish({ error });
        return;
      }
      // Keep the run in-flight until "close" (or stop timeout) so POSIX
      // SIGKILL escalation and stop() teardown remain intact for a live PID.
      childError ??= error;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      terminate();
    });
    child.once("close", (code, signal) => {
      finish({ code, signal });
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#stopPromise) {
      await this.#stopPromise;
      return;
    }
    const inFlight = this.#inFlight;
    if (!inFlight) return;

    const stopTask = (async () => {
      inFlight.abort();
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const waitLimit = new Promise<"timeout">((resolve) => {
        waitTimer = setTimeout(() => resolve("timeout"), this.#stopWaitMs);
        waitTimer.unref?.();
      });
      try {
        const outcome = await Promise.race([
          inFlight.done.then(() => "exited" as const),
          waitLimit,
        ]);
        if (outcome === "timeout") {
          inFlight.forceFinishOnStopTimeout();
        }
      } finally {
        if (waitTimer !== undefined) {
          clearTimeout(waitTimer);
        }
      }
    })();

    this.#stopPromise = stopTask;
    try {
      await stopTask;
    } finally {
      if (this.#stopPromise === stopTask) {
        this.#stopPromise = undefined;
      }
    }
  }

  #info(event: string, fields: Record<string, unknown>): void {
    try {
      this.#log?.info(event, fields);
    } catch {
      // Prewarm logging must never throw.
    }
  }

  #warn(event: string, fields: Record<string, unknown>): void {
    try {
      this.#log?.warn(event, fields);
    } catch {
      // Prewarm logging must never throw.
    }
  }
}
