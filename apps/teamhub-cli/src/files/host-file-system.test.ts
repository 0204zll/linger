import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WINDOWS_PRIVATE_SCRIPT,
  windowsPowerShellArguments,
} from "@linger/service-kit/windows-private";
import {
  createHostFileExclusive,
  protectWindowsDirectories,
  replaceHostFile,
  type WindowsHelperExecOptions,
  type WindowsHelperExecResult,
} from "./host-file-system.js";
import { TeamHubFileError } from "./teamhub-working-copies.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename), link: vi.fn(actual.link) };
});

const actual =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const rename = vi.mocked(fs.rename);
const link = vi.mocked(fs.link);
const platform = process.platform;
const roots: string[] = [];

function stubPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value, configurable: true });
}
function errno(code: string) {
  return Object.assign(new Error(code), { code });
}
async function root() {
  const value = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "host-file-system-")),
  );
  roots.push(value);
  return value;
}

afterEach(async () => {
  stubPlatform(platform);
  vi.useRealTimers();
  rename.mockReset().mockImplementation(actual.rename);
  link.mockReset().mockImplementation(actual.link);
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      }),
    ),
  );
});

describe("replaceHostFile", () => {
  it("retries Windows sharing violations until the rename succeeds", async () => {
    stubPlatform("win32");
    rename
      .mockRejectedValueOnce(errno("EBUSY"))
      .mockRejectedValueOnce(errno("EBUSY"))
      .mockResolvedValueOnce(undefined);
    await expect(replaceHostFile("a", "b")).resolves.toBeUndefined();
    expect(rename).toHaveBeenCalledTimes(3);
  });

  it("rethrows the original error once the Windows budget is spent", async () => {
    vi.useFakeTimers();
    stubPlatform("win32");
    const error = errno("EPERM");
    rename.mockRejectedValue(error);
    const pending = replaceHostFile("a", "b");
    const outcome = expect(pending).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await outcome;
    expect(rename.mock.calls.length).toBeGreaterThan(2);
  });

  it("does not retry other Windows errors", async () => {
    stubPlatform("win32");
    const error = errno("ENOENT");
    rename.mockRejectedValue(error);
    await expect(replaceHostFile("a", "b")).rejects.toBe(error);
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("does not retry outside Windows", async () => {
    stubPlatform("linux");
    const error = errno("EBUSY");
    rename.mockRejectedValue(error);
    await expect(replaceHostFile("a", "b")).rejects.toBe(error);
    expect(rename).toHaveBeenCalledTimes(1);
  });
});

describe("createHostFileExclusive", () => {
  async function fixture(directory?: string) {
    const base = directory ?? (await root());
    const source = path.join(base, "source.tmp");
    const target = path.join(base, "target.txt");
    await writeFile(source, "new bytes");
    return { source, target };
  }

  it("installs the source bytes at a new target", async () => {
    const { source, target } = await fixture();
    await createHostFileExclusive(source, target);
    expect(await readFile(target, "utf8")).toBe("new bytes");
  });

  it("refuses an existing target", async () => {
    const { source, target } = await fixture();
    await writeFile(target, "existing");
    await expect(createHostFileExclusive(source, target)).rejects.toMatchObject(
      { code: "EEXIST" },
    );
    expect(await readFile(target, "utf8")).toBe("existing");
  });

  it("copies exclusively when the filesystem has no hard links", async () => {
    const { source, target } = await fixture();
    link.mockRejectedValueOnce(errno("EPERM"));
    await createHostFileExclusive(source, target);
    expect(await readFile(target, "utf8")).toBe("new bytes");
  });

  it("refuses an existing target in the copy fallback", async () => {
    const { source, target } = await fixture();
    await writeFile(target, "existing");
    link.mockRejectedValueOnce(errno("ENOTSUP"));
    await expect(createHostFileExclusive(source, target)).rejects.toMatchObject(
      { code: "EEXIST" },
    );
    expect(await readFile(target, "utf8")).toBe("existing");
  });

  it.runIf(process.platform === "win32")(
    "installs files in a directory beyond MAX_PATH",
    async () => {
      const directory = path.join(
        await root(),
        ...Array.from({ length: 7 }, () => "d".repeat(40)),
      );
      expect(directory.length).toBeGreaterThan(260);
      await mkdir(directory, { recursive: true });
      const { source, target } = await fixture(directory);
      await createHostFileExclusive(source, target);
      expect(await readFile(target, "utf8")).toBe("new bytes");
    },
  );
});

describe("replaceHostFile on Windows", () => {
  const powershell = path.win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );

  // Holds the file open without delete sharing, as Office does.
  async function holdOpen(file: string, milliseconds: number) {
    const child = spawn(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$f = [IO.File]::Open($env:HOLD_PATH, 'Open', 'Read', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds ${milliseconds}; $f.Close()`,
      ],
      { env: { ...process.env, HOLD_PATH: file }, windowsHide: true },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    return {
      exited: new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      ),
    };
  }

  it.runIf(process.platform === "win32")(
    "waits for a short-lived open handle to close",
    async () => {
      const directory = await root();
      const target = path.join(directory, "book.xlsx");
      const source = path.join(directory, "book.tmp");
      await writeFile(target, "old");
      await writeFile(source, "new");
      const { exited } = await holdOpen(target, 250);
      try {
        await replaceHostFile(source, target);
      } finally {
        await exited;
      }
      expect(await readFile(target, "utf8")).toBe("new");
    },
    15_000,
  );

  it.runIf(process.platform === "win32")(
    "gives up while the file stays open",
    async () => {
      const directory = await root();
      const target = path.join(directory, "book.xlsx");
      const source = path.join(directory, "book.tmp");
      await writeFile(target, "old");
      await writeFile(source, "new");
      const { exited } = await holdOpen(target, 6_000);
      try {
        const error = await replaceHostFile(source, target).then(
          () => null,
          (reason: NodeJS.ErrnoException) => reason,
        );
        expect(["EPERM", "EACCES", "EBUSY"]).toContain(error?.code);
      } finally {
        await exited;
      }
      expect(await readFile(target, "utf8")).toBe("old");
    },
    20_000,
  );
});

describe("protectWindowsDirectories", () => {
  it("uses co-located teamhub.exe native helper without invoking PowerShell", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub", "files");
    await mkdir(stateDir, { recursive: true });
    const teamhubExe = "C:\\Users\\person\\bin\\teamhub.exe";
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 0,
      stdout: JSON.stringify({
        protocol: "linger-win-private-v1",
        ok: true,
      }),
    }));

    await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: { SystemRoot: "C:\\Windows" },
      existsSync: (candidate) => candidate === teamhubExe,
      execFile: execHelper,
    });

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(execHelper.mock.calls[0]![0]).toBe(teamhubExe);
    expect(execHelper.mock.calls[0]![1]).toEqual([
      "--linger-internal-protect-windows-dirs",
    ]);
    expect(JSON.parse(execHelper.mock.calls[0]![2].input)).toEqual({
      paths: [path.win32.resolve(stateDir)],
    });
  });

  it("throws TeamHubFileError with structured reason and does not fall back to PowerShell when native helper rejects", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const teamhubExe = "C:\\Users\\person\\bin\\teamhub.exe";
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 1,
      stdout: JSON.stringify({
        protocol: "linger-win-private-v1",
        ok: false,
        failure: { code: "UNSAFE_OWNER", sid: "S-1-5-21-1-2-3-1001" },
      }),
    }));

    const error = await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: { SystemRoot: "C:\\Windows" },
      existsSync: (candidate) => candidate === teamhubExe,
      execFile: execHelper,
    }).catch((failure: unknown) => failure);

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(TeamHubFileError);
    expect(error).toMatchObject({
      name: "TeamHubFileError",
      code: "state_unavailable",
      details: { reason: "UNSAFE_OWNER" },
    });
    expect((error as Error).message).toContain("(UNSAFE_OWNER)");
  });

  it("falls back when older teamhub.exe exits 126 without protocol marker", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const teamhubExe = "C:\\Users\\person\\bin\\teamhub.exe";
    const execHelper = vi
      .fn<
        (
          file: string,
          args: readonly string[],
          options: WindowsHelperExecOptions,
        ) => Promise<WindowsHelperExecResult>
      >()
      .mockResolvedValueOnce({ code: 126, stdout: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "" });

    await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: {
        SystemRoot: "C:\\Windows",
        PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules",
      },
      existsSync: (candidate) => candidate === teamhubExe,
      execFile: execHelper,
    });

    expect(execHelper).toHaveBeenCalledTimes(2);
    expect(execHelper.mock.calls[0]![0]).toBe(teamhubExe);
    expect(execHelper.mock.calls[1]![0]).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(execHelper.mock.calls[1]![1]).toEqual(
      windowsPowerShellArguments(WINDOWS_PRIVATE_SCRIPT),
    );
    expect(execHelper.mock.calls[1]![2].env?.PSModulePath).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    );
  });

  it("falls back to LINGER_COMPUTER_DAEMON when teamhub.exe is absent", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const daemonExe = "C:\\Users\\person\\Linger\\linger-computer-daemon.exe";
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 0,
      stdout: JSON.stringify({ ok: true }),
    }));

    await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: {
        SystemRoot: "C:\\Windows",
        LINGER_COMPUTER_DAEMON: daemonExe,
      },
      existsSync: (candidate) => candidate === daemonExe,
      execFile: execHelper,
    });

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(execHelper.mock.calls[0]![0]).toBe(daemonExe);
    expect(execHelper.mock.calls[0]![1]).toEqual(["platform"]);
    expect(JSON.parse(execHelper.mock.calls[0]![2].input)).toEqual({
      action: "validate-private-path",
      path: path.win32.resolve(stateDir),
      kind: "directory",
      repair: true,
    });
  });

  it("uses shared PowerShell script with isolated PSModulePath and plain path, throwing TeamHubFileError with parsed reason on failure", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 1,
      stdout: JSON.stringify({
        code: "UNCHECKED",
        stage: "owner",
        errorType: "UnauthorizedAccessException",
        hresult: "0x80070005",
      }),
    }));

    const error = await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: {
        SystemRoot: "D:\\Windows",
        psmodulepath: "C:\\Program Files\\PowerShell\\7\\Modules",
      },
      existsSync: () => false,
      execFile: execHelper,
    }).catch((failure: unknown) => failure);

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(execHelper.mock.calls[0]![0]).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(execHelper.mock.calls[0]![1]).toEqual(
      windowsPowerShellArguments(WINDOWS_PRIVATE_SCRIPT),
    );
    expect(execHelper.mock.calls[0]![2].env?.PSModulePath).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    );
    const payload = JSON.parse(execHelper.mock.calls[0]![2].input) as {
      path: string;
      kind: string;
      repair: boolean;
    };
    expect(payload).toEqual({
      path: path.win32.resolve(stateDir),
      kind: "directory",
      repair: true,
    });
    expect(payload.path.startsWith("\\\\?\\")).toBe(false);
    expect(error).toBeInstanceOf(TeamHubFileError);
    expect(error).toMatchObject({
      name: "TeamHubFileError",
      code: "state_unavailable",
      details: { reason: "UNCHECKED" },
    });
    expect((error as Error).message).toContain(
      "UNCHECKED: stage=owner, type=UnauthorizedAccessException, hresult=0x80070005",
    );
  });

  it("ignores relative entryPath and root-relative or UNC LINGER_COMPUTER_DAEMON paths", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    for (const daemonPath of [
      "\\daemon.exe",
      "\\\\attacker\\share\\daemon.exe",
    ]) {
      const execHelper = vi.fn<
        (
          file: string,
          args: readonly string[],
          options: WindowsHelperExecOptions,
        ) => Promise<WindowsHelperExecResult>
      >(async () => ({ code: 0, stdout: "" }));
      await protectWindowsDirectories([stateDir], {
        platform: "win32",
        entryPath: "teamhub.js",
        env: {
          SystemRoot: "C:\\Windows",
          LINGER_COMPUTER_DAEMON: daemonPath,
        },
        existsSync: (candidate) =>
          candidate === "teamhub.exe" || candidate === daemonPath,
        execFile: execHelper,
      });
      expect(execHelper).toHaveBeenCalledTimes(1);
      expect(execHelper.mock.calls[0]![0]).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
    }
  });
});
