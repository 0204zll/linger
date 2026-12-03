import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  DEFAULT_VOICE_SETTINGS,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import type { VoiceTtsPlayer } from "@/features/voice-settings/voice-tts-player";

export interface UseRoomReadAloudOptions {
  readonly messages: readonly TeamHubMessage[];
  readonly roomId: string;
  readonly skippedAutoReadMessageIds?: ReadonlySet<string>;
  readonly suppressAutoRead?: boolean;
  readonly tenantId: string;
}

export interface RoomReadAloudState {
  readonly playingMessageId: string | null;
  readonly showButton: boolean;
  readonly toggleMessage: (message: TeamHubMessage) => void;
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

/**
 * Wires assistant message read-aloud button clicks and opt-in auto-read for
 * newly arriving completed Agent replies inside a Room timeline.
 */
export function useRoomReadAloud({
  messages,
  roomId,
  skippedAutoReadMessageIds,
  suppressAutoRead = false,
  tenantId,
}: UseRoomReadAloudOptions): RoomReadAloudState {
  const { client } = useTeamHubRuntime();
  const desktop = useDesktopComputer();
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);

  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings = settingsQuery.data;
  const engine =
    settings?.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
  const showButton =
    settings !== undefined &&
    settings.tts_show_read_button !== false &&
    engine !== "cloud";
  const autoRead = settings?.tts_auto_read_reply === true && engine !== "cloud";

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(settings) && engine === "local",
  });

  const playerRef = useRef<VoiceTtsPlayer | null>(null);
  const playingIdRef = useRef<string | null>(null);
  const playbackGenerationRef = useRef(0);
  const seenRoomIdRef = useRef<string>(roomId);
  const seenMessageIdsRef = useRef<Set<string> | null>(null);
  const tailCreatedAtMsRef = useRef(0);
  const prevSuppressAutoReadRef = useRef(suppressAutoRead);

  useEffect(() => {
    return () => {
      playbackGenerationRef.current += 1;
      playerRef.current?.stop();
      playingIdRef.current = null;
    };
  }, []);

  const stopPlayback = useCallback(() => {
    playbackGenerationRef.current += 1;
    playerRef.current?.stop();
    playingIdRef.current = null;
    setPlayingMessageId(null);
  }, []);

  const playMessage = useCallback(
    async (message: TeamHubMessage) => {
      const generation = playbackGenerationRef.current + 1;
      playbackGenerationRef.current = generation;
      playerRef.current?.stop();
      playingIdRef.current = message.id;
      setPlayingMessageId(message.id);

      try {
        const tts = await import("@/features/voice-settings/voice-tts-player");
        if (generation !== playbackGenerationRef.current) return;
        playerRef.current ??= tts.createVoiceTtsPlayer();
        await tts.playRoomMessageAloud({
          client,
          computers: computersQuery.data?.items ?? [],
          desktopComputerId: desktop?.status?.computerId,
          isCurrent: () => generation === playbackGenerationRef.current,
          player: playerRef.current,
          rawMessage: message.raw_message,
          settings: settings ?? DEFAULT_VOICE_SETTINGS,
          tenantId,
        });
      } catch {
        // Swallow playback failures so chat interaction stays uninterrupted.
      } finally {
        if (generation === playbackGenerationRef.current) {
          playingIdRef.current = null;
          setPlayingMessageId(null);
        }
      }
    },
    [
      client,
      computersQuery.data?.items,
      desktop?.status?.computerId,
      settings,
      tenantId,
    ],
  );

  const toggleMessage = useCallback(
    (message: TeamHubMessage) => {
      if (playingIdRef.current === message.id) {
        stopPlayback();
        return;
      }
      void playMessage(message);
    },
    [playMessage, stopPlayback],
  );

  const onAutoReadMessage = useEffectEvent((message: TeamHubMessage) => {
    void playMessage(message);
  });

  const onStopPlayback = useEffectEvent(() => {
    stopPlayback();
  });

  useEffect(() => {
    const enteredSuppress =
      !prevSuppressAutoReadRef.current && suppressAutoRead;
    prevSuppressAutoReadRef.current = suppressAutoRead;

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

    let newestAgentReply: TeamHubMessage | undefined;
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
      if (
        message.author.kind === "agent" &&
        message.message_kind !== "room_notice" &&
        message.raw_message.trim().length > 0
      ) {
        newestAgentReply = message;
      }
    }
    if (autoRead && !suppressAutoRead && newestAgentReply) {
      onAutoReadMessage(newestAgentReply);
    }
  }, [autoRead, messages, roomId, skippedAutoReadMessageIds, suppressAutoRead]);

  return {
    playingMessageId,
    showButton,
    toggleMessage,
  };
}
