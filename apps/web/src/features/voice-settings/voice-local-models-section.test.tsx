import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
} from "@/features/teamhub/teamhub-types";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { VoiceLocalModelsSection } from "./voice-local-models-section";

const tenantId = "tenant-northstar";
const computerId = "comp-studio";
const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localSpeechActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";

function senseVoice(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: false,
    commercial_notice: null,
    disk_size_bytes: 248_512_512,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "sensevoice-small",
    language_count: 5,
    languages: ["en"],
    license: "MIT",
    license_url: "https://example.com/license",
    name: "SenseVoice Small (INT8)",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 629_145_600,
    state: "absent",
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function speechView(
  model: TeamHubLocalSpeechModel,
  observedAt: string,
): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio",
      status: "online",
    },
    models: [model],
    observed_at: observedAt,
    viewer_is_owner: true,
  };
}

function setup(
  model = senseVoice(),
  view: TeamHubLocalSpeechView = speechView(model, "2026-11-28T10:00:00Z"),
  actionError?: { code: string; status: number },
  settingsOverrides?: {
    local_computer_id?: string;
    local_model_id?: string;
  },
) {
  const runtime = createTestTeamHubRuntime();
  const state = { view };
  const settingsUpdates: unknown[] = [];
  runtime.server
    .on("GET", voicePolicyPath, () => ({
      active_speech_provider: "local" as const,
      local_speech_available: true,
      local_speech_ready: false,
      voice_available: true,
      voice_media_supported: true,
    }))
    .on("GET", voiceSettingsPath, () => ({
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "local" as const,
      use_gpu: true,
      ...settingsOverrides,
    }))
    .on("PUT", voiceSettingsPath, ({ body }) => {
      settingsUpdates.push(body);
      return body;
    })
    .on("GET", localSpeechPath, () => state.view)
    .on("POST", localSpeechActionPath, ({ body }) =>
      actionError
        ? Response.json(
            {
              error: {
                code: actionError.code,
                message: "action failed",
                request_id: "req-1",
              },
            },
            { status: actionError.status },
          )
        : Response.json(
            {
              action: (body as { action: string }).action,
              computer_id: computerId,
              model_id: "sensevoice-small",
            },
            { status: 202 },
          ),
    );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // No TeamHubEventSync: while the realtime stream is down (reconnecting, or
  // closed on a hidden page) no local-speech hint arrives, so only the
  // section's own reads can show the action's effect.
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <VoiceLocalModelsSection
            compact
            computerId={computerId}
            tenantId={tenantId}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime, settingsUpdates, state };
}

async function requestDownload(runtime: TestTeamHubRuntime) {
  const row = (await screen.findByText("SenseVoice Small")).closest(
    "[data-speech-model]",
  ) as HTMLElement;
  const downloadButton = within(row).getByRole("button", {
    name: "Download SenseVoice Small",
  });
  expect(downloadButton).toBeInTheDocument();
  fireEvent.click(downloadButton);
  // The read after TeamHub accepts the action still returns the snapshot the
  // Computer reported before the download started.
  await waitFor(() =>
    expect(
      runtime.server.requestsTo("GET", localSpeechPath).length,
    ).toBeGreaterThanOrEqual(2),
  );
  return row;
}

afterEach(() => {
  cleanup();
});

describe("VoiceLocalModelsSection", () => {
  it("follows an accepted download to Downloaded without a realtime hint", async () => {
    const { runtime, state } = setup();
    const row = await requestDownload(runtime);
    expect(within(row).getByText("Downloading…")).toBeInTheDocument();
    expect(
      within(row).getByRole("button", {
        name: "Cancel SenseVoice Small",
      }),
    ).toBeEnabled();

    // The download finished before any poll saw it as downloading.
    state.view = speechView(
      senseVoice({ state: "idle" }),
      "2026-11-28T10:00:12Z",
    );
    expect(
      await within(row).findByText("Downloaded", undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(
      within(row).getByRole("button", {
        name: "Use SenseVoice Small",
      }),
    ).toBeEnabled();
  });

  it("keeps an accepted download pending while newer snapshots still report the model absent", async () => {
    const { runtime, state } = setup();
    const row = await requestDownload(runtime);
    expect(within(row).getByText("Downloading…")).toBeInTheDocument();

    // The Computer reports again before its download job has started.
    state.view = speechView(senseVoice(), "2026-11-28T10:00:05Z");
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(3),
    );
    expect(within(row).getByText("Downloading…")).toBeInTheDocument();
    expect(within(row).queryByText("Not downloaded")).not.toBeInTheDocument();

    // The job then fails before writing a byte: the wait ends on the failure.
    state.view = speechView(
      senseVoice({
        error: { code: "DOWNLOAD_FAILED", message: "network unreachable" },
        state: "failed",
      }),
      "2026-11-28T10:00:09Z",
    );
    expect(
      await within(row).findByText("Failed", undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(within(row).getByRole("alert")).toHaveTextContent(
      "network unreachable",
    );
  });

  it("keeps a download the Computer did not confirm in time pending until it reports the download", async () => {
    const { runtime, state } = setup(undefined, undefined, {
      code: "LOCAL_SPEECH_ACTION_UNCONFIRMED",
      status: 504,
    });
    const row = await requestDownload(runtime);
    expect(within(row).getByText("Downloading…")).toBeInTheDocument();
    expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();

    // The kit started late and now reports its download.
    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 98_304,
          done_bytes: 225_280,
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:40Z",
    );
    expect(
      await within(row).findByText(
        "0% · 220 KB / 226 MB · 96 KB/s · 41m left",
        undefined,
        { timeout: 4000 },
      ),
    ).toBeInTheDocument();
    expect(within(row).queryByText("Not downloaded")).not.toBeInTheDocument();
    expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();

    // A report between speed measurements carries 0 B/s; the row keeps the
    // last speed instead of dropping the speed and time left.
    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 1_048_576,
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:45Z",
    );
    expect(
      await within(row).findByText(
        "0% · 1 MB / 226 MB · 96 KB/s · 41m left",
        undefined,
        { timeout: 4000 },
      ),
    ).toBeInTheDocument();
  });

  it("says the download is starting until the first bytes arrive", async () => {
    setup(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 0,
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
    );
    const row = (await screen.findByText("SenseVoice Small")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    expect(
      within(row).getByText(
        "Choosing the fastest download source (up to a minute on a slow network)…",
      ),
    ).toBeInTheDocument();
    expect(within(row).queryByText(/0%/)).not.toBeInTheDocument();
  });

  it("keeps showing Verifying when the kit restarts its byte count to hash a file", async () => {
    const { state } = setup(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 237_431_441,
          step: "verify",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
    );
    const row = (await screen.findByText("SenseVoice Small")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    expect(within(row).getByText("Verifying…")).toBeInTheDocument();
    expect(within(row).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "100",
    );

    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 8_388_608,
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:03Z",
    );
    await waitFor(() =>
      expect(
        within(row).getByRole("progressbar").firstElementChild,
      ).toHaveAttribute("data-download-step", "verify"),
    );
    expect(within(row).getByText("Verifying…")).toBeInTheDocument();
    expect(within(row).queryByText(/4%/)).not.toBeInTheDocument();
  });

  it("shows a runtime that cannot load the selected model as an error with next steps", async () => {
    const detail =
      "sensevoice-small worker crashed 2 times in a row with exit status 3221225477";
    const whisper = senseVoice({
      id: "whisper-large-v3-turbo",
      name: "Whisper Large v3 Turbo",
      quality_rating: "high-multilingual",
      state: "idle",
    });
    const failing = senseVoice({
      error: { code: "RUNTIME_ERROR", message: detail },
      state: "idle",
    });
    const { runtime } = setup(failing, {
      ...speechView(failing, "2026-11-28T10:00:00Z"),
      config: {
        keep_loaded_seconds: 900,
        language: "auto",
        model_id: "sensevoice-small",
        use_gpu: true,
      },
      models: [failing, whisper],
      runtime: {
        active_sessions: 0,
        effective_device: "cpu",
        keep_loaded_seconds: 900,
        ram_used_bytes: 0,
        requested_device: "gpu",
        running: true,
        state: "error",
        vram_used_bytes: 0,
      },
    });

    const alert = await screen.findByText("SenseVoice Small failed to load");
    const card = alert.closest("[data-speech-runtime-error]") as HTMLElement;
    // The engine's own output is folded under Technical details.
    const details = within(card)
      .getByText("Technical details")
      .closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details).toHaveTextContent(detail);
    expect(screen.getByText("Runtime error")).toBeInTheDocument();

    const row = screen
      .getAllByText("SenseVoice Small")
      .map((node) => node.closest("[data-speech-model]"))
      .find(Boolean) as HTMLElement;
    expect(within(row).getByText("Failed to load")).toBeInTheDocument();
    expect(within(row).queryByText("In use")).not.toBeInTheDocument();

    expect(
      within(card).getByRole("button", {
        name: "Use Whisper Large v3 Turbo instead",
      }),
    ).toBeEnabled();
    fireEvent.click(within(card).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(1),
    );
    expect(
      await runtime.server.requestsTo("POST", localSpeechActionPath)[0]!.json(),
    ).toMatchObject({ action: "load", model_id: "sensevoice-small" });
  });

  it("keeps a removed model deleting until the Computer reports it gone, even within the same observed second", async () => {
    const { runtime, state } = setup(senseVoice({ state: "idle" }));
    const row = (await screen.findByText("SenseVoice Small")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", {
        name: "SenseVoice Small",
      }),
    );
    fireEvent.click(
      within(row).getByRole("button", {
        name: "Remove from Computer SenseVoice Small",
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(within(row).getByText("Deleting…")).toBeInTheDocument();

    // The Computer's report keeps the request's observed_at (whole seconds);
    // the model's state change still ends the wait.
    state.view = speechView(senseVoice(), "2026-11-28T10:00:00Z");
    expect(
      await within(row).findByRole(
        "button",
        { name: "Download SenseVoice Small" },
        { timeout: 4000 },
      ),
    ).toBeInTheDocument();
  });

  it("renders Qwen3-ASR 0.6B with Qwen brand icon, unified CPU details, and Apache-2.0 license without opt-in disclosure", async () => {
    const qwen3Asr: TeamHubLocalSpeechModel = {
      active: false,
      commercial_notice: null,
      disk_size_bytes: 987_015_347,
      engine: "sherpa-onnx",
      gpu_supported: false,
      id: "qwen3-asr-0.6b",
      language_count: 30,
      languages: ["auto"],
      license: "Apache-2.0",
      license_url: "https://github.com/QwenLM/Qwen3-ASR/blob/main/LICENSE",
      name: "Qwen3-ASR 0.6B (INT8)",
      quality_rating: "high-multilingual",
      ram_estimate_bytes: 2_147_483_648,
      state: "absent",
      vram_estimate_bytes: 0,
    };
    setup(qwen3Asr);

    const row = (await screen.findByText("Qwen3-ASR 0.6B")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    expect(row.querySelector('[data-brand="qwen"]')).toBeInTheDocument();

    fireEvent.click(
      within(row).getByRole("button", { name: "Qwen3-ASR 0.6B" }),
    );
    expect(within(row).getByText("600M")).toBeInTheDocument();
    expect(within(row).getByText("2.0 GB")).toBeInTheDocument();
    expect(within(row).getByText("~30 languages")).toBeInTheDocument();
    expect(within(row).getByText("20+ Chinese dialects")).toBeInTheDocument();
    expect(within(row).getByText("Qwen")).toBeInTheDocument();
    expect(within(row).getByText("sherpa-onnx")).toBeInTheDocument();
    expect(within(row).getByText("CPU only")).toBeInTheDocument();
    expect(within(row).getByText("INT8")).toBeInTheDocument();
    expect(within(row).getByText("Speech")).toBeInTheDocument();
    expect(
      within(row).getByRole("link", { name: /Apache-2\.0/u }),
    ).toHaveAttribute(
      "href",
      "https://github.com/QwenLM/Qwen3-ASR/blob/main/LICENSE",
    );
    expect(
      within(row).getByRole("link", {
        name: /huggingface\.co\/Qwen\/Qwen3-ASR-0\.6B/u,
      }),
    ).toHaveAttribute("href", "https://huggingface.co/Qwen/Qwen3-ASR-0.6B");
    expect(
      within(row).queryByText(/Custom license — opt-in download/u),
    ).not.toBeInTheDocument();
  });

  it("does not clear active voice settings when deleting a model on a different Computer", async () => {
    const { runtime, settingsUpdates } = setup(
      senseVoice({ active: true, state: "idle" }),
      undefined,
      undefined,
      {
        local_computer_id: "comp-other",
        local_model_id: "sensevoice-small",
      },
    );

    const row = (await screen.findByText("SenseVoice Small")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", { name: "SenseVoice Small" }),
    );
    fireEvent.click(
      within(row).getByRole("button", {
        name: "Remove from Computer SenseVoice Small",
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(1),
    );
    expect(settingsUpdates).toEqual([]);
  });
});
