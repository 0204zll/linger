import { formatDateTime } from "@/lib/date-format";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { parseDailyReport } from "@/features/wiki/wiki-daily-card";
import type { Translate } from "@/i18n/language";
import {
  bucketStart,
  type NodeMoment,
  type TimeGranularity,
  type WikiGraphNode,
} from "./wiki-graph-model";
import type { PeriodReportKind } from "./wiki-period-reports";

const DAY_MS = 86_400_000;

export interface HeatmapCell {
  day: string;
  label: string;
  entry?: TeamHubMemoryEntry;
  intensity: 0 | 1 | 2 | 3;
  isCurrent: boolean;
  isFuture: boolean;
}

export interface MonthGroup {
  monthKey: string;
  label: string;
  days: string[];
}

/** Returns `YYYY-MM` for a `YYYY-MM-DD` date string. */
export function monthKeyOf(day: string): string {
  return day.slice(0, 7);
}

/** Returns the numeric calendar year for a `YYYY-MM-DD` date string. */
export function yearOfDay(day: string): number {
  return Number(day.slice(0, 4));
}

/** Shifts a `YYYY-MM` month key by `delta` calendar months. */
export function shiftMonth(monthKey: string, delta: number): string {
  const [yearPart, monthPart] = monthKey.split("-");
  const shifted = new Date(
    Date.UTC(Number(yearPart), Number(monthPart) - 1 + delta, 1),
  );
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Derives a 1–3 visual shading level for a present report entry. */
export function reportIntensity(
  entry: TeamHubMemoryEntry | undefined,
): 0 | 1 | 2 | 3 {
  if (!entry) return 0;
  const text = (entry.content || entry.summary || "").trim();
  if (text.length >= 600) return 3;
  if (text.length >= 160) return 2;
  return 1;
}

/** Builds the 28–31 daily cells for a single `YYYY-MM` month strip. */
export function buildMonthStripCells(
  monthKey: string,
  entriesByDay: ReadonlyMap<string, TeamHubMemoryEntry>,
  today: string,
  locale: string,
): HeatmapCell[] {
  const [yearPart, monthPart] = monthKey.split("-");
  const year = Number(yearPart);
  const month = Number(monthPart);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells: HeatmapCell[] = [];
  for (let dayNum = 1; dayNum <= daysInMonth; dayNum += 1) {
    const day = `${yearPart}-${monthPart}-${String(dayNum).padStart(2, "0")}`;
    const entry = entriesByDay.get(day);
    const label = formatDateTime(
      Date.UTC(year, month - 1, dayNum),
      { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" },
      locale,
    );
    cells.push({
      day,
      label,
      entry,
      intensity: reportIntensity(entry),
      isCurrent: day === today,
      isFuture: day > today,
    });
  }
  return cells;
}

/** Builds the Monday-first ISO weeks belonging to `year` (52 or 53 cells). */
export function buildYearWeekCells(
  year: number,
  entriesByWeekStart: ReadonlyMap<string, TeamHubMemoryEntry>,
  today: string,
  locale: string,
): HeatmapCell[] {
  const currentWeekStart = bucketStart(today, "week");
  const jan1 = Date.UTC(year, 0, 1);
  const dow = (new Date(jan1).getUTCDay() + 6) % 7; // Monday = 0
  // ISO week 1 starts on the Monday on or before Jan 4.
  let startMs = jan1 - dow * DAY_MS;
  if (dow > 3) startMs += 7 * DAY_MS;
  const dec31Ms = Date.UTC(year, 11, 31);
  const cells: HeatmapCell[] = [];

  for (let index = 0; startMs <= dec31Ms && index < 53; index += 1) {
    const startDate = new Date(startMs);
    // Stop once a Monday falls on Dec 29–31, which belongs to next year's ISO week 1.
    if (
      startDate.getUTCFullYear() === year &&
      startDate.getUTCMonth() === 11 &&
      startDate.getUTCDate() > 28
    ) {
      break;
    }
    const day = startDate.toISOString().slice(0, 10);
    const entry = entriesByWeekStart.get(day);
    cells.push({
      day,
      label: formatWeekRange(day, locale, true),
      entry,
      intensity: reportIntensity(entry),
      isCurrent: day === currentWeekStart,
      isFuture: day > currentWeekStart,
    });
    startMs += 7 * DAY_MS;
  }
  return cells;
}

/** Short month label for the heatmap switcher ("Dec", or "Dec 2025" in past years). */
export function formatMonthShortLabel(
  monthKey: string,
  currentYear: number,
  locale: string,
): string {
  const [yearPart, monthPart] = monthKey.split("-");
  const year = Number(yearPart);
  const timestamp = Date.UTC(year, Number(monthPart) - 1, 1);
  return formatDateTime(
    timestamp,
    {
      month: "short",
      ...(year === currentYear ? {} : { year: "numeric" }),
      timeZone: "UTC",
    },
    locale,
  );
}

/** Full month heading for editorial stream sections ("December 2026"). */
export function formatMonthHeading(monthKey: string, locale: string): string {
  const [yearPart, monthPart] = monthKey.split("-");
  const timestamp = Date.UTC(Number(yearPart), Number(monthPart) - 1, 1);
  return formatDateTime(
    timestamp,
    { month: "long", year: "numeric", timeZone: "UTC" },
    locale,
  );
}

/** Localized week date range, e.g. "Nov 30 – Dec 6" or "Nov 30 – Dec 6, 2026". */
export function formatWeekRange(
  weekStart: string,
  locale: string,
  includeYear = false,
): string {
  const start = new Date(`${weekStart}T00:00:00Z`);
  const end = new Date(start.getTime() + 6 * DAY_MS);
  const sameMonth =
    start.getUTCFullYear() === end.getUTCFullYear() &&
    start.getUTCMonth() === end.getUTCMonth();
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const startText = formatDateTime(
    start,
    {
      month: "short",
      day: "numeric",
      ...(includeYear && !sameYear ? { year: "numeric" } : {}),
      timeZone: "UTC",
    },
    locale,
  );
  const endText = formatDateTime(
    end,
    {
      ...(sameMonth ? {} : { month: "short" }),
      day: "numeric",
      ...(includeYear ? { year: "numeric" } : {}),
      timeZone: "UTC",
    },
    locale,
  );
  return `${startText} – ${endText}`;
}

/** Primary date label on an editorial row ("Dec 2" or "Nov 30 – Dec 6"). */
export function formatEntryShortDate(
  day: string,
  kind: PeriodReportKind,
  locale: string,
): string {
  if (kind === "weekly") return formatWeekRange(day, locale, false);
  const timestamp = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(timestamp)) return day;
  return formatDateTime(
    timestamp,
    { month: "short", day: "numeric", timeZone: "UTC" },
    locale,
  );
}

/** Secondary date label on an editorial row ("Wed" or "W49"). */
export function formatEntrySubDate(
  day: string,
  kind: PeriodReportKind,
  locale: string,
): string {
  const timestamp = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(timestamp)) return "";
  if (kind === "weekly") return `W${isoWeekNumber(day)}`;
  return formatDateTime(
    timestamp,
    { weekday: "short", timeZone: "UTC" },
    locale,
  );
}

/** Returns the ISO-8601 week number (1–53) for a `YYYY-MM-DD` date. */
export function isoWeekNumber(day: string): number {
  const date = new Date(`${day}T00:00:00Z`);
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const firstThursday = Date.UTC(date.getUTCFullYear(), 0, 4);
  const diffDays = (date.getTime() - firstThursday) / DAY_MS;
  return 1 + Math.round(diffDays / 7);
}

/** Groups an already-sorted list of report dates by their `YYYY-MM` month. */
export function groupDaysByMonth(
  days: readonly string[],
  locale: string,
): MonthGroup[] {
  const groups = new Map<string, MonthGroup>();
  for (const day of days) {
    const monthKey = monthKeyOf(day);
    let group = groups.get(monthKey);
    if (!group) {
      group = {
        monthKey,
        label: formatMonthHeading(monthKey, locale),
        days: [],
      };
      groups.set(monthKey, group);
    }
    group.days.push(day);
  }
  return [...groups.values()];
}

/** Maps each day/week bucket to searchable text from dated Wiki graph pages. */
export function datedPageSearchText(
  pages: readonly WikiGraphNode[],
  moments: ReadonlyMap<string, NodeMoment[]>,
  granularity: TimeGranularity,
): Map<string, string> {
  const byBucket = new Map<string, string[]>();
  for (const page of pages) {
    const pageMoments = moments.get(page.id);
    if (!pageMoments?.length) continue;
    const text = [page.title, page.description, ...page.tags]
      .filter(Boolean)
      .join(" ");
    if (!text) continue;
    for (const moment of pageMoments) {
      const key = bucketStart(moment.day, granularity);
      const list = byBucket.get(key) ?? [];
      list.push(text);
      byBucket.set(key, list);
    }
  }
  return new Map(
    [...byBucket.entries()].map(([key, values]) => [key, values.join(" ")]),
  );
}

/** True when a report entry (or dated Wiki pages in that period) matches the query. */
export function matchesReportQuery(
  day: string,
  entry: TeamHubMemoryEntry,
  query: string,
  pageText: string | undefined,
  kind: PeriodReportKind,
  locale: string,
  t: Translate,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const parts = parseDailyReport(entry, t);
  const haystack = [
    day,
    formatEntryShortDate(day, kind, locale),
    formatMonthHeading(monthKeyOf(day), locale),
    entry.title,
    entry.summary,
    parts.summary,
    ...parts.highlights,
    parts.next,
    entry.content,
    pageText ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}
