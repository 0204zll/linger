import { isRecord } from "@linger/service-kit";
import { encodeExecutionContextRef } from "./context-ref.js";
import type { ExecutionContextRef } from "./context-ref.js";
import type { AgentLogger } from "../observability/agent-log.js";
import { randomUUID } from "node:crypto";
import type { TeamHubRuntimeStateClient } from "./teamhub-runtime-state-client.js";
import type {
  RunActivityContentBlock,
  RunActivityProgress,
  RunActivityStage,
  RunEvent,
} from "./provider.js";
import type { RuntimeStateAwaitable } from "./context-runtime-state.js";

/** The Run events TeamHub persists as the status line and Activity log. */
export type RuntimeStatusUpdate = Readonly<
  | Extract<
      RunEvent,
      {
        readonly type:
          | "status.changed"
          | "plan.updated"
          | "activity.started"
          | "activity.updated"
          | "activity.finished";
      }
    >
  | {
      readonly type: "status.changed";
      readonly status: "queued";
      readonly stage?: RunActivityStage;
      readonly queueAhead?: number;
      readonly title?: string;
    }
>;

type ReconcileRevocation = (error: unknown) => Promise<boolean>;

/** Publishes a Run's status updates in ordered batches. */
export interface RuntimeStatusSession {
  publish(
    updates: readonly RuntimeStatusUpdate[],
    reconcileRevocation?: ReconcileRevocation,
  ): RuntimeStateAwaitable<void>;
  markReady?(): RuntimeStateAwaitable<void>;
}

export interface RuntimeStatusOpenInput {
  readonly executionId: string;
  readonly ref: ExecutionContextRef;
  /** The Agent Service epoch that claimed the Run. */
  readonly epoch: string;
  readonly sourceInboxIds: readonly string[];
  /** Optional first status event; defaults to working when omitted. */
  readonly initialStatus?: Extract<
    RuntimeStatusUpdate,
    { readonly type: "status.changed" }
  >;
}

export interface RuntimeStatusPublisher {
  open(input: RuntimeStatusOpenInput): Promise<RuntimeStatusSession>;
  close(): Promise<void>;
}

export interface RuntimeStatusPublisherOptions {
  readonly client: TeamHubRuntimeStateClient;
  readonly logger?: AgentLogger;
}

export const createRuntimeStatusPublisher = (
  options: RuntimeStatusPublisherOptions,
): RuntimeStatusPublisher => new TeamHubRuntimeStatusPublisher(options);

class TeamHubRuntimeStatusPublisher implements RuntimeStatusPublisher {
  readonly #options: RuntimeStatusPublisherOptions;
  #closed = false;

  constructor(options: RuntimeStatusPublisherOptions) {
    this.#options = options;
  }

  async open(input: RuntimeStatusOpenInput): Promise<RuntimeStatusSession> {
    if (this.#closed) return NOOP_SESSION;
    if (!input.executionId.trim()) {
      this.#log("warn", "runtime_status.invalid_open", {
        executionId: input.executionId,
      });
      return NOOP_SESSION;
    }

    // TeamHub checks the epoch against the current one and the Run's.
    const baseRequest: OpenStatusRequest = {
      context_key: encodeExecutionContextRef(input.ref),
      epoch: input.epoch,
      local_run_id: input.executionId,
      initial_source_ids: [...new Set(input.sourceInboxIds)],
    };
    let result: OpenStatusResult;
    try {
      result = await this.#options.client.openStatus(baseRequest);
    } catch (error) {
      if (
        baseRequest.initial_source_ids.length === 0 &&
        isHttpBadRequest(error)
      ) {
        return NOOP_SESSION;
      }
      throw error;
    }
    if (!result?.opened) return NOOP_SESSION;

    const session = new TeamHubRuntimeStatusSession((updates, reconcile) =>
      this.#publish(input.executionId, updates, reconcile),
    );
    const { initialStatus } = input;
    const isBareQueued =
      initialStatus?.status === "queued" &&
      initialStatus.stage === undefined &&
      initialStatus.title === undefined &&
      !(
        "queueAhead" in initialStatus && initialStatus.queueAhead !== undefined
      );
    if (!isBareQueued) {
      await session.publish([
        initialStatus ?? { type: "status.changed", status: "working" },
      ]);
    }
    return session;
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  async #publish(
    executionId: string,
    updates: readonly RuntimeStatusUpdate[],
    reconcileRevocation?: ReconcileRevocation,
  ): Promise<void> {
    if (this.#closed) return;
    const batchId = randomUUID().replaceAll("-", "");
    const events: OfferedEvent[] = [];
    for (const [index, update] of updates.entries()) {
      try {
        events.push({
          command_id: `offer-presentation-event-${batchId}-${index}`,
          event: toContractEvent(update),
        });
      } catch (error) {
        // One malformed update must not drop the rest of its batch.
        this.#log("warn", "runtime_status.update_invalid", {
          executionId,
          eventType: update.type,
          error,
        });
      }
    }
    await this.#offer(executionId, events, reconcileRevocation);
  }

  async #offer(
    executionId: string,
    events: OfferedEvent[],
    isRunRevoked?: ReconcileRevocation,
  ): Promise<void> {
    if (events.length === 0) return;
    try {
      await this.#options.client.offerPresentationEvents({
        local_run_id: executionId,
        events,
      });
    } catch (error) {
      const conflict = presentationConflict(error);
      if (
        conflict === "legacy" &&
        (!isRunRevoked || (await isRunRevoked(error)))
      )
        throw error;
      if (conflict) {
        if (events.length === 1) {
          const { command_id, event } = events[0]!;
          this.#log("warn", "runtime_status.conflicting_event_dropped", {
            run_id: executionId,
            command_id,
            event_type: event.type,
            ...("activity_id" in event
              ? { activity_id: event.activity_id }
              : {}),
          });
          return;
        }
        // Each offer commits atomically. Preserve command identities and order
        // so a successful start is visible when its update or finish is retried.
        const mid = Math.floor(events.length / 2);
        await this.#offer(executionId, events.slice(0, mid), isRunRevoked);
        await this.#offer(executionId, events.slice(mid), isRunRevoked);
        return;
      }
      if (
        !isHttpBadRequest(error) ||
        !events.some(
          ({ event }) =>
            "queue_ahead" in event ||
            "progress" in event ||
            ("stage" in event && event.stage === "yielded"),
        )
      ) {
        throw error;
      }
      this.#log("warn", "runtime_status.legacy_teamhub_fallback", {
        executionId,
        operation: "offerPresentationEvents",
      });
      // Strip only the newest stage value first so older TeamHub releases that
      // already accept queue_ahead still keep queue depth after a yield.
      const hasYieldedStage = events.some(
        ({ event }) => "stage" in event && event.stage === "yielded",
      );
      const legacy = events.flatMap((offered) => {
        const { event } = offered;
        if (hasYieldedStage) {
          if ("stage" in event && event.stage === "yielded") {
            const { stage: _, ...rest } = event;
            return [{ ...offered, event: rest }];
          }
          return [offered];
        }
        if ("queue_ahead" in event) {
          const { queue_ahead: _, ...rest } = event;
          return rest.stage === undefined && rest.title === undefined
            ? []
            : [{ ...offered, event: rest }];
        }
        if ("progress" in event) {
          const { progress: _, ...rest } = event;
          return [{ ...offered, event: rest }];
        }
        return [offered];
      });
      await this.#offer(executionId, legacy, isRunRevoked);
    }
  }

  #log(
    level: "debug" | "info" | "warn" | "error",
    event: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): void {
    try {
      this.#options.logger?.log(level, event, fields);
    } catch {
      // Status observation must not alter Runtime execution semantics.
    }
  }
}

type OpenStatusRequest = Parameters<
  RuntimeStatusPublisherOptions["client"]["openStatus"]
>[0];
type OpenStatusResult = Awaited<
  ReturnType<RuntimeStatusPublisherOptions["client"]["openStatus"]>
>;
type OfferedEvent = Parameters<
  RuntimeStatusPublisherOptions["client"]["offerPresentationEvents"]
>[0]["events"][number];

const isHttpBadRequest = (error: unknown): boolean =>
  isRecord(error) && error.status === 400;

function presentationConflict(
  error: unknown,
): "lifecycle" | "legacy" | undefined {
  if (
    !isRecord(error) ||
    error.status !== 409 ||
    error.code !== "AGENT_RUNTIME_CONFLICT"
  )
    return;
  const { details } = error;
  if (details === undefined) return "legacy";
  if (
    Array.isArray(details) &&
    details.length > 0 &&
    details.every(
      (detail: unknown) =>
        isRecord(detail) && detail.code === "presentation_activity_lifecycle",
    )
  )
    return "lifecycle";
}

class TeamHubRuntimeStatusSession implements RuntimeStatusSession {
  readonly #publishUpdates: RuntimeStatusSession["publish"];
  #tail: Promise<void> = Promise.resolve();

  constructor(publish: RuntimeStatusSession["publish"]) {
    this.#publishUpdates = publish;
  }

  publish(
    updates: readonly RuntimeStatusUpdate[],
    reconcileRevocation?: ReconcileRevocation,
  ): Promise<void> {
    const batch = [...updates];
    const operation = this.#tail.then(async () => {
      if (batch.length > 0)
        await this.#publishUpdates(batch, reconcileRevocation);
    });
    this.#tail = operation.catch(() => undefined);
    return operation;
  }

  markReady(): Promise<void> {
    return this.publish([{ type: "status.changed", status: "working" }]);
  }
}

const NOOP_SESSION: RuntimeStatusSession = Object.freeze({
  publish: () => undefined,
  markReady: () => undefined,
});

const toContractEvent = (
  update: RuntimeStatusUpdate,
): OfferedEvent["event"] => {
  if (update.type === "status.changed") {
    if (
      update.status !== "queued" &&
      update.status !== "working" &&
      update.status !== "thinking" &&
      update.status !== "waiting_background"
    ) {
      throw new TypeError(
        "Runtime status must be queued, working, thinking, or waiting_background",
      );
    }
    if (update.stage !== undefined) {
      if (
        update.status !== "queued" ||
        (update.stage !== "loading_local_model" && update.stage !== "yielded")
      ) {
        throw new TypeError("Runtime status stage is invalid");
      }
    }
    if (update.title !== undefined) {
      if (
        (update.status !== "thinking" && update.status !== "queued") ||
        update.title.trim().length === 0 ||
        [...update.title].length > 50_000
      ) {
        throw new TypeError(
          "Runtime status title must be a non-empty string of at most 50000 characters",
        );
      }
    }
    const queueAhead = "queueAhead" in update ? update.queueAhead : undefined;
    if (queueAhead !== undefined) {
      if (
        update.status !== "queued" ||
        !Number.isSafeInteger(queueAhead) ||
        queueAhead < 0
      ) {
        throw new TypeError(
          "Runtime status queue_ahead must be a non-negative integer on queued status",
        );
      }
    }
    return {
      type: "status.changed",
      status: update.status,
      ...(update.stage === undefined ? {} : { stage: update.stage }),
      ...(queueAhead === undefined ? {} : { queue_ahead: queueAhead }),
      ...(update.title === undefined ? {} : { title: update.title }),
    };
  }
  if (update.type === "activity.started") {
    assertActivityId(update.activityId);
    assertPublicActivityText(update.title, "title");
    assertPublicActivityContent(update.content);
    const progress = serializePublicActivityProgress(update.progress);
    return {
      type: update.type,
      activity_id: update.activityId,
      kind: update.kind,
      title: update.title,
      ...(update.content === undefined
        ? {}
        : { content: update.content.map((block) => ({ ...block })) }),
      ...(progress === undefined ? {} : { progress }),
    };
  }
  if (update.type === "activity.updated") {
    assertActivityId(update.activityId);
    assertPublicActivityText(update.detail, "detail");
    const progress = serializePublicActivityProgress(update.progress);
    return {
      type: update.type,
      activity_id: update.activityId,
      detail: update.detail,
      ...(progress === undefined ? {} : { progress }),
    };
  }
  if (update.type === "activity.finished") {
    assertActivityId(update.activityId);
    assertPublicActivityContent(update.content);
    return {
      type: update.type,
      activity_id: update.activityId,
      outcome: update.outcome,
      ...(update.content === undefined
        ? {}
        : { content: update.content.map((block) => ({ ...block })) }),
    };
  }
  if (!Array.isArray(update.steps)) {
    throw new TypeError("Runtime status update type is invalid");
  }
  if (
    update.explanation !== undefined &&
    typeof update.explanation !== "string"
  ) {
    throw new TypeError("Runtime plan explanation must be a string");
  }
  return {
    type: "plan.updated",
    ...(update.explanation === undefined
      ? {}
      : { explanation: update.explanation }),
    steps: update.steps.map((step) => ({ ...step })),
  };
};

const activityIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const assertActivityId = (activityId: string): void => {
  if (!activityIdPattern.test(activityId)) {
    throw new TypeError("Runtime activity ID is invalid");
  }
};

const assertPublicActivityText = (value: string, field: string): void => {
  if (value.trim().length === 0 || [...value].length > 200) {
    throw new TypeError(
      `Runtime activity ${field} must be a non-empty string of at most 200 characters`,
    );
  }
};

const assertPublicActivityContent = (
  blocks: readonly RunActivityContentBlock[] | undefined,
): void => {
  if (blocks === undefined) return;
  if (blocks.length > 6) {
    throw new TypeError(
      "Runtime activity content must contain at most 6 blocks",
    );
  }
  for (const block of blocks) {
    if (
      !["text", "code", "json"].includes(block.format) ||
      block.content.trim().length === 0 ||
      [...block.content].length > 4000 ||
      (block.label !== undefined &&
        (block.label.trim().length === 0 || [...block.label].length > 80))
    ) {
      throw new TypeError("Runtime activity content block is invalid");
    }
  }
};

const serializePublicActivityProgress = (
  progress: RunActivityProgress | undefined,
): RunActivityProgress | undefined => {
  if (progress === undefined) return undefined;
  const serialized: RunActivityProgress = {};
  for (const key of ["done", "total", "cached"] as const) {
    const value = progress[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(
        `Runtime activity progress.${key} must be a non-negative integer`,
      );
    }
    serialized[key] = value;
  }
  if (progress.percent !== undefined) {
    if (
      !Number.isSafeInteger(progress.percent) ||
      progress.percent < 0 ||
      progress.percent > 100
    ) {
      throw new TypeError(
        "Runtime activity progress.percent must be an integer between 0 and 100",
      );
    }
    serialized.percent = progress.percent;
  }
  return serialized;
};
