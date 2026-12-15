import { ServerOptions } from "@livekit/agents";
import { describe, expect, it, vi } from "vitest";
import { createJsonLogger } from "@linger/service-kit/node";

import { loadConfig } from "./config.js";
import { runWorkerMain } from "./main.js";

const agentBaseEnv: NodeJS.ProcessEnv = {
  TEAMHUB_BASE_URL: "http://127.0.0.1:8080",
  LINGER_SECRET_SEED: "test-seed-0123456789abcdef0123456789",
};

const proxyEnv: NodeJS.ProcessEnv = {
  HTTP_PROXY: "http://127.0.0.1:7897",
  http_proxy: "http://127.0.0.1:7897",
  ALL_PROXY: "socks5://127.0.0.1:7897",
  all_proxy: "http://127.0.0.1:7897",
  HTTPS_PROXY: "http://127.0.0.1:7897",
  https_proxy: "http://127.0.0.1:7898",
  NO_PROXY: "localhost,127.0.0.1,::1",
  no_proxy: "example.com",
};

describe("runWorkerMain", () => {
  it.each([
    ["--live", "linger-live-runtime"],
    ["--openai-live", "linger-openai-live-runtime"],
  ])(
    "registers %s on its own LiveKit dispatch name",
    async (flag, agentName) => {
      const runApp = vi.fn<(options: ServerOptions) => void>();
      await runWorkerMain({
        argv: ["node", "main.js", "start", flag],
        env: { ...agentBaseEnv },
        registerProcessHandlers: false,
        runApp,
      });
      expect(runApp.mock.calls[0]![0]).toMatchObject({
        agentName,
        agent: expect.stringMatching(/live-agent\.[jt]s$/),
      });
    },
  );

  it.each([
    ["asr", [], "ws://127.0.0.1:17880", "1", true],
    ["recorder", ["--recorder"], "ws://localhost:17880", "1", true],
    ["live", ["--live"], "ws://[::1]:17880", "1", true],
    ["direct server", [], "ws://127.0.0.1:17880", undefined, false],
    ["container", [], "ws://livekit:7880", undefined, false],
    ["remote", ["--live"], "wss://livekit.example.com", "1", false],
  ] as const)(
    "selects standby policy for %s",
    async (_, flags, url, local, expected) => {
      const runApp = vi.fn<(options: ServerOptions) => void>();
      await runWorkerMain({
        argv: ["node", "main.js", "start", ...flags],
        env: {
          ...agentBaseEnv,
          LIVEKIT_URL: url,
          VOICE_WARM_ONLY_WHEN_IDLE: local,
        },
        registerProcessHandlers: false,
        runApp,
      });
      // The LiveKit start command reconstructs the options in production mode.
      const [options] = runApp.mock.calls[0]!;
      expect(new ServerOptions({ ...options, production: true })).toMatchObject(
        {
          numIdleProcesses: 1,
          warmOnlyWhenIdle: expected,
        },
      );
    },
  );

  it.each([
    { label: "asr with default loopback LIVEKIT_URL", extraArgs: [] },
    {
      label: "recorder with explicit loopback LIVEKIT_URL",
      extraArgs: ["--recorder"],
      livekitUrl: "ws://127.0.0.1:17880",
    },
    {
      label: "live with localhost LIVEKIT_URL",
      extraArgs: ["--live"],
      livekitUrl: "ws://localhost:17880",
    },
  ])(
    "strips HTTP_PROXY/ALL_PROXY before starting $label while preserving provider proxy",
    async ({ extraArgs, livekitUrl }) => {
      const env: NodeJS.ProcessEnv = {
        ...agentBaseEnv,
        ...proxyEnv,
        ...(livekitUrl ? { LIVEKIT_URL: livekitUrl } : {}),
      };
      let envAtLaunch: NodeJS.ProcessEnv | undefined;
      const runApp = vi.fn(() => {
        envAtLaunch = { ...env };
      });

      await runWorkerMain({
        argv: ["node", "main.js", "start", ...extraArgs],
        env,
        registerProcessHandlers: false,
        runApp,
      });

      expect(runApp).toHaveBeenCalledOnce();
      expect(envAtLaunch).not.toHaveProperty("HTTP_PROXY");
      expect(envAtLaunch).not.toHaveProperty("http_proxy");
      expect(envAtLaunch).not.toHaveProperty("ALL_PROXY");
      expect(envAtLaunch).not.toHaveProperty("all_proxy");
      expect(envAtLaunch).toMatchObject({
        HTTPS_PROXY: "http://127.0.0.1:7897",
        https_proxy: "http://127.0.0.1:7898",
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "example.com",
      });
      // Forked job children still derive providerProxy from the remaining env.
      expect(loadConfig(envAtLaunch).providerProxy).toEqual({
        httpsProxy: "http://127.0.0.1:7897",
        noProxy: "localhost,.localhost,127.0.0.1,::1",
      });
    },
  );

  it("strips HTTP_PROXY/ALL_PROXY before starting the bridge on loopback LIVEKIT_URL", async () => {
    const env: NodeJS.ProcessEnv = {
      VOICE_BRIDGE_TOKEN: "bridge-token-1",
      ...proxyEnv,
    };
    let envAtLaunch: NodeJS.ProcessEnv | undefined;
    const startBridge = vi.fn(async () => {
      envAtLaunch = { ...env };
      return { port: 4324, close: async () => undefined };
    });

    await runWorkerMain({
      argv: ["node", "main.js", "start", "--bridge"],
      env,
      logger: createJsonLogger({
        service: "voice-bridge",
        level: "off",
        write: () => undefined,
      }),
      registerProcessHandlers: false,
      startBridge,
    });

    expect(startBridge).toHaveBeenCalledOnce();
    expect(envAtLaunch).not.toHaveProperty("HTTP_PROXY");
    expect(envAtLaunch).not.toHaveProperty("http_proxy");
    expect(envAtLaunch).not.toHaveProperty("ALL_PROXY");
    expect(envAtLaunch).not.toHaveProperty("all_proxy");
    expect(envAtLaunch).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:7897",
      https_proxy: "http://127.0.0.1:7898",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "example.com",
    });
  });

  it("preserves all proxy variables for remote LIVEKIT_URL", async () => {
    const env: NodeJS.ProcessEnv = {
      ...agentBaseEnv,
      ...proxyEnv,
      LIVEKIT_URL: "wss://livekit.example.com",
    };
    let envAtLaunch: NodeJS.ProcessEnv | undefined;
    const runApp = vi.fn(() => {
      envAtLaunch = { ...env };
    });

    await runWorkerMain({
      argv: ["node", "main.js", "start"],
      env,
      registerProcessHandlers: false,
      runApp,
    });

    expect(runApp).toHaveBeenCalledOnce();
    expect(envAtLaunch).toMatchObject(proxyEnv);
  });

  it("rejects conflicting worker role flags", async () => {
    await expect(
      runWorkerMain({
        argv: ["node", "main.js", "start", "--recorder", "--bridge"],
        env: agentBaseEnv,
        registerProcessHandlers: false,
      }),
    ).rejects.toThrow("Worker roles are exclusive");
  });
});
