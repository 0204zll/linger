import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  detectPlatformName,
  inferQuantizationFromModelId,
  isDirectEntry,
  normalizeEffort,
  resolveBenchBin,
  resolveComputerToolsDir,
  resolveEvalOutDir,
  resolveLingerRepo,
  resolveLocalModelConfig,
  resolveRemoteHosts,
  sanitizeFileToken,
} from "./lib/env.mjs";
import {
  classifyShellTools,
  inspectCodexRollout,
  isReadOnlyShellCommand,
  renderV5SuiteScorecardMarkdown,
} from "./lib/harness_lib.mjs";
import {
  extractUsageAndTimingsFromRawResponse,
  loadRepoToolGuides,
  normalizeUpstreamLlamaOrigin,
  shQuote,
  startModelSpy,
  validateSshHost,
} from "./lib/remote_lib.mjs";
import {
  computeCaseStats,
  decomposeFourPhases,
  evaluateV5Gates,
  filterCasesBySplit,
  isHoldoutCase,
  passAtK,
  passHatK,
  percentile,
  wilsonInterval,
} from "./lib/stats.mjs";
import {
  FAILURE_CATEGORIES,
  classifyTrialFailure,
  extractErrorCodeCounts,
  extractKvAndTokenUsage,
  summarizeTopFailures,
} from "./lib/taxonomy.mjs";
import {
  parseCodexJsonl,
  parseLingerTrace,
  parsePiSessionJsonl,
} from "./lib/trace_diff.mjs";
import { normalizeScenarioRecord, selectScenarios } from "./suites/index.mjs";
import { parseAbArgs } from "./runners/run_ab.mjs";
import { parse3OsArgs } from "./runners/run_3os.mjs";
import {
  aggregateReports,
  parseSummarizeArgs,
} from "./runners/summarize_3os.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

test("env discovery, quantization inference, and SSH guards resolve safely", () => {
  assert.equal(detectPlatformName("MacOS"), "macos");
  assert.equal(detectPlatformName("Win11"), "windows");
  assert.equal(detectPlatformName("Ubuntu"), "linux");

  const eff = normalizeEffort("light");
  assert.equal(eff.effort, "low");
  assert.equal(eff.mappedFromAlias, true);

  const hosts = resolveRemoteHosts({});
  assert.equal(hosts.winHost, "");
  assert.equal(hosts.linuxHost, "");
  assert.equal(hosts.m5Host, "");

  const localCfg = resolveLocalModelConfig({
    SMALL_MODEL_ID: "Inkling-2-Mini-UD-Q3_K_XL",
  });
  assert.equal(localCfg.modelId, "Inkling-2-Mini-UD-Q3_K_XL");
  assert.equal(localCfg.quantization, "UD-Q3_K_XL");
  assert.equal(localCfg.ctxSize, 24576);
  assert.equal(localCfg.parallelSlots, 1);
  assert.equal(
    inferQuantizationFromModelId("inkling-2-mini-ud-q2_k_xl"),
    "UD-Q2_K_XL",
  );

  const outDir = resolveEvalOutDir({});
  assert.ok(!outDir.startsWith(resolveLingerRepo({})));

  assert.equal(sanitizeFileToken("../evil/name$(id)"), "evil_name_id");
  assert.throws(() => validateSshHost("-oProxyCommand=id"), /Invalid SSH host/);
  assert.equal(validateSshHost("user@host.local"), "user@host.local");
  assert.equal(shQuote("a'b"), "'a'\\''b'");
  assert.equal(
    normalizeUpstreamLlamaOrigin("http://127.0.0.1:18199/v1/"),
    "http://127.0.0.1:18199",
  );
});

test("stats computes null-safe percentiles, Wilson 95% CI, pass^k, and fail-closed V5 gates", () => {
  assert.equal(percentile([null, undefined, "", false], 50), null);
  assert.equal(percentile([null, 100, 200], 50), 150);

  const nullMetricsCase = computeCaseStats(
    "NULL_UI",
    [{ strictPass: true, elapsedMs: 1200, uiExecCalls: null, llmTurns: null }],
    { k: 1, holdout: false, tier: "E1" },
  );
  assert.equal(nullMetricsCase.uiExecCallsP50, null);
  assert.equal(nullMetricsCase.llmTurnsP50, null);

  const sampleIds = Array.from({ length: 100 }, (_, i) => `CASE_${i + 1}`);
  const holdouts = sampleIds.filter((id) => isHoldoutCase(id, 0.3));
  assert.equal(isHoldoutCase("S1"), isHoldoutCase("s1"));
  assert.ok(holdouts.length >= 20 && holdouts.length <= 42);

  const devFiltered = filterCasesBySplit(
    sampleIds.map((id) => ({ id })),
    "dev",
  );
  const holdFiltered = filterCasesBySplit(
    sampleIds.map((id) => ({ id })),
    "holdout",
  );
  assert.equal(devFiltered.length + holdFiltered.length, 100);

  const w115 = wilsonInterval(115, 120);
  assert.ok(w115.lower >= 0.9, `expected lower >= 0.90, got ${w115.lower}`);
  const w113 = wilsonInterval(113, 120);
  assert.ok(
    w113.lower < 0.9,
    `expected 113/120 lower < 0.90, got ${w113.lower}`,
  );

  assert.equal(passAtK(3, 3, 1), 1);
  assert.equal(passAtK(3, 0, 1), 0);
  assert.deepEqual(passHatK(3, 3, 3), { strict: true, estimate: 1 });
  assert.equal(passHatK(3, 2, 3).strict, false);

  const outOfWindow = decomposeFourPhases(
    [{ startMs: 800, endMs: 900 }],
    1000,
    2000,
  );
  assert.equal(outOfWindow.dispatchToFirstToolMs, 1000);
  assert.equal(outOfWindow.toolUnionMs, 0);

  const phases = decomposeFourPhases(
    [
      { startMs: 1200, endMs: 1800 },
      { startMs: 1600, endMs: 2200 },
      { startMs: 2600, endMs: 3000 },
    ],
    1000,
    3500,
  );
  assert.equal(phases.totalWallMs, 2500);
  assert.equal(phases.dispatchToFirstToolMs, 200);
  assert.equal(phases.toolUnionMs, 1400);
  assert.equal(phases.betweenToolsModelGapMs, 400);
  assert.equal(phases.lastToolToAnswerMs, 500);

  assert.equal(evaluateV5Gates([], { mode: "large" }).passed, false);
  assert.equal(evaluateV5Gates([], { mode: "small" }).passed, false);
  assert.equal(evaluateV5Gates([], { mode: "pr" }).passed, false);
  assert.throws(
    () => evaluateV5Gates([nullMetricsCase], { mode: "bogus" }),
    /Invalid gate mode/,
  );

  const holdOnly = computeCaseStats(
    "H1",
    [
      { strictPass: true, elapsedMs: 3000 },
      { strictPass: true, elapsedMs: 3100 },
      { strictPass: true, elapsedMs: 3200 },
    ],
    { k: 3, holdout: true, tier: "E3" },
  );
  assert.equal(evaluateV5Gates([holdOnly], { mode: "small" }).passed, true);

  const failHold = computeCaseStats(
    "H_FAIL",
    [
      { strictPass: true, elapsedMs: 3000 },
      { strictPass: false, elapsedMs: 3100 },
      { strictPass: true, elapsedMs: 3200 },
    ],
    { k: 3, holdout: true, tier: "E3" },
  );
  assert.equal(evaluateV5Gates([failHold], { mode: "large" }).passed, false);
  assert.equal(evaluateV5Gates([failHold], { mode: "pr" }).passed, false);
});

test("taxonomy never misclassifies passing trials and classifies all 8 failure buckets", () => {
  assert.equal(FAILURE_CATEGORIES.length, 8);

  const sseChunk = [
    'data: {"choices":[{"delta":{"content":"OK"}}]}',
    'data: {"usage":{"prompt_tokens":8000,"completion_tokens":120},"timings":{"cache_n":7200,"prompt_n":800,"prompt_ms":140.5,"predicted_ms":910.2}}',
    "data: [DONE]",
  ].join("\n");
  const parsedResp = extractUsageAndTimingsFromRawResponse(sseChunk);
  assert.ok(parsedResp);
  const kv = extractKvAndTokenUsage([null, parsedResp, parsedResp]);
  assert.equal(kv.perTurn.length, 2);
  assert.equal(kv.turn1KvHitRatio, 0.9);
  assert.equal(kv.kvHitRatio, 0.9);

  const codes = extractErrorCodeCounts([
    "Failed with COMPUTER_WINDOW_NOT_FOUND and UI_LOOP_GUARD",
  ]);
  assert.equal(codes.COMPUTER_WINDOW_NOT_FOUND, 1);
  assert.equal(codes.UI_LOOP_GUARD, 1);

  // Passing trials must never count as failures even if a stale failureClassification was present
  const passingTrials = [
    {
      caseId: "S3",
      strictPass: true,
      pass: true,
      failureClassification: {
        primary: "model_reasoning",
        tags: [],
        errorCodes: {},
      },
    },
    {
      caseId: "S6",
      strictPass: true,
      pass: true,
    },
  ];
  assert.equal(classifyTrialFailure(passingTrials[1]).primary, "none");
  assert.equal(summarizeTopFailures(passingTrials).totalFailed, 0);

  assert.equal(
    classifyTrialFailure({
      id: "T_WAIT_ABORT",
      strictPass: false,
      timedOut: true,
      failedTools: 1,
      uiExecCalls: 2,
    }).primary,
    "wait_timing",
  );

  const samples = [
    {
      id: "T_ROUTE",
      strictPass: false,
      uiExecCalls: 0,
      teamhubCalls: ["web search reddit kettle"],
    },
    {
      id: "T_GROUND",
      strictPass: false,
      uiExecCalls: 1,
      tools: [
        {
          toolName: "mcp__computer__ui_exec",
          resultPreview: 'No control matches button "Save"',
        },
      ],
    },
    {
      id: "T_TRUNC",
      strictPass: false,
      uiExecCalls: 1,
      tools: [
        {
          toolName: "mcp__computer__ui_exec",
          resultPreview:
            "42 elements outside the viewport are not shown ... No control matches button",
        },
      ],
    },
    {
      id: "T_WAIT",
      strictPass: false,
      timedOut: true,
      uiExecCalls: 2,
    },
    {
      id: "T_STATE",
      strictPass: false,
      uiExecCalls: 2,
      error:
        "ReferenceError: state.windowId is undefined; Window snapshot_id unavailable",
    },
    {
      id: "T_TOOL",
      strictPass: false,
      uiExecCalls: 1,
      failedTools: 1,
      error: "COMPUTER_PERMISSION_REQUIRED",
    },
    {
      id: "T_REASON",
      strictPass: false,
      uiExecCalls: 2,
      detail: "Expected 5192, got 4736",
    },
    {
      id: "T_ENV",
      strictPass: false,
      sessionError: "SSH tunnel to host exited (255): Connection refused",
    },
  ];

  const seen = samples.map((s) => classifyTrialFailure(s).primary);
  assert.deepEqual(seen, [
    "routing",
    "grounding",
    "observation_truncation",
    "wait_timing",
    "state_loss",
    "tool_error",
    "model_reasoning",
    "env_flake",
  ]);

  const top = summarizeTopFailures([...passingTrials, ...samples]);
  assert.equal(top.totalFailed, 8);
  assert.equal(top.rankedCategories.length, 8);
});

test("OS-scoped tool guides, shell guards, JSON node-services trace parsing, and 3-OS gates hold", async () => {
  const winGuides = await loadRepoToolGuides("windows");
  const linuxGuides = await loadRepoToolGuides("linux");
  const macGuides = await loadRepoToolGuides("macos");
  assert.ok(winGuides.uiExecDesc.includes("Windows desktop:"));
  assert.ok(!winGuides.uiExecDesc.includes("macOS desktop:"));
  assert.ok(winGuides.guide.includes("teamhub web search"));
  assert.ok(linuxGuides.uiExecDesc.includes("Linux desktop:"));
  assert.ok(!linuxGuides.uiExecDesc.includes("macOS desktop:"));
  // Verify NativeLinuxToolGuide concatenation is extracted in full without backtick truncation
  assert.ok(linuxGuides.guide.includes("`teamhub web search`"));
  assert.ok(linuxGuides.guide.endsWith("or HTML/reports (attach file)."));
  assert.ok(macGuides.uiExecDesc.includes("macOS desktop:"));
  assert.ok(macGuides.guide.includes("teamhub web search"));
  assert.ok(macGuides.artifactSkill.length > 100);

  assert.throws(
    () => parseAbArgs(["--linger-only", "--codex-only"]),
    /Cannot combine/,
  );
  const parsed3os = parse3OsArgs([
    "--os",
    "mac,win11",
    "--runtime",
    "small-model",
    "--win-llama-base",
    "http://127.0.0.1:18101",
  ]);
  assert.deepEqual(parsed3os.oses, ["macos", "windows"]);
  assert.equal(parsed3os.liveCua, true);
  assert.equal(parsed3os.winLlamaBase, "http://127.0.0.1:18101");

  const spy = await startModelSpy("http://127.0.0.1:18199/v1");
  assert.ok(spy.url.endsWith("/v1"));
  await spy.close();

  assert.equal(isReadOnlyShellCommand("grep -c foo /tmp/a.txt | wc -l"), true);
  assert.equal(isReadOnlyShellCommand("echo hacked > /tmp/a.txt"), false);
  assert.equal(isReadOnlyShellCommand("echo ok & rm -rf /tmp/x"), false);
  assert.equal(
    isReadOnlyShellCommand("sort -o /tmp/out.txt /tmp/in.txt"),
    false,
  );
  assert.equal(
    isReadOnlyShellCommand("find /tmp -fprintf /tmp/out.txt %p"),
    false,
  );

  const shellCls = classifyShellTools([
    { toolName: "bash", args: { command: "cat /tmp/a.txt" } },
  ]);
  assert.equal(shellCls.violationKind, "read_only_inspection");

  const psCheat = classifyShellTools([
    { toolName: "powershell", args: { command: "Get-Content C:\\a.txt" } },
  ]);
  assert.equal(psCheat.hasMutationCheat, true);

  const roomProtoClean = classifyShellTools([
    {
      toolName: "bash",
      args: { command: 'teamhub message send --content "Done"' },
    },
    { toolName: "exec_command", args: null },
  ]);
  assert.equal(roomProtoClean.hasAnyShellViolation, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-eval+plus-"));
  try {
    // Staged guides JSON resolves without reading a repository checkout
    const stagedGuidesPath = path.join(tmpDir, "staged-guides.json");
    fs.writeFileSync(
      stagedGuidesPath,
      JSON.stringify({
        linux: {
          guide: "Staged Linux Guide",
          artifactSkill: "Staged Artifact",
          uiExecDesc: "Staged ui_exec",
        },
      }),
    );
    const fromStaged = await loadRepoToolGuides("linux", {
      LINGER_STAGED_GUIDES_JSON: stagedGuidesPath,
      LINGER_REPO: path.join(tmpDir, "non-existent-repo"),
    });
    assert.equal(fromStaged.guide, "Staged Linux Guide");

    // Linux computer-tools directory without cua-driver resolves via @playwright/mcp/cli.js
    const fakeHome = path.join(tmpDir, "fake-linux-home");
    const linuxToolsDir = path.join(
      fakeHome,
      ".local",
      "share",
      "linger",
      "computers",
      "ci",
      "deps-1",
      "computer-tools",
    );
    fs.mkdirSync(
      path.join(linuxToolsDir, "node_modules", "@playwright", "mcp"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(linuxToolsDir, "node_modules", "@playwright", "mcp", "cli.js"),
      "// stub\n",
    );
    const discovered = resolveComputerToolsDir({ HOME: fakeHome });
    assert.equal(discovered, linuxToolsDir);

    // OS-qualified bench binary paths never collide between macOS and Linux
    assert.notEqual(resolveBenchBin({}, "macos"), resolveBenchBin({}, "linux"));
    assert.notEqual(
      resolveBenchBin({}, "linux"),
      resolveBenchBin({}, "windows"),
    );

    const codexTrace = path.join(tmpDir, "rollout.jsonl");
    fs.writeFileSync(
      codexTrace,
      [
        JSON.stringify({
          timestamp: "2026-12-04T10:00:00.000Z",
          type: "session_meta",
          payload: { model: "gpt-6.2-sol", reasoning_effort: "low" },
        }),
        JSON.stringify({
          timestamp: "2026-12-04T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "c1",
            name: "mcp__computer__ui_exec",
            arguments: '{"code":"return 1;"}',
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-04T10:00:02.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "c1",
            output: '{"value":1}',
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-04T10:00:03.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "c2",
            name: "powershell",
            arguments: '{"command":"Set-Content a.txt hi"}',
          },
        }),
      ].join("\n") + "\n",
    );
    const parsedCodex = parseCodexJsonl(codexTrace);
    const inspectedCodex = inspectCodexRollout(codexTrace);
    assert.equal(parsedCodex.uiExecCalls, 1);
    assert.equal(inspectedCodex.uiExecCalls, 1);
    assert.equal(inspectedCodex.shellClassification.hasMutationCheat, true);
    assert.equal(parsedCodex.wallMs, 3000);

    // Real JSON node-services.log parsing (`createJsonLogger` `agent.tool_call` lines)
    const nodeLogFile = path.join(tmpDir, "node-services.log");
    fs.writeFileSync(
      nodeLogFile,
      [
        JSON.stringify({
          level: "info",
          event: "agent.tool_call",
          run_id: "local-run-json1",
          tool_name: "mcp__computer__ui_exec",
          is_error: false,
          called_at_unix_ms: 1700000001000,
          duration_ms: 450,
        }),
        JSON.stringify({
          level: "info",
          event: "agent.tool_call",
          run_id: "local-run-other",
          tool_name: "bash",
          is_error: true,
          called_at_unix_ms: 1700000005000,
          duration_ms: 120,
        }),
      ].join("\n") + "\n",
    );
    const parsedNodeJson = parseLingerTrace(nodeLogFile, {
      runId: "local-run-json1",
    });
    assert.equal(parsedNodeJson.totalCalls, 1);
    assert.equal(parsedNodeJson.uiExecCalls, 1);
    assert.deepEqual(parsedNodeJson.runsDetected, [
      "local-run-json1",
      "local-run-other",
    ]);

    const piTrace = path.join(tmpDir, "pi.jsonl");
    fs.writeFileSync(
      piTrace,
      JSON.stringify({
        timestamp: "2026-12-04T10:00:00.000Z",
        message: {
          role: "assistant",
          usage: { input: 2000, cacheRead: 1500, output: 100 },
          content: [
            { type: "toolCall", id: "t1", name: "mcp__computer__ui_exec" },
          ],
        },
      }) + "\n",
    );
    const parsedPi = parsePiSessionJsonl(piTrace);
    assert.equal(parsedPi.uiExecCalls, 1);
    assert.equal(parsedPi.tokens.cachedInput, 1500);

    const rec = normalizeScenarioRecord("s1", { name: "Test S1" }, "E3");
    assert.equal(rec.id, "S1");
    const sel = selectScenarios(
      {
        scenariosById: new Map([["S1", rec]]),
        aliases: { ALL: ["S1"] },
      },
      { selector: "ALL", split: "all" },
    );
    assert.equal(sel.length, 1);

    const realTier0Path = path.join(tmpDir, "tier0-real.json");
    fs.writeFileSync(
      realTier0Path,
      JSON.stringify({
        tier: "tier0",
        os: "darwin",
        arch: "arm64",
        ui_exec_cold_ok: true,
        ui_exec_warm_ok: true,
        ui_exec_after_js_error_ok: true,
        browser_op2_reuse_ok: true,
        win_has_open_url: true,
        win_open_url_blocks_unsafe: true,
        win_notepad_found: true,
        win_observe_had_unwanted_image: false,
        linux_save_verified: true,
        loop_guard_blocked_at_attempt: 3,
      }),
    );
    const realTier1Path = path.join(tmpDir, "tier1-score.json");
    fs.writeFileSync(
      realTier1Path,
      JSON.stringify({
        rounds: 3,
        accepted: { linger: 3, codex: 3 },
        target_trials: 3,
        candidate_accuracy_gate: true,
        cases: {
          search: {
            products: {
              linger: { trials: 3, accepted: 3, median_seconds: 19.8 },
              codex: { trials: 3, accepted: 3, median_seconds: 22.1 },
            },
          },
        },
      }),
    );
    const realTier3Path = path.join(tmpDir, "tier3-score.json");
    fs.writeFileSync(
      realTier3Path,
      JSON.stringify({
        suite_version: "linger-tier3-hard-v1",
        candidate: "linger",
        rounds: 1,
        candidate_accuracy: "1/1",
        cases: {
          "enterprise-triage-workarena": {
            candidate_pass: "1/1",
            candidate_median_s: 18.4,
          },
        },
      }),
    );
    const passAll3 = aggregateReports(
      parseSummarizeArgs([
        "--input",
        `macos:tier0@633960cda:${realTier0Path}`,
        "--input",
        `macos:tier1@633960cda:${realTier1Path}`,
        "--input",
        `macos:tier3@633960cda:${realTier3Path}`,
        "--gate-mode",
        "large",
      ]),
    );
    assert.equal(passAll3.gate.passed, true);
    assert.equal(passAll3.rows[0].status, "PASS");
    assert.equal(passAll3.rows[1].passed, 3);
    assert.equal(passAll3.rows[2].passed, 1);

    // Incomplete Tier 1 report (1 of 3 rounds run, candidate_accuracy_gate: false) MUST fail closed
    const incompleteTier1Path = path.join(tmpDir, "tier1-incomplete.json");
    fs.writeFileSync(
      incompleteTier1Path,
      JSON.stringify({
        rounds: 3,
        accepted: { linger: 1, codex: 1 },
        target_trials: 3,
        candidate_accuracy_gate: false,
        cases: {
          search: {
            products: {
              linger: { trials: 1, accepted: 1, median_seconds: 19.8 },
            },
          },
        },
      }),
    );
    const incompleteSummary = aggregateReports(
      parseSummarizeArgs([
        "--input",
        `macos:tier1:${incompleteTier1Path}`,
        "--gate-mode",
        "large",
      ]),
    );
    assert.equal(incompleteSummary.gate.passed, false);
    assert.equal(incompleteSummary.rows[0].status, "FAIL");

    // Tier 1 parity_gate object failure ({ codex: false }) and partial +overlay (< target_trials) MUST fail closed
    const parityFailTier1Path = path.join(tmpDir, "tier1-parity-fail.json");
    fs.writeFileSync(
      parityFailTier1Path,
      JSON.stringify({
        rounds: 3,
        accepted: { linger: 3, codex: 3 },
        target_trials: 3,
        candidate_accuracy_gate: true,
        parity_gate: { codex: false },
        cases: {
          search: {
            products: {
              linger: { trials: 3, accepted: 3, median_seconds: 29.0 },
              codex: { trials: 3, accepted: 3, median_seconds: 18.0 },
            },
          },
        },
      }),
    );
    const parityFailSummary = aggregateReports(
      parseSummarizeArgs([
        "--input",
        `macos:tier1:${parityFailTier1Path}`,
        "--gate-mode",
        "large",
      ]),
    );
    assert.equal(parityFailSummary.gate.passed, false);
    assert.equal(parityFailSummary.rows[0].status, "FAIL");

    const partialOverlay1 = path.join(tmpDir, "t2-part1.json");
    const partialOverlay2 = path.join(tmpDir, "t2-part2.json");
    fs.writeFileSync(
      partialOverlay1,
      JSON.stringify({
        rounds: 1,
        target_trials: 20,
        cases: { c1: { products: { linger: { trials: 1, accepted: 1 } } } },
      }),
    );
    fs.writeFileSync(
      partialOverlay2,
      JSON.stringify({
        rounds: 1,
        target_trials: 20,
        cases: { c2: { products: { linger: { trials: 1, accepted: 1 } } } },
      }),
    );
    const partialOverlaySummary = aggregateReports({
      inputs: [
        {
          platform: "macos",
          label: "tier2",
          build: "",
          filePaths: [partialOverlay1, partialOverlay2],
        },
      ],
      blocked: [],
      gateMode: "large",
      baselineP50Ms: null,
    });
    assert.equal(partialOverlaySummary.gate.passed, false);
    assert.equal(partialOverlaySummary.rows[0].status, "FAIL");

    // Non-`_ok` Tier 0 failure (`win_notepad_found: false`) MUST fail closed
    const failTier0NonOkPath = path.join(tmpDir, "tier0-win-fail.json");
    fs.writeFileSync(
      failTier0NonOkPath,
      JSON.stringify({
        tier: "tier0",
        ui_exec_cold_ok: true,
        ui_exec_warm_ok: true,
        ui_exec_after_js_error_ok: true,
        win_notepad_found: false,
      }),
    );
    const mixedFail = aggregateReports(
      parseSummarizeArgs([
        "--input",
        `macos:tier1:${realTier1Path}`,
        "--input",
        `windows:tier0:${failTier0NonOkPath}`,
        "--gate-mode",
        "large",
      ]),
    );
    assert.equal(mixedFail.gate.passed, false);

    // Unknown --gate-mode throws and Tier 0 +overlay throws
    assert.throws(
      () =>
        parseSummarizeArgs([
          "--input",
          `macos:tier1:${realTier1Path}`,
          "--gate-mode",
          "unknown",
        ]),
      /Invalid --gate-mode/,
    );
    assert.throws(
      () =>
        aggregateReports({
          inputs: [
            {
              platform: "macos",
              label: "tier0",
              build: "",
              filePaths: [realTier0Path, failTier0NonOkPath],
            },
          ],
          blocked: [],
          gateMode: "large",
          baselineP50Ms: null,
        }),
      /Overlay \(\+file\) is not supported/,
    );

    let noGoExit = 0;
    try {
      execFileSync(
        process.execPath,
        [
          path.join(THIS_DIR, "runners/summarize_3os.mjs"),
          "--input",
          `macos:tier1:${incompleteTier1Path}`,
          "--gate-mode",
          "large",
        ],
        { stdio: "pipe", timeout: 5000 },
      );
    } catch (err) {
      noGoExit = err.status ?? 1;
    }
    assert.equal(noGoExit, 1);

    const v5JsonPath = path.join(tmpDir, "mac.json");
    const reportObj = {
      schemaVersion: "cua-v5-report/v1",
      meta: { platform: "macos", model: "Inkling-2-Mini-UD-Q4_K_M", rounds: 3 },
      caseStats: [
        computeCaseStats(
          "S3",
          [
            {
              strictPass: true,
              elapsedMs: 4000,
              uiExecCalls: 2,
              kvHitRatio: 0.88,
            },
            {
              strictPass: true,
              elapsedMs: 4200,
              uiExecCalls: 2,
              kvHitRatio: 0.91,
            },
            {
              strictPass: true,
              elapsedMs: 3900,
              uiExecCalls: 2,
              kvHitRatio: 0.9,
            },
          ],
          { k: 3, holdout: false, tier: "E3" },
        ),
      ],
      trials: [],
    };
    fs.writeFileSync(v5JsonPath, JSON.stringify(reportObj));
    const md = renderV5SuiteScorecardMarkdown(reportObj);
    assert.ok(md.includes("S3"));

    const symLinkDir = path.join(tmpDir, "symlinked-eval");
    fs.symlinkSync(THIS_DIR, symLinkDir, "dir");
    assert.equal(
      isDirectEntry(
        import.meta.url,
        path.join(symLinkDir, "test_real_app_eval.mjs"),
      ),
      true,
    );

    for (const rel of [
      "lib/trace_diff.mjs",
      "runners/run_ab.mjs",
      "runners/run_small_model.mjs",
      "runners/run_3os.mjs",
      "runners/summarize_3os.mjs",
    ]) {
      const out = execFileSync(
        process.execPath,
        [path.join(symLinkDir, rel), "--help"],
        { encoding: "utf8", timeout: 5000 },
      );
      assert.ok(
        out.includes("Usage:"),
        `${rel} --help via symlink missing Usage`,
      );
    }

    // Verify full CJK ideograph range and zero hardcoded user-home paths or LAN IPs
    const cjkRe = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
    const personalPathOrIpRe =
      /\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\+Users\\+[A-Za-z0-9._-]+\\+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+/;
    assert.equal(
      personalPathOrIpRe.test(["192", "168", "1", "50"].join(".")),
      true,
    );
    assert.equal(
      personalPathOrIpRe.test(["172", "16", "0", "10"].join(".")),
      true,
    );
    assert.equal(
      personalPathOrIpRe.test(["C:", "Users", "alice", "foo"].join("\\")),
      true,
    );
    assert.equal(
      personalPathOrIpRe.test(["", "Users", "alice", "foo"].join("/")),
      true,
    );
    const checkDir = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          checkDir(full);
        } else if (ent.isFile()) {
          const text = fs.readFileSync(full, "utf8");
          assert.equal(
            cjkRe.test(text),
            false,
            `CJK character found in ${full}`,
          );
          assert.equal(
            personalPathOrIpRe.test(text),
            false,
            `Hardcoded personal path or private LAN IP found in ${full}`,
          );
        }
      }
    };
    checkDir(THIS_DIR);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
