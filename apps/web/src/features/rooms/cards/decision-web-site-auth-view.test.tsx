import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { WebSiteAuthDecision } from "./decision-web-site-auth-view";
import type { DecisionMessageCard } from "./decision-card";

const pendingCard: DecisionMessageCard = {
  card_type: "personal_notice",
  decision_id: "decision_site_1",
  decision_owner: {
    display_name: "Alice",
    id: "human_1",
    kind: "human",
  },
  expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  intent: "decision_requested",
  kind: "web_site_auth",
  requester: {
    display_name: "Helper",
    id: "agent_1",
    kind: "agent",
  },
  status: "pending",
  title: "Allow me to read github.com using your signed-in local browser?",
  version: 1,
  web_site_auth: {
    site_domain: "github.com",
    url: "https://github.com/org/private-repo",
  },
};

describe("WebSiteAuthDecision", () => {
  it("submits approval_scope once, always, or deny from its three buttons", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <WebSiteAuthDecision
        card={pendingCard}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={onDecision}
      />,
    );

    expect(screen.getByText("github.com")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow once (1h)" }));
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: "once",
        decision: "approve",
        expectedVersion: 1,
        messageId: "msg_1",
        requestId: "decision_site_1",
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Always for github.com" }),
    );
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: "always",
        decision: "approve",
        expectedVersion: 1,
        messageId: "msg_1",
        requestId: "decision_site_1",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: undefined,
        decision: "deny",
        expectedVersion: 1,
        messageId: "msg_1",
        requestId: "decision_site_1",
      }),
    );
  });

  it("renders settled always-allowed, denied, and expired states", () => {
    const { rerender } = render(
      <WebSiteAuthDecision
        card={{
          ...pendingCard,
          answer: { approval_scope: "always", decision: "approve" },
          status: "answered",
        }}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Always allowed for github.com")).toBeTruthy();

    rerender(
      <WebSiteAuthDecision
        card={{
          ...pendingCard,
          answer: { decision: "deny" },
          status: "denied",
        }}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Not allowed")).toBeTruthy();

    rerender(
      <WebSiteAuthDecision
        card={{
          ...pendingCard,
          status: "expired",
        }}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Expired")).toBeTruthy();
  });
});
