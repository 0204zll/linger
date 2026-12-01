// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import {
  desktopPlatform,
  isDesktopShell,
  markDesktopShell,
} from "./desktop-shell";

const desktop = window as { lingerDesktop?: unknown };

describe("desktop shell", () => {
  afterEach(() => {
    delete desktop.lingerDesktop;
  });

  it("leaves the web layout alone in a browser", () => {
    const root = document.createElement("html");
    markDesktopShell(root);
    expect(isDesktopShell()).toBe(false);
    expect(desktopPlatform()).toBeUndefined();
    expect(root).not.toHaveAttribute("data-desktop-shell");
  });

  it("marks the page inside the desktop app", () => {
    desktop.lingerDesktop = {};
    const root = document.createElement("html");
    markDesktopShell(root);
    expect(isDesktopShell()).toBe(true);
    expect(root).toHaveAttribute("data-desktop-shell", "");
  });

  it("validates the desktop shell platform", () => {
    desktop.lingerDesktop = { platform: "darwin" };
    expect(desktopPlatform()).toBe("darwin");
    desktop.lingerDesktop = { platform: "win32" };
    expect(desktopPlatform()).toBe("win32");
    desktop.lingerDesktop = { platform: "linux" };
    expect(desktopPlatform()).toBe("linux");
    desktop.lingerDesktop = { platform: "freebsd" };
    expect(desktopPlatform()).toBeUndefined();
  });
});
