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

  it("suppresses auto-read and disables manual Read Aloud during active voice/recording, skips settled live replies after teardown, and resumes once inactive", async () => {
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

    // Manual Read Aloud is disabled while Live Voice or Recording holds the mic
    // so TTS never blasts into the live microphone.
    act(() => {
      rerender({
        messages: [msg1, msg2],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: true,
      });
    });
    expect(result.current.manualDisabled).toBe(true);
    act(() => {
      result.current.toggleMessage(msg2);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual([]);

    // Once active voice/recording ends, manual Read Aloud clicks work normally.
    act(() => {
      rerender({
        messages: [msg1, msg2],
        skippedAutoReadMessageIds: new Set<string>(),
        suppressAutoRead: false,
      });
    });
    expect(result.current.manualDisabled).toBe(false);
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

  it("queues up to 3 concurrent Auto-Read replies FIFO, lets manual click preempt and clear queue, and supports pause/resume/auto-read quick mute", async () => {
    const utterances: Array<{ onend: (() => void) | null; text: string }> = [];
    const pause = vi.fn();
    const resume = vi.fn();
    const cancel = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel,
        getVoices: () => [],
        pause,
        resume,
        speak: vi.fn((u: { onend: (() => void) | null; text: string }) => {
          utterances.push(u);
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
    let settings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "auto",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: false,
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    };
    const putBodies: unknown[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => settings)
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        putBodies.push(body);
        settings = {
          ...settings,
          ...(body as Partial<TeamHubVoiceSettings>),
        };
        return settings;
      });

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

    const initial = [
      makeMessage("msg-0", "agent", "History", "2026-12-01T12:00:00Z"),
    ];
    const { rerender, result } = renderHook(
      ({ messages }) =>
        useRoomReadAloud({ messages, roomId: "room-1", tenantId }),
      { initialProps: { messages: initial }, wrapper },
    );

    await waitFor(() => expect(result.current.autoRead).toBe(true));
    expect(result.current.showButton).toBe(false);

    // 5 new Agent replies arrive concurrently: msg-1 plays immediately,
    // msg-2..msg-5 enqueue with max 3 -> oldest queued (msg-2) is dropped,
    // leaving [msg-3, msg-4, msg-5]. Code-only reply is skipped entirely.
    const msg1 = makeMessage(
      "msg-1",
      "agent",
      "First reply",
      "2026-12-01T12:00:01Z",
    );
    const msgCode = makeMessage(
      "msg-code",
      "agent",
      "```ts\nconst x = 1;\n```",
      "2026-12-01T12:00:02Z",
    );
    const msg2 = makeMessage(
      "msg-2",
      "agent",
      "Second dropped",
      "2026-12-01T12:00:03Z",
    );
    const msg3 = makeMessage(
      "msg-3",
      "agent",
      "Third queued",
      "2026-12-01T12:00:04Z",
    );
    const msg4 = makeMessage(
      "msg-4",
      "agent",
      "Fourth queued",
      "2026-12-01T12:00:05Z",
    );
    const msg5 = makeMessage(
      "msg-5",
      "agent",
      "Fifth queued",
      "2026-12-01T12:00:06Z",
    );

    act(() => {
      rerender({
        messages: [...initial, msg1, msgCode, msg2, msg3, msg4, msg5],
      });
    });

    await waitFor(() => expect(utterances).toHaveLength(1));
    expect(utterances[0]!.text).toBe("First reply");
    expect(result.current.active).toMatchObject({
      messageId: "msg-1",
      phase: "playing",
      previewText: "First reply",
      queuedCount: 3,
      speakerName: "Codex",
    });

    // Pause and resume update phase cleanly.
    act(() => {
      result.current.togglePause();
    });
    expect(result.current.active?.phase).toBe("paused");
    expect(pause).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.togglePause();
    });
    expect(result.current.active?.phase).toBe("playing");
    expect(resume).toHaveBeenCalledTimes(1);

    // Finish msg-1 -> advances FIFO to msg-3 (msg-2 was evicted by cap of 3).
    act(() => {
      utterances[0]!.onend?.();
    });
    await waitFor(() => expect(utterances).toHaveLength(2));
    expect(utterances[1]!.text).toBe("Third queued");
    expect(result.current.active?.queuedCount).toBe(2);

    // Manual click preempts immediately and clears the remaining auto-read queue.
    act(() => {
      result.current.toggleMessage(msg1);
    });
    await waitFor(() => expect(utterances).toHaveLength(3));
    expect(utterances[2]!.text).toBe("First reply");
    expect(result.current.active?.queuedCount).toBe(0);

    // Finish manual playback -> queue stays empty, playback returns to idle.
    act(() => {
      utterances[2]!.onend?.();
    });
    await waitFor(() => expect(result.current.active).toBeNull());

    // Quick-mute auto-read disables tts_auto_read_reply and silences active auto-read.
    const msg6 = makeMessage(
      "msg-6",
      "agent",
      "Surprise reply",
      "2026-12-01T12:00:07Z",
    );
    act(() => {
      rerender({
        messages: [...initial, msg1, msgCode, msg2, msg3, msg4, msg5, msg6],
      });
    });
    await waitFor(() => expect(utterances).toHaveLength(4));
    expect(result.current.active?.messageId).toBe("msg-6");

    await act(async () => {
      await result.current.setAutoReadEnabled(false);
    });
    expect(putBodies).toEqual([{ tts_auto_read_reply: false }]);
    expect(result.current.autoRead).toBe(false);
    expect(result.current.active).toBeNull();
  });

  it("surfaces a fallback notice on local failure and a dismissible error notice when all playback fails", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      { ...template, computer_id: "comp-1", status: "online" },
    ];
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
        tts_volume: 100,
        use_gpu: true,
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize",
        () =>
          Response.json(
            {
              error: {
                code: "LOCAL_TTS_UNAVAILABLE",
                message: "Model unavailable",
                request_id: "req-fail",
              },
            },
            { status: 503 },
          ),
      );

    // First: local fails, system succeeds -> transparent fallback notice shown during playback.
    let activeUtterance!: { onend: (() => void) | null };
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel: vi.fn(),
        getVoices: () => [],
        speak: vi.fn((u: { onend: (() => void) | null }) => {
          activeUtterance = u;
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

    const msg = makeMessage("msg-fb", "agent", "Test fallback");
    const { result } = renderHook(
      () => useRoomReadAloud({ messages: [msg], roomId: "room-1", tenantId }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.showButton).toBe(true));

    act(() => {
      result.current.toggleMessage(msg);
    });
    await waitFor(() =>
      expect(result.current.active?.notice).toBe(
        "Using system voice (local model unavailable)",
      ),
    );
    act(() => {
      activeUtterance.onend?.();
    });
    await waitFor(() => expect(result.current.active).toBeNull());

    // Second: system speech also unavailable -> dismissible errorNotice surfaces.
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: undefined,
    });
    act(() => {
      result.current.toggleMessage(msg);
    });
    await waitFor(() =>
      expect(result.current.errorNotice).toBe("Couldn't read aloud"),
    );
    act(() => {
      result.current.dismissErrorNotice();
    });
    expect(result.current.errorNotice).toBeNull();
  });

  it("drains queued auto-read messages with fresh settings and stops draining when auto-read turns off", async () => {
    const utterances: Array<{
      onend: (() => void) | null;
      rate: number;
      text: string;
    }> = [];
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel: vi.fn(),
        getVoices: () => [],
        speak: vi.fn(
          (utterance: {
            onend: (() => void) | null;
            rate: number;
            text: string;
          }) => {
            utterances.push(utterance);
          },
        ),
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class TrackedUtterance {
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
    let settings: TeamHubVoiceSettings = {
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

    const base = makeMessage("msg-0", "agent", "Base", "2026-12-01T12:00:00Z");
    const { rerender, result } = renderHook(
      ({ messages }: { messages: readonly TeamHubMessage[] }) =>
        useRoomReadAloud({ messages, roomId: "room-1", tenantId }),
      { initialProps: { messages: [base] }, wrapper },
    );
    await waitFor(() => expect(result.current.autoRead).toBe(true));

    // Message 1 starts at speed 1.0, message 2 queues behind it.
    const msg1 = makeMessage("msg-1", "agent", "First", "2026-12-01T12:00:01Z");
    const msg2 = makeMessage(
      "msg-2",
      "agent",
      "Second",
      "2026-12-01T12:00:02Z",
    );
    act(() => {
      rerender({ messages: [base, msg1, msg2] });
    });
    await waitFor(() => expect(utterances).toHaveLength(1));
    expect(utterances[0]?.rate).toBe(1);
    expect(result.current.active?.queuedCount).toBe(1);

    // Settings refresh updates tts_speed to 1.5 before msg1 finishes ->
    // queued msg2 must use the fresh closure (rate 1.5), not stale rate 1.0.
    settings = { ...settings, tts_speed: 1.5 };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => expect(result.current.autoRead).toBe(true));

    act(() => {
      utterances[0]?.onend?.();
    });
    await waitFor(() => expect(utterances).toHaveLength(2));
    expect(utterances[1]?.text).toBe("Second");
    expect(utterances[1]?.rate).toBe(1.5);

    // Queue msg3 behind msg2, then turn tts_auto_read_reply off via settings
    // refresh (e.g. another tab) -> queue clears and msg3 does NOT auto-play.
    const msg3 = makeMessage("msg-3", "agent", "Third", "2026-12-01T12:00:03Z");
    act(() => {
      rerender({ messages: [base, msg1, msg2, msg3] });
    });
    await waitFor(() => expect(result.current.active?.queuedCount).toBe(1));

    settings = { ...settings, tts_auto_read_reply: false };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => expect(result.current.autoRead).toBe(false));
    expect(result.current.active?.queuedCount).toBe(0);

    act(() => {
      utterances[1]?.onend?.();
    });
    await waitFor(() => expect(result.current.active).toBeNull());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(utterances).toHaveLength(2);
  });
});
