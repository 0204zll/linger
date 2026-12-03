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
import type { VoiceLiveLine } from "./live/voice-live-arbiter";
import { voiceChatMessages as m } from "./voice-chat.messages";
import { FadingText } from "./fading-text";
import { useOptionalVoiceModeSession } from "./voice-mode-session";

export interface VoiceLiveDraft {
  actor: TeamHubActorRef;
  error?: string;
  errorCode?: string;
  /** Epoch ms when this draft first appeared, for conversation-time grouping. */
  startedAt?: number;
  statusLabel: string;
  text: string;
}

export interface VoiceLiveReply {
  actor: TeamHubActorRef;
  id: string;
  /** True while the live model is still generating this reply. */
  pending: boolean;
  text: string;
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
  startedAt,
  transcript,
}: {
  actor: TeamHubActorRef | undefined;
  excludedMessageIdsByLineId?: ReadonlyMap<string, ReadonlySet<string>>;
  messages: readonly TeamHubMessage[];
  startedAt: string;
  transcript: readonly VoiceLiveLine[];
}): {
  replies: VoiceLiveReply[];
  settledMessageIds: ReadonlySet<string>;
} {
  const since = Date.parse(startedAt) - LIVE_REPLY_MATCH_SKEW_MS;
  const persistedReplies = actor
    ? messages.filter(
        (message) =>
          message.message_kind === "conversation" &&
          message.author.kind === "agent" &&
          message.author.id === actor.id &&
          Date.parse(message.created_at) >= since &&
          message.raw_message.trim() !== "",
      )
    : [];
  const settledMessageIds = new Set<string>();
  const replies: VoiceLiveReply[] = [];
  let nextPersistedIndex = 0;
  for (const line of transcript) {
    if (line.speaker !== "live" || !line.text.trim()) continue;
    if (!line.pending && !line.id.endsWith(":reply")) continue;
    const normalized = normalizeLiveReplyText(line.text);
    const excluded = excludedMessageIdsByLineId?.get(line.id);
    let matched: TeamHubMessage | undefined;
    let matchIndex = -1;
    if (!line.pending) {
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
  return { replies, settledMessageIds };
}

export function VoiceLiveReplyRow({
  reply,
  startsGroup = true,
}: {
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
            <div className="room-message-bubble voice-live-fade-in min-w-0">
              <div className="message-row-body text-app-ink">
                <div className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]">
                  <p className="whitespace-pre-line">
                    <FadingText text={reply.text} />
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

export function VoiceLiveDraftRow({
  draft,
  startsGroup = true,
  tenantId,
}: {
  draft: VoiceLiveDraft;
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
              <div className="room-message-bubble voice-live-fade-in min-w-0">
                <div className="message-row-body text-app-ink">
                  <div className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]">
                    <p className="whitespace-pre-line">
                      <FadingText text={draft.text} />
                    </p>
                  </div>
                </div>
              </div>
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
