import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerTtsRoutes,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import type { LocalComputerManagement } from "../../../../src/agent/runner-gateway/local-computer-management.js";
import type {
  LocalTtsActionAck,
  LocalTtsActionCommand,
  LocalTtsSynthesizeCommand,
  LocalTtsSynthesizeResult,
} from "../../../../src/agent/runner-gateway/runner-local-tts.js";

const actionPath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-tts-actions";
const synthesizePath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-tts-synthesize";
const expiresAt = "2026-12-01T10:00:10.000Z";

const createApp = (
  actOnLocalTts: (command: LocalTtsActionCommand) => Promise<LocalTtsActionAck>,
  synthesizeLocalTts: (
    command: LocalTtsSynthesizeCommand,
  ) => Promise<LocalTtsSynthesizeResult>,
) => {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      actOnLocalTts,
      synthesizeLocalTts,
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  registerLocalComputerTtsRoutes(app, handlers);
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
});
