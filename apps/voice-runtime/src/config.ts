import {
  isLoopbackLiveKitUrl,
  serviceCredential,
} from "@linger/service-kit/node";

import { providerProxy, type ProviderProxy } from "./provider-proxy.js";

export interface VoiceRuntimeConfig {
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  warmOnlyWhenIdle: boolean;
  teamhubBaseUrl: string;
  teamhubToken: string;
  nodeServicesInternalUrl: string;
  nodeServicesInternalToken: string;
  localAsrUrl?: string;
  /** The pause, in ms, that ends a dictation turn on local speech. */
  localAsrTurnEndMs?: number;
  sonioxApiKey: string;
  xaiApiKey: string;
  openaiLiveApiKey: string;
  xaiLiveWebSocketUrl: string;
  xaiLiveAudioTransport?: "binary" | "json";
  providerProxy?: ProviderProxy;
  initializeProcessTimeoutMs: number;
}

// LIVEKIT_* default to the LiveKit service of the root docker-compose.yml on
// its published port; TeamHub reads the same names with the same defaults.
const livekitDefaults = {
  LIVEKIT_URL: "ws://127.0.0.1:17880",
  LIVEKIT_API_KEY: "devkey",
  LIVEKIT_API_SECRET: "devsecret-livekit-voice-local-only-32-bytes",
};
// Built-in constants; not configurable per deployment. TeamHub's archive
// recovery uses the same Soniox language hints.
export const healthPort = Number(process.env.VOICE_WORKER_PORT ?? 4324);
if (!Number.isInteger(healthPort) || healthPort < 1024 || healthPort > 65535)
  throw new Error("VOICE_WORKER_PORT is invalid");
export const maxSessions = 16;
const initializeProcessTimeoutMs = 60_000;
export const sonioxRealtimeModel = "stt-rt-v6";
// Hints bias short openings that sound alike across languages (a Mandarin
// greeting vs. "Hallo") without excluding other languages.
export const sonioxLanguageHints = ["zh", "en"];

export const loadConfig = (
  env: NodeJS.ProcessEnv = process.env,
): VoiceRuntimeConfig => {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const withDefault = (name: keyof typeof livekitDefaults) =>
    env[name] || livekitDefaults[name];
  const audioTransport =
    env.VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT?.trim() || undefined;
  if (
    audioTransport !== undefined &&
    audioTransport !== "binary" &&
    audioTransport !== "json"
  )
    throw new Error(
      "VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT must be binary or json",
    );
  const localAsrUrl = env.VOICE_LOCAL_ASR_URL?.trim() || undefined;
  const localAsrTurnEndMs = optionalInteger(
    env.VOICE_LOCAL_ASR_TURN_END_MS,
    "VOICE_LOCAL_ASR_TURN_END_MS",
    400,
    10_000,
  );
  const livekitUrl = withDefault("LIVEKIT_URL");
  const config: VoiceRuntimeConfig = {
    livekitUrl,
    warmOnlyWhenIdle:
      env.VOICE_WARM_ONLY_WHEN_IDLE === "1" && isLoopbackLiveKitUrl(livekitUrl),
    livekitApiKey: withDefault("LIVEKIT_API_KEY"),
    livekitApiSecret: withDefault("LIVEKIT_API_SECRET"),
    teamhubBaseUrl: required("TEAMHUB_BASE_URL"),
    teamhubToken:
      serviceCredential("voice-runtime", env) ?? required("LINGER_SECRET_SEED"),
    nodeServicesInternalUrl:
      env.NODE_SERVICES_INTERNAL_URL?.trim() || "http://127.0.0.1:4319",
    nodeServicesInternalToken:
      env.NODE_SERVICES_INTERNAL_TOKEN?.trim() ||
      serviceCredential("node-services-internal", env) ||
      "",
    ...(localAsrUrl ? { localAsrUrl } : {}),
    ...(localAsrTurnEndMs === undefined ? {} : { localAsrTurnEndMs }),
    // Each provider key turns on only its own workers: Soniox or local speech
    // transcribes, xAI and OpenAI run cloud Live.
    sonioxApiKey: env.SONIOX_API_KEY?.trim() ?? "",
    xaiApiKey: env.XAI_API_KEY?.trim() ?? "",
    openaiLiveApiKey: env.OPENAI_LIVE_API_KEY?.trim() ?? "",
    xaiLiveWebSocketUrl:
      env.VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL?.trim() ||
      "wss://api.x.ai/v1/realtime",
    xaiLiveAudioTransport: audioTransport,
    // Only cloud speech provider websockets use it. The Desktop's system proxy
    // arrives as HTTPS_PROXY too, when the person set none.
    providerProxy: providerProxy(
      env.HTTPS_PROXY ?? env.https_proxy,
      env.NO_PROXY ?? env.no_proxy,
    ),
    initializeProcessTimeoutMs,
  };
  validateUrl(config.livekitUrl, ["ws:", "wss:"], "LIVEKIT_URL");
  // Like TeamHub, LIVEKIT_URL is an origin: the API URL is derived from it.
  if (!["", "/"].includes(new URL(config.livekitUrl).pathname)) {
    throw new Error("LIVEKIT_URL is invalid");
  }
  validateUrl(config.teamhubBaseUrl, ["http:", "https:"], "TEAMHUB_BASE_URL");
  validateUrl(
    config.nodeServicesInternalUrl,
    ["http:", "https:"],
    "NODE_SERVICES_INTERNAL_URL",
  );
  if (config.localAsrUrl) {
    validateUrl(config.localAsrUrl, ["http:", "https:"], "VOICE_LOCAL_ASR_URL");
  }
  validateUrl(
    config.xaiLiveWebSocketUrl,
    ["ws:", "wss:"],
    "VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL",
  );
  return config;
};

export interface VoiceBridgeConfig {
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  /** The per-process token node-services presents on every Bridge socket. */
  token: string;
}

/**
 * The Voice Bridge needs no TeamHub or provider credential: it joins Rooms
 * with the phone's own grant on this computer's LiveKit, and verifies that
 * grant with the LiveKit secret before it attaches a socket to a session.
 */
export function loadBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
): VoiceBridgeConfig {
  const token = env.VOICE_BRIDGE_TOKEN?.trim();
  if (!token) throw new Error("VOICE_BRIDGE_TOKEN is required");
  const config: VoiceBridgeConfig = {
    livekitUrl: env.LIVEKIT_URL || livekitDefaults.LIVEKIT_URL,
    livekitApiKey: env.LIVEKIT_API_KEY || livekitDefaults.LIVEKIT_API_KEY,
    livekitApiSecret:
      env.LIVEKIT_API_SECRET || livekitDefaults.LIVEKIT_API_SECRET,
    token,
  };
  validateUrl(config.livekitUrl, ["ws:", "wss:"], "LIVEKIT_URL");
  return config;
}

export const calculateWorkerLoad = (activeJobs: number, maxSessions: number) =>
  activeJobs / maxSessions;

const validateUrl = (raw: string, protocols: string[], name: string) => {
  const url = new URL(raw);
  if (
    !protocols.includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${name} is invalid`);
  }
};

function optionalInteger(
  raw: string | undefined,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum)
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  return parsed;
}
