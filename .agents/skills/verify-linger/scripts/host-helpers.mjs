// Shared host process, listening-port, process-tree snapshot, polling, and
// streaming SHA-256 verification helpers for verify-linger scripts.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function listProcesses() {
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
  const resolvedRoot =
    (typeof systemRoot === "string" ? systemRoot.trim() : "") || "C:\\Windows";
  const netstatExe = path.win32.join(resolvedRoot, "System32", "netstat.exe");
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
  const homeText = lower(home);
  const appText = lower(appExe);
  const exeOf = (cmd) => lower(cmd.replace(/^"([^"]+)".*$/, "$1"));
  const isApp = (p) =>
    exeOf(p.cmd).startsWith(appText) || lower(p.cmd).startsWith(appText);
  const main = all.filter((p) => isApp(p) && !p.cmd.includes("--type="));
  const mainPids = new Set(main.map((p) => p.pid));
  // The app's own daemon: other Computers on the host run the same binary.
  const daemon = all.filter(
    (p) =>
      mainPids.has(p.ppid) &&
      /linger-computer-daemon(\.exe)?"?\s+--config/.test(p.cmd),
  );
  const mine = (p) => lower(p.cmd).includes(homeText);
  // localmodels may keep its gateway binary in the user's data folder.
  const userText = lower(pathApi.dirname(home));
  const services = descendants(
    all.filter((p) => mine(p) && p.cmd.includes("native-process-worker")),
  );
  const servicePids = new Set(services.map((p) => p.pid));
  const controller = all.filter(
    (p) => mine(p) && /localmodels\s+foundations\b/.test(p.cmd),
  );
  const isGateway = (p) =>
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
