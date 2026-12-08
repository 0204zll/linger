import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

import type { ChannelCapabilities } from "../adapter.js";

// Protocol constants aligned with @tencent-weixin/openclaw-weixin v2.4.10.
export const WECHAT_ILINK_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const WECHAT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const ILINK_APP_ID = "bot";
const ILINK_CHANNEL_VERSION = "2.4.10";
const ILINK_CLIENT_VERSION = String((2 << 16) | (4 << 8) | 10);
const ILINK_BOT_AGENT = "Linger/1.0";
export const ILINK_BOT_TYPE = "3";

export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
export const MIN_LONG_POLL_TIMEOUT_MS = 5_000;
export const MAX_LONG_POLL_TIMEOUT_MS = 60_000;
export const DEFAULT_API_TIMEOUT_MS = 15_000;
export const DEFAULT_CONFIG_TIMEOUT_MS = 10_000;
export const DEFAULT_CDN_TIMEOUT_MS = 60_000;
export const QR_POLL_TIMEOUT_MS = 35_000;
export const PAIRING_TTL_MS = 10 * 60_000;
export const STALE_TOKEN_ERRCODE = -14;
export const COOLDOWN_DURATION_MS = 60 * 60 * 1000;
export const TYPING_TICKET_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CONSECUTIVE_FAILURES = 3;
export const RETRY_DELAY_MS = 2_000;
export const BACKOFF_DELAY_MS = 30_000;
export const CONFLICT_BACKOFF_MS = 60_000;
export const MAX_INBOUND_MEDIA_ITEMS = 5;
export const MAX_INBOUND_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_QUOTE_CACHE_ENTRIES = 60;
export const MAX_QUOTE_CACHE_TEXT_CHARS = 3800;

export const MESSAGE_TYPE_USER = 1;
export const MESSAGE_TYPE_BOT = 2;
export const MESSAGE_STATE_FINISH = 2;
export const ITEM_TYPE_TEXT = 1;
export const ITEM_TYPE_IMAGE = 2;
export const ITEM_TYPE_VOICE = 3;
export const ITEM_TYPE_FILE = 4;
export const ITEM_TYPE_VIDEO = 5;
export const UPLOAD_MEDIA_IMAGE = 1;
export const UPLOAD_MEDIA_VIDEO = 2;
export const UPLOAD_MEDIA_FILE = 3;
export const TYPING_START = 1;
export const TYPING_CANCEL = 2;

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);
const ALLOWED_WECHAT_DOMAINS = [
  "weixin.qq.com",
  "wx.qq.com",
  "wechat.com",
] as const;

export const WECHAT_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: 3800,
  supportsTyping: true,
});

export interface WeixinCdnMedia {
  readonly encrypt_query_param?: string;
  readonly aes_key?: string;
  readonly encrypt_type?: number;
  readonly full_url?: string;
}

export interface WeixinPartialText {
  readonly start?: string;
  readonly end?: string;
  readonly startindex?: number;
  readonly endindex?: number;
  readonly quotemd5?: string;
}

export interface WeixinRefMessage {
  readonly message_item?: WeixinMessageItem;
  readonly title?: string;
  readonly svr_id?: string;
  readonly partial_text?: WeixinPartialText;
}

export interface WeixinMessageItem {
  readonly type?: number;
  readonly msg_id?: string;
  readonly ref_msg?: WeixinRefMessage;
  readonly text_item?: { readonly text?: string };
  readonly voice_item?: { readonly text?: string };
  readonly image_item?: {
    readonly media?: WeixinCdnMedia;
    readonly aeskey?: string;
    readonly url?: string;
  };
  readonly file_item?: {
    readonly media?: WeixinCdnMedia;
    readonly file_name?: string;
    readonly len?: string;
  };
  readonly video_item?: {
    readonly media?: WeixinCdnMedia;
    readonly video_size?: number;
  };
}

export interface WeChatPersistedQuoteEntry {
  readonly id: string;
  readonly messageId: string;
}

export interface WeChatQuoteMemoryEntry {
  readonly text?: string;
  readonly messageId?: string;
}

export interface WeChatQuoteReference {
  readonly contextMessageIds?: readonly string[];
  readonly quotedText?: string;
  readonly cacheMissReferenceId?: string;
}

export interface GetUploadUrlResp {
  readonly upload_param?: string;
  readonly upload_full_url?: string;
  readonly ret?: number;
  readonly errcode?: number;
  readonly errmsg?: string;
}

export interface WeixinMessage {
  readonly message_id?: string;
  readonly seq?: number;
  readonly from_user_id?: string;
  readonly to_user_id?: string;
  readonly create_time_ms?: number;
  readonly group_id?: string;
  readonly message_type?: number;
  readonly item_list?: readonly WeixinMessageItem[];
  readonly context_token?: string;
}

export interface GetUpdatesResp {
  readonly ret?: number;
  readonly errcode?: number;
  readonly errmsg?: string;
  readonly msgs?: readonly WeixinMessage[];
  readonly get_updates_buf?: string;
  readonly longpolling_timeout_ms?: number;
}

export interface SendMessageResp {
  readonly message_id?: string;
  readonly ret?: number;
  readonly errcode?: number;
  readonly errmsg?: string;
}

export interface GetConfigResp {
  readonly ret?: number;
  readonly errmsg?: string;
  readonly typing_ticket?: string;
}

export interface QRCodeResp {
  readonly qrcode: string;
  readonly qrcode_img_content: string;
}

export interface QRStatusResp {
  readonly status: string;
  readonly bot_token?: string;
  readonly ilink_bot_id?: string;
  readonly baseurl?: string;
  readonly ilink_user_id?: string;
  readonly redirect_host?: string;
}

function isAllowedWeChatDomain(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  if (!normalized) return false;
  const bare =
    normalized.startsWith("[") && normalized.endsWith("]")
      ? normalized.slice(1, -1)
      : normalized;
  if (isIP(bare) !== 0) return false;
  return ALLOWED_WECHAT_DOMAINS.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`),
  );
}

/**
 * Validates that a dynamic or server-supplied WeChat API/CDN URL points either
 * to an allowlisted Tencent/WeChat HTTPS domain (without userinfo or custom
 * ports) or to the exact origin of the explicitly configured base URL.
 */
export function assertSafeWeChatUrl(
  rawUrl: string,
  allowedOrigin?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Untrusted WeChat URL: malformed URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Untrusted WeChat URL: credentials are not allowed");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Untrusted WeChat URL: unsupported scheme");
  }
  if (
    allowedOrigin &&
    allowedOrigin !== "null" &&
    parsed.origin === allowedOrigin
  ) {
    return parsed.toString();
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Untrusted WeChat URL: https is required");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new Error("Untrusted WeChat URL: non-standard port is not allowed");
  }
  if (!isAllowedWeChatDomain(parsed.hostname)) {
    throw new Error("Untrusted WeChat URL: host is not allowlisted");
  }
  return parsed.toString();
}

type SourceAwareReviver = (
  key: string,
  value: unknown,
  context?: { readonly source?: string },
) => unknown;

/**
 * Preserves 64-bit integer WeChat message IDs as exact strings using the
 * standard JSON.parse reviver source context.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  const reviver: SourceAwareReviver = (key, value, context) => {
    if (
      LOSSLESS_ID_FIELDS.has(key) &&
      typeof value === "number" &&
      context?.source
    ) {
      return context.source;
    }
    return value;
  };
  return JSON.parse(rawText, reviver as Parameters<typeof JSON.parse>[1]) as T;
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

export function buildBaseInfo(): {
  readonly channel_version: string;
  readonly bot_agent: string;
} {
  return {
    channel_version: ILINK_CHANNEL_VERSION,
    bot_agent: ILINK_BOT_AGENT,
  };
}

function buildCommonHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
  };
}

function buildPostHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...buildCommonHeaders(),
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

import { readBoundedBytes } from "@linger/service-kit/channel-bridge";

export class HttpStatusError extends Error {
  readonly status: number;

  constructor(label: string, status: number, body: string) {
    super(`${label} HTTP ${String(status)}: ${body.slice(0, 200)}`);
    this.status = status;
  }
}

const MAX_ILINK_RESPONSE_BYTES = 4 * 1024 * 1024;
const textDecoder = new TextDecoder();

async function readBoundedText(res: Response, label: string): Promise<string> {
  const bytes = await readBoundedBytes(res, MAX_ILINK_RESPONSE_BYTES);
  if (!bytes) {
    throw new Error(
      `${label} response exceeded ${String(MAX_ILINK_RESPONSE_BYTES)} bytes`,
    );
  }
  return textDecoder.decode(bytes);
}

export async function ilinkGet(params: {
  baseUrl: string;
  endpoint: string;
  timeoutMs: number;
  label: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const url = new URL(params.endpoint, ensureTrailingSlash(params.baseUrl));
  const res = await params.fetchImpl(url.toString(), {
    method: "GET",
    headers: buildCommonHeaders(),
    redirect: "error",
    signal: AbortSignal.timeout(params.timeoutMs),
  });
  const raw = await readBoundedText(res, params.label);
  if (!res.ok) throw new HttpStatusError(params.label, res.status, raw);
  return raw;
}

export async function ilinkPost(params: {
  baseUrl: string;
  endpoint: string;
  body: Record<string, unknown>;
  token?: string;
  timeoutMs: number;
  label: string;
  fetchImpl: typeof fetch;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const url = new URL(params.endpoint, ensureTrailingSlash(params.baseUrl));
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
  const signal = params.abortSignal
    ? AbortSignal.any([timeoutSignal, params.abortSignal])
    : timeoutSignal;
  const res = await params.fetchImpl(url.toString(), {
    method: "POST",
    headers: buildPostHeaders(params.token),
    body: JSON.stringify(params.body),
    redirect: "error",
    signal,
  });
  const raw = await readBoundedText(res, params.label);
  if (!res.ok) throw new HttpStatusError(params.label, res.status, raw);
  return raw;
}
