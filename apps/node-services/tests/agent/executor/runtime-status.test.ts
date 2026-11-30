import { describe, expect, it, vi } from "vitest";

import type {
  RuntimeStateSchemas,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { createRuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";

const contextKey = '["meta","agent_1","room","room-1"]';

describe("TeamHub Runtime status publisher", () => {
  it("opens the Run's status under its epoch and publishes the initial working event", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    await publisher.open({
      executionId: "run_1",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: ["room:room_1", "room:room_1"],
    });

    expect(fixture.openStatus).toHaveBeenCalledWith({
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_1",
      initial_source_ids: ["room:room_1"],
    });
    expect(fixture.offers).toEqual([
      {
        command_id: expect.any(String),
        local_run_id: "run_1",
        event: { type: "status.changed", status: "working" },
      },
    ]);
  });

  it("publishes an explicit queued loading_local_model initialStatus when opening early", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    await publisher.open({
      ...validOpenInput(),
      initialStatus: {
        type: "status.changed",
        status: "queued",
        stage: "loading_local_model",
      },
    });

    expect(fixture.offers).toEqual([
      {
        command_id: expect.any(String),
        local_run_id: "run_1",
        event: {
          type: "status.changed",
          status: "queued",
          stage: "loading_local_model",
        },
      },
    ]);
  });

  it("publishes each batch in one request", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      { type: "status.changed", status: "thinking" },
      { type: "plan.updated", steps: [] },
    ]);

    expect(fixture.batches.map((batch) => batch.events.length)).toEqual([1, 2]);
    expect(fixture.offers.map(({ event }) => event.type)).toEqual([
      "status.changed",
      "status.changed",
      "plan.updated",
    ]);
  });

  it("serializes every batch in publish order", async () => {
    let releaseThinking!: () => void;
    const thinkingGate = new Promise<void>((resolve) => {
      releaseThinking = resolve;
    });
    const fixture = createClientFixture(async (body) => {
      if (
        body.event.type === "status.changed" &&
        body.event.status === "thinking"
      ) {
        await thinkingGate;
      }
    });
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    const thinking = session.publish([
      {
        type: "status.changed",
        status: "thinking",
        title: "Inspecting runtime status",
      },
    ]);
    const plan = session.publish([
      {
        type: "plan.updated",
        explanation: "Next",
        steps: [{ content: "Inspect", status: "in_progress" }],
      },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.offers.map(({ event }) => event.type)).toEqual([
      "status.changed",
      "status.changed",
    ]);
    releaseThinking();
    await Promise.all([thinking, plan]);
    expect(fixture.offers.map(({ event }) => event.type)).toEqual([
      "status.changed",
      "status.changed",
      "plan.updated",
    ]);
    expect(fixture.offers[1]?.event).toEqual({
      type: "status.changed",
      status: "thinking",
      title: "Inspecting runtime status",
    });
  });

  it("maps the complete public activity lifecycle", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      {
        type: "activity.started",
        activityId: "activity-7",
        content: [
          { content: "runtime status", format: "text", label: "Query" },
        ],
        kind: "search",
        title: "Searching the web",
      },
    ]);
    await session.publish([
      {
        type: "activity.updated",
        activityId: "activity-7",
        detail: "Reading source pages",
      },
    ]);
    await session.publish([
      {
        type: "activity.finished",
        activityId: "activity-7",
        content: [{ content: "3 results", format: "text", label: "Results" }],
        outcome: "succeeded",
      },
    ]);

    expect(fixture.offers.slice(-3).map(({ event }) => event)).toEqual([
      {
        type: "activity.started",
        activity_id: "activity-7",
        content: [
          { content: "runtime status", format: "text", label: "Query" },
        ],
        kind: "search",
        title: "Searching the web",
      },
      {
        type: "activity.updated",
        activity_id: "activity-7",
        detail: "Reading source pages",
      },
      {
        type: "activity.finished",
        activity_id: "activity-7",
        content: [{ content: "3 results", format: "text", label: "Results" }],
        outcome: "succeeded",
      },
    ]);
  });

  it("drops public activity content outside its bounded contract", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await expect(
      session.publish([
        {
          type: "activity.started",
          activityId: "activity-7",
          content: [{ content: "x".repeat(4001), format: "code" }],
          kind: "command",
          title: "Running a command",
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers).toHaveLength(1);
  });

  it("keeps later batches live after one callback failure", async () => {
    let failures = 0;
    const fixture = createClientFixture((body) => {
      if (body.event.type === "plan.updated" && failures++ === 0) {
        throw new Error("temporary callback failure");
      }
    });
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await expect(
      session.publish([{ type: "plan.updated", steps: [] }]),
    ).rejects.toThrow("temporary callback failure");
    await expect(
      session.publish([{ type: "status.changed", status: "thinking" }]),
    ).resolves.toBeUndefined();
    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "status.changed",
      status: "thinking",
    });
  });

  it("drops titles outside the public thinking-title boundary", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await expect(
      session.publish([
        {
          type: "status.changed",
          status: "working",
          title: "Not allowed",
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers).toHaveLength(1);
    await expect(
      session.publish([
        {
          type: "status.changed",
          status: "thinking",
          title: "x".repeat(201),
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "status.changed",
      status: "thinking",
      title: "x".repeat(201),
    });
  });

  it("opens runtime status for empty-source background checks with visibility kind and queued transitions", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const session = await publisher.open({
      executionId: "run_bg",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      visibilityKind: "background_check",
      initialStatus: { type: "status.changed", status: "queued" },
      queueAhead: 2,
    });
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 1 },
    ]);
    await session.markReady?.();

    expect(fixture.openStatus).toHaveBeenCalledWith({
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_bg",
      initial_source_ids: [],
      visibility_kind: "background_check",
      queue_ahead: 2,
    });
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "queued", queue_ahead: 1 },
      { type: "status.changed", status: "working" },
    ]);
  });

  it("returns a no-op session for invalid or closed publishers", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const invalid = await publisher.open({
      ...validOpenInput(),
      executionId: "   ",
    });
    await invalid.publish([{ type: "status.changed", status: "thinking" }]);
    await publisher.close();
    const closed = await publisher.open(validOpenInput());
    await closed.publish([{ type: "status.changed", status: "thinking" }]);

    expect(fixture.openStatus).not.toHaveBeenCalled();
    expect(fixture.offers).toEqual([]);
  });

  it("falls back to legacy openStatus payloads on HTTP 400 and skips empty-source 400s cleanly", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const rejectLegacyEmpty = true;
    fixture.openStatus.mockImplementation(async (body) => {
      if ("visibility_kind" in body || "queue_ahead" in body) {
        throw new TeamHubRuntimeStateError(
          400,
          "unknown field visibility_kind",
        );
      }
      if (rejectLegacyEmpty && body.initial_source_ids.length === 0) {
        throw new TeamHubRuntimeStateError(400, "initial_source_ids required");
      }
      return { opened: true, room_id: "room_1" };
    });
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });

    const session = await publisher.open({
      ...validOpenInput(),
      visibilityKind: "starting",
      initialStatus: { type: "status.changed", status: "queued" },
      queueAhead: 2,
    });
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 1 },
      {
        type: "status.changed",
        status: "queued",
        stage: "loading_local_model",
        queueAhead: 1,
      },
      { type: "status.changed", status: "working" },
    ]);

    const emptyRetrySession = await publisher.open({
      executionId: "run_bg",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      visibilityKind: "background_check",
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await emptyRetrySession.publish([
      { type: "status.changed", status: "working" },
    ]);

    const secondPublisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });
    const immediateEmptyNoop = await secondPublisher.open({
      executionId: "run_bg_2",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      visibilityKind: "background_check",
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await immediateEmptyNoop.publish([
      { type: "status.changed", status: "working" },
    ]);

    expect(fixture.openStatus).toHaveBeenNthCalledWith(1, {
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_1",
      initial_source_ids: ["room:room_1"],
      visibility_kind: "starting",
      queue_ahead: 2,
    });
    expect(fixture.openStatus).toHaveBeenNthCalledWith(2, {
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_1",
      initial_source_ids: ["room:room_1"],
    });
    expect(fixture.openStatus).toHaveBeenNthCalledWith(3, {
      context_key: contextKey,
      epoch: "agent-epoch-test",
      local_run_id: "run_bg",
      initial_source_ids: [],
    });
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      {
        type: "status.changed",
        status: "queued",
        stage: "loading_local_model",
      },
      { type: "status.changed", status: "working" },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "openStatus" },
    );
  });

  it("falls back cleanly when offerPresentationEvents rejects queue_ahead with HTTP 400", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (
        body.events.some(
          (entry) =>
            entry.event.type === "status.changed" &&
            "queue_ahead" in entry.event &&
            entry.event.queue_ahead !== undefined,
        )
      ) {
        throw new TeamHubRuntimeStateError(400, "unknown field queue_ahead");
      }
      return defaultOffer(body);
    });
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });

    const session = await publisher.open({
      ...validOpenInput(),
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 3 },
    ]);
    await session.publish([
      {
        type: "status.changed",
        status: "queued",
        title: "Waiting for model",
        queueAhead: 2,
      },
      { type: "status.changed", status: "working" },
    ]);
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 1 },
    ]);

    expect(fixture.offerPresentationEvents).toHaveBeenCalledTimes(2);
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "queued", title: "Waiting for model" },
      { type: "status.changed", status: "working" },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });

  it("does not swallow non-400 errors during openStatus or offerPresentationEvents", async () => {
    const fixture = createClientFixture();
    fixture.openStatus.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(500, "internal server error"),
    );
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    await expect(
      publisher.open({
        ...validOpenInput(),
        visibilityKind: "starting",
      }),
    ).rejects.toThrow("internal server error");

    const session = await publisher.open(validOpenInput());
    fixture.offerPresentationEvents.mockRejectedValueOnce(
      new TeamHubRuntimeStateError(500, "temporary failure"),
    );
    await expect(
      session.publish([
        { type: "status.changed", status: "queued", queueAhead: 1 },
      ]),
    ).rejects.toThrow("temporary failure");
  });
});

type OpenStatusRequest = RuntimeStateSchemas["OpenAgentRuntimeStatusRequest"];
type OfferedBatch =
  RuntimeStateSchemas["OfferAgentRuntimePresentationEventsRequest"];
type OfferedEvent = OfferedBatch["events"][number] & { local_run_id: string };

const createTestLogger = () => {
  const log = vi.fn();
  const logger: AgentLogger = {
    log,
    child: () => logger,
  };
  return { log, logger };
};

const createClientFixture = (
  beforeOffer: (body: OfferedEvent) => void | Promise<void> = () => undefined,
) => {
  const offers: OfferedEvent[] = [];
  const batches: OfferedBatch[] = [];
  const openStatus = vi.fn(async (_body: OpenStatusRequest) => ({
    opened: true,
    room_id: "room_1",
  }));
  const offerPresentationEvents = vi.fn(async (body: OfferedBatch) => {
    batches.push(body);
    for (const event of body.events) {
      const offered = { ...event, local_run_id: body.local_run_id };
      offers.push(offered);
      await beforeOffer(offered);
    }
    return { accepted: true, event_ordinal: String(offers.length) };
  });
  const client = {
    openStatus,
    offerPresentationEvents,
  } as unknown as TeamHubRuntimeStateClient;
  return { client, offers, batches, openStatus, offerPresentationEvents };
};

const validOpenInput = () => ({
  executionId: "run_1",
  ref: { kind: "meta" as const, agentId: "agent_1", roomId: "room-1" },
  epoch: "agent-epoch-test",
  replyToMessageId: "message_1",
  sourceInboxIds: ["room:room_1"],
});
