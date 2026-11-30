import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigStore } from "./config.js";

vi.mock("node:fs", { spy: true });

const roots: string[] = [];

function createTempDir(prefix = "linger-config-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ConfigStore", () => {
  it("initializes defaults cleanly when the config file does not exist", () => {
    const file = path.join(createTempDir(), "missing", "config.json");
    const store = new ConfigStore(file);

    expect(store.get()).toEqual({
      workspaceGrants: [],
      preventSleep: false,
      permissionsAsked: [],
    });
    expect(fs.existsSync(file)).toBe(false);

    const withDefaults = new ConfigStore(file, {
      serverUrl: "http://127.0.0.1:3000",
      preventSleep: true,
    });
    expect(withDefaults.get()).toMatchObject({
      serverUrl: "http://127.0.0.1:3000",
      preventSleep: true,
      workspaceGrants: [],
      permissionsAsked: [],
    });
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([
    ["truncated JSON", '{"serverUrl":"http://127.0.0.1:3000'],
    ["empty file", ""],
    ["NUL-corrupted bytes", "\u0000\u0000"],
  ])(
    "falls back to defaults on %s without throwing or modifying the file on disk",
    (_label, damaged) => {
      const file = path.join(createTempDir(), "config.json");
      fs.writeFileSync(file, damaged, { mode: 0o600 });

      const store = new ConfigStore(file, {
        serverUrl: "http://127.0.0.1:3000",
      });

      expect(store.get()).toEqual({
        serverUrl: "http://127.0.0.1:3000",
        workspaceGrants: [],
        preventSleep: false,
        permissionsAsked: [],
      });
      expect(fs.readFileSync(file, "utf8")).toBe(damaged);
    },
  );

  it("drops invalid optional fields individually while preserving valid sibling fields", () => {
    const file = path.join(createTempDir(), "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:3000",
        computerId: "computer-1",
        preventSleep: true,
        language: "zz",
        preferredRuntime: "unknown",
        updateFeedUrl: "not-a-url",
        diagnosticsUploadUrl: "http://evil.example",
      }),
      { mode: 0o600 },
    );

    const config = new ConfigStore(file).get();

    expect(config.serverUrl).toBe("http://127.0.0.1:3000");
    expect(config.computerId).toBe("computer-1");
    expect(config.preventSleep).toBe(true);
    expect(config.language).toBeUndefined();
    expect(config.preferredRuntime).toBeUndefined();
    expect(config.updateFeedUrl).toBeUndefined();
    expect(config.diagnosticsUploadUrl).toBeUndefined();
  });

  it("persists and reloads under non-ASCII paths with spaces using private permissions and no leftover temp files", () => {
    const dir = createTempDir("linger-config-caf\u00e9 \u30c6\u30b9\u30c8-");
    const nestedDir = path.join(dir, "profile caf\u00e9 \u30c6\u30b9\u30c8");
    const file = path.join(nestedDir, "config.json");

    const store = new ConfigStore(file);
    const updated = store.update({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-non-ascii",
      preventSleep: true,
    });

    expect(new ConfigStore(file).get()).toEqual(updated);
    expect(fs.readdirSync(nestedDir)).toEqual(["config.json"]);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(nestedDir).mode & 0o777).toBe(0o700);
    }
  });

  it("keeps the previously saved config.json byte-identical on disk when a staged write fails before rename", () => {
    const dir = createTempDir();
    const file = path.join(dir, "config.json");

    const store = new ConfigStore(file);
    store.update({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-original",
      preventSleep: true,
    });
    const originalBytes = fs.readFileSync(file);

    const writeError = Object.assign(new Error("ENOSPC: disk full"), {
      code: "ENOSPC",
    });
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    const renameSpy = vi.spyOn(fs, "renameSync");
    writeSpy.mockClear();
    renameSpy.mockClear();
    writeSpy.mockImplementationOnce((target) => {
      expect(String(target)).toMatch(/\.tmp$/);
      throw writeError;
    });

    expect(() =>
      store.update({
        serverUrl: "http://127.0.0.1:4000",
        computerId: "computer-updated",
      }),
    ).toThrow(writeError);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(renameSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(file).equals(originalBytes)).toBe(true);
    expect(new ConfigStore(file).get()).toMatchObject({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-original",
      preventSleep: true,
    });

    const renameError = Object.assign(new Error("EACCES: rename refused"), {
      code: "EACCES",
    });
    renameSpy.mockImplementationOnce(() => {
      throw renameError;
    });

    expect(() =>
      store.update({
        serverUrl: "http://127.0.0.1:5000",
        computerId: "computer-rename-failed",
      }),
    ).toThrow(renameError);
    expect(fs.readFileSync(file).equals(originalBytes)).toBe(true);
    expect(new ConfigStore(file).get()).toMatchObject({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-original",
      preventSleep: true,
    });
  });
});
