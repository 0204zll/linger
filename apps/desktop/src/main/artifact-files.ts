import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";
import { sleep } from "@linger/service-kit";
import {
  isBlockedExecutableFile,
  parseContentDispositionFilename,
} from "@linger/service-kit/executable-artifact";

import type {
  ArtifactFileActionResult,
  ArtifactFileRequest,
  DownloadArtifactFileRequest,
} from "../shared/api.js";
import {
  placeFileWithoutClobber,
  sanitizeFolderSegment,
  writeBoundedResponseToFile,
} from "./artifact-fs.js";
import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

export { isBlockedExecutableFile };

const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ARTIFACT_FILE_BYTES = 512 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 120_000;
const MAX_ACCEPTED_RETRIES = 5;
const COMPLETE_MARKER = ".complete.json";

export interface ArtifactFilesHost {
  openWithDefaultApp(
    request: ArtifactFileRequest,
  ): Promise<ArtifactFileActionResult>;
  downloadFile(
    request: DownloadArtifactFileRequest,
  ): Promise<ArtifactFileActionResult>;
  revealInFolder(
    request: ArtifactFileRequest,
  ): Promise<ArtifactFileActionResult>;
  dispose(): void;
}

export interface ArtifactFilesOptions {
  readonly cacheRoot: string;
  readonly downloadsDir: string;
  readonly platform?: NodeJS.Platform;
  readonly resolveServerUrl: () => string | undefined;
  readonly fetchFile: (url: string, signal: AbortSignal) => Promise<Response>;
  readonly openPath: (filePath: string) => Promise<string>;
  readonly openWithXdg?: (filePath: string) => Promise<void>;
  readonly showItemInFolder: (targetPath: string) => void;
  readonly fetchTimeoutMs?: number;
}

interface ValidatedArtifactFileRequest {
  readonly documentId: string;
  readonly versionId?: string;
  readonly safeFilename: string;
  readonly mediaType?: string;
  readonly key: string;
}

function artifactCacheKey(documentId: string, versionId?: string): string {
  return versionId ? `v-${versionId}` : `d-${documentId}`;
}

async function isExistingRegularFile(
  filePath: string,
  allowedRoot: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  try {
    const lstat = await fs.lstat(filePath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
    const real = await fs.realpath(filePath);
    if (!isPathWithinRoot(allowedRoot, real, platform)) return null;
    return real;
  } catch {
    return null;
  }
}

function retryDelayMs(response: Response, attempt: number): number {
  const raw = Number(response.headers.get("retry-after"));
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(3000, Math.max(200, Math.round(raw * 1000)));
  }
  return Math.min(2000, 250 * (attempt + 1));
}

/**
 * Manages desktop-only single-file output operations:
 * - Isolated caching & OS default-app launch (`openWithDefaultApp`) with a
 *   strict executable/script blocklist enforced against request metadata,
 *   server response headers, and final on-disk filenames.
 * - Direct atomic non-clobbering downloads to the user's Downloads folder
 *   (`downloadFile`).
 * - Verified Reveal in Finder / Explorer (`revealInFolder`) that checks local
 *   existence first and transparently re-downloads if the file was moved or
 *   deleted.
 */
export class ArtifactFiles implements ArtifactFilesHost {
  readonly #cacheRoot: string;
  readonly #downloadsDir: string;
  readonly #platform: NodeJS.Platform;
  readonly #resolveServerUrl: () => string | undefined;
  readonly #fetchFile: (url: string, signal: AbortSignal) => Promise<Response>;
  readonly #openPath: (filePath: string) => Promise<string>;
  readonly #openWithXdg?: (filePath: string) => Promise<void>;
  readonly #showItemInFolder: (targetPath: string) => void;
  readonly #fetchTimeoutMs: number;
  readonly #downloadedPaths = new Map<string, string>();
  readonly #inFlightOpen = new Map<string, Promise<ArtifactFileActionResult>>();
  readonly #inFlightDownload = new Map<
    string,
    Promise<ArtifactFileActionResult>
  >();
  readonly #inFlightReveal = new Map<
    string,
    Promise<ArtifactFileActionResult>
  >();
  readonly #controllers = new Set<AbortController>();
  #disposed = false;

  constructor(options: ArtifactFilesOptions) {
    this.#cacheRoot = options.cacheRoot;
    this.#downloadsDir = options.downloadsDir;
    this.#platform = options.platform ?? process.platform;
    this.#resolveServerUrl = options.resolveServerUrl;
    this.#fetchFile = options.fetchFile;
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

  async openWithDefaultApp(
    request: ArtifactFileRequest,
  ): Promise<ArtifactFileActionResult> {
    if (this.#disposed) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const validated = this.#validateRequest(request);
    if (!validated) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    if (
      isBlockedExecutableFile(
        validated.safeFilename,
        validated.mediaType,
        this.#platform,
      )
    ) {
      return { ok: false, code: "EXECUTABLE_BLOCKED" };
    }

    const existing = this.#inFlightOpen.get(validated.key);
    if (existing) return existing;

    const task = this.#openDefaultImpl(validated).finally(() => {
      this.#inFlightOpen.delete(validated.key);
    });
    this.#inFlightOpen.set(validated.key, task);
    return task;
  }

  async downloadFile(
    request: DownloadArtifactFileRequest,
  ): Promise<ArtifactFileActionResult> {
    if (this.#disposed) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const validated = this.#validateRequest(request);
    if (!validated) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    const saveCopy = Boolean(request.saveCopy);
    if (saveCopy) {
      return this.#downloadToDownloadsDir(validated);
    }
    const existing = this.#inFlightDownload.get(validated.key);
    if (existing) return existing;
    const task = this.#downloadToDownloadsDir(validated).finally(() => {
      this.#inFlightDownload.delete(validated.key);
    });
    this.#inFlightDownload.set(validated.key, task);
    return task;
  }

  async revealInFolder(
    request: ArtifactFileRequest,
  ): Promise<ArtifactFileActionResult> {
    if (this.#disposed) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const validated = this.#validateRequest(request);
    if (!validated) {
      return { ok: false, code: "INVALID_REQUEST" };
    }

    const existing = this.#inFlightReveal.get(validated.key);
    if (existing) return existing;

    const task = this.#revealImpl(validated).finally(() => {
      this.#inFlightReveal.delete(validated.key);
    });
    this.#inFlightReveal.set(validated.key, task);
    return task;
  }

  #validateRequest(
    request: ArtifactFileRequest,
  ): ValidatedArtifactFileRequest | null {
    const documentId = request.documentId.trim();
    const versionId = request.versionId?.trim() || undefined;
    if (
      !ARTIFACT_ID_PATTERN.test(documentId) ||
      (versionId !== undefined && !ARTIFACT_ID_PATTERN.test(versionId))
    ) {
      return null;
    }
    const rawLeaf = path.posix.basename(request.filename.replaceAll("\\", "/"));
    const safeFilename = sanitizeFolderSegment(rawLeaf) || documentId;
    const mediaType = request.mediaType?.trim() || undefined;
    return {
      documentId,
      ...(versionId ? { versionId } : {}),
      safeFilename,
      ...(mediaType ? { mediaType } : {}),
      key: artifactCacheKey(documentId, versionId),
    };
  }

  #resolveDownloadUrl(documentId: string, versionId?: string): URL | null {
    const serverUrl = this.#resolveServerUrl();
    if (!serverUrl) return null;
    try {
      const pathname = versionId
        ? `/v0/document-versions/${encodeURIComponent(versionId)}/content`
        : `/v0/documents/${encodeURIComponent(documentId)}/downloads`;
      return new URL(pathname, serverUrl);
    } catch {
      return null;
    }
  }

  async #openDefaultImpl(
    validated: ValidatedArtifactFileRequest,
  ): Promise<ArtifactFileActionResult> {
    const isImmutableVersion = Boolean(validated.versionId);

    // 1. For immutable document versions, prefer an existing verified user
    //    download so the user views the same copy without redundant transfers.
    //    Re-check the on-disk filename against the executable blocklist so a
    //    previously downloaded executable cannot be launched under a safe alias.
    if (isImmutableVersion) {
      const downloadedPath = await this.#resolveVerifiedDownloadedPath(
        validated.key,
      );
      if (downloadedPath) {
        if (
          isBlockedExecutableFile(
            path.basename(downloadedPath),
            validated.mediaType,
            this.#platform,
          )
        ) {
          return { ok: false, code: "EXECUTABLE_BLOCKED" };
        }
        return this.#launchDefaultApp(downloadedPath, true);
      }
    }

    let realCacheRoot: string;
    try {
      await fs.mkdir(this.#cacheRoot, { recursive: true });
      realCacheRoot = await fs.realpath(this.#cacheRoot);
    } catch (error) {
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    const entryDir = path.join(realCacheRoot, validated.key);
    const markerPath = path.join(entryDir, COMPLETE_MARKER);

    // 2. Check the isolated artifact-files cache for immutable versions only.
    //    Mutable unversioned documents always fetch fresh so edits are visible.
    if (isImmutableVersion) {
      const cachedPath = await this.#readCompletedCache(
        realCacheRoot,
        entryDir,
        markerPath,
      );
      if (cachedPath) {
        if (
          isBlockedExecutableFile(
            path.basename(cachedPath),
            validated.mediaType,
            this.#platform,
          )
        ) {
          return { ok: false, code: "EXECUTABLE_BLOCKED" };
        }
        return this.#launchDefaultApp(cachedPath, true);
      }
    }

    // 3. Download atomically into the isolated cache (keeping 0o600 private perms).
    const url = this.#resolveDownloadUrl(
      validated.documentId,
      validated.versionId,
    );
    if (!url) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const runId = crypto.randomUUID();
    const stagingDir = path.join(
      realCacheRoot,
      `.staging-${validated.key}-${runId}`,
    );
    const stagingFile = path.join(stagingDir, validated.safeFilename);
    try {
      await fs.mkdir(stagingDir, { recursive: true });
      const fetched = await this.#fetchToFile(url.href, stagingFile, {
        rejectExecutables: true,
        requestFilename: validated.safeFilename,
        requestMediaType: validated.mediaType,
      });
      if (!fetched.ok) {
        await fs.rm(stagingDir, { force: true, recursive: true });
        return fetched;
      }
      if (this.#disposed) {
        await fs.rm(stagingDir, { force: true, recursive: true });
        return { ok: false, code: "CANCELLED" };
      }

      let finalTargetDir: string;
      if (isImmutableVersion) {
        await fs.writeFile(
          path.join(stagingDir, COMPLETE_MARKER),
          JSON.stringify({ filename: validated.safeFilename }),
          { encoding: "utf8", mode: 0o600 },
        );
        await fs.rm(entryDir, { force: true, recursive: true });
        await renameRetrying(stagingDir, entryDir);
        finalTargetDir = entryDir;
      } else {
        // For mutable unversioned opens, isolate each open in its own runId
        // directory so an external app holding an open file lock on Windows
        // (EBUSY/EPERM) or macOS never blocks re-opening the latest copy.
        await fs.mkdir(entryDir, { recursive: true });
        finalTargetDir = path.join(entryDir, runId);
        await renameRetrying(stagingDir, finalTargetDir);
        await this.#pruneOlderMutableCopies(entryDir, runId);
      }

      const finalPath = await isExistingRegularFile(
        path.join(finalTargetDir, validated.safeFilename),
        realCacheRoot,
        this.#platform,
      );
      if (!finalPath) {
        return { ok: false, code: "DOWNLOAD_FAILED" };
      }
      if (
        isBlockedExecutableFile(
          path.basename(finalPath),
          fetched.contentType ?? validated.mediaType,
          this.#platform,
        )
      ) {
        await fs.rm(finalTargetDir, { force: true, recursive: true });
        return { ok: false, code: "EXECUTABLE_BLOCKED" };
      }
      return this.#launchDefaultApp(finalPath, false);
    } catch (error) {
      await fs.rm(stagingDir, { force: true, recursive: true });
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async #downloadToDownloadsDir(
    validated: ValidatedArtifactFileRequest,
  ): Promise<ArtifactFileActionResult> {
    const url = this.#resolveDownloadUrl(
      validated.documentId,
      validated.versionId,
    );
    if (!url) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    let stagingPath: string | undefined;
    try {
      await fs.mkdir(this.#downloadsDir, { recursive: true });
      const realDownloadsDir = await fs.realpath(this.#downloadsDir);
      const runId = crypto.randomUUID();
      stagingPath = path.join(
        realDownloadsDir,
        `.linger-download-${runId}.tmp`,
      );
      const fetched = await this.#fetchToFile(url.href, stagingPath);
      if (!fetched.ok) {
        return fetched;
      }
      await fs.chmod(stagingPath, 0o644);
      if (this.#disposed) {
        return { ok: false, code: "CANCELLED" };
      }

      const targetPath = await placeFileWithoutClobber(
        stagingPath,
        realDownloadsDir,
        validated.safeFilename,
        this.#platform,
      );
      const realTarget = await isExistingRegularFile(
        targetPath,
        realDownloadsDir,
        this.#platform,
      );
      if (!realTarget) {
        return { ok: false, code: "DOWNLOAD_FAILED" };
      }
      const stat = await fs.stat(realTarget);
      const cleanPath = normalizePlatformPath(realTarget, this.#platform);
      this.#downloadedPaths.set(validated.key, cleanPath);
      return {
        ok: true,
        path: cleanPath,
        sizeBytes: stat.size,
      };
    } catch (error) {
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (stagingPath) {
        await fs.rm(stagingPath, { force: true });
      }
    }
  }

  async #revealImpl(
    validated: ValidatedArtifactFileRequest,
  ): Promise<ArtifactFileActionResult> {
    const hadRecordedDownload = this.#downloadedPaths.has(validated.key);
    const verifiedDownloaded = await this.#resolveVerifiedDownloadedPath(
      validated.key,
    );
    if (verifiedDownloaded) {
      return this.#revealFile(verifiedDownloaded, false);
    }

    // The user previously downloaded this file, then moved or deleted it:
    // transparently re-download to Downloads and reveal the fresh copy.
    if (hadRecordedDownload) {
      this.#downloadedPaths.delete(validated.key);
      const redownloaded = await this.#downloadToDownloadsDir(validated);
      if (!redownloaded.ok) return redownloaded;
      return this.#revealFile(redownloaded.path, true);
    }

    // Fall back to a valid isolated cache entry for immutable versions.
    if (validated.versionId) {
      try {
        const realCacheRoot = await fs.realpath(this.#cacheRoot);
        const entryDir = path.join(realCacheRoot, validated.key);
        const cachedPath = await this.#readCompletedCache(
          realCacheRoot,
          entryDir,
          path.join(entryDir, COMPLETE_MARKER),
        );
        if (cachedPath) {
          return this.#revealFile(cachedPath, false);
        }
      } catch {
        // Cache directory does not exist yet; proceed to download cleanly.
      }
    }

    // Never downloaded yet (e.g. triggered from right-click menu): download
    // into Downloads and reveal.
    const downloaded = await this.#downloadToDownloadsDir(validated);
    if (!downloaded.ok) return downloaded;
    return this.#revealFile(downloaded.path, false);
  }

  async #resolveVerifiedDownloadedPath(key: string): Promise<string | null> {
    const recorded = this.#downloadedPaths.get(key);
    if (!recorded) return null;
    try {
      const realDownloadsDir = await fs.realpath(this.#downloadsDir);
      return await isExistingRegularFile(
        recorded,
        realDownloadsDir,
        this.#platform,
      );
    } catch {
      return null;
    }
  }

  async #pruneOlderMutableCopies(
    entryDir: string,
    keepRunId: string,
  ): Promise<void> {
    try {
      const siblings = await fs.readdir(entryDir);
      for (const sibling of siblings) {
        if (sibling === keepRunId) continue;
        await fs
          .rm(path.join(entryDir, sibling), { force: true, recursive: true })
          .catch(() => undefined);
      }
    } catch {
      // Best-effort cleanup; ignore directory read or lock errors (EBUSY/EPERM).
    }
  }

  async #readCompletedCache(
    realCacheRoot: string,
    entryDir: string,
    markerPath: string,
  ): Promise<string | null> {
    try {
      const raw = await fs.readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw) as { filename?: unknown };
      if (typeof parsed.filename !== "string") return null;
      const safe = sanitizeFolderSegment(parsed.filename);
      if (!safe || safe !== parsed.filename) return null;
      return await isExistingRegularFile(
        path.join(entryDir, safe),
        realCacheRoot,
        this.#platform,
      );
    } catch {
      return null;
    }
  }

  async #fetchToFile(
    url: string,
    destPath: string,
    options?: {
      readonly rejectExecutables?: boolean;
      readonly requestFilename?: string;
      readonly requestMediaType?: string;
    },
  ): Promise<
    | { readonly ok: true; readonly contentType?: string }
    | Extract<ArtifactFileActionResult, { readonly ok: false }>
  > {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#fetchTimeoutMs);
    this.#controllers.add(controller);

    try {
      for (let attempt = 0; attempt <= MAX_ACCEPTED_RETRIES; attempt += 1) {
        const response = await this.#fetchFile(url, controller.signal);
        if (response.status === 202 && attempt < MAX_ACCEPTED_RETRIES) {
          await response.body?.cancel();
          await sleep(retryDelayMs(response, attempt), controller.signal);
          continue;
        }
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
        const responseContentType =
          response.headers.get("content-type") ?? undefined;
        if (options?.rejectExecutables) {
          const cdFilename = parseContentDispositionFilename(
            response.headers.get("content-disposition"),
          );
          const effectiveFilename = cdFilename ?? options.requestFilename ?? "";
          if (
            isBlockedExecutableFile(
              effectiveFilename,
              responseContentType ?? options.requestMediaType,
              this.#platform,
            ) ||
            (options.requestFilename &&
              isBlockedExecutableFile(
                options.requestFilename,
                responseContentType,
                this.#platform,
              ))
          ) {
            await response.body?.cancel();
            return { ok: false, code: "EXECUTABLE_BLOCKED" };
          }
        }
        await writeBoundedResponseToFile(
          response,
          destPath,
          MAX_ARTIFACT_FILE_BYTES,
        );
        return {
          ok: true,
          ...(responseContentType ? { contentType: responseContentType } : {}),
        };
      }
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: "Download pending",
      };
    } catch (error) {
      if (controller.signal.aborted) {
        if (timedOut) {
          return {
            ok: false,
            code: "DOWNLOAD_FAILED",
            message: "File download timed out",
          };
        }
        return { ok: false, code: "CANCELLED" };
      }
      if (error instanceof Error && error.message === "ARCHIVE_TOO_LARGE") {
        return { ok: false, code: "FILE_TOO_LARGE" };
      }
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
    }
  }

  async #launchDefaultApp(
    realFilePath: string,
    cached: boolean,
  ): Promise<ArtifactFileActionResult> {
    const cleanTarget = normalizePlatformPath(realFilePath, this.#platform);
    try {
      if (this.#platform === "linux" && this.#openWithXdg) {
        await this.#openWithXdg(cleanTarget);
        return { ok: true, path: cleanTarget, cached };
      }
      const errMsg = await this.#openPath(cleanTarget);
      if (errMsg) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: errMsg,
          path: cleanTarget,
        };
      }
      return { ok: true, path: cleanTarget, cached };
    } catch (error) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
        path: cleanTarget,
      };
    }
  }

  #revealFile(
    realFilePath: string,
    redownloaded: boolean,
  ): ArtifactFileActionResult {
    const cleanTarget = normalizePlatformPath(realFilePath, this.#platform);
    try {
      this.#showItemInFolder(cleanTarget);
      return { ok: true, path: cleanTarget, redownloaded };
    } catch (error) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
        path: cleanTarget,
      };
    }
  }
}
