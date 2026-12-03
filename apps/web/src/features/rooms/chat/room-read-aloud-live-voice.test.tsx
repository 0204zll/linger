import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";

import type { VoiceModeSession } from "./voice-mode/voice-mode-session";
import {
  appendCommittedMessage,
  createTestStorage,
  createTestTeamHubRuntime,
  renderRoomChat,
  testQueryClient,
  withoutRealtime,
} from "./room-chat.fixtures";

const voiceStore = vi.hoisted(() => {
  let session: VoiceModeSession | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => session,
    set(next: VoiceModeSession | undefined) {
      session = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock("./voice-mode/voice-mode-session", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./voice-mode/voice-mode-session")>();
  return {
    ...actual,
    useOptionalVoiceModeSession: () => {
      const session = useSyncExternalStore(
        voiceStore.subscribe,
        voiceStore.get,
        voiceStore.get,
      );
      return {
        bind: () => () => undefined,
        exit: vi.fn(),
        level: { get: () => 0, subscribe: () => () => undefined },
        prepare: vi.fn(),
        retry: vi.fn(),
        session,
        setMuted: vi.fn(async () => undefined),
        setSoundOff: vi.fn(),
        start: vi.fn(async () => undefined),
        startMeeting: vi.fn(async () => undefined),
      };
    },
  };
});

const tenantId = "tenant-northstar";
const roomId = "room-all";
const codexActor: TeamHubActorRef = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent",
  tenant_id: tenantId,
};

function agentMessage(
  id: string,
  text: string,
  createdAt: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: codexActor,
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: text,
    room_id: roomId,
    segments: [{ content: text, type: "text" }],
    tenant_id: tenantId,
  };
}

function makeLiveSession(
  overrides: Partial<VoiceModeSession> = {},
): VoiceModeSession {
  return {
    closing: false,
    entered: true,
    live: {
      soundOff: false,
      transcript: [
        {
          id: "turn-1:reply",
          pending: false,
          speaker: "live",
          text: "I updated the report.",
        },
      ],
      waking: false,
    },
    muted: false,
    prefix: { body: "", documentReferences: [], mentions: [] },
    sourceId: "voice-source-1",
    startedAt: "2026-12-01T12:00:00Z",
    state: {
      flushing: false,
      microphoneActive: true,
      sending: false,
      status: "listening",
      text: "",
    },
    target: {
      accountId: "account-jenny",
      recipient: codexActor,
      roomId,
      roomName: "All",
      tenantId,
    },
    ...overrides,
  };
}

beforeEach(() => {
  voiceStore.set(undefined);
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});

afterEach(() => {
  voiceStore.set(undefined);
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RoomChat read-aloud with Live Voice and cross-room Voice Mode", () => {
  it("skips late post-teardown Live Voice replies via real conversation-state handoff and suppresses cross-room dictation", async () => {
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
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-settings",
      () => settings,
    );

    const queryClient = testQueryClient();
    await renderRoomChat(withoutRealtime(runtime), queryClient);
    await screen.findByLabelText("Room timeline");

    // 1. Live Voice session runs with an unsettled spoken reply, then tears down completely.
    act(() => {
      voiceStore.set(makeLiveSession());
    });
    act(() => {
      voiceStore.set(
        makeLiveSession({
          closing: true,
          entered: false,
        }),
      );
    });
    act(() => {
      voiceStore.set(undefined);
    });

    // The persisted live reply lands moments after teardown: it must NOT auto-read.
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-late-live-reply",
        "I updated the report.",
        "2026-12-01T12:00:05Z",
      ),
    );
    await screen.findByText("I updated the report.");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual([]);

    // A normal agent reply arriving after the live reply settled still auto-reads.
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-normal-post-call",
        "Anything else I can help with?",
        "2026-12-01T12:00:15Z",
      ),
    );
    await waitFor(() =>
      expect(spoken).toEqual(["Anything else I can help with?"]),
    );

    // 2. Active dictation in ANOTHER Room still holds the open mic, so auto-read
    //    in this Room is suppressed and not replayed when dictation ends.
    act(() => {
      voiceStore.set(
        makeLiveSession({
          live: undefined,
          target: {
            accountId: "account-jenny",
            roomId: "room-other",
            roomName: "Other",
            tenantId,
          },
        }),
      );
    });
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-during-cross-room-dictation",
        "Background update while dictating elsewhere.",
        "2026-12-01T12:00:25Z",
      ),
    );
    await screen.findByText("Background update while dictating elsewhere.");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual(["Anything else I can help with?"]);

    act(() => {
      voiceStore.set(undefined);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual(["Anything else I can help with?"]);

    // Once cross-room dictation ends, subsequent replies resume auto-read.
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-after-dictation",
        "Ready whenever you are.",
        "2026-12-01T12:00:35Z",
      ),
    );
    await waitFor(() =>
      expect(spoken).toEqual([
        "Anything else I can help with?",
        "Ready whenever you are.",
      ]),
    );

    // 3. Repeated identical short replies across two Live Voice turns: turn 0
    //    settles during the call after turn 1 enters pending; turn 1's late
    //    post-teardown persisted message must still be excluded from auto-read
    //    instead of matching turn 0's already-settled message.
    act(() => {
      voiceStore.set(
        makeLiveSession({
          live: {
            soundOff: false,
            transcript: [
              {
                id: "turn-repeat-0:reply",
                pending: false,
                speaker: "live",
                text: "Got it.",
              },
              {
                id: "turn-repeat-1:reply",
                pending: true,
                speaker: "live",
                text: "Got it.",
              },
            ],
            waking: false,
          },
          startedAt: "2026-12-01T12:01:00Z",
        }),
      );
    });
    // Turn 0 settles during the active call while turn 1 is still pending
    // (1 persisted message + 1 live pending bubble).
    appendCommittedMessage(
      queryClient,
      agentMessage("msg-repeat-0", "Got it.", "2026-12-01T12:01:02Z"),
    );
    await waitFor(() => expect(screen.getAllByText("Got it.")).toHaveLength(2));
    // Call closes before turn 1 persists; the live bubble unmounts leaving only
    // turn 0's persisted message.
    act(() => {
      voiceStore.set(undefined);
    });
    await waitFor(() => expect(screen.getAllByText("Got it.")).toHaveLength(1));
    // Turn 1's persisted message arrives after teardown: must NOT auto-read.
    appendCommittedMessage(
      queryClient,
      agentMessage("msg-repeat-1", "Got it.", "2026-12-01T12:01:05Z"),
    );
    await waitFor(() => expect(screen.getAllByText("Got it.")).toHaveLength(2));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(spoken).toEqual([
      "Anything else I can help with?",
      "Ready whenever you are.",
    ]);
  });
});
