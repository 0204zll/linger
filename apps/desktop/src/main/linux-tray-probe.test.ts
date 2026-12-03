import { describe, expect, it, vi } from "vitest";

import {
  isMissingStatusNotifierError,
  parseStatusNotifierReply,
  probeLinuxStatusNotifierHost,
  type ProbeCommandRunner,
} from "./linux-tray-probe.js";

describe("linux-tray-probe", () => {
  it("returns true without spawning probes on non-Linux platforms", async () => {
    const runCommand = vi.fn<ProbeCommandRunner>();
    expect(
      await probeLinuxStatusNotifierHost({ platform: "darwin", runCommand }),
    ).toBe(true);
    expect(
      await probeLinuxStatusNotifierHost({ platform: "win32", runCommand }),
    ).toBe(true);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("queries NameHasOwner first and returns false without activating when no watcher is owned (dbus-daemon and dbus-broker)", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const result = await probeLinuxStatusNotifierHost({
      platform: "linux",
      runCommand: async (file, args) => {
        calls.push({ file, args });
        return { code: 0, stdout: "   boolean false\n", stderr: "" };
      },
    });

    expect(result).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("dbus-send");
    expect(calls[0]?.args).toContain("org.freedesktop.DBus.NameHasOwner");
  });

  it("queries IsStatusNotifierHostRegistered only when NameHasOwner returns true", async () => {
    expect(parseStatusNotifierReply("dbus-send", "   boolean true\n")).toBe(
      true,
    );
    expect(parseStatusNotifierReply("dbus-send", "   boolean false\n")).toBe(
      false,
    );
    expect(parseStatusNotifierReply("gdbus", "(true,)\n")).toBe(true);
    expect(parseStatusNotifierReply("gdbus", "(<false>,)\n")).toBe(false);
    expect(parseStatusNotifierReply("busctl", "b true\n")).toBe(true);
    expect(parseStatusNotifierReply("busctl", "b false\n")).toBe(false);
    expect(parseStatusNotifierReply("busctl", "s unexpected")).toBeUndefined();

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const registered = await probeLinuxStatusNotifierHost({
      platform: "linux",
      runCommand: async (file, args) => {
        calls.push({ file, args });
        if (args.includes("org.freedesktop.DBus.NameHasOwner")) {
          return { code: 0, stdout: "   boolean true\n", stderr: "" };
        }
        return {
          code: 0,
          stdout: "   variant       boolean true\n",
          stderr: "",
        };
      },
    });
    expect(registered).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toContain("org.freedesktop.DBus.NameHasOwner");
    expect(calls[1]?.args).toContain("string:IsStatusNotifierHostRegistered");

    const watcherWithoutHost = await probeLinuxStatusNotifierHost({
      platform: "linux",
      runCommand: async (_file, args) => {
        if (args.includes("org.freedesktop.DBus.NameHasOwner")) {
          return { code: 0, stdout: "   boolean true\n", stderr: "" };
        }
        return {
          code: 0,
          stdout: "   variant       boolean false\n",
          stderr: "",
        };
      },
    });
    expect(watcherWithoutHost).toBe(false);
  });

  it("prefers dbus-send, then gdbus, then busctl when tools are missing", async () => {
    const gdbusCalls: string[] = [];
    const viaGdbus = await probeLinuxStatusNotifierHost({
      platform: "linux",
      runCommand: async (file, args) => {
        gdbusCalls.push(file);
        if (file === "dbus-send") {
          return { code: 1, errorCode: "ENOENT", stdout: "", stderr: "" };
        }
        if (args.includes("org.freedesktop.DBus.NameHasOwner")) {
          return { code: 0, stdout: "(true,)\n", stderr: "" };
        }
        return { code: 0, stdout: "(<false>,)\n", stderr: "" };
      },
    });
    expect(viaGdbus).toBe(false);
    expect(gdbusCalls).toEqual(["dbus-send", "gdbus", "gdbus"]);

    const busctlCalls: string[] = [];
    const viaBusctl = await probeLinuxStatusNotifierHost({
      platform: "linux",
      runCommand: async (file, args) => {
        busctlCalls.push(file);
        if (file !== "busctl") {
          return { code: 1, errorCode: "ENOENT", stdout: "", stderr: "" };
        }
        if (args.includes("NameHasOwner")) {
          return { code: 0, stdout: "b false\n", stderr: "" };
        }
        return { code: 0, stdout: "b true\n", stderr: "" };
      },
    });
    expect(viaBusctl).toBe(false);
    expect(busctlCalls).toEqual(["dbus-send", "gdbus", "busctl"]);
  });

  it("matches only structured D-Bus error names and returns undefined on unknown errors or missing tools", async () => {
    expect(
      isMissingStatusNotifierError(
        "GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: ...",
      ),
    ).toBe(true);
    expect(
      isMissingStatusNotifierError("org.freedesktop.DBus.Error.NameHasNoOwner"),
    ).toBe(true);
    expect(
      isMissingStatusNotifierError(
        "org.freedesktop.DBus.Error.UnknownProperty",
      ),
    ).toBe(true);
    expect(isMissingStatusNotifierError("The name is not activatable")).toBe(
      false,
    );
    expect(isMissingStatusNotifierError("Permission denied")).toBe(false);

    // Watcher disappeared between NameHasOwner and Properties.Get with structured error.
    expect(
      await probeLinuxStatusNotifierHost({
        platform: "linux",
        runCommand: async (_file, args) => {
          if (args.includes("org.freedesktop.DBus.NameHasOwner")) {
            return { code: 0, stdout: "   boolean true\n", stderr: "" };
          }
          return {
            code: 1,
            stdout: "",
            stderr:
              "Error org.freedesktop.DBus.Error.NameHasNoOwner: Could not get owner",
          };
        },
      }),
    ).toBe(false);

    expect(
      await probeLinuxStatusNotifierHost({
        platform: "linux",
        runCommand: async () => ({
          code: 1,
          stdout: "",
          stderr: "Connection timed out",
        }),
      }),
    ).toBeUndefined();

    expect(
      await probeLinuxStatusNotifierHost({
        platform: "linux",
        runCommand: async () => ({
          code: 1,
          errorCode: "ENOENT",
          stdout: "",
          stderr: "",
        }),
      }),
    ).toBeUndefined();
  });
});
