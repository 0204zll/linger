import type {
  RunnerHello,
  SessionCompacted,
} from "@linger/wire-contracts/runner-gateway/types";
import { describe, expect, it, vi } from "vitest";
import { LocalComputerOfflineError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import type {
  AgentRunnerPlacement,
  RunnerGateway,
  RunnerGatewayConnection,
  RunnerGatewayOptions,
  RunnerSessionCompactUsageEvent,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import { CURRENT_RUNNER_CAPABILITIES } from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

/** One unit at a time, as on a gateway Runtime. */
const compactingHello = (): RunnerHello => ({
  ...hello(),
  capabilities: [...CURRENT_RUNNER_CAPABILITIES],
  runtime_diagnostics: runtimeDiagnostics({ link: "api" }),
});

const target = {
  runnerId: "runner-local",
  agentId: "agent-reviewer",
  executionContextKey: "context-1",
};

const sentCompaction = async (peer: RecordingPeer, sentBefore = 0) => {
  await vi.waitFor(() => {
    expect(peer.sent.length).toBeGreaterThan(sentBefore);
    expect(peer.sent.at(-1)).toMatchObject({
      type: "execute",
      kind: "session_compact",
    });
  });
  const command = peer.sent.at(-1);
  if (command?.type !== "execute" || command?.kind !== "session_compact")
    throw new Error("Missing session.compact");
  return command;
};

const compacted = (
  connection: RunnerGatewayConnection,
  command: { readonly command_id: string; readonly compact_id: string },
  outcome: SessionCompacted["outcome"] = "compacted",
  extra: Partial<
    Pick<SessionCompacted, "model" | "usage" | "usage_entries" | "reason">
  > = {},
) =>
  connection.receive({
    type: "executed",
    kind: "session_compact",
    command_id: command.command_id,
    runner_id: "runner-local",
    compact_id: command.compact_id,
    execution_context_key: "context-1",
    outcome,
    pre_tokens: 120_000,
    duration_ms: 900,
    ...extra,
  });

const connect = async (
  value: RunnerHello = compactingHello(),
  gatewayOptions: Omit<Partial<RunnerGatewayOptions>, "computerRegistry"> = {},
  placement: AgentRunnerPlacement = defaultAgentPlacement(),
): Promise<{
  gateway: RunnerGateway;
  peer: RecordingPeer;
  connection: RunnerGatewayConnection;
}> => {
  const gateway = createTestRunnerGateway({
    createId: sequenceIds(),
    ...gatewayOptions,
  });
  const peer = new RecordingPeer();
  const connection = await acceptReadyConnection(
    gateway,
    peer,
    value,
    placement,
  );
  return { gateway, peer, connection };
};

describe("RunnerGateway session compaction", () => {
  it("sends session.compact and resolves with the Daemon's outcome", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      expect(gateway.supportsSessionCompaction("runner-local", "codex")).toBe(
        true,
      );
      const pending = gateway.compactParkedSession(target, {
        runtimeType: "codex",
        instructions: "Keep task ids",
        signal: new AbortController().signal,
      });
      const command = await sentCompaction(peer);
      expect(command).toEqual({
        type: "execute",
        kind: "session_compact",
        protocol_version: "2",
        command_id: expect.any(String),
        compact_id: expect.any(String),
        runner_id: "runner-local",
        connection_epoch: expect.any(Number),
        agent_id: "agent-reviewer",
        runtime_type: "codex",
        execution_context_key: "context-1",
        instructions: "Keep task ids",
      });
      // An outcome for another compaction is not this one's answer.
      await compacted(connection, { ...command, compact_id: "compact-other" });
      await compacted(connection, command);
      await expect(pending).resolves.toMatchObject({
        outcome: "compacted",
        pre_tokens: 120_000,
      });
      expect(peer.closed).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("answers no_process locally when the Computer cannot compact", async () => {
    const { gateway, peer, connection } = await connect({
      ...hello(),
      runtime_diagnostics: runtimeDiagnostics({
        authenticationRequired: ["codex"],
        ready: [],
      }),
    });
    try {
      expect(gateway.supportsSessionCompaction("runner-local", "codex")).toBe(
        false,
      );
      await expect(
        gateway.compactParkedSession(target, {
          runtimeType: "codex",
          signal: new AbortController().signal,
        }),
      ).resolves.toMatchObject({ outcome: "no_process" });
      expect(
        peer.sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "session_compact",
        ),
      ).toBe(false);
    } finally {
      connection.disconnect();
    }
  });

  it("waits for its turn while other model work fills the endpoint, ahead of background work", async () => {
    const { gateway, peer, connection } = await connect();
    const codex = { computerId: "runner-local", runtimeType: "codex" as const };
    try {
      const running = await gateway.acquireModelCall(
        codex,
        { priority: 70, kind: "wiki", key: "wiki:test" },
        new AbortController().signal,
      );
      const memory = gateway.acquireModelCall(
        codex,
        { priority: 40, kind: "memory", key: "memory:test" },
        new AbortController().signal,
      );
      const pending = gateway.compactParkedSession(target, {
        runtimeType: "codex",
        signal: new AbortController().signal,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        peer.sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "session_compact",
        ),
      ).toBe(false);
      running.release({ outcome: "completed" });
      const command = await sentCompaction(peer);
      let admitted = false;
      void memory.then(() => (admitted = true));
      await compacted(connection, command);
      await expect(pending).resolves.toMatchObject({ outcome: "compacted" });
      (await memory).release({ outcome: "completed" });
      expect(admitted).toBe(true);
    } finally {
      connection.disconnect();
    }
  });

  it("answers no_process when the Computer disconnects while compaction waits", async () => {
    const { gateway, connection } = await connect();
    const running = await gateway.acquireModelCall(
      { computerId: "runner-local", runtimeType: "codex" },
      { priority: 70, kind: "wiki", key: "wiki:test" },
      new AbortController().signal,
    );
    const pending = gateway.compactParkedSession(target, {
      runtimeType: "codex",
      signal: new AbortController().signal,
    });
    connection.disconnect();
    await expect(pending).resolves.toEqual({
      outcome: "no_process",
      reason: "computer_unavailable",
    });
    running.release({ outcome: "lost" });
  });

  it("gates Pi compaction to Computer 0.65.0+ and Antigravity compaction to 0.66.0+, rejecting unready Runtimes", async () => {
    const oldComputer = await connect({
      ...hello(),
      daemon_version: "0.64.0",
      runtimes: ["codex", "claude", "pi", "antigravity"],
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "claude", "pi", "antigravity"],
        link: "api",
      }),
    });
    try {
      expect(
        oldComputer.gateway.supportsSessionCompaction("runner-local", "codex"),
      ).toBe(true);
      expect(
        oldComputer.gateway.supportsSessionCompaction("runner-local", "claude"),
      ).toBe(true);
      expect(
        oldComputer.gateway.supportsSessionCompaction("runner-local", "pi"),
      ).toBe(false);
      expect(
        oldComputer.gateway.supportsSessionCompaction(
          "runner-local",
          "antigravity",
        ),
      ).toBe(false);
      await expect(
        oldComputer.gateway.compactParkedSession(target, {
          runtimeType: "pi",
          signal: new AbortController().signal,
        }),
      ).resolves.toMatchObject({ outcome: "no_process" });
      await expect(
        oldComputer.gateway.compactParkedSession(target, {
          runtimeType: "antigravity",
          signal: new AbortController().signal,
        }),
      ).resolves.toMatchObject({ outcome: "no_process" });
      expect(
        oldComputer.peer.sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "session_compact",
        ),
      ).toBe(false);
    } finally {
      oldComputer.connection.disconnect();
    }

    const piOnlyComputer = await connect({
      ...hello(),
      daemon_version: "0.65.0",
      runtimes: ["codex", "claude", "pi", "antigravity"],
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "claude", "pi", "antigravity"],
        link: "api",
      }),
    });
    try {
      expect(
        piOnlyComputer.gateway.supportsSessionCompaction(
          "runner-local",
          "codex",
        ),
      ).toBe(true);
      expect(
        piOnlyComputer.gateway.supportsSessionCompaction(
          "runner-local",
          "claude",
        ),
      ).toBe(true);
      expect(
        piOnlyComputer.gateway.supportsSessionCompaction("runner-local", "pi"),
      ).toBe(true);
      expect(
        piOnlyComputer.gateway.supportsSessionCompaction(
          "runner-local",
          "antigravity",
        ),
      ).toBe(false);
      await expect(
        piOnlyComputer.gateway.compactParkedSession(target, {
          runtimeType: "antigravity",
          signal: new AbortController().signal,
        }),
      ).resolves.toEqual({
        outcome: "no_process",
        reason: "computer_unavailable",
      });
      expect(
        piOnlyComputer.peer.sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "session_compact",
        ),
      ).toBe(false);
      const pendingPi = piOnlyComputer.gateway.compactParkedSession(target, {
        runtimeType: "pi",
        instructions: "Keep open questions",
        signal: new AbortController().signal,
      });
      const piCommand = await sentCompaction(piOnlyComputer.peer);
      expect(piCommand).toMatchObject({
        type: "execute",
        kind: "session_compact",
        runtime_type: "pi",
        instructions: "Keep open questions",
      });
      await compacted(piOnlyComputer.connection, piCommand);
      await expect(pendingPi).resolves.toMatchObject({
        outcome: "compacted",
        pre_tokens: 120_000,
      });
    } finally {
      piOnlyComputer.connection.disconnect();
    }

    for (const daemonVersion of ["0.66.0", "dev"] as const) {
      const current = await connect({
        ...hello(),
        daemon_version: daemonVersion,
        runtimes: ["codex", "pi", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "pi", "antigravity"],
          link: "api",
        }),
      });
      try {
        expect(
          current.gateway.supportsSessionCompaction("runner-local", "pi"),
        ).toBe(true);
        expect(
          current.gateway.supportsSessionCompaction(
            "runner-local",
            "antigravity",
          ),
        ).toBe(true);
        expect(
          current.gateway.supportsSessionCompaction("runner-local", "claude"),
        ).toBe(false);
        for (const runtimeType of ["pi", "antigravity"] as const) {
          const sentBefore = current.peer.sent.length;
          const pending = current.gateway.compactParkedSession(target, {
            runtimeType,
            instructions: "Keep open questions",
            signal: new AbortController().signal,
          });
          const command = await sentCompaction(current.peer, sentBefore);
          expect(command).toMatchObject({
            type: "execute",
            kind: "session_compact",
            runtime_type: runtimeType,
            execution_context_key: "context-1",
            instructions: "Keep open questions",
          });
          await compacted(current.connection, command);
          await expect(pending).resolves.toMatchObject({
            outcome: "compacted",
            pre_tokens: 120_000,
          });
        }
      } finally {
        current.connection.disconnect();
      }
    }

    const unreadyRuntimes = await connect({
      ...hello(),
      daemon_version: "0.66.0",
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex"],
        link: "api",
      }),
    });
    try {
      expect(
        unreadyRuntimes.gateway.supportsSessionCompaction("runner-local", "pi"),
      ).toBe(false);
      expect(
        unreadyRuntimes.gateway.supportsSessionCompaction(
          "runner-local",
          "antigravity",
        ),
      ).toBe(false);
    } finally {
      unreadyRuntimes.connection.disconnect();
    }
  });

  it("rejects the wait when the Computer disconnects", async () => {
    const { gateway, peer, connection } = await connect();
    const pending = gateway.compactParkedSession(target, {
      runtimeType: "codex",
      signal: new AbortController().signal,
    });
    await sentCompaction(peer);
    connection.disconnect();
    await expect(pending).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("stops waiting on abort without a cancel frame and accounts late receipt usage once before cleanup", async () => {
    const usageEvents: RunnerSessionCompactUsageEvent[] = [];
    const { gateway, peer, connection } = await connect(compactingHello(), {
      onSessionCompactUsage: (event) => usageEvents.push(event),
    });
    try {
      const controller = new AbortController();
      const pending = gateway.compactParkedSession(target, {
        runtimeType: "codex",
        fallbackModel: "gpt-5",
        signal: controller.signal,
      });
      const command = await sentCompaction(peer);
      const sentBeforeAbort = peer.sent.length;
      controller.abort(new Error("new input arrived"));
      await expect(pending).rejects.toThrow("new input arrived");
      expect(peer.sent).toHaveLength(sentBeforeAbort);

      // Late canceled receipt carrying spent tokens still reaches onSessionCompactUsage.
      await compacted(connection, command, "canceled", {
        usage: { input: 45, cache_read: 120, cache_write: 0, output: 14 },
      });
      // Duplicate receipt is ignored.
      await compacted(connection, command, "canceled", {
        usage: { input: 999, cache_read: 0, cache_write: 0, output: 1 },
      });
      expect(usageEvents).toEqual([
        {
          runtimeType: "codex",
          outcome: "canceled",
          model: "gpt-5",
          usage: { input: 45, cache_read: 120, cache_write: 0, output: 14 },
        },
      ]);
      expect(peer.closed).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("releases ModelQueue lease immediately on abort while still accounting late receipt usage", async () => {
    const usageEvents: RunnerSessionCompactUsageEvent[] = [];
    const { gateway, peer, connection } = await connect(compactingHello(), {
      onSessionCompactUsage: (event) => usageEvents.push(event),
    });
    try {
      const controller = new AbortController();
      const compacting = gateway.compactParkedSession(target, {
        runtimeType: "codex",
        fallbackModel: "gpt-5",
        signal: controller.signal,
      });
      const command = await sentCompaction(peer);

      let admitted = false;
      const queuedCall = gateway
        .acquireModelCall(
          { computerId: "runner-local", runtimeType: "codex" },
          { priority: 10, kind: "wiki", key: "wiki:waiting" },
          new AbortController().signal,
        )
        .then((lease) => {
          admitted = true;
          return lease;
        });
      await new Promise((resolve) => setImmediate(resolve));
      expect(admitted).toBe(false);

      controller.abort(new Error("interactive work arrived"));
      await expect(compacting).rejects.toThrow("interactive work arrived");

      const lease = await queuedCall;
      expect(admitted).toBe(true);
      lease.release({ outcome: "completed" });

      // The 1-slot queue opened immediately, yet the late receipt still accounts tokens.
      await compacted(connection, command, "canceled", {
        usage: { input: 60, cache_read: 140, cache_write: 0, output: 20 },
      });
      expect(usageEvents).toEqual([
        {
          runtimeType: "codex",
          outcome: "canceled",
          model: "gpt-5",
          usage: { input: 60, cache_read: 140, cache_write: 0, output: 20 },
        },
      ]);
    } finally {
      connection.disconnect();
    }
  });

  it("accounts usage for compacted, failed, nothing_to_compact, and aborted RemoteRuntimeProvider sessions", async () => {
    const usageEvents: RunnerSessionCompactUsageEvent[] = [];
    const { gateway, peer, connection } = await connect(
      {
        ...compactingHello(),
        runtimes: ["claude"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["claude"],
          link: "api",
        }),
      },
      { onSessionCompactUsage: (event) => usageEvents.push(event) },
      defaultAgentPlacement({
        runtime: { type: "claude" },
      }),
    );
    try {
      const provider = new RemoteCodexProvider({
        dispatcher: gateway,
        target: {
          tenantId: "tenant-acme",
          runnerId: "runner-local",
          agentId: "agent-reviewer",
          executionContextKey: "context-1",
          runtimeInstanceId: "runtime-1",
          workspaceGrantId: "grant-repo",
          contextViewRef: { view_digest: "a".repeat(64) },
        },
        runtime: { type: "claude", model: "claude-opus-4-6" },
        contextRunResources: {
          async resolve() {
            return { mcp_servers: [] };
          },
          currentContextViewRef: () => ({ view_digest: "a".repeat(64) }),
        },
      });
      const session = {
        provider: "claude" as const,
        sessionId: "sess-1",
        lingerMaterialized: true,
      };

      // 1. Completed compaction with multi-model entries.
      const firstPromise = provider.compactSession!(session, {
        signal: new AbortController().signal,
      });
      const cmd1 = await sentCompaction(peer, 0);
      await compacted(connection, cmd1, "compacted", {
        model: "claude-opus-4-6",
        usage: { input: 100, cache_read: 300, cache_write: 20, output: 40 },
        usage_entries: [
          {
            model: "claude-haiku-4-5",
            input: 20,
            cache_read: 50,
            cache_write: 0,
            output: 10,
          },
          {
            model: "claude-opus-4-6",
            input: 80,
            cache_read: 250,
            cache_write: 20,
            output: 30,
          },
        ],
      });
      await expect(firstPromise).resolves.toEqual({
        status: "compacted",
        preTokens: 120_000,
      });

      // 2. nothing_to_compact with no usage does not emit; with usage emits once.
      const secondPromise = provider.compactSession!(session, {
        signal: new AbortController().signal,
      });
      const cmd2 = await sentCompaction(peer, peer.sent.length);
      await compacted(connection, cmd2, "nothing_to_compact");
      await expect(secondPromise).resolves.toEqual({
        status: "nothing_to_compact",
      });

      const thirdPromise = provider.compactSession!(session, {
        signal: new AbortController().signal,
      });
      const cmd3 = await sentCompaction(peer, peer.sent.length);
      await compacted(connection, cmd3, "nothing_to_compact", {
        usage: { input: 15, cache_read: 40, cache_write: 0, output: 5 },
      });
      await expect(thirdPromise).resolves.toEqual({
        status: "nothing_to_compact",
      });

      // 3. Aborted wait followed by late failed receipt uses fallbackModel from runtime config.
      const abortController = new AbortController();
      const fourthPromise = provider.compactSession!(session, {
        signal: abortController.signal,
      });
      const cmd4 = await sentCompaction(peer, peer.sent.length);
      abortController.abort(new Error("input arrived"));
      await expect(fourthPromise).rejects.toThrow("input arrived");
      await compacted(connection, cmd4, "failed", {
        reason: "compaction failed mid-flight",
        usage: { input: 25, cache_read: 60, cache_write: 0, output: 8 },
      });

      expect(usageEvents).toEqual([
        {
          runtimeType: "claude",
          outcome: "compacted",
          model: "claude-opus-4-6",
          usage: { input: 100, cache_read: 300, cache_write: 20, output: 40 },
          usageEntries: [
            {
              model: "claude-haiku-4-5",
              input: 20,
              cache_read: 50,
              cache_write: 0,
              output: 10,
            },
            {
              model: "claude-opus-4-6",
              input: 80,
              cache_read: 250,
              cache_write: 20,
              output: 30,
            },
          ],
        },
        {
          runtimeType: "claude",
          outcome: "nothing_to_compact",
          model: "claude-opus-4-6",
          usage: { input: 15, cache_read: 40, cache_write: 0, output: 5 },
        },
        {
          runtimeType: "claude",
          outcome: "failed",
          model: "claude-opus-4-6",
          usage: { input: 25, cache_read: 60, cache_write: 0, output: 8 },
        },
      ]);
    } finally {
      connection.disconnect();
    }
  });

  it("cleans up aborted compaction entries when reply grace expires without a receipt", async () => {
    vi.useFakeTimers();
    try {
      const usageEvents: RunnerSessionCompactUsageEvent[] = [];
      const { gateway, peer, connection } = await connect(compactingHello(), {
        onSessionCompactUsage: (event) => usageEvents.push(event),
        heartbeatIntervalMs: 120_000,
      });
      try {
        const controller = new AbortController();
        const pending = gateway.compactParkedSession(target, {
          runtimeType: "codex",
          fallbackModel: "gpt-5",
          signal: controller.signal,
        });
        const command = await sentCompaction(peer);
        controller.abort(new Error("aborted"));
        await expect(pending).rejects.toThrow("aborted");

        await vi.advanceTimersByTimeAsync(30_001);

        // Receipt arriving after the bounded reply-grace window is ignored.
        await compacted(connection, command, "canceled", {
          usage: { input: 10, cache_read: 0, cache_write: 0, output: 5 },
        });
        expect(usageEvents).toEqual([]);
      } finally {
        connection.disconnect();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
