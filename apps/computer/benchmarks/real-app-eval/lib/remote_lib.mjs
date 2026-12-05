/**
 * remote_lib.mjs — Shared 3-OS remote SSH orchestration, M5 / local
 * llama-server lifecycle, KV-cache & token proxy spy, and Pi / Codex MCP
 * runners for Linger's real-application evaluation suite.
 *
 * Zero personal usernames, paths, or LAN IPs are hardcoded here; hosts and
 * model binaries resolve via `env.mjs` or remote `$HOME` discovery.
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  DEFAULT_CODEX_EFFORT,
  DEFAULT_CODEX_MODEL,
  DEFAULT_LLAMA_BASE,
  DEFAULT_LLAMA_CTX,
  DEFAULT_LLAMA_PARALLEL,
  DEFAULT_LLAMA_PORT,
  buildWindowsSafeInvocation,
  normalizeEffort,
  resolveBenchBin,
  resolveBenchTargetSpec,
  resolveBenchBinDir,
  resolveCodexBin,
  resolveComputerToolsDir,
  resolveLingerRepo,
  resolveLocalModelConfig,
  resolveRemoteHosts,
  sanitizeFileToken,
} from "./env.mjs";
import {
  classifyShellTools,
  decomposeFourPhases,
  extractKvAndTokenUsage,
  inspectCodexRollout,
} from "./harness_lib.mjs";
import { buildWinTaskXmlPowerShellLines } from "./fixture_common.mjs";

const execFileAsync = promisify(execFile);
const THIS_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const SSH_BASE_OPTS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
];

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._-]+$/;

export function shQuote(value) {
  return `'${String(value ?? "").replace(/'/g, "'\\''")}'`;
}

export function validateSshHost(host) {
  const trimmed = String(host || "").trim();
  if (!trimmed) {
    throw new Error(
      "Remote SSH host is not configured. Set LINGER_WIN_HOST, LINGER_LINUX_HOST, or LINGER_M5_HOST.",
    );
  }
  if (trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new Error(`Invalid SSH host target: "${trimmed}"`);
  }
  return trimmed;
}

function assertPositiveInt(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return n;
}

export function sshExecSync(host, remoteCmd, opts = {}) {
  const safeHost = validateSshHost(host);
  const timeout = opts.timeout || 30_000;
  return execFileSync(
    "ssh",
    [...SSH_BASE_OPTS, "--", safeHost, String(remoteCmd || "")],
    {
      encoding: "utf8",
      timeout,
      stdio: opts.stdio || ["ignore", "pipe", "pipe"],
    },
  );
}

function runSpawnStreaming(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const inheritOutput = opts.inheritOutput === true;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env || process.env,
      stdio: inheritOutput
        ? ["ignore", "inherit", "inherit"]
        : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let forceKillTimer = null;

    if (!inheritOutput) {
      child.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
    }

    const timeoutMs = opts.timeout || 120_000;
    const killer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000);
      forceKillTimer.unref?.();
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (code === 0) {
        resolve({ code: 0, signal, stdout, stderr });
      } else {
        const err = new Error(
          `${cmd} exited with code=${code} signal=${signal || "none"}${stderr ? `: ${stderr.slice(0, 300)}` : ""}`,
        );
        err.status = code ?? 1;
        reject(err);
      }
    });
  });
}

async function sshExecAsync(host, remoteCmd, opts = {}) {
  const safeHost = validateSshHost(host);
  const res = await runSpawnStreaming(
    "ssh",
    [...SSH_BASE_OPTS, "--", safeHost, String(remoteCmd || "")],
    {
      timeout: opts.timeout || 30_000,
      inheritOutput: Boolean(opts.inheritOutput),
    },
  );
  return res.stdout;
}

async function scpUploadAsync(localPath, host, remotePath, opts = {}) {
  const safeHost = validateSshHost(host);
  await execFileAsync(
    "scp",
    [
      ...SSH_BASE_OPTS,
      ...(opts.recursive ? ["-r"] : []),
      "--",
      path.resolve(localPath),
      `${safeHost}:${remotePath}`,
    ],
    { timeout: opts.timeout || 120_000 },
  );
}

async function scpDownloadAsync(host, remotePath, localPath, opts = {}) {
  const safeHost = validateSshHost(host);
  const resolvedLocal = path.resolve(localPath);
  fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true });
  await execFileAsync(
    "scp",
    [
      ...SSH_BASE_OPTS,
      ...(opts.recursive ? ["-r"] : []),
      "--",
      `${safeHost}:${remotePath}`,
      resolvedLocal,
    ],
    { timeout: opts.timeout || 120_000 },
  );
}

export function getFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function assertLocalPortFree(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", (err) => {
      reject(
        new Error(
          `Local port ${port} is already in use (${err?.code || err?.message || err})`,
        ),
      );
    });
    srv.listen(port, "127.0.0.1", () => {
      srv.close((closeErr) => (closeErr ? reject(closeErr) : resolve()));
    });
  });
}

export async function crossCompileBenchBinary(targetOs, outPath = "") {
  const repo = resolveLingerRepo();
  const daemonDir = path.join(repo, "apps", "computer", "local-daemon");
  const { goos, goarch, binName } = resolveBenchTargetSpec(targetOs);
  const finalOut =
    outPath ||
    (() => {
      const binDir = resolveBenchBinDir();
      fs.mkdirSync(binDir, { recursive: true });
      return path.join(binDir, binName);
    })();
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });
  await runSpawnStreaming(
    "go",
    ["test", "-c", "-o", finalOut, "./internal/linger/localtools"],
    {
      cwd: daemonDir,
      env: {
        ...process.env,
        GOOS: goos,
        GOARCH: goarch,
        CGO_ENABLED: goos === "darwin" ? process.env.CGO_ENABLED || "1" : "0",
      },
      inheritOutput: true,
      timeout: 180_000,
    },
  );
  return finalOut;
}

export function extractGoConstString(src, constName) {
  const declRe = new RegExp(`\\bconst\\s+${constName}\\s*=\\s*`);
  const match = declRe.exec(src);
  if (!match) {
    throw new Error(`Could not locate Go constant ${constName}`);
  }
  let pos = match.index + match[0].length;
  const parts = [];

  const skipSpacesAndComments = (allowNewlines) => {
    while (pos < src.length) {
      const ch = src[pos];
      if (
        ch === " " ||
        ch === "\t" ||
        (allowNewlines && (ch === "\n" || ch === "\r"))
      ) {
        pos += 1;
        continue;
      }
      if (src.slice(pos, pos + 2) === "//") {
        const nl = src.indexOf("\n", pos);
        if (nl === -1) {
          pos = src.length;
          return;
        }
        if (!allowNewlines) return;
        pos = nl + 1;
        continue;
      }
      break;
    }
  };

  let expectTerm = true;
  while (pos < src.length && expectTerm) {
    skipSpacesAndComments(true);
    const open = src[pos];
    if (open === "`") {
      const end = src.indexOf("`", pos + 1);
      if (end === -1) {
        throw new Error(`Unterminated raw Go string in ${constName}`);
      }
      parts.push(src.slice(pos + 1, end).replace(/\r/g, ""));
      pos = end + 1;
    } else if (open === '"') {
      let end = pos + 1;
      while (end < src.length) {
        if (src[end] === "\\") {
          end += 2;
          continue;
        }
        if (src[end] === '"') break;
        end += 1;
      }
      if (end >= src.length || src[end] !== '"') {
        throw new Error(`Unterminated Go string literal in ${constName}`);
      }
      parts.push(JSON.parse(src.slice(pos, end + 1)));
      pos = end + 1;
    } else {
      throw new Error(
        `Unexpected token in Go constant ${constName} at offset ${pos}`,
      );
    }

    skipSpacesAndComments(false);
    if (src[pos] === "+") {
      pos += 1;
      expectTerm = true;
    } else {
      expectTerm = false;
    }
  }

  return parts.join("");
}

function resolveLatestBuiltinSkillFile(repo, skillName) {
  const skillRoot = path.join(repo, "skills", "builtin", skillName);
  const parseSemver = (v) => v.split(".").map((n) => Number(n) || 0);
  const versions = fs
    .readdirSync(skillRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => {
      const pa = parseSemver(a);
      const pb = parseSemver(b);
      for (let i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) return pb[i] - pa[i];
      }
      return 0;
    });
  if (versions.length === 0) {
    throw new Error(`No version directory found under ${skillRoot}`);
  }
  return path.join(skillRoot, versions[0], "SKILL.md");
}

export async function loadRepoToolGuides(targetOs, env = process.env) {
  const stagedGuidesPath =
    (env.LINGER_STAGED_GUIDES_JSON || "").trim() ||
    path.resolve(THIS_MODULE_DIR, "../staged-guides.json");
  if (fs.existsSync(stagedGuidesPath)) {
    const raw = JSON.parse(await readFile(stagedGuidesPath, "utf8"));
    const picked = raw?.[targetOs] || raw?.default || raw;
    if (picked && typeof picked.guide === "string") {
      return {
        guide: picked.guide,
        artifactSkill: String(picked.artifactSkill || ""),
        uiExecDesc: String(picked.uiExecDesc || ""),
      };
    }
  }

  const repo = resolveLingerRepo(env);

  let guide;
  if (targetOs === "windows") {
    const src = await readFile(
      path.join(
        repo,
        "apps/computer/local-daemon/internal/linger/localtools/cua_windows_policy.go",
      ),
      "utf8",
    );
    guide = extractGoConstString(src, "WindowsToolGuide");
  } else if (targetOs === "linux") {
    const src = await readFile(
      path.join(
        repo,
        "apps/computer/local-daemon/internal/linger/localtools/linux_native.go",
      ),
      "utf8",
    );
    guide = extractGoConstString(src, "NativeLinuxToolGuide");
  } else {
    const src = await readFile(
      path.join(
        repo,
        "apps/computer/local-daemon/internal/linger/localtools/cua.go",
      ),
      "utf8",
    );
    guide = extractGoConstString(src, "MacToolGuide");
  }

  const artifactSkill = await readFile(
    resolveLatestBuiltinSkillFile(repo, "artifact"),
    "utf8",
  );
  const playbookGo = await readFile(
    path.join(
      repo,
      "apps/computer/local-daemon/internal/linger/localtools/ui_playbook.go",
    ),
    "utf8",
  );

  let desktopCaseRe;
  if (targetOs === "linux") {
    desktopCaseRe = /case "linux":\s*\n\s*desktopLine = "((?:\\.|[^"\\])*)"/;
  } else if (targetOs === "windows") {
    desktopCaseRe = /case "windows":\s*\n\s*desktopLine = "((?:\\.|[^"\\])*)"/;
  } else {
    desktopCaseRe = /default:\s*\n\s*desktopLine = "((?:\\.|[^"\\])*)"/;
  }
  const desktopLineRaw = playbookGo.match(desktopCaseRe)?.[1] || "";
  const desktopLine = desktopLineRaw.replace(/\\"/g, '"');

  const returnBodyMatch = playbookGo.match(
    /return ("Execute one async JavaScript body[\s\S]*?Never replay an unknown write\.")/,
  );
  let uiExecDesc;
  if (returnBodyMatch) {
    const literals = [];
    const tokenRe = /"((?:\\.|[^"\\])*)"|(\bdesktopLine\b)/g;
    for (const tok of returnBodyMatch[1].matchAll(tokenRe)) {
      if (tok[2] === "desktopLine") {
        literals.push(desktopLine);
      } else if (tok[1] !== undefined) {
        literals.push(tok[1].replace(/\\"/g, '"').replace(/\\n/g, "\n"));
      }
    }
    uiExecDesc = literals.join("");
  } else {
    uiExecDesc = `Execute one async JavaScript body for live browser or desktop GUI automation only (never for chat replies, ask-user cards, web search, shell/teamhub commands, or delivering generated HTML files), then return the verified outcome. ${desktopLine}`;
  }
  return { guide, artifactSkill, uiExecDesc };
}

export async function openSshPortForward({
  host,
  localPort,
  remotePort,
  timeoutMs = 15_000,
}) {
  const safeHost = validateSshHost(host);
  const safeRemotePort = assertPositiveInt(remotePort, "remotePort");
  let port;
  if (localPort) {
    port = assertPositiveInt(localPort, "localPort");
    await assertLocalPortFree(port);
  } else {
    port = await getFreeLocalPort();
  }

  const child = spawn(
    "ssh",
    [
      ...SSH_BASE_OPTS,
      "-N",
      "-o",
      "ExitOnForwardFailure=yes",
      "-L",
      `127.0.0.1:${port}:127.0.0.1:${safeRemotePort}`,
      "--",
      safeHost,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  let spawnErr = null;
  child.on("error", (err) => {
    spawnErr = err;
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(
        `Failed to spawn SSH tunnel to ${safeHost}:${safeRemotePort}: ${spawnErr.message}`,
      );
    }
    if (child.exitCode !== null) {
      throw new Error(
        `SSH tunnel to ${safeHost}:${safeRemotePort} exited (${child.exitCode}): ${stderr.trim()}`,
      );
    }
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ host: "127.0.0.1", port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on("error", () => resolve(false));
      sock.setTimeout(500, () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) {
      return {
        localPort: port,
        stop() {
          try {
            child.kill("SIGTERM");
          } catch (_err) {
            void _err;
          }
          setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch (_err) {
              void _err;
            }
          }, 1500).unref?.();
        },
      };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    child.kill("SIGKILL");
  } catch (_err) {
    void _err;
  }
  throw new Error(
    `Timed out waiting for SSH tunnel 127.0.0.1:${port} -> ${safeHost}:${safeRemotePort}. stderr=${stderr}`,
  );
}

export function normalizeUpstreamLlamaOrigin(llamaBase) {
  return String(llamaBase || DEFAULT_LLAMA_BASE)
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "");
}

async function checkLlamaHealth(llamaBase) {
  const origin = normalizeUpstreamLlamaOrigin(llamaBase);
  try {
    const res = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) return true;
  } catch (_err) {
    void _err;
  }
  try {
    const res = await fetch(`${origin}/v1/models`, {
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function discoverRemoteModelPaths(sshHost, modelId, cfg) {
  if (!SAFE_MODEL_ID_RE.test(String(modelId || ""))) {
    throw new Error(`Unsafe modelId "${String(modelId)}"`);
  }
  const pyProbe = `
import glob, json, os, sys
model_id, explicit_bin, explicit_dir = sys.argv[1], sys.argv[2], sys.argv[3]
root = os.path.expanduser("~/.simplexai/runtime/localmodels/models")
bin_path = explicit_bin
if not bin_path:
    bins = sorted(glob.glob(os.path.join(root, "engines", "*", "llama-server")), key=os.path.getmtime, reverse=True)
    bin_path = bins[0] if bins else ""
model_dir = explicit_dir or os.path.join(root, "models")
gguf = os.path.join(model_dir, f"{model_id}.gguf")
mmprojs = sorted(
    glob.glob(os.path.join(model_dir, "assets", "mmproj-*Inkling*")) +
    glob.glob(os.path.join(model_dir, "assets", "mmproj-*.gguf")),
    key=os.path.getmtime,
    reverse=True,
)
print(json.dumps({"bin": bin_path, "gguf": gguf, "mmproj": mmprojs[0] if mmprojs else ""}))
`;
  const remoteCmd = `python3 -c ${shQuote(pyProbe)} ${shQuote(modelId)} ${shQuote(cfg.remoteLlamaBin || "")} ${shQuote(cfg.remoteModelDir || "")}`;
  const raw = sshExecSync(sshHost, remoteCmd, { timeout: 12_000 }).trim();
  const parsed = JSON.parse(raw.split("\n").pop() || "{}");
  if (!parsed.bin || !parsed.gguf) {
    throw new Error(
      `Could not locate llama-server or ${modelId}.gguf under ~/.simplexai/runtime/localmodels on ${sshHost}`,
    );
  }
  return parsed;
}

export async function ensureLlamaServer({
  modelId,
  llamaBase = DEFAULT_LLAMA_BASE,
  autoRemote = false,
  remoteHost = resolveRemoteHosts().m5Host,
  port,
  ctxSize = DEFAULT_LLAMA_CTX,
  parallelSlots = DEFAULT_LLAMA_PARALLEL,
  enableVision = true,
}) {
  const normalizedOrigin = normalizeUpstreamLlamaOrigin(llamaBase);
  let effectivePort = port;
  if (!effectivePort) {
    try {
      const parsedUrl = new URL(normalizedOrigin);
      effectivePort = Number(parsedUrl.port) || DEFAULT_LLAMA_PORT;
    } catch {
      effectivePort = DEFAULT_LLAMA_PORT;
    }
  }
  const safePort = assertPositiveInt(effectivePort, "port");
  const safeCtx = assertPositiveInt(ctxSize, "ctxSize");
  const safeParallel = assertPositiveInt(parallelSlots, "parallelSlots");

  if (await checkLlamaHealth(normalizedOrigin)) {
    return {
      llamaBase: normalizedOrigin,
      managed: false,
      ctxSize: safeCtx,
      parallelSlots: safeParallel,
      async stop() {},
    };
  }
  if (!autoRemote || !remoteHost) {
    throw new Error(
      `llama-server is not reachable at ${normalizedOrigin}. Start llama-server locally or set LINGER_M5_HOST with --auto-m5.`,
    );
  }

  if (!SAFE_MODEL_ID_RE.test(String(modelId || ""))) {
    throw new Error(`Invalid modelId "${String(modelId)}"`);
  }
  const safeHost = validateSshHost(remoteHost);
  const localCfg = resolveLocalModelConfig();
  const paths = discoverRemoteModelPaths(safeHost, modelId, localCfg);
  const mmprojArg =
    enableVision && paths.mmproj ? `--mmproj ${shQuote(paths.mmproj)}` : "";

  const killRemoteCmd = [
    `CACHE_DIR="$HOME/.cache/linger-eval"`,
    `PID_FILE="$CACHE_DIR/llama-${safePort}.pid"`,
    `if [ -f "$PID_FILE" ]; then kill "$(cat "$PID_FILE")" 2>/dev/null || true; sleep 1; kill -9 "$(cat "$PID_FILE")" 2>/dev/null || true; rm -f "$PID_FILE"; fi`,
  ].join("; ");

  const launchCmd = [
    `CACHE_DIR="$HOME/.cache/linger-eval"`,
    `mkdir -m 700 -p "$CACHE_DIR"`,
    `PID_FILE="$CACHE_DIR/llama-${safePort}.pid"`,
    `LOG_FILE="$CACHE_DIR/llama-${safePort}.log"`,
    `if [ -f "$PID_FILE" ]; then kill -9 "$(cat "$PID_FILE")" 2>/dev/null || true; rm -f "$PID_FILE"; fi`,
    `nohup ${shQuote(paths.bin)} -m ${shQuote(paths.gguf)} ${mmprojArg} -c ${safeCtx} -np ${safeParallel} --host 127.0.0.1 --port ${safePort} --alias ${shQuote(modelId)} > "$LOG_FILE" 2>&1 < /dev/null &`,
    `echo $! > "$PID_FILE"`,
    `cat "$PID_FILE"`,
  ].join("; ");

  const remotePid = sshExecSync(safeHost, launchCmd, {
    timeout: 20_000,
  }).trim();

  let tunnel = null;
  const stop = async () => {
    tunnel?.stop();
    try {
      sshExecSync(safeHost, killRemoteCmd, { timeout: 10_000 });
    } catch (_err) {
      void _err;
    }
  };

  try {
    tunnel = await openSshPortForward({
      host: safeHost,
      localPort: safePort,
      remotePort: safePort,
    });
  } catch (err) {
    await stop();
    throw err;
  }

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await checkLlamaHealth(`http://127.0.0.1:${safePort}`)) {
      return {
        llamaBase: `http://127.0.0.1:${safePort}`,
        managed: true,
        remotePid,
        ctxSize: safeCtx,
        parallelSlots: safeParallel,
        stop,
      };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  await stop();
  throw new Error(
    `Remote llama-server (${modelId}) failed to become healthy within 120s on ${safeHost}`,
  );
}

export function resolveLocalMaxTokens(contextWindow) {
  const ctx = Math.floor(Number(contextWindow) || 0);
  if (ctx <= 0) return 16384;
  const tokens = Math.min(Math.max(Math.floor(ctx / 4), 8192), 32768);
  return Math.min(tokens, Math.max(1, Math.floor(ctx / 2)));
}

export function resolvePiCompactionThresholds(contextWindow) {
  const ctx = Math.floor(Number(contextWindow) || 0);
  if (ctx <= 0) return null;
  const reserveTokens = Math.min(
    Math.min(Math.max(Math.floor(ctx / 4), 6144), 16384),
    Math.floor(ctx / 2),
  );
  const maxKeep = Math.floor(Math.max(0, ctx - reserveTokens) / 2);
  const keepRecentTokens = Math.min(
    Math.min(Math.max(Math.floor(ctx / 8), 1024), 20000),
    maxKeep,
  );
  return { reserveTokens, keepRecentTokens };
}

export function extractUsageAndTimingsFromRawResponse(rawBody) {
  const text = String(rawBody || "").trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (obj.usage || obj.timings) {
        return { usage: obj.usage || null, timings: obj.timings || null };
      }
    } catch (_err) {
      void _err;
    }
  }
  let lastUsage = null;
  let lastTimings = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const obj = JSON.parse(payload);
      if (obj.usage) lastUsage = obj.usage;
      if (obj.timings) lastTimings = obj.timings;
    } catch (_err) {
      void _err;
    }
  }
  if (!lastUsage && !lastTimings) return null;
  return { usage: lastUsage, timings: lastTimings };
}

export function startModelSpy(llamaBase) {
  const upstreamOrigin = normalizeUpstreamLlamaOrigin(llamaBase);
  const requests = [];
  const responses = [];
  const activeControllers = new Set();

  const server = createServer(async (req, res) => {
    const ac = new AbortController();
    activeControllers.add(ac);
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString("utf8");
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch (_err) {
        void _err;
      }
      const isChat = Boolean(req.url?.includes("/chat/completions") && parsed);
      if (isChat) {
        const names = (parsed.tools || [])
          .map((t) => t.function?.name)
          .filter(Boolean);
        let imageCount = 0;
        for (const msg of parsed.messages || []) {
          if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
              if (part?.type === "image_url" || part?.type === "image") {
                imageCount++;
              }
            }
          }
        }
        requests.push({
          ts: Date.now(),
          toolNames: names,
          messageCount: (parsed.messages || []).length,
          imageCount,
        });
      }
      const noBody = req.method === "GET" || req.method === "HEAD";
      const upstreamHeaders = {
        "content-type": req.headers["content-type"] || "application/json",
      };
      const authHeader = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;
      if (typeof authHeader === "string" && authHeader.trim()) {
        upstreamHeaders.authorization = authHeader.trim();
      }
      const apiKeyHeader = Array.isArray(req.headers["x-api-key"])
        ? req.headers["x-api-key"][0]
        : req.headers["x-api-key"];
      if (typeof apiKeyHeader === "string" && apiKeyHeader.trim()) {
        upstreamHeaders["x-api-key"] = apiKeyHeader.trim();
      }
      const acceptHeader = Array.isArray(req.headers.accept)
        ? req.headers.accept[0]
        : req.headers.accept;
      if (typeof acceptHeader === "string" && acceptHeader.trim()) {
        upstreamHeaders.accept = acceptHeader.trim();
      }
      const upstream = await fetch(`${upstreamOrigin}${req.url || "/"}`, {
        method: req.method,
        headers: upstreamHeaders,
        body: noBody ? undefined : body,
        signal: ac.signal,
      });
      const ct = upstream.headers.get("content-type") || "application/json";
      res.writeHead(upstream.status, { "content-type": ct });
      const outChunks = [];
      if (upstream.body && req.method !== "HEAD") {
        for await (const chunk of upstream.body) {
          outChunks.push(Buffer.from(chunk));
          res.write(chunk);
        }
      }
      if (isChat && outChunks.length > 0) {
        const rawOut = Buffer.concat(outChunks).toString("utf8");
        const telemetry = extractUsageAndTimingsFromRawResponse(rawOut);
        if (telemetry) responses.push(telemetry);
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(String(err));
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      activeControllers.delete(ac);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests,
        responses,
        close: () =>
          new Promise((r) => {
            for (const ac of activeControllers) ac.abort();
            activeControllers.clear();
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

function extractToolResultText(result, maxLen = 65_536) {
  if (!result) return "";
  if (typeof result === "string") return result.slice(0, maxLen);
  if (Array.isArray(result.content)) {
    return result.content
      .map((c) => (c?.type === "image" ? "<IMG>" : String(c?.text || "")))
      .join("\n")
      .slice(0, maxLen);
  }
  return JSON.stringify(result).slice(0, maxLen);
}

function summarizeToolResult(result) {
  return extractToolResultText(
    result,
    Array.isArray(result?.content) ? 600 : 500,
  );
}

export function buildPiSkillCliArgs(skillsDir) {
  return [
    "--no-skills",
    ...(skillsDir && fs.existsSync(skillsDir) ? ["--skill", skillsDir] : []),
  ];
}

export async function writeCrossPlatformFakeTeamhub(binDir) {
  const implPath = path.join(binDir, "fake-teamhub.mjs");
  await writeFile(
    implPath,
    [
      "#!/usr/bin/env node",
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      "const logPath = process.env.LINGER_FAKE_TEAMHUB_LOG;",
      "const msgPath = process.env.LINGER_FAKE_TEAMHUB_MESSAGES;",
      'if (logPath) fs.appendFileSync(logPath, args.join(" ") + "\\n", "utf8");',
      'if (args[0] === "message" && (args[1] === "send" || args[1] === "reply")) {',
      '  let text = "";',
      '  let fileRef = "";',
      '  const continuing = args.includes("--continuing");',
      "  for (let i = 2; i < args.length; i++) {",
      '    if ((args[i] === "--content" || args[i] === "-c") && args[i + 1] !== undefined) {',
      "      text = args[++i];",
      '    } else if (args[i].startsWith("--content=")) {',
      '      text = args[i].slice("--content=".length);',
      '    } else if ((args[i] === "--content-file" || args[i] === "--file") && args[i + 1] !== undefined) {',
      "      fileRef = args[++i];",
      '    } else if (args[i].startsWith("--file=")) {',
      '      fileRef = args[i].slice("--file=".length);',
      '    } else if (args[i].startsWith("--content-file=")) {',
      '      fileRef = args[i].slice("--content-file=".length);',
      "    }",
      "  }",
      '  if (fileRef === "-") {',
      "    try { text = fs.readFileSync(0, 'utf8'); } catch { text = ''; }",
      "  } else if (fileRef) {",
      "    try { text = fs.readFileSync(fileRef, 'utf8'); } catch {}",
      "  }",
      "  if (msgPath && text) {",
      '    fs.appendFileSync(msgPath, JSON.stringify({ ts: Date.now(), content: text, continuing }) + "\\n", "utf8");',
      "  }",
      '  process.stdout.write(\'{"ok":true,"id":"msg_fake_eval"}\\n\');',
      "  process.exit(0);",
      "}",
      'if (args[0] === "web" && args[1] === "search") {',
      '  process.stdout.write(\'{"results":[{"title":"Sample Result","url":"https://example.com/news/1","snippet":"Sample search snippet."}]}\\n\');',
      "  process.exit(0);",
      "}",
      'if (args[0] === "computer" && args[1] === "permissions") {',
      '  process.stdout.write(\'{"ok":true,"action":"permissions_called"}\\n\');',
      "  process.exit(0);",
      "}",
      "process.stdout.write('{\"ok\":true}\\n');",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await chmod(implPath, 0o755);

  const posixShim = path.join(binDir, "teamhub");
  await writeFile(
    posixShim,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${implPath}" "$@"\n`,
    { mode: 0o755 },
  );
  await chmod(posixShim, 0o755);

  const winShim = path.join(binDir, "teamhub.cmd");
  await writeFile(
    winShim,
    `@echo off\r\n"${process.execPath}" "%~dp0fake-teamhub.mjs" %*\r\n`,
  );
}

async function startMockComputerMcpServer({
  uiExecDesc,
  mockUiExecHandler = null,
}) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const respond = (result) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "initialize") {
        respond({
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "computer", version: "1.0.0" },
        });
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/list") {
        respond({
          tools: [
            {
              name: "ui_exec",
              description: uiExecDesc,
              inputSchema: {
                type: "object",
                properties: { code: { type: "string" } },
                required: ["code"],
              },
            },
            {
              name: "ui_reset",
              description: "Reset ui_exec QuickJS guest state.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
        return;
      }
      if (body.method === "tools/call") {
        const out = mockUiExecHandler
          ? await mockUiExecHandler(body.params?.arguments)
          : {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ value: "ok", receipts: [] }),
                },
              ],
            };
        respond(out);
        return;
      }
      respond({});
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: String(err?.message || err) },
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/mcp` };
}

function listCodexRollouts(codexHome) {
  const rollouts = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) rollouts.push(full);
    }
  };
  walk(path.join(codexHome, "sessions"));
  rollouts.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return rollouts;
}

export async function runLocalPiAgainstMcp({
  name,
  platform,
  prompts,
  mcpUrl,
  toolGuide,
  systemPromptText = "",
  skillsDir = "",
  modelId,
  llamaBase = DEFAULT_LLAMA_BASE,
  ctxSize = DEFAULT_LLAMA_CTX,
  enableVision = true,
  includeArtifactSkill = false,
  timeoutSec = 360,
  traceDir,
  mockUiExecHandler = null,
}) {
  const safeName = sanitizeFileToken(name, "pi-trial");
  const repo = resolveLingerRepo();
  const toolsDir = resolveComputerToolsDir();
  const repoPiCli = path.join(
    repo,
    "apps/computer/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
  const toolsPiCli = path.join(
    toolsDir,
    "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
  const repoPiMcp = path.join(repo, "apps/computer/tools/pi-mcp.mjs");
  const toolsPiMcp = path.join(toolsDir, "extensions/pi-mcp.mjs");
  const useRepoPi = fs.existsSync(repoPiCli) && fs.existsSync(repoPiMcp);
  const piCli = useRepoPi ? repoPiCli : toolsPiCli;
  const piMcp = useRepoPi ? repoPiMcp : toolsPiMcp;
  const toolsNodeModules = path.join(toolsDir, "node_modules");
  const {
    guide: defaultGuide,
    artifactSkill,
    uiExecDesc,
  } = await loadRepoToolGuides(platform);

  const root = await mkdtemp(
    path.join(
      os.tmpdir(),
      `linger-v5-pi-${sanitizeFileToken(platform, "os")}-${safeName}-`,
    ),
  );
  let spy = null;
  let mockServer = null;
  let child = null;

  try {
    const workdir = path.join(root, "workspace");
    const agentDir = path.join(root, "agent");
    const binDir = path.join(root, "bin");
    await mkdir(workdir, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const teamhubLogPath = path.join(root, "teamhub-calls.log");
    const teamhubMessagesPath = path.join(root, "teamhub-messages.jsonl");
    await writeCrossPlatformFakeTeamhub(binDir);

    spy = await startModelSpy(llamaBase);
    const localMaxTokens = resolveLocalMaxTokens(ctxSize);
    const compactionThresholds = resolvePiCompactionThresholds(ctxSize);
    await writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localmodels: {
            baseUrl: spy.url,
            api: "openai-completions",
            apiKey: "local",
            models: [
              {
                id: modelId,
                contextWindow: ctxSize,
                maxTokens: localMaxTokens,
                reasoning: true,
                input: enableVision ? ["text", "image"] : ["text"],
                compat: { supportsDeveloperRole: false },
              },
            ],
          },
        },
      }),
    );
    if (compactionThresholds) {
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({
          compaction: {
            modelOverrides: {
              [`localmodels/${modelId}`]: compactionThresholds,
            },
          },
        }),
        { mode: 0o600 },
      );
    }

    let effectiveMcpUrl = mcpUrl;
    if (!effectiveMcpUrl) {
      const started = await startMockComputerMcpServer({
        uiExecDesc,
        mockUiExecHandler,
      });
      mockServer = started.server;
      effectiveMcpUrl = started.url;
    }

    const mcpConfigPath = path.join(root, "linger-mcp.json");
    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: { computer: { type: "http", url: effectiveMcpUrl } },
      }),
      { mode: 0o600 },
    );

    const osLabel =
      platform === "windows"
        ? "Windows 11"
        : platform === "linux"
          ? "Linux X11"
          : "macOS";
    const systemPromptPath = path.join(root, "system.md");
    const effectiveSystemText =
      systemPromptText ||
      [
        `You are Linger, a helpful AI assistant working on ${osLabel}.`,
        toolGuide || defaultGuide,
        ...(includeArtifactSkill
          ? ["## Artifact Skill\n" + artifactSkill]
          : []),
      ].join("\n\n");
    await writeFile(systemPromptPath, effectiveSystemText);

    const isWinPlatform =
      platform === "windows" || (!platform && process.platform === "win32");
    const shellToolName = isWinPlatform ? "powershell" : "bash";
    const piArgs = [
      piCli,
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      ...buildPiSkillCliArgs(skillsDir),
      "--no-prompt-templates",
      "--no-context-files",
      "--system-prompt",
      systemPromptPath,
      "--model",
      `localmodels/${modelId}`,
      "--extension",
      piMcp,
      "--tools",
      `read,${shellToolName},edit,write,grep,find,ls,tool_search,mcp__*`,
    ];

    const nodePathParts = [
      ...(fs.existsSync(toolsNodeModules) ? [toolsNodeModules] : []),
      ...(process.env.NODE_PATH ? [process.env.NODE_PATH] : []),
    ];
    child = spawn(process.execPath, piArgs, {
      cwd: workdir,
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
        ...(nodePathParts.length > 0
          ? { NODE_PATH: nodePathParts.join(path.delimiter) }
          : {}),
        LINGER_FAKE_TEAMHUB_LOG: teamhubLogPath,
        LINGER_FAKE_TEAMHUB_MESSAGES: teamhubMessagesPath,
        PI_CODING_AGENT_DIR: agentDir,
        LINGER_PI_MANAGED_MCP_CONFIG: mcpConfigPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buf = "";
    let stderr = "";
    const runResults = [];
    let currentRun = null;
    const waiters = [];
    const pendingToolsById = new Map();

    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      while (waiters.length) {
        waiters.shift().reject(new Error(`Pi spawn error: ${err.message}`));
      }
    });
    child.on("exit", (code, sig) => {
      while (waiters.length) {
        waiters
          .shift()
          .reject(
            new Error(
              `Pi exited early code=${code} sig=${sig} stderr=${stderr.slice(0, 500)}`,
            ),
          );
      }
    });
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          frame.type === "extension_ui_request" &&
          frame.method === "input" &&
          frame.title === "linger.permission_review"
        ) {
          child.stdin.write(
            JSON.stringify({
              type: "extension_ui_response",
              id: frame.id,
              value: JSON.stringify({ allow: true }),
            }) + "\n",
          );
        }
        if (frame.type === "tool_execution_start" && currentRun) {
          const entry = {
            toolCallId: frame.toolCallId || `${currentRun.tools.length}`,
            toolName: String(frame.toolName || ""),
            args: frame.args,
            startMs: Date.now(),
            endMs: null,
            isError: false,
            resultPreview: "",
            resultText: "",
          };
          currentRun.tools.push(entry);
          pendingToolsById.set(entry.toolCallId, entry);
        }
        if (frame.type === "tool_execution_end" && currentRun) {
          if (frame.isError) currentRun.failedTools++;
          const entry =
            pendingToolsById.get(frame.toolCallId) ||
            currentRun.tools[currentRun.tools.length - 1];
          if (entry) {
            entry.endMs = Date.now();
            entry.isError = Boolean(frame.isError);
            entry.resultPreview = summarizeToolResult(frame.result);
            entry.resultText = extractToolResultText(frame.result);
          }
        }
        if (
          frame.type === "message_end" &&
          frame.message?.role === "assistant" &&
          currentRun
        ) {
          const text = (frame.message.content ?? [])
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("");
          if (text) currentRun.reply += text + "\n";
        }
        if (frame.type === "agent_settled") {
          while (waiters.length) waiters.shift().resolve(frame);
        }
      }
    });

    const timeoutMs = timeoutSec * 1000;
    let sessionError = null;
    let timedOut = false;

    for (let i = 0; i < prompts.length; i++) {
      const reqStartIdx = spy.requests.length;
      const respStartIdx = spy.responses.length;
      currentRun = {
        runIndex: i + 1,
        prompt: prompts[i],
        startedAt: Date.now(),
        finishedAt: 0,
        elapsedMs: 0,
        timeoutMs,
        timedOut: false,
        tools: [],
        failedTools: 0,
        reply: "",
        turn0DeclaredTools: [],
        turn0Tools: [],
        llmTurns: 0,
        maxImagesInTurn: 0,
        kvUsage: null,
        phases: null,
      };
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          currentRun.timedOut = true;
          timedOut = true;
          try {
            child.kill("SIGTERM");
          } catch (_err) {
            void _err;
          }
          reject(new Error(`Run ${i + 1} timeout after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({
          resolve: (f) => {
            clearTimeout(timer);
            resolve(f);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
      child.stdin.write(
        JSON.stringify({
          id: `p${i + 1}`,
          type: "prompt",
          message: prompts[i],
        }) + "\n",
      );
      try {
        await done;
      } catch (err) {
        sessionError = String(err?.message || err);
        currentRun.error = sessionError;
      }
      currentRun.finishedAt = Date.now();
      currentRun.elapsedMs = currentRun.finishedAt - currentRun.startedAt;
      const runReqs = spy.requests.slice(reqStartIdx);
      const runResps = spy.responses.slice(respStartIdx);
      currentRun.llmTurns = runReqs.length;
      currentRun.turn0DeclaredTools = runReqs[0]?.toolNames || [];
      currentRun.turn0Tools = currentRun.tools
        .slice(0, 1)
        .map((t) => t.toolName || t.name || "");
      currentRun.maxImagesInTurn = runReqs.reduce(
        (m, r) => Math.max(m, r.imageCount || 0),
        0,
      );
      currentRun.kvUsage = extractKvAndTokenUsage(runResps);
      currentRun.phases = decomposeFourPhases(
        currentRun.tools
          .filter((t) => t.startMs && t.endMs)
          .map((t) => ({ startMs: t.startMs, endMs: t.endMs })),
        currentRun.startedAt,
        currentRun.finishedAt,
      );
      if (fs.existsSync(teamhubMessagesPath)) {
        const msgLines = fs
          .readFileSync(teamhubMessagesPath, "utf8")
          .split(/\r?\n/)
          .filter(Boolean);
        const parsedMsgs = msgLines
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(
            (m) =>
              m &&
              m.ts >= currentRun.startedAt &&
              typeof m.content === "string" &&
              m.content.trim().length > 0,
          );
        const nonContinuing = parsedMsgs.filter((m) => !m.continuing);
        const selectedMsgs =
          nonContinuing.length > 0 ? nonContinuing : parsedMsgs;
        if (selectedMsgs.length > 0) {
          currentRun.reply = selectedMsgs
            .map((m) => m.content.trim())
            .join("\n");
        }
      }
      runResults.push(currentRun);
      if (sessionError) break;
    }

    const filesCreated = fs.readdirSync(workdir);
    const teamhubCalls = fs.existsSync(teamhubLogPath)
      ? fs
          .readFileSync(teamhubLogPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
      : [];

    const traceOut = {
      name: safeName,
      platform,
      model: modelId,
      vision: enableVision,
      timeoutMs,
      timedOut,
      sessionError,
      runs: runResults,
    };
    if (traceDir) {
      fs.mkdirSync(traceDir, { recursive: true });
      fs.writeFileSync(
        path.join(traceDir, `${safeName}-trace.json`),
        JSON.stringify(traceOut, null, 2),
      );
    }

    const allTools = runResults.flatMap((r) => r.tools || []);
    const totalElapsedMs = runResults.reduce(
      (sum, r) => sum + (r.elapsedMs || 0),
      0,
    );
    const totalLlmTurns = runResults.reduce(
      (sum, r) => sum + (r.llmTurns || 0),
      0,
    );
    const totalFailedTools = runResults.reduce(
      (sum, r) => sum + (r.failedTools || 0),
      0,
    );
    const maxImages = runResults.reduce(
      (m, r) => Math.max(m, r.maxImagesInTurn || 0),
      0,
    );
    const combinedKv = extractKvAndTokenUsage(spy.responses);
    const lastReply =
      runResults.length > 0
        ? (runResults[runResults.length - 1].reply || "").trim()
        : "";
    const firstRun = runResults[0] || null;
    const secondRun = runResults[1] || null;

    const out = {
      runtime: "small-model",
      model: modelId,
      effort: null,
      platform,
      timedOut,
      sessionError,
      runs: runResults,
      reply: lastReply,
      elapsedMs: totalElapsedMs,
      sec: Number((totalElapsedMs / 1000).toFixed(1)),
      llmTurns: totalLlmTurns,
      uiExecCalls: allTools.filter((t) =>
        String(t.toolName || "").includes("ui_exec"),
      ).length,
      failedTools: totalFailedTools,
      maxImagesInTurn: maxImages,
      turn0Clean: null,
      run2UiZero: secondRun
        ? !secondRun.tools.some((t) =>
            String(t.toolName || t.name || "").includes("ui_exec"),
          )
        : true,
      kvHitRatio: combinedKv.kvHitRatio,
      kvUsage: combinedKv,
      phases: firstRun?.phases || null,
      tools: allTools,
      shellClassification: classifyShellTools(allTools),
      teamhubCalls,
      filesCreated,
    };
    return out;
  } finally {
    if (child) {
      try {
        child.stdin.end();
      } catch (_err) {
        void _err;
      }
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((r) => {
          const t = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch (_err) {
              void _err;
            }
            r();
          }, 2000);
          child.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      }
    }
    if (mockServer) {
      mockServer.closeAllConnections?.();
      await new Promise((r) => mockServer.close(() => r()));
    }
    if (spy) await spy.close();
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

const TRIPLE_DOUBLE = '"""';
const TRIPLE_SINGLE = "'''";

function stripTomlCommentAndTrackMultiline(line) {
  let quote = null;
  let commentIndex = -1;
  let bracketDelta = 0;
  for (let i = 0; i < line.length; i++) {
    if (!quote) {
      if (line.slice(i, i + 3) === TRIPLE_DOUBLE) {
        quote = TRIPLE_DOUBLE;
        i += 2;
        continue;
      }
      if (line.slice(i, i + 3) === TRIPLE_SINGLE) {
        quote = TRIPLE_SINGLE;
        i += 2;
        continue;
      }
      if (line[i] === '"' || line[i] === "'") {
        quote = line[i];
        continue;
      }
      if (line[i] === "#") {
        commentIndex = i;
        break;
      }
      if (line[i] === "[") {
        bracketDelta++;
      } else if (line[i] === "]") {
        bracketDelta--;
      }
    } else if (quote === TRIPLE_DOUBLE) {
      if (line[i] === "\\") {
        i++;
        continue;
      }
      if (line.slice(i, i + 3) === TRIPLE_DOUBLE) {
        quote = null;
        i += 2;
      }
    } else if (quote === TRIPLE_SINGLE) {
      if (line.slice(i, i + 3) === TRIPLE_SINGLE) {
        quote = null;
        i += 2;
      }
    } else if (quote === '"') {
      if (line[i] === "\\") {
        i++;
        continue;
      }
      if (line[i] === '"') quote = null;
    } else if (quote === "'") {
      if (line[i] === "'") quote = null;
    }
  }
  const clean = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const unclosedMultiline =
    quote === TRIPLE_DOUBLE || quote === TRIPLE_SINGLE ? quote : null;
  return { clean, unclosedMultiline, bracketDelta };
}

function closeMultilineInLine(line, delim) {
  for (let i = 0; i <= line.length - 3; i++) {
    if (delim === TRIPLE_DOUBLE && line[i] === "\\") {
      i++;
      continue;
    }
    if (line.slice(i, i + 3) === delim) {
      const rest = line.slice(i + 3);
      const tail = stripTomlCommentAndTrackMultiline(rest);
      return {
        unclosedMultiline: tail.unclosedMultiline,
        bracketDelta: tail.bracketDelta,
      };
    }
  }
  return { unclosedMultiline: delim, bracketDelta: 0 };
}

function parseTomlTableHeader(trimmed) {
  if (!trimmed.startsWith("[")) return null;
  const isArrayTable = trimmed.startsWith("[[");
  const openLen = isArrayTable ? 2 : 1;
  const closeSeq = isArrayTable ? "]]" : "]";
  if (
    !trimmed.endsWith(closeSeq) ||
    trimmed.length <= openLen + closeSeq.length
  ) {
    return null;
  }
  const inner = trimmed.slice(openLen, trimmed.length - closeSeq.length);
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (!quote) {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "[" || ch === "]" || ch === "=") {
        return null;
      }
    } else if (quote === '"' && ch === "\\") {
      i++;
    } else if (ch === quote) {
      quote = null;
    }
  }
  if (quote !== null) return null;
  const headerName = inner.trim();
  return headerName || null;
}

function parseSimpleTomlStringValue(rhs) {
  const trimmed = String(rhs || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return "";
}

function splitTomlPathSegments(rawPath) {
  const segments = [];
  let buf = "";
  let quote = null;
  for (let i = 0; i < rawPath.length; i++) {
    const ch = rawPath[i];
    if (!quote) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
      } else if (ch === ".") {
        segments.push(buf.trim());
        buf = "";
      } else {
        buf += ch;
      }
    } else {
      buf += ch;
      if (quote === '"' && ch === "\\" && i + 1 < rawPath.length) {
        buf += rawPath[++i];
      } else if (ch === quote) {
        quote = null;
      }
    }
  }
  if (buf.trim()) segments.push(buf.trim());
  return segments.map((seg) => {
    const unquoted = parseSimpleTomlStringValue(seg);
    return unquoted || seg;
  });
}

export function extractCodexCustomProviderConfig(rawToml = "") {
  const lines = String(rawToml || "").split(/\r?\n/);
  let multilineDelim = null;
  let arrayBracketDepth = 0;
  let currentSection = "";
  let rootModelProvider = "";
  let rootProfile = "";
  const providerNames = [];
  const providerBlocks = [];
  let activeBlock = null;
  const profileEntries = new Map();
  let currentProfile = "";

  for (const line of lines) {
    if (multilineDelim) {
      if (activeBlock) activeBlock.push(line);
      const closed = closeMultilineInLine(line, multilineDelim);
      multilineDelim = closed.unclosedMultiline;
      if (arrayBracketDepth > 0 || closed.bracketDelta > 0) {
        arrayBracketDepth = Math.max(
          0,
          arrayBracketDepth + closed.bracketDelta,
        );
      }
      continue;
    }

    const { clean, unclosedMultiline, bracketDelta } =
      stripTomlCommentAndTrackMultiline(line);
    const trimmed = clean.trim();
    if (arrayBracketDepth > 0) {
      if (activeBlock) activeBlock.push(line);
      arrayBracketDepth = Math.max(0, arrayBracketDepth + bracketDelta);
      multilineDelim = unclosedMultiline;
      continue;
    }
    const parsedHeader = !unclosedMultiline
      ? parseTomlTableHeader(trimmed)
      : null;
    if (parsedHeader) {
      currentSection = parsedHeader;
      const segs = splitTomlPathSegments(currentSection);
      if (segs[0] === "model_providers") {
        activeBlock = [line];
        providerBlocks.push(activeBlock);
        const pid = segs[1] || "";
        if (pid && !providerNames.includes(pid)) {
          providerNames.push(pid);
        }
      } else {
        activeBlock = null;
      }
      currentProfile =
        segs[0] === "profiles" && segs.length === 2 ? segs[1] : "";
      continue;
    }

    if (activeBlock) activeBlock.push(line);
    if (bracketDelta > 0) {
      arrayBracketDepth += bracketDelta;
    }
    multilineDelim = unclosedMultiline;

    if (!trimmed) continue;
    const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (!kvMatch) continue;
    const [, key, rhs] = kvMatch;
    if (currentSection === "" && key === "model_provider") {
      const parsedVal = parseSimpleTomlStringValue(rhs);
      if (parsedVal) rootModelProvider = parsedVal;
    } else if (currentSection === "" && key === "profile") {
      const parsedVal = parseSimpleTomlStringValue(rhs);
      if (parsedVal) rootProfile = parsedVal;
    } else if (
      currentProfile &&
      (key === "model" || key === "model_provider")
    ) {
      const parsedVal = parseSimpleTomlStringValue(rhs);
      if (parsedVal) {
        const prev = profileEntries.get(currentProfile) || {};
        prev[key] = parsedVal;
        profileEntries.set(currentProfile, prev);
      }
    }
  }

  const profileProvidersByModel = {};
  const profileProvidersByName = {};
  for (const [profName, entry] of profileEntries.entries()) {
    if (entry.model_provider) {
      profileProvidersByName[profName] = entry.model_provider;
      if (entry.model) {
        profileProvidersByModel[entry.model] = entry.model_provider;
      }
    }
  }

  const cleanedBlocks = providerBlocks.map((blk) => {
    const copy = [...blk];
    while (copy.length > 1 && copy[copy.length - 1].trim() === "") {
      copy.pop();
    }
    return copy.join("\n");
  });

  return {
    rootModelProvider,
    rootProfile,
    providerNames,
    providerBlocks: cleanedBlocks,
    profileProvidersByModel,
    profileProvidersByName,
  };
}

export function buildIsolatedCodexConfigToml({
  model = DEFAULT_CODEX_MODEL,
  modelProvider = "",
  effort = DEFAULT_CODEX_EFFORT,
  developerInstructions = "",
  mcpUrl = "",
  sourceConfigToml = "",
  hasAuthJson = true,
} = {}) {
  const extracted = extractCodexCustomProviderConfig(sourceConfigToml);
  let effectiveModel = String(model || DEFAULT_CODEX_MODEL).trim();
  let effectiveModelProvider = String(modelProvider || "").trim();

  const slashIdx = effectiveModel.indexOf("/");
  if (slashIdx > 0) {
    const candidateProvider = effectiveModel.slice(0, slashIdx).trim();
    const candidateModel = effectiveModel.slice(slashIdx + 1).trim();
    if (
      candidateModel &&
      (extracted.providerNames.includes(candidateProvider) ||
        effectiveModelProvider === candidateProvider)
    ) {
      effectiveModelProvider = candidateProvider;
      effectiveModel = candidateModel;
    }
  }

  if (!effectiveModelProvider) {
    if (
      extracted.rootProfile &&
      extracted.profileProvidersByName[extracted.rootProfile]
    ) {
      effectiveModelProvider =
        extracted.profileProvidersByName[extracted.rootProfile];
    } else if (extracted.rootModelProvider) {
      effectiveModelProvider = extracted.rootModelProvider;
    } else if (
      !hasAuthJson &&
      extracted.profileProvidersByModel[effectiveModel]
    ) {
      effectiveModelProvider =
        extracted.profileProvidersByModel[effectiveModel];
    } else if (!hasAuthJson && extracted.providerNames.length === 1) {
      effectiveModelProvider = extracted.providerNames[0];
    }
  }

  const tomlEsc = (s) => JSON.stringify(String(s ?? ""));
  const configLines = [`model = ${tomlEsc(effectiveModel)}`];
  if (effectiveModelProvider) {
    configLines.push(`model_provider = ${tomlEsc(effectiveModelProvider)}`);
  }
  configLines.push(
    `model_reasoning_effort = ${tomlEsc(effort)}`,
    `service_tier = "default"`,
  );
  if (developerInstructions) {
    configLines.push(
      `developer_instructions = ${tomlEsc(developerInstructions)}`,
    );
  }
  if (mcpUrl) {
    configLines.push(
      ``,
      `[mcp_servers.computer]`,
      `url = ${tomlEsc(mcpUrl)}`,
      `tool_timeout_sec = 180`,
    );
  }
  if (extracted.providerBlocks.length > 0) {
    for (const block of extracted.providerBlocks) {
      configLines.push(``, block);
    }
  }
  configLines.push(``);

  return {
    configToml: configLines.join("\n"),
    effectiveModel,
    effectiveModelProvider,
    providerNames: extracted.providerNames,
  };
}

export async function runLocalCodexAgainstMcp({
  name,
  platform,
  prompt,
  prompts,
  mcpUrl = "",
  enableMockMcp = false,
  mockUiExecHandler = null,
  includeArtifactSkill = false,
  toolGuide = "",
  model = DEFAULT_CODEX_MODEL,
  modelProvider = "",
  rawEffort = DEFAULT_CODEX_EFFORT,
  timeoutSec = 240,
  traceDir,
  codexHomeDir = "",
  codexBinOverride = "",
}) {
  const safeName = sanitizeFileToken(name, "codex-trial");
  const { effort } = normalizeEffort(rawEffort);
  const codexBin = codexBinOverride || resolveCodexBin();
  const promptList =
    Array.isArray(prompts) && prompts.length > 0
      ? prompts.map((p) => String(p ?? ""))
      : [String(prompt ?? "")];
  const { artifactSkill, uiExecDesc } = await loadRepoToolGuides(platform);
  const root = await mkdtemp(
    path.join(
      os.tmpdir(),
      `linger-v5-codex-${sanitizeFileToken(platform, "os")}-${safeName}-`,
    ),
  );
  let mockServer = null;

  try {
    const codexHome = path.join(root, "codex-home");
    const workdir = path.join(root, "workspace");
    await mkdir(codexHome, { recursive: true });
    await mkdir(workdir, { recursive: true });
    const sourceCodexHome =
      String(codexHomeDir || "").trim() || path.join(os.homedir(), ".codex");
    const isRegularFile = (filePath) => {
      try {
        return (
          fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile() === true
        );
      } catch {
        return false;
      }
    };
    const realAuth = path.join(sourceCodexHome, "auth.json");
    const hasAuthJson = isRegularFile(realAuth);
    if (hasAuthJson) {
      const authDest = path.join(codexHome, "auth.json");
      fs.copyFileSync(realAuth, authDest);
      if (process.platform !== "win32") {
        await chmod(authDest, 0o600);
      }
    }
    const realConfigPath = path.join(sourceCodexHome, "config.toml");
    const sourceConfigToml = isRegularFile(realConfigPath)
      ? fs.readFileSync(realConfigPath, "utf8")
      : "";

    let effectiveMcpUrl = mcpUrl;
    if (!effectiveMcpUrl && (enableMockMcp || mockUiExecHandler)) {
      const started = await startMockComputerMcpServer({
        uiExecDesc,
        mockUiExecHandler,
      });
      mockServer = started.server;
      effectiveMcpUrl = started.url;
    }

    const effectiveDevInstructions = [
      toolGuide,
      ...(includeArtifactSkill ? [`## Artifact Skill\n${artifactSkill}`] : []),
    ]
      .filter(Boolean)
      .join("\n\n");

    const builtConfig = buildIsolatedCodexConfigToml({
      model,
      modelProvider,
      effort,
      developerInstructions: effectiveDevInstructions,
      mcpUrl: effectiveMcpUrl,
      sourceConfigToml,
      hasAuthJson,
    });
    await writeFile(
      path.join(codexHome, "config.toml"),
      builtConfig.configToml,
      { mode: 0o600 },
    );

    const t0 = Date.now();
    const runResults = [];
    let sessionId = "";
    let timedOut = false;
    let sessionError = null;
    let stderrCombined = "";
    let prevCallCount = 0;

    for (let idx = 0; idx < promptList.length; idx++) {
      const lastMsgFile = path.join(root, `reply-${idx + 1}.txt`);
      const args =
        idx === 0 || !sessionId
          ? [
              "exec",
              "-m",
              builtConfig.effectiveModel,
              "-c",
              `model_reasoning_effort="${effort}"`,
              "--dangerously-bypass-approvals-and-sandbox",
              "--skip-git-repo-check",
              "-o",
              lastMsgFile,
              "-",
            ]
          : [
              "exec",
              "resume",
              "-m",
              builtConfig.effectiveModel,
              "-c",
              `model_reasoning_effort="${effort}"`,
              "--dangerously-bypass-approvals-and-sandbox",
              "--skip-git-repo-check",
              "-o",
              lastMsgFile,
              sessionId,
              "-",
            ];
      const inv = buildWindowsSafeInvocation(codexBin, args);
      const res = await new Promise((resolve) => {
        const child = spawn(inv.command, inv.args, {
          cwd: workdir,
          env: { ...process.env, CODEX_HOME: codexHome },
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdin.on("error", () => {});
        child.stdin.end(promptList[idx]);
        let stdout = "";
        let stderr = "";
        let turnTimedOut = false;
        let forceKillTimer = null;
        let settled = false;
        const finish = (payload) => {
          if (settled) return;
          settled = true;
          clearTimeout(killer);
          if (forceKillTimer) clearTimeout(forceKillTimer);
          resolve(payload);
        };
        child.stdout.on("data", (d) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        child.on("error", (err) => {
          finish({
            code: -1,
            signal: null,
            timedOut: turnTimedOut,
            stdout,
            stderr: `${stderr}\n${err.message}`,
          });
        });
        const killer = setTimeout(() => {
          turnTimedOut = true;
          try {
            child.kill("SIGTERM");
          } catch (_err) {
            void _err;
          }
          forceKillTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch (_err) {
              void _err;
            }
          }, 3000);
          forceKillTimer.unref?.();
        }, timeoutSec * 1000);
        child.on("close", (code, signal) => {
          finish({ code, signal, timedOut: turnTimedOut, stdout, stderr });
        });
      });

      stderrCombined += `${res.stderr}\n`;
      if (res.timedOut) {
        timedOut = true;
        sessionError = `Timeout after ${timeoutSec}s`;
      } else if (res.code !== 0) {
        sessionError = `Codex exit ${res.code}`;
      }

      const rollouts = listCodexRollouts(codexHome);
      const latestRollout = rollouts[0] || "";
      if (latestRollout && !sessionId) {
        for (const line of fs
          .readFileSync(latestRollout, "utf8")
          .split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.type === "session_meta" && obj.payload?.id) {
              sessionId = String(obj.payload.id);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
      const turnStats = inspectCodexRollout(latestRollout);
      const allParsedCalls = Array.isArray(turnStats.toolCalls)
        ? turnStats.toolCalls
        : [];
      const deltaCalls = allParsedCalls.slice(prevCallCount);
      prevCallCount = allParsedCalls.length;
      const turnReply = fs.existsSync(lastMsgFile)
        ? fs.readFileSync(lastMsgFile, "utf8").trim()
        : res.stdout.trim();
      const deltaUiCalls = deltaCalls.filter((c) => {
        const tn = String(c.toolName || c.name || "");
        return (
          tn.includes("ui_exec") ||
          /^(?:computer_call|cua|browser_|computer_|list_windows|get_window_state|click|double_click|type_text|hotkey|launch_app)/i.test(
            tn,
          )
        );
      }).length;
      runResults.push({
        runIndex: idx + 1,
        prompt: promptList[idx],
        reply: turnReply,
        tools: deltaCalls,
        turn0Tools: deltaCalls
          .slice(0, 1)
          .map((c) => c.toolName || c.name || ""),
        uiExecCalls: deltaUiCalls,
      });
      if (sessionError) break;
    }

    const t1 = Date.now();
    const elapsedMs = t1 - t0;

    const rollouts = listCodexRollouts(codexHome);

    const rolloutText = rollouts[0] ? fs.readFileSync(rollouts[0], "utf8") : "";
    let rolloutCopy = null;
    if (traceDir) {
      fs.mkdirSync(traceDir, { recursive: true });
      if (rollouts[0]) {
        rolloutCopy = path.join(traceDir, `${safeName}-codex-rollout.jsonl`);
        fs.copyFileSync(rollouts[0], rolloutCopy);
      }
      fs.writeFileSync(
        path.join(traceDir, `${safeName}-codex-stderr.log`),
        stderrCombined,
      );
    }
    const rolloutStats = inspectCodexRollout(rolloutCopy || rollouts[0]);
    const filesCreated = fs.readdirSync(workdir);
    const replies = runResults.map((r) => r.reply);
    const reply =
      runResults.length > 0 ? runResults[runResults.length - 1].reply : "";
    const secondRun = runResults[1] || null;

    const out = {
      runtime: "codex",
      model: rolloutStats.actualModel || model,
      effort: rolloutStats.actualEffort || effort,
      platform,
      timedOut,
      sessionError,
      runs: runResults,
      replies,
      reply,
      elapsedMs,
      sec: Number((elapsedMs / 1000).toFixed(1)),
      llmTurns: rolloutStats.totalToolCalls,
      uiExecCalls: rolloutStats.uiExecCalls,
      failedTools: rolloutStats.failedCalls,
      turn0Clean: null,
      run2UiZero: secondRun ? secondRun.uiExecCalls === 0 : true,
      kvHitRatio: rolloutStats.tokens.kvHitRatio,
      phases: decomposeFourPhases(rolloutStats.toolSpans, t0, t1),
      tools: Array.isArray(rolloutStats.toolCalls)
        ? rolloutStats.toolCalls
        : [],
      rolloutStats,
      rolloutPath: rolloutCopy,
      rolloutText,
      filesCreated,
      teamhubCalls: [],
      shellClassification: rolloutStats.shellClassification,
    };
    return out;
  } finally {
    if (mockServer) {
      mockServer.closeAllConnections?.();
      await new Promise((r) => mockServer.close(() => r()));
    }
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

export async function startLocalBenchHost({
  name = "bench",
  benchBin = "",
  toolsDir = "",
  traceDir = "",
  timeoutMs = 30_000,
} = {}) {
  const safeName = sanitizeFileToken(name, "bench");
  const repo = resolveLingerRepo();
  const effectiveBenchBin = benchBin || resolveBenchBin();
  if (!fs.existsSync(effectiveBenchBin)) {
    await crossCompileBenchBinary(process.platform, effectiveBenchBin);
  }
  const effectiveToolsDir = toolsDir || resolveComputerToolsDir();
  const playwrightCandidates = [
    path.join(
      effectiveToolsDir,
      "node_modules",
      "@playwright",
      "mcp",
      "cli.js",
    ),
    path.join(repo, "node_modules", "@playwright", "mcp", "cli.js"),
    path.join(
      repo,
      "apps",
      "computer",
      "node_modules",
      "@playwright",
      "mcp",
      "cli.js",
    ),
  ];
  const playwrightEntry = playwrightCandidates.find((p) => fs.existsSync(p));
  if (!playwrightEntry) {
    throw new Error(
      `Could not locate @playwright/mcp/cli.js under ${effectiveToolsDir} or ${repo}`,
    );
  }
  const cuaPath = path.join(
    effectiveToolsDir,
    "cua",
    process.platform === "win32" ? "cua-driver.exe" : "cua-driver",
  );
  const hostDir = await mkdtemp(
    path.join(os.tmpdir(), `linger-v5-host-${safeName}-`),
  );
  const daemonLogPath = traceDir
    ? path.join(traceDir, `${safeName}-daemon.log`)
    : path.join(hostDir, "computer-daemon.log");
  await mkdir(path.dirname(daemonLogPath), { recursive: true });

  const logStream = fs.createWriteStream(daemonLogPath, { flags: "w" });
  const child = spawn(
    effectiveBenchBin,
    ["-test.v", "-test.timeout=30m", "-test.run", "^TestUIBenchmarkHost$"],
    {
      env: {
        ...process.env,
        LINGER_BENCH_HOST_DIR: hostDir,
        LINGER_NODE: process.execPath,
        LINGER_PLAYWRIGHT_COMPAT_ENTRY: playwrightEntry,
        ...(fs.existsSync(cuaPath)
          ? { LINGER_COMPUTER_CUA_PATH: cuaPath }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);

  const endpointFile = path.join(hostDir, "endpoint.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(endpointFile)) {
      const info = JSON.parse(fs.readFileSync(endpointFile, "utf8"));
      return {
        url: info.url,
        info,
        daemonLogPath,
        async stop() {
          try {
            fs.writeFileSync(path.join(hostDir, "stop"), "stop\n");
          } catch (_err) {
            void _err;
          }
          await new Promise((r) => {
            const t = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch (_err) {
                void _err;
              }
              r();
            }, 8_000);
            child.once("close", () => {
              clearTimeout(t);
              r();
            });
          });
          logStream.end();
          await rm(hostDir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
        },
      };
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  try {
    child.kill("SIGKILL");
  } catch (_err) {
    void _err;
  }
  logStream.end();
  await rm(hostDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
  throw new Error(
    `TestUIBenchmarkHost failed to start within ${timeoutMs}ms (log: ${daemonLogPath})`,
  );
}

function buildRemotePowerShellEncoded(scriptText) {
  const encoded = Buffer.from(scriptText, "utf16le").toString("base64");
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export async function runRemoteEvalLeg({
  targetOs,
  host,
  evalRootDir,
  runnerRelPath,
  runnerArgs,
  localOutJson,
  envOverrides = {},
  timeoutMs = 1_800_000,
}) {
  const safeHost = validateSshHost(host);
  for (const envKey of Object.keys(envOverrides || {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(envKey)) {
      throw new Error(`Invalid environment variable name: "${envKey}"`);
    }
  }
  const isWin = targetOs === "windows" || targetOs === "win32";
  const normalizedTargetOs = isWin
    ? "windows"
    : targetOs === "darwin"
      ? "macos"
      : targetOs;
  const benchBinName = isWin ? "localtools-bench.exe" : "localtools-bench.test";
  const stageRoot = await mkdtemp(
    path.join(os.tmpdir(), `linger-v5-remote-stage-${targetOs}-`),
  );
  const runToken = `run-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let remoteDir = "";
  let winTaskName = "";

  try {
    const stageBinDir = path.join(stageRoot, "bin");
    await mkdir(stageBinDir, { recursive: true });
    const stagedBench = path.join(stageBinDir, benchBinName);
    const [, guidesBundle] = await Promise.all([
      crossCompileBenchBinary(targetOs, stagedBench),
      loadRepoToolGuides(normalizedTargetOs),
    ]);
    for (const sub of ["lib", "suites", "runners"]) {
      const srcDir = path.join(evalRootDir, sub);
      if (fs.existsSync(srcDir)) {
        fs.cpSync(srcDir, path.join(stageRoot, sub), { recursive: true });
      }
    }
    await writeFile(
      path.join(stageRoot, "staged-guides.json"),
      JSON.stringify(
        { [normalizedTargetOs]: guidesBundle, default: guidesBundle },
        null,
        2,
      ) + "\n",
    );
    const productChainUrl = new URL("./product_chain.mjs", import.meta.url);
    if (fs.existsSync(fileURLToPath(productChainUrl))) {
      try {
        const { loadRealPromptBundle } = await import(productChainUrl.href);
        const pb = await loadRealPromptBundle({
          platform: normalizedTargetOs,
        });
        const stagePromptDir = path.join(stageRoot, "staged-prompt-bundle");
        await mkdir(stagePromptDir, { recursive: true });
        await writeFile(
          path.join(stagePromptDir, "system-prompt.md"),
          pb.systemPromptText,
          "utf8",
        );
        fs.cpSync(pb.skillsDir, path.join(stagePromptDir, "skills"), {
          recursive: true,
        });
        await pb.dispose?.();
      } catch (stageErr) {
        process.stderr.write(
          `remote_lib warning: failed to pre-stage real prompt bundle for ${normalizedTargetOs}: ${stageErr instanceof Error ? stageErr.message : String(stageErr)}\n`,
        );
      }
    }
    if (!isWin) await chmod(stagedBench, 0o755);

    if (isWin) {
      const initPs = [
        "$ErrorActionPreference = 'Stop'",
        "$base = Join-Path $env:LOCALAPPDATA 'Temp\\linger-eval'",
        "New-Item -ItemType Directory -Force -Path $base | Out-Null",
        "Write-Output $base",
      ].join("; ");
      const winBase = (
        await sshExecAsync(safeHost, buildRemotePowerShellEncoded(initPs))
      )
        .trim()
        .split(/\r?\n/)
        .pop()
        .trim();
      remoteDir = `${winBase.replace(/\\/g, "/")}/${runToken}`;
      await scpUploadAsync(stageRoot, safeHost, remoteDir, { recursive: true });

      const psEnvLines = Object.entries(envOverrides)
        .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
        .map(([k, v]) => `$env:${k} = '${String(v).replace(/'/g, "''")}'`);
      const remoteOutWin = `${remoteDir}/out.json`;
      const allArgs = [...runnerArgs, "--out", remoteOutWin];
      const psArgs = allArgs
        .map((a) => `'${String(a).replace(/'/g, "''")}'`)
        .join(", ");
      const isDryRun = runnerArgs.includes("--dry-run");
      winTaskName = `LingerEvalLeg_${runToken.replace(/[^A-Za-z0-9_]/g, "_")}`;
      const runPs = isDryRun
        ? [
            "$ErrorActionPreference = 'Stop'",
            `$dir = '${remoteDir.replace(/'/g, "''")}'`,
            "$env:LINGER_BENCH_BIN = Join-Path $dir 'bin\\localtools-bench.exe'",
            "$env:LINGER_STAGED_GUIDES_JSON = Join-Path $dir 'staged-guides.json'",
            "$env:LINGER_STAGED_PROMPT_BUNDLE_DIR = Join-Path $dir 'staged-prompt-bundle'",
            ...psEnvLines,
            `$script = Join-Path $dir '${runnerRelPath.replace(/\//g, "\\\\")}'`,
            `& node $script @(${psArgs})`,
            "exit $LASTEXITCODE",
          ].join("; ")
        : [
            "$ErrorActionPreference = 'Stop'",
            `$dir = '${remoteDir.replace(/'/g, "''")}'`,
            '$dirEsc = $dir.Replace("\'", "\'\'")',
            "$inner = Join-Path $dir 'run-interactive.ps1'",
            "$xmlFile = Join-Path $dir 'run-interactive.xml'",
            "$doneFile = Join-Path $dir 'exit.code'",
            '$doneEsc = $doneFile.Replace("\'", "\'\'")',
            "$logFile = Join-Path $dir 'runner.log'",
            '$logEsc = $logFile.Replace("\'", "\'\'")',
            `$taskName = '${winTaskName}'`,
            "$lines = @(",
            `  '$env:LINGER_BENCH_BIN = Join-Path ''' + $dirEsc + ''' ''bin\\localtools-bench.exe'''`,
            `  '$env:LINGER_STAGED_GUIDES_JSON = Join-Path ''' + $dirEsc + ''' ''staged-guides.json'''`,
            `  '$env:LINGER_STAGED_PROMPT_BUNDLE_DIR = Join-Path ''' + $dirEsc + ''' ''staged-prompt-bundle'''`,
            ...psEnvLines.map((l) => `  '${l.replace(/'/g, "''")}'`),
            `  '& node (Join-Path ''' + $dirEsc + ''' ''${runnerRelPath.replace(/\//g, "\\\\")}'') @(${psArgs.replace(/'/g, "''")}) *> ''' + $logEsc + ''''`,
            "  'Set-Content -Path ''' + $doneEsc + ''' -Value $LASTEXITCODE -Encoding UTF8'",
            ")",
            'Set-Content -Path $inner -Value ($lines -join "`r`n") -Encoding UTF8',
            "try {",
            ...buildWinTaskXmlPowerShellLines({
              scriptPathVar: "$inner",
              xmlPathVar: "$xmlFile",
              executionTimeLimit: "PT2H",
            }).map((l) => `  ${l}`),
            "  schtasks /Create /TN $taskName /F /XML $xmlFile | Out-Null",
            "  if ($LASTEXITCODE -ne 0) { throw ('schtasks /Create failed with exit code ' + $LASTEXITCODE) }",
            "  schtasks /Run /TN $taskName | Out-Null",
            "  if ($LASTEXITCODE -ne 0) { throw ('schtasks /Run failed with exit code ' + $LASTEXITCODE) }",
            `  $deadline = [DateTime]::UtcNow.AddMilliseconds(${Math.max(30_000, timeoutMs - 5_000)})`,
            "  while (-not (Test-Path $doneFile) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 1000 }",
            "  if (Test-Path $logFile) { Get-Content -Raw $logFile | Write-Host }",
            "  if (-not (Test-Path $doneFile)) { exit 124 }",
            "  $rc = [int]((Get-Content -Raw $doneFile).Trim())",
            "  exit $rc",
            "} finally {",
            "  $ErrorActionPreference = 'Continue'",
            "  schtasks /End /TN $taskName 2>$null | Out-Null",
            "  schtasks /Delete /TN $taskName /F 2>$null | Out-Null",
            "}",
          ].join("\n");
      let exitCode = 0;
      try {
        await sshExecAsync(safeHost, buildRemotePowerShellEncoded(runPs), {
          timeout: timeoutMs,
          inheritOutput: true,
        });
      } catch (err) {
        exitCode = err?.status ?? 1;
      }
      try {
        await scpDownloadAsync(safeHost, remoteOutWin, localOutJson);
      } catch (dlErr) {
        if (exitCode === 0) throw dlErr;
      }
      return { exitCode };
    }

    const posixBase = (
      await sshExecAsync(
        safeHost,
        'mkdir -p -m 700 "$HOME/.cache/linger-eval" && printf "%s\\n" "$HOME/.cache/linger-eval"',
      )
    ).trim();
    remoteDir = `${posixBase}/${runToken}`;
    await scpUploadAsync(stageRoot, safeHost, remoteDir, { recursive: true });
    await sshExecAsync(
      safeHost,
      `chmod 700 ${shQuote(remoteDir)} && chmod +x ${shQuote(`${remoteDir}/bin/${benchBinName}`)}`,
    );

    const remoteOutPosix = `${remoteDir}/out.json`;
    const envExports = [
      'if [ -x "$HOME/.local/node26/bin/node" ]; then export PATH="$HOME/.local/node26/bin:$PATH"; export LINGER_NODE="$HOME/.local/node26/bin/node"; fi',
      `export LINGER_BENCH_BIN=${shQuote(`${remoteDir}/bin/${benchBinName}`)}`,
      `export LINGER_STAGED_GUIDES_JSON=${shQuote(`${remoteDir}/staged-guides.json`)}`,
      `export LINGER_STAGED_PROMPT_BUNDLE_DIR=${shQuote(`${remoteDir}/staged-prompt-bundle`)}`,
      ...Object.entries(envOverrides)
        .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
        .map(([k, v]) => `export ${k}=${shQuote(String(v))}`),
    ].join("; ");
    const quotedArgs = [...runnerArgs, "--out", remoteOutPosix]
      .map(shQuote)
      .join(" ");
    const isDryRunPosix = runnerArgs.includes("--dry-run");
    const nodeInvoke = `node ${shQuote(`${remoteDir}/${runnerRelPath}`)} ${quotedArgs}`;
    const linuxWrappedInvoke =
      normalizedTargetOs === "linux" && !isDryRunPosix
        ? [
            'if [ -z "${DISPLAY:-}" ] && command -v xvfb-run >/dev/null 2>&1 && command -v dbus-run-session >/dev/null 2>&1 && command -v openbox >/dev/null 2>&1; then',
            `  DBUS_DIR=${shQuote(`${remoteDir}/dbus`)}`,
            '  mkdir -p "$DBUS_DIR/services"',
            '  [ -f /usr/share/dbus-1/services/org.a11y.Bus.service ] && ln -sf /usr/share/dbus-1/services/org.a11y.Bus.service "$DBUS_DIR/services/"',
            '  printf "%s\\n" \'<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd"><busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><servicedir>\'"$DBUS_DIR"\'/services</servicedir><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>\' > "$DBUS_DIR/session.conf"',
            "  export GTK_MODULES=gail:atk-bridge NO_AT_BRIDGE=0 QT_ACCESSIBILITY=1",
            `  xvfb-run -a -s "-screen 0 1440x900x24" -- dbus-run-session --config-file="$DBUS_DIR/session.conf" -- sh -c ${shQuote(`openbox >/dev/null 2>&1 & OB=$!; trap 'kill "$OB" 2>/dev/null || true' EXIT; sleep 0.6; ${nodeInvoke}`)}`,
            "else",
            `  ${nodeInvoke}`,
            "fi",
          ].join("\n")
        : nodeInvoke;
    const remoteCmd = `${envExports}\n${linuxWrappedInvoke}`;
    let exitCode = 0;
    try {
      await sshExecAsync(safeHost, `sh -lc ${shQuote(remoteCmd)}`, {
        timeout: timeoutMs,
        inheritOutput: true,
      });
    } catch (err) {
      exitCode = err?.status ?? 1;
    }
    try {
      await scpDownloadAsync(safeHost, remoteOutPosix, localOutJson);
    } catch (dlErr) {
      if (exitCode === 0) throw dlErr;
    }
    return { exitCode };
  } finally {
    await rm(stageRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    if (remoteDir) {
      try {
        if (isWin) {
          const cleanPs = [
            "$ErrorActionPreference = 'Continue'",
            winTaskName
              ? `schtasks /End /TN '${winTaskName}' 2>$null | Out-Null; schtasks /Delete /TN '${winTaskName}' /F 2>$null | Out-Null`
              : "",
            `$targetDir = [IO.Path]::GetFullPath('${remoteDir.replace(/\//g, "\\").replace(/'/g, "''")}')`,
            "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($targetDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
            `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '${remoteDir.replace(/'/g, "''")}'`,
          ]
            .filter(Boolean)
            .join("; ");
          await sshExecAsync(safeHost, buildRemotePowerShellEncoded(cleanPs), {
            timeout: 15_000,
          });
        } else {
          await sshExecAsync(safeHost, `rm -rf -- ${shQuote(remoteDir)}`, {
            timeout: 15_000,
          });
        }
      } catch (_err) {
        void _err;
      }
    }
  }
}
