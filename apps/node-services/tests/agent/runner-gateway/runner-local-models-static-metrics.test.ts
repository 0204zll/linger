import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentToDaemonEnvelope,
  CapabilityLocalModelsStaticMetrics,
  LocalModelStaticMetricsLogRow,
  LocalModelsStaticMetricsSnapshot,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseAgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import {
  getAgentRequestLogCacheKeys,
  parseAgentModelRequests,
  readAllAgentModelRequests,
  resetAgentRequestLogCache,
  type ParsedAgentModelRequest,
} from "../../../src/agent/runner-gateway/local-models-agent-log-reader.js";
import {
  attributeModelRows,
  buildEngineRowIndex,
  buildModelsStaticMetricsResponse,
  buildRequestMatchCandidate,
  collectConfirmedKeysByModel,
  isLocalLibraryModelRef,
  matchInstalledModelForRaw,
  matchMessageToRequest,
  type RequestMatchCandidate,
} from "../../../src/agent/runner-gateway/local-models-metrics-projection.js";

const tempDirs: string[] = [];
const connections: RunnerGatewayConnection[] = [];

afterEach(async () => {
  resetAgentRequestLogCache();
  for (const connection of connections.splice(0)) {
    connection.disconnect();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createHello(
  daemonVersion = "0.81.0",
  runnerId = "computer_01",
): RunnerHello {
  return {
    type: "runner.hello",
    platform: "darwin",
    protocol_version: "2",
    daemon_version: daemonVersion,
    ...currentRunnerIdentity(),
    capabilities: [...CURRENT_RUNNER_CAPABILITIES],
    runner_id: runnerId,
    display_name: "Mac",
    connection_nonce: "nonce-1",
    sent_at: new Date().toISOString(),
    runtimes: ["codex"],
    runtime_diagnostics: runtimeDiagnostics(),
    workspace_grants: [],
    agent_runners: [],
    active_operations: [],
  };
}

describe("parseAgentModelRequests", () => {
  it("filters <=1 token warmups and backfills latest renamed agentName without exposing TeamHub actor_id", () => {
    const ndjson = [
      JSON.stringify({
        event: "agent.model_request",
        time: "2026-12-22T08:00:00.000Z",
        agentId: "agent_a",
        agentName: "Old Name",
        contextKey: '["meta","agent_a","room","room_alpha"]',
        contextKind: "meta",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        started_at_unix_ms: 1700000000000,
        first_item_ms: 1200,
        duration_ms: 4200,
        responded_at_unix_ms: 1700000004200,
        usage_cache_read: 4000,
        usage_input: 500,
        usage_output: 120,
      }),
      JSON.stringify({
        event: "agent.model_request",
        time: "2026-12-22T08:01:00.000Z",
        agentId: "agent_a",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        responded_at_unix_ms: 1700000060000,
        usage_input: 20,
        usage_output: 1,
      }),
      JSON.stringify({
        event: "agent.identity.updated",
        agentName: "Renamed Agent",
      }),
    ].join("\n");

    const rows = parseAgentModelRequests(ndjson, "agent_fallback");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agentId: "agent_a",
      agentName: "Renamed Agent",
      roomId: "room_alpha",
      contextKind: "meta",
      source: "chat",
      promptTotal: 4500,
      usageInput: 500,
      usageOutput: 120,
      contextUsedTokens: 4620,
    });
  });

  it("prefers server obj.time over skewed client timestamps so causal matching stays in server clock domain", () => {
    const serverTs = Date.parse("2026-12-22T08:00:10.000Z");
    const ndjson = JSON.stringify({
      event: "agent.model_request",
      time: "2026-12-22T08:00:10.000Z",
      agentId: "agent_a",
      contextKey: '["meta","agent_a","room","room_skew"]',
      contextKind: "meta",
      model: "localmodels-lib-qwen35-9b/qwen35-9b",
      // Client laptop clock is +5 minutes ahead of server clock.
      started_at_unix_ms: serverTs + 300_000,
      responded_at_unix_ms: serverTs + 304_000,
      first_item_ms: 1000,
      duration_ms: 4000,
      usage_cache_read: 1000,
      usage_input: 200,
      usage_output: 80,
    });
    const rows = parseAgentModelRequests(ndjson, "agent_a");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.timestampMs).toBe(serverTs);
    expect(rows[0]!.startedAtMs).toBe(serverTs - 4000);

    const candidate = buildRequestMatchCandidate(rows[0]!, [], new Map());
    const matched = matchMessageToRequest([candidate], {
      roomId: "room_skew",
      agentId: "agent_a",
      messageCreatedAtMs: serverTs + 500,
    });
    expect(matched).not.toBeNull();
    expect(matched?.timestampMs).toBe(serverTs);
  });
});

describe("isLocalLibraryModelRef & matchInstalledModelForRaw", () => {
  it("accepts managed local models and strictly rejects BYOK, cloud substring collisions, and cross-quant stealing", () => {
    const installed = [
      {
        id: "qwen35-9b:Q4_K_M",
        catalog_id: "qwen35-9b-gsq",
        pi_model: "localmodels-lib-qwen35-9b-q4km/qwen35-9b",
        display_name: "Qwen3.5 9B",
      },
      {
        id: "qwen35-9b:Q8_0",
        catalog_id: "qwen35-9b-gsq",
        pi_model: "localmodels-lib-qwen35-9b-q8/qwen35-9b",
        display_name: "Qwen3.5 9B",
      },
    ];
    expect(
      isLocalLibraryModelRef(
        "localmodels-lib-qwen35-9b-q4km/qwen35-9b",
        installed,
      ),
    ).toBe(true);
    expect(
      isLocalLibraryModelRef(
        "localmodels-library/localmodels-lib-qwen35-9b-q4km/qwen35-9b",
        installed,
      ),
    ).toBe(true);
    expect(
      isLocalLibraryModelRef("localmodels/localmodels-agent", installed),
    ).toBe(true);
    expect(isLocalLibraryModelRef("localmodels-byok/gpt-4.1", installed)).toBe(
      false,
    );
    expect(
      isLocalLibraryModelRef("localmodels/localmodels-byok", installed),
    ).toBe(false);
    expect(isLocalLibraryModelRef("anthropic/claude-sonnet-4", installed)).toBe(
      false,
    );
    expect(
      isLocalLibraryModelRef("openrouter/qwen/qwen35-9b-gsq", installed),
    ).toBe(false);
    expect(
      matchInstalledModelForRaw("openrouter/qwen/qwen35-9b-gsq", installed),
    ).toBeNull();
    expect(
      matchInstalledModelForRaw(
        "localmodels-lib-qwen35-9b-q8/qwen35-9b",
        installed,
      )?.id,
    ).toBe("qwen35-9b:Q8_0");
  });
});

describe("attributeModelRows", () => {
  it("attributes matched Agent rows once and keeps system/unmatched rows strictly null", () => {
    const recentRows: LocalModelStaticMetricsLogRow[] = [
      {
        prompt_tokens: 9000,
        read_tokens: 9000,
        ttft_ms: 8000,
        prefill_tok_per_sec: 1125,
        gen_tokens: 95,
        gen_tok_per_sec: 27.1,
      },
      {
        prompt_tokens: 4500,
        read_tokens: 500,
        ttft_ms: 1200,
        prefill_tok_per_sec: 416.7,
        gen_tokens: 120,
        gen_tok_per_sec: 25.0,
      },
      {
        prompt_tokens: 4624,
        read_tokens: 124,
        ttft_ms: 400,
        prefill_tok_per_sec: 310.0,
        gen_tokens: 80,
        gen_tok_per_sec: 25.0,
      },
    ];

    const events: ParsedAgentModelRequest[] = [
      {
        runId: "run_1",
        sequence: 1,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000000000,
        firstItemMs: 1200,
        durationMs: 6000,
        timestampMs: 1700000006000,
        usageInput: 500,
        usageCacheRead: 4000,
        usageOutput: 120,
        promptTotal: 4500,
        contextUsedTokens: 4620,
        agentId: "agent_a",
        agentName: "Linger",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      {
        runId: "run_2",
        sequence: 2,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000010000,
        firstItemMs: 400,
        durationMs: 3600,
        timestampMs: 1700000013600,
        usageInput: 120,
        usageCacheRead: 4500,
        usageOutput: 80,
        promptTotal: 4620,
        contextUsedTokens: 4700,
        agentId: "agent_b",
        agentName: "Researcher",
        roomId: "room_2",
        contextKind: "meta",
        source: "chat",
      },
    ];

    const attributed = attributeModelRows(recentRows, events, true);
    expect(attributed).toHaveLength(3);
    expect(attributed[0]!.attribution).toEqual({
      agentId: null,
      agentName: null,
    });
    expect(attributed[1]!.attribution).toEqual({
      agentId: "agent_a",
      agentName: "Linger",
    });
    expect(attributed[2]!.attribution).toEqual({
      agentId: "agent_b",
      agentName: "Researcher",
    });
  });
});

describe("matchMessageToRequest", () => {
  const baseCandidate: RequestMatchCandidate = {
    timestampMs: 1700000010000,
    startedAtMs: 1700000005000,
    roomId: "room_target",
    agentId: "agent_a",
    agentName: "Linger",
    source: "chat",
    engineMatched: true,
    ttftMs: 1400,
    metrics: {
      model_id: "qwen35-9b",
      model_name: "Qwen3.5 9B",
      generation_speed: 25.4,
      ttft_seconds: 1.4,
      prefill_speed: 320.5,
      context_fill_pct: 18,
      context_used_tokens: 5800,
      context_window: 32768,
      prompt_tokens: 5600,
      read_tokens: 400,
    },
  };

  it("isolates by room and agent, rejects future-started requests, and prefers foreground chat", () => {
    const requests: RequestMatchCandidate[] = [
      { ...baseCandidate, roomId: "room_other", timestampMs: 1700000011000 },
      {
        ...baseCandidate,
        startedAtMs: 1700000020000,
        timestampMs: 1700000022000,
      },
      { ...baseCandidate, source: "background", timestampMs: 1700000011500 },
      { ...baseCandidate, source: "chat", timestampMs: 1700000010500 },
    ];

    const matched = matchMessageToRequest(requests, {
      roomId: "room_target",
      agentId: "agent_a",
      messageCreatedAtMs: 1700000012000,
    });
    expect(matched?.source).toBe("chat");
    expect(matched?.timestampMs).toBe(1700000010500);

    expect(
      matchMessageToRequest(requests, {
        roomId: "room_missing",
        messageCreatedAtMs: 1700000012000,
      }),
    ).toBeNull();

    expect(
      matchMessageToRequest(
        [
          {
            ...baseCandidate,
            startedAtMs: 1700000020000,
            timestampMs: 1700000022000,
          },
        ],
        { roomId: "room_target", messageCreatedAtMs: 1700000012000 },
      ),
    ).toBeNull();
  });
});

describe("buildModelsStaticMetricsResponse & buildRequestMatchCandidate", () => {
  it("computes recent-50 averages as the single aggregation point and falls back smoothly to events.ndjson", () => {
    const snapshot: LocalModelsStaticMetricsSnapshot = {
      captured_at: "2026-12-22T08:05:00.000Z",
      vram_budget: {
        limit_bytes: Math.round(11.8 * 1024 ** 3),
        pool_kind: "metal",
        total_ram_bytes: 16 * 1024 ** 3,
      },
      models: [
        {
          id: "qwen35-9b",
          catalog_id: "qwen35-9b-gsq",
          pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
          display_name: "Qwen3.5 9B",
          context_window: 32768,
          vram_bytes: Math.round(7.8 * 1024 ** 3),
          log_source: "none",
          recent_rows: [],
        },
      ],
    };
    const events: ParsedAgentModelRequest[] = [
      {
        runId: "run_hist",
        sequence: 1,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000000000,
        firstItemMs: 1500,
        durationMs: 6500,
        timestampMs: 1700000006500,
        usageInput: 300,
        usageCacheRead: 2700,
        usageOutput: 120,
        promptTotal: 3000,
        contextUsedTokens: 3120,
        agentId: "agent_a",
        agentName: "Linger",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
    ];

    const response = buildModelsStaticMetricsResponse(snapshot, events);
    expect(response.available).toBe(true);
    expect(response.models).toHaveLength(1);
    const model = response.models[0]!;
    expect(model.sample_count).toBe(1);
    expect(model.avg_decode_tok_per_sec).toBe(24);
    expect(model.avg_ttft_seconds).toBe(1.5);
    expect(model.avg_prefill_tok_per_sec).toBe(200);
    expect(model.vram_gb).toBe(7.8);
    expect(model.vram_limit_gb).toBe(11.8);
    expect(model.vram_pct).toBe(66);
    expect(model.total_ram_gb).toBe(16);
    expect(model.decode_points[0]).toEqual({
      value: 24,
      agent_id: "agent_a",
      agent_name: "Linger",
    });
  });

  it("computes cached prefill cleanly, omits decode speed when firstItemMs is absent, preserves >400/>5000 speeds, and buckets engineIndex per model", () => {
    const cachedCandidate = buildRequestMatchCandidate(
      {
        runId: "run_cached",
        sequence: 1,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000000000,
        firstItemMs: 400,
        durationMs: 2400,
        timestampMs: 1700000002400,
        usageInput: 0,
        usageCacheRead: 3200,
        usageOutput: 50,
        promptTotal: 3200,
        contextUsedTokens: 3250,
        agentId: "agent_a",
        agentName: "Linger",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      [],
      new Map(),
    );
    expect(cachedCandidate.metrics.prefill_speed).toBeNull();
    expect(cachedCandidate.metrics.read_tokens).toBe(0);
    expect(cachedCandidate.metrics.generation_speed).toBe(25);

    const noFirstItem = buildRequestMatchCandidate(
      {
        runId: "run_no_first_item",
        sequence: 1,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000000000,
        firstItemMs: null,
        durationMs: 5000,
        timestampMs: 1700000005000,
        usageInput: 3000,
        usageCacheRead: 0,
        usageOutput: 100,
        promptTotal: 3000,
        contextUsedTokens: 3100,
        agentId: "agent_a",
        agentName: "Linger",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      [],
      new Map(),
    );
    expect(noFirstItem.metrics.generation_speed).toBeNull();

    const twoModels: LocalModelsStaticMetricsSnapshot["models"] = [
      {
        id: "model-a",
        catalog_id: "model-a",
        pi_model: "localmodels-lib-model-a/model-a",
        display_name: "Model A",
        context_window: 32768,
        log_source: "engine.log",
        recent_rows: [
          {
            prompt_tokens: 2000,
            read_tokens: 2000,
            ttft_ms: 250,
            prefill_tok_per_sec: 8000,
            gen_tokens: 100,
            gen_tok_per_sec: 625,
          },
        ],
      },
      {
        id: "model-b",
        catalog_id: "model-b",
        pi_model: "localmodels-lib-model-b/model-b",
        display_name: "Model B",
        context_window: 32768,
        log_source: "engine.log",
        recent_rows: [],
      },
    ];
    const index = buildEngineRowIndex(twoModels);
    const reqForA = buildRequestMatchCandidate(
      {
        runId: "run_a",
        sequence: 1,
        modelRaw: "localmodels-lib-model-a/model-a",
        startedAtMs: 1700000000000,
        firstItemMs: 250,
        durationMs: 410,
        timestampMs: 1700000000410,
        usageInput: 2000,
        usageCacheRead: 0,
        usageOutput: 100,
        promptTotal: 2000,
        contextUsedTokens: 2100,
        agentId: "agent_a",
        agentName: "Linger",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      twoModels,
      index,
    );
    expect(reqForA.engineMatched).toBe(true);
    expect(reqForA.metrics.generation_speed).toBe(625);
    expect(reqForA.metrics.prefill_speed).toBe(8000);

    const reqForB = buildRequestMatchCandidate(
      {
        runId: "run_b",
        sequence: 2,
        modelRaw: "localmodels-lib-model-b/model-b",
        startedAtMs: 1700000010000,
        firstItemMs: 1000,
        durationMs: 5000,
        timestampMs: 1700000015000,
        usageInput: 2000,
        usageCacheRead: 0,
        usageOutput: 100,
        promptTotal: 2000,
        contextUsedTokens: 2100,
        agentId: "agent_a",
        agentName: "Linger",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      twoModels,
      index,
    );
    expect(reqForB.engineMatched).toBe(false);
    expect(reqForB.metrics.generation_speed).toBe(25);
  });

  it("sorts unsorted events chronologically before slicing and honors per-model VRAM limits including null Metal cap", () => {
    const gib = 1024 ** 3;
    const snapshot: LocalModelsStaticMetricsSnapshot = {
      captured_at: "2026-12-22T08:05:00.000Z",
      vram_budget: {
        limit_bytes: 0,
        pool_kind: "metal",
        total_ram_bytes: 16 * gib,
      },
      models: [
        {
          id: "qwen35-9b",
          catalog_id: "qwen35-9b-gsq",
          pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
          display_name: "Qwen3.5 9B",
          context_window: 32768,
          vram_bytes: 7 * gib,
          vram_pool_kind: "metal",
          log_source: "none",
          recent_rows: [],
        },
        {
          id: "llama-70b",
          catalog_id: "llama-70b",
          pi_model: "localmodels-lib-llama-70b/llama-70b",
          display_name: "Llama 70B",
          context_window: 32768,
          vram_bytes: 24 * gib,
          vram_limit_bytes: 48 * gib,
          vram_pool_kind: "gpu",
          log_source: "none",
          recent_rows: [],
        },
      ],
    };
    const events: ParsedAgentModelRequest[] = [
      {
        runId: "newer",
        sequence: 2,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000100000,
        firstItemMs: 1000,
        durationMs: 3000,
        timestampMs: 1700000103000,
        usageInput: 100,
        usageCacheRead: 900,
        usageOutput: 60,
        promptTotal: 1000,
        contextUsedTokens: 1060,
        agentId: "agent_b",
        agentName: "B",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      {
        runId: "older",
        sequence: 1,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 1700000000000,
        firstItemMs: 1000,
        durationMs: 5000,
        timestampMs: 1700000005000,
        usageInput: 100,
        usageCacheRead: 900,
        usageOutput: 40,
        promptTotal: 1000,
        contextUsedTokens: 1040,
        agentId: "agent_a",
        agentName: "A",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
    ];

    const res = buildModelsStaticMetricsResponse(snapshot, events);
    const metalModel = res.models.find((m) => m.id === "qwen35-9b")!;
    expect(metalModel.vram_limit_gb).toBeNull();
    expect(metalModel.vram_pct).toBeNull();
    expect(metalModel.vram_pool_kind).toBe("metal");
    expect(metalModel.decode_points.map((p) => p.value)).toEqual([10, 30]);

    const multiGpuModel = res.models.find((m) => m.id === "llama-70b")!;
    expect(multiGpuModel.vram_limit_gb).toBe(48);
    expect(multiGpuModel.vram_pct).toBe(50);
    expect(multiGpuModel.vram_pool_kind).toBe("gpu");
  });
});

describe("readAllAgentModelRequests isolation, LRU cache, and collectConfirmedKeysByModel", () => {
  it("never scans foreign tenant agent dirs, rejects path traversal, and uses true LRU eviction", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "linger-iso-lru-"));
    tempDirs.push(logDir);
    const writeAgentLog = async (agentId: string, model: string) => {
      const dir = join(logDir, "agents", agentId);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "events.ndjson"),
        `${JSON.stringify({
          event: "agent.model_request",
          time: "2026-12-22T09:00:00.000Z",
          agentId,
          model,
          first_item_ms: 500,
          duration_ms: 2500,
          usage_input: 100,
          usage_cache_read: 400,
          usage_output: 40,
        })}\n`,
        "utf8",
      );
    };
    await writeAgentLog("agent_a", "localmodels-lib-m1/m1");
    await writeAgentLog("agent_b", "localmodels-lib-m1/m1");
    await writeAgentLog("agent_c", "localmodels-lib-m1/m1");
    await writeAgentLog(
      "agent_foreign_tenant",
      "localmodels-lib-secret/secret",
    );

    expect(await readAllAgentModelRequests(logDir, [])).toEqual([]);
    expect(await readAllAgentModelRequests(logDir, undefined)).toEqual([]);

    const scoped = await readAllAgentModelRequests(
      logDir,
      ["agent_a", "../agent_foreign_tenant", "agent_a/../../secret"],
      { maxCacheEntries: 2 },
    );
    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.agentId).toBe("agent_a");

    await readAllAgentModelRequests(logDir, ["agent_b"], {
      maxCacheEntries: 2,
    });
    await readAllAgentModelRequests(logDir, ["agent_a"], {
      maxCacheEntries: 2,
    });
    await readAllAgentModelRequests(logDir, ["agent_c"], {
      maxCacheEntries: 2,
    });
    const keys = getAgentRequestLogCacheKeys();
    expect(keys).toHaveLength(2);
    expect(keys.some((k) => k.includes("agent_a"))).toBe(true);
    expect(keys.some((k) => k.includes("agent_c"))).toBe(true);
    expect(keys.some((k) => k.includes("agent_b"))).toBe(false);
  });

  it("collectConfirmedKeysByModel excludes cloud/BYOK requests and groups tuples per local model", () => {
    const reqs: ParsedAgentModelRequest[] = [
      {
        runId: "cloud_1",
        sequence: 1,
        modelRaw: "anthropic/claude-sonnet-4",
        startedAtMs: 1000,
        firstItemMs: 500,
        durationMs: 2000,
        timestampMs: 3000,
        usageInput: 999,
        usageCacheRead: 0,
        usageOutput: 99,
        promptTotal: 999,
        contextUsedTokens: 1098,
        agentId: "agent_a",
        agentName: "A",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      {
        runId: "byok_1",
        sequence: 2,
        modelRaw: "localmodels-byok/gpt-5",
        startedAtMs: 2000,
        firstItemMs: 500,
        durationMs: 2000,
        timestampMs: 4000,
        usageInput: 888,
        usageCacheRead: 0,
        usageOutput: 88,
        promptTotal: 888,
        contextUsedTokens: 976,
        agentId: "agent_a",
        agentName: "A",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
      {
        runId: "local_1",
        sequence: 3,
        modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
        startedAtMs: 3000,
        firstItemMs: 500,
        durationMs: 2000,
        timestampMs: 5000,
        usageInput: 300,
        usageCacheRead: 2000,
        usageOutput: 90,
        promptTotal: 2300,
        contextUsedTokens: 2390,
        agentId: "agent_a",
        agentName: "A",
        roomId: "room_1",
        contextKind: "meta",
        source: "chat",
      },
    ];

    const grouped = collectConfirmedKeysByModel(reqs, [
      {
        id: "qwen35-9b:Q4_K_M",
        catalog_id: "qwen35-9b",
        pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
        display_name: "Qwen3.5 9B",
      },
    ]);
    expect(Object.keys(grouped)).toEqual(["qwen35-9b:q4_k_m"]);
    expect(grouped["qwen35-9b:q4_k_m"]).toEqual([
      "2300:300:90",
      "300:90",
      "2300:90",
    ]);
  });
});

describe("RunnerGateway static metrics command gating & end-to-end merge", () => {
  it("returns available=false without sending execute frame to Daemons below 0.81.0", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const sent: AgentToDaemonEnvelope[] = [];
    const peer = {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
      }),
      close: vi.fn(),
    };
    const connection = await gateway.acceptConnection(
      {
        runnerId: "computer_01",
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: "tenant_01", ownerActorId: "actor_owner" }],
      },
      createHello("0.80.0"),
      peer,
    );
    connections.push(connection);

    const response = await gateway.readLocalModelsStaticMetrics({
      tenantId: "tenant_01",
      ownerActorId: "actor_owner",
      computerId: "computer_01",
    });

    expect(response.available).toBe(false);
    expect(response.models).toEqual([]);
    expect(
      sent.some(
        (frame): frame is CapabilityLocalModelsStaticMetrics =>
          frame.type === "execute" &&
          frame.kind === "local_models_static_metrics",
      ),
    ).toBe(false);
  });

  it("queries Daemon >= 0.81.0 with model-scoped confirmed_keys_by_model and isolates allowedAgentIds", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "linger-static-metrics-"));
    tempDirs.push(logDir);
    const agentDir = join(logDir, "agents", "agent_alpha");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "events.ndjson"),
      `${JSON.stringify({
        event: "agent.model_request",
        agentId: "agent_alpha",
        actorId: "actor_alpha",
        agentName: "Linger",
        contextKey: '["meta","agent_alpha","room","room_chat"]',
        contextKind: "meta",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        started_at_unix_ms: 1700000000000,
        first_item_ms: 900,
        duration_ms: 3900,
        responded_at_unix_ms: 1700000003900,
        usage_cache_read: 2000,
        usage_input: 300,
        usage_output: 90,
      })}\n`,
      "utf8",
    );
    const foreignDir = join(logDir, "agents", "agent_foreign");
    await mkdir(foreignDir, { recursive: true });
    await writeFile(
      join(foreignDir, "events.ndjson"),
      `${JSON.stringify({
        event: "agent.model_request",
        agentId: "agent_foreign",
        agentName: "Foreign",
        contextKey: '["meta","agent_foreign","room","room_chat"]',
        contextKind: "meta",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        started_at_unix_ms: 1700000000000,
        first_item_ms: 500,
        duration_ms: 2500,
        responded_at_unix_ms: 1700000002500,
        usage_cache_read: 1000,
        usage_input: 555,
        usage_output: 77,
      })}\n`,
      "utf8",
    );

    const loadedRequests = await readAllAgentModelRequests(logDir, [
      "agent_alpha",
    ]);
    expect(loadedRequests).toHaveLength(1);

    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      logDirectory: logDir,
    });
    const connectionBox: { current?: RunnerGatewayConnection } = {};
    const peer = {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        const parsed = parseAgentToDaemonEnvelope(envelope);
        if (
          parsed.type === "execute" &&
          parsed.kind === "local_models_static_metrics"
        ) {
          expect(
            parsed.confirmed_keys_by_model?.[
              "localmodels-lib-qwen35-9b/qwen35-9b"
            ],
          ).toContain("2300:300:90");
          expect(
            parsed.confirmed_keys_by_model?.[
              "localmodels-lib-qwen35-9b/qwen35-9b"
            ],
          ).not.toContain("1555:555:77");
          queueMicrotask(() => {
            void connectionBox.current?.receive({
              type: "executed",
              kind: "local_models_static_metrics",
              protocol_version: parsed.protocol_version,
              command_id: parsed.command_id,
              runner_id: parsed.runner_id,
              tenant_id: parsed.tenant_id,
              owner_actor_id: parsed.owner_actor_id,
              connection_epoch: parsed.connection_epoch,
              expires_at: parsed.expires_at,
              outcome: "succeeded",
              metrics: {
                captured_at: "2026-12-22T09:00:00.000Z",
                vram_budget: {
                  limit_bytes: Math.round(11.8 * 1024 ** 3),
                  pool_kind: "metal",
                  total_ram_bytes: 16 * 1024 ** 3,
                },
                models: [
                  {
                    id: "qwen35-9b",
                    catalog_id: "qwen35-9b-gsq",
                    pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
                    display_name: "Qwen3.5 9B",
                    context_window: 32768,
                    vram_bytes: Math.round(7.8 * 1024 ** 3),
                    log_source: "engine.log",
                    recent_rows: [
                      {
                        prompt_tokens: 2300,
                        read_tokens: 300,
                        ttft_ms: 900,
                        prefill_tok_per_sec: 333.3,
                        gen_tokens: 90,
                        gen_tok_per_sec: 28.4,
                      },
                    ],
                  },
                ],
              },
            });
          });
        }
      }),
      close: vi.fn(),
    };

    const connection = await gateway.acceptConnection(
      {
        runnerId: "computer_01",
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: "tenant_01", ownerActorId: "actor_owner" }],
      },
      createHello("0.81.0"),
      peer,
    );
    connectionBox.current = connection;
    connections.push(connection);

    const staticMetrics = await gateway.readLocalModelsStaticMetrics({
      tenantId: "tenant_01",
      ownerActorId: "actor_owner",
      computerId: "computer_01",
      allowedAgentIds: ["agent_alpha"],
    });
    expect(staticMetrics.available).toBe(true);
    expect(staticMetrics.models[0]?.avg_decode_tok_per_sec).toBe(28.4);
    expect(staticMetrics.models[0]?.avg_ttft_seconds).toBe(0.9);
    expect(staticMetrics.models[0]?.avg_prefill_tok_per_sec).toBe(333.3);
    expect(staticMetrics.models[0]?.decode_points[0]).toEqual({
      value: 28.4,
      agent_id: "agent_alpha",
      agent_name: "Linger",
    });

    const requestMetrics = await gateway.readLocalModelRequestMetrics({
      tenantId: "tenant_01",
      ownerActorId: "actor_owner",
      computerId: "computer_01",
      roomId: "room_chat",
      agentId: "agent_alpha",
      allowedAgentIds: ["agent_alpha"],
      messageCreatedAtMs: 1700000004500,
    });
    expect(requestMetrics.available).toBe(true);
    expect(requestMetrics.matched).toEqual({
      model_id: "qwen35-9b",
      model_name: "Qwen3.5 9B",
      generation_speed: 28.4,
      ttft_seconds: 0.9,
      prefill_speed: 333.3,
      context_fill_pct: 7,
      context_used_tokens: 2390,
      context_window: 32768,
      prompt_tokens: 2300,
      read_tokens: 300,
    });

    const blockedForeign = await gateway.readLocalModelRequestMetrics({
      tenantId: "tenant_01",
      ownerActorId: "actor_owner",
      computerId: "computer_offline",
      roomId: "room_chat",
      agentId: "agent_foreign",
      allowedAgentIds: ["agent_alpha"],
      messageCreatedAtMs: 1700000003000,
    });
    expect(blockedForeign.matched).toBeUndefined();

    const blockedEmpty = await gateway.readLocalModelRequestMetrics({
      tenantId: "tenant_01",
      ownerActorId: "actor_owner",
      computerId: "computer_offline",
      roomId: "room_chat",
      allowedAgentIds: [],
      messageCreatedAtMs: 1700000003000,
    });
    expect(blockedEmpty.matched).toBeUndefined();
  });

  it("attributes cached PolyStrata server.log-only fallback rows by promptTotal across sparklines, single-request enrichment, and confirmed keys", () => {
    const cachedEvent: ParsedAgentModelRequest = {
      timestampMs: 1700000010000,
      startedAtMs: 1700000005000,
      durationMs: 5000,
      firstItemMs: 1200,
      sequence: 1,
      runId: "run_strata_cached",
      roomId: "room_chat",
      agentId: "agent_alpha",
      agentName: "Linger",
      contextKind: "meta",
      source: "chat",
      modelRaw: "localmodels-lib-qwen35-9b/qwen35-9b",
      usageInput: 350,
      usageCacheRead: 19849,
      promptTotal: 20199,
      usageOutput: 88,
      contextUsedTokens: 20287,
    };
    const rawModel: LocalModelsStaticMetricsSnapshot["models"][number] = {
      id: "qwen35-9b",
      catalog_id: "qwen35-9b-gsq",
      pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
      display_name: "Qwen3.5 9B",
      context_window: 32768,
      vram_bytes: Math.round(7.8 * 1024 ** 3),
      log_source: "server.log",
      recent_rows: [
        {
          prompt_tokens: 20199,
          read_tokens: 0,
          gen_tokens: 88,
          gen_tok_per_sec: 19.6,
        },
      ],
    };
    const snapshot: LocalModelsStaticMetricsSnapshot = {
      captured_at: "2026-12-23T02:00:00.000Z",
      vram_budget: {
        limit_bytes: Math.round(11.8 * 1024 ** 3),
        pool_kind: "metal",
        total_ram_bytes: 16 * 1024 ** 3,
      },
      models: [rawModel],
    };

    const keysByModel = collectConfirmedKeysByModel([cachedEvent], [rawModel]);
    expect(keysByModel["qwen35-9b"]).toEqual(
      expect.arrayContaining(["20199:350:88", "350:88", "20199:88"]),
    );

    const overview = buildModelsStaticMetricsResponse(snapshot, [cachedEvent]);
    expect(overview.models[0]?.avg_decode_tok_per_sec).toBe(19.6);
    expect(overview.models[0]?.decode_points).toEqual([
      {
        value: 19.6,
        agent_id: "agent_alpha",
        agent_name: "Linger",
      },
    ]);

    const engineIndex = buildEngineRowIndex([rawModel]);
    const candidate = buildRequestMatchCandidate(
      cachedEvent,
      [rawModel],
      engineIndex,
    );
    expect(candidate.engineMatched).toBe(true);
    expect(candidate.metrics.generation_speed).toBe(19.6);
  });

  it("skips symlinked agent events.ndjson files and keeps server-clock domain when duration_ms is absent", async () => {
    // 1. Server-clock domain when obj.time is valid and duration_ms is absent:
    // must NOT fall back to skewed clientStartedAtMs.
    const skewedClientStart = Date.parse("2026-12-23T01:00:00.000Z");
    const serverTimeIso = "2026-12-23T02:00:00.000Z";
    const parsed = parseAgentModelRequests(
      `${JSON.stringify({
        event: "agent.model_request",
        time: serverTimeIso,
        agentId: "agent_clock",
        agentName: "Clock",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        started_at_unix_ms: skewedClientStart,
        usage_input: 100,
        usage_output: 20,
      })}\n`,
      "agent_clock",
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.timestampMs).toBe(Date.parse(serverTimeIso));
    expect(parsed[0]?.startedAtMs).toBe(Date.parse(serverTimeIso));

    // 2. Symlink protection: symlinked events.ndjson must be skipped via lstat.
    const logDir = await mkdtemp(join(tmpdir(), "linger-symlink-guard-"));
    tempDirs.push(logDir);
    const secretFile = join(logDir, "secret.ndjson");
    await writeFile(
      secretFile,
      `${JSON.stringify({
        event: "agent.model_request",
        time: serverTimeIso,
        agentId: "agent_sym",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        duration_ms: 1000,
        usage_input: 50,
        usage_output: 25,
      })}\n`,
      "utf8",
    );
    const agentDir = join(logDir, "agents", "agent_sym");
    await mkdir(agentDir, { recursive: true });
    await symlink(secretFile, join(agentDir, "events.ndjson"));

    const rows = await readAllAgentModelRequests(logDir, ["agent_sym"]);
    expect(rows).toEqual([]);
  });
});
