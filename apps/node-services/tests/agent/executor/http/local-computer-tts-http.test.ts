import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerTtsRoutes,
  registerLocalTtsStreamRoute,
  registerLocalTtsSynthesizeRoute,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import type { LocalComputerManagement } from "../../../../src/agent/runner-gateway/local-computer-management.js";
import {
  LocalTtsSynthesizeFailedError,
  type LocalTtsActionAck,
  type LocalTtsActionCommand,
  type LocalTtsStreamCommand,
  type LocalTtsStreamStart,
  type LocalTtsSynthesizeCommand,
  type LocalTtsSynthesizeResult,
} from "../../../../src/agent/runner-gateway/runner-local-tts.js";

const actionPath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-tts-actions";
const synthesizePath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-tts-synthesize";
const internalSynthesizePath = "/internal/v1/voice/local-tts/synthesize";
const internalStreamPath = "/internal/v1/voice/local-tts/stream";
const expiresAt = "2026-12-01T10:00:10.000Z";

const createApp = (
  actOnLocalTts: (command: LocalTtsActionCommand) => Promise<LocalTtsActionAck>,
  synthesizeLocalTts: (
    command: LocalTtsSynthesizeCommand,
  ) => Promise<LocalTtsSynthesizeResult>,
  streamLocalTts?: (
    command: LocalTtsStreamCommand,
  ) => Promise<LocalTtsStreamStart>,
) => {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      actOnLocalTts,
      synthesizeLocalTts,
      ...(streamLocalTts ? { streamLocalTts } : {}),
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  registerLocalComputerTtsRoutes(app, handlers);
  registerLocalTtsSynthesizeRoute(app, handlers);
  registerLocalTtsStreamRoute(app, handlers);
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json({ code: error.errorCode }, error.status)
      : context.json({ code: "internal" }, 500),
  );
  return app;
};

describe("Agent Management local-tts routes", () => {
  it("enforces unified voice ID pattern, 4096-rune input cap, and 1000-rune instructions cap", async () => {
    const act = vi.fn(
      async (): Promise<LocalTtsActionAck> => ({ outcome: "accepted" }),
    );
    const synthesize = vi.fn(
      async (): Promise<LocalTtsSynthesizeResult> => ({
        audioWavBase64: "UklGRg==",
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 0.5,
        model: "kokoro-v1.1-zh",
        voice: "zf_001",
        requestedDevice: "cpu",
        effectiveDevice: "cpu",
      }),
    );
    const app = createApp(act, synthesize);

    // Rejects browser System voice with spaces on both actions and synthesize.
    const badActionVoice = await app.request(actionPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-1",
        action: "configure",
        voice: "Google US English",
        expires_at: expiresAt,
      }),
    });
    expect(badActionVoice.status).toBe(400);

    const badSynthVoice = await app.request(synthesizePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: "Hello",
        voice: "Google US English",
      }),
    });
    expect(badSynthVoice.status).toBe(400);

    // Rejects input > 4096 code points and instructions > 1000 code points.
    const tooLongInput = await app.request(synthesizePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: "a".repeat(4097),
      }),
    });
    expect(tooLongInput.status).toBe(400);

    const tooLongInstructions = await app.request(synthesizePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: "Hello",
        instructions: "b".repeat(1001),
      }),
    });
    expect(tooLongInstructions.status).toBe(400);

    expect(act).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();

    // Accepts exact 4096-rune input, 1000-rune instructions, and valid colon/dot voice ID.
    const okSynth = await app.request(synthesizePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: "\u4f60".repeat(4096),
        instructions: "\u597d".repeat(1000),
        voice: "vendor:voice.v1-a_1",
      }),
    });
    expect(okSynth.status).toBe(200);
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it("relays internal voice-runtime local-tts synthesize requests and validates identity fields", async () => {
    const act = vi.fn(
      async (): Promise<LocalTtsActionAck> => ({ outcome: "accepted" }),
    );
    const synthesize = vi.fn(
      async (): Promise<LocalTtsSynthesizeResult> => ({
        audioWavBase64: "UklGRg==",
        contentType: "audio/wav",
        sampleRate: 48_000,
        durationSeconds: 0.4,
        model: "moss-tts-nano-100m",
        voice: "default",
        requestedDevice: "cpu",
        effectiveDevice: "cpu",
      }),
    );
    const app = createApp(act, synthesize);

    const missingIdentity = await app.request(internalSynthesizePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        input: "Hello from voice runtime",
      }),
    });
    expect(missingIdentity.status).toBe(400);
    expect(synthesize).not.toHaveBeenCalled();

    const okInternal = await app.request(internalSynthesizePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        computer_id: "computer-1",
        input: "Hello from voice runtime",
        model_id: "moss-tts-nano-100m",
        speed: 1.1,
        use_gpu: false,
      }),
    });
    expect(okInternal.status).toBe(200);
    expect(synthesize).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
        input: "Hello from voice runtime",
        modelId: "moss-tts-nano-100m",
        speed: 1.1,
        useGpu: false,
      }),
    );
    const body = (await okInternal.json()) as {
      audio_wav_base64: string;
      sample_rate: number;
      model: string;
    };
    expect(body.audio_wav_base64).toBe("UklGRg==");
    expect(body.sample_rate).toBe(48_000);
    expect(body.model).toBe("moss-tts-nano-100m");
  });

  it("streams raw PCM bytes and maps unsupported errors to HTTP 501", async () => {
    const act = vi.fn(
      async (): Promise<LocalTtsActionAck> => ({ outcome: "accepted" }),
    );
    const synthesize = vi.fn(
      async (): Promise<LocalTtsSynthesizeResult> => ({
        audioWavBase64: "UklGRg==",
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 0.4,
        model: "kokoro-v1.1-zh",
        voice: "zf_001",
        requestedDevice: "cpu",
      }),
    );
    const stream = vi.fn(
      async (command: LocalTtsStreamCommand): Promise<LocalTtsStreamStart> => {
        if (command.input === "unsupported") {
          throw new LocalTtsSynthesizeFailedError(
            "LOCAL_TTS_STREAM_UNSUPPORTED",
            "streaming not available",
            false,
          );
        }
        return {
          sampleRate: 48_000,
          model: "moss-tts-nano-100m",
          voice: "Zhiming",
          requestedDevice: "cpu",
          effectiveDevice: "cpu",
          cancel: () => undefined,
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              controller.enqueue(new Uint8Array([5, 6, 7, 8]));
              controller.close();
            },
          }),
        };
      },
    );
    const app = createApp(act, synthesize, stream);

    const okRes = await app.request(internalStreamPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        computer_id: "computer-1",
        input: "Stream me",
        model_id: "moss-tts-nano-100m",
        voice: "Zhiming",
        context_id: "session-1:turn-7",
      }),
    });
    expect(okRes.status).toBe(200);
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        input: "Stream me",
        modelId: "moss-tts-nano-100m",
        voice: "Zhiming",
        contextId: "session-1:turn-7",
      }),
    );
    expect(okRes.headers.get("content-type")).toBe("audio/pcm");
    expect(okRes.headers.get("x-audio-sample-rate")).toBe("48000");
    expect(okRes.headers.get("x-tts-model")).toBe("moss-tts-nano-100m");
    expect(okRes.headers.get("x-tts-voice")).toBe("Zhiming");
    const bytes = new Uint8Array(await okRes.arrayBuffer());
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const badContextRes = await app.request(internalStreamPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        computer_id: "computer-1",
        input: "Stream me",
        context_id: "x".repeat(129),
      }),
    });
    expect(badContextRes.status).toBe(400);

    const unsupportedRes = await app.request(internalStreamPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        computer_id: "computer-1",
        input: "unsupported",
      }),
    });
    expect(unsupportedRes.status).toBe(501);
  });

  it("percent-encodes non-ASCII x-tts-voice headers and cancels started streams if response construction fails", async () => {
    const act = vi.fn(
      async (): Promise<LocalTtsActionAck> => ({ outcome: "accepted" }),
    );
    const synthesize = vi.fn(
      async (): Promise<LocalTtsSynthesizeResult> => ({
        audioWavBase64: "UklGRg==",
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 0.4,
        model: "moss-tts-nano-100m",
        voice: "default",
        requestedDevice: "cpu",
      }),
    );
    const unicodeCancel = vi.fn();
    const failingCancel = vi.fn();
    const stream = vi.fn(
      async (command: LocalTtsStreamCommand): Promise<LocalTtsStreamStart> => {
        if (command.input === "fail-response") {
          const broken: LocalTtsStreamStart = {
            sampleRate: 24_000,
            model: "moss-tts-nano-100m",
            voice: "Junhao",
            requestedDevice: "cpu",
            cancel: failingCancel,
            get stream(): ReadableStream<Uint8Array> {
              throw new Error("response build failure");
            },
          };
          return broken;
        }
        return {
          sampleRate: 24_000,
          model: "moss-tts-nano-100m",
          voice: "Tingting (\u4e2d\u6587) \u00e9",
          requestedDevice: "cpu",
          effectiveDevice: "cpu",
          cancel: unicodeCancel,
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.close();
            },
          }),
        };
      },
    );
    const app = createApp(act, synthesize, stream);

    const unicodeRes = await app.request(internalStreamPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        computer_id: "computer-1",
        input: "Unicode voice test",
        model_id: "moss-tts-nano-100m",
      }),
    });
    expect(unicodeRes.status).toBe(200);
    expect(unicodeRes.headers.get("x-tts-voice")).toBe(
      `Tingting (${encodeURIComponent("\u4e2d\u6587")}) ${encodeURIComponent("\u00e9")}`,
    );
    expect(unicodeCancel).not.toHaveBeenCalled();

    const failRes = await app.request(internalStreamPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        computer_id: "computer-1",
        input: "fail-response",
        model_id: "moss-tts-nano-100m",
      }),
    });
    expect(failRes.status).toBe(500);
    expect(failingCancel).toHaveBeenCalledTimes(1);
  });
});
