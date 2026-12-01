import { fileURLToPath } from "node:url";

import { cli, ServerOptions, WorkerPermissions } from "@livekit/agents";

import { createJsonLogger, isDirectEntrypoint } from "@linger/service-kit/node";

import { connectLiveKitMedia } from "./bridge-livekit.js";
import { startBridgeServer } from "./bridge-server.js";
import {
  calculateWorkerLoad,
  healthPort,
  loadBridgeConfig,
  loadConfig,
  maxSessions,
} from "./config.js";

// Node Services supervises separate ASR, recorder, Live and Bridge worker
// processes.
const recorder = process.argv.includes("--recorder");
const live = process.argv.includes("--live");
const bridge = process.argv.includes("--bridge");
if ([recorder, live, bridge].filter(Boolean).length > 1)
  throw new Error("Worker roles are exclusive");
const production = process.env.NODE_ENV === "production";

const entry = isDirectEntrypoint(process.argv[1], import.meta.url);

if (entry) {
  let shuttingDown = false;
  const requestGracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (process.platform === "win32") {
      // Windows lacks POSIX SIGTERM delivery to JS listeners; emit in-process
      // so the Bridge server and @livekit/agents drain before exiting.
      if (!process.emit("SIGTERM", "SIGTERM")) process.exit(143);
      return;
    }
    process.kill(process.pid, "SIGTERM");
  };
  // A supervisor crash closes IPC; flush active sessions before replacement starts.
  if (process.connected) {
    process.once("disconnect", requestGracefulShutdown);
    process.on("message", (message) => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === "linger.drain"
      ) {
        requestGracefulShutdown();
      }
    });
  }
}

if (entry && bridge) {
  // The Bridge is no LiveKit agent: it joins Rooms with phones' grants.
  const bridgeConfig = loadBridgeConfig();
  const logger = createJsonLogger({ service: "voice-bridge" });
  const server = await startBridgeServer({
    ...bridgeConfig,
    port: healthPort,
    connect: connectLiveKitMedia,
    logger,
  });
  logger.log("info", "voice_bridge.listening", { port: server.port });
  const stop = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} else if (entry) {
  const config = loadConfig();
  // The LiveKit CLI rejects options it does not define.
  process.argv = process.argv.filter(
    (argument) => argument !== "--recorder" && argument !== "--live",
  );
  const agentFile = recorder ? "recorder-agent" : live ? "live-agent" : "agent";
  const agentModule = import.meta.url.endsWith(".ts")
    ? `./${agentFile}.ts`
    : `./${agentFile}.js`;
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(new URL(agentModule, import.meta.url)),
      wsURL: config.livekitUrl,
      apiKey: config.livekitApiKey,
      apiSecret: config.livekitApiSecret,
      agentName: recorder
        ? "linger-voice-recorder"
        : live
          ? "linger-live-runtime"
          : "linger-voice-runtime",
      loadFunc: async (worker) =>
        calculateWorkerLoad(worker.activeJobs.length, maxSessions),
      loadThreshold: 1,
      numIdleProcesses: 1,
      initializeProcessTimeout: config.initializeProcessTimeoutMs,
      // The image listens on every interface so its published port and
      // orchestrator probes reach the health endpoint.
      host: production ? "0.0.0.0" : "127.0.0.1",
      port: healthPort,
      // Only Live publishes audio/data. ASR and recorder remain subscription-only.
      permissions: new WorkerPermissions(live, true, live, true, [], false),
      production,
      // Room jobs are session-long, so rolling restarts must stop them instead
      // of waiting for natural completion. Keep enough time for ASR callback
      // flushing while remaining inside the container's 75 second stop grace.
      drainTimeout: 2_000,
      shutdownProcessTimeout: 68_000,
      // No logLevel: the CLI sets it from `--log-level` (info for `start`).
    }),
  );
}
