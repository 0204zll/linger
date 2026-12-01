import { describe, expect, it } from "vitest";

import {
  applyLiveKitProxyEnv,
  isLoopbackLiveKitUrl,
  sanitizeLiveKitProxyEnv,
} from "./livekit-proxy.js";

describe("isLoopbackLiveKitUrl", () => {
  it.each([
    "ws://127.0.0.1:17880",
    "ws://127.0.0.2:7880",
    "ws://127.255.255.254:7880",
    "ws://127.1:7880",
    "ws://localhost:7880",
    "ws://LOCALHOST:7880",
    "ws://localhost.:7880",
    "ws://foo.localhost:7880",
    "ws://a.b.localhost:7880",
    "ws://[::1]:7880",
    "ws://[0:0:0:0:0:0:0:1]:7880",
    "ws://0.0.0.0:7880",
    "http://127.0.0.1:17880",
    "http://localhost:17880",
    "  ws://127.0.0.1:17880  ",
  ])("matches plain loopback ws:/http: URL %s", (url) => {
    expect(isLoopbackLiveKitUrl(url)).toBe(true);
  });

  it.each([
    undefined,
    "",
    "   ",
    "not-a-url",
    "://missing-scheme",
    "wss://127.0.0.1:17880",
    "wss://localhost:7880",
    "wss://[::1]:7880",
    "https://127.0.0.1:17880",
    "wss://livekit.example.com",
    "ws://livekit:7880",
    "ws://livekit.internal:7880",
    "ws://192.168.1.50:7880",
    "ws://10.0.0.5:7880",
    "ws://notlocalhost:7880",
    "ws://localhost.example.com:7880",
    "ws://.localhost:7880",
  ])("does not match non-loopback, secure, or invalid URL %s", (url) => {
    expect(isLoopbackLiveKitUrl(url)).toBe(false);
  });
});

describe("sanitizeLiveKitProxyEnv", () => {
  const fullProxyEnv: NodeJS.ProcessEnv = {
    HTTP_PROXY: "http://127.0.0.1:7897",
    http_proxy: "http://127.0.0.1:7897",
    ALL_PROXY: "socks5://127.0.0.1:7897",
    all_proxy: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    https_proxy: "http://127.0.0.1:7898",
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "example.com",
    TEAMHUB_BASE_URL: "http://127.0.0.1:8080",
  };

  it.each([
    "ws://127.0.0.1:17880",
    "ws://127.0.0.2:7880",
    "ws://localhost:7880",
    "ws://foo.localhost:7880",
    "ws://[::1]:7880",
    "ws://0.0.0.0:7880",
    "http://127.0.0.1:17880",
  ])(
    "strips HTTP_PROXY/ALL_PROXY (both cases) for %s while keeping HTTPS_PROXY and NO_PROXY",
    (url) => {
      const input: NodeJS.ProcessEnv = { ...fullProxyEnv };
      const result = sanitizeLiveKitProxyEnv(input, url);

      expect(result).not.toHaveProperty("HTTP_PROXY");
      expect(result).not.toHaveProperty("http_proxy");
      expect(result).not.toHaveProperty("ALL_PROXY");
      expect(result).not.toHaveProperty("all_proxy");
      expect(result).toMatchObject({
        HTTPS_PROXY: "http://127.0.0.1:7897",
        https_proxy: "http://127.0.0.1:7898",
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "example.com",
        TEAMHUB_BASE_URL: "http://127.0.0.1:8080",
      });
      // Does not mutate the caller's environment object.
      expect(input).toEqual(fullProxyEnv);
    },
  );

  it.each([
    "wss://livekit.example.com",
    "wss://127.0.0.1:17880",
    "ws://livekit:7880",
    "ws://10.0.0.5:7880",
    undefined,
    "",
    "invalid-url",
  ])("preserves all proxy variables untouched for %s", (url) => {
    const result = sanitizeLiveKitProxyEnv(fullProxyEnv, url);
    expect(result).toEqual(fullProxyEnv);
    expect(result).not.toBe(fullProxyEnv);
  });

  it("strips mixed-case HTTP_PROXY and ALL_PROXY keys while preserving mixed-case HTTPS_PROXY and NO_PROXY", () => {
    const mixedEnv: NodeJS.ProcessEnv = {
      Http_Proxy: "http://127.0.0.1:7897",
      All_Proxy: "socks5://127.0.0.1:7897",
      hTtP_pRoXy: "http://127.0.0.1:7898",
      aLl_PrOxY: "http://127.0.0.1:7898",
      Https_Proxy: "http://127.0.0.1:7897",
      No_Proxy: "localhost,127.0.0.1",
      TEAMHUB_BASE_URL: "http://127.0.0.1:8080",
    };
    const result = sanitizeLiveKitProxyEnv(mixedEnv, "ws://127.0.0.1:17880");
    expect(result).toEqual({
      Https_Proxy: "http://127.0.0.1:7897",
      No_Proxy: "localhost,127.0.0.1",
      TEAMHUB_BASE_URL: "http://127.0.0.1:8080",
    });
    expect(mixedEnv).toHaveProperty("Http_Proxy");
    expect(mixedEnv).toHaveProperty("All_Proxy");
  });
});

describe("applyLiveKitProxyEnv", () => {
  it("strips loopback proxy variables in place (case-insensitively) and reports whether any changed", () => {
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: "http://127.0.0.1:7897",
      http_proxy: "http://127.0.0.1:7897",
      Http_Proxy: "http://127.0.0.1:7897",
      ALL_PROXY: "http://127.0.0.1:7897",
      all_proxy: "http://127.0.0.1:7897",
      All_Proxy: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      Https_Proxy: "http://127.0.0.1:7898",
      NO_PROXY: "localhost,127.0.0.1",
      No_Proxy: "example.com",
    };
    expect(applyLiveKitProxyEnv(env, "ws://127.0.0.1:17880")).toBe(true);
    expect(env).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:7897",
      Https_Proxy: "http://127.0.0.1:7898",
      NO_PROXY: "localhost,127.0.0.1",
      No_Proxy: "example.com",
    });
    expect(applyLiveKitProxyEnv(env, "ws://127.0.0.1:17880")).toBe(false);
  });

  it("leaves non-loopback and missing endpoints untouched", () => {
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: "http://proxy.internal:8080",
      ALL_PROXY: "http://proxy.internal:8080",
      HTTPS_PROXY: "http://proxy.internal:8080",
    };
    expect(applyLiveKitProxyEnv(env, "wss://livekit.example.com")).toBe(false);
    expect(applyLiveKitProxyEnv(env, undefined)).toBe(false);
    expect(env).toEqual({
      HTTP_PROXY: "http://proxy.internal:8080",
      ALL_PROXY: "http://proxy.internal:8080",
      HTTPS_PROXY: "http://proxy.internal:8080",
    });
  });
});
