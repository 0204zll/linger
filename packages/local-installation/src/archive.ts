import { createReadStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { x as extractTar, type ReadEntry } from "tar";
import { extractZip } from "./zip.js";

export interface ExtractArchiveFallbackOptions {
  strip?: number;
  signal?: AbortSignal;
}

function validateTarEntry(
  entry: ReadEntry,
  resolvedDest: string,
  strip: number,
): Error | undefined {
  const rawPath = entry.path;
  if (!rawPath || rawPath.includes("\0")) {
    return new Error(`Unsafe tar archive entry rejected: ${rawPath}`);
  }
  const normalized = rawPath.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").includes("..")
  ) {
    return new Error(`Unsafe tar archive entry rejected: ${rawPath}`);
  }

  const strippedParts = normalized
    .split("/")
    .filter((part) => part.length > 0 && part !== ".")
    .slice(strip);
  const entryTarget = path.resolve(resolvedDest, ...strippedParts);
  const entryRel = path.relative(resolvedDest, entryTarget);
  if (entryRel.startsWith("..") || path.isAbsolute(entryRel)) {
    return new Error(
      `Unsafe tar archive entry escapes destination: ${rawPath}`,
    );
  }

  if (entry.type === "SymbolicLink" || entry.type === "Link") {
    const linkpath = entry.linkpath;
    if (!linkpath || linkpath.includes("\0")) {
      return new Error(`Unsafe tar link entry rejected: ${rawPath}`);
    }
    const normalizedLink = linkpath.replace(/\\/g, "/");
    if (normalizedLink.startsWith("/") || /^[A-Za-z]:/.test(normalizedLink)) {
      return new Error(
        `Unsafe absolute tar link target rejected: ${rawPath} -> ${linkpath}`,
      );
    }
    const resolvedLinkTarget =
      entry.type === "SymbolicLink"
        ? path.resolve(path.dirname(entryTarget), normalizedLink)
        : path.resolve(
            resolvedDest,
            ...normalizedLink
              .split("/")
              .filter((part) => part.length > 0 && part !== ".")
              .slice(strip),
          );
    const linkRel = path.relative(resolvedDest, resolvedLinkTarget);
    if (linkRel.startsWith("..") || path.isAbsolute(linkRel)) {
      return new Error(
        `Unsafe tar link target escapes destination: ${rawPath} -> ${linkpath}`,
      );
    }
  }
  return undefined;
}

// Windows' built-in bsdtar accepts drive-letter paths (C:\...), whereas MSYS
// GNU tar earlier on PATH (Git Bash) treats "C:" as a remote host name.
export function tarCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot =
    env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "tar.exe");
}

/**
 * Pure-Node fallback extractor used when system tar.exe is absent on stripped
 * Windows images or for streaming verified V2 `.tar.zst` bundles without a
 * system `tar` dependency or 1 MB listing buffer limit. Rejects absolute paths,
 * `..` traversal, and symlink/hardlink targets escaping `directory`.
 */
export async function extractArchiveFallback(
  file: string,
  directory: string,
  options: ExtractArchiveFallbackOptions = {},
): Promise<void> {
  const { strip = 0, signal } = options;
  signal?.throwIfAborted();
  const resolvedDest = path.resolve(directory);
  const lower = path.basename(file).toLowerCase();
  if (lower.endsWith(".zip")) {
    await extractZip(
      file,
      resolvedDest,
      () => {
        signal?.throwIfAborted();
        return true;
      },
      { strip, signal },
    );
    return;
  }
  const createSafeTarExtractor = () => {
    let validationError: Error | undefined;
    const extractor = extractTar({
      cwd: resolvedDest,
      strip,
      strict: true,
      preservePaths: false,
      onReadEntry: (entry) => {
        const err = validateTarEntry(entry, resolvedDest, strip);
        if (err) {
          validationError = err;
          extractor.abort(err);
        }
      },
    });
    return {
      extractor,
      throwIfInvalid: () => {
        if (validationError) throw validationError;
      },
    };
  };
  if (lower.endsWith(".tar.zst") || lower.endsWith(".tzst")) {
    const { extractor, throwIfInvalid } = createSafeTarExtractor();
    try {
      await pipeline(
        createReadStream(file, { signal }),
        createZstdDecompress(),
        extractor,
        { signal },
      );
    } catch (error) {
      throwIfInvalid();
      throw error;
    }
    throwIfInvalid();
    return;
  }
  if (
    lower.endsWith(".tar.gz") ||
    lower.endsWith(".tgz") ||
    lower.endsWith(".tar")
  ) {
    const { extractor, throwIfInvalid } = createSafeTarExtractor();
    try {
      await pipeline(createReadStream(file, { signal }), extractor, { signal });
    } catch (error) {
      throwIfInvalid();
      throw error;
    }
    throwIfInvalid();
    return;
  }
  throw new Error(`Unsupported archive format: ${path.basename(file)}`);
}
