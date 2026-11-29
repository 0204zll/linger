import { describe, expect, it } from "vitest";

import type { ChromeApi } from "../src/chrome-types.js";
import { TabOverlay } from "../src/tab-overlay.js";

interface SentEval {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function createOverlayApi(
  sendCommand: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>,
): ChromeApi {
  return {
    debugger: {
      sendCommand: async (
        _target: unknown,
        method: string,
        params?: Record<string, unknown>,
      ) => await sendCommand(method, params),
    },
  } as unknown as ChromeApi;
}

describe("TabOverlay", () => {
  it("preserves nested screenshot hide depth and install epoch when #startHeartbeat runs", async () => {
    const sent: SentEval[] = [];
    let releaseConcurrentFrameTree: (() => void) | undefined;
    let frameTreeCount = 0;

    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-1" };
      }
      if (method === "Page.getFrameTree") {
        frameTreeCount += 1;
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 40 + frameTreeCount };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 10, true);
    try {
      // Initial mount via hideForScreenshot (depth = 1), plus a nested second hide (depth = 2).
      await overlay.hideForScreenshot();
      await overlay.hideForScreenshot();

      // Re-install starts the heartbeat via #startHeartbeat(); it must NOT zero #screenshotHideDepth.
      await overlay.install();

      const evalsBeforeFirstShow = sent.length;
      overlay.showAfterScreenshot();
      // Depth dropped from 2 -> 1; overlay must stay hidden.
      expect(sent.slice(evalsBeforeFirstShow)).toEqual([]);

      const evalsBeforeSecondShow = sent.length;
      overlay.showAfterScreenshot();
      // Depth dropped from 1 -> 0; overlay must now be restored.
      expect(
        sent
          .slice(evalsBeforeSecondShow)
          .some(
            (cmd) =>
              cmd.method === "Runtime.evaluate" &&
              typeof cmd.params?.["expression"] === "string" &&
              cmd.params["expression"].includes('el.style.display = ""'),
          ),
      ).toBe(true);

      // Start an install() that launches a concurrent ensureMounted() while
      // install() is still in progress, then finish install() (which calls
      // #startHeartbeat()). If #startHeartbeat() bumped #installEpoch, the
      // concurrent ensureMounted() would abort before mounting!
      frameTreeCount = 0;
      let concurrentEnsure: Promise<boolean> | undefined;
      const api2 = createOverlayApi(async (method, params) => {
        sent.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "script-2" };
        }
        if (method === "Page.getFrameTree") {
          frameTreeCount += 1;
          if (frameTreeCount === 2) {
            await new Promise<void>((resolve) => {
              releaseConcurrentFrameTree = resolve;
            });
          }
          return { frameTree: { frame: { id: "main-frame" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          if (frameTreeCount === 1) {
            // Kick off a concurrent ensureMounted() under the active install epoch.
            concurrentEnsure = overlay2.ensureMounted();
          }
          return { executionContextId: 90 + frameTreeCount };
        }
        return { ok: true };
      });
      const overlay2 = new TabOverlay(api2, 11, true);
      try {
        await overlay2.install();
        expect(concurrentEnsure).toBeDefined();
        expect(releaseConcurrentFrameTree).toBeDefined();
        releaseConcurrentFrameTree!();
        const mounted = await concurrentEnsure!;
        expect(mounted).toBe(true);
      } finally {
        overlay2.stopHeartbeat();
      }
    } finally {
      overlay.stopHeartbeat();
    }
  });
});
