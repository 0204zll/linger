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
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: kind === "agent" ? "Codex" : "Alice",
      id: kind === "agent" ? "agent-1" : "human-1",
      kind,
      tenant_id: tenantId,
    },
    created_at: "2026-12-01T12:00:00Z",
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
  });
});
