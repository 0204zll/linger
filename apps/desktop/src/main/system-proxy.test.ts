import { describe, expect, it, vi } from "vitest";

import {
  type ChromiumProxyConfig,
  type ProxyFetchSession,
  chromiumProxyConfigFromEnv,
  createProxiedFetch,
  processProxyEnv,
  proxyUrlFromResolution,
  systemProxy,
} from "./system-proxy.js";

describe("system proxy", () => {
  it.each([
    ["PROXY 127.0.0.1:7890", "http://127.0.0.1:7890"],
    // A PAC answer: Chromium's first choice wins.
    [
      "PROXY proxy.corp:8080; PROXY backup:8080; DIRECT",
      "http://proxy.corp:8080",
    ],
    ["HTTPS secure.corp:443", "https://secure.corp:443"],
    ["PROXY [::1]:7890", "http://[::1]:7890"],
    ["DIRECT", undefined],
    ["DIRECT; PROXY 127.0.0.1:7890", undefined],
    ["SOCKS5 127.0.0.1:7891", undefined],
    ["SOCKS5 127.0.0.1:7891; DIRECT", undefined],
    ["PROXY", undefined],
    ["", undefined],
  ])("reads %j as %s", (resolution, expected) => {
    expect(proxyUrlFromResolution(resolution)).toBe(expected);
  });

  it("passes the system proxy under its own name", async () => {
    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890"),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });
    await expect(systemProxy({}, async () => "DIRECT")).resolves.toEqual({
      env: {},
      source: "none",
    });
    await expect(systemProxy({}, undefined)).resolves.toEqual({
      env: {},
      source: "none",
    });
  });

  it("leaves a proxy set in the environment to win, without waiting on login shell or resolving", async () => {
    let asked = false;
    const resolve = async () => {
      asked = true;
      return "PROXY system:1";
    };
    const hangingShell = new Promise<Record<string, string> | undefined>(
      () => undefined,
    );
    for (const env of [
      { HTTPS_PROXY: "http://mine:2" },
      { https_proxy: "http://mine:2" },
    ])
      await expect(
        systemProxy(env, resolve, {
          loginShellEnv: hangingShell,
          loginShellTimeoutMs: 20,
        }),
      ).resolves.toEqual({
        env: {},
        source: "environment",
      });
    expect(asked).toBe(false);
  });

  it("inherits an HTTP/HTTPS proxy and NO_PROXY from loginShellEnv ahead of Chromium", async () => {
    let asked = false;
    const resolve = async () => {
      asked = true;
      return "PROXY system:1";
    };
    await expect(
      systemProxy({}, resolve, {
        loginShellEnv: Promise.resolve({
          HTTPS_PROXY: " http://127.0.0.1:7890 ",
          NO_PROXY: "corp.example, .internal, corp.example",
        }),
      }),
    ).resolves.toEqual({
      env: {
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        LINGER_SYSTEM_NO_PROXY: "corp.example,.internal",
      },
      source: "login shell",
    });
    expect(asked).toBe(false);

    await expect(
      systemProxy({}, resolve, {
        loginShellEnv: Promise.resolve({
          https_proxy: "https://secure.corp:8443",
          no_proxy: "local.corp",
        }),
      }),
    ).resolves.toEqual({
      env: {
        LINGER_SYSTEM_HTTPS_PROXY: "https://secure.corp:8443",
        LINGER_SYSTEM_NO_PROXY: "local.corp",
      },
      source: "login shell",
    });
    expect(asked).toBe(false);
  });

  it("skips SOCKS5 and invalid login-shell proxies and falls through to Chromium", async () => {
    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: Promise.resolve({
          HTTPS_PROXY: "socks5://127.0.0.1:7891",
          NO_PROXY: "corp.example",
        }),
      }),
    ).resolves.toEqual({
      env: {
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        LINGER_SYSTEM_NO_PROXY: "corp.example",
      },
      source: "system",
    });

    await expect(
      systemProxy({}, async () => "DIRECT", {
        loginShellEnv: Promise.resolve({
          https_proxy: "socks5h://127.0.0.1:7891",
        }),
      }),
    ).resolves.toEqual({
      env: {},
      source: "none",
    });

    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: Promise.resolve({
          HTTPS_PROXY: "not-a-valid-proxy",
        }),
      }),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });
  });

  it("falls back to Chromium resolveProxy when loginShellEnv hangs or rejects", async () => {
    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: new Promise(() => undefined),
        loginShellTimeoutMs: 20,
      }),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });

    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: Promise.reject(new Error("shell failed")),
      }),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });
  });

  it("gives up on a resolver that fails or hangs", async () => {
    await expect(
      systemProxy({}, () => Promise.reject(new Error("no session"))),
    ).resolves.toEqual({ env: {}, source: "unavailable" });
    await expect(
      systemProxy({}, () => new Promise<string>(() => undefined), {
        timeoutMs: 20,
      }),
    ).resolves.toEqual({ env: {}, source: "unavailable" });
  });

  it("maps OS system proxy into standard process proxy vars with loopback NO_PROXY and honors targetUrl", async () => {
    const resolve = vi.fn(async (url: string) =>
      url.startsWith("http://127.0.0.1") ? "DIRECT" : "PROXY 127.0.0.1:7890",
    );

    await expect(
      processProxyEnv({}, resolve, { targetUrl: "https://api.openai.com" }),
    ).resolves.toEqual({
      env: {
        HTTP_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1,::1",
      },
      source: "system",
    });
    expect(resolve).toHaveBeenCalledWith("https://api.openai.com");

    await expect(
      processProxyEnv({}, resolve, { targetUrl: "http://127.0.0.1:11434" }),
    ).resolves.toEqual({ env: {}, source: "none" });

    // Existing HTTP_PROXY and NO_PROXY entries are preserved.
    await expect(
      processProxyEnv(
        { HTTP_PROXY: "http://127.0.0.1:9999", no_proxy: "intranet.corp" },
        resolve,
      ),
    ).resolves.toEqual({
      env: {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        no_proxy: "intranet.corp,localhost,127.0.0.1,::1",
      },
      source: "system",
    });

    // Existing HTTPS_PROXY in any case wins without querying resolveProxy.
    resolve.mockClear();
    await expect(
      processProxyEnv({ Https_Proxy: "http://explicit:1" }, resolve),
    ).resolves.toEqual({ env: {}, source: "environment" });
    expect(resolve).not.toHaveBeenCalled();

    // A stale LINGER_SYSTEM_HTTPS_PROXY in env must not leak on DIRECT.
    await expect(
      processProxyEnv(
        { LINGER_SYSTEM_HTTPS_PROXY: "http://stale:7890" },
        async () => "DIRECT",
        { targetUrl: "http://127.0.0.1:11434" },
      ),
    ).resolves.toEqual({ env: {}, source: "none" });

    // Non-loopback directUrls resolving to DIRECT are added to NO_PROXY;
    // loopback URLs are skipped and proxied hosts are not bypassed.
    const seenUrls: string[] = [];
    const resolveWithBypass = vi.fn(async (url: string) => {
      seenUrls.push(url);
      if (url.includes("192.168.1.2") || url.includes("linger.corp.internal")) {
        return "DIRECT";
      }
      return "PROXY 127.0.0.1:7890";
    });
    await expect(
      processProxyEnv({}, resolveWithBypass, {
        directUrls: [
          "ws://127.0.0.1:3000/v1/runner-gateway",
          "ws://192.168.1.2:3000/v1/runner-gateway",
          "https://linger.corp.internal",
          "wss://cloud.linger.example/v1/runner-gateway",
        ],
      }),
    ).resolves.toEqual({
      env: {
        HTTP_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1,::1,192.168.1.2,linger.corp.internal",
      },
      source: "system",
    });
    expect(seenUrls.some((url) => url.includes("127.0.0.1"))).toBe(false);
  });
});

describe("chromiumProxyConfigFromEnv", () => {
  it("maps HTTP, HTTPS, and SOCKS5 proxies and merges NO_PROXY with loopback", () => {
    expect(
      chromiumProxyConfigFromEnv(
        {
          HTTPS_PROXY: "http://127.0.0.1:7890",
          HTTP_PROXY: "http://127.0.0.1:7892",
          NO_PROXY: "corp.example, ::1, fd00::/8, host.local:8080",
        },
        { NO_PROXY: "env.local" },
      ),
    ).toEqual({
      mode: "fixed_servers",
      proxyRules: "https=http://127.0.0.1:7890;http=http://127.0.0.1:7892",
      proxyBypassRules:
        "env.local,corp.example,[::1],fd00::/8,host.local:8080,localhost,127.0.0.1,<local>",
    });

    expect(
      chromiumProxyConfigFromEnv({
        https_proxy: "socks5h://127.0.0.1:7891",
      }),
    ).toEqual({
      mode: "fixed_servers",
      proxyRules: "https=socks5://127.0.0.1:7891",
      proxyBypassRules: "localhost,127.0.0.1,[::1],<local>",
    });
  });

  it("returns undefined without HTTPS proxy or for invalid/credentialed proxy URLs", () => {
    expect(chromiumProxyConfigFromEnv({})).toBeUndefined();
    expect(
      chromiumProxyConfigFromEnv({ HTTP_PROXY: "http://127.0.0.1:7890" }),
    ).toBeUndefined();
    expect(
      chromiumProxyConfigFromEnv({
        HTTPS_PROXY: "http://alice:secret@proxy.corp:8080",
      }),
    ).toBeUndefined();
    expect(
      chromiumProxyConfigFromEnv({ HTTPS_PROXY: "not-a-proxy" }),
    ).toBeUndefined();
  });
});

describe("createProxiedFetch", () => {
  it("uses defaultFetch (OS system proxy) when no env or login-shell proxy is set", async () => {
    const defaultFetch = vi.fn(async () => new Response("ok"));
    const createProxySession = vi.fn();
    const onResolved = vi.fn();
    const fetcher = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({}),
      defaultFetch,
      createProxySession,
      onResolved,
    });

    const response = await fetcher(new URL("https://github.com/test"));
    expect(await response.text()).toBe("ok");
    expect(createProxySession).not.toHaveBeenCalled();
    expect(defaultFetch).toHaveBeenCalledWith("https://github.com/test", {
      credentials: "omit",
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onResolved.mock.calls[0]?.[0]?.source).toBe("system");
  });

  it("configures one isolated proxy session from loginShellEnv even under concurrent calls", async () => {
    const appliedConfigs: ChromiumProxyConfig[] = [];
    const sessionFetch = vi.fn(
      async (input: string | Request) => new Response(String(input)),
    );
    const proxySession: ProxyFetchSession = {
      setProxy: vi.fn(async (config) => {
        appliedConfigs.push(config);
      }),
      fetch: sessionFetch,
    };
    const defaultFetch = vi.fn(async () => new Response("default"));
    const createProxySession = vi.fn(() => proxySession);
    const onResolved = vi.fn();

    const fetcher = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({
        https_proxy: "http://127.0.0.1:7890",
        no_proxy: "corp.example",
      }),
      defaultFetch,
      createProxySession,
      onResolved,
    });

    const [a, b] = await Promise.all([
      fetcher(new URL("https://github.com/manifest.json")),
      fetcher(new URL("https://github.com/manifest.json.sig")),
    ]);
    expect(await a.text()).toBe("https://github.com/manifest.json");
    expect(await b.text()).toBe("https://github.com/manifest.json.sig");
    expect(defaultFetch).not.toHaveBeenCalled();
    expect(createProxySession).toHaveBeenCalledTimes(1);
    expect(proxySession.setProxy).toHaveBeenCalledTimes(1);
    expect(appliedConfigs).toEqual([
      {
        mode: "fixed_servers",
        proxyRules: "https=http://127.0.0.1:7890",
        proxyBypassRules: "corp.example,localhost,127.0.0.1,[::1],<local>",
      },
    ]);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onResolved.mock.calls[0]?.[0]?.source).toBe("login shell");
  });

  it("prefers process.env proxy over loginShellEnv without waiting on a hanging shell", async () => {
    const proxySession: ProxyFetchSession = {
      setProxy: vi.fn(async () => undefined),
      fetch: vi.fn(async () => new Response("env-proxied")),
    };
    const fetcher = createProxiedFetch({
      env: { HTTPS_PROXY: "http://env-proxy:8080" },
      loginShellEnv: new Promise(() => undefined),
      loginShellTimeoutMs: 20,
      defaultFetch: vi.fn(async () => new Response("default")),
      createProxySession: () => proxySession,
    });

    const response = await fetcher("https://github.com/release");
    expect(await response.text()).toBe("env-proxied");
    expect(proxySession.setProxy).toHaveBeenCalledWith({
      mode: "fixed_servers",
      proxyRules: "https=http://env-proxy:8080",
      proxyBypassRules: "localhost,127.0.0.1,[::1],<local>",
    });
  });

  it("falls back to defaultFetch rather than loginShellEnv when process.env has a credentialed HTTPS_PROXY", async () => {
    const defaultFetch = vi.fn(async () => new Response("default-auth"));
    const createProxySession = vi.fn();
    const fetcher = createProxiedFetch({
      env: { HTTPS_PROXY: "http://alice:secret@proxy.corp:8080" },
      loginShellEnv: Promise.resolve({
        HTTPS_PROXY: "http://127.0.0.1:7890",
      }),
      defaultFetch,
      createProxySession,
    });

    const response = await fetcher("https://github.com/release");
    expect(await response.text()).toBe("default-auth");
    expect(createProxySession).not.toHaveBeenCalled();
    expect(defaultFetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaultFetch on loginShellEnv timeout without stalling subsequent calls, then adopts proxy once shell settles", async () => {
    let resolveShell!: (value: Record<string, string>) => void;
    const loginShellEnv = new Promise<Record<string, string>>((resolve) => {
      resolveShell = resolve;
    });
    const proxySession: ProxyFetchSession = {
      setProxy: vi.fn(async () => undefined),
      fetch: vi.fn(async () => new Response("shell-proxied")),
    };
    const defaultFetch = vi.fn(async () => new Response("default-fallback"));
    const fetcher = createProxiedFetch({
      env: {},
      loginShellEnv,
      loginShellTimeoutMs: 500,
      defaultFetch,
      createProxySession: () => proxySession,
    });

    const first = await fetcher("https://github.com/first");
    expect(await first.text()).toBe("default-fallback");
    expect(defaultFetch).toHaveBeenCalledTimes(1);
    expect(proxySession.setProxy).not.toHaveBeenCalled();

    // While loginShellEnv is still pending after the first timeout, subsequent
    // requests must bypass the timeout and fall back immediately.
    const secondStartedAt = Date.now();
    const second = await fetcher("https://github.com/second");
    expect(await second.text()).toBe("default-fallback");
    expect(Date.now() - secondStartedAt).toBeLessThan(350);
    expect(defaultFetch).toHaveBeenCalledTimes(2);
    expect(proxySession.setProxy).not.toHaveBeenCalled();

    resolveShell({ HTTPS_PROXY: "http://127.0.0.1:7890" });
    const third = await fetcher("https://github.com/third");
    expect(await third.text()).toBe("shell-proxied");
    expect(proxySession.setProxy).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaultFetch if configuring the proxy session fails", async () => {
    const onError = vi.fn();
    const defaultFetch = vi.fn(async () => new Response("fallback-ok"));
    const fetcher = createProxiedFetch({
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      defaultFetch,
      createProxySession: () => ({
        setProxy: vi.fn(async () => {
          throw new Error("setProxy boom");
        }),
        fetch: vi.fn(async () => new Response("unreachable")),
      }),
      onError,
    });

    const response = await fetcher("https://github.com/test");
    expect(await response.text()).toBe("fallback-ok");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("propagates Electron net.fetch manual-redirect rejections while default follow requests succeed", async () => {
    const electronStyleFetch = vi.fn(
      async (_input: string | Request, init?: RequestInit) => {
        if (init?.redirect === "manual")
          throw new Error("Redirect was cancelled");
        return new Response("followed");
      },
    );
    const fetcher = createProxiedFetch({
      env: {},
      defaultFetch: electronStyleFetch,
      createProxySession: vi.fn(),
    });

    await expect(
      fetcher("https://github.com/redirect", { redirect: "manual" }),
    ).rejects.toThrow("Redirect was cancelled");
    const ok = await fetcher("https://github.com/release");
    expect(await ok.text()).toBe("followed");
  });
});
