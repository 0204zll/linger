import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

import { readBoundedBytes } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type {
  InboundChannelAttachment,
  OutboundChannelMedia,
} from "../adapter.js";
import {
  assertSafeWeChatUrl,
  buildBaseInfo,
  COOLDOWN_DURATION_MS,
  DEFAULT_API_TIMEOUT_MS,
  DEFAULT_CDN_TIMEOUT_MS,
  ilinkPost,
  ITEM_TYPE_FILE,
  ITEM_TYPE_IMAGE,
  ITEM_TYPE_VIDEO,
  MAX_INBOUND_MEDIA_BYTES,
  STALE_TOKEN_ERRCODE,
  UPLOAD_MEDIA_FILE,
  UPLOAD_MEDIA_IMAGE,
  UPLOAD_MEDIA_VIDEO,
  WECHAT_CDN_BASE_URL,
  type GetUploadUrlResp,
  type WeixinCdnMedia,
  type WeixinMessageItem,
} from "./wechat-ilink-protocol.js";

function encryptAesEcb(plaintext: Uint8Array, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function decryptAesEcb(ciphertext: Uint8Array, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/**
 * Parses WeChat CDNMedia.aes_key (either base64(16 raw bytes) or
 * base64(32 ASCII hex chars)) or hex image_item.aeskey into a 16-byte Buffer.
 */
function parseWeChatAesKey(
  base64Key?: string,
  hexKey?: string,
): Buffer | undefined {
  if (hexKey && /^[0-9a-fA-F]{32}$/.test(hexKey.trim())) {
    return Buffer.from(hexKey.trim(), "hex");
  }
  const trimmed = base64Key?.trim();
  if (
    !trimmed ||
    trimmed.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
  ) {
    return undefined;
  }
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length === 16) return decoded;
  if (
    decoded.length === 32 &&
    /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))
  ) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  return undefined;
}

function sniffImageFormat(bytes: Uint8Array): { ext: string; mime: string } {
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ext: ".png", mime: "image/png" };
  }
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return { ext: ".gif", mime: "image/gif" };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45
  ) {
    return { ext: ".webp", mime: "image/webp" };
  }
  return { ext: ".jpg", mime: "image/jpeg" };
}

export interface DownloadWeChatMediaOptions {
  readonly bindingId: string;
  readonly allowedOrigin: string;
  readonly item: WeixinMessageItem;
  readonly imageOrdinal: number;
  readonly logger: JsonLogger;
  readonly fetchImpl: typeof fetch;
}

/** Downloads, validates, and AES-ECB-decrypts one inbound WeChat media item. */
export async function downloadWeChatMediaItem(
  options: DownloadWeChatMediaOptions,
): Promise<InboundChannelAttachment | undefined> {
  const { item } = options;
  let media: WeixinCdnMedia | undefined;
  let hexKey: string | undefined;
  let directUrl: string | undefined;
  let defaultName: string;
  let mediaType: string | undefined;

  if (item.type === ITEM_TYPE_IMAGE && item.image_item) {
    media = item.image_item.media;
    hexKey = item.image_item.aeskey;
    directUrl = item.image_item.url;
    defaultName = "image.jpg";
    mediaType = "image/jpeg";
  } else if (item.type === ITEM_TYPE_FILE && item.file_item) {
    media = item.file_item.media;
    defaultName = item.file_item.file_name?.trim() || "file.bin";
  } else if (item.type === ITEM_TYPE_VIDEO && item.video_item) {
    media = item.video_item.media;
    defaultName = "video.mp4";
    mediaType = "video/mp4";
  } else {
    return undefined;
  }

  const expectsEncryption = Boolean(
    media?.aes_key?.trim() || hexKey?.trim() || media?.encrypt_type === 1,
  );
  const aesKey = parseWeChatAesKey(media?.aes_key, hexKey);
  if (expectsEncryption && !aesKey) {
    options.logger.log("warn", "channels.wechat_invalid_media_key", {
      binding_id: options.bindingId,
      item_type: item.type,
    });
    return undefined;
  }

  const rawDownloadUrl =
    media?.full_url?.trim() ||
    (media?.encrypt_query_param
      ? `${WECHAT_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`
      : directUrl?.trim());
  if (!rawDownloadUrl) return undefined;

  let downloadUrl: string;
  try {
    downloadUrl = assertSafeWeChatUrl(rawDownloadUrl, options.allowedOrigin);
  } catch {
    options.logger.log("warn", "channels.wechat_untrusted_media_url", {
      binding_id: options.bindingId,
      item_type: item.type,
    });
    return undefined;
  }

  try {
    const res = await options.fetchImpl(downloadUrl, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_CDN_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const rawBytes = await readBoundedBytes(res, MAX_INBOUND_MEDIA_BYTES);
    if (!rawBytes || rawBytes.byteLength === 0) {
      return undefined;
    }
    const plain = aesKey
      ? new Uint8Array(decryptAesEcb(rawBytes, aesKey))
      : rawBytes;
    let filename = defaultName;
    if (item.type === ITEM_TYPE_IMAGE) {
      const sniffed = sniffImageFormat(plain);
      filename = `image-${String(options.imageOrdinal)}${sniffed.ext}`;
      mediaType = sniffed.mime;
    }
    return {
      filename,
      ...(mediaType ? { mediaType } : {}),
      bytes: plain,
    };
  } catch (err) {
    options.logger.log("warn", "channels.wechat_inbound_media_failed", {
      binding_id: options.bindingId,
      item_type: item.type,
      error: String(err),
    });
    return undefined;
  }
}

export interface UploadWeChatMediaOptions {
  readonly bindingId: string;
  readonly baseUrl: string;
  readonly allowedOrigin: string;
  readonly botToken: string;
  readonly remoteUserId: string;
  readonly media: OutboundChannelMedia;
  readonly logger: JsonLogger;
  readonly fetchImpl: typeof fetch;
}

export interface WeChatUploadedMedia {
  readonly ok: true;
  readonly item: Record<string, unknown>;
}

export interface WeChatUploadMediaFailure {
  readonly ok: false;
  readonly retryable: boolean;
  readonly errorCode: string;
  readonly runtimeStatus?: "cooldown" | "conflict";
  readonly cooldownSec?: number;
  readonly staleToken?: boolean;
}

export type WeChatMediaUploadResult =
  | WeChatUploadedMedia
  | WeChatUploadMediaFailure;

/** Requests a CDN upload slot, encrypts the payload with AES-128-ECB, and uploads it. */
export async function uploadWeChatMediaToCdn(
  options: UploadWeChatMediaOptions,
): Promise<WeChatMediaUploadResult> {
  const { media } = options;
  const mime = (media.mediaType ?? "").toLowerCase();
  const isImage = mime.startsWith("image/");
  const isVideo = mime.startsWith("video/");
  const uploadMediaType = isImage
    ? UPLOAD_MEDIA_IMAGE
    : isVideo
      ? UPLOAD_MEDIA_VIDEO
      : UPLOAD_MEDIA_FILE;
  const rawsize = media.bytes.byteLength;
  const rawfilemd5 = createHash("md5").update(media.bytes).digest("hex");
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = randomBytes(16).toString("hex");
  const aeskey = randomBytes(16);
  const aeskeyHex = aeskey.toString("hex");

  const uploadUrlRaw = await ilinkPost({
    baseUrl: options.baseUrl,
    endpoint: "ilink/bot/getuploadurl",
    body: {
      filekey,
      media_type: uploadMediaType,
      to_user_id: options.remoteUserId,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskeyHex,
      base_info: buildBaseInfo(),
    },
    token: options.botToken,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    label: "getUploadUrl",
    fetchImpl: options.fetchImpl,
  });
  const uploadResp = JSON.parse(uploadUrlRaw) as GetUploadUrlResp;
  if (
    uploadResp.errcode === STALE_TOKEN_ERRCODE ||
    uploadResp.ret === STALE_TOKEN_ERRCODE
  ) {
    return {
      ok: false,
      retryable: false,
      staleToken: true,
      errorCode: "WECHAT_SESSION_COOLDOWN",
      runtimeStatus: "cooldown",
      cooldownSec: Math.ceil(COOLDOWN_DURATION_MS / 1000),
    };
  }
  if (
    (uploadResp.ret !== undefined && uploadResp.ret !== 0) ||
    (uploadResp.errcode !== undefined && uploadResp.errcode !== 0)
  ) {
    return {
      ok: false,
      retryable: false,
      errorCode: "WECHAT_UPLOAD_URL_REJECTED",
    };
  }
  const rawCdnUrl =
    uploadResp.upload_full_url?.trim() ||
    (uploadResp.upload_param
      ? `${WECHAT_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : undefined);
  if (!rawCdnUrl) {
    return {
      ok: false,
      retryable: false,
      errorCode: "WECHAT_CDN_UPLOAD_URL_MISSING",
    };
  }
  let cdnUrl: string;
  try {
    cdnUrl = assertSafeWeChatUrl(rawCdnUrl, options.allowedOrigin);
  } catch {
    options.logger.log("warn", "channels.wechat_untrusted_upload_url", {
      binding_id: options.bindingId,
    });
    return {
      ok: false,
      retryable: false,
      errorCode: "WECHAT_UNTRUSTED_CDN_URL",
    };
  }

  const ciphertext = encryptAesEcb(media.bytes, aeskey);
  const cdnRes = await options.fetchImpl(cdnUrl, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(ciphertext),
    redirect: "error",
    signal: AbortSignal.timeout(DEFAULT_CDN_TIMEOUT_MS),
  });
  if (!cdnRes.ok) {
    await cdnRes.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      retryable: cdnRes.status >= 500,
      errorCode: "WECHAT_CDN_UPLOAD_FAILED",
    };
  }
  const downloadParam = cdnRes.headers.get("x-encrypted-param")?.trim();
  await cdnRes.body?.cancel().catch(() => undefined);
  if (!downloadParam) {
    return {
      ok: false,
      retryable: false,
      errorCode: "WECHAT_CDN_PARAM_MISSING",
    };
  }

  const mediaRef = {
    encrypt_query_param: downloadParam,
    aes_key: Buffer.from(aeskeyHex).toString("base64"),
    encrypt_type: 1,
  };
  const item = isImage
    ? {
        type: ITEM_TYPE_IMAGE,
        image_item: { media: mediaRef, mid_size: filesize },
      }
    : isVideo
      ? {
          type: ITEM_TYPE_VIDEO,
          video_item: { media: mediaRef, video_size: filesize },
        }
      : {
          type: ITEM_TYPE_FILE,
          file_item: {
            media: mediaRef,
            file_name: media.filename,
            len: String(rawsize),
          },
        };
  return { ok: true, item };
}
