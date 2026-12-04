import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import {
  prepareFoundationServices,
  revokeFoundationGpuSharing,
} from "./foundation-services.js";
import type { Instance } from "./instance.js";
import { readGpuSharing } from "./setup-selection.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "foundation-install-"));
  roots.push(home);
  const root = path.join(home, "instances/default");
  await mkdir(root, { recursive: true, mode: 0o700 });
  return { home, instance: { root } as Instance };
}

test("prepareFoundationServices persists GPU sharing consent, clears legacy model-services.json, and never spawns localmodels", async () => {
  const { home, instance } = await fixture();
  const legacyFile = path.join(instance.root, "model-services.json");
  await writeFile(legacyFile, JSON.stringify({ state: "unavailable" }), {
    mode: 0o600,
  });
  const run = vi.fn();
  await prepareFoundationServices(
    instance,
    "local-models",
    {
      home,
      shareGpu: false,
      signal: new AbortController().signal,
    },
    { run },
  );
  expect(run).not.toHaveBeenCalled();
  expect(await readGpuSharing(instance)).toBe(false);
  await expect(stat(legacyFile)).rejects.toMatchObject({ code: "ENOENT" });
});

test("revokeFoundationGpuSharing clears legacy model-services.json without spawning localmodels", async () => {
  const { home, instance } = await fixture();
  const legacyFile = path.join(instance.root, "model-services.json");
  await writeFile(legacyFile, JSON.stringify({ state: "unavailable" }), {
    mode: 0o600,
  });
  const run = vi.fn();
  await revokeFoundationGpuSharing(
    instance,
    { home, mainPlan: true, signal: new AbortController().signal },
    { run },
  );
  expect(run).not.toHaveBeenCalled();
  await expect(stat(legacyFile)).rejects.toMatchObject({ code: "ENOENT" });
});

test("prepareFoundationServices retires a legacy Bifrost process and removes stale bifrost-addr on upgrade", async () => {
  const { home, instance } = await fixture();
  const runtimeDir = path.join(home, "runtime", "localmodels");
  const bifrostDir = path.join(runtimeDir, "bifrost");
  await mkdir(bifrostDir, { recursive: true, mode: 0o700 });
  const addrFile = path.join(runtimeDir, "bifrost-addr");
  await writeFile(addrFile, "http://127.0.0.1:18480\n", { mode: 0o600 });
  const killed: number[] = [];
  await prepareFoundationServices(
    instance,
    "local-models",
    {
      home,
      signal: new AbortController().signal,
    },
    {
      listWindowsProcesses: async () => [
        {
          pid: 6200,
          parent: 1,
          created: 100,
          command: `"${path.join(bifrostDir, "bifrost-http.exe")}" -app-dir "${bifrostDir}" -port 18480`,
        },
        {
          pid: 6201,
          parent: 1,
          created: 101,
          command:
            '"C:\\Other\\bifrost-http.exe" -app-dir "C:\\Other" -port 18480',
        },
      ],
      killProcess: (pid) => {
        killed.push(pid);
      },
    },
  );
  expect(killed).toEqual([6200]);
  await expect(stat(addrFile)).rejects.toMatchObject({ code: "ENOENT" });
});
