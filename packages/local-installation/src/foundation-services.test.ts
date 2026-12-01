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
