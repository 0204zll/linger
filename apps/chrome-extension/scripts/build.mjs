import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const distDir = path.join(root, "dist");
const staticDir = path.join(root, "static");
const tscEntry = require.resolve("typescript/bin/tsc");
const releaseMode = process.argv.includes("--release");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
await cp(staticDir, distDir, { recursive: true });
// Include third-party attribution and Apache-2.0 license in every distributed
// build (unpacked dev and Chrome Web Store zip).
await cp(path.join(root, "NOTICE"), path.join(distDir, "NOTICE"));
await cp(path.join(root, "LICENSE"), path.join(distDir, "LICENSE"));

if (releaseMode) {
  // Chrome Web Store rejects packages that pin a manifest `key` field; strip it
  // in release builds while preserving it in unpacked local dev builds.
  const manifestPath = path.join(distDir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.key;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

execFileSync(
  process.execPath,
  [tscEntry, "-p", path.join(root, "tsconfig.build.json")],
  {
    cwd: root,
    stdio: "inherit",
  },
);
