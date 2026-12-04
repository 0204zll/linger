import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  WINDOWS_PRIVATE_CHECK_BODY,
  WINDOWS_PRIVATE_PATH_UNSAFE,
  WINDOWS_PRIVATE_PREAMBLE,
  WINDOWS_PRIVATE_REASONS,
  WINDOWS_PRIVATE_SCRIPT,
  WINDOWS_PRIVATE_WORKER_SCRIPT,
  parseWindowsPrivateFailure,
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
  windowsPrivateRefusal,
  type ParsedWindowsPrivateFailure,
  type WindowsPrivateReason,
  type WindowsPrivateRefusal,
} from "@linger/service-kit/windows-private";
import { runProcess } from "./process.js";
import {
  callWindowsValidatePrivatePath,
  closeWindowsPlatformWorker,
} from "./windows-platform-worker.js";

export {
  WINDOWS_PRIVATE_CHECK_BODY,
  WINDOWS_PRIVATE_PATH_UNSAFE,
  WINDOWS_PRIVATE_PREAMBLE,
  WINDOWS_PRIVATE_REASONS,
  WINDOWS_PRIVATE_SCRIPT,
  WINDOWS_PRIVATE_WORKER_SCRIPT,
  parseWindowsPrivateFailure,
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
  windowsPrivateRefusal,
  type ParsedWindowsPrivateFailure,
  type WindowsPrivateReason,
  type WindowsPrivateRefusal,
};

const WORKER_OK = "__LINGER_ACL_OK__";
const WORKER_ERR = "__LINGER_ACL_ERR__:";

const REQUEST_TIMEOUT_MS = 30_000;
const WORKER_IDLE_MS = 5_000;

interface WorkerResponse {
  code: number;
  stdout: string;
  workerDiagnostic?: string;
}

interface Refable {
  ref?(): unknown;
  unref?(): unknown;
}

interface WorkerProcess extends Refable {
  stdin: NodeJS.WritableStream & Refable & { end(): void };
  stdout: NodeJS.ReadableStream & Refable;
  kill(): void;
  on(
    event: "close",
    listener: (code?: number | null, signal?: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (error?: Error) => void): unknown;
}

export interface WindowsPrivateWorkerOptions {
  spawnWorker?: () => WorkerProcess;
  timeoutMs?: number;
  idleMs?: number;
}

function setWorkerRef(child: WorkerProcess, active: boolean): void {
  const method = active ? "ref" : "unref";
  child[method]?.();
  child.stdin[method]?.();
  child.stdout[method]?.();
}

function spawnDefaultWorker(): WorkerProcess {
  return spawn(
    windowsPowerShellPath(process.env),
    windowsPowerShellArguments(WINDOWS_PRIVATE_WORKER_SCRIPT),
    {
      env: windowsPowerShellEnv(process.env),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    },
  );
}

function sanitizeErrnoCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code)
    ? code
    : "unknown";
}

export function createWindowsPrivateClient(
  options: WindowsPrivateWorkerOptions = {},
) {
  const spawnWorker = options.spawnWorker ?? spawnDefaultWorker;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const idleMs = options.idleMs ?? WORKER_IDLE_MS;

  let active: {
    child: WorkerProcess;
    lines: ReturnType<typeof createInterface>;
    pending?: (response: WorkerResponse) => void;
    onExit: () => void;
  } | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let tail: Promise<void> = Promise.resolve();
  let inFlight = 0;

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const reset = (kill: boolean, workerDiagnostic?: string) => {
    clearIdle();
    const current = active;
    if (!current) return;
    active = null;
    process.off("exit", current.onExit);
    current.lines.close();
    const pending = current.pending;
    current.pending = undefined;
    try {
      if (kill) current.child.kill();
      else current.child.stdin.end();
    } catch {
      // The worker has already exited.
    }
    pending?.({
      code: 1,
      stdout: "",
      ...(workerDiagnostic ? { workerDiagnostic } : {}),
    });
  };

  const scheduleIdle = () => {
    clearIdle();
    if (!active || inFlight > 0) return;
    setWorkerRef(active.child, false);
    idleTimer = setTimeout(() => reset(false), idleMs);
    idleTimer.unref();
  };

  const ensureWorker = () => {
    if (active) {
      setWorkerRef(active.child, true);
      return active;
    }
    const child = spawnWorker();
    const lines = createInterface({ input: child.stdout });
    const onExit = () => {
      try {
        child.kill();
      } catch {
        // The worker has already exited.
      }
    };
    const instance = {
      child,
      lines,
      pending: undefined as ((response: WorkerResponse) => void) | undefined,
      onExit,
    };
    child.stdin.on("error", (error?: Error) => {
      if (active?.child === child)
        reset(true, `worker=stdin:${sanitizeErrnoCode(error)}`);
    });
    lines.on("line", (raw) => {
      const line = raw.trim().replace(/^\ufeff/, "");
      const pending = instance.pending;
      if (!pending) {
        if (active === instance) reset(true, "worker=desync");
        return;
      }
      instance.pending = undefined;
      if (line === WORKER_OK) {
        pending({ code: 0, stdout: "" });
        return;
      }
      if (line.startsWith(WORKER_ERR)) {
        pending({ code: 1, stdout: line.slice(WORKER_ERR.length) });
        return;
      }
      // Unexpected output indicates stream desynchronization; fail closed.
      if (active === instance) reset(true, "worker=desync");
      pending({
        code: 1,
        stdout: "",
        workerDiagnostic: "worker=desync",
      });
    });
    child.on("close", (code, signal) => {
      if (active === instance) {
        const diag =
          typeof code === "number"
            ? `worker=exit:${code}`
            : signal
              ? `worker=signal:${signal}`
              : "worker=closed";
        reset(false, diag);
      }
    });
    child.on("error", (error) => {
      if (active === instance)
        reset(true, `worker=spawn:${sanitizeErrnoCode(error)}`);
    });
    process.once("exit", onExit);
    active = instance;
    return instance;
  };

  const execute = (payload: string): Promise<WorkerResponse> => {
    inFlight += 1;
    clearIdle();
    const runTask = tail.then(
      () =>
        new Promise<WorkerResponse>((resolve) => {
          const instance = ensureWorker();
          let settled = false;
          const finish = (response: WorkerResponse) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            inFlight -= 1;
            scheduleIdle();
            resolve(response);
          };
          const timer = setTimeout(() => {
            if (active === instance) reset(true, "worker=timeout");
            finish({
              code: 1,
              stdout: "",
              workerDiagnostic: "worker=timeout",
            });
          }, timeoutMs);
          timer.unref();
          instance.pending = finish;
          try {
            instance.child.stdin.write(`${payload}\n`);
          } catch (error) {
            const diag = `worker=write:${sanitizeErrnoCode(error)}`;
            if (active === instance) reset(true, diag);
            finish({ code: 1, stdout: "", workerDiagnostic: diag });
          }
        }),
    );
    tail = runTask.then(
      () => undefined,
      () => undefined,
    );
    return runTask;
  };

  return { execute, close: () => reset(false) };
}

const defaultWorker = createWindowsPrivateClient();

/** Closes the default persistent Windows ACL workers if any are running. */
export function closeWindowsPrivateWorker(): void {
  defaultWorker.close();
  closeWindowsPlatformWorker();
}

function privatePathError(file: string, response: WorkerResponse): Error {
  const parsed = parseWindowsPrivateFailure(
    response.stdout,
    response.workerDiagnostic,
  );
  const target = path.resolve(file);
  const details: string[] = [];
  if (parsed.ancestor) details.push(`ancestor: ${parsed.ancestor}`);
  if (parsed.sid) details.push(`sid: ${parsed.sid}`);
  if (parsed.reason === "UNCHECKED" && parsed.diagnostic)
    details.push(parsed.diagnostic);
  const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return Object.assign(
    new Error(
      `Windows private path validation failed: ${target} ${WINDOWS_PRIVATE_REASONS[parsed.reason]}${detailSuffix}. Use a current-user owned local directory without links or shared access.`,
    ),
    {
      code: WINDOWS_PRIVATE_PATH_UNSAFE,
      reason: parsed.reason,
      path: target,
      ...(parsed.ancestor ? { ancestor: parsed.ancestor } : {}),
      ...(parsed.sid ? { sid: parsed.sid } : {}),
      ...(parsed.diagnostic ? { diagnostic: parsed.diagnostic } : {}),
    },
  );
}

export interface WindowsPrivateCallOptions {
  readonly daemonExecutable?: string;
}

async function runPrivateValidation(
  target: string,
  kind: "file" | "directory" | "location",
  repair: boolean,
  run?: typeof runProcess,
  options?: WindowsPrivateCallOptions,
): Promise<void> {
  const resolved = path.resolve(target);
  if (!run) {
    const native = await callWindowsValidatePrivatePath(
      {
        path: resolved,
        kind,
        repair,
      },
      undefined,
      options?.daemonExecutable,
    );
    if (native.kind === "ok") {
      if (native.result.ok) return;
      throw privatePathError(target, {
        code: 1,
        stdout: JSON.stringify(native.result.failure ?? { code: "UNCHECKED" }),
      });
    }
  }
  const payload = JSON.stringify({ path: resolved, kind, repair });
  const result: WorkerResponse = run
    ? await run(
        windowsPowerShellPath(process.env),
        windowsPowerShellArguments(WINDOWS_PRIVATE_SCRIPT),
        {
          env: windowsPowerShellEnv(process.env),
          input: payload,
          timeoutMs: REQUEST_TIMEOUT_MS,
        },
      )
    : await defaultWorker.execute(payload);
  if (result.code !== 0) throw privatePathError(target, result);
}

export async function windowsPrivatePath(
  file: string,
  kind: "file" | "directory",
  repair = false,
  run?: typeof runProcess,
  options?: WindowsPrivateCallOptions,
): Promise<void> {
  return runPrivateValidation(file, kind, repair, run, options);
}

/**
 * Checks whether a candidate Windows install or state directory can host
 * private state without creating it or changing any ACLs. When the directory
 * already exists, verifies its type, owner, and ancestors; otherwise verifies
 * the nearest existing ancestor and every directory above it.
 */
export async function windowsPrivateLocation(
  directory: string,
  run?: typeof runProcess,
  options?: WindowsPrivateCallOptions,
): Promise<void> {
  return runPrivateValidation(directory, "location", false, run, options);
}
