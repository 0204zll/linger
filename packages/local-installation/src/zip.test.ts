import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { extractArchiveFallback } from "./archive.js";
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

  it.each(["../escape.txt", "top/../../escape2.txt"])(
    "rejects parent traversal entry %s with the default strip=0 without writing earlier entries",
    async (badName) => {
      const root = await scratch();
      const out = path.join(root, "out");
      const zipPath = path.join(root, "traversal.zip");
      await writeFile(
        zipPath,
        buildStoredZip([
          { name: "top/ok.txt", content: "fine" },
          { name: badName, content: "escaped" },
        ]),
      );
      await expect(extractZip(zipPath, out, () => true)).rejects.toThrow(
        "Unsafe zip entry.",
      );
      await expect(stat(path.join(out, "top/ok.txt"))).rejects.toThrow();
      await expect(stat(path.join(root, "escape.txt"))).rejects.toThrow();
      await expect(stat(path.join(root, "escape2.txt"))).rejects.toThrow();
    },
  );

  it.each(["..\\escape.txt", "top\\lib\\index.js"])(
    "rejects backslash entry %s instead of joining it as a separator",
    async (badName) => {
      const root = await scratch();
      const out = path.join(root, "out");
      const zipPath = path.join(root, "backslash.zip");
      await writeFile(
        zipPath,
        buildStoredZip([
          { name: "top/ok.txt", content: "fine" },
          { name: badName, content: "escaped" },
        ]),
      );
      await expect(extractZip(zipPath, out, () => true)).rejects.toThrow(
        "Unsafe zip entry.",
      );
      await expect(stat(path.join(out, "top/ok.txt"))).rejects.toThrow();
      await expect(stat(path.join(root, "escape.txt"))).rejects.toThrow();
    },
  );

  it("rejects invalid strip options before touching the archive", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "plain.zip");
    await writeFile(
      zipPath,
      buildStoredZip([{ name: "top/ok.txt", content: "fine" }]),
    );
    for (const strip of [-1, 1.5, Number.NaN]) {
      await expect(
        extractZip(zipPath, out, () => true, { strip }),
      ).rejects.toThrow("Invalid zip strip option.");
    }
    await expect(stat(out)).rejects.toThrow();
  });

  it("rejects out-of-bounds local header offsets and compressed ranges before writing earlier entries", async () => {
    const root = await scratch();
    const baseZip = buildStoredZip([
      { name: "top/ok.txt", content: "fine" },
      { name: "top/second.txt", content: "payload" },
    ]);
    // Locate the second central directory header (0x02014b50).
    const firstCd = baseZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const secondCd = baseZip.indexOf(
      Buffer.from([0x50, 0x4b, 0x01, 0x02]),
      firstCd + 4,
    );
    expect(secondCd).toBeGreaterThan(firstCd);

    // Case 1: local header offset past EOF.
    const badOffsetZip = Buffer.from(baseZip);
    badOffsetZip.writeUInt32LE(badOffsetZip.length + 100, secondCd + 42);
    const badOffsetPath = path.join(root, "bad-offset.zip");
    const out1 = path.join(root, "out1");
    await writeFile(badOffsetPath, badOffsetZip);
    await expect(extractZip(badOffsetPath, out1, () => true)).rejects.toThrow(
      "Invalid zip archive.",
    );
    await expect(stat(path.join(out1, "top/ok.txt"))).rejects.toThrow();

    // Case 2: compressed size extends past EOF.
    const badRangeZip = Buffer.from(baseZip);
    badRangeZip.writeUInt32LE(badRangeZip.length + 50, secondCd + 20);
    const badRangePath = path.join(root, "bad-range.zip");
    const out2 = path.join(root, "out2");
    await writeFile(badRangePath, badRangeZip);
    await expect(extractZip(badRangePath, out2, () => true)).rejects.toThrow(
      "Invalid zip archive.",
    );
    await expect(stat(path.join(out2, "top/ok.txt"))).rejects.toThrow();
  });

  it("aborts before writing in Pass 2 when signal aborts on the final Pass 1 entry", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "two.zip");
    await writeFile(
      zipPath,
      buildStoredZip([
        { name: "top/first.txt", content: "one" },
        { name: "top/second.txt", content: "two" },
      ]),
    );
    const controller = new AbortController();
    const reason = new Error("abort-before-pass-2");
    await expect(
      extractZip(
        zipPath,
        out,
        (entry) => {
          if (entry.name === "top/second.txt") controller.abort(reason);
          return true;
        },
        { signal: controller.signal },
      ),
    ).rejects.toBe(reason);
    await expect(stat(out)).rejects.toThrow();
  });

  it("aborts mid-extraction in extractArchiveFallback after writing starts", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "many.zip");
    const total = 400;
    const entries = Array.from({ length: total }, (_, index) => ({
      name: `top/file-${String(index).padStart(4, "0")}.txt`,
      content: `entry-${index}`,
    }));
    await writeFile(zipPath, buildStoredZip(entries));
    const controller = new AbortController();
    const reason = new Error("abort-mid-write");
    let settled = false;
    const extraction = extractArchiveFallback(zipPath, out, {
      strip: 1,
      signal: controller.signal,
    });
    const observed = extraction.then(
      () => {
        settled = true;
        return { rejected: false as const, error: undefined };
      },
      (error: unknown) => {
        settled = true;
        return { rejected: true as const, error };
      },
    );
    const firstFile = path.join(out, "file-0000.txt");
    while (!settled) {
      try {
        await stat(firstFile);
        controller.abort(reason);
        break;
      } catch {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    const outcome = await observed;
    expect(outcome.rejected).toBe(true);
    const isAbortReason =
      outcome.error === reason ||
      (outcome.error instanceof Error &&
        outcome.error.name === "AbortError" &&
        outcome.error.cause === reason);
    expect(isAbortReason).toBe(true);
    const written = await readdir(out);
    expect(written.length).toBeGreaterThan(0);
    expect(written.length).toBeLessThan(total);
  });

  it("rejects drive-prefixed, ADS colon, absolute, and control-character entries", async () => {
    const cases = [
      "C:/evil.txt",
      "top/file.txt:stream",
      "/etc/passwd",
      "/",
      "top/bad\0name.txt",
    ];
    for (const badName of cases) {
      const root = await scratch();
      const out = path.join(root, "out");
      const zipPath = path.join(root, "bad.zip");
      await writeFile(
        zipPath,
        buildStoredZip([
          { name: "top/ok.txt", content: "fine" },
          { name: badName, content: "escaped" },
        ]),
      );
      await expect(extractZip(zipPath, out, () => true)).rejects.toThrow(
        "Unsafe zip entry.",
      );
      await expect(stat(path.join(out, "top/ok.txt"))).rejects.toThrow();
    }
  });

  it("allows filenames starting with double dots that are not traversal segments", async () => {
    const root = await scratch();
    const out = path.join(root, "out");
    const zipPath = path.join(root, "dotprefix.zip");
    await writeFile(
      zipPath,
      buildStoredZip([{ name: "..notes.txt", content: "legit" }]),
    );
    await extractZip(zipPath, out, () => true);
    expect(await readFile(path.join(out, "..notes.txt"), "utf8")).toBe("legit");
  });
});
