import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import { VoiceCapabilitiesContext } from "../../voice-control/voice-control-context";
import VoiceModeMiniWindow, {
  clampPosition,
  sessionMessages,
} from "./voice-mode-mini-window";
import type { VoiceModeSession } from "./voice-mode-session";
import { openVoicePip, resetVoicePipForTest } from "./voice-pip";
import { voiceWindowAction } from "./voice-ui-bridge";

const startedAt = "2026-10-02T03:00:00.000Z";
const roomItems = vi.hoisted(() => ({
  current: [] as Array<ReturnType<typeof createRoomMessage>>,
}));
const createRoomMessage = (
  id: string,
  createdAt: string,
  author: object,
  text: string,
) => ({
  attachments: [],
  author,
  body: text,
  created_at: createdAt,
  id,
  message_kind: "conversation",
  raw_message: text,
  room_id: "room-voice",
  segments: [],
  tenant_id: "tenant-northstar",
});
const message = createRoomMessage;
const me = { display_name: "Jenny", id: "actor-me", kind: "human" };
const codex = { display_name: "Codex", id: "agent-codex", kind: "agent" };

vi.mock("../../room-queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  roomMessagesInfiniteQueryOptions: () => ({
    getNextPageParam: () => undefined,
    initialPageParam: undefined,
    queryFn: async () => ({
      items: roomItems.current,
    }),
    queryKey: ["mini-window-test", "messages"],
  }),
}));
vi.mock("../../runtime-status/use-room-run-statuses", () => ({
  useRoomRunStatusCollection: () => ({
    items: [{ agent: codex, id: "run-1", run_id: "run-1", status: "active" }],
  }),
}));
const voice = vi.hoisted(() => ({
  exit: vi.fn(),
  level: 0,
  retry: vi.fn(),
  session: undefined as VoiceModeSession | undefined,
  setMuted: vi.fn(async () => undefined),
  setSoundOff: vi.fn(),
}));
vi.mock("./voice-mode-session", () => ({
  useOptionalVoiceModeSession: () => voice,
  useVoiceModeLevel: () => voice.level,
}));

beforeEach(() => {
  roomItems.current = [
    message("old", "2026-10-02T02:00:00.000Z", me, "Before voice"),
    message("q1", "2026-10-02T03:01:00.000Z", me, "What is next?"),
    message("a1", "2026-10-02T03:01:05.000Z", codex, "Ship the fix."),
  ];
  voice.exit.mockReset();
  voice.level = 0;
  voice.session = {
    closing: false,
    entered: true,
    muted: false,
    prefix: { body: "", documentReferences: [], mentions: [] },
    sourceId: "source-1",
    startedAt,
    state: {
      flushing: false,
      microphoneActive: true,
      sending: false,
      status: "listening",
      text: "and the tests",
    },
    target: {
      accountId: "account-1",
      roomId: "room-voice",
      roomName: "Codex",
      tenantId: "tenant-northstar",
    },
  };
});

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <span data-testid="location">{location.pathname}</span>
      <span data-testid="location-full">
        {location.pathname}
        {location.search}
      </span>
    </>
  );
}

/** Renders the window with its conversation open, unless only the island. */
function renderWindow({
  conversation = true,
  policy,
}: {
  conversation?: boolean;
  policy?: TeamHubVoiceMediaPolicy;
} = {}) {
  const client = new QueryClient();
  const runtime = createTestTeamHubRuntime();
  const tree = () => (
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceCapabilitiesContext
          value={
            policy
              ? {
                  policy,
                  voiceAvailable: true,
                  voiceMedia: policy.voice_media_supported,
                }
              : { voiceAvailable: true, voiceMedia: true }
          }
        >
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-other/chat"]}
          >
            <VoiceModeMiniWindow currentActorId="actor-me" />
            <LocationProbe />
          </MemoryRouter>
        </VoiceCapabilitiesContext>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(tree());
  if (conversation)
    fireEvent.click(
      screen.getByRole("button", { name: "Show Voice Mode conversation" }),
    );
  // The session stand-in has no subscribers: render again to show a change.
  return Object.assign(view, { refresh: () => view.rerender(tree()) });
}

/**
 * A stand-in for the desktop app's floating window: only the desktop app
 * floats Voice Mode. `remove` puts the page back as it was.
 */
function installFakeVoicePip() {
  const frame = window.document.createElement("iframe");
  window.document.body.append(frame);
  const document = frame.contentDocument!;
  const listeners: (() => void)[] = [];
  const pipWindow = {
    document,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "pagehide") listeners.push(listener);
    },
    removeEventListener: () => undefined,
    // A closed window is gone; the next request opens a fresh one.
    close: vi.fn(() => listeners.splice(0).forEach((listener) => listener())),
  };
  const open = vi.fn(() => pipWindow as unknown as Window);
  const originalOpen = window.open;
  window.open = open;
  const desktop = window as { lingerDesktop?: unknown };
  desktop.lingerDesktop = {
    voiceWindow: { floats: true },
  };
  const remove = () => {
    window.open = originalOpen;
    delete desktop.lingerDesktop;
    frame.remove();
    resetVoicePipForTest();
  };
  return { document, open, pipWindow, remove };
}

describe("Voice Mode mini window", () => {
  it("shows this session's turns, replies, and live words in order", async () => {
    renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    expect(await within(log).findByText("What is next?")).toBeInTheDocument();
    expect(within(log).getByText("Ship the fix.")).toBeInTheDocument();
    expect(within(log).getByText("Working…")).toBeInTheDocument();
    expect(within(log).getByText("and the tests")).toBeInTheDocument();
    expect(within(log).queryByText("Before voice")).toBeNull();
  });

  it("keeps an in-flight dictation turn visible while its server commit is pending", async () => {
    voice.session!.state = {
      ...voice.session!.state,
      text: "",
      heardText: "",
      sendingText: "Just finished saying this",
      speakingText: "",
      sending: true,
    };
    renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    expect(
      within(log).getByText("Just finished saying this"),
    ).toBeInTheDocument();
  });

  it("reconciles in-flight dictation turns by committed message ID across repeated text, prefixes, and interleaved replies", async () => {
    // Same utterance spoken twice in a row: q1 is already in history while the
    // second "What is next?" is still sending (no committed ID yet) -> 2 bubbles.
    roomItems.current = [
      message("q1", "2026-10-02T03:01:00.000Z", me, "What is next?"),
    ];
    voice.session!.state = {
      ...voice.session!.state,
      text: "",
      heardText: "",
      sendingText: "What is next?",
      sendingMessageId: undefined,
      speakingText: "",
      sending: true,
    };
    const firstView = renderWindow();
    const firstLog = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    await within(firstLog).findAllByText("What is next?");
    expect(within(firstLog).getAllByText("What is next?")).toHaveLength(2);
    firstView.unmount();

    // Once q2 lands with a composer prefix and an interleaved Agent reply
    // arrives after it, matching by sendingMessageId clears the placeholder.
    roomItems.current = [
      message("q1", "2026-10-02T03:01:00.000Z", me, "What is next?"),
      message("q2", "2026-10-02T03:01:04.000Z", me, "@Codex\nWhat is next?"),
      message("a2", "2026-10-02T03:01:05.000Z", codex, "On it."),
    ];
    voice.session!.state = {
      ...voice.session!.state,
      text: "",
      heardText: "",
      sendingText: "What is next?",
      sendingMessageId: "q2",
      speakingText: "",
      sending: true,
    };
    renderWindow();
    const secondLog = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    expect(await within(secondLog).findByText("On it.")).toBeInTheDocument();
    // Only q1 has the bare "What is next?" text; the duplicate placeholder is gone.
    expect(within(secondLog).getAllByText("What is next?")).toHaveLength(1);
    expect(within(secondLog).getByText(/@Codex/)).toBeInTheDocument();
  });

  it("reuses one stable Bubble across speaking, heard, and sending states without remounting", async () => {
    voice.session!.state = {
      ...voice.session!.state,
      text: "Check the logs",
      heardText: "",
      sendingText: undefined,
      speakingText: "Check the logs",
      sending: false,
    };
    const view = renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    const speakingBubble = within(log).getByText("Check the logs").closest("p");
    expect(speakingBubble).not.toBeNull();
    expect(speakingBubble?.className).not.toContain("opacity-70");

    // Transition from speaking -> heard -> sending must keep the exact same
    // Bubble DOM node so the fade-in entrance animation never replays.
    voice.session!.state = {
      ...voice.session!.state,
      text: "Check the logs",
      heardText: "Check the logs",
      sendingText: undefined,
      speakingText: "",
      sending: false,
    };
    view.refresh();
    expect(within(log).getByText("Check the logs").closest("p")).toBe(
      speakingBubble,
    );

    voice.session!.state = {
      ...voice.session!.state,
      text: "",
      heardText: "",
      sendingText: "Check the logs",
      speakingText: "",
      sending: true,
    };
    view.refresh();
    expect(within(log).getByText("Check the logs").closest("p")).toBe(
      speakingBubble,
    );
  });

  it("shows the live reply and turns its sound off apart from the microphone", async () => {
    voice.session!.live = {
      soundOff: false,
      waking: false,
      transcript: [
        { id: "lt_1", speaker: "you", text: "When is the meeting tomorrow" },
        {
          id: "lt_1:reply",
          speaker: "live",
          text: "Tomorrow, after review.",
          pending: true,
        },
      ],
    };
    renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    expect(
      within(log).getByText("Tomorrow, after review."),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Turn reply sound off from the voice window",
      }),
    );
    expect(voice.setSoundOff).toHaveBeenCalledWith(true);
    expect(voice.setMuted).not.toHaveBeenCalled();
  });

  it("shows thinking dots in the live log while awaiting the reply and hides them once text arrives", async () => {
    voice.session!.state = {
      ...voice.session!.state,
      text: "",
      speakingText: "",
      heardText: "",
    };
    voice.session!.live = {
      soundOff: false,
      thinking: true,
      waking: false,
      transcript: [
        { id: "lt_1", speaker: "you", text: "What is on my calendar?" },
      ],
    };
    const view = renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    expect(log.querySelector(".town-dots")).not.toBeNull();

    // Once the user is actively speaking again, the thinking dots yield to the live draft.
    voice.session!.state = {
      ...voice.session!.state,
      text: "Wait, tomorrow",
      speakingText: "Wait, tomorrow",
    };
    view.refresh();
    expect(log.querySelector(".town-dots")).toBeNull();

    // Once reply text arrives and thinking clears, the dots stay hidden.
    voice.session!.state = {
      ...voice.session!.state,
      text: "",
      speakingText: "",
    };
    voice.session!.live = {
      soundOff: false,
      thinking: false,
      waking: false,
      transcript: [
        { id: "lt_1", speaker: "you", text: "What is on my calendar?" },
        {
          id: "lt_1:reply",
          speaker: "live",
          text: "You have one review at 2 PM.",
          pending: true,
        },
      ],
    };
    view.refresh();
    expect(log.querySelector(".town-dots")).toBeNull();
    expect(
      within(log).getByText("You have one review at 2 PM."),
    ).toBeInTheDocument();
  });

  it("fades in each phrase of a reply as it arrives, and nothing already said", async () => {
    voice.session!.live = {
      soundOff: false,
      waking: false,
      transcript: [
        { id: "lt_0:reply", speaker: "live", text: "Said before." },
        {
          id: "lt_1:reply",
          speaker: "live",
          text: "Two meetings,",
          pending: true,
        },
      ],
    };
    const view = renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    const fading = () =>
      [...log.querySelectorAll("span.voice-live-fade-in")].map(
        (span) => span.textContent,
      );
    expect(log).toHaveTextContent("Two meetings,");
    expect(fading()).toEqual([]);
    voice.session!.live = {
      soundOff: false,
      waking: false,
      transcript: [
        { id: "lt_0:reply", speaker: "live", text: "Said before." },
        {
          id: "lt_1:reply",
          speaker: "live",
          text: "Two meetings, then the review.",
          pending: true,
        },
      ],
    };
    view.refresh();
    expect(log).toHaveTextContent("Two meetings, then the review.");
    expect(fading()).toEqual([" then the review."]);
    // The bubble being said faded in as it appeared; the earlier one did not.
    expect(log.querySelectorAll("div.voice-live-fade-in")).toHaveLength(1);
  });

  it("opens at the newest words without gliding through the call", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    // jsdom has no element scrollTo; a stand-in shows whether one glides.
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    try {
      voice.session!.live = {
        soundOff: false,
        waking: false,
        transcript: [{ id: "lt_1", speaker: "you", text: "What is next" }],
      };
      renderWindow();
      const log = await screen.findByRole("log", {
        name: "Voice Mode conversation",
      });
      expect(log.scrollTop).toBe(800);
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
      vi.restoreAllMocks();
    }
  });

  it("glides after new lines until the Human scrolls up", async () => {
    const observed: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          observed.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    voice.session!.live = {
      soundOff: false,
      waking: false,
      transcript: [{ id: "lt_1", speaker: "you", text: "What is next" }],
    };
    renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    let scrollHeight = 400;
    Object.defineProperty(log, "scrollHeight", { get: () => scrollHeight });
    Object.defineProperty(log, "clientHeight", { value: 100 });
    const scrollTo = vi.fn((options: ScrollToOptions) => {
      log.scrollTop = options.top ?? 0;
    });
    log.scrollTo = scrollTo as unknown as typeof log.scrollTo;
    const grow = (height: number) => {
      scrollHeight = height;
      observed.forEach((callback) => callback());
    };
    grow(420);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 320, behavior: "smooth" });
    // On its way down the glide passes short of the bottom and keeps following.
    log.scrollTop = 200;
    fireEvent.scroll(log);
    log.scrollTop = 260;
    fireEvent.scroll(log);
    grow(440);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 340, behavior: "smooth" });
    // Scrolling up leaves the newest words where they are.
    log.scrollTop = 100;
    fireEvent.scroll(log);
    scrollTo.mockClear();
    grow(460);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("shows a live call as it was said, with words still being said last", async () => {
    voice.session!.state = {
      ...voice.session!.state,
      text: "Scroll down a bit\nthen",
      heardText: "Scroll down a bit",
      speakingText: "then",
    };
    voice.session!.live = {
      soundOff: true,
      waking: false,
      transcript: [
        { id: "lt_1", speaker: "you", text: "Scroll down a bit" },
        { id: "lt_1:reply", speaker: "live", text: "Sure, scrolling for you." },
        {
          id: "m-9",
          speaker: "live",
          text: "The weekly report is in the chat",
        },
      ],
    };
    renderWindow();
    const log = await screen.findByRole("log", {
      name: "Voice Mode conversation",
    });
    const order = [
      "Scroll down a bit",
      "Sure, scrolling for you.",
      "The weekly report is in the chat",
      "then",
    ].map((text) => within(log).getByText(text));
    for (const [index, bubble] of order.slice(1).entries())
      expect(
        order[index]!.compareDocumentPosition(bubble) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    // Said once: neither the saved Messages nor the queued words repeat it.
    expect(within(log).getAllByText("Scroll down a bit")).toHaveLength(1);
    expect(within(log).queryByText("What is next?")).toBeNull();
    expect(within(log).queryByText("Ship the fix.")).toBeNull();
    expect(within(log).queryByText("Working…")).toBeNull();
    expect(within(log).queryByText("Codex")).toBeNull();
    expect(within(log).getAllByText("Reply")).toHaveLength(2);
    expect(
      screen.getByRole("button", {
        name: "Turn reply sound on from the voice window",
      }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("retries a failed turn from the window", () => {
    voice.session!.state = { ...voice.session!.state, canRetry: true };
    renderWindow();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Retry voice message from the voice window",
      }),
    );
    expect(voice.retry).toHaveBeenCalledOnce();
  });

  it("shows Another Me swelling with the voice while listening", () => {
    voice.level = 0.5;
    renderWindow();
    const avatar = document.querySelector("[data-voice-avatar]")!;
    expect(avatar).toHaveAttribute("data-listening");
    expect(avatar).toHaveAttribute("data-speaking");
    expect(avatar).not.toHaveAttribute("data-waking");
    expect(avatar.querySelector("[role='img'], img")).not.toBeNull();
  });

  it("wakes up until the live model itself is connected", () => {
    voice.level = 0.5;
    voice.session!.state = {
      ...voice.session!.state,
      microphoneActive: false,
      status: "connecting",
    };
    const view = renderWindow({ conversation: false });
    const island = screen.getByTitle("Open this conversation");
    expect(island).toHaveTextContent("Waking up");
    const avatar = document.querySelector("[data-voice-avatar]")!;
    expect(avatar).toHaveAttribute("data-waking");
    expect(avatar).not.toHaveAttribute("data-listening");
    // Every control is already there; only the state says it wakes up.
    for (const name of [
      "Mute Voice Mode",
      "Show Voice Mode conversation",
      "End Voice Mode",
    ])
      expect(
        screen.getByRole("button", { name }).closest("[inert]"),
      ).toBeNull();

    // The microphone is heard, but the live model is still connecting.
    voice.session!.state = {
      ...voice.session!.state,
      microphoneActive: true,
      status: "listening",
    };
    voice.session!.live = { soundOff: false, transcript: [], waking: true };
    view.refresh();
    expect(island).toHaveTextContent("Waking up");
    expect(avatar).toHaveAttribute("data-waking");

    voice.session!.live = { soundOff: false, transcript: [], waking: false };
    view.refresh();
    expect(island).toHaveTextContent("Listening");
    expect(avatar).not.toHaveAttribute("data-waking");
    expect(avatar).toHaveAttribute("data-listening");
  });

  it("rests the avatar while muted", () => {
    voice.level = 0.5;
    voice.session!.muted = true;
    renderWindow();
    const avatar = document.querySelector("[data-voice-avatar]")!;
    expect(avatar).not.toHaveAttribute("data-listening");
    expect(avatar).not.toHaveAttribute("data-speaking");
  });

  it("opens as the island alone and shows the conversation under it on request", () => {
    renderWindow({ conversation: false });
    const panel = screen.getByRole("region", { name: "Voice Mode window" });
    expect(panel).toHaveAttribute("data-size", "island");
    // One width open or shut, so nothing on the island jumps sideways.
    expect(panel).toHaveStyle({ width: "360px" });
    expect(screen.queryByRole("log")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Resize Voice Mode window" }),
    ).toBeNull();
    const show = screen.getByRole("button", {
      name: "Show Voice Mode conversation",
    });
    expect(show).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(show);
    expect(panel).toHaveAttribute("data-size", "conversation");
    expect(panel).toHaveStyle({ width: "360px" });
    expect(
      screen.getByRole("log", { name: "Voice Mode conversation" }),
    ).toHaveStyle({ maxHeight: "calc(min(480px, 70dvh, 100dvh - 80px))" });
    fireEvent.click(
      screen.getByRole("button", { name: "Hide Voice Mode conversation" }),
    );
    expect(panel).toHaveAttribute("data-size", "island");
    expect(screen.queryByRole("log")).toBeNull();
  });

  it("floats over other windows as the one Voice Mode window", async () => {
    const fake = installFakeVoicePip();
    try {
      renderWindow({ conversation: false });
      await act(() => openVoicePip("voice-mode"));
      expect(fake.open).toHaveBeenCalledOnce();
      const floating = within(fake.document.body);
      await floating.findByRole("region", { name: "Voice Mode window" });
      expect(
        screen.queryByRole("region", { name: "Voice Mode window" }),
      ).not.toBeInTheDocument();
      // The floated window is the island alone, like the window in the page;
      // its arrow grows the window to show the conversation, inside the click.
      expect(floating.queryByRole("log")).toBeNull();
      const resizeTo = vi.fn();
      Object.assign(fake.pipWindow, {
        innerHeight: 96,
        innerWidth: 360,
        outerHeight: 124,
        outerWidth: 360,
        resizeTo,
        screen: { availHeight: 900, availWidth: 1400 },
      });
      fireEvent.click(
        floating.getByRole("button", { name: "Show Voice Mode conversation" }),
      );
      expect(
        floating.getByRole("log", { name: "Voice Mode conversation" }),
      ).toBeInTheDocument();
      expect(resizeTo).toHaveBeenLastCalledWith(360, 480 + 28);
      fireEvent.click(
        floating.getByRole("button", { name: "Hide Voice Mode conversation" }),
      );
      expect(resizeTo).toHaveBeenLastCalledWith(360 + 0, 48 + 28);
      expect(floating.queryByRole("log")).toBeNull();
      expect(
        floating.queryByRole("button", { name: "Resize Voice Mode window" }),
      ).not.toBeInTheDocument();
      // The call is the whole window: no bar above the conversation.
      expect(
        floating.queryByRole("button", { name: /Return Voice Mode/ }),
      ).not.toBeInTheDocument();
      expect(
        floating.getByRole("button", { name: "End Voice Mode" }),
      ).toBeInTheDocument();

      // The window's close button ends Voice Mode, even as the main window
      // comes to the front, instead of leaving a second window behind in the
      // page.
      act(() => {
        fake.pipWindow.close();
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(voice.exit).toHaveBeenCalledOnce();
      expect(
        screen.queryByRole("region", { name: "Voice Mode window" }),
      ).not.toBeInTheDocument();
    } finally {
      fake.remove();
    }
  });

  it("moves a floated window's height frame by frame, shutting over the conversation", async () => {
    const fake = installFakeVoicePip();
    try {
      renderWindow({ conversation: false });
      await act(() => openVoicePip("voice-mode"));
      const floating = within(fake.document.body);
      await floating.findByRole("region", { name: "Voice Mode window" });
      const frames: FrameRequestCallback[] = [];
      const heights: number[] = [];
      const size = { innerHeight: 96, outerHeight: 124 };
      // Live sizes: the window reports what it was last resized to.
      Object.defineProperties(fake.pipWindow, {
        innerHeight: { get: () => size.innerHeight },
        outerHeight: { get: () => size.outerHeight },
      });
      Object.assign(fake.pipWindow, {
        cancelAnimationFrame: () => undefined,
        innerWidth: 360,
        outerWidth: 360,
        performance: { now: () => 0 },
        requestAnimationFrame: (callback: FrameRequestCallback) =>
          frames.push(callback),
        resizeTo: (_width: number, height: number) => {
          heights.push(height);
          size.outerHeight = height;
          size.innerHeight = height - 28;
        },
        screen: { availHeight: 900, availWidth: 1400 },
      });
      const run = (now: number) => act(() => frames.shift()?.(now));
      fireEvent.click(
        floating.getByRole("button", { name: "Show Voice Mode conversation" }),
      );
      expect(floating.getByRole("log")).toBeInTheDocument();
      run(140);
      run(280);
      // Eased toward the open height (fast first), landing on it.
      expect(heights[0]).toBeGreaterThan(124 + (508 - 124) / 2);
      expect(heights.at(-1)).toBe(508);
      fireEvent.click(
        floating.getByRole("button", { name: "Hide Voice Mode conversation" }),
      );
      run(140);
      // The conversation stays while the window shuts over it.
      expect(floating.getByRole("log")).toBeInTheDocument();
      run(280);
      expect(heights.at(-1)).toBe(76);
      expect(floating.queryByRole("log")).toBeNull();
      // Saying "expand" folds it open just as the arrow does.
      act(() => {
        voiceWindowAction("expand");
      });
      run(280);
      expect(heights.at(-1)).toBe(508);
      expect(floating.getByRole("log")).toBeInTheDocument();
      act(() => fake.pipWindow.close());
    } finally {
      fake.remove();
    }
  });

  it("stays in the page in a browser, whose floating window it cannot style", async () => {
    const requestWindow = vi.fn();
    Object.defineProperty(window, "documentPictureInPicture", {
      configurable: true,
      value: { requestWindow },
    });
    try {
      renderWindow({ conversation: false });
      await act(() => openVoicePip("voice-mode"));
      expect(requestWindow).not.toHaveBeenCalled();
      expect(
        screen.getByRole("region", { name: "Voice Mode window" }),
      ).toHaveAttribute("data-size", "island");
    } finally {
      Reflect.deleteProperty(window, "documentPictureInPicture");
      resetVoicePipForTest();
    }
  });

  it("resizes by its edges and corners, inside the page and above a minimum", () => {
    renderWindow();
    const panel = screen.getByRole("region", { name: "Voice Mode window" });
    const onScreen = vi
      .spyOn(panel, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(600, 100, 360, 300));
    const grip = screen.getByRole("button", {
      name: "Resize Voice Mode window",
    });
    fireEvent.pointerDown(grip, { button: 0, clientX: 960, clientY: 400 });
    fireEvent.pointerMove(grip, { clientX: 1000, clientY: 500 });
    expect(panel).toHaveStyle({ height: "400px", width: "400px" });
    expect(panel).toHaveAttribute("data-size", "custom");
    // The corner stops 16px short of the page's edge, as a drag does.
    fireEvent.pointerMove(grip, { clientX: 5000, clientY: 5000 });
    expect(panel).toHaveStyle({
      height: `${window.innerHeight - 16 - 100}px`,
      width: `${window.innerWidth - 16 - 600}px`,
    });
    fireEvent.pointerMove(grip, { clientX: 0, clientY: 0 });
    expect(panel).toHaveStyle({ height: "200px", width: "360px" });
    fireEvent.pointerUp(grip);
    // A move after the drag ended changes nothing.
    fireEvent.pointerMove(grip, { clientX: 960, clientY: 500 });
    expect(panel).toHaveStyle({ height: "200px", width: "360px" });

    // The left edge moves that side and keeps the right one where it was.
    const left = panel.querySelector('[data-resize-edge="w"]')!;
    fireEvent.pointerDown(left, { button: 0, clientX: 600, clientY: 200 });
    fireEvent.pointerMove(left, { clientX: 500, clientY: 900 });
    fireEvent.pointerUp(left);
    expect(panel).toHaveStyle({ height: "300px", left: "500px" });
    expect(panel).toHaveStyle({ width: "460px" });

    // Arrow keys on the grip resize too.
    onScreen.mockReturnValue(new DOMRect(500, 100, 460, 300));
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    expect(panel).toHaveStyle({ height: "300px", width: "468px" });
    fireEvent.keyDown(grip, { key: "ArrowUp", shiftKey: true });
    expect(panel).toHaveStyle({ height: "268px", width: "460px" });
  });

  it("keeps a dragged size as the conversation closes and opens again", () => {
    renderWindow();
    const panel = screen.getByRole("region", { name: "Voice Mode window" });
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(
      new DOMRect(200, 100, 320, 300),
    );
    const grip = screen.getByRole("button", {
      name: "Resize Voice Mode window",
    });
    fireEvent.pointerDown(grip, { button: 0, clientX: 520, clientY: 400 });
    fireEvent.pointerMove(grip, { clientX: 800, clientY: 500 });
    fireEvent.pointerUp(grip);
    expect(panel).toHaveStyle({ height: "400px", width: "600px" });
    fireEvent.click(
      screen.getByRole("button", { name: "Hide Voice Mode conversation" }),
    );
    // Closed, the island keeps the width the Human gave the window.
    expect(panel).toHaveStyle({ width: "600px" });
    expect(panel.style.height).toBe("");
    fireEvent.click(
      screen.getByRole("button", { name: "Show Voice Mode conversation" }),
    );
    // Open again, it comes back at the Human's size, not the preset.
    expect(panel).toHaveStyle({ height: "400px", width: "600px" });
    expect(panel).toHaveAttribute("data-size", "custom");
  });

  it("cannot be dragged out of the viewport, and moves back in when it grows or the viewport shrinks", () => {
    const observed: (() => void)[] = [];
    const resize = () => observed.forEach((callback) => callback());
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          observed.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    renderWindow();
    const panel = screen.getByRole("region", { name: "Voice Mode window" });
    let height = 300;
    Object.defineProperty(panel, "offsetHeight", { get: () => height });
    // The island is the window's bar.
    const title = panel.querySelector("header")!;
    fireEvent.pointerDown(title, { button: 0, clientX: 800, clientY: 90 });
    fireEvent.pointerMove(window, { clientX: 5000, clientY: 5000 });
    fireEvent.pointerUp(window);
    expect(panel).toHaveStyle({
      left: `${window.innerWidth - 360 - 16}px`,
      top: `${window.innerHeight - 300 - 16}px`,
    });
    fireEvent.pointerDown(title, { button: 0, clientX: 800, clientY: 500 });
    fireEvent.pointerMove(window, { clientX: -5000, clientY: -5000 });
    fireEvent.pointerUp(window);
    expect(panel).toHaveStyle({ left: "16px", top: "16px" });

    // At the bottom of the page, a longer conversation makes it taller.
    fireEvent.pointerDown(title, { button: 0, clientX: 100, clientY: 30 });
    fireEvent.pointerMove(window, { clientX: 100, clientY: 5000 });
    fireEvent.pointerUp(window);
    expect(panel).toHaveStyle({ top: `${window.innerHeight - 300 - 16}px` });
    height = 480;
    act(() => resize());
    expect(panel).toHaveStyle({ top: `${window.innerHeight - 480 - 16}px` });

    // A shorter viewport moves it up until all of it shows again.
    vi.stubGlobal("innerHeight", 600);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(panel).toHaveStyle({ top: `${600 - 480 - 16}px` });
  });

  it("drags from anywhere on the header, including the title", () => {
    renderWindow();
    const panel = screen.getByRole("region", { name: "Voice Mode window" });
    const title = screen.getByTitle("Open this conversation");
    const before = Number.parseFloat(panel.style.top);
    fireEvent.pointerDown(title, { button: 0, clientX: 600, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 500, clientY: 300 });
    fireEvent.pointerUp(window, { clientX: 500, clientY: 300 });
    expect(Number.parseFloat(panel.style.top)).toBe(before + 200);
    // Releasing a drag on the title must not also open the Room.
    fireEvent.click(title);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/rooms/room-other/chat",
    );
    fireEvent.click(title);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/rooms/room-voice/chat",
    );
  });

  it("opens as the island every time, even after the conversation was open", () => {
    const first = renderWindow();
    first.unmount();
    renderWindow({ conversation: false });
    expect(
      screen.getByRole("region", { name: "Voice Mode window" }),
    ).toHaveAttribute("data-size", "island");
  });

  it("names its controls apart from the Room composer's", () => {
    voice.session!.state = { ...voice.session!.state, canRetry: true };
    renderWindow();
    expect(
      screen.getByRole("button", { name: "Mute Voice Mode" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Mute microphone" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /^Retry voice message$/ }),
    ).toBeNull();
    // Voice Mode takes no screenshots.
    expect(screen.queryByRole("button", { name: /screenshot/i })).toBeNull();
  });

  it("ends Voice Mode from its close button", () => {
    renderWindow();
    fireEvent.click(screen.getByRole("button", { name: "End Voice Mode" }));
    expect(voice.exit).toHaveBeenCalledOnce();
  });

  it("leaves at once when Voice Mode ends, while the session drains", () => {
    voice.session!.closing = true;
    renderWindow({ conversation: false });
    expect(
      screen.queryByRole("region", { name: "Voice Mode window" }),
    ).toBeNull();
  });

  it("filters to conversation Messages since the session started", () => {
    const items = [
      message("b", "2026-10-02T03:02:00.000Z", codex, "second"),
      message("a", "2026-10-02T03:01:00.000Z", me, "first"),
      {
        ...message("s", "2026-10-02T03:03:00.000Z", codex, "status"),
        message_kind: "agent_status",
      },
      message("o", "2026-10-02T02:59:59.000Z", me, "earlier"),
    ] as unknown as Parameters<typeof sessionMessages>[0];
    expect(sessionMessages(items, startedAt).map((item) => item.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("keeps the whole window 16px inside the viewport", () => {
    const size = { height: 400, width: 320 };
    expect(clampPosition({ left: -500, top: -500 }, size)).toEqual({
      left: 16,
      top: 16,
    });
    expect(clampPosition({ left: 99_999, top: 99_999 }, size)).toEqual({
      left: window.innerWidth - 320 - 16,
      top: window.innerHeight - 400 - 16,
    });
    // Taller than the viewport: the header stays at the top of the page.
    expect(
      clampPosition({ left: 200, top: 300 }, { ...size, height: 5000 }),
    ).toEqual({ left: 200, top: 16 });
  });

  it("warns when microphone capture remains all-zero and exposes macOS actions", () => {
    const actDesktop = vi.fn(async () => undefined);
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      permissions: { act: actDesktop },
    };
    try {
      voice.session!.microphoneSilent = true;
      renderWindow({ conversation: false });

      expect(screen.getByText("No mic audio")).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "No microphone audio detected. Check macOS Microphone permission or restart Linger.",
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Microphone Settings" }),
      );
      expect(actDesktop).toHaveBeenCalledWith({
        action: "open_settings",
        subject: "linger",
        permission: "microphone",
      });
      fireEvent.click(screen.getByRole("button", { name: "Restart Linger" }));
      fireEvent.click(screen.getByRole("button", { name: "Restart Linger" }));
      expect(actDesktop).toHaveBeenCalledTimes(2);
      expect(actDesktop).toHaveBeenLastCalledWith({
        action: "relaunch",
        subject: "linger",
      });
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
    }
  });

  it("grows a collapsed floated window for the macOS silent-mic banner and restores it when cleared", async () => {
    const fake = installFakeVoicePip();
    const actDesktop = vi.fn(async () => undefined);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      permissions: { act: actDesktop },
      voiceWindow: { floats: true },
    };
    try {
      const view = renderWindow({ conversation: false });
      await act(() => openVoicePip("voice-mode"));
      const floating = within(fake.document.body);
      await floating.findByRole("region", { name: "Voice Mode window" });

      const size = { innerHeight: 96, outerHeight: 124 };
      const resizeTo = vi.fn((_width: number, height: number) => {
        size.outerHeight = height;
        size.innerHeight = height - 28;
      });
      Object.defineProperties(fake.pipWindow, {
        innerHeight: { configurable: true, get: () => size.innerHeight },
        outerHeight: { configurable: true, get: () => size.outerHeight },
      });
      Object.assign(fake.pipWindow, {
        innerWidth: 360,
        outerWidth: 360,
        resizeTo,
        screen: { availHeight: 900, availWidth: 1400 },
      });

      // Activating silent-mic while collapsed grows the floating window to fit
      // the island bar, warning copy, and macOS recovery actions.
      voice.session!.microphoneSilent = true;
      view.refresh();
      expect(resizeTo).toHaveBeenLastCalledWith(360, 48 + 76 + 28);
      expect(
        floating.getByRole("button", { name: "Microphone Settings" }),
      ).toBeInTheDocument();
      expect(
        floating.getByRole("button", { name: "Restart Linger" }),
      ).toBeInTheDocument();

      // Opening and closing the conversation keeps the banner height instead of
      // clipping back down to the island bar alone.
      fireEvent.click(
        floating.getByRole("button", { name: "Show Voice Mode conversation" }),
      );
      expect(resizeTo).toHaveBeenLastCalledWith(360, 480 + 28);
      fireEvent.click(
        floating.getByRole("button", { name: "Hide Voice Mode conversation" }),
      );
      expect(resizeTo).toHaveBeenLastCalledWith(360, 48 + 76 + 28);

      // Clearing the warning restores the collapsed island height.
      voice.session!.microphoneSilent = false;
      view.refresh();
      expect(resizeTo).toHaveBeenLastCalledWith(360, 48 + 28);
      act(() => fake.pipWindow.close());
    } finally {
      fake.remove();
    }
  });

  it("renders a rounded frameless capsule on modern desktop, keeps width fixed at 360, and preserves UI state on bridge failure", async () => {
    const fake = installFakeVoicePip();
    const setBounds = vi.fn(async () => undefined);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      voiceWindow: {
        floats: true,
        framelessIsland: true,
        setBounds,
      },
    };
    try {
      const size = { innerHeight: 48, innerWidth: 360 };
      Object.defineProperties(fake.pipWindow, {
        innerHeight: { configurable: true, get: () => size.innerHeight },
        innerWidth: { configurable: true, get: () => size.innerWidth },
      });
      renderWindow({ conversation: false });
      await act(() => openVoicePip("voice-mode"));
      const floating = within(fake.document.body);
      const region = await floating.findByRole("region", {
        name: "Voice Mode window",
      });
      expect(region.className).toContain("rounded-3xl");
      expect(setBounds).not.toHaveBeenCalled();

      // Failed bridge call keeps the collapsed UI state intact.
      setBounds.mockRejectedValueOnce(new Error("bounds rejected"));
      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Show Voice Mode conversation",
          }),
        );
      });
      expect(
        floating.getByRole("button", { name: "Show Voice Mode conversation" }),
      ).toBeInTheDocument();

      // Successful expand always requests the fixed 360px capsule width.
      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Show Voice Mode conversation",
          }),
        );
      });
      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-\d+$/),
        { expanded: true, width: 360, height: 480 },
      );
      expect(
        floating.getByRole("button", { name: "Hide Voice Mode conversation" }),
      ).toBeInTheDocument();

      // Even if innerWidth drifts (including beyond the 4096 IPC cap),
      // collapsing still requests 360x48 and preserves open state on failure.
      size.innerWidth = 4200;
      size.innerHeight = 480;
      setBounds.mockRejectedValueOnce(new Error("bridge failure"));
      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Hide Voice Mode conversation",
          }),
        );
      });
      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-\d+$/),
        { expanded: false, width: 360, height: 48 },
      );
      expect(
        floating.getByRole("button", { name: "Hide Voice Mode conversation" }),
      ).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Hide Voice Mode conversation",
          }),
        );
      });
      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-\d+$/),
        { expanded: false, width: 360, height: 48 },
      );
      expect(
        floating.getByRole("button", { name: "Show Voice Mode conversation" }),
      ).toBeInTheDocument();
      act(() => fake.pipWindow.close());
    } finally {
      fake.remove();
    }
  });

  it("renders a padded CSS-shadow capsule when framelessIslandInset is reported and honors applied=false", async () => {
    const fake = installFakeVoicePip();
    const setBounds = vi.fn(
      async (
        _frameName: string,
        bounds: { width: number; height: number },
      ) => ({
        applied: true,
        bounds: { width: bounds.width, height: bounds.height },
      }),
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "win32",
      voiceWindow: {
        floats: true,
        framelessIsland: true,
        framelessIslandInset: 16,
        setBounds,
      },
    };
    try {
      const size = { innerHeight: 80, innerWidth: 392 };
      Object.defineProperties(fake.pipWindow, {
        innerHeight: { configurable: true, get: () => size.innerHeight },
        innerWidth: { configurable: true, get: () => size.innerWidth },
      });
      renderWindow({ conversation: false });
      await act(() => openVoicePip("voice-mode"));
      const floating = within(fake.document.body);
      const region = await floating.findByRole("region", {
        name: "Voice Mode window",
      });
      expect(region.className).toContain("rounded-3xl");
      expect(region.className).toContain("shadow-lg");
      expect(
        region.parentElement?.getAttribute("data-voice-window-inset"),
      ).toBe("16");
      expect(setBounds).not.toHaveBeenCalled();

      // If the host reports applied: false, the UI stays collapsed instead of
      // clipping conversation content inside an unresized window.
      setBounds.mockResolvedValueOnce({
        applied: false,
        bounds: { width: 392, height: 80 },
      });
      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Show Voice Mode conversation",
          }),
        );
      });
      expect(
        floating.getByRole("button", { name: "Show Voice Mode conversation" }),
      ).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Show Voice Mode conversation",
          }),
        );
      });
      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-inset-\d+$/),
        { expanded: true, width: 392, height: 512 },
      );

      size.innerWidth = 392;
      size.innerHeight = 512;
      await act(async () => {
        fireEvent.click(
          floating.getByRole("button", {
            name: "Hide Voice Mode conversation",
          }),
        );
      });
      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-inset-\d+$/),
        { expanded: false, width: 392, height: 80 },
      );
      act(() => fake.pipWindow.close());
    } finally {
      fake.remove();
    }
  });

  it("suppresses the silent-mic warning while muted", () => {
    voice.session!.microphoneSilent = true;
    voice.session!.muted = true;
    renderWindow({ conversation: false });

    expect(screen.getByText("Mic off")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a visible error banner, expands collapsed floated PiP, and navigates + focuses main window on CTA click", async () => {
    const fake = installFakeVoicePip();
    const showMainWindow = vi.fn(async () => undefined);
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      voiceWindow: { floats: true, showMainWindow },
    };
    const policy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "cloud",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: { can_save: true, source: "stored" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: { can_save: true, source: "none" },
    };
    try {
      const view = renderWindow({ conversation: false, policy });
      await act(() => openVoicePip("voice-mode"));
      const floating = within(fake.document.body);
      await floating.findByRole("region", { name: "Voice Mode window" });

      const size = { innerHeight: 96, outerHeight: 124 };
      const resizeTo = vi.fn((_width: number, height: number) => {
        size.outerHeight = height;
        size.innerHeight = height - 28;
      });
      Object.defineProperties(fake.pipWindow, {
        innerHeight: { configurable: true, get: () => size.innerHeight },
        outerHeight: { configurable: true, get: () => size.outerHeight },
      });
      Object.assign(fake.pipWindow, {
        innerWidth: 360,
        outerWidth: 360,
        resizeTo,
        screen: { availHeight: 900, availWidth: 1400 },
      });

      voice.session!.state = {
        ...voice.session!.state,
        error: "Your Soniox balance or usage limit is used up.",
        errorCode: "asr_balance_exhausted",
        microphoneActive: false,
        status: "error",
      };
      view.refresh();

      expect(floating.getByText("Stopped")).toBeVisible();
      const alert = floating.getByRole("alert");
      expect(alert).toHaveAttribute("data-voice-mode-error", "");
      expect(alert).toHaveTextContent(
        "Your Soniox balance or usage limit is used up.",
      );
      expect(resizeTo).toHaveBeenLastCalledWith(360, 48 + 76 + 28);

      const cta = within(alert).getByRole("button", {
        name: "Switch to Local Speech Model",
      });
      fireEvent.click(cta);
      expect(screen.getByTestId("location-full")).toHaveTextContent(
        "/t/tenant-northstar/settings/voice",
      );
      expect(showMainWindow).toHaveBeenCalledOnce();
      expect(focusSpy).toHaveBeenCalledOnce();

      // Clearing the error restores the collapsed island height.
      voice.session!.state = {
        ...voice.session!.state,
        error: undefined,
        errorCode: undefined,
        microphoneActive: true,
        status: "listening",
      };
      view.refresh();
      expect(resizeTo).toHaveBeenLastCalledWith(360, 48 + 28);
      act(() => fake.pipWindow.close());
    } finally {
      focusSpy.mockRestore();
      fake.remove();
    }
  });

  it("expands and restores a frameless desktop capsule via setBounds when an error banner appears", async () => {
    const fake = installFakeVoicePip();
    const size = { innerHeight: 48, innerWidth: 360 };
    const setBounds = vi.fn(
      async (
        _frameName: string,
        bounds: { expanded: boolean; height: number; width: number },
      ) => {
        size.innerHeight = bounds.height;
        size.innerWidth = bounds.width;
      },
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      voiceWindow: {
        floats: true,
        framelessIsland: true,
        setBounds,
      },
    };
    const policy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "cloud",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: { can_save: true, source: "stored" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: { can_save: true, source: "none" },
    };
    try {
      Object.defineProperties(fake.pipWindow, {
        innerHeight: { configurable: true, get: () => size.innerHeight },
        innerWidth: { configurable: true, get: () => size.innerWidth },
      });
      const view = renderWindow({ conversation: false, policy });
      await act(() => openVoicePip("voice-mode"));
      const floating = within(fake.document.body);
      await floating.findByRole("region", { name: "Voice Mode window" });

      voice.session!.state = {
        ...voice.session!.state,
        error: "Your Soniox balance or usage limit is used up.",
        errorCode: "asr_balance_exhausted",
        microphoneActive: false,
        status: "error",
      };
      view.refresh();

      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-\d+$/),
        { expanded: false, width: 360, height: 48 + 76 },
      );

      voice.session!.state = {
        ...voice.session!.state,
        error: undefined,
        errorCode: undefined,
        microphoneActive: true,
        status: "listening",
      };
      view.refresh();

      expect(setBounds).toHaveBeenLastCalledWith(
        expect.stringMatching(/^linger-voice-window-island-\d+$/),
        { expanded: false, width: 360, height: 48 },
      );
      act(() => fake.pipWindow.close());
    } finally {
      fake.remove();
    }
  });

  it("shows the visible error banner without the CTA on SaaS, local ASR failure, or mic failure", () => {
    const cloudPolicy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "cloud",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
      soniox_key: { can_save: true, source: "stored" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: { can_save: true, source: "none" },
    };

    // SaaS (local_speech_enabled: false)
    voice.session!.state = {
      ...voice.session!.state,
      error: "Your Soniox balance or usage limit is used up.",
      errorCode: "asr_balance_exhausted",
      microphoneActive: false,
      status: "error",
    };
    const saasView = renderWindow({
      conversation: false,
      policy: { ...cloudPolicy, local_speech_enabled: false },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your Soniox balance or usage limit is used up.",
    );
    expect(
      screen.queryByRole("button", { name: /Switch to Local Speech/ }),
    ).toBeNull();
    saasView.unmount();

    // Local ASR failure
    voice.session!.state = {
      ...voice.session!.state,
      error: "The speech model on this computer failed to load.",
      errorCode: "local_asr_model_failed",
      microphoneActive: false,
      status: "error",
    };
    const localView = renderWindow({
      conversation: false,
      policy: cloudPolicy,
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The speech model on this computer failed to load.",
    );
    expect(
      screen.queryByRole("button", { name: /Switch to Local Speech/ }),
    ).toBeNull();
    localView.unmount();

    // Microphone permission failure
    voice.session!.state = {
      ...voice.session!.state,
      error: "Microphone permission was denied",
      errorCode: undefined,
      microphoneActive: false,
      status: "error",
    };
    renderWindow({ conversation: false, policy: cloudPolicy });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Microphone permission was denied",
    );
    expect(
      screen.queryByRole("button", { name: /Switch to Local Speech/ }),
    ).toBeNull();
  });
});
