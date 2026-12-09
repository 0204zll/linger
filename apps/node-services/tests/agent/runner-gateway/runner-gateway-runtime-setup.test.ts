import type {
  AgentToDaemonEnvelope,
  CapabilityRuntimeSetup,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalRuntimeSetupError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
  vi.useRealTimers();
});

const connect = async (daemonVersion = "dev") => {
  const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
  const sent: AgentToDaemonEnvelope[] = [];
  const connection = await gateway.acceptConnection(
    {
      runnerId: "computer-local",
      credentialGeneration: 0,
      tenantOwners: [{ tenantId: "tenant-1", ownerActorId: "actor-1" }],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: "computer-local",
      display_name: "Alice's Mac",
      connection_nonce: "nonce-1",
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
      close: vi.fn(),
    },
  );
  connections.push(connection);

  const command = async (): Promise<CapabilityRuntimeSetup> => {
    await vi.waitFor(() =>
      expect(
        sent.some(
          (frame) => frame.type === "execute" && frame.kind === "runtime_setup",
        ),
      ).toBe(true),
    );
    const value = [...sent]
      .reverse()
      .find((item) => item.type === "execute" && item.kind === "runtime_setup");
    if (!value || value.type !== "execute" || value.kind !== "runtime_setup") {
      throw new Error("missing runtime_setup command");
    }
    return value;
  };

  return { gateway, connection, sent, command };
};

describe("Runner Gateway runtime setup", () => {
  it("forwards runtime_setup install and login commands and resolves succeeded outcomes", async () => {
    const { gateway, connection, command } = await connect("0.79.0");

    const pending = gateway.runtimeSetup({
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
      computerId: "computer-local",
      runtime: "codex",
      action: "login",
    });

    const frame = await command();
    expect(frame.runtime).toBe("codex");
    expect(frame.action).toBe("login");

    await connection.receive({
      type: "executed",
      kind: "runtime_setup",
      protocol_version: "2",
      command_id: frame.command_id,
      runner_id: frame.runner_id,
      tenant_id: frame.tenant_id,
      owner_actor_id: frame.owner_actor_id,
      connection_epoch: frame.connection_epoch,
      expires_at: frame.expires_at,
      runtime: "codex",
      action: "login",
      outcome: "succeeded",
      status: {
        runtime: "codex",
        phase: "awaiting_oauth",
        auth_url: "https://auth.openai.com/codex/device",
        user_code: "ABCD-EFGH",
      },
    });

    await expect(pending).resolves.toEqual({
      runtime: "codex",
      phase: "awaiting_oauth",
      auth_url: "https://auth.openai.com/codex/device",
      user_code: "ABCD-EFGH",
    });

    const updatePromise = gateway.runtimeSetup({
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
      computerId: "computer-local",
      runtime: "codex",
      action: "update",
    });
    const updateFrame = await command();
    expect(updateFrame.action).toBe("update");
    await connection.receive({
      type: "executed",
      kind: "runtime_setup",
      protocol_version: "2",
      command_id: updateFrame.command_id,
      runner_id: updateFrame.runner_id,
      tenant_id: updateFrame.tenant_id,
      owner_actor_id: updateFrame.owner_actor_id,
      connection_epoch: updateFrame.connection_epoch,
      expires_at: updateFrame.expires_at,
      runtime: "codex",
      action: "update",
      outcome: "succeeded",
      status: { runtime: "codex", phase: "installing" },
    });
    await expect(updatePromise).resolves.toEqual({
      runtime: "codex",
      phase: "installing",
    });
  });

  it("maps failed outcomes to LocalRuntimeSetupError and forwards submit_code", async () => {
    const { gateway, connection, command } = await connect("dev");

    const pending = gateway.runtimeSetup({
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
      computerId: "computer-local",
      runtime: "claude",
      action: "submit_code",
      code: "oauth-code-123",
    });

    const frame = await command();
    expect(frame.code).toBe("oauth-code-123");
    await connection.receive({
      type: "executed",
      kind: "runtime_setup",
      protocol_version: "2",
      command_id: frame.command_id,
      runner_id: frame.runner_id,
      tenant_id: frame.tenant_id,
      owner_actor_id: frame.owner_actor_id,
      connection_epoch: frame.connection_epoch,
      expires_at: frame.expires_at,
      runtime: "claude",
      action: "submit_code",
      outcome: "failed",
      error: {
        code: "RUNTIME_LOGIN_FAILED",
        message: "Sign-in is not waiting for an authorization code",
        retryable: true,
      },
    });

    await expect(pending).rejects.toMatchObject({
      name: LocalRuntimeSetupError.name,
      code: "RUNTIME_LOGIN_FAILED",
      message: "Sign-in is not waiting for an authorization code",
      retryable: true,
    });
  });

  it("refuses older Daemons below 0.79.0 without sending a frame", async () => {
    const { gateway, sent } = await connect("0.78.0");

    await expect(
      gateway.runtimeSetup({
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-local",
        runtime: "claude",
        action: "install",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);

    expect(
      sent.some(
        (frame) => frame.type === "execute" && frame.kind === "runtime_setup",
      ),
    ).toBe(false);
  });

  it("rejects mismatched owner and fails pending waiters on disconnect", async () => {
    const { gateway, connection, command } = await connect("dev");

    await expect(
      gateway.runtimeSetup({
        tenantId: "tenant-1",
        ownerActorId: "other-actor",
        computerId: "computer-local",
        runtime: "claude",
        action: "status",
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    const pending = gateway.runtimeSetup({
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
      computerId: "computer-local",
      runtime: "claude",
      action: "install",
    });
    await command();
    connection.disconnect();

    await expect(pending).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });
});
