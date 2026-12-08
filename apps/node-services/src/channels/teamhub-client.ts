import { setTimeout as delay } from "node:timers/promises";

import {
  readBoundedBytes,
  type QuotedRoomMessageCandidate,
} from "@linger/service-kit/channel-bridge";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";

export type InternalIMChannelBinding =
  components["schemas"]["InternalIMChannelBinding"];
export type InternalIMChannelStatusReport =
  components["schemas"]["InternalIMChannelStatusReport"];
export type InternalIMChannelInboundRequest =
  components["schemas"]["InternalIMChannelInboundRequest"];
export type InternalIMChannelInboundResponse =
  components["schemas"]["InternalIMChannelInboundResponse"];
export type InternalIMChannelDecisionRequest =
  components["schemas"]["InternalIMChannelDecisionRequest"];
export type InternalIMChannelOutboundEvent =
  components["schemas"]["InternalIMChannelOutboundEvent"];
export type InternalIMChannelOutboundPage =
  components["schemas"]["InternalIMChannelOutboundPage"];

export type DecisionOpenState = "open" | "closed" | "error";
export type DecisionSubmitOutcome =
  | "ok"
  | "conflict"
  | "not_found"
  | "forbidden"
  | "invalid"
  | "error";

export interface DownloadedChannelDocument {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly mediaType?: string;
}

export interface ChannelAttachmentUploadInput {
  readonly idempotencyKey: string;
  readonly filename: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array;
}

export type ChannelTeamHubCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly retryable: boolean;
    };

export function isRetryableTeamHubStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export interface ChannelsTeamHubClient {
  listEnabledBindings(): Promise<
    readonly InternalIMChannelBinding[] | undefined
  >;
  reportStatus(
    bindingId: string,
    report: InternalIMChannelStatusReport,
  ): Promise<boolean>;
  ingestInbound(
    bindingId: string,
    request: InternalIMChannelInboundRequest,
  ): Promise<ChannelTeamHubCallResult<InternalIMChannelInboundResponse>>;
  checkDecisionOpen?(
    bindingId: string,
    decisionId: string,
  ): Promise<DecisionOpenState>;
  decideCard?(
    bindingId: string,
    decisionId: string,
    request: InternalIMChannelDecisionRequest,
  ): Promise<DecisionSubmitOutcome>;
  listRecentMessages?(
    bindingId: string,
    limit?: number,
  ): Promise<readonly QuotedRoomMessageCandidate[] | undefined>;
  listOutbound(
    bindingId: string,
    afterSeq: number,
    limit?: number,
  ): Promise<InternalIMChannelOutboundPage | undefined>;
  downloadDocument?(
    bindingId: string,
    documentId: string,
    maxBytes?: number,
  ): Promise<DownloadedChannelDocument | undefined>;
  uploadAttachment?(
    bindingId: string,
    input: ChannelAttachmentUploadInput,
  ): Promise<ChannelTeamHubCallResult<string>>;
}

export interface HttpChannelsTeamHubOptions {
  readonly baseUrl: string;
  readonly credential: string;
  readonly fetchImpl?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MEDIA_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const RENDER_RETRY_ATTEMPTS = 8;
const RENDER_RETRY_MS = 1_500;

function parseDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim());
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename parameter.
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i.exec(header);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

/** Calls TeamHub's teamhub-internal IM channel routes using the shared internal bearer token. */
export class HttpChannelsTeamHubClient implements ChannelsTeamHubClient {
  readonly #baseUrl: string;
  readonly #credential: string;
  readonly #fetchImpl: typeof fetch;

  constructor(options: HttpChannelsTeamHubOptions) {
    this.#baseUrl = options.baseUrl;
    this.#credential = options.credential;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  async listEnabledBindings(): Promise<
    readonly InternalIMChannelBinding[] | undefined
  > {
    const res = await this.#request("/internal/v1/channels/bindings", {
      method: "GET",
    });
    if (!res) return undefined;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      const body = (await res.json()) as {
        bindings?: InternalIMChannelBinding[];
      };
      return Array.isArray(body.bindings) ? body.bindings : [];
    } catch {
      return undefined;
    }
  }

  async reportStatus(
    bindingId: string,
    report: InternalIMChannelStatusReport,
  ): Promise<boolean> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/status`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(report),
      },
    );
    if (!res) return false;
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  }

  async ingestInbound(
    bindingId: string,
    request: InternalIMChannelInboundRequest,
  ): Promise<ChannelTeamHubCallResult<InternalIMChannelInboundResponse>> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/inbound`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    if (!res) return { ok: false, status: 0, retryable: true };
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: res.status,
        retryable: isRetryableTeamHubStatus(res.status),
      };
    }
    try {
      const value = (await res.json()) as InternalIMChannelInboundResponse;
      return { ok: true, value };
    } catch {
      return { ok: false, status: res.status, retryable: true };
    }
  }

  async checkDecisionOpen(
    bindingId: string,
    decisionId: string,
  ): Promise<DecisionOpenState> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/decisions/${encodeURIComponent(decisionId)}`,
      { method: "GET" },
    );
    if (!res) return "error";
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return "closed";
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return "error";
    }
    try {
      const body = (await res.json()) as { open?: boolean };
      return body.open === true ? "open" : "closed";
    } catch {
      return "error";
    }
  }

  async decideCard(
    bindingId: string,
    decisionId: string,
    request: InternalIMChannelDecisionRequest,
  ): Promise<DecisionSubmitOutcome> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/decisions/${encodeURIComponent(decisionId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    if (!res) return "error";
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) return "ok";
    if (res.status === 409) return "conflict";
    if (res.status === 404) return "not_found";
    if (res.status === 403) return "forbidden";
    if (res.status === 400) return "invalid";
    return "error";
  }

  async listRecentMessages(
    bindingId: string,
    limit = 50,
  ): Promise<readonly QuotedRoomMessageCandidate[] | undefined> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/messages?limit=${encodeURIComponent(String(limit))}`,
      { method: "GET" },
    );
    if (!res) return undefined;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      const body = (await res.json()) as {
        items?: Array<{
          id?: string;
          raw_message?: string;
          attachment_filenames?: string[];
        }>;
      };
      if (!Array.isArray(body.items)) return [];
      return body.items
        .filter(
          (
            item,
          ): item is {
            id: string;
            raw_message: string;
            attachment_filenames?: string[];
          } =>
            typeof item?.id === "string" &&
            typeof item?.raw_message === "string",
        )
        .map((item) => ({
          id: item.id,
          rawMessage: item.raw_message,
          ...(Array.isArray(item.attachment_filenames) &&
          item.attachment_filenames.length > 0
            ? { attachmentFilenames: item.attachment_filenames }
            : {}),
        }));
    } catch {
      return undefined;
    }
  }

  async listOutbound(
    bindingId: string,
    afterSeq: number,
    limit = 50,
  ): Promise<InternalIMChannelOutboundPage | undefined> {
    const path = `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/outbound?after_seq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`;
    const res = await this.#request(path, { method: "GET" });
    if (!res) return undefined;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      return (await res.json()) as InternalIMChannelOutboundPage;
    } catch {
      return undefined;
    }
  }

  async downloadDocument(
    bindingId: string,
    documentId: string,
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  ): Promise<DownloadedChannelDocument | undefined> {
    const path = `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/documents/${encodeURIComponent(documentId)}`;
    for (let attempt = 0; attempt <= RENDER_RETRY_ATTEMPTS; attempt += 1) {
      const res = await this.#request(
        path,
        { method: "GET" },
        MEDIA_TIMEOUT_MS,
      );
      if (!res) return undefined;
      if (res.status === 202) {
        await res.body?.cancel().catch(() => undefined);
        if (attempt === RENDER_RETRY_ATTEMPTS) return undefined;
        await delay(RENDER_RETRY_MS);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      let bytes: Uint8Array | undefined;
      try {
        bytes = await readBoundedBytes(res, maxBytes);
      } catch {
        return undefined;
      }
      if (!bytes) return undefined;
      const mediaType =
        res.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
      const filename = parseDispositionFilename(
        res.headers.get("content-disposition"),
      );
      return {
        bytes,
        ...(filename ? { filename } : {}),
        ...(mediaType ? { mediaType } : {}),
      };
    }
    return undefined;
  }

  async uploadAttachment(
    bindingId: string,
    input: ChannelAttachmentUploadInput,
  ): Promise<ChannelTeamHubCallResult<string>> {
    const form = new FormData();
    form.set("filename", input.filename);
    if (input.mediaType) form.set("media_type", input.mediaType);
    const bytes = new Uint8Array(input.bytes.byteLength);
    bytes.set(input.bytes);
    form.set(
      "content",
      new Blob([bytes], {
        type: input.mediaType || "application/octet-stream",
      }),
      input.filename,
    );
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/attachments`,
      {
        method: "POST",
        headers: { "idempotency-key": input.idempotencyKey },
        body: form,
      },
      MEDIA_TIMEOUT_MS,
    );
    if (!res) return { ok: false, status: 0, retryable: true };
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: res.status,
        retryable: isRetryableTeamHubStatus(res.status),
      };
    }
    try {
      const body = (await res.json()) as { id?: string };
      return body.id
        ? { ok: true, value: body.id }
        : { ok: false, status: res.status, retryable: true };
    } catch {
      return { ok: false, status: res.status, retryable: true };
    }
  }

  async #request(
    path: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response | undefined> {
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${this.#credential}`);
      return await this.#fetchImpl(new URL(path, this.#baseUrl), {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return undefined;
    }
  }
}
