import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it } from "vitest";

import { VoiceCapabilitiesContext } from "@/features/rooms/voice-control/voice-control-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubVoiceMediaPolicy,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  buildVoiceLiveTimelineEntries,
  countVoiceLiveDraftEntries,
  resolveRoomLiveReplies,
  VoiceLiveDraftRow,
  VoiceLiveReplyRow,
} from "./voice-live-draft";

const actor = {
  id: "human-1",
  display_name: "Chen Xiaoming",
  kind: "human" as const,
  tenant_id: "tenant-1",
};

describe("VoiceLiveDraftRow", () => {
  it("renders the live ASR text on the current user's side without repeating identity", () => {
    render(
      <VoiceLiveDraftRow
        draft={{
          actor,
          statusLabel: "Listening · Sends when you finish speaking",
          text: "Hello, can you hear me?",
        }}
      />,
    );
    const row = screen.getByRole("article", { name: "Live voice draft" });
    expect(row).toHaveAttribute("data-current-actor", "true");
    expect(row.querySelector(".room-message-content")).not.toHaveTextContent(
      "Chen Xiaoming",
    );
    expect(
      screen.getByRole("img", { name: "Chen Xiaoming avatar" }),
    ).toBeVisible();
    expect(row).toHaveTextContent("Hello, can you hear me?");
    expect(row).not.toHaveTextContent(
      "Listening · Sends when you finish speaking",
    );
    expect(row.hasAttribute("data-message-id")).toBe(false);
  });

  it("fades in each new phrase as the voice window does, keeping earlier words", () => {
    const draft = { actor, statusLabel: "Listening", text: "Hello" };
    const view = render(<VoiceLiveDraftRow draft={draft} />);
    const row = screen.getByRole("article", { name: "Live voice draft" });
    expect(row.querySelector(".room-message-bubble")).toHaveClass(
      "voice-live-fade-in",
    );
    expect(
      row.querySelector(
        ".room-message-body-line > .room-message-body-main > .room-message-bubble > .message-row-body > .message-markdown",
      ),
    ).not.toBeNull();
    view.rerender(
      <VoiceLiveDraftRow
        draft={{ ...draft, text: "Hello, can you hear me?" }}
      />,
    );
    const fading = row.querySelectorAll("p .voice-live-fade-in");
    expect([...fading].map((piece) => piece.textContent)).toEqual([
      ", can you hear me?",
    ]);
    expect(row).toHaveTextContent("Hello, can you hear me?");
  });

  it("does not render an empty listening row", () => {
    const { container } = render(
      <VoiceLiveDraftRow
        draft={{
          actor,
          statusLabel: "Listening · Sends when you finish speaking",
          text: "",
        }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the bubble visible with an error while preserving the recognized text", () => {
    render(
      <VoiceLiveDraftRow
        draft={{
          actor,
          error: "Voice Runtime stopped before readiness",
          statusLabel: "Voice input stopped",
          text: "This text must stay",
        }}
      />,
    );
    expect(
      screen.getByRole("article", { name: "Live voice draft" }),
    ).toHaveTextContent("This text must stay");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Voice Runtime stopped before readiness",
    );
  });

  it("renders Switch to Local Speech Model CTA on cloud ASR errors and opens LocalQuickSetupPanel", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = runtime.seed.localComputers[0]!.computer_id;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        silence_timeout_seconds: 0,
        speech_provider: "auto" as const,
        use_gpu: true,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
          models: [],
          observed_at: "2026-12-01T10:00:00Z",
          viewer_is_owner: true,
        }),
      );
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

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <VoiceCapabilitiesContext
              value={{ policy, voiceAvailable: true, voiceMedia: true }}
            >
              <VoiceLiveDraftRow
                draft={{
                  actor,
                  error: "Your Soniox balance or usage limit is used up.",
                  errorCode: "asr_balance_exhausted",
                  statusLabel: "Voice input stopped",
                  text: "",
                }}
              />
            </VoiceCapabilitiesContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const cta = screen.getByRole("button", {
      name: "Switch to Local Speech Model",
    });
    fireEvent.click(cta);
    expect(await screen.findByRole("tab", { name: "Local" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("navigates to Voice settings without runtime and omits CTA on SaaS, local ASR, or mic errors", () => {
    function LocationProbe() {
      const location = useLocation();
      return (
        <span data-testid="draft-location">
          {location.pathname}
          {location.search}
        </span>
      );
    }

    const basePolicy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "cloud",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
      soniox_key: { can_save: true, source: "stored" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: { can_save: true, source: "none" },
    };

    const view = render(
      <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
        <VoiceCapabilitiesContext
          value={{ policy: basePolicy, voiceAvailable: true, voiceMedia: true }}
        >
          <VoiceLiveDraftRow
            draft={{
              actor,
              error: "Cannot reach the voice service.",
              errorCode: "network_timeout",
              statusLabel: "Voice input stopped",
              text: "",
            }}
            tenantId="tenant-1"
          />
        </VoiceCapabilitiesContext>
        <LocationProbe />
      </MemoryRouter>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Local Speech" }),
    );
    expect(screen.getByTestId("draft-location")).toHaveTextContent(
      "/t/tenant-1/settings/voice",
    );

    // SaaS (local_speech_enabled: false) omits the CTA.
    view.rerender(
      <MemoryRouter>
        <VoiceCapabilitiesContext
          value={{
            policy: { ...basePolicy, local_speech_enabled: false },
            voiceAvailable: true,
            voiceMedia: true,
          }}
        >
          <VoiceLiveDraftRow
            draft={{
              actor,
              error: "Your Soniox balance or usage limit is used up.",
              errorCode: "asr_balance_exhausted",
              statusLabel: "Voice input stopped",
              text: "",
            }}
          />
        </VoiceCapabilitiesContext>
      </MemoryRouter>,
    );
    expect(
      screen.queryByRole("button", { name: /Switch to Local Speech/ }),
    ).toBeNull();

    // Local ASR failure omits the CTA.
    view.rerender(
      <MemoryRouter>
        <VoiceCapabilitiesContext
          value={{ policy: basePolicy, voiceAvailable: true, voiceMedia: true }}
        >
          <VoiceLiveDraftRow
            draft={{
              actor,
              error: "The speech model on this computer failed to load.",
              errorCode: "local_asr_model_failed",
              statusLabel: "Voice input stopped",
              text: "",
            }}
          />
        </VoiceCapabilitiesContext>
      </MemoryRouter>,
    );
    expect(
      screen.queryByRole("button", { name: /Switch to Local Speech/ }),
    ).toBeNull();

    // Microphone error (no errorCode) omits the CTA.
    view.rerender(
      <MemoryRouter>
        <VoiceCapabilitiesContext
          value={{ policy: basePolicy, voiceAvailable: true, voiceMedia: true }}
        >
          <VoiceLiveDraftRow
            draft={{
              actor,
              error: "Microphone permission was denied",
              statusLabel: "Voice input stopped",
              text: "",
            }}
          />
        </VoiceCapabilitiesContext>
      </MemoryRouter>,
    );
    expect(
      screen.queryByRole("button", { name: /Switch to Local Speech/ }),
    ).toBeNull();
  });
});

const agentActor = {
  id: "agent-1",
  display_name: "Linger",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

function agentMessage(id: string, text: string, createdAt: string) {
  return {
    id,
    author: agentActor,
    created_at: createdAt,
    message_kind: "conversation",
    raw_message: text,
  } as TeamHubMessage;
}

describe("VoiceLiveReplyRow", () => {
  it("renders a live Agent reply with avatar, author name, and fading phrases", () => {
    const reply = {
      actor: agentActor,
      id: "lt_1:reply",
      pending: true,
      text: "Checking now",
    };
    const view = render(<VoiceLiveReplyRow reply={reply} />);
    const row = screen.getByRole("article", { name: "Live voice reply" });
    expect(row).toHaveAttribute("data-author-kind", "agent");
    expect(row).toHaveAttribute("data-voice-live-reply", "true");
    expect(screen.getByRole("img", { name: "Linger avatar" })).toBeVisible();
    expect(row).toHaveTextContent("Linger");
    expect(row).toHaveTextContent("Checking now");

    view.rerender(
      <VoiceLiveReplyRow
        reply={{ ...reply, text: "Checking now, give me a second." }}
      />,
    );
    const fading = row.querySelectorAll("p .voice-live-fade-in");
    expect([...fading].map((piece) => piece.textContent)).toEqual([
      ", give me a second.",
    ]);
  });

  it("omits avatar and author header when continuing a group", () => {
    render(
      <VoiceLiveReplyRow
        reply={{
          actor: agentActor,
          id: "lt_2:reply",
          pending: false,
          text: "Second line",
        }}
        startsGroup={false}
      />,
    );
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText("Linger")).toBeNull();
    expect(
      screen.getByRole("article", { name: "Live voice reply" }),
    ).toHaveTextContent("Second line");
  });

  it("reserves reply action width and splits blank-line paragraphs to match committed MessageRow", () => {
    render(
      <>
        <VoiceLiveDraftRow
          draft={{
            actor,
            statusLabel: "Listening",
            text: "First paragraph\n\nSecond paragraph",
          }}
          hasReply
        />
        <VoiceLiveReplyRow
          hasReply
          reply={{
            actor: agentActor,
            id: "lt_3:reply",
            pending: true,
            text: "Reply paragraph one\n\nReply paragraph two",
          }}
        />
      </>,
    );
    const draftRow = screen.getByRole("article", { name: "Live voice draft" });
    const replyRow = screen.getByRole("article", { name: "Live voice reply" });
    expect(draftRow).toHaveAttribute("data-has-reply", "true");
    expect(replyRow).toHaveAttribute("data-has-reply", "true");
    expect(
      [...draftRow.querySelectorAll(".message-markdown > p")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["First paragraph", "Second paragraph"]);
    expect(
      [...replyRow.querySelectorAll(".message-markdown > p")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["Reply paragraph one", "Reply paragraph two"]);
  });
});

describe("buildVoiceLiveTimelineEntries", () => {
  it("keeps a reply beneath its finalized turn across reply_done before outbox handoff", () => {
    const draft = {
      actor,
      speakingText: "",
      statusLabel: "Listening",
      text: "Check my calendar",
      turns: [{ id: "lt_1", text: "Check my calendar" }],
    };
    const streaming = buildVoiceLiveTimelineEntries({
      draft,
      replies: [
        {
          actor: agentActor,
          id: "lt_1:reply",
          pending: true,
          text: "You have one meeting at three.",
        },
      ],
    });
    const settledBeforeQueue = buildVoiceLiveTimelineEntries({
      draft,
      replies: [
        {
          actor: agentActor,
          id: "lt_1:reply",
          pending: false,
          text: "You have one meeting at three.",
        },
      ],
    });

    expect(streaming.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:lt_1",
      "lt_1:reply",
    ]);
    expect(settledBeforeQueue.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:lt_1",
      "lt_1:reply",
    ]);
    expect(settledBeforeQueue.hasLeadingReplies).toBe(false);
  });

  it("keeps the same question row above its reply while a timed partial becomes final", () => {
    const question = { id: "lt_1", text: "Draft an email" };
    const reply = {
      actor: agentActor,
      id: "lt_1:reply",
      text: "Sure.",
      pending: true,
    };
    const draft = {
      actor,
      live: true,
      text: question.text,
      statusLabel: "Listening",
      turns: [],
      speakingTurnId: question.id,
      speakingText: question.text,
    };
    const snapshots = [
      buildVoiceLiveTimelineEntries({ draft, replies: [reply] }),
      buildVoiceLiveTimelineEntries({
        draft,
        replies: [{ ...reply, pending: false }],
      }),
      buildVoiceLiveTimelineEntries({
        draft: {
          actor,
          live: true,
          text: question.text,
          statusLabel: "Listening",
          turns: [question],
        },
        replies: [{ ...reply, pending: false }],
      }),
    ];
    for (const snapshot of snapshots) {
      expect(snapshot.entries.map((entry) => entry.key)).toEqual([
        "voice-live-turn:lt_1",
        "lt_1:reply",
      ]);
      expect(snapshot.hasLeadingReplies).toBe(false);
    }
  });

  it("keeps a new spoken turn in its own bubble below the active turn and reply instead of merging them", () => {
    const result = buildVoiceLiveTimelineEntries({
      draft: {
        actor,
        speakingText: "Actually make it tomorrow",
        statusLabel: "Listening",
        text: "Check my calendar\nActually make it tomorrow",
        turns: [{ id: "lt_1", text: "Check my calendar" }],
      },
      replies: [
        {
          actor: agentActor,
          id: "lt_1:reply",
          pending: true,
          text: "Sure, checking today.",
        },
      ],
    });

    expect(result.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:lt_1",
      "lt_1:reply",
      "voice-live-speaking",
    ]);
    expect(
      result.entries[0]?.kind === "draft" ? result.entries[0].draft.text : "",
    ).toBe("Check my calendar");
    expect(
      result.entries[2]?.kind === "draft" ? result.entries[2].draft.text : "",
    ).toBe("Actually make it tomorrow");
  });

  it("places a pending turn's reply ahead of the next turn once the first turn enters pendingMessages", () => {
    const result = buildVoiceLiveTimelineEntries({
      draft: {
        actor,
        speakingText: "And send an invite",
        statusLabel: "Listening",
        text: "And send an invite",
        turns: [],
      },
      pendingTurnIds: new Set(["lt_1"]),
      replies: [
        {
          actor: agentActor,
          id: "lt_1:reply",
          pending: true,
          text: "Done.",
        },
      ],
    });

    expect(result.hasLeadingReplies).toBe(true);
    expect(result.entries.map((entry) => entry.key)).toEqual([
      "lt_1:reply",
      "voice-live-speaking",
    ]);
  });

  it("keeps an early streaming reply below active partial speech before user_turn finalizes", () => {
    const result = buildVoiceLiveTimelineEntries({
      draft: {
        actor,
        speakingText: "Hello there",
        statusLabel: "Listening",
        text: "Hello there",
        turns: [],
      },
      replies: [
        {
          actor: agentActor,
          id: "lt_1:reply",
          pending: true,
          text: "Hi!",
        },
      ],
    });

    expect(result.hasLeadingReplies).toBe(false);
    expect(result.entries.map((entry) => entry.key)).toEqual([
      "voice-live-speaking",
      "lt_1:reply",
    ]);
  });

  it("keeps a still-streaming reply for an already-settled turn ahead of a newer turn", () => {
    const result = buildVoiceLiveTimelineEntries({
      draft: {
        actor,
        settledTurnIds: new Set(["lt_1"]),
        speakingText: "Actually check Friday instead",
        statusLabel: "Listening",
        text: "Actually check Friday instead",
        turns: [],
      },
      replies: [
        {
          actor: agentActor,
          id: "lt_1:reply",
          pending: true,
          text: "Checking your Thursday schedule.",
        },
      ],
    });

    expect(result.hasLeadingReplies).toBe(true);
    expect(result.entries.map((entry) => entry.key)).toEqual([
      "lt_1:reply",
      "voice-live-speaking",
    ]);
  });

  it("merges continuation partial speech into the last unanswered live turn without opening a temporary second bubble", () => {
    const zhDraft = {
      actor,
      live: true,
      speakingText: "\u4eca\u5929\u7684\u65e5\u7a0b",
      statusLabel: "Listening",
      text: "\u5e2e\u6211\u770b\u4e00\u4e0b\n\u4eca\u5929\u7684\u65e5\u7a0b",
      turns: [{ id: "lt_1", text: "\u5e2e\u6211\u770b\u4e00\u4e0b" }],
    };
    const zhResult = buildVoiceLiveTimelineEntries({
      draft: zhDraft,
      replies: [],
    });
    expect(zhResult.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:lt_1",
    ]);
    expect(
      zhResult.entries[0]?.kind === "draft"
        ? zhResult.entries[0].draft.text
        : "",
    ).toBe("\u5e2e\u6211\u770b\u4e00\u4e0b\u4eca\u5929\u7684\u65e5\u7a0b");
    expect(countVoiceLiveDraftEntries(zhDraft, [])).toBe(1);

    const enDraft = {
      actor,
      live: true,
      speakingText: "calendar for tomorrow",
      statusLabel: "Listening",
      text: "Check my\ncalendar for tomorrow",
      turns: [{ id: "lt_1", text: "Check my" }],
    };
    const enResult = buildVoiceLiveTimelineEntries({
      draft: enDraft,
      replies: [],
    });
    expect(enResult.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:lt_1",
    ]);
    expect(
      enResult.entries[0]?.kind === "draft"
        ? enResult.entries[0].draft.text
        : "",
    ).toBe("Check my calendar for tomorrow");
    expect(countVoiceLiveDraftEntries(enDraft, [])).toBe(1);

    // Once a reply exists for lt_1, speaking opens a new bubble below the reply.
    const withReply = [
      {
        actor: agentActor,
        id: "lt_1:reply",
        pending: true,
        text: "Checking now.",
      },
    ];
    const separated = buildVoiceLiveTimelineEntries({
      draft: enDraft,
      replies: withReply,
    });
    expect(separated.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:lt_1",
      "lt_1:reply",
      "voice-live-speaking",
    ]);
    expect(countVoiceLiveDraftEntries(enDraft, withReply)).toBe(2);

    // Non-live dictation keeps queued turns and active speaking text separate.
    const dictationDraft = {
      actor,
      speakingText: "Second dictation",
      statusLabel: "Listening",
      text: "First dictation\nSecond dictation",
      turns: [{ id: "dt_1", text: "First dictation" }],
    };
    const dictationResult = buildVoiceLiveTimelineEntries({
      draft: dictationDraft,
      replies: [],
    });
    expect(dictationResult.entries.map((entry) => entry.key)).toEqual([
      "voice-live-turn:dt_1",
      "voice-live-speaking",
    ]);
    expect(countVoiceLiveDraftEntries(dictationDraft, [])).toBe(2);
  });

  it("matches countVoiceLiveDraftEntries to emitted draft rows across error and fallback cases", () => {
    const cases = [
      {
        actor,
        error: "Disconnected",
        statusLabel: "Stopped",
        text: "First turn",
        turns: [{ id: "lt_1", text: "First turn" }],
      },
      {
        actor,
        statusLabel: "Listening",
        text: "Fallback speaking text",
        turns: [],
      },
      {
        actor,
        error: "Disconnected",
        statusLabel: "Stopped",
        text: "",
        turns: [],
      },
    ];
    for (const draft of cases) {
      const emittedDrafts = buildVoiceLiveTimelineEntries({
        draft,
        replies: [],
      }).entries.filter((entry) => entry.kind === "draft").length;
      expect(countVoiceLiveDraftEntries(draft)).toBe(emittedDrafts);
    }
  });
});

describe("resolveRoomLiveReplies", () => {
  it("keeps interrupted captions before the next turn through outbox and history handoff", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const question = {
      ...agentMessage("question", "Next", startedAt),
      author: actor,
    };
    const answer = agentMessage("answer", "Later answer", startedAt);
    const options = {
      actor: agentActor,
      startedAt,
      transcript: [
        { id: "first:reply", speaker: "live", text: "Early fragment" },
        { id: "next", speaker: "you", text: "Next", messageId: question.id },
        { id: "next:reply", speaker: "live", text: "Later answer" },
      ] as const,
    };
    const outgoing = resolveRoomLiveReplies({
      ...options,
      messages: [],
      pendingMessages: [{ clientId: "voice-mode:next" }],
    });
    expect(outgoing.replies[0]).toMatchObject({
      beforeMessageId: "voice-mode:next",
    });
    const saved = resolveRoomLiveReplies({
      ...options,
      messages: [question, answer],
    });
    expect(saved.replies).toEqual([
      expect.objectContaining({
        id: "first:reply",
        beforeMessageId: question.id,
      }),
    ]);
    const onlyAnswer = resolveRoomLiveReplies({
      ...options,
      messages: [answer],
    });
    expect(onlyAnswer.replies[0]).toMatchObject({ beforeMessageId: answer.id });
    const settled = resolveRoomLiveReplies({
      ...options,
      messages: [
        agentMessage("first", "Early fragment", startedAt),
        question,
        answer,
      ],
    });
    expect(settled.replies).toEqual([]);
    expect([...settled.settledMessageIds]).toEqual(["first", "answer"]);
  });

  it("matches settled replies to persisted messages and keeps generating replies visible", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const messages = [
      agentMessage("msg-old", "Sure.", "2026-11-30T14:50:00.000Z"),
      agentMessage("msg-1", "Sure.", "2026-11-30T15:00:05.000Z"),
    ];
    const result = resolveRoomLiveReplies({
      actor: agentActor,
      messages,
      startedAt,
      transcript: [
        { id: "lt_1", speaker: "you", text: "Hi" },
        { id: "lt_1:reply", speaker: "live", text: "Sure." },
        { id: "lt_2", speaker: "you", text: "One more" },
        { id: "lt_2:reply", speaker: "live", text: "Sure.", pending: true },
        { id: "update_1", speaker: "live", text: "Done in background." },
      ],
    });
    expect([...result.settledMessageIds]).toEqual(["msg-1"]);
    expect(result.replies).toEqual([
      {
        actor: agentActor,
        id: "lt_2:reply",
        pending: true,
        text: "Sure.",
      },
    ]);
  });

  it("ignores same-text messages from other agents in a group room", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const otherAgent = {
      ...agentActor,
      display_name: "Other Agent",
      id: "agent-other",
    };
    const otherMessage: TeamHubMessage = {
      ...agentMessage("msg-other", "Done.", "2026-11-30T15:00:04.000Z"),
      author: otherAgent,
    };
    const result = resolveRoomLiveReplies({
      actor: agentActor,
      messages: [otherMessage],
      startedAt,
      transcript: [
        { id: "lt_1", speaker: "you", text: "Check" },
        { id: "lt_1:reply", speaker: "live", text: "Done." },
      ],
    });
    expect([...result.settledMessageIds]).toEqual([]);
    expect(result.replies).toEqual([
      {
        actor: agentActor,
        id: "lt_1:reply",
        pending: false,
        text: "Done.",
      },
    ]);
  });

  it("does not suppress a repeated same-text reply with an earlier baseline message", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const earlierSameText = agentMessage(
      "msg-earlier",
      "Done.",
      "2026-11-30T15:00:02.000Z",
    );
    const excludedMessageIdsByLineId = new Map<string, ReadonlySet<string>>([
      ["lt_2:reply", new Set(["msg-earlier"])],
    ]);
    const beforePersist = resolveRoomLiveReplies({
      actor: agentActor,
      excludedMessageIdsByLineId,
      messages: [earlierSameText],
      startedAt,
      transcript: [{ id: "lt_2:reply", speaker: "live", text: "Done." }],
    });
    expect([...beforePersist.settledMessageIds]).toEqual([]);
    expect(beforePersist.replies).toEqual([
      {
        actor: agentActor,
        id: "lt_2:reply",
        pending: false,
        text: "Done.",
      },
    ]);

    const persistedReply = agentMessage(
      "msg-turn-2",
      "Done.",
      "2026-11-30T15:00:08.000Z",
    );
    const afterPersist = resolveRoomLiveReplies({
      actor: agentActor,
      excludedMessageIdsByLineId,
      messages: [earlierSameText, persistedReply],
      startedAt,
      transcript: [{ id: "lt_2:reply", speaker: "live", text: "Done." }],
    });
    expect([...afterPersist.settledMessageIds]).toEqual(["msg-turn-2"]);
    expect(afterPersist.replies).toEqual([]);
  });

  it("matches persisted replies monotonically in turn order", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const messages = [
      agentMessage("msg-0", "Done.", "2026-11-30T15:00:01.000Z"),
      agentMessage("msg-1", "First.", "2026-11-30T15:00:04.000Z"),
    ];
    const result = resolveRoomLiveReplies({
      actor: agentActor,
      messages,
      startedAt,
      transcript: [
        { id: "lt_1:reply", speaker: "live", text: "First." },
        { id: "lt_2:reply", speaker: "live", text: "Done." },
      ],
    });
    expect([...result.settledMessageIds]).toEqual(["msg-1"]);
    expect(result.replies).toEqual([
      {
        actor: agentActor,
        id: "lt_2:reply",
        pending: false,
        text: "Done.",
      },
    ]);
  });

  it("ignores unpersisted background update lines so they never consume real replies", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const messages = [
      agentMessage("msg-1", "Done.", "2026-11-30T15:00:05.000Z"),
    ];
    const result = resolveRoomLiveReplies({
      actor: agentActor,
      messages,
      startedAt,
      transcript: [
        { id: "speech_bg_1", speaker: "live", text: "Done." },
        { id: "lt_1:reply", speaker: "live", text: "Done." },
      ],
    });
    expect([...result.settledMessageIds]).toEqual(["msg-1"]);
    expect(result.replies).toEqual([]);
  });

  it("deduplicates a still-pending live reply when its post-baseline persisted message lands early", () => {
    const startedAt = "2026-11-30T15:00:00.000Z";
    const earlier = agentMessage(
      "msg-earlier",
      "Done.",
      "2026-11-30T15:00:02.000Z",
    );
    const persisted = agentMessage(
      "msg-committed",
      "Done.",
      "2026-11-30T15:00:06.000Z",
    );
    const excludedMessageIdsByLineId = new Map<string, ReadonlySet<string>>([
      ["lt_2:reply", new Set(["msg-earlier"])],
    ]);
    const result = resolveRoomLiveReplies({
      actor: agentActor,
      excludedMessageIdsByLineId,
      messages: [earlier, persisted],
      startedAt,
      transcript: [
        { id: "lt_2:reply", speaker: "live", text: "Done.", pending: true },
      ],
    });
    expect(result.replies).toEqual([]);
    expect([...result.settledMessageIds]).toEqual(["msg-committed"]);
  });
});
