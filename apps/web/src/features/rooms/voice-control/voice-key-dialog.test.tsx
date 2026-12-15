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
import type {
  TeamHubLocalSpeechModel,
  TeamHubVoiceMediaPolicy,
} from "@/features/teamhub/teamhub-types";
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
  it("guides Meetings to the Soniox entry in Voice settings without starting a recording", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => noKeys,
    );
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
    fireEvent.click(screen.getByRole("button", { name: "Meetings" }));
    const dialog = await screen.findByRole("dialog", { name: "Soniox key" });
    expect(
      within(dialog).getByRole("link", { name: "Voice settings" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/voice?provider=soniox",
    );
    expect(within(dialog).queryByLabelText("Soniox API key")).toBeNull();
    expect(selectTargetRoom).not.toHaveBeenCalled();
    expect(recordingWindow.every((state) => !state.open)).toBe(true);
    expect(
      runtime.server.requestsTo("PUT", "/v0/voice-provider-keys/{provider}"),
    ).toHaveLength(0);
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

  it("opens the setup dialog immediately when local speech is online with no downloaded model", async () => {
    const runtime = createTestTeamHubRuntime();
    const onlineNoModel: TeamHubVoiceMediaPolicy = {
      ...notYetReported,
      local_speech_available: true,
      local_speech_ready: false,
    };
    let policyReads = 0;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => {
        policyReads += 1;
        return onlineNoModel;
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        ...savedLocalChoice,
        local_computer_id: "computer-1",
        local_model_id: null,
        speech_provider: "local" as const,
      }));
    renderWithRuntime(
      runtime,
      <VoiceWorkspace
        initial={onlineNoModel}
        selectTargetRoom={vi.fn(async () => undefined)}
      >
        <RecordingEntry
          anotherMeRoomId="another-me"
          tenantId="tenant-northstar"
        />
      </VoiceWorkspace>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Meetings" }));
    await screen.findByRole("dialog", { name: "Turn on voice" });
    expect(policyReads).toBe(1);
    expect(
      screen.getByRole("button", { name: "Meetings" }),
    ).not.toHaveAttribute(
      "title",
      "Waiting for speech recognition on this computer…",
    );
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

  it.each([
    noKeys,
    sonioxSaved,
    {
      ...noKeys,
      soniox_key: { source: "none" as const, can_save: false },
    },
  ])(
    "guides unconfigured or already-active provider key statuses to Voice settings",
    (policy) => {
      const runtime = createTestTeamHubRuntime();
      const { onClose, onReady } = renderDialog(runtime, policy);
      const dialog = screen.getByRole("dialog", { name: "Soniox key" });
      expect(
        within(dialog).getByText("Manage the Soniox key in Voice → Cloud."),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("link", { name: "Voice settings" }),
      ).toHaveAttribute(
        "href",
        "/t/tenant-northstar/settings/voice?provider=soniox",
      );
      expect(within(dialog).queryByLabelText("Soniox API key")).toBeNull();
      expect(
        within(dialog).queryByRole("link", { name: "Get a key" }),
      ).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onReady).not.toHaveBeenCalled();
    },
  );

  it("shows each cloud provider row with its Voice settings destination", () => {
    renderDialog(createTestTeamHubRuntime(), noKeys, vi.fn(), {
      providers: ["soniox", "xai"],
    });
    const dialog = screen.getByRole("dialog", { name: "Turn on voice" });
    const sonioxRow = dialog.querySelector(
      '[data-quick-cloud-provider="soniox"]',
    ) as HTMLElement;
    const xaiRow = dialog.querySelector(
      '[data-quick-cloud-provider="xai"]',
    ) as HTMLElement;
    expect(
      within(sonioxRow).getByRole("link", { name: "Voice settings" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/voice?provider=soniox",
    );
    expect(
      within(xaiRow).getByRole("link", { name: "Voice settings" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/voice?provider=xai",
    );
  });

  it("offers only the cloud providers when the deployment does not offer local speech", () => {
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

    expect(screen.queryByRole("tab", { name: "Local" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Cloud" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "More voice settings" }),
    ).toBeNull();
    expect(
      document.querySelectorAll("[data-quick-cloud-provider]"),
    ).toHaveLength(2);
  });

  function speechPickerView(
    computerId: string,
    senseState: TeamHubLocalSpeechModel["state"],
    cohereState: TeamHubLocalSpeechModel["state"],
  ) {
    const base = {
      active: false,
      commercial_notice: null,
      engine: "sherpa-onnx" as const,
      gpu_supported: false,
      license: "Apache-2.0",
      license_url: "https://example.test/license",
      ram_estimate_bytes: 1_288_490_188,
      vram_estimate_bytes: 0,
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
          ...base,
          id: "cohere-transcribe-2.0-nano",
          name: "Cohere Transcribe 2 Nano",
          disk_size_bytes: 459 * 1024 * 1024,
          languages: ["en", "zh"],
          language_count: 14,
          quality_rating: "high-multilingual",
          state: cohereState,
          download:
            cohereState === "downloading"
              ? {
                  bytes_per_second: 1024,
                  done_bytes: 1024,
                  total_bytes: 4096,
                  step: "download",
                }
              : undefined,
        },
        {
          ...base,
          id: "sensevoice-small",
          name: "SenseVoice Small (INT8)",
          commercial_notice:
            "Custom license (FunASR MODEL_LICENSE v1.1); user opt-in download only.",
          disk_size_bytes: 248_512_512,
          language_count: 5,
          languages: ["zh", "en", "ja", "ko", "yue"],
          license: "FunASR-MODEL-LICENSE-1.1",
          license_url:
            "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
          quality_rating: "fast-cjk",
          state: senseState,
        },
        {
          ...base,
          id: "qwen3-asr-0.6b",
          name: "Qwen3-ASR 0.6B",
          disk_size_bytes: 941 * 1024 * 1024,
          language_count: 30,
          languages: ["auto"],
          quality_rating: "high-multilingual",
          state: "absent",
        },
      ] satisfies TeamHubLocalSpeechModel[],
      viewer_is_owner: true,
    };
  }

  it("keeps the first downloaded model in use even when Tiny sorts before Legacy", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
      () => speechPickerView(computerId, "idle", "idle"),
    );
    renderDialog(runtime, {
      ...noKeys,
      active_speech_provider: "local",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
    });
    const legacy = await screen.findByRole("radio", { name: "Legacy" });
    const tiny = screen.getByRole("radio", { name: "Tiny" });
    expect(tiny).toAppearBefore(legacy);
    expect(legacy).toHaveAttribute("aria-checked", "true");
    expect(tiny).toHaveAttribute("aria-checked", "false");
  });

  it("unlocks the remaining choices when another tab cancels a Legacy retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let cohereState: TeamHubLocalSpeechModel["state"] = "failed";
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => speechPickerView(computerId, "absent", cohereState),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          cohereState = "downloading";
          return Response.json(
            {
              action: "download",
              model_id: (body as { model_id: string }).model_id,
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
        <VoiceKeyDialog
          onClose={vi.fn()}
          onReady={vi.fn()}
          providers={["soniox"]}
          tenantId="tenant-1"
          policy={{
            ...noKeys,
            active_speech_provider: "none",
            local_speech_available: true,
            local_speech_enabled: true,
            local_speech_ready: false,
          }}
        />
      </>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Retry Legacy" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("progressbar", { name: "Legacy download progress" }),
      ).toHaveAttribute("aria-valuenow", "25"),
    );
    const tiny = screen.getByRole("button", { name: "Download Tiny" });
    const accurate = screen.getByRole("button", { name: "Download Accurate" });
    expect(tiny).toBeDisabled();
    expect(accurate).toBeDisabled();
    cohereState = "absent";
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
      expect(screen.queryByRole("radio", { name: "Legacy" })).toBeNull(),
    );
    await waitFor(() => expect(tiny).toBeEnabled());
    expect(accurate).toBeEnabled();
  });

  it("offers the shared Local / Cloud switch with capability rows and direct 1-click download when local speech is available", async () => {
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
        () => speechPickerView(computerId, modelState, "absent"),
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

    expect(screen.getByRole("tab", { name: "Local" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Cloud" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(await screen.findByText("Tiny")).toBeInTheDocument();
    expect(screen.getByText("Accurate")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-quick-speech-model]")).toHaveLength(
      2,
    );
    expect(screen.queryByText("SenseVoice Small (INT8)")).toBeNull();
    expect(
      screen.getByRole("link", { name: "More voice settings" }),
    ).toHaveAttribute("href", "/t/tenant-1/settings/voice");

    const senseRow = document.querySelector(
      '[data-quick-speech-model="sensevoice-small"]',
    ) as HTMLElement;
    expect(senseRow).toBeInTheDocument();
    expect(within(senseRow).getByText("5 languages · 237 MB")).toBeVisible();

    // Clicking Download starts immediately without a pre-download license modal.
    fireEvent.click(
      within(senseRow).getByRole("button", { name: "Download Tiny" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Review model license" }),
    ).not.toBeInTheDocument();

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

    const row = (await screen.findByText("Accurate")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", { name: "Retry Accurate" }),
    );

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", readyPolicy),
    );
    expect(screen.queryByText("Previous attempt failed")).toBeNull();
  });

  it("shows both Listening and Speaking local models for Live Voice and auto-starts once both are ready", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let speechState: "absent" | "idle" = "absent";
    let ttsState: "absent" | "idle" = "absent";
    let speechActivated = false;
    let ttsActivated = false;

    const currentPolicy = (): TeamHubVoiceMediaPolicy => ({
      active_speech_provider: speechActivated ? "local" : "none",
      cascaded_live_supported: speechActivated && ttsActivated,
      live_supported: false,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: speechActivated,
      soniox_key: missing,
      voice_available: true,
      voice_media_supported: speechActivated,
      xai_key: missing,
    });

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
              active: speechActivated,
              commercial_notice: null,
              disk_size_bytes: 941_000_000,
              engine: "qwen3-asr" as const,
              gpu_supported: true,
              id: "qwen3-asr-0.6b",
              language_count: 30,
              languages: ["auto"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "Qwen3-ASR 0.6B",
              quality_rating: "high-multilingual" as const,
              ram_estimate_bytes: 1_200_000_000,
              state: speechState,
              vram_estimate_bytes: 0,
            },
          ],
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          if ((body as { action: string }).action === "download") {
            speechState = "idle";
          }
          return Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          );
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
          models: [
            {
              active: ttsActivated,
              commercial_notice: null,
              default_voice: "Yuewen",
              disk_size_bytes: 210_000_000,
              engine: "moss-tts" as const,
              gpu_supported: true,
              id: "moss-tts-nano-100m",
              language_count: 2,
              languages: ["zh", "en"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "MOSS-TTS Nano",
              quality_rating: "fast-cjk" as const,
              ram_estimate_bytes: 500_000_000,
              state: ttsState,
              voices: [{ id: "Yuewen", language: "zh", name: "Yuewen" }],
              vram_estimate_bytes: 0,
            },
          ],
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions",
        ({ body }) => {
          if ((body as { action: string }).action === "download") {
            ttsState = "idle";
          }
          return Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          );
        },
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        const patch = body as {
          local_model_id?: string;
          tts_model_id?: string;
        };
        if (patch.local_model_id) speechActivated = true;
        if (patch.tts_model_id) ttsActivated = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: computerId,
          local_model_id: speechActivated ? "qwen3-asr-0.6b" : null,
          silence_timeout_seconds: 0,
          speech_provider: "local" as const,
          tts_engine: "local" as const,
          tts_model_id: ttsActivated ? "moss-tts-nano-100m" : null,
          tts_voice: ttsActivated ? "Yuewen" : null,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        currentPolicy(),
      );

    const onReady = vi.fn();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={onReady}
          policy={currentPolicy()}
          providers={["xai", "soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Speech to text")).toBeVisible();
    expect(await screen.findByText("Text to speech")).toBeVisible();

    const speechRow = document.querySelector(
      '[data-quick-speech-model="qwen3-asr-0.6b"]',
    ) as HTMLElement;
    fireEvent.click(
      within(speechRow).getByRole("button", { name: "Download Accurate" }),
    );

    // Listening finishes first: dialog stays open for Speaking and offers dictation shortcut.
    expect(
      await screen.findByRole("button", { name: "Start dictation" }),
    ).toBeVisible();
    expect(onReady).not.toHaveBeenCalled();

    const ttsRow = document.querySelector(
      '[data-quick-tts-model="moss-tts-nano-100m"]',
    ) as HTMLElement;
    fireEvent.click(
      within(ttsRow).getByRole("button", { name: "Download Tiny" }),
    );

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith(
        "soniox",
        expect.objectContaining({ cascaded_live_supported: true }),
      ),
    );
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

    expect(screen.getByRole("tab", { name: "Local" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByRole("link", { name: "More voice settings" }),
    ).toHaveAttribute("href", "/t/tenant-1/settings/voice");

    const row = (await screen.findByText("Tiny")).closest(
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

  it("links to provider settings when preferLocal is set but local speech is unavailable", () => {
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
    expect(screen.queryByRole("tab", { name: "Local" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Voice settings" }),
    ).toHaveAttribute("href", "/t/tenant-1/settings/voice?provider=soniox");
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
    expect(within(dialog).queryByLabelText("Soniox API key")).toBeNull();
    expect(
      within(dialog).getByText(
        "A Soniox API key is already saved. Switch transcription to Soniox to use it now.",
      ),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("link", { name: "Voice settings" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/voice?provider=soniox",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
    expect(settingsUpdates).toEqual([{ speech_provider: "cloud" }]);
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
    expect(
      within(dialog).getByText(
        "This server sets the Soniox key with SONIOX_API_KEY, so it cannot be changed here.",
      ),
    ).toBeVisible();
    expect(
      within(dialog).queryByRole("link", { name: "Voice settings" }),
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

  it("surfaces Use Soniox directly in the multi-provider Cloud card and disables switching while pending", async () => {
    const runtime = createTestTeamHubRuntime();
    const storedInactive: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      local_speech_available: true,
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
    const cloudTab = within(dialog).getByRole("tab", { name: "Cloud" });
    const localTab = within(dialog).getByRole("tab", { name: "Local" });
    fireEvent.click(cloudTab);
    expect(cloudTab).toHaveAttribute("aria-selected", "true");
    expect(
      within(dialog).getByRole("button", { name: "Use Soniox" }),
    ).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() => expect(localTab).toBeDisabled());
    fireEvent.click(localTab);
    expect(cloudTab).toHaveAttribute("aria-selected", "true");

    resolveSwitch!();
    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith("soniox", sonioxSaved),
    );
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

  it("shows Use Soniox immediately in the multi-provider Cloud card even when xAI is also configured", () => {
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
    expect(
      within(dialog).getByRole("button", { name: "Use Soniox" }),
    ).toBeVisible();
    const xaiRow = dialog.querySelector(
      '[data-quick-cloud-provider="xai"]',
    ) as HTMLElement;
    expect(within(xaiRow).getByText("Ready")).toBeVisible();
  });

  it("finishes local quick setup after Listening then Speaking when policy omits cascaded_live_supported", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let speechState: "absent" | "idle" = "absent";
    let ttsState: "absent" | "idle" = "absent";
    let speechActivated = false;
    let ttsActivated = false;

    const currentPolicy = (): TeamHubVoiceMediaPolicy => ({
      active_speech_provider: speechActivated ? "local" : "none",
      live_supported: false,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: speechActivated,
      soniox_key: missing,
      voice_available: true,
      voice_media_supported: speechActivated,
      xai_key: missing,
    });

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
              active: speechActivated,
              commercial_notice: null,
              disk_size_bytes: 941_000_000,
              engine: "qwen3-asr" as const,
              gpu_supported: true,
              id: "qwen3-asr-0.6b",
              language_count: 30,
              languages: ["auto"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "Qwen3-ASR 0.6B",
              quality_rating: "high-multilingual" as const,
              ram_estimate_bytes: 1_200_000_000,
              state: speechState,
              vram_estimate_bytes: 0,
            },
          ],
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          if ((body as { action: string }).action === "download") {
            speechState = "idle";
          }
          return Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          );
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
          models: [
            {
              active: ttsActivated,
              commercial_notice: null,
              default_voice: "Yuewen",
              disk_size_bytes: 210_000_000,
              engine: "moss-tts" as const,
              gpu_supported: true,
              id: "moss-tts-nano-100m",
              language_count: 2,
              languages: ["zh", "en"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "MOSS-TTS Nano",
              quality_rating: "fast-cjk" as const,
              ram_estimate_bytes: 500_000_000,
              state: ttsState,
              voices: [{ id: "Yuewen", language: "zh", name: "Yuewen" }],
              vram_estimate_bytes: 0,
            },
          ],
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions",
        ({ body }) => {
          if ((body as { action: string }).action === "download") {
            ttsState = "idle";
          }
          return Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          );
        },
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        const patch = body as {
          local_model_id?: string;
          tts_model_id?: string;
        };
        if (patch.local_model_id) speechActivated = true;
        if (patch.tts_model_id) ttsActivated = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: computerId,
          local_model_id: speechActivated ? "qwen3-asr-0.6b" : null,
          silence_timeout_seconds: 0,
          speech_provider: "local" as const,
          tts_engine: "local" as const,
          tts_model_id: ttsActivated ? "moss-tts-nano-100m" : null,
          tts_voice: ttsActivated ? "Yuewen" : null,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        currentPolicy(),
      );

    const onReady = vi.fn();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={onReady}
          policy={currentPolicy()}
          providers={["xai", "soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Speech to text")).toBeVisible();
    expect(await screen.findByText("Text to speech")).toBeVisible();

    const speechRow = document.querySelector(
      '[data-quick-speech-model="qwen3-asr-0.6b"]',
    ) as HTMLElement;
    fireEvent.click(
      within(speechRow).getByRole("button", { name: "Download Accurate" }),
    );

    expect(
      await screen.findByRole("button", { name: "Start dictation" }),
    ).toBeVisible();
    expect(onReady).not.toHaveBeenCalled();

    const ttsRow = document.querySelector(
      '[data-quick-tts-model="moss-tts-nano-100m"]',
    ) as HTMLElement;
    fireEvent.click(
      within(ttsRow).getByRole("button", { name: "Download Tiny" }),
    );

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith(
        "soniox",
        expect.objectContaining({
          active_speech_provider: "local",
          voice_media_supported: true,
        }),
      ),
    );
  });

  it("finishes local quick setup after Speaking then Listening when policy omits cascaded_live_supported", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let speechActivated = false;
    let ttsActivated = false;

    const currentPolicy = (): TeamHubVoiceMediaPolicy => ({
      active_speech_provider: speechActivated ? "local" : "none",
      live_supported: false,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: speechActivated,
      soniox_key: missing,
      voice_available: true,
      voice_media_supported: speechActivated,
      xai_key: missing,
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        local_model_id: null,
        silence_timeout_seconds: 0,
        speech_provider: "auto" as const,
        tts_engine: "system" as const,
        tts_model_id: null,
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
              active: speechActivated,
              commercial_notice: null,
              disk_size_bytes: 941_000_000,
              engine: "qwen3-asr" as const,
              gpu_supported: true,
              id: "qwen3-asr-0.6b",
              language_count: 30,
              languages: ["auto"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "Qwen3-ASR 0.6B",
              quality_rating: "high-multilingual" as const,
              ram_estimate_bytes: 1_200_000_000,
              state: "idle" as const,
              vram_estimate_bytes: 0,
            },
          ],
          viewer_is_owner: true,
        }),
      )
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
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
          models: [
            {
              active: ttsActivated,
              commercial_notice: null,
              default_voice: "Yuewen",
              disk_size_bytes: 210_000_000,
              engine: "moss-tts" as const,
              gpu_supported: true,
              id: "moss-tts-nano-100m",
              language_count: 2,
              languages: ["zh", "en"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "MOSS-TTS Nano",
              quality_rating: "fast-cjk" as const,
              ram_estimate_bytes: 500_000_000,
              state: "idle" as const,
              voices: [{ id: "Yuewen", language: "zh", name: "Yuewen" }],
              vram_estimate_bytes: 0,
            },
          ],
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions",
        ({ body }) =>
          Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
            },
            { status: 202 },
          ),
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        const patch = body as {
          local_model_id?: string;
          tts_model_id?: string;
        };
        if (patch.local_model_id) speechActivated = true;
        if (patch.tts_model_id) ttsActivated = true;
        return {
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: computerId,
          local_model_id: speechActivated ? "qwen3-asr-0.6b" : null,
          silence_timeout_seconds: 0,
          speech_provider: "local" as const,
          tts_engine: ttsActivated ? ("local" as const) : ("system" as const),
          tts_model_id: ttsActivated ? "moss-tts-nano-100m" : null,
          tts_voice: ttsActivated ? "Yuewen" : null,
          use_gpu: true,
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        currentPolicy(),
      );

    const onReady = vi.fn();
    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={onReady}
          policy={currentPolicy()}
          providers={["xai", "soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Speech to text")).toBeVisible();
    expect(await screen.findByText("Text to speech")).toBeVisible();

    const ttsRow = document.querySelector(
      '[data-quick-tts-model="moss-tts-nano-100m"]',
    ) as HTMLElement;
    fireEvent.click(within(ttsRow).getByRole("button", { name: "Use model" }));

    await waitFor(() =>
      expect(
        within(ttsRow).queryByRole("button", { name: "Use model" }),
      ).toBeNull(),
    );
    expect(onReady).not.toHaveBeenCalled();

    const speechRow = document.querySelector(
      '[data-quick-speech-model="qwen3-asr-0.6b"]',
    ) as HTMLElement;
    fireEvent.click(
      within(speechRow).getByRole("button", { name: "Use model" }),
    );

    await waitFor(() =>
      expect(onReady).toHaveBeenCalledWith(
        "soniox",
        expect.objectContaining({
          active_speech_provider: "local",
          voice_media_supported: true,
        }),
      ),
    );
  });

  it("keeps showing downloading progress after 202 Accepted and clears enabling state if cancelled elsewhere", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let modelState: "absent" | "downloading" = "absent";
    let observedAt = "2026-12-01T10:00:00Z";
    const localPolicy: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
    };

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
              commercial_notice: null,
              disk_size_bytes: 248_512_512,
              download:
                modelState === "downloading"
                  ? {
                      bytes_per_second: 5_000_000,
                      done_bytes: 62_000_000,
                      eta_seconds: 37,
                      source: "Hugging Face",
                      step: "download",
                      total_bytes: 248_512_512,
                    }
                  : undefined,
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
              state: modelState,
              vram_estimate_bytes: 0,
            },
            {
              active: false,
              commercial_notice: null,
              disk_size_bytes: 941_000_000,
              engine: "qwen3-asr" as const,
              gpu_supported: true,
              id: "qwen3-asr-0.6b",
              language_count: 30,
              languages: ["auto"],
              license: "Apache-2.0",
              license_url: "https://example.com/apache",
              name: "Qwen3-ASR 0.6B",
              quality_rating: "high-multilingual" as const,
              ram_estimate_bytes: 1_200_000_000,
              state: "absent" as const,
              vram_estimate_bytes: 0,
            },
          ],
          observed_at: observedAt,
          viewer_is_owner: true,
        }),
      )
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
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <VoiceKeyDialog
              onClose={() => undefined}
              onReady={() => undefined}
              policy={localPolicy}
              providers={["soniox"]}
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const tinyRow = (await screen.findByText("Tiny")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;
    const accurateRow = screen
      .getByText("Accurate")
      .closest("[data-quick-speech-model]") as HTMLElement;

    fireEvent.click(
      within(tinyRow).getByRole("button", { name: "Download Tiny" }),
    );

    // Wait for POST 202 and its invalidated GET refetch (still state: "absent").
    await waitFor(() =>
      expect(
        runtime.server.requestsTo(
          "GET",
          "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );

    // Row must stay in Downloading with Cancel + progress bar instead of flashing back to disabled Download.
    expect(
      within(tinyRow).getByRole("button", { name: "Cancel Tiny" }),
    ).toBeVisible();
    expect(within(tinyRow).getByRole("progressbar")).toBeVisible();
    expect(
      within(tinyRow).queryByRole("button", { name: "Download Tiny" }),
    ).toBeNull();
    expect(
      within(accurateRow).getByRole("button", { name: "Download Accurate" }),
    ).toBeDisabled();

    // Daemon reports downloading progress.
    modelState = "downloading";
    observedAt = "2026-12-01T10:00:02Z";
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() =>
      expect(within(tinyRow).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "25",
      ),
    );

    // Another tab cancels the download, returning the model to absent.
    modelState = "absent";
    observedAt = "2026-12-01T10:00:04Z";
    await act(async () => {
      await queryClient.invalidateQueries();
    });

    await waitFor(() =>
      expect(
        within(tinyRow).getByRole("button", { name: "Download Tiny" }),
      ).toBeEnabled(),
    );
    expect(
      within(accurateRow).getByRole("button", { name: "Download Accurate" }),
    ).toBeEnabled();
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

    const qwenRow = (await screen.findByText("Accurate")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;
    const senseRow = screen
      .getByText("Tiny")
      .closest("[data-quick-speech-model]") as HTMLElement;

    expect(within(qwenRow).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "15",
    );

    // Mid-download verify drops to 8 MiB with huggingface source: bar must hold 15% in verify step.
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
        qwenRow.querySelector('[data-download-step="verify"]'),
      ).not.toBeNull(),
    );
    expect(within(qwenRow).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "15",
    );

    // Cancelling Tiny must only disable Tiny's Cancel button, not Accurate's.
    fireEvent.click(
      within(senseRow).getByRole("button", { name: "Cancel Tiny" }),
    );
    await waitFor(() =>
      expect(cancelRequests).toContainEqual({
        action: "cancel",
        model_id: "sensevoice-small",
      }),
    );
    expect(
      within(senseRow).getByRole("button", { name: "Cancel Tiny" }),
    ).toBeDisabled();
    expect(
      within(qwenRow).getByRole("button", { name: "Cancel Accurate" }),
    ).toBeEnabled();
  });

  it("keeps the disabled loading Cancel button while cancelling a pre-progress download", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    let resolveCancel: (() => void) | undefined;
    const localPolicy: TeamHubVoiceMediaPolicy = {
      ...noKeys,
      active_speech_provider: "none",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
    };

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
              state: "absent" as const,
              vram_estimate_bytes: 0,
            },
          ],
          observed_at: "2026-12-01T10:00:00Z",
          viewer_is_owner: true,
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "cancel") {
            return new Promise((resolve) => {
              resolveCancel = () =>
                resolve(
                  Response.json(
                    { action: "cancel", computer_id: computerId },
                    { status: 202 },
                  ),
                );
            });
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        },
      );

    renderWithRuntime(
      runtime,
      <MemoryRouter>
        <VoiceKeyDialog
          onClose={() => undefined}
          onReady={() => undefined}
          policy={localPolicy}
          providers={["soniox"]}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    const tinyRow = (await screen.findByText("Tiny")).closest(
      "[data-quick-speech-model]",
    ) as HTMLElement;

    fireEvent.click(
      within(tinyRow).getByRole("button", { name: "Download Tiny" }),
    );
    const cancelButton = await within(tinyRow).findByRole("button", {
      name: "Cancel Tiny",
    });

    // Cancel while snapshot is still state: "absent" (pre-progress): must keep disabled Cancel, not fall back to Download.
    fireEvent.click(cancelButton);
    await waitFor(() => expect(resolveCancel).toBeDefined());
    expect(within(tinyRow).getByText("Cancelling…")).toBeVisible();
    expect(
      within(tinyRow).getByRole("button", { name: "Cancel Tiny" }),
    ).toBeDisabled();
    expect(
      within(tinyRow).queryByRole("button", { name: "Download Tiny" }),
    ).toBeNull();

    resolveCancel!();
  });
});
