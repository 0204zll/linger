import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it } from "vitest";

import {
  DAEMON_TARGETS,
  buildTeamhubLauncher,
  daemonFileName,
} from "../../scripts/build-daemon.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it("maps shipped targets to Go platforms and binary names", () => {
  expect(DAEMON_TARGETS).toMatchObject({
    "darwin-arm64": { goos: "darwin", goarch: "arm64" },
    "darwin-x64": { goos: "darwin", goarch: "amd64" },
    "linux-x64": { goos: "linux", goarch: "amd64" },
    "linux-arm64": { goos: "linux", goarch: "arm64" },
    "win32-x64": { goos: "windows", goarch: "amd64" },
  });
  expect(daemonFileName("win32-x64")).toBe("linger-computer-daemon.exe");
  expect(daemonFileName("darwin-arm64")).toBe("linger-computer-daemon");
  expect(daemonFileName("linux-x64")).toBe("linger-computer-daemon");
});

it("rejects an unknown target in buildTeamhubLauncher", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "build-daemon-launcher-"));
  roots.push(root);
  const outputPath = path.join(root, "teamhub.exe");

  await expect(
    buildTeamhubLauncher("unknown-target", outputPath),
  ).rejects.toThrow("Unknown daemon target unknown-target");
  expect(existsSync(outputPath)).toBe(false);
});
