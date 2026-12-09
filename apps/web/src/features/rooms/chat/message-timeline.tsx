import {
  Cancel01Icon,
  Clock01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import {
  formatMessageTime,
  isRoomNotice,
  messageStartsConversation,
  timeStartsConversation,
} from "./message-grouping";
import { Icon } from "@/components/ui/icon";
import { useRoomRenderTiming } from "../room-render-timing";
import {
  activityStatusLine,
  recoveryRetryMessage,
  toolAppearance,
  toolPresentation,
  toolInputFromEntries,
} from "../runtime-status/runtime-tool-presentation";
import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import {
  AgentAvatarStatusContext,
  type AgentAvatarStatus,
} from "../members/agent-avatar-status-context";
import {
  isRunInterruption,
  runtimeFailureLineReason,
  runtimeFailureMessage,
} from "../runtime-status/runtime-failure-message";
import type { RuntimeExecutionFailure } from "../runtime-status/runtime-presentation-events";
import { Fragment, type ReactNode, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  TeamHubDocumentPreviewTarget,
  TeamHubMessagePresentation,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubRunStatus,
  TeamHubMessageFileSegment,
  TeamHubMessageReactionId,
  TeamHubRoomRunCancelResult,
  TeamHubRoomRunRedeliverResult,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import {
  projectRuntimeChatPresentation,
  type RuntimeActivityPresentation,
  type RuntimeChatPresentation,
  type RuntimeOutputPresentation,
  type RuntimePlanPresentation,
  type RuntimeStatusMark,
} from "@/features/rooms/runtime-status/runtime-presentation-events";

import { AgentRunResendButton, AgentRunStopButton } from "./room-run-controls";
import { ChatTimelineNotice } from "./chat-notice-bar";
import {
  useAgentStatusLine,
  type AgentStatusLineContent,
  type AgentStatusLineItem,
  type AgentStatusLineShown,
} from "./agent-status-line";
import {
  buildVoiceLiveTimelineEntries,
  VoiceLiveDraftRow,
  VoiceLiveReplyRow,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { collectPendingVoiceTurnIds } from "./voice-mode/voice-turn-key";
import type { RoomCardDecision } from "../cards/room-message-card-contract";
import type { DocumentCardMetadata } from "../files/document-card-metadata";
import { ActorAvatar } from "../members/actor-avatar";
import { isRunWorking } from "@/features/teamhub/run-status";
import {
  MessageRow,
  PendingMessageRow,
  type PendingRoomMessage,
} from "./message-row";
import {
  LoadingOlderMessages,
  MessageTimelineEmptyState,
} from "./message-timeline-placeholders";
import { useMessageFilePreview } from "./use-message-file-preview";
import { useTimelineMessageGroups } from "./use-timeline-message-groups";

const EMPTY_LABELS: Readonly<Record<string, string>> = {};
const EMPTY_ACTOR_KINDS: Readonly<Record<string, "human" | "agent">> = {};
const EMPTY_DOCUMENT_IDS: ReadonlySet<string> = new Set();
const EMPTY_DOCUMENT_METADATA: Readonly<Record<string, DocumentCardMetadata>> =
  {};
const EMPTY_RUN_STATUSES: TeamHubRunStatus[] = [];
const EMPTY_RUNTIME_EVENTS: Readonly<
  Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
> = {};

const EMPTY_STATIC_AGENT_ACTOR_IDS: ReadonlySet<string> = new Set();
const EMPTY_VOICE_LIVE_REPLIES: readonly VoiceLiveReply[] = [];

type LinkedSourceMessage =
  | { kind: "error"; retry: () => void }
  | { kind: "loading" }
  | { kind: "ready"; message: TeamHubMessage };

export type MessageTimelineBottomClearance =
  | "default"
  | "pill"
  | "dock_with_pill";

interface MessageTimelineProps {
  actorDisplayNames?: Readonly<Record<string, string>>;
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  bottomClearance?: MessageTimelineBottomClearance;
  canLoadOlder: boolean;
  currentActorId?: string;
  documentTitles?: Readonly<Record<string, string>>;
  documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  loadingDocumentIds?: ReadonlySet<string>;
  loadingOlder: boolean;
  linkedSource?: LinkedSourceMessage;
  messageFilePreview?: "enabled" | "disabled";
  messages: TeamHubMessage[];
  /** Messages are about to appear, so an empty Room is not a fresh start. */
  messagesArriving?: boolean;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  scopeKey?: readonly string[];
  /** Committed live reply IDs that already streamed in place via VoiceLiveReplyRow. */
  settledLiveReplyMessageIds?: ReadonlySet<string>;
  terminalNotice?: string;
  voiceLiveDraft?: VoiceLiveDraft;
  voiceLiveReplies?: readonly VoiceLiveReply[];
  waitingDecisionSince?: ReadonlyMap<string, string>;
  memberActorIds?: ReadonlySet<string>;
  mentionableActorIds?: ReadonlySet<string>;
  onCancel: (clientId: string) => Promise<void> | void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onCloseLinkedSource: () => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => Promise<void>;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onOpenProfile: (actorId: string) => void;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  onOpenDirectChat?: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  onToggleReaction?: (
    message: TeamHubMessage,
    reactionId: TeamHubMessageReactionId,
  ) => Promise<void>;
  actorKinds?: Readonly<Record<string, "human" | "agent">>;
  onRetry: (clientId: string) => void;
  pendingMessages: PendingRoomMessage[];
  presentations: Record<string, TeamHubMessagePresentation>;
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  selectedContextMessageIds?: ReadonlySet<string>;
  tenantId: string;
  focusedMessageId?: string | null;
  focusedMessageHighlight?: string | null;
  workspaceAgentIds?: ReadonlySet<string>;
}

export function MessageTimeline({
  actorDisplayNames = EMPTY_LABELS,
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  bottomClearance = "default",
  canLoadOlder,
  currentActorId,
  documentTitles = EMPTY_LABELS,
  documentMetadata = EMPTY_DOCUMENT_METADATA,
  loadingDocumentIds = EMPTY_DOCUMENT_IDS,
  loadingOlder,
  linkedSource,
  messageFilePreview = "enabled",
  messages,
  messagesArriving = false,
  redeliverRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  scopeKey = EMPTY_SCOPE_KEY,
  settledLiveReplyMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  terminalNotice,
  voiceLiveDraft,
  voiceLiveReplies = EMPTY_VOICE_LIVE_REPLIES,
  waitingDecisionSince,
  memberActorIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  mentionableActorIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  onCancel,
  onCardDecision,
  onCloseLinkedSource,
  onOpenMessageFile,
  onOpenArtifact,
  onOpenThread,
  onOpenProfile,
  onOpenAgentActivity,
  onOpenDirectChat,
  onOpenUrl,
  onMentionAuthor,
  onForwardMessage,
  onReply,
  onToggleReaction,
  actorKinds = EMPTY_ACTOR_KINDS,
  onRetry,
  pendingMessages,
  presentations,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  selectedContextMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  tenantId,
  focusedMessageId,
  focusedMessageHighlight,
  workspaceAgentIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
}: MessageTimelineProps) {
  const translation = useTranslation();
  const { t } = translation;
  const { filePreviewError, previewMessageFile } =
    useMessageFilePreview(onOpenMessageFile);
  const referenceTitles = useMemo(
    () => ({
      ...documentTitles,
      ...Object.fromEntries(
        Object.entries(documentMetadata).map(([id, document]) => [
          id,
          document.title,
        ]),
      ),
    }),
    [documentMetadata, documentTitles],
  );
  const { candidateMessages, openedAtNewest, startsOwnGroup } =
    useTimelineMessageGroups(messages, currentActorId);
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const runtimeStatusViews = useMemo(
    () =>
      buildRuntimeTimelineViews({
        cache: runtimeViewCache.current,
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        t,
      }),
    [runStatuses, runtimePresentationEventsByRunStatusId, t],
  );
  const bottomPaddingClass =
    bottomClearance === "dock_with_pill"
      ? "pb-20"
      : bottomClearance === "pill"
        ? "pb-12"
        : "pb-8";
  const terminalRunNotices = useMemo(
    () =>
      timelineTerminalRunStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  const hasTimelineContent = Boolean(
    candidateMessages.length ||
    pendingMessages.length ||
    voiceLiveDraft ||
    voiceLiveReplies.length ||
    terminalRunNotices.length ||
    terminalNotice,
  );
  const pendingTurnIds = useMemo(
    () => collectPendingVoiceTurnIds(pendingMessages),
    [pendingMessages],
  );
  const {
    entries: voiceLiveEntries,
    hasLeadingReplies: hasLeadingLiveReplies,
  } = useMemo(
    () =>
      buildVoiceLiveTimelineEntries({
        draft: voiceLiveDraft,
        pendingTurnIds,
        replies: voiceLiveReplies,
      }),
    [pendingTurnIds, voiceLiveDraft, voiceLiveReplies],
  );
  const draftStartsConversation = Boolean(
    voiceLiveDraft &&
    pendingMessages.length === 0 &&
    !hasLeadingLiveReplies &&
    voiceLiveDraft.startedAt !== undefined &&
    timeStartsConversation(
      voiceLiveDraft.startedAt,
      candidateMessages.at(-1)?.created_at,
    ),
  );
  const hasReplyAction = Boolean(onReply);
  const avatarContext = useMemo(
    () => ({
      statuses: new Map(
        runtimeStatusViews.flatMap((row) =>
          isLiveAgentRunStatus(row)
            ? [[row.runStatus.agent.id, avatarStatus(row, t)] as const]
            : [],
        ),
      ),
      onOpenProfile,
      onOpenActivityLog: (actorId: string) => {
        const active = runtimeStatusViews.find(
          (row) =>
            row.runStatus.agent.id === actorId && isLiveAgentRunStatus(row),
        );
        onOpenAgentActivity?.(
          actorId,
          active?.runStatus.id,
          active?.runStatus.run_id,
        );
      },
    }),
    [onOpenProfile, onOpenAgentActivity, runtimeStatusViews, t],
  );
  const renderMessage = (message: TeamHubMessage, index: number) => {
    const previous = candidateMessages[index - 1];
    const startsConversation = messageStartsConversation(message, previous);
    return (
      <Fragment key={message.id}>
        {startsConversation ? (
          <div className="room-conversation-time text-center text-xs text-app-subtle">
            <time dateTime={message.created_at}>
              {formatMessageTime(message.created_at, translation)}
            </time>
          </div>
        ) : null}
        <MessageRow
          entering={
            message.created_at > openedAtNewest &&
            !settledLiveReplyMessageIds.has(message.id)
          }
          showAuthor={
            startsConversation ||
            previous?.author.id !== message.author.id ||
            isRoomNotice(previous)
          }
          actorDisplayNames={actorDisplayNames}
          currentActorId={currentActorId}
          documentTitles={referenceTitles}
          documentMetadata={documentMetadata}
          loadingDocumentIds={loadingDocumentIds}
          message={message}
          messageFilePreview={messageFilePreview}
          canMentionAuthor={mentionableActorIds.has(message.author.id)}
          isAuthorMember={memberActorIds.has(message.author.id)}
          onCardDecision={onCardDecision}
          onOpenArtifact={onOpenArtifact}
          onOpenMessageFile={previewMessageFile}
          presentation={presentations[message.id]}
          onOpenProfile={onOpenProfile}
          onOpenDirectChat={onOpenDirectChat}
          onOpenUrl={onOpenUrl}
          onOpenThread={onOpenThread}
          onMentionAuthor={onMentionAuthor}
          onForwardMessage={onForwardMessage}
          onReply={onReply}
          onToggleReaction={onToggleReaction}
          actorKinds={actorKinds}
          selectedAsContext={selectedContextMessageIds.has(message.id)}
          tenantId={tenantId}
          focused={message.id === focusedMessageId}
          focusHighlight={
            message.id === focusedMessageId
              ? focusedMessageHighlight
              : undefined
          }
          workspaceAgentIds={workspaceAgentIds}
        />
      </Fragment>
    );
  };

  return (
    <AgentAvatarStatusContext.Provider value={avatarContext}>
      {linkedSource ? (
        <LinkedSourceMessagePanel
          actorDisplayNames={actorDisplayNames}
          currentActorId={currentActorId}
          documentTitles={referenceTitles}
          documentMetadata={documentMetadata}
          loadingDocumentIds={loadingDocumentIds}
          linkedSource={linkedSource}
          messageFilePreview={messageFilePreview}
          memberActorIds={memberActorIds}
          mentionableActorIds={mentionableActorIds}
          onClose={onCloseLinkedSource}
          onCardDecision={onCardDecision}
          onOpenArtifact={onOpenArtifact}
          onOpenMessageFile={previewMessageFile}
          onOpenProfile={onOpenProfile}
          onOpenUrl={onOpenUrl}
          onOpenThread={onOpenThread}
          onMentionAuthor={onMentionAuthor}
          onReply={onReply}
          presentations={presentations}
          selectedContextMessageIds={selectedContextMessageIds}
          tenantId={tenantId}
          workspaceAgentIds={workspaceAgentIds}
        />
      ) : null}
      <div
        className={cn(
          "room-readable px-0",
          hasTimelineContent || canLoadOlder
            ? `pt-3 ${bottomPaddingClass}`
            : "my-auto py-5",
        )}
      >
        {/* Earlier Messages load as the reader scrolls near the top. */}
        {loadingOlder ? <LoadingOlderMessages /> : null}

        {hasTimelineContent ? (
          <div className="room-message-list flex flex-col gap-1">
            {candidateMessages.map((message, index) =>
              renderMessage(message, index),
            )}
            {pendingMessages.map((message, index) => {
              // A sending Message shows the time line its committed row
              // will show, so the commit does not insert one above it.
              const startsConversation = timeStartsConversation(
                message.createdAt,
                index > 0
                  ? pendingMessages[index - 1]!.createdAt
                  : candidateMessages.at(-1)?.created_at,
              );
              return (
                <Fragment key={message.clientId}>
                  {startsConversation ? (
                    <div className="room-conversation-time text-center text-xs text-app-subtle">
                      <time
                        dateTime={new Date(message.createdAt).toISOString()}
                      >
                        {formatMessageTime(
                          new Date(message.createdAt).toISOString(),
                          translation,
                        )}
                      </time>
                    </div>
                  ) : null}
                  <PendingMessageRow
                    actorId={currentActorId}
                    actorName={
                      actorDisplayNames[currentActorId ?? ""] ??
                      t(commonMessages.you)
                    }
                    hasReply={hasReplyAction}
                    startsGroup={
                      startsConversation || (index === 0 && startsOwnGroup)
                    }
                    message={message}
                    onCancel={onCancel}
                    onOpenProfile={onOpenProfile}
                    onRetry={onRetry}
                  />
                </Fragment>
              );
            })}
            {(() => {
              const lastCommitted = candidateMessages.at(-1);
              let previousAuthorId =
                pendingMessages.length > 0
                  ? currentActorId
                  : lastCommitted?.author.id;
              let previousIsNotice = Boolean(
                pendingMessages.length === 0 &&
                lastCommitted &&
                isRoomNotice(lastCommitted),
              );
              return voiceLiveEntries.map((entry) => {
                if (entry.kind === "reply") {
                  const startsGroup =
                    previousAuthorId !== entry.reply.actor.id ||
                    previousIsNotice;
                  previousAuthorId = entry.reply.actor.id;
                  previousIsNotice = false;
                  return (
                    <VoiceLiveReplyRow
                      hasReply={hasReplyAction}
                      key={entry.key}
                      reply={entry.reply}
                      startsGroup={startsGroup}
                    />
                  );
                }
                const showDivider =
                  entry.isFirstDraft &&
                  draftStartsConversation &&
                  entry.draft.startedAt !== undefined;
                const startsGroup =
                  showDivider ||
                  previousAuthorId !== entry.draft.actor.id ||
                  previousIsNotice;
                previousAuthorId = entry.draft.actor.id;
                previousIsNotice = false;
                return (
                  <Fragment key={entry.key}>
                    {showDivider && entry.draft.startedAt !== undefined ? (
                      <div className="room-conversation-time text-center text-xs text-app-subtle">
                        <time
                          dateTime={new Date(
                            entry.draft.startedAt,
                          ).toISOString()}
                        >
                          {formatMessageTime(
                            new Date(entry.draft.startedAt).toISOString(),
                            translation,
                          )}
                        </time>
                      </div>
                    ) : null}
                    <VoiceLiveDraftRow
                      animateEnter={entry.animateEnter}
                      draft={entry.draft}
                      hasReply={hasReplyAction}
                      startsGroup={startsGroup}
                      tenantId={tenantId}
                    />
                  </Fragment>
                );
              });
            })()}
            <TerminalRunNoticeRows
              onOpenAgentActivity={onOpenAgentActivity}
              redeliverRoomRun={redeliverRoomRun}
              rows={terminalRunNotices}
              scopeKey={scopeKey}
              t={t}
            />
            {terminalNotice ? (
              <ChatTimelineNotice role="status">
                {terminalNotice}
              </ChatTimelineNotice>
            ) : null}
          </div>
        ) : messagesArriving ? null : (
          <MessageTimelineEmptyState />
        )}
      </div>
      {filePreviewError ? (
        <p className="room-readable mb-2 text-xs text-app-danger" role="alert">
          {filePreviewError}
        </p>
      ) : null}
    </AgentAvatarStatusContext.Provider>
  );
}

/**
 * Each Run's last view, kept while the Run stays listed. A Run is projected
 * again only when its status or its event list is a new object, so one Run's
 * runtime event does not re-project every other Run. A view holds the words
 * of the language it was projected in, so a language switch projects again.
 */
type RuntimeTimelineViewCache = Map<
  string,
  {
    records: readonly TeamHubRuntimePresentationEventRecord[] | undefined;
    runStatus: TeamHubRunStatus;
    t: Translate;
    view: AgentRunStatusView | undefined;
  }
>;

export function buildRuntimeTimelineViews({
  cache,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  t,
}: {
  /** Reused and pruned to the given Runs on every pass. */
  cache?: RuntimeTimelineViewCache;
  runStatuses: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  t: Translate;
}) {
  const runtimeStatusViews: AgentRunStatusView[] = [];
  const listed = new Set<string>();
  for (const runStatus of runStatuses) {
    const records = runtimePresentationEventsByRunStatusId[runStatus.id];
    const cached = cache?.get(runStatus.id);
    const view =
      cached?.runStatus === runStatus &&
      cached.records === records &&
      cached.t === t
        ? cached.view
        : runtimeTimelineView(runStatus, records, t);
    listed.add(runStatus.id);
    cache?.set(runStatus.id, { records, runStatus, t, view });
    if (view) runtimeStatusViews.push(view);
  }
  for (const runStatusId of cache?.keys() ?? []) {
    if (!listed.has(runStatusId)) cache?.delete(runStatusId);
  }
  return runtimeStatusViews;
}

function runtimeTimelineView(
  runStatus: TeamHubRunStatus,
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
  t: Translate,
) {
  const presentation = records
    ? projectRuntimeChatPresentation(records)
    : undefined;
  const history = resolveAgentRunStatusHistory({ runStatus, presentation, t });
  if (history.length === 0) return undefined;
  return createAgentRunStatusView(runStatus, history, history.at(-1)!.key);
}

function TypingDots({ className = "" }: { className?: string }) {
  return (
    <span aria-hidden="true" className={`town-dots shrink-0 ${className}`}>
      <span />
      <span />
      <span />
    </span>
  );
}

// Compared in code; `stateLabels` holds the words shown for each.
type AgentRuntimeState =
  | "Canceled"
  | "Completed"
  | "Failed"
  | "Needs attention"
  | "Recovering"
  | "Responding"
  | "Stopped"
  | "Thinking"
  | "Waiting for background task"
  | "Waiting for your input"
  | "Working";

const stateLabels: Record<AgentRuntimeState, Message<string>> = {
  Canceled: m.stateCanceled,
  Completed: m.stateCompleted,
  Failed: m.stateFailed,
  "Needs attention": m.stateNeedsAttention,
  Recovering: m.stateRecovering,
  // An Agent writing its reply reads as typing, like a person.
  Responding: m.stateTyping,
  Stopped: m.stateStopped,
  Thinking: m.stateThinking,
  "Waiting for background task": m.stateWaitingBackground,
  "Waiting for your input": m.stateWaitingForInput,
  Working: m.stateWorking,
};

interface AgentRuntimeStatusSegment {
  activities: readonly RuntimeActivityPresentation[];
  key: string;
  /** What the Dock's status line shows for this Agent. */
  line: AgentStatusLineContent;
  /** The entries of the line's current group, ending with `line`. */
  lineQueue?: readonly AgentStatusLineItem[];
  outputs: readonly RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  state: AgentRuntimeState;
  /** The Run ended with follow-ups whose delivery is unconfirmed. */
  unconfirmedFollowUps?: true;
}

type AgentRunStatusView = AgentRuntimeStatusSegment & {
  runStatus: TeamHubRunStatus;
  highlightedSegmentKey: string;
  history: readonly AgentRuntimeStatusSegment[];
};

function isLiveAgentRunStatus(runtimeStatus: AgentRunStatusView) {
  return (
    isRunWorking(runtimeStatus.runStatus) &&
    runtimeStatus.state !== "Canceled" &&
    runtimeStatus.state !== "Completed" &&
    runtimeStatus.state !== "Failed" &&
    runtimeStatus.state !== "Stopped" &&
    runtimeStatus.state !== "Needs attention"
  );
}

function resolveAgentRunStatusHistory({
  runStatus,
  presentation,
  t,
}: {
  runStatus: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >;
  presentation?: RuntimeChatPresentation;
  t: Translate;
}): readonly AgentRuntimeStatusSegment[] {
  if (presentation) {
    const statusItems = presentation.items.filter(
      (item) => item.type === "status",
    );
    const history = statusItems.map((item, index) =>
      resolveAgentRuntimeStatusSegment({
        activities: item.activities,
        first: index === 0,
        key: item.key,
        marks: item.marks,
        outputs: item.outputs,
        plan: item.plan,
        runStatus: index === statusItems.length - 1 ? runStatus : undefined,
        stage: item.stage,
        status: item.status,
        t,
        terminalOutcome: item.terminalOutcome,
        failure: item.failure,
        title: item.title,
        unconfirmedInputIds: item.unconfirmedInputIds,
      }),
    );
    if (history.length > 0) return history;
    if (!presentation.currentStatus) {
      return runStatus.status === "active"
        ? [fallbackAgentRuntimeStatusSegment(runStatus, t)]
        : runStatus.status === "aborted"
          ? [stoppedAgentRuntimeStatusSegment(t)]
          : [];
    }
    return [
      resolveAgentRuntimeStatusSegment({
        first: true,
        key: "snapshot",
        runStatus,
        stage: presentation.currentStage,
        status: presentation.currentStatus,
        t,
        title: presentation.currentTitle,
      }),
    ];
  }

  return runStatus.status === "active"
    ? [fallbackAgentRuntimeStatusSegment(runStatus, t)]
    : runStatus.status === "aborted"
      ? [stoppedAgentRuntimeStatusSegment(t)]
      : [];
}

function fallbackAgentRuntimeStatusSegment(
  runStatus: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >,
  t: Translate,
): AgentRuntimeStatusSegment {
  return resolveAgentRuntimeStatusSegment({
    first: true,
    key: "snapshot",
    runStatus,
    status: "working",
    t,
  });
}

// An aborted Run status covers both failed and canceled Runs; until its
// presentation events arrive, the outcome and its cause are not known.
function stoppedAgentRuntimeStatusSegment(
  t: Translate,
): AgentRuntimeStatusSegment {
  return {
    activities: [],
    key: "stopped",
    line: { tone: "warn", text: t(m.runStopped) },
    outputs: [],
    state: "Stopped",
  };
}

function visibilityLineContent(
  runStatus: Pick<
    TeamHubRunStatus,
    "queue_ahead" | "visibility_kind" | "visibility_title"
  >,
  t: Translate,
): AgentStatusLineContent | undefined {
  const kind: string | undefined = runStatus.visibility_kind;
  if (!kind || kind === "foreground") return undefined;
  if (kind === "starting") {
    return {
      tone: "wait",
      ...(runStatus.queue_ahead && runStatus.queue_ahead > 0
        ? { queueAhead: runStatus.queue_ahead }
        : {}),
    };
  }
  if (kind === "background_callback") {
    const title = runStatus.visibility_title?.trim();
    return {
      tone: "muted",
      indicator: "dot",
      text: title
        ? t(m.backgroundCallbackWithTitle, { title })
        : t(m.backgroundCallback),
    };
  }
  if (kind === "background_check") {
    return {
      tone: "muted",
      indicator: "dot",
      text: t(m.backgroundCheck),
    };
  }
  if (kind === "background_proactive") {
    return {
      tone: "muted",
      indicator: "sparkle",
      text: t(m.backgroundProactive),
    };
  }
  if (kind === "background_routine") {
    return {
      tone: "muted",
      indicator: "clock",
      text: t(m.backgroundRoutine),
    };
  }
  return {
    tone: "muted",
    indicator: "sparkle",
    text: t(m.backgroundGeneric),
  };
}

function resolveAgentRuntimeStatusSegment({
  activities = [],
  first = false,
  key,
  marks = [],
  outputs = [],
  plan,
  runStatus,
  stage,
  status,
  t,
  terminalOutcome,
  title,
  unconfirmedInputIds,
  failure,
}: {
  activities?: readonly RuntimeActivityPresentation[];
  /** The Run's first Segment, before which the Agent has done nothing. */
  first?: boolean;
  key: string;
  /** Thinking and Activity starts in order, for the Dock's status line. */
  marks?: readonly RuntimeStatusMark[];
  outputs?: readonly RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  runStatus?: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >;
  stage?: "loading_local_model";
  status: "queued" | "working" | "thinking" | "waiting_background";
  t: Translate;
  terminalOutcome?: "canceled" | "completed" | "failed";
  failure?: RuntimeExecutionFailure;
  /** The thinking summary while the status is thinking. */
  title?: string;
  unconfirmedInputIds?: readonly string[];
}): AgentRuntimeStatusSegment {
  const activeActivities = activities
    .filter((activity) => activity.outcome === undefined)
    .reverse();
  // Replayed native activities may arrive after the recovery activity. They do
  // not establish that the cloud has caught up with the Computer yet.
  const activeActivity =
    activeActivities.find((activity) => activity.kind === "recovery") ??
    activeActivities[0];
  const unconfirmed = Boolean(terminalOutcome && unconfirmedInputIds?.length);
  const state: AgentRuntimeState =
    unconfirmed && terminalOutcome !== "failed"
      ? "Needs attention"
      : terminalOutcome === "completed"
        ? "Completed"
        : terminalOutcome === "canceled"
          ? "Canceled"
          : terminalOutcome === "failed"
            ? isRunInterruption(failure)
              ? "Stopped"
              : "Failed"
            : activeActivity?.kind === "recovery"
              ? "Recovering"
              : activeActivity?.kind === "interaction"
                ? "Waiting for your input"
                : status === "thinking"
                  ? "Thinking"
                  : status === "waiting_background"
                    ? "Waiting for background task"
                    : activeActivity?.kind === "response"
                      ? "Responding"
                      : "Working";
  // Like grok-bot's, the status line names what the Agent did last and plays
  // the entries of its current group in order (see statusLineQueue). Dots
  // wait for the Agent's first Activity or thinking, and Working follows a
  // message once it has gone out (an output closes its Segment).
  const queue = statusLineQueue(marks, activities, t);
  const lineRunning = activities
    .filter(
      (activity) =>
        activity.outcome === undefined && activity.kind !== "message",
    )
    .reverse();
  // Recovery and waiting for input name the Agent's state, not a step.
  const stateActivity =
    lineRunning.find((activity) => activity.kind === "recovery") ??
    lineRunning.find((activity) => activity.kind === "interaction");
  const failureReason =
    state === "Failed" ? runtimeFailureLineReason(t, failure) : undefined;
  // An interrupted Run says why it stopped, and that a follow-up may be lost.
  const stoppedText = unconfirmed
    ? t(m.stoppedFollowUpUnconfirmed, {
        reason: runtimeFailureMessage(t, failure),
      })
    : runtimeFailureMessage(t, failure);
  const stateActivityRetryMessage =
    stateActivity?.kind === "recovery"
      ? recoveryRetryMessage(stateActivity.entries)
      : undefined;
  const baseLine: AgentStatusLineContent =
    state === "Failed"
      ? {
          tone: "danger",
          text: failureReason
            ? t(m.runFailedWith, { reason: failureReason })
            : t(m.runFailed),
        }
      : state === "Stopped"
        ? { tone: "warn", text: stoppedText }
        : state === "Needs attention"
          ? { tone: "warn", text: t(m.followUpUnconfirmed) }
          : stateActivity
            ? {
                tone: "live",
                text: stateActivityRetryMessage
                  ? t(stateActivityRetryMessage)
                  : activityStatusLine(t, stateActivity.kind).steps[0]!,
                iconKind: stateActivity.kind,
                runningActivityId: stateActivity.activityId,
              }
            : status === "queued" && stage === "loading_local_model"
              ? { tone: "live", text: t(m.loadingLocalModel) }
              : status === "queued"
                ? {
                    tone: "wait",
                    ...(runStatus?.queue_ahead && runStatus.queue_ahead > 0
                      ? { queueAhead: runStatus.queue_ahead }
                      : {}),
                  }
                : status === "waiting_background"
                  ? {
                      tone: "live",
                      text: t(m.stateWaitingBackground),
                    }
                  : outputs.length > 0 && lineRunning.length === 0
                    ? { tone: "live", text: t(m.stateWorking) }
                    : queue.length > 0
                      ? queue.at(-1)!.content
                      : status === "thinking"
                        ? {
                            tone: "live",
                            text: title?.trim() || t(m.stateThinking),
                          }
                        : first && activities.length === 0
                          ? { tone: "wait" }
                          : { tone: "live", text: t(m.stateWorking) };
  const visibilityLine =
    runStatus && runStatus.status === "active" && !runStatus.replied
      ? visibilityLineContent(runStatus, t)
      : undefined;
  const applyVisibilityOverride =
    visibilityLine !== undefined &&
    !terminalOutcome &&
    state !== "Failed" &&
    state !== "Stopped" &&
    state !== "Needs attention" &&
    state !== "Recovering" &&
    state !== "Waiting for your input" &&
    (runStatus?.visibility_kind !== "starting" ||
      (status !== "thinking" &&
        activities.length === 0 &&
        !(status === "queued" && stage === "loading_local_model")));
  const line = applyVisibilityOverride ? visibilityLine : baseLine;
  const lineQueue =
    !applyVisibilityOverride &&
    queue.length > 0 &&
    line === queue.at(-1)!.content
      ? queue
      : undefined;
  return {
    activities,
    key,
    line,
    ...(lineQueue ? { lineQueue } : {}),
    outputs,
    plan,
    state,
    ...(unconfirmed ? { unconfirmedFollowUps: true as const } : {}),
  };
}

/**
 * The status line's entries since the latest group began. Thinking, with its
 * title, and a Runtime's own description of an Activity start a group; the
 * steps of each Activity follow. A command the Computer could not name adds
 * nothing, so the line keeps its last text, and a message is left out: it
 * is in the Room when its Activity arrives.
 */
function statusLineQueue(
  marks: readonly RuntimeStatusMark[],
  activities: readonly RuntimeActivityPresentation[],
  t: Translate,
): AgentStatusLineItem[] {
  const byId = new Map(
    activities.map((activity) => [activity.activityId, activity]),
  );
  let items: {
    key: string;
    text: string;
    iconKind?: string;
    runningActivityId?: string;
  }[] = [];
  for (const mark of marks) {
    if (mark.type === "thinking") {
      items = [
        { key: mark.key, text: mark.title?.trim() || t(m.stateThinking) },
      ];
      continue;
    }
    const activity = byId.get(mark.activityId);
    if (
      !activity ||
      activity.kind === "message" ||
      activity.kind === "recovery" ||
      activity.kind === "interaction"
    )
      continue;
    const running =
      activity.outcome === undefined
        ? { runningActivityId: activity.activityId }
        : {};
    const named = activityStatusLine(
      t,
      activity.kind,
      toolInputFromEntries(activity.entries),
    );
    if (named.title) {
      items = [
        {
          key: `${activity.activityId}:title`,
          text: named.title,
          iconKind: activity.kind,
          ...running,
        },
      ];
      continue;
    }
    named.steps.forEach((text, index) => {
      const last = index === named.steps.length - 1;
      const item = {
        key: `${activity.activityId}:${index}`,
        text,
        iconKind: activity.kind,
        ...(last ? running : {}),
      };
      // The same words twice in a row stay one entry, keeping its key so the
      // line does not replay them.
      const previous = items.at(-1);
      if (previous?.text === text)
        items[items.length - 1] = { ...item, key: previous.key };
      else items.push(item);
    });
  }
  return items.map(({ key, text, iconKind, runningActivityId }) => ({
    key,
    content: {
      tone: "live",
      text,
      ...(iconKind === undefined ? {} : { iconKind }),
      ...(runningActivityId === undefined ? {} : { runningActivityId }),
    },
  }));
}

function activitySummary(activity: RuntimeActivityPresentation, t: Translate) {
  if (activity.kind === "interaction") return t(m.stateWaitingForInput);
  if (activity.kind === "response") return t(m.preparingReply);
  return toolPresentation(t, activity.kind, undefined, activity.entries)
    .summary;
}

function createAgentRunStatusView(
  runStatus: TeamHubRunStatus,
  history: readonly AgentRuntimeStatusSegment[],
  highlightedSegmentKey: string,
): AgentRunStatusView {
  const highlighted =
    history.find((segment) => segment.key === highlightedSegmentKey) ??
    history[history.length - 1]!;
  return {
    ...highlighted,
    runStatus,
    highlightedSegmentKey: highlighted.key,
    history,
  };
}

function avatarStatus(
  row: AgentRunStatusView,
  t: Translate,
): AgentAvatarStatus {
  return {
    status: t(stateLabels[row.state]),
    activities: row.activities.flatMap((activity) =>
      activity.outcome
        ? []
        : [{ id: activity.activityId, label: activitySummary(activity, t) }],
    ),
  };
}

interface AgentStreamingDockEntry {
  agent: {
    display_name: string;
    id: string;
    kind: "agent";
  };
  key: string;
  /** The Run the entry shows; a local typing entry has none. */
  runId?: string;
  runtimeStatus?: AgentRunStatusView;
}

/** An Agent the Dock shows as starting without a Run, such as paced setup. */
export interface AgentStreamingTypingAgent {
  display_name: string;
  id: string;
}

const EMPTY_SCOPE_KEY: readonly string[] = [];
const EMPTY_AGENT_RUNTIME_UPDATED_AT: Readonly<Record<string, string>> = {};

export function hasAgentStreamingStatusDockEntries({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  runStatuses = EMPTY_RUN_STATUSES,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  t,
  typingAgent,
  waitingDecisionSince,
}: {
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  runStatuses?: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  t: Translate;
  typingAgent?: AgentStreamingTypingAgent;
  waitingDecisionSince?: ReadonlyMap<string, string>;
}): boolean {
  if (typingAgent) return true;
  return (
    dockRuntimeStatuses(
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      undefined,
      t,
      agentRuntimeUpdatedAtByActorId,
      waitingDecisionSince,
    ).length > 0
  );
}

export function AgentTerminalRunNotices({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  onOpenAgentActivity,
  redeliverRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  scopeKey = EMPTY_SCOPE_KEY,
  waitingDecisionSince,
}: {
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  scopeKey?: readonly string[];
  waitingDecisionSince?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const rows = useMemo(
    () =>
      timelineTerminalRunStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  return (
    <TerminalRunNoticeRows
      onOpenAgentActivity={onOpenAgentActivity}
      redeliverRoomRun={redeliverRoomRun}
      rows={rows}
      scopeKey={scopeKey}
      t={t}
    />
  );
}

function TerminalRunNoticeRows({
  onOpenAgentActivity,
  redeliverRoomRun,
  rows,
  scopeKey,
  t,
}: {
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  rows: readonly AgentRunStatusView[];
  scopeKey: readonly string[];
  t: Translate;
}) {
  if (rows.length === 0) return null;
  return (
    <>
      {rows.map((row) => {
        const line = row.line;
        const isDanger = line.tone === "danger";
        const text = statusLineText(line, t);
        const runId = row.runStatus.run_id;
        return (
          <ChatTimelineNotice
            action={
              row.unconfirmedFollowUps && runId && redeliverRoomRun ? (
                <AgentRunResendButton
                  controlKey={row.runStatus.agent.id}
                  name={row.runStatus.agent.display_name}
                  redeliver={() => redeliverRoomRun(runId)}
                  runId={runId}
                  scopeKey={scopeKey}
                />
              ) : undefined
            }
            key={row.runStatus.id}
            onClick={
              onOpenAgentActivity
                ? () =>
                    onOpenAgentActivity(
                      row.runStatus.agent.id,
                      row.runStatus.id,
                      row.runStatus.run_id,
                    )
                : undefined
            }
            role={isDanger ? "alert" : "status"}
            title={t(m.labeled, {
              label: row.runStatus.agent.display_name,
              value: text,
            })}
            tone={isDanger ? "danger" : "warning"}
          >
            {t(m.labeled, {
              label: row.runStatus.agent.display_name,
              value: text,
            })}
            {isDanger ? (
              <span className="ml-1.5 underline decoration-app-border-strong underline-offset-2">
                {t(m.details)}
              </span>
            ) : null}
          </ChatTimelineNotice>
        );
      })}
    </>
  );
}

export function AgentStreamingStatusDock({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  cancelRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  onViewActivity,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  scopeKey = EMPTY_SCOPE_KEY,
  typingAgent,
  waitingDecisionSince,
}: {
  /** Timestamp when each Agent's runtime config changed; stale Failed/Stopped dock entries older than this are omitted. */
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  /** Resends a finished Run's unconfirmed follow-ups to its Agent. */
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
  ) => void;
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  /** Scopes the Stop state to the Room or Thread that shows the Dock. */
  scopeKey?: readonly string[];
  /** Shown only while that Agent has no Run status; it offers no Stop. */
  typingAgent?: AgentStreamingTypingAgent;
  /**
   * For each Agent with a decision card still waiting on the current Human,
   * when its newest one was posted.
   */
  waitingDecisionSince?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const runtimeStatuses = useMemo(
    () =>
      dockRuntimeStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  const entries = useMemo<AgentStreamingDockEntry[]>(() => {
    const next: AgentStreamingDockEntry[] = runtimeStatuses.map(
      (runtimeStatus) => ({
        agent: runtimeStatus.runStatus.agent,
        key: runtimeStatus.runStatus.agent.id,
        runId: runtimeStatus.runStatus.run_id,
        runtimeStatus,
      }),
    );
    if (!typingAgent) return next;
    // A new request replaces the Agent's old failure, but never a live Run.
    const existing = next.findIndex((entry) => entry.key === typingAgent.id);
    const typing = {
      agent: { ...typingAgent, kind: "agent" as const },
      key: typingAgent.id,
    };
    if (existing < 0) next.push(typing);
    else if (!isLiveAgentRunStatus(next[existing]!.runtimeStatus!))
      next[existing] = typing;
    return next;
  }, [runtimeStatuses, typingAgent]);
  const workingEntries = entries.filter(
    (entry) =>
      entry.runtimeStatus?.state !== "Failed" &&
      entry.runtimeStatus?.state !== "Stopped" &&
      entry.runtimeStatus?.state !== "Needs attention",
  );
  useRoomRenderTiming("dock", {
    result: workingEntries.length ? "working" : "stopped",
    runStatusIds: workingEntries.flatMap((entry) =>
      entry.runtimeStatus ? [entry.runtimeStatus.runStatus.id] : [],
    ),
    runIds: workingEntries.flatMap((entry) =>
      entry.runId ? [entry.runId] : [],
    ),
  });

  if (entries.length === 0) return null;

  return (
    <AgentStreamingStatusDockBody
      cancelRoomRun={cancelRoomRun}
      entries={entries}
      onViewActivity={onViewActivity}
      scopeKey={scopeKey}
      t={t}
      waitingDecisionSince={waitingDecisionSince}
    />
  );
}

function AgentStreamingStatusDockBody({
  cancelRoomRun,
  entries,
  onViewActivity,
  scopeKey,
  t,
  waitingDecisionSince,
}: {
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  entries: readonly AgentStreamingDockEntry[];
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
  ) => void;
  scopeKey: readonly string[];
  t: Translate;
  waitingDecisionSince?: ReadonlyMap<string, string>;
}) {
  // Mounted only while entries exist, so dismissing the last entry resets
  // hover/focus state automatically without leaving rotation paused.
  const [hovered, setHovered] = useState(false);
  const lineTargets = useMemo(
    () =>
      entries.map((entry) => ({
        id: entry.key,
        content: dockEntryLine(entry, waitingDecisionSince, t),
        ...(entry.runtimeStatus?.lineQueue
          ? { queue: entry.runtimeStatus.lineQueue }
          : {}),
      })),
    [entries, waitingDecisionSince, t],
  );
  const line = useAgentStatusLine(lineTargets, hovered);

  const failedCount = entries.filter(
    (entry) =>
      entry.runtimeStatus?.state === "Failed" ||
      entry.runtimeStatus?.state === "Stopped",
  ).length;
  const attentionCount = entries.filter(
    (entry) => entry.runtimeStatus?.state === "Needs attention",
  ).length;
  const openActivityLabel =
    failedCount || attentionCount
      ? t(m.openAgentStatusActivity)
      : t(m.openAgentsWorkingActivity);
  const shownEntry = entries.find((entry) => entry.key === line.current?.id);
  const shownActivity = shownEntry?.runtimeStatus
    ? {
        runStatusId: shownEntry.runtimeStatus.runStatus.id,
        runId: shownEntry.runtimeStatus.runStatus.run_id,
      }
    : undefined;

  return (
    // Sits directly above the composer in document flow so it never paints a
    // solid box over the latest Message.
    <div
      className="room-notice-enter room-readable pb-1"
      data-testid="agent-streaming-status-dock"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setHovered(false);
      }}
      onFocus={() => setHovered(true)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <div className="flex min-h-7 max-w-full items-center gap-1">
        <button
          aria-label={openActivityLabel}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-xs text-app-muted transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:hover:bg-transparent"
          disabled={!shownActivity}
          onClick={() => {
            // The status line opens the shown Agent's Activity panel.
            if (!shownActivity || !shownEntry) return;
            if (shownActivity.runId)
              onViewActivity?.(
                shownActivity.runStatusId,
                shownEntry.agent,
                shownActivity.runId,
              );
            else onViewActivity?.(shownActivity.runStatusId, shownEntry.agent);
          }}
          title={
            shownEntry && line.current
              ? t(m.labeled, {
                  label: shownEntry.agent.display_name,
                  value: statusLineText(line.current.content, t),
                })
              : undefined
          }
          type="button"
        >
          <StatusLineRoll
            className="size-5 shrink-0"
            current={line.current}
            previous={line.previous}
            itemKey={(shown) => shown.id}
            render={(shown) => {
              const entry = entries.find((item) => item.key === shown.id);
              return (
                <ActorAvatar
                  actorId={shown.id}
                  kind="agent"
                  name={entry?.agent.display_name ?? ""}
                  size="xxs"
                />
              );
            }}
          />
          <StatusLineTextRoll
            className="h-[21px] min-w-0 flex-1"
            current={line.current}
            previous={line.previous}
          />
        </button>
        {shownEntry ? (
          <DockEntryStop
            cancelRoomRun={cancelRoomRun}
            entry={shownEntry}
            scopeKey={scopeKey}
          />
        ) : null}
      </div>
    </div>
  );
}

function DockEntryStop({
  cancelRoomRun,
  entry,
  scopeKey,
}: {
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  entry: AgentStreamingDockEntry;
  scopeKey: readonly string[];
}) {
  const { runId, runtimeStatus } = entry;
  if (
    !runId ||
    !cancelRoomRun ||
    !runtimeStatus ||
    !isLiveAgentRunStatus(runtimeStatus)
  )
    return null;
  // The status line keeps Stop mounted, so a new Run gets a new button and
  // request ID; a stop in flight is still found through its Run.
  return (
    <AgentRunStopButton
      cancel={(requestId) => cancelRoomRun(runId, requestId)}
      controlKey={entry.agent.id}
      key={runId}
      runId={runId}
      name={entry.agent.display_name}
      scopeKey={scopeKey}
    />
  );
}

function isTerminalDockStatus(row: AgentRunStatusView): boolean {
  return (
    row.state === "Failed" ||
    row.state === "Stopped" ||
    row.state === "Needs attention"
  );
}

function isTimestampAfter(later: string, earlier: string): boolean {
  const laterMs = Date.parse(later);
  const earlierMs = Date.parse(earlier);
  if (!Number.isNaN(laterMs) && !Number.isNaN(earlierMs)) {
    return laterMs > earlierMs;
  }
  return later > earlier;
}

function isWaitingOnDecision(
  row: AgentRunStatusView,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
): boolean {
  const cardAt = waitingDecisionSince?.get(row.runStatus.agent.id);
  return (
    (row.state === "Failed" || row.state === "Stopped") &&
    cardAt !== undefined &&
    Date.parse(cardAt) >= Date.parse(row.runStatus.created_at)
  );
}

function latestRunStatusesByAgent(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache | undefined,
  t: Translate,
): AgentRunStatusView[] {
  const latestByAgent = new Map<string, TeamHubRunStatus>();
  for (const runStatus of runStatuses) {
    const current = latestByAgent.get(runStatus.agent.id);
    // A working Run wins over ended ones so its Stop stays reachable; among
    // equals, Run order follows creation, not a delayed update to an older
    // failure.
    const working = isRunWorking(runStatus);
    if (
      !current ||
      (working && !isRunWorking(current)) ||
      (working === isRunWorking(current) &&
        (current.created_at < runStatus.created_at ||
          (current.created_at === runStatus.created_at &&
            current.id < runStatus.id)))
    ) {
      latestByAgent.set(runStatus.agent.id, runStatus);
    }
  }
  // Select before projection: a completed Run may have no displayable history.
  return buildRuntimeTimelineViews({
    cache,
    runStatuses: [...latestByAgent.values()],
    runtimePresentationEventsByRunStatusId,
    t,
  });
}

function isHiddenByRuntimeUpdate(
  row: AgentRunStatusView,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
): boolean {
  if (
    (row.state !== "Failed" && row.state !== "Stopped") ||
    row.unconfirmedFollowUps
  ) {
    return false;
  }
  const agentRuntimeUpdatedAt =
    agentRuntimeUpdatedAtByActorId[row.runStatus.agent.id];
  return Boolean(
    agentRuntimeUpdatedAt &&
    isTimestampAfter(agentRuntimeUpdatedAt, row.runStatus.updated_at),
  );
}

/** Live Runs and Runs awaiting a decision card stay in the status dock above the composer. */
function dockRuntimeStatuses(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache | undefined,
  t: Translate,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  return latestRunStatusesByAgent(
    runStatuses,
    runtimePresentationEventsByRunStatusId,
    cache,
    t,
  ).filter((row) => {
    if (isLiveAgentRunStatus(row)) return true;
    if (
      isWaitingOnDecision(row, waitingDecisionSince) &&
      !isHiddenByRuntimeUpdate(row, agentRuntimeUpdatedAtByActorId)
    ) {
      return true;
    }
    return false;
  });
}

/** Ended Failed/Stopped/Needs-attention Runs render as centered system pills inside the timeline. */
function timelineTerminalRunStatuses(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache,
  t: Translate,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  return latestRunStatusesByAgent(
    runStatuses,
    runtimePresentationEventsByRunStatusId,
    cache,
    t,
  ).filter((row) => {
    if (isLiveAgentRunStatus(row)) return false;
    if (!isTerminalDockStatus(row)) return false;
    if (isWaitingOnDecision(row, waitingDecisionSince)) return false;
    return !isHiddenByRuntimeUpdate(row, agentRuntimeUpdatedAtByActorId);
  });
}

function dockEntryLine(
  entry: AgentStreamingDockEntry,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
  t: Translate,
): AgentStatusLineContent {
  const status = entry.runtimeStatus;
  if (!status) return { tone: "wait" };
  // A Run that ended after its Agent asked this Human for something, such as
  // a macOS permission, is waiting on them, not broken. A card from before
  // the Run says nothing about why this Run ended.
  if (isWaitingOnDecision(status, waitingDecisionSince)) {
    return { tone: "waiting", text: t(m.waitingForDecision) };
  }
  return status.line;
}

function statusLineText(content: AgentStatusLineContent, t: Translate) {
  return content.tone === "wait"
    ? content.queueAhead && content.queueAhead > 0
      ? t(m.queuedAhead, { count: content.queueAhead })
      : t(m.starting)
    : content.text;
}

/** The line's text; a long-running Activity's minutes follow it directly. */
function StatusLineText({
  content,
  minutes,
}: {
  content: AgentStatusLineContent;
  minutes?: number;
}) {
  const t = useT();
  if (content.tone === "wait") {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <TypingDots className="text-app-subtle" />
        {content.queueAhead && content.queueAhead > 0 ? (
          <span className="min-w-0 truncate leading-4 text-app-subtle tabular-nums">
            {t(m.queuedAhead, { count: content.queueAhead })}
          </span>
        ) : null}
      </span>
    );
  }
  const ended =
    content.tone === "danger" ||
    content.tone === "warn" ||
    content.tone === "waiting";
  const text = (
    <span
      className={cn(
        "block min-w-0 truncate leading-4",
        content.tone === "live" && "town-status-shimmer",
        content.tone === "muted" && "text-app-subtle",
        content.tone === "danger" && "text-app-ink",
        (content.tone === "warn" || content.tone === "waiting") &&
          "text-app-muted",
      )}
    >
      {content.text}
    </span>
  );
  // Ended Runs distinguish failure (danger dot) from interruption or waiting
  // (warning dot) without flooding the line in error color.
  if (ended)
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            content.tone === "danger" ? "bg-app-danger" : "bg-app-warning",
            content.tone === "waiting" && "motion-safe:animate-pulse",
          )}
        />
        {text}
        {content.tone === "danger" ? (
          <span className="shrink-0 leading-4 text-app-muted underline decoration-app-border-strong underline-offset-2">
            {t(m.details)}
          </span>
        ) : null}
      </span>
    );
  if (content.tone === "muted" && content.indicator) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {content.indicator === "sparkle" ? (
          <Icon
            className="shrink-0 text-app-subtle"
            icon={SparklesIcon}
            size={13}
          />
        ) : content.indicator === "clock" ? (
          <Icon
            className="shrink-0 text-app-subtle"
            icon={Clock01Icon}
            size={13}
          />
        ) : (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-app-subtle/70"
          />
        )}
        {text}
      </span>
    );
  }
  if (!minutes) return text;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {text}
      <span className="shrink-0 leading-4 text-app-subtle tabular-nums">
        · {t(m.elapsedMinutes, { minutes })}
      </span>
    </span>
  );
}

/** Rolls a new item up from below while the previous one leaves the top. */
function StatusLineRoll({
  className,
  current,
  itemKey,
  previous,
  render,
}: {
  className: string;
  current?: AgentStatusLineShown;
  itemKey: (shown: AgentStatusLineShown) => string;
  previous?: AgentStatusLineShown;
  render: (shown: AgentStatusLineShown) => ReactNode;
}) {
  const currentKey = current ? itemKey(current) : undefined;
  return (
    <span className={cn("grid grid-cols-1 overflow-hidden", className)}>
      {previous && itemKey(previous) !== currentKey ? (
        <span
          aria-hidden="true"
          className="town-status-roll-out col-start-1 row-start-1 flex min-w-0 items-center"
          key={`out:${itemKey(previous)}`}
        >
          {render(previous)}
        </span>
      ) : null}
      {current ? (
        <span
          className="town-status-roll-in col-start-1 row-start-1 flex min-w-0 items-center"
          key={`in:${currentKey}`}
        >
          {render(current)}
        </span>
      ) : null}
    </span>
  );
}

/**
 * In-place 320ms blur-morph slot for the chat status line. Renders the live
 * tool glyph outside the blur animation (frame-0 swap, never blurred) while
 * keeping outgoing text at its original horizontal position so transitions
 * between thinking and tool steps never jump sideways.
 */
function StatusLineTextRoll({
  className,
  current,
  previous,
}: {
  className: string;
  current?: AgentStatusLineShown;
  previous?: AgentStatusLineShown;
}) {
  const currentKey = current ? `${current.id}:${current.key}` : undefined;
  const previousKey = previous ? `${previous.id}:${previous.key}` : undefined;
  const currentIconKind =
    current?.content.tone === "live" ? current.content.iconKind : undefined;
  const previousIconKind =
    previous?.content.tone === "live" ? previous.content.iconKind : undefined;

  return (
    <span className={cn("grid grid-cols-1 overflow-hidden", className)}>
      {previous && previousKey !== currentKey ? (
        <span
          aria-hidden="true"
          className="pointer-events-none col-start-1 row-start-1 flex min-w-0 items-center gap-[7px]"
          key={`out:${previousKey}`}
        >
          {previousIconKind ? (
            <span className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted opacity-0">
              <Icon icon={toolAppearance(previousIconKind).glyph} size={14} />
            </span>
          ) : null}
          <span className="town-status-roll-out flex min-w-0 flex-1 items-center">
            <StatusLineText
              content={previous.content}
              minutes={previous.minutes}
            />
          </span>
        </span>
      ) : null}
      {current ? (
        <span
          className="col-start-1 row-start-1 flex min-w-0 items-center gap-[7px]"
          key={`in:${currentKey}`}
        >
          {currentIconKind ? (
            <span
              aria-hidden="true"
              className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted"
            >
              <Icon icon={toolAppearance(currentIconKind).glyph} size={14} />
            </span>
          ) : null}
          <span className="town-status-roll-in flex min-w-0 flex-1 items-center">
            <StatusLineText
              content={current.content}
              minutes={current.minutes}
            />
          </span>
        </span>
      ) : null}
    </span>
  );
}

function LinkedSourceMessagePanel({
  actorDisplayNames,
  currentActorId,
  documentTitles,
  documentMetadata,
  loadingDocumentIds,
  linkedSource,
  messageFilePreview,
  memberActorIds,
  mentionableActorIds,
  onClose,
  onCardDecision,
  onOpenArtifact,
  onOpenMessageFile,
  onOpenProfile,
  onOpenUrl,
  onOpenThread,
  onMentionAuthor,
  onReply,
  presentations,
  selectedContextMessageIds,
  tenantId,
  workspaceAgentIds,
}: {
  actorDisplayNames: Readonly<Record<string, string>>;
  currentActorId?: string;
  documentTitles: Readonly<Record<string, string>>;
  documentMetadata: Readonly<Record<string, DocumentCardMetadata>>;
  loadingDocumentIds: ReadonlySet<string>;
  linkedSource: LinkedSourceMessage;
  messageFilePreview: "enabled" | "disabled";
  memberActorIds: ReadonlySet<string>;
  mentionableActorIds: ReadonlySet<string>;
  onClose: () => void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => void;
  onOpenProfile: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  presentations: Record<string, TeamHubMessagePresentation>;
  selectedContextMessageIds: ReadonlySet<string>;
  tenantId: string;
  workspaceAgentIds: ReadonlySet<string>;
}) {
  const t = useT();
  return (
    <section
      aria-label={t(m.linkedSourceMessage)}
      className="bg-app-surface-soft"
    >
      <div className="room-readable px-4 py-3 md:px-0">
        <div className="mb-2 flex min-h-8 items-center justify-between gap-3">
          <p className="text-xs font-semibold text-app-muted">
            {t(m.linkedSourceMessage)}
          </p>
          <Button
            data-voice-close
            aria-label={t(m.closeLinkedSourceMessage)}
            onClick={onClose}
            size="compactIcon"
            title={t(m.closeLinkedSourceMessage)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
        {linkedSource.kind === "loading" ? (
          <div className="flex gap-2.5 py-3" role="status">
            <span className="sr-only">{t(m.loadingSourceMessage)}</span>
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 pt-1">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-2 w-10" />
              </div>
              <Skeleton className="mt-2.5 h-3 w-4/5" />
              <Skeleton className="mt-1.5 h-3 w-2/5" />
            </div>
          </div>
        ) : linkedSource.kind === "error" ? (
          <div
            className="flex min-h-12 items-center justify-between gap-3"
            role="alert"
          >
            <p className="text-sm text-app-muted">
              {t(m.sourceMessageUnavailable)}
            </p>
            <Button onClick={linkedSource.retry} size="compact">
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <MessageRow
            actorDisplayNames={actorDisplayNames}
            currentActorId={currentActorId}
            documentTitles={documentTitles}
            documentMetadata={documentMetadata}
            loadingDocumentIds={loadingDocumentIds}
            messageFilePreview={messageFilePreview}
            message={linkedSource.message}
            onOpenUrl={onOpenUrl}
            canMentionAuthor={mentionableActorIds.has(
              linkedSource.message.author.id,
            )}
            isAuthorMember={memberActorIds.has(linkedSource.message.author.id)}
            onCardDecision={onCardDecision}
            onOpenArtifact={onOpenArtifact}
            onOpenMessageFile={onOpenMessageFile}
            onOpenProfile={onOpenProfile}
            onOpenThread={onOpenThread}
            onMentionAuthor={onMentionAuthor}
            onReply={onReply}
            presentation={presentations[linkedSource.message.id]}
            selectedAsContext={selectedContextMessageIds.has(
              linkedSource.message.id,
            )}
            tenantId={tenantId}
            workspaceAgentIds={workspaceAgentIds}
          />
        )}
      </div>
    </section>
  );
}
