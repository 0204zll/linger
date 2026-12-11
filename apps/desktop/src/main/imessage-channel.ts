import { setTimeout as delay } from "node:timers/promises";

import {
  matchQuotedRoomMessage,
  parseNumberedAnswer,
} from "@linger/service-kit/channel-bridge";

import type { Translate } from "../i18n/language.js";
import type { IMessagePairingHooks } from "./imessage.js";
import {
  defaultReadAttachment,
  defaultStageAttachment,
  STAGED_CLEANUP_DELAY_MS,
  type StagedAttachment,
} from "./imessage-attachments.js";
import type { HtmlToPdfRenderer } from "./imessage-document-render.js";
import {
  processIMessageInbound,
  type IMessageInboundContext,
  type InboundStep,
} from "./imessage-inbound.js";
import {
  backoffDelay,
  deliverIMessageOutbound,
  type IMessageOutboundContext,
} from "./imessage-outbound.js";
import { normalizeAccountHandle } from "./imessage-projection.js";
import type { ChannelStore } from "./imessage-state.js";
import {
  TeamHubStreamError,
  type IMessageTeamHub,
  type TeamHubCardChanged,
  type TeamHubMessageCreated,
  type TeamHubRoomEvent,
} from "./imessage-teamhub.js";
import type {
  IMessageTransport,
  IMsgChatInfo,
  IMsgMessage,
  IMsgSendTarget,
} from "./imsg-rpc.js";
import type { Logger } from "./log.js";

export { parseNumberedAnswer };
export {
  createSafeAttachmentReader,
  inboundAttachmentIdempotencyKey,
  inboundIdempotencyKey,
  maskHandle,
  type InboundAttachment,
} from "./imessage-attachments.js";
export {
  admitInbound,
  normalizeAccountHandle,
  outboundDocuments,
  outboundMessageBody,
  pairingSender,
  type Admission,
  type OutboundDocument,
} from "./imessage-projection.js";

export type BridgeState =
  | "starting"
  | "running"
  | "signed_out"
  | "no_another_me"
  | "error";

export interface IMessageChannelOptions {
  readonly transport: IMessageTransport;
  readonly teamhub: IMessageTeamHub;
  readonly store: ChannelStore;
  readonly handles: readonly string[];
  // Handles belonging to this Mac's signed-in Messages iMessage account(s);
  // messages from or outbound targets matching these are excluded.
  readonly selfHandles?: readonly string[] | (() => readonly string[]);
  // The pairing code to watch for, and where to report its sender.
  readonly pairing?: IMessagePairingHooks;
  // The Chat in the web app, for cards answered there.
  readonly chatUrl: (roomId: string, tenantId?: string) => string | undefined;
  // The Document page in the web app, used as fallback when a file cannot be
  // sent through Messages.
  readonly documentUrl?: (
    documentId: string,
    tenantId?: string,
  ) => string | undefined;
  readonly log: Logger;
  // The shell's language, for the texts the bridge writes itself.
  readonly t: Translate;
  readonly onState: (state: BridgeState) => void;
  // The server the window uses now.
  readonly serverUrl: () => string | undefined;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly readAttachment?: (
    filePath: string,
    maxBytes: number,
  ) => Promise<Uint8Array | undefined>;
  readonly stageAttachment?: (
    filename: string,
    bytes: Uint8Array,
  ) => Promise<StagedAttachment>;
  readonly renderHtmlToPdf?: HtmlToPdfRenderer;
}

const SIGNED_OUT_PROBE_MS = 30_000;
const NO_ANOTHER_ME_PROBE_MS = 60_000;
const MAX_MESSAGE_REFS = 100;
const MAX_RECENT_OUTBOUND = 20;
// Maximum queued inbound messages buffered while the TeamHub connection is down.
const MAX_INBOUND_QUEUE = 200;

type SessionOutcome = "signed_out" | "no_another_me" | "retry";

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch(() => undefined);
}

// Connects the person's iMessage handles with their isolated iMessage Channel
// Room: inbound rows and attachments become their Messages, Another Me's
// Messages, attachments, and Documents go back over iMessage, and a
// single-question card takes a numbered reply.
export class IMessageChannel {
  readonly #options: IMessageChannelOptions;
  readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #readAttachment: (
    filePath: string,
    maxBytes: number,
  ) => Promise<Uint8Array | undefined>;
  readonly #stageAttachment: (
    filename: string,
    bytes: Uint8Array,
  ) => Promise<StagedAttachment>;
  readonly #outboundCtx: IMessageOutboundContext;
  readonly #inboundCtx: IMessageInboundContext;
  readonly #stopping = new AbortController();
  #connection: AbortController | undefined;
  #state: BridgeState | undefined;
  #tenantId: string | undefined;
  #roomId: string | undefined;
  #agentActorId: string | undefined;
  #humanActorId: string | undefined;
  #sessionExpired = false;
  #pairingCompleting = false;
  #queue: IMsgMessage[] = [];
  #queueOverflowed = false;
  // chat_id -> metadata, for this process.
  readonly #chats = new Map<number, IMsgChatInfo | undefined>();
  // Normalized handles belonging to this Mac's own iMessage account(s), learned
  // from chat.db metadata and inbound rows so cross-alias self-chats are skipped.
  readonly #learnedSelfHandles = new Set<string>();
  readonly #selfChats = new Set<number>();
  readonly #recentOutbound: {
    readonly text: string;
    readonly messageId: string;
  }[] = [];
  #localHandlesLoaded = false;
  readonly #pendingCleanups = new Set<() => Promise<void>>();
  readonly #cleanupTimers = new Set<NodeJS.Timeout>();
  #highestSeen: number;
  #highestObserved: number;
  #accountEpoch = 0;
  #roomEpoch = 0;
  #draining: Promise<void> | undefined;
  // Inbound rows wait here while the channel is not running.
  #gate!: Promise<void>;
  #openGate!: () => void;
  #gateOpen = false;
  #loop: Promise<void> | undefined;

  constructor(options: IMessageChannelOptions) {
    this.#options = options;
    this.#wait = options.wait ?? abortableDelay;
    this.#readAttachment = options.readAttachment ?? defaultReadAttachment;
    this.#stageAttachment = options.stageAttachment ?? defaultStageAttachment;
    this.#highestSeen = options.store.get().rowid ?? 0;
    this.#highestObserved = this.#highestSeen;
    this.#outboundCtx = {
      transport: options.transport,
      teamhub: options.teamhub,
      store: options.store,
      log: options.log,
      t: options.t,
      ...(options.renderHtmlToPdf
        ? { renderHtmlToPdf: options.renderHtmlToPdf }
        : {}),
      stageAttachment: this.#stageAttachment,
      isStopped: () => this.#stopped,
      isSessionExpired: () => this.#sessionExpired,
      getAgentActorId: () => this.#agentActorId,
      getHumanActorId: () => this.#humanActorId,
      resolveTarget: () => this.#target(),
      invalidateChat: (chatId) => this.#invalidateChat(chatId),
      chatLink: () => this.#chatLink(),
      documentLink: (documentId) => this.#documentLink(documentId),
      sleep: (ms) => this.#sleep(ms),
      onSignedOut: () => this.#signedOut(),
      scheduleCleanup: (cleanup) => this.#scheduleCleanup(cleanup),
      rememberMessageRef: (guid, messageId) =>
        this.#rememberMessageRef(guid, messageId),
      recordRecentOutbound: (text, messageId) =>
        this.#recordRecentOutbound(text, messageId),
    };
    this.#inboundCtx = {
      store: options.store,
      teamhub: options.teamhub,
      log: options.log,
      t: options.t,
      handles: options.handles,
      ...(options.pairing ? { pairing: options.pairing } : {}),
      outboundCtx: this.#outboundCtx,
      readAttachment: this.#readAttachment,
      getRoomId: () => this.#roomId,
      recordSelfHandle: (raw) => this.#recordSelfHandle(raw),
      ensureLocalHandlesLoaded: () => this.#ensureLocalHandlesLoaded(),
      knownSelfHandles: () => this.#knownSelfHandles(),
      markSelfChat: (chatId) => this.#markSelfChat(chatId),
      matchOutboundEcho: (message) => this.#matchOutboundEcho(message),
      rememberMessageRef: (guid, messageId) =>
        this.#rememberMessageRef(guid, messageId),
      resolveReplyContextMessageId: (replyToGuid, replyToText) =>
        this.#resolveReplyContextMessageId(replyToGuid, replyToText),
      chatInfo: (chatId, expectedIdentifier) =>
        this.#chatInfo(chatId, { expectedIdentifier }),
      onSignedOut: () => this.#signedOut(),
      onPairingCompleting: () => {
        this.#pairingCompleting = true;
      },
      chatLink: () => this.#chatLink(),
    };
    this.#closeGate();
  }

  #closeGate(): void {
    this.#gateOpen = false;
    this.#gate = new Promise((resolve) => {
      this.#openGate = resolve;
    });
  }

  start(): void {
    this.#setState("starting");
    this.#options.transport.start({
      cursor: () => this.#options.store.get().rowid,
      message: (message) => this.#enqueue(message),
    });
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    this.#connection?.abort();
    this.#openGate();
    await this.#options.transport.stop();
    await this.#loop;
    await this.#draining;
    for (const timer of this.#cleanupTimers) clearTimeout(timer);
    this.#cleanupTimers.clear();
    await Promise.allSettled(
      Array.from(this.#pendingCleanups, (cleanup) => cleanup()),
    );
    this.#pendingCleanups.clear();
  }

  get #stopped(): boolean {
    return this.#stopping.signal.aborted;
  }

  #sleep(ms: number): Promise<void> {
    return this.#wait(ms, this.#stopping.signal);
  }

  #setState(state: BridgeState): void {
    if (state === this.#state) return;
    this.#state = state;
    if (state === "running") {
      this.#gateOpen = true;
      this.#openGate();
    } else if (this.#gateOpen) this.#closeGate();
    this.#options.log.info("imessage.bridge_state", { state });
    this.#options.onState(state);
  }

  #signedOut(): void {
    this.#sessionExpired = true;
    this.#setState("signed_out");
    this.#connection?.abort();
  }

  async #run(): Promise<void> {
    let failures = 0;
    while (!this.#stopped) {
      this.#sessionExpired = false;
      let outcome: SessionOutcome;
      try {
        outcome = await this.#session(() => {
          failures = 0;
        });
      } catch (error) {
        this.#unexpected(error);
        outcome = "retry";
      }
      if (this.#stopped) return;
      if (outcome === "signed_out") {
        this.#setState("signed_out");
        await this.#sleep(SIGNED_OUT_PROBE_MS);
      } else if (outcome === "no_another_me") {
        this.#setState("no_another_me");
        await this.#sleep(NO_ANOTHER_ME_PROBE_MS);
      } else {
        failures += 1;
        await this.#sleep(backoffDelay(failures));
      }
    }
  }

  // A bug or a full disk must not end the bridge silently.
  #unexpected(error: unknown): void {
    this.#options.log.error("imessage.bridge_failed", {
      error:
        (error as NodeJS.ErrnoException)?.code ??
        (error instanceof Error ? error.name : "unknown"),
    });
    this.#setState("error");
    this.#connection?.abort();
  }

  #failed(result: { status: number }): "signed_out" | "retry" {
    if (result.status === 401) return "signed_out";
    this.#setState("error");
    this.#options.log.warn("imessage.teamhub_failed", {
      status: result.status,
    });
    return "retry";
  }

  // One connection to the iMessage Channel Room; resolves with why it ended.
  async #session(connected: () => void): Promise<SessionOutcome> {
    const { teamhub, store, log } = this.#options;
    const me = await teamhub.me();
    if (!me.ok) return this.#failed(me);
    const tenantId = me.value.tenantId;
    this.#bindAccount(me.value.actorId);
    const anotherMe = tenantId
      ? await teamhub.anotherMe(tenantId)
      : await teamhub.anotherMe();
    if (!anotherMe.ok) return this.#failed(anotherMe);
    const { agentActorId, roomId: directRoomId } = anotherMe.value;
    if (!agentActorId) return "no_another_me";
    let roomId: string | undefined;
    if (teamhub.openChannelRoom) {
      const channelRoom = tenantId
        ? await teamhub.openChannelRoom("imessage", tenantId)
        : await teamhub.openChannelRoom("imessage");
      if (channelRoom.ok) roomId = channelRoom.value.roomId;
      else if (
        channelRoom.status === 404 &&
        channelRoom.code === "ANOTHER_ME_NOT_FOUND"
      )
        return "no_another_me";
      else if (channelRoom.status === 404 && directRoomId) {
        // Older TeamHub without channel Rooms falls back to the primary Chat.
        roomId = directRoomId;
      } else return this.#failed(channelRoom);
    } else roomId = directRoomId;
    if (!roomId) return "no_another_me";
    this.#tenantId = tenantId;
    this.#humanActorId = me.value.actorId;
    if (this.#roomId !== undefined && this.#roomId !== roomId) {
      this.#roomEpoch += 1;
    }
    this.#roomId = roomId;
    this.#agentActorId = agentActorId;

    let state = store.get();
    if (state.roomId !== roomId || state.roomSeq === undefined) {
      // A new Chat starts at its current end: history is never sent.
      const latest = await teamhub.latestRoomSeq(roomId);
      if (!latest.ok) return this.#failed(latest);
      if (state.roomId !== undefined && state.roomId !== roomId) {
        this.#recentOutbound.length = 0;
      }
      store.update({
        roomId,
        roomSeq: latest.value,
        inFlightSeq: null,
        pendingCard: null,
        ...(state.roomId !== undefined && state.roomId !== roomId
          ? { messageRefs: undefined }
          : {}),
      });
      state = store.get();
    }
    if (state.inFlightSeq !== undefined && state.inFlightSeq !== null) {
      // Its texts may have gone out; sending again could double them.
      log.warn("imessage.send_skipped_after_restart", {
        room_seq: state.inFlightSeq,
      });
      store.update({
        roomSeq: Math.max(state.roomSeq ?? 0, state.inFlightSeq),
        inFlightSeq: null,
      });
    }

    this.#setState("running");
    const connection = new AbortController();
    this.#connection = connection;
    const signal = AbortSignal.any([connection.signal, this.#stopping.signal]);
    try {
      for await (const event of teamhub.events(
        roomId,
        store.get().roomSeq ?? 0,
        signal,
      )) {
        if (event.event === "session.expired") return "signed_out";
        if (event.event !== "room.event") {
          connected();
          continue;
        }
        let envelope: TeamHubRoomEvent;
        try {
          envelope = JSON.parse(event.data) as TeamHubRoomEvent;
        } catch {
          log.warn("imessage.room_event_invalid", {});
          connected();
          continue;
        }
        const completed = await this.#roomEvent(envelope);
        if (!completed || this.#stopped || this.#sessionExpired) {
          if (!completed && !this.#stopped && !this.#sessionExpired) {
            this.#setState("error");
          }
          break;
        }
        connected();
      }
    } catch (error) {
      if (error instanceof TeamHubStreamError) {
        if (error.status === 401) return "signed_out";
        this.#setState("error");
        log.warn("imessage.stream_failed", { status: error.status });
      } else throw error;
    } finally {
      connection.abort();
      this.#connection = undefined;
    }
    return this.#sessionExpired ? "signed_out" : "retry";
  }

  async #roomEvent(event: TeamHubRoomEvent): Promise<boolean> {
    const { store } = this.#options;
    if (event.room_id !== this.#roomId) return true;
    // The stream is at least once.
    if (event.room_seq <= (store.get().roomSeq ?? 0)) return true;
    if (event.event_type === "message.created") {
      const completed = await deliverIMessageOutbound(
        this.#outboundCtx,
        (event.payload as TeamHubMessageCreated).message,
        event.room_seq,
      );
      if (!completed) return false;
    } else if (event.event_type === "card.changed") {
      const payload = event.payload as TeamHubCardChanged;
      const pending = store.get().pendingCard;
      if (
        pending &&
        pending.messageId === payload.message_id &&
        payload.version > pending.version
      )
        store.update({ pendingCard: null });
    }
    store.update({ roomSeq: event.room_seq, inFlightSeq: null });
    return true;
  }

  // Follow the signed-in account and server seamlessly. When the account
  // changes, clear the previous Room cursors so the new Room starts at its
  // current end without replaying history.
  #bindAccount(actorId: string): void {
    const { store, log } = this.#options;
    const serverUrl = this.#options.serverUrl();
    const bound = store.get();
    if (bound.actorId === undefined) {
      store.update({ actorId, ...(serverUrl ? { serverUrl } : {}) });
      return;
    }
    const actorChanged = bound.actorId !== actorId;
    const serverChanged = bound.serverUrl !== serverUrl;
    if (!actorChanged && !serverChanged) return;
    log.info("imessage.account_rebound", {
      actor_changed: actorChanged,
      server_changed: serverChanged,
    });
    if (actorChanged) {
      // Drop any inbound rows buffered while the previous account was signed out
      // and close the inbound gate until the new account's Channel Room resolves
      // so messages never cross into the previous account's Room.
      this.#accountEpoch += 1;
      this.#roomEpoch += 1;
      this.#roomId = undefined;
      this.#agentActorId = undefined;
      this.#humanActorId = undefined;
      this.#tenantId = undefined;
      this.#setState("starting");
      this.#queue.length = 0;
      this.#queueOverflowed = false;
      this.#recentOutbound.length = 0;
      const highest = Math.max(this.#highestSeen, this.#highestObserved);
      const nextRowid =
        highest > 0 ? Math.max(bound.rowid ?? 0, highest) : bound.rowid;
      this.#highestSeen = nextRowid ?? 0;
      this.#highestObserved = this.#highestSeen;
      store.update({
        actorId,
        ...(serverUrl ? { serverUrl } : {}),
        ...(nextRowid !== undefined ? { rowid: nextRowid } : {}),
        roomId: undefined,
        roomSeq: undefined,
        inFlightSeq: null,
        pendingCard: null,
        messageRefs: undefined,
      });
    } else {
      store.update({ ...(serverUrl ? { serverUrl } : {}) });
    }
  }

  #recordSelfHandle(raw: string | undefined): void {
    const normalized = normalizeAccountHandle(raw);
    if (normalized) this.#learnedSelfHandles.add(normalized);
  }

  #knownSelfHandles(): Set<string> {
    const self = new Set<string>(this.#learnedSelfHandles);
    const configured =
      typeof this.#options.selfHandles === "function"
        ? this.#options.selfHandles()
        : (this.#options.selfHandles ?? []);
    for (const raw of configured) {
      const normalized = normalizeAccountHandle(raw);
      if (normalized) self.add(normalized);
    }
    return self;
  }

  async #ensureLocalHandlesLoaded(): Promise<void> {
    if (this.#localHandlesLoaded || !this.#options.transport.localHandles)
      return;
    const handles = await this.#options.transport.localHandles();
    if (!handles) return;
    this.#localHandlesLoaded = true;
    for (const handle of handles) this.#recordSelfHandle(handle);
  }

  #invalidateChat(chatId: number): void {
    this.#chats.delete(chatId);
    if (this.#options.store.get().replyChatId === chatId) {
      this.#options.store.update({ replyChatId: undefined });
    }
  }

  #markSelfChat(chatId: number): void {
    this.#selfChats.add(chatId);
    this.#invalidateChat(chatId);
  }

  async #target(): Promise<IMsgSendTarget | undefined> {
    await this.#ensureLocalHandlesLoaded();
    const chatId = this.#options.store.get().replyChatId;
    if (chatId !== undefined) {
      if (!this.#selfChats.has(chatId)) {
        // Query fresh so a conversation deleted during this session is detected
        // even when #chats was warmed by an earlier inbound message.
        const info = await this.#chatInfo(chatId, { fresh: true });
        if (info === undefined) {
          this.#invalidateChat(chatId);
        } else if (info !== "failed") {
          this.#recordSelfHandle(info.accountLogin);
          this.#recordSelfHandle(info.lastAddressedHandle);
          const self = this.#knownSelfHandles();
          const peer = normalizeAccountHandle(info.identifier);
          const isIMessageService = info.service?.toLowerCase() === "imessage";
          const isAllowedPeer =
            !info.identifier?.trim() ||
            (peer !== undefined &&
              !self.has(peer) &&
              this.#options.handles.includes(peer));
          if (peer && self.has(peer)) {
            this.#markSelfChat(chatId);
          } else if (!isIMessageService || !isAllowedPeer) {
            this.#invalidateChat(chatId);
          } else {
            return { chatId };
          }
        } else {
          return { chatId };
        }
      }
    }
    const self = this.#knownSelfHandles();
    const handle = this.#options.handles.find((item) => !self.has(item));
    return handle ? { to: handle } : undefined;
  }

  #scheduleCleanup(cleanup: () => Promise<void>): void {
    this.#pendingCleanups.add(cleanup);
    const timer = setTimeout(() => {
      this.#cleanupTimers.delete(timer);
      this.#pendingCleanups.delete(cleanup);
      void cleanup().catch(() => undefined);
    }, STAGED_CLEANUP_DELAY_MS);
    timer.unref();
    this.#cleanupTimers.add(timer);
  }

  #rememberMessageRef(
    guid: string | undefined,
    messageId: string | undefined,
  ): void {
    const cleanGuid = guid?.trim();
    const cleanMessageId = messageId?.trim();
    if (!cleanGuid || !cleanMessageId) return;
    const current = this.#options.store.get().messageRefs ?? [];
    const next = current.filter((item) => item.guid !== cleanGuid);
    next.push({ guid: cleanGuid, messageId: cleanMessageId });
    this.#options.store.update({
      messageRefs: next.slice(-MAX_MESSAGE_REFS),
    });
  }

  #lookupMessageRef(guid: string | undefined): string | undefined {
    const cleanGuid = guid?.trim();
    if (!cleanGuid) return undefined;
    const current = this.#options.store.get().messageRefs;
    if (!current || current.length === 0) return undefined;
    for (let index = current.length - 1; index >= 0; index -= 1) {
      if (current[index]!.guid === cleanGuid) return current[index]!.messageId;
    }
    return undefined;
  }

  #recordRecentOutbound(text: string, messageId: string): void {
    const cleanText = text.trim();
    const cleanMessageId = messageId.trim();
    if (!cleanText || !cleanMessageId) return;
    this.#recentOutbound.push({ text: cleanText, messageId: cleanMessageId });
    if (this.#recentOutbound.length > MAX_RECENT_OUTBOUND) {
      this.#recentOutbound.splice(
        0,
        this.#recentOutbound.length - MAX_RECENT_OUTBOUND,
      );
    }
  }

  #matchOutboundEcho(message: IMsgMessage): void {
    const guid = message.guid?.trim();
    const text = message.text?.trim();
    if (!guid || !text || this.#recentOutbound.length === 0) return;
    const index = this.#recentOutbound.findIndex((item) => item.text === text);
    if (index < 0) return;
    const [matched] = this.#recentOutbound.splice(index, 1);
    if (matched) this.#rememberMessageRef(guid, matched.messageId);
  }

  async #resolveReplyContextMessageId(
    replyToGuid: string | undefined,
    replyToText: string | undefined,
  ): Promise<string | undefined> {
    const cached = this.#lookupMessageRef(replyToGuid);
    if (cached) return cached;
    if (!replyToText || !this.#roomId || !this.#options.teamhub.listMessages)
      return undefined;
    const listed = await this.#options.teamhub.listMessages(this.#roomId, 50);
    if (!listed.ok) return undefined;
    return matchQuotedRoomMessage(
      listed.value.map((item) => ({
        id: item.id,
        rawMessage: item.raw_message,
        ...(item.attachments?.length
          ? {
              attachmentFilenames: item.attachments.map(
                (attachment) => attachment.filename,
              ),
            }
          : {}),
      })),
      replyToText,
    );
  }

  #enqueue(message: IMsgMessage): void {
    // Edits and unsends reuse an earlier row and never move the cursor.
    if (message.type) return;
    if (message.id > this.#highestObserved) {
      this.#highestObserved = message.id;
    }
    // A resubscription replays rows already queued.
    if (message.id <= this.#highestSeen) return;
    if (this.#queueOverflowed || this.#queue.length >= MAX_INBOUND_QUEUE) {
      if (!this.#queueOverflowed) {
        this.#queueOverflowed = true;
        this.#options.log.warn("imessage.inbound_queue_full", {
          rowid: message.id,
          limit: MAX_INBOUND_QUEUE,
        });
      }
      return;
    }
    this.#highestSeen = message.id;
    this.#queue.push(message);
    this.#draining ??= this.#drain();
  }

  // One row at a time, in order; a row is done before the cursor moves past.
  async #drain(): Promise<void> {
    let failures = 0;
    try {
      while (
        this.#queue.length > 0 &&
        !this.#stopped &&
        !this.#pairingCompleting
      ) {
        if (this.#state !== "running" || !this.#roomId) {
          await this.#gate;
          continue;
        }
        const head = this.#queue[0]!;
        const accountEpoch = this.#accountEpoch;
        const roomEpoch = this.#roomEpoch;
        const roomId = this.#roomId;
        const attemptStore: ChannelStore = {
          get: () => this.#options.store.get(),
          update: (patch) => {
            if (this.#accountEpoch === accountEpoch) {
              this.#options.store.update(patch);
            }
          },
        };
        const attemptCtx: IMessageInboundContext = {
          ...this.#inboundCtx,
          store: attemptStore,
          roomId,
          isAccountCurrent: () => this.#accountEpoch === accountEpoch,
          isRoomCurrent: () =>
            this.#accountEpoch === accountEpoch &&
            this.#roomEpoch === roomEpoch &&
            this.#roomId === roomId,
        };
        let step: InboundStep;
        try {
          step = await processIMessageInbound(attemptCtx, head);
        } catch (error) {
          if (this.#accountEpoch !== accountEpoch) {
            failures = 0;
            continue;
          }
          // The session restarts and reopens the gate.
          this.#unexpected(error);
          step = "retry";
        }
        if (this.#accountEpoch !== accountEpoch) {
          failures = 0;
          continue;
        }
        if (step === "done") {
          if (this.#queue[0] === head) {
            this.#queue.shift();
          }
          failures = 0;
        } else if (step === "retry") {
          failures += 1;
          await this.#sleep(backoffDelay(failures));
        }
      }
      if (
        this.#queueOverflowed &&
        this.#queue.length === 0 &&
        !this.#stopped &&
        !this.#pairingCompleting
      ) {
        // Pause-and-resubscribe guarantees dropped rows are replayed in order
        // before any later row can advance store.rowid past them.
        const cursor = this.#options.store.get().rowid;
        this.#queueOverflowed = false;
        this.#highestSeen = cursor ?? 0;
        this.#highestObserved = Math.max(
          this.#highestObserved,
          this.#highestSeen,
        );
        this.#options.log.info("imessage.inbound_queue_resync", {
          rowid: this.#highestSeen,
        });
        this.#options.transport.resubscribe?.(cursor);
      }
    } finally {
      this.#draining = undefined;
    }
  }

  async #chatInfo(
    chatId: number | undefined,
    options?: {
      readonly fresh?: boolean;
      readonly expectedIdentifier?: string | undefined;
    },
  ): Promise<IMsgChatInfo | undefined | "failed"> {
    if (chatId === undefined) return undefined;
    if (!options?.fresh && this.#chats.has(chatId)) {
      const cached = this.#chats.get(chatId);
      const cachedPeer = normalizeAccountHandle(cached?.identifier);
      const expectedPeer = normalizeAccountHandle(options?.expectedIdentifier);
      if (!cachedPeer || !expectedPeer || cachedPeer === expectedPeer) {
        return cached;
      }
    }
    try {
      const info = this.#options.transport.chatInfo
        ? await this.#options.transport.chatInfo(chatId)
        : { service: await this.#options.transport.chatService(chatId) };
      if (info === undefined) {
        this.#chats.delete(chatId);
      } else {
        this.#chats.set(chatId, info);
      }
      return info;
    } catch {
      this.#options.log.warn("imessage.chat_lookup_failed", {});
      return "failed";
    }
  }

  #chatLink(): string {
    return (
      (this.#roomId &&
        (this.#tenantId
          ? this.#options.chatUrl(this.#roomId, this.#tenantId)
          : this.#options.chatUrl(this.#roomId))) ||
      "Linger"
    );
  }

  #documentLink(documentId: string): string {
    return (
      (this.#tenantId
        ? this.#options.documentUrl?.(documentId, this.#tenantId)
        : this.#options.documentUrl?.(documentId)) || this.#chatLink()
    );
  }
}
