import { describe, expect, it } from "vitest";
import {
  WINDOWS_PRIVATE_CHECK_BODY,
  WINDOWS_PRIVATE_PATH_UNSAFE,
  WINDOWS_PRIVATE_PREAMBLE,
  WINDOWS_PRIVATE_REASONS,
  WINDOWS_PRIVATE_SCRIPT,
  WINDOWS_PRIVATE_WORKER_SCRIPT,
  parseWindowsPrivateFailure,
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
  windowsPrivateRefusal,
} from "./windows-private.js";

describe("windowsPowerShellPath", () => {
  it("resolves powershell.exe under SystemRoot", () => {
    expect(windowsPowerShellPath({ SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("matches SystemRoot case-insensitively and falls back for missing or non-drive values", () => {
    expect(windowsPowerShellPath({ SYSTEMROOT: "E:\\Win" })).toBe(
      "E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({ SystemRoot: "\\\\server\\share" })).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });
});

describe("windowsPowerShellEnv", () => {
  it("replaces PSModulePath case-insensitively without mutating the input env", () => {
    const original: Record<string, string | undefined> = {
      SystemRoot: "D:\\Windows",
      psmodulepath: "C:\\Program Files\\PowerShell\\7\\Modules",
      PSModulePath: "C:\\Users\\person\\Documents\\PowerShell\\Modules",
      PATH: "C:\\Windows\\System32",
    };
    const isolated = windowsPowerShellEnv(original);
    expect(isolated).toEqual({
      SystemRoot: "D:\\Windows",
      PATH: "C:\\Windows\\System32",
      PSModulePath: "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    });
    expect(
      Object.keys(isolated).filter((k) => k.toLowerCase() === "psmodulepath"),
    ).toEqual(["PSModulePath"]);
    expect(original.psmodulepath).toBe(
      "C:\\Program Files\\PowerShell\\7\\Modules",
    );
  });
});

describe("windowsPowerShellArguments", () => {
  it("builds fixed non-interactive PowerShell arguments", () => {
    expect(windowsPowerShellArguments("exit 0")).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "exit 0",
    ]);
  });
});

describe("parseWindowsPrivateFailure", () => {
  it("parses plain reason codes and structured JSON payloads", () => {
    expect(parseWindowsPrivateFailure("UNSAFE_OWNER\r\n")).toEqual({
      reason: "UNSAFE_OWNER",
    });
    expect(
      parseWindowsPrivateFailure(
        JSON.stringify({
          code: "UNSAFE_PARENT_LINK",
          ancestor: "D:\\link",
        }),
      ),
    ).toEqual({
      reason: "UNSAFE_PARENT_LINK",
      ancestor: "D:\\link",
    });
    expect(
      parseWindowsPrivateFailure(
        JSON.stringify({
          code: "UNCHECKED",
          stage: "owner",
          errorType: "UnauthorizedAccessException",
          hresult: "0x80070005",
        }),
      ),
    ).toEqual({
      reason: "UNCHECKED",
      diagnostic:
        "stage=owner, type=UnauthorizedAccessException, hresult=0x80070005",
    });
  });

  it("fails closed with sanitized worker diagnostic on unstructured output", () => {
    expect(
      parseWindowsPrivateFailure("raw error prose", "worker=exit:5"),
    ).toEqual({
      reason: "UNCHECKED",
      diagnostic: "worker=exit:5",
    });
    expect(
      parseWindowsPrivateFailure("raw error prose", "bad\nmultiline"),
    ).toEqual({
      reason: "UNCHECKED",
    });
  });
});

describe("windowsPrivateRefusal", () => {
  it("accepts valid refusal shapes and rejects unknown codes or reasons", () => {
    expect(
      windowsPrivateRefusal({
        code: WINDOWS_PRIVATE_PATH_UNSAFE,
        reason: "UNSAFE_OWNER",
      }),
    ).toEqual({
      code: WINDOWS_PRIVATE_PATH_UNSAFE,
      reason: "UNSAFE_OWNER",
    });
    expect(
      windowsPrivateRefusal({
        code: WINDOWS_PRIVATE_PATH_UNSAFE,
        reason: "UNKNOWN",
      }),
    ).toBeUndefined();
    expect(
      windowsPrivateRefusal({
        code: "OTHER",
        reason: "UNSAFE_OWNER",
      }),
    ).toBeUndefined();
    expect(Object.keys(WINDOWS_PRIVATE_REASONS)).toContain("UNSAFE_OWNER");
  });
});

describe("Windows private PowerShell script invariants", () => {
  it("isolates PSModulePath, supports linked-token administrators, and rejects extended-length prefixes", () => {
    expect(WINDOWS_PRIVATE_PREAMBLE).toContain(
      "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
    );
    expect(WINDOWS_PRIVATE_PREAMBLE).toContain("function Test-Administrator");
    expect(WINDOWS_PRIVATE_PREAMBLE).toContain("S-1-5-32-544");
    expect(WINDOWS_PRIVATE_PREAMBLE).not.toContain("Add-Type");
    expect(WINDOWS_PRIVATE_CHECK_BODY).toContain(
      "if ([string]$request.path -like '\\\\*') { throw 'UNSAFE_TYPE' }",
    );
    expect(WINDOWS_PRIVATE_SCRIPT).toContain(WINDOWS_PRIVATE_PREAMBLE);
    expect(WINDOWS_PRIVATE_SCRIPT).toContain(WINDOWS_PRIVATE_CHECK_BODY);
    expect(WINDOWS_PRIVATE_SCRIPT).not.toContain("\\\\?\\");
    expect(WINDOWS_PRIVATE_WORKER_SCRIPT).toContain(WINDOWS_PRIVATE_PREAMBLE);
    expect(WINDOWS_PRIVATE_WORKER_SCRIPT).toContain(WINDOWS_PRIVATE_CHECK_BODY);
  });
});
