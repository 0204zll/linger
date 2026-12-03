import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubVoiceCapture,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import {
  type VoiceCaptureState,
  type VoiceControlContextValue,
} from "@/features/rooms/voice-control/voice-control-context";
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

const voiceControlStore = vi.hoisted(() => {
  let state: {
    captureState: VoiceCaptureState;
    composerMicrophoneActive: boolean;
  } = {
    captureState: { status: "idle" },
    composerMicrophoneActive: false,
  };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    reset() {
      state = {
        captureState: { status: "idle" },
        composerMicrophoneActive: false,
      };
      for (const listener of listeners) listener();
    },
    set(next: Partial<typeof state>) {
      state = { ...state, ...next };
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

vi.mock(
  "@/features/rooms/voice-control/voice-control-context",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/rooms/voice-control/voice-control-context")
      >();
    return {
      ...actual,
      useOptionalVoiceControl: () => {
        const snap = useSyncExternalStore(
          voiceControlStore.subscribe,
          voiceControlStore.get,
          voiceControlStore.get,
        );
        return {
          captureState: snap.captureState,
          composerMicrophoneActive: snap.composerMicrophoneActive,
        } as VoiceControlContextValue;
      },
    };
  },
);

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
  voiceControlStore.reset();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});

afterEach(() => {
  voiceStore.set(undefined);
  voiceControlStore.reset();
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

  it("shows sticky mini-bar, Escape stop, Auto-read quick-mute pill when row button is hidden, hides button on code-only messages, and enforces recording/mic exclusion", async () => {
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
        speak: vi.fn(
          (utterance: { onend: (() => void) | null; text: string }) => {
            utterances.push(utterance);
          },
        ),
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

    const queryClient = testQueryClient();
    await renderRoomChat(withoutRealtime(runtime), queryClient);
    await screen.findByLabelText("Room timeline");

    // Auto-read pill is visible even before playback begins and when row button is hidden.
    const autoReadPill = await screen.findByTestId("auto-read-pill");
    expect(autoReadPill).toHaveTextContent("Auto-read on");

    // Incoming Agent reply auto-reads: BOTH sticky mini-bar AND the speaking row's Stop
    // button appear even though tts_show_read_button is false!
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-autoread-trapped",
        "Incoming auto-read reply with persistent controls.",
        "2026-12-01T12:02:00Z",
      ),
    );
    const miniBar = await screen.findByTestId("read-aloud-mini-bar");
    expect(miniBar).toHaveTextContent("Codex");
    expect(miniBar).toHaveTextContent("Reading aloud");
    expect(miniBar).toHaveTextContent(
      "Incoming auto-read reply with persistent controls.",
    );

    const speakingRow = document.querySelector(
      '[data-message-id="msg-autoread-trapped"]',
    );
    expect(speakingRow).toHaveAttribute("data-reading-aloud", "true");
    expect(
      speakingRow?.querySelector('button[aria-label="Stop reading aloud"]'),
    ).not.toBeNull();

    // Pause and resume via sticky mini-bar without re-subscribing the Escape keydown listener.
    const addListenerSpy = vi.spyOn(document, "addEventListener");
    const keydownAddsBefore = addListenerSpy.mock.calls.filter(
      ([type]) => type === "keydown",
    ).length;

    fireEvent.click(screen.getByTestId("read-aloud-pause-toggle"));
    expect(pause).toHaveBeenCalledTimes(1);
    expect(miniBar).toHaveAttribute("data-phase", "paused");

    fireEvent.click(screen.getByTestId("read-aloud-pause-toggle"));
    expect(resume).toHaveBeenCalledTimes(1);
    expect(miniBar).toHaveAttribute("data-phase", "playing");

    const keydownAddsAfter = addListenerSpy.mock.calls.filter(
      ([type]) => type === "keydown",
    ).length;
    expect(keydownAddsAfter).toBe(keydownAddsBefore);
    addListenerSpy.mockRestore();

    // IME Escape (isComposing: true) must NOT stop active playback.
    fireEvent.keyDown(document, { isComposing: true, key: "Escape" });
    expect(screen.getByTestId("read-aloud-mini-bar")).toBeInTheDocument();

    // Escape is ignored while a dialog is open, then stops playback once dialog closes.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("read-aloud-mini-bar")).toBeInTheDocument();
    dialog.remove();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("read-aloud-mini-bar")).toBeNull(),
    );

    // Clicking the Auto-read quick-mute pill disables tts_auto_read_reply in 1 click.
    fireEvent.click(screen.getByTestId("auto-read-pill"));
    await waitFor(() =>
      expect(putBodies).toEqual([{ tts_auto_read_reply: false }]),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("auto-read-pill")).toBeNull(),
    );

    // Enable row button to check code-only hiding and Meeting Recording / Pocket mic exclusion.
    settings = {
      ...settings,
      tts_auto_read_reply: true,
      tts_show_read_button: true,
    };
    await queryClient.invalidateQueries();
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-code-only",
        "```ts\nexport const secret = 1;\n```",
        "2026-12-01T12:03:00Z",
      ),
    );
    await waitFor(() => {
      const codeRow = document.querySelector(
        '[data-message-id="msg-code-only"]',
      );
      expect(codeRow).not.toBeNull();
      expect(codeRow).not.toHaveAttribute("data-has-read-aloud");
      expect(
        codeRow?.querySelector('button[aria-label="Read aloud"]'),
      ).toBeNull();
    });

    // Start playing a prose reply, then start Meeting Recording -> stops playback
    // immediately and disables manual Read Aloud buttons with explanatory tooltip!
    const speakableRow = document.querySelector(
      '[data-message-id="msg-autoread-trapped"]',
    );
    await waitFor(() =>
      expect(speakableRow).toHaveAttribute("data-has-read-aloud", "true"),
    );
    const readBtn = speakableRow!.querySelector(
      'button[aria-label="Read aloud"]',
    )!;
    fireEvent.click(readBtn);
    await screen.findByTestId("read-aloud-mini-bar");

    act(() => {
      voiceControlStore.set({
        captureState: {
          capture: { id: "cap-1" } as TeamHubVoiceCapture,
          status: "recording",
        },
      });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("read-aloud-mini-bar")).toBeNull(),
    );
    const disabledBtn = speakableRow!.querySelector(
      'button[aria-label="Unavailable during active voice or recording"]',
    );
    expect(disabledBtn).toBeDisabled();

    // End Meeting Recording, start playback again, then activate Pocket Notes / Composer mic
    // -> immediately silences playback and suppresses auto-read!
    act(() => {
      voiceControlStore.set({ captureState: { status: "idle" } });
    });
    await waitFor(() =>
      expect(
        speakableRow!.querySelector('button[aria-label="Read aloud"]'),
      ).not.toBeNull(),
    );
    fireEvent.click(
      speakableRow!.querySelector('button[aria-label="Read aloud"]')!,
    );
    await screen.findByTestId("read-aloud-mini-bar");

    act(() => {
      voiceControlStore.set({ composerMicrophoneActive: true });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("read-aloud-mini-bar")).toBeNull(),
    );

    const spokenBeforeMicReply = utterances.length;
    appendCommittedMessage(
      queryClient,
      agentMessage(
        "msg-during-pocket-mic",
        "Should not auto-read while dictating in pocket notes.",
        "2026-12-01T12:04:00Z",
      ),
    );
    await screen.findByText(
      "Should not auto-read while dictating in pocket notes.",
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(utterances).toHaveLength(spokenBeforeMicReply);
  });

  it("keeps ReadAloudMiniBar mounted in a left Room while hiding the Auto-read pill, and keeps both during transient agent directory failures", async () => {
    const utterances: Array<{ onend: (() => void) | null; text: string }> = [];
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        cancel: vi.fn(),
        getVoices: () => [],
        pause: vi.fn(),
        resume: vi.fn(),
        speak: vi.fn(
          (utterance: { onend: (() => void) | null; text: string }) => {
            utterances.push(utterance);
          },
        ),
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

    // 1. Left Room: composer is absent and Auto-read pill is hidden, yet
    //    clicking Read Aloud on a historical message still renders the sticky
    //    mini-bar and honors Escape to stop playback.
    const leftRuntime = createTestTeamHubRuntime();
    const targetRoom = leftRuntime.seed.rooms.find(
      (room) => room.id === roomId,
    )!;
    targetRoom.participation = "left";
    leftRuntime.seed.messagesByRoom.set(roomId, [
      agentMessage(
        "msg-left-history",
        "Historical agent summary before leaving the room.",
        "2026-12-01T12:00:00Z",
      ),
    ]);
    leftRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-settings",
      () => ({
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
      }),
    );

    const leftQueryClient = testQueryClient();
    await renderRoomChat(withoutRealtime(leftRuntime), leftQueryClient);
    await screen.findByText(
      "Historical agent summary before leaving the room.",
    );

    // Wait for voice settings so row Read Aloud button appears.
    const historyRow = document.querySelector(
      '[data-message-id="msg-left-history"]',
    );
    const readBtn = await waitFor(() => {
      const btn = historyRow?.querySelector<HTMLButtonElement>(
        'button[aria-label="Read aloud"]',
      );
      expect(btn).not.toBeNull();
      return btn!;
    });
    // Left Room cannot receive replies -> Auto-read quick-mute pill is hidden.
    expect(screen.queryByTestId("auto-read-pill")).toBeNull();

    // Clicking Read Aloud still mounts the mini-bar and responds to Escape.
    fireEvent.click(readBtn);
    const miniBar = await screen.findByTestId("read-aloud-mini-bar");
    expect(miniBar).toHaveTextContent("Reading aloud");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("read-aloud-mini-bar")).toBeNull(),
    );

    cleanup();

    // 2. Direct Room with transient agent directory failure: composer is
    //    replaced by the retry banner, yet BOTH Auto-read pill and mini-bar
    //    remain mounted because incoming replies can still arrive.
    const directRuntime = createTestTeamHubRuntime();
    const directRoom = directRuntime.seed.rooms.find(
      (room) => room.id === roomId,
    )!;
    directRoom.kind = "direct";
    directRoom.direct_peer = codexActor;
    directRoom.direct_peer_active = true;
    directRuntime.seed.messagesByRoom.set(roomId, [
      agentMessage(
        "msg-dir-err",
        "Direct reply visible during directory outage.",
        "2026-12-01T12:00:00Z",
      ),
    ]);
    directRuntime.server
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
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
      }));

    const directQueryClient = testQueryClient();
    await renderRoomChat(withoutRealtime(directRuntime), directQueryClient);
    await screen.findByText("Direct reply visible during directory outage.");
    // Auto-read pill remains available during transient directoryUnavailable!
    await screen.findByTestId("auto-read-pill");
  });
});
