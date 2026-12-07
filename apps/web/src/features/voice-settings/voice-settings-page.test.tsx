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
import {
  asrEnabledStorageKey,
  deviceStorageKey,
  liveModeStorageKey,
  readAsrEnabled,
  readLiveModeEnabled,
  readTtsEnabled,
  ttsEnabledStorageKey,
} from "@/features/rooms/voice-control/voice-control-storage";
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
const localTtsActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";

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
    })
    .on("POST", localTtsActionPath, ({ body }) => {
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

async function openManageSttModal(): Promise<HTMLElement> {
  const speechSection = await screen.findByRole("region", {
    name: "Speech-to-text",
  });
  fireEvent.click(
    within(speechSection).getByRole("button", { name: "Manage…" }),
  );
  return screen.findByRole("dialog", {
    name: "Manage Speech-to-text models",
  });
}

describe("VoiceSettingsPage", () => {
  it("does not select configured Soniox when an explicit local model is unavailable", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" },
      },
      settings: { local_model_id: "missing-model", speech_provider: "local" },
    });
    renderVoicePage(fixture);
    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    const selector = within(speechSection).getByRole("combobox", {
      name: "Model",
    });
    await waitFor(() => expect(selector).not.toBeDisabled());
    expect(selector).toHaveValue("");
    fireEvent.click(selector);
    const soniox = await screen.findByRole("option", { name: /Soniox/u });
    expect(soniox).toHaveAttribute("aria-selected", "false");
    fireEvent.keyDown(soniox, { key: "Escape" });
    const modal = await openManageSttModal();
    expect(within(modal).queryByText("In use")).not.toBeInTheDocument();
    expect(fixture.settingsUpdates).toHaveLength(0);
  });

  it.each([
    {
      name: "the Computer's configured model after idle unloading",
      preferred: undefined,
      configured: "qwen3-asr-0.6b",
      selected: "Qwen3",
    },
    {
      name: "a saved preference over the Computer's configuration",
      preferred: "sensevoice-small",
      configured: "qwen3-asr-0.6b",
      selected: "SenseVoice",
    },
    {
      name: "the first downloaded model when configuration is unavailable",
      preferred: undefined,
      configured: "missing-model",
      selected: "SenseVoice",
    },
    {
      name: "no fallback when the saved model is unavailable",
      preferred: "missing-model",
      configured: "qwen3-asr-0.6b",
      selected: undefined,
    },
  ])(
    "keeps the selector and library consistent for $name",
    async ({ preferred, configured, selected }) => {
      const fixture = setupFixture({
        settings: { local_model_id: preferred, speech_provider: "auto" },
        view: {
          config: {
            keep_loaded_seconds: 900,
            language: "auto",
            model_id: configured,
            use_gpu: true,
          },
          models: [
            senseVoiceModel({ state: "idle" }),
            senseVoiceModel({
              id: "qwen3-asr-0.6b",
              name: "Qwen3-ASR 0.6B",
              state: "idle",
            }),
          ],
          runtime: {
            active_sessions: 0,
            keep_loaded_seconds: 900,
            ram_used_bytes: 0,
            requested_device: "gpu",
            running: true,
            state: "standby",
            vram_used_bytes: 0,
          },
        },
      });
      renderVoicePage(fixture);
      const speechSection = await screen.findByRole("region", {
        name: "Speech-to-text",
      });
      const selector = within(speechSection).getByRole("combobox", {
        name: "Model",
      });
      await waitFor(() => expect(selector).not.toBeDisabled());
      if (selected) {
        await waitFor(() => expect(selector).toHaveTextContent(selected));
      } else {
        expect(selector).not.toHaveTextContent(/Qwen3|SenseVoice/u);
      }
      const modal = await openManageSttModal();
      for (const name of ["SenseVoice", "Qwen3"]) {
        const row = within(modal)
          .getByText(name, { exact: true })
          .closest("[data-speech-model]") as HTMLElement;
        if (name === selected) {
          expect(within(row).getByText("In use")).toBeInTheDocument();
          expect(
            within(row).queryByRole("button", { name: `Use ${name}` }),
          ).not.toBeInTheDocument();
        } else {
          expect(within(row).queryByText("In use")).not.toBeInTheDocument();
          expect(
            within(row).getByRole("button", { name: `Use ${name}` }),
          ).toBeEnabled();
        }
      }
      expect(fixture.settingsUpdates).toHaveLength(0);
    },
  );

  it("offers only downloaded local ASR models in the selector", async () => {
    const fixture = setupFixture({
      view: {
        models: [
          whisperModel({ state: "loaded" }),
          senseVoiceModel({ state: "downloading" }),
          senseVoiceModel({
            id: "qwen3-asr-0.6b",
            name: "Qwen3-ASR 0.6B",
            state: "absent",
          }),
        ],
      },
    });
    renderVoicePage(fixture);
    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    const selector = within(speechSection).getByRole("combobox", {
      name: "Model",
    });
    await waitFor(() =>
      expect(selector).toHaveTextContent("Whisper Large v3 Turbo"),
    );
    fireEvent.click(selector);
    expect(
      await screen.findByRole("option", { name: "Whisper Large v3 Turbo" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.queryByRole("option", { name: /SenseVoice/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Qwen3/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Soniox Set up" }),
    ).toBeInTheDocument();
  });

  it("keeps unconfigured Soniox discoverable and opens key setup without switching providers", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);
    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    const selector = within(speechSection).getByRole("combobox", {
      name: "Model",
    });
    await waitFor(() =>
      expect(selector).toHaveTextContent("Whisper Large v3 Turbo"),
    );
    fireEvent.click(selector);
    fireEvent.click(
      await screen.findByRole("option", { name: "Soniox Set up" }),
    );
    const modal = await screen.findByRole("dialog", {
      name: "Manage Speech-to-text models",
    });
    expect(within(modal).getByLabelText("Soniox API key")).toBeVisible();
    expect(fixture.settingsUpdates).toEqual([]);
    expect(selector).toHaveTextContent("Whisper Large v3 Turbo");
  });

  it("offers Soniox setup even when no speech model is ready", async () => {
    const fixture = setupFixture({
      policy: {
        local_speech_ready: false,
        voice_available: false,
        voice_media_supported: false,
      },
      view: { models: [senseVoiceModel({ state: "absent" })] },
    });
    renderVoicePage(fixture);
    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    const selector = within(speechSection).getByRole("combobox", {
      name: "Model",
    });
    expect(selector).toBeEnabled();
    fireEvent.click(selector);
    fireEvent.click(
      await screen.findByRole("option", { name: "Soniox Set up" }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "Manage Speech-to-text models",
      }),
    ).toBeVisible();
    expect(fixture.settingsUpdates).toEqual([]);
  });

  it("renders a compact Speech-to-text selector on the main page and full local + Soniox Cloud details inside Manage…", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    await waitFor(() =>
      expect(
        within(speechSection).getByRole("combobox", { name: "Model" }),
      ).toHaveTextContent("Whisper Large v3 Turbo"),
    );
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();

    const modal = await openManageSttModal();
    expect(await within(modal).findByText("SenseVoice")).toBeInTheDocument();
    expect(
      within(modal).getByText("Whisper Large v3 Turbo"),
    ).toBeInTheDocument();
    expect(within(modal).getByText("Soniox Cloud")).toBeInTheDocument();
    // Without a Soniox key, Soniox Cloud appears after the local models in the same card.
    const rows = Array.from(modal.querySelectorAll("[data-speech-model]")).map(
      (el) => el.getAttribute("data-speech-model"),
    );
    expect(rows).toEqual([
      "sensevoice-small",
      "whisper-large-v3-turbo",
      "soniox-cloud",
    ]);
    expect(within(modal).queryByText("GPU · Metal")).not.toBeInTheDocument();

    const senseRow = modal.querySelector(
      '[data-speech-model="sensevoice-small"]',
    ) as HTMLElement;
    const whisperRow = modal.querySelector(
      '[data-speech-model="whisper-large-v3-turbo"]',
    ) as HTMLElement;
    const cloudRow = modal.querySelector(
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
    fireEvent.click(within(modal).getByRole("button", { name: "SenseVoice" }));
    expect(within(senseRow).getByText("234M")).toBeInTheDocument();
    expect(within(senseRow).getByText("600 MB")).toBeInTheDocument();
    expect(within(senseRow).getByText("5 languages")).toBeInTheDocument();
    expect(within(senseRow).getByText("FunAudioLLM")).toBeInTheDocument();
    expect(within(senseRow).queryByText("sherpa-onnx")).toBeNull();
    expect(within(senseRow).getByText("CPU only")).toBeInTheDocument();
    expect(within(senseRow).getByText("INT8")).toBeInTheDocument();
    expect(within(senseRow).getByText("Speech-to-text")).toBeInTheDocument();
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

    // A model the Web has no catalog metadata for still shows what its row
    // reports: GPU/CPU support, license, and the quant tag from its name.
    fireEvent.click(
      within(modal).getByRole("button", { name: "Whisper Large v3 Turbo" }),
    );
    expect(
      within(whisperRow).getAllByText("~99 languages").length,
    ).toBeGreaterThan(0);
    expect(within(whisperRow).queryByText("whisper.cpp")).toBeNull();
    expect(within(whisperRow).getByText("GPU / CPU")).toBeInTheDocument();
    expect(within(whisperRow).getByText("Q5_0")).toBeInTheDocument();
    expect(within(whisperRow).queryByText("OpenAI")).toBeNull();
    expect(
      within(whisperRow).getByRole("link", { name: /MIT/u }),
    ).toHaveAttribute(
      "href",
      "https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/LICENSE",
    );

    // Expanding Soniox Cloud reveals the matching 3-part cloud spec grid and console link.
    fireEvent.click(
      within(modal).getByRole("button", { name: "Soniox Cloud" }),
    );
    expect(within(cloudRow).getByText("Cloud API")).toBeInTheDocument();
    expect(within(cloudRow).getAllByText("Diarization")).toHaveLength(2);
    expect(within(cloudRow).getByText("0 MB")).toBeInTheDocument();
    expect(within(cloudRow).getByText("60+ languages")).toBeInTheDocument();
    expect(
      within(cloudRow).getByRole("link", { name: /console\.soniox\.com/u }),
    ).toHaveAttribute("href", "https://console.soniox.com/");
  });

  it("executes Download, Cancel, Use, and confirmed Delete actions on speech models inside Manage…", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        soniox_key: { can_save: true, source: "stored" },
      },
      settings: {
        local_model_id: undefined,
        speech_provider: "cloud",
      },
      view: {
        models: [
          senseVoiceModel({ state: "absent" }),
          whisperModel({ active: false, state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);

    const modal = await openManageSttModal();

    // Download SenseVoice (custom license opens pre-download review dialog first)
    const senseRow = (await within(modal).findByText("SenseVoice")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Download SenseVoice",
      }),
    );
    const licenseDialog = await screen.findByRole("dialog", {
      name: "Review model license",
    });
    expect(
      within(licenseDialog).getByText("Review model license"),
    ).toBeInTheDocument();
    expect(
      within(licenseDialog).getByText(/^Before downloading SenseVoice, /u),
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
      name: /SenseVoice download progress/u,
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );

    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Cancel SenseVoice",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "sensevoice-small",
      }),
    );

    // Use Whisper (idle -> saves voice-settings + configure + background load prewarm)
    const whisperRow = within(modal)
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
    const dialog = await screen.findByRole("dialog", {
      name: "Delete speech-to-text model?",
    });
    expect(
      within(dialog).getByText("Delete speech-to-text model?"),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "remove",
        model_id: "whisper-large-v3-turbo",
      }),
    );
  });

  it("shows localized GPU fallback notice banner on the Speech-to-text card when use_gpu is true and fallback_reason is set", async () => {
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
        /yielded GPU memory to the active local LLM and is running on CPU/u,
      ),
    ).toBeInTheDocument();
  });

  it("persists Language on the main card and Use GPU inside collapsible Advanced & hardware", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    await waitFor(() =>
      expect(
        within(speechSection).getByRole("combobox", { name: "Model" }),
      ).toHaveTextContent("Whisper Large v3 Turbo"),
    );
    expect(
      screen.queryByRole("combobox", { name: "Keep model loaded" }),
    ).not.toBeInTheDocument();

    // Expand Advanced & hardware to toggle Use GPU off (defaults to on)
    const advancedTrigger = screen.getByRole("button", {
      name: /Advanced & hardware/u,
    });
    expect(advancedTrigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(advancedTrigger);
    expect(advancedTrigger).toHaveAttribute("aria-expanded", "true");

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

    // Change Language to Japanese
    fireEvent.click(
      within(speechSection).getByRole("combobox", { name: "Language" }),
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

    await screen.findByRole("region", { name: "Speech-to-text" });

    // Select USB mic -> stored in localStorage, NEVER sent to voice-settings API.
    fireEvent.click(screen.getByRole("combobox", { name: "Input" }));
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
    await screen.findByRole("region", { name: "Speech-to-text" });

    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
    expect(
      screen.getByText(/Microphone is currently in use/u),
    ).toBeInTheDocument();
  });

  it("shows offline status on the card and offline computer notice alongside Soniox Cloud inside Manage…", async () => {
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

    const modal = await openManageSttModal();
    expect(
      await within(modal).findByText("Studio Mac is offline"),
    ).toBeInTheDocument();
    expect(within(modal).getByText("Soniox Cloud")).toBeInTheDocument();
  });

  it("shows only the cloud parts, without reading Computers or rendering Advanced & hardware, when the deployment does not offer local speech", async () => {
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

    const speechSection = await screen.findByRole("region", {
      name: "Speech-to-text",
    });
    await waitFor(() =>
      expect(
        within(speechSection).getByRole("combobox", { name: "Model" }),
      ).toHaveTextContent("Soniox"),
    );
    expect(
      screen.getByRole("heading", { level: 1, name: "Voice" }),
    ).toBeInTheDocument();
    expect(
      within(speechSection).getByRole("combobox", { name: "Language" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Advanced & hardware/u }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Use GPU" }),
    ).not.toBeInTheDocument();

    const modal = await openManageSttModal();
    expect(await within(modal).findByText("Soniox Cloud")).toBeInTheDocument();
    expect(within(modal).getAllByText("In use")).toHaveLength(1);
    expect(
      within(modal).getByRole("button", { name: "Soniox Cloud" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(within(modal).queryByText("SenseVoice")).toBeNull();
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

  it("opens the speech-to-text models with local models first on tab=local", async () => {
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
      initialEntry: `/t/${tenantId}/settings/voice?tab=local`,
    });

    const modal = await screen.findByRole("dialog", {
      name: "Manage Speech-to-text models",
    });
    await within(modal).findByText("SenseVoice");
    const rows = Array.from(modal.querySelectorAll("[data-speech-model]")).map(
      (el) => el.getAttribute("data-speech-model"),
    );
    expect(rows).toEqual([
      "sensevoice-small",
      "whisper-large-v3-turbo",
      "soniox-cloud",
    ]);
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

    renderVoicePage(fixture);

    const modal = await openManageSttModal();
    const svCard = (await within(modal).findByText("SenseVoice")).closest(
      "[data-speech-model='sensevoice-small']",
    ) as HTMLElement;
    const whCard = within(modal)
      .getByText("Whisper Large v3 Turbo")
      .closest("[data-speech-model='whisper-large-v3-turbo']") as HTMLElement;

    // With a Soniox key configured, Soniox Cloud appears first in the same unified list.
    const rows = Array.from(modal.querySelectorAll("[data-speech-model]")).map(
      (el) => el.getAttribute("data-speech-model"),
    );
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
        name: "Use SenseVoice",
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
        name: "Use SenseVoice",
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
        name: "SenseVoice",
      }),
    );
    fireEvent.click(
      within(svCard).getByRole("button", {
        name: "Remove from Computer SenseVoice",
      }),
    );
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete speech-to-text model?",
    });
    fireEvent.click(
      within(deleteDialog).getByRole("button", {
        name: "Delete",
      }),
    );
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

    const modal = await openManageSttModal();
    await within(modal).findByText("SenseVoice");
    const cloudRow = within(modal)
      .getByText("Soniox Cloud")
      .closest("[data-speech-model='soniox-cloud']") as HTMLElement;
    fireEvent.click(within(cloudRow).getByRole("button", { name: "Add key" }));
    fireEvent.change(within(cloudRow).getByLabelText("Soniox API key"), {
      target: { value: "soniox-test-key" },
    });
    fireEvent.click(within(cloudRow).getByRole("button", { name: "Save key" }));

    // Row moved from trailing to leading position, and the confirmation stays visible.
    expect(
      await within(modal).findByText("Soniox key saved."),
    ).toBeInTheDocument();
    const rowsAfterSave = Array.from(
      modal.querySelectorAll("[data-speech-model]"),
    ).map((el) => el.getAttribute("data-speech-model"));
    expect(rowsAfterSave[0]).toBe("soniox-cloud");

    // Clicking Replace key enters edit mode, and clicking the row header collapses it cleanly.
    const movedCloudRow = modal.querySelector(
      "[data-speech-model='soniox-cloud']",
    ) as HTMLElement;
    fireEvent.click(
      within(movedCloudRow).getByRole("button", { name: "Replace key" }),
    );
    expect(
      within(movedCloudRow).getByLabelText("Soniox API key"),
    ).toBeInTheDocument();
    const headerToggle = within(movedCloudRow)
      .getByText("Soniox Cloud")
      .closest("button") as HTMLButtonElement;
    fireEvent.click(headerToggle);
    expect(headerToggle).toHaveAttribute("aria-expanded", "false");
  });

  it("renders 2-way Voice Mode radio cards, STT/TTS switches, and keeps Microphone undimmed when Live voice is active", async () => {
    window.localStorage.removeItem(liveModeStorageKey(tenantId));
    window.localStorage.removeItem(asrEnabledStorageKey(tenantId));
    window.localStorage.removeItem(ttsEnabledStorageKey(tenantId));

    const noKeyFixture = setupFixture({
      policy: {
        active_speech_provider: "local",
        live_enabled: false,
        live_supported: false,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        xai_key: { can_save: true, source: "none" },
      },
    });
    renderVoicePage(noKeyFixture);

    const liveRadio = await screen.findByRole("radio", {
      name: /Live voice/u,
    });
    const standardRadio = screen.getByRole("radio", {
      name: /Standard/u,
    });
    expect(liveRadio).toBeDisabled();
    expect(liveRadio).toHaveAttribute("aria-checked", "false");
    expect(standardRadio).toHaveAttribute("aria-checked", "true");

    // Microphone Input row lives inside Speech-to-text, above Text-to-speech, with no standalone Microphone heading.
    const speechSection = screen.getByRole("region", {
      name: "Speech-to-text",
    });
    const readSection = screen.getByRole("region", {
      name: "Text-to-speech",
    });
    expect(screen.queryByRole("heading", { name: "Microphone" })).toBeNull();
    expect(within(speechSection).getByText("Input")).toBeInTheDocument();
    expect(
      speechSection.compareDocumentPosition(readSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // ASR switch is enabled (downloaded local model) and persists; TTS switch is disabled without a downloaded local model.
    const asrSwitch = within(speechSection).getByRole("switch", {
      name: "Speech-to-text",
    });
    expect(asrSwitch).toBeEnabled();
    expect(asrSwitch).toBeChecked();
    fireEvent.click(asrSwitch);
    expect(asrSwitch).not.toBeChecked();
    expect(readAsrEnabled(tenantId)).toBe(false);
    expect(within(speechSection).getByText("Off")).toBeInTheDocument();
    fireEvent.click(asrSwitch);
    expect(readAsrEnabled(tenantId)).toBe(true);

    const disabledTtsSwitch = within(readSection).getByRole("switch", {
      name: "Text-to-speech",
    });
    expect(disabledTtsSwitch).toBeDisabled();
    expect(disabledTtsSwitch).not.toBeChecked();

    cleanup();

    const withKeyFixture = setupFixture({
      policy: {
        active_speech_provider: "local",
        live_enabled: true,
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        xai_key: { can_save: true, source: "stored" },
      },
      settings: {
        tts_engine: "system",
      },
    });
    renderVoicePage(withKeyFixture);

    const enabledLiveRadio = await screen.findByRole("radio", {
      name: /Live voice/u,
    });
    const enabledStandardRadio = screen.getByRole("radio", {
      name: /Standard/u,
    });
    expect(enabledLiveRadio).toBeEnabled();
    expect(enabledLiveRadio).toHaveAttribute("aria-checked", "true");
    expect(enabledStandardRadio).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Meetings only")).toBeInTheDocument();
    const ttsSectionLive = screen.getByRole("region", {
      name: "Text-to-speech",
    });
    expect(
      within(ttsSectionLive).getByText("Standard only"),
    ).toBeInTheDocument();
    const ttsSwitchLive = within(ttsSectionLive).getByRole("switch", {
      name: "Text-to-speech",
    });
    expect(ttsSwitchLive).toBeChecked();
    fireEvent.click(ttsSwitchLive);
    expect(within(ttsSectionLive).getByText("Off")).toBeInTheDocument();
    fireEvent.click(ttsSwitchLive);
    expect(
      within(ttsSectionLive).getByText("Standard only"),
    ).toBeInTheDocument();

    // Turning Speech-to-text off while Live voice is active dims Model/Language but keeps Microphone active (not dimmed).
    const speechSectionLive = screen.getByRole("region", {
      name: "Speech-to-text",
    });
    const asrSwitchLive = within(speechSectionLive).getByRole("switch", {
      name: "Speech-to-text",
    });
    fireEvent.click(asrSwitchLive);
    expect(
      within(speechSectionLive).getByText("Input").closest(".opacity-55"),
    ).toBeNull();
    fireEvent.click(asrSwitchLive);

    // Switching Voice Mode to Standard updates localStorage and promotes STT/TTS scope badges to Voice Mode.
    fireEvent.click(enabledStandardRadio);
    expect(enabledLiveRadio).toHaveAttribute("aria-checked", "false");
    expect(enabledStandardRadio).toHaveAttribute("aria-checked", "true");
    expect(readLiveModeEnabled(tenantId)).toBe(false);
    expect(screen.getAllByText("Voice Mode")).toHaveLength(2);

    // With System speech active, TTS switch is enabled and toggles cleanly.
    const ttsSwitch = screen.getByRole("switch", {
      name: "Text-to-speech",
    });
    expect(ttsSwitch).toBeEnabled();
    expect(ttsSwitch).toBeChecked();
    fireEvent.click(ttsSwitch);
    expect(ttsSwitch).not.toBeChecked();
    expect(readTtsEnabled(tenantId)).toBe(false);

    window.localStorage.removeItem(liveModeStorageKey(tenantId));
    window.localStorage.removeItem(asrEnabledStorageKey(tenantId));
    window.localStorage.removeItem(ttsEnabledStorageKey(tenantId));
  });

  it("clears only the device binding when selecting System default without calling disconnectDevice", async () => {
    const usbMic = {
      deviceId: "mic-usb",
      groupId: "grp-1",
      label: "USB Studio Mic",
    };
    const clearDeviceBinding = vi.fn(async () => undefined);
    const disconnectDevice = vi.fn(async () => undefined);
    const voiceControl = {
      boundDevice: usbMic,
      captureState: { status: "idle" },
      clearDeviceBinding,
      composerMicrophoneActive: true,
      devices: [usbMic],
      disconnectDevice,
      listenerStatus: "composer_recording",
      selectedDeviceId: usbMic.deviceId,
    } as unknown as VoiceControlContextValue;
    window.localStorage.setItem(
      deviceStorageKey(tenantId),
      JSON.stringify({ ...usbMic, manual: true }),
    );
    const fixture = setupFixture();
    renderVoicePage(fixture, { voiceControl });

    await screen.findByRole("region", { name: "Speech-to-text" });

    fireEvent.click(screen.getByRole("combobox", { name: "Input" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "System default" }),
    );

    await waitFor(() => expect(clearDeviceBinding).toHaveBeenCalledOnce());
    expect(disconnectDevice).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(deviceStorageKey(tenantId))).toBeNull();
  });

  it("keeps main and the collapsible Advanced & hardware section non-shrinking inside the Settings scroll container", async () => {
    const fixture = setupFixture();
    const baseComputer = fixture.runtime.seed.localComputers[0]!;
    fixture.runtime.seed.localComputers = [
      baseComputer,
      {
        ...baseComputer,
        computer_id: "comp-workstation",
        display_name: "Workstation Linux",
        status: "online",
      },
    ];
    renderVoicePage(fixture);

    const advancedSection = await screen.findByRole("region", {
      name: "Advanced & hardware",
    });
    const main = screen.getByRole("main");
    expect(main).not.toHaveClass("min-h-0");
    expect(advancedSection).toHaveClass("overflow-hidden", "shrink-0");

    const toggle = within(advancedSection).getByRole("button", {
      name: /Advanced & hardware/u,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    expect(
      within(advancedSection).getByRole("button", { name: /Studio Mac/u }),
    ).toBeVisible();
    const gpuSwitch = within(advancedSection).getByRole("switch", {
      name: "Use GPU",
    });
    expect(gpuSwitch).toBeChecked();
  });
});
