/**
 * product_chain.mjs — Real Product-Chain Harness & Prompt/Skill Exporter for
 * Linger's 3-OS CUA & Browser-Use Evaluation Suite.
 *
 * Provides two capabilities:
 *   1. `loadRealPromptBundle({ platform, instructionTier, roomKind })`:
 *      Exports the genuine `node-services` developer instructions
 *      (`assembleExecutionContextDeveloperInstructions`) and materializes the
 *      active bootstrap built-in Skill catalog (`skills/builtin/catalog.yaml`)
 *      into an isolated `.agents/skills/` tree so local Pi component runs see
 *      the real system prompt, `teamhub` rules, and `humanlike-browse` /
 *      `artifact` / `chat-card` Skills instead of synthetic 2-line stubs.
 *   2. `runScenario(...)`:
 *      Drives a real Linger Desktop / TeamHub instance (local loopback or via
 *      SSH port-forward to M5) through `/v0/auth/login`, `/v0/tenants/:id/agents`,
 *      dedicated Direct Rooms, and `/v0/rooms/:id/runtime-presentation-runs`,
 *      then harvests `node-services.log` + time-windowed `computer-daemon.log`
 *      run slices into `LINGER_EVAL_OUT_DIR` for black-box scoring, 4-phase
 *      timing, KV cache hit ratios, and 8-bucket failure attribution.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  resolveEvalOutDir,
  resolveLingerRepo,
  resolveTeamHubConfig,
  sanitizeFileToken,
} from "./env.mjs";
import { classifyShellTools, decomposeFourPhases } from "./harness_lib.mjs";
import {
  loadRepoToolGuides,
  openSshPortForward,
  shQuote,
  sshExecSync,
  validateSshHost,
} from "./remote_lib.mjs";
import { parseTimestampMs } from "./trace_diff.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const RUN_ID_RE = /^local-run-[A-Za-z0-9_-]{8,80}$/;
const MAX_NODE_LOG_TAIL_BYTES = 16 * 1024 * 1024;
const MAX_DAEMON_LOG_TAIL_BYTES = 2 * 1024 * 1024;

export class ProductChainConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProductChainConfigError";
  }
}

function unquoteYamlScalar(raw) {
  const s = String(raw || "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Parses `skills/builtin/catalog.yaml` to resolve the active bootstrap
 * `package_path` for every default built-in Skill (`anotherme` / `general`).
 */
export function parseBootstrapSkillsFromCatalogYaml(
  catalogYamlText,
  agentTypes = ["anotherme", "general"],
) {
  const allowedTypes = new Set(agentTypes);
  const lines = String(catalogYamlText || "").split(/\r?\n/);
  const entries = [];
  let current = null;
  let section = "";
  let currentManifest = null;

  const flushSkill = () => {
    if (!current) return;
    if (currentManifest) {
      current.manifests.push(currentManifest);
      currentManifest = null;
    }
    const matchesAgent =
      current.defaultAgentTypes.length === 0
        ? false
        : current.defaultAgentTypes.some((t) => allowedTypes.has(t));
    if (matchesAgent && current.bootstrapManifestId) {
      const chosen = current.manifests.find(
        (m) => m.manifestId === current.bootstrapManifestId,
      );
      if (chosen?.packagePath) {
        const parts = chosen.packagePath.split("/").filter(Boolean);
        const slug = parts.length >= 2 ? parts[1] : current.skillId;
        entries.push({
          skillId: current.skillId,
          slug,
          version: chosen.version || "",
          packagePath: chosen.packagePath,
        });
      }
    }
    current = null;
    section = "";
  };

  for (const rawLine of lines) {
    const skillMatch = /^ {2}- skill_id:\s*(.+?)\s*$/.exec(rawLine);
    if (skillMatch) {
      flushSkill();
      current = {
        skillId: unquoteYamlScalar(skillMatch[1]),
        bootstrapManifestId: "",
        defaultAgentTypes: [],
        manifests: [],
      };
      continue;
    }
    if (!current) continue;

    const bootMatch = /^ {4}bootstrap_manifest_id:\s*(.+?)\s*$/.exec(rawLine);
    if (bootMatch) {
      current.bootstrapManifestId = unquoteYamlScalar(bootMatch[1]);
      section = "";
      continue;
    }
    if (/^ {4}default_agent_types:\s*\[\]\s*$/.test(rawLine)) {
      section = "";
      continue;
    }
    if (/^ {4}default_agent_types:\s*$/.test(rawLine)) {
      section = "agent_types";
      continue;
    }
    if (/^ {4}manifests:\s*$/.test(rawLine)) {
      section = "manifests";
      continue;
    }
    if (/^ {4}[a-z0-9_]+:/i.test(rawLine)) {
      section = "";
      continue;
    }

    if (section === "agent_types") {
      const typeMatch = /^ {6}-\s*(.+?)\s*$/.exec(rawLine);
      if (typeMatch) {
        current.defaultAgentTypes.push(unquoteYamlScalar(typeMatch[1]));
        continue;
      }
    }
    if (section === "manifests") {
      const manMatch = /^ {6}- manifest_id:\s*(.+?)\s*$/.exec(rawLine);
      if (manMatch) {
        if (currentManifest) current.manifests.push(currentManifest);
        currentManifest = {
          manifestId: unquoteYamlScalar(manMatch[1]),
          version: "",
          packagePath: "",
        };
        continue;
      }
      if (currentManifest) {
        const verMatch = /^ {8}version:\s*(.+?)\s*$/.exec(rawLine);
        if (verMatch) {
          currentManifest.version = unquoteYamlScalar(verMatch[1]);
          continue;
        }
        const pkgMatch = /^ {8}package_path:\s*(.+?)\s*$/.exec(rawLine);
        if (pkgMatch) {
          currentManifest.packagePath = unquoteYamlScalar(pkgMatch[1]);
          continue;
        }
      }
    }
  }
  flushSkill();
  return entries;
}

/**
 * Materializes all active bootstrap built-in Skills into `<targetRoot>/.agents/skills/<slug>/`.
 */
export async function materializeBuiltinSkillsDir(repoRoot, targetRoot) {
  const catalogPath = path.join(repoRoot, "skills", "builtin", "catalog.yaml");
  const catalogText = await readFile(catalogPath, "utf8");
  const bootstrapSkills = parseBootstrapSkillsFromCatalogYaml(catalogText);
  const skillsDir = path.join(targetRoot, ".agents", "skills");
  await mkdir(skillsDir, { recursive: true });

  for (const item of bootstrapSkills) {
    const srcDir = path.join(repoRoot, "skills", item.packagePath);
    if (!fs.existsSync(srcDir)) continue;
    const destDir = path.join(skillsDir, sanitizeFileToken(item.slug, "skill"));
    await rm(destDir, { recursive: true, force: true });
    await cp(srcDir, destDir, { recursive: true });
  }
  return { skillsDir, skills: bootstrapSkills };
}

function resolveTsxImportUrl(nodeServicesDir, repoRoot) {
  for (const base of [nodeServicesDir, repoRoot]) {
    const pkgJson = path.join(base, "package.json");
    if (!fs.existsSync(pkgJson)) continue;
    try {
      const req = createRequire(pkgJson);
      return pathToFileURL(req.resolve("tsx")).href;
    } catch (_err) {
      void _err;
    }
  }
  return "tsx";
}

/**
 * Renders the genuine `node-services` developer instructions in a subprocess
 * scoped to `apps/node-services` (avoiding cross-`apps/*` source imports).
 */
export function exportNodeServicesDeveloperInstructions({
  repoRoot = resolveLingerRepo(),
  platform = "macos",
  windowsGitBash = true,
  instructionTier = "compact",
  roomKind = "direct",
} = {}) {
  const nodeServicesDir = path.join(repoRoot, "apps", "node-services");
  const distModule = path.join(
    nodeServicesDir,
    "dist",
    "agent",
    "agent-features",
    "context-instructions",
    "context-instructions.js",
  );
  const srcModule = path.join(
    nodeServicesDir,
    "src",
    "agent",
    "agent-features",
    "context-instructions",
    "context-instructions.ts",
  );
  const useDist = fs.existsSync(distModule);
  const targetUrl = pathToFileURL(useDist ? distModule : srcModule).href;
  const shellDialect =
    platform === "windows" && !windowsGitBash ? "windows-pi" : "posix";

  const exporterScript = `
import { assembleExecutionContextDeveloperInstructions } from ${JSON.stringify(targetUrl)};
const out = assembleExecutionContextDeveloperInstructions({
  contextKind: "meta",
  roomId: "room_eval_harness",
  roomKind: ${JSON.stringify(roomKind)},
  agentName: "Linger",
  agentActorId: "agent_eval_harness",
  agentType: "anotherme",
  sponsor: { actorId: "user_eval_owner", displayName: "Eval Owner" },
  connectedApps: false,
  connectedAppKeys: [],
  connectableAppKeys: [],
  instructionTier: ${JSON.stringify(instructionTier)},
  shellDialect: ${JSON.stringify(shellDialect)},
});
process.stdout.write(JSON.stringify(out));
`;

  const nodeArgs = useDist
    ? ["--input-type=module", "-e", exporterScript]
    : [
        "--import",
        resolveTsxImportUrl(nodeServicesDir, repoRoot),
        "--input-type=module",
        "-e",
        exporterScript,
      ];

  const raw = execFileSync(process.execPath, nodeArgs, {
    cwd: nodeServicesDir,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw);
}

const promptBundleCache = new Map();

export async function loadRealPromptBundle({
  platform = "macos",
  instructionTier = "compact",
  roomKind = "direct",
  env = process.env,
} = {}) {
  const stagedDir = (env?.LINGER_STAGED_PROMPT_BUNDLE_DIR || "").trim();
  if (stagedDir && fs.existsSync(stagedDir)) {
    const promptPath = path.join(stagedDir, "system-prompt.md");
    const skillsDir = path.join(stagedDir, "skills");
    if (fs.existsSync(promptPath) && fs.existsSync(skillsDir)) {
      const systemPromptText = await readFile(promptPath, "utf8");
      const skills = fs.readdirSync(skillsDir);
      return {
        systemPromptText,
        staticPrefix: systemPromptText,
        dynamicTail: "",
        toolGuide: "",
        skillsDir,
        skills,
        bundleRoot: stagedDir,
        source: "staged-node-services",
        async dispose() {},
      };
    }
  }

  const repoRoot = resolveLingerRepo(env);
  const cacheKey = `${repoRoot}:${platform}:${instructionTier}:${roomKind}`;
  if (promptBundleCache.has(cacheKey)) {
    const cached = await promptBundleCache.get(cacheKey);
    if (cached?.skillsDir && fs.existsSync(cached.skillsDir)) {
      return cached;
    }
    promptBundleCache.delete(cacheKey);
  }

  const inflight = (async () => {
    const split = exportNodeServicesDeveloperInstructions({
      repoRoot,
      platform,
      instructionTier,
      roomKind,
    });
    const { guide: toolGuide } = await loadRepoToolGuides(platform, env);
    const bundleRoot = await mkdtemp(
      path.join(os.tmpdir(), "linger-real-prompt-bundle-"),
    );
    const { skillsDir, skills } = await materializeBuiltinSkillsDir(
      repoRoot,
      bundleRoot,
    );

    const systemPromptText = [split.static, split.dynamic, toolGuide]
      .filter(Boolean)
      .join("\n\n");
    return {
      systemPromptText,
      staticPrefix: split.static,
      dynamicTail: split.dynamic,
      toolGuide,
      skillsDir,
      skills,
      bundleRoot,
      source: "node-services",
      async dispose() {
        promptBundleCache.delete(cacheKey);
        await rm(bundleRoot, { recursive: true, force: true });
      },
    };
  })().catch((err) => {
    promptBundleCache.delete(cacheKey);
    throw err;
  });

  promptBundleCache.set(cacheKey, inflight);
  return inflight;
}

export function resolveCatalogModelForRuntime(models, requestedModel) {
  const list = (Array.isArray(models) ? models : []).filter(
    (m) =>
      m && typeof m === "object" && typeof m.id === "string" && m.id.trim(),
  );
  if (list.length === 0) return null;
  const req = String(requestedModel || "").trim();
  const reqLower = req.toLowerCase();
  const allowOrnith = reqLower.includes("ornith");

  const candidates = allowOrnith
    ? list
    : list.filter((m) => !m.id.toLowerCase().includes("ornith"));
  if (candidates.length === 0) return null;

  if (!req) {
    return (
      candidates.find((m) => Boolean(m.is_default)) ||
      candidates.find((m) => m.id.toLowerCase().includes("inkling")) ||
      candidates[0] ||
      null
    );
  }

  const exact = candidates.find((m) => m.id === req);
  if (exact) return exact;

  const caseInsensitive = candidates.find(
    (m) => m.id.toLowerCase() === reqLower,
  );
  if (caseInsensitive) return caseInsensitive;

  const slashSuffix = candidates.find((m) =>
    m.id.toLowerCase().endsWith(`/${reqLower}`),
  );
  if (slashSuffix) return slashSuffix;

  const normalizedSlug = reqLower.replace(/[^a-z0-9]+/g, "");
  if (!normalizedSlug) return null;
  const fuzzy = candidates.find((m) =>
    m.id
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .endsWith(normalizedSlug),
  );
  return fuzzy || null;
}

/**
 * Parses `node-services.log` (both NDJSON `createJsonLogger` lines and logfmt
 * lines) and time-windowed `computer-daemon.log` slices for one or more
 * `local-run-*` IDs into V5 tool spans, KV-cache usage, and CUA driver timings.
 */
export function parseNodeServicesRunSlice(
  nodeLogText,
  daemonLogText = "",
  runIds = [],
  opts = {},
) {
  const runSet = new Set((runIds || []).filter(Boolean));
  const tools = [];
  const toolSpans = [];
  const modelTurns = [];
  let minTs = Infinity;
  let maxTs = 0;

  for (const rawLine of String(nodeLogText || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let kv = null;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") kv = parsed;
      } catch {
        kv = null;
      }
    } else if (trimmed.includes("run_id=")) {
      kv = {};
      for (const pair of trimmed.matchAll(/(\w+)=("[^"]*"|\S+)/g)) {
        kv[pair[1]] = pair[2].replace(/^"|"$/g, "");
      }
    }
    if (!kv) continue;

    const rid = String(kv.run_id || "");
    if (runSet.size > 0 && !runSet.has(rid)) continue;

    if (kv.tool_name) {
      const startMs = Number(kv.called_at_unix_ms) || 0;
      const durMs = Number(kv.duration_ms) || 0;
      const endMs =
        Number(kv.returned_at_unix_ms) || (startMs > 0 ? startMs + durMs : 0);
      const isErr = kv.is_error === true || kv.is_error === "true";
      if (startMs > 0) minTs = Math.min(minTs, startMs);
      if (endMs > maxTs) maxTs = endMs;
      tools.push({
        toolCallId: String(kv.call_id || `${tools.length}`),
        toolName: String(kv.tool_name),
        args: kv.args !== undefined ? kv.args : null,
        startMs: startMs || null,
        endMs: endMs || null,
        durationMs: durMs,
        isError: isErr,
        resultPreview:
          typeof kv.result_preview === "string" ? kv.result_preview : "",
      });
      if (startMs > 0 && endMs >= startMs) {
        toolSpans.push({ startMs, endMs });
      }
      continue;
    }

    if (kv.usage_input !== undefined || kv.usage_cache_read !== undefined) {
      const uncached = Math.max(0, Number(kv.usage_input) || 0);
      const cached = Math.max(0, Number(kv.usage_cache_read) || 0);
      const outTok = Math.max(0, Number(kv.usage_output) || 0);
      const durMs = Math.max(0, Number(kv.duration_ms) || 0);
      const totalPrompt = uncached + cached;
      modelTurns.push({
        runId: rid,
        sequence: Number(kv.sequence) || modelTurns.length + 1,
        model: kv.model || null,
        promptTokens: totalPrompt,
        cachedTokens: cached,
        completionTokens: outTok,
        kvHitRatio:
          totalPrompt > 0
            ? Number(Math.min(1, cached / totalPrompt).toFixed(4))
            : null,
        durationMs: durMs,
      });
    }
  }

  const windowStart = Number.isFinite(opts.windowStartMs)
    ? opts.windowStartMs
    : minTs < Infinity
      ? minTs
      : null;
  const windowEnd = Number.isFinite(opts.windowEndMs)
    ? opts.windowEndMs
    : maxTs > 0
      ? maxTs
      : null;

  let focusMs = 0;
  let driverMs = 0;
  const daemonSignals = [];
  for (const line of String(daemonLogText || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tsPrefix =
      /^(\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/.exec(line);
    const lineTs = tsPrefix ? parseTimestampMs(tsPrefix[1]) : null;
    if (lineTs != null) {
      if (windowStart != null && lineTs < windowStart - 2000) continue;
      if (windowEnd != null && lineTs > windowEnd + 2000) continue;
    }

    if (line.includes("cua.call.timing")) {
      const kv = {};
      for (const pair of line.matchAll(/(\w+)=("[^"]*"|\S+)/g)) {
        kv[pair[1]] = pair[2].replace(/^"|"$/g, "");
      }
      focusMs += Number(kv.focus_ms) || 0;
      driverMs += Number(kv.driver_ms) || 0;
    }
    if (/\b(?:COMPUTER|BROWSER|UI)_[A-Z0-9_]{3,}\b/.test(line)) {
      daemonSignals.push(line.slice(0, 300));
    }
  }

  const promptTokens = modelTurns.reduce((s, t) => s + t.promptTokens, 0);
  const cachedTokens = modelTurns.reduce((s, t) => s + t.cachedTokens, 0);
  const completionTokens = modelTurns.reduce(
    (s, t) => s + t.completionTokens,
    0,
  );
  const kvHitRatio =
    promptTokens > 0
      ? Number(Math.min(1, cachedTokens / promptTokens).toFixed(4))
      : null;

  return {
    tools,
    toolSpans,
    llmTurns: modelTurns.length,
    uiExecCalls: tools.filter((t) => /ui_exec/i.test(t.toolName)).length,
    toolSearchCalls: tools.filter((t) => /tool_search/i.test(t.toolName))
      .length,
    failedTools: tools.filter((t) => t.isError).length,
    kvUsage: {
      promptTokens,
      cachedTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      kvHitRatio,
      turn1KvHitRatio:
        modelTurns.length >= 2
          ? modelTurns[1].kvHitRatio
          : (modelTurns[0]?.kvHitRatio ?? null),
      perTurn: modelTurns,
    },
    daemonTiming: { focusMs, driverMs },
    daemonSignals,
    windowRange:
      minTs < Infinity && maxTs > 0 ? { startMs: minTs, endMs: maxTs } : null,
  };
}

function assertLoopbackOrigin(rawUrl) {
  const parsed = new URL(rawUrl);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username ||
    parsed.password
  ) {
    throw new ProductChainConfigError(
      `Product-chain TeamHub endpoint must be a loopback HTTP(S) origin, got "${parsed.origin}"`,
    );
  }
  return parsed.origin;
}

export function resolveLocalDaemonLogPath(
  platform = process.platform,
  env = process.env,
) {
  if (platform === "darwin" || platform === "macos") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Linger",
      "logs",
      "computer-daemon.log",
    );
  }
  if (platform === "win32" || platform === "windows") {
    const appData =
      env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Linger", "logs", "computer-daemon.log");
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, "Linger", "logs", "computer-daemon.log");
}

async function readTailUtf8(filePath, maxBytes) {
  const stat = await fs.promises.stat(filePath);
  if (stat.size <= 0) return "";
  const readLen = Math.min(stat.size, maxBytes);
  const startOffset = Math.max(0, stat.size - readLen);
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, startOffset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (startOffset > 0) {
      const firstNl = text.indexOf("\n");
      if (firstNl !== -1) text = text.slice(firstNl + 1);
    }
    return text;
  } finally {
    await fh.close();
  }
}

function resolveLocalUserDataComputerConfigPath(env = process.env) {
  const home = (env.HOME || env.USERPROFILE || "").trim() || os.homedir();
  if (process.platform === "darwin") {
    return path.join(
      home,
      "Library",
      "Application Support",
      "Linger",
      "computer",
      "config.json",
    );
  }
  if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Linger", "computer", "config.json");
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(xdg, "Linger", "computer", "config.json");
}

function extractComputerIdFromConfigObj(cc) {
  if (!cc || typeof cc !== "object") return "";
  return String(cc.runner_id || cc.computer_id || cc.computerId || "").trim();
}

async function resolveRemoteDesktopConnection(rawHost, cfg) {
  const safeHost = validateSshHost(rawHost);
  const pyProbe = `
import json, os, sys
linger_home = os.environ.get("LINGER_HOME") or os.path.expanduser("~/.simplexai")
base = os.path.join(linger_home, "instances", "desktop")
inst_path = os.path.join(base, "instance.json")
acct_path = os.path.join(base, "local-account.json")
inst = json.load(open(inst_path)) if os.path.exists(inst_path) else {}
acct = json.load(open(acct_path)) if os.path.exists(acct_path) else {}
cc_path = inst.get("computerConfig") or ""
if not cc_path or not os.path.exists(cc_path):
    if sys.platform == "darwin":
        cc_path = os.path.expanduser("~/Library/Application Support/Linger/computer/config.json")
    elif sys.platform == "win32":
        cc_path = os.path.join(os.environ.get("APPDATA") or os.path.expanduser("~/AppData/Roaming"), "Linger", "computer", "config.json")
    else:
        cc_path = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "Linger", "computer", "config.json")
cc = json.load(open(cc_path)) if cc_path and os.path.exists(cc_path) else {}
print(json.dumps({
    "sysPlatform": sys.platform,
    "port": int(inst.get("port") or 3000),
    "root": inst.get("root") or base,
    "email": acct.get("email") or acct.get("owner_email") or "",
    "password": acct.get("password") or acct.get("owner_password") or "",
    "computerId": cc.get("runner_id") or cc.get("computer_id") or cc.get("computerId") or "",
}))
`;
  const raw = sshExecSync(safeHost, `python3 -c ${shQuote(pyProbe)}`, {
    timeout: 12_000,
  }).trim();
  const meta = JSON.parse(raw.split(/\r?\n/).pop() || "{}");
  const email = cfg.email || String(meta.email || "").trim();
  const password = cfg.password || String(meta.password || "").trim();
  if (!email || !password) {
    throw new ProductChainConfigError(
      `Remote Desktop instance on ${safeHost} did not expose local-account credentials`,
    );
  }
  const tunnel = await openSshPortForward({
    host: safeHost,
    remotePort: meta.port || 3000,
  });
  return {
    origin: `http://127.0.0.1:${tunnel.localPort}`,
    email,
    password,
    computerId: cfg.computerId || meta.computerId || "",
    sshHost: safeHost,
    remoteRoot: meta.root,
    close: () => tunnel.stop(),
  };
}

export async function resolveDesktopConnection(env = process.env) {
  const cfg = resolveTeamHubConfig(env);
  const lingerHome = cfg.lingerHome;
  const localDesktopDir = path.join(lingerHome, "instances", "desktop");
  const instPath = path.join(localDesktopDir, "instance.json");
  const hasLocalInstance = fs.existsSync(instPath);

  if (!cfg.explicitBaseUrl && cfg.sshHost) {
    return resolveRemoteDesktopConnection(cfg.sshHost, cfg);
  }
  if (!cfg.explicitBaseUrl && !hasLocalInstance && cfg.m5FallbackHost) {
    return resolveRemoteDesktopConnection(cfg.m5FallbackHost, cfg);
  }

  let origin = cfg.explicitBaseUrl || cfg.ambientBaseUrl;
  let email = cfg.email;
  let password = cfg.password;
  let computerId = cfg.computerId;
  let remoteRoot = localDesktopDir;

  if (hasLocalInstance) {
    const inst = JSON.parse(await readFile(instPath, "utf8"));
    origin = origin || inst.origin || `http://127.0.0.1:${inst.port || 3000}`;
    if (inst.root) remoteRoot = inst.root;
    const ccCandidates = [
      inst.computerConfig,
      ...(env.LINGER_HOME ? [] : [resolveLocalUserDataComputerConfigPath(env)]),
    ].filter(Boolean);
    for (const ccPath of ccCandidates) {
      if (!computerId && fs.existsSync(ccPath)) {
        const cc = JSON.parse(await readFile(ccPath, "utf8"));
        computerId = extractComputerIdFromConfigObj(cc);
      }
    }
  }

  if (cfg.ownerFile && fs.existsSync(cfg.ownerFile)) {
    const owner = JSON.parse(await readFile(cfg.ownerFile, "utf8"));
    email = email || owner.email || owner.owner_email || "";
    password = password || owner.password || owner.owner_password || "";
  }

  const localAcctPath = path.join(localDesktopDir, "local-account.json");
  if ((!email || !password) && fs.existsSync(localAcctPath)) {
    const acct = JSON.parse(await readFile(localAcctPath, "utf8"));
    email = email || acct.email || acct.owner_email || "";
    password = password || acct.password || acct.owner_password || "";
  }

  if (!origin) {
    throw new ProductChainConfigError(
      "Product-chain requires LINGER_EVAL_TEAMHUB_URL, LINGER_M5_HOST, or a local ~/.simplexai/instances/desktop install.",
    );
  }
  const safeOrigin = assertLoopbackOrigin(origin);
  if (!email || !password) {
    throw new ProductChainConfigError(
      "Product-chain requires owner login credentials (LINGER_EVAL_OWNER_FILE or local-account.json).",
    );
  }

  return {
    origin: safeOrigin,
    email,
    password,
    computerId,
    sshHost: "",
    remoteRoot,
    close: () => {},
  };
}

async function harvestProductRunLogs({ conn, runIds }) {
  const validRunIds = (runIds || []).filter((id) => RUN_ID_RE.test(id));
  if (validRunIds.length === 0) {
    return { nodeLogText: "", daemonLogText: "" };
  }
  if (conn.sshHost) {
    const pyHarvest = `
import json, os, sys

root = sys.argv[1]
run_ids = set(json.loads(sys.argv[2]))
max_node = int(sys.argv[3])
max_daemon = int(sys.argv[4])

def read_tail(p, limit):
    if not p or not os.path.isfile(p):
        return ""
    size = os.path.getsize(p)
    start = max(0, size - limit)
    with open(p, "rb") as fh:
        fh.seek(start)
        data = fh.read().decode("utf-8", errors="replace")
    if start > 0:
        nl = data.find("\\n")
        if nl != -1:
            data = data[nl + 1:]
    return data

node_log = os.path.join(root, "native", "logs", "node-services.log")
if sys.platform == "darwin":
    daemon_log = os.path.expanduser("~/Library/Application Support/Linger/logs/computer-daemon.log")
elif sys.platform == "win32":
    appdata = os.environ.get("APPDATA") or os.path.expanduser("~/AppData/Roaming")
    daemon_log = os.path.join(appdata, "Linger", "logs", "computer-daemon.log")
else:
    xdg = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    daemon_log = os.path.join(xdg, "Linger", "logs", "computer-daemon.log")

node_tail = read_tail(node_log, max_node)
node_lines = [line for line in node_tail.splitlines() if any(rid in line for rid in run_ids)]
daemon_tail = read_tail(daemon_log, max_daemon)
daemon_lines = daemon_tail.splitlines()[-600:]
print(json.dumps({"nodeLogText": "\\n".join(node_lines), "daemonLogText": "\\n".join(daemon_lines)}))
`;
    try {
      const cmd = [
        "python3",
        "-c",
        shQuote(pyHarvest),
        shQuote(conn.remoteRoot),
        shQuote(JSON.stringify(validRunIds)),
        String(MAX_NODE_LOG_TAIL_BYTES),
        String(MAX_DAEMON_LOG_TAIL_BYTES),
      ].join(" ");
      const out = sshExecSync(conn.sshHost, cmd, { timeout: 15_000 }).trim();
      return JSON.parse(out.split(/\r?\n/).pop() || "{}");
    } catch {
      return { nodeLogText: "", daemonLogText: "" };
    }
  }

  const nodeLogPath = path.join(
    conn.remoteRoot,
    "native",
    "logs",
    "node-services.log",
  );
  const daemonLogPath = resolveLocalDaemonLogPath();

  let nodeLogText = "";
  if (fs.existsSync(nodeLogPath)) {
    const tail = await readTailUtf8(nodeLogPath, MAX_NODE_LOG_TAIL_BYTES);
    nodeLogText = tail
      .split(/\r?\n/)
      .filter((l) => validRunIds.some((id) => l.includes(id)))
      .join("\n");
  }
  let daemonLogText = "";
  if (daemonLogPath && fs.existsSync(daemonLogPath)) {
    const tail = await readTailUtf8(daemonLogPath, MAX_DAEMON_LOG_TAIL_BYTES);
    daemonLogText = tail.split(/\r?\n/).slice(-600).join("\n");
  }
  return { nodeLogText, daemonLogText };
}

export async function runScenario({
  scenario,
  prompt,
  prompts,
  roundIndex = 1,
  runtime = "codex",
  model = "",
  effort = "low",
  timeoutSec = 240,
  traceDir = "",
  env = process.env,
}) {
  const promptList =
    Array.isArray(prompts) && prompts.length > 0 ? prompts : [prompt];
  const runtimeType = runtime === "codex" ? "codex" : "pi";
  const safeCase = sanitizeFileToken(scenario?.id || "case", "case");
  const setupStartMs = Date.now();

  let conn = null;
  let createdAgentActorId = "";
  let tenantEnc = "";
  let sessionCookie = "";

  async function apiRequest(route, method, body, cookie, signal) {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
      : AbortSignal.timeout(20_000);
    const res = await fetch(`${conn.origin}${route}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined
          ? {
              "content-type": "application/json",
              "Idempotency-Key": crypto.randomUUID(),
            }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: reqSignal,
    });
    if (!res.ok) {
      const err = new Error(`TeamHub HTTP ${res.status} on ${method} ${route}`);
      err.httpStatus = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  }

  try {
    conn = await resolveDesktopConnection(env);

    const loginResp = await fetch(`${conn.origin}/v0/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        identifier: conn.email,
        password: conn.password,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!loginResp.ok) {
      throw new Error(`TeamHub login failed with HTTP ${loginResp.status}`);
    }
    sessionCookie = loginResp.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; ");
    if (!sessionCookie) {
      throw new Error("TeamHub login returned no session cookie");
    }
    const loginBody = await loginResp.json();
    const actor = loginBody?.identity?.actors?.find((a) => a.tenant_id);
    if (!actor?.tenant_id) {
      throw new Error("TeamHub login returned no tenant actor");
    }
    tenantEnc = encodeURIComponent(actor.tenant_id);

    const getJson = (route, signal) =>
      apiRequest(route, "GET", undefined, sessionCookie, signal);
    const postJson = (route, body, signal) =>
      apiRequest(route, "POST", body, sessionCookie, signal);

    const inventory = await getJson(`/v0/tenants/${tenantEnc}/local-computers`);
    const computers = Array.isArray(inventory?.items) ? inventory.items : [];
    const computer = conn.computerId
      ? computers.find((c) => c.computer_id === conn.computerId)
      : computers.find((c) => c.status === "online");
    if (!computer || computer.status !== "online") {
      throw new Error("Target Local Computer is not online in TeamHub");
    }
    const rtEntry = (computer.runtimes || []).find(
      (r) => r.type === runtimeType && r.status === "ready",
    );
    if (!rtEntry) {
      throw new Error(
        `Runtime "${runtimeType}" is not ready on computer ${computer.computer_id}`,
      );
    }
    const resolvedModel = resolveCatalogModelForRuntime(rtEntry.models, model);
    if (!resolvedModel) {
      throw new Error(
        `Model "${model}" is not available on runtime "${runtimeType}"`,
      );
    }
    const grant = (computer.workspace_grants || []).find(
      (g) => g.mode === "workspace-write",
    );
    if (!grant?.grant_id) {
      throw new Error(
        `Computer ${computer.computer_id} has no workspace-write grant`,
      );
    }

    const suffix = crypto.randomBytes(4).toString("hex");
    const agentName = `Eval ${safeCase} r${roundIndex} ${suffix}`;
    const createdAgent = await postJson(`/v0/tenants/${tenantEnc}/agents`, {
      name: agentName,
      instructions:
        "Carry out the user's request directly and accurately using the available tools.",
      runtime: {
        model: resolvedModel.id,
        ...(runtimeType === "codex" && effort
          ? { reasoning_effort: effort }
          : {}),
        placement: {
          type: "local",
          computer_id: computer.computer_id,
          runtime_type: runtimeType,
          workspace_grant_id: grant.grant_id,
        },
      },
    });
    const agentId = createdAgent?.actor?.id;
    if (!agentId) {
      throw new Error("TeamHub agent creation returned no actor ID");
    }
    createdAgentActorId = agentId;

    const room = await postJson(`/v0/tenants/${tenantEnc}/direct-rooms`, {
      peer_actor_id: agentId,
    });
    const roomId = room?.id;
    if (!roomId) {
      throw new Error("TeamHub direct-room creation returned no room ID");
    }

    const startedMs = Date.now();
    const runSignal = AbortSignal.timeout(timeoutSec * 1000);
    const observedRunIds = [];
    const promptRunIdsList = [];
    const seenReplyIds = new Set();
    const replies = [];
    let timedOut = false;
    let sessionError = null;

    try {
      for (const promptText of promptList) {
        const promptRunIds = [];
        const mention = `@${agentName}`;
        const sent = await postJson(
          `/v0/rooms/${encodeURIComponent(roomId)}/messages`,
          {
            raw_message: `${mention} ${promptText}`,
            segments: [
              {
                type: "reference",
                content: mention,
                target: agentId,
                target_type: "agent",
              },
              { type: "text", content: ` ${promptText}` },
            ],
          },
          runSignal,
        );
        const msgId = sent?.id;
        if (!msgId) throw new Error("Room message send returned no ID");

        let promptReply = "";
        for (;;) {
          runSignal.throwIfAborted();
          const presPage = await getJson(
            `/v0/rooms/${encodeURIComponent(roomId)}/runtime-presentation-runs?message_id=${encodeURIComponent(msgId)}`,
            runSignal,
          );
          const matching = (presPage?.items || []).filter(
            (it) => it.room_id === roomId && it.agent?.id === agentId,
          );
          for (const it of matching) {
            if (it.run_id && !observedRunIds.includes(it.run_id)) {
              observedRunIds.push(it.run_id);
            }
            if (it.run_id && !promptRunIds.includes(it.run_id)) {
              promptRunIds.push(it.run_id);
            }
          }
          const failedRun = matching.find(
            (it) => it.status === "aborted" || it.status === "failed",
          );
          if (failedRun) {
            sessionError = `Room run ${failedRun.run_id} ended with status=${failedRun.status}`;
            break;
          }
          if (
            matching.length > 0 &&
            matching.every((it) => it.status === "completed")
          ) {
            const msgPage = await getJson(
              `/v0/rooms/${encodeURIComponent(roomId)}/messages`,
              runSignal,
            );
            const agentReplies = (msgPage?.items || []).filter(
              (m) => m.author?.id === agentId && !seenReplyIds.has(m.id),
            );
            for (const r of agentReplies) {
              seenReplyIds.add(r.id);
              if (typeof r.raw_message === "string" && r.raw_message.trim()) {
                promptReply += (promptReply ? "\n" : "") + r.raw_message.trim();
              }
            }
            break;
          }
          await delay(1000, undefined, { signal: runSignal });
        }
        promptRunIdsList.push(promptRunIds);
        replies.push(promptReply);
        if (sessionError) break;
      }
    } catch (err) {
      if (runSignal.aborted) {
        timedOut = true;
        sessionError = `Product-chain Room run timed out after ${timeoutSec}s`;
      } else {
        sessionError = String(err?.message || err);
      }
    }

    const finishedMs = Date.now();
    const elapsedMs = finishedMs - startedMs;
    const harvested = await harvestProductRunLogs({
      conn,
      runIds: observedRunIds,
    });
    const parsedSlice = parseNodeServicesRunSlice(
      harvested.nodeLogText,
      harvested.daemonLogText,
      observedRunIds,
      { windowStartMs: startedMs, windowEndMs: finishedMs },
    );
    const runs = promptRunIdsList.map((rIds, idx) => {
      const sub = parseNodeServicesRunSlice(
        harvested.nodeLogText,
        harvested.daemonLogText,
        rIds,
        { windowStartMs: startedMs, windowEndMs: finishedMs },
      );
      return {
        runIndex: idx + 1,
        prompt: promptList[idx] || "",
        reply: replies[idx] || "",
        uiExecCalls: sub.uiExecCalls,
        toolSearchCalls: sub.toolSearchCalls,
        tools: sub.tools,
        turn0Tools: sub.tools
          .slice(0, 1)
          .map((t) => t.toolName || t.name || ""),
      };
    });
    const finalReply = replies.length > 0 ? replies[replies.length - 1] : "";

    const outDir = traceDir || path.join(resolveEvalOutDir(), "traces");
    await mkdir(outDir, { recursive: true });
    const traceBase = path.join(
      outDir,
      `${safeCase}-${runtimeType}-r${roundIndex}`,
    );
    await writeFile(
      `${traceBase}-product-trace.json`,
      JSON.stringify(
        {
          caseId: scenario?.id || safeCase,
          round: roundIndex,
          roomId,
          agentId,
          computerId: computer.computer_id,
          runtime: runtimeType,
          model: resolvedModel.id,
          runIds: observedRunIds,
          elapsedMs,
          timedOut,
          sessionError,
          reply: finalReply,
          replies,
          parsedSlice,
        },
        null,
        2,
      ) + "\n",
    );

    return {
      chain: "product",
      runtime,
      model: resolvedModel.id,
      effort: runtimeType === "codex" ? effort : null,
      roomId,
      agentId,
      runIds: observedRunIds,
      timedOut,
      sessionError,
      runs,
      reply: finalReply,
      replies,
      run2UiZero: runs[1] ? runs[1].uiExecCalls === 0 : true,
      elapsedMs,
      sec: Number((elapsedMs / 1000).toFixed(1)),
      llmTurns: parsedSlice.llmTurns,
      uiExecCalls: parsedSlice.uiExecCalls,
      failedTools: parsedSlice.failedTools,
      kvHitRatio: parsedSlice.kvUsage.kvHitRatio,
      kvUsage: parsedSlice.kvUsage,
      phases: decomposeFourPhases(parsedSlice.toolSpans, startedMs, finishedMs),
      tools: parsedSlice.tools,
      daemonSignals: parsedSlice.daemonSignals,
      shellClassification: classifyShellTools(parsedSlice.tools),
    };
  } catch (err) {
    if (err instanceof ProductChainConfigError) {
      throw err;
    }
    const elapsedMs = Date.now() - setupStartMs;
    return {
      chain: "product",
      runtime,
      model: model || runtimeType,
      effort: runtimeType === "codex" ? effort : null,
      roomId: null,
      agentId: createdAgentActorId || null,
      runIds: [],
      timedOut: false,
      sessionError: String(err?.message || err),
      reply: "",
      replies: [],
      elapsedMs,
      sec: Number((elapsedMs / 1000).toFixed(1)),
      llmTurns: 0,
      uiExecCalls: 0,
      failedTools: 0,
      kvHitRatio: null,
      kvUsage: null,
      phases: decomposeFourPhases([], setupStartMs, setupStartMs + elapsedMs),
      tools: [],
      daemonSignals: [],
      shellClassification: classifyShellTools([]),
    };
  } finally {
    if (conn && createdAgentActorId && tenantEnc && sessionCookie) {
      try {
        await apiRequest(
          `/v0/tenants/${tenantEnc}/agents/${encodeURIComponent(createdAgentActorId)}`,
          "DELETE",
          undefined,
          sessionCookie,
        );
      } catch (delErr) {
        if (delErr?.httpStatus !== 404) {
          process.stderr.write(
            `product_chain warning: failed to delete disposable Agent ${createdAgentActorId}: ${delErr instanceof Error ? delErr.message : String(delErr)}\n`,
          );
        }
      }
    }
    if (conn && sessionCookie) {
      try {
        await apiRequest("/v0/auth/logout", "POST", {}, sessionCookie);
      } catch (_err) {
        void _err;
      }
    }
    if (conn) {
      await conn.close();
    }
  }
}
