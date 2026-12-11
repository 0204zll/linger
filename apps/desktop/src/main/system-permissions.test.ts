import { describe, expect, it } from "vitest";

import {
  runDesktopPermissionStep,
  screenCaptureRegistrationOptions,
  SYSTEM_SETTINGS_URL,
  SystemPermissions,
  type SystemPermissionApi,
} from "./system-permissions.js";

const setup = (
  screen: string,
  trusted = false,
  microphone = "granted",
  microphoneGrant = true,
) => {
  const calls: string[] = [];
  const api: SystemPermissionApi & { screen: string; microphone: string } = {
    screen,
    microphone,
    screenAccessStatus: () => api.screen,
    microphoneAccessStatus: () => api.microphone,
    askForMicrophoneAccess: async () => {
      calls.push("ask_microphone");
      if (microphoneGrant) api.microphone = "granted";
      else api.microphone = "denied";
      return microphoneGrant;
    },
    isTrustedAccessibilityClient: (prompt) => {
      calls.push(`trusted ${prompt}`);
      return trusted;
    },
    captureScreens: async () => {
      calls.push("capture");
      return [{ id: "screen" }];
    },
    openExternal: async (url) => {
      calls.push(`open ${url}`);
    },
  };
  return { api, calls, permissions: new SystemPermissions(api) };
};

describe("SystemPermissions", () => {
  it("maps the Electron statuses", () => {
    const states = (screen: string, trusted: boolean, microphone = "granted") =>
      setup(screen, trusted, microphone)
        .permissions.status()
        .map((p) => p.state);
    expect(states("granted", true, "granted")).toEqual([
      "granted",
      "granted",
      "granted",
    ]);
    expect(states("not-determined", false, "not-determined")).toEqual([
      "not_determined",
      "denied",
      "not_determined",
    ]);
    expect(states("restricted", false, "restricted")).toEqual([
      "denied",
      "denied",
      "denied",
    ]);
    expect(states("denied", false, "denied")).toEqual([
      "denied",
      "denied",
      "denied",
    ]);
    expect(states("unknown", false, "unknown")).toEqual([
      "unknown",
      "denied",
      "unknown",
    ]);
  });

  it("checks Accessibility without prompting", () => {
    const { permissions, calls } = setup("granted");
    permissions.status();
    expect(calls).toEqual(["trusted false"]);
  });

  it("prompts through screen capture, accessibility, and microphone access", async () => {
    const { permissions, calls } = setup(
      "not-determined",
      false,
      "not-determined",
    );
    await permissions.prompt("screen_recording");
    await permissions.prompt("accessibility");
    const afterMic = await permissions.prompt("microphone");
    expect(calls.filter((c) => c !== "trusted false")).toEqual([
      "capture",
      "trusted true",
      "ask_microphone",
    ]);
    expect(afterMic[2]).toEqual({
      id: "microphone",
      state: "granted",
      relaunch_required: false,
    });
  });

  it("opens Microphone System Settings when prompting a denied or restricted microphone", async () => {
    for (const status of ["denied", "restricted"] as const) {
      const { permissions, calls } = setup("granted", true, status);
      const result = await permissions.prompt("microphone");
      expect(calls.filter((c) => c !== "trusted false")).toEqual([
        `open ${SYSTEM_SETTINGS_URL.microphone}`,
      ]);
      expect(result[2]).toEqual({
        id: "microphone",
        state: "denied",
        relaunch_required: false,
      });
    }
  });

  it("falls back to Microphone System Settings if askForMicrophoneAccess throws", async () => {
    const { api, permissions, calls } = setup(
      "granted",
      true,
      "not-determined",
    );
    api.askForMicrophoneAccess = async () => {
      throw new Error("TCC unavailable");
    };
    await permissions.prompt("microphone");
    expect(calls.filter((c) => c !== "trusted false")).toEqual([
      `open ${SYSTEM_SETTINGS_URL.microphone}`,
    ]);
  });

  it("opens the System Settings pane of each permission", async () => {
    const { permissions, calls } = setup("denied", false, "denied");
    await permissions.openSettings("accessibility");
    await permissions.openSettings("screen_recording");
    await permissions.openSettings("microphone");
    expect(calls.filter((c) => c !== "trusted false")).toEqual([
      `open ${SYSTEM_SETTINGS_URL.accessibility}`,
      "capture",
      `open ${SYSTEM_SETTINGS_URL.screen_recording}`,
      `open ${SYSTEM_SETTINGS_URL.microphone}`,
    ]);
  });

  it("needs a relaunch once this process asked for Screen Recording", async () => {
    const { api, permissions } = setup("not-determined");
    expect(permissions.status()[0]!.relaunch_required).toBe(false);
    const after = await permissions.prompt("screen_recording");
    expect(after[0]).toEqual({
      id: "screen_recording",
      state: "not_determined",
      relaunch_required: true,
    });
    api.screen = "granted";
    expect(permissions.status()[0]!.relaunch_required).toBe(false);
  });

  it("keeps the Settings action when macOS returns no screen sources", async () => {
    const { api, permissions } = setup("denied");
    api.captureScreens = async () => [];
    const [screen] = await permissions.prompt("screen_recording");
    expect(screen?.relaunch_required).toBe(false);
  });

  it("keeps the settings action after macOS rejects a capture", async () => {
    const { api, calls, permissions } = setup("denied");
    api.captureScreens = async () => {
      throw new Error("Capture denied");
    };
    for (const action of ["prompt", "openSettings"] as const) {
      expect(
        (await permissions[action]("screen_recording"))[0]?.relaunch_required,
      ).toBe(false);
    }
    expect(calls.filter((call) => call.startsWith("open"))).toEqual(
      Array(2).fill(`open ${SYSTEM_SETTINGS_URL.screen_recording}`),
    );
  });

  it("keeps Settings available when opening it with screen access denied", async () => {
    const { permissions } = setup("denied");
    await permissions.openSettings("accessibility");
    expect(permissions.status()[0]!.relaunch_required).toBe(false);
    const after = await permissions.openSettings("screen_recording");
    expect(after[0]!.relaunch_required).toBe(false);
    expect(after[1]!.relaunch_required).toBe(false);
  });

  it("uses a non-empty thumbnail size so Chromium triggers macOS Screen Recording TCC", () => {
    const options = screenCaptureRegistrationOptions();
    expect(options.types).toEqual(["screen"]);
    expect(options.thumbnailSize.width).toBeGreaterThan(0);
    expect(options.thumbnailSize.height).toBeGreaterThan(0);
  });

  it("still opens Screen Recording settings when capture registration stalls", async () => {
    const { api, calls } = setup("denied");
    let rejectCapture: ((error: Error) => void) | undefined;
    api.captureScreens = () =>
      new Promise((_resolve, reject) => {
        calls.push("capture");
        rejectCapture = reject;
      });
    const permissions = new SystemPermissions(api, {
      registrationTimeoutMs: 10,
    });
    const after = await permissions.openSettings("screen_recording");
    expect(after[0]!.relaunch_required).toBe(false);
    expect(calls.filter((c) => c !== "trusted false")).toEqual([
      "capture",
      `open ${SYSTEM_SETTINGS_URL.screen_recording}`,
    ]);
    rejectCapture?.(new Error("late failure"));
    await Promise.resolve();
  });
});

describe("runDesktopPermissionStep", () => {
  const fixture = () => {
    const { calls, permissions } = setup("not-determined");
    return {
      calls,
      permissions,
      host: {
        permissions,
        openExternal: async (url: string) => {
          calls.push(`cua ${url}`);
        },
        relaunch: () => calls.push("relaunch"),
      },
    };
  };

  it("prompts and opens Settings for Linger itself", async () => {
    const { calls, host } = fixture();
    await runDesktopPermissionStep(host, {
      action: "prompt",
      subject: "linger",
      permission: "screen_recording",
    });
    await runDesktopPermissionStep(host, {
      action: "open_settings",
      subject: "linger",
      permission: "accessibility",
    });
    await runDesktopPermissionStep(host, {
      action: "open_settings",
      subject: "linger",
      permission: "microphone",
    });
    // Each step reads the status after it, which checks trust unprompted.
    expect(calls.filter((call) => call !== "trusted false")).toEqual([
      "capture",
      `open ${SYSTEM_SETTINGS_URL.accessibility}`,
      `open ${SYSTEM_SETTINGS_URL.microphone}`,
    ]);
  });

  it("opens CuaDriver's pane without counting it as Linger asking", async () => {
    const { calls, host, permissions } = fixture();
    await runDesktopPermissionStep(host, {
      action: "open_settings",
      subject: "computer_use",
      permission: "screen_recording",
    });
    expect(calls).toEqual([`cua ${SYSTEM_SETTINGS_URL.screen_recording}`]);
    expect(permissions.status()[0]!.relaunch_required).toBe(false);
  });

  it("relaunches only after the step answered", async () => {
    const { calls, host } = fixture();
    await runDesktopPermissionStep(host, {
      action: "relaunch",
      subject: "linger",
    });
    expect(calls).toEqual([]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual(["relaunch"]);
  });
});
