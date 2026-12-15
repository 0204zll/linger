import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceCredential, type JsonLogger } from "@linger/service-kit/node";
import {
  startVoiceService,
  VOICE_READY_WAIT_MS,
  VOICE_RECONCILE_POLL_MS,
  VOICE_STARTUP_RECONCILE_BASE_MS,
  type VoiceWorker,
  type VoiceWorkerSpawn,
} from "../src/voice/service.js";
import {
  startHttpHost,
  type HttpHost,
  type HttpRoute,
  type UpgradeHandler,
} from "../src/http-host.js";

class Worker extends EventEmitter {
  kill = vi.fn(() => true);
}
const environment = {
  LINGER_SECRET_SEED: "voice-service-test-seed-0123456789abcdef",
  TEAMHUB_BASE_URL: "http://teamhub.test",
};
const SONIOX = "soniox-key-1";
const XAI = "xai-key-1";

afterEach(() => vi.useRealTimers());

async function harness(
  options: {
    keys?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
    failure?: "network" | number | "json";
    healthy?: boolean;
    modelsInstalled?: () => boolean;
    installModels?: () => Promise<void>;
  } = {},
) {
  vi.useFakeTimers();
  const teamHub = {
    keys: options.keys ?? {},
    failure: options.failure,
    calls: 0,
    pending: [] as (() => void)[],
    hold: false,
  };
  const fetchImpl = vi.fn(async (url: URL | string, init?: RequestInit) => {
    teamHub.calls += 1;
    expect(String(url)).toBe(
      "http://teamhub.test/internal/v1/voice/provider-keys",
    );
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${serviceCredential("voice-runtime", environment)}`,
    );
    if (teamHub.hold)
      await new Promise<void>((resolve) => teamHub.pending.push(resolve));
    if (teamHub.failure === "network") throw new TypeError("fetch failed");
    if (typeof teamHub.failure === "number")
      return new Response("{}", { status: teamHub.failure });
    if (teamHub.failure === "json") return new Response("not json");
    return Response.json(teamHub.keys);
  });
  const spawned: {
    worker: VoiceWorker;
    spec: VoiceWorkerSpawn;
    child: Worker;
  }[] = [];
  const health = { healthy: options.healthy ?? true };
  let nextPort = 40_000;
  const probed: number[] = [];
  const log = vi.fn();
  let route: HttpRoute | undefined;
  const unmount = vi.fn();
  const upgrades = new Map<string, UpgradeHandler>();
  const bridges: { spec: VoiceWorkerSpawn; child: Worker }[] = [];
  const service = await startVoiceService({
    logger: { log } as unknown as JsonLogger,
    http: {
      url: "http://127.0.0.1:4319",
      mount: (mounted: HttpRoute) => {
        route = mounted;
        return unmount;
      },
      mountUpgrade: (path: string, handler: UpgradeHandler) => {
        upgrades.set(path, handler);
        return () => upgrades.delete(path);
      },
    } as unknown as HttpHost,
    environment: { ...environment, ...options.env },
    fetch: fetchImpl as unknown as typeof fetch,
    installModels: options.installModels ?? (async () => undefined),
    ...(options.modelsInstalled
      ? { modelsInstalled: options.modelsInstalled }
      : {}),
    probeWorker: async (port) => {
      probed.push(port);
      return health.healthy;
    },
    allocatePort: async () => nextPort++,
    spawnWorker: (worker, spec) => {
      const child = new Worker();
      // The Bridge runs whatever the keys say; tests of it read `bridges`.
      if (worker === "bridge") bridges.push({ spec, child });
      else spawned.push({ worker, spec, child });
      return child as unknown as ChildProcess;
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  const of = (worker: VoiceWorker) =>
    spawned.filter((entry) => entry.worker === worker);
  const shutdown = async () => {
    const stopped = service.stop();
    for (const { child } of [...spawned, ...bridges])
      child.emit("exit", 0, null);
    await stopped;
  };
  return {
    service,
    shutdown,
    health,
    teamHub,
    spawned,
    of,
    log,
    route: route!,
    unmount,
    probed,
    bridges,
    upgrades,
  };
}

function reconcileRequest() {
  return new Request("http://x/v1/voice/workers:reconcile", {
    method: "POST",
    headers: {
      authorization: `Bearer ${serviceCredential("node-services-internal", environment)}`,
    },
  });
}

describe("voice worker reconcile", () => {
  it("starts no worker without keys", async () => {
    const { spawned, route, shutdown } = await harness();
    expect(spawned).toHaveLength(0);
    const health = await route.fetch(new Request("http://x/voice/health"));
    expect(await health.json()).toEqual({ workers: [] });
    expect(await route.readiness!()).toEqual({ ready: true });
    await shutdown();
  });

  it("starts workers as keys appear, with the key only in the child env", async () => {
    const { spawned, of, teamHub, service, shutdown, log } = await harness();
    teamHub.keys = { soniox_api_key: SONIOX };
    await service.reconcile();
    expect(spawned.map(({ worker }) => worker)).toEqual([
      "asr",
      "recorder",
      "live",
    ]);
    for (const { spec } of spawned) {
      expect(spec.env.SONIOX_API_KEY).toBe(SONIOX);
      expect(spec.env.XAI_API_KEY).toBe("");
      expect(spec.env.TEAMHUB_BASE_URL).toBe("http://teamhub.test");
      expect(spec.args.join(" ")).not.toContain(SONIOX);
    }
    expect(of("recorder")[0]!.spec.args).toContain("--recorder");
    // Each process gets its own free health port, not a fixed one.
    expect(spawned.map(({ spec }) => spec.env.VOICE_WORKER_PORT)).toEqual([
      "40001",
      "40002",
      "40003",
    ]);
    teamHub.keys = { soniox_api_key: SONIOX, xai_api_key: XAI };
    await service.reconcile();
    const oldLive = of("live")[0]!.child;
    expect(oldLive.kill).toHaveBeenCalledWith("SIGTERM");
    oldLive.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(of("live")).toHaveLength(2);
    expect(of("live")[1]!.spec.env).toMatchObject({
      XAI_API_KEY: XAI,
      SONIOX_API_KEY: SONIOX,
    });
    expect(of("live")[1]!.spec.args.join(" ")).not.toContain(XAI);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/soniox-key|xai-key/);
    await shutdown();
  });

  it("isolates the OpenAI worker and rotates only its key", async () => {
    const { spawned, teamHub, service, shutdown, of } = await harness({
      env: { OPENAI_LIVE_API_KEY: "inherited" },
      keys: { openai_api_key: "live-test" },
    });
    await service.reconcile();
    expect(spawned.map(({ worker }) => worker)).toEqual(["openai-live"]);
    const first = of("openai-live")[0]!;
    expect(first.spec.args).toContain("--openai-live");
    expect(first.spec.env.XAI_API_KEY).toBe("");
    expect(first.spec.env.OPENAI_LIVE_API_KEY).toBe("live-test");
    teamHub.keys = {
      soniox_api_key: SONIOX,
      xai_api_key: XAI,
      openai_api_key: "rotated",
    };
    await service.reconcile();
    expect(first.child.kill).toHaveBeenCalledWith("SIGTERM");
    first.child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(of("openai-live")[1]!.spec.env.OPENAI_LIVE_API_KEY).toBe("rotated");
    expect(of("openai-live")[1]!.spec.env.SONIOX_API_KEY).toBe("");
    expect(of("live")[0]!.spec.env.OPENAI_LIVE_API_KEY).toBe("");
    expect(of("live")[0]!.spec.env.XAI_API_KEY).toBe(XAI);
    expect(of("asr")[0]!.spec.env.OPENAI_LIVE_API_KEY).toBe("");
    expect(of("recorder")[0]!.spec.env.OPENAI_LIVE_API_KEY).toBe("");
    await shutdown();
  });

  it("never passes an inherited key to a worker", async () => {
    const { spawned, teamHub, service, shutdown, of } = await harness({
      env: { SONIOX_API_KEY: "inherited", XAI_API_KEY: "inherited" },
    });
    expect(spawned).toHaveLength(0);
    teamHub.keys = { xai_api_key: XAI };
    await service.reconcile();
    expect(spawned).toHaveLength(1);
    expect(of("live")[0]!.spec.env.SONIOX_API_KEY).toBe("");
    expect(of("live")[0]!.spec.env.XAI_API_KEY).toBe(XAI);
    await shutdown();
  });

  it("restarts nothing for unchanged keys and only the worker whose key changed", async () => {
    const { spawned, of, teamHub, service, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX, xai_api_key: XAI },
    });
    expect(spawned).toHaveLength(3);
    await service.reconcile();
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS);
    expect(spawned).toHaveLength(3);
    expect(
      spawned.every(({ child }) => child.kill.mock.calls.length === 0),
    ).toBe(true);
    teamHub.keys = { soniox_api_key: SONIOX, xai_api_key: "xai-key-2" };
    await service.reconcile();
    const oldLive = of("live")[0]!.child;
    expect(oldLive.kill).toHaveBeenCalledWith("SIGTERM");
    // The replacement waits for the old process to leave the port.
    expect(of("live")).toHaveLength(1);
    oldLive.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(of("live")).toHaveLength(2);
    expect(of("live")[1]!.spec.env.XAI_API_KEY).toBe("xai-key-2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(of("live")).toHaveLength(2);
    expect(of("asr")).toHaveLength(1);
    expect(of("recorder")).toHaveLength(1);
    await shutdown();
  });

  it("drains a worker whose key was removed and keeps it stopped after it exits", async () => {
    const { of, teamHub, service, shutdown, route } = await harness({
      keys: { xai_api_key: XAI },
    });
    teamHub.keys = {};
    await service.reconcile();
    const live = of("live")[0]!.child;
    expect(live.kill).toHaveBeenCalledWith("SIGTERM");
    live.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(of("live")).toHaveLength(1);
    const health = await route.fetch(new Request("http://x/voice/health"));
    expect(await health.json()).toEqual({ workers: [] });
    await shutdown();
  });

  it("does not start a second process while a worker is in restart backoff", async () => {
    const { of, teamHub, service, shutdown } = await harness({
      keys: { xai_api_key: XAI },
    });
    of("live")[0]!.child.emit("exit", 1, null);
    await service.reconcile();
    await vi.advanceTimersByTimeAsync(999);
    expect(of("live")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(of("live")).toHaveLength(2);
    // A key removed during backoff cancels the pending restart.
    of("live")[1]!.child.emit("exit", 1, null);
    teamHub.keys = {};
    await service.reconcile();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(of("live")).toHaveLength(2);
    await shutdown();
  });

  it("runs one reconcile at a time and coalesces overlapping triggers", async () => {
    const { of, teamHub, service, shutdown, route } = await harness();
    const token = serviceCredential("node-services-internal", environment);
    teamHub.hold = true;
    teamHub.keys = { soniox_api_key: SONIOX };
    const first = service.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    const callsBefore = teamHub.calls;
    const notified = route.fetch(
      new Request("http://x/v1/voice/workers:reconcile", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS);
    expect(teamHub.calls).toBe(callsBefore);
    teamHub.hold = false;
    teamHub.pending.splice(0).forEach((resolve) => resolve());
    await first;
    expect(await (await notified).json()).toEqual({ ready: true });
    // The two overlapping triggers ran exactly one follow-up reconcile.
    expect(teamHub.calls).toBe(callsBefore + 1);
    expect(of("asr")).toHaveLength(1);
    expect(of("recorder")).toHaveLength(1);
    await shutdown();
  });

  it.each(["network", 401, 503, "json"] as const)(
    "keeps current workers when TeamHub fails (%s)",
    async (failure) => {
      const { spawned, teamHub, service, shutdown, log } = await harness({
        keys: { soniox_api_key: SONIOX },
      });
      teamHub.failure = failure;
      teamHub.keys = {};
      await service.reconcile();
      expect(spawned).toHaveLength(3);
      expect(spawned.every(({ child }) => !child.kill.mock.calls.length)).toBe(
        true,
      );
      expect(log).toHaveBeenCalledWith(
        "warn",
        "voice.reconcile_failed",
        expect.objectContaining({ reason: expect.any(String) }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain(SONIOX);
      await shutdown();
    },
  );

  it("retries a failed startup reconcile on the poll", async () => {
    const { spawned, teamHub, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX },
      failure: "network",
    });
    expect(spawned).toHaveLength(0);
    teamHub.failure = undefined;
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS);
    expect(spawned).toHaveLength(3);
    await shutdown();
  });

  it("retries a failed startup reconcile with exponential backoff before the poll", async () => {
    const { spawned, of, teamHub, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX },
      failure: "network",
    });
    expect(teamHub.calls).toBe(1);
    expect(spawned).toHaveLength(0);

    // First retry fires at 1s and still fails, scheduling the next retry at +2s.
    await vi.advanceTimersByTimeAsync(VOICE_STARTUP_RECONCILE_BASE_MS - 1);
    expect(teamHub.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(teamHub.calls).toBe(2);
    expect(spawned).toHaveLength(0);

    // TeamHub recovers before the 2s retry; workers spawn promptly well before 60s.
    teamHub.failure = undefined;
    await vi.advanceTimersByTimeAsync(VOICE_STARTUP_RECONCILE_BASE_MS * 2 - 1);
    expect(teamHub.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(teamHub.calls).toBe(3);
    expect(of("asr")).toHaveLength(1);
    expect(of("recorder")).toHaveLength(1);

    // No further startup retry fires after initial reconcile succeeded.
    await vi.advanceTimersByTimeAsync(VOICE_STARTUP_RECONCILE_BASE_MS * 4);
    expect(teamHub.calls).toBe(3);
    await shutdown();
  });

  it("cancels a pending startup retry once an explicit reconcile succeeds", async () => {
    const { of, teamHub, service, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX },
      failure: "network",
    });
    expect(teamHub.calls).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    teamHub.failure = undefined;
    expect(await service.reconcile()).toBe(true);
    expect(teamHub.calls).toBe(2);
    expect(of("asr")).toHaveLength(1);
    expect(of("recorder")).toHaveLength(1);

    // Crossing the old 1s backoff deadline does not trigger another fetch.
    await vi.advanceTimersByTimeAsync(VOICE_STARTUP_RECONCILE_BASE_MS * 4);
    expect(teamHub.calls).toBe(2);
    await shutdown();
  });

  it("cancels a pending startup retry cleanly when stopped", async () => {
    const { teamHub, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX },
      failure: "network",
    });
    expect(teamHub.calls).toBe(1);

    await shutdown();
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS * 2);
    expect(teamHub.calls).toBe(1);
  });

  it("hands repeated startup failures over to the 60s poll once backoff reaches the poll interval", async () => {
    const { of, teamHub, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX },
      failure: "network",
    });
    expect(teamHub.calls).toBe(1);

    // Startup backoff retries at 1s, 2s, 4s, 8s, 16s (t=31s) and schedules 32s (t=63s).
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      const before = teamHub.calls;
      await vi.advanceTimersByTimeAsync(delay);
      expect(teamHub.calls).toBe(before + 1);
    }
    expect(teamHub.calls).toBe(6);

    // t=60s poll + t=63s final 32s startup retry both run; after that backoff >= 60s stops.
    await vi.advanceTimersByTimeAsync(33_000);
    expect(teamHub.calls).toBe(8);

    // From t=64s to t=180s, only the two 60s polls (t=120s and t=180s) fire.
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS * 2);
    expect(teamHub.calls).toBe(10);

    // Recovery after handing over to the poll still spawns workers on the next poll.
    teamHub.failure = undefined;
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS);
    expect(teamHub.calls).toBe(11);
    expect(of("asr")).toHaveLength(1);
    expect(of("recorder")).toHaveLength(1);
    await shutdown();
  });

  it("answers a reconcile once the wanted workers are registered", async () => {
    const { route, teamHub, health, shutdown, of, probed } = await harness({
      healthy: false,
    });
    teamHub.keys = { xai_api_key: XAI };
    let answer: unknown;
    const answered = Promise.resolve(route.fetch(reconcileRequest())).then(
      async (response) => {
        expect(response.status).toBe(200);
        answer = await response.json();
      },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(of("live")).toHaveLength(1);
    expect(answer).toBeUndefined();
    health.healthy = true;
    await vi.advanceTimersByTimeAsync(250);
    await answered;
    expect(answer).toEqual({ ready: true });
    // The probe asks the port the worker was started with.
    expect(new Set(probed)).toEqual(
      new Set([Number(of("live")[0]!.spec.env.VOICE_WORKER_PORT)]),
    );
    await shutdown();
  });

  it("waits for the replacement worker after a key change", async () => {
    const { route, teamHub, health, shutdown, of } = await harness({
      keys: { xai_api_key: XAI },
    });
    expect(of("live")).toHaveLength(1);
    teamHub.keys = { xai_api_key: "xai-key-2" };
    let answer: unknown;
    const answered = Promise.resolve(route.fetch(reconcileRequest())).then(
      async (response) => {
        answer = await response.json();
      },
    );
    // The draining worker still answers healthy; it must not count.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(of("live")[0]!.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(of("live")).toHaveLength(1);
    expect(answer).toBeUndefined();
    health.healthy = false;
    of("live")[0]!.child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(250);
    expect(of("live")).toHaveLength(2);
    expect(answer).toBeUndefined();
    health.healthy = true;
    await vi.advanceTimersByTimeAsync(250);
    await answered;
    expect(answer).toEqual({ ready: true });
    await shutdown();
  });

  it("answers not ready when the workers miss the wait", async () => {
    const { route, teamHub, shutdown } = await harness({ healthy: false });
    teamHub.keys = { soniox_api_key: SONIOX };
    let answer: unknown;
    const answered = Promise.resolve(route.fetch(reconcileRequest())).then(
      async (response) => {
        answer = await response.json();
      },
    );
    await vi.advanceTimersByTimeAsync(VOICE_READY_WAIT_MS - 1_000);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await answered;
    expect(answer).toEqual({ ready: false });
    await shutdown();
  });

  it("answers ready at once when no key wants a worker", async () => {
    const { route, shutdown } = await harness({ healthy: false });
    const response = await route.fetch(reconcileRequest());
    expect(await response.json()).toEqual({ ready: true });
    await shutdown();
  });

  it("answers not ready when TeamHub's keys cannot be read", async () => {
    const { route, teamHub, shutdown, log } = await harness({
      keys: { soniox_api_key: SONIOX },
    });
    teamHub.failure = 503;
    const response = await route.fetch(reconcileRequest());
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ ready: false });
    expect(body).not.toContain(SONIOX);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SONIOX);
    await shutdown();
  });

  it("ends the readiness wait when the service stops", async () => {
    const { route, teamHub, shutdown } = await harness({ healthy: false });
    teamHub.keys = { xai_api_key: XAI };
    let answer: unknown;
    const answered = Promise.resolve(route.fetch(reconcileRequest())).then(
      async (response) => {
        answer = await response.json();
      },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answer).toBeUndefined();
    await shutdown();
    await answered;
    expect(answer).toEqual({ ready: false });
  });

  it("authenticates the reconcile route", async () => {
    const { route, teamHub, shutdown } = await harness();
    const calls = teamHub.calls;
    for (const authorization of [undefined, "Bearer wrong"]) {
      const response = await route.fetch(
        new Request("http://x/v1/voice/workers:reconcile", {
          method: "POST",
          ...(authorization ? { headers: { authorization } } : {}),
        }),
      );
      expect(response.status).toBe(401);
      expect((await response.json()).error.code).toBe("UNAUTHENTICATED");
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(teamHub.calls).toBe(calls);
    await shutdown();
  });

  it("answers 404 for unknown subpaths under mounted voice prefixes", async () => {
    const { route, teamHub, shutdown } = await harness();
    const calls = teamHub.calls;
    for (const url of [
      "http://x/voice/health/extra",
      "http://x/voice/health/",
      "http://x/v1/voice/workers:reconcile/extra",
    ]) {
      const response = await route.fetch(new Request(url));
      expect(response.status).toBe(404);
    }
    const postSubpath = await route.fetch(
      new Request("http://x/v1/voice/workers:reconcile/extra", {
        method: "POST",
        headers: {
          authorization: `Bearer ${serviceCredential("node-services-internal", environment)}`,
        },
      }),
    );
    expect(postSubpath.status).toBe(404);
    expect(teamHub.calls).toBe(calls);
    const health = await route.fetch(new Request("http://x/voice/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ workers: [] });
    await shutdown();
  });

  it("rejects boundary and subpath mismatches through HttpHost while keeping /voice/health", async () => {
    const host = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const children: Worker[] = [];
    let nextPort = 41_000;
    const service = await startVoiceService({
      logger: { log: vi.fn() } as unknown as JsonLogger,
      http: host,
      environment,
      fetch: vi.fn(async () => Response.json({})),
      installModels: async () => undefined,
      probeWorker: async () => true,
      allocatePort: async () => nextPort++,
      spawnWorker: () => {
        const child = new Worker();
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });
    host.finishStartup();
    try {
      const health = await fetch(`${host.url}/voice/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ workers: [] });
      for (const path of [
        "/voice/healthzz",
        "/voice/health/extra",
        "/v1/voice/workers:reconcile/extra",
      ]) {
        const response = await fetch(`${host.url}${path}`);
        expect(response.status).toBe(404);
      }
      const postSubpath = await fetch(
        `${host.url}/v1/voice/workers:reconcile/extra`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${serviceCredential("node-services-internal", environment)}`,
          },
        },
      );
      expect(postSubpath.status).toBe(404);
    } finally {
      const stopped = service.stop();
      for (const child of children) child.emit("exit", 0, null);
      await stopped;
      await host.close();
    }
  });

  it("restarts only the failed worker and drains all media before returning", async () => {
    const { of, service, unmount, teamHub, bridges } = await harness({
      keys: { soniox_api_key: SONIOX, xai_api_key: XAI },
    });
    of("live")[0]!.child.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(of("live")).toHaveLength(2);
    expect(of("recorder")).toHaveLength(1);
    expect(of("asr")).toHaveLength(1);
    let drained = false;
    const stopping = service.stop().then(() => {
      drained = true;
    });
    for (const worker of ["asr", "recorder", "live"] as const)
      expect(of(worker).at(-1)!.child.kill).toHaveBeenCalledWith("SIGTERM");
    of("live").at(-1)!.child.emit("exit", 0, null);
    of("asr")[0]!.child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(2000);
    expect(drained).toBe(false);
    of("recorder")[0]!.child.emit("exit", 0, null);
    bridges[0]!.child.emit("exit", 0, null);
    await stopping;
    const calls = teamHub.calls;
    await vi.advanceTimersByTimeAsync(VOICE_RECONCILE_POLL_MS * 2);
    expect(of("live")).toHaveLength(2);
    expect(teamHub.calls).toBe(calls);
    expect(unmount).toHaveBeenCalledOnce();
  });

  it("starts asr, recorder, and cascaded live workers when local_asr_enabled is true without SONIOX_API_KEY", async () => {
    const { spawned, of, teamHub, service, shutdown, route } = await harness();
    teamHub.keys = {
      local_asr_enabled: true,
      local_asr_url: "http://127.0.0.1:18771",
    };
    await service.reconcile();
    expect(spawned.map(({ worker }) => worker)).toEqual([
      "asr",
      "recorder",
      "live",
    ]);
    expect(of("asr")[0]!.spec.env).toMatchObject({
      SONIOX_API_KEY: "",
      XAI_API_KEY: "",
      VOICE_LOCAL_ASR_URL: "http://127.0.0.1:18771",
      NODE_SERVICES_INTERNAL_URL: "http://127.0.0.1:4319",
      NODE_SERVICES_INTERNAL_TOKEN: serviceCredential(
        "node-services-internal",
        environment,
      ),
    });
    expect(of("asr")[0]!.spec.env).not.toHaveProperty(
      "VOICE_LOCAL_ASR_ENABLED",
    );
    expect(of("recorder")[0]!.spec.env).toMatchObject({
      SONIOX_API_KEY: "",
      XAI_API_KEY: "",
    });
    expect(of("live")).toHaveLength(1);
    expect(of("live")[0]!.spec.env).toMatchObject({
      SONIOX_API_KEY: "",
      XAI_API_KEY: "",
      VOICE_LOCAL_ASR_URL: "http://127.0.0.1:18771",
      NODE_SERVICES_INTERNAL_URL: "http://127.0.0.1:4319",
      NODE_SERVICES_INTERNAL_TOKEN: serviceCredential(
        "node-services-internal",
        environment,
      ),
    });
    const health = await route.fetch(new Request("http://x/voice/health"));
    expect(await health.json()).toEqual({
      workers: ["asr", "recorder", "live"],
    });

    // Turning off local_asr_enabled without Soniox drains all three workers.
    teamHub.keys = { local_asr_enabled: false };
    await service.reconcile();
    expect(of("asr")[0]!.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(of("recorder")[0]!.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(of("live")[0]!.child.kill).toHaveBeenCalledWith("SIGTERM");
    await shutdown();
  });

  it("does not restart asr or recorder when local_asr_enabled flips while SONIOX_API_KEY is set", async () => {
    const { spawned, of, teamHub, service, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX, local_asr_enabled: false },
    });
    expect(spawned.map(({ worker }) => worker)).toEqual([
      "asr",
      "recorder",
      "live",
    ]);

    teamHub.keys = { soniox_api_key: SONIOX, local_asr_enabled: true };
    await service.reconcile();
    teamHub.keys = { soniox_api_key: SONIOX, local_asr_enabled: false };
    await service.reconcile();

    expect(of("asr")).toHaveLength(1);
    expect(of("recorder")).toHaveLength(1);
    expect(of("asr")[0]!.child.kill).not.toHaveBeenCalled();
    expect(of("recorder")[0]!.child.kill).not.toHaveBeenCalled();

    // Changing local_asr_url replaces only asr and leaves recorder running.
    teamHub.keys = {
      soniox_api_key: SONIOX,
      local_asr_enabled: true,
      local_asr_url: "http://127.0.0.1:18771",
    };
    await service.reconcile();
    expect(of("asr")[0]!.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(of("recorder")[0]!.child.kill).not.toHaveBeenCalled();
    of("asr")[0]!.child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(of("asr")).toHaveLength(2);
    expect(of("asr")[1]!.spec.env.VOICE_LOCAL_ASR_URL).toBe(
      "http://127.0.0.1:18771",
    );
    expect(of("recorder")).toHaveLength(1);
    await shutdown();
  });

  it("sends IPC linger.drain on Windows when the worker IPC channel is connected", async () => {
    const { of, teamHub, service, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX },
    });
    const asrChild = of("asr")[0]!.child as Worker & {
      connected?: boolean;
      send?: ReturnType<typeof vi.fn>;
    };
    const send = vi.fn(() => true);
    asrChild.connected = true;
    asrChild.send = send;

    teamHub.keys = {};
    await service.reconcile();
    if (process.platform === "win32") {
      expect(send).toHaveBeenCalledWith({ type: "linger.drain" });
      expect(asrChild.kill).not.toHaveBeenCalledWith("SIGTERM");
    } else {
      expect(asrChild.kill).toHaveBeenCalledWith("SIGTERM");
    }
    await shutdown();
  });

  it("strips HTTP_PROXY and ALL_PROXY (any casing) for all four workers on loopback LIVEKIT_URL while keeping HTTPS_PROXY and NO_PROXY", async () => {
    const { of, bridges, shutdown } = await harness({
      keys: { soniox_api_key: SONIOX, xai_api_key: XAI },
      env: {
        LIVEKIT_URL: "ws://127.0.0.1:17880",
        HTTP_PROXY: "http://127.0.0.1:7897",
        http_proxy: "http://127.0.0.1:7897",
        Http_Proxy: "http://127.0.0.1:7897",
        ALL_PROXY: "socks5://127.0.0.1:7897",
        all_proxy: "http://127.0.0.1:7897",
        All_Proxy: "http://127.0.0.1:7897",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        https_proxy: "http://127.0.0.1:7898",
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "example.com",
      },
    });
    const specs = [
      of("asr")[0]!.spec,
      of("recorder")[0]!.spec,
      of("live")[0]!.spec,
      bridges[0]!.spec,
    ];
    for (const spec of specs) {
      expect(spec.env).not.toHaveProperty("HTTP_PROXY");
      expect(spec.env).not.toHaveProperty("http_proxy");
      expect(spec.env).not.toHaveProperty("Http_Proxy");
      expect(spec.env).not.toHaveProperty("ALL_PROXY");
      expect(spec.env).not.toHaveProperty("all_proxy");
      expect(spec.env).not.toHaveProperty("All_Proxy");
      expect(spec.env).toMatchObject({
        LIVEKIT_URL: "ws://127.0.0.1:17880",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        https_proxy: "http://127.0.0.1:7898",
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "example.com",
      });
    }
    await shutdown();
  });

  it.each(["wss://livekit.example.com", "ws://livekit:7880", undefined])(
    "preserves HTTP_PROXY and ALL_PROXY for non-loopback or missing LIVEKIT_URL (%s)",
    async (livekitUrl) => {
      const { of, bridges, shutdown } = await harness({
        keys: { soniox_api_key: SONIOX, xai_api_key: XAI },
        env: {
          ...(livekitUrl ? { LIVEKIT_URL: livekitUrl } : {}),
          HTTP_PROXY: "http://proxy.internal:8080",
          http_proxy: "http://proxy.internal:8080",
          ALL_PROXY: "socks5://proxy.internal:1080",
          all_proxy: "socks5://proxy.internal:1080",
          HTTPS_PROXY: "http://proxy.internal:8080",
          NO_PROXY: "localhost,127.0.0.1",
        },
      });
      const specs = [
        of("asr")[0]!.spec,
        of("recorder")[0]!.spec,
        of("live")[0]!.spec,
        bridges[0]!.spec,
      ];
      for (const spec of specs) {
        expect(spec.env).toMatchObject({
          HTTP_PROXY: "http://proxy.internal:8080",
          http_proxy: "http://proxy.internal:8080",
          ALL_PROXY: "socks5://proxy.internal:1080",
          all_proxy: "socks5://proxy.internal:1080",
          HTTPS_PROXY: "http://proxy.internal:8080",
          NO_PROXY: "localhost,127.0.0.1",
        });
      }
      await shutdown();
    },
  );

  it("keeps readiness ready while voice model packages download, without bypassing reconcile readiness", async () => {
    let installed = false;
    let finishInstall!: () => void;
    const installModels = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishInstall = () => {
            installed = true;
            resolve();
          };
        }),
    );
    const { spawned, route, health, shutdown } = await harness({
      keys: { local_asr_enabled: true },
      healthy: false,
      modelsInstalled: () => installed,
      installModels,
    });

    expect(installModels).toHaveBeenCalledTimes(1);
    expect(spawned).toHaveLength(0);
    expect(await route.readiness!()).toEqual({ ready: true });

    let reconcileAnswer: unknown;
    const pendingReconcile = Promise.resolve(
      route.fetch(reconcileRequest()),
    ).then(async (response) => {
      reconcileAnswer = await response.json();
    });
    await vi.advanceTimersByTimeAsync(VOICE_READY_WAIT_MS);
    await pendingReconcile;
    expect(reconcileAnswer).toEqual({ ready: false });
    expect(await route.readiness!()).toEqual({ ready: true });

    finishInstall();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned.map(({ worker }) => worker)).toEqual([
      "asr",
      "recorder",
      "live",
    ]);
    expect(await route.readiness!()).toEqual({
      ready: false,
      reason: "voice_worker_reconnecting",
    });

    health.healthy = true;
    expect(await route.readiness!()).toEqual({ ready: true });
    const afterInstall = await route.fetch(reconcileRequest());
    expect(await afterInstall.json()).toEqual({ ready: true });
    await shutdown();
  });

  it("keeps /readyz returning 200 across failed voice model downloads and starts workers after retry succeeds", async () => {
    let installed = false;
    let shouldFail = true;
    const installModels = vi.fn(async () => {
      if (shouldFail) throw new Error("registry unreachable");
      installed = true;
    });
    const { spawned, route, shutdown, log } = await harness({
      keys: { local_asr_enabled: true },
      modelsInstalled: () => installed,
      installModels,
    });

    expect(spawned).toHaveLength(0);
    expect(await route.readiness!()).toEqual({ ready: true });
    expect(log).toHaveBeenCalledWith(
      "warn",
      "voice.model_install_failed",
      expect.objectContaining({ error: expect.any(Error) }),
    );

    await vi.advanceTimersByTimeAsync(500);
    expect(spawned).toHaveLength(0);
    expect(await route.readiness!()).toEqual({ ready: true });

    shouldFail = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(spawned.map(({ worker }) => worker)).toEqual([
      "asr",
      "recorder",
      "live",
    ]);
    expect(await route.readiness!()).toEqual({ ready: true });
    await shutdown();
  });

  it("answers HTTP 200 on HttpHost /readyz while voice model packages are not installed", async () => {
    const host = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const children: Worker[] = [];
    let nextPort = 42_000;
    const neverInstalled = new Promise<void>(() => {});
    const service = await startVoiceService({
      logger: { log: vi.fn() } as unknown as JsonLogger,
      http: host,
      environment,
      fetch: vi.fn(async () => Response.json({ local_asr_enabled: true })),
      modelsInstalled: () => false,
      installModels: () => neverInstalled,
      probeWorker: async () => false,
      allocatePort: async () => nextPort++,
      spawnWorker: () => {
        const child = new Worker();
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });
    host.finishStartup();
    try {
      await service.reconcile();
      const readyz = await fetch(`${host.url}/readyz`);
      expect(readyz.status).toBe(200);
      expect(await readyz.json()).toEqual({ status: "ok" });
    } finally {
      const stopped = service.stop();
      for (const child of children) child.emit("exit", 0, null);
      await stopped;
      await host.close();
    }
  });

  it("backs off instead of spinning when installModels resolves without installing the package", async () => {
    const installModels = vi.fn(async () => undefined);
    const { spawned, route, shutdown } = await harness({
      keys: { xai_api_key: XAI },
      modelsInstalled: () => false,
      installModels,
    });

    expect(spawned).toHaveLength(0);
    // One eager startup prefetch plus one worker-start attempt before backoff.
    expect(installModels).toHaveBeenCalledTimes(2);
    expect(await route.readiness!()).toEqual({ ready: true });

    await vi.advanceTimersByTimeAsync(999);
    expect(installModels).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(installModels).toHaveBeenCalledTimes(3);
    expect(spawned).toHaveLength(0);
    await shutdown();
  });
});
