import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { isPathWithinRoot } from "./local-models-storage.js";

const MAX_SEGMENT_LENGTH = 160;
const MAX_PRESERVED_EXT_LENGTH = 24;

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

/** Splits a sanitized filename into stem + extension for truncation/numbering. */
export function splitFilenameStemAndExt(safeFilename: string): {
  readonly stem: string;
  readonly ext: string;
} {
  const dot = safeFilename.lastIndexOf(".");
  if (dot <= 0 || dot === safeFilename.length - 1) {
    return { stem: safeFilename, ext: "" };
  }
  return {
    stem: safeFilename.slice(0, dot),
    ext: safeFilename.slice(dot),
  };
}

/** Sanitizes a single folder or file name segment for cross-platform safety. */
export function sanitizeFolderSegment(raw: string): string {
  const cleaned = [...raw]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return ch !== "/" && ch !== "\\" && code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .replaceAll(/[<>:"|?*]/g, "_")
    .replace(/^[ .]+|[ .]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "";
  }
  const stem = cleaned.split(".")[0]?.toUpperCase() ?? "";
  const guarded = WINDOWS_RESERVED_NAMES.has(stem) ? `_${cleaned}` : cleaned;
  if (guarded.length <= MAX_SEGMENT_LENGTH) {
    return guarded;
  }
  // Preserve the trailing extension when truncating so long filenames never
  // chop off `.xlsx` or turn `...a.exe.txt` into `...a.exe`.
  const { ext, stem: fileStem } = splitFilenameStemAndExt(guarded);
  if (ext && ext.length <= MAX_PRESERVED_EXT_LENGTH && fileStem) {
    const maxStem = Math.max(1, MAX_SEGMENT_LENGTH - ext.length);
    const truncatedStem = fileStem.slice(0, maxStem).replace(/[ .]+$/, "");
    if (truncatedStem) {
      return `${truncatedStem}${ext}`;
    }
  }
  return guarded.slice(0, MAX_SEGMENT_LENGTH).replace(/[ .]+$/, "");
}

/**
 * Atomically places `stagingPath` inside `realDir` under `safeFilename` (or
 * `stem (N).ext`) without overwriting an existing file. Uses `fs.link` +
 * `fs.unlink` (falling back to `COPYFILE_EXCL` across filesystems) so
 * concurrent downloads never race on `lstat` + `rename`.
 */
export async function placeFileWithoutClobber(
  stagingPath: string,
  realDir: string,
  safeFilename: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const { stem, ext } = splitFilenameStemAndExt(safeFilename);
  for (let index = 0; index < 10_000; index += 1) {
    const candidateName =
      index === 0 ? safeFilename : `${stem} (${index})${ext}`;
    const candidatePath = path.join(realDir, candidateName);
    if (!isPathWithinRoot(realDir, candidatePath, platform)) {
      throw new Error("INVALID_PATH");
    }
    try {
      await fs.link(stagingPath, candidatePath);
      await fs.rm(stagingPath, { force: true });
      return candidatePath;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        continue;
      }
      if (
        code === "EXDEV" ||
        code === "EPERM" ||
        code === "ENOTSUP" ||
        code === "EACCES"
      ) {
        try {
          await fs.copyFile(
            stagingPath,
            candidatePath,
            fsConstants.COPYFILE_EXCL,
          );
          await fs.rm(stagingPath, { force: true });
          return candidatePath;
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException)?.code === "EEXIST") {
            continue;
          }
          throw copyError;
        }
      }
      throw error;
    }
  }
  throw new Error("TOO_MANY_COPIES");
}

/**
 * Streams an HTTP `Response` body to `destPath` with `0o600` permissions while
 * enforcing a strict `maxBytes` ceiling. Throws `ARCHIVE_TOO_LARGE` if the
 * `Content-Length` header or streamed byte count exceeds `maxBytes`.
 */
export async function writeBoundedResponseToFile(
  response: Response,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("ARCHIVE_TOO_LARGE");
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error("ARCHIVE_TOO_LARGE");
    await fs.writeFile(destPath, buf, { mode: 0o600 });
    return;
  }
  const handle = await fs.open(destPath, "w", 0o600);
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("ARCHIVE_TOO_LARGE");
      }
      let written = 0;
      while (written < value.byteLength) {
        const result = await handle.write(
          value,
          written,
          value.byteLength - written,
        );
        written += result.bytesWritten;
      }
    }
  } finally {
    reader.releaseLock();
    await handle.close();
  }
}
