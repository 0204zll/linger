import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Minimum extracted body length (Unicode characters) for a complete open. */
export const minWebBodyLength = 200;

export type WebPageSignal = "ok" | "login" | "captcha" | "short_body";

export interface StructuredPageSignals {
  readonly url: string;
  readonly httpStatus: number;
  readonly wwwAuthenticate: boolean;
  readonly cfMitigatedChallenge: boolean;
  readonly hasPasswordInput: boolean;
  readonly iframeUrls: readonly string[];
  readonly bodyLength: number;
}

export interface HostLookupFn {
  (hostname: string): Promise<readonly string[]>;
}

const ssoExactHosts = new Set([
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "idmsa.apple.com",
  "login.salesforce.com",
  "accounts.feishu.cn",
  "accounts.larksuite.com",
  "passport.feishu.cn",
  "passport.larksuite.com",
  "login.yahoo.com",
  "signin.aws.amazon.com",
  "sso.godaddy.com",
  "id.atlassian.com",
  "auth.atlassian.com",
]);

const ssoSuffixHosts = [
  ".auth0.com",
  ".okta.com",
  ".oktapreview.com",
  ".okta-emea.com",
  ".onelogin.com",
  ".duosecurity.com",
  ".pingidentity.com",
  ".b2clogin.com",
];

const metadataHosts = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
]);

function normalizeHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase().replace(/\.+$/u, "");
  if (trimmed.startsWith("[") && trimmed.endsWith("]"))
    return trimmed.slice(1, -1);
  return trimmed;
}

function parseIPv4(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map((p) => (/^\d+$/u.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return undefined;
  return nums;
}

function isNonPublicIPv4(octets: number[]): boolean {
  const [a, b, c, d] = octets as [number, number, number, number];
  // 0.0.0.0/8 (this network), 10.0.0.0/8 (RFC1918), 127.0.0.0/8 (loopback)
  if (a === 0 || a === 10 || a === 127) return true;
  // 100.64.0.0/10 (CGNAT / Tailscale) + 100.100.100.200 (Alibaba IMDS)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254.0.0/16 (link-local / AWS & GCP IMDS)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  if (a >= 224) return true;
  // 192.0.0.0/24, 192.0.2.0/24, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  return false;
}

function expandIPv6(address: string): number[] | undefined {
  let clean = address.toLowerCase();
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);

  // Handle IPv4-embedded suffix such as ::ffff:127.0.0.1.
  const lastColon = clean.lastIndexOf(":");
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4(clean.slice(lastColon + 1));
    if (!v4) return undefined;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const sides = clean.split("::");
  if (sides.length > 2) return undefined;
  const left = sides[0] ? sides[0].split(":") : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (sides.length === 1 && missing !== 0)) return undefined;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return undefined;
  const parsed = groups.map((g) =>
    /^[0-9a-f]{1,4}$/u.test(g) ? Number.parseInt(g, 16) : -1,
  );
  if (parsed.some((n) => n < 0)) return undefined;
  return parsed;
}

/** Reports whether an IPv4 or IPv6 literal is private, loopback, link-local, ULA, or disallowed. */
export function isNonPublicIP(rawAddress: string): boolean {
  const addr = normalizeHost(rawAddress);
  const version = isIP(addr);
  if (version === 4) {
    const octets = parseIPv4(addr);
    return !octets || isNonPublicIPv4(octets);
  }
  if (version === 6) {
    const groups = expandIPv6(addr);
    if (!groups) return true;
    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      return isNonPublicIPv4([
        groups[6]! >> 8,
        groups[6]! & 0xff,
        groups[7]! >> 8,
        groups[7]! & 0xff,
      ]);
    }
    // :: (unspecified) and ::1 (loopback)
    const allZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
    if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true;
    const first = groups[0]!;
    // fc00::/7 (ULA, includes fd00:ec2::254 AWS IPv6 IMDS)
    if ((first & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((first & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((first & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

/** Reports whether a hostname string statically names a local, private, or metadata host. */
export function isStaticIntranetHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return true;
  if (isIP(host) !== 0) return isNonPublicIP(host);
  if (metadataHosts.has(host)) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    !host.includes(".")
  )
    return true;
  return false;
}

async function defaultHostLookup(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((record) => record.address);
}

/**
 * Reports whether rawURL targets an intranet, loopback, link-local, ULA, or
 * metadata address (checking static host rules first, then DNS records).
 */
export async function isIntranetURL(
  rawURL: string,
  lookup: HostLookupFn = defaultHostLookup,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(rawURL);
  } catch {
    return true;
  }
  const host = normalizeHost(parsed.hostname);
  if (isStaticIntranetHost(host)) return true;
  try {
    const addresses = await lookup(host);
    if (addresses.length === 0) return true;
    return addresses.some((addr) => isNonPublicIP(addr));
  } catch {
    // Fail closed so unverified or split-DNS internal hosts stay CH1-only and
    // never leak to browsers or third-party extractors.
    return true;
  }
}

/** Reports whether rawURL's final host belongs to the structured SSO host list. */
export function isSSOHost(rawURL: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawURL);
  } catch {
    return false;
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) return false;
  if (ssoExactHosts.has(host)) return true;
  return ssoSuffixHosts.some(
    (suffix) => host.endsWith(suffix) || host === suffix.slice(1),
  );
}

/** Reports whether rawURL points to a known captcha/challenge endpoint or iframe. */
export function isCaptchaURL(rawURL: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawURL);
  } catch {
    return false;
  }
  const host = normalizeHost(parsed.hostname);
  const pathname = parsed.pathname.toLowerCase();
  if (!host) return false;
  if (
    host === "challenges.cloudflare.com" ||
    host.endsWith(".challenges.cloudflare.com")
  )
    return true;
  if (host === "hcaptcha.com" || host.endsWith(".hcaptcha.com")) return true;
  if (host === "recaptcha.net" || host.endsWith(".recaptcha.net")) return true;
  if (host === "geo.captcha-delivery.com" || host === "ct.captcha-delivery.com")
    return true;
  if (
    host === "www.google.com" ||
    host === "google.com" ||
    host.startsWith("www.google.")
  ) {
    if (pathname.startsWith("/sorry") || pathname.startsWith("/recaptcha"))
      return true;
  }
  if (host.startsWith("sorry.google.")) return true;
  return false;
}

/**
 * Classifies a page strictly from structured HTTP/DOM/URL signals without
 * matching natural-language prose.
 */
export function classifyStructuredPage(
  signals: StructuredPageSignals,
): WebPageSignal {
  if (
    signals.httpStatus === 429 ||
    signals.cfMitigatedChallenge ||
    isCaptchaURL(signals.url) ||
    signals.iframeUrls.some((frameUrl) => isCaptchaURL(frameUrl))
  ) {
    return "captcha";
  }
  if (
    signals.httpStatus === 401 ||
    signals.wwwAuthenticate ||
    isSSOHost(signals.url) ||
    (signals.hasPasswordInput && signals.bodyLength < minWebBodyLength)
  ) {
    return "login";
  }
  if (signals.bodyLength < minWebBodyLength) return "short_body";
  return "ok";
}
