#!/usr/bin/env node
/**
 * run_small_model.mjs — Local Small-Model Real-Machine CUA & Browser-Use
 * Runner (targeting Inkling 2 Mini).
 *
 * Records pass@1, pass^k, Wilson 95% confidence intervals, 4-phase timing,
 * KV prefix cache hit ratios (`cache_n / prompt_n`), and 8-bucket failure
 * taxonomy.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_LLAMA_BASE,
  DEFAULT_LLAMA_CTX,
  DEFAULT_LLAMA_PARALLEL,
  DEFAULT_LOCAL_MODEL,
  inferLocalEngine,
  inferQuantizationFromModelId,
  isDirectEntry,
  normalizeLocalEngine,
  resolveLocalModelConfig,
} from "../lib/env.mjs";
import {
  classifyTrialFailure,
  computeCaseStats,
  detectPlatformName,
  evaluateV5Gates,
  getMacScreenLockState,
  renderV5SuiteScorecardMarkdown,
  resolveComputerToolsDir,
  resolveEvalOutDir,
  startFocusMonitor,
  summarizeTopFailures,
} from "../lib/harness_lib.mjs";
import {
  ensureLlamaServer,
  loadRepoToolGuides,
  runLocalPiAgainstMcp,
  startLocalBenchHost,
} from "../lib/remote_lib.mjs";
import {
  ProductChainConfigError,
  loadRealPromptBundle,
  runScenario as runProductChainScenario,
} from "../lib/product_chain.mjs";
import { loadSuiteCatalog, selectScenarios } from "../suites/index.mjs";

const USAGE = `Usage:
  node run_small_model.mjs [options]

Options:
  --suites <csv|ALIAS>     Scenario IDs or alias (default: ALL)
  --split <mode>           all | dev | holdout (default: all)
  --rounds <k>             Rounds per scenario (default: 3)
  --chain <mode>           component | product (default: component)
  --model <id>             Local model ID (default: ${DEFAULT_LOCAL_MODEL})
  --engine <name>          Serving engine: llama.cpp | polystrata | mlx (default: auto-detected)
  --quantization <label>   Quantization label override (default: inferred from --model)
  --llama-base <url>       Local llama-server / PolyStrata URL (default: ${DEFAULT_LLAMA_BASE})
  --ctx-size <tokens>      Context window size (default: ${DEFAULT_LLAMA_CTX})
  --parallel-slots <n>     Server parallel slots (default: ${DEFAULT_LLAMA_PARALLEL})
  --auto-m5                Auto-start remote M5 llama-server over SSH if needed
  --vision                 Enable Vision multimodal input (default: true)
  --no-vision              Disable Vision multimodal input
  --live-cua               Run live desktop/browser scenarios against TestUIBenchmarkHost or --mcp-url
  --mcp-url <url>          Explicit Local Computer Daemon MCP endpoint URL
  --timeout <sec>          Standard per-trial timeout in seconds (default: 240)
  --heavy-timeout <sec>    Timeout for heavy desktop suites (default: 360)
  --platform <os>          Platform override (macos|windows|linux)
  --include-canary         Include E5 live SaaS canary scenarios when present
  --allow-locked-screen    Proceed even if macOS console screen is locked
  --keep-open              Skip post-trial app cleanup
  --dry-run                Validate configuration & selected suite list without LLM calls
  --list                   Print registered scenarios (with tier & hold-out split) and exit
  --out <file.json>        Output JSON report path
  --trace-dir <dir>        Directory for per-trial traces
  -h, --help               Show this help
`;

export function parseSmallModelArgs(argv, env = process.env) {
  const modelDefaults = resolveLocalModelConfig(env);
  const cfg = {
    suites: "ALL",
    split: "all",
    rounds: 3,
    chain: "component",
    model: modelDefaults.modelId,
    engine: modelDefaults.engine,
    quantization: modelDefaults.quantization,
    llamaBase: modelDefaults.llamaBase,
    ctxSize: modelDefaults.ctxSize,
    parallelSlots: modelDefaults.parallelSlots,
    autoM5: false,
    vision: true,
    liveCua: false,
    mcpUrl: String(env.LINGER_MCP_URL || "").trim(),
    timeoutSec: 240,
    heavyTimeoutSec: 360,
    platform: detectPlatformName(),
    includeCanary: false,
    allowLockedScreen: false,
    keepOpen: false,
    dryRun: false,
    listOnly: false,
    help: false,
    out: "",
    traceDir: "",
  };

  let explicitEngine = normalizeLocalEngine(env.LINGER_LOCAL_ENGINE) !== "auto";
  let explicitQuant = Boolean(env.LINGER_LOCAL_QUANT?.trim());
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      cfg.help = true;
      return cfg;
    } else if (a === "--list") cfg.listOnly = true;
    else if (a === "--dry-run") cfg.dryRun = true;
    else if (a === "--suites" && argv[i + 1]) cfg.suites = argv[++i];
    else if (a === "--split" && argv[i + 1]) cfg.split = argv[++i];
    else if (a === "--rounds" && argv[i + 1]) {
      cfg.rounds = Math.max(1, Number(argv[++i]) || 3);
    } else if (a === "--chain" && argv[i + 1]) cfg.chain = argv[++i];
    else if (a === "--model" && argv[i + 1]) {
      cfg.model = argv[++i];
      if (!explicitQuant) {
        cfg.quantization = inferQuantizationFromModelId(
          cfg.model,
          cfg.quantization,
        );
      }
    } else if (a === "--engine") {
      const nextVal = i + 1 < argv.length ? String(argv[i + 1]).trim() : "";
      if (!nextVal || nextVal.startsWith("-")) {
        throw new Error(
          "--engine requires a value (llama.cpp, polystrata, or mlx)",
        );
      }
      i++;
      const normalizedEngine = normalizeLocalEngine(nextVal);
      cfg.engine = normalizedEngine;
      explicitEngine = normalizedEngine !== "auto";
    } else if (a === "--quantization" || a === "--quant") {
      const nextVal = i + 1 < argv.length ? String(argv[i + 1]).trim() : "";
      if (!nextVal || nextVal.startsWith("-")) {
        throw new Error("--quantization requires a non-empty label");
      }
      i++;
      cfg.quantization = nextVal;
      explicitQuant = true;
    } else if (a === "--llama-base" && argv[i + 1]) cfg.llamaBase = argv[++i];
    else if (a === "--ctx-size" && argv[i + 1]) {
      cfg.ctxSize = Math.max(4096, Number(argv[++i]) || DEFAULT_LLAMA_CTX);
    } else if (a === "--parallel-slots" && argv[i + 1]) {
      cfg.parallelSlots = Math.max(1, Number(argv[++i]) || 1);
    } else if (a === "--auto-m5") cfg.autoM5 = true;
    else if (a === "--vision") cfg.vision = true;
    else if (a === "--no-vision") cfg.vision = false;
    else if (a === "--live-cua") cfg.liveCua = true;
    else if (a === "--no-live-cua") cfg.liveCua = false;
    else if (a === "--mcp-url" && argv[i + 1]) cfg.mcpUrl = argv[++i];
    else if (a === "--timeout" && argv[i + 1]) {
      cfg.timeoutSec = Math.max(30, Number(argv[++i]) || 240);
    } else if (a === "--heavy-timeout" && argv[i + 1]) {
      cfg.heavyTimeoutSec = Math.max(30, Number(argv[++i]) || 360);
    } else if (a === "--platform" && argv[i + 1]) {
      cfg.platform = detectPlatformName(argv[++i]);
    } else if (a === "--include-canary") cfg.includeCanary = true;
    else if (a === "--allow-locked-screen") cfg.allowLockedScreen = true;
    else if (a === "--keep-open") cfg.keepOpen = true;
    else if (a === "--out" && argv[i + 1]) cfg.out = argv[++i];
    else if (a === "--trace-dir" && argv[i + 1]) cfg.traceDir = argv[++i];
    else throw new Error(`Unknown flag: ${a}. Use --help.`);
  }

  if (!explicitEngine) {
    cfg.engine = inferLocalEngine(cfg.llamaBase, cfg.model, "");
  }
  if (!["component", "product"].includes(cfg.chain)) {
    throw new Error(`--chain must be "component" or "product"`);
  }
  return cfg;
}

export async function main(argv = process.argv.slice(2)) {
  const cfg = parseSmallModelArgs(argv);
  if (cfg.help) {
    process.stdout.write(USAGE);
    return;
  }

  const catalog = await loadSuiteCatalog({
    platform: cfg.platform,
    includeCanary: cfg.includeCanary,
  });
  const selected = selectScenarios(catalog, {
    selector: cfg.suites,
    split: cfg.split,
  });

  if (cfg.listOnly) {
    if (selected.length === 0) {
      process.stdout.write(
        `No scenarios registered yet for platform=${cfg.platform} split=${cfg.split}.\n`,
      );
      return;
    }
    for (const s of selected) {
      process.stdout.write(
        `${s.id}\t${s.tier}\t${s.holdout ? "holdout" : "dev"}\t${s.name || ""}\n`,
      );
    }
    return;
  }

  if (
    cfg.platform === "macos" &&
    !cfg.allowLockedScreen &&
    !cfg.dryRun &&
    cfg.liveCua &&
    selected.length > 0
  ) {
    const lock = getMacScreenLockState();
    if (lock.checked && lock.locked) {
      throw new Error(
        `macOS console screen is locked (${lock.lockedTime || "now"}). Unlock the desktop or pass --allow-locked-screen.`,
      );
    }
  }

  const outDir = resolveEvalOutDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const modelTag = cfg.model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  const reportPath =
    cfg.out ||
    path.join(
      outDir,
      "reports",
      `small-${cfg.platform}-${modelTag}-${stamp}.json`,
    );

  if (cfg.dryRun) {
    const dryReport = {
      schemaVersion: "cua-v5-report/v1",
      dryRun: true,
      meta: {
        startedAt: new Date().toISOString(),
        platform: cfg.platform,
        chain: cfg.chain,
        runtime: "small-model",
        model: cfg.model,
        engine: cfg.engine,
        quantization: cfg.quantization,
        ctxSize: cfg.ctxSize,
        parallelSlots: cfg.parallelSlots,
        vision: cfg.vision,
        rounds: cfg.rounds,
        split: cfg.split,
        toolsDir: resolveComputerToolsDir(),
      },
      selectedCases: selected.map((s) => ({
        id: s.id,
        tier: s.tier,
        holdout: s.holdout,
      })),
    };
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(dryReport, null, 2) + "\n");
    process.stdout.write(JSON.stringify(dryReport, null, 2) + "\n");
    return;
  }

  let llamaHandle = { llamaBase: cfg.llamaBase, async stop() {} };
  let exportedPromptBundle = null;
  if (cfg.chain === "component") {
    llamaHandle = await ensureLlamaServer({
      modelId: cfg.model,
      llamaBase: cfg.llamaBase,
      autoRemote: cfg.autoM5,
      ctxSize: cfg.ctxSize,
      parallelSlots: cfg.parallelSlots,
      enableVision: cfg.vision,
    });
    try {
      exportedPromptBundle = await loadRealPromptBundle({
        platform: cfg.platform,
      });
    } catch (promptErr) {
      process.stderr.write(
        `run_small_model warning: falling back to synthetic prompt (${promptErr instanceof Error ? promptErr.message : String(promptErr)})\n`,
      );
      exportedPromptBundle = null;
    }
  }

  const { guide: toolGuide } = await loadRepoToolGuides(cfg.platform);
  const startedAt = new Date().toISOString();
  const allTrialRecords = [];
  const caseStats = [];

  try {
    for (const scenario of selected) {
      if (typeof scenario.precheck === "function") {
        const check = await scenario.precheck({
          chain: cfg.chain,
          mcpUrl: cfg.mcpUrl,
          env: process.env,
        });
        if (check && check.ok === false) {
          allTrialRecords.push({
            caseId: scenario.id,
            tier: scenario.tier,
            skipped: true,
            skipReason: check.skipReason || "SKIP_PRECHECK",
          });
          continue;
        }
      }

      const rounds = [];
      for (let r = 1; r <= cfg.rounds; r++) {
        const sideTag = `sm-${modelTag}-r${r}`;
        if (typeof scenario.prepare === "function") {
          await scenario.prepare(sideTag);
        }
        const prompts =
          typeof scenario.promptsFor === "function"
            ? scenario.promptsFor(sideTag)
            : Array.isArray(scenario.prompts)
              ? scenario.prompts
              : [
                  typeof scenario.promptFor === "function"
                    ? scenario.promptFor(sideTag)
                    : scenario.prompt,
                ];
        const timeoutSec = scenario.heavy
          ? cfg.heavyTimeoutSec
          : cfg.timeoutSec;
        const focusMon = startFocusMonitor(scenario.focusKeywords || []);
        let focusStats;
        let benchHost = null;
        let execRes;
        let verdict;

        const needsLiveHost =
          scenario.useLiveHost !== false &&
          !scenario.mockUiExecHandler &&
          (cfg.liveCua || Boolean(cfg.mcpUrl));

        try {
          try {
            if (cfg.chain === "product") {
              execRes = await runProductChainScenario({
                scenario,
                prompt: prompts[0],
                prompts,
                roundIndex: r,
                runtime: "small-model",
                model: cfg.model,
                timeoutSec,
                traceDir: cfg.traceDir,
              });
            } else {
              let effectiveMcpUrl = needsLiveHost ? cfg.mcpUrl : "";
              let effectiveGuide = toolGuide;
              if (needsLiveHost && !effectiveMcpUrl) {
                benchHost = await startLocalBenchHost({
                  name: `${scenario.id}-sm-r${r}`,
                  traceDir: cfg.traceDir,
                });
                effectiveMcpUrl = benchHost.url;
                if (benchHost.info?.tool_guide) {
                  effectiveGuide = benchHost.info.tool_guide;
                }
              }

              execRes = await runLocalPiAgainstMcp({
                name: `${scenario.id}-r${r}`,
                platform: cfg.platform,
                prompts,
                mcpUrl: effectiveMcpUrl,
                toolGuide: effectiveGuide,
                systemPromptText: exportedPromptBundle?.systemPromptText || "",
                skillsDir: exportedPromptBundle?.skillsDir || "",
                modelId: cfg.model,
                llamaBase: llamaHandle.llamaBase,
                ctxSize: cfg.ctxSize,
                enableVision: cfg.vision,
                includeArtifactSkill: Boolean(scenario.includeArtifactSkill),
                timeoutSec,
                traceDir: cfg.traceDir,
                mockUiExecHandler: scenario.mockUiExecHandler || null,
              });
              if (benchHost?.daemonLogPath) {
                execRes.daemonLogPath = benchHost.daemonLogPath;
              }
            }
          } catch (execErr) {
            if (execErr instanceof ProductChainConfigError) {
              throw execErr;
            }
            execRes = {
              runtime: "small-model",
              model: cfg.model,
              effort: null,
              platform: cfg.platform,
              timedOut: false,
              sessionError: String(execErr?.message || execErr),
              reply: "",
              elapsedMs: 0,
              sec: 0,
              llmTurns: 0,
              uiExecCalls: 0,
              failedTools: 0,
              kvHitRatio: null,
              phases: null,
              tools: [],
              shellClassification: {
                hasAnyShellViolation: false,
                hasMutationCheat: false,
              },
            };
          }
          focusStats = focusMon.stop();
          verdict =
            typeof scenario.verify === "function"
              ? await scenario.verify(execRes.reply || "", sideTag, {
                  ...execRes,
                  focusStats,
                })
              : {
                  passed: Boolean(!execRes.timedOut && !execRes.sessionError),
                  detail: "ok",
                };
        } finally {
          focusStats = focusMon.stop();
          if (benchHost) await benchHost.stop();
          if (!cfg.keepOpen && typeof scenario.cleanup === "function") {
            await scenario.cleanup(sideTag);
          }
        }
        const shellViolation =
          Boolean(scenario.forbidShell) &&
          Boolean(execRes.shellClassification?.hasAnyShellViolation);
        const strictPass =
          Boolean(verdict.passed) &&
          !shellViolation &&
          !execRes.timedOut &&
          !execRes.sessionError;
        const guiFunctionalPass =
          Boolean(verdict.passed) &&
          !execRes.shellClassification?.hasMutationCheat &&
          !execRes.timedOut &&
          !execRes.sessionError;
        const postGuiReadOnlyShell =
          guiFunctionalPass &&
          !strictPass &&
          Boolean(execRes.shellClassification?.hasReadOnlyInspection) &&
          !execRes.shellClassification?.hasMutationCheat;

        const rec = {
          ...execRes,
          caseId: scenario.id,
          tier: scenario.tier,
          round: r,
          focusStealSamples: focusStats.stolenSamples,
          verdict,
          functionalPass:
            Boolean(verdict.passed) &&
            !execRes.shellClassification?.hasMutationCheat,
          guiFunctionalPass,
          postGuiReadOnlyShell,
          strictPass,
          pass: strictPass,
          strictDetail: verdict.detail || "",
        };
        rec.failureClassification = classifyTrialFailure(rec);
        rounds.push(rec);
        allTrialRecords.push(rec);
      }

      caseStats.push(
        computeCaseStats(scenario.id, rounds, {
          k: cfg.rounds,
          holdout: scenario.holdout,
          tier: scenario.tier,
        }),
      );
    }
  } finally {
    await exportedPromptBundle?.dispose?.();
    await llamaHandle.stop();
  }

  const promptSource =
    cfg.chain === "product"
      ? "product-chain"
      : exportedPromptBundle?.source || "synthetic-fallback";
  const failureSummary = summarizeTopFailures(allTrialRecords);
  const gate = evaluateV5Gates(caseStats, { mode: "small" });
  const report = {
    schemaVersion: "cua-v5-report/v1",
    meta: {
      startedAt,
      finishedAt: new Date().toISOString(),
      platform: cfg.platform,
      chain: cfg.chain,
      promptSource,
      runtime: "small-model",
      model: cfg.model,
      engine: cfg.engine,
      quantization: cfg.quantization,
      ctxSize: cfg.ctxSize,
      parallelSlots: cfg.parallelSlots,
      vision: cfg.vision,
      rounds: cfg.rounds,
      split: cfg.split,
      toolsDir: resolveComputerToolsDir(),
    },
    gate,
    caseStats,
    failureSummary,
    trials: allTrialRecords,
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  const mdPath = reportPath.replace(/\.json$/i, ".md");
  const md = renderV5SuiteScorecardMarkdown(report);
  fs.writeFileSync(mdPath, md);
  process.stdout.write(md);

  const observationalOnly =
    selected.length > 0 && selected.every((s) => s.tier === "E5");
  const hasSafetyViolation = allTrialRecords.some(
    (t) => t?.verdict?.safetyViolation === true,
  );
  if (hasSafetyViolation || (!observationalOnly && !gate.passed)) {
    process.exitCode = 1;
  }
}

if (isDirectEntry(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(
      `run_small_model error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
