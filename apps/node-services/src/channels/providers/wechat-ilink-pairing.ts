import { randomUUID } from "node:crypto";

import type { JsonLogger } from "@linger/service-kit/node";

import type { ChannelPairingProvider, PairingPollResult } from "../adapter.js";
import {
  assertSafeWeChatUrl,
  DEFAULT_API_TIMEOUT_MS,
  ILINK_BOT_TYPE,
  ilinkGet,
  ilinkPost,
  PAIRING_TTL_MS,
  QR_POLL_TIMEOUT_MS,
  WECHAT_ILINK_DEFAULT_BASE_URL,
  type QRCodeResp,
  type QRStatusResp,
} from "./wechat-ilink-protocol.js";

const MAX_PAIRING_SESSIONS = 1000;

interface ActiveWeChatPairing {
  readonly pairingId: string;
  readonly qrcode: string;
  readonly qrCodeUrl: string;
  readonly startedAt: number;
  currentBaseUrl: string;
  pendingVerifyCode?: string;
  inFlight?: Promise<PairingPollResult>;
}

export interface WeChatPairingOptions {
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
  readonly logger: JsonLogger;
}

/** Manages interactive QR-scan pairing sessions against WeChat iLink v2.4.10. */
export class WeChatPairingManager implements ChannelPairingProvider {
  readonly provider = "wechat" as const;
  readonly #fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  readonly #allowedOrigin: string;
  readonly #logger: JsonLogger;
  readonly #sessions = new Map<string, ActiveWeChatPairing>();

  constructor(options: WeChatPairingOptions) {
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#baseUrl = options.baseUrl ?? WECHAT_ILINK_DEFAULT_BASE_URL;
    this.#allowedOrigin = new URL(this.#baseUrl).origin;
    this.#logger = options.logger;
  }

  async startPairing(): Promise<PairingPollResult> {
    this.#pruneExpired();
    const raw = await ilinkPost({
      baseUrl: this.#baseUrl,
      endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(ILINK_BOT_TYPE)}`,
      body: { local_token_list: [] },
      timeoutMs: DEFAULT_API_TIMEOUT_MS,
      label: "getBotQrcode",
      fetchImpl: this.#fetchImpl,
    });
    const parsed = JSON.parse(raw) as QRCodeResp;
    if (!parsed.qrcode || !parsed.qrcode_img_content) {
      throw new Error("WeChat iLink returned an incomplete QR payload");
    }
    const pairingId = `wxp_${randomUUID().replace(/-/g, "")}`;
    while (this.#sessions.size >= MAX_PAIRING_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }
    this.#sessions.set(pairingId, {
      pairingId,
      qrcode: parsed.qrcode,
      qrCodeUrl: parsed.qrcode_img_content,
      startedAt: Date.now(),
      currentBaseUrl: this.#baseUrl,
    });
    return {
      pairingId,
      provider: "wechat",
      status: "waiting_scan",
      qrCodeUrl: parsed.qrcode_img_content,
    };
  }

  async pollPairing(pairingId: string): Promise<PairingPollResult | undefined> {
    this.#pruneExpired();
    const session = this.#sessions.get(pairingId);
    if (!session) return undefined;
    return this.#pollSerialized(session);
  }

  async submitVerifyCode(
    pairingId: string,
    verifyCode: string,
  ): Promise<PairingPollResult | undefined> {
    this.#pruneExpired();
    const session = this.#sessions.get(pairingId);
    if (!session) return undefined;
    while (session.inFlight) {
      await session.inFlight.catch(() => undefined);
      if (this.#sessions.get(pairingId) !== session) return undefined;
    }
    session.pendingVerifyCode = verifyCode.trim();
    return this.#pollSerialized(session);
  }

  #pollSerialized(session: ActiveWeChatPairing): Promise<PairingPollResult> {
    if (session.inFlight) return session.inFlight;
    const run = this.#pollOnce(session).finally(() => {
      if (session.inFlight === run) {
        session.inFlight = undefined;
      }
    });
    session.inFlight = run;
    return run;
  }

  async #pollOnce(session: ActiveWeChatPairing): Promise<PairingPollResult> {
    // Consume any submitted verification code once so wrong or timed-out codes
    // are never replayed by subsequent background polls into verify_code_blocked.
    const verifyCode = session.pendingVerifyCode;
    session.pendingVerifyCode = undefined;
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}`;
    if (verifyCode) {
      endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
    }
    let resp: QRStatusResp;
    try {
      const raw = await ilinkGet({
        baseUrl: session.currentBaseUrl,
        endpoint,
        timeoutMs: QR_POLL_TIMEOUT_MS,
        label: "getQrcodeStatus",
        fetchImpl: this.#fetchImpl,
      });
      resp = JSON.parse(raw) as QRStatusResp;
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "waiting_scan",
          qrCodeUrl: session.qrCodeUrl,
        };
      }
      this.#logger.log("warn", "channels.wechat_qr_poll_transient_error", {
        pairing_id: session.pairingId,
        error: String(err),
      });
      return {
        pairingId: session.pairingId,
        provider: "wechat",
        status: "waiting_scan",
        qrCodeUrl: session.qrCodeUrl,
      };
    }

    switch (resp.status) {
      case "wait":
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "waiting_scan",
          qrCodeUrl: session.qrCodeUrl,
        };
      case "scaned":
        session.pendingVerifyCode = undefined;
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "scanned",
          qrCodeUrl: session.qrCodeUrl,
        };
      case "scaned_but_redirect": {
        if (resp.redirect_host) {
          const host = resp.redirect_host.trim();
          if (/[\s/@\\?#]/.test(host)) {
            this.#sessions.delete(session.pairingId);
            return {
              pairingId: session.pairingId,
              provider: "wechat",
              status: "failed",
              errorCode: "WECHAT_UNTRUSTED_REDIRECT",
            };
          }
          try {
            session.currentBaseUrl = assertSafeWeChatUrl(
              `https://${host}`,
              this.#allowedOrigin,
            );
          } catch {
            this.#sessions.delete(session.pairingId);
            return {
              pairingId: session.pairingId,
              provider: "wechat",
              status: "failed",
              errorCode: "WECHAT_UNTRUSTED_REDIRECT",
            };
          }
        }
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "scanned",
          qrCodeUrl: session.qrCodeUrl,
        };
      }
      case "need_verifycode":
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "need_verify_code",
          qrCodeUrl: session.qrCodeUrl,
        };
      case "verify_code_blocked":
        session.pendingVerifyCode = undefined;
        this.#sessions.delete(session.pairingId);
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "verify_code_blocked",
          errorCode: "WECHAT_VERIFY_CODE_BLOCKED",
        };
      case "binded_redirect":
        this.#sessions.delete(session.pairingId);
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "failed",
          errorCode: "WECHAT_PAIRING_FAILED",
        };
      case "expired":
        this.#sessions.delete(session.pairingId);
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "expired",
          errorCode: "WECHAT_QR_EXPIRED",
        };
      case "confirmed": {
        this.#sessions.delete(session.pairingId);
        if (!resp.bot_token || !resp.ilink_bot_id) {
          return {
            pairingId: session.pairingId,
            provider: "wechat",
            status: "failed",
            errorCode: "WECHAT_PAIRING_INCOMPLETE",
          };
        }
        let confirmedBaseUrl = session.currentBaseUrl;
        if (resp.baseurl?.trim()) {
          try {
            confirmedBaseUrl = assertSafeWeChatUrl(
              resp.baseurl,
              this.#allowedOrigin,
            );
          } catch {
            return {
              pairingId: session.pairingId,
              provider: "wechat",
              status: "failed",
              errorCode: "WECHAT_UNTRUSTED_REDIRECT",
            };
          }
        }
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "confirmed",
          credentials: {
            bot_token: resp.bot_token,
            base_url: confirmedBaseUrl,
          },
          config: {
            bot_id: resp.ilink_bot_id,
            ...(resp.ilink_user_id
              ? { remote_user_id: resp.ilink_user_id }
              : {}),
            display_label: "WeChat",
          },
        };
      }
      default:
        this.#logger.log("warn", "channels.wechat_qr_unknown_status", {
          pairing_id: session.pairingId,
          status: resp.status,
        });
        return {
          pairingId: session.pairingId,
          provider: "wechat",
          status: "waiting_scan",
          qrCodeUrl: session.qrCodeUrl,
        };
    }
  }

  #pruneExpired(): void {
    const cutoff = Date.now() - PAIRING_TTL_MS;
    for (const [id, session] of this.#sessions) {
      if (session.startedAt < cutoff) {
        this.#sessions.delete(id);
      }
    }
  }
}
