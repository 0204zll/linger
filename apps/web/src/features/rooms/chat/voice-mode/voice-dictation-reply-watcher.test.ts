import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-queries";

import { watchDictationRoomReplies } from "./voice-dictation-reply-watcher";

const tenantId = "tenant-northstar";
const roomId = "room-1";

function makeMessage(
  id: string,
  kind: "agent" | "human",
  raw: string,
  createdAt: string,
  messageKind: TeamHubMessage["message_kind"] = "conversation",
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: kind === "agent" ? "Codex" : "Alice",
      id: kind === "agent" ? "agent-1" : "human-1",
      kind,
      tenant_id: tenantId,
    },
    created_at: createdAt,
    id,
    message_kind: messageKind,
    raw_message: raw,
    room_id: roomId,
    segments: [{ content: raw, type: "text" }],
    tenant_id: tenantId,
  };
}

function setMessages(queryClient: QueryClient, items: TeamHubMessage[]) {
  queryClient.setQueryData(roomMessagesQueryKey(tenantId, roomId), {
    pageParams: [undefined],
    pages: [{ items } as TeamHubMessagePage],
  });
}

describe("watchDictationRoomReplies", () => {
  it("speaks only newly arriving completed Agent replies using cached local TTS settings", async () => {
    const queryClient = new QueryClient();
    const settings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "auto",
      tts_auto_read_reply: false,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "local",
      tts_model_id: "moss-tts-nano-100m",
      tts_show_read_button: true,
      tts_speed: 1.15,
      tts_voice: "default",
      tts_volume: 80,
      use_gpu: true,
    };
    queryClient.setQueryData(voiceSettingsQueryKey(tenantId), settings);

    const history = [
      makeMessage("msg-old", "agent", "Old answer", "2026-12-02T09:59:00Z"),
    ];
    setMessages(queryClient, history);

    const onReply = vi.fn();
    let active = true;
    const stop = watchDictationRoomReplies({
      client: {} as TeamHubClient,
      queryClient,
      tenantId,
      roomId,
      startedAt: "2026-12-02T10:00:00Z",
      isActive: () => active,
      onReply,
    });

    // Paginated older messages prepended before the tail must not trigger speech.
    setMessages(queryClient, [
      makeMessage("msg-older", "agent", "Yesterday", "2026-12-01T08:00:00Z"),
      ...history,
    ]);
    await Promise.resolve();
    expect(onReply).not.toHaveBeenCalled();

    // Human messages and room_notice messages must not trigger speech.
    setMessages(queryClient, [
      ...history,
      makeMessage("msg-human", "human", "Hi", "2026-12-02T10:00:05Z"),
      makeMessage(
        "msg-notice",
        "agent",
        "Run finished",
        "2026-12-02T10:00:06Z",
        "room_notice",
      ),
    ]);
    await Promise.resolve();
    expect(onReply).not.toHaveBeenCalled();

    // Newly arriving Agent reply triggers onReply with resolved settings.
    setMessages(queryClient, [
      ...history,
      makeMessage("msg-human", "human", "Hi", "2026-12-02T10:00:05Z"),
      makeMessage(
        "msg-reply-1",
        "agent",
        "Here is your live local TTS reply.",
        "2026-12-02T10:00:10Z",
      ),
    ]);
    await vi.waitFor(() => expect(onReply).toHaveBeenCalledOnce());
    expect(onReply).toHaveBeenCalledWith({
      engine: "local",
      messageId: "msg-reply-1",
      text: "Here is your live local TTS reply.",
      modelId: "moss-tts-nano-100m",
      voice: "default",
      speed: 1.15,
      volume: 0.8,
    });

    // When inactive (e.g. soundOff), new replies are not spoken.
    active = false;
    setMessages(queryClient, [
      ...history,
      makeMessage(
        "msg-reply-1",
        "agent",
        "Here is your live local TTS reply.",
        "2026-12-02T10:00:10Z",
      ),
      makeMessage(
        "msg-reply-2",
        "agent",
        "Muted reply",
        "2026-12-02T10:00:20Z",
      ),
    ]);
    await Promise.resolve();
    expect(onReply).toHaveBeenCalledOnce();

    stop();
  });

  it("speaks Agent replies through System speech when the user selected system engine, and skips cloud engine", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<Partial<TeamHubVoiceSettings>>(
      voiceSettingsQueryKey(tenantId),
      {
        tts_engine: "system",
        tts_speed: 1.1,
        tts_voice: "Samantha",
        tts_volume: 90,
      },
    );
    setMessages(queryClient, []);

    const onReply = vi.fn();
    const stop = watchDictationRoomReplies({
      client: {} as TeamHubClient,
      queryClient,
      tenantId,
      roomId,
      startedAt: "2026-12-02T10:00:00Z",
      isActive: () => true,
      onReply,
    });

    setMessages(queryClient, [
      makeMessage(
        "msg-reply-1",
        "agent",
        "System voice reply",
        "2026-12-02T10:00:10Z",
      ),
    ]);
    await vi.waitFor(() => expect(onReply).toHaveBeenCalledOnce());
    expect(onReply).toHaveBeenCalledWith({
      engine: "system",
      messageId: "msg-reply-1",
      text: "System voice reply",
      modelId: undefined,
      voice: "Samantha",
      speed: 1.1,
      volume: 0.9,
    });

    // Cloud engine is not handled locally by the dictation watcher.
    queryClient.setQueryData<Partial<TeamHubVoiceSettings>>(
      voiceSettingsQueryKey(tenantId),
      {
        tts_engine: "cloud",
        tts_speed: 1,
        tts_volume: 100,
      },
    );
    setMessages(queryClient, [
      makeMessage(
        "msg-reply-1",
        "agent",
        "System voice reply",
        "2026-12-02T10:00:10Z",
      ),
      makeMessage(
        "msg-reply-2",
        "agent",
        "Cloud voice reply",
        "2026-12-02T10:00:20Z",
      ),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(onReply).toHaveBeenCalledOnce();
    stop();
  });

  it("speaks new Agent replies appended to pages[0] when older pages are also loaded", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<Partial<TeamHubVoiceSettings>>(
      voiceSettingsQueryKey(tenantId),
      {
        tts_engine: "local",
        tts_model_id: "kokoro-v1.1-zh",
        tts_speed: 1,
        tts_voice: "af_sol",
        tts_volume: 100,
      },
    );

    const olderPage = [
      makeMessage("msg-1", "human", "Old question", "2026-12-01T08:00:00Z"),
      makeMessage("msg-2", "agent", "Old reply", "2026-12-01T08:01:00Z"),
    ];
    const newestPage = [
      makeMessage("msg-3", "human", "Recent question", "2026-12-02T09:58:00Z"),
      makeMessage("msg-4", "agent", "Recent reply", "2026-12-02T09:59:00Z"),
    ];
    queryClient.setQueryData(roomMessagesQueryKey(tenantId, roomId), {
      pageParams: [undefined, "cursor-older"],
      pages: [
        { items: newestPage } as TeamHubMessagePage,
        { items: olderPage } as TeamHubMessagePage,
      ],
    });

    const onReply = vi.fn();
    const stop = watchDictationRoomReplies({
      client: {} as TeamHubClient,
      queryClient,
      tenantId,
      roomId,
      startedAt: "2026-12-02T10:00:00Z",
      isActive: () => true,
      onReply,
    });

    // Appending a new Agent reply to pages[0] must still trigger speech even
    // though pages[1] holds older messages after pages[0] in the pages array.
    queryClient.setQueryData(roomMessagesQueryKey(tenantId, roomId), {
      pageParams: [undefined, "cursor-older"],
      pages: [
        {
          items: [
            ...newestPage,
            makeMessage(
              "msg-5",
              "agent",
              "Fresh reply on page zero.",
              "2026-12-02T10:00:05Z",
            ),
          ],
        } as TeamHubMessagePage,
        { items: olderPage } as TeamHubMessagePage,
      ],
    });

    await vi.waitFor(() => expect(onReply).toHaveBeenCalledOnce());
    expect(onReply).toHaveBeenCalledWith({
      engine: "local",
      messageId: "msg-5",
      text: "Fresh reply on page zero.",
      modelId: "kokoro-v1.1-zh",
      voice: "af_sol",
      speed: 1,
      volume: 1,
    });

    stop();
  });
});
