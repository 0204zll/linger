import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentManagerApplicationOptions } from "../../../src/agent/executor/application.js";
import {
  bootstrapAgentManager,
  type AgentManagerApplication,
  type BootstrapAgentManagerOptions,
} from "../../../src/agent/bootstrap/bootstrap-agent-manager.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

const harness = vi.hoisted(() => ({
  log: vi.fn(),
  options: undefined as AgentManagerApplicationOptions | undefined,
}));
vi.mock("../../../src/agent/observability/agent-log.js", async (original) => ({
  ...(await original<object>()),
  createAgentLogger: () => ({ log: harness.log }),
}));
vi.mock("../../../src/agent/executor/application.js", async (original) => ({
  ...(await original<object>()),
  createAgentManagerApplication: (options: AgentManagerApplicationOptions) => {
    harness.options = options;
    return {
      agentManager: { updateAgent: vi.fn(), close: async () => undefined },
      refreshRuntimeState: async () => undefined,
      refreshRuntimeContext: async () => true,
      closeRuntimeHosts: async () => undefined,
    };
  },
}));
vi.mock(
  "../../../src/agent/executor/http/agent-manager-http-server.js",
  async (original) => ({
    ...(await original<object>()),
    createAgentManagerHttpServer: () => ({
      start: async () => ({ host: "127.0.0.1", port: 0 }),
      drain: async () => undefined,
      close: async () => undefined,
    }),
  }),
);

let application: AgentManagerApplication | undefined;
let root: string;
const bootstrap = (
  options: Pick<
    BootstrapAgentManagerOptions,
    "modelCall" | "disableMemoryMaintenance"
  > = {},
) =>
  bootstrapAgentManager({
    ...options,
    contextHostRoot: path.join(root, "context-host"),
    roomBaseUrl: "http://teamhub.invalid",
    serviceToken: "test-token",
    inboundServiceToken: "test-token",
    runtimeStateClient: createTeamHubRuntimeStateClientFake(),
  });
beforeEach(async () => {
  harness.log.mockClear();
  harness.options = undefined;
  root = await mkdtemp(path.join(os.tmpdir(), "another-me-features-"));
});
afterEach(async () => {
  await application?.close();
  application = undefined;
  await rm(root, { recursive: true, force: true });
});

describe("Another Me bootstrap features", () => {
  it("assembles proactive review and reply rhythm", async () => {
    application = await bootstrap();
    expect(harness.options?.proactive).toBeDefined();
    expect(harness.options?.replyRhythm).toEqual({});
  });

  it("reports a missing model gateway", async () => {
    application = await bootstrap();
    expect(harness.log).toHaveBeenCalledWith(
      "info",
      "agent_memory.maintenance_unavailable",
      { reason: "gateway_not_configured" },
    );
  });

  it.each([
    [undefined, true],
    [false, true],
    [true, false],
  ] as const)(
    "honors disableMemoryMaintenance=%s",
    async (disableMemoryMaintenance, enabled) => {
      const modelCall = {
        call: vi.fn(),
        text: vi.fn(),
        workspace: vi.fn(),
        chain: vi.fn(),
        close: vi.fn(),
      };
      application = await bootstrap({ modelCall, disableMemoryMaintenance });
      expect(harness.options?.agentMemoryMaintenance).toEqual(
        enabled ? { modelCall } : undefined,
      );
      if (!enabled) {
        expect(harness.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.maintenance_unavailable",
          { reason: "disabled_by_config" },
        );
      }
    },
  );
});
