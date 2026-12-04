import type {
  AgentToDaemonEnvelope,
  CapabilityDownloadSource,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalComputerCapabilityError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const connect = async (daemonVersion: string) => {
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
      platform: "linux",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: "computer-local",
      display_name: "Lab",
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
  return { gateway, connection, sent };
};

const isDownloadSourceCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityDownloadSource =>
  frame.type === "execute" && frame.kind === "download_source";

const target = {
  computerId: "computer-local",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
  action: "status" as const,
};

describe("Runner Gateway download source", () => {
  it("refuses a Computer before 0.75.0 before sending", async () => {
    const { gateway, sent } = await connect("0.74.0");
    await expect(gateway.downloadSource(target)).rejects.toBeInstanceOf(
      LocalComputerCapabilityError,
    );
    expect(sent.some(isDownloadSourceCommand)).toBe(false);
  });

  it("sends the command to Computer 0.75.0", async () => {
    const { gateway, connection, sent } = await connect("0.75.0");
    const reading = gateway.downloadSource(target);
    await vi.waitFor(() =>
      expect(sent.some(isDownloadSourceCommand)).toBe(true),
    );
    const request = sent.find(isDownloadSourceCommand);
    if (!request) throw new Error("Missing download source command");
    await connection.receive({
      type: "executed",
      kind: "download_source",
      outcome: "succeeded",
      protocol_version: request.protocol_version,
      command_id: request.command_id,
      runner_id: request.runner_id,
      tenant_id: request.tenant_id,
      owner_actor_id: request.owner_actor_id,
      connection_epoch: request.connection_epoch,
      expires_at: request.expires_at,
      action: "status",
      download_source: {
        preference: "auto",
        env_forced: false,
      },
    });
    await expect(reading).resolves.toMatchObject({
      preference: "auto",
      env_forced: false,
    });
  });
});
