// Isomorphic helpers: no `node:` imports, so the Web app can use this entry.

/** A plain object or class instance; arrays and null are rejected. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ErrorWithCode extends Error {
  code?: string;
}

/** An Error carrying a string `code`, optionally matching `code`. */
export const isNodeError = (
  error: unknown,
  code?: string,
): error is ErrorWithCode =>
  error instanceof Error &&
  typeof (error as ErrorWithCode).code === "string" &&
  (code === undefined || (error as ErrorWithCode).code === code);

/** Returns `value` when it is an Error, otherwise wraps it so it can be thrown. */
export const asError = (value: unknown): Error =>
  value instanceof Error
    ? value
    : new Error(typeof value === "string" ? value : "Unknown error", {
        cause: value,
      });

/** Display text for an untyped value: structured values serialize as JSON. */
export const displayText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.href;
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
};

/** Resolves after `ms`; rejects with `signal.reason` when aborted. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** URL text of a fetch() input captured by a test double. */
export function requestUrlText(input: string | URL | Request): string;
export function requestUrlText(input: undefined): undefined;
export function requestUrlText(
  input: string | URL | Request | undefined,
): string | undefined;
export function requestUrlText(
  input: string | URL | Request | undefined,
): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** String body of a fetch() init captured by a test double. */
export const requestBodyText = (body: unknown): string => {
  if (typeof body !== "string") {
    throw new TypeError("Expected a string request body");
  }
  return body;
};

/** Where a download source serves from: a mainland-China mirror, or anywhere else. */
export type Region = "cn" | "global";

// Hosts that mirror public downloads inside mainland China.
const chinaMirrorDomains = ["npmmirror.com", "aliyun.com", "goproxy.cn"];

/** The region of a download source's host; an unparsable URL counts as global. */
export function sourceRegion(source: string | URL): Region {
  let host: string;
  try {
    host = new URL(source).hostname;
  } catch {
    return "global";
  }
  return chinaMirrorDomains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  )
    ? "cn"
    : "global";
}

/**
 * Sources of the same bytes with those in `region` first. Each region keeps
 * its listed order, and no source is dropped.
 */
export function orderByRegion<T extends string | URL>(
  region: Region,
  sources: readonly T[],
): T[] {
  return [
    ...sources.filter((source) => sourceRegion(source) === region),
    ...sources.filter((source) => sourceRegion(source) !== region),
  ];
}

// Win32 reserves these DOS device and console names regardless of extension or
// letter case, including superscript digits (COM¹-COM³, LPT¹-LPT³) and ASCII
// spaces immediately preceding the first dot or end of the segment.
const WINDOWS_RESERVED_NAME =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/iu;

/**
 * Reports whether a single path segment names a Windows reserved device (such
 * as `CON`, `nul.txt`, `COM¹`, or `CONIN$`), ignoring letter case and ASCII
 * spaces before the first dot or end of the segment.
 */
export function isWindowsReservedName(segment: string): boolean {
  return WINDOWS_RESERVED_NAME.test(segment);
}
