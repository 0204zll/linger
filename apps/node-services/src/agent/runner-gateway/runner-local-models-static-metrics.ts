import type {
  CapabilityLocalModelsStaticMetricsFailed,
  CapabilityLocalModelsStaticMetricsSucceeded,
  DaemonToAgentEnvelope,
  LocalModelStaticMetricsRaw,
  LocalModelsStaticMetricsSnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_LOCAL_MODELS_METRICS_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  type LocalModelRequestMetricsCommand,
  type LocalModelsStaticMetricsCommand,
} from "./local-computer-management.js";
import {
  readAllAgentModelRequests,
  sanitizeAllowedAgentIds,
} from "./local-models-agent-log-reader.js";
import {
  buildEngineRowIndex,
  buildModelsStaticMetricsResponse,
  buildRequestMatchCandidate,
  collectConfirmedKeysByModel,
  isLocalLibraryModelRef,
  matchMessageToRequest,
  type KnownLocalModelRef,
  type LocalModelRequestMetricsResponse,
  type LocalModelsStaticMetricsResponse,
} from "./local-models-metrics-projection.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export type {
  LocalModelMetricPoint,
  LocalModelRequestMetrics,
  LocalModelRequestMetricsResponse,
  LocalModelStaticMetrics,
  LocalModelsStaticMetricsResponse,
} from "./local-models-metrics-projection.js";

/** The Computer did not answer or failed the static-metrics read. */
export class LocalModelsStaticMetricsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalModelsStaticMetricsError";
  }
}

export type LocalModelsStaticMetricsOutcome =
  | CapabilityLocalModelsStaticMetricsSucceeded
  | CapabilityLocalModelsStaticMetricsFailed;

interface StaticMetricsWaiter {
  readonly connection: ConnectedRunner;
  readonly resolve: (outcome: LocalModelsStaticMetricsOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const STATIC_METRICS_COMMAND_TIMEOUT_MS = 15_000;

function knownModelsFromConnection(
  connection: ConnectedRunner | undefined,
): KnownLocalModelRef[] {
  if (!connection?.localModelsSnapshot?.available) return [];
  return connection.localModelsSnapshot.models.map((model) => ({
    id: model.id,
    catalog_id: model.id,
    ...(model.pi_model ? { pi_model: model.pi_model } : {}),
    display_name: model.display_name ?? model.name,
  }));
}

/**
 * Purely on-demand (0 Hz) coordinator for reading static local model engine
 * log metrics from a connected Computer Daemon (>= 0.81.0) and attributing
 * requests against Agent Service's `events.ndjson` logs.
 */
export class RunnerLocalModelsStaticMetrics {
  readonly #waiters = new Map<string, StaticMetricsWaiter>();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {}

  async readStaticMetrics(
    command: LocalModelsStaticMetricsCommand,
  ): Promise<LocalModelsStaticMetricsResponse> {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_METRICS_COMPUTER_VERSION,
      )
    ) {
      return {
        available: false,
        captured_at: new Date().toISOString(),
        models: [],
      };
    }

    const allAgentReqs = await readAllAgentModelRequests(
      this.context.options.logDirectory,
      command.allowedAgentIds,
    );
    const confirmedKeysByModel = collectConfirmedKeysByModel(
      allAgentReqs,
      knownModelsFromConnection(connection),
    );
    const snapshot = await this.#queryDaemonSnapshot(
      connection,
      command.tenantId,
      command.ownerActorId,
      confirmedKeysByModel,
      command.signal,
    );
    return buildModelsStaticMetricsResponse(snapshot, allAgentReqs);
  }

  async readRequestMetrics(
    command: LocalModelRequestMetricsCommand,
  ): Promise<LocalModelRequestMetricsResponse> {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (
      connection &&
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }

    const allowedAgentIds = sanitizeAllowedAgentIds(command.allowedAgentIds);
    const requestedAgentId = command.agentId?.trim() || undefined;
    // Fail closed when no authorized Agents exist for this Computer or when
    // the requested Agent is outside the authorized set.
    if (
      allowedAgentIds.length === 0 ||
      (requestedAgentId && !allowedAgentIds.includes(requestedAgentId))
    ) {
      return {
        available: true,
        captured_at: new Date().toISOString(),
      };
    }

    const allAgentReqs = await readAllAgentModelRequests(
      this.context.options.logDirectory,
      allowedAgentIds,
    );

    let rawModels: readonly LocalModelStaticMetricsRaw[] = [];
    if (
      isServingConnection(connection) &&
      isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_METRICS_COMPUTER_VERSION,
      )
    ) {
      const confirmedKeysByModel = collectConfirmedKeysByModel(
        allAgentReqs,
        knownModelsFromConnection(connection),
      );
      try {
        const snapshot = await this.#queryDaemonSnapshot(
          connection,
          command.tenantId,
          command.ownerActorId,
          confirmedKeysByModel,
          command.signal,
        );
        rawModels = snapshot.models;
      } catch (error) {
        if (command.signal?.aborted) throw error;
        logAgentEvent("warn", "runner.local_models_static_metrics.fallback", {
          runnerId: command.computerId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (connection?.localModelsSnapshot?.available) {
      rawModels = connection.localModelsSnapshot.models.map((model) => ({
        id: model.id,
        catalog_id: model.id,
        ...(model.pi_model ? { pi_model: model.pi_model } : {}),
        display_name: model.display_name ?? model.name,
        ...(model.context_tokens !== undefined
          ? { context_window: model.context_tokens }
          : {}),
        log_source: "none",
        recent_rows: [],
      }));
    }

    const engineIndex = buildEngineRowIndex(rawModels);
    const candidates = allAgentReqs
      .filter((row) => isLocalLibraryModelRef(row.modelRaw, rawModels))
      .map((row) => buildRequestMatchCandidate(row, rawModels, engineIndex));

    const matched = matchMessageToRequest(candidates, {
      roomId: command.roomId,
      messageCreatedAtMs: command.messageCreatedAtMs,
      agentId: requestedAgentId,
      agentName: command.agentName,
      modelLabel: command.modelLabel,
    });

    return {
      available: true,
      captured_at: new Date().toISOString(),
      ...(matched ? { matched: matched.metrics } : {}),
    };
  }

  async #queryDaemonSnapshot(
    connection: ConnectedRunner,
    tenantId: string,
    ownerActorId: string,
    confirmedKeysByModel: Readonly<Record<string, readonly string[]>>,
    signal?: AbortSignal,
  ): Promise<LocalModelsStaticMetricsSnapshot> {
    const commandId = this.context.createId();
    const expiresAt = new Date(
      Date.now() + STATIC_METRICS_COMMAND_TIMEOUT_MS,
    ).toISOString();
    const hasConfirmedByModel = Object.keys(confirmedKeysByModel).length > 0;
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models_static_metrics",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: connection.runnerId,
      tenant_id: tenantId,
      owner_actor_id: ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      ...(hasConfirmedByModel
        ? {
            confirmed_keys_by_model: Object.fromEntries(
              Object.entries(confirmedKeysByModel).map(([key, values]) => [
                key,
                [...values],
              ]),
            ),
          }
        : {}),
    });

    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalModelsStaticMetricsOutcome>(
      (resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new LocalModelsStaticMetricsError(
                "LOCAL_MODELS_STATIC_METRICS_TIMEOUT",
                "Local Computer did not answer the static metrics request",
                true,
              ),
            ),
          STATIC_METRICS_COMMAND_TIMEOUT_MS,
        );
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#waiters.set(commandId, { connection, resolve, reject });
      },
    );

    let result: LocalModelsStaticMetricsOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#waiters.delete(commandId);
    }

    if (result.outcome === "failed") {
      throw new LocalModelsStaticMetricsError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.metrics;
  }

  receiveOutcome(
    connection: ConnectedRunner,
    envelope: LocalModelsStaticMetricsOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models static-metrics outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_models_static_metrics.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models static-metrics command identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  disconnected(connection: ConnectedRunner): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
  }
}

export function isLocalModelsStaticMetricsOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalModelsStaticMetricsOutcome {
  return (
    envelope.type === "executed" &&
    envelope.kind === "local_models_static_metrics"
  );
}
