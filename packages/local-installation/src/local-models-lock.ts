import path from "node:path";

import {
  instanceLockFile,
  withInstanceLock,
  type Instance,
} from "./instance.js";

// Above the legacy quit-time stop window so operations waiting on an earlier
// release's operation.sqlite lock finish cleanly.
export const LOCAL_MODELS_LOCK_WAIT_MS = 180_000;

// The Computer Daemon briefly probes any existing operation.sqlite on startup;
// a holder that meets that probe retries for this long instead of failing.
const LOCK_BUSY_WINDOW_MS = 2_000;
const LOCK_BUSY_RETRY_MS = 100;

export function localModelsLockRoot(home: string): string {
  return path.join(path.resolve(home), "runtime/localmodels");
}

/**
 * The lock database `withLocalModelsLock` takes. The Computer Daemon derives
 * the same path from the config's `state_directory` (`installerLockPath`) so
 * upgrades wait for any existing operation.sqlite holder without creating one.
 */
export function localModelsLockFile(home: string): string {
  return instanceLockFile(localModelsLockRoot(home));
}

/**
 * Runs `callback` holding the lock that local model setup downloads,
 * foundation controller setup, and legacy BYOK migration take per home,
 * throwing `INSTANCE_BUSY` when another still holds it after the retry window;
 * the caller creates `<home>/runtime/localmodels` first.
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
