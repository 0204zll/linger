import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import type { ArtifactFolderActionResult } from "../shared/api.js";
import {
  placeFileWithoutClobber,
  sanitizeFolderSegment,
  writeBoundedResponseToFile,
} from "./artifact-fs.js";
import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

export { sanitizeFolderSegment };

const inflateRawAsync = promisify(zlib.inflateRaw);

const PUBLICATION_GROUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ARCHIVE_FILES = 64;
const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
// Room for ZIP local headers, data descriptors, central directory, and EOCD so
// a valid 512 MiB Store archive is never rejected by wire framing overhead.
const MAX_ARCHIVE_OVERHEAD_BYTES = 16 * 1024 * 1024;
const MAX_CENTRAL_DIR_BYTES = 4 * 1024 * 1024;
const MAX_PATH_DEPTH = 32;
const DEFAULT_FETCH_TIMEOUT_MS = 120_000;
const COMPLETE_MARKER = ".complete.json";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_DIR_MODE = 0o040000;

// Directory extensions that macOS LaunchServices executes/opens as packages
// instead of browsing inside Finder when passed to shell.openPath.
const MACOS_PACKAGE_EXTENSIONS = new Set([
  ".action",
  ".app",
  ".appex",
  ".bundle",
  ".component",
  ".framework",
  ".kext",
  ".mdimporter",
  ".mpkg",
  ".pkg",
  ".plugin",
  ".prefpane",
  ".qlgenerator",
  ".saver",
  ".scptd",
  ".service",
  ".slidesaver",
  ".systemextension",
  ".workflow",
  ".xpc",
]);

export interface OpenArtifactFolderRequest {
  readonly publicationGroupId: string;
  readonly rootPath: string;
  readonly roomId?: string;
}

export interface ArtifactFoldersHost {
  openFolder(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult>;
  downloadZip?(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult>;
  revealZip?(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult>;
  dispose(): void;
}

export interface ArtifactFoldersOptions {
  readonly cacheRoot: string;
  readonly downloadsDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly resolveServerUrl: () => string | undefined;
  readonly fetchArchive: (
    url: string,
    signal: AbortSignal,
  ) => Promise<Response>;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly showItemInFolder: (targetPath: string) => void;
  readonly fetchTimeoutMs?: number;
}

interface ParsedZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
}

/** Reports whether a directory name looks like an executable macOS bundle. */
export function isMacOsPackageName(folderName: string): boolean {
  const ext = path.posix.extname(folderName).toLowerCase();
  return ext !== "" && MACOS_PACKAGE_EXTENSIONS.has(ext);
}

/** Validates and normalizes a ZIP member path, blocking traversal and escapes. */
export function normalizeSafeZipMemberPath(rawName: string): string | null {
  if (
    !rawName ||
    rawName.includes("\0") ||
    rawName.startsWith("/") ||
    rawName.startsWith("\\")
  ) {
    return null;
  }
  const slashNormalized = rawName.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!slashNormalized) return null;
  const segments = slashNormalized.split("/");
  if (segments.length > MAX_PATH_DEPTH) return null;
  const safeSegments: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return null;
    if (/^[A-Za-z]:/.test(segment)) return null;
    const safe = sanitizeFolderSegment(segment);
    if (!safe) return null;
    safeSegments.push(safe);
  }
  return safeSegments.join("/");
}

interface ZipExtractionLimits {
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
}

interface ZipByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/**
 * Extracts a ZIP archive (Stored or Deflate) into `destDir` using central
 * directory metadata with strict zip-slip, symlink, count, and decompression
 * bomb limits. When every file shares a single top-level directory, that
 * wrapper segment is stripped so `destDir` directly holds the folder contents.
 */
export async function extractSafeZipArchive(
  zipBytes: Uint8Array,
  destDir: string,
  limits: ZipExtractionLimits = {},
): Promise<{
  readonly fileCount: number;
  readonly containsInfoPlist: boolean;
}> {
  const source: ZipByteSource = {
    size: zipBytes.byteLength,
    read: async (offset, length) => {
      if (offset < 0 || length < 0 || offset + length > zipBytes.byteLength) {
        throw new Error("INVALID_ZIP");
      }
      return zipBytes.subarray(offset, offset + length);
    },
  };
  return extractSafeZipFromSource(source, destDir, limits);
}

/**
 * Streams extraction straight from a staged `.zip` file handle using bounded
 * positioned reads so large archives are never double-buffered in RAM.
 */
export async function extractSafeZipArchiveFromFile(
  zipFilePath: string,
  destDir: string,
  limits: ZipExtractionLimits = {},
): Promise<{
  readonly fileCount: number;
  readonly containsInfoPlist: boolean;
}> {
  const handle = await fs.open(zipFilePath, "r");
  try {
    const stats = await handle.stat();
    const source: ZipByteSource = {
      size: stats.size,
      read: async (offset, length) => {
        if (offset < 0 || length < 0 || offset + length > stats.size) {
          throw new Error("INVALID_ZIP");
        }
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(
            buffer,
            filled,
            length - filled,
            offset + filled,
          );
          if (bytesRead === 0) {
            throw new Error("INVALID_ZIP");
          }
          filled += bytesRead;
        }
        return buffer;
      },
    };
    return await extractSafeZipFromSource(source, destDir, limits);
  } finally {
    await handle.close();
  }
}

async function extractSafeZipFromSource(
  source: ZipByteSource,
  destDir: string,
  limits: ZipExtractionLimits = {},
): Promise<{
  readonly fileCount: number;
  readonly containsInfoPlist: boolean;
}> {
  const maxFiles = limits.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_SINGLE_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;

  const entries = await parseZipCentralDirectory(source);
  const fileEntries = entries.filter((entry) => !entry.isDirectory);
  if (fileEntries.length === 0) {
    throw new Error("EMPTY_ARCHIVE");
  }
  if (fileEntries.length > maxFiles) {
    throw new Error("TOO_MANY_FILES");
  }

  const normalizedFiles: Array<{
    readonly entry: ParsedZipEntry;
    readonly relPath: string;
  }> = [];
  for (const entry of fileEntries) {
    const relPath = normalizeSafeZipMemberPath(entry.name);
    if (!relPath) {
      throw new Error("UNSAFE_ARCHIVE_PATH");
    }
    normalizedFiles.push({ entry, relPath });
  }

  // Strip a single shared enclosing directory written by archive streaming.
  const firstTop = normalizedFiles[0]!.relPath.split("/")[0];
  const hasSharedWrapper =
    Boolean(firstTop) &&
    normalizedFiles.every((item) => item.relPath.startsWith(`${firstTop}/`));

  await fs.mkdir(destDir, { recursive: true });
  const realDest = await fs.realpath(destDir);
  const seen = new Set<string>();
  let totalUncompressed = 0;
  let containsInfoPlist = false;

  for (const item of normalizedFiles) {
    const relative = hasSharedWrapper
      ? item.relPath.slice(firstTop!.length + 1)
      : item.relPath;
    if (!relative) {
      throw new Error("UNSAFE_ARCHIVE_PATH");
    }
    const lowerKey = relative.toLowerCase();
    if (seen.has(lowerKey)) {
      throw new Error("DUPLICATE_ARCHIVE_PATH");
    }
    seen.add(lowerKey);
    if (
      lowerKey === "contents/info.plist" ||
      lowerKey.endsWith("/contents/info.plist")
    ) {
      containsInfoPlist = true;
    }

    const { entry } = item;
    if (entry.uncompressedSize > maxFileBytes) {
      throw new Error("FILE_TOO_LARGE");
    }
    if (totalUncompressed + entry.uncompressedSize > maxTotalBytes) {
      throw new Error("ARCHIVE_TOO_LARGE");
    }
    // Bound compressed input per file so a maliciously oversized entry cannot
    // trigger an unbounded single read on a staged archive.
    if (entry.compressedSize > maxFileBytes + MAX_ARCHIVE_OVERHEAD_BYTES) {
      throw new Error("FILE_TOO_LARGE");
    }

    const compressedSlice = await readLocalFileData(source, entry);
    const data = await decompressEntry(
      compressedSlice,
      entry.method,
      entry.uncompressedSize,
      Math.min(maxFileBytes, maxTotalBytes - totalUncompressed),
    );
    totalUncompressed += data.byteLength;

    const targetPath = path.join(realDest, ...relative.split("/"));
    const parentDir = path.dirname(targetPath);
    await fs.mkdir(parentDir, { recursive: true });
    const realParent = await fs.realpath(parentDir);
    if (!isPathWithinRoot(realDest, realParent, process.platform)) {
      throw new Error("UNSAFE_ARCHIVE_PATH");
    }
    await fs.writeFile(path.join(realParent, path.basename(targetPath)), data, {
      flag: "wx",
      mode: 0o644,
    });
  }

  return { fileCount: normalizedFiles.length, containsInfoPlist };
}

async function parseZipCentralDirectory(
  source: ZipByteSource,
): Promise<ParsedZipEntry[]> {
  if (source.size < 22) {
    throw new Error("INVALID_ZIP");
  }
  const tailStart = Math.max(0, source.size - 65_557);
  const tail = await source.read(tailStart, source.size - tailStart);
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocdLocalOffset = -1;
  for (let offset = tail.byteLength - 22; offset >= 0; offset--) {
    if (tailView.getUint32(offset, true) === EOCD_SIGNATURE) {
      const commentLen = tailView.getUint16(offset + 20, true);
      if (offset + 22 + commentLen === tail.byteLength) {
        eocdLocalOffset = offset;
        break;
      }
    }
  }
  if (eocdLocalOffset < 0) {
    throw new Error("INVALID_ZIP");
  }
  const eocdOffset = tailStart + eocdLocalOffset;

  const totalEntries = tailView.getUint16(eocdLocalOffset + 10, true);
  const centralDirSize = tailView.getUint32(eocdLocalOffset + 12, true);
  const centralDirOffset = tailView.getUint32(eocdLocalOffset + 16, true);
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff ||
    centralDirSize > MAX_CENTRAL_DIR_BYTES ||
    centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new Error("UNSUPPORTED_ZIP");
  }

  const cdBytes = await source.read(centralDirOffset, centralDirSize);
  const view = new DataView(
    cdBytes.buffer,
    cdBytes.byteOffset,
    cdBytes.byteLength,
  );
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ParsedZipEntry[] = [];
  let cursor = 0;
  const end = cdBytes.byteLength;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > end) {
      throw new Error("INVALID_ZIP");
    }
    if (view.getUint32(cursor, true) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("INVALID_ZIP");
    }
    const flags = view.getUint16(cursor + 8, true);
    if ((flags & 0x0001) !== 0) {
      throw new Error("ENCRYPTED_ZIP_UNSUPPORTED");
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLen + extraLen + commentLen > end) {
      throw new Error("INVALID_ZIP");
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error("UNSUPPORTED_ZIP");
    }
    const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      throw new Error("SYMLINK_UNSUPPORTED");
    }
    const name = decoder.decode(
      cdBytes.subarray(cursor + 46, cursor + 46 + nameLen),
    );
    const isDirectory = name.endsWith("/") || unixMode === UNIX_DIR_MODE;
    entries.push({
      compressedSize,
      isDirectory,
      localHeaderOffset,
      method,
      name,
      uncompressedSize,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readLocalFileData(
  source: ZipByteSource,
  entry: ParsedZipEntry,
): Promise<Uint8Array> {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > source.size) {
    throw new Error("INVALID_ZIP");
  }
  const header = await source.read(offset, 30);
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  if (view.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error("INVALID_ZIP");
  }
  const nameLen = view.getUint16(26, true);
  const extraLen = view.getUint16(28, true);
  const dataStart = offset + 30 + nameLen + extraLen;
  if (dataStart + entry.compressedSize > source.size) {
    throw new Error("INVALID_ZIP");
  }
  return source.read(dataStart, entry.compressedSize);
}

async function decompressEntry(
  compressed: Uint8Array,
  method: number,
  expectedUncompressedSize: number,
  maxBytes: number,
): Promise<Uint8Array> {
  if (method === 0) {
    if (compressed.byteLength > maxBytes) {
      throw new Error("FILE_TOO_LARGE");
    }
    if (compressed.byteLength !== expectedUncompressedSize) {
      throw new Error("INVALID_ZIP");
    }
    return compressed;
  }
  if (method === 8) {
    let output: Buffer;
    try {
      // Node requires maxOutputLength >= 1; when earlier entries filled
      // maxTotalBytes and a trailing 0-byte deflated file remains, inflate with
      // limit 1 and reject below if output exceeds maxBytes (0).
      output = await inflateRawAsync(compressed, {
        maxOutputLength: Math.max(1, maxBytes),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error("FILE_TOO_LARGE", { cause: error });
      }
      throw new Error("INVALID_ZIP", { cause: error });
    }
    if (output.byteLength > maxBytes) {
      throw new Error("FILE_TOO_LARGE");
    }
    if (output.byteLength !== expectedUncompressedSize) {
      throw new Error("INVALID_ZIP");
    }
    return output;
  }
  throw new Error("UNSUPPORTED_COMPRESSION");
}

/**
 * Downloads, safely caches, and opens published `artifact_tree` folders inside
 * the OS file manager (Finder / Explorer / xdg-open). All filesystem writes are
 * strictly scoped under `cacheRoot`.
 */
export class ArtifactFolders implements ArtifactFoldersHost {
  readonly #cacheRoot: string;
  readonly #downloadsDir: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #resolveServerUrl: () => string | undefined;
  readonly #fetchArchive: (
    url: string,
    signal: AbortSignal,
  ) => Promise<Response>;
  readonly #openPath: (directoryPath: string) => Promise<string>;
  readonly #openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly #showItemInFolder: (targetPath: string) => void;
  readonly #fetchTimeoutMs: number;
  readonly #inFlight = new Map<string, Promise<ArtifactFolderActionResult>>();
  readonly #inFlightZip = new Map<
    string,
    Promise<ArtifactFolderActionResult>
  >();
  readonly #inFlightRevealZip = new Map<
    string,
    Promise<ArtifactFolderActionResult>
  >();
  readonly #downloadedZips = new Map<string, string>();
  readonly #controllers = new Set<AbortController>();
  #disposed = false;

  constructor(options: ArtifactFoldersOptions) {
    this.#cacheRoot = options.cacheRoot;
    this.#downloadsDir = options.downloadsDir;
    this.#platform = options.platform ?? process.platform;
    this.#resolveServerUrl = options.resolveServerUrl;
    this.#fetchArchive = options.fetchArchive;
    this.#openPath = options.openPath;
    this.#openWithXdg = options.openWithXdg;
    this.#showItemInFolder = options.showItemInFolder;
    this.#fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  }

  dispose(): void {
    this.#disposed = true;
    for (const controller of this.#controllers) {
      controller.abort();
    }
    this.#controllers.clear();
  }

  async openFolder(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    if (this.#disposed) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const groupId = request.publicationGroupId.trim();
    const roomId = request.roomId?.trim();
    if (
      !PUBLICATION_GROUP_ID_PATTERN.test(groupId) ||
      (roomId !== undefined &&
        roomId !== "" &&
        !PUBLICATION_GROUP_ID_PATTERN.test(roomId))
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }

    const existing = this.#inFlight.get(groupId);
    if (existing) return existing;

    const task = this.#openOrDownload(
      groupId,
      request.rootPath,
      roomId || undefined,
    ).finally(() => {
      this.#inFlight.delete(groupId);
    });
    this.#inFlight.set(groupId, task);
    return task;
  }

  async downloadZip(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    if (this.#disposed || !this.#downloadsDir) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const groupId = request.publicationGroupId.trim();
    const roomId = request.roomId?.trim();
    if (
      !PUBLICATION_GROUP_ID_PATTERN.test(groupId) ||
      (roomId !== undefined &&
        roomId !== "" &&
        !PUBLICATION_GROUP_ID_PATTERN.test(roomId))
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    const existing = this.#inFlightZip.get(groupId);
    if (existing) return existing;
    const task = this.#downloadZipImpl(
      groupId,
      request.rootPath,
      roomId || undefined,
    ).finally(() => {
      this.#inFlightZip.delete(groupId);
    });
    this.#inFlightZip.set(groupId, task);
    return task;
  }

  async revealZip(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    if (this.#disposed || !this.#downloadsDir) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const groupId = request.publicationGroupId.trim();
    const roomId = request.roomId?.trim();
    if (
      !PUBLICATION_GROUP_ID_PATTERN.test(groupId) ||
      (roomId !== undefined &&
        roomId !== "" &&
        !PUBLICATION_GROUP_ID_PATTERN.test(roomId))
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    const existing = this.#inFlightRevealZip.get(groupId);
    if (existing) return existing;
    const task = this.#revealZipImpl(groupId, request).finally(() => {
      this.#inFlightRevealZip.delete(groupId);
    });
    this.#inFlightRevealZip.set(groupId, task);
    return task;
  }

  async #revealZipImpl(
    groupId: string,
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    const hadRecord = this.#downloadedZips.has(groupId);
    const existingPath = await this.#verifyDownloadedZip(groupId);
    if (existingPath) {
      return this.#showZipInFolder(existingPath, false);
    }
    if (hadRecord) {
      this.#downloadedZips.delete(groupId);
    }
    const downloaded = await this.downloadZip(request);
    if (!downloaded.ok) return downloaded;
    return this.#showZipInFolder(downloaded.path, hadRecord);
  }

  #showZipInFolder(
    targetPath: string,
    redownloaded: boolean,
  ): ArtifactFolderActionResult {
    try {
      this.#showItemInFolder(targetPath);
      return { ok: true, path: targetPath, redownloaded };
    } catch (error) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async #verifyDownloadedZip(groupId: string): Promise<string | null> {
    const recorded = this.#downloadedZips.get(groupId);
    if (!recorded || !this.#downloadsDir) return null;
    try {
      const realDownloads = await fs.realpath(this.#downloadsDir);
      const stat = await fs.lstat(recorded);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      const realTarget = await fs.realpath(recorded);
      if (!isPathWithinRoot(realDownloads, realTarget, this.#platform)) {
        return null;
      }
      return normalizePlatformPath(realTarget, this.#platform);
    } catch {
      return null;
    }
  }

  async #downloadZipImpl(
    groupId: string,
    rawRootPath: string,
    roomId?: string,
  ): Promise<ArtifactFolderActionResult> {
    const downloadsDir = this.#downloadsDir;
    const serverUrl = this.#resolveServerUrl();
    if (!downloadsDir || !serverUrl) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    let archiveUrl: URL;
    try {
      archiveUrl = new URL(
        `/v0/document-publication-groups/${encodeURIComponent(groupId)}/archive.zip`,
        serverUrl,
      );
      if (roomId) {
        archiveUrl.searchParams.set("room_id", roomId);
      }
    } catch {
      return { ok: false, code: "NOT_AVAILABLE" };
    }

    const safeStem =
      sanitizeFolderSegment(
        path.posix.basename(rawRootPath.replaceAll("\\", "/")),
      ) || groupId;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#fetchTimeoutMs);
    this.#controllers.add(controller);

    let stagingPath: string | undefined;
    try {
      await fs.mkdir(downloadsDir, { recursive: true });
      const realDownloads = await fs.realpath(downloadsDir);
      const runId = crypto.randomUUID();
      stagingPath = path.join(
        realDownloads,
        `.linger-zip-${groupId}-${runId}.tmp`,
      );
      const response = await this.#fetchArchive(
        archiveUrl.href,
        controller.signal,
      );
      if (response.status === 404) {
        return { ok: false, code: "NOT_FOUND" };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "DOWNLOAD_FAILED",
          message: `HTTP ${response.status}`,
        };
      }
      await writeBoundedResponseToFile(
        response,
        stagingPath,
        MAX_TOTAL_BYTES + MAX_ARCHIVE_OVERHEAD_BYTES,
      );
      await fs.chmod(stagingPath, 0o644);
      if (this.#disposed) {
        return { ok: false, code: "CANCELLED" };
      }

      const targetPath = await placeFileWithoutClobber(
        stagingPath,
        realDownloads,
        `${safeStem}.zip`,
        this.#platform,
      );
      const realTarget = await fs.realpath(targetPath);
      if (!isPathWithinRoot(realDownloads, realTarget, this.#platform)) {
        return { ok: false, code: "DOWNLOAD_FAILED" };
      }
      const cleanPath = normalizePlatformPath(realTarget, this.#platform);
      this.#downloadedZips.set(groupId, cleanPath);
      return { ok: true, path: cleanPath };
    } catch (error) {
      if (controller.signal.aborted) {
        return timedOut
          ? {
              ok: false,
              code: "DOWNLOAD_FAILED",
              message: "Archive download timed out",
            }
          : { ok: false, code: "CANCELLED" };
      }
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
      if (stagingPath) {
        await fs.rm(stagingPath, { force: true });
      }
    }
  }

  async #openOrDownload(
    groupId: string,
    rawRootPath: string,
    roomId?: string,
  ): Promise<ArtifactFolderActionResult> {
    const safeName =
      sanitizeFolderSegment(
        path.posix.basename(rawRootPath.replaceAll("\\", "/")),
      ) || groupId;
    await fs.mkdir(this.#cacheRoot, { recursive: true });
    const realCacheRoot = await fs.realpath(this.#cacheRoot);
    const groupDir = path.join(realCacheRoot, groupId);
    const markerPath = path.join(groupDir, COMPLETE_MARKER);

    const cached = await this.#readCompletedCache(
      realCacheRoot,
      groupDir,
      markerPath,
    );
    if (cached) {
      return this.#revealOrOpen(cached.folderPath, cached.revealOnly);
    }

    const serverUrl = this.#resolveServerUrl();
    if (!serverUrl) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    let archiveUrl: URL;
    try {
      archiveUrl = new URL(
        `/v0/document-publication-groups/${encodeURIComponent(groupId)}/archive.zip`,
        serverUrl,
      );
      if (roomId) {
        archiveUrl.searchParams.set("room_id", roomId);
      }
    } catch {
      return { ok: false, code: "NOT_AVAILABLE" };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#fetchTimeoutMs);
    this.#controllers.add(controller);

    const runId = crypto.randomUUID();
    const stagingGroupDir = path.join(
      realCacheRoot,
      `.staging-${groupId}-${runId}`,
    );
    const stagingZipPath = path.join(
      realCacheRoot,
      `.download-${groupId}-${runId}.zip`,
    );
    try {
      const response = await this.#fetchArchive(
        archiveUrl.href,
        controller.signal,
      );
      if (response.status === 404) {
        return { ok: false, code: "NOT_FOUND" };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "DOWNLOAD_FAILED",
          message: `HTTP ${response.status}`,
        };
      }
      await writeBoundedResponseToFile(
        response,
        stagingZipPath,
        MAX_TOTAL_BYTES + MAX_ARCHIVE_OVERHEAD_BYTES,
      );
      clearTimeout(timer);
      const extractedDir = path.join(stagingGroupDir, safeName);
      const { containsInfoPlist } = await extractSafeZipArchiveFromFile(
        stagingZipPath,
        extractedDir,
      );
      if (this.#disposed) {
        await fs.rm(stagingGroupDir, { force: true, recursive: true });
        return { ok: false, code: "CANCELLED" };
      }
      const revealOnly =
        this.#platform === "darwin" &&
        (isMacOsPackageName(safeName) || containsInfoPlist);
      await fs.writeFile(
        path.join(stagingGroupDir, COMPLETE_MARKER),
        JSON.stringify({ folderName: safeName, revealOnly }),
        "utf8",
      );

      await fs.rm(groupDir, { force: true, recursive: true });
      await renameRetrying(stagingGroupDir, groupDir);
      const realFolder = await fs.realpath(path.join(groupDir, safeName));
      if (!isPathWithinRoot(realCacheRoot, realFolder, this.#platform)) {
        return { ok: false, code: "INVALID_ARCHIVE" };
      }
      return this.#revealOrOpen(realFolder, revealOnly);
    } catch (error) {
      await fs.rm(stagingGroupDir, { force: true, recursive: true });
      if (controller.signal.aborted) {
        if (timedOut) {
          return {
            ok: false,
            code: "DOWNLOAD_FAILED",
            message: "Archive download timed out",
          };
        }
        return { ok: false, code: "CANCELLED" };
      }
      const code =
        error instanceof Error &&
        [
          "EMPTY_ARCHIVE",
          "TOO_MANY_FILES",
          "UNSAFE_ARCHIVE_PATH",
          "DUPLICATE_ARCHIVE_PATH",
          "FILE_TOO_LARGE",
          "ARCHIVE_TOO_LARGE",
          "INVALID_ZIP",
          "UNSUPPORTED_ZIP",
          "ENCRYPTED_ZIP_UNSUPPORTED",
          "SYMLINK_UNSUPPORTED",
          "UNSUPPORTED_COMPRESSION",
        ].includes(error.message)
          ? "INVALID_ARCHIVE"
          : "DOWNLOAD_FAILED";
      return {
        ok: false,
        code,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
      await fs.rm(stagingZipPath, { force: true });
    }
  }

  async #readCompletedCache(
    realCacheRoot: string,
    groupDir: string,
    markerPath: string,
  ): Promise<{ folderPath: string; revealOnly: boolean } | null> {
    try {
      const raw = await fs.readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw) as {
        folderName?: unknown;
        revealOnly?: unknown;
      };
      if (typeof parsed.folderName !== "string") return null;
      const safe = sanitizeFolderSegment(parsed.folderName);
      if (!safe || safe !== parsed.folderName) return null;
      const candidate = path.join(groupDir, safe);
      const realFolder = await fs.realpath(candidate);
      if (!isPathWithinRoot(realCacheRoot, realFolder, this.#platform)) {
        return null;
      }
      const stat = await fs.stat(realFolder);
      if (!stat.isDirectory()) return null;
      const revealOnly =
        Boolean(parsed.revealOnly) ||
        (this.#platform === "darwin" && isMacOsPackageName(safe));
      return { folderPath: realFolder, revealOnly };
    } catch {
      return null;
    }
  }

  async #revealOrOpen(
    realFolder: string,
    revealOnly: boolean,
  ): Promise<ArtifactFolderActionResult> {
    const cleanTarget = normalizePlatformPath(realFolder, this.#platform);
    try {
      if (revealOnly) {
        this.#showItemInFolder(cleanTarget);
        return { ok: true, path: cleanTarget };
      }
      if (this.#platform === "linux" && this.#openWithXdg) {
        await this.#openWithXdg(cleanTarget);
        return { ok: true, path: cleanTarget };
      }
      const errMsg = await this.#openPath(cleanTarget);
      if (errMsg) {
        return { ok: false, code: "OPEN_FAILED", message: errMsg };
      }
      return { ok: true, path: cleanTarget };
    } catch (error) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
