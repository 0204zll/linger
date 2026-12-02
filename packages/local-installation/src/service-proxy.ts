// The Desktop passes the proxy it resolved (from login shell or system proxy)
// under these names, not as HTTPS_PROXY / NO_PROXY, so that only TeamHub and
// node-services get it: every https call TeamHub makes to the outside (voice
// keys and file transcription, Composio, web search, connected-app file
// transfers) and the voice workers' Soniox and xAI websockets. The installer's
// own downloads, pnpm, the local models, LiveKit and the web server keep
// connecting as they did.
export const SYSTEM_PROXY_VARIABLE = "LINGER_SYSTEM_HTTPS_PROXY";
export const SYSTEM_NO_PROXY_VARIABLE = "LINGER_SYSTEM_NO_PROXY";

// Services reach each other over loopback, which a proxy must never carry.
const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
export const DEFAULT_NO_PROXY = LOOPBACK.join(",");

// Reject ASCII control characters before URL parsing (WHATWG URL strips CR/LF/TAB)
// and before publishing values into generated dotenv files.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/**
 * Parses and validates the syntactic shape of a single-line proxy URL
 * (no ASCII control characters, non-empty hostname, no path/query/hash).
 * Callers apply their own allowed-scheme and credential rules.
 */
export function parseProxyUrl(value: string | undefined): URL | undefined {
  if (!value || CONTROL_CHAR.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed.hostname) return undefined;
  if (
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  )
    return undefined;
  return parsed;
}

/**
 * Validates a proxy URL for HTTP/HTTPS proxy tunneling. Non-HTTP schemes such
 * as `socks5://`, malformed URLs, or values with control characters return
 * undefined.
 */
export function httpProxyUrl(value: string | undefined): string | undefined {
  const parsed = parseProxyUrl(value);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
    return undefined;
  return value!.trim();
}

/** Splits and sanitizes a comma-separated NO_PROXY value. */
export function noProxyEntries(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !CONTROL_CHAR.test(entry));
}

/** Deduplicates and normalizes a NO_PROXY value, or undefined when empty. */
export function normalizeNoProxy(
  value: string | undefined,
): string | undefined {
  const entries = [...new Set(noProxyEntries(value))];
  return entries.length > 0 ? entries.join(",") : undefined;
}

/**
 * The variables TeamHub and node-services add to `env` for the system or login
 * shell proxy: none when the person set HTTPS_PROXY themselves (the services
 * already inherit it) or no valid HTTP/HTTPS proxy was passed. NO_PROXY keeps
 * the person's entries, under the name they used, merges any login-shell
 * NO_PROXY entries passed in `LINGER_SYSTEM_NO_PROXY`, and adds loopback.
 */
export function systemProxyEnvironment(
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  // Read by their literal names: the env inventory check finds only literal reads.
  const proxy = httpProxyUrl(env.LINGER_SYSTEM_HTTPS_PROXY);
  const inheritedNoProxy = env.LINGER_SYSTEM_NO_PROXY;
  if (
    !proxy ||
    Object.entries(env).some(
      ([key, value]) =>
        key.toUpperCase() === "HTTPS_PROXY" && Boolean(value?.trim()),
    )
  )
    return {};
  // Windows treats differing-case names as one variable; preserve existing casing
  // and never emit duplicate spellings.
  const existingNoProxyKey =
    env.NO_PROXY !== undefined
      ? "NO_PROXY"
      : env.no_proxy !== undefined
        ? "no_proxy"
        : Object.keys(env).find((key) => key.toUpperCase() === "NO_PROXY");
  const noProxyName = existingNoProxyKey ?? "NO_PROXY";
  const entries = [
    ...noProxyEntries(existingNoProxyKey ? env[existingNoProxyKey] : undefined),
    ...noProxyEntries(inheritedNoProxy),
    ...LOOPBACK,
  ];
  return {
    HTTPS_PROXY: proxy,
    [noProxyName]: [...new Set(entries)].join(","),
  };
}
