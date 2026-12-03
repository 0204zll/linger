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
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "@/features/rooms/voice-control/voice-control-context";
import { deviceStorageKey } from "@/features/rooms/voice-control/voice-control-storage";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { VoiceSettingsPage } from "./voice-settings-page";
import { resolveSpeechComputer } from "./voice-settings-queries";

const audioMeter = vi.hoisted(() => ({
  dispose: vi.fn(),
  listener: undefined as ((level: number) => void) | undefined,
}));

vi.mock("@/features/rooms/chat/voice-mode/voice-media-room", () => ({
  observeAudioLevel: (
    _track: MediaStreamTrack,
    update: (level: number) => void,
  ) => {
    audioMeter.listener = update;
    return audioMeter.dispose;
  },
}));

const tenantId = "tenant-northstar";
const computerId = "comp-studio";
const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localSpeechActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";

function senseVoiceModel(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: false,
    commercial_notice:
      "Custom license (FunASR MODEL_LICENSE v1.1); user opt-in download only.",
    disk_size_bytes: 248_512_512,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "sensevoice-small",
    language_count: 5,
    languages: ["zh", "en", "ja", "ko", "yue"],
    license: "FunASR-MODEL-LICENSE-1.1",
    license_url:
      "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
    name: "SenseVoice Small (INT8)",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 629_145_600,
    state: "absent",
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function whisperModel(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: true,
    commercial_notice: null,
    disk_size_bytes: 601_882_624,
    engine: "whisper.cpp",
    gpu_supported: true,
    id: "whisper-large-v3-turbo",
    language_count: 99,
    languages: ["auto"],
    license: "MIT",
    license_url:
      "https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/LICENSE",
    name: "Whisper Large v3 Turbo (Q5_0)",
    quality_rating: "high-multilingual",
    ram_estimate_bytes: 1_288_490_188,
    state: "loaded",
    vram_estimate_bytes: 1_073_741_824,
    ...overrides,
  };
}

function speechView(
  overrides: Partial<TeamHubLocalSpeechView> = {},
): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio Mac",
      status: "online",
    },
    config: {
      keep_loaded_seconds: 900,
      language: "auto",
      model_id: "whisper-large-v3-turbo",
      use_gpu: true,
    },
    models: [senseVoiceModel(), whisperModel()],
    observed_at: "2026-11-26T13:20:00Z",
    runtime: {
      active_model: "whisper-large-v3-turbo",
      active_sessions: 0,
      effective_device: "metal",
      engine: "whisper.cpp",
      fallback_detail: null,
      idle_remaining_seconds: 850,
      keep_loaded_seconds: 900,
      ram_used_bytes: 800_000_000,
      requested_device: "gpu",
      running: true,
      state: "loaded",
      vram_used_bytes: 900_000_000,
    },
    tool_version: "0.1.0.dev60",
    viewer_is_owner: true,
    ...overrides,
  };
}

interface Fixture {
  actions: unknown[];
  policy: TeamHubVoiceMediaPolicy;
  runtime: TestTeamHubRuntime;
  settings: TeamHubVoiceSettings;
  settingsUpdates: unknown[];
  view: TeamHubLocalSpeechView;
}

function setupFixture(options?: {
  policy?: Partial<TeamHubVoiceMediaPolicy>;
  settings?: Partial<TeamHubVoiceSettings>;
  view?: Partial<TeamHubLocalSpeechView>;
}): Fixture {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  const view = speechView(options?.view);
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];
  const fixture: Fixture = {
    actions: [],
    policy: {
      active_speech_provider: "local",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
      soniox_key: { can_save: true, source: "none" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: { can_save: true, source: "none" },
      ...options?.policy,
    },
    runtime,
    settings: {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: view.computer.computer_id,
      local_model_id: "whisper-large-v3-turbo",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      use_gpu: true,
      ...options?.settings,
    },
    settingsUpdates: [],
    view,
  };

  runtime.server
    .on("GET", voicePolicyPath, () => fixture.policy)
    .on("GET", voiceSettingsPath, () => fixture.settings)
    .on("PUT", voiceSettingsPath, ({ body }) => {
      fixture.settingsUpdates.push(body);
      fixture.settings = {
        ...fixture.settings,
        ...(body as Partial<TeamHubVoiceSettings>),
      };
      return fixture.settings;
    })
    .on("GET", localSpeechPath, () => fixture.view)
    .on("POST", localSpeechActionPath, ({ body }) => {
      fixture.actions.push(body);
      const action = (body as { action: string; model_id?: string }).action;
      return Response.json(
        {
          action,
          computer_id: fixture.view.computer.computer_id,
          model_id: (body as { model_id?: string }).model_id,
        },
        { status: 202 },
      );
    });

  return fixture;
}

function renderVoicePage(
  fixture: Fixture,
  options?: {
    initialEntry?: string;
    voiceControl?: VoiceControlContextValue | null;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture.runtime}>
          <TeamHubEventSync />
          <VoiceControlContext value={options?.voiceControl ?? null}>
            <MemoryRouter
              initialEntries={[
                options?.initialEntry ?? `/t/${tenantId}/settings/voice`,
              ]}
            >
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
                <Route
                  element={<div>Computers page</div>}
                  path="/t/:tenantId/settings/computers"
                />
              </Routes>
            </MemoryRouter>
          </VoiceControlContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  window.localStorage.clear();
  audioMeter.listener = undefined;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: undefined,
  });
});

describe("VoiceSettingsPage", () => {
  it("renders local speech models and Soniox Cloud together without provider tabs, with GPU badge and license details", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    expect(await screen.findByText("SenseVoice Small")).toBeInTheDocument();
    expect(screen.getByText("Whisper Large v3 Turbo")).toBeInTheDocument();
    expect(screen.getByText("Cloud dictation (Soniox)")).toBeInTheDocument();
    // Without a Soniox key, Soniox Cloud appears after the local models in the same card.
    const rows = Array.from(
      document.querySelectorAll("[data-speech-model]"),
    ).map((el) => el.getAttribute("data-speech-model"));
    expect(rows).toEqual([
      "sensevoice-small",
      "whisper-large-v3-turbo",
      "soniox-cloud",
    ]);
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByText("GPU · Metal")).not.toBeInTheDocument();

    const senseRow = document.querySelector(
      '[data-speech-model="sensevoice-small"]',
    ) as HTMLElement;
    const whisperRow = document.querySelector(
      '[data-speech-model="whisper-large-v3-turbo"]',
    ) as HTMLElement;
    const cloudRow = document.querySelector(
      '[data-speech-model="soniox-cloud"]',
    ) as HTMLElement;
    expect(within(whisperRow).getByText("GPU")).toBeInTheDocument();
    expect(
      senseRow.querySelector('[data-brand="sensevoice"]'),
    ).toBeInTheDocument();
    expect(
      whisperRow.querySelector('[data-brand="openai"]'),
    ).toBeInTheDocument();

    // Expanding SenseVoice reveals the unified spec grid, metadata row, license link, and source footer.
    fireEvent.click(screen.getByRole("button", { name: "SenseVoice Small" }));
    expect(within(senseRow).getByText("234M")).toBeInTheDocument();
    expect(within(senseRow).getByText("600 MB")).toBeInTheDocument();
    expect(within(senseRow).getByText("5 languages")).toBeInTheDocument();
    expect(within(senseRow).getByText("FunAudioLLM")).toBeInTheDocument();
    expect(within(senseRow).queryByText("sherpa-onnx")).toBeNull();
    expect(within(senseRow).getByText("CPU only")).toBeInTheDocument();
    expect(within(senseRow).getByText("INT8")).toBeInTheDocument();
    expect(within(senseRow).getByText("Speech")).toBeInTheDocument();
    const senseSourceLink = within(senseRow).getByRole("link", {
      name: /huggingface\.co\/FunAudioLLM\/SenseVoiceSmall/u,
    });
    expect(senseSourceLink).toHaveAttribute(
      "href",
      "https://huggingface.co/FunAudioLLM/SenseVoiceSmall",
    );
    const licenseLink = within(senseRow).getByRole("link", {
      name: /FunASR MODEL_LICENSE v1\.1/u,
    });
    expect(licenseLink).toHaveAttribute(
      "href",
      "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
    );
    expect(licenseLink).toHaveAttribute("target", "_blank");
    expect(
      within(senseRow).getByText(/Custom license — opt-in download/u),
    ).toBeInTheDocument();

    // Expanding Whisper reveals its publisher, engine, GPU/CPU support, MIT license, and Q5_0 tag.
    fireEvent.click(
      screen.getByRole("button", { name: "Whisper Large v3 Turbo" }),
    );
    expect(within(whisperRow).getByText("809M")).toBeInTheDocument();
    expect(within(whisperRow).getByText("~99 languages")).toBeInTheDocument();
    expect(within(whisperRow).getByText("OpenAI")).toBeInTheDocument();
    expect(within(whisperRow).queryByText("whisper.cpp")).toBeNull();
    expect(within(whisperRow).getByText("GPU / CPU")).toBeInTheDocument();
    expect(within(whisperRow).getByText("Q5_0")).toBeInTheDocument();
    expect(
      within(whisperRow).getByRole("link", { name: /MIT/u }),
    ).toHaveAttribute(
      "href",
      "https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/LICENSE",
    );
    expect(
      within(whisperRow).getByRole("link", {
        name: /huggingface\.co\/openai\/whisper-large-v3-turbo/u,
      }),
    ).toHaveAttribute(
      "href",
      "https://huggingface.co/openai/whisper-large-v3-turbo",
    );

    // Expanding Cloud dictation (Soniox) reveals the matching 3-part cloud spec grid and console link.
    fireEvent.click(
      screen.getByRole("button", { name: "Cloud dictation (Soniox)" }),
    );
    expect(within(cloudRow).getByText("Cloud API")).toBeInTheDocument();
    expect(within(cloudRow).getAllByText("Diarization")).toHaveLength(2);
    expect(within(cloudRow).getByText("0 MB")).toBeInTheDocument();
    expect(within(cloudRow).getByText("60+ languages")).toBeInTheDocument();
    expect(
      within(cloudRow).getByRole("link", { name: /console\.soniox\.com/u }),
    ).toHaveAttribute("href", "https://console.soniox.com/");
  });

  it("executes Download, Cancel, Use, and confirmed Delete actions on speech models", async () => {
    const fixture = setupFixture({
      settings: {
        local_model_id: undefined,
      },
      view: {
        models: [
          senseVoiceModel({ state: "absent" }),
          whisperModel({ active: false, state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);

    // Download SenseVoice (custom license opens pre-download review dialog first)
    const senseRow = (await screen.findByText("SenseVoice Small")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Download SenseVoice Small",
      }),
    );
    const licenseDialog = await screen.findByRole("dialog");
    expect(
      within(licenseDialog).getByText("Review model license"),
    ).toBeInTheDocument();
    expect(
      within(licenseDialog).getByRole("link", {
        name: /View FunASR MODEL_LICENSE v1\.1/u,
      }),
    ).toHaveAttribute(
      "href",
      "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
    );
    expect(fixture.actions).toEqual([]);
    fireEvent.click(
      within(licenseDialog).getByRole("button", { name: "Agree & download" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: false,
        model_id: "sensevoice-small",
      }),
    );

    // Live local-speech invalidation updates row to downloading + Cancel
    fixture.view = speechView({
      models: [
        senseVoiceModel({
          download: {
            bytes_per_second: 12_582_912,
            done_bytes: 124_256_256,
            step: "download",
            total_bytes: 248_512_512,
          },
          state: "downloading",
        }),
        whisperModel({ active: false, state: "idle" }),
      ],
      observed_at: "2026-11-26T13:20:05Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-speech",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    const progress = await within(senseRow).findByRole("progressbar", {
      name: /SenseVoice Small download progress/u,
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );

    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Cancel SenseVoice Small",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "sensevoice-small",
      }),
    );

    // Use Whisper (idle -> saves voice-settings + configure + background load prewarm)
    const whisperRow = screen
      .getByText("Whisper Large v3 Turbo")
      .closest("[data-speech-model]") as HTMLElement;
    fireEvent.click(
      within(whisperRow).getByRole("button", {
        name: "Use Whisper Large v3 Turbo",
      }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "local",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "load",
        model_id: "whisper-large-v3-turbo",
        use_gpu: true,
      }),
    );

    // Remove from Computer lives inside the expanded panel and requires ModalDialog confirmation.
    fireEvent.click(
      within(whisperRow).getByRole("button", {
        name: "Whisper Large v3 Turbo",
      }),
    );
    fireEvent.click(
      within(whisperRow).getByRole("button", {
        name: /Remove from Computer Whisper Large v3 Turbo/u,
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Delete dictation model?"),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "remove",
        model_id: "whisper-large-v3-turbo",
      }),
    );
  });

  it("shows localized GPU fallback notice banner when use_gpu is true and fallback_reason is set", async () => {
    const fixture = setupFixture({
      settings: { use_gpu: true },
      view: {
        runtime: {
          ...speechView().runtime!,
          effective_device: "cpu",
          fallback_reason: "yielded_to_llm",
          requested_device: "gpu",
        },
      },
    });
    renderVoicePage(fixture);

    expect(
      await screen.findByText(
        /yielded GPU memory to the active local chat model and is running on CPU/u,
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("CPU").length).toBeGreaterThanOrEqual(1);
  });

  it("persists Language and Use GPU and forwards configure without an Advanced section", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    await screen.findByText("Whisper Large v3 Turbo");
    expect(
      screen.queryByRole("heading", { name: "Advanced" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Keep model loaded" }),
    ).not.toBeInTheDocument();

    // Toggle Use GPU off (defaults to on)
    const speechReadsBefore = fixture.runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;
    const gpuSwitch = screen.getByRole("switch", { name: "Use GPU" });
    expect(gpuSwitch).toBeChecked();
    fireEvent.click(gpuSwitch);
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ use_gpu: false }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual(
        expect.objectContaining({
          action: "configure",
          use_gpu: false,
        }),
      ),
    );
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThan(speechReadsBefore),
    );

    // Change Dictation language to Japanese
    fireEvent.click(
      screen.getByRole("combobox", { name: "Dictation language" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Japanese" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ language: "ja" }),
    );
  });

  it("keeps microphone selection strictly in localStorage and runs clash-safe Test with full cleanup", async () => {
    const trackStop = vi.fn();
    const fakeStream = {
      getAudioTracks: () => [{ stop: trackStop }],
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;

    const getUserMedia = vi.fn(async () => fakeStream);
    const enumerateDevices = vi.fn(async () => [
      {
        deviceId: "mic-usb",
        groupId: "grp-1",
        kind: "audioinput",
        label: "USB Studio Mic",
      },
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        enumerateDevices,
        getUserMedia,
        removeEventListener: vi.fn(),
      },
    });

    const fixture = setupFixture();
    const { unmount } = renderVoicePage(fixture);

    await screen.findByText("Whisper Large v3 Turbo");

    // Select USB mic -> stored in localStorage, NEVER sent to voice-settings API.
    fireEvent.click(screen.getByRole("combobox", { name: "Microphone" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "USB Studio Mic" }),
    );
    await waitFor(() =>
      expect(window.localStorage.getItem(deviceStorageKey(tenantId))).toContain(
        "mic-usb",
      ),
    );
    expect(fixture.settingsUpdates).toEqual([]);

    // Click Test -> opens getUserMedia, drives level meter, stops cleanly on unmount.
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("button", { name: "Stop test" }),
    ).toBeInTheDocument();

    act(() => {
      audioMeter.listener?.(0.64);
    });
    expect(
      screen.getByRole("meter", { name: "Microphone input level" }),
    ).toHaveAttribute("aria-valuenow", "64");

    unmount();
    expect(audioMeter.dispose).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
  });

  it("disables microphone Test with an explanatory hint while a recording is active", async () => {
    const fixture = setupFixture();
    const activeRecordingControl = {
      captureState: {
        capture: { id: "cap-1" },
        status: "recording",
      },
      composerMicrophoneActive: false,
      devices: [],
      listenerStatus: "listening",
      selectedDeviceId: "",
    } as unknown as VoiceControlContextValue;

    renderVoicePage(fixture, { voiceControl: activeRecordingControl });
    await screen.findByText("Whisper Large v3 Turbo");

    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
    expect(
      screen.getByText(/Microphone is currently in use/u),
    ).toBeInTheDocument();
  });

  it("shows offline computer notice alongside Soniox Cloud without needing a tab switch", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        local_speech_available: false,
        local_speech_ready: false,
      },
      view: {
        available: false,
        computer: {
          computer_id: computerId,
          display_name: "Studio Mac",
          status: "offline",
        },
        models: [],
      },
    });
    renderVoicePage(fixture);

    expect(
      await screen.findByText("Studio Mac is offline"),
    ).toBeInTheDocument();
    expect(screen.getByText("Cloud dictation (Soniox)")).toBeInTheDocument();
  });

  it("shows only the cloud parts, without reading Computers, when the deployment does not offer local speech", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        local_speech_available: false,
        local_speech_enabled: false,
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" },
      },
      // A row saved while local speech was on still says local.
      settings: { speech_provider: "local" },
    });
    let speechReads = 0;
    fixture.runtime.server.on("GET", localSpeechPath, () => {
      speechReads += 1;
      return fixture.view;
    });
    renderVoicePage(fixture, {
      initialEntry: `/t/${tenantId}/settings/voice`,
    });

    expect(
      await screen.findByText("Cloud dictation (Soniox)"),
    ).toBeInTheDocument();
    expect(screen.getAllByText("In use")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Cloud dictation (Soniox)" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("heading", { level: 1, name: "Voice" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Spoken language for dictation and transcription."),
    ).toBeInTheDocument();
    expect(document.getElementById("local-hardware")).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Stop after silence" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("tab", { name: /On this computer/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Use GPU" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Keep model loaded" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Use On this computer" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("SenseVoice Small")).toBeNull();
    expect(speechReads).toBe(0);
  });

  it("prefers an online Computer consistently over an offline configured Computer unless explicitly picked", () => {
    const runtime = createTestTeamHubRuntime();
    const base = runtime.seed.localComputers[0]!;
    const offlineConfigured = {
      ...base,
      computer_id: "comp-offline",
      display_name: "Offline Mac",
      status: "offline" as const,
    };
    const onlineSecondary = {
      ...base,
      computer_id: "comp-online",
      display_name: "Online Studio",
      status: "online" as const,
    };

    expect(
      resolveSpeechComputer({
        computers: [offlineConfigured, onlineSecondary],
        configuredComputerId: "comp-offline",
      })?.computer_id,
    ).toBe("comp-online");

    expect(
      resolveSpeechComputer({
        computers: [offlineConfigured, onlineSecondary],
        configuredComputerId: "comp-offline",
        selectedComputerId: "comp-offline",
      })?.computer_id,
    ).toBe("comp-offline");

    expect(
      resolveSpeechComputer({
        computers: [offlineConfigured],
        configuredComputerId: "comp-offline",
      })?.computer_id,
    ).toBe("comp-offline");
  });

  it("shows Use button for downloaded local models while Soniox Cloud is still active, and clears selection on delete", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        soniox_key: { can_save: true, source: "stored" },
        voice_available: true,
        voice_media_supported: true,
      },
      settings: {
        local_computer_id: undefined,
        local_model_id: undefined,
        speech_provider: "auto",
      },
      view: {
        models: [
          senseVoiceModel({ active: true, state: "idle" }),
          whisperModel({ active: false, state: "loaded" }),
        ],
      },
    });

    renderVoicePage(fixture, {
      initialEntry: `/t/${tenantId}/settings/voice`,
    });

    const svCard = (await screen.findByText("SenseVoice Small")).closest(
      "[data-speech-model='sensevoice-small']",
    ) as HTMLElement;
    const whCard = screen
      .getByText("Whisper Large v3 Turbo")
      .closest("[data-speech-model='whisper-large-v3-turbo']") as HTMLElement;

    // With a Soniox key configured, Soniox Cloud appears first in the same unified list.
    const rows = Array.from(
      document.querySelectorAll("[data-speech-model]"),
    ).map((el) => el.getAttribute("data-speech-model"));
    expect(rows).toEqual([
      "soniox-cloud",
      "sensevoice-small",
      "whisper-large-v3-turbo",
    ]);

    // Neither model is marked In use while Soniox Cloud is active; both offer Use.
    expect(within(svCard).queryByText("In use")).toBeNull();
    expect(within(whCard).queryByText("In use")).toBeNull();
    expect(
      within(svCard).getByRole("button", {
        name: "Use SenseVoice Small",
      }),
    ).toBeInTheDocument();
    expect(
      within(whCard).getByRole("button", {
        name: "Use Whisper Large v3 Turbo",
      }),
    ).toBeInTheDocument();

    // Selecting SenseVoice explicitly switches speech_provider to local and sets local_model_id.
    fixture.policy = {
      ...fixture.policy,
      active_speech_provider: "local",
    };
    fireEvent.click(
      within(svCard).getByRole("button", {
        name: "Use SenseVoice Small",
      }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      }),
    );

    // Deleting the active model clears local_model_id and resets speech_provider to auto.
    fireEvent.click(
      within(svCard).getByRole("button", {
        name: "SenseVoice Small",
      }),
    );
    fireEvent.click(
      within(svCard).getByRole("button", {
        name: "Remove from Computer SenseVoice Small",
      }),
    );
    const confirmDelete = await screen.findByRole("button", {
      name: "Delete",
    });
    fireEvent.click(confirmDelete);
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_model_id: "",
        speech_provider: "auto",
      }),
    );
  });

  it("preserves Soniox key saved notice when row moves to top and collapses editing on header click", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "local",
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        soniox_key: { can_save: true, source: "none" },
      },
    });
    fixture.runtime.server.on(
      "PUT",
      "/v0/voice-provider-keys/{provider}",
      () => {
        fixture.policy = {
          ...fixture.policy,
          soniox_key: { can_save: true, source: "stored" },
        };
        return { ok: true };
      },
    );

    renderVoicePage(fixture);

    await screen.findByText("SenseVoice Small");
    const cloudRow = screen
      .getByText("Cloud dictation (Soniox)")
      .closest("[data-speech-model='soniox-cloud']") as HTMLElement;
    fireEvent.click(within(cloudRow).getByRole("button", { name: "Add key" }));
    fireEvent.change(within(cloudRow).getByLabelText("Soniox API key"), {
      target: { value: "soniox-test-key" },
    });
    fireEvent.click(within(cloudRow).getByRole("button", { name: "Save key" }));

    // Row moved from trailing to leading position, and the confirmation stays visible.
    expect(await screen.findByText("Soniox key saved.")).toBeInTheDocument();
    const rowsAfterSave = Array.from(
      document.querySelectorAll("[data-speech-model]"),
    ).map((el) => el.getAttribute("data-speech-model"));
    expect(rowsAfterSave[0]).toBe("soniox-cloud");

    // Clicking Replace key enters edit mode, and clicking the row header collapses it cleanly.
    const movedCloudRow = document.querySelector(
      "[data-speech-model='soniox-cloud']",
    ) as HTMLElement;
    fireEvent.click(
      within(movedCloudRow).getByRole("button", { name: "Replace key" }),
    );
    expect(
      within(movedCloudRow).getByLabelText("Soniox API key"),
    ).toBeInTheDocument();
    const headerToggle = within(movedCloudRow)
      .getByText("Cloud dictation (Soniox)")
      .closest("button") as HTMLButtonElement;
    fireEvent.click(headerToggle);
    expect(headerToggle).toHaveAttribute("aria-expanded", "false");
  });

  it("forwards Use GPU to local TTS configure but keeps Dictation language strictly scoped to dictation", async () => {
    const localTtsPath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
    const localTtsActionPath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";
    const ttsActions: unknown[] = [];

    const fixture = setupFixture({
      settings: {
        tts_engine: "local",
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "vivian",
        use_gpu: true,
      },
    });
    fixture.runtime.server
      .on("GET", localTtsPath, () => ({
        available: true,
        computer: {
          computer_id: computerId,
          display_name: "Studio Mac",
          status: "online" as const,
        },
        config: {
          keep_loaded_seconds: 600,
          language: "auto",
          model_id: "qwen3-tts-0.6b-customvoice",
          response_format: "wav" as const,
          speed: 1,
          use_gpu: true,
          voice: "vivian",
        },
        models: [
          {
            active: true,
            default_voice: "vivian",
            disk_size_bytes: 1_213_328_261,
            engine: "speech.cpp",
            gpu_supported: true,
            id: "qwen3-tts-0.6b-customvoice",
            language_count: 10,
            languages: ["zh", "en", "ja", "ko"],
            license: "Apache-2.0",
            license_url: "https://www.apache.org/licenses/LICENSE-2.0",
            name: "Qwen3-TTS 0.6B",
            opt_in_only: false,
            ram_estimate_bytes: 1_500_000_000,
            sample_rate: 24_000,
            state: "idle" as const,
            streaming: true,
            supports_clone: false,
            voice_count: 1,
            voices: [
              {
                gender: "female",
                id: "vivian",
                language: "zh",
                name: "Vivian",
              },
            ],
            vram_estimate_bytes: 1_213_328_261,
          },
        ],
        observed_at: "2026-12-01T12:00:00Z",
        viewer_is_owner: true,
      }))
      .on("POST", localTtsActionPath, ({ body }) => {
        ttsActions.push(body);
        const parsed = body as { action: string; model_id?: string };
        return Response.json(
          {
            action: parsed.action,
            computer_id: computerId,
            model_id: parsed.model_id,
          },
          { status: 202 },
        );
      });

    renderVoicePage(fixture);
    await screen.findByText("Whisper Large v3 Turbo");
    const ttsSection = await screen.findByRole("region", {
      name: "Read aloud",
    });
    await within(ttsSection).findByText("Qwen3-TTS 0.6B");

    // Toggle Use GPU off (shared hardware bar) -> forwards configure to both local speech and local TTS
    // without leaking dictation language into local TTS.
    const ttsReadsBefore = fixture.runtime.server.requestsTo(
      "GET",
      localTtsPath,
    ).length;
    fireEvent.click(screen.getByRole("switch", { name: "Use GPU" }));
    await waitFor(() =>
      expect(ttsActions).toContainEqual(
        expect.objectContaining({
          action: "configure",
          model_id: "qwen3-tts-0.6b-customvoice",
          use_gpu: false,
        }),
      ),
    );
    expect(ttsActions.at(-1)).not.toHaveProperty("language");
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo("GET", localTtsPath).length,
      ).toBeGreaterThan(ttsReadsBefore),
    );

    // Change Dictation language to Japanese -> forwards to dictation ONLY, NEVER to local TTS.
    const ttsActionsBeforeLanguageChange = ttsActions.length;
    fireEvent.click(
      screen.getByRole("combobox", { name: "Dictation language" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Japanese" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ language: "ja" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual(
        expect.objectContaining({
          action: "configure",
          language: "ja",
        }),
      ),
    );
    expect(ttsActions).toHaveLength(ttsActionsBeforeLanguageChange);

    // Switch Read-aloud engine to System voice -> subsequent GPU changes no-op for local TTS.
    fireEvent.click(
      within(ttsSection).getByRole("combobox", { name: "Read-aloud engine" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "System voice" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "system",
        tts_voice: null,
      }),
    );

    const ttsActionsBeforeSystemChange = ttsActions.length;
    fireEvent.click(screen.getByRole("switch", { name: "Use GPU" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ use_gpu: true }),
    );
    expect(ttsActions).toHaveLength(ttsActionsBeforeSystemChange);
  });

  it("renders the 4 semantic sections, configures Live Voice xAI key inline, and scrolls on hash anchors", async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      const fixture = setupFixture({
        policy: {
          live_supported: false,
          xai_key: { can_save: true, source: "none" },
        },
      });
      const savedProviders: string[] = [];
      fixture.runtime.server.on(
        "PUT",
        "/v0/voice-provider-keys/{provider}",
        ({ params }) => {
          savedProviders.push(String(params.provider));
          fixture.policy = {
            ...fixture.policy,
            live_supported: true,
            xai_key: { can_save: true, source: "stored" },
          };
          return { ok: true };
        },
      );

      renderVoicePage(fixture, {
        initialEntry: `/t/${tenantId}/settings/voice#live-voice`,
      });

      await screen.findByText("Whisper Large v3 Turbo");

      // All four semantic sections are anchored cleanly.
      expect(document.getElementById("local-hardware")).toBeInTheDocument();
      expect(document.getElementById("dictation")).toBeInTheDocument();
      const liveVoiceSection = document.getElementById(
        "live-voice",
      ) as HTMLElement;
      expect(liveVoiceSection).toBeInTheDocument();
      expect(document.getElementById("read-aloud")).toBeInTheDocument();

      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
      expect(liveVoiceSection).toHaveFocus();

      // Navigating to #live-voice auto-expands the inline xAI key form when not yet configured.
      fireEvent.change(within(liveVoiceSection).getByLabelText("xAI API key"), {
        target: { value: "xai-live-test-key" },
      });
      fireEvent.click(
        within(liveVoiceSection).getByRole("button", { name: "Save key" }),
      );

      expect(
        await within(liveVoiceSection).findByText("xAI key saved."),
      ).toBeInTheDocument();
      expect(savedProviders).toEqual(["xai"]);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("ignores unknown or Object.prototype hash fragments without throwing", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture, {
      initialEntry: `/t/${tenantId}/settings/voice#constructor`,
    });

    expect(
      await screen.findByText("Whisper Large v3 Turbo"),
    ).toBeInTheDocument();
  });

  it("prioritizes local speech models above Soniox Cloud and focuses the section on ?tab=local", async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      const fixture = setupFixture({
        policy: {
          active_speech_provider: "cloud",
          local_speech_available: true,
          local_speech_enabled: true,
          local_speech_ready: false,
          soniox_key: { can_save: true, source: "stored" },
          voice_available: true,
          voice_media_supported: true,
        },
        view: {
          models: [
            senseVoiceModel({ active: false, state: "absent" }),
            whisperModel({ active: false, state: "absent" }),
          ],
        },
      });

      renderVoicePage(fixture, {
        initialEntry: `/t/${tenantId}/settings/voice?tab=local`,
      });

      await screen.findByText("SenseVoice Small");
      const rows = Array.from(
        document.querySelectorAll("[data-speech-model]"),
      ).map((el) => el.getAttribute("data-speech-model"));
      expect(rows).toEqual([
        "sensevoice-small",
        "whisper-large-v3-turbo",
        "soniox-cloud",
      ]);

      const localSection = document.querySelector(
        "[data-voice-local-models-section]",
      ) as HTMLElement;
      expect(localSection).not.toBeNull();
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
      expect(localSection).toHaveFocus();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("degrades gracefully on ?tab=local when local speech is disabled (SaaS)", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        local_speech_available: false,
        local_speech_enabled: false,
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" },
        voice_available: true,
        voice_media_supported: true,
      },
    });

    renderVoicePage(fixture, {
      initialEntry: `/t/${tenantId}/settings/voice?tab=local`,
    });

    await screen.findByText("Cloud dictation (Soniox)");
    expect(
      document.querySelector("[data-voice-local-models-section]"),
    ).toBeNull();
    expect(
      Array.from(document.querySelectorAll("[data-speech-model]")).map((el) =>
        el.getAttribute("data-speech-model"),
      ),
    ).toEqual(["soniox-cloud"]);
  });
});
