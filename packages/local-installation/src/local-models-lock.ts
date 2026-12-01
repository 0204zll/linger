import { access } from "node:fs/promises";
import path from "node:path";

import {
  instanceLockFile,
  privateDirectory,
  withInstanceLock,
  type Instance,
} from "./instance.js";

// A little above the quit-time stop's 150 s hard exit, so a reopen during
// that stop sees where it left the stack.
export const LOCAL_MODELS_LOCK_WAIT_MS = 180_000;

// The Computer Daemon takes and at once releases this lock after it starts,
// to wait for a quit-time stop; a holder that meets that probe retries for
// this long instead of failing.
const LOCK_BUSY_WINDOW_MS = 2_000;
const LOCK_BUSY_RETRY_MS = 100;

export function localModelsLockRoot(home: string): string {
  return path.join(path.resolve(home), "runtime/localmodels");
}

/**
 * The lock database `withLocalModelsLock` takes. The Computer Daemon derives
 * the same path from the config's `state_directory` (`installerLockPath`),
 * the file beside that directory, to wait for a quit-time stop or a resume
 * restore holding it.
 */
export function localModelsLockFile(home: string): string {
  return instanceLockFile(localModelsLockRoot(home));
}

/**
 * True when `<home>/runtime/localmodels` or `<home>/runtime/model-services`
 * already exists on disk, meaning stack or foundation operations should
 * serialize on the home's local-models lock without creating runtime folders
 * in an untouched home.
 */
export async function hasLocalModelsState(home: string): Promise<boolean> {
  const resolved = path.resolve(home);
  for (const relative of ["runtime/localmodels", "runtime/model-services"]) {
    const present = await access(path.join(resolved, relative)).then(
      () => true,
      () => false,
    );
    if (present) return true;
  }
  return false;
}

/**
 * Ensures `<home>/runtime/localmodels` exists and runs `callback` holding the
 * home's local-models lock when local-models or foundation state already
 * exists; otherwise runs `callback` directly without creating runtime folders.
 */
export async function withExistingLocalModelsLock<T>(
  home: string,
  callback: () => Promise<T>,
  timing: {
    busyWindowMs?: number;
    busyRetryMs?: number;
    deadline?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  if (!(await hasLocalModelsState(home))) {
    return callback();
  }
  await privateDirectory(localModelsLockRoot(home));
  return withLocalModelsLock(home, callback, timing);
}

/**
 * Runs `callback` holding the lock every deployment, restore check, foundation
 * controller ensure, and quit-time stop of a home's local model stack takes,
 * so none of them sees the stack half changed. Throws `INSTANCE_BUSY` when
 * another still holds it after the retry window; the caller creates
 * `<home>/runtime/localmodels` first.
 */
export async function withLocalModelsLock<T>(
  home: string,
  callback: () => Promise<T>,
  timing: {
    busyWindowMs?: number;
    busyRetryMs?: number;
    deadline?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  return withInstanceLock(
    { root: localModelsLockRoot(home) } as Instance,
    callback,
    {
      ...(timing.deadline !== undefined
        ? { deadline: timing.deadline }
        : { waitMs: timing.busyWindowMs ?? LOCK_BUSY_WINDOW_MS }),
      retryMs: timing.busyRetryMs ?? LOCK_BUSY_RETRY_MS,
      ...(timing.signal ? { signal: timing.signal } : {}),
    },
  );
}
