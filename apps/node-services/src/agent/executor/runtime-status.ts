import { isRecord } from "@linger/service-kit";
import { encodeExecutionContextRef } from "./context-ref.js";
import type { ExecutionContextRef } from "./context-ref.js";
import type { AgentLogger } from "../observability/agent-log.js";
import { randomUUID } from "node:crypto";
import type { TeamHubRuntimeStateClient } from "./teamhub-runtime-state-client.js";
import type {
  RunActivityContentBlock,
  RunActivityStage,
  RunEvent,
} from "./provider.js";
import type { RuntimeStateAwaitable } from "./context-runtime-state.js";
import type { RunVisibilityKind } from "./types.js";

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

/** Publishes a Run's status updates; each call sends one ordered batch. */
export interface RuntimeStatusSession {
  publish(updates: readonly RuntimeStatusUpdate[]): RuntimeStateAwaitable<void>;
  markReady?(): RuntimeStateAwaitable<void>;
}

export interface RuntimeStatusOpenInput {
  readonly executionId: string;
  readonly ref: ExecutionContextRef;
  /** The Agent Service epoch that claimed the Run. */
  readonly epoch: string;
  readonly sourceInboxIds: readonly string[];
  readonly visibilityKind?: RunVisibilityKind;
  readonly queueAhead?: number;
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
  #supportsVisibilityFields = true;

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
    const result = await this.#openStatusWithFallback(
      input.executionId,
      baseRequest,
      {
        ...(input.visibilityKind === undefined
          ? {}
          : { visibility_kind: input.visibilityKind }),
        ...(input.queueAhead === undefined
          ? {}
          : { queue_ahead: input.queueAhead }),
      },
    );
    if (!result?.opened) return NOOP_SESSION;

    const session = new TeamHubRuntimeStatusSession({
      publish: (updates) => this.#publish(input.executionId, updates),
    });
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

  async #openStatusWithFallback(
    executionId: string,
    baseRequest: OpenStatusRequest,
    visibilityFields: Pick<
      OpenStatusRequest,
      "visibility_kind" | "queue_ahead"
    >,
  ): Promise<OpenStatusResult | null> {
    const hasVisibilityFields =
      this.#supportsVisibilityFields &&
      (visibilityFields.visibility_kind !== undefined ||
        visibilityFields.queue_ahead !== undefined);
    try {
      return await this.#options.client.openStatus(
        hasVisibilityFields
          ? { ...baseRequest, ...visibilityFields }
          : baseRequest,
      );
    } catch (error) {
      if (hasVisibilityFields && isHttpBadRequest(error)) {
        this.#supportsVisibilityFields = false;
        this.#log("warn", "runtime_status.legacy_teamhub_fallback", {
          executionId,
          operation: "openStatus",
        });
        try {
          return await this.#options.client.openStatus(baseRequest);
        } catch (retryError) {
          if (
            baseRequest.initial_source_ids.length === 0 &&
            isHttpBadRequest(retryError)
          ) {
            return null;
          }
          throw retryError;
        }
      }
      if (
        baseRequest.initial_source_ids.length === 0 &&
        isHttpBadRequest(error)
      ) {
        return null;
      }
      throw error;
    }
  }

  async #publish(
    executionId: string,
    updates: readonly RuntimeStatusUpdate[],
  ): Promise<void> {
    if (this.#closed) return;
    const { events, hasQueueAhead } = this.#buildOfferedEvents(
      executionId,
      updates,
      this.#supportsVisibilityFields,
    );
    if (events.length === 0) return;
    try {
      await this.#options.client.offerPresentationEvents({
        local_run_id: executionId,
        events,
      });
    } catch (error) {
      if (!hasQueueAhead || !isHttpBadRequest(error)) {
        throw error;
      }
      this.#supportsVisibilityFields = false;
      this.#log("warn", "runtime_status.legacy_teamhub_fallback", {
        executionId,
        operation: "offerPresentationEvents",
      });
      const legacy = this.#buildOfferedEvents(executionId, updates, false);
      if (legacy.events.length === 0) return;
      await this.#options.client.offerPresentationEvents({
        local_run_id: executionId,
        events: legacy.events,
      });
    }
  }

  #buildOfferedEvents(
    executionId: string,
    updates: readonly RuntimeStatusUpdate[],
    includeQueueAhead: boolean,
  ): {
    readonly events: OfferedEvent[];
    readonly hasQueueAhead: boolean;
  } {
    const events: OfferedEvent[] = [];
    let hasQueueAhead = false;
    for (const update of updates) {
      const normalized = normalizeUpdateForCapabilities(
        update,
        includeQueueAhead,
      );
      if (!normalized) continue;
      try {
        const event = toContractEvent(normalized);
        if (
          event.type === "status.changed" &&
          "queue_ahead" in event &&
          event.queue_ahead !== undefined
        ) {
          hasQueueAhead = true;
        }
        events.push({
          command_id: `offer-presentation-event-${randomUUID().replaceAll("-", "")}`,
          event,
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
    return { events, hasQueueAhead };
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

const normalizeUpdateForCapabilities = (
  update: RuntimeStatusUpdate,
  includeQueueAhead: boolean,
): RuntimeStatusUpdate | null => {
  if (
    includeQueueAhead ||
    update.type !== "status.changed" ||
    update.status !== "queued" ||
    !("queueAhead" in update) ||
    update.queueAhead === undefined
  ) {
    return update;
  }
  if (update.stage === undefined && update.title === undefined) {
    return null;
  }
  const { queueAhead: _, ...legacyUpdate } = update;
  return legacyUpdate;
};

class TeamHubRuntimeStatusSession implements RuntimeStatusSession {
  readonly #publishUpdates: (
    updates: readonly RuntimeStatusUpdate[],
  ) => Promise<void>;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly publish: (
      updates: readonly RuntimeStatusUpdate[],
    ) => Promise<void>;
  }) {
    this.#publishUpdates = options.publish;
  }

  publish(updates: readonly RuntimeStatusUpdate[]): Promise<void> {
    const batch = [...updates];
    const operation = this.#tail.then(async () => {
      if (batch.length > 0) await this.#publishUpdates(batch);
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
        update.stage !== "loading_local_model"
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
    return {
      type: update.type,
      activity_id: update.activityId,
      kind: update.kind,
      title: update.title,
      ...(update.content === undefined
        ? {}
        : { content: update.content.map((block) => ({ ...block })) }),
    };
  }
  if (update.type === "activity.updated") {
    assertActivityId(update.activityId);
    assertPublicActivityText(update.detail, "detail");
    return {
      type: update.type,
      activity_id: update.activityId,
      detail: update.detail,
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
