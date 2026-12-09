import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerRuntimeSetupRoutes,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalRuntimeSetupError,
  type LocalComputerManagement,
  type LocalRuntimeSetupCommand,
  type LocalRuntimeSetupStatus,
} from "../../../../src/agent/runner-gateway/local-computer-management.js";

const postPath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/runtime-setup";
const getPath = `${postPath}/codex`;

function createApp(
  runtimeSetup: (
    command: LocalRuntimeSetupCommand,
  ) => Promise<LocalRuntimeSetupStatus>,
) {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      runtimeSetup,
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  registerLocalComputerRuntimeSetupRoutes(app, handlers);
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json(
          { error: { code: error.errorCode, message: error.message } },
          error.status,
        )
      : context.json({ error: { code: "internal" } }, 500),
  );
  return app;
}

describe("Agent Management runtime-setup routes", () => {
  it("validates runtime, action, method, and code before forwarding", async () => {
    const runtimeSetup = vi.fn(
      async (): Promise<LocalRuntimeSetupStatus> => ({
        runtime: "codex",
        phase: "installing",
      }),
    );
    const app = createApp(runtimeSetup);

    for (const body of [
      { runtime: "pi", action: "install" },
      { runtime: "codex", action: "unknown" },
      { runtime: "codex", action: "install", method: "device" },
      { runtime: "codex", action: "install", code: "abc" },
      { runtime: "claude", action: "submit_code", code: "   " },
      { runtime: "claude", action: "submit_code", code: "x".repeat(4097) },
      { runtime: "codex", action: "login", method: "ssh" },
      { runtime: "codex", action: "login", extra: true },
    ]) {
      const response = await app.request(postPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }

    const badRuntimeGet = await app.request(`${postPath}/pi`, {
      method: "GET",
    });
    expect(badRuntimeGet.status).toBe(400);
    expect(runtimeSetup).not.toHaveBeenCalled();

    const validLogin = await app.request(postPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runtime: "codex",
        action: "login",
        method: "device",
      }),
    });
    expect(validLogin.status).toBe(200);
    expect(runtimeSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
        runtime: "codex",
        action: "login",
        method: "device",
      }),
    );

    const validStatus = await app.request(getPath, { method: "GET" });
    expect(validStatus.status).toBe(200);
    expect(runtimeSetup).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtime: "codex",
        action: "status",
      }),
    );
  });

  it("maps management errors to expected HTTP statuses and rejects unsupported methods", async () => {
    const cases: Array<{
      name: string;
      error: Error;
      status: number;
      code: string;
    }> = [
      {
        name: "not found",
        error: new LocalComputerNotFoundError(),
        status: 404,
        code: "local_computer_not_found",
      },
      {
        name: "offline",
        error: new LocalComputerOfflineError(),
        status: 503,
        code: "local_computer_offline",
      },
      {
        name: "capability",
        error: new LocalComputerCapabilityError("upgrade"),
        status: 409,
        code: "runtime_setup_capability_unavailable",
      },
      {
        name: "timeout",
        error: new LocalRuntimeSetupError(
          "RUNTIME_SETUP_TIMEOUT",
          "timed out",
          true,
        ),
        status: 503,
        code: "RUNTIME_SETUP_TIMEOUT",
      },
      {
        name: "failed",
        error: new LocalRuntimeSetupError(
          "RUNTIME_LOGIN_FAILED",
          "rejected",
          true,
        ),
        status: 502,
        code: "RUNTIME_LOGIN_FAILED",
      },
    ];

    for (const tc of cases) {
      const app = createApp(async () => {
        throw tc.error;
      });
      const response = await app.request(getPath, { method: "GET" });
      expect(response.status, tc.name).toBe(tc.status);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code, tc.name).toBe(tc.code);
    }

    const app = createApp(async () => ({ runtime: "codex", phase: "ready" }));
    const deleteRes = await app.request(postPath, { method: "DELETE" });
    expect(deleteRes.status).toBe(405);
  });
});
