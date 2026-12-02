import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";

const inflate = promisify(inflateRaw);

export interface ZipEntry {
  name: string;
  directory: boolean;
  size: number;
}
export interface ExtractZipOptions {
  strip?: number;
  signal?: AbortSignal;
}
interface PlannedZipEntry {
  readonly target: string;
  readonly directory: boolean;
  readonly method: number;
  readonly size: number;
  readonly start: number;
  readonly compressed: number;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function resolveZipTarget(
  name: string,
  strip: number,
  resolvedDest: string,
): string | undefined {
  // Windows joins "\" as a path separator, ":" introduces drive letters or
  // NTFS alternate data streams, and control characters can break paths.
  if (
    !name ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.includes(":") ||
    hasControlChar(name)
  )
    throw new Error("Unsafe zip entry.");
  const normalized = name.replace(/\/+$/, "");
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".."))
    throw new Error("Unsafe zip entry.");
  const kept = strip > 0 ? parts.slice(strip) : parts;
  if (!kept.length) return undefined;
  const target = path.resolve(resolvedDest, ...kept);
  const relative = path.relative(resolvedDest, target);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith("../") ||
    path.isAbsolute(relative)
  )
    throw new Error("Unsafe zip entry.");
  return target;
}
/**
 * Minimal reader for verified release zips (Go and Node for Windows): stored
 * and deflated entries only, no ZIP64 and no encryption. The caller has already
 * checked the archive digest, so entry CRCs add nothing here. Every entry is
 * validated against path traversal and archive bounds before any file is
 * written to disk.
 */
export async function extractZip(
  file: string,
  directory: string,
  accept: (entry: ZipEntry) => boolean,
  options: ExtractZipOptions = {},
): Promise<void> {
  const strip = options.strip ?? 0;
  if (!Number.isInteger(strip) || strip < 0)
    throw new Error("Invalid zip strip option.");
  const signal = options.signal;
  signal?.throwIfAborted();
  const resolvedDest = path.resolve(directory);
  const data = await readFile(file, { signal });
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 65_557); at--)
    if (data.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  if (end < 0) throw new Error("Invalid zip archive.");
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff)
    throw new Error("Unsupported zip archive.");
  const planned: PlannedZipEntry[] = [];
  for (let index = 0; index < count; index++) {
    signal?.throwIfAborted();
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50)
      throw new Error("Invalid zip archive.");
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const compressed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + commentLength > data.length)
      throw new Error("Invalid zip archive.");
    const name = data.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    const directoryEntry = name.endsWith("/");
    if (
      !accept({
        name: name.replace(/\/$/, ""),
        directory: directoryEntry,
        size,
      })
    )
      return;
    const target = resolveZipTarget(name, strip, resolvedDest);
    if (!target) continue;
    if (directoryEntry) {
      planned.push({
        target,
        directory: true,
        method,
        size,
        start: 0,
        compressed: 0,
      });
      continue;
    }
    if (flags & 1 || (method !== 0 && method !== 8))
      throw new Error("Unsupported zip archive.");
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50)
      throw new Error("Invalid zip archive.");
    const start =
      local +
      30 +
      data.readUInt16LE(local + 26) +
      data.readUInt16LE(local + 28);
    if (start + compressed > data.length)
      throw new Error("Invalid zip archive.");
    planned.push({
      target,
      directory: false,
      method,
      size,
      start,
      compressed,
    });
  }
  for (const entry of planned) {
    signal?.throwIfAborted();
    if (entry.directory) {
      await mkdir(entry.target, { recursive: true, mode: 0o700 });
      continue;
    }
    const raw = data.subarray(entry.start, entry.start + entry.compressed);
    const contents =
      entry.method === 0
        ? raw
        : await inflate(raw, { maxOutputLength: entry.size || 1 });
    signal?.throwIfAborted();
    if (contents.length !== entry.size) throw new Error("Invalid zip archive.");
    await mkdir(path.dirname(entry.target), { recursive: true, mode: 0o700 });
    await writeFile(entry.target, contents, {
      mode: 0o700,
      flag: "wx",
      signal,
    });
  }
  signal?.throwIfAborted();
}
