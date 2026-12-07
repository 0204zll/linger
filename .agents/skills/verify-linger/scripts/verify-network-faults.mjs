#!/usr/bin/env node
// Focused loopback HTTP/CONNECT fault-injection proxy and deterministic
// self-test for network resilience proofs (offline vs loopback isolation,
// mid-stream drops, transient flaps, 429 vs 503 vs timeout differentiation,
// Range resume with SHA-256 verification, and corrupted-body rejection).
//
// Evidence goes to test-results/verify-linger/network-faults.<random>/.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isDirectRun, verifySha256 } from "./host-helpers.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === "win32";

export function resolveEvidenceBase({
  evidenceDir,
  baseDir = scriptDir,
  tmpDir = tmpdir(),
} = {}) {
  if (typeof evidenceDir === "string" && evidenceDir.trim().length > 0) {
    return path.resolve(evidenceDir);
  }
  const candidateRoot = path.resolve(baseDir, "../../../..");
  const insideRepo =
    existsSync(path.join(candidateRoot, ".git")) ||
    (existsSync(path.join(candidateRoot, "package.json")) &&
      existsSync(
        path.join(candidateRoot, ".agents", "skills", "verify-linger"),
      ));
  if (insideRepo) {
    return path.join(candidateRoot, "test-results", "verify-linger");
  }
  return path.join(tmpDir, "linger-verify-network-faults");
}

const FAULT_MODES = new Set([
  "pass",
  "offline",
  "rate_limit",
  "error_503",
  "timeout",
  "drop_after_bytes",
  "corrupt_body",
]);

// --- Exported helpers -----------------------------------------------------

export { verifySha256 };

function normalizeFault(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Fault payload must be a JSON object");
  }
  const mode = input.mode;
  if (typeof mode !== "string" || !FAULT_MODES.has(mode)) {
    throw new Error(`Unsupported fault mode: ${String(mode)}`);
  }
  const normalized = { mode };
  if (mode === "drop_after_bytes") {
    const limit =
      input.byteLimit === undefined ? 1024 : Number(input.byteLimit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error("drop_after_bytes requires a positive integer byteLimit");
    }
    normalized.byteLimit = limit;
  }
  if (mode === "rate_limit") {
    const retryAfter =
      input.retryAfterSeconds === undefined
        ? 2
        : Number(input.retryAfterSeconds);
    if (!Number.isInteger(retryAfter) || retryAfter < 0) {
      throw new Error(
        "rate_limit requires a non-negative integer retryAfterSeconds",
      );
    }
    normalized.retryAfterSeconds = retryAfter;
  }
  return normalized;
}

function safeBearerMatch(authHeader, expectedToken) {
  if (typeof authHeader !== "string") return false;
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Request body is not valid JSON"));
      }
    });
  });
}

function listenLoopback(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

export async function startUpstreamFixture({ port = 0 } = {}) {
  const artifact = Buffer.alloc(64 * 1024);
  for (let i = 0; i < artifact.length; i += 1) {
    artifact[i] = (i * 31 + 17) & 0xff;
  }
  const artifactSha256 = createHash("sha256").update(artifact).digest("hex");
  const sockets = new Set();
  const timers = new Set();

  const server = http.createServer((req, res) => {
    req.socket?.setNoDelay?.(true);
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && parsed.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"ok"}\n');
      return;
    }

    if (req.method === "GET" && parsed.pathname === "/artifact-sha256") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`${artifactSha256}\n`);
      return;
    }

    if (req.method === "GET" && parsed.pathname === "/artifact") {
      const rangeHeader = req.headers.range;
      let start = 0;
      let end = artifact.length - 1;
      let status = 200;

      if (typeof rangeHeader === "string") {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          res.writeHead(416, { "Content-Range": `bytes */${artifact.length}` });
          res.end();
          return;
        }
        start = Number(match[1]);
        end = match[2]
          ? Math.min(Number(match[2]), artifact.length - 1)
          : artifact.length - 1;
        if (start >= artifact.length || start > end) {
          res.writeHead(416, { "Content-Range": `bytes */${artifact.length}` });
          res.end();
          return;
        }
        status = 206;
      }

      const slice = artifact.subarray(start, end + 1);
      const headers = {
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Length": String(slice.length),
      };
      if (status === 206) {
        headers["Content-Range"] = `bytes ${start}-${end}/${artifact.length}`;
      }
      res.writeHead(status, headers);

      const chunkSize = 4096;
      let offset = 0;
      const writeNext = () => {
        if (res.destroyed || res.writableEnded) return;
        if (offset >= slice.length) {
          res.end();
          return;
        }
        const chunk = slice.subarray(offset, offset + chunkSize);
        offset += chunk.length;
        const canContinue = res.write(chunk);
        if (offset >= slice.length) {
          res.end();
          return;
        }
        if (canContinue) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            writeNext();
          }, 2);
          timers.add(timer);
        } else {
          res.once("drain", writeNext);
        }
      };
      writeNext();
      return;
    }

    if (req.method === "GET" && parsed.pathname === "/stream") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Transfer-Encoding": "chunked",
      });
      let lineIndex = 0;
      const totalLines = 40;
      const emit = () => {
        if (res.destroyed || res.writableEnded) return;
        if (lineIndex >= totalLines) {
          res.end();
          return;
        }
        res.write(
          `event-${String(lineIndex).padStart(3, "0")}: payload-chunk-data\n`,
        );
        lineIndex += 1;
        const timer = setTimeout(() => {
          timers.delete(timer);
          emit();
        }, 10);
        timers.add(timer);
      };
      emit();
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"error":"not_found"}\n');
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const actualPort = await listenLoopback(server, port);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await closeServer(server);
  }

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    artifactBytes: artifact.length,
    artifactSha256,
    close,
  };
}

export async function startFaultProxy({
  port = 0,
  controlPort = 0,
  initialFault = { mode: "pass" },
} = {}) {
  let fault = normalizeFault(initialFault);
  const token = randomBytes(32).toString("hex");
  const sockets = new Set();
  const timers = new Set();
  const stats = {
    requests: 0,
    connects: 0,
    byMode: {
      pass: 0,
      offline: 0,
      rate_limit: 0,
      error_503: 0,
      timeout: 0,
      drop_after_bytes: 0,
      corrupt_body: 0,
    },
    droppedConnections: 0,
    corruptedResponses: 0,
  };

  function trackSocket(socket) {
    if (!socket) return;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  }

  function scheduleDestroy(fn) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, 10);
    timer.unref?.();
    timers.add(timer);
  }

  const proxyServer = http.createServer((req, res) => {
    req.socket?.setNoDelay?.(true);
    const activeFault = { ...fault };
    stats.requests += 1;
    stats.byMode[activeFault.mode] += 1;

    if (activeFault.mode === "offline") {
      res.writeHead(503, {
        "Content-Type": "application/json",
        "X-Linger-Fault": "offline",
        Connection: "close",
      });
      res.end('{"error":"offline"}\n');
      return;
    }

    if (activeFault.mode === "rate_limit") {
      const retryAfter = String(activeFault.retryAfterSeconds ?? 2);
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": retryAfter,
        "X-Linger-Fault": "rate_limit",
      });
      res.end(
        `${JSON.stringify({ error: "rate_limit", retry_after: Number(retryAfter) })}\n`,
      );
      return;
    }

    if (activeFault.mode === "error_503") {
      res.writeHead(503, {
        "Content-Type": "application/json",
        "X-Linger-Fault": "error_503",
      });
      res.end('{"error":"service_unavailable"}\n');
      return;
    }

    if (activeFault.mode === "timeout") {
      // Intentionally hold the response open until the client aborts or closes.
      req.resume();
      return;
    }

    let targetUrl;
    try {
      const rawUrl = req.url ?? "/";
      targetUrl = /^https?:\/\//i.test(rawUrl)
        ? new URL(rawUrl)
        : new URL(rawUrl, `http://${req.headers.host}`);
      if (targetUrl.protocol !== "http:") {
        throw new Error("Only http forward targets are supported");
      }
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end('{"error":"invalid_target_url"}\n');
      return;
    }

    const forwardHeaders = { ...req.headers, host: targetUrl.host };
    delete forwardHeaders["proxy-connection"];
    delete forwardHeaders["proxy-authorization"];

    const upstreamReq = http.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || 80,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        if (activeFault.mode === "pass") {
          res.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
          upstreamRes.pipe(res);
          return;
        }

        if (activeFault.mode === "drop_after_bytes") {
          const byteLimit = activeFault.byteLimit ?? 1024;
          res.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
          res.flushHeaders?.();
          let sent = 0;
          let dropped = false;
          const cut = () => {
            stats.droppedConnections += 1;
            upstreamRes.destroy();
            upstreamReq.destroy();
            res.socket?.destroy();
          };
          upstreamRes.on("data", (chunk) => {
            if (dropped) return;
            if (sent + chunk.length < byteLimit) {
              sent += chunk.length;
              res.write(chunk);
              return;
            }
            dropped = true;
            upstreamRes.pause();
            const remainder = Math.max(0, byteLimit - sent);
            if (remainder > 0) {
              res.write(chunk.subarray(0, remainder), () => {
                scheduleDestroy(cut);
              });
            } else {
              scheduleDestroy(cut);
            }
          });
          upstreamRes.on("end", () => {
            if (!dropped) res.end();
          });
          upstreamRes.on("error", () => {
            if (!dropped) res.socket?.destroy();
          });
          return;
        }

        if (activeFault.mode === "corrupt_body") {
          res.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
          let flipped = false;
          upstreamRes.on("data", (chunk) => {
            if (!flipped && chunk.length > 0) {
              const copy = Buffer.from(chunk);
              copy[0] ^= 0xff;
              flipped = true;
              stats.corruptedResponses += 1;
              res.write(copy);
              return;
            }
            res.write(chunk);
          });
          upstreamRes.on("end", () => res.end());
          upstreamRes.on("error", () => res.socket?.destroy());
        }
      },
    );

    upstreamReq.on("socket", (socket) => trackSocket(socket));
    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end('{"error":"bad_gateway"}\n');
      } else {
        res.socket?.destroy();
      }
    });
    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  });

  proxyServer.on("connect", (req, clientSocket, head) => {
    trackSocket(clientSocket);
    const activeFault = { ...fault };
    stats.connects += 1;
    stats.byMode[activeFault.mode] += 1;

    if (activeFault.mode === "offline") {
      clientSocket.destroy();
      return;
    }
    if (activeFault.mode === "rate_limit") {
      const retryAfter = String(activeFault.retryAfterSeconds ?? 2);
      clientSocket.end(
        `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retryAfter}\r\nX-Linger-Fault: rate_limit\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    if (activeFault.mode === "error_503") {
      clientSocket.end(
        "HTTP/1.1 503 Service Unavailable\r\nX-Linger-Fault: error_503\r\nConnection: close\r\n\r\n",
      );
      return;
    }
    if (activeFault.mode === "timeout") {
      return;
    }

    const rawTarget = String(req.url ?? "");
    const lastColon = rawTarget.lastIndexOf(":");
    const targetHost =
      lastColon > 0
        ? rawTarget.slice(0, lastColon).replace(/^\[|\]$/g, "")
        : "";
    const targetPort =
      lastColon > 0 ? Number(rawTarget.slice(lastColon + 1)) : 0;
    if (!targetHost || !Number.isInteger(targetPort) || targetPort <= 0) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstreamSocket = net.connect(targetPort, targetHost, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstreamSocket.write(head);

      if (activeFault.mode === "pass") {
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
        return;
      }

      if (activeFault.mode === "drop_after_bytes") {
        const byteLimit = activeFault.byteLimit ?? 1024;
        let sent = 0;
        let dropped = false;
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.on("data", (chunk) => {
          if (dropped) return;
          if (sent + chunk.length < byteLimit) {
            sent += chunk.length;
            clientSocket.write(chunk);
            return;
          }
          dropped = true;
          const remainder = Math.max(0, byteLimit - sent);
          const cut = () => {
            stats.droppedConnections += 1;
            upstreamSocket.destroy();
            clientSocket.destroy();
          };
          if (remainder > 0) {
            clientSocket.write(chunk.subarray(0, remainder), () => {
              scheduleDestroy(cut);
            });
          } else {
            scheduleDestroy(cut);
          }
        });
        return;
      }

      if (activeFault.mode === "corrupt_body") {
        let flipped = false;
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.on("data", (chunk) => {
          if (!flipped && chunk.length > 0) {
            const copy = Buffer.from(chunk);
            copy[0] ^= 0xff;
            flipped = true;
            stats.corruptedResponses += 1;
            clientSocket.write(copy);
            return;
          }
          clientSocket.write(chunk);
        });
      }
    });

    trackSocket(upstreamSocket);
    upstreamSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstreamSocket.destroy());
    clientSocket.on("close", () => upstreamSocket.destroy());
    upstreamSocket.on("close", () => clientSocket.destroy());
  });

  proxyServer.on("connection", trackSocket);

  let closed = false;
  let controlServer;
  async function close() {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all([closeServer(proxyServer), closeServer(controlServer)]);
  }

  controlServer = http.createServer(async (req, res) => {
    if (!safeBearerMatch(req.headers.authorization, token)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end('{"error":"unauthorized"}\n');
      return;
    }

    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && parsed.pathname === "/stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        `${JSON.stringify({
          fault: { ...fault },
          stats: { ...stats, byMode: { ...stats.byMode } },
        })}\n`,
      );
      return;
    }

    if (req.method === "POST" && parsed.pathname === "/fault") {
      try {
        const body = await readJsonBody(req);
        fault = normalizeFault(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`${JSON.stringify({ fault: { ...fault } })}\n`);
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          `${JSON.stringify({
            error: "invalid_fault",
            message: error instanceof Error ? error.message : String(error),
          })}\n`,
        );
      }
      return;
    }

    if (req.method === "POST" && parsed.pathname === "/shutdown") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"shutting_down"}\n');
      res.once("finish", () => {
        void close();
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"error":"not_found"}\n');
  });

  controlServer.on("connection", trackSocket);

  const [actualProxyPort, actualControlPort] = await Promise.all([
    listenLoopback(proxyServer, port),
    listenLoopback(controlServer, controlPort),
  ]);

  return {
    proxyUrl: `http://127.0.0.1:${actualProxyPort}`,
    controlUrl: `http://127.0.0.1:${actualControlPort}`,
    port: actualProxyPort,
    controlPort: actualControlPort,
    token,
    setFault(next) {
      fault = normalizeFault(next);
      return { ...fault };
    },
    getStats() {
      return { ...stats, byMode: { ...stats.byMode } };
    },
    close,
  };
}

function httpViaProxy(
  proxyPort,
  targetUrl,
  { headers = {}, signal, allowPartial = false } = {},
) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const chunks = [];
    let settled = false;
    let statusCode = 0;
    let responseHeaders = {};

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers: {
          host: parsed.host,
          connection: "close",
          ...headers,
        },
        signal,
      },
      (res) => {
        statusCode = res.statusCode ?? 0;
        responseHeaders = res.headers;
        let dropped = false;

        res.on("data", (chunk) => chunks.push(chunk));
        res.on("aborted", () => {
          dropped = true;
        });
        res.on("error", (error) => {
          dropped = true;
          if (allowPartial) {
            finishResolve({
              status: statusCode,
              headers: responseHeaders,
              body: Buffer.concat(chunks),
              dropped: true,
            });
          } else {
            finishReject(error);
          }
        });
        res.on("end", () => {
          if (dropped || !res.complete) {
            if (allowPartial) {
              finishResolve({
                status: statusCode,
                headers: responseHeaders,
                body: Buffer.concat(chunks),
                dropped: true,
              });
            } else {
              finishReject(new Error("Premature close before complete body"));
            }
            return;
          }
          finishResolve({
            status: statusCode,
            headers: responseHeaders,
            body: Buffer.concat(chunks),
            dropped: false,
          });
        });
        res.on("close", () => {
          if (settled) return;
          if (!res.complete) {
            if (allowPartial) {
              finishResolve({
                status: statusCode,
                headers: responseHeaders,
                body: Buffer.concat(chunks),
                dropped: true,
              });
            } else {
              finishReject(new Error("Connection closed before complete body"));
            }
          }
        });
      },
    );

    req.on("error", (error) => {
      if (allowPartial && chunks.length > 0) {
        finishResolve({
          status: statusCode,
          headers: responseHeaders,
          body: Buffer.concat(chunks),
          dropped: true,
        });
        return;
      }
      finishReject(error);
    });
    req.end();
  });
}

export async function runSelfTest({
  evidenceBase = resolveEvidenceBase(),
} = {}) {
  mkdirSync(evidenceBase, { recursive: true, mode: 0o700 });
  const evidenceDir = mkdtempSync(path.join(evidenceBase, "network-faults."));
  if (!isWindows) chmodSync(evidenceDir, 0o700);

  const logLines = [];
  const log = (line) => {
    logLines.push(`${new Date().toISOString()} ${line}`);
  };

  const upstream = await startUpstreamFixture();
  const proxy = await startFaultProxy();
  const checks = [];

  async function setControlFault(payload) {
    const res = await fetch(`${proxy.controlUrl}/fault`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${proxy.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Control API POST /fault failed: HTTP ${res.status}`);
    }
    return res.json();
  }

  async function runCheck(name, fn) {
    const startedAt = Date.now();
    try {
      const details = await fn();
      checks.push({
        name,
        passed: true,
        durationMs: Date.now() - startedAt,
        details,
      });
      log(`[PASS] ${name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      checks.push({
        name,
        passed: false,
        durationMs: Date.now() - startedAt,
        error: message,
      });
      log(`[FAIL] ${name}: ${message}`);
    }
  }

  try {
    // 1. offline-vs-loopback
    await runCheck("offline-vs-loopback", async () => {
      await setControlFault({ mode: "offline" });
      const proxied = await httpViaProxy(proxy.port, `${upstream.url}/health`);
      if (
        proxied.status !== 503 ||
        proxied.headers["x-linger-fault"] !== "offline"
      ) {
        throw new Error(
          `Expected 503 X-Linger-Fault: offline via proxy, got ${proxied.status}`,
        );
      }
      const direct = await fetch(`${upstream.url}/health`);
      if (direct.status !== 200) {
        throw new Error(
          `Expected direct loopback /health 200, got ${direct.status}`,
        );
      }
      return {
        proxiedStatus: proxied.status,
        proxiedFaultHeader: proxied.headers["x-linger-fault"],
        directStatus: direct.status,
      };
    });

    // 2. mid-stream-drop
    await runCheck("mid-stream-drop", async () => {
      await setControlFault({ mode: "drop_after_bytes", byteLimit: 64 });
      const result = await httpViaProxy(proxy.port, `${upstream.url}/stream`, {
        signal: AbortSignal.timeout(4_000),
        allowPartial: true,
      });
      if (!result.dropped) {
        throw new Error("Expected /stream to drop mid-transfer");
      }
      return {
        status: result.status,
        bytesReceived: result.body.length,
        dropped: result.dropped,
      };
    });

    // 3. transient-flap
    await runCheck("transient-flap", async () => {
      await setControlFault({ mode: "offline" });
      const duringOutage = await httpViaProxy(
        proxy.port,
        `${upstream.url}/health`,
      );
      if (duringOutage.status !== 503) {
        throw new Error(
          `Expected 503 during outage, got ${duringOutage.status}`,
        );
      }
      await setControlFault({ mode: "pass" });
      const recovered = await httpViaProxy(
        proxy.port,
        `${upstream.url}/health`,
      );
      if (recovered.status !== 200) {
        throw new Error(`Expected 200 after recovery, got ${recovered.status}`);
      }
      return {
        outageStatus: duringOutage.status,
        recoveredStatus: recovered.status,
      };
    });

    // 4. rate-limit-vs-5xx-vs-timeout
    await runCheck("rate-limit-vs-5xx-vs-timeout", async () => {
      await setControlFault({ mode: "rate_limit", retryAfterSeconds: 2 });
      const rateLimited = await httpViaProxy(
        proxy.port,
        `${upstream.url}/health`,
      );
      if (
        rateLimited.status !== 429 ||
        rateLimited.headers["retry-after"] !== "2"
      ) {
        throw new Error(
          `Expected 429 Retry-After: 2, got ${rateLimited.status} (${rateLimited.headers["retry-after"]})`,
        );
      }

      await setControlFault({ mode: "error_503" });
      const err503 = await httpViaProxy(proxy.port, `${upstream.url}/health`);
      if (err503.status !== 503) {
        throw new Error(`Expected 503, got ${err503.status}`);
      }

      await setControlFault({ mode: "timeout" });
      let timeoutErrorName;
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 150);
      try {
        await httpViaProxy(proxy.port, `${upstream.url}/health`, {
          signal: controller.signal,
        });
        throw new Error("Timeout mode unexpectedly completed");
      } catch (error) {
        timeoutErrorName = error?.name ?? String(error);
        if (timeoutErrorName !== "AbortError") {
          throw new Error(`Expected AbortError, got ${timeoutErrorName}`, {
            cause: error,
          });
        }
      } finally {
        clearTimeout(abortTimer);
      }

      return {
        rateLimitStatus: rateLimited.status,
        retryAfter: rateLimited.headers["retry-after"],
        error503Status: err503.status,
        timeoutErrorName,
      };
    });

    // 5. download-range-resume
    await runCheck("download-range-resume", async () => {
      await setControlFault({ mode: "pass" });
      const shaRes = await httpViaProxy(
        proxy.port,
        `${upstream.url}/artifact-sha256`,
      );
      const expectedSha = shaRes.body.toString("utf8").trim();

      await setControlFault({ mode: "drop_after_bytes", byteLimit: 16_384 });
      const firstPart = await httpViaProxy(
        proxy.port,
        `${upstream.url}/artifact`,
        {
          signal: AbortSignal.timeout(4_000),
          allowPartial: true,
        },
      );
      if (
        !firstPart.dropped ||
        firstPart.body.length === 0 ||
        firstPart.body.length >= upstream.artifactBytes
      ) {
        throw new Error(
          `Expected partial drop before ${upstream.artifactBytes} bytes, got dropped=${firstPart.dropped} bytes=${firstPart.body.length}`,
        );
      }

      await setControlFault({ mode: "pass" });
      const secondPart = await httpViaProxy(
        proxy.port,
        `${upstream.url}/artifact`,
        {
          headers: { Range: `bytes=${firstPart.body.length}-` },
        },
      );
      if (secondPart.status !== 206) {
        throw new Error(
          `Expected 206 Partial Content on Range resume, got ${secondPart.status}`,
        );
      }

      const full = Buffer.concat([firstPart.body, secondPart.body]);
      const digest = await verifySha256(full, expectedSha);
      if (!digest.ok || full.length !== upstream.artifactBytes) {
        throw new Error(
          `Resumed artifact mismatch: len=${full.length} expectedLen=${upstream.artifactBytes} shaOk=${digest.ok}`,
        );
      }
      return {
        firstBytes: firstPart.body.length,
        resumeStatus: secondPart.status,
        resumedBytes: secondPart.body.length,
        totalBytes: full.length,
        sha256Verified: digest.ok,
      };
    });

    // 6. corrupt-sha256-rejected
    await runCheck("corrupt-sha256-rejected", async () => {
      await setControlFault({ mode: "corrupt_body" });
      const corrupted = await httpViaProxy(
        proxy.port,
        `${upstream.url}/artifact`,
      );
      if (corrupted.status !== 200) {
        throw new Error(
          `Expected 200 on corrupt_body, got ${corrupted.status}`,
        );
      }
      if (corrupted.body.length !== upstream.artifactBytes) {
        throw new Error(
          `corrupt_body changed payload length: ${corrupted.body.length} != ${upstream.artifactBytes}`,
        );
      }
      const digest = await verifySha256(
        corrupted.body,
        upstream.artifactSha256,
      );
      if (digest.ok) {
        throw new Error("verifySha256 unexpectedly accepted corrupted payload");
      }
      return {
        status: corrupted.status,
        bytesPreserved: corrupted.body.length === upstream.artifactBytes,
        sha256Rejected: !digest.ok,
      };
    });
  } finally {
    await proxy.close();
    await upstream.close();
  }

  const allPassed = checks.length === 6 && checks.every((c) => c.passed);
  const exitCode = allPassed ? 0 : 1;
  const proof = {
    feature: "network-faults-self-test",
    platform: process.platform,
    status: exitCode === 0 ? "passed" : "failed",
    checks,
    stats: proxy.getStats(),
  };

  writeFileSync(
    path.join(evidenceDir, "proof.json"),
    `${JSON.stringify(proof, null, 2)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(path.join(evidenceDir, "run.log"), `${logLines.join("\n")}\n`, {
    mode: 0o600,
  });
  writeFileSync(path.join(evidenceDir, "exit-code.txt"), `${exitCode}\n`, {
    mode: 0o600,
  });

  return {
    status: proof.status,
    exitCode,
    evidenceDir,
    checks,
    proof,
  };
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node .agents/skills/verify-linger/scripts/verify-network-faults.mjs \\",
      "  [--mode self-test|proxy] [--port <n>] [--control-port <n>] [--evidence-dir <dir>]",
      "",
      "Modes:",
      "  self-test  Run all 6 deterministic loopback fault-injection proofs (default).",
      "  proxy      Start the loopback HTTP/CONNECT fault proxy and Bearer-authenticated control API.",
      "",
      "Options:",
      "  --evidence-dir <dir>  Directory for proof/token artifacts (defaults to repo test-results/verify-linger",
      "                        when run inside a checkout, or os.tmpdir()/linger-verify-network-faults standalone).",
      "",
      "Fault modes accepted by POST /fault:",
      "  pass, offline, rate_limit, error_503, timeout, drop_after_bytes, corrupt_body",
      "",
    ].join("\n"),
  );
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      mode: { type: "string", default: "self-test" },
      port: { type: "string", default: "0" },
      "control-port": { type: "string", default: "0" },
      "evidence-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const evidenceBase = resolveEvidenceBase({
    evidenceDir: options["evidence-dir"],
  });

  if (options.mode === "self-test") {
    const result = await runSelfTest({ evidenceBase });
    process.stdout.write(
      `${JSON.stringify({ status: result.status, evidenceDir: result.evidenceDir, passed: result.checks.filter((c) => c.passed).length, total: result.checks.length })}\n`,
    );
    process.exit(result.exitCode);
  }

  if (options.mode === "proxy") {
    const port = Number(options.port);
    const controlPort = Number(options["control-port"]);
    if (
      !Number.isInteger(port) ||
      port < 0 ||
      !Number.isInteger(controlPort) ||
      controlPort < 0
    ) {
      process.stderr.write("Invalid --port or --control-port.\n");
      process.exit(2);
    }
    mkdirSync(evidenceBase, { recursive: true, mode: 0o700 });
    const runtimeDir = mkdtempSync(
      path.join(evidenceBase, "network-faults-proxy."),
    );
    if (!isWindows) chmodSync(runtimeDir, 0o700);
    const proxy = await startFaultProxy({ port, controlPort });
    // Store the Bearer control token only in a private 0600 file; never print it.
    const tokenFile = path.join(runtimeDir, "control.token");
    writeFileSync(tokenFile, `${proxy.token}\n`, { mode: 0o600 });
    process.stdout.write(
      `${JSON.stringify({
        proxyUrl: proxy.proxyUrl,
        controlUrl: proxy.controlUrl,
        tokenFile,
      })}\n`,
    );
    const stop = async () => {
      await proxy.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
    return;
  }

  process.stderr.write(`Unknown --mode: ${options.mode}\n`);
  printUsage();
  process.exit(2);
}

if (isDirectRun(import.meta.url)) {
  await main();
}
