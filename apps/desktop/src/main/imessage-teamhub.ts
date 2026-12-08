import { setTimeout as delay } from "node:timers/promises";

import { readBoundedBytes } from "@linger/service-kit/channel-bridge";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];
export type TeamHubRoomEvent = Schemas["RoomEventEnvelope"];
export type TeamHubMessage = Schemas["Message"];
export type TeamHubDecisionCard = Schemas["DecisionRequestedMessageCard"];
export type TeamHubDecisionRequest = Schemas["DecisionRequest"];
export type TeamHubMessageCreated = Schemas["MessageSnapshotPayload"];
export type TeamHubCardChanged = Schemas["CardChangedPayload"];
export type TeamHubRoomChannel = Schemas["RoomChannel"];

// `status` 0: no response (network, timeout).
export type TeamHubResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly code?: string };

export interface DownloadedDocument {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly mediaType?: string;
  // True when TeamHub returned a rendered projection of a native online
  // Document rather than an immutable uploaded file version.
  readonly isProjection?: boolean;
}

export interface AttachmentUploadInput {
  readonly idempotencyKey: string;
  readonly filename: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array;
}

export interface PostMessageOptions {
  readonly attachmentUploadIds?: readonly string[];
  readonly contextMessageIds?: readonly string[];
}

export interface SseEvent {
  readonly event: string;
  readonly data: string;
}

export class TeamHubStreamError extends Error {
  constructor(readonly status: number) {
    super(`Event stream failed (${String(status)})`);
  }
}

// The TeamHub calls the iMessage channel makes as the signed-in person.
export interface IMessageTeamHub {
  // The person's Human Actor (and its workspace tenant) for the current session.
  me(): Promise<TeamHubResult<{ actorId: string; tenantId?: string }>>;
  anotherMe(
    tenantId?: string,
  ): Promise<TeamHubResult<{ agentActorId?: string; roomId?: string }>>;
  openChannelRoom?(
    channel: TeamHubRoomChannel,
    tenantId?: string,
  ): Promise<TeamHubResult<{ roomId: string }>>;
  latestRoomSeq(roomId: string): Promise<TeamHubResult<number>>;
  postMessage(
    roomId: string,
    idempotencyKey: string,
    text: string,
    options?: PostMessageOptions,
  ): Promise<TeamHubResult<void | { readonly messageId?: string }>>;
  listMessages?(
    roomId: string,
    limit?: number,
  ): Promise<TeamHubResult<readonly TeamHubMessage[]>>;
  uploadAttachment?(
    roomId: string,
    input: AttachmentUploadInput,
  ): Promise<TeamHubResult<{ uploadId: string }>>;
  downloadDocument?(
    documentId: string,
    maxBytes?: number,
  ): Promise<TeamHubResult<DownloadedDocument>>;
  decide(
    decisionId: string,
    body: TeamHubDecisionRequest,
  ): Promise<TeamHubResult<void>>;
  // Yields until the stream ends; throws TeamHubStreamError when it cannot
  // open.
  events(
    roomId: string,
    roomSeq: number,
    signal: AbortSignal,
  ): AsyncIterable<SseEvent>;
}

export interface IMessageTeamHubOptions {
  readonly serverUrl: () => string | undefined;
  readonly tenantId: () => string | undefined;
  // The window session's cookie header, read fresh for every call.
  readonly cookie: (serverUrl: string) => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
  readonly requestTimeoutMs?: number;
  // The server sends heartbeat comments; a silent stream is reopened.
  readonly streamIdleMs?: number;
  readonly wait?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const RENDER_RETRY_ATTEMPTS = 3;
const RENDER_RETRY_MS = 1_000;

// Parses a text/event-stream body into events; comments are dropped.
export async function* parseSse(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffered = "";
  let event = "";
  let data: string[] = [];

  function* drainBuffer(flush: boolean): Generator<SseEvent> {
    while (buffered.length > 0) {
      if (!flush && buffered === "\r") break;
      const newline = buffered.search(/\r\n|\r|\n/);
      if (newline < 0) break;
      // Hold a trailing '\r' at the chunk boundary in case '\n' arrives next.
      if (
        !flush &&
        newline === buffered.length - 1 &&
        buffered.charCodeAt(newline) === 13
      ) {
        break;
      }
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(
        newline + (buffered.startsWith("\r\n", newline) ? 2 : 1),
      );
      if (line === "") {
        if (data.length)
          yield { event: event || "message", data: data.join("\n") };
        event = "";
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
  }

  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    yield* drainBuffer(false);
  }
  buffered += decoder.decode();
  yield* drainBuffer(true);
}

function errorCode(body: unknown): string | undefined {
  const code = (body as { error?: { code?: unknown } } | undefined)?.error
    ?.code;
  return typeof code === "string" ? code : undefined;
}

export function filenameFromDisposition(
  header: string | null,
): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim()).trim();
      if (decoded) return decoded;
    } catch {
      // Fall through to quoted filename parameter.
    }
  }
  const plain =
    /filename\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|([^;\r\n]+))/i.exec(header);
  const raw = (plain?.[1] ?? plain?.[2] ?? "").replace(/\\(.)/g, "$1").trim();
  return raw || undefined;
}

export class IMessageTeamHubClient implements IMessageTeamHub {
  readonly #options: IMessageTeamHubOptions;

  constructor(options: IMessageTeamHubOptions) {
    this.#options = options;
  }

  async me(): Promise<TeamHubResult<{ actorId: string; tenantId: string }>> {
    const result = await this.#json<Schemas["CurrentIdentity"]>("/v0/me");
    if (!result.ok) return result;
    const preferredTenantId = this.#options.tenantId();
    const humans = result.value.actors.filter(
      (actor) =>
        actor.kind === "human" &&
        typeof actor.tenant_id === "string" &&
        actor.tenant_id.length > 0,
    );
    const human =
      (preferredTenantId
        ? humans.find((actor) => actor.tenant_id === preferredTenantId)
        : undefined) ?? humans[0];
    return human
      ? { ok: true, value: { actorId: human.id, tenantId: human.tenant_id } }
      : { ok: false, status: 403, code: "NO_HUMAN_ACTOR" };
  }

  async anotherMe(
    tenantId?: string,
  ): Promise<TeamHubResult<{ agentActorId?: string; roomId?: string }>> {
    const resolvedTenantId = tenantId ?? this.#options.tenantId();
    if (!resolvedTenantId) return { ok: false, status: 401 };
    const result = await this.#json<Schemas["AnotherMe"]>(
      `/v0/tenants/${encodeURIComponent(resolvedTenantId)}/another-me`,
    );
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        ...(result.value.agent_actor_id
          ? { agentActorId: result.value.agent_actor_id }
          : {}),
        ...(result.value.room_id ? { roomId: result.value.room_id } : {}),
      },
    };
  }

  async openChannelRoom(
    channel: TeamHubRoomChannel,
    tenantId?: string,
  ): Promise<TeamHubResult<{ roomId: string }>> {
    const resolvedTenantId = tenantId ?? this.#options.tenantId();
    if (!resolvedTenantId) return { ok: false, status: 401 };
    const response = await this.#call(
      `/v0/tenants/${encodeURIComponent(resolvedTenantId)}/another-me/channels/${encodeURIComponent(channel)}`,
      { method: "POST" },
    );
    if (!response.ok) return response;
    try {
      const room = (await response.value.json()) as Schemas["Room"];
      return room?.id
        ? { ok: true, value: { roomId: room.id } }
        : { ok: false, status: 0 };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  async latestRoomSeq(roomId: string): Promise<TeamHubResult<number>> {
    const result = await this.#json<Schemas["RoomEventPage"]>(
      `/v0/rooms/${encodeURIComponent(roomId)}/events?after=0&limit=1`,
    );
    return result.ok
      ? { ok: true, value: result.value.latest_room_seq }
      : result;
  }

  async postMessage(
    roomId: string,
    idempotencyKey: string,
    text: string,
    options?: PostMessageOptions,
  ): Promise<TeamHubResult<void | { readonly messageId?: string }>> {
    const attachmentUploadIds = options?.attachmentUploadIds;
    const contextMessageIds = options?.contextMessageIds;
    const body: Schemas["MessageCreateRequest"] = {
      raw_message: text,
      segments: text ? [{ type: "text", content: text }] : [],
      ...(attachmentUploadIds && attachmentUploadIds.length > 0
        ? { attachment_upload_ids: [...attachmentUploadIds] }
        : {}),
      ...(contextMessageIds && contextMessageIds.length > 0
        ? { context_message_ids: [...contextMessageIds] }
        : {}),
    };
    const response = await this.#call(
      `/v0/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
        },
      },
    );
    if (!response.ok) return response;
    try {
      const created = (await response.value.json()) as { id?: unknown };
      const messageId =
        typeof created?.id === "string" && created.id.trim()
          ? created.id.trim()
          : undefined;
      return { ok: true, value: messageId ? { messageId } : undefined };
    } catch {
      return { ok: true, value: undefined };
    }
  }

  async listMessages(
    roomId: string,
    limit = 50,
  ): Promise<TeamHubResult<readonly TeamHubMessage[]>> {
    const result = await this.#json<Schemas["MessagePage"]>(
      `/v0/rooms/${encodeURIComponent(roomId)}/messages?limit=${encodeURIComponent(String(limit))}`,
    );
    return result.ok ? { ok: true, value: result.value.items } : result;
  }

  async uploadAttachment(
    roomId: string,
    input: AttachmentUploadInput,
  ): Promise<TeamHubResult<{ uploadId: string }>> {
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
    const response = await this.#call(
      `/v0/rooms/${encodeURIComponent(roomId)}/message-attachment-uploads`,
      {
        method: "POST",
        headers: { "idempotency-key": input.idempotencyKey },
        body: form,
      },
    );
    if (!response.ok) return response;
    try {
      const upload =
        (await response.value.json()) as Schemas["MessageAttachmentUpload"];
      return upload?.id
        ? { ok: true, value: { uploadId: upload.id } }
        : { ok: false, status: 0 };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  async downloadDocument(
    documentId: string,
    maxBytes: number = DEFAULT_MAX_DOWNLOAD_BYTES,
  ): Promise<TeamHubResult<DownloadedDocument>> {
    const pathname = `/v0/documents/${encodeURIComponent(documentId)}/downloads`;
    const wait = this.#options.wait ?? ((ms: number) => delay(ms));
    for (let attempt = 0; attempt <= RENDER_RETRY_ATTEMPTS; attempt += 1) {
      const response = await this.#call(pathname, {
        method: "GET",
        accept: "*/*",
      });
      if (!response.ok) return response;
      if (response.value.status === 202) {
        await response.value.body?.cancel().catch(() => undefined);
        if (attempt === RENDER_RETRY_ATTEMPTS)
          return { ok: false, status: 202, code: "RENDERING" };
        await wait(RENDER_RETRY_MS);
        continue;
      }
      let bytes: Uint8Array | undefined;
      try {
        bytes = await readBoundedBytes(response.value, maxBytes);
      } catch {
        return { ok: false, status: 0 };
      }
      if (!bytes) return { ok: false, status: 413, code: "TOO_LARGE" };
      const filename = filenameFromDisposition(
        response.value.headers.get("content-disposition"),
      );
      const rawType = response.value.headers.get("content-type")?.trim();
      const mediaType = rawType ? rawType.split(";")[0]?.trim() : undefined;
      const projectionHeader = response.value.headers
        .get("x-linger-document-projection")
        ?.trim()
        .toLowerCase();
      const isProjection =
        projectionHeader === "true"
          ? true
          : projectionHeader === "false"
            ? false
            : undefined;
      return {
        ok: true,
        value: {
          bytes,
          ...(filename ? { filename } : {}),
          ...(mediaType ? { mediaType } : {}),
          ...(isProjection !== undefined ? { isProjection } : {}),
        },
      };
    }
    return { ok: false, status: 0 };
  }

  decide(
    decisionId: string,
    body: TeamHubDecisionRequest,
  ): Promise<TeamHubResult<void>> {
    return this.#send(`/v0/decisions/${encodeURIComponent(decisionId)}`, body);
  }

  async *events(
    roomId: string,
    roomSeq: number,
    signal: AbortSignal,
  ): AsyncGenerator<SseEvent> {
    const serverUrl = this.#options.serverUrl();
    const cookie = serverUrl
      ? await this.#options.cookie(serverUrl)
      : undefined;
    if (!serverUrl || !cookie) throw new TeamHubStreamError(401);
    const idle = new AbortController();
    const url = new URL("/v0/events", serverUrl);
    url.searchParams.append("room", `${roomId}:${String(roomSeq)}`);
    const idleMs = this.#options.streamIdleMs ?? 120_000;
    let timer = setTimeout(() => idle.abort(), idleMs);
    timer.unref?.();
    let response: Response;
    try {
      try {
        response = await (this.#options.fetch ?? fetch)(url, {
          headers: { accept: "text/event-stream", cookie },
          redirect: "error",
          signal: AbortSignal.any([signal, idle.signal]),
        });
      } catch {
        if (signal.aborted || idle.signal.aborted) return;
        throw new TeamHubStreamError(0);
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new TeamHubStreamError(response.status);
      }
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), idleMs);
      timer.unref?.();
      const body = response.body;
      async function* watched(): AsyncGenerator<Uint8Array> {
        for await (const chunk of body) {
          clearTimeout(timer);
          timer = setTimeout(() => idle.abort(), idleMs);
          timer.unref?.();
          yield chunk;
        }
      }
      try {
        yield* parseSse(watched());
      } catch (error) {
        if (signal.aborted) return;
        // A dropped or silent connection ends the stream; the caller reopens.
        if (idle.signal.aborted) return;
        throw error instanceof TeamHubStreamError
          ? error
          : new TeamHubStreamError(0);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async #json<T>(pathname: string): Promise<TeamHubResult<T>> {
    const response = await this.#call(pathname, { method: "GET" });
    if (!response.ok) return response;
    try {
      return { ok: true, value: (await response.value.json()) as T };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  async #send(
    pathname: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<TeamHubResult<void>> {
    const response = await this.#call(pathname, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
    if (!response.ok) return response;
    await response.value.body?.cancel().catch(() => undefined);
    return { ok: true, value: undefined };
  }

  async #call(
    pathname: string,
    init: {
      method: string;
      body?: string | FormData;
      headers?: Record<string, string>;
      accept?: string;
    },
  ): Promise<TeamHubResult<Response>> {
    const serverUrl = this.#options.serverUrl();
    const cookie = serverUrl
      ? await this.#options.cookie(serverUrl)
      : undefined;
    if (!serverUrl || !cookie) return { ok: false, status: 401 };
    let response: Response;
    try {
      response = await (this.#options.fetch ?? fetch)(
        new URL(pathname, serverUrl),
        {
          method: init.method,
          headers: {
            accept: init.accept ?? "application/json",
            cookie,
            ...init.headers,
          },
          redirect: "error",
          signal: AbortSignal.timeout(this.#options.requestTimeoutMs ?? 30_000),
          ...(init.body === undefined ? {} : { body: init.body }),
        },
      );
    } catch {
      return { ok: false, status: 0 };
    }
    if (response.ok) return { ok: true, value: response };
    const code = errorCode(await response.json().catch(() => undefined));
    return { ok: false, status: response.status, ...(code ? { code } : {}) };
  }
}
