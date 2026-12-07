import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yazl from "yazl";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ArtifactFolders,
  extractSafeZipArchive,
  extractSafeZipArchiveFromFile,
  isMacOsPackageName,
  normalizeSafeZipMemberPath,
  sanitizeFolderSegment,
} from "./artifact-folders.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-artifact-dir-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { force: true, recursive: true });
  }
});

async function buildZip(
  entries: Array<{
    name: string;
    content: string | Buffer;
    compress?: boolean;
    mode?: number;
  }>,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      const buf =
        typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : entry.content;
      zip.addBuffer(buf, entry.name, {
        compress: entry.compress ?? true,
        mode: entry.mode ?? 0o100644,
      });
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on("error", reject);
    zip.outputStream.on("end", () =>
      resolve(new Uint8Array(Buffer.concat(chunks))),
    );
    zip.end();
  });
}

/** Mutates a stored entry name in a single-entry ZIP to craft malicious paths. */
function buildRawZipWithEntryName(
  name: string,
  payload: string,
  mode = 0o100644,
): Uint8Array {
  const nameBuf = Buffer.from(name, "utf8");
  const dataBuf = Buffer.from(payload, "utf8");
  const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(dataBuf.length, 18);
  local.writeUInt32LE(dataBuf.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);
  dataBuf.copy(local, 30 + nameBuf.length);

  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(dataBuf.length, 20);
  central.writeUInt32LE(dataBuf.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE((mode << 16) >>> 0, 38);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length, 16);

  return new Uint8Array(Buffer.concat([local, central, eocd]));
}

describe("ArtifactFolders", () => {
  it("sanitizes folder segments and detects macOS executable package suffixes", () => {
    expect(sanitizeFolderSegment("linger-test-map-v3.8")).toBe(
      "linger-test-map-v3.8",
    );
    expect(sanitizeFolderSegment("CON")).toBe("_CON");
    expect(sanitizeFolderSegment("bad:name*?.md")).toBe("bad_name__.md");
    expect(isMacOsPackageName("evil.app")).toBe(true);
    expect(isMacOsPackageName("notes.bundle")).toBe(true);
    expect(isMacOsPackageName("linger-test-map-v3.8")).toBe(false);
    expect(normalizeSafeZipMemberPath("../secret.txt")).toBeNull();
    expect(normalizeSafeZipMemberPath("C:/windows/cmd.exe")).toBeNull();
    expect(normalizeSafeZipMemberPath("dir/sub/00-index.md")).toBe(
      "dir/sub/00-index.md",
    );
  });

  it("downloads, extracts stripping shared wrapper, opens folder, and reuses completed cache", async () => {
    const cacheRoot = await makeTempDir();
    const archive = await buildZip([
      {
        name: "linger-test-map-v3.8/00-index.md",
        content: "# Index\nAll 10 docs.",
      },
      {
        name: "linger-test-map-v3.8/sub/01-install.md",
        content: "Install steps.",
        compress: false,
      },
    ]);
    const fetchArchive = vi.fn(
      async (_url: string, _signal: AbortSignal) =>
        new Response(Buffer.from(archive), {
          headers: { "content-type": "application/zip" },
          status: 200,
        }),
    );
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const host = new ArtifactFolders({
      cacheRoot,
      fetchArchive,
      openPath,
      platform: "darwin",
      resolveServerUrl: () => "https://teamhub.example.test",
      showItemInFolder,
    });

    const first = await host.openFolder({
      publicationGroupId: "document_publication_group_abc123",
      roomId: "room_42",
      rootPath: "linger-test-map-v3.8",
    });
    expect(first.ok).toBe(true);
    expect(fetchArchive).toHaveBeenCalledOnce();
    expect(fetchArchive.mock.calls[0]?.[0]).toBe(
      "https://teamhub.example.test/v0/document-publication-groups/document_publication_group_abc123/archive.zip?room_id=room_42",
    );
    expect(openPath).toHaveBeenCalledOnce();
    expect(showItemInFolder).not.toHaveBeenCalled();

    if (first.ok) {
      expect(
        await fs.readFile(path.join(first.path, "00-index.md"), "utf8"),
      ).toContain("All 10 docs.");
      expect(
        await fs.readFile(
          path.join(first.path, "sub", "01-install.md"),
          "utf8",
        ),
      ).toBe("Install steps.");
    }

    // Second open hits local cache without re-fetching.
    const second = await host.openFolder({
      publicationGroupId: "document_publication_group_abc123",
      roomId: "room_42",
      rootPath: "linger-test-map-v3.8",
    });
    expect(second).toEqual(first);
    expect(fetchArchive).toHaveBeenCalledOnce();
    expect(openPath).toHaveBeenCalledTimes(2);
  });

  it("reveals macOS package-named folders in parent instead of calling openPath", async () => {
    const cacheRoot = await makeTempDir();
    const archive = await buildZip([
      { name: "payload.app/readme.txt", content: "hello" },
    ]);
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const host = new ArtifactFolders({
      cacheRoot,
      fetchArchive: async () =>
        new Response(Buffer.from(archive), { status: 200 }),
      openPath,
      platform: "darwin",
      resolveServerUrl: () => "https://teamhub.example.test",
      showItemInFolder,
    });

    const result = await host.openFolder({
      publicationGroupId: "document_publication_group_bundle",
      rootPath: "payload.app",
    });
    expect(result.ok).toBe(true);
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).toHaveBeenCalledOnce();
  });

  it("rejects zip-slip traversal, symlinks, and oversized payloads", async () => {
    const dest1 = await makeTempDir();
    await expect(
      extractSafeZipArchive(
        buildRawZipWithEntryName("../escape.txt", "x"),
        dest1,
      ),
    ).rejects.toThrow("UNSAFE_ARCHIVE_PATH");

    const dest2 = await makeTempDir();
    await expect(
      extractSafeZipArchive(
        buildRawZipWithEntryName("link.txt", "/etc/passwd", 0o120777),
        dest2,
      ),
    ).rejects.toThrow("SYMLINK_UNSUPPORTED");

    const dest3 = await makeTempDir();
    const big = await buildZip([
      { name: "big.txt", content: "a".repeat(2048) },
    ]);
    await expect(
      extractSafeZipArchive(big, dest3, { maxFileBytes: 1024 }),
    ).rejects.toThrow("FILE_TOO_LARGE");
  });

  it("rejects invalid group IDs and cancels in-flight downloads on dispose", async () => {
    const cacheRoot = await makeTempDir();
    let aborted = false;
    let signalReady: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      signalReady = resolve;
    });
    const host = new ArtifactFolders({
      cacheRoot,
      fetchArchive: (_url, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
          signalReady?.();
        }),
      openPath: async () => "",
      resolveServerUrl: () => "https://teamhub.example.test",
      showItemInFolder: () => undefined,
    });

    expect(
      await host.openFolder({
        publicationGroupId: "../evil",
        rootPath: "docs",
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });

    const pending = host.openFolder({
      publicationGroupId: "document_publication_group_inflight",
      rootPath: "docs",
    });
    await waiting;
    host.dispose();
    expect(await pending).toEqual({ code: "CANCELLED", ok: false });
    expect(aborted).toBe(true);
  });

  it("reports DOWNLOAD_FAILED instead of CANCELLED when a download times out", async () => {
    const cacheRoot = await makeTempDir();
    const host = new ArtifactFolders({
      cacheRoot,
      fetchArchive: (_url, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("timed out")),
          );
        }),
      fetchTimeoutMs: 25,
      openPath: async () => "",
      resolveServerUrl: () => "https://teamhub.example.test",
      showItemInFolder: () => undefined,
    });

    const result = await host.openFolder({
      publicationGroupId: "document_publication_group_timeout",
      rootPath: "slow-folder",
    });
    expect(result).toMatchObject({ code: "DOWNLOAD_FAILED", ok: false });
  });

  it("allows a trailing 0-byte deflated file at the exact maxTotalBytes boundary and verifies uncompressed size", async () => {
    const archive = await buildZip([
      { compress: true, content: "1234567890", name: "pack/full.txt" },
      { compress: true, content: "", name: "pack/empty.txt" },
    ]);
    const dest = await makeTempDir();
    const extracted = await extractSafeZipArchive(archive, dest, {
      maxTotalBytes: 10,
    });
    expect(extracted.fileCount).toBe(2);
    expect(await fs.readFile(path.join(dest, "empty.txt"), "utf8")).toBe("");

    // Also validate positioned file-handle extraction matches in-memory bytes.
    const zipPath = path.join(await makeTempDir(), "staged.zip");
    await fs.writeFile(zipPath, archive);
    const destFromFile = await makeTempDir();
    const fromFile = await extractSafeZipArchiveFromFile(
      zipPath,
      destFromFile,
      { maxTotalBytes: 10 },
    );
    expect(fromFile.fileCount).toBe(2);

    // Corrupt the central-directory uncompressedSize field so it disagrees with inflated bytes.
    const tampered = new Uint8Array(archive);
    const view = new DataView(tampered.buffer);
    let cdPos = -1;
    for (let i = 0; i <= tampered.byteLength - 4; i++) {
      if (view.getUint32(i, true) === 0x02014b50) {
        cdPos = i;
        break;
      }
    }
    expect(cdPos).toBeGreaterThan(-1);
    view.setUint32(cdPos + 24, 9, true);
    await expect(
      extractSafeZipArchive(tampered, await makeTempDir(), {
        maxTotalBytes: 10,
      }),
    ).rejects.toThrow("INVALID_ZIP");
  });

  it("rejects truncated mid-stream ZIP responses without caching or leaking staging files", async () => {
    const full = await buildZip([
      { content: "alpha", name: "docs/a.md" },
      { content: "beta", name: "docs/b.md" },
    ]);
    const truncated = full.subarray(0, full.byteLength - 32);
    const cacheRoot = await makeTempDir();
    const host = new ArtifactFolders({
      cacheRoot,
      fetchArchive: async () =>
        new Response(Buffer.from(truncated), { status: 200 }),
      openPath: async () => "",
      resolveServerUrl: () => "https://teamhub.example.test",
      showItemInFolder: () => undefined,
    });

    const result = await host.openFolder({
      publicationGroupId: "document_publication_group_truncated",
      rootPath: "docs",
    });
    expect(result).toMatchObject({ code: "INVALID_ARCHIVE", ok: false });
    expect(await fs.readdir(cacheRoot)).toEqual([]);
  });
});
