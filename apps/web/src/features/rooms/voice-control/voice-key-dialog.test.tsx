import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-queries";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { RecordingEntry } from "./recording-entry";
import {
  resetRecordingWindowForTest,
  useRecordingWindow,
  type RecordingWindowState,
} from "./recording-window-store";
import { resetVoicePipForTest } from "../chat/voice-mode/voice-pip";
import { subscribeVoiceMediaPolicy } from "./use-voice-media-policy";
import {
  VoiceCapabilitiesContext,
  VoiceControlContext,
  type VoiceControlContextValue,
} from "./voice-control-context";
import { VoiceKeyDialog } from "./voice-key-dialog";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetRecordingWindowForTest();
  resetVoicePipForTest();
});

/** Records every Recording window state the page publishes. */
function RecordingWindowProbe({ seen }: { seen: RecordingWindowState[] }) {
  const state = useRecordingWindow();
  useEffect(() => {
    seen.push(state);
  }, [seen, state]);
  return null;
}

const missing = { source: "none" as const, can_save: true };
const noKeys: TeamHubVoiceMediaPolicy = {
  voice_available: true,
  voice_media_supported: false,
  live_supported: false,
  soniox_key: missing,
  xai_key: missing,
};
const sonioxSaved: TeamHubVoiceMediaPolicy = {
  ...noKeys,
  voice_media_supported: true,
  soniox_key: { source: "stored", can_save: true },
};

function renderWithRuntime(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  children: ReactNode,
) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

/**
 * Stands in for the workspace voice provider: capabilities follow the
 * published policy, and the voice engine appears once Soniox works.
 */
function VoiceWorkspace({
  children,
  initial,
  selectTargetRoom,
}: {
  children: ReactNode;
  initial: TeamHubVoiceMediaPolicy;
  selectTargetRoom: () => Promise<void>;
}) {
  const [policy, setPolicy] = useState(initial);
  useEffect(
    () => subscribeVoiceMediaPolicy((_tenantId, next) => setPolicy(next)),
    [],
  );
  const voice = policy.voice_media_supported
    ? ({ selectTargetRoom } as unknown as VoiceControlContextValue)
    : null;
  return (
    <VoiceControlContext value={voice}>
      <VoiceCapabilitiesContext
        value={{
          policy,
          voiceAvailable:
            policy.voice_available ?? policy.voice_media_supported,
          voiceMedia: policy.voice_media_supported,
        }}
      >
        {children}
      </VoiceCapabilitiesContext>
    </VoiceControlContext>
  );
}

describe("Recording entry visibility", () => {
  it.each([
    [{ voice_available: true, voice_media_supported: false }, true],
    [{ voice_available: false, voice_media_supported: false }, false],
    // Older servers do not send voice_available.
    [{ voice_media_supported: false }, false],
    [{ voice_media_supported: true }, true],
  ])("for policy %j shows the entry: %s", (policy, shown) => {
    const runtime = createTestTeamHubRuntime();
    renderWithRuntime(
      runtime,
      <VoiceWorkspace initial={policy} selectTargetRoom={vi.fn()}>
        <RecordingEntry
          anotherMeRoomId="another-me"
          tenantId="tenant-northstar"
        />
      </VoiceWorkspace>,
    );
    expect(Boolean(screen.queryByRole("button", { name: "Meetings" }))).toBe(
      shown,
    );
  });
});

describe("Recording without a Soniox key", () => {
  it("asks for the key, waits for voice, then starts recording", async () => {
    const runtime = createTestTeamHubRuntime();
    let saved = false;
    let saves = 0;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        saved ? sonioxSaved : noKeys,
      )
      .on("PUT", "/v0/voice-provider-keys/{provider}", ({ body, params }) => {
        expect(params.provider).toBe("soniox");
        expect(body).toEqual({ api_key: "soniox-key" });
        saves += 1;
        saved = true;
        return { source: "stored", can_save: true };
      });
    const selectTargetRoom = vi.fn(async () => undefined);
    const recordingWindow: RecordingWindowState[] = [];
    renderWithRuntime(
      runtime,
      <VoiceWorkspace initial={noKeys} selectTargetRoom={selectTargetRoom}>
        <RecordingEntry
          anotherMeRoomId="another-me"
          tenantId="tenant-northstar"
        />
        <RecordingWindowProbe seen={recordingWindow} />
      </VoiceWorkspace>,
    );
    const entry = screen.getByRole("button", { name: "Meetings" });
    expect(entry).toBeEnabled();
    fireEvent.click(entry);
    const dialog = await screen.findByRole("dialog", { name: "Soniox key" });
    fireEvent.change(within(dialog).getByLabelText("Soniox API key"), {
      target: { value: " soniox-key " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));
    const closed = {
      open: false,
      minimized: false,
      autoStart: false,
      ending: false,
    };
    await waitFor(() =>
      expect(recordingWindow).toEqual([
        closed,
        { ...closed, open: true, autoStart: true },
      ]),
    );
    expect(selectTargetRoom).toHaveBeenCalledWith("another-me");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saves).toBe(1);
    // One fresh read on the click and one after the save; nothing polls.
    expect(
      runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
      ),
    ).toHaveLength(2);
  });
});

describe("Recording right after Linger starts", () => {
  afterEach(() => vi.useRealTimers());
  // The policy read before the Computer reconnects and reports local speech.
  const notYetReported: TeamHubVoiceMediaPolicy = {
    ...noKeys,
    local_speech_enabled: true,
    local_speech_available: false,
    local_speech_ready: false,
    active_speech_provider: "none",
  };
  const localReady: TeamHubVoiceMediaPolicy = {
    ...notYetReported,
    voice_media_supported: true,
    local_speech_available: true,
    local_speech_ready: true,
    active_speech_provider: "local",
  };
  const savedLocalChoice = {
    keep_loaded_seconds: 900,
    language: "auto",
    local_computer_id: null,
    local_model_id: "qwen3-asr-0.6b",
    silence_timeout_seconds: 0,
    speech_provider: "auto" as const,
    use_gpu: true,
  };
  const closed = {
    open: false,
    minimized: false,
    autoStart: false,
    ending: false,
  };

  it("records with the saved local speech model instead of asking for a Soniox key", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    let reported = false;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        reported ? localReady : notYetReported,
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-settings",
        () => savedLocalChoice,
      );
    const selectTargetRoom = vi.fn(async () => undefined);
    const recordingWindow: RecordingWindowState[] = [];
    renderWithRuntime(
      runtime,
      <VoiceWorkspace
        initial={notYetReported}
        selectTargetRoom={selectTargetRoom}
      >
        <RecordingEntry
          anotherMeRoomId="another-me"
          tenantId="tenant-northstar"
        />
        <RecordingWindowProbe seen={recordingWindow} />
      </VoiceWorkspace>,
    );
    const entry = screen.getByRole("button", { name: "Meetings" });
    fireEvent.click(entry);
    await waitFor(() =>
      expect(entry).toHaveAttribute(
        "title",
        "Waiting for speech recognition on this computer…",
      ),
    );
    // The Computer reconnects and reports its local speech.
    reported = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor(() =>
      expect(recordingWindow).toEqual([
        closed,
        { ...closed, open: true, autoStart: true },
      ]),
    );
    expect(selectTargetRoom).toHaveBeenCalledWith("another-me");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("waits up to 15 seconds for local speech before asking for a Soniox key", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => notYetReported,
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-settings",
        () => savedLocalChoice,
      );
    renderWithRuntime(
      runtime,
      <VoiceWorkspace
        initial={notYetReported}
        selectTargetRoom={vi.fn(async () => undefined)}
      >
        <RecordingEntry
          anotherMeRoomId="another-me"
          tenantId="tenant-northstar"
        />
      </VoiceWorkspace>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Meetings" }));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Meetings" })).toHaveAttribute(
      "title",
      "Waiting for speech recognition on this computer\u2026",
    );
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await screen.findByRole("dialog", { name: "Soniox key" });
  });

  it("asks for a Soniox key at once when the saved choice is not local speech", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => notYetReported,
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        ...savedLocalChoice,
        local_model_id: null,
      }));
    renderWithRuntime(
      runtime,
      <VoiceWorkspace
        initial={notYetReported}
        selectTargetRoom={vi.fn(async () => undefined)}
      >
        <RecordingEntry
          anotherMeRoomId="another-me"
          tenantId="tenant-northstar"
        />
      </VoiceWorkspace>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Meetings" }));
    await screen.findByRole("dialog", { name: "Soniox key" });
  });
});

describe("VoiceKeyDialog", () => {
  function renderDialog(
    runtime: ReturnType<typeof createTestTeamHubRuntime>,
    policy: TeamHubVoiceMediaPolicy,
    onReady = vi.fn(),
    {
      onClose = vi.fn(),
      providers = ["soniox"] as readonly ("soniox" | "xai")[],
    } = {},
  ) {
    renderWithRuntime(
      runtime,
      <VoiceKeyDialog
        onClose={onClose}
        onReady={onReady}
        policy={policy}
        providers={providers}
        tenantId="tenant-northstar"
      />,
    );
    return { onClose, onReady };
  }

  it("renders the Option A form layout with inline link, helper, show/hide toggle, and Cancel", () => {
    const runtime = createTestTeamHubRuntime();
    const { onClose } = renderDialog(runtime, noKeys);

    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    expect(dialog).toHaveAttribute("data-size", "sm");
    expect(dialog.querySelector(".app-dialog-description")).toBeNull();
    expect(dialog.querySelector("ol")).toBeNull();
    expect(dialog).not.toHaveTextContent("Get your API key");
    expect(
      within(dialog).getByRole("link", { name: "Get a key" }),
    ).toHaveAttribute("href", "https://console.soniox.com/");

    const input = within(dialog).getByLabelText("Soniox API key");
    expect(input).toHaveAttribute("data-autofocus");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("placeholder", "Paste your API key");
    expect(input).toHaveAccessibleDescription(
      "Transcribes meetings, Pocket Notes dictation, and chat dictation.",
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Show API key" }),
    );
    expect(input).toHaveAttribute("type", "text");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Hide API key" }),
    );
    expect(input).toHaveAttribute("type", "password");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the replace hint when a single provider already has a stored key", () => {
    const runtime = createTestTeamHubRuntime();
    renderDialog(runtime, sonioxSaved);

    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    expect(dialog.querySelector(".app-dialog-description")).toHaveTextContent(
      "A key is active. Save a new key to replace it.",
    );
  });

  it("switches providers with the segmented control without duplicating the purpose copy", () => {
    const runtime = createTestTeamHubRuntime();
    renderDialog(runtime, noKeys, vi.fn(), {
      providers: ["soniox", "xai"],
    });

    const dialog = screen.getByRole("dialog", { name: "Turn on voice" });
    const group = within(dialog).getByRole("radiogroup", {
      name: "Voice provider",
    });
    expect(within(group).getByRole("radio", { name: "Soniox" })).toBeChecked();
    expect(
      within(dialog).getAllByText(
        "Transcribes meetings, Pocket Notes dictation, and chat dictation.",
      ),
    ).toHaveLength(1);

    const xai = within(group).getByRole("radio", { name: "xAI" });
    xai.focus();
    fireEvent.change(within(dialog).getByLabelText("Soniox API key"), {
      target: { value: "draft" },
    });
    xai.focus();
    fireEvent.click(xai);
    expect(xai).toBeChecked();
    // Switching keeps focus on the switch and starts an empty draft.
    expect(xai).toHaveFocus();
    expect(within(dialog).getByLabelText("xAI API key")).toHaveValue("");
    expect(
      within(dialog).getByRole("link", { name: "Get a key" }),
    ).toHaveAttribute("href", "https://console.x.ai/");
    expect(
      within(dialog).getByLabelText("xAI API key"),
    ).toHaveAccessibleDescription(
      "Enables real-time two-way Live Voice conversations using xAI.",
    );
    expect(
      within(dialog).getAllByText(
        "Enables real-time two-way Live Voice conversations using xAI.",
      ),
    ).toHaveLength(1);
  });

  it("explains when the server sets a key from the environment", () => {
    const runtime = createTestTeamHubRuntime();
    renderDialog(runtime, {
      ...noKeys,
      soniox_key: { source: "environment", can_save: false },
    });

    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    expect(dialog.querySelector(".app-dialog-description")).toBeNull();
    expect(within(dialog).queryByLabelText("Soniox API key")).toBeNull();
    expect(dialog).toHaveTextContent(
      "This server sets the Soniox key with SONIOX_API_KEY, so it cannot be changed here.",
    );
    expect(within(dialog).getByText("SONIOX_API_KEY").tagName).toBe("CODE");
  });

  it.each([
    [
      "VOICE_KEY_REJECTED",
      400,
      "Soniox rejected this key. Check it and try again.",
    ],
    [
      "VOICE_KEY_NO_BALANCE",
      400,
      "Your Soniox account is out of balance or reached its monthly budget. Add funds or raise the budget in the Soniox Console, then try again.",
    ],
    [
      "VOICE_KEY_NO_REALTIME_PERMISSION",
      400,
      "This key cannot use Soniox real-time transcription. Allow it for the key in the Soniox Console, or use another key.",
    ],
    [
      "VOICE_PROVIDER_UNAVAILABLE",
      503,
      "Could not reach Soniox to check the key. Try again in a moment.",
    ],
    [
      "VOICE_KEY_STORAGE_UNAVAILABLE",
      503,
      "This server cannot store keys. Whoever runs it must set TEAMHUB_SECRET_ENCRYPTION_KEY.",
    ],
  ])("keeps the dialog open on %s", async (code, status, message) => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", "/v0/voice-provider-keys/{provider}", () =>
      // The prose is irrelevant: only the code picks the message.
      teamHubErrorResponse(status, code, "unrelated server prose"),
    );
    const { onReady } = renderDialog(runtime, noKeys);
    fireEvent.change(screen.getByLabelText("Soniox API key"), {
      target: { value: "bad-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole("dialog", { name: "Soniox key" })).toBeVisible();
    expect(screen.queryByText("unrelated server prose")).toBeNull();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("says voice is turning on while the save waits for it", async () => {
    const runtime = createTestTeamHubRuntime();
    let answer: (() => void) | undefined;
    runtime.server.on(
      "PUT",
      "/v0/voice-provider-keys/{provider}",
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ source: "stored", can_save: true });
        }),
    );
    renderDialog(runtime, noKeys);
    fireEvent.change(screen.getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(
      await screen.findByRole("button", { name: /Turning on voice/ }),
    ).toBeDisabled();
    answer!();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Turning on voice/ }),
      ).toBeNull(),
    );
  });

  it("explains that the deployment must configure a key it cannot save", () => {
    const runtime = createTestTeamHubRuntime();
    renderDialog(runtime, {
      ...noKeys,
      soniox_key: { source: "none", can_save: false },
    });
    expect(screen.queryByLabelText("Soniox API key")).toBeNull();
    expect(
      screen.getByText(/This server cannot save a Soniox key here/u),
    ).toBeVisible();
    expect(screen.getByText("SONIOX_API_KEY")).toBeVisible();
  });

  it("offers a retry when the fresh policy does not report voice", async () => {
    const runtime = createTestTeamHubRuntime();
    let reads = 0;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => {
        reads += 1;
        return reads === 1
          ? teamHubErrorResponse(503, "UNAVAILABLE")
          : sonioxSaved;
      })
      .on("PUT", "/v0/voice-provider-keys/{provider}", () => ({
        source: "stored",
        can_save: true,
      }));
    const { onClose, onReady } = renderDialog(runtime, noKeys);
    fireEvent.change(screen.getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The key is saved, but voice could not be turned on. Try again.",
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(onReady).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(reads).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(reads).toBe(2);
    expect(
      runtime.server.requestsTo("PUT", "/v0/voice-provider-keys/{provider}"),
    ).toHaveLength(1);
  });

  it("offers only the cloud keys when the deployment does not offer local speech", () => {
    renderWithRuntime(
      createTestTeamHubRuntime(),
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={() => undefined}
          policy={{
            ...noKeys,
            active_speech_provider: "none",
            local_speech_available: true,
            local_speech_enabled: false,
            local_speech_ready: false,
          }}
          providers={["xai", "soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(
      screen.queryByRole("radio", { name: /On this computer/u }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "More voice settings" }),
    ).toBeNull();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
  });

  it("offers On this computer (Recommended) with FunASR license disclosure and 1-click Download & enable when local speech is available", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let modelState: "absent" | "idle" = "absent";
    const localPolicy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "none",
      live_supported: false,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: missing,
      voice_available: true,
      voice_media_supported: false,
      xai_key: missing,
    };
    const readyPolicy: TeamHubVoiceMediaPolicy = {
      ...localPolicy,
      active_speech_provider: "local",
      local_speech_ready: true,
      voice_media_supported: true,
    };

    const actions: unknown[] = [];
    const settingsUpdates: unknown[] = [];

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
          models: [
            {
              active: false,
              commercial_notice:
                "Custom license (FunASR MODEL_LICENSE v1.1); user opt-in download only.",
              disk_size_bytes: 248_512_512,
              engine: "sherpa-onnx" as const,
              gpu_supported: false,
              id: "sensevoice-small",
              language_count: 5,
              languages: ["zh", "en", "ja", "ko", "yue"],
              license: "FunASR-MODEL-LICENSE-1.1",
              license_url:
                "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
              name: "SenseVoice Small (INT8)",
              quality_rating: "fast-cjk" as const,
              ram_estimate_bytes: 629_145_600,
              state: modelState,
              vram_estimate_bytes: 0,
            },
            {
              active: false,
              commercial_notice: null,
              disk_size_bytes: 601_882_624,
              engine: "whisper.cpp" as const,
              gpu_supported: true,
              id: "whisper-large-v3-turbo",
              language_count: 99,
              languages: ["auto"],
              license: "MIT",
              license_url:
                "https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/LICENSE",
              name: "Whisper Large v3 Turbo (Q5_0)",
              quality_rating: "high-multilingual" as const,
              ram_estimate_bytes: 1_288_490_188,
              state: "absent" as const,
              vram_estimate_bytes: 1_073_741_824,
            },
          ],
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          actions.push(body);
          const action = (body as { action: string; model_id?: string }).action;
          if (action === "download") {
            modelState = "idle";
          }
          return Response.json(
            {
              action,
              computer_id: computerId,
              model_id: (body as { model_id?: string }).model_id,
            },
            { status: 202 },
          );
        },
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        settingsUpdates.push(body);
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: computerId,
          local_model_id: "sensevoice-small",
          silence_timeout_seconds: 0,
          speech_provider: "local" as const,
          use_gpu: true,
        };
      })
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => readyPolicy,
      );

    const onReady = vi.fn();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={onReady}
          policy={localPolicy}
          providers={["xai", "soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByRole("radio", { name: /On this computer \(Recommended\)/u }),
    ).toBeChecked();
    expect(await screen.findByText("SenseVoice")).toBeInTheDocument();
    expect(screen.queryByText("SenseVoice Small (INT8)")).toBeNull();
    expect(
      screen.getByRole("link", { name: /FunASR MODEL_LICENSE v1\.1/u }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "More voice settings" }),
    ).toHaveAttribute("href", "/t/tenant-1/settings/voice");

    const senseRow = screen
      .getByText("SenseVoice")
      .closest("[data-quick-speech-model]") as HTMLElement;
    expect(
      senseRow.querySelector('[data-brand="sensevoice"]'),
    ).toBeInTheDocument();
    const whisperRow = screen
      .getByText("Whisper Large v3 Turbo")
      .closest("[data-quick-speech-model]") as HTMLElement;
    expect(
      whisperRow.querySelector('[data-brand="openai"]'),
    ).toBeInTheDocument();

    // Clicking Download & enable on a custom-license model opens the license review modal first.
    fireEvent.click(
      within(senseRow).getByRole("button", { name: "Download & enable" }),
    );
    expect(actions).toEqual([]);
    const licenseDialog = await screen.findByRole("dialog", {
      name: "Review model license",
    });
    expect(
      within(licenseDialog).getByText(/^Before downloading SenseVoice, /u),
    ).toBeInTheDocument();
    fireEvent.click(
      within(licenseDialog).getByRole("button", { name: "Agree & download" }),
    );

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", readyPolicy),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({
        action: "download",
        model_id: "sensevoice-small",
      }),
    );
    expect(settingsUpdates).toContainEqual(
      expect.objectContaining({
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      }),
    );
  });

  it("keeps watching a retried download while the cached snapshot still shows the previous failure", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    const localPolicy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "none",
      live_supported: false,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: missing,
      voice_available: true,
      voice_media_supported: false,
      xai_key: missing,
    };
    const readyPolicy: TeamHubVoiceMediaPolicy = {
      ...localPolicy,
      active_speech_provider: "local",
      local_speech_ready: true,
      voice_media_supported: true,
    };
    // The previous attempt failed. After the retry is requested, TeamHub
    // still serves that snapshot once before the Computer reports again.
    let downloadRequested = false;
    let readsAfterRequest = 0;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => {
          if (downloadRequested) readsAfterRequest += 1;
          const current =
            readsAfterRequest > 1
              ? { observed_at: "2026-11-27T10:05:00Z", state: "idle" as const }
              : {
                  observed_at: "2026-11-27T10:00:00Z",
                  state: "failed" as const,
                };
          return {
            available: true,
            computer: {
              computer_id: computerId,
              display_name: "Studio Mac",
              status: "online" as const,
            },
            models: [
              {
                active: false,
                commercial_notice: null,
                disk_size_bytes: 601_882_624,
                engine: "whisper.cpp" as const,
                error:
                  current.state === "failed"
                    ? {
                        code: "DOWNLOAD_FAILED",
                        message: "Previous attempt failed",
                      }
                    : undefined,
                gpu_supported: true,
                id: "whisper-large-v3-turbo",
                language_count: 99,
                languages: ["auto"],
                license: "MIT",
                license_url:
                  "https://github.com/openai/whisper/blob/main/LICENSE",
                name: "Whisper Large v3 Turbo (Q5_0)",
                quality_rating: "high-multilingual" as const,
                ram_estimate_bytes: 1_288_490_188,
                state: current.state,
                vram_estimate_bytes: 1_073_741_824,
              },
            ],
            observed_at: current.observed_at,
            viewer_is_owner: true,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          downloadRequested = true;
          return Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
              model_id: (body as { model_id?: string }).model_id,
            },
            { status: 202 },
          );
        },
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        silence_timeout_seconds: 0,
        speech_provider: "local" as const,
        use_gpu: true,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => readyPolicy,
      );

    const onReady = vi.fn();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={onReady}
          policy={localPolicy}
          providers={["xai", "soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("Whisper Large v3 Turbo")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", { name: "Download & enable" }),
    );

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", readyPolicy),
    );
    expect(screen.queryByText("Previous attempt failed")).toBeNull();
  });

  it("renders LocalQuickSetupPanel with preferLocal even when Soniox cloud is already configured", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    const cloudConfiguredPolicy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "cloud",
      live_supported: false,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
      soniox_key: { can_save: true, source: "stored" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: missing,
    };
    const switchedPolicy: TeamHubVoiceMediaPolicy = {
      ...cloudConfiguredPolicy,
      active_speech_provider: "local",
    };
    const settingsUpdates: unknown[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        silence_timeout_seconds: 0,
        speech_provider: "auto" as const,
        use_gpu: true,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
          models: [
            {
              active: false,
              commercial_notice: null,
              disk_size_bytes: 248_512_512,
              engine: "sherpa-onnx" as const,
              gpu_supported: false,
              id: "sensevoice-small",
              language_count: 5,
              languages: ["zh", "en"],
              license: "MIT",
              license_url: "https://example.com/license",
              name: "SenseVoice Small (INT8)",
              quality_rating: "fast-cjk" as const,
              ram_estimate_bytes: 629_145_600,
              state: "idle" as const,
              vram_estimate_bytes: 0,
            },
          ],
          observed_at: "2026-12-01T10:00:00Z",
          viewer_is_owner: true,
        }),
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        settingsUpdates.push(body);
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: computerId,
          local_model_id: "sensevoice-small",
          silence_timeout_seconds: 0,
          speech_provider: "local" as const,
          use_gpu: true,
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) =>
          Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          ),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => switchedPolicy,
      );

    const onReady = vi.fn();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={onReady}
          policy={cloudConfiguredPolicy}
          preferLocal
          providers={["soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByRole("radio", { name: /On this computer/ }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("link", { name: "More voice settings" }),
    ).toHaveAttribute("href", "/t/tenant-1/settings/voice?tab=local");

    const row = (await screen.findByText("SenseVoice")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Use model" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", switchedPolicy),
    );
    expect(settingsUpdates).toContainEqual({
      local_computer_id: computerId,
      local_model_id: "sensevoice-small",
      speech_provider: "local",
    });
  });

  it("falls back to the cloud key form when preferLocal is set but local speech is unavailable", () => {
    const runtime = createTestTeamHubRuntime();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={() => undefined}
          policy={{
            ...sonioxSaved,
            local_speech_available: false,
            local_speech_enabled: true,
          }}
          preferLocal
          providers={["soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );
    expect(
      screen.queryByRole("radio", { name: /On this computer/ }),
    ).toBeNull();
    expect(screen.getByLabelText("Soniox API key")).toBeVisible();
  });

  it("offers direct cloud activation when a stored Soniox key is inactive under local-only speech", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    const settingsUpdates: unknown[] = [];
    let switched = false;
    runtime.server
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        settingsUpdates.push(body);
        switched = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? sonioxSaved : storedInactive,
      );

    const { onReady } = renderDialog(runtime, storedInactive);
    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    expect(dialog.querySelector(".app-dialog-description")).toBeNull();
    expect(within(dialog).queryByLabelText("Soniox API key")).toBeNull();
    expect(
      within(dialog).getByText(
        "A Soniox API key is already saved. Switch transcription to Soniox to use it now.",
      ),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Replace key" }),
    ).toBeEnabled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(settingsUpdates).toEqual([{ speech_provider: "cloud" }]);
  });

  it("lets the user replace a stored Soniox key from the ready notice and switches to cloud on save", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    const settingsUpdates: unknown[] = [];
    let switched = false;
    runtime.server
      .on("PUT", "/v0/voice-provider-keys/{provider}", ({ body, params }) => {
        expect(params.provider).toBe("soniox");
        expect(body).toEqual({ api_key: "replacement-key" });
        return { source: "stored", can_save: true };
      })
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        settingsUpdates.push(body);
        switched = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? sonioxSaved : storedInactive,
      );

    const { onReady } = renderDialog(runtime, storedInactive);
    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Replace key" }),
    );

    expect(dialog.querySelector(".app-dialog-description")).toHaveTextContent(
      "A key is active. Save a new key to replace it.",
    );
    fireEvent.change(within(dialog).getByLabelText("Soniox API key"), {
      target: { value: "replacement-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(settingsUpdates).toEqual([{ speech_provider: "cloud" }]);
    expect(
      runtime.server.requestsTo("PUT", "/v0/voice-provider-keys/{provider}"),
    ).toHaveLength(1);
  });

  it("offers direct cloud activation for an environment Soniox key when voice media is off", async () => {
    const runtime = createTestTeamHubRuntime();
    const envInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "environment", can_save: false },
      voice_available: true,
      voice_media_supported: false,
    };
    const envReady: TeamHubVoiceMediaPolicy = {
      ...envInactive,
      active_speech_provider: "cloud",
      voice_media_supported: true,
    };
    const settingsUpdates: unknown[] = [];
    let switched = false;
    runtime.server
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        settingsUpdates.push(body);
        switched = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? envReady : envInactive,
      );

    const { onReady } = renderDialog(runtime, envInactive);
    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    expect(within(dialog).getByText("SONIOX_API_KEY").tagName).toBe("CODE");
    expect(
      within(dialog).queryByRole("button", { name: "Replace key" }),
    ).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", envReady),
    );
    expect(settingsUpdates).toEqual([{ speech_provider: "cloud" }]);
  });

  it("surfaces a switch error on Use Soniox and succeeds idempotently on retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    let attempts = 0;
    runtime.server
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", () => {
        attempts += 1;
        if (attempts === 1) {
          return teamHubErrorResponse(503, "UNAVAILABLE");
        }
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        attempts >= 2 ? sonioxSaved : storedInactive,
      );

    const { onClose, onReady } = renderDialog(runtime, storedInactive);
    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not switch transcription to Soniox. Try again.",
    );
    expect(onReady).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(attempts).toBe(2);
  });

  it("switches speech_provider to cloud automatically after saving a new Soniox key in activation mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    const settingsUpdates: unknown[] = [];
    let switched = false;
    runtime.server
      .on("PUT", "/v0/voice-provider-keys/{provider}", () => ({
        source: "stored",
        can_save: true,
      }))
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        settingsUpdates.push(body);
        switched = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? sonioxSaved : storedInactive,
      );

    const { onReady } = renderDialog(runtime, noKeys);
    fireEvent.change(screen.getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(settingsUpdates).toEqual([{ speech_provider: "cloud" }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries switching to cloud via Try again without re-saving the Soniox key", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    let switchAttempts = 0;
    runtime.server
      .on("PUT", "/v0/voice-provider-keys/{provider}", () => ({
        source: "stored",
        can_save: true,
      }))
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", () => {
        switchAttempts += 1;
        if (switchAttempts === 1) {
          return teamHubErrorResponse(503, "UNAVAILABLE");
        }
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switchAttempts >= 2 ? sonioxSaved : storedInactive,
      );

    const { onReady } = renderDialog(runtime, noKeys);
    fireEvent.change(screen.getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The key is saved, but voice could not be turned on. Try again.",
    );
    expect(onReady).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(switchAttempts).toBe(2);
    expect(
      runtime.server.requestsTo("PUT", "/v0/voice-provider-keys/{provider}"),
    ).toHaveLength(1);
  });

  it("defaults a multi-provider dialog to a configured Soniox key and disables tabs while Use Soniox is pending", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      local_speech_available: false,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: { source: "stored", can_save: true },
      xai_key: missing,
      voice_available: true,
      voice_media_supported: false,
    };
    let resolveSwitch: (() => void) | undefined;
    let switched = false;
    runtime.server
      .on(
        "PUT",
        "/v0/tenants/{tenantId}/voice-settings",
        () =>
          new Promise((resolve) => {
            resolveSwitch = () => {
              switched = true;
              resolve({
                keep_loaded_seconds: 900,
                language: "auto",
                local_computer_id: null,
                local_model_id: null,
                silence_timeout_seconds: 0,
                speech_provider: "cloud" as const,
                use_gpu: true,
              });
            };
          }),
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? sonioxSaved : storedInactive,
      );

    const { onReady } = renderDialog(runtime, storedInactive, vi.fn(), {
      providers: ["xai", "soniox"],
    });
    const dialog = screen.getByRole("dialog", { name: "Turn on voice" });
    const sonioxTab = within(dialog).getByRole("radio", { name: "Soniox" });
    const xaiTab = within(dialog).getByRole("radio", { name: "xAI" });
    expect(sonioxTab).toBeChecked();
    expect(xaiTab).not.toBeChecked();
    expect(
      within(dialog).getByRole("button", { name: "Use Soniox" }),
    ).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() => expect(xaiTab).toBeDisabled());
    expect(sonioxTab).toBeDisabled();
    fireEvent.click(xaiTab);
    expect(sonioxTab).toBeChecked();

    resolveSwitch!();
    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
  });

  it("disables provider tabs while Save key is pending", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveSave: (() => void) | undefined;
    let saved = false;
    const xaiReady: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      live_supported: true,
      xai_key: { source: "stored", can_save: true },
    };
    runtime.server
      .on(
        "PUT",
        "/v0/voice-provider-keys/{provider}",
        () =>
          new Promise((resolve) => {
            resolveSave = () => {
              saved = true;
              resolve({ source: "stored", can_save: true });
            };
          }),
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        saved ? xaiReady : noKeys,
      );

    const { onReady } = renderDialog(runtime, noKeys, vi.fn(), {
      providers: ["xai", "soniox"],
    });
    const dialog = screen.getByRole("dialog", { name: "Turn on voice" });
    const xaiTab = within(dialog).getByRole("radio", { name: "xAI" });
    const sonioxTab = within(dialog).getByRole("radio", { name: "Soniox" });
    expect(xaiTab).toBeChecked();

    fireEvent.change(within(dialog).getByLabelText("xAI API key"), {
      target: { value: "xai-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    await waitFor(() => expect(sonioxTab).toBeDisabled());
    expect(xaiTab).toBeDisabled();
    fireEvent.click(sonioxTab);
    expect(xaiTab).toBeChecked();

    resolveSave!();
    await waitFor(() => expect(onReady).toHaveBeenCalledWith("xai", xaiReady));
  });

  it("syncs voice settings cache and media policy when unmounted during Use Soniox without calling onReady", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    const updatedSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: null,
      local_model_id: null,
      silence_timeout_seconds: 0,
      speech_provider: "cloud" as const,
      use_gpu: true,
    };
    let resolveSwitch: (() => void) | undefined;
    let switched = false;
    runtime.server
      .on(
        "PUT",
        "/v0/tenants/{tenantId}/voice-settings",
        () =>
          new Promise((resolve) => {
            resolveSwitch = () => {
              switched = true;
              resolve(updatedSettings);
            };
          }),
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? sonioxSaved : storedInactive,
      );

    const published: Array<[string, TeamHubVoiceMediaPolicy]> = [];
    const unsubscribe = subscribeVoiceMediaPolicy((tenantId, next) => {
      published.push([tenantId, next]);
    });
    const onReady = vi.fn();
    try {
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceKeyDialog
              onClose={vi.fn()}
              onReady={onReady}
              policy={storedInactive}
              providers={["soniox"]}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Use Soniox" }));
      await waitFor(() => expect(resolveSwitch).toBeDefined());

      view.unmount();
      resolveSwitch!();

      await waitFor(() =>
        expect(
          queryClient.getQueryData(voiceSettingsQueryKey("tenant-northstar")),
        ).toEqual(updatedSettings),
      );
      await waitFor(() =>
        expect(published).toEqual([["tenant-northstar", sonioxSaved]]),
      );
      expect(onReady).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("keeps the Save key form pending when an SSE policy refresh arrives mid-save", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
    };
    let resolveSave: (() => void) | undefined;
    let switched = false;
    runtime.server
      .on(
        "PUT",
        "/v0/voice-provider-keys/{provider}",
        () =>
          new Promise((resolve) => {
            resolveSave = () => resolve({ source: "stored", can_save: true });
          }),
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", () => {
        switched = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: null,
          local_model_id: null,
          silence_timeout_seconds: 0,
          speech_provider: "cloud" as const,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched ? sonioxSaved : storedInactive,
      );

    const onReady = vi.fn();
    const onClose = vi.fn();
    const renderWithPolicy = (policy: TeamHubVoiceMediaPolicy) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceKeyDialog
            onClose={onClose}
            onReady={onReady}
            policy={policy}
            providers={["soniox"]}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(renderWithPolicy(noKeys));
    fireEvent.change(screen.getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));

    expect(
      await screen.findByRole("button", { name: /Turning on voice/ }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    // Simulate an SSE policy refresh reporting the stored key before PUT resolves.
    view.rerender(renderWithPolicy(storedInactive));

    expect(
      screen.getByRole("button", { name: /Turning on voice/ }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Use Soniox" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Replace key" })).toBeNull();

    resolveSave!();
    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
  });

  it("defaults a multi-provider dialog to configured Soniox even when xAI is also configured", () => {
    const runtime = createTestTeamHubRuntime();
    const bothConfigured: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      live_supported: true,
      local_speech_available: false,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: { source: "stored", can_save: true },
      voice_available: true,
      voice_media_supported: false,
      xai_key: { source: "stored", can_save: true },
    };

    renderDialog(runtime, bothConfigured, vi.fn(), {
      providers: ["xai", "soniox"],
    });

    const dialog = screen.getByRole("dialog", { name: "Turn on voice" });
    expect(within(dialog).getByRole("radio", { name: "Soniox" })).toBeChecked();
    expect(
      within(dialog).getByRole("radio", { name: "xAI" }),
    ).not.toBeChecked();
    expect(
      within(dialog).getByRole("button", { name: "Use Soniox" }),
    ).toBeVisible();
  });

  it("keeps local quick-setup download progress monotonic across verify drops and isolates cancel state per model", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    const MB = 1024 * 1024;
    const total = 941 * MB;
    const cancelRequests: unknown[] = [];

    let snapshot: {
      available: true;
      computer: {
        computer_id: string;
        display_name: string;
        status: "online";
      };
      models: {
        active: boolean;
        commercial_notice: string | null;
        disk_size_bytes: number;
        download: {
          bytes_per_second: number;
          done_bytes: number;
          source: string;
          step: "download" | "verify";
          total_bytes: number;
        };
        engine: "qwen-asr" | "sherpa-onnx";
        gpu_supported: boolean;
        id: string;
        language_count: number;
        languages: string[];
        license: string;
        license_url: string;
        name: string;
        quality_rating: "high-multilingual" | "fast-cjk";
        ram_estimate_bytes: number;
        state: "downloading";
        vram_estimate_bytes: number;
      }[];
      observed_at: string;
      viewer_is_owner: boolean;
    } = {
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online" as const,
      },
      models: [
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: total,
          download: {
            bytes_per_second: 15 * MB,
            done_bytes: 140 * MB,
            source: "modelscope",
            step: "download" as const,
            total_bytes: total,
          },
          engine: "qwen-asr" as const,
          gpu_supported: true,
          id: "qwen3-asr-0.6b",
          language_count: 30,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://example.com/apache-2.0",
          name: "Qwen3 ASR 0.6B",
          quality_rating: "high-multilingual" as const,
          ram_estimate_bytes: 1_500_000_000,
          state: "downloading" as const,
          vram_estimate_bytes: 1_500_000_000,
        },
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 248_512_512,
          download: {
            bytes_per_second: 10 * MB,
            done_bytes: 50 * MB,
            source: "modelscope",
            step: "download" as const,
            total_bytes: 228 * MB,
          },
          engine: "sherpa-onnx" as const,
          gpu_supported: false,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en"],
          license: "MIT",
          license_url: "https://example.com/mit",
          name: "SenseVoice Small (INT8)",
          quality_rating: "fast-cjk" as const,
          ram_estimate_bytes: 629_145_600,
          state: "downloading" as const,
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-08T10:00:00Z",
      viewer_is_owner: true,
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        local_model_id: null,
        silence_timeout_seconds: 0,
        speech_provider: "auto" as const,
        use_gpu: true,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => snapshot,
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          cancelRequests.push(body);
          return Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          );
        },
      );

    renderWithRuntime(
      runtime,
      <>
        <TeamHubEventSync />
        <MemoryRouter>
          <VoiceKeyDialog
            onClose={() => undefined}
            onReady={() => undefined}
            policy={{
              ...noKeys,
              local_speech_available: true,
              local_speech_enabled: true,
              local_speech_ready: false,
            }}
            preferLocal
            providers={["soniox"]}
            tenantId="tenant-1"
          />
        </MemoryRouter>
      </>,
    );

    const qwenRow = (await screen.findByText("Qwen3")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;
    const senseRow = screen
      .getByText("SenseVoice")
      .closest("[data-quick-speech-model]") as HTMLElement;

    expect(within(qwenRow).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "15",
    );

    // Mid-download verify drops to 8 MiB with huggingface source: bar must hold 15% and ModelScope.
    snapshot = {
      ...snapshot,
      models: [
        {
          ...snapshot.models[0]!,
          download: {
            bytes_per_second: 0,
            done_bytes: 8 * MB,
            source: "huggingface",
            step: "verify" as const,
            total_bytes: total,
          },
        },
        snapshot.models[1]!,
      ],
      observed_at: "2026-12-08T10:00:02Z",
    };

    act(() => {
      runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-speech",
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
    });

    await waitFor(() =>
      expect(
        within(qwenRow).getByText("Verifying… · ModelScope"),
      ).toBeVisible(),
    );
    expect(within(qwenRow).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "15",
    );

    // Cancelling SenseVoice must only disable SenseVoice's Cancel button, not Qwen3-ASR's.
    fireEvent.click(within(senseRow).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(cancelRequests).toContainEqual({
        action: "cancel",
        model_id: "sensevoice-small",
      }),
    );
    expect(
      within(senseRow).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    expect(
      within(qwenRow).getByRole("button", { name: "Cancel" }),
    ).toBeEnabled();
  });
});
