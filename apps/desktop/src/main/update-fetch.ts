import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

// The same limit as fetch.
const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// A connection that sends nothing for this long fails the request.
const IDLE_TIMEOUT_MS = 5 * 60_000;

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(
    typeof reason === "string" && reason
      ? reason
      : "The operation was aborted.",
  );
  error.name = "AbortError";
  return error;
}

/**
 * GETs an update feed file through Node's own HTTP client instead of the
 * global fetch, following redirects like fetch does. The undici behind fetch
 * in Electron's Node (7.x) throws an uncaught `assert(!this.paused)` from the
 * socket's 'end' event when a `Connection: close` response ends while a slow
 * consumer has paused its parser, which Electron shows as a main-process
 * crash dialog. node:http pauses the socket instead and reports a dropped
 * connection as an error on the body. A non-2xx response has no body.
 */
export async function updateFetch(
  url: URL,
  init?: RequestInit,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) throw abortReason(signal);
  const extraHeaders: Record<string, string> = {};
  if (init?.headers) {
    for (const [key, value] of new Headers(init.headers)) {
      extraHeaders[key] = value;
    }
  }
  let target = url;
  for (let redirects = 0; ; redirects += 1) {
    if (signal?.aborted) throw abortReason(signal);
    const response = await get(target, extraHeaders, signal);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (REDIRECTS.has(status) && location) {
      response.destroy();
      if (redirects >= MAX_REDIRECTS)
        throw new Error(`${url.pathname} redirected too many times`);
      target = new URL(location, target);
      continue;
    }
    if (status < 200 || status > 599) {
      response.destroy();
      throw new Error(`${target.pathname} returned ${status}`);
    }
    const hasBody = status < 300 && status !== 204 && status !== 205;
    if (!hasBody) response.destroy();
    const headers = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else if (typeof value === "string") {
        headers.set(key, value);
      }
    }
    return new Response(
      hasBody ? (Readable.toWeb(response) as ReadableStream) : null,
      { status, statusText: response.statusMessage, headers },
    );
  }
}

function get(
  url: URL,
  extraHeaders: Record<string, string>,
  signal?: AbortSignal,
): Promise<http.IncomingMessage> {
  const client =
    url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
  if (!client)
    return Promise.reject(new Error(`Unsupported protocol ${url.protocol}`));
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    let settledResponse: http.IncomingMessage | undefined;
    const onAbort = () => {
      const error = abortReason(signal!);
      settledResponse?.destroy(error);
      request.destroy(error);
      reject(error);
    };
    const cleanupAbort = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const request = client.get(
      url,
      {
        headers: {
          accept: "*/*",
          "user-agent": "Linger",
          ...extraHeaders,
        },
      },
      (response) => {
        if (signal?.aborted) {
          const error = abortReason(signal);
          response.destroy(error);
          cleanupAbort();
          reject(error);
          return;
        }
        settledResponse = response;
        response.once("close", cleanupAbort);
        resolve(response);
      },
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    request.once("close", () => {
      if (!settledResponse) cleanupAbort();
    });
    request.on("error", (error) => {
      cleanupAbort();
      reject(error);
    });
    // Also bounds a stalled body: destroying the request ends its response
    // with an error.
    request.setTimeout(IDLE_TIMEOUT_MS, () =>
      request.destroy(new Error(`${url.pathname} timed out`)),
    );
  });
}
