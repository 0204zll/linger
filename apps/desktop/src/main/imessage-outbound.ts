import {
  channelChunks,
  channelText,
  formatChannelPairedGreeting,
  formatPendingCard,
  formatUnsupportedCardNotice,
  isReachableExternalUrl,
  type DecisionCardLike,
} from "@linger/service-kit/channel-bridge";

import type { Translate } from "../i18n/language.js";
import {
  maskHandle,
  MAX_OUTBOUND_DOCUMENT_BYTES,
  sanitizeFilename,
  type StagedAttachment,
} from "./imessage-attachments.js";
import {
  isMarkdownDocument,
  renderMarkdownDocument,
  type HtmlToPdfRenderer,
} from "./imessage-document-render.js";
import {
  cardHints,
  outboundDocuments,
  outboundMessageBody,
  toStoredPendingCard,
  type OutboundDocument,
} from "./imessage-projection.js";
import type { ChannelStore, PendingCard } from "./imessage-state.js";
import type { IMessageTeamHub, TeamHubMessage } from "./imessage-teamhub.js";
import { imessageMessages as m } from "./imessage.messages.js";
import type {
  IMessageTransport,
  IMsgSendOptions,
  IMsgSendTarget,
} from "./imsg-rpc.js";
import type { Logger } from "./log.js";

export const IMESSAGE_CHUNK_MAX = 3000;

const SEND_ATTEMPTS = 5;
// How long a send waits for a restarting imsg before it gives up.
const SEND_NOT_RUNNING_MAX_MS = 120_000;
const SEND_NOT_RUNNING_WAIT_MS = 2_000;

export function backoffDelay(failures: number): number {
  return Math.min(1_000 * 2 ** Math.max(failures - 1, 0), 30_000);
}

export interface IMessageOutboundContext {
  readonly transport: IMessageTransport;
  readonly teamhub: IMessageTeamHub;
  readonly store: ChannelStore;
  readonly log: Logger;
  readonly t: Translate;
  readonly renderHtmlToPdf?: HtmlToPdfRenderer;
  readonly stageAttachment: (
    filename: string,
    bytes: Uint8Array,
  ) => Promise<StagedAttachment>;
  readonly isStopped: () => boolean;
  readonly isSessionExpired: () => boolean;
  readonly getAgentActorId: () => string | undefined;
  readonly getHumanActorId: () => string | undefined;
  readonly resolveTarget: () => Promise<IMsgSendTarget | undefined>;
  readonly invalidateChat?: (chatId: number) => void;
  readonly chatLink: () => string;
  readonly documentLink: (documentId: string) => string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly onSignedOut: () => void;
  readonly scheduleCleanup: (cleanup: () => Promise<void>) => void;
  readonly rememberMessageRef: (
    guid: string | undefined,
    messageId: string | undefined,
  ) => void;
  readonly recordRecentOutbound: (text: string, messageId: string) => void;
}

export type SendOneOutcome =
  | "sent"
  | "not_running"
  | "permanent_failed"
  | "uncertain";

// At most once: only a send imsg proves was never dispatched is retried.
export async function sendIMessageOne(
  ctx: IMessageOutboundContext,
  target: IMsgSendTarget,
  text: string,
  options?: IMsgSendOptions,
  teamHubMessageId?: string,
): Promise<SendOneOutcome> {
  let waited = 0;
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; ) {
    if (ctx.isStopped() || ctx.isSessionExpired()) return "not_running";
    const result = await ctx.transport.send(target, text, options);
    if (result.ok) {
      if (teamHubMessageId) {
        if (result.guid) {
          ctx.rememberMessageRef(result.guid, teamHubMessageId);
        } else if (text) {
          ctx.recordRecentOutbound(text, teamHubMessageId);
        }
      }
      return "sent";
    }
    if (result.notRunning) {
      // Nothing was dispatched, so waiting for imsg costs no attempt.
      if (waited >= SEND_NOT_RUNNING_MAX_MS) {
        ctx.log.warn("imessage.send_gave_up", { waited_ms: waited });
        return "not_running";
      }
      waited += SEND_NOT_RUNNING_WAIT_MS;
      await ctx.sleep(SEND_NOT_RUNNING_WAIT_MS);
      continue;
    }
    if (!result.retrySafe) {
      ctx.log.warn("imessage.send_uncertain", {
        target: "chatId" in target ? "chat" : maskHandle(target.to),
      });
      return "uncertain";
    }
    await ctx.sleep(backoffDelay(attempt));
    attempt += 1;
  }
  ctx.log.warn("imessage.send_gave_up", { waited_ms: waited });
  return ctx.isStopped() || ctx.isSessionExpired()
    ? "not_running"
    : "permanent_failed";
}

export async function sendPairedGreeting(
  ctx: IMessageOutboundContext,
  chatId: number | undefined,
  handle: string,
): Promise<void> {
  const target: IMsgSendTarget =
    chatId !== undefined ? { chatId } : { to: handle };
  const greeting = formatChannelPairedGreeting(ctx.t(m.pairedGreeting));
  try {
    const result = await ctx.transport.send(target, greeting);
    ctx.log.info(
      result.ok
        ? "imessage.paired_greeting_sent"
        : "imessage.paired_greeting_failed",
      {},
    );
  } catch {
    ctx.log.warn("imessage.paired_greeting_failed", {});
  }
}

async function sendIMessageDocument(
  ctx: IMessageOutboundContext,
  target: IMsgSendTarget,
  doc: OutboundDocument,
  teamHubMessageId?: string,
): Promise<SendOneOutcome> {
  const fallback = async (reason: string): Promise<SendOneOutcome> => {
    ctx.log.warn("imessage.outbound_document_fallback", {
      document_id: doc.documentId,
      reason,
    });
    const link = ctx.documentLink(doc.documentId);
    const fallbackText = isReachableExternalUrl(link)
      ? ctx.t(m.openDocument, { name: doc.label, link })
      : ctx.t(m.openDocumentInApp, { name: doc.label });
    return sendIMessageOne(
      ctx,
      target,
      fallbackText,
      undefined,
      teamHubMessageId,
    );
  };
  if (!ctx.teamhub.downloadDocument) return fallback("unsupported");
  const downloaded = await ctx.teamhub.downloadDocument(
    doc.documentId,
    MAX_OUTBOUND_DOCUMENT_BYTES,
  );
  if (!downloaded.ok) {
    if (downloaded.status === 401) {
      ctx.onSignedOut();
      return "not_running";
    }
    return fallback(downloaded.code ?? `http_${String(downloaded.status)}`);
  }
  let filename = downloaded.value.filename || doc.label;
  let mediaType = downloaded.value.mediaType;
  let payloadBytes = downloaded.value.bytes;
  // Convert only native online Document projections to PDF for iOS Quick Look;
  // explicit uploaded file attachments (including raw .md files) are delivered
  // as-is so the Human receives the exact file the Agent attached.
  const shouldRenderOnlineDocument =
    downloaded.value.isProjection ?? doc.kind === "document";
  if (shouldRenderOnlineDocument && isMarkdownDocument(filename, mediaType)) {
    const rendered = await renderMarkdownDocument(
      {
        markdown: new TextDecoder("utf-8").decode(payloadBytes),
        downloadedFilename: downloaded.value.filename ?? "",
        label: doc.label,
      },
      ctx.renderHtmlToPdf,
      MAX_OUTBOUND_DOCUMENT_BYTES,
    );
    filename = rendered.filename;
    mediaType = rendered.mediaType;
    payloadBytes = rendered.bytes;
  }
  const safeName = sanitizeFilename(filename, mediaType);
  let staged: StagedAttachment | undefined;
  try {
    staged = await ctx.stageAttachment(safeName, payloadBytes);
  } catch {
    return fallback("stage_failed");
  }
  // Send the attachment without a caption so Messages does not emit a separate
  // duplicate text bubble containing only the filename above the file.
  let outcome: SendOneOutcome;
  try {
    outcome = await sendIMessageOne(
      ctx,
      target,
      "",
      { file: staged.filePath },
      teamHubMessageId,
    );
  } finally {
    ctx.scheduleCleanup(staged.cleanup);
  }
  if (outcome === "not_running") return "not_running";
  if (outcome === "permanent_failed") {
    if (ctx.isStopped() || ctx.isSessionExpired()) return "not_running";
    return fallback("send_failed");
  }
  return outcome;
}

export async function deliverIMessageOutbound(
  ctx: IMessageOutboundContext,
  message: TeamHubMessage,
  roomSeq: number,
): Promise<boolean> {
  if (
    message.author.kind !== "agent" ||
    message.author.id !== ctx.getAgentActorId() ||
    message.message_kind !== "conversation"
  )
    return true;
  const target = await ctx.resolveTarget();
  if (!target) {
    ctx.log.warn("imessage.send_no_target", { room_seq: roomSeq });
    return true;
  }
  const documents = message.card ? [] : outboundDocuments(message);
  let chunks: string[];
  let pending: PendingCard | undefined;
  if (message.card) {
    const hints = cardHints(ctx.t);
    const formatted = formatPendingCard(
      message.card as DecisionCardLike,
      ctx.getHumanActorId(),
      hints,
    );
    if (formatted) {
      chunks = channelChunks(formatted.text, IMESSAGE_CHUNK_MAX);
      pending = toStoredPendingCard(formatted.state, target, message.id);
    } else {
      const notice = formatUnsupportedCardNotice(
        message.card as DecisionCardLike,
        ctx.chatLink(),
        hints,
      );
      chunks = notice ? channelChunks(notice, IMESSAGE_CHUNK_MAX) : [];
    }
  } else {
    chunks = channelText(
      outboundMessageBody(message, documents),
      IMESSAGE_CHUNK_MAX,
    );
  }
  if (chunks.length === 0 && documents.length === 0) return true;
  // Clear an older pending card only when a new card supersedes it; ordinary
  // follow-up text leaves an unanswered pending card armed.
  ctx.store.update({
    inFlightSeq: roomSeq,
    ...(pending ? { pendingCard: null } : {}),
  });
  const sendToTarget = async (
    sendTarget: IMsgSendTarget,
  ): Promise<{
    sent: boolean;
    anyDispatched: boolean;
    blockedNotRunning: boolean;
    filesSent: number;
  }> => {
    let sent = true;
    let anyDispatched = false;
    let blockedNotRunning = false;
    for (const chunk of chunks) {
      const outcome = await sendIMessageOne(
        ctx,
        sendTarget,
        chunk,
        undefined,
        message.id,
      );
      if (outcome === "sent" || outcome === "uncertain") anyDispatched = true;
      if (outcome !== "sent") {
        sent = false;
        if (outcome === "not_running") blockedNotRunning = true;
        break;
      }
    }
    let filesSent = 0;
    if (sent && documents.length > 0) {
      for (const doc of documents) {
        const outcome = await sendIMessageDocument(
          ctx,
          sendTarget,
          doc,
          message.id,
        );
        if (outcome === "sent" || outcome === "uncertain") anyDispatched = true;
        if (outcome === "sent") {
          filesSent += 1;
        } else {
          sent = false;
          if (
            outcome === "not_running" ||
            ctx.isStopped() ||
            ctx.isSessionExpired()
          ) {
            blockedNotRunning = true;
            break;
          }
        }
      }
    }
    return { sent, anyDispatched, blockedNotRunning, filesSent };
  };

  let attempt = await sendToTarget(target);
  if (
    !attempt.sent &&
    !attempt.anyDispatched &&
    !attempt.blockedNotRunning &&
    "chatId" in target
  ) {
    // Chat was permanently rejected by imsg (e.g. deleted mid-flight); evict
    // cached chat metadata and fall back once to the handle target.
    ctx.invalidateChat?.(target.chatId);
    const fallbackTarget = await ctx.resolveTarget();
    if (fallbackTarget && !("chatId" in fallbackTarget)) {
      if (pending) pending = { ...pending, chatTarget: fallbackTarget };
      attempt = await sendToTarget(fallbackTarget);
    }
  }
  const { sent, anyDispatched, blockedNotRunning, filesSent } = attempt;
  ctx.log.info("imessage.outbound", {
    room_seq: roomSeq,
    chunks: chunks.length,
    documents: documents.length || undefined,
    files_sent: filesSent || undefined,
    sent,
    card: pending
      ? "kind" in pending
        ? pending.kind
        : "question"
      : message.card
        ? "link"
        : undefined,
  });
  if (blockedNotRunning && !anyDispatched) {
    ctx.store.update({ inFlightSeq: null });
    return false;
  }
  if (sent && pending) ctx.store.update({ pendingCard: pending });
  return true;
}
