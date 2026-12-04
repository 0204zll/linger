import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  probeLinuxStatusNotifierHost,
  type ProbeCommandRunner,
} from "./linux-tray-probe.js";
import { tempDirectory } from "./test-support.js";

const missingTool = { code: 1, errorCode: "ENOENT", stdout: "", stderr: "" };
const failed = { code: 1, stdout: "", stderr: "Connection refused" };
const reply = (stdout: string) => ({ code: 0, stdout, stderr: "" });

describe("linux-tray-probe", () => {
  beforeEach(() =>
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/test/bus"),
  );
  afterEach(() => vi.unstubAllEnvs());

  it("does not spawn a probe without an explicit address or runtime bus socket", async () => {
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
    const dir = tempDirectory();
    const runCommand = vi.fn<ProbeCommandRunner>();
    for (const runtimeDir of [undefined, dir]) {
      vi.stubEnv("XDG_RUNTIME_DIR", runtimeDir);
      expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
        "session_bus_address_missing",
      );
    }
    writeFileSync(path.join(dir, "bus"), "");
    expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
      "session_bus_address_missing",
    );
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")(
    "queries the host through an absolute runtime bus socket without an explicit address",
    async () => {
      vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
      const dir = tempDirectory();
      const server = createServer();
      server.listen(path.join(dir, "bus"));
      await once(server, "listening");
      try {
        const runCommand = vi
          .fn<ProbeCommandRunner>()
          .mockResolvedValue(reply("boolean true"));
        vi.stubEnv("XDG_RUNTIME_DIR", path.relative(process.cwd(), dir));
        expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
          "session_bus_address_missing",
        );
        expect(runCommand).not.toHaveBeenCalled();
        vi.stubEnv("XDG_RUNTIME_DIR", dir);
        expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
          "registered",
        );
        expect(runCommand).toHaveBeenCalledTimes(2);
      } finally {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    },
  );

  it("distinguishes a failed session connection from an unowned watcher", async () => {
    const runCommand = vi
      .fn<ProbeCommandRunner>()
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(reply("boolean false"));
    expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
      "session_bus_query_failed",
    );
    expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
      "watcher_absent",
    );
    expect(runCommand.mock.calls.map(([, args]) => args)).toEqual([
      expect.arrayContaining(["org.freedesktop.DBus.NameHasOwner"]),
      expect.arrayContaining(["org.freedesktop.DBus.NameHasOwner"]),
    ]);
  });

  it.each([
    [
      "dbus-send",
      "boolean true",
      "variant boolean false",
      "variant boolean true",
    ],
    ["gdbus", "(true,)", "(<false>,)", "(<true>,)"],
    ["busctl", "b true", "b false", "b true"],
  ])(
    "checks the live host property with %s when earlier tools are missing",
    async (tool, owner, absent, registered) => {
      for (const [property, expected] of [
        [absent, "host_not_registered"],
        [registered, "registered"],
      ] as const) {
        const runCommand = vi.fn<ProbeCommandRunner>(async (file, args) => {
          if (file !== tool) return missingTool;
          return reply(
            args.some((arg) => arg.endsWith("IsStatusNotifierHostRegistered"))
              ? property
              : owner,
          );
        });
        expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(
          expected,
        );
        const order = ["dbus-send", "gdbus", "busctl"];
        expect(runCommand.mock.calls.map(([file]) => file)).toEqual([
          ...order.slice(0, order.indexOf(tool)),
          tool,
          tool,
        ]);
      }
    },
  );

  it.each([
    [reply("unexpected"), undefined, "session_bus_query_failed"],
    [reply("boolean true"), failed, "host_query_failed"],
    [reply("boolean true"), reply("unexpected"), "host_query_failed"],
    [
      reply("boolean true"),
      { ...failed, stderr: "org.freedesktop.DBus.Error.NameHasNoOwner" },
      "watcher_unavailable",
    ],
    [missingTool, undefined, "probe_tools_missing"],
  ] as const)(
    "fails closed on missing tools, failed queries and malformed replies (%j, %j)",
    async (owner, host, expected) => {
      const runCommand = vi.fn<ProbeCommandRunner>().mockResolvedValue(owner);
      if (host)
        runCommand.mockResolvedValueOnce(owner).mockResolvedValueOnce(host);
      expect(await probeLinuxStatusNotifierHost({ runCommand })).toBe(expected);
    },
  );
});
