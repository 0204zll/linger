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
  deviceStorageKey,
  readCloudLiveProvider,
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
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { VoiceSettingsPage } from "./voice-settings-page";
import { resolveSpeechComputer } from "./voice-settings-queries";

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
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: undefined,
  });
});

async function findListening(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: "Speech to text" });
}

function speechRow(container: HTMLElement, modelId: string): HTMLElement {
  const row = container.querySelector(`[data-speech-model="${modelId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row ${modelId}`);
  return row;
}

async function findSpeechRow(
  container: HTMLElement,
  modelId: string,
): Promise<HTMLElement> {
  return waitFor(() => speechRow(container, modelId));
}

function sourceTab(source: "cloud" | "local"): HTMLElement {
  const tab = screen
    .getByRole("tablist", { name: "Voice mode" })
    .querySelector(`[data-voice-source="${source}"] [role="tab"]`);
  if (!(tab instanceof HTMLElement)) throw new Error(`no ${source} tab`);
  return tab;
}

function sourcePanel(source: "cloud" | "local"): HTMLElement | null {
  return document.querySelector(`[data-voice-source-panel="${source}"]`);
}

function providerKeyRow(
  keys: HTMLElement,
  provider: "soniox" | "xai" | "openai",
) {
  return keys.querySelector(
    `[data-voice-provider-key="${provider}"]`,
  ) as HTMLElement;
}

describe("VoiceSettingsPage", () => {
  it("shows the Local panel for a saved local choice, views Cloud from its tab, and switches only from Switch to Cloud", async () => {
    const fixture = setupFixture({
      policy: { xai_key: { can_save: true, source: "stored" } },
    });
    renderVoicePage(fixture);

    const listening = await findListening();
    await findSpeechRow(listening, "whisper-large-v3-turbo");
    expect(sourceTab("local")).toHaveAttribute("aria-selected", "true");
    expect(sourceTab("cloud")).toHaveAttribute("aria-selected", "false");
    expect(
      within(sourceTab("local")).getByRole("img", { name: "In use" }),
    ).toBeInTheDocument();
    expect(
      within(sourceTab("cloud")).queryByRole("img", { name: "In use" }),
    ).toBeNull();
    expect(
      screen.getByRole("region", { name: "Text to speech" }),
    ).toBeInTheDocument();
    expect(sourcePanel("cloud")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Live voice calls" }),
    ).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Meeting recording" }),
    ).toBeNull();
    expect(screen.queryByRole("region", { name: "Microphone" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Microphone" })).toBeNull();
    const localLanguage = within(listening).getByRole("combobox", {
      name: "Language",
    });
    const localInput = within(listening).getByRole("combobox", {
      name: "Input",
    });
    expect(
      localLanguage.compareDocumentPosition(localInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(sourceTab("cloud"));
    const liveSection = await screen.findByRole("region", {
      name: "Live voice calls",
    });
    // The tab only changes the view: nothing is saved and Local stays marked.
    expect(fixture.settingsUpdates).not.toContainEqual(
      expect.objectContaining({ speech_provider: "cloud" }),
    );
    expect(
      within(sourceTab("local")).getByRole("img", { name: "In use" }),
    ).toBeInTheDocument();
    const meetingSection = await screen.findByRole("region", {
      name: "Meeting recording",
    });
    const cloudPanel = sourcePanel("cloud")!;
    expect(sourcePanel("local")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Advanced & hardware/u }),
    ).not.toBeInTheDocument();
    const xai = providerKeyRow(liveSection, "xai");
    const soniox = providerKeyRow(meetingSection, "soniox");
    expect(providerKeyRow(liveSection, "soniox")).toBeNull();
    expect(providerKeyRow(meetingSection, "xai")).toBeNull();
    expect(within(xai).getByRole("radio")).toBeChecked();
    expect(within(xai).queryByText("In use")).toBeNull();
    expect(within(soniox).queryByRole("radio")).toBeNull();
    expect(
      within(xai).getByRole("button", { name: "Replace key" }),
    ).toBeEnabled();
    expect(within(soniox).queryByText("Not set")).toBeNull();
    expect(
      within(soniox).getByRole("button", { name: "Add key" }),
    ).toBeEnabled();
    const cloudLanguage = within(cloudPanel).getByRole("combobox", {
      name: "Language",
    });
    const cloudInput = within(cloudPanel).getByRole("combobox", {
      name: "Input",
    });
    expect(cloudLanguage).toBeInTheDocument();
    expect(cloudInput).toBeInTheDocument();
    expect(
      cloudLanguage.compareDocumentPosition(cloudInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Microphone" })).toBeNull();

    fireEvent.click(
      within(cloudPanel).getByRole("button", { name: "Switch to Cloud" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        speech_provider: "cloud",
      }),
    );
  });

  it("groups Live keys together and marks only the available model after saving", async () => {
    const fixture = setupFixture({
      settings: { speech_provider: "cloud" },
      policy: {
        active_speech_provider: "cloud",
        live_supported: false,
        openai_key: { source: "none", can_save: true },
      },
    });
    fixture.runtime.server.on(
      "PUT",
      "/v0/voice-provider-keys/{provider}",
      ({ params }) => {
        expect(params.provider).toBe("openai");
        fixture.policy.openai_key = { source: "stored", can_save: true };
        fixture.policy.live_supported = true;
        return { ok: true };
      },
    );
    renderVoicePage(fixture);
    const section = await screen.findByRole("region", {
      name: "Live voice calls",
    });
    const grok = providerKeyRow(section, "xai");
    const gpt = providerKeyRow(section, "openai");
    expect(gpt.parentElement).toBe(grok.parentElement);
    expect(within(grok).getByText("Grok")).toBeVisible();
    expect(within(gpt).getByText("GPT-Live 1.1")).toBeVisible();
    expect(
      within(section).getAllByText("Real-time voice chat with agents."),
    ).toHaveLength(2);
    expect(
      within(section).getAllByRole("button", { name: "Add key" }),
    ).toHaveLength(2);
    expect(within(section).queryByText("In use")).toBeNull();
    for (const radio of within(section).getAllByRole("radio")) {
      expect(radio).toBeDisabled();
      expect(radio).not.toBeChecked();
    }
    fireEvent.click(within(gpt).getByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "OpenAI key" });
    expect(
      within(dialog).getByText(
        "Saving checks model access. Calls use your OpenAI API credits.",
      ),
    ).toBeVisible();
    fireEvent.change(within(dialog).getByLabelText("OpenAI API key"), {
      target: { value: "openai-test-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));
    expect(
      await within(gpt).findByRole("button", { name: "Replace key" }),
    ).toBeVisible();
    expect(within(gpt).getByRole("radio")).toBeChecked();
    expect(within(grok).getByRole("radio")).toBeDisabled();
    expect(within(section).queryByText("In use")).toBeNull();
    expect(within(section).queryByRole("combobox")).toBeNull();
  });

  it("keeps the OpenAI draft and distinguishes rate limiting from budget errors", async () => {
    const fixture = setupFixture({
      settings: { speech_provider: "cloud" },
      policy: { openai_key: { source: "none", can_save: true } },
    });
    fixture.runtime.server.on("PUT", "/v0/voice-provider-keys/{provider}", () =>
      teamHubErrorResponse(
        429,
        "VOICE_PROVIDER_RATE_LIMITED",
        "unrelated server prose",
      ),
    );
    renderVoicePage(fixture, {
      initialEntry: `/t/${tenantId}/settings/voice?provider=openai`,
    });
    const dialog = await screen.findByRole("dialog", { name: "OpenAI key" });
    const input = within(dialog).getByLabelText("OpenAI API key");
    fireEvent.change(input, { target: { value: "test-key" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));
    expect(
      await within(dialog).findByText(
        "OpenAI is limiting requests. Wait a moment and try again.",
      ),
    ).toBeVisible();
    expect(input).toHaveValue("test-key");
  });

  it("keeps server-managed Live keys read-only with the same short description", async () => {
    const fixture = setupFixture({
      settings: { speech_provider: "cloud" },
      policy: {
        active_speech_provider: "cloud",
        live_supported: true,
        openai_key: { source: "environment", can_save: false },
      },
    });
    renderVoicePage(fixture);
    const section = await screen.findByRole("region", {
      name: "Live voice calls",
    });
    const gpt = providerKeyRow(section, "openai");
    expect(
      within(gpt).getByText("Real-time voice chat with agents."),
    ).toBeVisible();
    expect(within(gpt).getByText("Set by your server")).toBeVisible();
    expect(within(gpt).queryByRole("button")).toBeNull();
    expect(within(gpt).getByRole("radio")).toBeChecked();
    expect(within(section).queryByText("In use")).toBeNull();
    expect(section).not.toHaveTextContent("OPENAI_LIVE_API_KEY");
  });

  it("chooses a cloud Live provider on this device without changing transcription or another tenant", async () => {
    const fixture = setupFixture({
      settings: { speech_provider: "cloud" },
      policy: {
        active_speech_provider: "cloud",
        live_supported: true,
        openai_key: { source: "stored", can_save: true },
        xai_key: { source: "stored", can_save: true },
      },
    });
    renderVoicePage(fixture);
    const section = await screen.findByRole("region", {
      name: "Live voice calls",
    });
    const group = within(section).getByRole("radiogroup", {
      name: "Live voice on this device",
    });
    expect(within(section).queryByRole("combobox")).toBeNull();
    const grok = within(group).getByRole("radio", { name: "xAI Grok" });
    const gpt = within(group).getByRole("radio", {
      name: "OpenAI GPT-Live 1.1",
    });
    const gptRow = within(providerKeyRow(section, "openai"));
    expect(grok).toBeChecked();
    expect(gpt).not.toBeChecked();
    expect(within(group).queryByText("In use")).toBeNull();

    fireEvent.click(gptRow.getByRole("button", { name: "Replace key" }));
    const dialog = await screen.findByRole("dialog", { name: "OpenAI key" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(grok).toBeChecked();
    expect(readCloudLiveProvider(tenantId)).toBe("xai");

    fireEvent.click(gpt);
    expect(gpt).toBeChecked();
    expect(grok).not.toBeChecked();
    expect(within(group).queryByText("In use")).toBeNull();
    expect(readCloudLiveProvider(tenantId)).toBe("openai");
    expect(readCloudLiveProvider("another-tenant")).toBe("xai");
    expect(fixture.settingsUpdates).toHaveLength(0);
  });

  it.each(["xai", "soniox", "openai"] as const)(
    "deep-links ?provider=%s directly to the Cloud provider panel even when saved source is Local, without mutating speech_provider",
    async (provider) => {
      const fixture = setupFixture({
        settings: { speech_provider: "local" },
        policy: {
          active_speech_provider: "local",
          openai_key: { source: "none", can_save: true },
        },
      });
      renderVoicePage(fixture, {
        initialEntry: `/t/${tenantId}/settings/voice?provider=${provider}`,
      });
      const sectionName =
        provider === "soniox" ? "Meeting recording" : "Live voice calls";
      const name =
        provider === "xai"
          ? "xAI"
          : provider === "openai"
            ? "OpenAI"
            : "Soniox";
      const section = await screen.findByRole("region", { name: sectionName });
      const target = providerKeyRow(section, provider);
      expect(sourceTab("cloud")).toHaveAttribute("aria-selected", "true");
      expect(sourceTab("local")).toHaveAttribute("aria-selected", "false");
      expect(
        within(sourceTab("local")).getByRole("img", { name: "In use" }),
      ).toBeInTheDocument();
      expect(sourcePanel("cloud")).not.toBeNull();
      expect(
        within(target).getByRole("button", { name: "Add key" }),
      ).toBeVisible();
      const dialog = screen.getByRole("dialog", { name: `${name} key` });
      expect(within(dialog).getByLabelText(`${name} API key`)).toBeVisible();
      // With no cloud key yet there is nothing to switch to.
      expect(
        screen.getByRole("button", { name: "Switch to Cloud" }),
      ).toBeDisabled();
      expect(fixture.settingsUpdates).toEqual([]);

      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      // The tabs only change the view; neither click saves a source.
      await waitFor(() => expect(sourceTab("local")).toBeEnabled());
      fireEvent.click(sourceTab("local"));
      await findListening();
      expect(fixture.settingsUpdates).toEqual([]);
      expect(
        screen.queryByRole("region", { name: "Live voice calls" }),
      ).toBeNull();
      expect(
        screen.queryByRole("region", { name: "Meeting recording" }),
      ).toBeNull();

      fireEvent.click(sourceTab("cloud"));
      await screen.findByRole("region", { name: sectionName });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(fixture.settingsUpdates).toEqual([]);
    },
  );

  it("keeps deep-link save feedback visible and does not re-open the dismissed provider when opening its sibling", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        soniox_key: { can_save: true, source: "none" },
        xai_key: { can_save: true, source: "none" },
      },
      settings: { speech_provider: "cloud" },
    });
    const savedProviders: string[] = [];
    fixture.runtime.server.on(
      "PUT",
      "/v0/voice-provider-keys/{provider}",
      ({ params }) => {
        savedProviders.push(String(params.provider));
        return { ok: true };
      },
    );
    renderVoicePage(fixture, {
      initialEntry: `/t/${tenantId}/settings/voice?provider=xai`,
    });

    const xaiDialog = await screen.findByRole("dialog", { name: "xAI key" });
    fireEvent.change(within(xaiDialog).getByLabelText("xAI API key"), {
      target: { value: "xai-test-key" },
    });
    fireEvent.click(
      within(xaiDialog).getByRole("button", { name: "Save key" }),
    );
    await waitFor(() => expect(savedProviders).toEqual(["xai"]));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("xAI key saved")).toBeVisible();

    // Opening and saving the sibling Soniox dialog must not re-open the dismissed xAI modal or drop Soniox save feedback.
    const recordingSection = screen.getByRole("region", {
      name: "Meeting recording",
    });
    fireEvent.click(
      within(recordingSection).getByRole("button", { name: "Add key" }),
    );
    const sonioxDialog = await screen.findByRole("dialog", {
      name: "Soniox key",
    });
    fireEvent.change(within(sonioxDialog).getByLabelText("Soniox API key"), {
      target: { value: "soniox-test-key" },
    });
    fireEvent.click(
      within(sonioxDialog).getByRole("button", { name: "Save key" }),
    );
    await waitFor(() => expect(savedProviders).toEqual(["xai", "soniox"]));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Soniox key saved")).toBeVisible();
  });

  it("opens a modal dialog to add or replace a provider key and clears drafts and errors on cancel", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        xai_key: { can_save: true, source: "stored" },
      },
      settings: { speech_provider: "cloud" },
    });
    fixture.runtime.server.on("PUT", "/v0/voice-provider-keys/{provider}", () =>
      teamHubErrorResponse(400, "VOICE_KEY_REJECTED", "rejected"),
    );
    renderVoicePage(fixture);

    const liveSection = await screen.findByRole("region", {
      name: "Live voice calls",
    });
    const meetingSection = await screen.findByRole("region", {
      name: "Meeting recording",
    });
    const xai = providerKeyRow(liveSection, "xai");
    const soniox = providerKeyRow(meetingSection, "soniox");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(within(xai).getByRole("button", { name: "Replace key" }));
    const xaiDialog = screen.getByRole("dialog", { name: "xAI key" });
    const input = within(xaiDialog).getByLabelText("xAI API key");
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "Paste your API key");
    expect(input).toHaveAttribute("type", "password");
    expect(
      within(xaiDialog).getByRole("button", { name: "Save key" }),
    ).toBeDisabled();

    fireEvent.change(input, { target: { value: "failing-draft-key" } });
    fireEvent.click(
      within(xaiDialog).getByRole("button", { name: "Show API key" }),
    );
    expect(input).toHaveAttribute("type", "text");
    expect(input).toHaveValue("failing-draft-key");
    fireEvent.click(
      within(xaiDialog).getByRole("button", { name: "Hide API key" }),
    );
    expect(input).toHaveAttribute("type", "password");

    fireEvent.click(
      within(xaiDialog).getByRole("button", { name: "Save key" }),
    );
    expect(
      await within(xaiDialog).findByText(
        "xAI rejected this key. Check it and try again.",
      ),
    ).toBeInTheDocument();

    // Cancelling and reopening resets the draft, visibility, and error.
    fireEvent.click(within(xaiDialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(within(xai).getByRole("button", { name: "Replace key" }));
    const reopened = screen.getByRole("dialog", { name: "xAI key" });
    expect(within(reopened).getByLabelText("xAI API key")).toHaveValue("");
    expect(within(reopened).getByLabelText("xAI API key")).toHaveAttribute(
      "type",
      "password",
    );
    expect(
      within(reopened).queryByText(
        "xAI rejected this key. Check it and try again.",
      ),
    ).toBeNull();
    fireEvent.click(within(reopened).getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(soniox).getByRole("button", { name: "Add key" }));
    const sonioxDialog = screen.getByRole("dialog", { name: "Soniox key" });
    expect(
      within(sonioxDialog).getByLabelText("Soniox API key"),
    ).toHaveAttribute("placeholder", "Paste your API key");
    expect(
      within(sonioxDialog).getByRole("link", { name: /Get a key/u }),
    ).toHaveAttribute("href", "https://console.soniox.com/");
  });

  it("switches from Cloud to Local on the resolved Computer only when a local model is chosen", async () => {
    const fixture = setupFixture({
      policy: { active_speech_provider: "cloud" },
      settings: { speech_provider: "auto" },
    });
    renderVoicePage(fixture);

    await screen.findByRole("region", { name: "Live voice calls" });
    expect(sourceTab("cloud")).toHaveAttribute("aria-selected", "true");

    await waitFor(() => expect(sourceTab("local")).toBeEnabled());
    fireEvent.click(sourceTab("local"));
    const listening = await findListening();
    expect(fixture.settingsUpdates).toEqual([]);
    const whisperRow = await findSpeechRow(listening, "whisper-large-v3-turbo");
    const accurate = within(whisperRow).getByRole("radio", {
      name: "Accurate",
    });
    // Cloud is in use, so no local model is marked until one is chosen.
    expect(accurate).toHaveAttribute("aria-checked", "false");
    fireEvent.click(accurate);
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "local",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual(
        expect.objectContaining({ action: "configure" }),
      ),
    );
  });

  it("does not flash the Cloud panel while initial policy and settings are loading for Local users", async () => {
    const fixture = setupFixture({
      policy: { active_speech_provider: "local" },
      settings: { speech_provider: "local" },
    });
    let resolveSettings: ((value: TeamHubVoiceSettings) => void) | undefined;
    fixture.runtime.server.on(
      "GET",
      voiceSettingsPath,
      () =>
        new Promise((resolve) => {
          resolveSettings = resolve;
        }),
    );
    renderVoicePage(fixture);

    await waitFor(() => expect(resolveSettings).toBeDefined());
    expect(
      document.querySelector("[data-voice-settings-loading]"),
    ).toBeInTheDocument();
    expect(sourcePanel("cloud")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Live voice calls" }),
    ).toBeNull();

    resolveSettings!(fixture.settings);
    await findListening();
    expect(sourcePanel("local")).toBeInTheDocument();
    expect(sourcePanel("cloud")).toBeNull();
  });

  it("saves a provider key through the dialog and shows it as active", async () => {
    const fixture = setupFixture({
      policy: { active_speech_provider: "cloud" },
      settings: { speech_provider: "cloud" },
    });
    const savedBodies: unknown[] = [];
    fixture.runtime.server.on(
      "PUT",
      "/v0/voice-provider-keys/{provider}",
      ({ body }) => {
        savedBodies.push(body);
        fixture.policy = {
          ...fixture.policy,
          soniox_key: { can_save: true, source: "stored" },
        };
        return { ok: true };
      },
    );
    renderVoicePage(fixture);

    const meetingSection = await screen.findByRole("region", {
      name: "Meeting recording",
    });
    const soniox = providerKeyRow(meetingSection, "soniox");
    fireEvent.click(within(soniox).getByRole("button", { name: "Add key" }));
    const dialog = screen.getByRole("dialog", { name: "Soniox key" });
    const input = within(dialog).getByLabelText("Soniox API key");
    fireEvent.change(input, {
      target: { value: "soniox-test-key" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Show API key" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(
      await within(soniox).findByRole("button", { name: "Replace key" }),
    ).toBeInTheDocument();
    expect(
      within(meetingSection).getByText("Soniox key saved"),
    ).toBeInTheDocument();
    expect(savedBodies).toEqual([{ api_key: "soniox-test-key" }]);
    expect(fixture.settingsUpdates).toEqual([]);
  });

  it("offers no key action for a key the server sets", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        soniox_key: { can_save: false, source: "environment" },
      },
      settings: { speech_provider: "cloud" },
    });
    renderVoicePage(fixture);

    const meetingSection = await screen.findByRole("region", {
      name: "Meeting recording",
    });
    const soniox = providerKeyRow(meetingSection, "soniox");
    expect(
      within(soniox).getByText(
        "Speech to text for meetings, Pocket Notes, and chat. Set with SONIOX_API_KEY on the server.",
      ),
    ).toBeInTheDocument();
    expect(within(soniox).queryByRole("button")).toBeNull();
  });

  it("offers no key action and explains when the server cannot store keys", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        soniox_key: { can_save: false, source: "none" },
      },
      settings: { speech_provider: "cloud" },
    });
    renderVoicePage(fixture);

    const meetingSection = await screen.findByRole("region", {
      name: "Meeting recording",
    });
    const soniox = providerKeyRow(meetingSection, "soniox");
    expect(within(soniox).queryByText("Not set")).toBeNull();
    expect(
      within(soniox).getByText("Not set on this server."),
    ).toBeInTheDocument();
    expect(within(soniox).queryByRole("button")).toBeNull();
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
  ])(
    "keeps the same editable draft after %s",
    async (code, status, message) => {
      const fixture = setupFixture({ settings: { speech_provider: "cloud" } });
      fixture.runtime.server.on(
        "PUT",
        "/v0/voice-provider-keys/{provider}",
        () =>
          teamHubErrorResponse(
            Number(status),
            String(code),
            "unrelated server prose",
          ),
      );
      renderVoicePage(fixture, {
        initialEntry: `/t/${tenantId}/settings/voice?provider=soniox`,
      });
      const dialog = await screen.findByRole("dialog", { name: "Soniox key" });
      const input = within(dialog).getByLabelText("Soniox API key");
      fireEvent.change(input, { target: { value: "bad-key" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));
      expect(
        await within(dialog).findByText(String(message)),
      ).toBeInTheDocument();
      expect(within(dialog).getByLabelText("Soniox API key")).toBe(input);
      expect(input).toHaveValue("bad-key");
      expect(input).not.toHaveAttribute("readonly");
      expect(input).toHaveAccessibleDescription(String(message));
      expect(screen.queryByText("unrelated server prose")).toBeNull();
    },
  );

  it("does not mark any model in use when the saved local model is unavailable", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" },
      },
      settings: { local_model_id: "missing-model", speech_provider: "local" },
    });
    renderVoicePage(fixture);
    const listening = await findListening();
    await findSpeechRow(listening, "sensevoice-small");
    expect(sourceTab("local")).toHaveAttribute("aria-selected", "true");
    expect(within(listening).queryByText("In use")).not.toBeInTheDocument();
    expect(fixture.settingsUpdates).toHaveLength(0);
  });

  it.each([
    {
      name: "the Computer's configured model after idle unloading",
      preferred: undefined,
      configured: "qwen3-asr-0.6b",
      selected: "qwen3-asr-0.6b",
    },
    {
      name: "a saved preference over the Computer's configuration",
      preferred: "sensevoice-small",
      configured: "qwen3-asr-0.6b",
      selected: "sensevoice-small",
    },
    {
      name: "the first downloaded model when configuration is unavailable",
      preferred: undefined,
      configured: "missing-model",
      selected: "sensevoice-small",
    },
    {
      name: "no fallback when the saved model is unavailable",
      preferred: "missing-model",
      configured: "qwen3-asr-0.6b",
      selected: undefined,
    },
  ])(
    "marks the model in use like dispatch for $name",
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
      const listening = await findListening();
      await findSpeechRow(listening, "sensevoice-small");
      for (const modelId of ["sensevoice-small", "qwen3-asr-0.6b"]) {
        const row = speechRow(listening, modelId);
        const radio = within(row).getByRole("radio");
        if (modelId === selected) {
          expect(within(row).getByText("In use")).toBeInTheDocument();
          expect(radio).toHaveAttribute("aria-checked", "true");
        } else {
          expect(within(row).queryByText("In use")).not.toBeInTheDocument();
          expect(radio).toHaveAttribute("aria-checked", "false");
          expect(radio).toBeEnabled();
        }
      }
      expect(fixture.settingsUpdates).toHaveLength(0);
    },
  );

  it("keeps a saved Cohere Nano selection until the owner picks SenseVoice as Tiny", async () => {
    const cohereId = "cohere-transcribe-2.0-nano";
    const fixture = setupFixture({
      settings: { local_model_id: cohereId, speech_provider: "local" },
      view: {
        models: [
          senseVoiceModel({
            disk_size_bytes: 459 * 1024 * 1024,
            id: cohereId,
            language_count: 14,
            name: "Cohere Transcribe 2 Nano",
            quality_rating: "high-multilingual",
            state: "idle",
          }),
          senseVoiceModel({ state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);
    const listening = await findListening();
    const legacyRow = await findSpeechRow(listening, cohereId);
    expect(
      within(legacyRow).getByRole("radio", { name: "Legacy" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(legacyRow).getByRole("button", { name: "Delete Legacy" }),
    ).toBeEnabled();
    expect(fixture.settingsUpdates).toHaveLength(0);

    fireEvent.click(within(listening).getByRole("radio", { name: "Tiny" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual(
        expect.objectContaining({
          action: "load",
          model_id: "sensevoice-small",
        }),
      ),
    );
  });

  it("offers local speech models by capability and names one only when expanded", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    const listening = await findListening();
    const senseRow = await findSpeechRow(listening, "sensevoice-small");
    const whisperRow = speechRow(listening, "whisper-large-v3-turbo");
    const picker = within(listening).getByRole("radiogroup", {
      name: "Speech-to-text",
    });
    expect(
      within(picker)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("aria-label")),
    ).toEqual(["Accurate", "Tiny"]);
    expect(
      within(senseRow).getByText("5 languages · 237 MB"),
    ).toBeInTheDocument();
    expect(
      within(whisperRow).getByText("99 languages · 574 MB"),
    ).toBeInTheDocument();
    expect(listening.querySelector("[data-brand]")).toBeNull();
    for (const radio of within(picker).getAllByRole("radio")) {
      expect(radio).not.toHaveTextContent(/SenseVoice|Whisper/u);
    }

    // SenseVoice is not on the Computer: no delete button or details drawer.
    expect(
      within(senseRow).queryByRole("button", { name: /^Delete /u }),
    ).not.toBeInTheDocument();
    expect(
      within(senseRow).queryByRole("button", { name: /details$/u }),
    ).not.toBeInTheDocument();

    // The downloaded model in use puts Delete directly at the row's end with no expandable drawer.
    expect(
      within(whisperRow).getByRole("radio", { name: "Accurate" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(whisperRow).queryByRole("button", { name: /details$/u }),
    ).toBeNull();
    expect(
      within(whisperRow).getByRole("button", {
        name: "Delete Accurate",
      }),
    ).toBeInTheDocument();
    expect(within(whisperRow).queryByRole("link")).toBeNull();
  });

  it("executes Download, Cancel, Use, and confirmed Delete actions on speech models inline in the Local panel", async () => {
    const fixture = setupFixture({
      // The saved model is gone, so no row is in use and each offers Use.
      settings: {
        local_model_id: "missing-model",
        speech_provider: "local",
      },
      view: {
        config: {
          keep_loaded_seconds: 900,
          language: "auto",
          model_id: "missing-model",
          use_gpu: true,
        },
        models: [
          senseVoiceModel({ state: "absent" }),
          whisperModel({ active: false, state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);

    const modal = await findListening();

    // Download SenseVoice starts directly without a pre-download license modal
    const senseRow = await findSpeechRow(modal, "sensevoice-small");
    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Download Tiny",
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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
      name: "Tiny download progress",
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );

    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Cancel Tiny",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "sensevoice-small",
      }),
    );

    // Use Whisper (idle -> saves voice-settings + configure + background load prewarm)
    const whisperRow = speechRow(modal, "whisper-large-v3-turbo");
    fireEvent.click(
      within(whisperRow).getByRole("radio", { name: "Accurate" }),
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

    // Delete sits directly at the row's end and requires ModalDialog confirmation.
    fireEvent.click(
      within(whisperRow).getByRole("button", {
        name: "Delete Accurate",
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

  it("keeps Local chosen when the model in use is removed", async () => {
    const fixture = setupFixture({
      settings: { local_model_id: "sensevoice-small" },
      view: {
        models: [
          senseVoiceModel({ active: true, state: "idle" }),
          whisperModel({ active: false, state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);

    const listening = await findListening();
    const senseRow = await findSpeechRow(listening, "sensevoice-small");
    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Delete Tiny",
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete speech-to-text model?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ local_model_id: "" }),
    );
    expect(fixture.settings.speech_provider).toBe("local");
    expect(sourceTab("local")).toHaveAttribute("aria-selected", "true");
  });

  it("shows localized GPU fallback notice banner in the Local panel when use_gpu is true and fallback_reason is set", async () => {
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

  it("persists Language in the Local panel", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    const listening = await findListening();
    await findSpeechRow(listening, "whisper-large-v3-turbo");

    fireEvent.click(
      within(listening).getByRole("combobox", { name: "Language" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Japanese" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ language: "ja" }),
    );
  });

  it("keeps microphone selection strictly in localStorage", async () => {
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
    renderVoicePage(fixture);

    await findListening();
    expect(screen.queryByRole("heading", { name: "Microphone" })).toBeNull();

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
  });

  it("defaults to the Local panel on cold start when an online local Computer is available and no cloud key is active", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "none" },
        xai_key: { can_save: true, source: "none" },
      },
      settings: { speech_provider: "auto" },
    });
    renderVoicePage(fixture);

    await findListening();
    expect(sourceTab("local")).toHaveAttribute("aria-selected", "true");
    expect(sourcePanel("local")).toBeInTheDocument();
  });

  it("shows the offline Computer in the Local panel", async () => {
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

    const listening = await findListening();
    expect(
      await within(listening).findByText("Studio Mac is offline"),
    ).toBeInTheDocument();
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
    renderVoicePage(fixture);

    await screen.findByRole("region", { name: "Live voice calls" });
    await screen.findByRole("region", { name: "Meeting recording" });
    const cloudPanel = sourcePanel("cloud")!;
    expect(
      screen.getByRole("heading", { level: 1, name: "Voice" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("tablist", { name: "Voice mode" }),
    ).not.toBeInTheDocument();
    expect(sourcePanel("local")).toBeNull();
    expect(
      within(cloudPanel).getByRole("combobox", { name: "Language" }),
    ).toBeInTheDocument();
    expect(
      within(cloudPanel).getByRole("combobox", { name: "Input" }),
    ).toBeInTheDocument();
    expect(
      within(cloudPanel).queryByRole("region", { name: "Text to speech" }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Microphone" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Advanced & hardware/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Use GPU" }),
    ).not.toBeInTheDocument();
    expect(speechReads).toBe(0);
  });

  it("skips local TTS pre-warming in Cloud mode, even while the Local tab is viewed", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        live_supported: false,
        speech_provider: "cloud",
        xai_key: { can_save: true, source: "none" },
      },
      settings: { speech_provider: "cloud", tts_engine: "local" },
    });
    const ttsActions: unknown[] = [];
    fixture.runtime.server.on("POST", localTtsActionPath, ({ body }) => {
      ttsActions.push(body);
      return Response.json({ action: "load" }, { status: 202 });
    });
    renderVoicePage(fixture);

    await screen.findByRole("region", { name: "Live voice calls" });
    expect(screen.queryByRole("region", { name: "Text to speech" })).toBeNull();
    expect(ttsActions).toEqual([]);

    // Viewing Local while Cloud is in use marks no local voice model in use
    // and loads nothing on the Computer.
    await waitFor(() => expect(sourceTab("local")).toBeEnabled());
    fireEvent.click(sourceTab("local"));
    const speaking = await screen.findByRole("region", {
      name: "Text to speech",
    });
    expect(within(speaking).queryByRole("radio", { checked: true })).toBeNull();
    expect(ttsActions).toEqual([]);
    expect(fixture.settingsUpdates).toEqual([]);
  });

  it("prefers an online Computer and falls back to the configured offline Computer when none are online", () => {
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
        computers: [offlineConfigured],
        configuredComputerId: "comp-offline",
      })?.computer_id,
    ).toBe("comp-offline");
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

    await findListening();

    fireEvent.click(screen.getByRole("combobox", { name: "Input" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "System default" }),
    );

    await waitFor(() => expect(clearDeviceBinding).toHaveBeenCalledOnce());
    expect(disconnectDevice).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(deviceStorageKey(tenantId))).toBeNull();
  });

  it("omits the advanced hardware section from Local voice settings", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);
    await findListening();

    expect(
      screen.queryByRole("region", { name: "Advanced & hardware" }),
    ).toBeNull();
    expect(screen.queryByRole("switch", { name: "Use GPU" })).toBeNull();
    expect(screen.getByRole("main")).not.toHaveClass("min-h-0");
  });

  it("shows Cloud selected under auto when xAI Live is active without a local speech model and switches to Local once a model is chosen", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "none" },
        speech_provider: "auto",
        voice_available: true,
        voice_media_supported: false,
        xai_key: { can_save: true, source: "stored" },
      },
      settings: {
        local_model_id: undefined,
        speech_provider: "auto",
      },
    });
    renderVoicePage(fixture);

    await screen.findByRole("tablist", { name: "Voice mode" });
    const cloudTab = sourceTab("cloud");
    const localTab = sourceTab("local");
    expect(cloudTab).toHaveAttribute("aria-selected", "true");
    expect(localTab).toHaveAttribute("aria-selected", "false");
    await waitFor(() => expect(localTab).toBeEnabled());

    fireEvent.click(localTab);
    const listening = await findListening();
    expect(cloudTab).toHaveAttribute("aria-selected", "false");
    expect(
      within(cloudTab).getByRole("img", { name: "In use" }),
    ).toBeInTheDocument();
    expect(fixture.settingsUpdates).toEqual([]);

    const whisperRow = await findSpeechRow(listening, "whisper-large-v3-turbo");
    fireEvent.click(
      within(whisperRow).getByRole("radio", { name: "Accurate" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual(
        expect.objectContaining({ speech_provider: "local" }),
      ),
    );
  });

  it("silently resets a legacy manual download-source preference back to auto when an owner opens Local voice settings", async () => {
    const downloadSourcePath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source" as const;
    const sentBodies: unknown[] = [];
    const fixture = setupFixture();
    fixture.runtime.server
      .on("GET", downloadSourcePath, () => ({
        computer_id: computerId,
        effective_region: "global" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "global" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", downloadSourcePath, ({ body }) => {
        sentBodies.push(body);
        return {
          computer_id: computerId,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    renderVoicePage(fixture);
    await findListening();

    await waitFor(() => expect(sentBodies).toEqual([{ preference: "auto" }]));
    expect(
      fixture.runtime.server.requestsTo("PUT", downloadSourcePath),
    ).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stays silent on Local voice settings when an older Computer or TeamHub does not support download-source, or while on Cloud or non-owner", async () => {
    const downloadSourcePath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source" as const;

    // 1. Older daemon returning 503 DOWNLOAD_SOURCE_UNAVAILABLE must not surface any error UI.
    const olderDaemonFixture = setupFixture();
    olderDaemonFixture.runtime.server.on("GET", downloadSourcePath, () =>
      teamHubErrorResponse(
        503,
        "DOWNLOAD_SOURCE_UNAVAILABLE",
        "This Computer cannot change its download source",
      ),
    );
    renderVoicePage(olderDaemonFixture);
    await findListening();
    await waitFor(() =>
      expect(
        olderDaemonFixture.runtime.server.requestsTo("GET", downloadSourcePath),
      ).toHaveLength(1),
    );
    expect(
      olderDaemonFixture.runtime.server.requestsTo("PUT", downloadSourcePath),
    ).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();

    cleanup();

    // 2. Non-owner must never query or mutate download-source.
    const nonOwnerFixture = setupFixture({
      view: { viewer_is_owner: false },
    });
    renderVoicePage(nonOwnerFixture);
    await findListening();
    expect(
      nonOwnerFixture.runtime.server.requestsTo("GET", downloadSourcePath),
    ).toHaveLength(0);
    expect(
      nonOwnerFixture.runtime.server.requestsTo("PUT", downloadSourcePath),
    ).toHaveLength(0);

    cleanup();

    // 3. Cloud tab must never query or mutate download-source.
    const cloudFixture = setupFixture({
      settings: { speech_provider: "cloud" },
    });
    renderVoicePage(cloudFixture);
    await screen.findByText("Live voice calls");
    expect(
      cloudFixture.runtime.server.requestsTo("GET", downloadSourcePath),
    ).toHaveLength(0);
    expect(
      cloudFixture.runtime.server.requestsTo("PUT", downloadSourcePath),
    ).toHaveLength(0);
  });
});
