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
    default_voice: "zf_001",
    disk_size_bytes: 394_264_576,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "kokoro-v1.1-zh",
    language_count: 2,
    languages: ["zh", "en"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "Kokoro-82M v1.1-zh",
    opt_in_only: false,
    ram_estimate_bytes: 400_000_000,
    sample_rate: 24_000,
    state: "idle",
    streaming: false,
    supports_clone: false,
    voice_count: 103,
    voices: [
      { gender: "female", id: "zf_001", language: "zh", name: "Xiaobei" },
      { gender: "male", id: "zm_010", language: "zh", name: "Yunxi" },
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
    disk_size_bytes: 717_225_984,
    engine: "onnxruntime",
    gpu_supported: false,
    id: "moss-tts-nano-100m",
    language_count: 2,
    languages: ["zh", "en"],
    license: "MOSS-TTS-Nano-License",
    license_url: "https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano",
    name: "MOSS-TTS-Nano-100M",
    opt_in_only: true,
    ram_estimate_bytes: 700_000_000,
    sample_rate: 48_000,
    state: "absent",
    streaming: true,
    supports_clone: false,
    voice_count: 9,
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
      model_id: "kokoro-v1.1-zh",
      response_format: "wav",
      speed: 1,
      use_gpu: false,
      voice: "zf_001",
    },
    models: [
      kokoroModel(),
      mossTtsModel(),
      qwenTts06bModel(),
      qwenTts17bModel(),
    ],
    observed_at: "2026-12-01T12:00:00Z",
    runtime: {
      active_model: "kokoro-v1.1-zh",
      active_sessions: 0,
      default_voice: "zf_001",
      effective_device: "cpu",
      engine: "sherpa-onnx",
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
      tts_model_id: "kokoro-v1.1-zh",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_voice: "zf_001",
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
        model: "kokoro-v1.1-zh",
        requested_device: "cpu" as const,
        sample_rate: 24_000,
        voice: "zf_001",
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
  it("renders Read aloud scannable cards, hides GPU coexistence for CPU-only Kokoro, and plays inline language-matched preview", async () => {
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

    const section = await screen.findByRole("region", { name: "Read aloud" });
    const kokoroCard = (
      await within(section).findByText("Kokoro-82M v1.1-zh")
    ).closest("[data-tts-model='kokoro-v1.1-zh']") as HTMLElement;
    expect(kokoroCard).toBeInTheDocument();
    expect(within(kokoroCard).getByText("Recommended")).toBeInTheDocument();
    expect(
      within(kokoroCard).getAllByText("CPU").length,
    ).toBeGreaterThanOrEqual(1);
    expect(within(kokoroCard).getByText("In use")).toBeInTheDocument();

    // Never leak internal engine slugs or RANK=3 jargon in the main card surface.
    expect(within(section).queryByText("sherpa-onnx")).toBeNull();
    expect(within(section).queryByText("onnxruntime")).toBeNull();
    expect(within(section).queryByText("speech.cpp")).toBeNull();
    expect(within(section).queryByText(/RANK=3/u)).toBeNull();
    expect(
      within(section).queryByRole("combobox", { name: "TTS model" }),
    ).toBeNull();

    // TS-15: CPU-only model hides the GPU coexistence control.
    expect(
      within(section).queryByRole("combobox", {
        name: "Share GPU with chat model",
      }),
    ).toBeNull();

    // Expanding Kokoro reveals specs without overwriting tts_model_id.
    fireEvent.click(
      within(kokoroCard).getByRole("button", { name: "Kokoro-82M v1.1-zh" }),
    );
    expect(within(kokoroCard).getByText("Sentence")).toBeInTheDocument();
    expect(within(kokoroCard).getByText("24 kHz")).toBeInTheDocument();

    // Toggles persist to voice-settings
    const readButtonSwitch = within(section).getByRole("switch", {
      name: "Read-aloud button",
    });
    expect(readButtonSwitch).toBeChecked();
    fireEvent.click(readButtonSwitch);
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_show_read_button: false,
      }),
    );

    const autoReadSwitch = within(section).getByRole("switch", {
      name: "Auto-read Agent replies",
    });
    expect(autoReadSwitch).not.toBeChecked();
    fireEvent.click(autoReadSwitch);
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_auto_read_reply: true,
      }),
    );

    // Speed & Volume sliders update badges and persist
    const speedSlider = within(section).getByRole("slider", { name: "Speed" });
    fireEvent.change(speedSlider, { target: { value: "1.25" } });
    fireEvent.blur(speedSlider);
    expect(within(section).getByText("1.25x")).toBeInTheDocument();
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ tts_speed: 1.25 }),
    );

    const volumeSlider = within(section).getByRole("slider", {
      name: "Volume",
    });
    fireEvent.change(volumeSlider, { target: { value: "80" } });
    fireEvent.blur(volumeSlider);
    expect(within(section).getByText("80%")).toBeInTheDocument();
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ tts_volume: 80 }),
    );

    // TS-11: Inline Preview lives inside the same Voice row and matches voice language (zh -> Chinese sample).
    const voiceRow = section.querySelector(
      "[data-tts-voice-row]",
    ) as HTMLElement;
    expect(voiceRow).not.toBeNull();
    expect(
      within(voiceRow).getByRole("combobox", { name: "Voice" }),
    ).toHaveTextContent(/Xiaobei · Female/u);
    fireEvent.click(within(voiceRow).getByRole("button", { name: "Preview" }));
    await waitFor(() =>
      expect(fixture.synthesizeRequests).toContainEqual(
        expect.objectContaining({
          input:
            "\u4f60\u597d\uff0c\u8fd9\u662f Linger \u6717\u8bfb\u7684\u97f3\u8272\u8bd5\u542c\u793a\u4f8b\u3002",
          model_id: "kokoro-v1.1-zh",
          use_gpu: true,
          voice: "zf_001",
        }),
      ),
    );
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(1));
    expect(audioInstances[0]?.volume).toBeCloseTo(0.8);
    vi.unstubAllGlobals();
  });

  it("handles MOSS opt-in license review, non-mutating download & cancel, Use switch, and confirmed Remove inside expanded details", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "kokoro-v1.1-zh",
        tts_voice: "zf_001",
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", { name: "Read aloud" });
    const mossCard = (
      await within(section).findByText("MOSS-TTS-Nano-100M")
    ).closest("[data-tts-model='moss-tts-nano-100m']") as HTMLElement;
    const qwenCard = within(section)
      .getByText("Qwen3-TTS 0.6B")
      .closest("[data-tts-model='qwen3-tts-0.6b-customvoice']") as HTMLElement;
    const kokoroCard = within(section)
      .getByText("Kokoro-82M v1.1-zh")
      .closest("[data-tts-model='kokoro-v1.1-zh']") as HTMLElement;

    // Expanding MOSS reveals Streaming + 48 kHz WITHOUT overwriting active tts_model_id (TS-10).
    fireEvent.click(
      within(mossCard).getByRole("button", { name: "MOSS-TTS-Nano-100M" }),
    );
    expect(within(mossCard).getByText("Streaming")).toBeInTheDocument();
    expect(within(mossCard).getByText("48 kHz")).toBeInTheDocument();
    expect(within(section).queryByText(/GB 45438-2025/u)).toBeNull();
    expect(fixture.settingsUpdates).toEqual([]);

    // Download MOSS-TTS-Nano-100M (opt_in_only + commercial_notice opens review modal first)
    fireEvent.click(
      within(mossCard).getByRole("button", {
        name: "Download MOSS-TTS-Nano-100M",
      }),
    );
    const licenseDialog = await screen.findByRole("dialog");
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
    // Starting a download must NOT overwrite the user's active tts_model_id!
    expect(fixture.settingsUpdates).toEqual([]);

    // Live local-tts SSE invalidation shows progressbar and Cancel
    fixture.view = ttsView({
      models: [
        kokoroModel(),
        mossTtsModel({
          download: {
            bytes_per_second: 10_485_760,
            done_bytes: 358_612_992,
            step: "download",
            total_bytes: 717_225_984,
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

    const progress = await within(mossCard).findByRole("progressbar", {
      name: /MOSS-TTS-Nano-100M download progress/u,
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );

    fireEvent.click(
      within(mossCard).getByRole("button", {
        name: "Cancel MOSS-TTS-Nano-100M",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "moss-tts-nano-100m",
      }),
    );

    // Download Qwen3-TTS 0.6B (Apache-2.0, opt_in_only: false -> direct download, no RANK=3, no tts_model_id mutation)
    fireEvent.click(
      within(qwenCard).getByRole("button", {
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
    expect(fixture.settingsUpdates).toEqual([]);

    // Once Qwen3-TTS 0.6B finishes downloading, clicking Use explicitly switches active model and reveals GPU coexistence.
    fixture.view = ttsView({
      models: [
        kokoroModel(),
        mossTtsModel(),
        qwenTts06bModel({ state: "idle" }),
        qwenTts17bModel(),
      ],
      observed_at: "2026-12-01T12:00:08Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: { id: computerId, resource: "local-tts", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });

    const useQwen = await within(qwenCard).findByRole("button", {
      name: "Use Qwen3-TTS 0.6B",
    });
    fireEvent.click(useQwen);
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "vivian",
      }),
    );
    expect(
      await within(section).findByRole("combobox", {
        name: "Share GPU with chat model",
      }),
    ).toBeInTheDocument();
    expect(within(section).queryByText(/RANK=3/u)).toBeNull();

    // Expand Kokoro (downloaded) and remove via Remove from Computer with confirmation dialog
    fireEvent.click(
      within(kokoroCard).getByRole("button", { name: "Kokoro-82M v1.1-zh" }),
    );
    const removeButton = within(kokoroCard).getByRole("button", {
      name: "Remove from Computer Kokoro-82M v1.1-zh",
    });
    expect(removeButton).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(removeButton);

    const deleteDialog = await screen.findByRole("dialog");
    expect(
      within(deleteDialog).getByText("Delete read-aloud model?"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "remove",
        model_id: "kokoro-v1.1-zh",
      }),
    );
  });

  it("marks only the failing model on runtime error without active_model so healthy models keep Use", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "kokoro-v1.1-zh",
        tts_voice: "zf_001",
      },
      view: {
        config: {
          keep_loaded_seconds: 600,
          language: "auto",
          model_id: "kokoro-v1.1-zh",
          response_format: "wav",
          speed: 1,
          use_gpu: false,
          voice: "zf_001",
        },
        models: [
          kokoroModel({ state: "idle" }),
          qwenTts06bModel({ active: false, state: "idle" }),
        ],
        runtime: {
          active_model: "",
          active_sessions: 0,
          default_voice: "zf_001",
          effective_device: "cpu",
          engine: "sherpa-onnx",
          keep_loaded_seconds: 600,
          ram_used_bytes: 0,
          requested_device: "cpu",
          running: false,
          state: "error",
          vram_used_bytes: 0,
        },
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", { name: "Read aloud" });
    const kokoroCard = (
      await within(section).findByText("Kokoro-82M v1.1-zh")
    ).closest("[data-tts-model='kokoro-v1.1-zh']") as HTMLElement;
    const qwenCard = within(section)
      .getByText("Qwen3-TTS 0.6B")
      .closest("[data-tts-model='qwen3-tts-0.6b-customvoice']") as HTMLElement;

    expect(within(kokoroCard).getByText("Failed to load")).toBeInTheDocument();
    expect(within(qwenCard).queryByText("Failed to load")).toBeNull();
    expect(
      within(qwenCard).getByRole("button", { name: "Use Qwen3-TTS 0.6B" }),
    ).toBeEnabled();
  });

  it("does not auto-mark newly downloaded models In use when tts_model_id is unset, and clears tts_model_id on active removal", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: undefined,
        tts_voice: null,
      },
      view: {
        config: {
          keep_loaded_seconds: 600,
          language: "auto",
          model_id: "",
          response_format: "wav",
          speed: 1,
          use_gpu: false,
          voice: "",
        },
        models: [
          kokoroModel({ active: false, state: "absent" }),
          qwenTts06bModel({ active: false, state: "idle" }),
        ],
        runtime: undefined,
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", { name: "Read aloud" });
    const qwenCard = (
      await within(section).findByText("Qwen3-TTS 0.6B")
    ).closest("[data-tts-model='qwen3-tts-0.6b-customvoice']") as HTMLElement;

    // Downloaded but never selected via Use -> must show Downloaded + Use, not In use.
    expect(within(qwenCard).getByText("Downloaded")).toBeInTheDocument();
    expect(within(qwenCard).queryByText("In use")).toBeNull();
    fireEvent.click(
      within(qwenCard).getByRole("button", { name: "Use Qwen3-TTS 0.6B" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "vivian",
      }),
    );

    // Removing the now-active model clears tts_model_id and tts_voice back to null.
    fireEvent.click(
      within(qwenCard).getByRole("button", { name: "Qwen3-TTS 0.6B" }),
    );
    fireEvent.click(
      within(qwenCard).getByRole("button", {
        name: "Remove from Computer Qwen3-TTS 0.6B",
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_model_id: "",
        tts_voice: null,
      }),
    );
  });

  it("filters searchable system voices by localized language name and tracks aria-activedescendant", async () => {
    const manyVoices = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        lang: "en-US",
        name: `English Voice ${idx + 1}`,
        voiceURI: `en-${idx + 1}`,
      })),
      { lang: "zh-CN", name: "Tingting", voiceURI: "Tingting" },
    ];
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        cancel: vi.fn(),
        getVoices: () => manyVoices,
        removeEventListener: vi.fn(),
        speak: vi.fn(),
      },
    });
    const fixture = setupTtsFixture({
      settings: { tts_engine: "system", tts_voice: null },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", { name: "Read aloud" });
    fireEvent.click(within(section).getByRole("combobox", { name: "Voice" }));
    const searchbox = await screen.findByRole("searchbox", {
      name: "Filter voices",
    });
    expect(searchbox).toHaveAttribute("aria-activedescendant");

    // Typing localized language heading ("Chinese") matches "Tingting (zh-CN)".
    fireEvent.change(searchbox, { target: { value: "Chinese" } });
    const tingtingOption = await screen.findByRole("option", {
      name: "Tingting (zh-CN)",
    });
    expect(tingtingOption).toHaveAttribute("id");
    expect(searchbox).toHaveAttribute(
      "aria-activedescendant",
      tingtingOption.getAttribute("id"),
    );
  });

  it("shows Voice cloning consent notice only when a voice declares is_clone", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "clone_custom_1",
      },
      view: {
        models: [
          kokoroModel(),
          qwenTts06bModel({
            state: "idle",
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

    const section = await screen.findByRole("region", { name: "Read aloud" });
    expect(
      await within(section).findByText("Voice cloning consent"),
    ).toBeInTheDocument();
    expect(
      within(section).getByText(/speaker's clear permission/u),
    ).toBeInTheDocument();
  });

  it("degrades gracefully for older localmodels kits and lets users switch to grouped System voice", async () => {
    const spokenTexts: string[] = [];
    const speak = vi.fn((utterance: { onend?: () => void; text: string }) => {
      spokenTexts.push(utterance.text);
      queueMicrotask(() => utterance.onend?.());
    });
    const cancel = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        cancel,
        getVoices: () => [
          { lang: "fr-FR", name: "Amelie", voiceURI: "Amelie" },
          { lang: "en-US", name: "Samantha", voiceURI: "Samantha" },
          { lang: "zh-CN", name: "Tingting", voiceURI: "Tingting" },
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

    const section = await screen.findByRole("region", { name: "Read aloud" });
    expect(
      await within(section).findByText(
        "Update Linger Desktop to use local read-aloud models",
      ),
    ).toBeInTheDocument();

    fireEvent.click(
      within(section).getByRole("button", { name: "Use system voice" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "system",
        tts_voice: null,
      }),
    );

    // Open grouped System voice picker: English group is pinned above Chinese & French in EN UI.
    fireEvent.click(within(section).getByRole("combobox", { name: "Voice" }));
    const groups = await screen.findAllByRole("group");
    expect(groups[0]).toHaveAccessibleName("English");

    // Pick Tingting (zh-CN) -> inline Preview speaks Chinese sample!
    fireEvent.click(screen.getByRole("option", { name: /Tingting/u }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ tts_voice: "Tingting" }),
    );
    fireEvent.click(within(section).getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(spokenTexts[0]).toBe(
      "\u4f60\u597d\uff0c\u8fd9\u662f Linger \u6717\u8bfb\u7684\u97f3\u8272\u8bd5\u542c\u793a\u4f8b\u3002",
    );
    vi.unstubAllGlobals();
  });

  it("removes Cloud API from engine options and shows a 1-click migration notice for legacy tts_engine=cloud", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_engine: "cloud",
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", { name: "Read aloud" });
    expect(
      await within(section).findByText(
        "Cloud read-aloud is no longer available",
      ),
    ).toBeInTheDocument();

    // Engine combobox lists ONLY On-device (Local) and System voice.
    fireEvent.click(
      within(section).getByRole("combobox", { name: "Read-aloud engine" }),
    );
    const optionNames = (await screen.findAllByRole("option")).map(
      (option) => option.textContent,
    );
    expect(optionNames).toEqual(["On-device (Local)", "System voice"]);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

    // 1-click migration to local engine selects the default voice for the local model.
    fireEvent.click(
      within(section).getByRole("button", { name: "Use on-device (Local)" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "local",
        tts_voice: "zf_001",
      }),
    );
  });

  it("hides GPU coexistence when use_gpu is false even for GPU-capable TTS models", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "vivian",
        use_gpu: false,
      },
      view: {
        models: [
          kokoroModel(),
          qwenTts06bModel({ active: true, state: "idle" }),
        ],
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", { name: "Read aloud" });
    await within(section).findByText("Qwen3-TTS 0.6B");
    expect(
      within(section).queryByRole("combobox", {
        name: "Share GPU with chat model",
      }),
    ).toBeNull();
  });

  it("exposes Refresh when local TTS is unavailable (NOT_REPORTED/TOOL_FAILED), surfaces idle runtime errors, omits unbacked unload_chat, and resets tts_voice on engine/model switch", async () => {
    const refreshCalls: number[] = [];
    const fixture = setupTtsFixture({
      settings: {
        // Legacy persisted unload_chat value should coerce cleanly to yield_to_llm
        tts_coexist_policy: "unload_chat",
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "vivian",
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

    const section = await screen.findByRole("region", { name: "Read aloud" });
    // Both header refresh icon button and notice Refresh button must be available
    // even while view.available === false.
    const noticeRefreshButton = await within(section).findByRole("button", {
      name: "Refresh",
    });
    fireEvent.click(noticeRefreshButton);
    await waitFor(() => expect(refreshCalls).toHaveLength(1));

    // Now transition to available with an idle GPU model carrying a load/runtime error
    // plus a second downloaded model with no default voice.
    fixture.view = ttsView({
      models: [
        qwenTts06bModel({
          active: true,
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
        active_model: "qwen3-tts-0.6b-customvoice",
        active_sessions: 0,
        default_voice: "vivian",
        effective_device: "cpu",
        engine: "speech.cpp",
        keep_loaded_seconds: 600,
        ram_used_bytes: 0,
        requested_device: "gpu",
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

    // Error must surface even though model.state === "idle".
    expect(
      await within(section).findByText("Failed to load"),
    ).toBeInTheDocument();
    expect(within(section).getByRole("alert")).toHaveTextContent(
      "ONNX runtime DLL failed to initialize",
    );

    // Coexistence select only exposes backed options (no unload_chat).
    fireEvent.click(
      within(section).getByRole("combobox", {
        name: "Share GPU with chat model",
      }),
    );
    expect(
      await screen.findByRole("option", {
        name: "Pause read aloud when GPU is busy (Recommended)",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Keep both loaded (15 min idle)" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Unload chat model/u }),
    ).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

    // Switching to a downloaded model with no default voice explicitly clears tts_voice: null.
    const mossCard = within(section)
      .getByText("MOSS-TTS-Nano-100M")
      .closest("[data-tts-model='moss-tts-nano-100m']") as HTMLElement;
    fireEvent.click(
      within(mossCard).getByRole("button", { name: "Use MOSS-TTS-Nano-100M" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: null,
      }),
    );

    // Switching engine from local to system via engine select clears tts_voice: null.
    fireEvent.click(
      within(section).getByRole("combobox", { name: "Read-aloud engine" }),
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
  });

  it("keeps Download pending and polling after HTTP 202 while snapshot stays absent, then clears once state advances", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setupTtsFixture({
        settings: {
          tts_model_id: "qwen3-tts-0.6b-customvoice",
          tts_voice: "vivian",
        },
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      // Render without TeamHubEventSync so only local-tts polling updates state.
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture.runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const section = screen.getByRole("region", { name: "Read aloud" });
      const qwenCard = within(section)
        .getByText("Qwen3-TTS 0.6B")
        .closest(
          "[data-tts-model='qwen3-tts-0.6b-customvoice']",
        ) as HTMLElement;
      expect(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      ).toBeEnabled();

      // Click Download -> HTTP 202 accepted, snapshot still reports "absent" with stale observed_at.
      fireEvent.click(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: true,
        model_id: "qwen3-tts-0.6b-customvoice",
      });
      expect(within(qwenCard).getByText("Downloading…")).toBeInTheDocument();
      expect(within(qwenCard).queryByText(/Not downloaded/u)).toBeNull();
      expect(
        within(qwenCard).getByRole("button", {
          name: "Cancel Qwen3-TTS 0.6B",
        }),
      ).toBeEnabled();

      // Polling continues while snapshot remains stale "absent".
      const readsAfterAccept = fixture.runtime.server.requestsTo(
        "GET",
        localTtsPath,
      ).length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(
        fixture.runtime.server.requestsTo("GET", localTtsPath).length,
      ).toBeGreaterThan(readsAfterAccept);
      expect(within(qwenCard).getByText("Downloading…")).toBeInTheDocument();

      // Advancing model.state to "downloading" hands off to live download progress cleanly.
      fixture.view = ttsView({
        models: [
          kokoroModel(),
          mossTtsModel(),
          qwenTts06bModel({
            download: {
              bytes_per_second: 10_485_760,
              done_bytes: 606_664_130,
              step: "download",
              total_bytes: 1_213_328_261,
            },
            state: "downloading",
          }),
          qwenTts17bModel(),
        ],
        observed_at: "2026-12-01T12:00:05Z",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(
        within(qwenCard).getByRole("progressbar", {
          name: /Qwen3-TTS 0\.6B download progress/u,
        }),
      ).toHaveAttribute("aria-valuenow", "50");

      // Completing download to "idle" stops polling cleanly.
      fixture.view = ttsView({
        models: [
          kokoroModel(),
          mossTtsModel(),
          qwenTts06bModel({ state: "idle" }),
          qwenTts17bModel(),
        ],
        observed_at: "2026-12-01T12:00:10Z",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(within(qwenCard).getByText("In use")).toBeInTheDocument();
      const readsAtIdle = fixture.runtime.server.requestsTo(
        "GET",
        localTtsPath,
      ).length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(
        fixture.runtime.server.requestsTo("GET", localTtsPath).length,
      ).toBe(readsAtIdle);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears Cancel/Remove pending state when observed_at advances, clears stale pending state after 60s timeout, and clears immediately on hard error", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setupTtsFixture({
        settings: {
          tts_model_id: "kokoro-v1.1-zh",
          tts_voice: "zf_001",
        },
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture.runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const section = screen.getByRole("region", { name: "Read aloud" });
      const kokoroCard = within(section)
        .getByText("Kokoro-82M v1.1-zh")
        .closest("[data-tts-model='kokoro-v1.1-zh']") as HTMLElement;
      const qwenCard = within(section)
        .getByText("Qwen3-TTS 0.6B")
        .closest(
          "[data-tts-model='qwen3-tts-0.6b-customvoice']",
        ) as HTMLElement;

      // 1. Expand Kokoro and click Remove from Computer -> HTTP 202 keeps "Deleting…" until observed_at advances.
      fireEvent.click(
        within(kokoroCard).getByRole("button", { name: "Kokoro-82M v1.1-zh" }),
      );
      fireEvent.click(
        within(kokoroCard).getByRole("button", {
          name: "Remove from Computer Kokoro-82M v1.1-zh",
        }),
      );
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: "Delete",
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(kokoroCard).getByText("Deleting…")).toBeInTheDocument();
      expect(
        within(kokoroCard).getByRole("button", {
          name: "Remove from Computer Kokoro-82M v1.1-zh",
        }),
      ).toBeDisabled();

      // Advancing observed_at clears the pending Remove state cleanly.
      fixture.view = ttsView({
        models: [
          kokoroModel({ state: "idle" }),
          mossTtsModel(),
          qwenTts06bModel(),
          qwenTts17bModel(),
        ],
        observed_at: "2026-12-01T12:00:08Z",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(within(kokoroCard).queryByText("Deleting…")).toBeNull();
      expect(
        within(kokoroCard).getByRole("button", {
          name: "Remove from Computer Kokoro-82M v1.1-zh",
        }),
      ).toBeEnabled();

      // 2. Download Qwen3-TTS 0.6B directly on its card (without changing active model) and verify
      //    60s timeout clears stale HTTP 202 pending state cleanly (stopping polling with no error banner),
      //    and surfaces the unconfirmed message when the action returned LOCAL_TTS_ACTION_UNCONFIRMED.
      fireEvent.click(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(qwenCard).getByText("Downloading…")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(qwenCard).queryByText("Downloading…")).toBeNull();
      expect(
        within(section).queryByText(/did not confirm the action in time/u),
      ).toBeNull();
      expect(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      ).toBeEnabled();
      const readsAfterAcceptedTimeout = fixture.runtime.server.requestsTo(
        "GET",
        localTtsPath,
      ).length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(
        fixture.runtime.server.requestsTo("GET", localTtsPath).length,
      ).toBe(readsAfterAcceptedTimeout);

      fixture.runtime.server.on("POST", localTtsActionPath, () =>
        Response.json(
          {
            error: {
              code: "LOCAL_TTS_ACTION_UNCONFIRMED",
              message: "The Computer did not confirm the TTS action in time",
              request_id: "req-unconfirmed",
            },
          },
          { status: 504 },
        ),
      );
      fireEvent.click(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(qwenCard).getByText("Downloading…")).toBeInTheDocument();
      expect(
        within(section).queryByText(/did not confirm the action in time/u),
      ).toBeNull();

      // After 60 seconds with no snapshot advance, pending state clears and error appears.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(within(qwenCard).queryByText("Downloading…")).toBeNull();
      expect(
        within(section).getByText(/did not confirm the action in time/u),
      ).toBeInTheDocument();
      expect(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      ).toBeEnabled();

      // 3. Hard non-LOCAL_TTS_ACTION_UNCONFIRMED error clears pending state immediately.
      fixture.runtime.server.on("POST", localTtsActionPath, () =>
        Response.json(
          {
            error: {
              code: "LOCAL_TTS_JOB_RUNNING",
              message: "The Computer is already working on a TTS model job",
              request_id: "req-job-running",
            },
          },
          { status: 409 },
        ),
      );
      fireEvent.click(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(qwenCard).queryByText("Downloading…")).toBeNull();
      expect(
        within(section).getByText(/already running on this Computer/u),
      ).toBeInTheDocument();
      expect(
        within(qwenCard).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      ).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Cancel pending until observed_at advances and ignores stale out-of-order Download settlements", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setupTtsFixture({
        settings: {
          tts_model_id: "qwen3-tts-0.6b-customvoice",
          tts_voice: "vivian",
        },
      });
      let resolveDownload!: (response: Response) => void;
      let resolveCancel!: (response: Response) => void;
      const downloadPromise = new Promise<Response>((resolve) => {
        resolveDownload = resolve;
      });
      const cancelPromise = new Promise<Response>((resolve) => {
        resolveCancel = resolve;
      });
      fixture.runtime.server.on("POST", localTtsActionPath, ({ body }) => {
        fixture.actions.push(body);
        const parsed = body as { action: string };
        return parsed.action === "cancel" ? cancelPromise : downloadPromise;
      });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture.runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const section = screen.getByRole("region", { name: "Read aloud" });

      // Start Download (stays in flight), then immediately click Cancel before Download settles.
      fireEvent.click(
        within(section).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      );
      expect(within(section).getByText("Downloading…")).toBeInTheDocument();

      fireEvent.click(
        within(section).getByRole("button", {
          name: "Cancel Qwen3-TTS 0.6B",
        }),
      );
      expect(within(section).getByText("Cancelling…")).toBeInTheDocument();
      expect(
        within(section).getByRole("button", {
          name: "Cancel Qwen3-TTS 0.6B",
        }),
      ).toBeDisabled();

      // Newer Cancel POST settles FIRST (HTTP 202) while snapshot observed_at is still stale.
      resolveCancel(
        Response.json(
          {
            action: "cancel",
            computer_id: computerId,
            model_id: "qwen3-tts-0.6b-customvoice",
          },
          { status: 202 },
        ),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(section).getByText("Cancelling…")).toBeInTheDocument();

      // Earlier Download POST settles LATE with 504 LOCAL_TTS_ACTION_UNCONFIRMED:
      // must NOT overwrite Cancelling… back to Downloading… or raise a stale error.
      resolveDownload(
        Response.json(
          {
            error: {
              code: "LOCAL_TTS_ACTION_UNCONFIRMED",
              message: "The Computer did not confirm the TTS action in time",
              request_id: "req-stale-download",
            },
          },
          { status: 504 },
        ),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(section).getByText("Cancelling…")).toBeInTheDocument();
      expect(within(section).queryByText("Downloading…")).toBeNull();
      expect(
        within(section).queryByText(/did not confirm the action in time/u),
      ).toBeNull();

      // Advancing observed_at clears the Cancel pending state cleanly.
      fixture.view = ttsView({
        models: [
          kokoroModel(),
          mossTtsModel(),
          qwenTts06bModel({ state: "absent" }),
          qwenTts17bModel(),
        ],
        observed_at: "2026-12-01T12:00:12Z",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(within(section).queryByText("Cancelling…")).toBeNull();
      expect(
        within(section).getByRole("button", {
          name: "Download Qwen3-TTS 0.6B",
        }),
      ).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });
});
