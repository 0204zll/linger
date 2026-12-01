import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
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
      row.querySelector(".room-message-bubble .message-markdown"),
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
});

describe("resolveRoomLiveReplies", () => {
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
});
