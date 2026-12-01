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
  resolveSpeechComputer,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import type { VoiceTtsPlayer } from "@/features/voice-settings/voice-tts-player";

export interface UseRoomReadAloudOptions {
  readonly messages: readonly TeamHubMessage[];
  readonly roomId: string;
  readonly tenantId: string;
}

export interface RoomReadAloudState {
  readonly playingMessageId: string | null;
  readonly showButton: boolean;
  readonly toggleMessage: (message: TeamHubMessage) => void;
}

/**
 * Wires assistant message read-aloud button clicks and opt-in auto-read for
 * newly arriving completed Agent replies inside a Room timeline.
 */
export function useRoomReadAloud({
  messages,
  roomId,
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
  const seenRoomIdRef = useRef<string>(roomId);
  const seenMessageIdsRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    return () => {
      playerRef.current?.stop();
      playingIdRef.current = null;
    };
  }, []);

  const stopPlayback = useCallback(() => {
    playerRef.current?.stop();
    playingIdRef.current = null;
    setPlayingMessageId(null);
  }, []);

  const playMessage = useCallback(
    async (message: TeamHubMessage) => {
      const activeSettings = settings ?? DEFAULT_VOICE_SETTINGS;
      const { createVoiceTtsPlayer, stripMarkdownForTts } =
        await import("@/features/voice-settings/voice-tts-player");
      const plainText = stripMarkdownForTts(message.raw_message);
      if (!plainText) return;

      playerRef.current ??= createVoiceTtsPlayer();
      const player = playerRef.current;

      playingIdRef.current = message.id;
      setPlayingMessageId(message.id);

      const resolvedComputer = resolveSpeechComputer({
        computers: computersQuery.data?.items ?? [],
        configuredComputerId: activeSettings.local_computer_id,
        desktopComputerId: desktop?.status?.computerId,
      });
      const canUseLocal =
        engine === "local" && resolvedComputer?.status === "online";
      const speed =
        activeSettings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
      const volume =
        activeSettings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume ?? 100;

      try {
        if (canUseLocal && resolvedComputer) {
          try {
            await player.play({
              client,
              computerId: resolvedComputer.computer_id,
              engine: "local",
              modelId: activeSettings.tts_model_id ?? undefined,
              speed,
              tenantId,
              text: plainText,
              voice: activeSettings.tts_voice ?? undefined,
              volume,
            });
            return;
          } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") {
              return;
            }
            if (playingIdRef.current !== message.id) return;
          }
        }
        await player.play({
          engine: "system",
          speed,
          text: plainText,
          voice:
            engine === "system"
              ? (activeSettings.tts_voice ?? undefined)
              : undefined,
          volume,
        });
      } catch {
        // Swallow playback failures so chat interaction stays uninterrupted.
      } finally {
        if (playingIdRef.current === message.id) {
          playingIdRef.current = null;
          setPlayingMessageId(null);
        }
      }
    },
    [
      client,
      computersQuery.data?.items,
      desktop?.status?.computerId,
      engine,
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

  const onRoomChanged = useEffectEvent(() => {
    stopPlayback();
  });

  useEffect(() => {
    if (
      seenRoomIdRef.current !== roomId ||
      seenMessageIdsRef.current === null
    ) {
      const switchedRoom = seenRoomIdRef.current !== roomId;
      seenRoomIdRef.current = roomId;
      seenMessageIdsRef.current = new Set(messages.map((item) => item.id));
      if (switchedRoom) {
        onRoomChanged();
      }
      return;
    }

    const seen = seenMessageIdsRef.current;
    let newestAgentReply: TeamHubMessage | undefined;
    for (const message of messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      if (
        message.author.kind === "agent" &&
        message.message_kind !== "room_notice" &&
        message.raw_message.trim().length > 0
      ) {
        newestAgentReply = message;
      }
    }
    if (autoRead && newestAgentReply) {
      onAutoReadMessage(newestAgentReply);
    }
  }, [autoRead, messages, roomId]);

  return {
    playingMessageId,
    showButton,
    toggleMessage,
  };
}
