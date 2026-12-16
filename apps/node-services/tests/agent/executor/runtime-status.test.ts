import { describe, expect, it, vi } from "vitest";

import type {
  RuntimeStateSchemas,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { createRuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import { projectRunEventToRuntimeStatus } from "../../../src/agent/agent-features/run-status/runtime-status-projection.js";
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

  it.each([
    { details: undefined },
    { details: [{ code: "presentation_activity_lifecycle" }] },
  ])(
    "isolates a conflicting singleton in order with its original command ID ($details)",
    async ({ details }) => {
      const fixture = createClientFixture();
      const { logger, log } = createTestLogger();
      const session = await createRuntimeStatusPublisher({
        client: fixture.client,
        logger,
      }).open({
        ...validOpenInput(),
        initialStatus: { type: "status.changed", status: "queued" },
      });
      const accept = fixture.offerPresentationEvents.getMockImplementation()!;
      fixture.offerPresentationEvents.mockImplementation(async (batch) => {
        if (
          batch.events.some(({ event }) => event.type === "activity.updated")
        ) {
          throw new TeamHubRuntimeStateError(
            409,
            "Conflict",
            "AGENT_RUNTIME_CONFLICT",
            false,
            false,
            details,
          );
        }
        return accept(batch);
      });
      const reconcile = vi.fn(async () => false);
      await session.publish(
        [
          {
            type: "activity.started",
            activityId: "tool",
            kind: "tool",
            title: "Read",
          },
          { type: "activity.updated", activityId: "other", detail: "Progress" },
          {
            type: "activity.finished",
            activityId: "tool",
            outcome: "succeeded",
          },
          { type: "status.changed", status: "working" },
        ],
        reconcile,
      );
      expect(reconcile).toHaveBeenCalledTimes(details === undefined ? 3 : 0);
      const calls = fixture.offerPresentationEvents.mock.calls.map(
        ([batch]) => batch.events,
      );
      const original = calls[0]!;
      expect(new Set(original.map((item) => item.command_id)).size).toBe(4);
      expect(calls).toEqual([
        original,
        original.slice(0, 2),
        [original[0]],
        [original[1]],
        original.slice(2),
      ]);
      expect(fixture.batches.flatMap((batch) => batch.events)).toEqual([
        original[0],
        ...original.slice(2),
      ]);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "warn",
        "runtime_status.conflicting_event_dropped",
        {
          run_id: "run_1",
          command_id: original[1]!.command_id,
          event_type: "activity.updated",
          activity_id: "other",
        },
      );
    },
  );

  it("rechecks revocation when a bisected offer receives a legacy conflict", async () => {
    const fixture = createClientFixture();
    const session = await createRuntimeStatusPublisher({
      client: fixture.client,
    }).open({
      ...validOpenInput(),
      initialStatus: { type: "status.changed", status: "queued" },
    });
    const legacyConflict = () =>
      new TeamHubRuntimeStateError(409, "Conflict", "AGENT_RUNTIME_CONFLICT");
    const batchConflict = legacyConflict();
    const sliceConflict = legacyConflict();
    fixture.offerPresentationEvents
      .mockRejectedValueOnce(batchConflict)
      .mockRejectedValueOnce(sliceConflict);
    const reconcile = vi
      .fn<(_error: unknown) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    await expect(
      session.publish(
        [
          { type: "plan.updated", steps: [] },
          { type: "status.changed", status: "working" },
        ],
        reconcile,
      ),
    ).rejects.toBe(sliceConflict);
    expect(reconcile.mock.calls).toEqual([[batchConflict], [sliceConflict]]);
    expect(
      fixture.offerPresentationEvents.mock.calls.map(
        ([batch]) => batch.events.length,
      ),
    ).toEqual([2, 1]);
  });

  it.each(["revoked", "no reconciliation"] as const)(
    "rethrows a legacy conflict before bisection (%s)",
    async (mode) => {
      const fixture = createClientFixture();
      const session = await createRuntimeStatusPublisher({
        client: fixture.client,
      }).open({
        ...validOpenInput(),
        initialStatus: { type: "status.changed", status: "queued" },
      });
      const error = new TeamHubRuntimeStateError(
        409,
        "Conflict",
        "AGENT_RUNTIME_CONFLICT",
      );
      fixture.offerPresentationEvents.mockRejectedValue(error);
      const reconcile = vi.fn(async () => true);
      await expect(
        session.publish(
          [
            { type: "plan.updated", steps: [] },
            { type: "status.changed", status: "working" },
          ],
          mode === "revoked" ? reconcile : undefined,
        ),
      ).rejects.toBe(error);
      expect(fixture.offerPresentationEvents).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledTimes(mode === "revoked" ? 1 : 0);
    },
  );

  it.each([
    [409, "AGENT_RUNTIME_CONFLICT", [{ code: "presentation_log_stopped" }]],
    [409, "AGENT_RUNTIME_CONFLICT", []],
    [
      409,
      "AGENT_RUNTIME_CONFLICT",
      [
        { code: "presentation_activity_lifecycle" },
        { code: "presentation_log_stopped" },
      ],
    ],
    [409, "AGENT_RUNTIME_CONFLICT", [{ code: "unknown_conflict" }]],
    [409, "CONTEXT_FENCED", undefined],
    [409, "IDEMPOTENCY_KEY_REUSED", undefined],
    [403, "INBOX_NOT_AUTHORIZED", undefined],
    [404, "NOT_FOUND", undefined],
    [400, "INVALID_REQUEST", undefined],
    [503, "AGENT_RUNTIME_DEPENDENCY_FAILED", undefined],
  ] as const)(
    "propagates %i %s during isolation without offering later events",
    async (status, code, details) => {
      const fixture = createClientFixture();
      const session = await createRuntimeStatusPublisher({
        client: fixture.client,
      }).open({
        ...validOpenInput(),
        initialStatus: { type: "status.changed", status: "queued" },
      });
      const failure = new TeamHubRuntimeStateError(
        status,
        "Offer failed",
        code,
        false,
        false,
        details,
      );
      fixture.offerPresentationEvents
        .mockRejectedValueOnce(
          new TeamHubRuntimeStateError(
            409,
            "Conflict",
            "AGENT_RUNTIME_CONFLICT",
            false,
            false,
            [{ code: "presentation_activity_lifecycle" }],
          ),
        )
        .mockRejectedValueOnce(failure);
      await expect(
        session.publish([
          { type: "plan.updated", steps: [] },
          { type: "status.changed", status: "working" },
          { type: "status.changed", status: "thinking" },
          { type: "status.changed", status: "working" },
        ]),
      ).rejects.toBe(failure);
      expect(
        fixture.offerPresentationEvents.mock.calls.map(
          ([batch]) => batch.events.length,
        ),
      ).toEqual([4, 2]);
    },
  );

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

  it("serializes and validates bounded activity progress payloads", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      {
        type: "activity.started",
        activityId: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
        progress: { done: 450, total: 1000, cached: 100, percent: 45 },
      },
      {
        type: "activity.updated",
        activityId: "phase-prefill",
        detail: "prefilling_context",
        progress: { done: 820, total: 1000, cached: 100, percent: 82 },
      },
    ]);

    expect(fixture.offers.slice(-2).map(({ event }) => event)).toEqual([
      {
        type: "activity.started",
        activity_id: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
        progress: { done: 450, total: 1000, cached: 100, percent: 45 },
      },
      {
        type: "activity.updated",
        activity_id: "phase-prefill",
        detail: "prefilling_context",
        progress: { done: 820, total: 1000, cached: 100, percent: 82 },
      },
    ]);

    const beforeInvalid = fixture.offers.length;
    await expect(
      session.publish([
        {
          type: "activity.updated",
          activityId: "phase-prefill",
          detail: "prefilling_context",
          progress: { done: 100, total: 1000, percent: 105 },
        },
      ]),
    ).resolves.toBeUndefined();
    expect(fixture.offers).toHaveLength(beforeInvalid);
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

  it("opens runtime status for empty-source background checks with queued transitions", async () => {
    const fixture = createClientFixture();
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const session = await publisher.open({
      executionId: "run_bg",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      initialStatus: { type: "status.changed", status: "queued" },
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

  it("skips empty-source openStatus HTTP 400 cleanly while propagating non-empty 400 errors", async () => {
    const fixture = createClientFixture();
    fixture.openStatus.mockImplementation(async (body) => {
      if (body.initial_source_ids.length === 0) {
        throw new TeamHubRuntimeStateError(400, "initial_source_ids required");
      }
      throw new TeamHubRuntimeStateError(400, "invalid inbox");
    });
    const publisher = createRuntimeStatusPublisher({ client: fixture.client });

    const emptySession = await publisher.open({
      executionId: "run_bg",
      ref: { kind: "meta", agentId: "agent_1", roomId: "room-1" },
      epoch: "agent-epoch-test",
      sourceInboxIds: [],
      initialStatus: { type: "status.changed", status: "queued" },
    });
    await emptySession.publish([{ type: "status.changed", status: "working" }]);

    await expect(publisher.open(validOpenInput())).rejects.toThrow(
      "invalid inbox",
    );
    expect(fixture.offers).toEqual([]);
  });

  it("falls back per request when offerPresentationEvents rejects queue_ahead with HTTP 400 without disabling later requests", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    let rejectQueueAhead = true;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (
        rejectQueueAhead &&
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
    rejectQueueAhead = false;
    await session.publish([
      { type: "status.changed", status: "queued", queueAhead: 1 },
    ]);

    expect(fixture.offerPresentationEvents).toHaveBeenCalledTimes(4);
    const requests = fixture.offerPresentationEvents.mock.calls.map(
      ([batch]) => batch.events,
    );
    expect(requests[2]!.map((item) => item.command_id)).toEqual(
      requests[1]!.map((item) => item.command_id),
    );
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "queued", title: "Waiting for model" },
      { type: "status.changed", status: "working" },
      { type: "status.changed", status: "queued", queue_ahead: 1 },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });

  it("retries mixed batches with activity progress stripped when an older TeamHub rejects progress with HTTP 400", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (body.events.some((entry) => "progress" in entry.event)) {
        throw new TeamHubRuntimeStateError(400, "unknown field progress");
      }
      return defaultOffer(body);
    });
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });

    const session = await publisher.open(validOpenInput());
    await session.publish([
      {
        type: "activity.started",
        activityId: "phase-wait",
        kind: "response",
        title: "awaiting_model",
      },
    ]);
    await session.publish([
      {
        type: "activity.finished",
        activityId: "phase-wait",
        outcome: "succeeded",
      },
      {
        type: "activity.started",
        activityId: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
        progress: { done: 450, total: 1000, cached: 100, percent: 45 },
      },
      {
        type: "activity.updated",
        activityId: "phase-prefill",
        detail: "Working",
        progress: { done: 820, total: 1000, cached: 100, percent: 82 },
      },
      {
        type: "activity.finished",
        activityId: "phase-prefill",
        outcome: "succeeded",
      },
      {
        type: "status.changed",
        status: "thinking",
      },
    ]);

    const calls = fixture.offerPresentationEvents.mock.calls.map(
      ([batch]) => batch.events,
    );
    // Call 0: initial working; Call 1: awaiting_model start; Call 2: mixed batch rejected (400); Call 3: retried without progress
    expect(calls).toHaveLength(4);
    expect(calls[3]!.map((item) => item.command_id)).toEqual(
      calls[2]!.map((item) => item.command_id),
    );
    expect(fixture.offers.map(({ event }) => event)).toEqual([
      {
        type: "status.changed",
        status: "working",
      },
      {
        type: "activity.started",
        activity_id: "phase-wait",
        kind: "response",
        title: "awaiting_model",
      },
      {
        type: "activity.finished",
        activity_id: "phase-wait",
        outcome: "succeeded",
      },
      {
        type: "activity.started",
        activity_id: "phase-prefill",
        kind: "response",
        title: "prefilling_context",
      },
      {
        type: "activity.updated",
        activity_id: "phase-prefill",
        detail: "Working",
      },
      {
        type: "activity.finished",
        activity_id: "phase-prefill",
        outcome: "succeeded",
      },
      {
        type: "status.changed",
        status: "thinking",
      },
    ]);
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.legacy_teamhub_fallback",
      { executionId: "run_1", operation: "offerPresentationEvents" },
    );
  });

  it("publishes queued yielded status with optional queue_ahead and rejects yielded on non-queued status", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const publisher = createRuntimeStatusPublisher({
      client: fixture.client,
      logger,
    });
    const session = await publisher.open(validOpenInput());

    await session.publish([
      { type: "status.changed", status: "queued", stage: "yielded" },
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queueAhead: 2,
      },
      {
        type: "status.changed",
        status: "working",
        stage: "yielded",
      } as unknown as Parameters<typeof session.publish>[0][number],
    ]);

    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "working" },
      { type: "status.changed", status: "queued", stage: "yielded" },
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queue_ahead: 2,
      },
    ]);

    const projected = projectRunEventToRuntimeStatus({
      type: "status.changed",
      status: "queued",
      queueAhead: 3,
    });
    expect(projected).toEqual({
      type: "status.changed",
      status: "queued",
      queueAhead: 3,
    });
    await session.publish([projected!]);
    expect(fixture.offers.at(-1)?.event).toEqual({
      type: "status.changed",
      status: "queued",
      queue_ahead: 3,
    });
    expect(log).toHaveBeenCalledWith(
      "warn",
      "runtime_status.update_invalid",
      expect.objectContaining({
        executionId: "run_1",
        eventType: "status.changed",
      }),
    );
  });

  it("strips stage=yielded before stripping queue_ahead on HTTP 400 legacy TeamHub fallback", async () => {
    const fixture = createClientFixture();
    const { log, logger } = createTestLogger();
    const defaultOffer =
      fixture.offerPresentationEvents.getMockImplementation()!;
    let rejectQueueAhead = false;
    fixture.offerPresentationEvents.mockImplementation(async (body) => {
      if (
        body.events.some(
          (entry) =>
            entry.event.type === "status.changed" &&
            "stage" in entry.event &&
            entry.event.stage === "yielded",
        )
      ) {
        throw new TeamHubRuntimeStateError(400, "invalid stage yielded");
      }
      if (
        rejectQueueAhead &&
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

    const session = await publisher.open(validOpenInput());
    // Older TeamHub that knows queue_ahead keeps queue_ahead after stripping stage=yielded.
    await session.publish([
      { type: "status.changed", status: "queued", stage: "yielded" },
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queueAhead: 2,
      },
    ]);
    // Even older TeamHub that rejects both stage=yielded and queue_ahead falls back twice.
    rejectQueueAhead = true;
    await session.publish([
      {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queueAhead: 3,
      },
      { type: "status.changed", status: "working" },
    ]);

    expect(fixture.offers.map(({ event }) => event)).toEqual([
      { type: "status.changed", status: "working" },
      { type: "status.changed", status: "queued" },
      { type: "status.changed", status: "queued", queue_ahead: 2 },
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

    await expect(publisher.open(validOpenInput())).rejects.toThrow(
      "internal server error",
    );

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
