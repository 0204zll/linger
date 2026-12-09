import type {
  AgentToDaemonEnvelope,
  CapabilityLocalTtsActionExecute,
  CapabilityLocalTtsStreamExecute,
  CapabilityLocalTtsSynthesizeExecute,
  LocalTtsSnapshot,
  LocalTtsStreamCancel,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  LOCAL_TTS_STREAM_MAX_DURATION_MS,
  LOCAL_TTS_STREAM_MAX_QUEUED_CHUNKS,
  LocalTtsActionTimeoutError,
  LocalTtsSynthesizeFailedError,
  LocalTtsSynthesizeTimeoutError,
} from "../../../src/agent/runner-gateway/runner-local-tts.js";
import {
  createTestLocalComputerRegistry,
  type TestLocalComputerRegistry,
} from "../test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-tts",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const ttsSnapshot = (revisionTag: string): LocalTtsSnapshot => ({
  available: true,
  observed_at: new Date().toISOString(),
  tool_version: revisionTag,
  config: {
    model_id: "kokoro-v1.1-zh",
    voice: "zf_001",
    speed: 1.0,
    response_format: "wav",
    use_gpu: false,
    keep_loaded_seconds: 600,
    language: "zh",
  },
  runtime: {
    running: true,
    state: "loaded",
    active_model: "kokoro-v1.1-zh",
    default_voice: "zf_001",
    engine: "sherpa-onnx",
    requested_device: "cpu",
    effective_device: "cpu",
    vram_used_bytes: 0,
    ram_used_bytes: 390_000_000,
    keep_loaded_seconds: 600,
    active_sessions: 0,
  },
  models: [
    {
      id: "kokoro-v1.1-zh",
      name: "Kokoro-82M v1.1-zh",
      engine: "sherpa-onnx",
      languages: ["zh", "en"],
      language_count: 2,
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      opt_in_only: false,
      disk_size_bytes: 394_264_576,
      vram_estimate_bytes: 0,
      ram_estimate_bytes: 390_000_000,
      gpu_supported: false,
      streaming: false,
      supports_clone: false,
      sample_rate: 24000,
      default_voice: "zf_001",
      voices: [
        { id: "zf_001", name: "Xiaobei", language: "zh", gender: "female" },
      ],
      state: "loaded",
      active: true,
    },
    {
      id: "moss-tts-nano-100m",
      name: "MOSS-TTS-Nano-100M",
      engine: "onnxruntime",
      languages: ["zh", "en"],
      language_count: 2,
      license: "MOSS-TTS-Nano-License",
      license_url: "https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano",
      commercial_notice: "Opt-in license terms apply before downloading.",
      opt_in_only: true,
      disk_size_bytes: 717_225_984,
      vram_estimate_bytes: 0,
      ram_estimate_bytes: 700_000_000,
      gpu_supported: false,
      streaming: true,
      supports_clone: false,
      sample_rate: 48000,
      default_voice: "Junhao",
      voices: [
        { id: "Junhao", name: "Junhao", language: "zh", gender: "male" },
      ],
      state: "absent",
      active: false,
    },
  ],
});

const connect = async (
  registry?: TestLocalComputerRegistry,
  daemonVersion = "0.74.0",
  localSpeech = true,
) => {
  const computerRegistry = registry ?? createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
    localSpeech,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const close = vi.fn();
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "linux",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Studio",
      connection_nonce: "nonce-tts",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
      }),
      close,
    },
  );
  connections.push(connection);

  const report = (
    revision: number,
    tag = `v${revision}`,
    overrides?: Partial<LocalTtsSnapshot>,
  ) =>
    connection.receive({
      type: "runner.local_tts",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision,
      local_tts: {
        ...ttsSnapshot(tag),
        ...overrides,
      },
    });

  const nextActionCommand =
    async (): Promise<CapabilityLocalTtsActionExecute> => {
      await vi.waitFor(() =>
        expect(sent.some(isLocalTtsActionCommand)).toBe(true),
      );
      const value = [...sent].reverse().find(isLocalTtsActionCommand);
      if (!value) throw new Error("Missing local_tts_action command");
      sent.splice(sent.indexOf(value), 1);
      return value;
    };

  const nextSynthesizeCommand =
    async (): Promise<CapabilityLocalTtsSynthesizeExecute> => {
      await vi.waitFor(() =>
        expect(sent.some(isLocalTtsSynthesizeCommand)).toBe(true),
      );
      const value = [...sent].reverse().find(isLocalTtsSynthesizeCommand);
      if (!value) throw new Error("Missing local_tts_synthesize command");
      sent.splice(sent.indexOf(value), 1);
      return value;
    };

  const nextStreamCommand =
    async (): Promise<CapabilityLocalTtsStreamExecute> => {
      await vi.waitFor(() =>
        expect(sent.some(isLocalTtsStreamCommand)).toBe(true),
      );
      const value = [...sent].reverse().find(isLocalTtsStreamCommand);
      if (!value) throw new Error("Missing local_tts_stream command");
      sent.splice(sent.indexOf(value), 1);
      return value;
    };

  const nextStreamCancelCommand = async (): Promise<LocalTtsStreamCancel> => {
    await vi.waitFor(() =>
      expect(sent.some(isLocalTtsStreamCancelCommand)).toBe(true),
    );
    const value = [...sent].reverse().find(isLocalTtsStreamCancelCommand);
    if (!value) throw new Error("Missing local_tts_stream cancel command");
    sent.splice(sent.indexOf(value), 1);
    return value;
  };

  return {
    gateway,
    connection,
    computerRegistry,
    report,
    nextActionCommand,
    nextSynthesizeCommand,
    nextStreamCommand,
    nextStreamCancelCommand,
    close,
    sent,
  };
};

const isLocalTtsActionCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLocalTtsActionExecute =>
  frame.type === "execute" && frame.kind === "local_tts_action";

const isLocalTtsSynthesizeCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLocalTtsSynthesizeExecute =>
  frame.type === "execute" && frame.kind === "local_tts_synthesize";

const isLocalTtsStreamCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLocalTtsStreamExecute =>
  frame.type === "execute" && frame.kind === "local_tts_stream";

const isLocalTtsStreamCancelCommand = (
  frame: AgentToDaemonEnvelope,
): frame is LocalTtsStreamCancel =>
  frame.type === "cancel" && frame.target === "local_tts_stream";

const identityOf = (
  request:
    | CapabilityLocalTtsActionExecute
    | CapabilityLocalTtsSynthesizeExecute
    | CapabilityLocalTtsStreamExecute,
) => ({
  protocol_version: request.protocol_version,
  command_id: request.command_id,
  runner_id: request.runner_id,
  tenant_id: request.tenant_id,
  owner_actor_id: request.owner_actor_id,
  connection_epoch: request.connection_epoch,
  expires_at: request.expires_at,
});

const inSeconds = (seconds: number) =>
  new Date(Date.now() + seconds * 1_000).toISOString();

describe("Runner Gateway local TTS", () => {
  it("records runner.local_tts snapshots in TeamHub and drops stale revisions", async () => {
    const { computerRegistry, report } = await connect();
    await report(1, "v1");
    await vi.waitFor(() =>
      expect(
        computerRegistry.localTts(target.computerId).map((s) => s.tool_version),
      ).toEqual(["v1"]),
    );
    await report(1, "replayed");
    await report(2, "v2");
    await vi.waitFor(() =>
      expect(
        computerRegistry.localTts(target.computerId).map((s) => s.tool_version),
      ).toEqual(["v1", "v2"]),
    );
  });

  it("enforces owner match, online state, and daemon version gate", async () => {
    const { gateway: oldGateway, sent: oldSent } = await connect(
      undefined,
      "0.72.0",
    );
    const oldWelcome = oldSent.find((frame) => frame.type === "runner.welcome");
    expect(
      oldWelcome?.type === "runner.welcome" && oldWelcome.service_features,
    ).not.toContain("local_voice_tts");
    await expect(
      oldGateway.actOnLocalTts({
        ...target,
        action: "refresh",
        expiresAt: inSeconds(10),
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    await expect(
      oldGateway.synthesizeLocalTts({
        ...target,
        input: "Hello world",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);

    const { gateway, connection, sent } = await connect(undefined, "0.73.0");
    const welcome = sent.find((frame) => frame.type === "runner.welcome");
    expect(
      welcome?.type === "runner.welcome" && welcome.service_features,
    ).toContain("local_voice_tts");
    await expect(
      gateway.actOnLocalTts({
        ...target,
        ownerActorId: "actor-other",
        action: "refresh",
        expiresAt: inSeconds(10),
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);
    await expect(
      gateway.synthesizeLocalTts({
        ...target,
        ownerActorId: "actor-other",
        input: "Hello world",
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    connection.disconnect();
    await expect(
      gateway.actOnLocalTts({
        ...target,
        action: "refresh",
        expiresAt: inSeconds(10),
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
    await expect(
      gateway.synthesizeLocalTts({
        ...target,
        input: "Hello world",
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("relays local_tts_action accept and refusal outcomes", async () => {
    const { gateway, connection, nextActionCommand } = await connect();
    const download = gateway.actOnLocalTts({
      ...target,
      action: "download",
      modelId: "kokoro-v1.1-zh",
      expiresAt: inSeconds(10),
    });
    const req1 = await nextActionCommand();
    expect(req1).toMatchObject({
      action: "download",
      model_id: "kokoro-v1.1-zh",
    });
    await connection.receive({
      type: "executed",
      kind: "local_tts_action",
      outcome: "accepted",
      ...identityOf(req1),
      action: "download",
      model_id: "kokoro-v1.1-zh",
    });
    await expect(download).resolves.toEqual({ outcome: "accepted" });

    const load = gateway.actOnLocalTts({
      ...target,
      action: "load",
      modelId: "qwen3-tts-0.6b-customvoice",
      useGpu: true,
      keepLoadedSeconds: 600,
      expiresAt: inSeconds(10),
    });
    const req2 = await nextActionCommand();
    await connection.receive({
      type: "executed",
      kind: "local_tts_action",
      outcome: "refused",
      ...identityOf(req2),
      action: "load",
      model_id: "qwen3-tts-0.6b-customvoice",
      refusal: {
        code: "MODEL_FILES_MISSING",
        detail: "model not downloaded",
      },
    });
    await expect(load).resolves.toEqual({
      outcome: "refused",
      refusal: {
        code: "MODEL_FILES_MISSING",
        detail: "model not downloaded",
      },
    });
  });

  it("times out an unanswered local_tts_action cleanly", async () => {
    const { gateway, nextActionCommand } = await connect();
    const pending = gateway.actOnLocalTts({
      ...target,
      action: "refresh",
      expiresAt: new Date(Date.now() + 40).toISOString(),
    });
    await nextActionCommand();
    await expect(pending).rejects.toBeInstanceOf(LocalTtsActionTimeoutError);
  });

  it("relays local_tts_synthesize success and structured failure", async () => {
    const { gateway, connection, nextSynthesizeCommand } = await connect();
    const okPromise = gateway.synthesizeLocalTts({
      ...target,
      input: "Hello from Linger",
      modelId: "kokoro-v1.1-zh",
      voice: "zf_001",
      speed: 1.15,
      responseFormat: "wav",
      useGpu: false,
      keepLoadedSeconds: 600,
    });
    const req1 = await nextSynthesizeCommand();
    expect(req1).toMatchObject({
      input: "Hello from Linger",
      model_id: "kokoro-v1.1-zh",
      voice: "zf_001",
      speed: 1.15,
      response_format: "wav",
      use_gpu: false,
      keep_loaded_seconds: 600,
    });
    await connection.receive({
      type: "executed",
      kind: "local_tts_synthesize",
      outcome: "succeeded",
      ...identityOf(req1),
      audio_wav_base64: "UklGRg==",
      content_type: "audio/wav",
      sample_rate: 24000,
      duration_seconds: 1.4,
      model: "kokoro-v1.1-zh",
      voice: "zf_001",
      requested_device: "cpu",
      effective_device: "cpu",
    });
    await expect(okPromise).resolves.toEqual({
      audioWavBase64: "UklGRg==",
      contentType: "audio/wav",
      sampleRate: 24000,
      durationSeconds: 1.4,
      model: "kokoro-v1.1-zh",
      voice: "zf_001",
      requestedDevice: "cpu",
      effectiveDevice: "cpu",
    });

    const failPromise = gateway.synthesizeLocalTts({
      ...target,
      input: "Hello again",
    });
    const req2 = await nextSynthesizeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_tts_synthesize",
      outcome: "failed",
      ...identityOf(req2),
      error_code: "TTS_UNSUPPORTED",
      error_message: "localmodels binary does not support tts",
      retryable: false,
    });
    await expect(failPromise).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof LocalTtsSynthesizeFailedError &&
        error.code === "TTS_UNSUPPORTED" &&
        error.retryable === false,
    );
  });

  it("rejects in-flight local_tts_synthesize when the Computer disconnects", async () => {
    const { gateway, connection, nextSynthesizeCommand } = await connect();
    const pending = gateway.synthesizeLocalTts({
      ...target,
      input: "Disconnect check",
    });
    await nextSynthesizeCommand();
    connection.disconnect();
    await expect(pending).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("exports LocalTtsSynthesizeTimeoutError", () => {
    expect(new LocalTtsSynthesizeTimeoutError()).toBeInstanceOf(Error);
  });

  it("refuses a stream to a Computer that predates local_tts_stream without sending it", async () => {
    const { gateway, connection, close, sent, nextSynthesizeCommand } =
      await connect(undefined, "0.73.0");
    await expect(
      gateway.streamLocalTts({ ...target, input: "Hello streaming PCM" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof LocalTtsSynthesizeFailedError &&
        error.code === "LOCAL_TTS_STREAM_UNSUPPORTED" &&
        error.retryable === false,
    );
    expect(sent.some(isLocalTtsStreamCommand)).toBe(false);
    expect(close).not.toHaveBeenCalled();

    // The same connection still serves batch WAV synthesis.
    const synthesis = gateway.synthesizeLocalTts({
      ...target,
      input: "Hello streaming PCM",
    });
    const req = await nextSynthesizeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_tts_synthesize",
      outcome: "succeeded",
      ...identityOf(req),
      audio_wav_base64: "UklGRg==",
      content_type: "audio/wav",
      sample_rate: 24000,
      duration_seconds: 1.4,
      model: "kokoro-v1.1-zh",
      voice: "zf_001",
      requested_device: "cpu",
    });
    await expect(synthesis).resolves.toMatchObject({
      audioWavBase64: "UklGRg==",
    });
  });

  it("streams PCM chunks in order and closes cleanly on succeeded", async () => {
    const { gateway, connection, nextStreamCommand } = await connect();
    const startPromise = gateway.streamLocalTts({
      ...target,
      input: "Hello streaming PCM",
      modelId: "moss-tts-nano-100m",
      voice: "Zhiming",
      speed: 1.0,
    });
    const req = await nextStreamCommand();
    expect(req).toMatchObject({
      input: "Hello streaming PCM",
      model_id: "moss-tts-nano-100m",
      voice: "Zhiming",
    });

    await connection.receive({
      type: "local_tts.stream_chunk",
      ...identityOf(req),
      seq: 0,
      sample_rate: 48_000,
      pcm_base64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      model: "moss-tts-nano-100m",
      voice: "Zhiming",
      requested_device: "cpu",
      effective_device: "cpu",
    });

    const started = await startPromise;
    expect(started.sampleRate).toBe(48_000);
    expect(started.model).toBe("moss-tts-nano-100m");
    expect(started.voice).toBe("Zhiming");

    const reader = started.stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Array.from(first.value ?? [])).toEqual([1, 2, 3, 4]);

    await connection.receive({
      type: "local_tts.stream_chunk",
      ...identityOf(req),
      seq: 1,
      sample_rate: 48_000,
      pcm_base64: Buffer.from([5, 6, 7, 8]).toString("base64"),
    });
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(Array.from(second.value ?? [])).toEqual([5, 6, 7, 8]);

    await connection.receive({
      type: "executed",
      kind: "local_tts_stream",
      outcome: "succeeded",
      ...identityOf(req),
      sample_rate: 48_000,
      total_bytes: 8,
      chunk_count: 2,
      duration_seconds: 8 / 96_000,
      model: "moss-tts-nano-100m",
      voice: "Zhiming",
      requested_device: "cpu",
      effective_device: "cpu",
    });
    const end = await reader.read();
    expect(end.done).toBe(true);
  });

  it("propagates stream cancellation to the Computer and handles disconnect mid-stream", async () => {
    const { gateway, connection, nextStreamCommand, nextStreamCancelCommand } =
      await connect();
    const abortController = new AbortController();
    const startPromise = gateway.streamLocalTts({
      ...target,
      input: "Interrupt me",
      signal: abortController.signal,
    });
    const req = await nextStreamCommand();
    await connection.receive({
      type: "local_tts.stream_chunk",
      ...identityOf(req),
      seq: 0,
      sample_rate: 24_000,
      pcm_base64: Buffer.from([9, 10]).toString("base64"),
    });
    const started = await startPromise;
    const reader = started.stream.getReader();
    await reader.read();

    abortController.abort(new Error("barge-in"));
    const cancelFrame = await nextStreamCancelCommand();
    expect(cancelFrame.stream_command_id).toBe(req.command_id);
    await expect(reader.read()).rejects.toThrow("barge-in");

    // A second stream errors when the Computer disconnects mid-stream.
    const start2 = gateway.streamLocalTts({
      ...target,
      input: "Disconnect mid stream",
    });
    const req2 = await nextStreamCommand();
    await connection.receive({
      type: "local_tts.stream_chunk",
      ...identityOf(req2),
      seq: 0,
      sample_rate: 24_000,
      pcm_base64: Buffer.from([1, 2]).toString("base64"),
    });
    const started2 = await start2;
    const reader2 = started2.stream.getReader();
    await reader2.read();
    connection.disconnect();
    await expect(reader2.read()).rejects.toBeInstanceOf(
      LocalComputerOfflineError,
    );
  });

  it("gates context_id on local_tts_stream and local_tts_synthesize behind 0.78.0 for wire backward compatibility", async () => {
    for (const legacyVersion of ["0.74.0", "0.76.0", "0.77.0"]) {
      const legacy = await connect(undefined, legacyVersion);
      const legacyStart = legacy.gateway.streamLocalTts({
        ...target,
        input: "Legacy daemon clause",
        contextId: "sess-1:turn-1",
      });
      const legacyReq = await legacy.nextStreamCommand();
      expect(legacyReq.context_id).toBeUndefined();
      await legacy.connection.receive({
        type: "local_tts.stream_chunk",
        ...identityOf(legacyReq),
        seq: 0,
        sample_rate: 48_000,
        pcm_base64: Buffer.from([1, 2]).toString("base64"),
      });
      await legacy.connection.receive({
        type: "executed",
        kind: "local_tts_stream",
        outcome: "succeeded",
        ...identityOf(legacyReq),
        sample_rate: 48_000,
        total_bytes: 2,
        chunk_count: 1,
        duration_seconds: 2 / 96_000,
        model: "moss-tts-nano-100m",
        voice: "Zhiming",
        requested_device: "cpu",
        effective_device: "cpu",
      });
      const legacyStarted = await legacyStart;
      await legacyStarted.stream.cancel();

      const legacyBatchPromise = legacy.gateway.synthesizeLocalTts({
        ...target,
        input: "Legacy batch clause",
        contextId: "sess-1:batch-1",
      });
      const legacyBatchReq = await legacy.nextSynthesizeCommand();
      expect(legacyBatchReq.context_id).toBeUndefined();
      await legacy.connection.receive({
        type: "executed",
        kind: "local_tts_synthesize",
        outcome: "succeeded",
        ...identityOf(legacyBatchReq),
        audio_wav_base64: Buffer.from([1, 2]).toString("base64"),
        content_type: "audio/wav",
        sample_rate: 24_000,
        duration_seconds: 0.1,
        model: "moss-tts-nano-100m",
        voice: "Zhiming",
        requested_device: "cpu",
        effective_device: "cpu",
      });
      await legacyBatchPromise;
    }

    for (const daemonVersion of ["0.78.0", "dev"]) {
      const modern = await connect(undefined, daemonVersion);
      const modernWelcome = modern.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(
        modernWelcome?.type === "runner.welcome" &&
          modernWelcome.service_features,
      ).toContain("model_invoke_delta");

      const modernStart = modern.gateway.streamLocalTts({
        ...target,
        input: "Modern daemon clause",
        contextId: "sess-1:turn-2",
      });
      const modernReq = await modern.nextStreamCommand();
      expect(modernReq.context_id).toBe("sess-1:turn-2");
      await modern.connection.receive({
        type: "local_tts.stream_chunk",
        ...identityOf(modernReq),
        seq: 0,
        sample_rate: 48_000,
        pcm_base64: Buffer.from([3, 4]).toString("base64"),
      });
      await modern.connection.receive({
        type: "executed",
        kind: "local_tts_stream",
        outcome: "succeeded",
        ...identityOf(modernReq),
        sample_rate: 48_000,
        total_bytes: 2,
        chunk_count: 1,
        duration_seconds: 2 / 96_000,
        model: "moss-tts-nano-100m",
        voice: "Zhiming",
        requested_device: "cpu",
        effective_device: "cpu",
      });
      const modernStarted = await modernStart;
      await modernStarted.stream.cancel();

      const modernBatchPromise = modern.gateway.synthesizeLocalTts({
        ...target,
        input: "Modern batch clause",
        contextId: "sess-1:batch-2",
      });
      const modernBatchReq = await modern.nextSynthesizeCommand();
      expect(modernBatchReq.context_id).toBe("sess-1:batch-2");
      await modern.connection.receive({
        type: "executed",
        kind: "local_tts_synthesize",
        outcome: "succeeded",
        ...identityOf(modernBatchReq),
        audio_wav_base64: Buffer.from([3, 4]).toString("base64"),
        content_type: "audio/wav",
        sample_rate: 24_000,
        duration_seconds: 0.1,
        model: "moss-tts-nano-100m",
        voice: "Zhiming",
        requested_device: "cpu",
        effective_device: "cpu",
      });
      await modernBatchPromise;
    }
  });

  it("enforces bounded chunk backpressure, total max duration timeout, and cleanup when stream send rejects", async () => {
    // 1. Bounded chunk queue cap: slow consumer triggers cancel and stream error.
    const backpressure = await connect(undefined, "0.78.0");
    const bpStart = backpressure.gateway.streamLocalTts({
      ...target,
      input: "Long utterance for slow consumer",
    });
    const bpReq = await backpressure.nextStreamCommand();
    const chunkPayload = Buffer.from([1, 2]).toString("base64");
    for (let seq = 0; seq < LOCAL_TTS_STREAM_MAX_QUEUED_CHUNKS; seq += 1) {
      await backpressure.connection.receive({
        type: "local_tts.stream_chunk",
        ...identityOf(bpReq),
        seq,
        sample_rate: 48_000,
        pcm_base64: chunkPayload,
      });
    }
    const started = await bpStart;
    // Pushing one more chunk while consumer has not read any exceeds the cap.
    await backpressure.connection.receive({
      type: "local_tts.stream_chunk",
      ...identityOf(bpReq),
      seq: LOCAL_TTS_STREAM_MAX_QUEUED_CHUNKS,
      sample_rate: 48_000,
      pcm_base64: chunkPayload,
    });
    const cancels = backpressure.sent.filter(
      (frame): frame is LocalTtsStreamCancel =>
        frame.type === "cancel" && frame.target === "local_tts_stream",
    );
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.stream_command_id).toBe(bpReq.command_id);
    const reader = started.stream.getReader();
    await expect(
      (async () => {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
        }
      })(),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof LocalTtsSynthesizeFailedError &&
        error.code === "LOCAL_TTS_STREAM_BACKPRESSURE",
    );

    // 2. Total stream duration timeout terminates a trickling stream even when idle timer resets.
    vi.useFakeTimers();
    try {
      const trickle = await connect(undefined, "0.78.0");
      const trickleStart = trickle.gateway.streamLocalTts({
        ...target,
        input: "Trickle utterance",
      });
      const trickleReq = await trickle.nextStreamCommand();
      await trickle.connection.receive({
        type: "local_tts.stream_chunk",
        ...identityOf(trickleReq),
        seq: 0,
        sample_rate: 48_000,
        pcm_base64: chunkPayload,
      });
      const trickleStarted = await trickleStart;
      const trickleReader = trickleStarted.stream.getReader();
      await trickleReader.read();

      // Advance in 15s steps (below 30s idle timeout) past max duration.
      const steps = Math.ceil(LOCAL_TTS_STREAM_MAX_DURATION_MS / 15_000);
      for (let step = 1; step < steps; step += 1) {
        await vi.advanceTimersByTimeAsync(15_000);
        await trickle.connection.receive({
          type: "local_tts.stream_chunk",
          ...identityOf(trickleReq),
          seq: step,
          sample_rate: 48_000,
          pcm_base64: chunkPayload,
        });
        await trickleReader.read();
      }
      const nextReadExpectation = expect(
        trickleReader.read(),
      ).rejects.toBeInstanceOf(LocalTtsSynthesizeTimeoutError);
      await vi.advanceTimersByTimeAsync(15_000);
      await nextReadExpectation;
      expect(
        trickle.sent.some(
          (frame) =>
            frame.type === "cancel" &&
            frame.target === "local_tts_stream" &&
            frame.stream_command_id === trickleReq.command_id,
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 3. sendToCurrentRunner rejection cleans up #streamWaiters and timers without unhandledRejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const computerRegistry = createTestLocalComputerRegistry();
      computerRegistry.enroll({ ...target });
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 60_000,
        computerRegistry,
        localSpeech: true,
      });
      let failNextStreamSend = false;
      let capturedStreamCommand: CapabilityLocalTtsStreamExecute | undefined;
      const conn = await gateway.acceptConnection(
        {
          runnerId: target.computerId,
          credentialGeneration: 0,
          tenantOwners: [
            { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
          ],
        },
        {
          type: "runner.hello",
          platform: "linux",
          protocol_version: "2",
          daemon_version: "0.78.0",
          ...currentRunnerIdentity(),
          capabilities: [...CURRENT_RUNNER_CAPABILITIES],
          runner_id: target.computerId,
          display_name: "Studio",
          connection_nonce: "nonce-send-fail",
          sent_at: new Date().toISOString(),
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics(),
          workspace_grants: [],
          agent_runners: [],
          active_operations: [],
        },
        {
          send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
            if (
              failNextStreamSend &&
              envelope.type === "execute" &&
              envelope.kind === "local_tts_stream"
            ) {
              capturedStreamCommand = envelope;
              throw new Error("transport send failed");
            }
          }),
          close: vi.fn(),
        },
      );
      connections.push(conn);
      failNextStreamSend = true;
      await expect(
        gateway.streamLocalTts({
          ...target,
          input: "Send fails",
        }),
      ).rejects.toThrow("transport send failed");
      expect(capturedStreamCommand).toBeDefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("defers cancel:local_tts_stream until execute send finishes and omits cancel when execute send rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const computerRegistry = createTestLocalComputerRegistry();
      computerRegistry.enroll({ ...target });
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 60_000,
        computerRegistry,
        localSpeech: true,
      });

      let holdNextExecute: "resolve" | "reject" | undefined = "resolve";
      let releaseExecuteSend!: () => void;
      let rejectExecuteSend!: (error: Error) => void;
      let executeSendStarted!: () => void;
      let executeStarted = new Promise<void>((resolve) => {
        executeSendStarted = resolve;
      });
      let capturedCommandId: string | undefined;
      const frameOrder: string[] = [];
      const sentCancels: LocalTtsStreamCancel[] = [];

      const conn = await gateway.acceptConnection(
        {
          runnerId: target.computerId,
          credentialGeneration: 0,
          tenantOwners: [
            { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
          ],
        },
        {
          type: "runner.hello",
          platform: "linux",
          protocol_version: "2",
          daemon_version: "0.78.0",
          ...currentRunnerIdentity(),
          capabilities: [...CURRENT_RUNNER_CAPABILITIES],
          runner_id: target.computerId,
          display_name: "Studio",
          connection_nonce: "nonce-cancel-order",
          sent_at: new Date().toISOString(),
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics(),
          workspace_grants: [],
          agent_runners: [],
          active_operations: [],
        },
        {
          send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
            if (
              envelope.type === "execute" &&
              envelope.kind === "local_tts_stream" &&
              holdNextExecute !== undefined
            ) {
              const mode = holdNextExecute;
              holdNextExecute = undefined;
              capturedCommandId = envelope.command_id;
              executeSendStarted();
              await new Promise<void>((resolve, reject) => {
                releaseExecuteSend = resolve;
                rejectExecuteSend = reject;
              });
              if (mode === "resolve") {
                frameOrder.push(`execute:${envelope.command_id}`);
              }
              return;
            }
            if (
              envelope.type === "cancel" &&
              envelope.target === "local_tts_stream"
            ) {
              frameOrder.push(`cancel:${envelope.stream_command_id}`);
              sentCancels.push(envelope);
            }
          }),
          close: vi.fn(),
        },
      );
      connections.push(conn);

      // 1. Abort while execute send is in-flight: cancel waits until execute finishes.
      const abort1 = new AbortController();
      const first = gateway.streamLocalTts({
        ...target,
        input: "Abort during in-flight send",
        signal: abort1.signal,
      });
      await executeStarted;
      const firstCommandId = capturedCommandId!;
      abort1.abort(new Error("aborted while sending"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentCancels).toHaveLength(0);
      expect(frameOrder).toEqual([]);
      expect(unhandled).toEqual([]);

      releaseExecuteSend();
      await expect(first).rejects.toThrow("aborted while sending");
      await vi.waitFor(() => expect(sentCancels).toHaveLength(1));
      expect(sentCancels[0]!.stream_command_id).toBe(firstCommandId);
      expect(frameOrder).toEqual([
        `execute:${firstCommandId}`,
        `cancel:${firstCommandId}`,
      ]);
      expect(unhandled).toEqual([]);

      // 2. Abort while execute send is in-flight and execute send fails: never send cancel.
      holdNextExecute = "reject";
      executeStarted = new Promise<void>((resolve) => {
        executeSendStarted = resolve;
      });
      const abort2 = new AbortController();
      const second = gateway.streamLocalTts({
        ...target,
        input: "Abort before execute send fails",
        signal: abort2.signal,
      });
      await executeStarted;
      abort2.abort(new Error("aborted before transport failure"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentCancels).toHaveLength(1);

      rejectExecuteSend(new Error("socket closed"));
      await expect(second).rejects.toThrow("socket closed");
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentCancels).toHaveLength(1);
      expect(frameOrder).toEqual([
        `execute:${firstCommandId}`,
        `cancel:${firstCommandId}`,
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
