import { lazy, Suspense } from "react";

const LazyDesktopUpdateRuntime = lazy(() => import("./desktop-update-runtime"));

/** True only inside Linger Desktop builds that expose the updater IPC bridge. */
export function hasDesktopUpdateBridge(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as { lingerDesktop?: { update?: { getState?: unknown } } })
      .lingerDesktop?.update?.getState === "function"
  );
}

/**
 * Lazy-loaded desktop update entry rendered directly above the avatar in the
 * left Space Rail. Returns null in browsers without fetching any updater UI or
 * CSS chunk.
 */
export function DesktopUpdateEntry() {
  if (!hasDesktopUpdateBridge()) return null;
  return (
    <Suspense fallback={null}>
      <LazyDesktopUpdateRuntime />
    </Suspense>
  );
}
