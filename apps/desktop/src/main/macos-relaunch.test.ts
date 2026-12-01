import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_LSREGISTER_PATH,
  DEFAULT_OPEN_PATH,
  macRelaunchEnv,
  scheduleMacAppRelaunch,
  type MacRelaunchProcess,
} from "./macos-relaunch.js";
import { tempDirectory } from "./test-support.js";

const isPosix = process.platform !== "win32";

function writeExecutable(file: string, content: string): void {
  writeFileSync(file, content, "utf8");
  chmodSync(file, 0o755);
}

describe("macRelaunchEnv", () => {
  it("forwards only explicit Linger isolation and dev overrides", () => {
    expect(
      macRelaunchEnv({
        PATH: "/usr/bin",
        HOME: "/Users/test",
        ELECTRON_RUN_AS_NODE: "1",
        LINGER_HOME: "/tmp/linger-home",
        LINGER_DESKTOP_USER_DATA: "/tmp/linger-data",
        LINGER_BRIDGE_STATE_DIR: "/tmp/linger-bridge",
        LINGER_SERVER_URL: "http://127.0.0.1:3000",
        LINGER_LOCAL_SPEECH: "",
        LOCALMODELS_DEBUG: "simulate",
      }),
    ).toEqual({
      LINGER_HOME: "/tmp/linger-home",
      LINGER_DESKTOP_USER_DATA: "/tmp/linger-data",
      LINGER_BRIDGE_STATE_DIR: "/tmp/linger-bridge",
      LINGER_SERVER_URL: "http://127.0.0.1:3000",
      LOCALMODELS_DEBUG: "simulate",
    });
  });
});

describe("scheduleMacAppRelaunch", () => {
  it("rejects non-.app bundle paths and invalid PIDs", async () => {
    await expect(
      scheduleMacAppRelaunch({ appBundle: "/Applications/Linger" }),
    ).rejects.toThrow(/Invalid macOS app bundle/);
    await expect(
      scheduleMacAppRelaunch({
        appBundle: "/Applications/Linger.app",
        parentPid: 0,
      }),
    ).rejects.toThrow(/Invalid parent PID/);
  });

  it("spawns /bin/sh detached with positional bundle and env arguments", async () => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = vi.fn();
    let captured:
      | {
          file: string;
          args: readonly string[];
          options: { detached: true; stdio: "ignore"; cwd: string };
        }
      | undefined;

    const pending = scheduleMacAppRelaunch({
      appBundle: "/Applications/Linger.app",
      parentPid: 4242,
      env: { LINGER_DESKTOP_USER_DATA: "/tmp/user data" },
      spawn: (file, args, options) => {
        captured = { file, args, options };
        queueMicrotask(() => child.emit("spawn"));
        return child as MacRelaunchProcess;
      },
    });
    await pending;

    expect(captured?.file).toBe("/bin/sh");
    expect(captured?.options).toEqual({
      detached: true,
      stdio: "ignore",
      cwd: "/",
    });
    expect(captured?.args.slice(2)).toEqual([
      "linger-relaunch",
      "4242",
      "/Applications/Linger.app",
      DEFAULT_LSREGISTER_PATH,
      DEFAULT_OPEN_PATH,
      "300",
      "--env",
      "LINGER_DESKTOP_USER_DATA=/tmp/user data",
    ]);
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it("propagates spawn errors so the caller can fall back", async () => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = vi.fn();
    await expect(
      scheduleMacAppRelaunch({
        appBundle: "/Applications/Linger.app",
        parentPid: 123,
        spawn: () => {
          queueMicrotask(() => child.emit("error", new Error("ENOENT")));
          return child as MacRelaunchProcess;
        },
      }),
    ).rejects.toThrow("ENOENT");
    expect(child.unref).not.toHaveBeenCalled();
  });

  it.runIf(isPosix)(
    "waits for the parent PID to exit before running lsregister -f and open -n",
    async () => {
      const dir = tempDirectory();
      const logFile = path.join(dir, "events.log");
      const bundle = path.join(dir, "My Apps", "Linger.app");
      const fakeLsregister = path.join(dir, "lsregister");
      const fakeOpen = path.join(dir, "open");

      writeExecutable(
        fakeLsregister,
        `#!/bin/sh\nprintf 'lsregister:%s\\n' "$*" >> "${logFile}"\n`,
      );
      writeExecutable(
        fakeOpen,
        `#!/bin/sh\nprintf 'open:%s\\n' "$*" >> "${logFile}"\n`,
      );

      // Stand-in outgoing process that exits after 250 ms and logs its exit.
      const sleeper = spawn("/bin/sh", [
        "-c",
        `sleep 0.25; printf 'parent_exiting\\n' >> "${logFile}"`,
      ]);
      await new Promise<void>((resolve, reject) => {
        sleeper.once("spawn", resolve);
        sleeper.once("error", reject);
      });

      await scheduleMacAppRelaunch({
        appBundle: bundle,
        parentPid: sleeper.pid!,
        lsregisterPath: fakeLsregister,
        openPath: fakeOpen,
        env: { LINGER_DESKTOP_USER_DATA: "/tmp/isolated dir" },
      });

      await vi.waitFor(
        () => {
          const lines = readFileSync(logFile, "utf8").trim().split("\n");
          expect(lines).toEqual([
            "parent_exiting",
            `lsregister:-f ${bundle}`,
            `open:-n --env LINGER_DESKTOP_USER_DATA=/tmp/isolated dir ${bundle}`,
          ]);
        },
        { timeout: 5_000 },
      );
    },
  );

  it.runIf(isPosix)(
    "still launches via open -n when lsregister is missing or fails",
    async () => {
      const dir = tempDirectory();
      const logFile = path.join(dir, "events.log");
      const bundle = path.join(dir, "Linger.app");
      const failingLsregister = path.join(dir, "lsregister");
      const fakeOpen = path.join(dir, "open");

      writeExecutable(
        failingLsregister,
        `#!/bin/sh\nprintf 'lsregister_failed\\n' >> "${logFile}"\nexit 1\n`,
      );
      writeExecutable(
        fakeOpen,
        `#!/bin/sh\nprintf 'open:%s\\n' "$*" >> "${logFile}"\n`,
      );

      // Already-exited PID so the helper proceeds immediately.
      const shortLived = spawn("/bin/sh", ["-c", "exit 0"]);
      await new Promise<void>((resolve) => {
        shortLived.once("exit", () => resolve());
      });

      await scheduleMacAppRelaunch({
        appBundle: bundle,
        parentPid: shortLived.pid!,
        lsregisterPath: failingLsregister,
        openPath: fakeOpen,
      });

      await vi.waitFor(
        () => {
          const lines = readFileSync(logFile, "utf8").trim().split("\n");
          expect(lines).toEqual(["lsregister_failed", `open:-n ${bundle}`]);
        },
        { timeout: 5_000 },
      );
    },
  );
});
