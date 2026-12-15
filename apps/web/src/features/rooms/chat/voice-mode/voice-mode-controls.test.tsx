import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { VoiceModeControls, type VoiceModeTarget } from "./voice-mode-controls";
import type { VoiceModePresentation } from "./voice-mode-presentation";
import {
  useOptionalVoiceModeSession,
  VoiceModeSessionProvider,
} from "./voice-mode-session";
import type {
  VoiceModeEvent,
  VoiceModeMicrophone,
} from "./voice-mode-controller";

const transport = vi.hoisted(() => ({
  receive: undefined as undefined | ((event: VoiceModeEvent) => void),
  commit: vi.fn<() => Promise<void>>(async () => undefined),
  close: vi.fn<() => Promise<void>>(async () => undefined),
  open: vi.fn(),
  microphone: undefined as
    | undefined
    | ((microphone: VoiceModeMicrophone | undefined) => void),
  level: undefined as undefined | ((level: number) => void),
  setMuted: vi.fn<(muted: boolean) => Promise<void>>(async () => undefined),
}));
const pip = vi.hoisted(() => ({
  close: vi.fn(),
  open: vi.fn(async () => undefined),
}));
vi.mock("./voice-pip", () => ({
  closeVoicePip: pip.close,
  openVoicePip: pip.open,
}));
vi.mock("./voice-mode-transport", () => ({
  openVoiceMode: async (input: {
    receive: (event: VoiceModeEvent) => void;
    microphone: (microphone: VoiceModeMicrophone | undefined) => void;
    level: (level: number) => void;
  }) => {
    transport.receive = input.receive;
    transport.microphone = input.microphone;
    transport.level = input.level;
    await transport.open();
    return {
      commit: transport.commit,
      close: transport.close,
      setMuted: transport.setMuted,
    };
  },
}));

interface BoundControlsProps {
  target: VoiceModeTarget;
  disabled: boolean;
  empty: boolean;
  onChange: (presentation: VoiceModePresentation) => void;
  onSend: (text: string, eventId: string) => Promise<void> | void;
  prepareSend?: (text: string, eventId: string) => () => Promise<void>;
}

/** Binds a Room's turn callbacks and voice policy, as the composer does. */
function BoundControls(props: BoundControlsProps) {
  const voice = useOptionalVoiceModeSession()!;
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const { bind } = voice;
  const { roomId } = props.target;
  useEffect(
    () =>
      bind(roomId, {
        onChange: (next) => latest.current.onChange(next),
        prepareSend: (text, eventId) =>
          latest.current.prepareSend?.(text, eventId) ??
          (async () => latest.current.onSend(text, eventId)),
      }),
    [bind, roomId],
  );
  const policy = useVoiceMediaPolicy(props.target.tenantId);
  return (
    <VoiceModeControls
      target={props.target}
      disabled={props.disabled}
      empty={props.empty}
      prefix={{ body: "", documentReferences: [], mentions: [] }}
      policy={policy}
    />
  );
}

function SessionConsumer({ onCommit }: { onCommit: () => void }) {
  useOptionalVoiceModeSession();
  // No dependency list: this runs after every commit of a session consumer.
  useEffect(() => onCommit());
  return null;
}

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
  vi.clearAllMocks();
});

describe("Voice Mode controls", () => {
  it("projects connecting, listening and finishing states without delaying the transcript", async () => {
    let connected!: () => void;
    transport.open.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          connected = resolve;
        }),
    );
    const runtime = createTestTeamHubRuntime();
    const onChange = vi.fn();
    const sessionRender = vi.fn();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceModeSessionProvider>
          <BoundControls
            target={{ tenantId: "tenant-northstar", roomId: "room-another-me" }}
            empty
            disabled={false}
            onChange={onChange}
            onSend={vi.fn()}
          />
          <SessionConsumer onCommit={sessionRender} />
        </VoiceModeSessionProvider>
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start Voice Mode" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Voice Mode" }));
    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
    const connecting = screen.getByRole("status");
    expect(connecting).toHaveTextContent("Connecting microphone…");
    expect(connecting).toHaveClass("sr-only");
    const wave = screen
      .getByRole("group", { name: "Voice Mode controls" })
      .querySelector("span[aria-hidden='true']") as HTMLElement;
    expect(wave).not.toBeNull();
    expect(wave.style.getPropertyValue("--voice-level")).toBe("0");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "connecting",
        sending: false,
        flushing: false,
      }),
    );
    expect(
      screen.getByRole("button", { name: "Mute microphone" }),
    ).toBeDisabled();
    act(() => transport.microphone?.({ setMuted: transport.setMuted }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Connecting transcription…",
    );
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "connecting", microphoneActive: true }),
    );
    const rendersBeforeLevel = sessionRender.mock.calls.length;
    act(() => transport.level?.(0.6));
    // The level redraws the meter only, not every session consumer.
    expect(sessionRender).toHaveBeenCalledTimes(rendersBeforeLevel);
    // Quiet speech is lifted: the bar shows the square root of the level.
    expect(Number(wave.style.getPropertyValue("--voice-level"))).toBeCloseTo(
      Math.sqrt(0.6),
    );
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    await waitFor(() => expect(transport.setMuted).toHaveBeenCalledWith(true));
    expect(wave.style.getPropertyValue("--voice-level")).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Unmute microphone" }));
    await waitFor(() => expect(transport.setMuted).toHaveBeenCalledWith(false));
    await act(async () => connected());
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "listening" }),
    );
    act(() =>
      transport.receive?.({
        kind: "partial",
        text: "Confirming this sentence",
        endOffsetMs: 100,
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "Confirming this sentence",
        status: "listening",
      }),
    );
    const mute = screen.getByRole("button", { name: "Mute microphone" });
    expect(mute).toHaveAttribute("aria-pressed", "false");
    const micGlyph = mute.querySelector("svg")?.innerHTML;
    expect(micGlyph).toBeTruthy();
    fireEvent.click(mute);
    await waitFor(() => expect(transport.setMuted).toHaveBeenCalledWith(true));
    const unmute = screen.getByRole("button", { name: "Unmute microphone" });
    expect(unmute).toHaveAttribute("aria-pressed", "true");
    const mutedGlyph = unmute.querySelector("svg")?.innerHTML;
    expect(mutedGlyph).toBeTruthy();
    expect(mutedGlyph).not.toBe(micGlyph);
  });

  it("prepares a send when a turn arrives and projects its real sending state", async () => {
    const runtime = createTestTeamHubRuntime();
    const onChange = vi.fn();
    const onSend = vi.fn();
    let delivered!: () => void;
    const dispatch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          delivered = resolve;
        }),
    );
    const prepareSend = vi.fn(() => dispatch);
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceModeSessionProvider>
          <BoundControls
            target={{ tenantId: "tenant-northstar", roomId: "room-another-me" }}
            empty
            disabled={false}
            onChange={onChange}
            onSend={onSend}
            prepareSend={prepareSend}
          />
        </VoiceModeSessionProvider>
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start Voice Mode" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Voice Mode" }));
    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
    act(() =>
      transport.receive?.({
        kind: "turn",
        id: "turn-with-context",
        text: "Use these materials",
        endOffsetMs: 100,
      }),
    );
    expect(prepareSend).toHaveBeenCalledExactlyOnceWith(
      "Use these materials",
      "turn-with-context",
    );
    // Every turn is first matched against the Voice Mode commands.
    await waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(onSend).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ sending: true, status: "listening" }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Sending message");
    // The bar reads "Voice input" and dims while the finished turn settles.
    const bar = screen.getByRole("group", { name: "Voice Mode controls" });
    expect(bar).toHaveTextContent("Voice input");
    expect(bar).toHaveAttribute("data-settling", "true");
    expect(
      screen.getByRole("button", { name: "Exit Voice Mode" }),
    ).toBeEnabled();
    await act(async () => delivered());
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ sending: false }),
    );
    expect(bar).not.toHaveAttribute("data-settling");
  });
  it("sends every dictation turn as an ordinary Message, even one that sounds like a command", async () => {
    const runtime = createTestTeamHubRuntime();
    const dispatch = vi.fn(async () => undefined);
    const prepareSend = vi.fn(() => dispatch);
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceModeSessionProvider>
          <BoundControls
            target={{ tenantId: "tenant-northstar", roomId: "room-another-me" }}
            empty
            disabled={false}
            onChange={vi.fn()}
            onSend={vi.fn()}
            prepareSend={prepareSend}
          />
        </VoiceModeSessionProvider>
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start Voice Mode" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Voice Mode" }));
    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
    act(() =>
      transport.receive?.({
        kind: "turn",
        id: "turn-1",
        text: "That is all, turn off voice",
        endOffsetMs: 100,
      }),
    );

    await waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(prepareSend).toHaveBeenCalledWith(
      "That is all, turn off voice",
      "turn-1",
    );
    expect(transport.close).not.toHaveBeenCalled();
  });
  it("exits immediately but keeps Voice Mode disabled until its microphone lease is released", async () => {
    const runtime = createTestTeamHubRuntime();
    const onChange = vi.fn();
    const onSend = vi.fn(async () => undefined);
    const props = {
      target: { tenantId: "tenant-northstar", roomId: "room-another-me" },
      disabled: false,
      empty: true,
      onChange,
      onSend,
    };
    const view = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceModeSessionProvider>
          <BoundControls {...props} />
        </VoiceModeSessionProvider>
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start Voice Mode" }),
      ).toBeEnabled(),
    );
    expect(transport.open).not.toHaveBeenCalled();
    pip.open.mockClear();
    pip.close.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Start Voice Mode" }));
    // The floating window may only open inside the starting click.
    expect(pip.open).toHaveBeenCalledOnce();
    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
    act(() =>
      transport.receive?.({
        kind: "partial",
        text: "unsent draft",
        endOffsetMs: 100,
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ entered: true, text: "unsent draft" }),
    );
    expect(
      screen.queryByRole("button", { name: "Resume Voice Mode" }),
    ).not.toBeInTheDocument();
    view.rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceModeSessionProvider>
          <BoundControls {...props} onSend={async () => undefined} />
        </VoiceModeSessionProvider>
      </TeamHubRuntimeProvider>,
    );
    expect(transport.open).toHaveBeenCalledOnce();
    let releaseClose!: () => void;
    transport.close.mockImplementationOnce(
      () => new Promise<void>((resolve) => (releaseClose = resolve)),
    );
    fireEvent.click(screen.getByRole("button", { name: "Exit Voice Mode" }));
    expect(pip.close).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("group", { name: "Voice Mode controls" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Start Voice Mode" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Finishing Voice Mode" }),
    ).toBeDisabled();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ entered: false, status: "closing" }),
    );
    await act(async () => releaseClose());
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Start Voice Mode" }),
      ).toBeVisible();
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ entered: false, text: "unsent draft" }),
      );
    });
    expect(
      screen.queryByRole("group", { name: "Voice Mode controls" }),
    ).toBeNull();
    expect(transport.close).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("shows no entry when the deployment has no voice media", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_media_supported: false,
      }),
    );
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceModeSessionProvider>
          <BoundControls
            target={{ tenantId: "tenant-northstar", roomId: "room-another-me" }}
            disabled={false}
            empty
            onChange={vi.fn()}
            onSend={vi.fn()}
          />
        </VoiceModeSessionProvider>
      </TeamHubRuntimeProvider>,
    );
    await act(async () => undefined);
    expect(
      screen.queryByRole("button", { name: "Start Voice Mode" }),
    ).toBeNull();
    expect(transport.open).not.toHaveBeenCalled();
  });
});

describe("Voice Mode right after Linger starts", () => {
  const queryClient = new QueryClient();
  function controls(
    runtime: ReturnType<typeof createTestTeamHubRuntime>,
    empty = true,
  ) {
    return (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceModeSessionProvider>
            <BoundControls
              target={{
                tenantId: "tenant-northstar",
                roomId: "room-another-me",
              }}
              disabled={false}
              empty={empty}
              onChange={vi.fn()}
              onSend={vi.fn()}
            />
          </VoiceModeSessionProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  }
  function renderControls(
    runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ) {
    return render(controls(runtime));
  }
  const notYetReported = {
    voice_available: true,
    voice_media_supported: false,
    live_supported: false,
    local_speech_enabled: true,
    local_speech_available: false,
    local_speech_ready: false,
    active_speech_provider: "none" as const,
  };
  const localReady = {
    ...notYetReported,
    voice_media_supported: true,
    local_speech_available: true,
    local_speech_ready: true,
    active_speech_provider: "local" as const,
  };

  it("shows the agent hint for cascaded Live even when Grok is available", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        ...localReady,
        speech_provider: "local",
        live_supported: true,
        cascaded_live_supported: true,
        xai_key: { source: "stored", can_save: true },
      }),
    );
    renderControls(runtime);
    const start = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });
    await waitFor(() =>
      expect(start).toHaveAttribute(
        "title",
        "Voice Mode: a live conversation with your agent",
      ),
    );
  });

  it("waits for a saved local speech choice instead of asking for a cloud key", async () => {
    const runtime = createTestTeamHubRuntime();
    let reported = false;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        reported ? localReady : notYetReported,
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "computer-studio",
        local_model_id: "sensevoice-small",
        silence_timeout_seconds: 0,
        speech_provider: "local" as const,
        use_gpu: true,
      }));
    renderControls(runtime);
    const start = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });
    fireEvent.click(start);
    await waitFor(() =>
      expect(start).toHaveAttribute(
        "title",
        "Waiting for speech recognition on this computer…",
      ),
    );
    // The wait is said beside the disabled button, not only on hover.
    expect(screen.getByRole("status")).toHaveTextContent(
      "Waiting for speech recognition on this computer…",
    );
    // The Computer reconnects and reports its local speech.
    reported = true;
    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
    expect(
      screen.queryByText("Waiting for speech recognition on this computer…"),
    ).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Turn on voice" })).toBeNull();
  });

  it("abandons the wait for local speech once the Human starts typing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => notYetReported,
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "computer-studio",
        local_model_id: "sensevoice-small",
        silence_timeout_seconds: 0,
        speech_provider: "local" as const,
        use_gpu: true,
      }));
    const view = renderControls(runtime);
    const start = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });
    fireEvent.click(start);
    await waitFor(() =>
      expect(start).toHaveAttribute(
        "title",
        "Waiting for speech recognition on this computer…",
      ),
    );
    // Typing abandons the wait at once: clearing the draft again shows a
    // button that is no longer waiting (an unabandoned wait keeps it disabled
    // for up to 15 seconds), and no Voice Mode started meanwhile.
    view.rerender(controls(runtime, false));
    view.rerender(controls(runtime));
    const again = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });
    await waitFor(() => expect(again).toBeEnabled());
    expect(again).not.toHaveAttribute(
      "title",
      "Waiting for speech recognition on this computer…",
    );
    expect(
      screen.queryByText("Waiting for speech recognition on this computer…"),
    ).toBeNull();
    expect(transport.open).not.toHaveBeenCalled();
  });

  it("turns Voice Mode on when the Computer reports local speech after the composer read the policy", async () => {
    const runtime = createTestTeamHubRuntime();
    let reported = false;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
      reported ? localReady : notYetReported,
    );
    renderControls(runtime);
    const start = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });
    expect(start).toHaveAttribute(
      "title",
      "Voice Mode: add a Soniox or xAI key to start",
    );
    reported = true;
    act(() =>
      runtime.events.emitSignal({
        type: "resource.invalidated",
        hint: {
          resource: "local-speech",
          id: "computer-studio",
          tenant_id: "tenant-northstar",
        },
      }),
    );
    await waitFor(() =>
      expect(start).not.toHaveAttribute(
        "title",
        "Voice Mode: add a Soniox or xAI key to start",
      ),
    );
  });

  it("opens VoiceKeyDialog immediately when local speech is online with no downloaded model after deleting it", async () => {
    const runtime = createTestTeamHubRuntime();
    const onlineNoModel = {
      ...notYetReported,
      local_speech_available: true,
      local_speech_ready: false,
    };
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => onlineNoModel,
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "computer-studio",
        local_model_id: null,
        silence_timeout_seconds: 0,
        speech_provider: "local" as const,
        use_gpu: true,
      }));
    renderControls(runtime);
    const start = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });
    fireEvent.click(start);
    expect(
      await screen.findByRole("dialog", { name: "Turn on voice" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Waiting for speech recognition on this computer…"),
    ).toBeNull();
  });
});

describe("Voice Mode without a voice key", () => {
  it("guides missing Live keys to the xAI entry in Voice settings", async () => {
    const runtime = createTestTeamHubRuntime();
    const missing = { source: "none" as const, can_save: true };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_available: true,
        voice_media_supported: false,
        live_supported: false,
        soniox_key: missing,
        xai_key: missing,
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceModeSessionProvider>
            <BoundControls
              target={{
                tenantId: "tenant-northstar",
                roomId: "room-another-me",
              }}
              disabled={false}
              empty
              onChange={vi.fn()}
              onSend={vi.fn()}
            />
          </VoiceModeSessionProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Start Voice Mode" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Turn on voice" });
    const xaiRow = dialog.querySelector(
      '[data-quick-cloud-provider="xai"]',
    ) as HTMLElement;
    const sonioxRow = dialog.querySelector(
      '[data-quick-cloud-provider="soniox"]',
    ) as HTMLElement;
    expect(xaiRow).toBeInTheDocument();
    expect(sonioxRow).toBeInTheDocument();
    expect(
      within(xaiRow).getByRole("link", { name: "Voice settings" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/voice?provider=xai",
    );
    expect(within(dialog).queryByLabelText("xAI API key")).toBeNull();
    expect(
      runtime.server.requestsTo("PUT", "/v0/voice-provider-keys/{provider}"),
    ).toHaveLength(0);
    expect(transport.open).not.toHaveBeenCalled();
  });

  it("routes Voice Mode to dictation when policy sets speech_provider to local without cascaded Live despite an xAI key", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        active_speech_provider: "local",
        cascaded_live_supported: false,
        live_supported: true,
        soniox_key: { source: "stored", can_save: true },
        speech_provider: "local",
        voice_available: true,
        voice_media_supported: true,
        xai_key: { source: "stored", can_save: true },
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceModeSessionProvider>
            <BoundControls
              target={{
                tenantId: "tenant-northstar",
                roomId: "room-another-me",
              }}
              disabled={false}
              empty
              onChange={vi.fn()}
              onSend={vi.fn()}
            />
          </VoiceModeSessionProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Start Voice Mode" }),
    );
    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
  });

  it("opens VoiceKeyDialog instead of Cloud xAI Live when an older TeamHub policy omits speech_provider but voice-settings is local", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        active_speech_provider: "none" as const,
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: false,
        soniox_key: { source: "none" as const, can_save: true },
        voice_available: true,
        voice_media_supported: false,
        xai_key: { source: "environment" as const, can_save: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "computer-studio",
        local_model_id: null,
        silence_timeout_seconds: 0,
        speech_provider: "local" as const,
        use_gpu: true,
      }));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceModeSessionProvider>
            <BoundControls
              target={{
                tenantId: "tenant-northstar",
                roomId: "room-another-me",
              }}
              disabled={false}
              empty
              onChange={vi.fn()}
              onSend={vi.fn()}
            />
          </VoiceModeSessionProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Start Voice Mode" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Turn on voice" }),
    ).toBeInTheDocument();
    expect(transport.open).not.toHaveBeenCalled();
  });

  it("activates a configured Soniox key directly from VoiceKeyDialog and starts dictation", async () => {
    const runtime = createTestTeamHubRuntime();
    const missing = { source: "none" as const, can_save: true };
    let switched = false;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        switched
          ? {
              active_speech_provider: "cloud",
              live_supported: false,
              soniox_key: { source: "stored", can_save: true },
              speech_provider: "cloud",
              voice_available: true,
              voice_media_supported: true,
              xai_key: missing,
            }
          : {
              active_speech_provider: "none",
              live_supported: false,
              soniox_key: { source: "stored", can_save: true },
              speech_provider: "local",
              voice_available: true,
              voice_media_supported: false,
              xai_key: missing,
            },
      )
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", ({ body }) => {
        expect(body).toEqual({ speech_provider: "cloud" });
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
      });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceModeSessionProvider>
            <BoundControls
              target={{
                tenantId: "tenant-northstar",
                roomId: "room-another-me",
              }}
              disabled={false}
              empty
              onChange={vi.fn()}
              onSend={vi.fn()}
            />
          </VoiceModeSessionProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Start Voice Mode" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Turn on voice",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Soniox" }));

    await waitFor(() => expect(transport.open).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("clears starting state when enter() is aborted during the legacy voice-settings fallback read", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveSettings: (() => void) | undefined;
    let settingsRequests = 0;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        active_speech_provider: "none" as const,
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: false,
        soniox_key: { source: "none" as const, can_save: true },
        voice_available: true,
        voice_media_supported: false,
        xai_key: { source: "environment" as const, can_save: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => {
        settingsRequests += 1;
        return new Promise((resolve) => {
          resolveSettings = () =>
            resolve({
              keep_loaded_seconds: 900,
              language: "auto",
              local_computer_id: null,
              local_model_id: null,
              silence_timeout_seconds: 0,
              speech_provider: "local" as const,
              use_gpu: true,
            });
        });
      });

    const queryClient = new QueryClient();
    const renderControls = (empty: boolean) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceModeSessionProvider>
            <BoundControls
              target={{
                tenantId: "tenant-northstar",
                roomId: "room-another-me",
              }}
              disabled={false}
              empty={empty}
              onChange={vi.fn()}
              onSend={vi.fn()}
            />
          </VoiceModeSessionProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(renderControls(true));
    const button = await screen.findByRole("button", {
      name: "Start Voice Mode",
    });

    // Click while the initial effect's voice-settings read is still pending, so enter() starts its own fallback read.
    fireEvent.click(button);
    await waitFor(() => expect(settingsRequests).toBeGreaterThanOrEqual(2));
    expect(button).toBeDisabled();

    // Typing in the composer aborts the in-flight fallback read; once the composer clears again, the button must recover.
    view.rerender(renderControls(false));
    resolveSettings?.();
    view.rerender(renderControls(true));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start Voice Mode" }),
      ).toBeEnabled(),
    );
    expect(transport.open).not.toHaveBeenCalled();
  });
});
