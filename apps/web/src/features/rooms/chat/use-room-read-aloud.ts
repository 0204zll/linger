import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  readTtsEnabled,
  subscribeTtsEnabled,
} from "@/features/rooms/voice-control/voice-control-storage";
import { stripMarkdownForTts } from "@/features/teamhub/markdown-plain-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  DEFAULT_VOICE_SETTINGS,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import type {
  TtsFallbackReason,
  VoiceTtsPlayer,
} from "@/features/voice-settings/voice-tts-player";
import { useT } from "@/i18n/use-translation";

import { chatMessages } from "./chat.messages";

const MAX_AUTO_READ_QUEUE = 3;
const MAX_PREVIEW_TEXT_LENGTH = 120;

export type RoomReadAloudPhase = "synthesizing" | "playing" | "paused";

export interface RoomReadAloudActiveState {
  readonly messageId: string;
  readonly notice?: string;
  readonly phase: RoomReadAloudPhase;
  readonly previewText?: string;
  readonly queuedCount: number;
  readonly speakerName?: string;
}

export interface UseRoomReadAloudOptions {
  readonly actorDisplayNames?: Readonly<Record<string, string>>;
  readonly disableManualPlayback?: boolean;
  readonly messages: readonly TeamHubMessage[];
  readonly roomId: string;
  readonly skippedAutoReadMessageIds?: ReadonlySet<string>;
  readonly suppressAutoRead?: boolean;
  readonly tenantId: string;
}

export interface RoomReadAloudState {
  readonly active: RoomReadAloudActiveState | null;
  readonly autoRead: boolean;
  readonly autoReadUpdating: boolean;
  readonly dismissErrorNotice: () => void;
  readonly errorNotice: string | null;
  readonly manualDisabled: boolean;
  readonly pause: () => void;
  readonly playingMessageId: string | null;
  readonly resume: () => void;
  readonly setAutoReadEnabled: (enabled: boolean) => Promise<void>;
  readonly showButton: boolean;
  readonly stop: () => void;
  readonly toggleMessage: (message: TeamHubMessage) => void;
  readonly togglePause: () => void;
}

interface InternalPlaybackState {
  readonly fallbackReason?: TtsFallbackReason;
  readonly messageId: string;
  readonly phase: RoomReadAloudPhase;
  readonly previewText?: string;
  readonly queuedCount: number;
  readonly speakerName?: string;
}

/**
 * True when an Agent message renders speakable prose after stripping code
 * fences, citation tokens, HTML tags, and delivery-only card chrome.
 */
export function isSpeakableAgentMessage(message: TeamHubMessage): boolean {
  if (
    message.author.kind !== "agent" ||
    message.message_kind === "room_notice" ||
    message.card !== undefined ||
    (Boolean(message.card_title) && message.card_kind !== "profile")
  ) {
    return false;
  }
  return stripMarkdownForTts(message.raw_message).length > 0;
}

function maxMessageTimestampMs(messages: readonly TeamHubMessage[]): number {
  let maxMs = 0;
  for (const item of messages) {
    const parsed = Date.parse(item.created_at);
    if (Number.isFinite(parsed) && parsed > maxMs) {
      maxMs = parsed;
    }
  }
  return maxMs;
}

function buildPreviewText(rawMessage: string): string | undefined {
  const plain = stripMarkdownForTts(rawMessage);
  if (!plain) return undefined;
  return plain.length > MAX_PREVIEW_TEXT_LENGTH
    ? `${plain.slice(0, MAX_PREVIEW_TEXT_LENGTH).trimEnd()}…`
    : plain;
}

/**
 * Wires Agent message read-aloud controls, pause/resume, bounded auto-read
 * queueing, transparent fallback/error notices, and cross-mode audio exclusion.
 */
export function useRoomReadAloud({
  actorDisplayNames,
  disableManualPlayback,
  messages,
  roomId,
  skippedAutoReadMessageIds,
  suppressAutoRead = false,
  tenantId,
}: UseRoomReadAloudOptions): RoomReadAloudState {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktop = useDesktopComputer();
  const [internalActive, setInternalActive] =
    useState<InternalPlaybackState | null>(null);
  const [errorRoomId, setErrorRoomId] = useState<string | null>(null);
  const [autoReadUpdating, setAutoReadUpdating] = useState(false);

  const ttsEnabled = useSyncExternalStore(
    subscribeTtsEnabled,
    () => readTtsEnabled(tenantId),
    () => true,
  );
  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings = settingsQuery.data;
  const engine =
    settings?.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
  const showButton =
    ttsEnabled &&
    settings !== undefined &&
    settings.tts_show_read_button !== false &&
    engine !== "cloud";
  const autoRead =
    ttsEnabled && settings?.tts_auto_read_reply === true && engine !== "cloud";
  const manualDisabled = disableManualPlayback ?? suppressAutoRead;

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(settings) && engine === "local",
  });

  const playerRef = useRef<VoiceTtsPlayer | null>(null);
  const playingIdRef = useRef<string | null>(null);
  const playingSourceRef = useRef<"auto" | "manual" | null>(null);
  const autoReadQueueRef = useRef<TeamHubMessage[]>([]);
  const playbackGenerationRef = useRef(0);
  const seenRoomIdRef = useRef<string>(roomId);
  const seenMessageIdsRef = useRef<Set<string> | null>(null);
  const tailCreatedAtMsRef = useRef(0);
  const prevSuppressAutoReadRef = useRef(suppressAutoRead);
  const suppressAutoReadRef = useRef(suppressAutoRead);
  const autoReadRef = useRef(autoRead);
  const playMessageRef = useRef<
    | ((message: TeamHubMessage, source: "auto" | "manual") => Promise<void>)
    | null
  >(null);

  useEffect(() => {
    return () => {
      playbackGenerationRef.current += 1;
      autoReadQueueRef.current = [];
      playerRef.current?.stop();
      playingIdRef.current = null;
      playingSourceRef.current = null;
    };
  }, []);

  const stopPlayback = useCallback(() => {
    playbackGenerationRef.current += 1;
    autoReadQueueRef.current = [];
    playerRef.current?.stop();
    playingIdRef.current = null;
    playingSourceRef.current = null;
    setInternalActive(null);
  }, []);

  const playMessage = useCallback(
    async (message: TeamHubMessage, source: "auto" | "manual") => {
      const previewText = buildPreviewText(message.raw_message);
      if (!previewText) return;

      const generation = playbackGenerationRef.current + 1;
      playbackGenerationRef.current = generation;
      playerRef.current?.stop();
      playingIdRef.current = message.id;
      playingSourceRef.current = source;
      setErrorRoomId(null);

      const speakerName =
        actorDisplayNames?.[message.author.id] ?? message.author.display_name;
      const initialPhase: RoomReadAloudPhase =
        engine === "local" ? "synthesizing" : "playing";

      setInternalActive({
        messageId: message.id,
        phase: initialPhase,
        previewText,
        queuedCount: autoReadQueueRef.current.length,
        speakerName,
      });

      let failed = false;
      try {
        const tts = await import("@/features/voice-settings/voice-tts-player");
        if (generation !== playbackGenerationRef.current) return;
        playerRef.current ??= tts.createVoiceTtsPlayer();
        await tts.playRoomMessageAloud({
          client,
          computers: computersQuery.data?.items ?? [],
          desktopComputerId: desktop?.status?.computerId,
          isCurrent: () => generation === playbackGenerationRef.current,
          onFallback: (reason) => {
            if (generation !== playbackGenerationRef.current) return;
            setInternalActive((current) =>
              current && current.messageId === message.id
                ? { ...current, fallbackReason: reason }
                : current,
            );
          },
          onProgress: (progress) => {
            if (generation !== playbackGenerationRef.current) return;
            if (progress.status === "idle") return;
            const nextPhase: RoomReadAloudPhase = progress.status;
            setInternalActive((current) =>
              current && current.messageId === message.id
                ? { ...current, phase: nextPhase }
                : current,
            );
          },
          player: playerRef.current,
          rawMessage: message.raw_message,
          settings: settings ?? DEFAULT_VOICE_SETTINGS,
          tenantId,
        });
      } catch {
        failed = true;
        if (generation === playbackGenerationRef.current) {
          autoReadQueueRef.current = [];
          setErrorRoomId(roomId);
        }
      } finally {
        if (generation === playbackGenerationRef.current) {
          const nextQueued =
            !failed && autoReadRef.current && !suppressAutoReadRef.current
              ? autoReadQueueRef.current.shift()
              : undefined;
          const playNext = playMessageRef.current;
          if (nextQueued && playNext) {
            void playNext(nextQueued, "auto");
          } else {
            if (!autoReadRef.current || suppressAutoReadRef.current) {
              autoReadQueueRef.current = [];
            }
            playingIdRef.current = null;
            playingSourceRef.current = null;
            setInternalActive(null);
          }
        }
      }
    },
    [
      actorDisplayNames,
      client,
      computersQuery.data?.items,
      desktop?.status?.computerId,
      engine,
      roomId,
      settings,
      tenantId,
    ],
  );

  useEffect(() => {
    playMessageRef.current = playMessage;
  }, [playMessage]);

  const enqueueAutoRead = useCallback(
    (incoming: readonly TeamHubMessage[]) => {
      for (const message of incoming) {
        if (playingIdRef.current === null) {
          void playMessage(message, "auto");
          continue;
        }
        if (
          playingIdRef.current === message.id ||
          autoReadQueueRef.current.some((queued) => queued.id === message.id)
        ) {
          continue;
        }
        autoReadQueueRef.current.push(message);
        if (autoReadQueueRef.current.length > MAX_AUTO_READ_QUEUE) {
          autoReadQueueRef.current.shift();
        }
        const queuedCount = autoReadQueueRef.current.length;
        setInternalActive((current) =>
          current ? { ...current, queuedCount } : current,
        );
      }
    },
    [playMessage],
  );

  const toggleMessage = useCallback(
    (message: TeamHubMessage) => {
      if (playingIdRef.current === message.id) {
        stopPlayback();
        return;
      }
      if (manualDisabled) return;
      autoReadQueueRef.current = [];
      void playMessage(message, "manual");
    },
    [manualDisabled, playMessage, stopPlayback],
  );

  const pause = useCallback(() => {
    if (!playingIdRef.current) return;
    playerRef.current?.pause();
    setInternalActive((current) =>
      current ? { ...current, phase: "paused" } : current,
    );
  }, []);

  const resume = useCallback(() => {
    if (!playingIdRef.current) return;
    playerRef.current?.resume();
    setInternalActive((current) =>
      current && current.phase === "paused"
        ? { ...current, phase: "playing" }
        : current,
    );
  }, []);

  const togglePause = useCallback(() => {
    if (!playingIdRef.current) return;
    if (playerRef.current?.isPaused() || internalActive?.phase === "paused") {
      resume();
    } else {
      pause();
    }
  }, [internalActive?.phase, pause, resume]);

  const dismissErrorNotice = useCallback(() => {
    setErrorRoomId(null);
  }, []);

  const setAutoReadEnabled = useCallback(
    async (enabled: boolean) => {
      if (!enabled) {
        autoReadRef.current = false;
        autoReadQueueRef.current = [];
        if (playingSourceRef.current === "auto") {
          stopPlayback();
        } else {
          setInternalActive((current) =>
            current && current.queuedCount > 0
              ? { ...current, queuedCount: 0 }
              : current,
          );
        }
      }
      setAutoReadUpdating(true);
      try {
        const updated = await updateVoiceSettings(client, tenantId, {
          tts_auto_read_reply: enabled,
        });
        queryClient.setQueryData(voiceSettingsQueryKey(tenantId), updated);
      } catch {
        // Keep query cache aligned with persisted settings on transient errors.
      } finally {
        setAutoReadUpdating(false);
      }
    },
    [client, queryClient, stopPlayback, tenantId],
  );

  const onAutoReadMessages = useEffectEvent(
    (incoming: readonly TeamHubMessage[]) => {
      enqueueAutoRead(incoming);
    },
  );

  const onStopPlayback = useEffectEvent(() => {
    stopPlayback();
  });

  const onClearQueuedCount = useEffectEvent(() => {
    setInternalActive((current) =>
      current && current.queuedCount > 0
        ? { ...current, queuedCount: 0 }
        : current,
    );
  });

  useEffect(() => {
    const enteredSuppress =
      !prevSuppressAutoReadRef.current && suppressAutoRead;
    prevSuppressAutoReadRef.current = suppressAutoRead;
    suppressAutoReadRef.current = suppressAutoRead;
    autoReadRef.current = autoRead;

    if (!autoRead && autoReadQueueRef.current.length > 0) {
      autoReadQueueRef.current = [];
      onClearQueuedCount();
    }

    if (
      seenRoomIdRef.current !== roomId ||
      seenMessageIdsRef.current === null
    ) {
      const switchedRoom = seenRoomIdRef.current !== roomId;
      seenRoomIdRef.current = roomId;
      seenMessageIdsRef.current = new Set(messages.map((item) => item.id));
      tailCreatedAtMsRef.current = maxMessageTimestampMs(messages);
      if (switchedRoom || enteredSuppress) {
        onStopPlayback();
      }
      return;
    }

    if (enteredSuppress) {
      onStopPlayback();
    }

    const seen = seenMessageIdsRef.current;
    // Ignore unseen messages prepended before the last seen item (history
    // pagination) or older than the room's tail timestamp watermark.
    let lastSeenIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (seen.has(messages[i]!.id)) {
        lastSeenIndex = i;
        break;
      }
    }

    const newAgentReplies: TeamHubMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]!;
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      const messageMs = Date.parse(message.created_at);
      const olderThanWatermark =
        tailCreatedAtMsRef.current > 0 &&
        Number.isFinite(messageMs) &&
        messageMs < tailCreatedAtMsRef.current;
      if (
        Number.isFinite(messageMs) &&
        messageMs > tailCreatedAtMsRef.current
      ) {
        tailCreatedAtMsRef.current = messageMs;
      }
      if (i <= lastSeenIndex || olderThanWatermark) continue;
      if (skippedAutoReadMessageIds?.has(message.id)) continue;
      if (isSpeakableAgentMessage(message)) {
        newAgentReplies.push(message);
      }
    }
    if (autoRead && !suppressAutoRead && newAgentReplies.length > 0) {
      onAutoReadMessages(newAgentReplies);
    }
  }, [autoRead, messages, roomId, skippedAutoReadMessageIds, suppressAutoRead]);

  const active: RoomReadAloudActiveState | null = useMemo(() => {
    if (!internalActive) return null;
    const notice =
      internalActive.fallbackReason === "computer_offline"
        ? t(chatMessages.readAloudFallbackComputerOffline)
        : internalActive.fallbackReason === "local_synthesis_failed"
          ? t(chatMessages.readAloudFallbackSystemVoice)
          : undefined;
    return {
      messageId: internalActive.messageId,
      ...(notice ? { notice } : {}),
      phase: internalActive.phase,
      previewText: internalActive.previewText,
      queuedCount: internalActive.queuedCount,
      speakerName: internalActive.speakerName,
    };
  }, [internalActive, t]);

  const errorNotice =
    errorRoomId === roomId ? t(chatMessages.readAloudFailed) : null;

  return {
    active,
    autoRead,
    autoReadUpdating,
    dismissErrorNotice,
    errorNotice,
    manualDisabled,
    pause,
    playingMessageId: active?.messageId ?? null,
    resume,
    setAutoReadEnabled,
    showButton,
    stop: stopPlayback,
    toggleMessage,
    togglePause,
  };
}
