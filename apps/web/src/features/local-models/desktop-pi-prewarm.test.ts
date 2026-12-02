import { afterEach, describe, expect, it, vi } from "vitest";

import { prewarmDesktopPi } from "./desktop-pi-prewarm";

describe("prewarmDesktopPi", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is a silent no-op when window, lingerDesktop, or piRuntime is absent", () => {
    expect(() => prewarmDesktopPi("local")).not.toThrow();

    vi.stubGlobal("window", {});
    expect(() => prewarmDesktopPi("local")).not.toThrow();

    vi.stubGlobal("window", { lingerDesktop: {} });
    expect(() => prewarmDesktopPi("byok")).not.toThrow();
  });

  it("invokes window.lingerDesktop.piRuntime.prewarm and swallows rejections", async () => {
    const prewarm = vi.fn(async () => {});
    vi.stubGlobal("window", {
      lingerDesktop: {
        piRuntime: { prewarm },
      },
    });

    prewarmDesktopPi("byok");
    expect(prewarm).toHaveBeenCalledExactlyOnceWith("byok");

    prewarm.mockRejectedValueOnce(new Error("ipc unavailable"));
    expect(() => prewarmDesktopPi("local")).not.toThrow();
    await Promise.resolve();
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm).toHaveBeenLastCalledWith("local");
  });
});
