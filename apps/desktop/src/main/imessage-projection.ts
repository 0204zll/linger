import type {
  CardFormattingHints,
  PendingCardState,
} from "@linger/service-kit/channel-bridge";

import type { Translate } from "../i18n/language.js";
import { normalizeIMessageHandle } from "./config.js";
import {
  inboundAttachments,
  type InboundAttachment,
} from "./imessage-attachments.js";
import type { PendingCard } from "./imessage-state.js";
import type { TeamHubMessage } from "./imessage-teamhub.js";
import { imessageMessages as m } from "./imessage.messages.js";
import type { IMsgMessage, IMsgSendTarget } from "./imsg-rpc.js";

export type Admission =
  | {
      readonly accept: true;
      readonly text: string;
      readonly attachments: readonly InboundAttachment[];
      readonly chatId?: number;
      readonly replyToGuid?: string;
      readonly replyToText?: string;
    }
  | { readonly accept: false; readonly reason: string };

export interface OutboundDocument {
  readonly documentId: string;
  readonly label: string;
  readonly kind: "document" | "file";
}

// The prefilled pairing text is a few words; anything longer could list every
// code at once.
const PAIRING_TEXT_MAX_WORDS = 8;

// Strips Messages account/URI prefixes ("E:", "P:", "mailto:", "tel:") before
// normalizing as an iMessage handle.
export function normalizeAccountHandle(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(/^(?:[EP]:|mailto:|tel:)/i, "")
    .trim();
  return cleaned ? normalizeIMessageHandle(cleaned) : undefined;
}

// Which Messages rows become the person's own Messages in their iMessage
// Channel Room: new one-to-one texts or attachments from one of their allowed
// external handles, excluding rows from or sent to this Mac's own signed-in
// iMessage account (same-account self-chat is not supported).
export function admitInbound(
  message: IMsgMessage,
  handles: readonly string[],
  selfHandles: ReadonlySet<string> | readonly string[] = [],
): Admission {
  if (message.type) return { accept: false, reason: "mutation" };
  if (message.is_group !== false) return { accept: false, reason: "group" };
  if (message.is_from_me !== false) return { accept: false, reason: "from_me" };
  const raw = message.sender?.trim() ? message.sender : message.chat_identifier;
  const sender = normalizeAccountHandle(raw);
  const chatPeer = normalizeAccountHandle(message.chat_identifier);
  const localDestination = normalizeAccountHandle(
    message.destination_caller_id,
  );
  const self = new Set<string>();
  for (const entry of selfHandles) {
    const normalized = normalizeAccountHandle(entry);
    if (normalized) self.add(normalized);
  }
  const isSelf = (handle: string | undefined): boolean =>
    Boolean(handle && (handle === localDestination || self.has(handle)));
  if (isSelf(sender) || isSelf(chatPeer))
    return { accept: false, reason: "self_account" };
  if (!sender || !handles.includes(sender))
    return { accept: false, reason: "unknown_sender" };
  const text = (message.text ?? "").trim();
  const attachments = inboundAttachments(message.attachments);
  if (!text && attachments.length === 0)
    return { accept: false, reason: "empty" };
  const replyToGuid =
    message.thread_originator_guid?.trim() ||
    message.reply_to_guid?.trim() ||
    undefined;
  const replyToText = replyToGuid
    ? message.reply_to_text?.trim() || undefined
    : undefined;
  return {
    accept: true,
    text,
    attachments,
    ...(typeof message.chat_id === "number" ? { chatId: message.chat_id } : {}),
    ...(replyToGuid ? { replyToGuid } : {}),
    ...(replyToText ? { replyToText } : {}),
  };
}

// The handle a one-to-one text carrying the pairing code came from. The code
// must stand as its own word, so a longer number that contains it does not
// pair.
export function pairingSender(
  message: IMsgMessage,
  code: string,
): string | undefined {
  if (message.is_from_me !== false || !carriesPairingCode(message, code))
    return undefined;
  const raw = message.sender?.trim() ? message.sender : message.chat_identifier;
  return normalizeAccountHandle(raw);
}

// Whether a one-to-one text carries the pairing code, whoever sent it.
export function carriesPairingCode(
  message: IMsgMessage,
  code: string,
): boolean {
  if (message.type || message.is_group !== false) return false;
  const target = code.toLowerCase();
  const words = (message.text ?? "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  return words.length <= PAIRING_TEXT_MAX_WORDS && words.includes(target);
}

// Ordered, deduplicated documents and attachments attached to an Agent Message.
export function outboundDocuments(message: TeamHubMessage): OutboundDocument[] {
  const seen = new Set<string>();
  const out: OutboundDocument[] = [];
  for (const attachment of message.attachments ?? []) {
    if (!attachment.available || seen.has(attachment.document_id)) continue;
    seen.add(attachment.document_id);
    out.push({
      documentId: attachment.document_id,
      label: attachment.filename,
      kind: "file",
    });
  }
  for (const segment of message.segments ?? []) {
    if (segment.type === "file" && !seen.has(segment.document_id)) {
      seen.add(segment.document_id);
      out.push({
        documentId: segment.document_id,
        label: segment.filename || segment.content,
        kind: "file",
      });
      continue;
    }
    if (segment.type !== "document" || seen.has(segment.document_id)) continue;
    seen.add(segment.document_id);
    out.push({
      documentId: segment.document_id,
      label: segment.content,
      kind: "document",
    });
  }
  return out;
}

// Message body without trailing file or document-card labels that are delivered
// as separate file attachments right after the text.
export function outboundMessageBody(
  message: TeamHubMessage,
  deliveringDocuments: readonly OutboundDocument[],
): string {
  if (deliveringDocuments.length === 0 || !message.segments?.length)
    return message.raw_message;
  const deliveredIds = new Set(deliveringDocuments.map((d) => d.documentId));
  let omittedCard = false;
  const parts: string[] = [];
  for (const segment of message.segments) {
    if (segment.type === "file" && deliveredIds.has(segment.document_id)) {
      omittedCard = true;
      continue;
    }
    if (
      segment.type === "document" &&
      deliveredIds.has(segment.document_id) &&
      (segment.presentation === "card" || segment.presentation === "canvas")
    ) {
      omittedCard = true;
      continue;
    }
    parts.push(segment.content);
  }
  return omittedCard ? parts.join("") : message.raw_message;
}

export function cardHints(t: Translate): CardFormattingHints {
  return {
    replyRadioOrOther: t(m.replyRadioOrOther),
    replyCheckboxOrOther: t(m.replyCheckboxOrOther),
    approveOption: t(m.approveOption),
    denyOption: t(m.denyOption),
    replyApproveOrDeny: t(m.replyApproveOrDeny),
    openLingerToReview: (title, url) =>
      url
        ? `${title}\n${t(m.openToAnswer, { link: url })}`
        : t(m.openToAnswerInApp, { title }),
  };
}

export function cloneAnswers(
  answers: Readonly<Record<string, string | readonly string[]>>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(answers)) {
    out[key] = typeof value === "string" ? value : [...value];
  }
  return out;
}

export function toStoredPendingCard(
  state: PendingCardState,
  chatTarget: IMsgSendTarget,
  messageId: string,
): PendingCard {
  if (state.kind === "question") {
    return {
      kind: "question",
      chatTarget,
      messageId,
      decisionId: state.decisionId,
      version: state.version,
      title: state.title,
      questions: state.questions.map((q) => ({
        id: q.id,
        prompt: q.prompt,
        input: q.input,
        options: q.options.map((o) => ({ id: o.id, label: o.label })),
      })),
      currentIndex: state.currentIndex,
      answers: cloneAnswers(state.answers),
    };
  }
  return {
    kind: "approval",
    chatTarget,
    messageId,
    decisionId: state.decisionId,
    version: state.version,
    title: state.title,
    decisionKind: state.decisionKind,
  };
}

export function toPendingCardState(card: PendingCard): PendingCardState {
  if (card.kind === "question") {
    return {
      kind: "question",
      decisionId: card.decisionId,
      version: card.version,
      title: card.title,
      questions: card.questions,
      currentIndex: card.currentIndex,
      answers: card.answers,
    };
  }
  return {
    kind: "approval",
    decisionId: card.decisionId,
    version: card.version,
    title: card.title,
    decisionKind: card.decisionKind,
  };
}
