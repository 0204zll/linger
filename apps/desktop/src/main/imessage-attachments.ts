import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { channelIdempotencyKey } from "@linger/service-kit/channel-bridge";

import type { IMsgAttachment, IMsgMessage } from "./imsg-rpc.js";

export interface InboundAttachment {
  readonly path: string;
  readonly filename: string;
  readonly mediaType?: string;
}

export interface StagedAttachment {
  readonly filePath: string;
  readonly cleanup: () => Promise<void>;
}

export const MAX_INBOUND_ATTACHMENTS = 5;
export const MAX_INBOUND_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_OUTBOUND_DOCUMENT_BYTES = 50 * 1024 * 1024;
export const STAGED_CLEANUP_DELAY_MS = 60_000;

const READ_CHUNK_BYTES = 64 * 1024;

const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  "text/markdown": ".md",
  "text/plain": ".txt",
  "text/html": ".html",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export function sanitizeFilename(raw: string, mediaType?: string): string {
  const base = Array.from(path.basename(raw.replace(/\\/g, "/")), (char) => {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || '/:*?"<>|'.includes(char)) return "_";
    return char;
  })
    .join("")
    .trim();
  let name = base && base !== "." && base !== ".." ? base : "document";
  if (!path.extname(name) && mediaType) {
    const ext = MEDIA_TYPE_EXTENSIONS[mediaType.toLowerCase()];
    if (ext) name += ext;
  }
  if (name.length <= 180) return name;
  const ext = path.extname(name);
  return ext && ext.length <= 16
    ? `${name.slice(0, 180 - ext.length)}${ext}`
    : name.slice(0, 180);
}

export function inboundAttachments(
  attachments: readonly IMsgAttachment[] | undefined,
): InboundAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  const out: InboundAttachment[] = [];
  for (const item of attachments) {
    if (item.missing || item.is_sticker) continue;
    const filePath = item.original_path?.trim();
    if (!filePath) continue;
    const rawName =
      item.transfer_name?.trim() ||
      item.filename?.trim() ||
      path.basename(filePath);
    const mediaType = item.mime_type?.trim() || undefined;
    out.push({
      path: filePath,
      filename: sanitizeFilename(rawName, mediaType),
      ...(mediaType ? { mediaType } : {}),
    });
    if (out.length >= MAX_INBOUND_ATTACHMENTS) break;
  }
  return out;
}

// Replaying one Messages row posts its Message once.
export function inboundIdempotencyKey(message: IMsgMessage): string {
  const id = message.guid ? message.guid : `rowid-${String(message.id)}`;
  return channelIdempotencyKey("imessage", id);
}

// Each inbound attachment upload gets its own deterministic idempotency key.
export function inboundAttachmentIdempotencyKey(
  message: IMsgMessage,
  index: number,
): string {
  const id = message.guid ? message.guid : `rowid-${String(message.id)}`;
  return channelIdempotencyKey("imessage-att", `${id}:${String(index)}`);
}

export function maskHandle(handle: string): string {
  return handle.length <= 4 ? "***" : `***${handle.slice(-2)}`;
}

/**
 * Builds an attachment reader restricted strictly to regular non-symlink files
 * inside Apple Messages' Attachments directory, using bounded fd reads to
 * prevent symlink traversal and TOCTOU size bypass under Full Disk Access.
 */
export function createSafeAttachmentReader(
  attachmentsRoot = path.join(
    os.homedir(),
    "Library",
    "Messages",
    "Attachments",
  ),
): (filePath: string, maxBytes: number) => Promise<Uint8Array | undefined> {
  return async (
    filePath: string,
    maxBytes: number,
  ): Promise<Uint8Array | undefined> => {
    try {
      const rootReal = await realpath(attachmentsRoot);
      const linfo = await lstat(filePath);
      if (linfo.isSymbolicLink() || !linfo.isFile()) return undefined;
      const targetReal = await realpath(filePath);
      const prefix = rootReal.endsWith(path.sep)
        ? rootReal
        : `${rootReal}${path.sep}`;
      if (!targetReal.startsWith(prefix)) return undefined;

      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const handle = await open(targetReal, openFlags);
      try {
        const finfo = await handle.stat();
        if (
          !finfo.isFile() ||
          finfo.dev !== linfo.dev ||
          finfo.ino !== linfo.ino ||
          finfo.size <= 0 ||
          finfo.size > maxBytes
        ) {
          return undefined;
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        const scratch = Buffer.allocUnsafe(
          Math.min(READ_CHUNK_BYTES, maxBytes + 1),
        );
        for (;;) {
          const { bytesRead } = await handle.read(
            scratch,
            0,
            scratch.length,
            null,
          );
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > maxBytes) return undefined;
          chunks.push(new Uint8Array(scratch.subarray(0, bytesRead)));
        }
        if (total === 0) return undefined;
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return out;
      } finally {
        await handle.close();
      }
    } catch {
      return undefined;
    }
  };
}

export const defaultReadAttachment = createSafeAttachmentReader();

export async function defaultStageAttachment(
  filename: string,
  bytes: Uint8Array,
): Promise<StagedAttachment> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-imsg-"));
  const filePath = path.join(dir, filename);
  await writeFile(filePath, bytes, { mode: 0o600 });
  return {
    filePath,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
