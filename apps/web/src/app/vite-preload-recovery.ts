const recoveredBuildStorageKey = "linger.web.vite-preload-recovery.v1";

let preloadRecoverySuppressionDepth = 0;

export async function withVitePreloadRecoverySuppressed<T>(
  operation: () => Promise<T>,
): Promise<T> {
  preloadRecoverySuppressionDepth += 1;
  try {
    return await operation();
  } finally {
    preloadRecoverySuppressionDepth = Math.max(
      0,
      preloadRecoverySuppressionDepth - 1,
    );
  }
}

interface VitePreloadRecoveryOptions {
  buildId: string;
  eventTarget?: EventTarget;
  reload?: () => void;
  storage?: Storage;
}

export function installVitePreloadRecovery({
  buildId,
  eventTarget = globalThis.window,
  reload = () => globalThis.location.reload(),
  storage = globalThis.sessionStorage,
}: VitePreloadRecoveryOptions) {
  const handlePreloadError = (event: Event) => {
    if (
      preloadRecoverySuppressionDepth > 0 ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return;
    }
    try {
      if (storage.getItem(recoveredBuildStorageKey) === buildId) {
        return;
      }
      storage.setItem(recoveredBuildStorageKey, buildId);
    } catch {
      return;
    }

    event.preventDefault();
    reload();
  };

  eventTarget.addEventListener("vite:preloadError", handlePreloadError);
  return () =>
    eventTarget.removeEventListener("vite:preloadError", handlePreloadError);
}
