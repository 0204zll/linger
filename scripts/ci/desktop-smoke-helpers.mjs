import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path, { join } from "node:path";
import { createInterface } from "node:readline";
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

export function probePi(executable, args, options, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { ...options, windowsHide: true });
    const output = createInterface({ input: child.stdout });
    const pending = new Set(["get_state", "get_commands"]);
    let stderr = "";
    let finished = false;
    const timer = setTimeout(() => finish("RPC deadline exceeded"), timeoutMs);
    function finish(reason) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      output.close();
      const diagnostic = stderr.trim().slice(-1500).replaceAll("\x1b", "");
      const settle = () =>
        reason
          ? reject(
              new Error(
                `Pi smoke: ${reason}${diagnostic ? `\n${diagnostic}` : ""}`,
              ),
            )
          : resolve();
      // Windows keeps the working directory busy until the process exits, so
      // the caller may remove it only after that.
      if (
        child.pid === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null
      )
        return settle();
      child.once("exit", settle);
      // A failed kill delivers no exit event.
      if (!child.kill()) settle();
    }
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-1500);
    });
    child.on("error", (error) =>
      finish(`process error: ${error.code ?? error.name}`),
    );
    child.on("close", (code) =>
      finish(`process closed before handshake (exit ${code})`),
    );
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") finish("RPC stdin failed");
    });
    output.on("line", (line) => {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply?.type === "extension_error")
        return finish("extension initialization failed");
      if (reply?.type !== "response" || !pending.has(reply.id)) return;
      if (reply.command !== reply.id || reply.success !== true)
        return finish("RPC command failed");
      if (
        reply.id === "get_commands" &&
        !reply.data?.commands?.some(
          (command) => command.name === "mcp" && command.source === "extension",
        )
      )
        return finish("the managed MCP command was not registered");
      pending.delete(reply.id);
      if (!pending.size) finish();
    });
    for (const type of pending)
      child.stdin.write(`${JSON.stringify({ id: type, type })}\n`);
  });
}

export async function assertNoFreshHarnessPi(
  home,
  platform = process.platform,
) {
  const root = join(home, "runtime", "harness", "tools", "pi");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const binaryName = platform === "win32" ? "pi.exe" : "pi";
  const downloaded = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(root, entry.name, binaryName);
    if (
      await access(candidate).then(
        () => true,
        () => false,
      )
    ) {
      downloaded.push(candidate);
    }
  }
  if (downloaded.length > 0) {
    throw new Error(
      `Expected bundled Pi reuse, but harness downloaded Pi into ${downloaded.join(", ")}`,
    );
  }
}

export function piToolsForPlatform(platform = process.platform) {
  // Matches piBaseTools / piWindowsBaseTools in
  // apps/computer/local-daemon/internal/provider/native/pi_runtime.go.
  if (platform === "win32") {
    return "read,bash,powershell,edit,write,grep,find,ls,mcp__*";
  }
  return "read,bash,edit,write,grep,find,ls,mcp__*";
}

export function isLoopbackHost(address) {
  if (typeof address !== "string") return false;
  let normalized = address.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith("[")) {
    const closeIndex = normalized.indexOf("]");
    if (closeIndex === -1) return false;
    const trailing = normalized.slice(closeIndex + 1);
    if (trailing && !trailing.startsWith("%")) return false;
    normalized = normalized.slice(1, closeIndex);
  }
  const zoneIndex = normalized.indexOf("%");
  if (zoneIndex !== -1) {
    normalized = normalized.slice(0, zoneIndex);
  }
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "::ffff:127.0.0.1"
  );
}

export function windowsNetstatExecutable(systemRoot = process.env.SystemRoot) {
  const root =
    (typeof systemRoot === "string" ? systemRoot.trim() : "") || "C:\\Windows";
  return path.win32.join(root, "System32", "netstat.exe");
}

function parseEndpoint(endpoint) {
  const localPart = String(endpoint ?? "")
    .split("->")[0]
    .trim();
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

export function parsePidListeners(output, platform, pid) {
  const text = String(output ?? "");
  if (!text.trim()) return [];
  const targetPid = pid === undefined || pid === null ? null : Number(pid);
  const listeners = [];
  const seen = new Set();
  const add = (address, port) => {
    const normalizedAddress = String(address ?? "").trim();
    const numericPort = Number(port);
    if (
      !normalizedAddress ||
      !Number.isInteger(numericPort) ||
      numericPort < 1 ||
      numericPort > 65535
    ) {
      return;
    }
    const key = `${normalizedAddress}\0${numericPort}`;
    if (seen.has(key)) return;
    seen.add(key);
    listeners.push({ address: normalizedAddress, port: numericPort });
  };

  if (platform === "linux") {
    for (const line of text.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 5 || cols[0].toUpperCase() !== "LISTEN") continue;
      if (targetPid !== null) {
        let matched = false;
        for (const match of line.matchAll(/pid=(\d+)/g)) {
          if (Number(match[1]) === targetPid) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }
      const parsed = parseEndpoint(cols[3]);
      if (parsed) add(parsed.address, parsed.port);
    }
    return listeners;
  }

  if (platform === "win32") {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const cols = line.split(/\s+/);
      // Match listening TCP rows by their wildcard peer (0.0.0.0:0 or [::]:0)
      // instead of localized State wording, which may span multiple words.
      if (cols.length < 5 || cols[0].toUpperCase() !== "TCP") continue;
      if (cols[2] !== "0.0.0.0:0" && cols[2] !== "[::]:0") continue;
      const pidText = cols[cols.length - 1];
      if (!/^\d+$/.test(pidText)) continue;
      const rowPid = Number(pidText);
      if (!Number.isInteger(rowPid) || rowPid <= 0) continue;
      if (targetPid !== null && rowPid !== targetPid) continue;
      const parsed = parseEndpoint(cols[1]);
      if (parsed) add(parsed.address, parsed.port);
    }
    return listeners;
  }

  // macOS / POSIX lsof -Fn (also accepts -Fpn when multiple PIDs are present).
  let currentPid = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("p")) {
      currentPid = Number(line.slice(1).trim());
    } else if (line.startsWith("n")) {
      if (
        targetPid !== null &&
        currentPid !== null &&
        currentPid !== targetPid
      ) {
        continue;
      }
      const parsed = parseEndpoint(line.slice(1));
      if (parsed) add(parsed.address, parsed.port);
    }
  }
  return listeners;
}

export function listPidTcpListeners(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Expected a positive integer PID, got ${String(pid)}`);
  }
  if (platform === "win32") {
    const result = spawnSync(windowsNetstatExecutable(), ["-ano"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) {
      throw new Error(
        `Failed to inspect Windows TCP listeners with netstat.exe: ${result.error.message}`,
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `Windows TCP listener check (netstat.exe) exited ${result.status}: ${(result.stderr ?? "").trim()}`,
      );
    }
    return parsePidListeners(result.stdout ?? "", "win32", pid);
  }
  if (platform === "linux") {
    const result = spawnSync("ss", ["-ltnpH"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    if (result.error) {
      throw new Error(
        `Failed to inspect Linux TCP listeners with ss: ${result.error.message}`,
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `Linux TCP listener check exited ${result.status}: ${(result.stderr ?? "").trim()}`,
      );
    }
    return parsePidListeners(result.stdout ?? "", "linux", pid);
  }
  const result = spawnSync(
    "lsof",
    ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
    { encoding: "utf8", timeout: 15_000 },
  );
  if (result.error) {
    throw new Error(
      `Failed to inspect macOS TCP listeners with lsof: ${result.error.message}`,
    );
  }
  // lsof exits 1 when the PID currently holds no matching sockets.
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(
      `macOS TCP listener check exited ${result.status}: ${(result.stderr ?? "").trim()}`,
    );
  }
  return parsePidListeners(result.stdout ?? "", "darwin", pid);
}

export function assertPidLoopbackOnly(
  pid,
  { platform = process.platform, listeners } = {},
) {
  const resolved = listeners ?? listPidTcpListeners(pid, platform);
  if (resolved.length === 0) {
    throw new Error(
      `Expected PID ${pid} to have at least one listening TCP socket, found none`,
    );
  }
  const exposed = resolved.filter(
    (listener) => !isLoopbackHost(listener.address),
  );
  if (exposed.length > 0) {
    const details = exposed
      .map((listener) => `${listener.address}:${listener.port}`)
      .join(", ");
    throw new Error(
      `PID ${pid} exposed non-loopback TCP listener(s): ${details}`,
    );
  }
  return resolved;
}

function requestSignal(outerSignal, timeoutMs = 10_000) {
  const perRequest = AbortSignal.timeout(timeoutMs);
  return outerSignal ? AbortSignal.any([outerSignal, perRequest]) : perRequest;
}

export async function verifyInstallerSecurity(
  origin,
  token,
  { signal, checkAlive } = {},
) {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(String(origin ?? ""));
  const port = match ? Number(match[1]) : 0;
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Expected loopback installer origin http://127.0.0.1:<port>, got ${String(origin)}`,
    );
  }
  if (typeof token !== "string" || !token) {
    throw new Error("Expected a non-empty installer bootstrap token");
  }

  checkAlive?.();
  const unauthResponse = await fetch(`${origin}/api/instances`, {
    headers: { origin, connection: "close" },
    signal: requestSignal(signal),
    redirect: "error",
  });
  await unauthResponse.arrayBuffer().catch(() => {});
  if (unauthResponse.status !== 401) {
    throw new Error(
      `Expected unauthenticated GET /api/instances to return 401, got ${unauthResponse.status}`,
    );
  }

  checkAlive?.();
  const crossOriginResponse = await fetch(`${origin}/api/session`, {
    method: "POST",
    headers: {
      origin: "https://evil.example",
      "content-type": "application/json",
      connection: "close",
    },
    body: JSON.stringify({ token }),
    signal: requestSignal(signal),
    redirect: "error",
  });
  await crossOriginResponse.arrayBuffer().catch(() => {});
  if (
    crossOriginResponse.status !== 401 &&
    crossOriginResponse.status !== 403
  ) {
    throw new Error(
      `Expected cross-origin POST /api/session to be refused (401 or 403), got ${crossOriginResponse.status}`,
    );
  }

  checkAlive?.();
  const sessionResponse = await fetch(`${origin}/api/session`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      connection: "close",
    },
    body: JSON.stringify({ token }),
    signal: requestSignal(signal),
    redirect: "error",
  });
  await sessionResponse.arrayBuffer().catch(() => {});
  if (sessionResponse.status !== 200) {
    throw new Error(
      `Expected same-origin POST /api/session to return 200, got ${sessionResponse.status}`,
    );
  }
  const rawCookie =
    typeof sessionResponse.headers.getSetCookie === "function"
      ? sessionResponse.headers.getSetCookie()[0]
      : sessionResponse.headers.get("set-cookie");
  const cookie = rawCookie?.split(";")[0]?.trim();
  if (!cookie) {
    throw new Error("The packaged installer did not establish a session");
  }

  checkAlive?.();
  const replayResponse = await fetch(`${origin}/api/session`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      connection: "close",
    },
    body: JSON.stringify({ token }),
    signal: requestSignal(signal),
    redirect: "error",
  });
  await replayResponse.arrayBuffer().catch(() => {});
  if (replayResponse.status !== 401) {
    throw new Error(
      `Expected bootstrap token replay at POST /api/session to return 401, got ${replayResponse.status}`,
    );
  }

  return { cookie };
}

async function terminateProcess(child, platform) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (platform === "win32") {
    const result = spawnSync(
      "taskkill.exe",
      ["/PID", String(child.pid), "/T", "/F"],
      {
        stdio: "ignore",
        timeout: 5000,
        windowsHide: true,
      },
    );
    if (
      (result.error || result.status !== 0) &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const exited = new Promise((resolve) => {
        child.once("exit", resolve);
      });
      try {
        if (child.kill()) {
          await Promise.race([exited, delay(2000)]);
        }
      } catch {
        return;
      }
    }
    return;
  }
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
  });
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const settled = await Promise.race([
    exited.then(() => true),
    delay(2000).then(() => false),
  ]);
  if (!settled && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await Promise.race([exited, delay(2000)]);
  }
}

export async function runPackagedInstallerPiSmoke({
  nodeExecutable,
  installerEntry,
  home,
  bundledPi,
  extension,
  gitBashExecutable,
  platform = process.platform,
  prepTimeoutMs = 780_000,
}) {
  await mkdir(home, { recursive: true });
  const source = join(home, "unused-source");
  await mkdir(source, { recursive: true });
  const managerEnv = { ...process.env };
  delete managerEnv.ELECTRON_RUN_AS_NODE;
  delete managerEnv.NODE_PATH;
  delete managerEnv.NODE_OPTIONS;
  const started = performance.now();
  const manager = spawn(
    nodeExecutable,
    [
      installerEntry,
      "--home",
      home,
      "--source-repo",
      source,
      "--instance",
      "desktop",
      "--external-computer",
      "--no-open",
      "--port",
      "0",
    ],
    { cwd: home, env: managerEnv, windowsHide: true, stdio: "ignore" },
  );
  let managerError;
  manager.on("error", (error) => {
    managerError = error.code ?? error.name;
  });
  function checkManager() {
    if (
      managerError ||
      manager.exitCode !== null ||
      manager.signalCode !== null
    ) {
      throw new Error(
        `Packaged installer exited (${managerError ?? manager.exitCode ?? manager.signalCode})`,
      );
    }
  }
  try {
    const launcher = join(home, "installer", "launch.html");
    const startup = AbortSignal.timeout(45_000);
    let session;
    while (!session) {
      checkManager();
      const html = await readFile(launcher, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      session = /href="(https?:\/\/[^"/]+)\/#token=([A-Za-z0-9_-]{43})"/.exec(
        html,
      );
      if (!session) await delay(500, undefined, { signal: startup });
    }
    const [, origin, token] = session;

    const securityStart = performance.now();
    const { cookie } = await verifyInstallerSecurity(origin, token, {
      signal: startup,
      checkAlive: checkManager,
    });
    console.log(
      JSON.stringify({
        phase: "installer_security",
        result: "passed",
        elapsed_ms: Math.round(performance.now() - securityStart),
      }),
    );

    checkManager();
    const listeners = assertPidLoopbackOnly(manager.pid, { platform });
    console.log(
      JSON.stringify({
        phase: "installer_loopback_audit",
        pid: manager.pid,
        listeners: listeners.length,
        result: "passed",
      }),
    );

    async function request(route, signal, body) {
      checkManager();
      const response = await fetch(origin + route, {
        ...(body && { method: "POST", body: JSON.stringify(body) }),
        headers: {
          origin,
          "content-type": "application/json",
          cookie,
          connection: "close",
        },
        signal: requestSignal(signal),
        redirect: "error",
      });
      if (!response.ok)
        throw new Error(
          `Installer API returned ${response.status} at ${route}`,
        );
      return response.json();
    }

    const preparation = AbortSignal.timeout(prepTimeoutMs);
    let job = await request("/api/jobs", preparation, {
      instance: "desktop",
      preparation: "pi",
    });
    if (!/^[a-f0-9-]{36}$/.test(job.id))
      throw new Error("Installer returned an invalid job ID");
    const jobRoute = `/api/jobs/${job.id}`;
    let lastStatus = "";
    const logProgress = (current) => {
      const key = `${current.state}:${current.stage ?? ""}:${current.message ?? ""}`;
      if (key === lastStatus) return;
      lastStatus = key;
      console.log(
        JSON.stringify({
          phase: "pi_preparation_progress",
          job_id: current.id,
          state: current.state,
          ...(current.stage ? { stage: current.stage } : {}),
          ...(current.message ? { message: current.message } : {}),
          elapsed_ms: Math.round(performance.now() - started),
        }),
      );
    };
    logProgress(job);
    try {
      while (job.state === "queued" || job.state === "running") {
        await delay(1000, undefined, { signal: preparation });
        job = await request(jobRoute, preparation);
        logProgress(job);
      }
    } catch (error) {
      if (preparation.aborted) {
        console.log(
          JSON.stringify({
            phase: "pi_preparation_timeout",
            job_id: job.id,
            state: job.state,
            ...(job.stage ? { stage: job.stage } : {}),
            ...(job.message ? { message: job.message } : {}),
            elapsed_ms: Math.round(performance.now() - started),
          }),
        );
      }
      throw error;
    }
    console.log(
      JSON.stringify({
        phase: "pi_preparation",
        job_id: job.id,
        state: job.state,
        code: job.errorCode,
        ...(job.message ? { message: job.message } : {}),
        elapsed_ms: Math.round(performance.now() - started),
      }),
    );
    if (job.state !== "succeeded")
      throw new Error("Packaged Pi preparation did not succeed");

    await assertNoFreshHarnessPi(home, platform);
    const config = join(home, "mcp.json");
    await writeFile(config, '{"mcpServers":{}}', { flag: "wx", mode: 0o600 });
    const env = {
      ...process.env,
      PI_CODING_AGENT_DIR: join(home, "pi-profile"),
      LINGER_PI_MANAGED_MCP_CONFIG: config,
      ...(gitBashExecutable
        ? { LINGER_PI_GIT_BASH_PATH: gitBashExecutable }
        : {}),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_PATH;
    delete env.NODE_OPTIONS;
    const probeStart = performance.now();
    // Resource flags match PiRPCResourceArgs in
    // apps/computer/local-daemon/internal/provider/native/pi_catalog.go.
    await probePi(
      bundledPi,
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-approve",
        "--system-prompt",
        "",
        "--extension",
        extension,
        "--tools",
        piToolsForPlatform(platform),
      ],
      { cwd: home, env },
    );
    console.log(
      JSON.stringify({
        phase: "pi_mcp_rpc",
        result: "passed",
        elapsed_ms: Math.round(performance.now() - probeStart),
      }),
    );
  } finally {
    await terminateProcess(manager, platform);
  }
}
