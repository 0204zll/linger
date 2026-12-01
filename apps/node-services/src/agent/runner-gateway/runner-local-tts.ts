import type {
  CapabilityLocalTtsActionAccepted,
  CapabilityLocalTtsActionRefused,
  CapabilityLocalTtsSynthesizeFailed,
  CapabilityLocalTtsSynthesizeSucceeded,
  DaemonToAgentEnvelope,
  LocalSpeechEffectiveDevice,
  LocalSpeechRequestedDevice,
  LocalTtsActionRefusal,
  LocalTtsFallbackReason,
  LocalTtsResponseFormat,
  LocalTtsSnapshot,
  RunnerLocalTts as RunnerLocalTtsFrame,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_LOCAL_VOICE_TTS_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";
import { RunnerSnapshotRelay } from "./runner-snapshot-relay.js";

export type LocalTtsActionKind =
  | "download"
  | "cancel"
  | "remove"
  | "load"
  | "unload"
  | "configure"
  | "refresh";

/** One action on an owned Computer's local TTS library or runtime. */
export interface LocalTtsActionCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalTtsActionKind;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly responseFormat?: LocalTtsResponseFormat;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly language?: string;
  readonly includeGpuEngine?: boolean;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** The Computer's immediate answer; progress arrives as snapshots. */
export type LocalTtsActionAck =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "refused"; readonly refusal: LocalTtsActionRefusal };

/** One local TTS synthesis request relayed to an owned Computer. */
export interface LocalTtsSynthesizeCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly input: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly responseFormat?: LocalTtsResponseFormat;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly instructions?: string;
  readonly signal?: AbortSignal;
}

/** Synthesis result returned from the Computer's local TTS sidecar. */
export interface LocalTtsSynthesizeResult {
  readonly audioWavBase64: string;
  readonly contentType: string;
  readonly sampleRate: number;
  readonly durationSeconds: number;
  readonly model: string;
  readonly voice: string;
  readonly requestedDevice: LocalSpeechRequestedDevice;
  readonly effectiveDevice?: LocalSpeechEffectiveDevice;
  readonly fallbackReason?: LocalTtsFallbackReason;
}

/** The Computer did not answer a local-tts action before it expired. */
export class LocalTtsActionTimeoutError extends Error {
  constructor() {
    super("Local Computer did not answer the local-tts action");
    this.name = "LocalTtsActionTimeoutError";
  }
}

/** The Computer did not answer a local TTS synthesis request in time. */
export class LocalTtsSynthesizeTimeoutError extends Error {
  constructor() {
    super("Local Computer did not finish local TTS synthesis in time");
    this.name = "LocalTtsSynthesizeTimeoutError";
  }
}

/** The Computer reported a local TTS synthesis failure. */
export class LocalTtsSynthesizeFailedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalTtsSynthesizeFailedError";
  }
}

type LocalTtsActionOutcome =
  | CapabilityLocalTtsActionAccepted
  | CapabilityLocalTtsActionRefused;

type LocalTtsSynthesizeOutcome =
  | CapabilityLocalTtsSynthesizeSucceeded
  | CapabilityLocalTtsSynthesizeFailed;

interface ActionWaiter {
  readonly connection: ConnectedRunner;
  readonly action: LocalTtsActionKind;
  readonly modelId: string | undefined;
  readonly resolve: (outcome: LocalTtsActionOutcome) => void;
  readonly reject: (error: unknown) => void;
}

interface SynthesizeWaiter {
  readonly connection: ConnectedRunner;
  readonly resolve: (outcome: LocalTtsSynthesizeOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const MAX_ACTION_ACK_WAIT_MS = 30_000;
const LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS = 60_000;

/**
 * Relays a Computer's local TTS snapshots to TeamHub, local TTS library
 * actions to the Computer, and speech synthesis requests over the Runner
 * Gateway WebSocket.
 */
export class RunnerLocalTts {
  readonly #actionWaiters = new Map<string, ActionWaiter>();

  readonly #synthesizeWaiters = new Map<string, SynthesizeWaiter>();

  readonly #snapshotRelay: RunnerSnapshotRelay<LocalTtsSnapshot>;

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {
    this.#snapshotRelay = new RunnerSnapshotRelay(
      "runner.local_tts.record_failed",
      async (computerId, snapshot) => {
        await this.context.computerRegistry?.recordLocalTts?.(
          computerId,
          snapshot,
        );
      },
    );
  }

  receiveSnapshot(
    connection: ConnectedRunner,
    frame: RunnerLocalTtsFrame,
  ): void {
    if (frame.revision <= connection.localTtsRevision) {
      logAgentEvent("warn", "runner.local_tts.stale", {
        runnerId: connection.runnerId,
        revision: frame.revision,
        currentRevision: connection.localTtsRevision,
      });
      return;
    }
    connection.localTtsRevision = frame.revision;
    connection.localTtsSnapshot = frame.local_tts;
    this.#snapshotRelay.enqueue(connection.runnerId, frame.local_tts);
  }

  async act(command: LocalTtsActionCommand): Promise<LocalTtsActionAck> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_tts_action",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      action: command.action,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.voice === undefined ? {} : { voice: command.voice }),
      ...(command.speed === undefined ? {} : { speed: command.speed }),
      ...(command.responseFormat === undefined
        ? {}
        : { response_format: command.responseFormat }),
      ...(command.useGpu === undefined ? {} : { use_gpu: command.useGpu }),
      ...(command.keepLoadedSeconds === undefined
        ? {}
        : { keep_loaded_seconds: command.keepLoadedSeconds }),
      ...(command.language === undefined ? {} : { language: command.language }),
      ...(command.includeGpuEngine === undefined
        ? {}
        : { include_gpu_engine: command.includeGpuEngine }),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalTtsActionOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_ACTION_ACK_WAIT_MS,
        Math.max(0, Date.parse(command.expiresAt) - Date.now()),
      );
      timer = setTimeout(
        () => reject(new LocalTtsActionTimeoutError()),
        waitMs,
      );
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#actionWaiters.set(commandId, {
        connection,
        action: command.action,
        modelId: command.modelId,
        resolve,
        reject,
      });
    });
    let result: LocalTtsActionOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#actionWaiters.delete(commandId);
    }
    return result.outcome === "accepted"
      ? { outcome: "accepted" }
      : { outcome: "refused", refusal: result.refusal };
  }

  async synthesize(
    command: LocalTtsSynthesizeCommand,
  ): Promise<LocalTtsSynthesizeResult> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    const commandId = this.context.createId();
    const expiresAt = new Date(
      Date.now() + LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS,
    ).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_tts_synthesize",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      input: command.input,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.voice === undefined ? {} : { voice: command.voice }),
      ...(command.speed === undefined ? {} : { speed: command.speed }),
      ...(command.responseFormat === undefined
        ? {}
        : { response_format: command.responseFormat }),
      ...(command.useGpu === undefined ? {} : { use_gpu: command.useGpu }),
      ...(command.keepLoadedSeconds === undefined
        ? {}
        : { keep_loaded_seconds: command.keepLoadedSeconds }),
      ...(command.instructions === undefined
        ? {}
        : { instructions: command.instructions }),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalTtsSynthesizeOutcome>(
      (resolve, reject) => {
        timer = setTimeout(
          () => reject(new LocalTtsSynthesizeTimeoutError()),
          LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS,
        );
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#synthesizeWaiters.set(commandId, {
          connection,
          resolve,
          reject,
        });
      },
    );
    let result: LocalTtsSynthesizeOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#synthesizeWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalTtsSynthesizeFailedError(
        result.error_code,
        result.error_message || "Local TTS synthesis failed",
        result.retryable === true,
      );
    }
    return {
      audioWavBase64: result.audio_wav_base64,
      contentType: result.content_type,
      sampleRate: result.sample_rate,
      durationSeconds: result.duration_seconds,
      model: result.model,
      voice: result.voice,
      requestedDevice: result.requested_device,
      ...(result.effective_device === undefined
        ? {}
        : { effectiveDevice: result.effective_device }),
      ...(result.fallback_reason === undefined
        ? {}
        : { fallbackReason: result.fallback_reason }),
    };
  }

  receiveActionOutcome(
    connection: ConnectedRunner,
    envelope: LocalTtsActionOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts outcome identity mismatch",
      );
    }
    const waiter = this.#actionWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_tts.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (
      waiter.connection !== connection ||
      waiter.action !== envelope.action ||
      waiter.modelId !== envelope.model_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts command identity mismatch",
      );
    }
    this.#actionWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveSynthesizeOutcome(
    connection: ConnectedRunner,
    envelope: LocalTtsSynthesizeOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts synthesis outcome identity mismatch",
      );
    }
    const waiter = this.#synthesizeWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_tts_synthesize.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts synthesis command identity mismatch",
      );
    }
    this.#synthesizeWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  disconnected(connection: ConnectedRunner): void {
    for (const [commandId, waiter] of this.#actionWaiters) {
      if (waiter.connection !== connection) continue;
      this.#actionWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#synthesizeWaiters) {
      if (waiter.connection !== connection) continue;
      this.#synthesizeWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
  }

  #requireCapableConnection(
    computerId: string,
    tenantId: string,
    ownerActorId: string,
  ): ConnectedRunner {
    const connection = this.owners.connections().getConnection(computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (connection.tenantOwners.get(tenantId) !== ownerActorId) {
      throw new LocalComputerNotFoundError();
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_VOICE_TTS_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer does not support local TTS",
      );
    }
    return connection;
  }
}

export function isLocalTtsActionOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalTtsActionOutcome {
  return envelope.type === "executed" && envelope.kind === "local_tts_action";
}

export function isLocalTtsSynthesizeOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalTtsSynthesizeOutcome {
  return (
    envelope.type === "executed" && envelope.kind === "local_tts_synthesize"
  );
}
