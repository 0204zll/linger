import {
  advancePendingCard,
  channelChunks,
  isReachableExternalUrl,
} from "@linger/service-kit/channel-bridge";

import type { Translate } from "../i18n/language.js";
import type { IMessagePairingHooks } from "./imessage.js";
import {
  inboundAttachmentIdempotencyKey,
  inboundIdempotencyKey,
  MAX_INBOUND_ATTACHMENT_BYTES,
  type InboundAttachment,
} from "./imessage-attachments.js";
import {
  IMESSAGE_CHUNK_MAX,
  sendIMessageOne,
  sendPairedGreeting,
  type IMessageOutboundContext,
} from "./imessage-outbound.js";
import {
  admitInbound,
  cardHints,
  cloneAnswers,
  normalizeAccountHandle,
  carriesPairingCode,
  pairingSender,
  toPendingCardState,
  toStoredPendingCard,
  type Admission,
} from "./imessage-projection.js";
import type { ChannelStore, PendingCard } from "./imessage-state.js";
import type {
  IMessageTeamHub,
  TeamHubDecisionRequest,
  TeamHubResult,
} from "./imessage-teamhub.js";
import { imessageMessages as m } from "./imessage.messages.js";
import type { IMsgChatInfo, IMsgMessage } from "./imsg-rpc.js";
import type { Logger } from "./log.js";

export type InboundStep = "done" | "retry" | "blocked";

type UploadResult =
  | { readonly ok: true; readonly uploadIds: readonly string[] }
  | { readonly ok: false; readonly step: InboundStep };

export interface IMessageInboundContext {
  readonly store: ChannelStore;
  readonly teamhub: IMessageTeamHub;
  readonly log: Logger;
  readonly t: Translate;
  readonly handles: readonly string[];
  readonly pairing?: IMessagePairingHooks;
  readonly outboundCtx: IMessageOutboundContext;
  readonly readAttachment: (
    filePath: string,
    maxBytes: number,
  ) => Promise<Uint8Array | undefined>;
  readonly getRoomId: () => string | undefined;
  readonly roomId?: string;
  readonly isAccountCurrent?: () => boolean;
  readonly isRoomCurrent?: () => boolean;
  readonly recordSelfHandle: (raw: string | undefined) => void;
  readonly ensureLocalHandlesLoaded: () => Promise<void>;
  readonly knownSelfHandles: () => Set<string>;
  readonly markSelfChat: (chatId: number) => void;
  readonly matchOutboundEcho: (message: IMsgMessage) => void;
  readonly rememberMessageRef: (
    guid: string | undefined,
    messageId: string | undefined,
  ) => void;
  readonly resolveReplyContextMessageId: (
    replyToGuid: string | undefined,
    replyToText: string | undefined,
  ) => Promise<string | undefined>;
  readonly chatInfo: (
    chatId: number | undefined,
    expectedIdentifier?: string | undefined,
  ) => Promise<IMsgChatInfo | undefined | "failed">;
  readonly onSignedOut: () => void;
  readonly onPairingCompleting: () => void;
  readonly chatLink: () => string;
}

function retryable(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

function rejected(
  ctx: IMessageInboundContext,
  result: Extract<TeamHubResult<unknown>, { ok: false }>,
): InboundStep {
  if (result.status === 401) {
    ctx.onSignedOut();
    return "blocked";
  }
  return retryable(result.status) ? "retry" : "done";
}

async function submitDecision(
  ctx: IMessageInboundContext,
  pending: PendingCard,
  body: TeamHubDecisionRequest,
): Promise<{ readonly step: InboundStep; readonly saveReplyChat: boolean }> {
  if (ctx.isAccountCurrent && !ctx.isAccountCurrent()) {
    return { step: "done", saveReplyChat: false };
  }
  if (ctx.isRoomCurrent && !ctx.isRoomCurrent()) {
    return { step: "retry", saveReplyChat: false };
  }
  const result = await ctx.teamhub.decide(pending.decisionId, body);
  if (result.ok) {
    ctx.log.info("imessage.card_answered", { decision_id: pending.decisionId });
    ctx.store.update({ pendingCard: null });
    return { step: "done", saveReplyChat: true };
  }
  const step = rejected(ctx, result);
  if (step !== "done") return { step, saveReplyChat: false };
  ctx.store.update({ pendingCard: null });
  ctx.log.warn("imessage.card_answer_rejected", {
    decision_id: pending.decisionId,
    status: result.status,
    code: result.code,
  });
  const link = ctx.chatLink();
  const failText =
    result.status === 409
      ? ctx.t(m.answerChanged)
      : isReachableExternalUrl(link)
        ? ctx.t(m.answerFailed, { link })
        : ctx.t(m.answerFailedInApp);
  const sendOutcome = await sendIMessageOne(
    ctx.outboundCtx,
    pending.chatTarget,
    failText,
  );
  let invalidatedChat = false;
  if (sendOutcome === "permanent_failed" && "chatId" in pending.chatTarget) {
    invalidatedChat = true;
    ctx.outboundCtx.invalidateChat?.(pending.chatTarget.chatId);
  }
  return { step: "done", saveReplyChat: !invalidatedChat };
}

async function tryHandlePairing(
  ctx: IMessageInboundContext,
  message: IMsgMessage,
  admission: Admission,
): Promise<InboundStep | undefined> {
  const code = ctx.pairing?.code();
  if (admission.accept || admission.reason !== "unknown_sender" || !code) {
    return undefined;
  }
  const pairedHandle = pairingSender(message, code);
  if (!pairedHandle) {
    // Why a text from an unknown handle did not pair, without its content.
    ctx.log.info("imessage.pairing_not_matched", {
      rowid: message.id,
      text: message.text?.trim() ? "without_code" : "empty",
    });
    if (
      !message.type &&
      message.is_group === false &&
      message.is_from_me === false &&
      Boolean(message.text?.trim())
    ) {
      const chat = await ctx.chatInfo(
        typeof message.chat_id === "number" ? message.chat_id : undefined,
        message.chat_identifier,
      );
      if (chat === "failed") return "retry";
      if (chat?.service?.toLowerCase() === "imessage") {
        ctx.pairing?.failedAttempt?.();
      }
    }
    return undefined;
  }
  const chat = await ctx.chatInfo(
    typeof message.chat_id === "number" ? message.chat_id : undefined,
    message.chat_identifier,
  );
  if (chat === "failed") return "retry";
  // Messages names this Mac's own aliases in the chat; the same check as
  // an ordinary inbound text keeps them from pairing.
  ctx.recordSelfHandle(chat?.accountLogin);
  ctx.recordSelfHandle(chat?.lastAddressedHandle);
  const self = ctx.knownSelfHandles();
  const chatPeer = normalizeAccountHandle(
    chat?.identifier ?? message.chat_identifier,
  );
  const fromThisAccount =
    self.has(pairedHandle) || (chatPeer !== undefined && self.has(chatPeer));
  if (fromThisAccount) ctx.pairing?.sameAppleId?.();
  if (chat?.service?.toLowerCase() !== "imessage" || fromThisAccount) {
    return undefined;
  }
  // The pairing text only proves the handle; it is not a Message.
  // Advance rowid and validate/persist the handle before sending the greeting.
  ctx.log.info("imessage.pairing_received", {});
  ctx.store.update({ rowid: message.id });
  const sendGreeting = () =>
    sendPairedGreeting(
      ctx.outboundCtx,
      typeof message.chat_id === "number" ? message.chat_id : undefined,
      pairedHandle,
    );
  const accepted = ctx.pairing!.paired(pairedHandle, sendGreeting);
  if (accepted !== false) {
    // Stop draining queued rows on the old bridge while the greeting
    // sends and the new bridge starts with the paired handle, so the
    // user's first message is replayed and delivered instead of dropped.
    ctx.onPairingCompleting();
  }
  if (accepted === undefined) {
    await sendGreeting();
  }
  return "done";
}

async function tryHandlePendingCard(
  ctx: IMessageInboundContext,
  pending: PendingCard,
  admission: Extract<Admission, { accept: true }>,
  done: (saveReplyChat?: boolean) => InboundStep,
): Promise<InboundStep | undefined> {
  if (
    !admission.text ||
    admission.attachments.length > 0 ||
    admission.replyToGuid ||
    ("chatId" in pending.chatTarget &&
      pending.chatTarget.chatId !== admission.chatId)
  ) {
    return undefined;
  }
  const outcome = advancePendingCard(
    toPendingCardState(pending),
    admission.text,
    cardHints(ctx.t),
  );
  if (outcome.action === "next_question") {
    const nextChunks = channelChunks(outcome.nextPrompt, IMESSAGE_CHUNK_MAX);
    let anyDispatched = false;
    let allSent = true;
    let blockedNotRunning = false;
    for (const chunk of nextChunks) {
      const sendOutcome = await sendIMessageOne(
        ctx.outboundCtx,
        pending.chatTarget,
        chunk,
      );
      if (sendOutcome === "sent" || sendOutcome === "uncertain") {
        anyDispatched = true;
      }
      if (sendOutcome !== "sent") {
        allSent = false;
        if (sendOutcome === "not_running") blockedNotRunning = true;
        break;
      }
    }
    if (blockedNotRunning && !anyDispatched) return "retry";
    if (!allSent && !anyDispatched) {
      let invalidatedChat = false;
      if ("chatId" in pending.chatTarget) {
        invalidatedChat = true;
        ctx.outboundCtx.invalidateChat?.(pending.chatTarget.chatId);
      }
      ctx.store.update({ pendingCard: null });
      return done(!invalidatedChat);
    }
    if (ctx.isAccountCurrent && !ctx.isAccountCurrent()) return "done";
    if (ctx.isRoomCurrent && !ctx.isRoomCurrent()) return "retry";
    ctx.store.update({
      pendingCard: toStoredPendingCard(
        outcome.nextState,
        pending.chatTarget,
        pending.messageId,
      ),
    });
    return done();
  }
  if (outcome.action === "submit_question") {
    const decision = await submitDecision(ctx, pending, {
      expected_version: outcome.version,
      decision: "submit",
      answers: cloneAnswers(outcome.answers),
    });
    return decision.step === "done"
      ? done(decision.saveReplyChat)
      : decision.step;
  }
  if (outcome.action === "decide_approval") {
    const decision = await submitDecision(ctx, pending, {
      expected_version: outcome.version,
      decision: outcome.decision,
    });
    return decision.step === "done"
      ? done(decision.saveReplyChat)
      : decision.step;
  }
  return undefined;
}

async function uploadInboundAttachments(
  ctx: IMessageInboundContext,
  roomId: string,
  message: IMsgMessage,
  attachments: readonly InboundAttachment[],
): Promise<UploadResult> {
  const uploadIds: string[] = [];
  if (attachments.length === 0 || !ctx.teamhub.uploadAttachment) {
    return { ok: true, uploadIds };
  }
  for (let index = 0; index < attachments.length; index += 1) {
    if (ctx.isAccountCurrent && !ctx.isAccountCurrent()) {
      return { ok: false, step: "done" };
    }
    if (ctx.isRoomCurrent && !ctx.isRoomCurrent()) {
      return { ok: false, step: "retry" };
    }
    const item = attachments[index]!;
    const bytes = await ctx.readAttachment(
      item.path,
      MAX_INBOUND_ATTACHMENT_BYTES,
    );
    if (!bytes) {
      ctx.log.warn("imessage.inbound_attachment_unreadable", {
        rowid: message.id,
      });
      continue;
    }
    const uploaded = await ctx.teamhub.uploadAttachment(roomId, {
      idempotencyKey: inboundAttachmentIdempotencyKey(message, index),
      filename: item.filename,
      ...(item.mediaType ? { mediaType: item.mediaType } : {}),
      bytes,
    });
    if (uploaded.ok) {
      uploadIds.push(uploaded.value.uploadId);
      continue;
    }
    const step = rejected(ctx, uploaded);
    if (step !== "done") return { ok: false, step };
    ctx.log.warn("imessage.inbound_attachment_rejected", {
      rowid: message.id,
      status: uploaded.status,
      code: uploaded.code,
    });
  }
  return { ok: true, uploadIds };
}

/** Processes one queued Messages row: pairing, pending card answer, or Room message ingest. */
export async function processIMessageInbound(
  ctx: IMessageInboundContext,
  message: IMsgMessage,
): Promise<InboundStep> {
  ctx.recordSelfHandle(message.destination_caller_id);
  if (message.is_from_me === false) await ctx.ensureLocalHandlesLoaded();
  const admission = admitInbound(message, ctx.handles, ctx.knownSelfHandles());
  const pairingStep = await tryHandlePairing(ctx, message, admission);
  if (pairingStep) return pairingStep;

  if (!admission.accept) {
    // The person texted the code from an iPhone on this Mac's Apple ID: Messages
    // records it as this account's own, and pairing needs another Apple ID.
    const code = ctx.pairing?.code();
    if (
      code &&
      (admission.reason === "from_me" || admission.reason === "self_account") &&
      carriesPairingCode(message, code)
    ) {
      ctx.pairing?.sameAppleId?.();
    }
    if (admission.reason === "from_me") {
      ctx.matchOutboundEcho(message);
    } else if (
      admission.reason === "self_account" &&
      typeof message.chat_id === "number"
    ) {
      ctx.markSelfChat(message.chat_id);
    }
    ctx.log.info("imessage.inbound_skipped", {
      rowid: message.id,
      reason: admission.reason,
    });
    ctx.store.update({ rowid: message.id });
    return "done";
  }

  const chat = await ctx.chatInfo(admission.chatId, message.chat_identifier);
  if (chat === "failed") return "retry";
  ctx.recordSelfHandle(chat?.accountLogin);
  ctx.recordSelfHandle(chat?.lastAddressedHandle);
  const sender = normalizeAccountHandle(
    message.sender?.trim() ? message.sender : message.chat_identifier,
  );
  const chatPeer = normalizeAccountHandle(
    chat?.identifier ?? message.chat_identifier,
  );
  const self = ctx.knownSelfHandles();
  if ((sender && self.has(sender)) || (chatPeer && self.has(chatPeer))) {
    if (admission.chatId !== undefined) ctx.markSelfChat(admission.chatId);
    ctx.log.info("imessage.inbound_skipped", {
      rowid: message.id,
      reason: "self_account",
    });
    ctx.store.update({ rowid: message.id });
    return "done";
  }
  if (chat?.service?.toLowerCase() !== "imessage") {
    // SMS and other services are not end-to-end iMessage; only iMessage
    // chats reach Another Me.
    ctx.log.info("imessage.inbound_skipped", {
      rowid: message.id,
      reason: "not_imessage",
    });
    ctx.store.update({ rowid: message.id });
    return "done";
  }

  const done = (saveReplyChat = true): InboundStep => {
    ctx.store.update({
      rowid: message.id,
      ...(saveReplyChat && admission.chatId !== undefined
        ? { replyChatId: admission.chatId }
        : {}),
    });
    return "done";
  };

  const pending = ctx.store.get().pendingCard;
  if (pending) {
    const cardStep = await tryHandlePendingCard(ctx, pending, admission, done);
    if (cardStep) return cardStep;
  }

  const targetRoomId = ctx.roomId ?? ctx.getRoomId();
  if (!targetRoomId) return "retry";
  const uploaded = await uploadInboundAttachments(
    ctx,
    targetRoomId,
    message,
    admission.attachments,
  );
  if (!uploaded.ok) return uploaded.step;
  const attachmentUploadIds = uploaded.uploadIds;
  if (!admission.text && attachmentUploadIds.length === 0) {
    ctx.log.info("imessage.inbound_skipped", {
      rowid: message.id,
      reason: "attachments_unavailable",
    });
    return done();
  }

  const contextMessageId =
    admission.replyToGuid || admission.replyToText
      ? await ctx.resolveReplyContextMessageId(
          admission.replyToGuid,
          admission.replyToText,
        )
      : undefined;
  if (ctx.isAccountCurrent && !ctx.isAccountCurrent()) return "done";
  if (ctx.isRoomCurrent && !ctx.isRoomCurrent()) return "retry";
  const roomId = targetRoomId;
  const postWithContext = (withContext: boolean) => {
    const options =
      attachmentUploadIds.length > 0 || (withContext && contextMessageId)
        ? {
            ...(attachmentUploadIds.length > 0 ? { attachmentUploadIds } : {}),
            ...(withContext && contextMessageId
              ? { contextMessageIds: [contextMessageId] }
              : {}),
          }
        : undefined;
    return options
      ? ctx.teamhub.postMessage(
          roomId,
          inboundIdempotencyKey(message),
          admission.text,
          options,
        )
      : ctx.teamhub.postMessage(
          roomId,
          inboundIdempotencyKey(message),
          admission.text,
        );
  };
  let result = await postWithContext(true);
  if (!result.ok && result.status === 400 && contextMessageId) {
    // Drop stale or oversized context references instead of skipping the message.
    result = await postWithContext(false);
  }
  if (result.ok) {
    ctx.rememberMessageRef(message.guid, result.value?.messageId);
    ctx.log.info("imessage.inbound_posted", {
      rowid: message.id,
      attachments: attachmentUploadIds.length || undefined,
    });
    return done();
  }
  const step = rejected(ctx, result);
  if (step !== "done") return step;
  ctx.log.warn("imessage.inbound_rejected", {
    rowid: message.id,
    status: result.status,
    code: result.code,
  });
  // A Message TeamHub refuses must not hold up the ones behind it.
  ctx.store.update({ rowid: message.id });
  return "done";
}
