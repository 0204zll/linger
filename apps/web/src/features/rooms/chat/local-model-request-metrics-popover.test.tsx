import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  resolveLocalModelMetricsTarget,
  type LocalModelMetricsMessageContext,
} from "./local-model-message-metrics";
import { computePopoverPosition } from "./local-model-request-metrics-popover";
import { MessageRow } from "./message-row";
import { MessageTimeline } from "./message-timeline";

afterEach(() => {
  resetLanguageForTest();
  vi.restoreAllMocks();
});

const AGENT_MESSAGE: TeamHubMessage = {
  id: "msg_agent_1",
  tenant_id: "tenant_1",
  room_id: "room_1",
  created_at: "2026-12-22T09:00:10.000Z",
  author: {
    id: "actor_agent_local",
    tenant_id: "tenant_1",
    kind: "agent",
    display_name: "Linger",
  },
  message_kind: "conversation",
  raw_message: "Here is the summary.",
  segments: [{ type: "text", content: "Here is the summary." }],
  attachments: [],
};

const HUMAN_MESSAGE: TeamHubMessage = {
  ...AGENT_MESSAGE,
  id: "msg_human_1",
  author: {
    id: "actor_owner",
    tenant_id: "tenant_1",
    kind: "human",
    display_name: "Owner",
  },
};

function makeAgent(
  id: string,
  model: string,
  runtimeType: "pi" | "codex" = "pi",
  ownerId = "actor_owner",
): TeamHubTenantAgent {
  return {
    actor: { id, kind: "agent", display_name: "Linger" },
    agent_management_id: `mgmt_${id}`,
    created_by: { id: ownerId, kind: "human", display_name: "Owner" },
    runtime: {
      model,
      placement: {
        type: "local",
        computer_id: "computer_1",
        runtime_type: runtimeType,
      },
    },
  } as unknown as TeamHubTenantAgent;
}

function makeMockRuntime(responseData: unknown) {
  const getMock = vi.fn().mockResolvedValue({
    data: responseData,
    error: undefined,
    response: new Response(JSON.stringify(responseData), { status: 200 }),
  });
  const client = {
    api: {
      GET: getMock,
    },
  } as unknown as TeamHubClient;
  const runtime = {
    client,
    events: {} as TeamHubRuntime["events"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
  } satisfies TeamHubRuntime;
  return { runtime, getMock };
}

describe("resolveLocalModelMetricsTarget", () => {
  it("shows button strictly for owned local-library Pi Agent messages and excludes Cloud, BYOK, and Human messages", () => {
    const localAgent = makeAgent(
      "actor_agent_local",
      "localmodels-lib-qwen35-9b/qwen35-9b",
    );
    const byokAgent = makeAgent("actor_agent_byok", "localmodels-byok/gpt-4.1");
    const cloudAgent = makeAgent("actor_agent_cloud", "gpt-5", "codex");
    const otherOwnerAgent = makeAgent(
      "actor_agent_other",
      "localmodels-lib-qwen35-9b/qwen35-9b",
      "pi",
      "actor_someone_else",
    );
    const agents = [localAgent, byokAgent, cloudAgent, otherOwnerAgent];

    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: AGENT_MESSAGE,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
      agentActorId: "actor_agent_local",
    });

    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: HUMAN_MESSAGE,
      }),
    ).toBeUndefined();

    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          author: {
            id: "actor_agent_byok",
            tenant_id: "tenant_1",
            kind: "agent",
            display_name: "BYOK",
          },
        },
      }),
    ).toBeUndefined();

    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          author: {
            id: "actor_agent_cloud",
            tenant_id: "tenant_1",
            kind: "agent",
            display_name: "Cloud",
          },
        },
      }),
    ).toBeUndefined();

    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          author: {
            id: "actor_agent_other",
            tenant_id: "tenant_1",
            kind: "agent",
            display_name: "Other",
          },
        },
      }),
    ).toBeUndefined();
  });

  it("hides gauge button only for verified server-seeded opening greetings and non-conversation kinds, while preserving real replies reproducing the greeting text", () => {
    const localAgent = makeAgent(
      "actor_agent_local",
      "localmodels-lib-qwen35-9b/qwen35-9b",
    );
    const agents = [localAgent];

    const anotherMeOpeningCard: TeamHubMessage = {
      ...AGENT_MESSAGE,
      id: "msg_opening_card_another_me",
      raw_message: "Connect your apps",
      segments: [{ type: "text", content: "Connect your apps" }],
      card: {
        kind: "profile_setup_apps",
        intent: "decision_requested",
        requester: {
          id: "actor_agent_local",
          tenant_id: "tenant_1",
          kind: "agent",
          display_name: "Linger",
        },
      } as unknown as TeamHubMessage["card"],
    };

    const blankAgentOpeningCard: TeamHubMessage = {
      ...AGENT_MESSAGE,
      id: "msg_opening_card_blank",
      raw_message: "Getting started",
      segments: [{ type: "text", content: "Getting started" }],
      card: {
        kind: "question",
        intent: "decision_requested",
        title: "Getting started",
        requester: {
          id: "actor_agent_local",
          tenant_id: "tenant_1",
          kind: "agent",
          display_name: "Linger",
        },
        question: {
          questions: [
            {
              id: "q1",
              prompt: "What should I help you with?",
              input: "radio",
              options: [
                {
                  id: "opening_review_code",
                  label: "Review my code and pull requests",
                },
                {
                  id: "opening_research_topic",
                  label: "Research a topic and summarize it",
                },
                {
                  id: "opening_draft_writing",
                  label: "Draft emails and documents",
                },
              ],
            },
          ],
        },
      } as unknown as TeamHubMessage["card"],
    };

    const anotherMeGreetingBodies = [
      "Hi Weihao, I'm Linger — your personal AI.",
      "Hi there, I'm Linger — your personal AI.",
    ];
    const blankAgentGreetingBodies = [
      "Hi Weihao, I'm your new Agent. Tell me what you'd like me to take on, and I'll set myself up for it.",
      "Hi there, I'm your new Agent. Tell me what you'd like me to take on, and I'll set myself up for it.",
    ];

    // 1. Verified opening greeting paired with its matching adjacent opening card -> hidden.
    for (const body of anotherMeGreetingBodies) {
      const welcomeMessage: TeamHubMessage = {
        ...AGENT_MESSAGE,
        id: `msg_welcome_am_${body.length}`,
        raw_message: body,
        segments: [{ type: "text", content: body }],
      };
      expect(
        resolveLocalModelMetricsTarget({
          agents,
          currentActorId: "actor_owner",
          directPeerId: "actor_agent_local",
          isEarliestInRoom: false,
          message: welcomeMessage,
          nextMessage: anotherMeOpeningCard,
        }),
      ).toBeUndefined();
      // Pagination / room-start fallback (direct peer + confirmed earliest message, no next yet) -> hidden.
      expect(
        resolveLocalModelMetricsTarget({
          agents,
          currentActorId: "actor_owner",
          directPeerId: "actor_agent_local",
          isEarliestInRoom: true,
          message: welcomeMessage,
        }),
      ).toBeUndefined();
    }

    for (const body of blankAgentGreetingBodies) {
      const welcomeMessage: TeamHubMessage = {
        ...AGENT_MESSAGE,
        id: `msg_welcome_blank_${body.length}`,
        raw_message: body,
        segments: [{ type: "text", content: body }],
      };
      expect(
        resolveLocalModelMetricsTarget({
          agents,
          currentActorId: "actor_owner",
          directPeerId: "actor_agent_local",
          isEarliestInRoom: false,
          message: welcomeMessage,
          nextMessage: blankAgentOpeningCard,
        }),
      ).toBeUndefined();
      expect(
        resolveLocalModelMetricsTarget({
          agents,
          currentActorId: "actor_owner",
          directPeerId: "actor_agent_local",
          isEarliestInRoom: true,
          message: welcomeMessage,
        }),
      ).toBeUndefined();
    }

    // 2. Real local reply reproducing the exact canonical greeting text WITHOUT verified
    // opening context MUST retain its single-request metrics button:
    const echoedGreeting: TeamHubMessage = {
      ...AGENT_MESSAGE,
      id: "msg_echoed_greeting",
      raw_message: "Hi Weihao, I'm Linger — your personal AI.",
      segments: [
        { type: "text", content: "Hi Weihao, I'm Linger — your personal AI." },
      ],
    };

    // 2a. Later turn in the same direct chat (not earliest in room, no opening card).
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        directPeerId: "actor_agent_local",
        isEarliestInRoom: false,
        message: echoedGreeting,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    // 2b. Followed by a regular message rather than the matching opening card.
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        directPeerId: "actor_agent_local",
        isEarliestInRoom: true,
        message: echoedGreeting,
        nextMessage: HUMAN_MESSAGE,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    // 2c. Group room (no directPeerId) or thread reply (no opening context).
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        isEarliestInRoom: true,
        message: echoedGreeting,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    // 2d. Mismatched opening card (Another Me text paired with blank-agent card).
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        directPeerId: "actor_agent_local",
        isEarliestInRoom: true,
        message: echoedGreeting,
        nextMessage: blankAgentOpeningCard,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    // 2e. Routine-fired message reproducing the greeting text keeps its button.
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        directPeerId: "actor_agent_local",
        isEarliestInRoom: true,
        message: { ...echoedGreeting, routine_name: "Morning check-in" },
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    // 2f. `hasEarlierMessages: true` blocks the room-creation timestamp fallback
    // even when timestamps are close.
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        directPeerId: "actor_agent_local",
        hasEarlierMessages: true,
        isEarliestInRoom: false,
        message: echoedGreeting,
        roomCreatedAt: echoedGreeting.created_at,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    // Non-conversation message kinds must never expose the gauge icon.
    for (const kind of ["room_notice", "agent_runtime"] as const) {
      expect(
        resolveLocalModelMetricsTarget({
          agents,
          currentActorId: "actor_owner",
          message: {
            ...AGENT_MESSAGE,
            message_kind: kind,
          },
        }),
      ).toBeUndefined();
    }

    // Ordinary local model Agent replies (even starting with "Hi ...") remain enabled.
    const realReply: TeamHubMessage = {
      ...AGENT_MESSAGE,
      id: "msg_real_reply",
      raw_message: "Hi Weihao, here is the benchmark breakdown.",
      segments: [
        {
          type: "text",
          content: "Hi Weihao, here is the benchmark breakdown.",
        },
      ],
    };
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        directPeerId: "actor_agent_local",
        isEarliestInRoom: true,
        message: realReply,
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });
  });

  it("excludes interim continuing progress messages (continues: true) while keeping completed replies (continues: false or undefined)", () => {
    const localAgent = makeAgent(
      "actor_agent_local",
      "localmodels-lib-qwen35-9b/qwen35-9b",
    );
    const agents = [localAgent];

    // Interim Agent progress update (`continues: true`) must not expose the gauge icon.
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          id: "msg_progress_interim",
          continues: true,
        },
      }),
    ).toBeUndefined();

    // Card-context placeholder messages must not expose the gauge icon.
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          id: "msg_card_context",
          card_context_message_id: "msg_card_1",
        },
      }),
    ).toBeUndefined();

    // Completed replies with `continues: false` or omitted keep the gauge icon.
    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          id: "msg_completed_false",
          continues: false,
        },
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });

    expect(
      resolveLocalModelMetricsTarget({
        agents,
        currentActorId: "actor_owner",
        message: {
          ...AGENT_MESSAGE,
          id: "msg_completed_undefined",
        },
      }),
    ).toMatchObject({
      computerId: "computer_1",
      agentId: "mgmt_actor_agent_local",
    });
  });
});

describe("MessageRow single-request metrics action & popover", () => {
  const baseRowProps = {
    actorDisplayNames: { actor_agent_local: "Linger" },
    currentActorId: "actor_owner",
    documentMetadata: {},
    documentTitles: {},
    message: AGENT_MESSAGE,
    onCardDecision: () => undefined,
    onForwardMessage: () => undefined,
    onOpenArtifact: () => undefined,
    onOpenMessageFile: () => undefined,
    onOpenProfile: () => undefined,
    tenantId: "tenant_1",
    workspaceAgentIds: new Set<string>(),
  };

  it("places gauge button between Copy and More only for local model replies and fetches strictly 4 metrics on click", async () => {
    const { runtime, getMock } = makeMockRuntime({
      computer_id: "computer_1",
      viewer_is_owner: true,
      online: true,
      available: true,
      captured_at: "2026-12-22T09:00:11Z",
      matched: {
        model_id: "qwen35-9b",
        model_name: "Qwen3.5 9B",
        generation_speed: 27.4,
        ttft_seconds: 1.1,
        prefill_speed: 412.5,
        context_fill_pct: 18,
        context_used_tokens: 5900,
        prompt_tokens: 5700,
        read_tokens: 450,
        context_window: 32768,
      },
    });

    const { container, rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageRow {...baseRowProps} />
      </TeamHubRuntimeProvider>,
    );

    // Without localModelMetricsTarget (cloud / BYOK / human), button is absent.
    expect(screen.queryByLabelText("Request metrics")).toBeNull();

    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageRow
          {...baseRowProps}
          localModelMetricsTarget={{
            computerId: "computer_1",
            agentId: "mgmt_actor_agent_local",
            agentActorId: "actor_agent_local",
            agentName: "Linger",
            modelId: "localmodels-lib-qwen35-9b/qwen35-9b",
            modelLabel: "Qwen3.5 9B",
          }}
        />
      </TeamHubRuntimeProvider>,
    );

    const actions = container.querySelector(
      ".message-row-actions",
    ) as HTMLElement;
    const buttons = Array.from(actions.querySelectorAll("button")).map((btn) =>
      btn.getAttribute("aria-label"),
    );
    const copyIndex = buttons.indexOf("Copy message");
    const metricsIndex = buttons.indexOf("Request metrics");
    const moreIndex = buttons.indexOf("More message actions");
    expect(copyIndex).toBeGreaterThanOrEqual(0);
    expect(metricsIndex).toBe(copyIndex + 1);
    expect(moreIndex).toBe(metricsIndex + 1);

    // Zero network requests before click.
    expect(getMock).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByLabelText("Request metrics"));

    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Request metrics" }),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText("27.4 tok/s")).toBeInTheDocument();
    });

    expect(getMock).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("dialog", { name: "Request metrics" });
    expect(dialog.querySelector('[data-brand="qwen"]')).not.toBeNull();
    expect(dialog.textContent).toContain("Qwen3.5 9B");
    expect(dialog.textContent).not.toContain("This request");
    expect(dialog.textContent).toContain("1.1 s");
    expect(dialog.textContent).toContain("412.5 tok/s");
    expect(dialog.textContent).toContain("18%");
    expect(dialog.textContent).toContain("5.9K / 32K");
    expect(dialog.querySelectorAll("[data-request-metrics-cell]")).toHaveLength(
      4,
    );

    // Escape closes the popover cleanly.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Request metrics" }),
      ).toBeNull();
    });
  });

  it("shows Cached prefill on 0 read_tokens and clean zh-CN empty state when no request matches", async () => {
    await setLanguage("zh-CN");
    const { runtime } = makeMockRuntime({
      computer_id: "computer_1",
      viewer_is_owner: true,
      online: true,
      available: true,
      captured_at: "2026-12-22T09:00:11Z",
      matched: {
        model_id: "spark-1-9b",
        model_name: "Spark 9B",
        generation_speed: 31.2,
        ttft_seconds: 0.3,
        prefill_speed: null,
        context_fill_pct: 12,
        context_used_tokens: 3900,
        prompt_tokens: 3800,
        read_tokens: 0,
        context_window: 32768,
      },
    });

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageRow
          {...baseRowProps}
          localModelMetricsTarget={{
            computerId: "computer_1",
            agentId: "mgmt_actor_agent_local",
            agentActorId: "actor_agent_local",
            agentName: "Linger",
            modelId: "localmodels-lib-spark/spark",
            modelLabel: "Spark 9B",
          }}
        />
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(
      screen.getByLabelText("\u5355\u6b21\u8bf7\u6c42\u6570\u503c"),
    );
    await waitFor(() => {
      expect(screen.getByText("\u7f13\u5b58\u547d\u4e2d")).toBeInTheDocument();
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('[data-brand="xhtoken"]')).not.toBeNull();
    expect(dialog.textContent).toContain("Spark 9B");
    expect(dialog.textContent).toContain("12%");
    expect(dialog.textContent).toContain("3.9K / 32K");

    // Outside click dismisses popover.
    fireEvent.pointerDown(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("shows honest empty state when no matching local request exists", async () => {
    const { runtime } = makeMockRuntime({
      computer_id: "computer_1",
      viewer_is_owner: true,
      online: true,
      available: true,
      captured_at: "2026-12-22T09:00:11Z",
    });

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageRow
          {...baseRowProps}
          localModelMetricsTarget={{
            computerId: "computer_1",
            agentId: "mgmt_actor_agent_local",
            agentActorId: "actor_agent_local",
            agentName: "Linger",
          }}
        />
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByLabelText("Request metrics"));
    await waitFor(() => {
      expect(
        screen.getByText("No single-request log for this message"),
      ).toBeInTheDocument();
    });
  });

  it("hides the gauge action when MessageRow renders a server-seeded openingGreeting", () => {
    const { runtime } = makeMockRuntime({
      computer_id: "computer_1",
      viewer_is_owner: true,
      online: true,
      available: true,
      captured_at: "2026-12-22T09:00:11Z",
    });

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageRow
          {...baseRowProps}
          localModelMetricsTarget={{
            computerId: "computer_1",
            agentId: "mgmt_actor_agent_local",
            agentActorId: "actor_agent_local",
            agentName: "Linger",
          }}
          openingGreeting="Hi Weihao, I'm Linger — your personal AI."
        />
      </TeamHubRuntimeProvider>,
    );

    expect(screen.queryByLabelText("Request metrics")).toBeNull();
  });

  it("flips popover upward on bottom-most messages above the composer and exposes full model name title", async () => {
    const originalInnerHeight = window.innerHeight;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });

    try {
      // Timeline ends at y=650 (a 150px composer sits below it from 650..800).
      const timeline = document.createElement("div");
      timeline.className = "room-timeline";
      timeline.dataset.voiceScroll = "main";
      timeline.getBoundingClientRect = () => ({
        top: 56,
        bottom: 650,
        left: 0,
        right: 1024,
        width: 1024,
        height: 594,
        x: 0,
        y: 56,
        toJSON: () => ({}),
      });

      // Bottom-most message button at y=600..628: below fits in window (800)
      // but would collide with the composer below timeline bottom (650)!
      const bottomBtn = document.createElement("button");
      bottomBtn.getBoundingClientRect = () => ({
        top: 600,
        bottom: 628,
        left: 420,
        right: 448,
        width: 28,
        height: 28,
        x: 420,
        y: 600,
        toJSON: () => ({}),
      });
      timeline.appendChild(bottomBtn);
      document.body.appendChild(timeline);

      const flipped = computePopoverPosition(bottomBtn, 304, 184);
      expect(flipped.placement).toBe("top");
      expect(flipped.top).toBe(600 - 184 - 8);
      expect(flipped.top + 184).toBeLessThanOrEqual(600);

      // Upper/middle message button at y=220..248: opens downward normally.
      const middleBtn = document.createElement("button");
      middleBtn.getBoundingClientRect = () => ({
        top: 220,
        bottom: 248,
        left: 420,
        right: 448,
        width: 28,
        height: 28,
        x: 420,
        y: 220,
        toJSON: () => ({}),
      });
      timeline.appendChild(middleBtn);

      const downward = computePopoverPosition(middleBtn, 304, 184);
      expect(downward.placement).toBe("bottom");
      expect(downward.top).toBe(248 + 8);

      // Narrow viewport horizontal clamp keeps popover strictly inside margins.
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 340,
      });
      const clamped = computePopoverPosition(middleBtn, 304, 184);
      expect(clamped.left).toBeGreaterThanOrEqual(12);
      expect(clamped.left + 304).toBeLessThanOrEqual(340 - 12);

      document.body.removeChild(timeline);

      // Long model name renders with full title attribute inside wider popover.
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1024,
      });
      const longModelName = "Llama-3.3-70B-Instruct";
      const { runtime } = makeMockRuntime({
        computer_id: "computer_1",
        viewer_is_owner: true,
        online: true,
        available: true,
        captured_at: "2026-12-22T09:00:11Z",
        matched: {
          model_id: "llama-3.3-70b-instruct",
          model_name: longModelName,
          generation_speed: 22.8,
          ttft_seconds: 1.4,
          prefill_speed: 310.0,
          context_fill_pct: 24,
          context_used_tokens: 7800,
          prompt_tokens: 7600,
          read_tokens: 600,
          context_window: 32768,
        },
      });
      render(
        <TeamHubRuntimeProvider runtime={runtime}>
          <MessageRow
            {...baseRowProps}
            localModelMetricsTarget={{
              computerId: "computer_1",
              agentId: "mgmt_actor_agent_local",
              agentActorId: "actor_agent_local",
              agentName: "Linger",
              modelId: "localmodels-lib-llama/llama-3.3-70b-instruct",
              modelLabel: longModelName,
            }}
          />
        </TeamHubRuntimeProvider>,
      );

      fireEvent.click(screen.getByLabelText("Request metrics"));
      await waitFor(() => {
        expect(screen.getByText(longModelName)).toBeInTheDocument();
      });
      const nameNode = screen.getByText(longModelName);
      expect(nameNode).toHaveAttribute("title", longModelName);
      // Clamped node must keep `line-clamp-2` without a competing `block` utility.
      expect(nameNode.className).toContain("line-clamp-2");
      expect(nameNode.className.split(/\s+/)).not.toContain("block");
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveAttribute("data-placement");
      expect(dialog.className).toContain("rounded-[var(--chat-card-radius)]");
    } finally {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }
  });

  it("propagates verified direct-room opening context to LinkedSourceMessagePanel so seeded welcomes hide the gauge while echoed or normal replies keep it", () => {
    const localAgent = makeAgent(
      "actor_agent_local",
      "localmodels-lib-qwen35-9b/qwen35-9b",
    );
    const { runtime } = makeMockRuntime({
      computer_id: "computer_1",
      viewer_is_owner: true,
      online: true,
      available: true,
      captured_at: "2026-12-22T09:00:11Z",
    });
    const roomCreatedAt = "2026-12-22T09:00:00.000Z";
    const seededWelcome: TeamHubMessage = {
      ...AGENT_MESSAGE,
      id: "msg_linked_seeded_welcome",
      created_at: "2026-12-22T09:00:00.250Z",
      raw_message: "Hi Weihao, I'm Linger — your personal AI.",
      segments: [
        { type: "text", content: "Hi Weihao, I'm Linger — your personal AI." },
      ],
    };
    const echoedLaterReply: TeamHubMessage = {
      ...seededWelcome,
      id: "msg_linked_echoed_reply",
      created_at: "2026-12-22T09:15:00.000Z",
    };
    const ordinaryReply: TeamHubMessage = {
      ...AGENT_MESSAGE,
      id: "msg_linked_ordinary_reply",
      created_at: "2026-12-22T09:20:00.000Z",
    };

    const resolveTarget = (
      message: TeamHubMessage,
      context?: LocalModelMetricsMessageContext,
    ) =>
      resolveLocalModelMetricsTarget({
        agents: [localAgent],
        currentActorId: "actor_owner",
        directPeerId: context?.directPeerId,
        hasEarlierMessages: context?.hasEarlierMessages,
        isEarliestInRoom: context?.isEarliestInRoom,
        message,
        nextMessage: context?.nextMessage,
        roomCreatedAt: context?.roomCreatedAt,
      });

    const timelineProps = {
      actorDisplayNames: { actor_agent_local: "Linger" },
      canLoadOlder: true,
      currentActorId: "actor_owner",
      directPeerId: "actor_agent_local",
      loadingOlder: false,
      messages: [HUMAN_MESSAGE],
      onCancel: () => undefined,
      onCardDecision: () => undefined,
      onCloseLinkedSource: () => undefined,
      onOpenArtifact: () => undefined,
      onOpenMessageFile: async () => undefined,
      onOpenProfile: () => undefined,
      onRetry: () => undefined,
      pendingMessages: [],
      presentations: {},
      resolveLocalModelMetricsTarget: resolveTarget,
      roomCreatedAt,
      tenantId: "tenant_1",
    };

    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageTimeline
          {...timelineProps}
          linkedSource={{ kind: "ready", message: seededWelcome }}
        />
      </TeamHubRuntimeProvider>,
    );
    expect(screen.queryByLabelText("Request metrics")).toBeNull();

    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageTimeline
          {...timelineProps}
          linkedSource={{ kind: "ready", message: echoedLaterReply }}
        />
      </TeamHubRuntimeProvider>,
    );
    expect(screen.getByLabelText("Request metrics")).toBeInTheDocument();

    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageTimeline
          {...timelineProps}
          linkedSource={{ kind: "ready", message: ordinaryReply }}
        />
      </TeamHubRuntimeProvider>,
    );
    expect(screen.getByLabelText("Request metrics")).toBeInTheDocument();
  });
});
