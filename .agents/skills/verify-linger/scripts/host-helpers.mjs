// Shared host process, listening-port, process-tree snapshot, polling, and
// streaming SHA-256 verification helpers for verify-linger scripts.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

function resolveCanonicalPath(filePath) {
  const resolved = path.resolve(filePath);
  if (typeof realpathSync.native === "function") {
    try {
      return realpathSync.native(resolved);
    } catch {
      // Fall back to realpathSync below.
    }
  }
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export const SECRET_KEY_RE =
  /(?:password|passwd|secret|token|cookie|api[_-]?key|credential|authorization)/i;

export function redactObject(value, placeholder = "<redacted>") {
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, placeholder));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY_RE.test(key)
        ? placeholder
        : redactObject(item, placeholder);
    }
    return out;
  }
  return value;
}

export function isDirectRun(
  metaUrl,
  entryArg = process.argv[1],
  platform = process.platform,
) {
  if (typeof entryArg !== "string" || entryArg.trim().length === 0) {
    return false;
  }
  const modulePath = resolveCanonicalPath(fileURLToPath(metaUrl));
  const entryPath = resolveCanonicalPath(entryArg);
  if (platform === "win32") {
    return modulePath.toLowerCase() === entryPath.toLowerCase();
  }
  return modulePath === entryPath;
}

function resolveWindowsSystemRoot(systemRoot = process.env.SystemRoot) {
  return (
    (typeof systemRoot === "string" ? systemRoot.trim() : "") || "C:\\Windows"
  );
}

export function parseWindowsCimProcesses(stdout) {
  const text = String(stdout ?? "")
    .replace(/^\uFEFF/, "")
    .trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  let rawRows;
  if (Array.isArray(parsed)) {
    rawRows = parsed;
  } else if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.p)) {
      rawRows = parsed.p;
    } else if (parsed.p && typeof parsed.p === "object") {
      rawRows = [parsed.p];
    } else if (parsed.p == null) {
      rawRows = [];
    } else {
      rawRows = [parsed];
    }
  } else {
    return [];
  }

  const processes = [];
  for (const row of rawRows) {
    if (!row || typeof row !== "object") continue;
    const pid = Number(row.p);
    const rawPpid = Number(row.q ?? 0);
    const ppid = Number.isInteger(rawPpid) && rawPpid >= 0 ? rawPpid : 0;
    const cmd = typeof row.l === "string" ? row.l : "";
    if (!Number.isInteger(pid) || pid <= 0 || cmd.trim().length === 0) {
      continue;
    }
    processes.push({ pid, ppid, cmd });
  }
  return processes;
}

export function buildWindowsProcessListScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
    "$p = $null",
    "try {",
    "  $p = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine -ErrorAction Stop | ForEach-Object {",
    "    [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; l = [string]$_.CommandLine }",
    "  })",
    "} catch {",
    // Standard non-admin accounts over OpenSSH can get 0x80041003 Access denied
    // from Win32_Process CIM queries; fall back to native Win32 APIs that only
    // need PROCESS_QUERY_LIMITED_INFORMATION (0x1000).
    "  if (-not ('LingerWinProcFallback' -as [type])) {",
    "    $src = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "#pragma warning disable 0649",
    "public sealed class LingerWinProcInfo {",
    "  public int ParentPid;",
    "  public string CommandLine;",
    "}",
    "public static class LingerWinProcFallback {",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  private struct PROCESS_BASIC_INFORMATION {",
    "    public IntPtr Reserved1;",
    "    public IntPtr PebBaseAddress;",
    "    public IntPtr AffinityMask;",
    "    public IntPtr BasePriority;",
    "    public UIntPtr UniqueProcessId;",
    "    public UIntPtr InheritedFromUniqueProcessId;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  private struct UNICODE_STRING {",
    "    public ushort Length;",
    "    public ushort MaximumLength;",
    "    public IntPtr Buffer;",
    "  }",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  [return: MarshalAs(UnmanagedType.Bool)]",
    "  private static extern bool CloseHandle(IntPtr handle);",
    '  [DllImport("ntdll.dll")]',
    "  private static extern int NtQueryInformationProcess(IntPtr handle, int infoClass, IntPtr info, int infoLength, out int returnLength);",
    "  public static LingerWinProcInfo Query(int pid) {",
    "    LingerWinProcInfo res = new LingerWinProcInfo();",
    "    res.ParentPid = 0;",
    '    res.CommandLine = "";',
    "    if (pid <= 0) return res;",
    "    IntPtr h = OpenProcess(0x1000u, false, pid);",
    "    if (h == IntPtr.Zero) return res;",
    "    try {",
    "      int pbiSize = Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION));",
    "      IntPtr pbiBuf = Marshal.AllocHGlobal(pbiSize);",
    "      try {",
    "        int pbiRet = 0;",
    "        if (NtQueryInformationProcess(h, 0, pbiBuf, pbiSize, out pbiRet) == 0) {",
    "          PROCESS_BASIC_INFORMATION pbi = (PROCESS_BASIC_INFORMATION)Marshal.PtrToStructure(pbiBuf, typeof(PROCESS_BASIC_INFORMATION));",
    "          ulong rawParent = pbi.InheritedFromUniqueProcessId.ToUInt64();",
    "          if (rawParent <= (ulong)int.MaxValue) res.ParentPid = (int)rawParent;",
    "        }",
    "      } finally {",
    "        Marshal.FreeHGlobal(pbiBuf);",
    "      }",
    "      int rl = 0;",
    "      NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out rl);",
    "      int hdrSize = Marshal.SizeOf(typeof(UNICODE_STRING));",
    "      if (rl >= hdrSize && rl <= 131072) {",
    "        IntPtr cmdBuf = Marshal.AllocHGlobal(rl);",
    "        try {",
    "          int rl2 = 0;",
    "          if (NtQueryInformationProcess(h, 60, cmdBuf, rl, out rl2) == 0) {",
    "            UNICODE_STRING us = (UNICODE_STRING)Marshal.PtrToStructure(cmdBuf, typeof(UNICODE_STRING));",
    "            if (us.Buffer != IntPtr.Zero && us.Length > 0) {",
    "              long bufStart = cmdBuf.ToInt64();",
    "              long strStart = us.Buffer.ToInt64();",
    "              if (strStart >= bufStart + hdrSize && strStart < bufStart + rl) {",
    "                int availBytes = (int)(bufStart + rl - strStart);",
    "                int chars = Math.Min((int)us.Length, availBytes) / 2;",
    '                if (chars > 0) res.CommandLine = Marshal.PtrToStringUni(us.Buffer, chars) ?? "";',
    "              }",
    "            }",
    "          }",
    "        } finally {",
    "          Marshal.FreeHGlobal(cmdBuf);",
    "        }",
    "      }",
    "    } finally {",
    "      CloseHandle(h);",
    "    }",
    "    return res;",
    "  }",
    "}",
    "'@",
    "    Add-Type -TypeDefinition $src -Language CSharp",
    "  }",
    "  $p = @(Get-Process | ForEach-Object {",
    "    $info = [LingerWinProcFallback]::Query($_.Id)",
    "    $cmd = $info.CommandLine",
    "    if ([string]::IsNullOrWhiteSpace($cmd)) {",
    "      $cmd = try { [string]$_.Path } catch { '' }",
    "    }",
    "    [pscustomobject]@{ p = $_.Id; q = $info.ParentPid; l = $cmd }",
    "  })",
    "}",
    "$json = [pscustomobject]@{ p = $p } | ConvertTo-Json -Compress -Depth 3",
    "$bytes = [Text.Encoding]::UTF8.GetBytes($json)",
    "$out = [Console]::OpenStandardOutput()",
    "$out.Write($bytes, 0, $bytes.Length)",
    "$out.Flush()",
  ].join("\n");
}

export function listProcesses() {
  if (process.platform === "win32") {
    const powershellExe = path.win32.join(
      resolveWindowsSystemRoot(),
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const encodedCommand = Buffer.from(
      buildWindowsProcessListScript(),
      "utf16le",
    ).toString("base64");
    const result = spawnSync(
      powershellExe,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 64 << 20,
      },
    );
    if (result.error) {
      throw new Error(
        `Failed to inspect Windows processes with powershell.exe: ${result.error.message}`,
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `Windows process listing (powershell.exe) exited ${result.status}: ${(result.stderr ?? "").trim()}`,
      );
    }
    return parseWindowsCimProcesses(result.stdout ?? "");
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

function parseNetstatEndpoint(endpoint) {
  const localPart = String(endpoint ?? "").trim();
  const colonIndex = localPart.lastIndexOf(":");
  if (colonIndex <= 0) return null;
  const address = localPart.slice(0, colonIndex).trim();
  const portText = localPart.slice(colonIndex + 1).trim();
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!address || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { address, port };
}

export function parseWindowsNetstatListeners(
  output,
  { includeUdp = false } = {},
) {
  const text = String(output ?? "");
  if (!text.trim()) return [];
  const listeners = [];
  const seen = new Set();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    const proto = cols[0].toUpperCase();

    let protocol;
    if (proto === "TCP") {
      // Match listening TCP rows by their wildcard peer (0.0.0.0:0 or [::]:0)
      // instead of localized State wording, which may span multiple words.
      if (cols.length < 5) continue;
      if (cols[2] !== "0.0.0.0:0" && cols[2] !== "[::]:0") continue;
      protocol = "tcp";
    } else if (includeUdp && proto === "UDP") {
      if (cols.length < 4 || cols[2] !== "*:*") continue;
      protocol = "udp";
    } else {
      continue;
    }

    const pidText = cols[cols.length - 1];
    if (!/^\d+$/.test(pidText)) continue;
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0) continue;

    const parsed = parseNetstatEndpoint(cols[1]);
    if (!parsed) continue;

    const key = `${protocol}\0${pid}\0${parsed.address}\0${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    listeners.push({
      pid,
      address: parsed.address,
      port: parsed.port,
      protocol,
    });
  }

  return listeners;
}

export function listWindowsNetstatListeners({
  includeUdp = false,
  systemRoot = process.env.SystemRoot,
} = {}) {
  const netstatExe = path.win32.join(
    resolveWindowsSystemRoot(systemRoot),
    "System32",
    "netstat.exe",
  );
  const result = spawnSync(netstatExe, ["-ano"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(
      `Failed to inspect Windows listeners with netstat.exe: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Windows listener check (netstat.exe) exited ${result.status}: ${(result.stderr ?? "").trim()}`,
    );
  }
  return parseWindowsNetstatListeners(result.stdout ?? "", { includeUdp });
}

export function listeningPorts() {
  const ports = new Map();
  const add = (pid, port) => {
    if (!pid || !port) return;
    if (!ports.has(pid)) ports.set(pid, new Set());
    ports.get(pid).add(port);
  };
  if (process.platform === "win32") {
    for (const entry of listWindowsNetstatListeners({ includeUdp: false })) {
      add(entry.pid, entry.port);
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

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function waitFor(check, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return undefined;
    await delay(intervalMs);
  }
}

// Groups the processes that belong to this app and installation.
export function snapshotHostProcesses({
  appExe,
  home,
  includeAll = false,
  processes,
  ports,
  platform = process.platform,
}) {
  const isWindows = platform === "win32";
  const pathApi = isWindows ? path.win32 : path.posix;
  const lower = (text) => (isWindows ? text.toLowerCase() : text);
  const all = processes ?? listProcesses();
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
  const homeText = lower(home ?? "");
  const appText = lower(appExe ?? "");
  const exeOf = (cmd) => lower(cmd.replace(/^"([^"]+)".*$/, "$1"));
  const isApp = (p) =>
    Boolean(appText) &&
    (exeOf(p.cmd).startsWith(appText) || lower(p.cmd).startsWith(appText));
  const main = all.filter((p) => isApp(p) && !p.cmd.includes("--type="));
  const mainPids = new Set(main.map((p) => p.pid));
  // The app's own daemon: other Computers on the host run the same binary.
  const daemon = all.filter(
    (p) =>
      mainPids.has(p.ppid) &&
      /linger-computer-daemon(\.exe)?"?\s+--config/.test(p.cmd),
  );
  const mine = (p) => Boolean(homeText) && lower(p.cmd).includes(homeText);
  // Legacy pre-direct-Pi installs may keep a Bifrost gateway or foundations
  // controller process alive during release-to-release upgrades; keep matching
  // them alongside current direct local-model engine processes under tools/runtime.
  const userText = homeText ? lower(pathApi.dirname(home)) : "";
  const services = descendants(
    all.filter((p) => mine(p) && p.cmd.includes("native-process-worker")),
  );
  const servicePids = new Set(services.map((p) => p.pid));
  const controller = all.filter(
    (p) => mine(p) && /localmodels\s+foundations\b/.test(p.cmd),
  );
  const isGateway = (p) =>
    Boolean(userText) &&
    /^bifrost-http/i.test(pathApi.basename(exeOf(p.cmd).split(" ")[0])) &&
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
  const daemonTree = descendants(daemon).filter(
    (p) => !daemon.includes(p) && !localModelRoots.includes(p),
  );
  const localModels = descendants(localModelRoots).filter(
    (p) => !controller.includes(p),
  );
  const listening = ports ?? listeningPorts();
  const portsOf = (group) => [
    ...new Set(group.flatMap((p) => [...(listening.get(p.pid) ?? [])])),
  ];
  const appTree = descendants(main);
  const app = appTree.filter(isApp);
  // Processes that must outlive a freeze or a quit: per-request children
  // (database backends, tool calls) come and go.
  const serving = [...services, ...controller, ...localModels]
    .filter((p) => [...(listening.get(p.pid) ?? [])].length > 0)
    .map((p) => p.pid);
  return {
    at: new Date().toISOString(),
    ...(includeAll ? { all } : {}),
    main,
    app,
    daemon,
    daemonTree,
    services,
    controller,
    localModels,
    serving,
    ports: {
      app: portsOf(app),
      services: portsOf(services),
      localModels: portsOf(localModels),
    },
  };
}

export async function verifySha256(source, expectedHex) {
  const expected = String(expectedHex ?? "")
    .trim()
    .toLowerCase();
  let actual;
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
    actual = createHash("sha256").update(source).digest("hex");
  } else {
    const hash = createHash("sha256");
    await new Promise((resolve, reject) => {
      const stream = createReadStream(source);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", resolve);
    });
    actual = hash.digest("hex");
  }
  return {
    ok: /^[0-9a-f]{64}$/.test(expected) && actual === expected,
    actual,
    expected,
  };
}
