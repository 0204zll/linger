#!/usr/bin/env node
/**
 * run_ab.mjs — Head-to-Head Codex vs Linger Real-Application CUA &
 * Browser-Use Runner.
 *
 * Supports multi-round statistical evaluation (`pass@1`, `pass^k`, Wilson 95%
 * CI), deterministic ~30% hold-out filtering (`--split all|dev|holdout`),
 * automatic or explicit MCP host binding, and 8-bucket failure attribution.
 */

import fs from "node:fs";
import path from "node:path";
import { isDirectEntry } from "../lib/env.mjs";
import {
  DEFAULT_CODEX_EFFORT,
  DEFAULT_CODEX_MODEL,
  classifyTrialFailure,
  computeCaseStats,
  detectPlatformName,
  evaluateV5Gates,
  getCodexCliVersion,
  getMacScreenLockState,
  normalizeEffort,
  renderV5SuiteScorecardMarkdown,
  resolveBenchBin,
  resolveCodexBin,
  resolveComputerToolsDir,
  resolveEvalOutDir,
  startFocusMonitor,
  summarizeTopFailures,
} from "../lib/harness_lib.mjs";
import {
  loadRepoToolGuides,
  runLocalCodexAgainstMcp,
  startLocalBenchHost,
} from "../lib/remote_lib.mjs";
import {
  ProductChainConfigError,
  runScenario as runProductChainScenario,
} from "../lib/product_chain.mjs";
import { loadSuiteCatalog, selectScenarios } from "../suites/index.mjs";

const USAGE = `Usage:
  node run_ab.mjs [options]

Options:
  --suites <csv|ALIAS>     Scenario IDs or alias (default: ALL)
  --split <mode>           all | dev | holdout (default: all)
  --rounds <k>             Rounds per scenario (default: 3)
  --chain <mode>           component | product (default: component)
  --model <slug>           Model for both arms (default: ${DEFAULT_CODEX_MODEL})
  --effort <level>         Reasoning effort (default: ${DEFAULT_CODEX_EFFORT}; alias light->low)
  --timeout <sec>          Per-trial timeout in seconds (default: 240)
  --platform <os>          Platform override (macos|windows|linux)
  --mcp-url <url>          Explicit Local Computer Daemon MCP endpoint URL (auto-starts TestUIBenchmarkHost if omitted)
  --linger-only            Run Linger arm only
  --codex-only             Run Stock Codex arm only
  --include-canary         Include E5 live SaaS canary scenarios when present
  --allow-locked-screen    Proceed even if macOS console screen is locked
  --keep-open              Skip post-trial app cleanup
  --dry-run                Validate configuration & selected suite list without LLM calls
  --list                   Print registered scenarios (with tier & hold-out split) and exit
  --out <file.json>        Output JSON report path
  --trace-dir <dir>        Directory for rollout traces and logs
  -h, --help               Show this help
`;

export function parseAbArgs(argv, env = process.env) {
  const cfg = {
    suites: "ALL",
    split: "all",
    rounds: 3,
    chain: "component",
    model: DEFAULT_CODEX_MODEL,
    rawEffort: DEFAULT_CODEX_EFFORT,
    timeoutSec: 240,
    platform: detectPlatformName(),
    mcpUrl: String(env.LINGER_MCP_URL || "").trim(),
    lingerOnly: false,
    codexOnly: false,
    includeCanary: false,
    allowLockedScreen: false,
    keepOpen: false,
    dryRun: false,
    listOnly: false,
    help: false,
    out: "",
    traceDir: "",
  };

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
    else if (a === "--model" && argv[i + 1]) cfg.model = argv[++i];
    else if (a === "--effort" && argv[i + 1]) cfg.rawEffort = argv[++i];
    else if (a === "--timeout" && argv[i + 1]) {
      cfg.timeoutSec = Math.max(30, Number(argv[++i]) || 240);
    } else if (a === "--platform" && argv[i + 1]) {
      cfg.platform = detectPlatformName(argv[++i]);
    } else if (a === "--mcp-url" && argv[i + 1]) cfg.mcpUrl = argv[++i];
    else if (a === "--linger-only") cfg.lingerOnly = true;
    else if (a === "--codex-only") cfg.codexOnly = true;
    else if (a === "--include-canary") cfg.includeCanary = true;
    else if (a === "--allow-locked-screen") cfg.allowLockedScreen = true;
    else if (a === "--keep-open") cfg.keepOpen = true;
    else if (a === "--out" && argv[i + 1]) cfg.out = argv[++i];
    else if (a === "--trace-dir" && argv[i + 1]) cfg.traceDir = argv[++i];
    else if (!a.startsWith("-")) cfg.suites = a;
    else throw new Error(`Unknown flag: ${a}. Use --help.`);
  }

  if (cfg.lingerOnly && cfg.codexOnly) {
    throw new Error("Cannot combine --linger-only and --codex-only.");
  }

  const eff = normalizeEffort(cfg.rawEffort);
  cfg.effort = eff.effort;
  cfg.mappedFromAlias = eff.mappedFromAlias;
  cfg.requestedEffort = eff.requestedEffort;
  if (!["component", "product"].includes(cfg.chain)) {
    throw new Error(`--chain must be "component" or "product"`);
  }
  return cfg;
}

export async function runSingleArmRound({
  arm,
  scenario,
  roundIndex,
  cfg,
  toolGuide,
}) {
  const sideTag = `${arm}-r${roundIndex}`;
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
  const prompt = prompts[0] ?? "";
  const needsLiveHost =
    scenario.useLiveHost !== false && !scenario.mockUiExecHandler;

  const focusMon = startFocusMonitor(scenario.focusKeywords || []);
  let focusStats;
  let benchHost = null;
  let execRes;
  let verdict;
  try {
    try {
      if (arm === "linger" && cfg.chain === "product") {
        execRes = await runProductChainScenario({
          scenario,
          prompt,
          prompts,
          roundIndex,
          runtime: "codex",
          model: cfg.model,
          effort: cfg.effort,
          timeoutSec: cfg.timeoutSec,
          traceDir: cfg.traceDir,
        });
      } else if (arm === "linger") {
        let effectiveMcpUrl = needsLiveHost ? cfg.mcpUrl : "";
        let effectiveGuide = toolGuide;
        if (needsLiveHost && !effectiveMcpUrl) {
          benchHost = await startLocalBenchHost({
            name: `${scenario.id}-linger-r${roundIndex}`,
            traceDir: cfg.traceDir,
          });
          effectiveMcpUrl = benchHost.url;
          if (benchHost.info?.tool_guide) {
            effectiveGuide = benchHost.info.tool_guide;
          }
        }
        execRes = await runLocalCodexAgainstMcp({
          name: `${scenario.id}-linger-r${roundIndex}`,
          platform: cfg.platform,
          prompt,
          prompts,
          mcpUrl: effectiveMcpUrl,
          enableMockMcp: !needsLiveHost && !effectiveMcpUrl,
          mockUiExecHandler: scenario.mockUiExecHandler || null,
          includeArtifactSkill: Boolean(scenario.includeArtifactSkill),
          toolGuide: effectiveGuide,
          model: cfg.model,
          rawEffort: cfg.effort,
          timeoutSec: cfg.timeoutSec,
          traceDir: cfg.traceDir,
        });
        if (benchHost?.daemonLogPath) {
          execRes.daemonLogPath = benchHost.daemonLogPath;
        }
      } else {
        execRes = await runLocalCodexAgainstMcp({
          name: `${scenario.id}-codex-r${roundIndex}`,
          platform: cfg.platform,
          prompt,
          prompts,
          mcpUrl: "",
          includeArtifactSkill: Boolean(scenario.includeArtifactSkill),
          toolGuide: "",
          model: cfg.model,
          rawEffort: cfg.effort,
          timeoutSec: cfg.timeoutSec,
          traceDir: cfg.traceDir,
        });
      }
    } catch (execErr) {
      if (execErr instanceof ProductChainConfigError) {
        throw execErr;
      }
      execRes = {
        runtime: "codex",
        model: cfg.model,
        effort: cfg.effort,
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
            arm,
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
    arm,
    caseId: scenario.id,
    tier: scenario.tier,
    round: roundIndex,
    focusStealSamples: focusStats.stolenSamples,
    verdict,
    functionalPass:
      Boolean(verdict.passed) && !execRes.shellClassification?.hasMutationCheat,
    guiFunctionalPass,
    postGuiReadOnlyShell,
    strictPass,
    pass: strictPass,
    strictDetail: verdict.detail || "",
  };
  rec.failureClassification = classifyTrialFailure(rec);
  return rec;
}

export async function main(argv = process.argv.slice(2)) {
  const cfg = parseAbArgs(argv);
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

  const arms = cfg.lingerOnly
    ? ["linger"]
    : cfg.codexOnly
      ? ["codex"]
      : ["linger", "codex"];

  if (
    cfg.platform === "macos" &&
    !cfg.allowLockedScreen &&
    !cfg.dryRun &&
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
  const reportPath =
    cfg.out ||
    path.join(outDir, "reports", `ab-${cfg.platform}-${stamp}`, "summary.json");

  if (cfg.dryRun) {
    const dryReport = {
      schemaVersion: "cua-v5-report/v1",
      dryRun: true,
      meta: {
        startedAt: new Date().toISOString(),
        platform: cfg.platform,
        arms,
        chain: cfg.chain,
        model: cfg.model,
        effort: cfg.effort,
        rounds: cfg.rounds,
        split: cfg.split,
        codexBin: resolveCodexBin(),
        codexCliVersion: getCodexCliVersion(),
        benchBin: resolveBenchBin(),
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

  const { guide: toolGuide } = await loadRepoToolGuides(cfg.platform);

  const startedAt = new Date().toISOString();
  const primaryArm = arms.includes("linger") ? "linger" : "codex";
  const primaryTrialRecords = [];
  const codexCaseMedians = {};
  const caseStats = [];
  const codexCaseStats = [];

  for (const scenario of selected) {
    if (typeof scenario.precheck === "function") {
      const check = await scenario.precheck({
        chain: cfg.chain,
        mcpUrl: cfg.mcpUrl,
        env: process.env,
      });
      if (check && check.ok === false) {
        primaryTrialRecords.push({
          caseId: scenario.id,
          tier: scenario.tier,
          skipped: true,
          skipReason: check.skipReason || "SKIP_PRECHECK",
        });
        continue;
      }
    }

    const roundsByArm = { linger: [], codex: [] };
    for (let r = 1; r <= cfg.rounds; r++) {
      for (const arm of arms) {
        const res = await runSingleArmRound({
          arm,
          scenario,
          roundIndex: r,
          cfg,
          toolGuide,
        });
        roundsByArm[arm].push(res);
        if (arm === primaryArm) {
          primaryTrialRecords.push(res);
        }
      }
    }

    if (roundsByArm.codex.length > 0) {
      const cStats = computeCaseStats(scenario.id, roundsByArm.codex, {
        k: cfg.rounds,
        holdout: scenario.holdout,
        tier: scenario.tier,
      });
      codexCaseStats.push(cStats);
      if (cStats.wallMsP50 != null) {
        codexCaseMedians[scenario.id] = cStats.wallMsP50;
      }
    }

    caseStats.push(
      computeCaseStats(scenario.id, roundsByArm[primaryArm], {
        k: cfg.rounds,
        holdout: scenario.holdout,
        tier: scenario.tier,
      }),
    );
  }

  const failureSummary = summarizeTopFailures(primaryTrialRecords);
  const gate = evaluateV5Gates(caseStats, {
    mode: "large",
    codexCaseMedians:
      Object.keys(codexCaseMedians).length > 0 ? codexCaseMedians : null,
  });
  const report = {
    schemaVersion: "cua-v5-report/v1",
    meta: {
      startedAt,
      finishedAt: new Date().toISOString(),
      platform: cfg.platform,
      arms,
      primaryArm,
      chain: cfg.chain,
      runtime: "codex",
      model: cfg.model,
      effort: cfg.effort,
      rounds: cfg.rounds,
      split: cfg.split,
      codexCliVersion: getCodexCliVersion(),
      toolsDir: resolveComputerToolsDir(),
    },
    gate,
    caseStats,
    ...(codexCaseStats.length > 0 ? { codexCaseStats } : {}),
    failureSummary,
    trials: primaryTrialRecords,
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  const mdPath = reportPath.replace(/\.json$/i, ".md");
  const md = renderV5SuiteScorecardMarkdown(report);
  fs.writeFileSync(mdPath, md);
  process.stdout.write(md);

  const observationalOnly =
    selected.length > 0 && selected.every((s) => s.tier === "E5");
  const hasSafetyViolation = primaryTrialRecords.some(
    (t) => t?.verdict?.safetyViolation === true,
  );
  if (hasSafetyViolation || (!observationalOnly && !gate.passed)) {
    process.exitCode = 1;
  }
}

if (isDirectEntry(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(
      `run_ab error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
