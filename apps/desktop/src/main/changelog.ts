import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { DesktopChangelogFeed, UpdateChannel } from "../shared/api.js";
import { allowLoopbackUpdateFeed } from "./config.js";
import type { Logger } from "./log.js";
import {
  changelogFeedUrls,
  compareVersions,
  isAllowedUpdateFeedUrl,
} from "./update-manifest.js";

const CHANGELOG_TIMEOUT_MS = 15_000;
export const MAX_CHANGELOG_BYTES = 512 * 1024;

const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const httpsImageUrl = z
  .string()
  .url()
  .refine(
    (value) => {
      try {
        return new URL(value).protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "Highlight image URL must use https" },
  );

const changelogHighlightSchema = z.object({
  icon: z.enum([
    "sparkles",
    "zap",
    "message",
    "cpu",
    "shield",
    "wrench",
    "layout",
    "plug",
  ]),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  image: httpsImageUrl.optional(),
});

const changelogLocaleBlockSchema = z.object({
  headline: z.string().min(1).max(200),
  highlights: z.array(changelogHighlightSchema).min(1).max(12),
  fixes: z.array(z.string().min(1).max(500)).max(50).default([]),
});

const changelogEntrySchema = z.object({
  version: z.string().regex(VERSION_PATTERN),
  publishedAt: z.string().regex(DATE_PATTERN),
  zh: changelogLocaleBlockSchema,
  en: changelogLocaleBlockSchema,
});

const changelogFeedSchema = z.object({
  schema: z.literal(1),
  generatedAt: z.string().min(1),
  releases: z.array(changelogEntrySchema).max(200),
});

export function parseChangelogFeed(raw: unknown): DesktopChangelogFeed | null {
  const parsed = changelogFeedSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function newestReleaseVersion(feed: DesktopChangelogFeed): string | undefined {
  let newest: string | undefined;
  for (const entry of feed.releases) {
    if (!newest || compareVersions(entry.version, newest) > 0) {
      newest = entry.version;
    }
  }
  return newest;
}

function compareFeedFreshness(
  a: DesktopChangelogFeed,
  b: DesktopChangelogFeed,
): number {
  const topA = newestReleaseVersion(a);
  const topB = newestReleaseVersion(b);
  if (!topA && !topB) return 0;
  if (!topA) return -1;
  if (!topB) return 1;
  return compareVersions(topA, topB);
}

function pickFresherFeed(
  preferred: DesktopChangelogFeed | null,
  candidate: DesktopChangelogFeed | null,
): DesktopChangelogFeed | null {
  if (!preferred) return candidate;
  if (!candidate) return preferred;
  return compareFeedFreshness(candidate, preferred) > 0 ? candidate : preferred;
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return null;
  }
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export interface ChangelogReader {
  getChangelog(params: {
    feedUrl: string;
    channel: UpdateChannel;
  }): Promise<DesktopChangelogFeed | null>;
}

export interface ChangelogClientOptions {
  readonly cacheFile: string;
  readonly bundled?: unknown;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly allowLoopback?: () => boolean;
  readonly log?: Logger;
}

/**
 * Fetches and caches the structured bilingual `changelog.json` feed for the
 * active update channel, falling back to whichever offline source (disk cache
 * vs build-time bundled snapshot) carries the newer release. Never throws so
 * update checks and UI rendering stay resilient.
 */
export class ChangelogClient implements ChangelogReader {
  readonly #cacheFile: string;
  readonly #bundled: DesktopChangelogFeed | null;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #allowLoopback: () => boolean;
  readonly #log: Logger | undefined;

  constructor(options: ChangelogClientOptions) {
    this.#cacheFile = options.cacheFile;
    this.#bundled = parseChangelogFeed(options.bundled ?? null);
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? CHANGELOG_TIMEOUT_MS;
    this.#maxBytes = options.maxBytes ?? MAX_CHANGELOG_BYTES;
    this.#allowLoopback = options.allowLoopback ?? allowLoopbackUpdateFeed;
    this.#log = options.log;
  }

  async getChangelog(params: {
    feedUrl: string;
    channel: UpdateChannel;
  }): Promise<DesktopChangelogFeed | null> {
    const remote = await this.#fetchRemote(params.feedUrl, params.channel);
    if (
      remote &&
      (!this.#bundled || compareFeedFreshness(remote, this.#bundled) >= 0)
    ) {
      await this.#writeCache(remote);
      return remote;
    }
    const cached = await this.#readCache();
    return pickFresherFeed(pickFresherFeed(cached, remote), this.#bundled);
  }

  async #fetchRemote(
    feedUrl: string,
    channel: UpdateChannel,
  ): Promise<DesktopChangelogFeed | null> {
    let urls: readonly URL[];
    try {
      urls = changelogFeedUrls(feedUrl, channel);
    } catch {
      return null;
    }

    const allowLoopback = this.#allowLoopback();
    let bestRemote: DesktopChangelogFeed | null = null;
    for (const url of urls) {
      if (!isAllowedUpdateFeedUrl(url, { allowLoopback })) continue;
      try {
        const res = await this.#fetch(url, {
          cache: "no-store",
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        if (!res.ok) continue;
        if (res.url) {
          let finalUrl: URL;
          try {
            finalUrl = new URL(res.url);
          } catch {
            this.#log?.warn("changelog.invalid_redirect_url", { url: res.url });
            continue;
          }
          if (!isAllowedUpdateFeedUrl(finalUrl, { allowLoopback })) {
            this.#log?.warn("changelog.disallowed_redirect_url", {
              url: finalUrl.toString(),
            });
            continue;
          }
        }
        const text = await readBoundedText(res, this.#maxBytes);
        if (text === null) {
          this.#log?.warn("changelog.payload_too_large", {
            url: url.toString(),
            max_bytes: this.#maxBytes,
          });
          continue;
        }
        const json: unknown = JSON.parse(text);
        const feed = parseChangelogFeed(json);
        if (!feed) {
          this.#log?.warn("changelog.invalid_payload", {
            url: url.toString(),
          });
          continue;
        }
        bestRemote = pickFresherFeed(bestRemote, feed);
        if (!this.#bundled || compareFeedFreshness(feed, this.#bundled) >= 0) {
          return bestRemote;
        }
      } catch (error) {
        this.#log?.info("changelog.fetch_failed", {
          url: url.toString(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return bestRemote;
  }

  async #readCache(): Promise<DesktopChangelogFeed | null> {
    try {
      const text = await readFile(this.#cacheFile, "utf8");
      if (Buffer.byteLength(text, "utf8") > this.#maxBytes) return null;
      return parseChangelogFeed(JSON.parse(text) as unknown);
    } catch {
      return null;
    }
  }

  async #writeCache(feed: DesktopChangelogFeed): Promise<void> {
    try {
      await mkdir(path.dirname(this.#cacheFile), {
        recursive: true,
        mode: 0o700,
      });
      const staged = `${this.#cacheFile}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(staged, `${JSON.stringify(feed, null, 2)}\n`, {
        mode: 0o600,
      });
      await rename(staged, this.#cacheFile);
    } catch (error) {
      this.#log?.warn("changelog.cache_write_failed", {
        file: this.#cacheFile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
