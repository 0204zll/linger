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
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { VoiceSettingsPage } from "./voice-settings-page";
import { groupSystemVoices, resolveSelectedTtsModel } from "./voice-tts-copy";
import { VoiceTtsModelRow } from "./voice-tts-model-row";

const tenantId = "tenant-northstar";
const computerId = "comp-studio";
const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";
const localTtsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const localTtsActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";
const localTtsSynthesizePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize";

function kokoroModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: true,
    default_voice: "zf_xiaoyi",
    disk_size_bytes: 135_251_465,
    engine: "onnxruntime",
    gpu_supported: false,
    id: "kokoro-v1.0-int8",
    language_count: 2,
    languages: ["zh", "en"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "Kokoro v1.0 INT8",
    opt_in_only: false,
    ram_estimate_bytes: 1_342_177_280,
    sample_rate: 24_000,
    state: "idle",
    streaming: false,
    supports_clone: false,
    voice_count: 20,
    voices: [
      { gender: "female", id: "zf_xiaoyi", language: "zh", name: "Xiaoyi" },
      { gender: "male", id: "zm_yunxi", language: "zh", name: "Yunxi" },
    ],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function mossTtsModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: false,
    commercial_notice:
      "MOSS-TTS-Nano-100M requires reviewing its license terms before downloading.",
    default_voice: "Junhao",
    disk_size_bytes: 716_558_907,
    engine: "onnxruntime",
    gpu_supported: false,
    id: "moss-tts-nano-100m",
    language_count: 2,
    languages: ["zh", "en"],
    license: "MOSS-TTS-Nano-License",
    license_url: "https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano-100M",
    name: "MOSS-TTS-Nano-100M",
    opt_in_only: true,
    ram_estimate_bytes: 1_610_612_736,
    sample_rate: 48_000,
    state: "absent",
    streaming: true,
    supports_clone: false,
    voice_count: 15,
    voices: [
      { gender: "male", id: "Junhao", language: "zh", name: "Junhao" },
      { gender: "male", id: "Zhiming", language: "zh", name: "Zhiming" },
      { gender: "female", id: "Ava", language: "en", name: "Ava" },
    ],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function qwenTts06bModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: false,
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
    state: "absent",
    streaming: true,
    supports_clone: false,
    voice_count: 9,
    voices: [
      { gender: "female", id: "vivian", language: "zh", name: "Vivian" },
      { gender: "female", id: "serena", language: "zh", name: "Serena" },
      { gender: "male", id: "ryan", language: "en", name: "Ryan" },
    ],
    vram_estimate_bytes: 1_213_328_261,
    ...overrides,
  };
}

function qwenTts17bModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    ...qwenTts06bModel(),
    disk_size_bytes: 2_287_070_085,
    id: "qwen3-tts-1.7b-customvoice",
    name: "Qwen3-TTS 1.7B",
    ram_estimate_bytes: 2_600_000_000,
    vram_estimate_bytes: 2_287_070_085,
    ...overrides,
  };
}

function ttsView(
  overrides: Partial<TeamHubLocalTtsView> = {},
): TeamHubLocalTtsView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio Mac",
      status: "online",
    },
    config: {
      keep_loaded_seconds: 600,
      language: "auto",
      model_id: "kokoro-v1.0-int8",
      response_format: "wav",
      speed: 1,
      use_gpu: false,
      voice: "zf_xiaoyi",
    },
    models: [
      kokoroModel(),
      mossTtsModel(),
      qwenTts06bModel(),
      qwenTts17bModel(),
    ],
    observed_at: "2026-12-01T12:00:00Z",
    runtime: {
      active_model: "kokoro-v1.0-int8",
      active_sessions: 0,
      default_voice: "zf_xiaoyi",
      effective_device: "cpu",
      engine: "onnxruntime",
      keep_loaded_seconds: 600,
      ram_used_bytes: 390_000_000,
      requested_device: "cpu",
      running: true,
      state: "loaded",
      vram_used_bytes: 0,
    },
    tool_version: "0.1.0.dev70",
    viewer_is_owner: true,
    ...overrides,
  };
}

function setupTtsFixture(options?: {
  settings?: Partial<TeamHubVoiceSettings>;
  view?: Partial<TeamHubLocalTtsView>;
}) {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  const view = ttsView(options?.view);
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];

  const fixture = {
    actions: [] as unknown[],
    runtime,
    settings: {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: view.computer.computer_id,
      silence_timeout_seconds: 0,
      speech_provider: "local" as const,
      tts_auto_read_reply: false,
      tts_coexist_policy: "yield_to_llm" as const,
      tts_engine: "local" as const,
      tts_model_id: "kokoro-v1.0-int8",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_voice: "zf_xiaoyi",
      tts_volume: 100,
      use_gpu: true,
      ...options?.settings,
    } satisfies TeamHubVoiceSettings,
    settingsUpdates: [] as unknown[],
    synthesizeRequests: [] as unknown[],
    view,
  };

  runtime.server
    .on("GET", voicePolicyPath, () => ({
      active_speech_provider: "local",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
      soniox_key: { can_save: true, source: "none" },
      voice_available: true,
      voice_media_supported: true,
    }))
    .on("GET", voiceSettingsPath, () => fixture.settings)
    .on("PUT", voiceSettingsPath, ({ body }) => {
      fixture.settingsUpdates.push(body);
      fixture.settings = {
        ...fixture.settings,
        ...(body as Partial<TeamHubVoiceSettings>),
      };
      return fixture.settings;
    })
    .on("GET", localTtsPath, () => fixture.view)
    .on("POST", localTtsActionPath, ({ body }) => {
      fixture.actions.push(body);
      const parsed = body as { action: string; model_id?: string };
      return Response.json(
        {
          action: parsed.action,
          computer_id: fixture.view.computer.computer_id,
          model_id: parsed.model_id,
        },
        { status: 202 },
      );
    })
    .on("POST", localTtsSynthesizePath, ({ body }) => {
      fixture.synthesizeRequests.push(body);
      return {
        audio_wav_base64: btoa("RIFF\x24\x00\x00\x00WAVEfmt "),
        content_type: "audio/wav",
        duration_seconds: 0.8,
        effective_device: "cpu" as const,
        model: "kokoro-v1.0-int8",
        requested_device: "cpu" as const,
        sample_rate: 24_000,
        voice: "zf_xiaoyi",
      };
    });

  return fixture;
}

function renderPage(fixture: ReturnType<typeof setupTtsFixture>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={fixture.runtime}>
        <TeamHubEventSync />
        <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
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
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("VoiceTtsSection inside VoiceSettingsPage", () => {
  it("lists downloaded TTS models with MOSS first and keeps unavailable downloads in Manage", async () => {
    const fixture = setupTtsFixture({
      view: {
        models: [
          kokoroModel({ state: "idle" }),
          mossTtsModel({ state: "loaded" }),
          qwenTts06bModel({ state: "downloading" }),
          qwenTts17bModel({ state: "absent" }),
        ],
      },
    });
    renderPage(fixture);
    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    const selector = within(section).getByRole("combobox", { name: "Model" });
    await waitFor(() => expect(selector).toHaveTextContent(/^Kokoro$/u));
    fireEvent.click(selector);
    expect(
      await screen.findByRole("option", { name: "MOSS Multilingual" }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["MOSS Multilingual", "Kokoro Efficient", "System speech "]);
    expect(
      screen.getByRole("option", { name: "Kokoro Efficient" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.queryByRole("option", { name: /Qwen3/u }),
    ).not.toBeInTheDocument();
  });

  it("does not select another installed TTS model when the saved model ID is absent from the Computer catalog", async () => {
    const installedMoss = mossTtsModel({ active: true, state: "idle" });
    expect(
      resolveSelectedTtsModel([installedMoss], "kokoro-v1.0-int8"),
    ).toBeUndefined();
    expect(resolveSelectedTtsModel([installedMoss], null)?.id).toBe(
      "moss-tts-nano-100m",
    );

    const fixture = setupTtsFixture({
      settings: {
        tts_engine: "local",
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: null,
      },
      view: {
        models: [installedMoss],
        runtime: undefined,
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    const modelSelector = within(section).getByRole("combobox", {
      name: "Model",
    });
    await waitFor(() =>
      expect(modelSelector).toHaveTextContent("Not configured"),
    );
    expect(
      within(section).getByRole("combobox", { name: "Voice" }),
    ).toBeDisabled();
    expect(
      within(section).getByRole("button", { name: "Preview" }),
    ).toBeDisabled();

    fireEvent.click(within(section).getByRole("button", { name: "Manage…" }));
    const modal = await screen.findByRole("dialog", {
      name: "Manage Text-to-speech models",
    });
    const mossArticle = (await within(modal).findByText("MOSS")).closest(
      "article",
    );
    expect(mossArticle).not.toBeNull();
    expect(within(mossArticle!).queryByText("In use")).toBeNull();

    fireEvent.click(within(modal).getByRole("button", { name: "Use MOSS" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "local",
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: "Junhao",
      }),
    );
  });

  it("renders streamlined model list + System speech, expandable specs, speed slider, and inline preview", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:tts-preview");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const audioInstances: Array<{
      onended: (() => void) | null;
      pause: ReturnType<typeof vi.fn>;
      play: ReturnType<typeof vi.fn>;
      volume: number;
    }> = [];
    vi.stubGlobal(
      "Audio",
      class FakeAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(() => {
          queueMicrotask(() => this.onended?.());
          return Promise.resolve();
        });
        volume = 1;
        constructor() {
          audioInstances.push(this);
        }
      },
    );

    const fixture = setupTtsFixture();
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });

    // Main card exposes compact Model dropdown + Voice/Preview + Speed without legacy controls
    await waitFor(() =>
      expect(
        within(section).getByRole("combobox", { name: "Model" }),
      ).toHaveTextContent("Kokoro"),
    );
    expect(
      within(section).queryByRole("switch", { name: "Read-aloud button" }),
    ).toBeNull();
    expect(
      within(section).queryByRole("switch", { name: "Auto-read replies" }),
    ).toBeNull();
    expect(
      within(section).queryByRole("combobox", { name: "TTS engine" }),
    ).toBeNull();
    expect(
      within(section).queryByRole("combobox", {
        name: "Keep chat model loaded",
      }),
    ).toBeNull();
    expect(
      within(section).queryByRole("slider", { name: "Volume" }),
    ).toBeNull();

    // Speed slider updates badge and persists directly on the main card
    const speedSlider = within(section).getByRole("slider", { name: "Speed" });
    fireEvent.change(speedSlider, { target: { value: "1.25" } });
    fireEvent.blur(speedSlider);
    expect(within(section).getByText("1.25x")).toBeInTheDocument();
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ tts_speed: 1.25 }),
    );

    // Inline Preview beside Voice synthesizes via TeamHub local-tts/synthesize and plays WAV
    fireEvent.click(within(section).getByRole("button", { name: "Preview" }));
    await waitFor(() =>
      expect(fixture.synthesizeRequests).toContainEqual(
        expect.objectContaining({
          model_id: "kokoro-v1.0-int8",
          voice: "zf_xiaoyi",
        }),
      ),
    );
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(1));
    expect(audioInstances[0]?.volume).toBeCloseTo(1);

    // Opening Manage… shows all local models plus the trailing System speech row in one card
    fireEvent.click(within(section).getByRole("button", { name: "Manage…" }));
    const modal = await screen.findByRole("dialog", {
      name: "Manage Text-to-speech models",
    });
    const kokoroRow = await within(modal).findByText("Kokoro");
    expect(kokoroRow).toBeInTheDocument();
    expect(within(modal).getByText("MOSS")).toBeInTheDocument();
    expect(within(modal).getByText("Qwen3-TTS 0.6B")).toBeInTheDocument();
    expect(within(modal).getByText("Qwen3-TTS 1.7B")).toBeInTheDocument();
    expect(within(modal).getByText("System speech")).toBeInTheDocument();

    // Expand Kokoro row to inspect unified SpecTile / MetaItem details
    const kokoroArticle = kokoroRow.closest("article");
    expect(kokoroArticle).not.toBeNull();
    fireEvent.click(within(modal).getByRole("button", { name: "Kokoro" }));
    expect(within(kokoroArticle!).getByText("82M")).toBeInTheDocument();
    expect(within(kokoroArticle!).getByText("Hexgrad")).toBeInTheDocument();
    expect(within(kokoroArticle!).getByText("onnxruntime")).toBeInTheDocument();
    expect(within(kokoroArticle!).getByText("CPU only")).toBeInTheDocument();
    expect(within(kokoroArticle!).getByText("Sentence")).toBeInTheDocument();
    expect(
      within(kokoroArticle!).getByText("Text-to-speech"),
    ).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("handles MOSS opt-in license review, live progress + cancel, direct GPU download, remove confirmation, and zero-cloning preset defaults inside Manage…", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: "Junhao",
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    expect(within(section).queryByText(/GB 45438-2025/u)).toBeNull();

    fireEvent.click(within(section).getByRole("button", { name: "Manage…" }));
    const modal = await screen.findByRole("dialog", {
      name: "Manage Text-to-speech models",
    });
    const mossHeading = await within(modal).findByText("MOSS");
    const mossArticle = mossHeading.closest("article");
    expect(mossArticle).not.toBeNull();
    expect(within(mossArticle!).getByText("48 kHz")).toBeInTheDocument();

    // Expand MOSS row to verify streaming metadata pills
    fireEvent.click(within(modal).getByRole("button", { name: "MOSS" }));
    expect(within(mossArticle!).getByText("onnxruntime")).toBeInTheDocument();
    expect(within(mossArticle!).getByText("Streaming")).toBeInTheDocument();

    // Download MOSS (opt_in_only + commercial_notice opens review modal first)
    fireEvent.click(
      within(modal).getByRole("button", {
        name: "Download MOSS",
      }),
    );
    const licenseDialog = await screen.findByRole("dialog", {
      name: "Review model license",
    });
    expect(
      within(licenseDialog).getByText("Review model license"),
    ).toBeInTheDocument();
    expect(
      within(licenseDialog).getByText(
        /MOSS-TTS-Nano-100M requires reviewing its license terms/u,
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      within(licenseDialog).getByRole("button", { name: "Agree & download" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: false,
        model_id: "moss-tts-nano-100m",
      }),
    );

    // After 202 Accepted (before the Computer reports state: "downloading"),
    // the row must hold its Downloading state without flashing back to Download.
    expect(within(mossArticle!).getByText("Downloading…")).toBeInTheDocument();
    expect(
      within(mossArticle!).queryByRole("button", {
        name: "Download MOSS",
      }),
    ).toBeNull();

    // Live local-tts SSE invalidation shows progressbar and Cancel
    fixture.view = ttsView({
      models: [
        kokoroModel(),
        mossTtsModel({
          download: {
            bytes_per_second: 10_485_760,
            done_bytes: 358_279_454,
            step: "download",
            total_bytes: 716_558_907,
          },
          state: "downloading",
        }),
        qwenTts06bModel(),
        qwenTts17bModel(),
      ],
      observed_at: "2026-12-01T12:00:05Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-tts",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    const progress = await within(modal).findByRole("progressbar", {
      name: /MOSS download progress/u,
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );

    fireEvent.click(
      within(modal).getByRole("button", {
        name: "Cancel MOSS",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "moss-tts-nano-100m",
      }),
    );

    // Direct download for Qwen3-TTS 0.6B (Apache-2.0, opt_in_only: false)
    fireEvent.click(
      within(modal).getByRole("button", {
        name: "Download Qwen3-TTS 0.6B",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: true,
        model_id: "qwen3-tts-0.6b-customvoice",
      }),
    );

    // Expand Kokoro (downloaded) and remove with confirmation dialog
    fireEvent.click(within(modal).getByRole("button", { name: "Kokoro" }));
    const removeButton = await within(modal).findByRole("button", {
      name: "Remove from Computer Kokoro",
    });
    expect(removeButton).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(removeButton);

    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete text-to-speech model?",
    });
    expect(
      within(deleteDialog).getByText("Delete text-to-speech model?"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "remove",
        model_id: "kokoro-v1.0-int8",
      }),
    );
  });

  it("shows GB 45438-2025 notice only when a voice declares is_clone", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "clone_custom_1",
      },
      view: {
        models: [
          kokoroModel(),
          qwenTts06bModel({
            voices: [
              {
                gender: "female",
                id: "vivian",
                language: "zh",
                name: "Vivian",
              },
              {
                gender: "custom",
                id: "clone_custom_1",
                is_clone: true,
                language: "zh",
                name: "Custom Reference",
              },
            ],
          }),
        ],
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    expect(
      await within(section).findByText(/GB 45438-2025/u),
    ).toBeInTheDocument();
  });

  it("degrades gracefully for older localmodels kits and lets users switch to System speech", async () => {
    const speak = vi.fn((utterance: { onend?: () => void }) => {
      queueMicrotask(() => utterance.onend?.());
    });
    const cancel = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        cancel,
        getVoices: () => [
          { lang: "en-US", name: "Samantha", voiceURI: "Samantha" },
        ],
        removeEventListener: vi.fn(),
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

    const fixture = setupTtsFixture({
      view: {
        available: false,
        models: [],
        reason: {
          code: "TTS_UNSUPPORTED",
          detail: "localmodels 0.1.0.dev65 does not include tts yet",
        },
        runtime: undefined,
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    fireEvent.click(within(section).getByRole("button", { name: "Manage…" }));
    const modal = await screen.findByRole("dialog", {
      name: "Manage Text-to-speech models",
    });
    expect(
      await within(modal).findByText("Local TTS requires a newer kit"),
    ).toBeInTheDocument();

    fireEvent.click(
      within(modal).getByRole("button", { name: "Use System speech" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "system",
        tts_voice: null,
      }),
    );

    fireEvent.click(within(modal).getByRole("button", { name: "Done" }));
    fireEvent.click(within(section).getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    vi.unstubAllGlobals();
  });

  it("exposes Refresh when local TTS is unavailable, surfaces idle runtime errors, and switches cleanly between local models and System speech", async () => {
    const refreshCalls: number[] = [];
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: "zf_xiaoyi",
      },
      view: {
        available: false,
        models: [],
        reason: {
          code: "NOT_REPORTED",
          detail: "waiting for first status report",
        },
        runtime: undefined,
      },
    });
    fixture.runtime.server.on("POST", localTtsPath, () => {
      refreshCalls.push(1);
      return Response.json(
        { computer_id: computerId, refreshed: true },
        { status: 202 },
      );
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    fireEvent.click(within(section).getByRole("button", { name: "Manage…" }));
    const modal = await screen.findByRole("dialog", {
      name: "Manage Text-to-speech models",
    });
    const noticeRefreshButton = await within(modal).findByRole("button", {
      name: "Refresh",
    });
    fireEvent.click(noticeRefreshButton);
    await waitFor(() => expect(refreshCalls).toHaveLength(1));

    // Transition to available with an idle model carrying a load/runtime error
    // plus a second downloaded model with no default voice.
    fixture.view = ttsView({
      models: [
        kokoroModel({
          error: {
            code: "LOAD_FAILED",
            message: "ONNX runtime DLL failed to initialize",
          },
          state: "idle",
        }),
        mossTtsModel({
          default_voice: undefined,
          state: "idle",
          voices: [],
        }),
      ],
      observed_at: "2026-12-01T12:00:10Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "zf_xiaoyi",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 0,
        requested_device: "cpu",
        running: false,
        state: "error",
        vram_used_bytes: 0,
      },
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: { id: computerId, resource: "local-tts", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });

    // Error must surface both on the main card and inside Manage… even though model.state === "idle".
    expect(
      await within(modal).findByText("Failed to load"),
    ).toBeInTheDocument();
    expect(within(modal).getByRole("alert")).toHaveTextContent(
      "ONNX runtime DLL failed to initialize",
    );
    expect(within(section).getAllByRole("alert")).toHaveLength(2);

    // Clicking Use on a downloaded model with no default voice switches to local and clears tts_voice: null.
    fireEvent.click(within(modal).getByRole("button", { name: "Use MOSS" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "local",
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: null,
      }),
    );

    // Clicking Use on System speech clears tts_voice: null.
    fireEvent.click(
      within(modal).getByRole("button", { name: "Use System speech" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "system",
        tts_voice: null,
      }),
    );
  });

  it("ranks curated macOS voices by the Human's languages and strips Chrome/Safari Eloquence, novelty, and duplicate clutter", () => {
    const macVoices = [
      {
        lang: "en-US",
        localService: true,
        name: "Bells",
        voiceURI: "Bells",
      },
      {
        lang: "en-GB",
        localService: true,
        name: "Eddy (\u82f1\u8bed\uff08\u82f1\u56fd\uff09)",
        voiceURI: "Eddy (\u82f1\u8bed\uff08\u82f1\u56fd\uff09)",
      },
      {
        lang: "zh-CN",
        localService: true,
        name: "Eddy (\u4e2d\u6587\uff08\u4e2d\u56fd\u5927\u9646\uff09)",
        voiceURI: "Eddy (\u4e2d\u6587\uff08\u4e2d\u56fd\u5927\u9646\uff09)",
      },
      {
        lang: "en-US",
        localService: true,
        name: "Zarvox",
        voiceURI: "com.apple.speech.synthesis.voice.Zarvox",
      },
      {
        lang: "fr-FR",
        localService: true,
        name: "Thomas",
        voiceURI: "com.apple.voice.compact.fr-FR.Thomas",
      },
      {
        default: true,
        lang: "en-US",
        localService: true,
        name: "Samantha",
        voiceURI: "com.apple.voice.compact.en-US.Samantha",
      },
      {
        lang: "zh-CN",
        localService: false,
        name: "Google \u666e\u901a\u8bdd",
        voiceURI: "Google \u666e\u901a\u8bdd",
      },
      {
        lang: "zh-CN",
        localService: true,
        name: "Tingting",
        voiceURI: "com.apple.voice.compact.zh-CN.Tingting",
      },
      {
        lang: "zh-CN",
        localService: true,
        name: "Tingting (Enhanced)",
        voiceURI: "com.apple.voice.enhanced.zh-CN.Tingting",
      },
      {
        lang: "zh-HK",
        localService: true,
        name: "Sinji",
        voiceURI: "Sinji",
      },
      {
        lang: "zh-TW",
        localService: true,
        name: "Meijia",
        voiceURI: "Meijia",
      },
    ];
    const grouped = groupSystemVoices(macVoices, {
      preferredLanguages: ["en-US", "zh-CN"],
      selectedVoiceId: "Eddy (\u82f1\u8bed\uff08\u82f1\u56fd\uff09)",
    });

    expect(grouped.preferred.map((voice) => voice.value)).toEqual([
      "com.apple.voice.compact.en-US.Samantha",
      "com.apple.voice.enhanced.zh-CN.Tingting",
      "Meijia",
      "Sinji",
    ]);
    expect(grouped.preferred.map((voice) => voice.label)).toEqual([
      "Samantha",
      "Tingting (Enhanced)",
      "Meijia",
      "Sinji",
    ]);
    expect(grouped.other).toEqual([
      { label: "Thomas", value: "com.apple.voice.compact.fr-FR.Thomas" },
    ]);

    // A Chinese reader gets the Chinese voices first.
    expect(
      groupSystemVoices(macVoices, {
        preferredLanguages: ["zh-CN", "en-US"],
      }).preferred.map((voice) => voice.label),
    ).toEqual(["Tingting (Enhanced)", "Meijia", "Sinji", "Samantha"]);

    // With no installed voice in the Human's language, the OS default voice's
    // language comes first and every other language stays selectable, along
    // with a saved voice the curation would otherwise leave out.
    const japanese = groupSystemVoices(macVoices, {
      preferredLanguages: ["ja-JP"],
      selectedVoiceId: "Google \u666e\u901a\u8bdd",
    });
    expect(japanese.preferred.map((voice) => voice.label)).toEqual([
      "Samantha",
    ]);
    expect(japanese.other.map((voice) => voice.label)).toEqual([
      "Thomas",
      "Tingting (Enhanced)",
      "Sinji",
      "Meijia",
      "Google \u666e\u901a\u8bdd",
    ]);
  });

  it("curates common bilingual Windows voices across Edge Natural and built-in SAPI, and falls back cleanly on English-only hosts", () => {
    const winEdge = groupSystemVoices(
      [
        {
          default: true,
          lang: "en-US",
          localService: true,
          name: "Microsoft David - English (United States)",
          voiceURI: "Microsoft David - English (United States)",
        },
        {
          lang: "zh-CN",
          localService: true,
          name: "Microsoft Yaoyao - Chinese (Simplified, PRC)",
          voiceURI: "Microsoft Yaoyao - Chinese (Simplified, PRC)",
        },
        {
          lang: "zh-CN",
          localService: true,
          name: "Microsoft Huihui - Chinese (Simplified, PRC)",
          voiceURI: "Microsoft Huihui - Chinese (Simplified, PRC)",
        },
        {
          lang: "zh-CN",
          localService: true,
          name: "Microsoft Kangkang - Chinese (Simplified, PRC)",
          voiceURI: "Microsoft Kangkang - Chinese (Simplified, PRC)",
        },
        {
          lang: "zh-CN",
          localService: false,
          name: "Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)",
          voiceURI: "Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)",
        },
        {
          lang: "zh-CN",
          localService: false,
          name: "Microsoft Yunxi Online (Natural) - Chinese (Mainland)",
          voiceURI: "Microsoft Yunxi Online (Natural) - Chinese (Mainland)",
        },
        {
          lang: "zh-CN",
          localService: false,
          name: "Microsoft Xiaoyi Online (Natural) - Chinese (Mainland)",
          voiceURI: "Microsoft Xiaoyi Online (Natural) - Chinese (Mainland)",
        },
        {
          lang: "zh-CN",
          localService: false,
          name: "Microsoft Yunjian Online (Natural) - Chinese (Mainland)",
          voiceURI: "Microsoft Yunjian Online (Natural) - Chinese (Mainland)",
        },
        {
          lang: "zh-TW",
          localService: true,
          name: "Microsoft Hanhan - Chinese (Traditional, Taiwan)",
          voiceURI: "Microsoft Hanhan - Chinese (Traditional, Taiwan)",
        },
      ],
      { preferredLanguages: ["zh-CN"] },
    );

    expect(winEdge.preferred.map((voice) => voice.value)).toEqual([
      "Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)",
      "Microsoft Yunxi Online (Natural) - Chinese (Mainland)",
      "Microsoft Xiaoyi Online (Natural) - Chinese (Mainland)",
      "Microsoft Yunjian Online (Natural) - Chinese (Mainland)",
      "Microsoft Huihui - Chinese (Simplified, PRC)",
      "Microsoft Kangkang - Chinese (Simplified, PRC)",
    ]);
    expect(winEdge.preferred.map((voice) => voice.label)).toEqual([
      "Microsoft Xiaoxiao Online (Natural)",
      "Microsoft Yunxi Online (Natural)",
      "Microsoft Xiaoyi Online (Natural)",
      "Microsoft Yunjian Online (Natural)",
      "Microsoft Huihui",
      "Microsoft Kangkang",
    ]);
    expect(winEdge.other).toEqual([
      {
        label: "Microsoft David",
        value: "Microsoft David - English (United States)",
      },
    ]);

    const englishOnly = groupSystemVoices(
      [
        {
          lang: "en-US",
          localService: true,
          name: "Microsoft David - English (United States)",
          voiceURI: "Microsoft David - English (United States)",
        },
        {
          lang: "en-US",
          localService: true,
          name: "Microsoft Zira - English (United States)",
          voiceURI: "Microsoft Zira - English (United States)",
        },
        {
          lang: "fr-FR",
          localService: true,
          name: "Microsoft Hortense - French (France)",
          voiceURI: "Microsoft Hortense - French (France)",
        },
      ],
      { preferredLanguages: ["en-US"] },
    );
    expect(englishOnly.preferred.map((voice) => voice.value)).toEqual([
      "Microsoft Zira - English (United States)",
      "Microsoft David - English (United States)",
    ]);
  });

  it("keeps TTS download progress monotonic across multi-file verify drops and isolates concurrent model actions", async () => {
    const MB = 1024 * 1024;
    const total = 683 * MB;
    const fixture = setupTtsFixture({
      view: ttsView({
        models: [
          kokoroModel({ state: "absent" }),
          mossTtsModel({
            download: {
              bytes_per_second: 9 * MB,
              done_bytes: 39 * MB,
              source: "modelscope",
              step: "download",
              total_bytes: total,
            },
            state: "downloading",
          }),
          qwenTts06bModel(),
          qwenTts17bModel(),
        ],
        observed_at: "2026-12-08T12:00:00Z",
      }),
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text-to-speech",
    });
    fireEvent.click(within(section).getByRole("button", { name: "Manage…" }));
    const modal = await screen.findByRole("dialog", {
      name: "Manage Text-to-speech models",
    });

    const mossArticle = (await within(modal).findByText("MOSS")).closest(
      "article",
    ) as HTMLElement;
    const kokoroArticle = within(modal)
      .getByText("Kokoro")
      .closest("article") as HTMLElement;

    expect(within(mossArticle).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "6",
    );

    // Mid-download verify drops to 8 MiB with huggingface source: bar must hold 6% and ModelScope.
    fixture.view = ttsView({
      models: [
        kokoroModel({ state: "absent" }),
        mossTtsModel({
          download: {
            bytes_per_second: 0,
            done_bytes: 8 * MB,
            source: "huggingface",
            step: "verify",
            total_bytes: total,
          },
          state: "downloading",
        }),
        qwenTts06bModel(),
        qwenTts17bModel(),
      ],
      observed_at: "2026-12-08T12:00:02Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-tts",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    await waitFor(() =>
      expect(
        within(mossArticle).getByText("Verifying… · ModelScope"),
      ).toBeVisible(),
    );
    expect(within(mossArticle).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "6",
    );

    // Starting Kokoro download while cancelling MOSS keeps each row's own pending state isolated.
    fireEvent.click(
      within(kokoroArticle).getByRole("button", { name: "Download Kokoro" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: false,
        model_id: "kokoro-v1.0-int8",
      }),
    );
    expect(within(kokoroArticle).getByText("Downloading…")).toBeInTheDocument();

    fireEvent.click(
      within(mossArticle).getByRole("button", { name: "Cancel MOSS" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "moss-tts-nano-100m",
      }),
    );
    // MOSS cancelling must not clear Kokoro's accepted Downloading state.
    expect(within(kokoroArticle).getByText("Downloading…")).toBeInTheDocument();
  });

  it("resets TTS high-water progress when computerId changes without unmounting", () => {
    const MB = 1024 * 1024;
    const total = 683 * MB;
    const modelAt = (doneMb: number) =>
      mossTtsModel({
        download: {
          bytes_per_second: 10 * MB,
          done_bytes: doneMb * MB,
          source: "modelscope",
          step: "download",
          total_bytes: total,
        },
        state: "downloading",
      });
    const baseProps = {
      canAct: true,
      canRefresh: true,
      computerOffline: false,
      engine: "local" as const,
      isError: false,
      isLoading: false,
      localSpeech: true,
      onCancel: vi.fn(),
      onDownload: vi.fn(),
      onRefresh: vi.fn(),
      onRemoveRequest: vi.fn(),
      onRetryQuery: vi.fn(),
      onSelectModel: vi.fn(),
      onSwitchToSystem: vi.fn(),
      refreshing: false,
      savingSettings: false,
      tenantId,
    };

    const { rerender } = render(
      <MemoryRouter>
        <VoiceTtsModelRow
          {...baseProps}
          computerId="comp-a"
          models={[modelAt(546)]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "80",
    );

    // Switching to another Computer with the same model ID at 12% must not clamp to 80%.
    rerender(
      <MemoryRouter>
        <VoiceTtsModelRow
          {...baseProps}
          computerId="comp-b"
          models={[modelAt(82)]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "12",
    );
  });
});
