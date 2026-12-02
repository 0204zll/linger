export type DesktopPiPrewarmReason = "byok" | "local" | "pi";

export interface DesktopPiRuntimeApi {
  prewarm(reason: DesktopPiPrewarmReason): Promise<void>;
}

interface WindowWithDesktopPiRuntime {
  lingerDesktop?: {
    piRuntime?: DesktopPiRuntimeApi;
  };
}

/**
 * Hints to Linger Desktop that the user opened a Pi-backed Settings › Models
 * surface for this computer so the bundled Pi CLI can warm in the background.
 * Silent no-op in browsers and older desktop releases.
 */
export function prewarmDesktopPi(reason: DesktopPiPrewarmReason): void {
  if (typeof window === "undefined") return;
  const prewarm = (window as WindowWithDesktopPiRuntime).lingerDesktop
    ?.piRuntime?.prewarm;
  if (typeof prewarm !== "function") return;
  try {
    void Promise.resolve(prewarm(reason)).catch(() => undefined);
  } catch {
    // Prewarming is an optional background hint; never disrupt Settings.
  }
}
