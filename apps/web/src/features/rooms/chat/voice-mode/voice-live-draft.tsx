import { use, useState } from "react";

import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { LazyVoiceKeyDialog } from "@/features/rooms/voice-control/lazy-voice-key-dialog";
import { VoiceCapabilitiesContext } from "@/features/rooms/voice-control/voice-control-context";
import { VoiceLocalSpeechCtaButton } from "@/features/rooms/voice-control/voice-local-speech-cta";
import { canOfferSwitchToLocalSpeech } from "@/features/rooms/voice-control/voice-speech-switch";
import { ActorAvatar } from "../../members/actor-avatar";
import { useT } from "@/i18n/use-translation";
import { isTimelineMessage } from "../message-grouping";
import type { PendingRoomMessage } from "../message-row";
import { voiceTurnEventIdFromKey } from "./voice-turn-key";
import { MessageBubble } from "../message-bubble";
import type { VoiceLiveLine } from "./live/voice-live-arbiter";
import { voiceChatMessages as m } from "./voice-chat.messages";
import { FadingText } from "./fading-text";
import { spokenSeparator } from "./spoken-text";
import { useOptionalVoiceModeSession } from "./voice-mode-session";

export interface VoiceLiveDraftTurn {
  readonly id: string;
  readonly text: string;
}

export interface VoiceLiveDraft {
  actor: TeamHubActorRef;
  error?: string;
  errorCode?: string;
  /** True when backed by a Live voice session where unanswered turns merge on continuation. */
  live?: boolean;
  /** Finalized user turns from the live transcript that may already be persisted. */
  settledTurnIds?: ReadonlySet<string>;
  /** Finalized turns waiting to enter the outbox, each kept as its own bubble. */
  turns?: readonly VoiceLiveDraftTurn[];
  /** Currently spoken partial words after any finalized turns. */
  speakingText?: string;
  speakingTurnId?: string;
  /** True while this draft row is actively receiving streaming speech deltas. */
  streaming?: boolean;
  /** Epoch ms when this draft first appeared, for conversation-time grouping. */
  startedAt?: number;
  statusLabel: string;
  text: string;
}

export interface VoiceLiveReply {
  /** Next transcript row already visible in the Room, including its outbox. */
  beforeMessageId?: string;
  actor: TeamHubActorRef;
  id: string;
  /** True while the live model is still generating this reply. */
  pending: boolean;
  text: string;
}

export type VoiceLiveTimelineEntry =
  | {
      readonly animateEnter: boolean;
      readonly draft: VoiceLiveDraft;
      readonly isFirstDraft: boolean;
      readonly key: string;
      readonly kind: "draft";
    }
  | {
      readonly key: string;
      readonly kind: "reply";
      readonly reply: VoiceLiveReply;
    };

function liveReplyTurnId(replyId: string): string | undefined {
  return replyId.endsWith(":reply")
    ? replyId.slice(0, -":reply".length)
    : undefined;
}

function joinContinuationText(previousText: string, speakingText: string) {
  const prev = previousText.trim();
  const next = speakingText.trim();
  if (!prev) return next;
  if (!next) return prev;
  if (next.startsWith(prev)) return next;
  return `${prev}${spokenSeparator(prev, next)}${next}`;
}

function canMergeSpeakingIntoLastTurn({
  draft,
  lastTurn,
  pendingTurnIds,
  replies,
  speakingText,
  turnIds,
}: {
  readonly draft: VoiceLiveDraft;
  readonly lastTurn: VoiceLiveDraftTurn | undefined;
  readonly pendingTurnIds?: ReadonlySet<string>;
  readonly replies: readonly VoiceLiveReply[];
  readonly speakingText: string;
  readonly turnIds: ReadonlySet<string>;
}): boolean {
  if (!draft.live || !lastTurn || !speakingText) return false;
  // In Live mode, speaking again before the Agent has emitted any reply for
  // the last unpersisted turn continues and merges into that turn on commit.
  return !replies.some((reply) => {
    const turnId = liveReplyTurnId(reply.id);
    if (turnId === lastTurn.id) return true;
    if (!reply.pending) return false;
    return (
      !turnId ||
      (!turnIds.has(turnId) &&
        !pendingTurnIds?.has(turnId) &&
        !draft.settledTurnIds?.has(turnId))
    );
  });
}

/** Counts how many draft rows `buildVoiceLiveTimelineEntries` will emit. */
export function countVoiceLiveDraftEntries(
  draft: VoiceLiveDraft | null | undefined,
  replies: readonly VoiceLiveReply[] = [],
  pendingTurnIds?: ReadonlySet<string>,
): number {
  if (!draft) return 0;
  if (draft.turns === undefined) {
    return draft.text || draft.error ? 1 : 0;
  }
  const turns = draft.turns.filter((turn) => turn.text.trim() !== "");
  const turnIds = new Set(turns.map((turn) => turn.id));
  const rawSpeaking = (draft.speakingText ?? "").trim();
  const speakingText =
    rawSpeaking ||
    (turns.length === 0 && !draft.error ? draft.text.trim() : "");
  const mergesIntoLastTurn = canMergeSpeakingIntoLastTurn({
    draft,
    lastTurn: turns[turns.length - 1],
    pendingTurnIds,
    replies,
    speakingText,
    turnIds,
  });
  return (
    turns.length +
    ((!mergesIntoLastTurn && speakingText) ||
    (draft.error && turns.length === 0)
      ? 1
      : 0)
  );
}

/**
 * Orders unsettled live user turns, active partial speech, and live Agent
 * replies into one stable timeline sequence so each user turn keeps its own
 * bubble and each reply stays paired beneath its turn across `reply_done` and
 * outbox handoff.
 */
export function buildVoiceLiveTimelineEntries({
  draft,
  pendingTurnIds,
  replies,
}: {
  draft?: VoiceLiveDraft;
  pendingTurnIds?: ReadonlySet<string>;
  replies: readonly VoiceLiveReply[];
}): {
  readonly entries: readonly VoiceLiveTimelineEntry[];
  readonly hasLeadingReplies: boolean;
} {
  if (!draft) {
    return {
      entries: replies.map((reply) => ({
        key: reply.id,
        kind: "reply" as const,
        reply,
      })),
      hasLeadingReplies: replies.length > 0,
    };
  }

  // Legacy callers that supply a single flat draft keep the two-slot ordering.
  if (draft.turns === undefined) {
    const leading = replies.filter((reply) => !reply.pending);
    const trailing = replies.filter((reply) => reply.pending);
    const entries: VoiceLiveTimelineEntry[] = leading.map((reply) => ({
      key: reply.id,
      kind: "reply",
      reply,
    }));
    if (draft.text || draft.error) {
      entries.push({
        animateEnter: true,
        draft,
        isFirstDraft: true,
        key: "voice-live-draft",
        kind: "draft",
      });
    }
    for (const reply of trailing) {
      entries.push({ key: reply.id, kind: "reply", reply });
    }
    return { entries, hasLeadingReplies: leading.length > 0 };
  }

  const turns = draft.turns.filter((turn) => turn.text.trim() !== "");
  const turnIds = new Set(turns.map((turn) => turn.id));
  const repliesByTurnId = new Map<string, VoiceLiveReply[]>();
  const leadingReplies: VoiceLiveReply[] = [];
  const trailingReplies: VoiceLiveReply[] = [];

  for (const reply of replies) {
    const turnId = liveReplyTurnId(reply.id);
    if (turnId && turnIds.has(turnId)) {
      const list = repliesByTurnId.get(turnId);
      if (list) list.push(reply);
      else repliesByTurnId.set(turnId, [reply]);
    } else if (turnId && turnId === draft.speakingTurnId) {
      // A full-duplex answer can finish while its question is still partial.
      // Keep it below that question across the handoff to the final turn.
      trailingReplies.push(reply);
    } else if (
      !reply.pending ||
      (turnId &&
        (pendingTurnIds?.has(turnId) || draft.settledTurnIds?.has(turnId)))
    ) {
      leadingReplies.push(reply);
    } else {
      trailingReplies.push(reply);
    }
  }

  const rawSpeaking = (draft.speakingText ?? "").trim();
  const speakingText =
    rawSpeaking ||
    (turns.length === 0 && !draft.error ? draft.text.trim() : "");
  const mergesIntoLastTurn = canMergeSpeakingIntoLastTurn({
    draft,
    lastTurn: turns[turns.length - 1],
    pendingTurnIds,
    replies,
    speakingText,
    turnIds,
  });

  const entries: VoiceLiveTimelineEntry[] = leadingReplies.map((reply) => ({
    key: reply.id,
    kind: "reply",
    reply,
  }));
  let emittedFirstDraft = false;

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    const isLastTurn = index === turns.length - 1;
    const mergedText =
      isLastTurn && mergesIntoLastTurn
        ? joinContinuationText(turn.text, speakingText)
        : turn.text;
    const attachErrorHere =
      Boolean(draft.error) &&
      isLastTurn &&
      (!speakingText || mergesIntoLastTurn);
    entries.push({
      animateEnter: false,
      draft: {
        actor: draft.actor,
        ...(attachErrorHere
          ? { error: draft.error, errorCode: draft.errorCode }
          : {}),
        startedAt: draft.startedAt,
        statusLabel: draft.statusLabel,
        streaming: isLastTurn && mergesIntoLastTurn,
        text: mergedText,
      },
      isFirstDraft: !emittedFirstDraft,
      key: `voice-live-turn:${turn.id}`,
      kind: "draft",
    });
    emittedFirstDraft = true;
    for (const reply of repliesByTurnId.get(turn.id) ?? []) {
      entries.push({ key: reply.id, kind: "reply", reply });
    }
  }

  if (
    (!mergesIntoLastTurn && speakingText) ||
    (draft.error && turns.length === 0)
  ) {
    entries.push({
      animateEnter: true,
      draft: {
        actor: draft.actor,
        error: draft.error,
        errorCode: draft.errorCode,
        startedAt: draft.startedAt,
        statusLabel: draft.statusLabel,
        streaming: Boolean(speakingText),
        text: speakingText,
      },
      isFirstDraft: !emittedFirstDraft,
      key: draft.speakingTurnId
        ? `voice-live-turn:${draft.speakingTurnId}`
        : "voice-live-speaking",
      kind: "draft",
    });
  }

  for (const reply of trailingReplies) {
    entries.push({ key: reply.id, kind: "reply", reply });
  }

  return { entries, hasLeadingReplies: leadingReplies.length > 0 };
}

/** Clock-skew buffer when matching live transcript lines to persisted messages. */
const LIVE_REPLY_MATCH_SKEW_MS = 5_000;

function normalizeLiveReplyText(text: string) {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Resolves live Agent reply lines that have not yet landed in TeamHub's
 * persisted timeline, and identifies persisted reply IDs that already streamed
 * live so their handoff does not replay entrance animations.
 */
export function resolveRoomLiveReplies({
  actor,
  excludedMessageIdsByLineId,
  messages,
  pendingMessages = [],
  startedAt,
  transcript,
}: {
  actor: TeamHubActorRef | undefined;
  excludedMessageIdsByLineId?: ReadonlyMap<string, ReadonlySet<string>>;
  messages: readonly TeamHubMessage[];
  pendingMessages?: readonly Pick<
    PendingRoomMessage,
    "clientId" | "voiceLiveTurn"
  >[];
  startedAt: string;
  transcript: readonly VoiceLiveLine[];
}): {
  finalizedUserTurnIds: ReadonlySet<string>;
  replies: VoiceLiveReply[];
  settledMessageIds: ReadonlySet<string>;
} {
  const since = Date.parse(startedAt) - LIVE_REPLY_MATCH_SKEW_MS;
  const visible = new Set(
    messages.filter(isTimelineMessage).map((message) => message.id),
  );
  const queued = new Map(
    pendingMessages.map((message) => [
      message.voiceLiveTurn?.turn_id ??
        voiceTurnEventIdFromKey(message.clientId),
      message.clientId,
    ]),
  );
  const persistedReplies = actor
    ? messages.filter(
        (message) =>
          visible.has(message.id) &&
          message.message_kind === "conversation" &&
          message.author.kind === "agent" &&
          message.author.id === actor.id &&
          Date.parse(message.created_at) >= since &&
          message.raw_message.trim() !== "",
      )
    : [];
  const finalizedUserTurnIds = new Set<string>();
  const settledMessageIds = new Set<string>();
  const replies: VoiceLiveReply[] = [];
  // An interrupted reply may never get a matching saved message. Keep it
  // before the first later line that reached the Room, just as in the call.
  let unplaced = 0;
  function placeBefore(messageId: string) {
    while (unplaced < replies.length)
      replies[unplaced++]!.beforeMessageId = messageId;
  }
  let nextPersistedIndex = 0;
  for (const line of transcript) {
    if (line.speaker === "you" && !line.pending && line.id) {
      const messageId =
        line.messageId && visible.has(line.messageId)
          ? line.messageId
          : queued.get(line.id);
      if (messageId) placeBefore(messageId);
      finalizedUserTurnIds.add(line.id);
      continue;
    }
    if (line.speaker !== "live" || !line.text.trim()) continue;
    if (!line.pending && !line.id.endsWith(":reply")) continue;
    const normalized = normalizeLiveReplyText(line.text);
    const excluded = excludedMessageIdsByLineId?.get(line.id);
    let matched: TeamHubMessage | undefined;
    let matchIndex = -1;
    // Also settle a pending live line when a post-baseline persisted message
    // arrives via SSE ahead of LiveKit's reply_done event so the timeline never
    // flashes two identical reply bubbles before deduplicating.
    if (!line.pending || excluded !== undefined) {
      for (
        let index = nextPersistedIndex;
        index < persistedReplies.length;
        index += 1
      ) {
        const message = persistedReplies[index];
        if (!message || excluded?.has(message.id)) continue;
        if (normalizeLiveReplyText(message.raw_message) === normalized) {
          matched = message;
          matchIndex = index;
          break;
        }
      }
    }
    if (matched) {
      placeBefore(matched.id);
      settledMessageIds.add(matched.id);
      nextPersistedIndex = matchIndex + 1;
      continue;
    }
    if (actor && (line.pending || line.id.endsWith(":reply"))) {
      replies.push({
        actor,
        id: line.id,
        pending: Boolean(line.pending),
        text: line.text,
      });
    }
  }
  return { finalizedUserTurnIds, replies, settledMessageIds };
}

function VoiceLiveParagraphs({ text }: { text: string }) {
  // Split blank-line paragraph breaks into separate <p> elements so spacing
  // matches MessageMarkdown's 8px paragraph margin instead of a full empty line.
  const paragraphs = text.split(/\n[ \t]*\n+/u).filter((part) => part !== "");
  const items = paragraphs.length > 0 ? paragraphs : [text];
  return items.map((paragraph, index) => (
    <p
      className={
        index > 0
          ? "whitespace-pre-line voice-live-fade-in"
          : "whitespace-pre-line"
      }
      key={index}
    >
      <FadingText text={paragraph} />
    </p>
  ));
}

export function VoiceLiveReplyRow({
  hasReply = false,
  reply,
  startsGroup = true,
}: {
  /** Reserves the same action-button lane width as committed MessageRow. */
  hasReply?: boolean;
  reply: VoiceLiveReply;
  startsGroup?: boolean;
}) {
  const t = useT();
  if (!reply.text.trim()) return null;
  return (
    <article
      aria-label={t(m.liveReply)}
      className="room-message-card message-row"
      data-author-kind="agent"
      data-current-actor="false"
      data-group-start={startsGroup}
      data-has-reply={hasReply ? "true" : undefined}
      data-voice-live-reply="true"
    >
      <div className="room-message-avatar">
        {startsGroup ? (
          <ActorAvatar
            actorId={reply.actor.id}
            kind={reply.actor.kind}
            name={reply.actor.display_name}
            size="sm"
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {startsGroup ? (
          <div className="room-message-header flex min-w-0 items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
              <span className="room-message-author inline-flex max-w-full items-center truncate rounded text-sm leading-5 text-app-ink">
                <span className="truncate">{reply.actor.display_name}</span>
              </span>
            </div>
          </div>
        ) : null}
        <div className="room-message-body-line flex min-w-0 items-end">
          <div className="room-message-body-main min-w-0">
            <MessageBubble
              className="room-message-bubble voice-live-fade-in min-w-0"
              contentKey={reply.text}
              streaming={reply.pending}
            >
              <div className="message-row-body text-app-ink">
                <div className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]">
                  <VoiceLiveParagraphs text={reply.text} />
                </div>
              </div>
            </MessageBubble>
          </div>
        </div>
      </div>
    </article>
  );
}

export function VoiceLiveDraftRow({
  animateEnter = true,
  draft,
  hasReply = false,
  startsGroup = true,
  tenantId,
}: {
  animateEnter?: boolean;
  draft: VoiceLiveDraft;
  /** Reserves the same action-button lane width as committed MessageRow. */
  hasReply?: boolean;
  startsGroup?: boolean;
  tenantId?: string;
}) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const voiceSession = useOptionalVoiceModeSession();
  const policy = use(VoiceCapabilitiesContext)?.policy;
  const [localDialogTenantId, setLocalDialogTenantId] = useState<string>();
  const resolvedTenantId = tenantId ?? draft.actor.tenant_id;
  const canSwitchToLocal = Boolean(
    draft.error &&
    resolvedTenantId &&
    canOfferSwitchToLocalSpeech(policy, draft.errorCode),
  );
  if (!draft.text && !draft.error) return null;
  return (
    <article
      aria-label={t(m.liveDraft)}
      className="room-message-card message-row"
      data-author-kind="human"
      data-current-actor="true"
      data-group-start={startsGroup}
      data-has-reply={hasReply ? "true" : undefined}
      data-voice-live-draft="true"
    >
      <div className="room-message-avatar">
        {startsGroup ? (
          <ActorAvatar
            actorId={draft.actor.id}
            kind={draft.actor.kind}
            name={draft.actor.display_name}
            size="sm"
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {draft.text ? (
          // Mirror the committed MessageRow bubble hierarchy (.room-message-body-line
          // -> .room-message-body-main -> .room-message-bubble -> .message-row-body
          // -> .message-markdown) so live draft, PendingMessageRow, and committed
          // rows share the exact same max-width and line wrapping without jumping.
          <div className="room-message-body-line flex min-w-0 items-end">
            <div className="room-message-body-main min-w-0">
              <MessageBubble
                className={
                  animateEnter
                    ? "room-message-bubble voice-live-fade-in min-w-0"
                    : "room-message-bubble min-w-0"
                }
                contentKey={draft.text}
                streaming={draft.streaming ?? animateEnter}
              >
                <div className="message-row-body text-app-ink">
                  <div className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]">
                    <VoiceLiveParagraphs text={draft.text} />
                  </div>
                </div>
              </MessageBubble>
            </div>
          </div>
        ) : null}
        {draft.error ? (
          <div className="mt-1 flex flex-col items-start gap-1">
            <p className="text-xs text-app-danger" role="alert">
              {draft.error}
            </p>
            {canSwitchToLocal ? (
              <VoiceLocalSpeechCtaButton
                onOpenDialog={
                  runtime ? (id) => setLocalDialogTenantId(id) : undefined
                }
                policy={policy}
                tenantId={resolvedTenantId}
                variant="link"
              />
            ) : null}
          </div>
        ) : null}
        {localDialogTenantId ? (
          <LazyVoiceKeyDialog
            onClose={() => setLocalDialogTenantId(undefined)}
            onReady={() => {
              setLocalDialogTenantId(undefined);
              voiceSession?.exit();
            }}
            policy={policy}
            preferLocal
            providers={["soniox"]}
            tenantId={localDialogTenantId}
          />
        ) : null}
      </div>
    </article>
  );
}
