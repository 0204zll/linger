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
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechView,
  TeamHubLocalTtsView,
  TeamHubVoiceMediaPolicy,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ModelsPage } from "./local-models-page";
import { labView } from "./local-models-test-support";

const tenantId = "tenant-northstar";
const computerId = "lab";
const localModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localTtsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";

function ttsSnapshot(
  overrides: Partial<TeamHubLocalTtsView> = {},
): TeamHubLocalTtsView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Lab",
      status: "online",
    },
    models: [
      {
        active: false,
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
        state: "absent",
        streaming: false,
        supports_clone: false,
        voice_count: 20,
        voices: [
          { gender: "female", id: "zf_xiaoyi", language: "zh", name: "Xiaoyi" },
        ],
        vram_estimate_bytes: 0,
      },
    ],
    observed_at: "2026-11-26T13:20:00Z",
    viewer_is_owner: true,
    ...overrides,
  };
}

function speechSnapshot(
  overrides: Partial<TeamHubLocalSpeechView> = {},
): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Lab",
      status: "online",
    },
    config: {
      keep_loaded_seconds: 900,
      language: "auto",
      model_id: "sensevoice-small",
      use_gpu: true,
    },
    models: [
      {
        active: true,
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
        state: "loaded",
        vram_estimate_bytes: 0,
      },
    ],
    observed_at: "2026-11-26T13:20:00Z",
    runtime: {
      active_model: "sensevoice-small",
      active_sessions: 0,
      effective_device: "cpu",
      engine: "sherpa-onnx",
      fallback_detail: null,
      fallback_reason: "cpu_optimal_for_int8",
      idle_remaining_seconds: 800,
      keep_loaded_seconds: 900,
      ram_used_bytes: 500_000_000,
      requested_device: "gpu",
      running: true,
      state: "loaded",
      vram_used_bytes: 0,
    },
    viewer_is_owner: true,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

function renderModelsPage(
  policy: Partial<TeamHubVoiceMediaPolicy>,
  speechView: () => TeamHubLocalSpeechView = () => speechSnapshot(),
  ttsView: () => TeamHubLocalTtsView = () => ttsSnapshot(),
) {
  const runtime = createTestTeamHubRuntime();
  let policyReads = 0;
  const view = labView();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: computerId,
      display_name: "Lab",
      status: "online",
    },
  ];

  runtime.server
    .on("GET", modelSourcePath, () =>
      Response.json({
        computer_id: computerId,
        online: true,
        status: {
          byok: { configured: true, key_saved: true },
          mode: "byok",
          runtime: "pi",
        },
        viewer_is_owner: true,
      }),
    )
    .on("GET", localModelsPath, () => view)
    .on("POST", localModelsPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("GET", localSpeechPath, () => speechView())
    .on("GET", localTtsPath, () => ttsView())
    .on("GET", voicePolicyPath, () => {
      policyReads += 1;
      return {
        active_speech_provider: "local" as const,
        local_speech_available: true,
        local_speech_ready: true,
        voice_available: true,
        voice_media_supported: true,
        ...policy,
      };
    });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const router = createMemoryRouter(
    [
      {
        element: (
          <Suspense fallback={null}>
            <ModelsPage />
          </Suspense>
        ),
        path: "/t/:tenantId/settings/models",
      },
      {
        element: <VoiceSettingsStub />,
        path: "/t/:tenantId/settings/voice",
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/models`] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <TeamHubEventSync />
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { policyReads: () => policyReads, runtime };
}

function VoiceSettingsStub() {
  return <div>Voice settings page {useLocation().search}</div>;
}

describe("ModelsPage Voice tab", () => {
  it("keeps Voice orthogonal to Agent LLM ModelSourceMode, shows independent active dots, and syncs on local-speech hints", async () => {
    let speech = speechSnapshot();
    const { runtime } = renderModelsPage(
      { local_speech_enabled: true },
      () => speech,
    );

    // Agent LLM source is BYOK (active), while Voice ALSO has its own green dot!
    const byokTab = await screen.findByRole("tab", {
      name: /BYOK/u,
      selected: true,
    });
    expect(byokTab.querySelector('[role="img"]')).toBeInTheDocument();

    const voiceTab = await screen.findByRole("tab", { name: /Voice/u });
    await waitFor(() =>
      expect(voiceTab.querySelector('[role="img"]')).toBeInTheDocument(),
    );

    // Click Voice tab -> renders shared VoiceLocalModelsSection, VoiceLocalTtsModelsSection, and Voice settings link
    fireEvent.click(voiceTab);
    expect(await screen.findByText("SenseVoice")).toBeInTheDocument();
    expect(await screen.findByText("Kokoro")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Voice settings/u }),
    ).toHaveAttribute("href", `/t/${tenantId}/settings/voice`);

    // Realtime local-speech invalidation refreshes shared speech view
    speech = speechSnapshot({
      models: [
        {
          ...speech.models[0]!,
          download: {
            bytes_per_second: 10_000_000,
            done_bytes: 198_810_009,
            step: "download",
            total_bytes: 248_512_512,
          },
          state: "downloading",
        },
      ],
    });
    act(() => {
      runtime.events.emitSignal({
        hint: { id: computerId, resource: "local-speech", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });

    expect(
      await screen.findByRole("progressbar", {
        name: /SenseVoice download progress/u,
      }),
    ).toHaveAttribute("aria-valuenow", "80");
  });

  it("marks the Voice tab as failed, not In use, while the speech model cannot load", async () => {
    const healthy = speechSnapshot();
    renderModelsPage({ local_speech_enabled: true }, () =>
      speechSnapshot({
        models: [
          {
            ...healthy.models[0]!,
            error: {
              code: "RUNTIME_ERROR",
              message: "Protobuf parsing failed",
            },
            state: "idle",
          },
        ],
        runtime: {
          ...healthy.runtime!,
          effective_device: undefined,
          state: "error",
        },
      }),
    );

    const voiceTab = await screen.findByRole("tab", { name: /Voice/u });
    expect(
      await within(voiceTab).findByRole("img", {
        name: "Speech-to-text model failed to load",
      }),
    ).toBeInTheDocument();
    expect(
      within(voiceTab).queryByRole("img", { name: "In use" }),
    ).not.toBeInTheDocument();
    // The failure card offers cloud speech, which Settings › Voice sets up.
    fireEvent.click(voiceTab);
    fireEvent.click(
      await screen.findByRole("button", { name: "Switch to Cloud" }),
    );
    expect(
      await screen.findByText("Voice settings page ?tab=cloud"),
    ).toBeInTheDocument();
  });

  it("follows the Model Market with Speech-to-text and Text-to-speech sections under the Local model tab", async () => {
    renderModelsPage({ local_speech_enabled: true });

    const localTab = await screen.findByRole("tab", { name: /Local model/u });
    fireEvent.click(localTab);

    const market = await screen.findByRole("heading", {
      level: 2,
      name: "Model Market",
    });
    const speechToText = screen.getByRole("heading", {
      level: 2,
      name: "Speech-to-text",
    });
    const textToSpeech = screen.getByRole("heading", {
      level: 2,
      name: "Text-to-speech",
    });
    expect(
      market.compareDocumentPosition(speechToText) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      speechToText.compareDocumentPosition(textToSpeech) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Available" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Main model" })).toBeNull();
    expect(await screen.findByText("SenseVoice")).toBeInTheDocument();
    expect(await screen.findByText("Kokoro")).toBeInTheDocument();
  });

  it("offers no Voice tab when the deployment does not offer local speech", async () => {
    const { policyReads } = renderModelsPage({
      active_speech_provider: "cloud",
      local_speech_available: false,
      local_speech_enabled: false,
      local_speech_ready: false,
    });

    expect(
      await screen.findByRole("tab", { name: /BYOK/u, selected: true }),
    ).toBeInTheDocument();
    await waitFor(() => expect(policyReads()).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.queryByRole("tab", { name: /Voice/u })).toBeNull();
  });
});
