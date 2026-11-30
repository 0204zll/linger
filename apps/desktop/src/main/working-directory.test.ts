import { describe, expect, it, vi } from "vitest";

import { leaveInstallDir } from "./working-directory.js";

describe("leaveInstallDir", () => {
  it("creates and enters the directory on Windows", () => {
    const mkdir = vi.fn();
    const chdir = vi.fn();
    const directory = "C:\\Users\\a\\AppData\\Roaming\\Linger";
    expect(
      leaveInstallDir({ platform: "win32", directory, mkdir, chdir }),
    ).toBeUndefined();
    expect(mkdir).toHaveBeenCalledWith(directory);
    expect(chdir).toHaveBeenCalledWith(directory);
  });

  it.each(["darwin", "linux"] as const)("stays put on %s", (platform) => {
    const mkdir = vi.fn();
    const chdir = vi.fn();
    expect(
      leaveInstallDir({ platform, directory: "/data", mkdir, chdir }),
    ).toBeUndefined();
    expect(mkdir).not.toHaveBeenCalled();
    expect(chdir).not.toHaveBeenCalled();
  });

  it("returns a failed chdir instead of throwing", () => {
    const failure = new Error("EACCES");
    expect(
      leaveInstallDir({
        platform: "win32",
        directory: "C:\\data",
        mkdir: () => {},
        chdir: () => {
          throw failure;
        },
      }),
    ).toBe(failure);
  });
});
