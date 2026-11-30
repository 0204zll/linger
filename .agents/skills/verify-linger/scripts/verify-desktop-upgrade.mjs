#!/usr/bin/env node
// Automated Desktop release-to-release upgrade proof across baseline, upgrade,
// quit-reopen, and cold-restart phases. Verifies artifact SHA-256 checksums,
// version and source-folder transitions, zero old-path process leaks,
// Computer continuity, durable Room message and Document persistence, local
// model health (including Windows legacy Magpie guards), and fresh Agent Runs
// via scripts/acceptance/room-journey.mjs.
//
// Evidence goes to test-results/verify-linger/desktop-upgrade.<random>/.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../../..");
const DEFAULT_PHASES = ["baseline", "upgrade", "quit-reopen", "cold-restart"];
const COMPLETED_OUTCOMES = ["room_observed", "verified"];
const SECRET_KEY_RE =
  /(?:password|passwd|secret|token|cookie|api[_-]?key|credential|authorization)/i;

// --- Exported pure helpers ------------------------------------------------

export function parseSha256Sums(text) {
  const sums = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/.exec(trimmed);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS line: ${trimmed}`);
    }
    sums.set(match[2].trim(), match[1].toLowerCase());
  }
  return sums;
}

export async function verifyArtifactDigest(filePath, expectedSha256) {
  const expected = String(expectedSha256 ?? "")
    .trim()
    .toLowerCase();
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  const actual = hash.digest("hex");
  return {
    ok: /^[0-9a-f]{64}$/.test(expected) && actual === expected,
    actual,
    expected,
  };
}

function parseSemver(version) {
  const normalized = String(version ?? "")
    .trim()
    .replace(/^v/i, "")
    .split("+")[0];
  const dash = normalized.indexOf("-");
  const corePart = dash < 0 ? normalized : normalized.slice(0, dash);
  const prePart = dash < 0 ? undefined : normalized.slice(dash + 1);
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(corePart);
  if (!match) {
    throw new Error(`Invalid SemVer version: ${String(version)}`);
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: prePart === undefined ? undefined : prePart.split("."),
  };
}

export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) {
      return left.core[i] < right.core[i] ? -1 : 1;
    }
  }
  if (left.pre === undefined || right.pre === undefined) {
    if (left.pre === right.pre) return 0;
    return left.pre === undefined ? 1 : -1;
  }
  const len = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < len; i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function normalizePathToken(value, platform) {
  if (!value) return "";
  let text = String(value).trim();
  if (platform === "win32") {
    text = text.replaceAll("\\", "/").toLowerCase();
  }
  return text.replace(/\/+$/, "");
}

function cmdReferencesPath(cmd, targetPath, platform) {
  const normalizedTarget = normalizePathToken(targetPath, platform);
  if (!normalizedTarget) return false;
  const normalizedCmd =
    platform === "win32"
      ? String(cmd ?? "")
          .replaceAll("\\", "/")
          .toLowerCase()
      : String(cmd ?? "");
  let idx = normalizedCmd.indexOf(normalizedTarget);
  while (idx !== -1) {
    const nextChar = normalizedCmd[idx + normalizedTarget.length];
    if (
      nextChar === undefined ||
      nextChar === "/" ||
      /[\s"'=;,)]/.test(nextChar)
    ) {
      return true;
    }
    idx = normalizedCmd.indexOf(normalizedTarget, idx + 1);
  }
  return false;
}

export function detectOldPathProcesses(
  processes,
  { oldAppExe, oldSourceDir, newAppExe, platform = process.platform } = {},
) {
  if (!Array.isArray(processes) || processes.length === 0) return [];
  const normOldExe = normalizePathToken(oldAppExe, platform);
  const normNewExe = normalizePathToken(newAppExe, platform);
  const checkOldExe = Boolean(normOldExe) && normOldExe !== normNewExe;
  const checkOldSource = Boolean(normalizePathToken(oldSourceDir, platform));
  if (!checkOldExe && !checkOldSource) return [];
  return processes.filter((proc) => {
    const cmd = proc?.cmd ?? "";
    if (checkOldSource && cmdReferencesPath(cmd, oldSourceDir, platform)) {
      return true;
    }
    if (checkOldExe && cmdReferencesPath(cmd, oldAppExe, platform)) {
      return true;
    }
    return false;
  });
}

export function isDefaultUserHome(homePath, osHomeDir = homedir()) {
  if (!homePath || !osHomeDir) return false;
  const rawHome = String(homePath).trim();
  const rawOsHome = String(osHomeDir).trim();
  const looksWindows =
    /^[A-Za-z]:[\\/]/.test(rawHome) ||
    /^[A-Za-z]:[\\/]/.test(rawOsHome) ||
    process.platform === "win32";
  const pathApi = looksWindows ? path.win32 : path.posix;
  const expanded =
    rawHome === "~"
      ? rawOsHome
      : rawHome.startsWith("~/") || rawHome.startsWith("~\\")
        ? pathApi.join(rawOsHome, rawHome.slice(2))
        : rawHome;
  const resolved = pathApi.resolve(expanded);
  const simplexDefault = pathApi.resolve(rawOsHome, ".simplexai");
  const lingerDefault = pathApi.resolve(rawOsHome, ".linger");
  const norm = (value) => (looksWindows ? value.toLowerCase() : value);
  return (
    norm(resolved) === norm(simplexDefault) ||
    norm(resolved) === norm(lingerDefault)
  );
}

export function evaluateUpgradeCheckpoint({
  phase,
  baseline,
  current,
  toVersion,
  platform = process.platform,
  allowLegacyMagpie = false,
}) {
  const checks = [];

  // 1. Version advanced to target release.
  let versionAdvanced = false;
  let versionError = null;
  try {
    versionAdvanced =
      Boolean(current?.version) &&
      Boolean(baseline?.version) &&
      compareSemver(current.version, baseline.version) > 0 &&
      current.version === toVersion;
  } catch (error) {
    versionError = error instanceof Error ? error.message : String(error);
  }
  checks.push({
    what: "version advanced to target release",
    ok: versionAdvanced,
    details: {
      phase,
      baselineVersion: baseline?.version ?? null,
      currentVersion: current?.version ?? null,
      toVersion: toVersion ?? null,
      ...(versionError ? { error: versionError } : {}),
    },
  });

  // 2. local-server.json source folder changed.
  const normBaseSource = normalizePathToken(baseline?.sourceDir, platform);
  const normCurrentSource = normalizePathToken(current?.sourceDir, platform);
  checks.push({
    what: "local-server.json source folder changed",
    ok: Boolean(normCurrentSource) && normCurrentSource !== normBaseSource,
    details: {
      baselineSourceDir: baseline?.sourceDir ?? null,
      currentSourceDir: current?.sourceDir ?? null,
    },
  });

  // 3. Zero processes running from old source folder (or old app exe when changed).
  const oldPathProcesses = Array.isArray(current?.oldPathProcesses)
    ? current.oldPathProcesses
    : detectOldPathProcesses(current?.processes ?? [], {
        oldAppExe: baseline?.appExe,
        oldSourceDir: baseline?.sourceDir,
        newAppExe: current?.appExe,
        platform,
      });
  checks.push({
    what: "zero processes running from old source or app path",
    ok: oldPathProcesses.length === 0,
    details: {
      count: oldPathProcesses.length,
      pids: oldPathProcesses.map((p) => p.pid),
    },
  });

  // 4. Single main app process and single daemon process.
  checks.push({
    what: "single main app process and single daemon process",
    ok: current?.mainCount === 1 && current?.daemonCount === 1,
    details: {
      mainCount: current?.mainCount ?? 0,
      daemonCount: current?.daemonCount ?? 0,
    },
  });

  // 5. Computer online with unchanged computer_id.
  const baselineComputerId = baseline?.computer?.computer_id ?? null;
  const currentComputerId = current?.computer?.computer_id ?? null;
  checks.push({
    what: "Computer online with unchanged computer_id",
    ok:
      current?.computer?.status === "online" &&
      Boolean(baselineComputerId) &&
      currentComputerId === baselineComputerId,
    details: {
      status: current?.computer?.status ?? null,
      baselineComputerId,
      currentComputerId,
    },
  });

  // 6. Baseline Room message and baseline Document still readable on a fresh read.
  checks.push({
    what: "baseline Room message and Document remain readable",
    ok:
      current?.baselineMessageReadable === true &&
      current?.baselineDocumentReadable === true,
    details: {
      baselineMessageReadable: Boolean(current?.baselineMessageReadable),
      baselineDocumentReadable: Boolean(current?.baselineDocumentReadable),
    },
  });

  // 7. Model serving healthy when baseline used local models, plus Windows Magpie guard.
  const baselineUsedLocalModels =
    (baseline?.localModelPortsCount ?? 0) > 0 ||
    baseline?.usesLocalModels === true ||
    baseline?.modelSourceKind === "local";
  const currentLocalModelPorts = current?.localModelPortsCount ?? 0;
  const localModelsOk = !baselineUsedLocalModels || currentLocalModelPorts > 0;
  const magpieProcessCount =
    typeof current?.magpieProcessCount === "number"
      ? current.magpieProcessCount
      : (current?.processes ?? []).filter((p) =>
          /(?:^|[/\\\s"])magpie\.exe(?=$|[\s"])/i.test(String(p?.cmd ?? "")),
        ).length;
  const piDefaultModel = String(current?.piDefaultModel ?? "");
  const piUsesMagpie = piDefaultModel.toLowerCase().startsWith("magpie/");
  const magpieGuardOk =
    platform !== "win32" ||
    allowLegacyMagpie ||
    (magpieProcessCount === 0 && !piUsesMagpie);
  checks.push({
    what: "model serving healthy and free of legacy Magpie regressions",
    ok: localModelsOk && magpieGuardOk,
    details: {
      baselineUsedLocalModels,
      localModelPortsCount: currentLocalModelPorts,
      platform,
      allowLegacyMagpie,
      magpieProcessCount,
      piDefaultModel: piDefaultModel || null,
    },
  });

  // 8. Fresh scripts/acceptance/room-journey.mjs run passed.
  checks.push({
    what: "fresh room-journey run passed",
    ok: COMPLETED_OUTCOMES.includes(current?.journeyOutcome),
    details: {
      journeyOutcome: current?.journeyOutcome ?? null,
    },
  });

  return {
    passed: checks.every((item) => item.ok),
    checks,
  };
}

// --- Runtime helpers (used only in CLI execution) -------------------------

function redactForEvidence(value) {
  if (Array.isArray(value)) return value.map(redactForEvidence);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactForEvidence(item);
      }
    }
    return out;
  }
  return value;
}

function listProcesses() {
  if (process.platform === "win32") {
    const script =
      "Get-CimInstance Win32_Process | ForEach-Object { '{0}`t{1}`t{2}' -f $_.ProcessId,$_.ParentProcessId,$_.CommandLine }";
    const out =
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20 },
      ).stdout ?? "";
    return out
      .split(/\r?\n/)
      .map((line) => line.split("\t"))
      .filter((parts) => parts.length >= 3 && parts[2])
      .map(([pid, ppid, ...cmd]) => ({
        pid: Number(pid),
        ppid: Number(ppid),
        cmd: cmd.join("\t"),
      }));
  }
  const out =
    spawnSync("ps", ["-axo", "pid=,ppid=,stat=,args="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      maxBuffer: 64 << 20,
    }).stdout ?? "";
  return out
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/))
    .filter(Boolean)
    .filter((m) => !m[3].startsWith("Z"))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[4] }));
}

function listeningPorts() {
  const ports = new Map();
  const add = (pid, port) => {
    if (!pid || !port) return;
    if (!ports.has(pid)) ports.set(pid, new Set());
    ports.get(pid).add(port);
  };
  if (process.platform === "win32") {
    const out =
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-NetTCPConnection -State Listen | ForEach-Object { '{0} {1}' -f $_.OwningProcess,$_.LocalPort }",
        ],
        { encoding: "utf8", windowsHide: true },
      ).stdout ?? "";
    for (const line of out.split(/\r?\n/)) {
      const [pid, port] = line.trim().split(" ").map(Number);
      add(pid, port);
    }
  } else if (process.platform === "linux") {
    const out = spawnSync("ss", ["-ltnpH"], { encoding: "utf8" }).stdout ?? "";
    for (const line of out.split("\n")) {
      const port = Number(line.match(/:(\d+)\s+\S+:\*?\S*\s/)?.[1]);
      for (const m of line.matchAll(/pid=(\d+)/g)) add(Number(m[1]), port);
    }
  } else {
    const out =
      spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], {
        encoding: "utf8",
      }).stdout ?? "";
    let pid = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n"))
        add(pid, Number(line.slice(line.lastIndexOf(":") + 1)));
    }
  }
  return ports;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitFor(check, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return undefined;
    await delay(intervalMs);
  }
}

function readLocalServerRecord(home) {
  const file = path.join(home, "desktop", "local-server.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function readPiSettingsDefaultModel() {
  const settingsFile = path.join(homedir(), ".pi", "agent", "settings.json");
  if (!existsSync(settingsFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8"));
    const provider =
      typeof parsed?.defaultProvider === "string"
        ? parsed.defaultProvider.trim()
        : "";
    const model =
      typeof parsed?.defaultModel === "string"
        ? parsed.defaultModel.trim()
        : "";
    if (provider && model) return `${provider}/${model}`;
    if (model) return model;
    return null;
  } catch {
    return null;
  }
}

function processSnapshot(appExe, home) {
  const isWindows = process.platform === "win32";
  const lower = (text) => (isWindows ? text.toLowerCase() : text);
  const all = listProcesses();
  const byParent = new Map();
  for (const p of all) {
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid).push(p);
  }
  const descendants = (roots) => {
    const seen = new Set();
    const queue = [...roots];
    while (queue.length > 0) {
      const p = queue.pop();
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      queue.push(...(byParent.get(p.pid) ?? []));
    }
    return all.filter((p) => seen.has(p.pid));
  };
  const homeText = lower(home);
  const appText = lower(appExe);
  const exeOf = (cmd) => lower(cmd.replace(/^"([^"]+)".*$/, "$1"));
  const isApp = (p) =>
    exeOf(p.cmd).startsWith(appText) || lower(p.cmd).startsWith(appText);
  const main = all.filter((p) => isApp(p) && !p.cmd.includes("--type="));
  const mainPids = new Set(main.map((p) => p.pid));
  const daemon = all.filter(
    (p) =>
      mainPids.has(p.ppid) &&
      /linger-computer-daemon(\.exe)?"?\s+--config/.test(p.cmd),
  );
  const mine = (p) => lower(p.cmd).includes(homeText);
  const userText = lower(path.dirname(home));
  const services = descendants(
    all.filter((p) => mine(p) && p.cmd.includes("native-process-worker")),
  );
  const servicePids = new Set(services.map((p) => p.pid));
  const controller = all.filter(
    (p) => mine(p) && /localmodels\s+foundations\b/.test(p.cmd),
  );
  const isGateway = (p) =>
    /^bifrost-http/i.test(path.basename(exeOf(p.cmd).split(" ")[0])) &&
    lower(p.cmd).includes(userText);
  const isModelTool = (p) =>
    mine(p) &&
    /[/\\](tools|runtime)[/\\](localmodels|model-services)[/\\]/i.test(p.cmd);
  const localModelRoots = all.filter(
    (p) =>
      !servicePids.has(p.pid) &&
      !controller.includes(p) &&
      (isGateway(p) || isModelTool(p)),
  );
  const localModels = descendants(localModelRoots).filter(
    (p) => !controller.includes(p),
  );
  const ports = listeningPorts();
  const portsOf = (group) => [
    ...new Set(group.flatMap((p) => [...(ports.get(p.pid) ?? [])])),
  ];
  const appTree = descendants(main);
  return {
    at: new Date().toISOString(),
    all,
    main,
    app: appTree.filter(isApp),
    daemon,
    services,
    controller,
    localModels,
    ports: {
      app: portsOf(appTree.filter(isApp)),
      services: portsOf(services),
      localModels: portsOf(localModels),
    },
  };
}

function resolveDefaultInstallerEntry(appExe) {
  const appDir = path.dirname(appExe);
  const candidates = [
    path.resolve(appDir, "../Resources/installer/installer.js"),
    path.resolve(appDir, "resources/installer/installer.js"),
    path.join(repoRoot, "apps", "linger-installer", "dist", "installer.js"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[2];
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node .agents/skills/verify-linger/scripts/verify-desktop-upgrade.mjs \\",
      "  --app-exe <Linger executable> --launch '<command that starts Linger>' \\",
      "  --upgrade-command '<command that performs upgrade>' \\",
      "  --from-version <semver> --to-version <semver> \\",
      "  [--home <Linger home, default ~/.simplexai>] [--base-url <local origin>] \\",
      "  [--computer-id <id>] [--from-artifact <file>] [--to-artifact <file>] \\",
      "  [--checksums <SHA256SUMS.txt>] [--quit-command '<graceful quit>'] \\",
      "  [--stop-command '<cold stop command>'] \\",
      `  [--phases ${DEFAULT_PHASES.join(",")}] [--run-timeout-seconds 420] \\`,
      "  [--allow-legacy-magpie] [--confirm-disposable-host]",
      "",
      "Safety guard: refuses to touch ~/.simplexai or ~/.linger unless",
      "--confirm-disposable-host is passed.",
      "",
    ].join("\n"),
  );
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      "app-exe": { type: "string" },
      launch: { type: "string" },
      "upgrade-command": { type: "string" },
      "from-version": { type: "string" },
      "to-version": { type: "string" },
      home: { type: "string", default: path.join(homedir(), ".simplexai") },
      "base-url": { type: "string" },
      "computer-id": { type: "string" },
      "from-artifact": { type: "string" },
      "to-artifact": { type: "string" },
      checksums: { type: "string" },
      "quit-command": { type: "string" },
      "stop-command": { type: "string" },
      phases: { type: "string", default: DEFAULT_PHASES.join(",") },
      "run-timeout-seconds": { type: "string", default: "420" },
      "allow-legacy-magpie": { type: "boolean", default: false },
      "confirm-disposable-host": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });

  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const selectedPhases = options.phases
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  if (
    !options["app-exe"] ||
    !options.launch ||
    !options["from-version"] ||
    !options["to-version"] ||
    (selectedPhases.includes("upgrade") && !options["upgrade-command"])
  ) {
    printUsage();
    process.exit(2);
  }

  const appExe = path.resolve(options["app-exe"]);
  const home = path.resolve(options.home);
  const fromVersion = options["from-version"];
  const toVersion = options["to-version"];
  const runTimeoutSeconds = Number(options["run-timeout-seconds"]);
  const allowLegacyMagpie = Boolean(options["allow-legacy-magpie"]);
  const isWindows = process.platform === "win32";

  if (isDefaultUserHome(home) && !options["confirm-disposable-host"]) {
    process.stderr.write(
      `Refusing to run upgrade proof against default user home (${home}) without --confirm-disposable-host.\n`,
    );
    process.exit(2);
  }

  const evidenceBase = path.join(repoRoot, "test-results", "verify-linger");
  mkdirSync(evidenceBase, { recursive: true, mode: 0o700 });
  const evidenceDir = mkdtempSync(path.join(evidenceBase, "desktop-upgrade."));
  if (!isWindows) chmodSync(evidenceDir, 0o700);

  const log = (event, fields = {}) =>
    process.stdout.write(
      `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`,
    );
  log("evidence", { dir: evidenceDir });

  // Verify artifact SHA-256 checksums when supplied.
  const artifactDigests = [];
  if (
    options.checksums &&
    (options["from-artifact"] || options["to-artifact"])
  ) {
    const sums = parseSha256Sums(readFileSync(options.checksums, "utf8"));
    for (const [label, artifactPath] of [
      ["from", options["from-artifact"]],
      ["to", options["to-artifact"]],
    ]) {
      if (!artifactPath) continue;
      const resolved = path.resolve(artifactPath);
      const base = path.basename(resolved);
      const expected = sums.get(base) ?? sums.get(artifactPath) ?? "";
      const digest = await verifyArtifactDigest(resolved, expected);
      artifactDigests.push({ label, file: base, ...digest });
      log(digest.ok ? "artifact.verified" : "artifact.failed", {
        label,
        file: base,
        ok: digest.ok,
      });
      if (!digest.ok) {
        await writeFile(
          path.join(evidenceDir, "summary.json"),
          `${JSON.stringify({ status: "failed", reason: "artifact_digest_mismatch", artifactDigests }, null, 2)}\n`,
          { mode: 0o600 },
        );
        process.exit(1);
      }
    }
  }

  // Prepare private temporary owner credentials file outside evidenceDir.
  const account = JSON.parse(
    readFileSync(
      path.join(home, "instances", "desktop", "local-account.json"),
      "utf8",
    ),
  );
  const owner = {
    owner_email: account.owner_email ?? account.email,
    owner_password: account.owner_password ?? account.password,
  };
  const ownerDir = mkdtempSync(path.join(tmpdir(), "linger-desktop-upgrade-"));
  if (!isWindows) chmodSync(ownerDir, 0o700);
  const ownerFile = path.join(ownerDir, "owner.json");
  writeFileSync(ownerFile, JSON.stringify(owner), { mode: 0o600 });
  const cleanupOwner = () => rmSync(ownerDir, { recursive: true, force: true });
  process.on("exit", cleanupOwner);

  const resolveOrigin = () => {
    if (options["base-url"]) return new URL(options["base-url"]).origin;
    const record = readLocalServerRecord(home);
    return new URL(record.origin ?? record.serverUrl).origin;
  };

  async function freshSession() {
    const origin = resolveOrigin();
    const response = await fetch(`${origin}/v0/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        identifier: owner.owner_email,
        password: owner.owner_password,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`login: HTTP ${response.status}`);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const { identity } = await response.json();
    const tenant = identity.actors.find((actor) => actor.tenant_id)?.tenant_id;
    if (!cookie || !tenant)
      throw new Error("login returned incomplete session");
    return {
      origin,
      tenant,
      async request(route, { method, body } = {}) {
        const resolvedMethod = method ?? (body === undefined ? "GET" : "POST");
        const url = `${origin}${route.replace("{tenant}", encodeURIComponent(tenant))}`;
        const res = await fetch(url, {
          method: resolvedMethod,
          headers: {
            cookie,
            origin,
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "Idempotency-Key": randomUUID(),
                }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          throw new Error(`${resolvedMethod} ${route}: HTTP ${res.status}`);
        }
        return res.json();
      },
    };
  }

  async function selectComputer(client) {
    const inventory = await client.request(
      "/v0/tenants/{tenant}/local-computers",
    );
    const items = inventory.items ?? [];
    const id =
      options["computer-id"] ??
      (items.length === 1 ? items[0].computer_id : undefined);
    return items.find((item) => item.computer_id === id) ?? null;
  }

  async function waitComputerOnline(timeoutMs) {
    return waitFor(
      async () => {
        try {
          const client = await freshSession();
          const c = await selectComputer(client);
          return c?.status === "online" ? c : undefined;
        } catch {
          return undefined;
        }
      },
      timeoutMs,
      2_000,
    );
  }

  async function runRoomJourney(computerId) {
    const lines = [];
    const child = spawn(
      process.execPath,
      [path.join(repoRoot, "scripts", "acceptance", "room-journey.mjs")],
      {
        env: {
          ...process.env,
          LINGER_ACCEPTANCE_BASE_URL: `${resolveOrigin()}/`,
          LINGER_ACCEPTANCE_COMPUTER_ID: computerId ?? "missing",
          LINGER_ACCEPTANCE_OWNER_FILE: ownerFile,
          LINGER_ACCEPTANCE_TIMEOUT_SECONDS: String(runTimeoutSeconds),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (const line of chunk.split("\n").filter(Boolean)) lines.push(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => lines.push(chunk.trim()));
    const code = await new Promise((resolve) => child.on("close", resolve));
    const last = lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return undefined;
        }
      })
      .filter(Boolean)
      .at(-1);
    return {
      code,
      outcome: last?.phase ?? "error",
      runId: last?.run_id ?? null,
      replyId: last?.reply_id ?? null,
      tail: lines.slice(-3),
    };
  }

  async function captureState({
    expectedDefaultVersion,
    durableData,
    runJourney = true,
  }) {
    const procSnap = processSnapshot(appExe, home);
    const localServer = readLocalServerRecord(home);
    const client = await freshSession();
    const computer = await selectComputer(client);
    const computerId = computer?.computer_id ?? null;

    let localModelsView = null;
    let modelSourceView = null;
    if (computerId) {
      localModelsView = await client
        .request(
          `/v0/tenants/{tenant}/local-computers/${encodeURIComponent(computerId)}/local-models`,
        )
        .catch((error) => ({ error: String(error) }));
      modelSourceView = await client
        .request(
          `/v0/tenants/{tenant}/local-computers/${encodeURIComponent(computerId)}/model-source`,
        )
        .catch((error) => ({ error: String(error) }));
    }

    const piRuntime = computer?.runtimes?.find((r) => r.type === "pi");
    const piInventoryDefault =
      piRuntime?.models?.find((m) => m.is_default)?.id ?? null;
    const piSettingsDefault = readPiSettingsDefaultModel();
    const piDefaultModel = piSettingsDefault
      ?.toLowerCase()
      .startsWith("magpie/")
      ? piSettingsDefault
      : (piInventoryDefault ?? piSettingsDefault ?? null);

    let baselineMessageReadable = false;
    let baselineDocumentReadable = false;
    if (durableData) {
      try {
        const page = await client.request(
          `/v0/rooms/${encodeURIComponent(durableData.roomId)}/messages`,
        );
        baselineMessageReadable = Boolean(
          page?.items?.some(
            (item) =>
              item.id === durableData.messageId &&
              typeof item.raw_message === "string" &&
              item.raw_message.includes(durableData.marker),
          ),
        );
      } catch {
        baselineMessageReadable = false;
      }
      try {
        const doc = await client.request(
          `/v0/documents/${encodeURIComponent(durableData.documentId)}`,
        );
        baselineDocumentReadable =
          doc?.id === durableData.documentId && doc?.status === "active";
      } catch {
        baselineDocumentReadable = false;
      }
    }

    const modelSourceKind = modelSourceView?.status?.mode ?? null;
    const journey = runJourney ? await runRoomJourney(computerId) : null;
    return {
      at: procSnap.at,
      version: localServer.version ?? expectedDefaultVersion ?? null,
      sourceDir: localServer.repo ?? localServer.sourceDir ?? null,
      appExe,
      mainCount: procSnap.main.length,
      daemonCount: procSnap.daemon.length,
      localModelPortsCount: procSnap.ports.localModels.length,
      usesLocalModels:
        procSnap.ports.localModels.length > 0 || modelSourceKind === "local",
      modelSourceKind,
      ports: procSnap.ports,
      processes: procSnap.all,
      computer,
      localModelsView,
      modelSourceView,
      piDefaultModel,
      baselineMessageReadable,
      baselineDocumentReadable,
      journeyOutcome: journey?.outcome ?? null,
      journey,
    };
  }

  async function gracefulQuit(beforeSnap) {
    const quitAt = Date.now();
    if (options["quit-command"]) {
      const quitRes = spawnSync(options["quit-command"], {
        shell: true,
        stdio: "inherit",
      });
      if ((quitRes.status ?? 1) !== 0) {
        throw new Error(`--quit-command exited with code ${quitRes.status}`);
      }
    } else if (isWindows) {
      throw new Error("pass --quit-command on Windows");
    } else {
      for (const p of beforeSnap.main) {
        try {
          process.kill(p.pid, "SIGTERM");
        } catch {
          // Process already exited.
        }
      }
    }
    const appExited = await waitFor(
      () => !beforeSnap.main.some((p) => alive(p.pid)),
      60_000,
    );
    if (!appExited) throw new Error("Timed out waiting for app to exit");
    const daemonExited = await waitFor(
      () => !beforeSnap.daemon.some((p) => alive(p.pid)),
      15_000,
    );
    if (!daemonExited) throw new Error("Timed out waiting for daemon to exit");
    return quitAt;
  }

  function launchApp() {
    spawn(options.launch, {
      shell: true,
      detached: !isWindows,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
  }

  async function waitAfterLaunch(expectLocalModels) {
    const started = await waitFor(
      () => processSnapshot(appExe, home).main.length === 1,
      60_000,
    );
    if (!started) throw new Error("Timed out waiting for app main process");
    const onlineComputer = await waitComputerOnline(300_000);
    if (!onlineComputer)
      throw new Error("Timed out waiting for Computer online");
    if (expectLocalModels) {
      await waitFor(
        () => {
          const ports = processSnapshot(appExe, home).ports.localModels;
          return ports.length > 0 ? ports : undefined;
        },
        300_000,
        5_000,
      );
    }
  }

  const stopLog = path.join(home, "installer", "local-models-stop.log");
  let baseline = null;
  let durableData = null;
  const phaseSummaries = [];

  try {
    for (const phase of selectedPhases) {
      log("phase.started", { phase });
      if (phase === "baseline") {
        const client = await freshSession();
        const suffix = randomBytes(6).toString("hex");
        const room = await client.request("/v0/tenants/{tenant}/rooms", {
          body: { name: `Upgrade Proof ${suffix}` },
        });
        const marker = `LINGER_UPGRADE_MARKER_${suffix.toUpperCase()}`;
        const message = await client.request(
          `/v0/rooms/${encodeURIComponent(room.id)}/messages`,
          {
            body: {
              raw_message: marker,
              segments: [{ type: "text", content: marker }],
            },
          },
        );
        const doc = await client.request(
          `/v0/rooms/${encodeURIComponent(room.id)}/documents`,
          { body: {} },
        );
        const documentTitle = `Upgrade Proof Doc ${suffix}`;
        await client
          .request(`/v0/documents/${encodeURIComponent(doc.id)}/draft-title`, {
            method: "PATCH",
            body: { title: documentTitle },
          })
          .catch(() => undefined);
        durableData = {
          roomId: room.id,
          messageId: message.id,
          marker,
          documentId: doc.id,
          documentTitle,
        };
        baseline = await captureState({
          expectedDefaultVersion: fromVersion,
          durableData,
          runJourney: true,
        });
        const ok =
          baseline.mainCount === 1 &&
          baseline.daemonCount === 1 &&
          baseline.computer?.status === "online" &&
          baseline.baselineMessageReadable &&
          baseline.baselineDocumentReadable &&
          COMPLETED_OUTCOMES.includes(baseline.journeyOutcome);
        await writeFile(
          path.join(evidenceDir, "baseline.json"),
          `${JSON.stringify(redactForEvidence({ phase, durableData, state: baseline, passed: ok }), null, 2)}\n`,
          { mode: 0o600 },
        );
        phaseSummaries.push({ phase, passed: ok });
        log("phase.finished", { phase, passed: ok });
      } else if (phase === "upgrade") {
        const res = spawnSync(options["upgrade-command"], {
          shell: true,
          stdio: "inherit",
        });
        if ((res.status ?? 1) !== 0) {
          throw new Error(
            `--upgrade-command exited with code ${res.status ?? 1}`,
          );
        }
        await waitFor(
          () => {
            const record = readLocalServerRecord(home);
            const dir = record.repo ?? record.sourceDir;
            return Boolean(dir) && dir !== baseline?.sourceDir
              ? dir
              : undefined;
          },
          180_000,
          2_000,
        );
        await waitAfterLaunch(Boolean(baseline?.usesLocalModels));
        const current = await captureState({
          durableData,
          runJourney: true,
        });
        const checkpoint = evaluateUpgradeCheckpoint({
          phase,
          baseline,
          current,
          toVersion,
          platform: process.platform,
          allowLegacyMagpie,
        });
        await writeFile(
          path.join(evidenceDir, "post-upgrade.json"),
          `${JSON.stringify(redactForEvidence({ phase, checkpoint, state: current }), null, 2)}\n`,
          { mode: 0o600 },
        );
        phaseSummaries.push({ phase, passed: checkpoint.passed });
        log("phase.finished", { phase, passed: checkpoint.passed });
      } else if (phase === "quit-reopen") {
        const beforeSnap = processSnapshot(appExe, home);
        const quitAt = await gracefulQuit(beforeSnap);
        if (baseline?.usesLocalModels) {
          await waitFor(() => {
            if (
              !existsSync(stopLog) ||
              statSync(stopLog).mtimeMs < quitAt - 1000
            )
              return undefined;
            const line = readFileSync(stopLog, "utf8")
              .trim()
              .split("\n")
              .at(-1);
            try {
              return JSON.parse(line ?? "");
            } catch {
              return undefined;
            }
          }, 150_000);
        }
        launchApp();
        await waitAfterLaunch(Boolean(baseline?.usesLocalModels));
        const current = await captureState({
          durableData,
          runJourney: true,
        });
        const checkpoint = evaluateUpgradeCheckpoint({
          phase,
          baseline,
          current,
          toVersion,
          platform: process.platform,
          allowLegacyMagpie,
        });
        await writeFile(
          path.join(evidenceDir, "post-quit-reopen.json"),
          `${JSON.stringify(redactForEvidence({ phase, checkpoint, state: current }), null, 2)}\n`,
          { mode: 0o600 },
        );
        phaseSummaries.push({ phase, passed: checkpoint.passed });
        log("phase.finished", { phase, passed: checkpoint.passed });
      } else if (phase === "cold-restart") {
        const beforeSnap = processSnapshot(appExe, home);
        if (options["stop-command"]) {
          const stopRes = spawnSync(options["stop-command"], {
            shell: true,
            stdio: "inherit",
          });
          if ((stopRes.status ?? 1) !== 0) {
            throw new Error(
              `--stop-command exited with code ${stopRes.status ?? 1}`,
            );
          }
        } else {
          if (beforeSnap.main.length > 0) {
            await gracefulQuit(beforeSnap);
          }
          const installerEntry = resolveDefaultInstallerEntry(appExe);
          const stopRes = spawnSync(
            process.execPath,
            [installerEntry, "--home", home, "--instance", "desktop", "--stop"],
            { stdio: "inherit", windowsHide: true },
          );
          if ((stopRes.status ?? 1) !== 0) {
            throw new Error(
              `installer --stop exited with code ${stopRes.status ?? 1}`,
            );
          }
        }
        await waitFor(() => {
          const s = processSnapshot(appExe, home);
          return (
            s.main.length === 0 &&
            s.daemon.length === 0 &&
            s.services.length === 0 &&
            s.localModels.length === 0
          );
        }, 90_000);
        launchApp();
        await waitAfterLaunch(Boolean(baseline?.usesLocalModels));
        const current = await captureState({
          durableData,
          runJourney: true,
        });
        const checkpoint = evaluateUpgradeCheckpoint({
          phase,
          baseline,
          current,
          toVersion,
          platform: process.platform,
          allowLegacyMagpie,
        });
        await writeFile(
          path.join(evidenceDir, "post-cold-restart.json"),
          `${JSON.stringify(redactForEvidence({ phase, checkpoint, state: current }), null, 2)}\n`,
          { mode: 0o600 },
        );
        phaseSummaries.push({ phase, passed: checkpoint.passed });
        log("phase.finished", { phase, passed: checkpoint.passed });
      } else {
        log("phase.unknown", { phase });
        process.exitCode = 2;
      }
    }
  } finally {
    cleanupOwner();
  }

  const allPassed =
    phaseSummaries.length > 0 && phaseSummaries.every((item) => item.passed);
  const summary = {
    platform: process.platform,
    fromVersion,
    toVersion,
    artifactDigests,
    phases: phaseSummaries,
    status: allPassed && !process.exitCode ? "passed" : "failed",
  };
  await writeFile(
    path.join(evidenceDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    { mode: 0o600 },
  );
  log("summary", summary);
  if (!allPassed && !process.exitCode) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
