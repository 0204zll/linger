import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import {
  DEFAULT_VOICE_SETTINGS,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";

export interface DictationReplySpeechRequest {
  readonly engine: "local" | "system";
  readonly messageId: string;
  readonly text: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly volume?: number;
}

function flattenMessages(
  data: InfiniteData<TeamHubMessagePage> | undefined,
): TeamHubMessage[] {
  if (!data?.pages?.length) return [];
  // Room infinite queries store the newest page at index 0 and older history
  // pages at higher indices, while items within each page are chronological.
  // Flatten oldest-page-first so newly appended replies always sit at the tail.
  const items: TeamHubMessage[] = [];
  for (let i = data.pages.length - 1; i >= 0; i -= 1) {
    const page = data.pages[i];
    if (page?.items?.length) items.push(...page.items);
  }
  return items;
}

function maxTimestampMs(
  messages: readonly TeamHubMessage[],
  floor: number,
): number {
  let maxMs = floor;
  for (const item of messages) {
    const parsed = Date.parse(item.created_at);
    if (Number.isFinite(parsed) && parsed > maxMs) {
      maxMs = parsed;
    }
  }
  return maxMs;
}

function keysEqual(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Watches the active Room's TanStack Query message cache during non-Live Voice
 * Mode and triggers Local TTS playback for newly arriving completed Agent
 * replies, ignoring history pagination and messages older than session start.
 */
export function watchDictationRoomReplies(options: {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient | undefined;
  readonly tenantId: string;
  readonly roomId: string;
  readonly startedAt: string;
  readonly isActive: () => boolean;
  readonly onReply: (request: DictationReplySpeechRequest) => void;
}): () => void {
  const {
    client,
    queryClient,
    tenantId,
    roomId,
    startedAt,
    isActive,
    onReply,
  } = options;
  if (!queryClient) return () => undefined;

  const targetKey = roomMessagesQueryKey(tenantId, roomId);
  const settingsKey = voiceSettingsQueryKey(tenantId);
  const startedAtMs = Date.parse(startedAt);
  const floorMs = Number.isFinite(startedAtMs) ? startedAtMs : 0;

  const initialMessages = flattenMessages(
    queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(targetKey),
  );
  const seen = new Set<string>(initialMessages.map((item) => item.id));
  let tailWatermarkMs = maxTimestampMs(initialMessages, floorMs);
  let disposed = false;

  // Prime voice settings once in the background so the first reply has the
  // user's selected model, voice, speed, and volume ready without waiting.
  let settingsPromise: Promise<TeamHubVoiceSettings> | undefined;
  const resolveSettings = (): Promise<TeamHubVoiceSettings> => {
    const cached = queryClient.getQueryData<TeamHubVoiceSettings>(settingsKey);
    if (cached) return Promise.resolve(cached);
    settingsPromise ??= queryClient
      .ensureQueryData(voiceSettingsQueryOptions(client, tenantId))
      .catch(() => DEFAULT_VOICE_SETTINGS)
      .finally(() => {
        settingsPromise = undefined;
      });
    return settingsPromise;
  };
  void resolveSettings();

  const inspect = () => {
    if (disposed || !isActive()) return;
    const messages = flattenMessages(
      queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(targetKey),
    );
    if (messages.length === 0) return;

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
        tailWatermarkMs > 0 &&
        Number.isFinite(messageMs) &&
        messageMs < tailWatermarkMs;
      if (Number.isFinite(messageMs) && messageMs > tailWatermarkMs) {
        tailWatermarkMs = messageMs;
      }
      if (i <= lastSeenIndex || olderThanWatermark) continue;
      if (
        message.author.kind === "agent" &&
        message.message_kind !== "room_notice" &&
        message.raw_message.trim().length > 0
      ) {
        newestAgentReply = message;
      }
    }

    if (!newestAgentReply) return;
    const reply = newestAgentReply;
    void resolveSettings().then((settings) => {
      if (disposed || !isActive()) return;
      const engine =
        settings.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
      if (engine !== "local" && engine !== "system") return;
      const rawVolume =
        settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume;
      const volume =
        typeof rawVolume === "number" && Number.isFinite(rawVolume)
          ? Math.max(0, Math.min(1, rawVolume / 100))
          : 1;
      onReply({
        engine,
        messageId: reply.id,
        text: reply.raw_message,
        modelId: settings.tts_model_id ?? undefined,
        voice: settings.tts_voice ?? undefined,
        speed: settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed,
        volume,
      });
    });
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (disposed) return;
    if (event.type !== "updated") return;
    if (!keysEqual(event.query.queryKey, targetKey)) return;
    inspect();
  });

  return () => {
    disposed = true;
    unsubscribe();
  };
}
