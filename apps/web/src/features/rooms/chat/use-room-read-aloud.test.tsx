import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useRoomReadAloud } from "./use-room-read-aloud";

const tenantId = "tenant-northstar";

function makeMessage(
  id: string,
  kind: "agent" | "human",
  raw: string,
  createdAt = "2026-12-01T12:00:00Z",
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
    message_kind: "conversation",
    raw_message: raw,
    room_id: "room-1",
    segments: [{ content: raw, type: "text" }],
    tenant_id: tenantId,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useRoomReadAloud", () => {
  it("gates showButton by tts_show_read_button and auto-reads only newly arriving Agent replies", async () => {
    const spoken: string[] = [];
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel: vi.fn(),
        getVoices: () => [],
        speak: vi.fn((utterance: { onend?: () => void; text: string }) => {
          spoken.push(utterance.text);
          queueMicrotask(() => utterance.onend?.());
        }),
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: unknown = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const runtime = createTestTeamHubRuntime();
    const settings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "auto",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: true,
      tts_speed: 1.1,
      tts_volume: 90,
      use_gpu: true,
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-settings",
      () => settings,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const initialMessages = [makeMessage("msg-1", "agent", "Historical reply")];
    const { rerender, result } = renderHook(
      ({ messages }) =>
        useRoomReadAloud({ messages, roomId: "room-1", tenantId }),
      { initialProps: { messages: initialMessages }, wrapper },
    );

    await waitFor(() => expect(result.current.showButton).toBe(true));
    // Initial history is never auto-read.
    expect(spoken).toEqual([]);

    // A new human message is ignored; a new Agent reply is auto-read.
    act(() => {
      rerender({
        messages: [
          ...initialMessages,
          makeMessage("msg-2", "human", "Hello agent"),
          makeMessage("msg-3", "agent", "Fresh **assistant** answer!"),
        ],
      });
    });

    await waitFor(() => expect(spoken).toEqual(["Fresh assistant answer!"]));

    // Prepending older paginated history messages before the seen tail must NOT
    // trigger auto-read.
    act(() => {
      rerender({
        messages: [
          makeMessage(
            "msg-0-older",
            "agent",
            "Old historical agent message from yesterday",
            "2026-11-30T09:00:00Z",
          ),
          ...initialMessages,
          makeMessage("msg-2", "human", "Hello agent"),
          makeMessage("msg-3", "agent", "Fresh **assistant** answer!"),
        ],
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual(["Fresh assistant answer!"]);
  });

  it("cancels pending playback when stopped, room changes, or unmounted during lazy player load and drops non-local voice IDs", async () => {
    const speak = vi.fn((utterance: { onend?: () => void }) => {
      queueMicrotask(() => utterance.onend?.());
    });
    const cancel = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel,
        getVoices: () => [],
        speak,
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: unknown = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const runtime = createTestTeamHubRuntime();
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      { ...template, computer_id: "comp-1", status: "online" },
    ];
    const synthesizeCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "comp-1",
        silence_timeout_seconds: 0,
        speech_provider: "local",
        tts_auto_read_reply: false,
        tts_coexist_policy: "yield_to_llm",
        tts_engine: "local",
        tts_model_id: "kokoro-v1.1-zh",
        tts_show_read_button: true,
        tts_speed: 1,
        // Stale OS system voice containing spaces must not be forwarded to local TTS
        tts_voice: "Google US English",
        tts_volume: 100,
        use_gpu: true,
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize",
        ({ body }) => {
          synthesizeCalls.push(body);
          return {
            audio_wav_base64: btoa("RIFF\x24\x00\x00\x00WAVEfmt "),
            content_type: "audio/wav",
            duration_seconds: 0.5,
            effective_device: "cpu",
            model: "kokoro-v1.1-zh",
            requested_device: "cpu",
            sample_rate: 24_000,
            voice: "zf_001",
          };
        },
      );

    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-room");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal(
      "Audio",
      class InstantAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(() => {
          queueMicrotask(() => this.onended?.());
          return Promise.resolve();
        });
        volume = 1;
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const msg = makeMessage("msg-1", "agent", "Read this aloud.");
    const { rerender, result, unmount } = renderHook(
      ({ messages, roomId }) =>
        useRoomReadAloud({ messages, roomId, tenantId }),
      { initialProps: { messages: [msg], roomId: "room-1" }, wrapper },
    );
    await waitFor(() => expect(result.current.showButton).toBe(true));

    // Toggle play then immediately toggle stop in the same tick while lazy
    // import is in flight: playback must NOT start.
    act(() => {
      result.current.toggleMessage(msg);
      result.current.toggleMessage(msg);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(synthesizeCalls).toHaveLength(0);
    expect(result.current.playingMessageId).toBeNull();

    // Switching rooms immediately after clicking play must also suppress start.
    act(() => {
      result.current.toggleMessage(msg);
      rerender({ messages: [], roomId: "room-2" });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(synthesizeCalls).toHaveLength(0);

    // Playing normally forwards to local TTS WITHOUT the invalid system voice,
    // and includes the persisted use_gpu preference.
    act(() => {
      result.current.toggleMessage(msg);
    });
    await waitFor(() => expect(synthesizeCalls).toHaveLength(1));
    expect(synthesizeCalls[0]).not.toHaveProperty("voice");
    expect(synthesizeCalls[0]).toMatchObject({ use_gpu: true });

    // Unmounting mid-start must not throw or trigger playback.
    act(() => {
      result.current.toggleMessage(msg);
    });
    unmount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(synthesizeCalls).toHaveLength(1);
  });

  it("suppresses auto-read during active Live Voice calls, skips settled live replies after teardown, keeps manual clicks working, and resumes for later replies", async () => {
    const spoken: string[] = [];
    const cancel = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel,
        getVoices: () => [],
        speak: vi.fn((utterance: { onend?: () => void; text: string }) => {
          spoken.push(utterance.text);
          queueMicrotask(() => utterance.onend?.());
        }),
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: unknown = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const runtime = createTestTeamHubRuntime();
    const settings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "auto",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-settings",
      () => settings,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const msg1 = makeMessage(
      "msg-1",
      "agent",
      "Earlier reply",
      "2026-12-01T12:00:00Z",
    );
    const { rerender, result } = renderHook(
      ({
        messages,
        skippedAutoReadMessageIds,
        suppressAutoRead,
      }: {
        messages: readonly TeamHubMessage[];
        skippedAutoReadMessageIds?: ReadonlySet<string>;
        suppressAutoRead?: boolean;
      }) =>
        useRoomReadAloud({
          messages,
          roomId: "room-1",
          skippedAutoReadMessageIds,
          suppressAutoRead,
          tenantId,
        }),
      {
        initialProps: {
          messages: [msg1],
          skippedAutoReadMessageIds: new Set<string>(),
          suppressAutoRead: false,
        },
        wrapper,
      },
    );

    await waitFor(() => expect(result.current.showButton).toBe(true));

    // Active Live Voice call suppresses auto-read when the live reply persists.
    const msg2 = makeMessage(
      "msg-2",
      "agent",
      "Live spoken reply",
      "2026-12-01T12:00:05Z",
    );
    act(() => {
      rerender({
        messages: [msg1, msg2],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: true,
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual([]);

    // Ending the Live Voice call must NOT replay messages seen during the call.
    act(() => {
      rerender({
        messages: [msg1, msg2],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: false,
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual([]);

    // Manual "Read aloud" clicks still work normally during an active call.
    act(() => {
      rerender({
        messages: [msg1, msg2],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: true,
      });
    });
    act(() => {
      result.current.toggleMessage(msg2);
    });
    await waitFor(() => expect(spoken).toEqual(["Live spoken reply"]));

    // End the call again; a message arriving in settledLiveReplyMessageIds right
    // after call teardown is skipped and never replayed once the set clears.
    const msg3 = makeMessage(
      "msg-3",
      "agent",
      "Settled live transcript reply",
      "2026-12-01T12:00:10Z",
    );
    act(() => {
      rerender({
        messages: [msg1, msg2, msg3],
        skippedAutoReadMessageIds: new Set(["msg-3"]),
        suppressAutoRead: false,
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual(["Live spoken reply"]);

    act(() => {
      rerender({
        messages: [msg1, msg2, msg3],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: false,
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual(["Live spoken reply"]);

    // Normal agent replies arriving after Live Voice teardown still auto-read.
    const msg4 = makeMessage(
      "msg-4",
      "agent",
      "Post-call text reply",
      "2026-12-01T12:00:15Z",
    );
    act(() => {
      rerender({
        messages: [msg1, msg2, msg3, msg4],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: false,
      });
    });
    await waitFor(() =>
      expect(spoken).toEqual(["Live spoken reply", "Post-call text reply"]),
    );

    // Entering Live Voice while playback is active cancels in-flight speech.
    const cancelCountBefore = cancel.mock.calls.length;
    act(() => {
      rerender({
        messages: [msg1, msg2, msg3, msg4],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: true,
      });
    });
    expect(cancel.mock.calls.length).toBeGreaterThan(cancelCountBefore);
  });
});
