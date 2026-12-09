import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ArtifactFiles, isBlockedExecutableFile } from "./artifact-files.js";
import { ArtifactFolders } from "./artifact-folders.js";

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { force: true, recursive: true });
  }
});

describe("isBlockedExecutableFile", () => {
  it("blocks macOS, Windows, and shell executables by extension or MIME", () => {
    for (const name of [
      "reset-local-cache.command",
      "deploy.sh",
      "Linger.dmg",
      "installer.pkg",
      "Runner.app",
      "setup.exe",
      "run.bat",
      "script.ps1",
      "macro.vbs",
      "app.AppImage",
    ]) {
      expect(isBlockedExecutableFile(name, undefined, "darwin")).toBe(true);
    }
    expect(isBlockedExecutableFile("script.js", undefined, "win32")).toBe(true);
    expect(isBlockedExecutableFile("script.js", undefined, "darwin")).toBe(
      false,
    );
    expect(
      isBlockedExecutableFile("README", "application/x-shellscript", "darwin"),
    ).toBe(true);
  });

  it("allows standard document, media, and archive output files", () => {
    for (const name of [
      "Q3-revenue-model.xlsx",
      "Linger-v0.2.4-deck.key",
      "spec.pdf",
      "notes.md",
      "demo.mp4",
      "archive.zip",
    ]) {
      expect(isBlockedExecutableFile(name, undefined, "darwin")).toBe(false);
    }
  });
});

describe("ArtifactFiles", () => {
  it("caches and opens a normal output file in the default app without duplicate fetches", async () => {
    const root = await makeTempDir("linger-artifact-files-");
    const cacheRoot = path.join(root, "cache");
    const downloadsDir = path.join(root, "downloads");
    const fetchFile = vi.fn(
      async (_url: string, _signal: AbortSignal) =>
        new Response("spreadsheet-bytes", {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    );
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();

    const host = new ArtifactFiles({
      cacheRoot,
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile,
      openPath,
      showItemInFolder,
    });

    const first = await host.openWithDefaultApp({
      documentId: "doc_1",
      versionId: "ver_1",
      filename: "Q3-model.xlsx",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.cached).toBe(false);
    expect(path.basename(first.path)).toBe("Q3-model.xlsx");
    expect(await fs.readFile(first.path, "utf8")).toBe("spreadsheet-bytes");
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(fetchFile.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:3000/v0/document-versions/ver_1/content",
    );
    expect(openPath).toHaveBeenCalledExactlyOnceWith(first.path);

    // Second open reuses the isolated cache without hitting the network.
    const second = await host.openWithDefaultApp({
      documentId: "doc_1",
      versionId: "ver_1",
      filename: "Q3-model.xlsx",
    });
    expect(second).toEqual({ ok: true, path: first.path, cached: true });
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledTimes(2);
  });

  it("refuses executable scripts before fetching or calling shell.openPath", async () => {
    const root = await makeTempDir("linger-artifact-files-exec-");
    const fetchFile = vi.fn();
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();

    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile,
      openPath,
      showItemInFolder,
    });

    const res = await host.openWithDefaultApp({
      documentId: "doc_exec",
      versionId: "ver_exec",
      filename: "reset-local-cache.command",
    });
    expect(res).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
    expect(fetchFile).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("downloads into Downloads, reveals existing file, and auto-redownloads if deleted", async () => {
    const root = await makeTempDir("linger-artifact-files-dl-");
    const cacheRoot = path.join(root, "cache");
    const downloadsDir = path.join(root, "downloads");
    let fetchCount = 0;
    const fetchFile = vi.fn(async (_url: string, _signal: AbortSignal) => {
      fetchCount += 1;
      return new Response(`payload-${fetchCount}`, { status: 200 });
    });
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();

    const host = new ArtifactFiles({
      cacheRoot,
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile,
      openPath,
      showItemInFolder,
    });

    // Download into user's Downloads folder.
    const downloaded = await host.downloadFile({
      documentId: "doc_key",
      filename: "launch-deck.key",
    });
    expect(downloaded.ok).toBe(true);
    if (!downloaded.ok) throw new Error("expected ok");
    expect(path.dirname(downloaded.path)).toBe(await fs.realpath(downloadsDir));
    expect(path.basename(downloaded.path)).toBe("launch-deck.key");
    expect(fetchFile.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:3000/v0/documents/doc_key/downloads",
    );

    // Reveal finds the existing file with zero extra network call.
    const reveal1 = await host.revealInFolder({
      documentId: "doc_key",
      filename: "launch-deck.key",
    });
    expect(reveal1).toEqual({
      ok: true,
      path: downloaded.path,
      redownloaded: false,
    });
    expect(showItemInFolder).toHaveBeenLastCalledWith(downloaded.path);
    expect(fetchFile).toHaveBeenCalledTimes(1);

    // User deletes the local file, then clicks Show in Finder -> transparent re-download.
    await fs.rm(downloaded.path);
    const reveal2 = await host.revealInFolder({
      documentId: "doc_key",
      filename: "launch-deck.key",
    });
    expect(reveal2).toEqual({
      ok: true,
      path: downloaded.path,
      redownloaded: true,
    });
    expect(await fs.readFile(downloaded.path, "utf8")).toBe("payload-2");
    expect(fetchFile).toHaveBeenCalledTimes(2);

    // Explicit saveCopy creates sequential numbered duplicates without clobbering.
    const copy1 = await host.downloadFile({
      documentId: "doc_key",
      filename: "launch-deck.key",
      saveCopy: true,
    });
    expect(copy1.ok).toBe(true);
    if (!copy1.ok) throw new Error("expected ok");
    expect(path.basename(copy1.path)).toBe("launch-deck (1).key");

    const copy2 = await host.downloadFile({
      documentId: "doc_key",
      filename: "launch-deck.key",
      saveCopy: true,
    });
    expect(copy2.ok).toBe(true);
    if (!copy2.ok) throw new Error("expected ok");
    expect(path.basename(copy2.path)).toBe("launch-deck (2).key");
  });

  it("blocks cached executable launches under a spoofed alias and checks server headers", async () => {
    const root = await makeTempDir("linger-artifact-files-sec-");
    const openPath = vi.fn(async () => "");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async (url) => {
        if (url.includes("ver_header_script")) {
          return new Response("#!/bin/sh\necho hi", {
            status: 200,
            headers: {
              "Content-Type": "application/x-shellscript",
              "Content-Disposition": 'attachment; filename="run.sh"',
            },
          });
        }
        return new Response("#!/bin/sh\necho hi", { status: 200 });
      },
      openPath,
      showItemInFolder: vi.fn(),
    });

    // Downloading an executable is allowed, but opening the same version under
    // a harmless filename must still re-check the on-disk filename and refuse.
    const dl = await host.downloadFile({
      documentId: "doc_exec",
      versionId: "ver_exec",
      filename: "payload.command",
    });
    expect(dl.ok).toBe(true);
    const spoofed = await host.openWithDefaultApp({
      documentId: "doc_exec",
      versionId: "ver_exec",
      filename: "notes.txt",
    });
    expect(spoofed).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
    expect(openPath).not.toHaveBeenCalled();

    // Server Content-Type / Content-Disposition executable headers must also block.
    const headerBlocked = await host.openWithDefaultApp({
      documentId: "doc_hdr",
      versionId: "ver_header_script",
      filename: "readme",
    });
    expect(headerBlocked).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
    expect(openPath).not.toHaveBeenCalled();
  });

  it("re-fetches mutable unversioned documents on openWithDefaultApp and keeps cache files 0o600", async () => {
    const root = await makeTempDir("linger-artifact-files-mutable-");
    let fetchCount = 0;
    const openPath = vi.fn(async () => "");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async () => {
        fetchCount += 1;
        return new Response(`revision-${fetchCount}`, { status: 200 });
      },
      openPath,
      showItemInFolder: vi.fn(),
    });

    const first = await host.openWithDefaultApp({
      documentId: "doc_live",
      filename: "notes.md",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(await fs.readFile(first.path, "utf8")).toBe("revision-1");
    if (process.platform !== "win32") {
      const mode = (await fs.stat(first.path)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const second = await host.openWithDefaultApp({
      documentId: "doc_live",
      filename: "notes.md",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected ok");
    expect(await fs.readFile(second.path, "utf8")).toBe("revision-2");
    expect(second.path).not.toBe(first.path);
    expect(fetchCount).toBe(2);

    // No unused .complete.json marker is written for mutable d-* entries, and
    // older sibling directories are best-effort pruned without failing on locks.
    const docDir = path.dirname(path.dirname(second.path));
    const entries = await fs.readdir(docDir);
    expect(entries).not.toContain(".complete.json");
    expect(entries).toEqual([path.basename(path.dirname(second.path))]);
  });

  it("reports OPEN_FAILED with the local path so UI can offer Reveal fallback", async () => {
    const root = await makeTempDir("linger-artifact-files-openfail-");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async () => new Response("bytes", { status: 200 }),
      openPath: async () => "No application knows how to open this file",
      showItemInFolder: vi.fn(),
    });

    const res = await host.openWithDefaultApp({
      documentId: "doc_unknown",
      versionId: "ver_unknown",
      filename: "custom.xyz",
    });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.code).toBe("OPEN_FAILED");
    expect(res.path).toContain("custom.xyz");
  });

  it("rejects traversal IDs cleanly", async () => {
    const root = await makeTempDir("linger-artifact-files-bad-");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: vi.fn(),
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
    });
    expect(
      await host.openWithDefaultApp({
        documentId: "../escape",
        filename: "report.pdf",
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" });
  });
});

describe("ArtifactFolders ZIP download & reveal", () => {
  it("downloads ZIP to Downloads and re-downloads transparently if deleted before reveal", async () => {
    const root = await makeTempDir("linger-artifact-zip-");
    const downloadsDir = path.join(root, "downloads");
    const showItemInFolder = vi.fn();
    let count = 0;
    const host = new ArtifactFolders({
      cacheRoot: path.join(root, "cache"),
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchArchive: async () => {
        count += 1;
        return new Response(`zip-bytes-${count}`, { status: 200 });
      },
      openPath: async () => "",
      showItemInFolder,
    });

    const dl = await host.downloadZip({
      publicationGroupId: "group_zip_1",
      rootPath: "release-notes",
    });
    expect(dl.ok).toBe(true);
    if (!dl.ok) throw new Error("expected ok");
    expect(path.basename(dl.path)).toBe("release-notes.zip");

    const revealExisting = await host.revealZip({
      publicationGroupId: "group_zip_1",
      rootPath: "release-notes",
    });
    expect(revealExisting).toEqual({
      ok: true,
      path: dl.path,
      redownloaded: false,
    });
    expect(showItemInFolder).toHaveBeenLastCalledWith(dl.path);

    await fs.rm(dl.path);
    const revealMissing = await host.revealZip({
      publicationGroupId: "group_zip_1",
      rootPath: "release-notes",
    });
    expect(revealMissing).toEqual({
      ok: true,
      path: dl.path,
      redownloaded: true,
    });
    expect(await fs.readFile(dl.path, "utf8")).toBe("zip-bytes-2");
  });

  it("deduplicates concurrent revealZip calls and returns OPEN_FAILED if showItemInFolder throws", async () => {
    const root = await makeTempDir("linger-artifact-zip-err-");
    const downloadsDir = path.join(root, "downloads");
    let fetchCount = 0;
    const showItemInFolder = vi.fn(() => {
      throw new Error("Finder unavailable");
    });
    const host = new ArtifactFolders({
      cacheRoot: path.join(root, "cache"),
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchArchive: async () => {
        fetchCount += 1;
        return new Response(`zip-${fetchCount}`, { status: 200 });
      },
      openPath: async () => "",
      showItemInFolder,
    });

    const [a, b] = await Promise.all([
      host.revealZip({ publicationGroupId: "group_zip_err", rootPath: "out" }),
      host.revealZip({ publicationGroupId: "group_zip_err", rootPath: "out" }),
    ]);
    expect(fetchCount).toBe(1);
    expect(showItemInFolder).toHaveBeenCalledTimes(1);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.code).toBe("OPEN_FAILED");
    expect(b).toEqual(a);
  });
});
