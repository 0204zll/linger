import { randomUUID } from "node:crypto";

import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import type {
  AdapterRunContext,
  ChannelAdapter,
  InboundChannelAttachment,
  OutboundChannelMedia,
  OutboundChannelMessage,
  SendOutcome,
  SendPreflight,
} from "../adapter.js";
import {
  downloadWeChatMediaItem,
  uploadWeChatMediaToCdn,
} from "./wechat-ilink-media.js";
import {
  BACKOFF_DELAY_MS,
  buildBaseInfo,
  CONFLICT_BACKOFF_MS,
  COOLDOWN_DURATION_MS,
  DEFAULT_API_TIMEOUT_MS,
  DEFAULT_CONFIG_TIMEOUT_MS,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  HttpStatusError,
  ilinkPost,
  ITEM_TYPE_TEXT,
  MAX_CONSECUTIVE_FAILURES,
  MAX_INBOUND_MEDIA_ITEMS,
  MAX_LONG_POLL_TIMEOUT_MS,
  MAX_QUOTE_CACHE_ENTRIES,
  MAX_QUOTE_CACHE_TEXT_CHARS,
  MESSAGE_STATE_FINISH,
  MESSAGE_TYPE_BOT,
  MESSAGE_TYPE_USER,
  MIN_LONG_POLL_TIMEOUT_MS,
  parseWeixinApiJson,
  RETRY_DELAY_MS,
  STALE_TOKEN_ERRCODE,
  TYPING_CANCEL,
  TYPING_START,
  TYPING_TICKET_TTL_MS,
  WECHAT_CAPABILITIES,
  WECHAT_ILINK_DEFAULT_BASE_URL,
  type GetConfigResp,
  type GetUpdatesResp,
  type SendMessageResp,
  type WeChatPersistedQuoteEntry,
  type WeChatQuoteMemoryEntry,
  type WeixinMessage,
} from "./wechat-ilink-protocol.js";
import {
  extractWeChatInboundText,
  extractWeChatQuoteReference,
  filterWeChatMarkdown,
  findReferenceMessage,
  resolveWeChatMessageId,
} from "./wechat-ilink-text.js";

export {
  assertSafeWeChatUrl,
  parseWeixinApiJson,
  WECHAT_CAPABILITIES,
  WECHAT_CDN_BASE_URL,
  WECHAT_ILINK_DEFAULT_BASE_URL,
  type WeChatPersistedQuoteEntry,
  type WeChatQuoteReference,
} from "./wechat-ilink-protocol.js";
export {
  extractWeChatInboundText,
  extractWeChatQuoteReference,
  filterWeChatMarkdown,
  resolveWeChatPartialQuote,
} from "./wechat-ilink-text.js";
export {
  WeChatPairingManager,
  type WeChatPairingOptions,
} from "./wechat-ilink-pairing.js";

export interface WeChatAdapterOptions {
  readonly bindingId: string;
  readonly botToken: string;
  readonly baseUrl?: string;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialCooldownUntilMs?: number;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
}

/** Runs one WeChat ClawBot iLink long-poll loop and outbound sender. */
export class WeChatClawBotAdapter implements ChannelAdapter {
  readonly provider = "wechat" as const;
  readonly capabilities = WECHAT_CAPABILITIES;

  formatText(markdown: string): string {
    return filterWeChatMarkdown(markdown);
  }

  readonly #bindingId: string;
  readonly #botToken: string;
  readonly #baseUrl: string;
  readonly #allowedOrigin: string;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;

  #remoteUserId: string | undefined;
  #remoteUserIdPersisted: boolean;
  #getUpdatesBuf: string;
  #persistedGetUpdatesBuf: string;
  #lastContextToken: string | undefined;
  #typingTicket: string | undefined;
  #typingTicketFetchedAt = 0;
  #cooldownUntilMs: number;
  #conflictUntilMs = 0;
  #startReady: Promise<void> | undefined;
  readonly #quoteCache = new Map<string, WeChatQuoteMemoryEntry>();

  constructor(options: WeChatAdapterOptions) {
    this.#bindingId = options.bindingId;
    this.#botToken = options.botToken;
    this.#baseUrl = options.baseUrl || WECHAT_ILINK_DEFAULT_BASE_URL;
    this.#allowedOrigin = new URL(this.#baseUrl).origin;
    this.#remoteUserId =
      options.remoteUserId ||
      (typeof options.initialState?.remote_user_id === "string" &&
      options.initialState.remote_user_id.trim()
        ? options.initialState.remote_user_id.trim()
        : undefined);
    this.#remoteUserIdPersisted = Boolean(this.#remoteUserId);
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#getUpdatesBuf =
      typeof options.initialState?.get_updates_buf === "string"
        ? options.initialState.get_updates_buf
        : "";
    this.#persistedGetUpdatesBuf = this.#getUpdatesBuf;
    this.#lastContextToken =
      typeof options.initialState?.last_context_token === "string"
        ? options.initialState.last_context_token
        : undefined;
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;

    // Accept both compact { id, messageId } entries and legacy { id, text, messageId } rows.
    const savedQuotes = options.initialState?.quote_cache;
    if (Array.isArray(savedQuotes)) {
      for (const entry of savedQuotes) {
        if (!entry || typeof entry !== "object") continue;
        const id =
          typeof (entry as { id?: unknown }).id === "string"
            ? (entry as { id: string }).id
            : undefined;
        const text =
          typeof (entry as { text?: unknown }).text === "string"
            ? (entry as { text: string }).text
            : undefined;
        const messageId =
          typeof (entry as { messageId?: unknown }).messageId === "string"
            ? (entry as { messageId: string }).messageId
            : undefined;
        if (id && (messageId || text)) {
          this.#rememberQuote(id, text, messageId);
        }
      }
    }
  }

  canSend(): SendPreflight {
    const remainingMs = this.#cooldownUntilMs - Date.now();
    if (remainingMs > 0) {
      return {
        ok: false,
        errorCode: "WECHAT_SESSION_COOLDOWN",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil(remainingMs / 1000),
      };
    }
    if (this.#conflictUntilMs > Date.now()) {
      return {
        ok: false,
        errorCode: "WECHAT_CONFLICT",
        runtimeStatus: "conflict",
      };
    }
    if (!this.#remoteUserId) {
      return {
        ok: false,
        errorCode: "WECHAT_RECIPIENT_UNKNOWN",
      };
    }
    return { ok: true };
  }

  recordInboundMessageId(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined {
    const cleanId = externalId.trim();
    const cleanMessageId = teamHubMessageId.trim();
    if (!cleanId || !cleanMessageId) return undefined;
    if (!this.#rememberQuote(cleanId, undefined, cleanMessageId)) {
      return undefined;
    }
    return { quote_cache: this.#persistedQuoteCacheSnapshot() };
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    let resolveReady!: () => void;
    this.#startReady = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let notifyStartOk: boolean;
    try {
      notifyStartOk = await this.#notifyBestEffort("ilink/bot/msg/notifystart");
    } finally {
      resolveReady();
    }
    let nextTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS;
    let consecutiveFailures = 0;
    let markedConnected = false;
    let lastReportedErrorCode: string | undefined;

    try {
      while (!ctx.signal.aborted) {
        const remainingCooldown = this.#cooldownUntilMs - Date.now();
        if (remainingCooldown > 0) {
          markedConnected = false;
          await sleep(remainingCooldown, ctx.signal).catch(() => undefined);
          continue;
        }
        const remainingConflict = this.#conflictUntilMs - Date.now();
        if (remainingConflict > 0) {
          markedConnected = false;
          await sleep(remainingConflict, ctx.signal).catch(() => undefined);
          continue;
        }

        try {
          const { resp, timedOut } = await this.#getUpdates(
            nextTimeoutMs,
            ctx.signal,
          );
          if (ctx.signal.aborted) return;
          if (timedOut) {
            if (markedConnected) {
              if (
                this.#getUpdatesBuf &&
                this.#getUpdatesBuf !== this.#persistedGetUpdatesBuf
              ) {
                const saved = await ctx.onStatus({
                  runtimeStatus: "connected",
                  errorCode: null,
                  cooldownUntil: null,
                  adapterStatePatch: { get_updates_buf: this.#getUpdatesBuf },
                });
                if (saved !== false) {
                  this.#persistedGetUpdatesBuf = this.#getUpdatesBuf;
                }
              }
              continue;
            }
            const firstPollAfterHealthyStart =
              consecutiveFailures === 0 && notifyStartOk;
            if (firstPollAfterHealthyStart) {
              const saved = await ctx.onStatus({
                runtimeStatus: "connected",
                errorCode: null,
                cooldownUntil: null,
              });
              // Keep the healthy-start grace until TeamHub confirms the write so
              // a transient 503 does not turn the next idle timeout into an error.
              if (saved !== false) {
                notifyStartOk = false;
                markedConnected = true;
                lastReportedErrorCode = undefined;
              }
              continue;
            }
            throw new Error("WeChat getUpdates request timed out");
          }
          notifyStartOk = false;
          if (
            resp.longpolling_timeout_ms != null &&
            resp.longpolling_timeout_ms > 0
          ) {
            nextTimeoutMs = Math.min(
              Math.max(resp.longpolling_timeout_ms, MIN_LONG_POLL_TIMEOUT_MS),
              MAX_LONG_POLL_TIMEOUT_MS,
            );
          }

          const isApiError =
            (resp.ret !== undefined && resp.ret !== 0) ||
            (resp.errcode !== undefined && resp.errcode !== 0);
          if (isApiError) {
            const isStale =
              resp.errcode === STALE_TOKEN_ERRCODE ||
              resp.ret === STALE_TOKEN_ERRCODE;
            if (isStale) {
              this.#cooldownUntilMs = Date.now() + COOLDOWN_DURATION_MS;
              markedConnected = false;
              consecutiveFailures = 0;
              const saved = await ctx.onStatus({
                runtimeStatus: "cooldown",
                errorCode: "WECHAT_SESSION_COOLDOWN",
                cooldownUntil: new Date(this.#cooldownUntilMs).toISOString(),
              });
              lastReportedErrorCode =
                saved !== false ? "WECHAT_SESSION_COOLDOWN" : undefined;
              this.#logger.log("warn", "channels.wechat_session_cooldown", {
                binding_id: this.#bindingId,
                errcode: STALE_TOKEN_ERRCODE,
              });
              await sleep(COOLDOWN_DURATION_MS, ctx.signal).catch(
                () => undefined,
              );
              continue;
            }
            consecutiveFailures = Math.min(
              consecutiveFailures + 1,
              MAX_CONSECUTIVE_FAILURES + 1,
            );
            markedConnected = false;
            if (lastReportedErrorCode !== "WECHAT_API_ERROR") {
              const saved = await ctx.onStatus({
                runtimeStatus: "error",
                errorCode: "WECHAT_API_ERROR",
              });
              if (saved !== false) {
                lastReportedErrorCode = "WECHAT_API_ERROR";
              }
            }
            const delayMs =
              consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
                ? BACKOFF_DELAY_MS
                : RETRY_DELAY_MS;
            await sleep(delayMs, ctx.signal).catch(() => undefined);
            continue;
          }

          consecutiveFailures = 0;
          this.#conflictUntilMs = 0;
          if (!markedConnected) {
            const saved = await ctx.onStatus({
              runtimeStatus: "connected",
              errorCode: null,
              cooldownUntil: null,
            });
            if (saved !== false) {
              markedConnected = true;
              lastReportedErrorCode = undefined;
            }
          }

          // Process the entire batch before advancing get_updates_buf so a
          // crash or transient TeamHub failure retries instead of losing input.
          for (const msg of resp.msgs ?? []) {
            if (ctx.signal.aborted) return;
            await this.#handleInboundMessage(msg, ctx);
          }

          const nextBuf =
            resp.get_updates_buf && resp.get_updates_buf !== ""
              ? resp.get_updates_buf
              : undefined;
          if (nextBuf) {
            this.#getUpdatesBuf = nextBuf;
          }
          const bufNeedsPersist =
            Boolean(this.#getUpdatesBuf) &&
            this.#getUpdatesBuf !== this.#persistedGetUpdatesBuf;
          if (!markedConnected || bufNeedsPersist) {
            const saved = await ctx.onStatus({
              runtimeStatus: "connected",
              errorCode: null,
              cooldownUntil: null,
              ...(bufNeedsPersist
                ? {
                    adapterStatePatch: { get_updates_buf: this.#getUpdatesBuf },
                  }
                : {}),
            });
            if (saved !== false) {
              markedConnected = true;
              lastReportedErrorCode = undefined;
              if (bufNeedsPersist) {
                this.#persistedGetUpdatesBuf = this.#getUpdatesBuf;
              }
            }
          }
        } catch (err) {
          if (ctx.signal.aborted) return;
          notifyStartOk = false;
          if (err instanceof HttpStatusError && err.status === 403) {
            this.#conflictUntilMs = Date.now() + CONFLICT_BACKOFF_MS;
            markedConnected = false;
            consecutiveFailures = 0;
            const saved = await ctx.onStatus({
              runtimeStatus: "conflict",
              errorCode: "WECHAT_CONFLICT",
            });
            lastReportedErrorCode =
              saved !== false ? "WECHAT_CONFLICT" : undefined;
            this.#logger.log("warn", "channels.wechat_poll_conflict", {
              binding_id: this.#bindingId,
            });
            await sleep(CONFLICT_BACKOFF_MS, ctx.signal).catch(() => undefined);
            continue;
          }
          // Preserve cooldown/conflict status already reported by a send inside
          // onInbound (e.g. next-question card delivery) instead of overwriting
          // it with WECHAT_NETWORK_ERROR; the top of the loop sleeps the backoff.
          if (
            this.#cooldownUntilMs > Date.now() ||
            this.#conflictUntilMs > Date.now()
          ) {
            markedConnected = false;
            consecutiveFailures = 0;
            lastReportedErrorCode = undefined;
            continue;
          }
          consecutiveFailures = Math.min(
            consecutiveFailures + 1,
            MAX_CONSECUTIVE_FAILURES + 1,
          );
          markedConnected = false;
          this.#logger.log("warn", "channels.wechat_poll_error", {
            binding_id: this.#bindingId,
            failures: consecutiveFailures,
            error: String(err),
          });
          if (lastReportedErrorCode !== "WECHAT_NETWORK_ERROR") {
            const saved = await ctx.onStatus({
              runtimeStatus: "error",
              errorCode: "WECHAT_NETWORK_ERROR",
            });
            if (saved !== false) {
              lastReportedErrorCode = "WECHAT_NETWORK_ERROR";
            }
          }
          const delayMs =
            consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
              ? BACKOFF_DELAY_MS
              : RETRY_DELAY_MS;
          await sleep(delayMs, ctx.signal).catch(() => undefined);
        }
      }
    } finally {
      await this.#notifyBestEffort("ilink/bot/msg/notifystop");
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    if (this.#startReady) {
      await this.#startReady;
    }
    const preflight = this.canSend();
    if (!preflight.ok) {
      return { ...preflight, retryable: false };
    }
    try {
      return await this.#postMessageItem({
        item: {
          type: ITEM_TYPE_TEXT,
          text_item: { text: message.text },
        },
        quoteText: message.text,
        teamHubMessageId: message.teamHubMessageId,
        label: "sendMessage",
      });
    } catch (err) {
      return this.#handleSendError(
        err,
        message.roomSeq,
        "channels.wechat_send_failed",
      );
    }
  }

  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    if (this.#startReady) {
      await this.#startReady;
    }
    const preflight = this.canSend();
    if (!preflight.ok) {
      return { ...preflight, retryable: false };
    }
    try {
      const uploaded = await uploadWeChatMediaToCdn({
        bindingId: this.#bindingId,
        baseUrl: this.#baseUrl,
        allowedOrigin: this.#allowedOrigin,
        botToken: this.#botToken,
        remoteUserId: this.#remoteUserId!,
        media,
        logger: this.#logger,
        fetchImpl: this.#fetchImpl,
      });
      if (!uploaded.ok) {
        if (uploaded.staleToken) {
          this.#cooldownUntilMs = Date.now() + COOLDOWN_DURATION_MS;
        }
        return {
          ok: false,
          retryable: uploaded.retryable,
          errorCode: uploaded.errorCode,
          ...(uploaded.runtimeStatus
            ? { runtimeStatus: uploaded.runtimeStatus }
            : {}),
          ...(uploaded.cooldownSec
            ? { cooldownSec: uploaded.cooldownSec }
            : {}),
        };
      }
      return await this.#postMessageItem({
        item: uploaded.item,
        quoteText: media.filename,
        teamHubMessageId: media.teamHubMessageId,
        label: "sendMediaMessage",
      });
    } catch (err) {
      return this.#handleSendError(
        err,
        media.roomSeq,
        "channels.wechat_media_send_failed",
      );
    }
  }

  async setTyping(active: boolean): Promise<void> {
    if (!this.#remoteUserId || this.#cooldownUntilMs > Date.now()) return;
    const ticket = await this.#ensureTypingTicket();
    if (!ticket) return;
    try {
      await ilinkPost({
        baseUrl: this.#baseUrl,
        endpoint: "ilink/bot/sendtyping",
        body: {
          ilink_user_id: this.#remoteUserId,
          typing_ticket: ticket,
          status: active ? TYPING_START : TYPING_CANCEL,
          base_info: buildBaseInfo(),
        },
        token: this.#botToken,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        label: "sendTyping",
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Typing indicator is best-effort.
    }
  }

  async #postMessageItem(params: {
    readonly item: Record<string, unknown>;
    readonly quoteText: string;
    readonly teamHubMessageId: string | undefined;
    readonly label: string;
  }): Promise<SendOutcome> {
    const raw = await ilinkPost({
      baseUrl: this.#baseUrl,
      endpoint: "ilink/bot/sendmessage",
      body: {
        msg: {
          from_user_id: "",
          to_user_id: this.#remoteUserId,
          client_id: `linger-${randomUUID()}`,
          message_type: MESSAGE_TYPE_BOT,
          message_state: MESSAGE_STATE_FINISH,
          item_list: [params.item],
          ...(this.#lastContextToken
            ? { context_token: this.#lastContextToken }
            : {}),
        },
        base_info: buildBaseInfo(),
      },
      token: this.#botToken,
      timeoutMs: DEFAULT_API_TIMEOUT_MS,
      label: params.label,
      fetchImpl: this.#fetchImpl,
    });
    const resp = raw.trim() ? parseWeixinApiJson<SendMessageResp>(raw) : {};
    if (
      resp.errcode === STALE_TOKEN_ERRCODE ||
      resp.ret === STALE_TOKEN_ERRCODE
    ) {
      this.#cooldownUntilMs = Date.now() + COOLDOWN_DURATION_MS;
      return {
        ok: false,
        retryable: false,
        errorCode: "WECHAT_SESSION_COOLDOWN",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil(COOLDOWN_DURATION_MS / 1000),
      };
    }
    if ((resp.ret && resp.ret !== 0) || (resp.errcode && resp.errcode !== 0)) {
      return {
        ok: false,
        retryable: false,
        errorCode: "WECHAT_SEND_REJECTED",
      };
    }
    const persisted = this.#rememberQuote(
      resp.message_id,
      params.quoteText,
      params.teamHubMessageId,
    );
    return {
      ok: true,
      ...(persisted
        ? {
            adapterStatePatch: {
              quote_cache: this.#persistedQuoteCacheSnapshot(),
            },
          }
        : {}),
    };
  }

  #handleSendError(err: unknown, roomSeq: number, event: string): SendOutcome {
    if (err instanceof HttpStatusError && err.status === 403) {
      this.#conflictUntilMs = Date.now() + CONFLICT_BACKOFF_MS;
      return {
        ok: false,
        retryable: false,
        errorCode: "WECHAT_CONFLICT",
        runtimeStatus: "conflict",
      };
    }
    this.#logger.log("warn", event, {
      binding_id: this.#bindingId,
      room_seq: roomSeq,
      error: String(err),
    });
    return {
      ok: false,
      retryable: true,
      errorCode: "WECHAT_NETWORK_ERROR",
    };
  }

  #rememberQuote(
    id: string | undefined,
    text: string | undefined,
    messageId?: string,
  ): boolean {
    const cleanId = id?.trim();
    if (!cleanId) return false;
    const cleanText = text?.trim();
    const cleanMessageId = messageId?.trim();
    const existing = this.#quoteCache.get(cleanId);
    const nextText = cleanText
      ? cleanText.length > MAX_QUOTE_CACHE_TEXT_CHARS
        ? cleanText.slice(0, MAX_QUOTE_CACHE_TEXT_CHARS)
        : cleanText
      : existing?.text;
    const nextMessageId = cleanMessageId || existing?.messageId;
    if (!nextText && !nextMessageId) return false;

    const idMappingChanged = Boolean(
      nextMessageId && nextMessageId !== existing?.messageId,
    );
    this.#quoteCache.delete(cleanId);
    this.#quoteCache.set(cleanId, {
      ...(nextText ? { text: nextText } : {}),
      ...(nextMessageId ? { messageId: nextMessageId } : {}),
    });
    while (this.#quoteCache.size > MAX_QUOTE_CACHE_ENTRIES) {
      const oldest = this.#quoteCache.keys().next().value;
      if (oldest === undefined) break;
      this.#quoteCache.delete(oldest);
    }
    return idMappingChanged;
  }

  /**
   * Persists only compact `{ id, messageId }` pairs into TeamHub adapter_state
   * while keeping full text snippets in memory for partial-quote matching.
   */
  #persistedQuoteCacheSnapshot(): WeChatPersistedQuoteEntry[] {
    const entries: WeChatPersistedQuoteEntry[] = [];
    for (const [id, entry] of this.#quoteCache) {
      if (entry.messageId) {
        entries.push({ id, messageId: entry.messageId });
      }
    }
    return entries;
  }

  async #handleInboundMessage(
    msg: WeixinMessage,
    ctx: AdapterRunContext,
  ): Promise<void> {
    if (msg.message_type !== MESSAGE_TYPE_USER || msg.group_id?.trim()) return;
    const sender = msg.from_user_id?.trim();
    if (!sender) return;
    if (this.#remoteUserId && sender !== this.#remoteUserId) return;

    const patch: Record<string, unknown> = {
      last_user_msg_at: new Date().toISOString(),
    };
    if (msg.context_token) {
      this.#lastContextToken = msg.context_token;
      patch.last_context_token = msg.context_token;
    }

    const text = extractWeChatInboundText(msg) ?? "";
    const { contextMessageIds, quotedText, cacheMissReferenceId } =
      extractWeChatQuoteReference(msg, (id) => this.#quoteCache.get(id));
    if (cacheMissReferenceId) {
      this.#logger.log("debug", "channels.wechat_quote_cache_miss", {
        binding_id: this.#bindingId,
        reference_id: cacheMissReferenceId,
      });
    }
    const attachments = await this.#downloadInboundAttachments(msg);
    if (!text && attachments.length === 0) return;

    if (!this.#remoteUserIdPersisted) {
      patch.remote_user_id = sender;
    }

    const messageId = resolveWeChatMessageId(msg);
    const cacheableBody =
      text || attachments.map((attachment) => attachment.filename).join(", ");
    this.#rememberQuote(messageId, cacheableBody);

    const externalId =
      messageId ||
      (typeof msg.seq === "number" ? `seq-${String(msg.seq)}` : randomUUID());
    const persisted = await ctx.onInbound({
      externalId,
      senderExternalId: sender,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(contextMessageIds?.length ? { contextMessageIds } : {}),
      ...(quotedText ? { quotedText } : {}),
      receivedAtMs: msg.create_time_ms ?? Date.now(),
      adapterStatePatch: patch,
    });
    if (persisted && !this.#remoteUserIdPersisted) {
      this.#remoteUserId = sender;
      this.#remoteUserIdPersisted = true;
    }
  }

  async #downloadInboundAttachments(
    msg: WeixinMessage,
  ): Promise<InboundChannelAttachment[]> {
    if (msg.message_type !== MESSAGE_TYPE_USER || msg.group_id?.trim()) {
      return [];
    }
    const out: InboundChannelAttachment[] = [];
    for (const item of msg.item_list ?? []) {
      if (out.length >= MAX_INBOUND_MEDIA_ITEMS) break;
      const attachment = await downloadWeChatMediaItem({
        bindingId: this.#bindingId,
        allowedOrigin: this.#allowedOrigin,
        item,
        imageOrdinal: out.length + 1,
        logger: this.#logger,
        fetchImpl: this.#fetchImpl,
      });
      if (attachment) out.push(attachment);
    }
    if (out.length === 0) {
      const refItem = findReferenceMessage(msg)?.message_item;
      if (refItem) {
        const refAttachment = await downloadWeChatMediaItem({
          bindingId: this.#bindingId,
          allowedOrigin: this.#allowedOrigin,
          item: refItem,
          imageOrdinal: 1,
          logger: this.#logger,
          fetchImpl: this.#fetchImpl,
        });
        if (refAttachment) out.push(refAttachment);
      }
    }
    return out;
  }

  async #getUpdates(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ readonly resp: GetUpdatesResp; readonly timedOut: boolean }> {
    try {
      const raw = await ilinkPost({
        baseUrl: this.#baseUrl,
        endpoint: "ilink/bot/getupdates",
        body: {
          get_updates_buf: this.#getUpdatesBuf,
          base_info: buildBaseInfo(),
        },
        token: this.#botToken,
        timeoutMs,
        label: "getUpdates",
        fetchImpl: this.#fetchImpl,
        abortSignal: signal,
      });
      return { resp: parseWeixinApiJson<GetUpdatesResp>(raw), timedOut: false };
    } catch (err) {
      if (
        !signal.aborted &&
        err instanceof Error &&
        (err.name === "AbortError" || err.name === "TimeoutError")
      ) {
        return {
          resp: { ret: 0, msgs: [], get_updates_buf: this.#getUpdatesBuf },
          timedOut: true,
        };
      }
      throw err;
    }
  }

  async #ensureTypingTicket(): Promise<string | undefined> {
    if (
      this.#typingTicket &&
      Date.now() - this.#typingTicketFetchedAt < TYPING_TICKET_TTL_MS
    ) {
      return this.#typingTicket;
    }
    if (!this.#remoteUserId) return undefined;
    try {
      const raw = await ilinkPost({
        baseUrl: this.#baseUrl,
        endpoint: "ilink/bot/getconfig",
        body: {
          ilink_user_id: this.#remoteUserId,
          ...(this.#lastContextToken
            ? { context_token: this.#lastContextToken }
            : {}),
          base_info: buildBaseInfo(),
        },
        token: this.#botToken,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        label: "getConfig",
        fetchImpl: this.#fetchImpl,
      });
      const resp = JSON.parse(raw) as GetConfigResp;
      if (resp.typing_ticket) {
        this.#typingTicket = resp.typing_ticket;
        this.#typingTicketFetchedAt = Date.now();
      }
    } catch {
      // Typing ticket fetch is best-effort.
    }
    return this.#typingTicket;
  }

  async #notifyBestEffort(endpoint: string): Promise<boolean> {
    try {
      await ilinkPost({
        baseUrl: this.#baseUrl,
        endpoint,
        body: { base_info: buildBaseInfo() },
        token: this.#botToken,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        label: endpoint,
        fetchImpl: this.#fetchImpl,
      });
      return true;
    } catch {
      // Lifecycle notifications are best-effort.
      return false;
    }
  }
}
