import { describe, expect, it } from "vitest";
import { sanitizeLiveKitProxyEnv } from "@linger/service-kit/node";

import { calculateWorkerLoad, loadConfig } from "./config.js";

const base = {
  TEAMHUB_BASE_URL: "http://127.0.0.1:8080",
  LINGER_SECRET_SEED: "test-seed-0123456789abcdef0123456789",
};

describe("loadConfig", () => {
  it("requires TEAMHUB_BASE_URL instead of guessing a local TeamHub", () => {
    const without: Record<string, string | undefined> = { ...base };
    delete without.TEAMHUB_BASE_URL;
    expect(() => loadConfig(without)).toThrow("TEAMHUB_BASE_URL is required");
  });

  it("reads each provider key on its own", () => {
    expect(
      loadConfig({ ...base, OPENAI_API_KEY: "agent" }).openaiLiveApiKey,
    ).toBe("");
    expect(
      loadConfig({ ...base, OPENAI_LIVE_API_KEY: " voice " }),
    ).toMatchObject({
      openaiLiveApiKey: "voice",
      xaiApiKey: "",
      sonioxApiKey: "",
    });
    expect(loadConfig(base)).toMatchObject({ sonioxApiKey: "", xaiApiKey: "" });
    expect(
      loadConfig({ ...base, SONIOX_API_KEY: " soniox ", XAI_API_KEY: "xai" }),
    ).toMatchObject({ sonioxApiKey: "soniox", xaiApiKey: "xai" });
  });

  it("reads the local speech turn end and rejects values out of range", () => {
    expect(loadConfig(base).localAsrTurnEndMs).toBeUndefined();
    expect(
      loadConfig({ ...base, VOICE_LOCAL_ASR_TURN_END_MS: " 1500 " })
        .localAsrTurnEndMs,
    ).toBe(1_500);
    for (const value of ["300", "1.5", "fast", "20000"])
      expect(() =>
        loadConfig({ ...base, VOICE_LOCAL_ASR_TURN_END_MS: value }),
      ).toThrow("VOICE_LOCAL_ASR_TURN_END_MS must be an integer");
  });

  it("reads the provider proxy from HTTPS_PROXY or https_proxy", () => {
    expect(loadConfig(base).providerProxy).toBeUndefined();
    expect(
      loadConfig({ ...base, NO_PROXY: "soniox.com" }).providerProxy,
    ).toBeUndefined();
    expect(
      loadConfig({
        ...base,
        https_proxy: "http://lower:1",
        no_proxy: "x.ai",
      }).providerProxy,
    ).toEqual({
      httpsProxy: "http://lower:1",
      noProxy: "x.ai,.x.ai,localhost,127.0.0.1,::1",
    });
    expect(
      loadConfig({
        ...base,
        HTTPS_PROXY: "http://upper:2",
        https_proxy: "http://lower:1",
      }).providerProxy?.httpsProxy,
    ).toBe("http://upper:2");
  });

  it("keeps providerProxy after stripping HTTP_PROXY and ALL_PROXY for loopback LiveKit", () => {
    const sanitized = sanitizeLiveKitProxyEnv(
      {
        ...base,
        LIVEKIT_URL: "ws://127.0.0.1:17880",
        HTTP_PROXY: "http://127.0.0.1:7897",
        http_proxy: "http://127.0.0.1:7897",
        ALL_PROXY: "socks5://127.0.0.1:7897",
        all_proxy: "http://127.0.0.1:7897",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "example.com,localhost,127.0.0.1",
      },
      "ws://127.0.0.1:17880",
    );
    expect(loadConfig(sanitized).providerProxy).toEqual({
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "example.com,.example.com,localhost,.localhost,127.0.0.1,::1",
    });
  });

  it("configures the Grok WebSocket endpoint and audio transport", () => {
    expect(loadConfig(base)).toMatchObject({
      xaiLiveWebSocketUrl: "wss://api.x.ai/v1/realtime",
      xaiLiveAudioTransport: undefined,
    });
    expect(
      loadConfig({
        ...base,
        VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL: " ws://gateway:8080/v1/realtime ",
        VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT: " json ",
      }),
    ).toMatchObject({
      xaiLiveWebSocketUrl: "ws://gateway:8080/v1/realtime",
      xaiLiveAudioTransport: "json",
    });
    expect(
      loadConfig({
        ...base,
        VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT: "binary",
      }).xaiLiveAudioTransport,
    ).toBe("binary");
    expect(() =>
      loadConfig({
        ...base,
        VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT: "pcm",
      }),
    ).toThrow("VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT must be binary or json");
  });

  it.each([
    "https://gateway:8080/v1/realtime",
    "ws://user:secret@gateway:8080/v1/realtime",
  ])("rejects an invalid Grok WebSocket endpoint", (url) => {
    expect(() =>
      loadConfig({
        ...base,
        VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL: url,
      }),
    ).toThrow("VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL is invalid");
  });

  it("defaults LiveKit to the local deployment and reads overrides", () => {
    expect(loadConfig(base)).toMatchObject({
      livekitUrl: "ws://127.0.0.1:17880",
      livekitApiKey: "devkey",
      livekitApiSecret: "devsecret-livekit-voice-local-only-32-bytes",
    });
    expect(
      loadConfig({
        ...base,
        LIVEKIT_URL: "ws://livekit:7880",
        LIVEKIT_API_KEY: "key",
        LIVEKIT_API_SECRET: "secret",
      }),
    ).toMatchObject({
      livekitUrl: "ws://livekit:7880",
      livekitApiKey: "key",
      livekitApiSecret: "secret",
    });
    expect(() =>
      loadConfig({ ...base, LIVEKIT_URL: "http://livekit:7880" }),
    ).toThrow("LIVEKIT_URL is invalid");
    expect(() =>
      loadConfig({ ...base, LIVEKIT_URL: "ws://livekit:7880/rtc" }),
    ).toThrow("LIVEKIT_URL is invalid");
  });

  it("rejects credentials embedded in endpoints", () => {
    expect(() =>
      loadConfig({
        ...base,
        TEAMHUB_BASE_URL: "http://user:secret@localhost:8080",
      }),
    ).toThrow("TEAMHUB_BASE_URL is invalid");
  });

  it("reports proportional worker load", () => {
    expect(calculateWorkerLoad(8, 16)).toBe(0.5);
    expect(calculateWorkerLoad(16, 16)).toBe(1);
  });
});
