/**
 * env.mjs — Environment, binary, and endpoint discovery for Linger's
 * 3-OS real-application CUA & Browser-Use evaluation suite.
 *
 * Zero personal paths, usernames, or LAN IP addresses are hardcoded here;
 * all machine-specific values resolve from environment variables or standard
 * OS runtime locations relative to the active user's home directory or this
 * repository checkout.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_FROM_MODULE = path.resolve(MODULE_DIR, "../../../../..");

export const VALID_CODEX_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

export const DEFAULT_CODEX_MODEL = process.env.CODEX_MODEL || "gpt-6.2-sol";
export const DEFAULT_CODEX_EFFORT = process.env.CODEX_EFFORT || "low";
export const DEFAULT_LOCAL_MODEL =
  process.env.LINGER_LOCAL_MODEL ||
  process.env.SMALL_MODEL_ID ||
  "Inkling-2-Mini-UD-Q4_K_M";

export const DEFAULT_LLAMA_PORT = Number(process.env.LLAMA_PORT || 18199);
export const DEFAULT_LLAMA_BASE =
  process.env.LLAMA_BASE || `http://127.0.0.1:${DEFAULT_LLAMA_PORT}`;
export const DEFAULT_LLAMA_CTX = Number(process.env.LINGER_LLAMA_CTX || 24576);
export const DEFAULT_LLAMA_PARALLEL = Number(
  process.env.LINGER_LLAMA_PARALLEL || 1,
);

function canonicalizePath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Checks whether the current ESM module was invoked directly as the Node CLI
 * entry script, resolving symlinks (such as `/tmp` -> `/private/tmp` on macOS)
 * and Windows drive-letter / 8.3 short-path aliases.
 */
export function isDirectEntry(importMetaUrl, argv1 = process.argv[1]) {
  if (!importMetaUrl || !argv1) return false;
  try {
    const modulePath = canonicalizePath(fileURLToPath(importMetaUrl));
    const entryPath = canonicalizePath(argv1);
    return process.platform === "win32"
      ? modulePath.toLowerCase() === entryPath.toLowerCase()
      : modulePath === entryPath;
  } catch {
    return false;
  }
}

export function sanitizeFileToken(raw, fallback = "trial") {
  const cleaned = String(raw || fallback)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");
  return cleaned.slice(0, 80) || fallback;
}

export function detectPlatformName(override = "") {
  const raw = String(override || "")
    .trim()
    .toLowerCase();
  if (raw) {
    if (["mac", "macos", "darwin", "osx"].includes(raw)) return "macos";
    if (["win", "win32", "windows", "windows11", "win11"].includes(raw)) {
      return "windows";
    }
    if (["linux", "ubuntu", "debian", "x11"].includes(raw)) return "linux";
    return raw;
  }
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export function normalizeEffort(raw = DEFAULT_CODEX_EFFORT) {
  const requested = String(raw || DEFAULT_CODEX_EFFORT)
    .trim()
    .toLowerCase();
  if (requested === "light") {
    return {
      effort: "low",
      requestedEffort: "light",
      mappedFromAlias: true,
      note: "Mapped alias 'light' -> 'low' (Codex CLI lighter reasoning level).",
    };
  }
  if (!VALID_CODEX_EFFORTS.includes(requested)) {
    throw new Error(
      `Unsupported --effort "${raw}". Accepted values: ${VALID_CODEX_EFFORTS.join(", ")} (alias: "light" -> "low").`,
    );
  }
  return {
    effort: requested,
    requestedEffort: requested,
    mappedFromAlias: false,
    note: "",
  };
}

export function resolveLingerRepo(env = process.env) {
  if (env.LINGER_REPO && fs.existsSync(env.LINGER_REPO)) {
    return path.resolve(env.LINGER_REPO);
  }
  const candidates = [REPO_FROM_MODULE, process.cwd()];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "apps", "computer", "local-daemon"))) {
      return path.resolve(dir);
    }
  }
  return REPO_FROM_MODULE;
}

export function resolveEvalOutDir(env = process.env) {
  if (env.LINGER_EVAL_OUT_DIR && env.LINGER_EVAL_OUT_DIR.trim()) {
    return path.resolve(env.LINGER_EVAL_OUT_DIR.trim());
  }
  return path.join(os.tmpdir(), "linger-real-app-eval");
}

export function resolveBenchBinDir(env = process.env) {
  if (env.LINGER_BENCH_BIN_DIR && env.LINGER_BENCH_BIN_DIR.trim()) {
    return path.resolve(env.LINGER_BENCH_BIN_DIR.trim());
  }
  return path.join(os.tmpdir(), "linger-cua-eval-bin");
}

export function resolveBenchTargetSpec(
  targetOs = process.platform,
  env = process.env,
) {
  const raw = String(targetOs || process.platform).toLowerCase();
  let goos = "linux";
  if (raw === "win32" || raw === "windows" || raw === "win11") {
    goos = "windows";
  } else if (raw === "darwin" || raw === "macos") {
    goos = "darwin";
  }

  const hostGoos =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "darwin"
        : "linux";
  const explicitArch = (env.LINGER_BENCH_GOARCH || "").trim();
  const goarch =
    explicitArch ||
    (goos === hostGoos
      ? process.arch === "arm64"
        ? "arm64"
        : "amd64"
      : goos === "darwin"
        ? "arm64"
        : "amd64");
  const ext = goos === "windows" ? ".exe" : ".test";
  const binName = `localtools-bench-${goos}-${goarch}${ext}`;
  return { goos, goarch, ext, binName };
}

export function resolveBenchBin(
  env = process.env,
  targetOs = process.platform,
) {
  if (env.LINGER_BENCH_BIN && env.LINGER_BENCH_BIN.trim()) {
    return path.resolve(env.LINGER_BENCH_BIN.trim());
  }
  const { binName } = resolveBenchTargetSpec(targetOs, env);
  return path.join(resolveBenchBinDir(env), binName);
}

export function resolveComputerToolsDir(env = process.env) {
  const explicit = env.LINGER_TOOLS_DIR || env.LINGER_COMPUTER_TOOLS;
  if (explicit && fs.existsSync(explicit)) {
    return path.resolve(explicit);
  }
  const homeDir = (env.HOME || env.USERPROFILE || "").trim() || os.homedir();
  const driverRel =
    process.platform === "win32"
      ? path.join("cua", "cua-driver.exe")
      : path.join("cua", "cua-driver");
  const playwrightRel = path.join(
    "node_modules",
    "@playwright",
    "mcp",
    "cli.js",
  );
  const piMcpRel = path.join("extensions", "pi-mcp.mjs");
  const candidates = [];

  const findMarkerStat = (toolsDir) => {
    for (const rel of [driverRel, playwrightRel, piMcpRel]) {
      const full = path.join(toolsDir, rel);
      if (fs.existsSync(full)) {
        return fs.statSync(full);
      }
    }
    return null;
  };

  const scanComputersRoot = (computersRoot) => {
    if (!computersRoot || !fs.existsSync(computersRoot)) return;
    let profiles;
    try {
      profiles = fs.readdirSync(computersRoot);
    } catch {
      return;
    }
    for (const profile of profiles) {
      const profileDir = path.join(computersRoot, profile);
      let entries;
      try {
        entries = fs.readdirSync(profileDir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!name.startsWith("deps-")) continue;
        const toolsDir = path.join(profileDir, name, "computer-tools");
        const stat = findMarkerStat(toolsDir);
        if (stat) {
          const priority = profile === "ci" ? 1 : 0;
          candidates.push({ toolsDir, mtimeMs: stat.mtimeMs, priority });
        }
      }
    }
  };

  const posixComputersRoot = path.join(
    homeDir,
    ".local",
    "share",
    "linger",
    "computers",
  );
  scanComputersRoot(posixComputersRoot);

  if (process.platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    scanComputersRoot(path.join(localAppData, "Linger", "computers"));
    for (const winTools of [
      path.join(
        localAppData,
        "Programs",
        "Linger",
        "resources",
        "cli",
        "computer-tools",
      ),
      path.join(
        localAppData,
        "Programs",
        "Linger",
        "resources",
        "computer-tools",
      ),
    ]) {
      const stat = findMarkerStat(winTools);
      if (stat) {
        candidates.push({
          toolsDir: winTools,
          mtimeMs: stat.mtimeMs,
          priority: 0,
        });
      }
    }
  } else if (process.platform === "darwin") {
    for (const appTools of [
      "/Applications/Linger.app/Contents/Resources/cli/computer-tools",
      "/Applications/Linger.app/Contents/Resources/computer-tools",
    ]) {
      const stat = findMarkerStat(appTools);
      if (stat) {
        candidates.push({
          toolsDir: appTools,
          mtimeMs: stat.mtimeMs,
          priority: 0,
        });
      }
    }
  } else {
    for (const linuxTools of [
      "/opt/Linger/resources/cli/computer-tools",
      "/opt/Linger/resources/computer-tools",
    ]) {
      const stat = findMarkerStat(linuxTools);
      if (stat) {
        candidates.push({
          toolsDir: linuxTools,
          mtimeMs: stat.mtimeMs,
          priority: 0,
        });
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority || b.mtimeMs - a.mtimeMs);
  if (candidates.length > 0) return candidates[0].toolsDir;
  return path.join(posixComputersRoot, "ci", "deps-latest", "computer-tools");
}

export function resolveCodexBin(env = process.env) {
  const explicit = env.CODEX_BIN || env.LINGER_CODEX_PATH;
  if (explicit && explicit.trim()) return explicit.trim();

  if (process.platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const appData =
      env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const winCandidates = [
      path.join(localAppData, "Programs", "codex-cli", "codex.exe"),
      path.join(appData, "npm", "codex.cmd"),
      path.join(os.homedir(), ".local", "bin", "codex.exe"),
    ];
    for (const cand of winCandidates) {
      if (fs.existsSync(cand)) return cand;
    }
    return "codex";
  }

  const localBin = path.join(os.homedir(), ".local", "bin", "codex");
  if (fs.existsSync(localBin)) return localBin;
  return "codex";
}

export function buildWindowsSafeInvocation(bin, args = []) {
  const target = String(bin || "");
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(target)) {
    return { command: target, args: [...args] };
  }
  const siblingCodexJs = path.join(
    path.dirname(target),
    "node_modules",
    "@openai",
    "codex",
    "bin",
    "codex.js",
  );
  if (fs.existsSync(siblingCodexJs)) {
    return { command: process.execPath, args: [siblingCodexJs, ...args] };
  }
  const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const psItems = [target, ...args].map(psQuote).join(", ");
  const psScript = `$ErrorActionPreference = 'Stop'; $a = @(${psItems}); if ($a.Length -gt 1) { & $a[0] @($a[1..($a.Length-1)]) } else { & $a[0] }; exit $LASTEXITCODE`;
  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
  };
}

export function getCodexCliVersion(codexBin = resolveCodexBin()) {
  try {
    const inv = buildWindowsSafeInvocation(codexBin, ["--version"]);
    return execFileSync(inv.command, inv.args, {
      encoding: "utf8",
      timeout: 4000,
    }).trim();
  } catch {
    return "unknown";
  }
}

export function resolveRemoteHosts(env = process.env) {
  return {
    winHost: (env.LINGER_WIN_HOST || env.LINGER_BENCH_WIN_HOST || "").trim(),
    linuxHost: (
      env.LINGER_LINUX_HOST ||
      env.LINGER_BENCH_LINUX_HOST ||
      ""
    ).trim(),
    m5Host: (env.LINGER_M5_HOST || "").trim(),
  };
}

export function resolveTeamHubConfig(env = process.env) {
  const explicitBaseUrl = (env.LINGER_EVAL_TEAMHUB_URL || "").trim();
  const ambientBaseUrl = (env.TEAMHUB_BASE_URL || "").trim();
  return {
    explicitBaseUrl,
    ambientBaseUrl,
    baseUrl: explicitBaseUrl || ambientBaseUrl,
    sshHost: (env.LINGER_EVAL_TEAMHUB_SSH_HOST || "").trim(),
    m5FallbackHost: (env.LINGER_M5_HOST || "").trim(),
    email: (env.LINGER_EVAL_TEAMHUB_EMAIL || "").trim(),
    password: (env.LINGER_EVAL_TEAMHUB_PASSWORD || "").trim(),
    ownerFile: (env.LINGER_EVAL_OWNER_FILE || "").trim(),
    computerId: (env.LINGER_EVAL_COMPUTER_ID || "").trim(),
    lingerHome:
      (env.LINGER_HOME || "").trim() || path.join(os.homedir(), ".simplexai"),
  };
}

export function resolveMacFixtureConfig(env = process.env) {
  return {
    bambuModelPath: (
      env.LINGER_BAMBU_MODEL ||
      path.join(os.homedir(), "Downloads", "Jetino-MkI.3mf")
    ).trim(),
    previewSamplePath: (env.LINGER_PREVIEW_SAMPLE || "").trim(),
    larkSafeChat: (env.LINGER_LARK_SAFE_CHAT || "").trim(),
    enableLarkEval: env.LINGER_ENABLE_LARK_EVAL === "1",
    enablePersonalPimEval: env.LINGER_ENABLE_PERSONAL_PIM_EVAL === "1",
    enableEverydayChromeEval: env.LINGER_ENABLE_EVERYDAY_CHROME_EVAL === "1",
  };
}

export const VALID_LOCAL_ENGINES = ["llama.cpp", "polystrata", "mlx"];

export function normalizeLocalEngine(raw = "") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase();
  if (!cleaned || cleaned === "auto") return "auto";
  if (
    cleaned === "llama.cpp" ||
    cleaned === "llamacpp" ||
    cleaned === "llama_cpp"
  ) {
    return "llama.cpp";
  }
  if (cleaned === "polystrata" || cleaned === "strata") {
    return "polystrata";
  }
  if (cleaned === "mlx") {
    return "mlx";
  }
  throw new Error(
    `Unsupported --engine "${raw}". Accepted values: ${VALID_LOCAL_ENGINES.join(", ")}.`,
  );
}

export function inferLocalEngine(
  llamaBase = "",
  modelId = "",
  explicitEngine = "",
) {
  const normalized = normalizeLocalEngine(explicitEngine);
  if (normalized !== "auto") return normalized;
  const base = String(llamaBase || "");
  const model = String(modelId || "");
  if (base.includes(":18101") || /(?:poly)?strata/i.test(base)) {
    return "polystrata";
  }
  if (/\bmlx\b/i.test(model) || /\bmlx\b/i.test(base)) {
    return "mlx";
  }
  return "llama.cpp";
}

export function inferQuantizationFromModelId(modelId, fallback = "UD-Q4_K_M") {
  const m = /(UD-Q[0-9A-Z_]+|Q[0-9]_[A-Z0-9_]+|BF16|FP16|F16|INT8|INT4)/i.exec(
    String(modelId || ""),
  );
  return m ? m[1].toUpperCase() : fallback;
}

export function resolveLocalModelConfig(env = process.env) {
  const modelId = (
    env.LINGER_LOCAL_MODEL ||
    env.SMALL_MODEL_ID ||
    DEFAULT_LOCAL_MODEL
  ).trim();
  const explicitQuant = (env.LINGER_LOCAL_QUANT || "").trim();
  const llamaBase = (
    env.LLAMA_BASE || `http://127.0.0.1:${Number(env.LLAMA_PORT || 18199)}`
  ).trim();
  return {
    modelId,
    engine: inferLocalEngine(llamaBase, modelId, env.LINGER_LOCAL_ENGINE),
    quantization:
      explicitQuant || inferQuantizationFromModelId(modelId, "UD-Q4_K_M"),
    llamaBase,
    llamaPort: Number(env.LLAMA_PORT || 18199),
    ctxSize: Number(env.LINGER_LLAMA_CTX || 24576),
    parallelSlots: Number(env.LINGER_LLAMA_PARALLEL || 1),
    remoteLlamaBin: (env.LINGER_LLAMA_SERVER_BIN || "").trim(),
    remoteModelDir: (env.LINGER_REMOTE_MODEL_DIR || "").trim(),
  };
}
