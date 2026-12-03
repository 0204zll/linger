const LOOPBACK_LIVEKIT_STRIPPED_PROXY_VARS = new Set([
  "HTTP_PROXY",
  "ALL_PROXY",
]);

const IPV4_LOOPBACK_HOST = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * Reports whether a LiveKit endpoint uses plain `ws:` or `http:` on a loopback
 * host. The native LiveKit client ignores `NO_PROXY` for loopback HTTP/WS
 * connections, so plain loopback endpoints strip `HTTP_PROXY` and `ALL_PROXY`
 * while keeping `HTTPS_PROXY` and `NO_PROXY` for outbound cloud providers.
 */
export function isLoopbackLiveKitUrl(livekitUrl: string | undefined): boolean {
  const trimmed = livekitUrl?.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    (host.endsWith(".localhost") && host.length > ".localhost".length) ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    IPV4_LOOPBACK_HOST.test(host)
  );
}

/**
 * Returns a copy of `env` with `HTTP_PROXY` and `ALL_PROXY` (matched
 * case-insensitively) removed when `livekitUrl` is a plain loopback `ws:` or
 * `http:` endpoint. Preserves `HTTPS_PROXY`, `https_proxy`, `NO_PROXY`, and
 * `no_proxy`, and preserves all proxy variables for non-loopback, `wss:`, or
 * invalid URLs.
 */
export function sanitizeLiveKitProxyEnv(
  env: NodeJS.ProcessEnv,
  livekitUrl: string | undefined,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  applyLiveKitProxyEnv(sanitized, livekitUrl);
  return sanitized;
}

/**
 * Removes `HTTP_PROXY` and `ALL_PROXY` (matched case-insensitively) from `env`
 * in place when `livekitUrl` is a plain loopback `ws:` or `http:` endpoint.
 * Used by standalone worker entrypoints before LiveKit connects or forks jobs.
 */
export function applyLiveKitProxyEnv(
  env: NodeJS.ProcessEnv,
  livekitUrl: string | undefined,
): boolean {
  if (!isLoopbackLiveKitUrl(livekitUrl)) return false;
  let changed = false;
  for (const key of Object.keys(env)) {
    if (LOOPBACK_LIVEKIT_STRIPPED_PROXY_VARS.has(key.toUpperCase())) {
      delete env[key];
      changed = true;
    }
  }
  return changed;
}
