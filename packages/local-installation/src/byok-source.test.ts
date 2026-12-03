import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkByokEndpoint,
  isAllowedByokUrl,
  listByokModels,
  managedPiAgentDirectory,
  mountSavedByokSource,
  prepareByokNativeRuntime,
  prepareByokRuntime,
  applyNativeSource,
  readByokEnvironment,
  validateByokConfiguration,
} from "./byok-source.js";
import { atomicPrivate, privateDirectory } from "./instance.js";
import type { prepareRuntime } from "./managed-runtimes.js";
import { restoreByokSource, withLocalModelsLock } from "./local-models.js";

const tempDirs: string[] = [];

async function makeHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-byok-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("isAllowedByokUrl", () => {
  it("allows HTTPS and private LAN/loopback HTTP endpoints", () => {
    expect(isAllowedByokUrl("https://api.openai.com/v1/")).toBe(true);
    expect(isAllowedByokUrl("https://224.models.example/v1")).toBe(true);
    expect(isAllowedByokUrl("https://0.models.example/v1")).toBe(true);
    expect(isAllowedByokUrl("https://169.254.example.com/v1")).toBe(true);
    expect(isAllowedByokUrl("http://127.0.0.1:8000/v1")).toBe(true);
    expect(isAllowedByokUrl("http://192.168.10.117:8080/v1")).toBe(true);
    expect(isAllowedByokUrl("http://100.88.1.5:11434/v1")).toBe(true);
    expect(
      validateByokConfiguration({
        baseUrl: "https://api.openai.com/",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        modelId: "gpt-5.4",
      }).baseUrl,
    ).toBe("https://api.openai.com");
  });

  it("accepts an empty path or endpoint and refuses one that could leave the base URL", () => {
    const base = {
      baseUrl: "https://gw.example.com/full",
      path: "",
      endpoint: "",
      protocol: "anthropic",
      modelId: "m",
    };
    expect(validateByokConfiguration(base)).toMatchObject({
      path: "",
      endpoint: "",
    });
    for (const bad of [
      { path: "v1" },
      { path: "/v1/" },
      { endpoint: "//evil.example.com/x" },
      { endpoint: "/chat?key=1" },
      { protocol: "gemini" },
    ])
      expect(() => validateByokConfiguration({ ...base, ...bad })).toThrow();
  });

  it("blocks link-local metadata, public HTTP, IPv6 IMDS/bypass, and URL credentials", () => {
    expect(isAllowedByokUrl("http://169.254.169.254/latest/meta-data")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://100.100.100.200/latest/meta-data")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://[fd00:ec2::254]/latest/meta-data")).toBe(
      false,
    );
    expect(isAllowedByokUrl("https://[fd00:ec2::254]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[::ffff:169.254.169.254]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[::ffff:100.100.100.200]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[fe80::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[ff02::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[2001:db8::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://0.0.0.0:8000/v1")).toBe(false);
    expect(isAllowedByokUrl("https://0.0.0.0/v1")).toBe(false);
    expect(isAllowedByokUrl("https://224.0.0.1/v1")).toBe(false);
    expect(isAllowedByokUrl("http://224.models.example/v1")).toBe(false);
    expect(isAllowedByokUrl("http://255.255.255.255/v1")).toBe(false);
    expect(isAllowedByokUrl("https://metadata.google.internal/v1")).toBe(false);
    expect(isAllowedByokUrl("https://metadata.goog/v1")).toBe(false);
    expect(isAllowedByokUrl("https://instance-data.ec2.internal/v1")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://api.example.com/v1")).toBe(false);
    expect(isAllowedByokUrl("https://user@api.example.com/v1")).toBe(false);
    expect(isAllowedByokUrl("https://api.example.com/v1?foo=bar")).toBe(false);
    expect(isAllowedByokUrl("https://api.example.com/v1#frag")).toBe(false);
    expect(isAllowedByokUrl("https://[2001:db8::1]/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[::1]:11434/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[fd12:3456:789a::1]:11434/v1")).toBe(true);
  });
});

describe("BYOK daemon model-source integration", () => {
  it("passes BYOK secrets over stdin to daemon model-source check and never in argv", async () => {
    const home = await makeHome();
    const calls: { args: string[]; input?: string }[] = [];
    const runDaemon = vi.fn(
      async (args: string[], options: { input?: string } = {}) => {
        calls.push({ args, input: options.input });
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            protocol: "openai-responses",
            url: "https://api.example.com/v1/responses",
            model_id: "gpt-5.4",
            context_window: 200_000,
          }),
          stderr: "",
        };
      },
    );
    const report = await checkByokEndpoint(
      home,
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        apiKey: "sk-private-secret",
        modelId: "gpt-5.4",
        runtime: "codex",
      },
      new AbortController().signal,
      { runDaemon },
    );
    expect(report).toEqual({
      ok: true,
      protocol: "openai-responses",
      url: "https://api.example.com/v1/responses",
      modelId: "gpt-5.4",
      contextWindow: 200_000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["check", "--config-stdin", "--json"]);
    expect(calls[0]!.args.join(" ")).not.toContain("sk-private-secret");
    expect(JSON.parse(calls[0]!.input!)).toEqual({
      baseUrl: "https://api.example.com",
      path: "/v1",
      endpoint: "/responses",
      protocol: "openai-responses",
      apiKey: "sk-private-secret",
      modelId: "gpt-5.4",
    });
  });

  it("fails explicitly when the daemon executable is unavailable for check or models", async () => {
    const home = await makeHome();
    await expect(
      checkByokEndpoint(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          modelId: "gpt-4o",
        },
        new AbortController().signal,
        { runDaemon: async () => null },
      ),
    ).rejects.toMatchObject({ code: "BYOK_CHECK_FAILED" });
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        { runDaemon: async () => null },
      ),
    ).rejects.toMatchObject({ code: "BYOK_MODELS_FAILED" });
  });

  it("lists models at the endpoint's model address with the key on stdin", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const listing = await listByokModels(
      await makeHome(),
      {
        baseUrl: "https://open.bigmodel.cn",
        path: "/api/paas/v4",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-list-secret",
      },
      new AbortController().signal,
      {
        runDaemon: async (args, options = {}) => {
          calls.push({ args, input: options.input });
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              url: "https://open.bigmodel.cn/api/paas/v4/models",
              models: [
                { id: "glm-4.6", name: "GLM 4.6", context_window: 131_072 },
                { id: "glm-4.5", name: null, context_window: null },
              ],
            }),
            stderr: "",
          };
        },
      },
    );
    expect(listing).toEqual({
      url: "https://open.bigmodel.cn/api/paas/v4/models",
      models: [
        { id: "glm-4.6", name: "GLM 4.6", contextWindow: 131_072 },
        { id: "glm-4.5" },
      ],
    });
    expect(calls[0]!.args).toEqual(["models", "--config-stdin", "--json"]);
    expect(JSON.parse(calls[0]!.input!)).toMatchObject({
      path: "/api/paas/v4",
      apiKey: "sk-list-secret",
    });

    await expect(
      listByokModels(
        await makeHome(),
        {
          baseUrl: "https://open.bigmodel.cn",
          path: "/api/paas/v4",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        {
          runDaemon: async () => ({
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              code: "BYOK_NOT_FOUND",
              message:
                "https://open.bigmodel.cn/api/paas/v4/models returned HTTP 404.",
            }),
            stderr: "",
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "BYOK_NOT_FOUND" });
  });

  it("configures direct-Pi BYOK even when native runtime lacks vendor OAuth", async () => {
    const home = await makeHome();
    const calls: string[][] = [];
    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.anthropic.com",
        path: "/v1",
        endpoint: "/messages",
        protocol: "anthropic",
        apiKey: "sk-ant-test",
        modelId: "claude-sonnet-4-6",
        runtime: "claude",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative: async () => ({
          code: 1,
          state: "waiting_user",
          message: "Login required",
          details: { code: "RUNTIME_AUTH_REQUIRED" },
        }),
        runDaemon: async (args) => {
          calls.push(args);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true }),
            stderr: "",
          };
        },
      },
    );
    expect(outcome.code).toBe(0);
    expect(outcome.state).toBe("ready");
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "apply",
        "--mode",
        "byok",
        "--runtime",
        "pi",
        "--config-stdin",
        "--json",
      ]),
    );
  });

  it("sets a subscription source through daemon model-source without touching localmodels", async () => {
    const home = await makeHome();
    const calls: string[][] = [];
    const outcome = await applyNativeSource(
      home,
      "subscription",
      "codex",
      { signal: new AbortController().signal },
      {
        runDaemon: async (args) => {
          calls.push(args);
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    expect(outcome).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      "apply",
      "--state-dir",
      path.join(home, "runtime", "localmodels", "state"),
      "--mode",
      "subscription",
      "--runtime",
      "codex",
      "--json",
    ]);
    expect(calls[0]).not.toContain("--config-stdin");
    expect(await readByokEnvironment(home)).toBeUndefined();
  });

  it("reports what daemon model-source refused when setting a source", async () => {
    const calls: string[][] = [];
    const stdout = [
      '{"kind":"stage","stage":"runtime","state":"running"}',
      JSON.stringify(
        {
          code: "MODEL_UNKNOWN",
          message: "No model is loaded.",
        },
        null,
        1,
      ),
    ].join("\n");
    const outcome = await applyNativeSource(
      await makeHome(),
      "local",
      "pi",
      { signal: new AbortController().signal, model: "qwen3.8-27b:UD-Q4_K_M" },
      {
        runDaemon: async (args) => {
          calls.push(args);
          return {
            code: 2,
            stdout,
            stderr: "",
          };
        },
      },
    );
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "apply",
        "--mode",
        "local",
        "--runtime",
        "pi",
        "--model",
        "qwen3.8-27b:UD-Q4_K_M",
        "--json",
      ]),
    );
    expect(outcome).toEqual({
      code: 1,
      state: "failed",
      message: "No model is loaded.",
      details: { code: "MODEL_UNKNOWN" },
    });
  });

  it("reads the runtime environment overrides recorded in model-source.json", async () => {
    const home = await makeHome();
    const state = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(state);
    await atomicPrivate(
      path.join(state, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "byok",
        runtime: "pi",
        runtime_model: "localmodels-byok/vendor",
        model_label: "vendor/model",
        gateway_url: null,
        environment: { PI_CODING_AGENT_DIR: "/abs/pi", OTHER: "/ignored" },
      }),
    );
    expect(await readByokEnvironment(home)).toEqual({
      mode: "byok",
      runtime: "pi",
      runtimeModel: "localmodels-byok/vendor",
      environment: { PI_CODING_AGENT_DIR: "/abs/pi" },
      gatewayUrl: undefined,
    });
  });

  async function mountWithHeartbeat(settle: "resolve" | "reject") {
    const home = await makeHome();
    const events: { kind: string; stage?: string; message: string }[] = [];
    let resolveApply!: (value: {
      code: number;
      stdout: string;
      stderr: string;
    }) => void;
    let rejectApply!: (error: Error) => void;
    let markApplyStarted!: () => void;
    const applyStarted = new Promise<void>((resolve) => {
      markApplyStarted = resolve;
    });
    const promise = prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        modelId: "gpt-4o",
        runtime: "codex",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
      {
        prepareNative: async () => ({
          code: 0,
          state: "ready",
          message: "ok",
        }),
        runDaemon: () =>
          new Promise((resolve, reject) => {
            resolveApply = resolve;
            rejectApply = reject;
            markApplyStarted();
          }),
      },
    );
    await applyStarted;
    await vi.advanceTimersByTimeAsync(9_900);
    const beforeTen = events.length;
    await vi.advanceTimersByTimeAsync(200);
    const heartbeats = events.slice(beforeTen);
    if (settle === "resolve")
      resolveApply({ code: 0, stdout: "{}", stderr: "" });
    else rejectApply(new Error("daemon crashed"));
    const outcome = await promise.catch((error: Error) => error);
    return { events, beforeTen, heartbeats, outcome };
  }

  it("logs elapsed progress every 10s while configuring the BYOK profile", async () => {
    vi.useFakeTimers();
    try {
      const { events, beforeTen, heartbeats, outcome } =
        await mountWithHeartbeat("resolve");
      expect(outcome).toMatchObject({ state: "ready" });
      const stages = events.slice(0, beforeTen);
      expect(stages).toEqual([
        expect.objectContaining({
          kind: "stage",
          message: expect.stringMatching(/^Configuring direct BYOK profile/),
        }),
      ]);
      expect(heartbeats).toEqual([
        {
          kind: "log",
          stage: "runtime",
          message: "Configuring BYOK endpoint (10s elapsed).\n",
        },
      ]);
      const count = events.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events.length).toBe(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the BYOK heartbeat when the mount rejects", async () => {
    vi.useFakeTimers();
    try {
      const { events, heartbeats, outcome } =
        await mountWithHeartbeat("reject");
      expect(outcome).toBeInstanceOf(Error);
      expect(heartbeats.map((event) => event.kind)).toEqual(["log"]);
      const count = events.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events.length).toBe(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs separate elapsed timings for runtime preparation and BYOK profile setup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const home = await makeHome();
      const events: { kind: string; stage?: string; message: string }[] = [];
      const outcome = await prepareByokRuntime(
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          modelId: "gpt-4o",
          runtime: "codex",
        },
        {
          home,
          signal: new AbortController().signal,
          onEvent: (event) => events.push(event),
        },
        {
          prepareNative: async () => {
            vi.advanceTimersByTime(1_300);
            return { code: 0, state: "ready", message: "ok" };
          },
          runDaemon: async () => {
            vi.advanceTimersByTime(2_700);
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      );
      expect(outcome).toMatchObject({ code: 0, state: "ready" });
      expect(events).toContainEqual({
        kind: "log",
        stage: "runtime",
        message: "BYOK preparation timings (s): runtime 1.3, profile 2.7.\n",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

async function writeSource(home: string, source: unknown): Promise<void> {
  const state = path.join(home, "runtime", "localmodels", "state");
  await privateDirectory(state);
  await atomicPrivate(
    path.join(state, "model-source.json"),
    typeof source === "string" ? source : JSON.stringify(source),
  );
}

function byokSource(gatewayUrl: string | null = "http://127.0.0.1:18480") {
  return {
    schema: "localmodels.model-source/v1",
    mode: "byok",
    runtime: "pi",
    runtime_model: "localmodels-byok",
    model_label: "vendor/model",
    gateway_url: gatewayUrl,
    environment: {},
  };
}

describe("prepareByokNativeRuntime", () => {
  it("forwards the cold-resume options only when given", async () => {
    const prepareNative = vi.fn<typeof prepareRuntime>(async () => ({
      code: 0,
      state: "ready",
      message: "ok",
    }));
    const base = {
      home: "/home",
      signal: new AbortController().signal,
      onEvent: () => {},
    };
    const onDescriptor = vi.fn();
    await prepareByokNativeRuntime(
      "pi",
      { ...base, reuseInstalled: true, onDescriptor },
      { prepareNative },
    );
    expect(prepareNative.mock.calls[0]?.[1]).toMatchObject({
      reuseInstalled: true,
      onDescriptor,
    });
    await prepareByokNativeRuntime("pi", base, { prepareNative });
    expect(prepareNative.mock.calls[1]?.[1]).not.toHaveProperty(
      "reuseInstalled",
    );
    expect(prepareNative.mock.calls[1]?.[1]).not.toHaveProperty("onDescriptor");
    expect(prepareNative.mock.calls[1]?.[1]).toMatchObject({
      skipHarnessWhenBundledPiMatches: true,
    });
  });

  it("enables bundled Pi fast-bind for pi and configures BYOK through daemon without Python", async () => {
    const prepareNative = vi.fn<typeof prepareRuntime>(async () => ({
      code: 0,
      state: "ready",
      message: "ok",
    }));
    const base = {
      home: await makeHome(),
      signal: new AbortController().signal,
      onEvent: () => {},
    };
    await prepareByokNativeRuntime("pi", base, { prepareNative });
    await prepareByokNativeRuntime("claude", base, { prepareNative });
    await prepareByokNativeRuntime("codex", base, { prepareNative });
    expect(
      prepareNative.mock.calls.map(([runtime, opts]) => [
        runtime,
        opts.skipHarnessWhenBundledPiMatches,
      ]),
    ).toEqual([
      ["pi", true],
      ["claude", false],
      ["codex", false],
    ]);

    const home = await makeHome();
    const isolatedUserHome = path.join(home, "user-home");
    const bundledBin = path.join(home, "bundled-pi", "bin");
    const bundledExe = path.join(
      bundledBin,
      process.platform === "win32" ? "pi.exe" : "pi",
    );
    await fs.mkdir(isolatedUserHome, { recursive: true });
    await fs.mkdir(bundledBin, { recursive: true });
    await fs.writeFile(bundledExe, "#!/bin/sh\n", { mode: 0o755 });

    const calls: string[][] = [];
    const runDaemon = vi.fn(async (args: string[]) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    });
    const probeRuntimes = vi.fn();
    const descriptors: unknown[] = [];

    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
        env: {
          HOME: isolatedUserHome,
          USERPROFILE: isolatedUserHome,
          APPDATA: "",
          PATH: "",
          SIMPLEX_PI_PATH: "",
          LINGER_PI_PATH: "",
        },
        onDescriptor: (descriptor) => descriptors.push(descriptor),
      },
      {
        runDaemon,
        probeRuntimes,
        run: async () => ({ code: 0, stdout: "1.5.2\n", stderr: "" }),
        resolveBundledPi: async () => ({
          binDir: bundledBin,
          executable: bundledExe,
          version: "1.5.2",
        }),
      },
    );

    expect(outcome).toMatchObject({ code: 0, state: "ready" });
    expect(probeRuntimes).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "apply",
        "--mode",
        "byok",
        "--runtime",
        "pi",
        "--config-stdin",
        "--json",
      ]),
    );
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({
      runtime: "pi",
      installed: true,
      version: "1.5.2",
    });
  });
});

describe("restoreByokSource", () => {
  const ok = async () => ({ code: 0, stdout: "{}", stderr: "" });

  it("is a no-op for direct-Pi BYOK state without spawning any process", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource(null));
    const runDaemon = vi.fn(ok);
    await expect(
      restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    expect(runDaemon).not.toHaveBeenCalled();
  });

  it("is a no-op for custom-path direct-Pi BYOK pointing at pi-home even when gateway_url is set", async () => {
    const home = await makeHome();
    const piDir = managedPiAgentDirectory(home);
    await writeSource(home, {
      ...byokSource("http://127.0.0.1:43120"),
      environment: { PI_CODING_AGENT_DIR: piDir },
    });
    const runDaemon = vi.fn(ok);
    await expect(
      restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    await expect(
      mountSavedByokSource(
        home,
        {
          runtime: "pi",
          gatewayUrl: "http://127.0.0.1:43120",
          environment: { PI_CODING_AGENT_DIR: piDir },
        },
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    expect(runDaemon).not.toHaveBeenCalled();
  });

  it("migrates legacy Bifrost BYOK pointing at byok-home even when runtime is pi", async () => {
    const home = await makeHome();
    await writeSource(home, {
      ...byokSource("http://127.0.0.1:18480"),
      environment: {
        PI_CODING_AGENT_DIR: path.join(
          home,
          "runtime",
          "localmodels",
          "state",
          "byok-home",
          ".pi",
          "agent",
        ),
      },
    });
    const runDaemon = vi.fn(ok);
    await expect(
      restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    expect(runDaemon).toHaveBeenCalledTimes(1);
    const [args] = runDaemon.mock.calls[0] as unknown as [string[]];
    expect(args).toEqual(
      expect.arrayContaining(["apply", "--mode", "byok", "--runtime", "pi"]),
    );
  });

  it("migrates a legacy Bifrost BYOK source to direct Pi through daemon without probing the old gateway", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(ok);
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon },
    );
    expect(runDaemon).toHaveBeenCalledTimes(1);
    const [args, options] = runDaemon.mock.calls[0] as unknown as [
      string[],
      Record<string, unknown>,
    ];
    expect(args).toEqual([
      "apply",
      "--state-dir",
      path.join(home, "runtime", "localmodels", "state"),
      "--mode",
      "byok",
      "--runtime",
      "pi",
      "--json",
    ]);
    expect(args).not.toContain("--config-stdin");
    expect(options).not.toHaveProperty("input");
  });

  it("migrates a legacy non-Pi BYOK source to direct Pi", async () => {
    const home = await makeHome();
    await writeSource(home, { ...byokSource(null), runtime: "claude" });
    const runDaemon = vi.fn(ok);
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon },
    );
    expect(runDaemon).toHaveBeenCalledTimes(1);
    const [args] = runDaemon.mock.calls[0] as unknown as [string[]];
    expect(args).toEqual(
      expect.arrayContaining(["apply", "--mode", "byok", "--runtime", "pi"]),
    );
  });

  it.each([
    ["local", { ...byokSource(), mode: "local" }],
    ["subscription", { ...byokSource(), mode: "subscription" }],
    ["malformed", "{not json"],
    ["missing", undefined],
  ])("does nothing for a %s source", async (_name, source) => {
    const home = await makeHome();
    if (source !== undefined) await writeSource(home, source);
    const runDaemon = vi.fn(ok);
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon },
    );
    expect(runDaemon).not.toHaveBeenCalled();
  });

  it("logs and returns a failed migration without throwing", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const events: { kind: string; message: string }[] = [];
    const failure = await restoreByokSource(
      home,
      {
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: JSON.stringify({
            code: "BYOK_UNREACHABLE",
            message: "Endpoint did not answer.",
          }),
          stderr: "",
        })),
      },
    );
    expect(failure).toEqual({
      code: "BYOK_UNREACHABLE",
      message: "Endpoint did not answer.",
    });
    const log = events.find((event) => event.kind === "log");
    expect(log?.message).toContain("Endpoint did not answer.");
    expect(log?.message).toContain("BYOK_UNREACHABLE");

    events.length = 0;
    expect(
      await restoreByokSource(
        home,
        {
          signal: new AbortController().signal,
          onEvent: (event) => events.push(event),
        },
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: "raw private daemon output",
            stderr: "",
          })),
        },
      ),
    ).toMatchObject({ code: "BYOK_GATEWAY_FAILED" });
    expect(JSON.stringify(events)).not.toContain("raw private daemon output");
    expect(events.some((event) => event.kind === "log")).toBe(true);
  });

  it("keeps the cause when the daemon call throws", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    expect(
      await restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        {
          runDaemon: vi.fn(async () => {
            throw new Error("The Computer daemon binary is missing.");
          }),
        },
      ),
    ).toEqual({
      code: "BYOK_GATEWAY_FAILED",
      message: "The Computer daemon binary is missing.",
    });
  });

  it("waits for a quit-time stop holding the lock, then migrates legacy BYOK", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(ok);
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const stop = withLocalModelsLock(home, async () => {
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    const restored = restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon, lockRetryMs: 5, lockWaitMs: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runDaemon).not.toHaveBeenCalled();
    release();
    await stop;
    expect(await restored).toBeUndefined();
    expect(runDaemon).toHaveBeenCalledTimes(1);
  });

  it("gives up on a lock that is never released without applying", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(ok);
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const stop = withLocalModelsLock(home, async () => {
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    expect(
      await restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon, lockRetryMs: 5, lockWaitMs: 30 },
      ),
    ).toMatchObject({ code: "LOCAL_MODELS_BUSY" });
    expect(runDaemon).not.toHaveBeenCalled();
    release();
    await stop;
  });

  it("lets a cancel through", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const controller = new AbortController();
    await expect(
      restoreByokSource(
        home,
        { signal: controller.signal, onEvent: () => {} },
        {
          runDaemon: vi.fn(async () => {
            controller.abort();
            throw new Error("aborted");
          }),
        },
      ),
    ).rejects.toThrow();
  });
});

describe("source apply timeouts", () => {
  const onEvent = () => {};

  it("bounds a BYOK apply by silence, not wall clock", async () => {
    const runDaemon = vi.fn(async () => ({
      code: 0,
      stdout: "{}",
      stderr: "",
    }));
    await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/messages",
        protocol: "anthropic",
        apiKey: "sk-test",
        modelId: "m",
        runtime: "claude",
      },
      { home: await makeHome(), signal: new AbortController().signal, onEvent },
      {
        prepareNative: async () => ({ code: 0, state: "ready", message: "" }),
        runDaemon,
      },
    );
    const options = (runDaemon.mock.calls[0] as unknown[])[1] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ idleTimeoutMs: 240_000 });
    expect(options).not.toHaveProperty("timeoutMs");
  });

  it("bounds a native source apply by silence and reads its failure", async () => {
    const runDaemon = vi.fn(async () => ({
      code: 2,
      stdout: JSON.stringify({
        code: "MODEL_SOURCE_FAILED",
        message: "No model loaded.",
      }),
      stderr: "",
    }));
    const outcome = await applyNativeSource(
      await makeHome(),
      "local",
      "pi",
      { signal: new AbortController().signal, onEvent },
      { runDaemon },
    );
    expect(outcome).toMatchObject({
      message: "No model loaded.",
      details: { code: "MODEL_SOURCE_FAILED" },
    });
    const options = (runDaemon.mock.calls[0] as unknown[])[1] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ idleTimeoutMs: 240_000 });
    expect(options).not.toHaveProperty("timeoutMs");
  });

  it("keeps the legacy migration mount's wall clock", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(async () => ({
      code: 0,
      stdout: "{}",
      stderr: "",
    }));
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent },
      { runDaemon },
    );
    const options = (runDaemon.mock.calls[0] as unknown[])[1] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ timeoutMs: 90_000 });
    expect(options).not.toHaveProperty("idleTimeoutMs");
  });
});

describe("runtime_paths persistence across model-source apply", () => {
  const exeName = (runtime: string) =>
    process.platform === "win32" ? `${runtime}.exe` : runtime;

  async function writeExecutable(filePath: string): Promise<string> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "#!/bin/sh\n", { mode: 0o700 });
    return path.normalize(filePath);
  }

  async function readModelSourceJson(
    home: string,
  ): Promise<Record<string, unknown>> {
    const raw = await fs.readFile(
      path.join(home, "runtime", "localmodels", "state", "model-source.json"),
      "utf8",
    );
    return JSON.parse(raw) as Record<string, unknown>;
  }

  it("persists stdout and non-harness previous runtime_paths without pinning harness paths in model-source.json", async () => {
    const home = await makeHome();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(stateDir);
    const customCodex = await writeExecutable(
      path.join(home, "custom", exeName("codex")),
    );
    const oldHarnessPi = await writeExecutable(
      path.join(
        home,
        "runtime",
        "harness",
        "tools",
        "pi",
        "0.9.0",
        exeName("pi"),
      ),
    );
    const claudeFromStdout = await writeExecutable(
      path.join(home, "stdout-bin", exeName("claude")),
    );
    await writeSource(home, {
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "codex",
      runtime_model: "localmodels-byok",
      model_label: "vendor/model",
      gateway_url: "http://127.0.0.1:18480",
      environment: {},
      runtime_paths: {
        codex: customCodex,
        pi: oldHarnessPi,
      },
    });

    const outcome = await applyNativeSource(
      home,
      "local",
      "pi",
      { signal: new AbortController().signal },
      {
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            JSON.stringify({
              schema: "localmodels.model-source/v1",
              mode: "local",
              runtime: "pi",
              runtime_model: "localmodels-lib-qwen3/qwen3.8",
              model_label: null,
              gateway_url: null,
              environment: { PI_CODING_AGENT_DIR: "/abs/local-pi" },
            }),
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "local",
              runtime: "pi",
              runtime_paths: { claude: claudeFromStdout },
            }),
            stderr: "",
          };
        },
      },
    );
    expect(outcome).toBeUndefined();
    const persisted = await readModelSourceJson(home);
    expect(persisted).toMatchObject({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels-lib-qwen3/qwen3.8",
      environment: { PI_CODING_AGENT_DIR: "/abs/local-pi" },
      runtime_paths: {
        codex: customCodex,
        claude: claudeFromStdout,
      },
    });
  });

  it("drops stale missing paths, persists non-harness descriptor paths, and skips harness descriptor paths", async () => {
    const home = await makeHome();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(stateDir);
    const descriptorPi = await writeExecutable(
      path.join(home, "managed", exeName("pi")),
    );
    const harnessPi = await writeExecutable(
      path.join(
        home,
        "runtime",
        "harness",
        "tools",
        "pi",
        "1.0.0",
        exeName("pi"),
      ),
    );
    await writeSource(home, {
      schema: "localmodels.model-source/v1",
      mode: "subscription",
      runtime: "pi",
      runtime_model: "",
      model_label: null,
      gateway_url: null,
      environment: {},
      runtime_paths: {
        pi: path.join(home, "deleted", exeName("pi")),
        codex: path.join(home, "deleted", exeName("codex")),
      },
    });

    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative: async (_rt, opts) => {
          opts.onDescriptor?.({
            runtime: "pi",
            executable: descriptorPi,
            argvPrefix: [],
            installed: true,
            authenticated: false,
            authMode: null,
            loginCommand: null,
          });
          return { code: 0, state: "ready", message: "ok" };
        },
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            JSON.stringify({
              schema: "localmodels.model-source/v1",
              mode: "byok",
              runtime: "pi",
              runtime_model: "localmodels-byok/gpt-4o",
              model_label: "gpt-4o",
              gateway_url: null,
              environment: {},
            }),
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "byok",
              runtime: "pi",
            }),
            stderr: "",
          };
        },
      },
    );
    expect(outcome.state).toBe("ready");
    const persisted = await readModelSourceJson(home);
    expect(persisted.runtime_paths).toEqual({ pi: descriptorPi });

    const harnessOutcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative: async (_rt, opts) => {
          opts.onDescriptor?.({
            runtime: "pi",
            executable: harnessPi,
            argvPrefix: [],
            installed: true,
            authenticated: false,
            authMode: null,
            loginCommand: null,
          });
          return { code: 0, state: "ready", message: "ok" };
        },
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            JSON.stringify({
              schema: "localmodels.model-source/v1",
              mode: "byok",
              runtime: "pi",
              runtime_model: "localmodels-byok/gpt-4o",
              model_label: "gpt-4o",
              gateway_url: null,
              environment: {},
            }),
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "byok",
              runtime: "pi",
            }),
            stderr: "",
          };
        },
      },
    );
    expect(harnessOutcome.state).toBe("ready");
    const harnessPersisted = await readModelSourceJson(home);
    expect(harnessPersisted.runtime_paths).toBeUndefined();

    const bundledPi = await writeExecutable(
      path.join(home, "runtime", "bundled-pi", "bin", exeName("pi")),
    );
    const bundledOutcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative: async (_rt, opts) => {
          opts.onDescriptor?.({
            runtime: "pi",
            executable: bundledPi,
            argvPrefix: [],
            installed: true,
            authenticated: false,
            authMode: null,
            loginCommand: null,
          });
          return { code: 0, state: "ready", message: "ok" };
        },
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            JSON.stringify({
              schema: "localmodels.model-source/v1",
              mode: "byok",
              runtime: "pi",
              runtime_model: "localmodels-byok/gpt-4o",
              model_label: "gpt-4o",
              gateway_url: null,
              environment: {},
            }),
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "byok",
              runtime: "pi",
            }),
            stderr: "",
          };
        },
      },
    );
    expect(bundledOutcome.state).toBe("ready");
    const bundledPersisted = await readModelSourceJson(home);
    expect(bundledPersisted.runtime_paths).toBeUndefined();

    // Windows app-bundled pi.exe outside <home>/runtime/bundled-pi is also
    // stripped (matched case-insensitively via injected resolveBundledPi + platform).
    const appBundledPi = await writeExecutable(
      path.join(
        home,
        "app",
        "resources",
        "cli",
        "computer-tools",
        "bin",
        "pi.exe",
      ),
    );
    const appBundledOutcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        platform: "win32",
        resolveBundledPi: async () => ({
          binDir: path.dirname(appBundledPi),
          executable: appBundledPi.toUpperCase(),
          version: "1.5.2",
        }),
        prepareNative: async (_rt, opts) => {
          opts.onDescriptor?.({
            runtime: "pi",
            executable: appBundledPi,
            argvPrefix: [],
            installed: true,
            authenticated: false,
            authMode: null,
            loginCommand: null,
          });
          return { code: 0, state: "ready", message: "ok" };
        },
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            JSON.stringify({
              schema: "localmodels.model-source/v1",
              mode: "byok",
              runtime: "pi",
              runtime_model: "localmodels-byok/gpt-4o",
              model_label: "gpt-4o",
              gateway_url: null,
              environment: {},
            }),
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "byok",
              runtime: "pi",
            }),
            stderr: "",
          };
        },
      },
    );
    expect(appBundledOutcome.state).toBe("ready");
    const appBundledPersisted = await readModelSourceJson(home);
    expect(appBundledPersisted.runtime_paths).toBeUndefined();
  });

  it("preserves non-harness runtime_paths across restoreByokSource remount and drops harness paths", async () => {
    const home = await makeHome();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(stateDir);
    const customCodex = await writeExecutable(
      path.join(home, "custom", exeName("codex")),
    );
    const harnessPi = await writeExecutable(
      path.join(
        home,
        "runtime",
        "harness",
        "tools",
        "pi",
        "1.3.0",
        exeName("pi"),
      ),
    );
    await writeSource(home, {
      ...byokSource("http://127.0.0.1:18480"),
      runtime_paths: { codex: customCodex, pi: harnessPi },
    });

    const failure = await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      {
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            JSON.stringify(byokSource(null)),
          );
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    expect(failure).toBeUndefined();
    const persisted = await readModelSourceJson(home);
    expect(persisted.runtime_paths).toEqual({ codex: customCodex });
  });

  it("forwards reuseInstalledIfCompatible and lazy resolveEnv through prepareByokNativeRuntime", async () => {
    const home = await makeHome();
    const prepareNative = vi.fn(async () => ({
      code: 0,
      state: "ready" as const,
      message: "ok",
    }));
    const resolveEnv = vi.fn(async () => ({ PI_CODING_AGENT_DIR: "/pi" }));

    const failure = await prepareByokNativeRuntime(
      "pi",
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
        reuseInstalledIfCompatible: true,
        resolveEnv,
      },
      { prepareNative },
    );

    expect(failure).toBeUndefined();
    expect(prepareNative).toHaveBeenCalledWith(
      "pi",
      expect.objectContaining({
        home,
        reuseInstalledIfCompatible: true,
        resolveEnv,
        skipHarnessWhenBundledPiMatches: true,
      }),
      expect.any(Object),
    );
    expect(resolveEnv).not.toHaveBeenCalled();
  });
});
