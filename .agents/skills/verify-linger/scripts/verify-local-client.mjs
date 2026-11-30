#!/usr/bin/env node
// Cross-platform (Linux, macOS, Windows) verification helper for Linger Desktop,
// Local Installer, Local Installation engine, Local Models, and BYOK surfaces.
// Runs host-applicable deterministic checks and an isolated live Local Installer
// loopback proof, or an optional host listener/privacy/diagnostics audit,
// retaining structured evidence under test-results/verify-linger/.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { inflateRawSync } from "node:zlib";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../../..");
const isWindows = process.platform === "win32";
const target = `${process.platform}-${process.arch}`;

const DEFAULT_MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CANARY_FILE_BYTES = 32 * 1024 * 1024;

// Mirrors apps/desktop/src/main/diagnostics.ts excludedFromDiagnostics.
const FORBIDDEN_DIAGNOSTIC_NAMES = new Set([
  "api-key",
  "byok.json",
  "gateway.json",
  "caller.key",
  "control.key",
  "credential.json",
  "launch.html",
  "local-account.json",
  "postgres-password",
  "auth.json",
  ".credentials.json",
  "cookies",
  "cookies-journal",
]);

// --- Exported security & privacy audit helpers ----------------------------

export function isLoopbackAddress(addr) {
  if (typeof addr !== "string") return false;
  const trimmed = addr.trim().toLowerCase();
  if (!trimmed) return false;
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  if (
    unwrapped === "localhost" ||
    unwrapped === "::1" ||
    unwrapped === "::ffff:127.0.0.1"
  ) {
    return true;
  }
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    unwrapped,
  );
}

export function classifyListenerExposure(listeners) {
  const loopbackTcp = [];
  const exposedTcp = [];
  const udp = [];
  const windowsLivekitUdp = [];

  for (const listener of listeners ?? []) {
    const protocol = String(listener?.protocol ?? "tcp").toLowerCase();
    if (protocol === "udp" || protocol === "udp4" || protocol === "udp6") {
      const isLivekit = /livekit/i.test(String(listener?.cmd ?? ""));
      const entry = isLivekit
        ? { ...listener, note: "windows-livekit-udp" }
        : { ...listener };
      udp.push(entry);
      if (isLivekit) {
        windowsLivekitUdp.push(entry);
      }
      continue;
    }
    if (isLoopbackAddress(listener?.address)) {
      loopbackTcp.push({ ...listener });
    } else {
      exposedTcp.push({ ...listener });
    }
  }

  return { loopbackTcp, exposedTcp, udp, windowsLivekitUdp };
}

export function isForbiddenDiagnosticEntry(entryName) {
  if (typeof entryName !== "string") return false;
  const trimmed = entryName.trim();
  if (!trimmed) return false;
  // path.win32.basename splits on both `/` and `\` across platforms.
  const name = path.win32.basename(trimmed).toLowerCase();
  return (
    FORBIDDEN_DIAGNOSTIC_NAMES.has(name) ||
    name.startsWith(".env") ||
    name.endsWith(".env") ||
    name.endsWith(".input.json") ||
    /\.(key|pem|p12|sqlite|sqlite-wal|sqlite-shm|db)$/.test(name) ||
    name.includes("credential") ||
    name.includes("secret")
  );
}

export function readZipEntries(
  zipBuffer,
  { maxEntryBytes = DEFAULT_MAX_ZIP_ENTRY_BYTES } = {},
) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error(
      "Invalid ZIP archive: too small for End of Central Directory",
    );
  }

  // Locate End of Central Directory (signature 0x06054b50) from the tail.
  const minOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End of Central Directory not found");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error("Invalid ZIP archive: Central Directory out of bounds");
  }

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupt Central Directory entry");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > buf.length) {
      throw new Error("Invalid ZIP archive: entry name out of bounds");
    }
    const name = buf.subarray(cursor + 46, nameEnd).toString("utf8");
    cursor = nameEnd + extraLen + commentLen;

    if (name.endsWith("/") && uncompressedSize === 0) {
      continue;
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(
        `ZIP entry ${name} exceeds max allowed size (${uncompressedSize} > ${maxEntryBytes})`,
      );
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP archive: corrupt local header for ${name}`);
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(
        `Invalid ZIP archive: entry data out of bounds for ${name}`,
      );
    }
    const compressedData = buf.subarray(dataStart, dataEnd);

    let data;
    if (method === 0) {
      if (compressedData.length > maxEntryBytes) {
        throw new Error(`ZIP entry ${name} exceeds max allowed size`);
      }
      data = Buffer.from(compressedData);
    } else if (method === 8) {
      data = inflateRawSync(compressedData, { maxOutputLength: maxEntryBytes });
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${method} for ${name}`,
      );
    }

    entries.push({ name, data });
  }

  return entries;
}

function countCanaryMatchesInBuffer(haystack, needles) {
  let matches = 0;
  for (const needle of needles) {
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, pos);
      if (idx === -1) break;
      matches += 1;
      pos = idx + needle.length;
    }
  }
  return matches;
}

const EXCLUDED_HOME_DIR_PATTERNS = [
  /^instances\/[^/]+\/native\/postgres-data(?:\/|$)/,
  /^instances\/[^/]+\/data(?:\/|$)/,
  /^desktop\/source(?:\/|$)/,
  /^desktop\/node(?:\/|$)/,
  /^sources(?:\/|$)/,
  /^cache(?:\/|$)/,
  /^tools(?:\/|$)/,
  /^runtime\/harness(?:\/|$)/,
  /^runtime\/localmodels\/models(?:\/|$)/,
  /(?:^|\/)node_modules(?:\/|$)/,
];

function isExcludedHomeDirPath(relativePath) {
  const normalized = String(relativePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .toLowerCase();
  if (!normalized) return false;
  return EXCLUDED_HOME_DIR_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function shouldScanHomeFileForCanaries(relativePath) {
  if (typeof relativePath !== "string") return false;
  const normalized = relativePath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
  if (!normalized || isForbiddenDiagnosticEntry(normalized)) return false;
  if (isExcludedHomeDirPath(normalized)) return false;
  return /\.(?:log|txt|ndjson|jsonl|json)$/i.test(normalized);
}

export function scanDirectoryForCanaries(
  rootDir,
  canaries,
  { maxFileBytes = DEFAULT_MAX_CANARY_FILE_BYTES, skipFile, skipDir } = {},
) {
  const needles = (canaries ?? [])
    .filter((item) => typeof item === "string" && item.length > 0)
    .map((item) => Buffer.from(item, "utf8"));
  let scannedFiles = 0;
  const violations = [];

  if (!rootDir || !existsSync(rootDir)) {
    return { scannedFiles, violations };
  }

  function walk(currentDir) {
    const dirEntries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = path
        .relative(rootDir, fullPath)
        .split(path.sep)
        .join("/");
      if (entry.isDirectory()) {
        if (skipDir?.(relativePath, fullPath)) continue;
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink() || !info.isFile() || info.size > maxFileBytes) {
        continue;
      }
      if (skipFile?.(relativePath, fullPath)) continue;
      scannedFiles += 1;
      if (needles.length === 0) continue;
      const data = readFileSync(fullPath);
      const matchCount = countCanaryMatchesInBuffer(data, needles);
      if (matchCount > 0) {
        violations.push({ relativePath, matchCount });
      }
    }
  }

  walk(rootDir);
  violations.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { scannedFiles, violations };
}

export function inspectDiagnosticsZip(zipPath, canaries = []) {
  const zipBuffer = readFileSync(zipPath);
  const entries = readZipEntries(zipBuffer);
  const needles = (canaries ?? [])
    .filter((item) => typeof item === "string" && item.length > 0)
    .map((item) => Buffer.from(item, "utf8"));

  const forbiddenEntries = [];
  const canaryViolations = [];

  for (const entry of entries) {
    if (isForbiddenDiagnosticEntry(entry.name)) {
      forbiddenEntries.push(entry.name);
    }
    if (needles.length > 0) {
      const matchCount = countCanaryMatchesInBuffer(entry.data, needles);
      if (matchCount > 0) {
        canaryViolations.push({ entry: entry.name, matchCount });
      }
    }
  }

  return {
    passed: forbiddenEntries.length === 0 && canaryViolations.length === 0,
    entryCount: entries.length,
    entries: entries.map((item) => item.name),
    forbiddenEntries,
    canaryViolations,
  };
}

// --- Process & listener collection (for --audit-host) ---------------------

function listHostProcesses() {
  if (isWindows) {
    const script =
      "Get-CimInstance Win32_Process | ForEach-Object { '{0}`t{1}' -f $_.ProcessId,$_.CommandLine }";
    const out =
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20 },
      ).stdout ?? "";
    const byPid = new Map();
    for (const line of out.split(/\r?\n/)) {
      const [pidText, ...cmdParts] = line.split("\t");
      const pid = Number(pidText);
      const cmd = cmdParts.join("\t").trim();
      if (pid && cmd) byPid.set(pid, cmd);
    }
    return byPid;
  }
  const out =
    spawnSync("ps", ["-axo", "pid=,args="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      maxBuffer: 64 << 20,
    }).stdout ?? "";
  const byPid = new Map();
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) byPid.set(Number(match[1]), match[2]);
  }
  return byPid;
}

function parseEndpointAddressPort(endpoint) {
  const localPart = String(endpoint ?? "")
    .split("->")[0]
    .trim();
  const idx = localPart.lastIndexOf(":");
  if (idx <= 0) return null;
  const address = localPart.slice(0, idx);
  const port = Number(localPart.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0) return null;
  return { address, port };
}

function listHostListeners() {
  const processCmdByPid = listHostProcesses();
  const listeners = [];

  if (isWindows) {
    const tcpOut =
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-NetTCPConnection -State Listen | ForEach-Object { '{0}`t{1}`t{2}' -f $_.OwningProcess,$_.LocalAddress,$_.LocalPort }",
        ],
        { encoding: "utf8", windowsHide: true },
      ).stdout ?? "";
    for (const line of tcpOut.split(/\r?\n/)) {
      const [pidText, address, portText] = line.trim().split("\t");
      const pid = Number(pidText);
      const port = Number(portText);
      if (pid && address && port) {
        listeners.push({
          pid,
          address,
          port,
          protocol: "tcp",
          cmd: processCmdByPid.get(pid) ?? "",
        });
      }
    }
    const udpOut =
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-NetUDPEndpoint | ForEach-Object { '{0}`t{1}`t{2}' -f $_.OwningProcess,$_.LocalAddress,$_.LocalPort }",
        ],
        { encoding: "utf8", windowsHide: true },
      ).stdout ?? "";
    for (const line of udpOut.split(/\r?\n/)) {
      const [pidText, address, portText] = line.trim().split("\t");
      const pid = Number(pidText);
      const port = Number(portText);
      if (pid && address && port) {
        listeners.push({
          pid,
          address,
          port,
          protocol: "udp",
          cmd: processCmdByPid.get(pid) ?? "",
        });
      }
    }
    return listeners;
  }

  if (process.platform === "linux") {
    for (const [protocol, flag] of [
      ["tcp", "-ltnpH"],
      ["udp", "-lunpH"],
    ]) {
      const out = spawnSync("ss", [flag], { encoding: "utf8" }).stdout ?? "";
      for (const line of out.split("\n")) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 5) continue;
        const parsed = parseEndpointAddressPort(cols[3]);
        if (!parsed) continue;
        for (const match of line.matchAll(/pid=(\d+)/g)) {
          const pid = Number(match[1]);
          listeners.push({
            pid,
            address: parsed.address,
            port: parsed.port,
            protocol,
            cmd: processCmdByPid.get(pid) ?? "",
          });
        }
      }
    }
    return listeners;
  }

  // macOS: lsof
  for (const [protocol, args] of [
    ["tcp", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]],
    ["udp", ["-nP", "-iUDP", "-Fpn"]],
  ]) {
    const out = spawnSync("lsof", args, { encoding: "utf8" }).stdout ?? "";
    let pid = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) {
        pid = Number(line.slice(1));
      } else if (line.startsWith("n") && pid > 0) {
        const parsed = parseEndpointAddressPort(line.slice(1));
        if (parsed) {
          listeners.push({
            pid,
            address: parsed.address,
            port: parsed.port,
            protocol,
            cmd: processCmdByPid.get(pid) ?? "",
          });
        }
      }
    }
  }
  return listeners;
}

// --- Process & evidence helpers -------------------------------------------

function commandName(name) {
  return isWindows ? `${name}.cmd` : name;
}

function quoteWindowsCmdArg(arg) {
  if (/[\r\n]/.test(arg)) {
    throw new Error(`Unsupported newline in Windows command argument: ${arg}`);
  }
  if (/^[A-Za-z0-9_./\\:@+-]+$/.test(arg)) return arg;
  return `"${arg.replaceAll('"', '\\"')}"`;
}

function resolveSpawn(command, commandArgs) {
  if (isWindows && /\.(?:cmd|bat)$/iu.test(command)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const line = [command, ...commandArgs].map(quoteWindowsCmdArg).join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command, args: commandArgs, windowsVerbatimArguments: false };
}

function runSyncText(command, commandArgs, cwd = repoRoot) {
  const spec = resolveSpawn(command, commandArgs);
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error,
  };
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node .agents/skills/verify-linger/scripts/verify-local-client.mjs [--smoke-only]",
      "       node .agents/skills/verify-linger/scripts/verify-local-client.mjs --audit-host \\",
      "         [--audit-home <dir>] [--audit-app-exe <path>] \\",
      "         [--scan-dir <dir>]... [--diagnostics-zip <path>] [--canary-file <private-file>]",
      "",
      "Runs platform-aware deterministic checks for Desktop, Local Installer,",
      "Local Installation, BYOK helpers, and Go Daemon localmodels/model_source,",
      "followed by an isolated live Local Installer loopback proof.",
      "",
      "Options:",
      "  --smoke-only             Skip unit/check suites and run only the isolated live installer proof.",
      "  --audit-host             Run loopback listener exposure, canary leak, and/or diagnostics zip audit.",
      "  --audit-home <dir>       Installation home directory to match listeners and scan log/state files for canaries.",
      "  --audit-app-exe <path>   Desktop executable path to match listeners.",
      "  --scan-dir <dir>         Additional directory (repeatable, e.g. <userData>/logs) to scan for canaries.",
      "  --diagnostics-zip <path> Diagnostics ZIP archive to inspect for forbidden entries and canaries.",
      "  --canary-file <path>     Private newline-delimited canary list (never echoed to logs/proof).",
      "",
    ].join("\n"),
  );
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      "smoke-only": { type: "boolean", default: false },
      "audit-host": { type: "boolean", default: false },
      "audit-home": { type: "string" },
      "audit-app-exe": { type: "string" },
      "scan-dir": { type: "string", multiple: true },
      "diagnostics-zip": { type: "string" },
      "canary-file": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const smokeOnly = Boolean(options["smoke-only"]);
  const auditHost = Boolean(options["audit-host"]);

  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  if (nodeMajor !== 26 || nodeMinor < 5) {
    process.stderr.write(
      `Use Node >=26.5.0 <27 (found ${process.versions.node}).\n`,
    );
    process.exit(2);
  }

  if (auditHost) {
    const scanDirs = options["scan-dir"] ?? [];
    if (
      !options["audit-home"] &&
      !options["audit-app-exe"] &&
      !options["diagnostics-zip"] &&
      scanDirs.length === 0
    ) {
      process.stderr.write(
        "--audit-host requires at least one of --audit-home, --audit-app-exe, --scan-dir, or --diagnostics-zip.\n",
      );
      process.exit(2);
    }

    const evidenceBase = path.join(repoRoot, "test-results", "verify-linger");
    mkdirSync(evidenceBase, { recursive: true, mode: 0o700 });
    const evidenceDir = mkdtempSync(path.join(evidenceBase, "local-client."));
    if (!isWindows) chmodSync(evidenceDir, 0o700);
    process.stdout.write(`Evidence: ${evidenceDir}\n`);

    const canaries = options["canary-file"]
      ? readFileSync(options["canary-file"], "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];

    const auditResults = {};
    let passed = true;

    if (options["audit-home"] || options["audit-app-exe"]) {
      const homeNorm = options["audit-home"]
        ? path.resolve(options["audit-home"])
        : "";
      const appNorm = options["audit-app-exe"]
        ? path.resolve(options["audit-app-exe"])
        : "";
      const matchText = (value) => (isWindows ? value.toLowerCase() : value);
      const matched = listHostListeners().filter((listener) => {
        const cmd = matchText(listener.cmd ?? "");
        return (
          (homeNorm && cmd.includes(matchText(homeNorm))) ||
          (appNorm && cmd.includes(matchText(appNorm)))
        );
      });
      const exposure = classifyListenerExposure(matched);
      const listenerPassed = exposure.exposedTcp.length === 0;
      if (!listenerPassed) passed = false;
      auditResults.listeners = {
        passed: listenerPassed,
        matchedCount: matched.length,
        loopbackTcpCount: exposure.loopbackTcp.length,
        exposedTcpCount: exposure.exposedTcp.length,
        udpCount: exposure.udp.length,
        windowsLivekitUdpCount: exposure.windowsLivekitUdp.length,
        exposedTcp: exposure.exposedTcp,
        udp: exposure.udp,
        warnings:
          matched.length === 0 ? ["no_matching_listeners_observed"] : [],
      };
    }

    if (options["audit-home"] && canaries.length > 0) {
      const scan = scanDirectoryForCanaries(
        path.resolve(options["audit-home"]),
        canaries,
        {
          skipDir: (relDir) => isExcludedHomeDirPath(relDir),
          skipFile: (rel) => !shouldScanHomeFileForCanaries(rel),
        },
      );
      const canaryPassed = scan.violations.length === 0;
      if (!canaryPassed) passed = false;
      auditResults.homeCanaryScan = {
        passed: canaryPassed,
        scannedFiles: scan.scannedFiles,
        violations: scan.violations,
      };
    }

    if (scanDirs.length > 0) {
      const scanDirResults = [];
      for (const dir of scanDirs) {
        const resolvedDir = path.resolve(dir);
        const scan = scanDirectoryForCanaries(resolvedDir, canaries, {
          skipFile: (rel) => isForbiddenDiagnosticEntry(rel),
        });
        const dirPassed = scan.violations.length === 0;
        if (!dirPassed) passed = false;
        scanDirResults.push({
          dir: resolvedDir,
          passed: dirPassed,
          scannedFiles: scan.scannedFiles,
          violations: scan.violations,
        });
      }
      auditResults.scanDirs = scanDirResults;
    }

    if (options["diagnostics-zip"]) {
      const zipAudit = inspectDiagnosticsZip(
        path.resolve(options["diagnostics-zip"]),
        canaries,
      );
      if (!zipAudit.passed) passed = false;
      auditResults.diagnosticsZip = zipAudit;
    }

    const exitCode = passed ? 0 : 1;
    const proof = {
      feature: "local-client-host-audit",
      hostTarget: target,
      status: passed ? "passed" : "failed",
      audit: auditResults,
    };
    writeFileSync(
      path.join(evidenceDir, "proof.json"),
      `${JSON.stringify(proof, null, 2)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(evidenceDir, "run.log"),
      `audit-host status=${proof.status}\n`,
      { mode: 0o600 },
    );
    writeFileSync(path.join(evidenceDir, "exit-code.txt"), `${exitCode}\n`, {
      mode: 0o600,
    });
    process.stdout.write(`Evidence retained: ${evidenceDir}\n`);
    process.exit(exitCode);
  }

  const evidenceBase = path.join(repoRoot, "test-results", "verify-linger");
  mkdirSync(evidenceBase, { recursive: true, mode: 0o700 });
  const evidenceDir = mkdtempSync(path.join(evidenceBase, "local-client."));
  if (!isWindows) chmodSync(evidenceDir, 0o700);
  process.stdout.write(`Evidence: ${evidenceDir}\n`);

  const logPath = path.join(evidenceDir, "run.log");
  const logStream = createWriteStream(logPath, { flags: "a", mode: 0o600 });

  function logLine(text) {
    const line = `${text}\n`;
    process.stdout.write(line);
    logStream.write(line);
  }

  const head = runSyncText("git", ["rev-parse", "HEAD"]).stdout;
  const statusShort = runSyncText("git", ["status", "--short"]).stdout;
  const pnpmVersion = runSyncText(commandName("pnpm"), ["--version"]).stdout;
  const goVersion = runSyncText("go", ["version"]).stdout;

  const sourceInfo = [
    `head=${head}`,
    `target=${target}`,
    `platform=${process.platform}`,
    `arch=${process.arch}`,
    `node=${process.versions.node}`,
    `pnpm=${pnpmVersion || "unavailable"}`,
    `go=${goVersion || "unavailable"}`,
    `smoke_only=${smokeOnly}`,
    ...(statusShort ? ["dirty:", statusShort] : ["dirty=none"]),
  ].join("\n");
  writeFileSync(path.join(evidenceDir, "source.txt"), `${sourceInfo}\n`, {
    mode: 0o600,
  });

  const patch = spawnSync("git", ["diff", "--no-ext-diff", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  writeFileSync(path.join(evidenceDir, "source.patch"), patch.stdout ?? "", {
    mode: 0o600,
  });

  const changedRaw = [
    spawnSync("git", ["diff", "--name-only", "--diff-filter=d", "-z", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).stdout ?? "",
    spawnSync("git", ["ls-files", "-z", "--others", "--exclude-standard"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).stdout ?? "",
  ].join("");
  const changedFiles = [
    ...new Set(changedRaw.split("\0").filter((entry) => entry.length > 0)),
  ];
  const hashes = changedFiles
    .filter((rel) => existsSync(path.join(repoRoot, rel)))
    .map((rel) => `${sha256File(path.join(repoRoot, rel))}  ${rel}`);
  writeFileSync(
    path.join(evidenceDir, "changed-files.sha256"),
    hashes.length > 0 ? `${hashes.join("\n")}\n` : "",
    { mode: 0o600 },
  );

  async function runStep(name, command, commandArgs, stepOptions = {}) {
    const cwd = stepOptions.cwd ?? repoRoot;
    const startedAt = Date.now();
    logLine(`=== [${name}] ${command} ${commandArgs.join(" ")} ===`);
    return await new Promise((resolve) => {
      const spec = resolveSpawn(command, commandArgs);
      const child = spawn(spec.command, spec.args, {
        cwd,
        env: { ...process.env, ...stepOptions.env },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      child.stdout.on("data", (chunk) => {
        process.stdout.write(chunk);
        logStream.write(chunk);
      });
      child.stderr.on("data", (chunk) => {
        process.stderr.write(chunk);
        logStream.write(chunk);
      });
      child.on("error", (error) => {
        const durationMs = Date.now() - startedAt;
        logLine(`ERROR [${name}]: ${error.message}`);
        resolve({
          name,
          status: "failed",
          exitCode: 1,
          durationMs,
          error: error.message,
        });
      });
      child.on("close", (code) => {
        const durationMs = Date.now() - startedAt;
        const exitCode = code ?? 1;
        resolve({
          name,
          status: exitCode === 0 ? "passed" : "failed",
          exitCode,
          durationMs,
        });
      });
    });
  }

  async function runLiveInstallerProof() {
    const startedAt = Date.now();
    const buildResult = await runStep("installer-build", commandName("pnpm"), [
      "--filter",
      "@linger/linger-installer",
      "build",
    ]);
    if (buildResult.status !== "passed") {
      return {
        name: "live-installer-loopback-proof",
        status: "failed",
        durationMs: Date.now() - startedAt,
        error: "Failed to build @linger/linger-installer",
      };
    }

    const tmpBase =
      process.platform === "darwin" && existsSync("/private/tmp")
        ? "/private/tmp"
        : tmpdir();
    const tempHome = mkdtempSync(
      path.join(tmpBase, "linger-verify-installer-"),
    );
    const installerEntry = path.join(
      repoRoot,
      "apps",
      "linger-installer",
      "dist",
      "installer.js",
    );
    // Disposable canary key injected only into the rejected BYOK request;
    // never logged or printed anywhere.
    const canaryKey = `sk-linger-verify-${randomBytes(16).toString("hex")}`;
    let child;
    let capturedInstallerOutput = "";
    const assertions = {};

    try {
      logLine(
        `=== [live-installer-loopback-proof] Starting isolated installer in ${tempHome} ===`,
      );
      child = spawn(
        process.execPath,
        [
          installerEntry,
          "--home",
          tempHome,
          "--source-repo",
          repoRoot,
          "--instance",
          "verify-local-client",
          "--no-open",
          "--port",
          "0",
        ],
        {
          cwd: repoRoot,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      const recordOutput = (chunk) => {
        const text = chunk.toString("utf8");
        capturedInstallerOutput += text;
        logStream.write(text.replaceAll(canaryKey, "[REDACTED_CANARY]"));
      };
      child.stdout.on("data", recordOutput);
      child.stderr.on("data", recordOutput);

      const launchFile = path.join(tempHome, "installer", "launch.html");
      const launchReady = await waitForFile(launchFile, 15_000);
      if (!launchReady) {
        throw new Error("Timed out waiting for installer/launch.html");
      }

      if (!isWindows) {
        const dirMode = statSync(path.join(tempHome, "installer")).mode & 0o777;
        const fileMode = statSync(launchFile).mode & 0o777;
        assertions.posixPrivateModes = {
          installerDirMode: dirMode.toString(8),
          launchHtmlMode: fileMode.toString(8),
        };
        if (dirMode !== 0o700 || fileMode !== 0o600) {
          throw new Error(
            `Expected 700/600 permissions, got ${dirMode.toString(8)}/${fileMode.toString(8)}`,
          );
        }
      } else {
        assertions.windowsPrivateAclNote =
          "Windows DACL verified by windows-private.native.test.ts";
      }

      const launchHtml = readFileSync(launchFile, "utf8");
      const urlMatch = /http:\/\/127\.0\.0\.1:\d+\/[^"'<>\s]+/.exec(launchHtml);
      if (!urlMatch) {
        throw new Error(
          "Could not extract loopback launch URL from launch.html",
        );
      }
      const parsedLaunch = new URL(urlMatch[0]);
      if (parsedLaunch.hostname !== "127.0.0.1") {
        throw new Error(
          `Expected loopback hostname 127.0.0.1, got ${parsedLaunch.hostname}`,
        );
      }
      const origin = parsedLaunch.origin;
      const hashParams = new URLSearchParams(
        parsedLaunch.hash.replace(/^#/, ""),
      );
      const token =
        parsedLaunch.searchParams.get("token") ?? hashParams.get("token");
      if (!token) {
        throw new Error("Could not extract one-time bootstrap token");
      }
      assertions.loopbackOrigin = origin;
      assertions.loopbackHostname = parsedLaunch.hostname;

      const unauthInstancesRes = await fetch(`${origin}/api/instances`);
      assertions.unauthenticatedInstancesStatus = unauthInstancesRes.status;
      if (unauthInstancesRes.status !== 401) {
        throw new Error(
          `Expected 401 for unauthenticated /api/instances, got ${unauthInstancesRes.status}`,
        );
      }

      const missingOriginRes = await fetch(`${origin}/api/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      assertions.missingOriginStatus = missingOriginRes.status;
      if (missingOriginRes.status !== 403) {
        throw new Error(
          `Expected 403 for missing Origin, got ${missingOriginRes.status}`,
        );
      }

      const evilOriginRes = await fetch(`${origin}/api/session`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      });
      assertions.evilOriginSessionStatus = evilOriginRes.status;
      if (evilOriginRes.status !== 403) {
        throw new Error(
          `Expected 403 for hostile Origin on /api/session, got ${evilOriginRes.status}`,
        );
      }

      const sessionRes = await fetch(`${origin}/api/session`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      });
      assertions.sessionExchangeStatus = sessionRes.status;
      const setCookie = sessionRes.headers.get("set-cookie") ?? "";
      assertions.cookieFlags = {
        httpOnly: /;\s*HttpOnly/i.test(setCookie),
        sameSiteStrict: /;\s*SameSite=Strict/i.test(setCookie),
      };
      if (
        sessionRes.status !== 200 ||
        !assertions.cookieFlags.httpOnly ||
        !assertions.cookieFlags.sameSiteStrict
      ) {
        throw new Error(
          `Session exchange failed or missing cookie flags (HTTP ${sessionRes.status})`,
        );
      }
      const cookiePair = setCookie.split(";")[0];

      const replayRes = await fetch(`${origin}/api/session`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      });
      assertions.tokenReplayStatus = replayRes.status;
      if (replayRes.status !== 401) {
        throw new Error(
          `Expected 401 on one-time token replay, got ${replayRes.status}`,
        );
      }

      const crossSiteInstancesRes = await fetch(`${origin}/api/instances`, {
        headers: {
          Cookie: cookiePair,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assertions.crossSiteInstancesStatus = crossSiteInstancesRes.status;
      if (crossSiteInstancesRes.status !== 403) {
        throw new Error(
          `Expected 403 for cross-site /api/instances, got ${crossSiteInstancesRes.status}`,
        );
      }

      const envRes = await fetch(`${origin}/api/environment`, {
        headers: { Cookie: cookiePair },
      });
      assertions.environmentStatus = envRes.status;
      if (envRes.status !== 200) {
        throw new Error(
          `Expected 200 from /api/environment, got ${envRes.status}`,
        );
      }

      const instancesRes = await fetch(`${origin}/api/instances`, {
        headers: { Cookie: cookiePair },
      });
      assertions.instancesStatus = instancesRes.status;
      if (instancesRes.status !== 200) {
        throw new Error(
          `Expected 200 from /api/instances, got ${instancesRes.status}`,
        );
      }

      const ssrfRes = await fetch(`${origin}/api/byok/check`, {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          runtime: "pi",
          baseUrl: "http://169.254.169.254/latest",
          path: "/v1",
          endpoint: "/chat/completions",
          apiKey: canaryKey,
          model: "stub-model",
        }),
      });
      const ssrfBody = await ssrfRes.json().catch(() => ({}));
      assertions.byokSsrfCheck = {
        status: ssrfRes.status,
        code: ssrfBody.code ?? null,
      };
      if (ssrfRes.status !== 400 || ssrfBody.code !== "BYOK_INVALID_CONFIG") {
        throw new Error(
          `Expected 400 BYOK_INVALID_CONFIG for metadata URL, got ${ssrfRes.status} ${JSON.stringify(ssrfBody)}`,
        );
      }

      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("close", resolve));
      child = undefined;

      const canaryFileScan = scanDirectoryForCanaries(
        path.join(tempHome, "installer"),
        [canaryKey],
      );
      const outputLeaked = capturedInstallerOutput.includes(canaryKey);
      assertions.canaryLeakCheck = {
        scannedFiles: canaryFileScan.scannedFiles,
        fileViolations: canaryFileScan.violations,
        outputLeaked,
      };
      if (canaryFileScan.violations.length > 0 || outputLeaked) {
        throw new Error(
          `Disposable BYOK canary leaked (files=${canaryFileScan.violations.length}, output=${outputLeaked})`,
        );
      }

      const stopOut = runSyncText(process.execPath, [
        installerEntry,
        "--home",
        tempHome,
        "--instance",
        "verify-local-client",
        "--stop",
      ]);
      assertions.stopExitCode = stopOut.status;
      assertions.stopOutput = stopOut.stdout;
      if (stopOut.status !== 0) {
        throw new Error(`Headless --stop failed: ${stopOut.stderr}`);
      }

      logLine("=== [live-installer-loopback-proof] PASSED ===");
      return {
        name: "live-installer-loopback-proof",
        status: "passed",
        durationMs: Date.now() - startedAt,
        assertions,
      };
    } catch (error) {
      logLine(
        `=== [live-installer-loopback-proof] FAILED: ${error instanceof Error ? error.message : String(error)} ===`,
      );
      return {
        name: "live-installer-loopback-proof",
        status: "failed",
        durationMs: Date.now() - startedAt,
        assertions,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 5000);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      rmSync(tempHome, { recursive: true, force: true });
    }
  }

  const results = [];
  const skippedOs = [];

  if (!smokeOnly) {
    results.push(
      await runStep("service-kit-byok", commandName("pnpm"), [
        "--filter",
        "@linger/service-kit",
        "exec",
        "vitest",
        "run",
        "src/byok-endpoint.test.ts",
      ]),
    );
    results.push(
      await runStep("local-installation-suite", commandName("pnpm"), [
        "--filter",
        "@linger/local-installation",
        "test",
      ]),
    );
    results.push(
      await runStep("linger-installer-suite", commandName("pnpm"), [
        "--filter",
        "@linger/linger-installer",
        "test",
      ]),
    );
    results.push(
      await runStep("desktop-suite", commandName("pnpm"), [
        "--filter",
        "@linger/desktop",
        "test",
      ]),
    );
    const pythonCmd = isWindows ? "python" : "python3";
    results.push(
      await runStep("desktop-packaging-python", pythonCmd, [
        "-m",
        "unittest",
        "discover",
        "-s",
        "apps/desktop/packaging",
        "-p",
        "*_test.py",
      ]),
    );
    results.push(
      await runStep(
        "daemon-localmodels-and-model-source-go",
        "go",
        [
          "test",
          "-count=1",
          "./internal/localmodels",
          "./internal/daemon",
          "./internal/computerconfig",
          "-run",
          "Test(Refresh|Download|Load|Unload|Cancel|Job|Answer|Following|AFailed|Restarted|PiModel|ChangeOf|ToolCommand|InitialRefresh|FailedPi|EnsurePi|Overlay|ModelSource|AgentRuntimeModel|MapStatus|LocalModels|HandleModelSource|LocalModelsConfig)",
        ],
        { cwd: path.join(repoRoot, "apps", "computer", "local-daemon") },
      ),
    );

    if (isWindows) {
      results.push(
        await runStep("windows-native-acl-and-process", commandName("pnpm"), [
          "--filter",
          "@linger/local-installation",
          "exec",
          "vitest",
          "run",
          "src/windows-private.native.test.ts",
          "src/native-process-windows-live.test.ts",
        ]),
      );
      skippedOs.push({
        check: "windows-nsi-setup-and-uninstall",
        reason:
          "Requires packaged NSIS setup executable; run the Windows recipe in features/desktop-and-installer.md",
      });
    } else {
      skippedOs.push({
        check: "windows-native-acl-and-process",
        reason: `Requires win32-x64 host (current host is ${target})`,
      });
      skippedOs.push({
        check: "windows-nsi-setup-and-uninstall",
        reason: `Requires Windows 10/11 x64 desktop (current host is ${target})`,
      });
    }

    if (process.platform !== "darwin") {
      skippedOs.push({
        check: "macos-dmg-gatekeeper-tcc-and-app-bundle-updater",
        reason: `Requires darwin-arm64 host on macOS 14.0+ (current host is ${target})`,
      });
    }
    if (process.platform !== "linux") {
      skippedOs.push({
        check: "linux-x64-glibc-and-proc-native-checks",
        reason: `Requires linux-x64 host (current host is ${target})`,
      });
    }
  }

  results.push(await runLiveInstallerProof());

  const failed = results.filter((entry) => entry.status !== "passed");
  const exitCode = failed.length === 0 ? 0 : 1;

  const proof = {
    feature: "desktop-and-local-models",
    head,
    hostTarget: target,
    smokeOnly,
    results,
    skippedOs,
    limitations: [
      "Does not launch Electron GUI, download multi-GB local model weights, invoke a real GPU/Metal/CUDA engine, or call an external BYOK provider.",
      "Run platform-specific GUI, auto-updater, hardware model deployment, and uninstall recipes in features/desktop-and-installer.md and features/local-models-and-byok.md on each target OS.",
    ],
    status: exitCode === 0 ? "passed" : "failed",
  };

  writeFileSync(
    path.join(evidenceDir, "proof.json"),
    `${JSON.stringify(proof, null, 2)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(path.join(evidenceDir, "exit-code.txt"), `${exitCode}\n`, {
    mode: 0o600,
  });
  logStream.end();

  process.stdout.write(`Evidence retained: ${evidenceDir}\n`);
  process.exit(exitCode);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
