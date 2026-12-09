import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DAEMON_RUNTIME_SETUP_SCHEMA } from "@linger/local-installation/daemon-runtime-setup";
import type { DaemonRuntimeLoginSpawnOptions } from "@linger/local-installation/daemon-runtime-setup";
import type { NativeRuntime } from "@linger/local-installation/managed-runtimes";
import { RuntimeLoginManager } from "./runtime-login.js";

vi.mock("@linger/local-installation/managed-codex", () => ({
  managedRuntimeEnvironment: async () => ({}),
}));

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});

const defaultEnv = async () => ({});

function fakeInspection(runtime: NativeRuntime, exe: string, ready: boolean) {
  return {
    runtime,
    executable: exe,
    installed: true,
    ready,
    loginCommand: "unused",
    descriptor: {
      runtime,
      executable: exe,
      argvPrefix: [],
      installed: true,
      authenticated: ready,
      authMode: ready ? "authenticated" : null,
      status: ready ? ("ready" as const) : ("authentication_required" as const),
      loginCommand: null,
    },
  };
}

function spawnFixtureDaemon(scriptPath: string) {
  return (options: DaemonRuntimeLoginSpawnOptions) =>
    spawn(
      process.execPath,
      [scriptPath, options.runtime, options.method ?? ""],
      {
        env: options.env,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
}

it(
  "delegates login to daemon JSONL events, ignores stderr/non-JSON noise, and checks completion",
  { timeout: 15000 },
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "runtime-signin-"));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "codex");
    const daemonScript = path.join(home, "daemon.cjs");
    await writeFile(
      daemonScript,
      `if (process.argv[2] !== 'codex' || process.argv[3] !== 'device') process.exit(2);
console.error('SECRET-NEVER-RETURN');
console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  status: {
    runtime: 'codex',
    phase: 'awaiting_oauth',
    auth_url: 'https://auth.openai.com/codex/device',
    user_code: 'ABCD-EFGHI',
    accepts_code: false,
  },
}));
setTimeout(() => process.exit(0), 5000);`,
    );
    let ready = false;
    const manager = new RuntimeLoginManager(
      async () => fakeInspection("codex", exe, ready),
      "linux",
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "codex" as const,
    };
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).deviceCode, {
        timeout: 5000,
      })
      .toBe("ABCD-EFGHI");
    expect(JSON.stringify(await manager.status(input))).not.toContain(
      "SECRET-NEVER-RETURN",
    );
    ready = true;
    await expect
      .poll(async () => (await manager.status(input)).state, { timeout: 5000 })
      .toBe("ready");
    expect((await manager.start(input)).state).toBe("ready");
  },
);

it(
  "rejects non-https auth_url from daemon output and surfaces failure when daemon exits",
  { timeout: 15000 },
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "runtime-untrusted-"));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "claude");
    const daemonScript = path.join(home, "daemon.cjs");
    await writeFile(
      daemonScript,
      `console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  status: {
    runtime: 'claude',
    phase: 'awaiting_oauth',
    auth_url: 'javascript:alert(1)',
  },
}));
process.exit(1);`,
    );
    const manager = new RuntimeLoginManager(
      async () => fakeInspection("claude", exe, false),
      "darwin",
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "claude" as const,
    };
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).state, { timeout: 5000 })
      .toBe("failed");
    expect((await manager.status(input)).url).toBeUndefined();
  },
);

it(
  "propagates browserCaptured and acceptsCode from daemon events",
  { timeout: 15000 },
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "runtime-claude-current-"));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "claude");
    const daemonScript = path.join(home, "daemon.cjs");
    const url =
      "https://claude.com/cai/oauth/authorize?code=true&state=fixture";
    await writeFile(
      daemonScript,
      `console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  browser_captured: true,
  status: {
    runtime: 'claude',
    phase: 'awaiting_oauth',
    auth_url: ${JSON.stringify(url)},
    accepts_code: true,
  },
}));
setTimeout(() => {}, 5000);`,
    );
    const manager = new RuntimeLoginManager(
      async () => fakeInspection("claude", exe, false),
      "darwin",
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "claude" as const,
    };
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).url, { timeout: 5000 })
      .toBe(url);
    expect(await manager.status(input)).toMatchObject({
      state: "waiting_user",
      url,
      acceptsCode: true,
      browserCaptured: true,
    });
  },
);

it("uses browser OAuth on Mac and native Windows", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const home = await mkdtemp(path.join(tmpdir(), `runtime-${platform}-`));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "codex");
    const daemonScript = path.join(home, "daemon.cjs");
    const url =
      "https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=fixture";
    await writeFile(
      daemonScript,
      `if (process.argv[3] !== 'browser') process.exit(2);
console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  status: {
    runtime: 'codex',
    phase: 'awaiting_oauth',
    auth_url: ${JSON.stringify(url)},
    accepts_code: false,
  },
}));
setTimeout(() => {}, 5000);`,
    );
    const manager = new RuntimeLoginManager(
      async () => fakeInspection("codex", exe, false),
      platform,
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "codex" as const,
    };
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).url, { timeout: 5000 })
      .toBe(url);
    expect((await manager.status(input)).deviceCode).toBeUndefined();
  }
}, 15000);

it("lets native OAuth finish the browser callback after credentials become ready", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "runtime-callback-drain-"));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const exe = path.join(home, "codex");
  const daemonScript = path.join(home, "daemon.cjs");
  const marker = path.join(home, "ready");
  const portFile = path.join(home, "port");
  const release = path.join(home, "release");
  await writeFile(
    daemonScript,
    `const http=require('node:http'),fs=require('node:fs');
const s=http.createServer((req,res)=>{
  fs.writeFileSync(${JSON.stringify(marker)},'ready');
  const timer=setInterval(()=>{
    if(fs.existsSync(${JSON.stringify(release)})){
      clearInterval(timer);
      res.end('Signed in to Codex');
      s.close(()=>process.exit(0));
    }
  },10);
});
s.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(portFile)},String(s.address().port)));`,
  );
  const manager = new RuntimeLoginManager(
    async () =>
      fakeInspection(
        "codex",
        exe,
        await access(marker).then(
          () => true,
          () => false,
        ),
      ),
    "darwin",
    15 * 60_000,
    defaultEnv,
    spawnFixtureDaemon(daemonScript),
  );
  clean.push(async () => manager.close());
  const input = {
    instance: "default",
    home,
    root: home,
    runtime: "codex" as const,
  };
  await manager.start(input);
  await expect
    .poll(() => readFile(portFile, "utf8"), { timeout: 5000 })
    .toMatch(/^\d+$/);
  const response = fetch(
    `http://127.0.0.1:${await readFile(portFile, "utf8")}/callback`,
  ).then((r) => r.text());
  await expect
    .poll(async () => (await manager.status(input)).state, {
      interval: 20,
      timeout: 5000,
    })
    .toBe("ready");
  await writeFile(release, "finish browser response");
  expect(await response).toBe("Signed in to Codex");
}, 10000);

it(
  "cancel sends graceful stdin cancel JSON to daemon before killing and forgets the session",
  { timeout: 15000 },
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "runtime-cancel-"));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "claude");
    const daemonScript = path.join(home, "daemon.cjs");
    const pidFile = path.join(home, "pid");
    const cancelFile = path.join(home, "canceled.txt");
    await writeFile(
      daemonScript,
      `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  status: {
    runtime: 'claude',
    phase: 'awaiting_oauth',
    auth_url: 'https://claude.com/cai/oauth/authorize?state=x',
    accepts_code: true,
  },
}));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('"action":"cancel"')) {
    fs.writeFileSync(${JSON.stringify(cancelFile)}, chunk.trim());
    process.exit(0);
  }
});
setInterval(() => {}, 1000);`,
    );
    const manager = new RuntimeLoginManager(
      async () => fakeInspection("claude", exe, false),
      "darwin",
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "claude" as const,
    };
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).state, { timeout: 5000 })
      .toBe("waiting_user");
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(manager.cancel("default")).toEqual({ state: "idle" });
    expect(await manager.status(input)).toEqual({ state: "idle" });
    await expect
      .poll(() => readFile(cancelFile, "utf8").catch(() => ""), {
        timeout: 5000,
      })
      .toBe('{"action":"cancel"}');
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 5000 },
      )
      .toBe(false);
  },
);

it("returns ready immediately when daemon reports Codex ready without spawning login", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "runtime-ccswitch-ready-"));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const exe = path.join(home, "codex");
  const spawnSpy = vi.fn(() => null);
  const inspect = vi.fn(async () => fakeInspection("codex", exe, true));
  const manager = new RuntimeLoginManager(
    inspect,
    "darwin",
    15 * 60_000,
    defaultEnv,
    spawnSpy,
  );
  clean.push(async () => manager.close());
  const input = {
    instance: "default",
    home,
    root: home,
    runtime: "codex" as const,
  };
  expect(await manager.status(input)).toEqual({ state: "ready" });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(await manager.start(input)).toEqual({ state: "ready" });
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(spawnSpy).not.toHaveBeenCalled();
});

it("polls runtime inspection once per status check using a 45s timeout", async () => {
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
  clean.push(async () => timeoutSpy.mockRestore());
  const inspect = vi.fn(async () =>
    fakeInspection("claude", "/usr/local/bin/claude", false),
  );
  const manager = new RuntimeLoginManager(
    inspect,
    "darwin",
    15 * 60_000,
    defaultEnv,
    () => null,
  );
  clean.push(async () => manager.close());
  const input = {
    instance: "default",
    home: "/owned",
    root: "/owned/instances/default",
    runtime: "claude" as const,
  };
  expect(await manager.status(input)).toEqual({ state: "idle" });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(timeoutSpy).toHaveBeenCalledWith(45000);
});

it(
  "keeps an active sign-in session alive across transient poll probe failures and rethrows when idle",
  { timeout: 15000 },
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "runtime-transient-poll-"));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "codex");
    const daemonScript = path.join(home, "daemon.cjs");
    await writeFile(
      daemonScript,
      `console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  status: {
    runtime: 'codex',
    phase: 'awaiting_oauth',
    auth_url: 'https://auth.openai.com/codex/device',
    user_code: 'WXYZ-9876',
    accepts_code: false,
  },
}));
setTimeout(() => process.exit(0), 10000);`,
    );
    let failProbe = true;
    let ready = false;
    const manager = new RuntimeLoginManager(
      async () => {
        if (failProbe) {
          throw new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          );
        }
        return fakeInspection("codex", exe, ready);
      },
      "linux",
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "codex" as const,
    };
    await expect(manager.status(input)).rejects.toThrow(/timeout/i);
    failProbe = false;
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).deviceCode, {
        timeout: 5000,
      })
      .toBe("WXYZ-9876");
    failProbe = true;
    expect(await manager.status(input)).toEqual({
      state: "waiting_user",
      url: "https://auth.openai.com/codex/device",
      deviceCode: "WXYZ-9876",
      acceptsCode: false,
    });
    failProbe = false;
    ready = true;
    expect(await manager.status(input)).toEqual({ state: "ready" });
  },
);

it(
  "sends graceful stdin cancel and skips post-exit probe when canceled",
  { timeout: 15000 },
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "runtime-cancel-noprobe-"));
    clean.push(() => rm(home, { recursive: true, force: true }));
    const exe = path.join(home, "claude");
    const cancelMarker = path.join(home, "canceled.txt");
    const daemonScript = path.join(home, "daemon.cjs");
    await writeFile(
      daemonScript,
      `const fs = require('node:fs');
console.log(JSON.stringify({
  schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
  event: 'status',
  status: {
    runtime: 'claude',
    phase: 'awaiting_oauth',
    auth_url: 'https://claude.com/cai/oauth/authorize?client_id=test',
    accepts_code: true,
  },
}));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('"cancel"')) {
    fs.writeFileSync(${JSON.stringify(cancelMarker)}, chunk);
    process.exit(130);
  }
});
setTimeout(() => {}, 10000);`,
    );
    let inspectCalls = 0;
    const manager = new RuntimeLoginManager(
      async () => {
        inspectCalls += 1;
        return fakeInspection("claude", exe, false);
      },
      "darwin",
      15 * 60_000,
      defaultEnv,
      spawnFixtureDaemon(daemonScript),
    );
    clean.push(async () => manager.close());
    const input = {
      instance: "default",
      home,
      root: home,
      runtime: "claude" as const,
    };
    await manager.start(input);
    await expect
      .poll(async () => (await manager.status(input)).state, { timeout: 5000 })
      .toBe("waiting_user");
    const callsBeforeCancel = inspectCalls;
    expect(manager.cancel("default")).toEqual({ state: "idle" });
    await expect
      .poll(async () => readFile(cancelMarker, "utf8").catch(() => ""), {
        timeout: 5000,
      })
      .toContain('"cancel"');
    expect(inspectCalls).toBe(callsBeforeCancel);
  },
);
