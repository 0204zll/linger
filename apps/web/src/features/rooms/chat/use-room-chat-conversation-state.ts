import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import type {
  TeamHubActorRef,
  TeamHubDocument,
  TeamHubMessage,
  TeamHubRoomMember,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { useT } from "@/i18n/use-translation";
import { readRoomComposerDraft } from "../room-drafts";
import { anotherMeQueryOptions, roomDocumentsQueryKey } from "../room-queries";
import { useDocumentCardMetadata } from "../files/use-document-card-metadata";
import {
  hasAgentStreamingStatusDockEntries,
  type MessageTimelineBottomClearance,
} from "./message-timeline";
import type { MessageSkillOption } from "./message-composer-references";
import type { VoiceLiveLine } from "./voice-mode/live/voice-live-arbiter";
import type { VoiceModePresentation } from "./voice-mode/voice-mode-controls";
import {
  resolveRoomLiveReplies,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { voiceModeStatusLabel } from "./voice-mode/voice-mode-presentation";
import { useOptionalVoiceModeSession } from "./voice-mode/voice-mode-session";
import {
  useOptionalVoiceControl,
  type VoiceCaptureState,
} from "../voice-control/voice-control-context";
import { createDirectRoomMessagePresenter } from "./direct-room-message";
import { useRoomBackgroundTasks } from "./use-room-background-tasks";
import { useRoomMentionOptions } from "./use-room-mention-options";
import { useRoomReadAloud } from "./use-room-read-aloud";
import {
  orderRoomMessages,
  useRoomConversation,
} from "./use-room-conversation";
import { useRoomMessageInteractions } from "./use-room-message-interactions";
import { useAnotherMeOnboarding } from "./use-another-me-onboarding";
import { useRoomTimelineScroll } from "./use-room-timeline-scroll";
import type { RoomChatData } from "./use-room-chat-data";

const EMPTY_LIVE_REPLY_IDS: ReadonlySet<string> = new Set();
// Matches TeamHub's 60s post-close acceptance window for live-worker reply
// persistence retries so late-arriving spoken replies are still recognized.
const POST_CLOSE_LIVE_REPLY_WINDOW_MS = 60_000;

function isMeetingRecordingActive(
  status: VoiceCaptureState["status"] | undefined,
): boolean {
  return (
    status === "starting" || status === "recording" || status === "finalizing"
  );
}

interface RetainedClosedLiveSession {
  readonly actor: TeamHubActorRef | undefined;
  readonly excludedMessageIdsByLineId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly roomId: string;
  readonly startedAt: string;
  readonly transcript: readonly VoiceLiveLine[];
}

/**
 * Owns the Room conversation: presented messages, composer options, message
 * delivery, the voice live draft and timeline scrolling.
 */
export function useRoomChatConversationState({
  client,
  composerDocuments,
  composition,
  identity,
  linkedInTimeline,
  linkedMessage,
  linkedMessageId,
  members,
  messages,
  messagesQuery,
  navigation,
  recordMessagePresentation,
  room,
  roomDocuments,
  roomId,
  skillManifests,
  tenantId,
}: RoomChatData) {
  const onboarding = useAnotherMeOnboarding({
    accountId: identity.account.id,
    pages: messages.data.pages,
    room,
  });
  const {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  } = usePresentedRoomMessages({
    directPeer: room.direct_peer,
    linkedMessage: linkedMessage.data,
    pages: onboarding.pages,
  });
  const firstMessageId = orderedMessages[0]?.id;
  const draftScope = { accountId: identity.account.id, roomId, tenantId };
  const initialDraft = readRoomComposerDraft(draftScope);
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const { agentAvailability, agentDirectory, mentionOptions } =
    useRoomMentionOptions({
      client,
      currentActorId,
      members,
      tenantId,
    });
  const documentMetadata = useDocumentCardMetadata(
    client,
    tenantId,
    roomDocuments.data?.items ?? [],
    interactionMessages,
    { documentsPending: roomDocuments.isPending },
  );
  const { documentOptions, documentTitles, skillOptions } =
    useRoomComposerOptions(
      composerDocuments,
      agentDirectory.data?.items ?? [],
      members.items,
      skillManifests.data ?? [],
      tenantId,
    );
  const interactions = useRoomMessageInteractions({
    currentActorId,
    mentionOptions,
    roomId,
    tenantId,
  });
  const conversation = useRoomConversation({
    client,
    composition,
    currentActorId,
    directPeerAgentId:
      room.kind === "direct" && room.direct_peer?.kind === "agent"
        ? room.direct_peer.id
        : undefined,
    documentsQueryKey: roomDocumentsQueryKey(tenantId, roomId),
    enabled: room.participation !== "left",
    messages: orderedMessages,
    messagesQueryKey: messagesQuery.queryKey,
    onMessagePresented: recordMessagePresentation,
    openLiveActivity: navigation.openLiveActivity,
    outboxScope: draftScope,
    roomId,
    tenantId,
  });
  const t = useT();
  const { agentStreaming, delivery } = conversation;
  // Paced setup is local to this Direct Room's one Agent; the Dock shows it
  // only while that Agent has no Run status.
  const dock = onboarding.typingAgent
    ? { ...conversation.dock, typingAgent: onboarding.typingAgent }
    : conversation.dock;
  const dockVisible = hasAgentStreamingStatusDockEntries({
    ...dock,
    t,
  });
  const backgroundTasks = useRoomBackgroundTasks({
    client,
    enabled: room.participation !== "left",
    roomId,
    tenantId,
  });
  const currentActor = identity.actors.find(
    (actor) => actor.tenant_id === tenantId && actor.id === currentActorId,
  );
  const voiceSession = useOptionalVoiceModeSession()?.session;
  const voiceControl = useOptionalVoiceControl();
  const roomVoiceSession =
    voiceSession?.entered &&
    !voiceSession.closing &&
    voiceSession.target.roomId === roomId
      ? voiceSession
      : undefined;
  const voiceSessionActive = Boolean(
    voiceSession && (voiceSession.entered || voiceSession.closing),
  );
  const meetingRecordingActive = isMeetingRecordingActive(
    voiceControl?.captureState.status,
  );
  const composerMicrophoneActive = Boolean(
    voiceControl?.composerMicrophoneActive,
  );
  const audioInputActive =
    voiceSessionActive || meetingRecordingActive || composerMicrophoneActive;
  const roomLiveSession = roomVoiceSession?.live ? roomVoiceSession : undefined;
  const activeRoomLiveSession =
    voiceSession?.live &&
    voiceSession.target.roomId === roomId &&
    (voiceSession.entered || voiceSession.closing)
      ? voiceSession
      : undefined;
  const reserveDockSlot = Boolean(roomVoiceSession && !roomVoiceSession.live);
  const timelineBottomClearance: MessageTimelineBottomClearance =
    (dockVisible || reserveDockSlot) && backgroundTasks.length > 0
      ? "dock_with_pill"
      : backgroundTasks.length > 0
        ? "pill"
        : "default";
  const groupAnotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: Boolean(activeRoomLiveSession && room.kind !== "direct"),
  });
  const groupLiveReplyActor = groupAnotherMeQuery.data?.agent_actor_id
    ? members.items.find(
        (member) =>
          member.actor.kind === "agent" &&
          member.actor.id === groupAnotherMeQuery.data.agent_actor_id,
      )?.actor
    : undefined;
  const liveReplyActor =
    activeRoomLiveSession?.target.recipient ??
    (room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : groupLiveReplyActor);
  const liveSessionKey = activeRoomLiveSession
    ? `${roomId}:${activeRoomLiveSession.startedAt}`
    : "";
  const [liveReplyBaseline, setLiveReplyBaseline] = useState<{
    excludedByLineId: Map<string, ReadonlySet<string>>;
    sessionKey: string;
  }>(() => ({ excludedByLineId: new Map(), sessionKey: "" }));
  let excludedMessageIdsByLineId =
    liveReplyBaseline.sessionKey === liveSessionKey
      ? liveReplyBaseline.excludedByLineId
      : undefined;
  if (activeRoomLiveSession?.live) {
    const base =
      liveReplyBaseline.sessionKey === liveSessionKey
        ? liveReplyBaseline.excludedByLineId
        : new Map<string, ReadonlySet<string>>();
    const pendingWithoutBaseline = activeRoomLiveSession.live.transcript.filter(
      (line) => line.speaker === "live" && line.pending && !base.has(line.id),
    );
    if (
      liveReplyBaseline.sessionKey !== liveSessionKey ||
      pendingWithoutBaseline.length > 0
    ) {
      const nextMap = new Map(base);
      if (pendingWithoutBaseline.length > 0) {
        const existingMessageIds = new Set(
          presentedMessages.map((message) => message.id),
        );
        for (const line of pendingWithoutBaseline) {
          nextMap.set(line.id, existingMessageIds);
        }
      }
      excludedMessageIdsByLineId = nextMap;
      setLiveReplyBaseline({
        excludedByLineId: nextMap,
        sessionKey: liveSessionKey,
      });
    }
  } else if (liveReplyBaseline.sessionKey !== "") {
    setLiveReplyBaseline({ excludedByLineId: new Map(), sessionKey: "" });
  }
  const activeLiveResolution = useMemo(() => {
    if (!activeRoomLiveSession?.live) return undefined;
    return resolveRoomLiveReplies({
      actor: liveReplyActor,
      excludedMessageIdsByLineId,
      messages: presentedMessages,
      startedAt: activeRoomLiveSession.startedAt,
      transcript: activeRoomLiveSession.live.transcript,
    });
  }, [
    activeRoomLiveSession,
    excludedMessageIdsByLineId,
    liveReplyActor,
    presentedMessages,
  ]);
  const unsettledLiveLines = useMemo<readonly VoiceLiveLine[]>(() => {
    const lines: VoiceLiveLine[] = [];
    for (const reply of activeLiveResolution?.replies ?? []) {
      if (reply.id.endsWith(":reply") && reply.text.trim()) {
        lines.push({
          id: reply.id,
          speaker: "live",
          text: reply.text,
        });
      }
    }
    return lines;
  }, [activeLiveResolution]);
  const latestPresentedMessageId = presentedMessages.at(-1)?.id ?? "";
  const activeSnapshotKey = activeRoomLiveSession
    ? `${activeRoomLiveSession.startedAt}|${liveReplyActor?.id ?? ""}|${presentedMessages.length}:${latestPresentedMessageId}|${unsettledLiveLines.map((line) => `${line.id}:${line.text}`).join("\0")}`
    : "";
  const [liveCarryover, setLiveCarryover] = useState<{
    active: {
      key: string;
      snapshot: RetainedClosedLiveSession;
    } | null;
    closed: RetainedClosedLiveSession | null;
    roomId: string;
  }>(() => ({ active: null, closed: null, roomId }));
  let effectiveCarryover = liveCarryover;
  if (liveCarryover.roomId !== roomId) {
    effectiveCarryover = { active: null, closed: null, roomId };
    setLiveCarryover(effectiveCarryover);
  } else if (activeRoomLiveSession) {
    if (
      liveCarryover.active?.key !== activeSnapshotKey ||
      liveCarryover.closed !== null
    ) {
      // Every message already present while Voice Mode is active has been
      // marked seen under suppressAutoRead, so exclude all of them from
      // post-close matching (even if an earlier turn spoke identical text).
      const existingIds = new Set(
        presentedMessages.map((message) => message.id),
      );
      const excluded = new Map<string, ReadonlySet<string>>();
      for (const line of unsettledLiveLines) {
        excluded.set(line.id, existingIds);
      }
      effectiveCarryover = {
        active: {
          key: activeSnapshotKey,
          snapshot: {
            actor: liveReplyActor,
            excludedMessageIdsByLineId: excluded,
            roomId,
            startedAt: activeRoomLiveSession.startedAt,
            transcript: unsettledLiveLines,
          },
        },
        closed: null,
        roomId,
      };
      setLiveCarryover(effectiveCarryover);
    }
  } else if (liveCarryover.active !== null) {
    effectiveCarryover = {
      active: null,
      closed:
        liveCarryover.active.snapshot.transcript.length > 0
          ? liveCarryover.active.snapshot
          : null,
      roomId,
    };
    setLiveCarryover(effectiveCarryover);
  }
  const closedLiveSession = activeRoomLiveSession
    ? null
    : effectiveCarryover.closed;
  const closedLiveResolution = useMemo(() => {
    if (!closedLiveSession) return undefined;
    return resolveRoomLiveReplies({
      actor: closedLiveSession.actor,
      excludedMessageIdsByLineId: closedLiveSession.excludedMessageIdsByLineId,
      messages: presentedMessages,
      startedAt: closedLiveSession.startedAt,
      transcript: closedLiveSession.transcript,
    });
  }, [closedLiveSession, presentedMessages]);
  const closedAllSettled =
    closedLiveSession !== null &&
    closedLiveResolution !== undefined &&
    closedLiveResolution.replies.length === 0;
  useEffect(() => {
    if (!closedLiveSession) return;
    const delayMs = closedAllSettled ? 0 : POST_CLOSE_LIVE_REPLY_WINDOW_MS;
    const timer = setTimeout(() => {
      setLiveCarryover((current) =>
        current.closed === closedLiveSession
          ? { ...current, closed: null }
          : current,
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [closedAllSettled, closedLiveSession]);
  const voiceLiveReplies: readonly VoiceLiveReply[] = roomLiveSession?.live
    ? (activeLiveResolution?.replies ?? [])
    : [];
  const settledLiveReplyMessageIds: ReadonlySet<string> =
    activeRoomLiveSession?.live
      ? (activeLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS)
      : (closedLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS);
  const memberDisplayNames = useMemo(
    () =>
      Object.fromEntries(
        members.items.map((member) => [
          member.actor.id,
          member.actor.display_name,
        ]),
      ),
    [members.items],
  );
  const readAloud = useRoomReadAloud({
    actorDisplayNames: memberDisplayNames,
    disableManualPlayback: audioInputActive,
    messages: presentedMessages,
    roomId,
    skippedAutoReadMessageIds: settledLiveReplyMessageIds,
    suppressAutoRead: audioInputActive,
    tenantId,
  });
  const [voiceLiveDraft, setVoiceLiveDraft] = useState<VoiceLiveDraft | null>(
    null,
  );
  function updateVoiceLiveDraft(presentation: VoiceModePresentation) {
    if (
      !presentation.entered ||
      !currentActor ||
      (!presentation.text && !presentation.error)
    ) {
      setVoiceLiveDraft(null);
      return;
    }
    const statusLabel = voiceModeStatusLabel(presentation, t);
    setVoiceLiveDraft((previous) => ({
      actor: currentActor,
      error: presentation.error,
      errorCode: presentation.errorCode,
      startedAt: previous?.startedAt ?? Date.now(),
      statusLabel,
      text: presentation.text,
    }));
  }
  const liveRepliesVersion = voiceLiveReplies
    .map((reply) => `${reply.id}:${reply.pending ? 1 : 0}:${reply.text}`)
    .join("|");
  const timeline = useRoomTimelineScroll({
    scope: draftScope,
    firstMessageId,
    linkedMessageId,
    linkedMessageReady:
      linkedInTimeline || linkedMessage.data?.id === linkedMessageId,
    messageCount: orderedMessages.length,
    pendingMessageCount:
      delivery.outgoing.length +
      (voiceLiveDraft ? 1 : 0) +
      voiceLiveReplies.length,
    progressVersion: `${agentStreaming.progressVersion}:${voiceLiveDraft?.statusLabel ?? ""}:${voiceLiveDraft?.text ?? ""}:${liveRepliesVersion}:${timelineBottomClearance}`,
    smoothAutoFollow: Boolean(roomVoiceSession),
  });
  const pinnedVoiceSourceIdRef = useRef<string | undefined>(undefined);
  const activeVoiceSourceId = roomVoiceSession?.sourceId;
  useEffect(() => {
    if (!activeVoiceSourceId) {
      pinnedVoiceSourceIdRef.current = undefined;
      return;
    }
    if (pinnedVoiceSourceIdRef.current === activeVoiceSourceId) return;
    pinnedVoiceSourceIdRef.current = activeVoiceSourceId;
    timeline.scrollToLatest();
  }, [activeVoiceSourceId, timeline]);
  return {
    agentAvailability,
    agentDirectory,
    agentStreaming,
    backgroundTasks,
    conversation,
    currentActor,
    currentActorId,
    delivery,
    dock,
    dockVisible,
    documentMetadata,
    documentOptions,
    documentTitles,
    draftScope,
    initialDraft,
    interactionMessages,
    interactions,
    linkedPresentedMessage,
    mentionOptions,
    onboarding,
    orderedMessages,
    presentedMessages,
    readAloud,
    reserveDockSlot,
    settledLiveReplyMessageIds,
    skillOptions,
    timeline,
    timelineBottomClearance,
    updateVoiceLiveDraft,
    voiceLiveDraft,
    voiceLiveReplies,
    voiceSessionActive,
  };
}

export type RoomChatConversationState = ReturnType<
  typeof useRoomChatConversationState
>;

function usePresentedRoomMessages({
  directPeer,
  linkedMessage,
  pages,
}: {
  directPeer: Parameters<typeof createDirectRoomMessagePresenter>[0];
  linkedMessage?: TeamHubMessage;
  pages: readonly { items: TeamHubMessage[] }[];
}) {
  const orderedMessages = useMemo(() => orderRoomMessages(pages), [pages]);
  const present = useMemo(
    () => createDirectRoomMessagePresenter(directPeer),
    [directPeer],
  );
  const presentedMessages = useMemo(
    () => orderedMessages.map(present),
    [orderedMessages, present],
  );
  const linkedPresentedMessage = useMemo(
    () => (linkedMessage ? present(linkedMessage) : undefined),
    [linkedMessage, present],
  );
  const interactionMessages = useMemo(() => {
    if (
      !linkedPresentedMessage ||
      presentedMessages.some(
        (message) => message.id === linkedPresentedMessage.id,
      )
    ) {
      return presentedMessages;
    }
    return [...presentedMessages, linkedPresentedMessage].sort(
      (first, second) =>
        Date.parse(first.created_at) - Date.parse(second.created_at) ||
        first.id.localeCompare(second.id),
    );
  }, [linkedPresentedMessage, presentedMessages]);

  return {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  };
}

function useRoomComposerOptions(
  documents: TeamHubDocument[],
  agents: TeamHubTenantAgent[],
  members: TeamHubRoomMember[],
  skillManifests: TeamHubSkillManifest[],
  tenantId: string,
) {
  return useMemo(() => {
    const documentOptions = documents
      .map((document) => ({
        documentId: document.id,
        name: document.title,
        tenantId,
        updatedAt: document.updated_at,
      }))
      .sort(
        (left, right) =>
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
          left.name.localeCompare(right.name),
      );
    const documentTitles = Object.fromEntries(
      documentOptions.map((document) => [document.documentId, document.name]),
    );

    const roomAgentIds = new Set<string>();
    for (const member of members) {
      if (member.actor.kind === "agent") roomAgentIds.add(member.actor.id);
    }
    const skillOptions: MessageSkillOption[] = [];
    const manifestsByIdentity = new Map(
      skillManifests.map((manifest) => [
        `${manifest.skill_id}\u0000${manifest.manifest_version}`,
        manifest,
      ]),
    );
    for (const agent of agents) {
      if (!roomAgentIds.has(agent.actor.id)) {
        continue;
      }
      for (const skill of agent.skill_bindings) {
        const manifest = manifestsByIdentity.get(
          `${skill.skill_id}\u0000${skill.manifest_version}`,
        );
        skillOptions.push({
          agent: agent.actor,
          description: skill.description ?? manifest?.description,
          manifestVersion: skill.manifest_version,
          name: skill.name,
          skillId: skill.skill_id,
        });
      }
    }
    skillOptions.sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        left.agent.display_name.localeCompare(right.agent.display_name),
    );
    return { documentOptions, documentTitles, skillOptions };
  }, [agents, documents, members, skillManifests, tenantId]);
}
