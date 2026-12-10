import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { type Translate, formatLocale, translate } from "@/i18n/language";

import { meetingsMessages as m } from "./meetings.messages";

export interface CalendarMeeting {
  id: string;
  captureId: string;
  date: string;
  time: string;
  title?: string;
  recordingFilename: string;
  summaryReady: boolean;
}

// Meeting folders are named in the server's local time; the calendar uses the
// same dates so a meeting sits on the same day in both places.
const meetingPath =
  /^Meetings\/(\d{4})\/(\d{2})\/(\d{2})\/Meeting (\d{2})-(\d{2})-(\d{2})/u;

/** The date and start time a meeting's folder path names. */
export function meetingWhen(
  path: string,
): { date: string; time: string } | undefined {
  const match = meetingPath.exec(path);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  return {
    date: `${year}-${month}-${day}`,
    time: `${hour}:${minute}:${second}`,
  };
}

/** Meetings by folder date, each day sorted by start time. */
export function meetingsByDate(
  entries: readonly TeamHubMemoryEntry[],
): Map<string, CalendarMeeting[]> {
  const days = new Map<string, CalendarMeeting[]>();
  for (const entry of entries) {
    const match = meetingPath.exec(entry.path);
    if (!entry.meeting || !match) continue;
    const [, year, month, day, hour, minute, second] = match;
    const date = `${year}-${month}-${day}`;
    const meetings = days.get(date) ?? [];
    const title = entry.meeting.title?.trim() || undefined;
    meetings.push({
      id: entry.id,
      captureId: entry.meeting.capture_id,
      date,
      time: `${hour}:${minute}:${second}`,
      ...(title ? { title } : {}),
      recordingFilename: entry.meeting.recording_filename,
      summaryReady: entry.meeting.summary_ready,
    });
    days.set(date, meetings);
  }
  for (const meetings of days.values())
    meetings.sort((a, b) => a.time.localeCompare(b.time));
  return days;
}

type DateParts = "monthDay" | "weekday" | "weekdayMonthDay";
const dateParts: Record<DateParts, Intl.DateTimeFormatOptions> = {
  monthDay: { month: "short", day: "numeric" },
  weekday: { weekday: "short" },
  weekdayMonthDay: { weekday: "short", month: "short", day: "numeric" },
};
const dateFormats = new Map<string, Intl.DateTimeFormat>();

// Meeting dates are calendar days already; UTC keeps them on that day.
function dateFormat(locale: string, parts: DateParts) {
  const key = `${locale}:${parts}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {
      ...dateParts[parts],
      timeZone: "UTC",
    });
    dateFormats.set(key, format);
  }
  return format;
}

function utcDay(date: string) {
  return new Date(`${date}T00:00:00Z`);
}

/** "2026-10-01" -> "Oct 1" in the language on screen. */
export function formatMeetingMonthDay(
  date: string,
  locale: string = formatLocale(),
) {
  return dateFormat(locale, "monthDay").format(utcDay(date));
}

/** "2026-10-01" -> "Thu" in the language on screen. */
export function formatMeetingWeekday(
  date: string,
  locale: string = formatLocale(),
) {
  return dateFormat(locale, "weekday").format(utcDay(date));
}

/** "2026-10-01", "09:05:00" -> "Oct 1, 09:05". */
export function formatMeetingWhen(
  date: string,
  time: string,
  t: Translate = translate,
) {
  return t(m.whenFormat, {
    day: formatMeetingMonthDay(date),
    time: time.slice(0, 5),
  });
}

/** "2026-10-01" -> "Thu, Oct 1"; the date is already a local day. */
export function formatMeetingDay(
  date: string,
  locale: string = formatLocale(),
) {
  return dateFormat(locale, "weekdayMonthDay").format(utcDay(date));
}
