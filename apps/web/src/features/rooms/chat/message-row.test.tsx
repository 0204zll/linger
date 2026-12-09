import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { formatDateTime, formatShortTime } from "@/lib/date-format";

import { MessageRow } from "./message-row";

const alice: TeamHubActorRef = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human",
  tenant_id: "tenant-a",
};

const nova: TeamHubActorRef = {
  display_name: "Nova",
  id: "actor-nova",
  kind: "agent",
  tenant_id: "tenant-a",
};

const baseRowProps = {
  actorDisplayNames: {},
  currentActorId: alice.id,
  documentMetadata: {},
  documentTitles: {},
  onCardDecision: () => undefined,
  onOpenArtifact: () => undefined,
  onOpenMessageFile: () => undefined,
  onOpenProfile: () => undefined,
  tenantId: "tenant-a",
  workspaceAgentIds: new Set<string>(),
};

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: nova,
    created_at: "2026-11-11T10:00:00Z",
    id: "message-1",
    message_kind: "conversation",
    raw_message: "Hello from Nova",
    room_id: "room-a",
    segments: [{ content: "Hello from Nova", type: "text" }],
    tenant_id: "tenant-a",
    ...overrides,
  };
}

describe("MessageRow hover sent timestamp", () => {
  it("renders a compact localized <time> with full date-time title inside .message-row-meta", () => {
    const createdAt = "2026-11-11T10:00:00Z";
    const parsedMs = Date.parse(createdAt);
    const { container } = render(
      <MessageRow
        {...baseRowProps}
        message={makeMessage({ created_at: createdAt })}
      />,
    );

    const time = container.querySelector("time.message-row-sent-at");
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(createdAt);
    expect(time?.textContent).toBe(formatShortTime(parsedMs, formatLocale()));
    expect(time?.getAttribute("title")).toBe(
      formatDateTime(parsedMs, undefined, formatLocale()),
    );
    expect(time?.closest(".message-row-meta")).not.toBeNull();
    expect(time?.closest(".room-message-bubble")).not.toBeNull();
  });

  it("renders the hover timestamp for own messages inside the own message card", () => {
    const createdAt = "2026-12-09T04:27:41Z";
    const parsedMs = Date.parse(createdAt);
    const { container } = render(
      <MessageRow
        {...baseRowProps}
        message={makeMessage({ author: alice, created_at: createdAt })}
      />,
    );

    const row = container.querySelector(
      '.room-message-card[data-current-actor="true"]',
    );
    const time = row?.querySelector("time.message-row-sent-at");
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(createdAt);
    expect(time?.textContent).toBe(formatShortTime(parsedMs, formatLocale()));
    expect(time?.getAttribute("title")).toBe(
      formatDateTime(parsedMs, undefined, formatLocale()),
    );
  });

  it("renders the hover timestamp inside .message-row-meta on the body line for non-bubbled card messages", () => {
    const createdAt = "2026-11-11T10:05:00Z";
    const parsedMs = Date.parse(createdAt);
    const { container } = render(
      <MessageRow
        {...baseRowProps}
        message={makeMessage({
          card_title: "Delivery Summary",
          created_at: createdAt,
        })}
      />,
    );

    const time = container.querySelector(
      ".room-message-body-line > .message-row-meta > time.message-row-sent-at",
    );
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(createdAt);
    expect(time?.textContent).toBe(formatShortTime(parsedMs, formatLocale()));
    expect(time?.getAttribute("title")).toBe(
      formatDateTime(parsedMs, undefined, formatLocale()),
    );
  });

  it("does not render a timestamp when created_at is empty, invalid, or undefined", () => {
    const emptyRender = render(
      <MessageRow
        {...baseRowProps}
        message={makeMessage({ created_at: "" })}
      />,
    );
    expect(
      emptyRender.container.querySelector("time.message-row-sent-at"),
    ).toBeNull();

    const invalidRender = render(
      <MessageRow
        {...baseRowProps}
        message={makeMessage({ created_at: "not-a-timestamp" })}
      />,
    );
    expect(
      invalidRender.container.querySelector("time.message-row-sent-at"),
    ).toBeNull();

    const missingRender = render(
      <MessageRow
        {...baseRowProps}
        message={makeMessage({
          created_at: undefined as unknown as string,
        })}
      />,
    );
    expect(
      missingRender.container.querySelector("time.message-row-sent-at"),
    ).toBeNull();
  });
});
