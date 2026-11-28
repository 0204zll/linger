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

function setup(model = senseVoice()) {
  const runtime = createTestTeamHubRuntime();
  const state = { view: speechView(model, "2026-11-28T10:00:00Z") };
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
    }))
    .on("GET", localSpeechPath, () => state.view)
    .on("POST", localSpeechActionPath, ({ body }) =>
      Response.json(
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
  return { runtime, state };
}

async function requestDownload(runtime: TestTeamHubRuntime) {
  const row = (await screen.findByText("SenseVoice Small (INT8)")).closest(
    "[data-speech-model]",
  ) as HTMLElement;
  expect(within(row).getByText("Not downloaded")).toBeInTheDocument();
  fireEvent.click(within(row).getByRole("button", { name: "Download" }));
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
    expect(within(row).getByRole("button", { name: "Cancel" })).toBeEnabled();

    // The download finished before any poll saw it as downloading.
    state.view = speechView(
      senseVoice({ state: "idle" }),
      "2026-11-28T10:00:12Z",
    );
    expect(
      await within(row).findByText("Downloaded", undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Use" })).toBeEnabled();
  });

  it("stops following the download once a newer snapshot reports the model absent", async () => {
    const { runtime, state } = setup();
    const row = await requestDownload(runtime);
    expect(within(row).getByText("Downloading…")).toBeInTheDocument();

    state.view = speechView(senseVoice(), "2026-11-28T10:00:05Z");
    expect(
      await within(row).findByText("Not downloaded", undefined, {
        timeout: 4000,
      }),
    ).toBeInTheDocument();
    const reads = runtime.server.requestsTo("GET", localSpeechPath).length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    });
    expect(runtime.server.requestsTo("GET", localSpeechPath)).toHaveLength(
      reads,
    );
  });

  it("keeps a removed model deleting until the Computer reports it gone, even within the same observed second", async () => {
    const { runtime, state } = setup(senseVoice({ state: "idle" }));
    const row = (await screen.findByText("SenseVoice Small (INT8)")).closest(
      "[data-speech-model]",
    ) as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", {
        name: "Delete SenseVoice Small (INT8)",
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
      await within(row).findByText("Not downloaded", undefined, {
        timeout: 4000,
      }),
    ).toBeInTheDocument();
  });
});
