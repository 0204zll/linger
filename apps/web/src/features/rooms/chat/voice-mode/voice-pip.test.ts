// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  closeVoicePip,
  onVoicePipClosedByHuman,
  openVoicePip,
  resetVoicePipForTest,
  setVoicePipBounds,
  voicePipFramelessIsland,
  voicePipFramelessIslandInset,
  voicePipSupported,
} from "./voice-pip";

/** A stand-in for the browser's picture-in-picture window. */
function installFakeVoicePip() {
  const frame = window.document.createElement("iframe");
  window.document.body.append(frame);
  const document = frame.contentDocument!;
  const listeners: (() => void)[] = [];
  const pipWindow = {
    document,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "pagehide") listeners.push(listener);
    },
    // A closed window is gone; the next request opens a fresh one.
    close: vi.fn(() => listeners.splice(0).forEach((listener) => listener())),
  };
  const requestWindow = vi.fn(async () => pipWindow as unknown as Window);
  defineGlobalProperty(window, "documentPictureInPicture", {
    configurable: true,
    value: { requestWindow },
  });
  return { document, frame, pipWindow, requestWindow };
}

/** A stand-in for the desktop app's bridge and the window it lets the page open. */
function installFakeDesktopVoiceWindow() {
  const frame = window.document.createElement("iframe");
  window.document.body.append(frame);
  const document = frame.contentDocument!;
  const listeners = new Map<string, Set<() => void>>();
  const hostCloseListeners = new Set<(frameName: string) => void>();
  const voiceWindow = {
    closed: false,
    document,
    addEventListener: (type: string, listener: () => void) => {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    },
    emit: (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
    close: vi.fn(() => {
      voiceWindow.closed = true;
      const pagehide = [...(listeners.get("pagehide") ?? [])];
      listeners.get("pagehide")?.clear();
      for (const listener of pagehide) listener();
    }),
  };
  const open = vi.fn((_url?: string, _target?: string, _features?: string) => {
    voiceWindow.closed = false;
    return voiceWindow as unknown as Window;
  });
  defineGlobalProperty(window, "open", { value: open });
  // The bridge marks that the app floats the window and notifies direct closes.
  const onClosed = vi.fn((callback: (frameName: string) => void) => {
    hostCloseListeners.add(callback);
    return () => {
      hostCloseListeners.delete(callback);
    };
  });
  defineGlobalProperty(window, "lingerDesktop", {
    value: { voiceWindow: { floats: true, onClosed } },
  });
  return {
    document,
    emitHostClosed: (frameName: string) => {
      for (const listener of [...hostCloseListeners]) listener(frameName);
    },
    hostCloseListeners,
    onClosed,
    open,
    voiceWindow,
  };
}

function removeFakeVoicePip() {
  document.querySelectorAll("iframe").forEach((frame) => frame.remove());
  Reflect.deleteProperty(window, "documentPictureInPicture");
  resetVoicePipForTest();
}

afterEach(() => {
  removeFakeVoicePip();
  Reflect.deleteProperty(window, "lingerDesktop");
  document.head.querySelectorAll("[data-test-style]").forEach((node) => {
    node.remove();
  });
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-desktop-shell");
  document.documentElement.removeAttribute("data-desktop-chrome");
});

describe("Voice Mode picture-in-picture window", () => {
  it("is unavailable where the browser lacks it", async () => {
    await expect(openVoicePip("voice-mode")).resolves.toBeUndefined();
  });

  it("stays in the page inside a desktop app that offers no voice window", async () => {
    const fake = installFakeVoicePip();
    const open = vi.fn();
    defineGlobalProperty(window, "open", { value: open });
    const desktop = window as { lingerDesktop?: unknown };
    for (const bridge of [{}, { voiceWindow: {} }]) {
      desktop.lingerDesktop = bridge;
      try {
        expect(voicePipSupported()).toBe(false);
        expect(voicePipSupported()).toBe(false);
        await expect(openVoicePip("voice-mode")).resolves.toBeUndefined();
        expect(fake.requestWindow).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
      } finally {
        delete desktop.lingerDesktop;
      }
    }
  });

  it("keeps both Voice Mode and Meeting in the page even when browser picture-in-picture is available", async () => {
    // The browser's own title bar on that window cannot be hidden or styled.
    const fake = installFakeVoicePip();
    expect(voicePipSupported()).toBe(false);
    await expect(openVoicePip("voice-mode")).resolves.toBeUndefined();
    expect(fake.requestWindow).not.toHaveBeenCalled();
    expect(voicePipSupported()).toBe(false);
    await expect(openVoicePip("recording")).resolves.toBeUndefined();
    expect(fake.requestWindow).not.toHaveBeenCalled();
  });

  it("floats in the desktop app's own window where the app offers one", async () => {
    const browser = installFakeVoicePip();
    const fake = installFakeDesktopVoiceWindow();
    document.documentElement.setAttribute("data-desktop-shell", "");
    document.documentElement.setAttribute("data-desktop-chrome", "inset");
    expect(voicePipSupported()).toBe(true);

    await expect(openVoicePip("voice-mode")).resolves.toBe(fake.voiceWindow);
    expect(fake.open).toHaveBeenCalledOnce();
    expect(fake.open).toHaveBeenCalledWith(
      "",
      expect.stringMatching(/^linger-voice-window-\d+$/),
      "popup=yes,width=360,height=96",
    );
    expect(browser.requestWindow).not.toHaveBeenCalled();
    expect(fake.document.title).toBe("Voice Mode");
    // The window has a title bar of its own, so it leaves no room for the
    // main window's controls.
    const root = fake.document.documentElement;
    expect(root.hasAttribute("data-desktop-shell")).toBe(true);
    expect(root.hasAttribute("data-desktop-chrome")).toBe(false);

    await openVoicePip("recording");
    expect(fake.open).toHaveBeenLastCalledWith(
      "",
      expect.stringMatching(/^linger-voice-window-\d+$/),
      "popup=yes,width=420,height=720",
    );
    // A window still closing is never reused under the same name.
    expect(fake.open.mock.calls[0]?.[1]).not.toBe(fake.open.mock.calls[1]?.[1]);
    expect(fake.document.title).toBe("Meeting");
  });

  it("stays in the page when the desktop app refuses the window", async () => {
    const fake = installFakeDesktopVoiceWindow();
    fake.open.mockReturnValueOnce(null as unknown as Window);
    await expect(openVoicePip("voice-mode")).resolves.toBeUndefined();
  });

  it("ends the session when the desktop app's window is closed", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("voice-mode", closedByHuman);
    try {
      await openVoicePip("voice-mode");
      expect(closedByHuman).not.toHaveBeenCalled();
      // The window's close button is the only way out of it.
      fake.voiceWindow.close();
      expect(closedByHuman).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("floats with an older desktop app's bridge too", () => {
    defineGlobalProperty(window, "lingerDesktop", {
      value: { voiceWindow: { showMainWindow: vi.fn(async () => {}) } },
    });
    expect(voicePipSupported()).toBe(true);
  });

  it("carries the page's styles and theme, including later ones", async () => {
    const early = document.createElement("style");
    early.dataset.testStyle = "";
    early.textContent = ".early {}";
    document.head.append(early);
    document.documentElement.setAttribute("data-theme", "dark");
    const fake = installFakeDesktopVoiceWindow();

    await openVoicePip("recording");
    expect(fake.document.documentElement.dataset.theme).toBe("dark");
    expect(fake.document.head.textContent).toContain(".early {}");

    const late = document.createElement("style");
    late.dataset.testStyle = "";
    late.textContent = ".late {}";
    document.head.append(late);
    await vi.waitFor(() =>
      expect(fake.document.head.textContent).toContain(".late {}"),
    );
  });

  it("follows a later language change and drops the desktop title-bar mark", async () => {
    document.documentElement.setAttribute("lang", "en");
    document.documentElement.setAttribute("data-desktop-chrome", "inset");
    const fake = installFakeDesktopVoiceWindow();
    // The desktop preload marks every window it runs in.
    fake.document.documentElement.setAttribute("data-desktop-chrome", "inset");
    try {
      await openVoicePip("recording");
      expect(
        fake.document.documentElement.hasAttribute("data-desktop-chrome"),
      ).toBe(false);
      document.documentElement.setAttribute("lang", "zh-CN");
      await vi.waitFor(() =>
        expect(fake.document.documentElement.lang).toBe("zh-CN"),
      );
    } finally {
      document.documentElement.removeAttribute("data-desktop-chrome");
      document.documentElement.setAttribute("lang", "en");
    }
  });

  it("opens one window and tells a desktop close apart from the page closing it", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const first = await openVoicePip("recording");
    await expect(openVoicePip("recording")).resolves.toBe(first);
    expect(fake.open).toHaveBeenCalledOnce();
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("recording", closedByHuman);
    closeVoicePip("recording");
    expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
    expect(closedByHuman).not.toHaveBeenCalled();

    await openVoicePip("recording");
    fake.voiceWindow.close();
    expect(closedByHuman).toHaveBeenCalledOnce();
    stop();
  });

  it("gives the window to one owner at a time", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const voiceModeClosed = vi.fn();
    const stop = onVoicePipClosedByHuman("voice-mode", voiceModeClosed);
    await openVoicePip("voice-mode");
    // Recording takes the page's one window; Voice Mode's closes, not by the Human.
    await openVoicePip("recording");
    expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
    expect(voiceModeClosed).not.toHaveBeenCalled();
    // Closing someone else's window does nothing.
    closeVoicePip("voice-mode");
    expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
    stop();
  });

  it("closes the floating window on opener beforeunload without notifying closedByHuman or double-closing on pagehide", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("recording", closedByHuman);
    try {
      await openVoicePip("recording");
      window.dispatchEvent(new Event("beforeunload"));
      expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
      expect(closedByHuman).not.toHaveBeenCalled();

      window.dispatchEvent(new Event("pagehide"));
      expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
      expect(closedByHuman).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("closes the floating window on opener pagehide without notifying closedByHuman", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("voice-mode", closedByHuman);
    try {
      await openVoicePip("voice-mode");
      window.dispatchEvent(new Event("pagehide"));
      expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
      expect(closedByHuman).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("removes opener unload listeners after a direct user close of the floating window", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const removeListener = vi.spyOn(window, "removeEventListener");
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("recording", closedByHuman);
    try {
      await openVoicePip("recording");
      fake.voiceWindow.close();
      expect(closedByHuman).toHaveBeenCalledOnce();
      expect(removeListener).toHaveBeenCalledWith(
        "beforeunload",
        expect.any(Function),
      );
      expect(removeListener).toHaveBeenCalledWith(
        "pagehide",
        expect.any(Function),
      );

      window.dispatchEvent(new Event("beforeunload"));
      window.dispatchEvent(new Event("pagehide"));
      expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
      expect(closedByHuman).toHaveBeenCalledOnce();
    } finally {
      stop();
      removeListener.mockRestore();
    }
  });

  it("ends the session when the desktop host reports a direct WM close without DOM pagehide", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("voice-mode", closedByHuman);
    try {
      await openVoicePip("voice-mode");
      const targetName = fake.open.mock.calls[0]![1]!;
      // Stale or empty frame names are ignored.
      fake.emitHostClosed("");
      fake.emitHostClosed("linger-voice-window-stale");
      expect(closedByHuman).not.toHaveBeenCalled();

      // Host close for the active target ends the session once and releases
      // the WindowProxy even when Chromium skipped DOM pagehide.
      fake.emitHostClosed(targetName);
      expect(closedByHuman).toHaveBeenCalledOnce();
      expect(fake.voiceWindow.close).toHaveBeenCalledOnce();
      expect(fake.hostCloseListeners.size).toBe(0);

      // A late pagehide or duplicate host event never notifies a second time.
      fake.voiceWindow.emit("pagehide");
      fake.emitHostClosed(targetName);
      expect(closedByHuman).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("falls back to unload when pagehide is not dispatched and unsubscribes host close on closeVoicePip", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const closedByHuman = vi.fn();
    const stop = onVoicePipClosedByHuman("voice-mode", closedByHuman);
    try {
      await openVoicePip("voice-mode");
      fake.voiceWindow.emit("unload");
      expect(closedByHuman).toHaveBeenCalledOnce();
      expect(fake.hostCloseListeners.size).toBe(0);

      await openVoicePip("voice-mode");
      const targetName = fake.open.mock.calls[1]![1]!;
      closeVoicePip("voice-mode");
      expect(fake.hostCloseListeners.size).toBe(0);
      fake.emitHostClosed(targetName);
      expect(closedByHuman).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("opens Voice Mode as a 360x48 frameless transparent island when the desktop supports it", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const setBounds = vi.fn(async () => undefined);
    Object.defineProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        voiceWindow: {
          floats: true,
          framelessIsland: true,
          onClosed: () => () => undefined,
          setBounds,
        },
      },
      writable: true,
    });

    expect(voicePipFramelessIsland()).toBe(true);
    await openVoicePip("voice-mode");
    const [, targetName, features] = fake.open.mock.calls[0]!;
    expect(targetName).toMatch(/^linger-voice-window-island-\d+$/);
    expect(features).toBe("popup=yes,width=360,height=48");
    expect(fake.voiceWindow.document.documentElement.style.background).toBe(
      "transparent",
    );
    expect(fake.voiceWindow.document.body.style.background).toBe("transparent");

    await expect(
      setVoicePipBounds("voice-mode", {
        expanded: true,
        width: 360,
        height: 480,
      }),
    ).resolves.toEqual({ applied: true });
    expect(setBounds).toHaveBeenCalledExactlyOnceWith(targetName, {
      expanded: true,
      width: 360,
      height: 480,
    });

    // Recording still opens the framed window target and size.
    await openVoicePip("recording");
    const [, recordingName, recordingFeatures] = fake.open.mock.calls[1]!;
    expect(recordingName).toMatch(/^linger-voice-window-\d+$/);
    expect(recordingFeatures).toBe("popup=yes,width=420,height=720");
  });

  it("negotiates the -inset target, returns measured bounds, and mirrors root CSS variables on both transparent and framed popups", async () => {
    const fake = installFakeDesktopVoiceWindow();
    const setBounds = vi.fn(async () => ({
      applied: true,
      bounds: { width: 392, height: 512 },
    }));
    Object.defineProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        voiceWindow: {
          floats: true,
          framelessIsland: true,
          framelessIslandInset: 16,
          onClosed: () => () => undefined,
          setBounds,
        },
      },
      writable: true,
    });

    document.documentElement.style.setProperty("--test-theme-color", "blue");
    try {
      expect(voicePipFramelessIslandInset()).toBe(16);
      await openVoicePip("voice-mode");
      const [, targetName, features] = fake.open.mock.calls[0]!;
      expect(targetName).toMatch(/^linger-voice-window-island-inset-\d+$/);
      expect(features).toBe("popup=yes,width=392,height=80");
      expect(
        fake.voiceWindow.document.documentElement.style.getPropertyValue(
          "--test-theme-color",
        ),
      ).toBe("blue");
      expect(fake.voiceWindow.document.documentElement.style.background).toBe(
        "transparent",
      );

      // Mutating root style after open updates CSS variables while keeping transparent background.
      document.documentElement.style.setProperty("--test-theme-color", "green");
      await Promise.resolve();
      expect(
        fake.voiceWindow.document.documentElement.style.getPropertyValue(
          "--test-theme-color",
        ),
      ).toBe("green");
      expect(fake.voiceWindow.document.documentElement.style.background).toBe(
        "transparent",
      );

      await expect(
        setVoicePipBounds("voice-mode", {
          expanded: true,
          width: 392,
          height: 512,
        }),
      ).resolves.toEqual({
        applied: true,
        bounds: { width: 392, height: 512 },
      });

      // Recording (framed) also mirrors root style both before and after open.
      await openVoicePip("recording");
      expect(
        fake.voiceWindow.document.documentElement.style.getPropertyValue(
          "--test-theme-color",
        ),
      ).toBe("green");
      document.documentElement.style.setProperty(
        "--test-theme-color",
        "purple",
      );
      await Promise.resolve();
      expect(
        fake.voiceWindow.document.documentElement.style.getPropertyValue(
          "--test-theme-color",
        ),
      ).toBe("purple");
    } finally {
      document.documentElement.style.removeProperty("--test-theme-color");
    }
  });

  it("focuses the main window via desktop IPC and window.focus from a floating voice window", async () => {
    const { focusMainWindowFromVoicePip } = await import("./voice-pip");
    const showMainWindow = vi.fn(async () => undefined);
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      voiceWindow: { floats: true, showMainWindow },
    };
    try {
      focusMainWindowFromVoicePip();
      expect(showMainWindow).toHaveBeenCalledOnce();
      expect(focusSpy).toHaveBeenCalledOnce();
    } finally {
      focusSpy.mockRestore();
      (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
    }
  });
});
