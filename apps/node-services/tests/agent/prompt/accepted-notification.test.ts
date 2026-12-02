import { describe, expect, it } from "vitest";
import { renderAcceptedNotification } from "../../../src/agent/prompt/accepted-notification.js";
import {
  contributeInboxNotificationContext,
  createNotificationContextFeature,
} from "../../../src/agent/agent-features/notification-context/index.js";
import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import { makeTestFeatureContext } from "../agent-features/fixtures.js";

describe("accepted Room notification", () => {
  it("restores body, context IDs and exact resource identities without message files", () => {
    const rendered = renderAcceptedNotification({
      notificationRender: {
        template: "{{message_previews}}",
        agentName: "A",
        triggeredAt: "now",
      },
      acceptedNotification: {
        inboxId: "thread:thread-a",
        cursorEncoding: "room_event_v1",
        after: "7",
        through: "19",
        messages: [
          {
            id: "request-a",
            body: "Compare the reports",
            author: "Human",
            mentioned: true,
            contextMessageIds: ["previous-request"],
            resourceReferences: [
              { type: "document", content: "report", document_id: "doc-a" },
              {
                type: "file",
                content: "report",
                document_id: "doc-b",
                document_version_id: "version-b",
              },
            ],
          },
        ],
      },
    });
    expect(rendered.rawMessage).toContain("request-a");
    expect(rendered.rawMessage).toContain("Compare the reports");
    expect(rendered.rawMessage).toContain("previous-request");
    expect(rendered.rawMessage).toContain("teamhub message read --message-ids");
    expect(rendered.rawMessage).toContain("doc-a");
    expect(rendered.rawMessage).toContain("version-b");
    expect(rendered.rawMessage).not.toMatch(
      /messages\.(md|json)|meta\.(md|json)|#12|Last handled/,
    );
    expect(rendered.documentReferences).toEqual([
      { documentId: "doc-a" },
      { documentId: "doc-b", documentVersionId: "version-b" },
    ]);
  });

  it("rebuilds the trusted team.md reminder after a queued Run resumes", () => {
    const published = renderAcceptedNotification(
      {
        acceptedNotification: {
          inboxId: "room:r",
          after: "1",
          through: "2",
          messages: [
            {
              id: "announcement-1",
              body: "Protocol published",
              author: "Agent",
              mentioned: true,
              teamProtocol: "fan-out-and-synthesize",
            },
          ],
        },
      },
      contributeInboxNotificationContext,
    );
    expect(published.rawMessage).toContain(
      "Collaboration protocol published (fan-out-and-synthesize). Read the current protocol with teamhub room protocol before you act.",
    );
  });

  it("renders identical role-specific team.md reminders on first render and canonical replay", () => {
    const payload = {
      acceptedNotification: {
        inboxId: "room:r",
        after: "1",
        through: "2",
        messages: [
          {
            id: "announcement-2",
            body: "Collaboration protocol published (classify-and-act).",
            author: "Lead",
            mentioned: true,
            teamProtocol: "classify-and-act",
            teamProtocolSnapshot: {
              pattern: "classify-and-act",
              publisherActorId: "actor_coord",
              orchestrator: {
                name: "Coordinator",
                displayName: "Lead Coord",
                actorId: "actor_coord",
                handoffTargets: [
                  {
                    name: "Router",
                    displayName: "Triage Router",
                    actorId: "actor_router",
                  },
                ],
              },
              entries: [
                {
                  name: "Router",
                  displayName: "Triage Router",
                  actorId: "actor_router",
                },
              ],
              members: [
                {
                  name: "Router",
                  displayName: "Triage Router",
                  actorId: "actor_router",
                  role: "entry",
                  handoffTargets: [
                    {
                      name: "Billing",
                      displayName: "Billing Agent",
                      actorId: "actor_billing",
                    },
                    {
                      name: "Tech",
                      displayName: "Tech Agent",
                      actorId: "actor_tech",
                    },
                  ],
                },
                {
                  name: "Billing",
                  displayName: "Billing Agent",
                  actorId: "actor_billing",
                  role: "intermediate",
                  waitingOn: [
                    {
                      name: "Router",
                      displayName: "Triage Router",
                      actorId: "actor_router",
                    },
                  ],
                  handoffTargets: [
                    {
                      name: "Coordinator",
                      displayName: "Lead Coord",
                      actorId: "actor_coord",
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    };

    const routerFirst = renderAcceptedNotification(
      payload,
      contributeInboxNotificationContext,
      "actor_router",
    );
    const routerReplay = renderAcceptedNotification(
      structuredClone(payload),
      contributeInboxNotificationContext,
      "actor_router",
    );
    expect(routerFirst.rawMessage).toBe(routerReplay.rawMessage);
    expect(routerFirst.rawMessage).toContain(
      "You are an entry point of this collaboration.",
    );
    expect(routerFirst.rawMessage).toContain(
      'Handoff example: teamhub message send --content "[@Billing Agent](agent:actor_billing) <summary of result and next step>"\nOther targets: [@Tech Agent](agent:actor_tech)',
    );

    const billingFeature = composeContextFeatures({
      context: makeTestFeatureContext({
        actorId: "actor_billing",
        identity: {
          actorId: "actor_billing",
          agentType: "general",
          sponsor: { actorId: "sponsor-1", displayName: "Sponsor" },
        },
      }).context,
      features: [createNotificationContextFeature()],
    });
    const billingRendered = renderAcceptedNotification(payload, (input) =>
      billingFeature.notificationContext(input),
    );
    expect(billingRendered.rawMessage).toContain(
      "You are an intermediate node waiting on Triage Router (Router).",
    );
    expect(billingRendered.rawMessage).toContain(
      'When your part is done, hand off with: teamhub message send --content "[@Lead Coord](agent:actor_coord) <summary of result and next step>"',
    );
  });
});
