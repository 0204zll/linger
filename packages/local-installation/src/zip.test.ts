import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildStoredZip } from "./test-support/stored-zip.js";
import { extractZip } from "./zip.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "linger-zip-"));
  roots.push(dir);
  return dir;
}

describe("extractZip", () => {
  it("extracts nested entries with the default strip=0", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "plain.zip");
    await writeFile(
      zipPath,
      buildStoredZip([
        { name: "top/", content: "" },
        { name: "top/node.exe", content: "fake-node" },
        { name: "top/lib/index.js", content: "export {};\n" },
      ]),
    );
    await extractZip(zipPath, out, () => true);
    expect(await readFile(path.join(out, "top/node.exe"), "utf8")).toBe(
      "fake-node",
    );
    expect(await readFile(path.join(out, "top/lib/index.js"), "utf8")).toBe(
      "export {};\n",
    );
  });

  it("rejects parent traversal entries with the default strip=0", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "traversal.zip");
    await writeFile(
      zipPath,
      buildStoredZip([
        { name: "top/ok.txt", content: "fine" },
        { name: "../escape.txt", content: "escaped" },
        { name: "top/../../escape2.txt", content: "escaped" },
      ]),
    );
    await expect(extractZip(zipPath, out, () => true)).rejects.toThrow(
      "Unsafe zip entry.",
    );
    expect(await readFile(path.join(out, "top/ok.txt"), "utf8")).toBe("fine");
    await expect(stat(path.join(root, "escape.txt"))).rejects.toThrow();
    await expect(stat(path.join(root, "escape2.txt"))).rejects.toThrow();
  });

  it("rejects backslash entries instead of joining them as separators", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "backslash.zip");
    await writeFile(
      zipPath,
      buildStoredZip([
        { name: "..\\escape.txt", content: "escaped" },
        { name: "top\\lib\\index.js", content: "escaped" },
      ]),
    );
    await expect(extractZip(zipPath, out, () => true)).rejects.toThrow(
      "Unsafe zip entry.",
    );
    await expect(stat(path.join(root, "escape.txt"))).rejects.toThrow();
  });

  it("rejects drive-prefixed entries", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "drive.zip");
    await writeFile(
      zipPath,
      buildStoredZip([{ name: "C:/evil.txt", content: "escaped" }]),
    );
    await expect(extractZip(zipPath, out, () => true)).rejects.toThrow(
      "Unsafe zip entry.",
    );
    await expect(stat(path.join(root, "evil.txt"))).rejects.toThrow();
  });
});
