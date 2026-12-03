import {
  DAILY_REPORT_SECTIONS,
  EMPTY_SECTION_TEXT,
  SUGGESTED_FOCUS_LABEL,
} from "@linger/knowledge-format/sections";
import { type Translate, formatLocale, translate } from "@/i18n/language";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";

import { wikiMessages as m } from "./wiki.messages";

interface DailyReportParts {
  summary: string;
  highlights: string[];
  next: string;
}

export function formatReportDay(day: string): string {
  const parsed = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(parsed)
    ? new Intl.DateTimeFormat(formatLocale(), {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }).format(parsed)
    : day;
}

function section(markdown: string, titles: string[]): string {
  for (const title of titles) {
    const match = new RegExp(
      `^## ${title}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`,
      "mu",
    ).exec(markdown);
    const body = match?.[1]?.trim();
    if (body && body !== EMPTY_SECTION_TEXT) return body;
  }
  return "";
}

function plain(text: string): string {
  return text
    .replace(/\[\[source:[^\]]*\]\]/gu, "")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/gu, "$2")
    .replace(/\[\[([^\]]+)\]\]/gu, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`]/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/ ([.,;:!?])/gu, "$1")
    .trim();
}

// A Daily Work item reads "**topic**: detail"; the card shows the topic, as
// the design's one-line Highlights do, and the whole item without one.
function items(block: string): string[] {
  const bullets = block
    .split("\n")
    .filter((line) => /^\s*(?:[-*+]|\d+\.)\s+/u.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/u, ""))
    .map((line) => plain(/^\*\*(.+?)\*\*/u.exec(line)?.[1] ?? line));
  return (bullets.length ? bullets : [plain(block)]).filter(Boolean);
}

function frontmatter(content: string) {
  return /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)?.[1] ?? "";
}

function unquote(value: string) {
  return value.trim().replace(/^(["'])(.*)\1$/u, "$2");
}

/** Reads a Daily Memory into the card's summary, Highlights, and Next. */
export function parseDailyReport(
  entry: Pick<TeamHubMemoryEntry, "summary" | "content">,
  t: Translate = translate,
): DailyReportParts {
  const meta = frontmatter(entry.content);
  const markdown = entry.content.replace(
    /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u,
    "",
  );
  const description = unquote(/^description:(.*)$/mu.exec(meta)?.[1] ?? "");
  const work = items(
    section(markdown, [
      DAILY_REPORT_SECTIONS.dailyWork,
      DAILY_REPORT_SECTIONS.resolvedItems,
    ]),
  );
  return {
    summary:
      plain(description) ||
      plain(entry.summary) ||
      work[0] ||
      t(m.openTimelineToRead),
    highlights: work.slice(0, 2),
    next: (
      items(section(markdown, [DAILY_REPORT_SECTIONS.tomorrowFocus]))[0] ?? ""
    ).replace(new RegExp(`^${SUGGESTED_FOCUS_LABEL}: `, "u"), ""),
  };
}
