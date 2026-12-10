import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import {
  formatMeetingDay,
  formatMeetingWeekday,
  formatMeetingWhen,
  meetingsByDate,
} from "./meetings-calendar";
import { Select, SelectItem } from "@/components/ui/select";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { dayKey } from "@/lib/date-format";
import { meetingPath, useMeetings } from "./memory-queries";
import { HideMeetingDialog } from "./hide-meeting-dialog";
import { meetingsMessages as m } from "./meetings.messages";
import {
  formatMonthShortLabel,
  groupDaysByMonth,
  monthKeyOf,
  shiftMonth,
} from "./wiki-report-stream-model";

const recentDayCount = 7;

/** Which meetings the panel shows; `?meetings=` keeps the choice in the URL. */
export type MeetingsRange = "all" | "today" | "week";
const meetingRanges: ReadonlyArray<{
  id: MeetingsRange;
  label: Message<string>;
}> = [
  { id: "today", label: m.rangeToday },
  { id: "week", label: m.rangeWeek },
  { id: "all", label: m.rangeAll },
];
const rangeParam: Record<MeetingsRange, string> = {
  all: "all",
  today: "today",
  week: "7d",
};

export function meetingsRangeFromSearch(
  searchParams: URLSearchParams,
): MeetingsRange {
  const value = searchParams.get("meetings");
  return value === "all" ? "all" : value === "today" ? "today" : "week";
}

/** The Workspace Meetings tab, with the range the URL names. */
export function meetingsTabPath(tenantId: string, range: MeetingsRange) {
  return `/t/${encodeURIComponent(tenantId)}/library?tab=meetings&meetings=${rangeParam[range]}`;
}

/** "2026-10-05" shifted by -6 days -> "2026-09-29". */
function shiftDate(date: string, days: number) {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

/**
 * The Meetings range choice, shown by the page beside its tabs. It writes
 * `?meetings=`, which the panel reads; before the first meeting it is absent,
 * since the intro stands in for the ranges.
 */
export function MeetingsRangeControl({ tenantId }: { tenantId: string }) {
  const { t } = useTranslation();
  const meetings = useMeetings(tenantId);
  const [searchParams, setSearchParams] = useSearchParams();
  const range = meetingsRangeFromSearch(searchParams);
  if (!meetings.data?.length) return null;

  function chooseRange(next: MeetingsRange) {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set("meetings", rangeParam[next]);
        return params;
      },
      { replace: true },
    );
  }

  return (
    <Select
      align="right"
      aria-label={t(m.range)}
      onValueChange={(next) => chooseRange(next as MeetingsRange)}
      value={range}
      variant="pill"
    >
      {meetingRanges.map((candidate) => (
        <SelectItem key={candidate.id} value={candidate.id}>
          {t(candidate.label)}
        </SelectItem>
      ))}
    </Select>
  );
}

/**
 * The Workspace Meetings tab. Today, Past 7 days, and All meetings choose the
 * range. Each day's meetings sit beside one date tile, like the rows of My
 * pages; All meetings adds the daily-report month strip, whose days scroll the
 * list to their meetings. Search narrows the list by title, date, or time.
 */
export function MeetingsPanel({
  empty,
  tenantId,
}: {
  /** Shown in place of the list before the first meeting. */
  empty: ReactNode;
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const meetings = useMeetings(tenantId);
  const byDate = useMemo(
    () => meetingsByDate(meetings.data ?? []),
    [meetings.data],
  );
  const today = dayKey(new Date());
  const [searchParams] = useSearchParams();
  const range = meetingsRangeFromSearch(searchParams);
  const rangeFrom =
    range === "all"
      ? ""
      : range === "today"
        ? today
        : shiftDate(today, -(recentDayCount - 1));
  const rangeLabel = t(
    meetingRanges.find((candidate) => candidate.id === range)!.label,
  );
  const [chosen, setChosen] = useState<string>();
  // A new range starts without a chosen day.
  const [shownRange, setShownRange] = useState(range);
  if (shownRange !== range) {
    setShownRange(range);
    setChosen(undefined);
  }
  const [tip, setTip] = useState<{ text: string; x: number; y: number }>();
  const [deleting, setDeleting] = useState<{
    captureId: string;
    name: string;
  }>();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const days = [...byDate.entries()]
    .filter(([date]) => date >= rangeFrom && date <= today)
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, items]) => ({
      date,
      items: needle
        ? items.filter((item) =>
            // "meeting" finds every entry whatever the language on screen.
            `meeting ${meetingName(item)} ${formatMeetingWhen(date, item.time, t)} ${item.recordingFilename} ${date} ${item.time} ${formatMeetingDay(date)}`
              .toLowerCase()
              .includes(needle),
          )
        : items,
    }))
    .filter((day) => day.items.length > 0);
  const itemsByDate = new Map(days.map((day) => [day.date, day.items]));
  // All meetings groups its days under month headings, as the daily reports do.
  const groups =
    range === "all"
      ? groupDaysByMonth(
          days.map((day) => day.date),
          locale,
        )
      : [{ days: days.map((day) => day.date), label: "", monthKey: "" }];

  // The month strip moves between the first meeting's month and this one.
  const todayMonth = monthKeyOf(today);
  const earliest = [...byDate.keys()].sort()[0];
  const minMonth =
    earliest && monthKeyOf(earliest) < todayMonth
      ? monthKeyOf(earliest)
      : todayMonth;
  const [rawMonth, setRawMonth] = useState(todayMonth);
  const viewedMonth =
    rawMonth < minMonth
      ? minMonth
      : rawMonth > todayMonth
        ? todayMonth
        : rawMonth;
  const monthDays = Array.from(
    { length: daysInMonth(viewedMonth) },
    (_, index) => {
      const date = `${viewedMonth}-${String(index + 1).padStart(2, "0")}`;
      return { count: byDate.get(date)?.length ?? 0, date };
    },
  );

  function meetingName(meeting: {
    date: string;
    time: string;
    title?: string;
  }) {
    return (
      meeting.title ??
      t(m.meetingNamed, {
        when: formatMeetingWhen(meeting.date, meeting.time, t),
      })
    );
  }
  const dayRefs = useRef(new Map<string, HTMLElement>());
  // A day chosen on the month strip brings its meetings into view.
  useEffect(() => {
    if (chosen)
      dayRefs.current.get(chosen)?.scrollIntoView?.({ block: "nearest" });
  }, [chosen]);

  function showTip(cell: Element, day: { date: string; count: number }) {
    const box = cell.getBoundingClientRect();
    setTip({
      text: t(m.dayCountTip, {
        count: day.count,
        date: formatMeetingDay(day.date),
      }),
      x: box.left + box.width / 2,
      y: box.top,
    });
  }

  // Until the meetings load it is unknown whether the list or the intro
  // belongs here; with no meeting at all, there is nothing to list.
  if (meetings.isPending) return null;
  if (meetings.isSuccess && meetings.data.length === 0) return empty;

  return (
    <div className="flex flex-col gap-4">
      {meetings.isError ? (
        <p role="alert" className="text-sm text-app-danger">
          {t(m.couldNotLoad)}{" "}
          <button type="button" onClick={() => void meetings.refetch()}>
            {t(commonMessages.retry)}
          </button>
        </p>
      ) : (
        <>
          <label className="relative block w-full">
            <Icon
              icon={Search01Icon}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
              size={14}
            />
            <input
              aria-label={t(m.search)}
              className="h-9 w-full rounded-lg border border-border bg-card pr-3 pl-9 text-sm text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus-visible:border-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t(m.searchPlaceholder)}
              type="search"
              value={query}
            />
          </label>
          {range === "all" && !needle ? (
            <section
              aria-label={t(m.calendar)}
              className="mb-3 rounded-[var(--app-card-radius)] border border-border bg-card px-4 py-3.5"
            >
              <div className="mb-3 flex items-center justify-center gap-1">
                <Button
                  aria-label={t(m.previousMonth)}
                  disabled={viewedMonth <= minMonth}
                  onClick={() => {
                    setTip(undefined);
                    setRawMonth(shiftMonth(viewedMonth, -1));
                  }}
                  size="compactIcon"
                  tone="ghost"
                >
                  <Icon icon={ArrowLeft01Icon} size={16} />
                </Button>
                <span className="min-w-[56px] text-center text-xs font-semibold text-foreground tabular-nums">
                  {formatMonthShortLabel(
                    viewedMonth,
                    Number(today.slice(0, 4)),
                    locale,
                  )}
                </span>
                <Button
                  aria-label={t(m.nextMonth)}
                  disabled={viewedMonth >= todayMonth}
                  onClick={() => {
                    setTip(undefined);
                    setRawMonth(shiftMonth(viewedMonth, 1));
                  }}
                  size="compactIcon"
                  tone="ghost"
                >
                  <Icon icon={ArrowRight01Icon} size={16} />
                </Button>
              </div>
              {/* A fixed 31-slot grid keeps every month the same width. */}
              <div className="grid grid-cols-[repeat(31,minmax(0,1fr))] gap-0.5 sm:gap-1.5">
                {monthDays.map((day) => (
                  <button
                    aria-label={t(m.dayCount, {
                      count: day.count,
                      date: day.date,
                    })}
                    className={cn(
                      "h-5 w-full rounded-[4px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      day.date > today
                        ? "bg-muted/40 opacity-35"
                        : day.count
                          ? "cursor-pointer bg-muted-foreground/60 hover:ring-1 hover:ring-foreground"
                          : "cursor-default bg-muted/70",
                      day.date === today && "ring-1 ring-foreground",
                    )}
                    disabled={!day.count || day.date > today}
                    key={day.date}
                    onBlur={() => setTip(undefined)}
                    onClick={() => setChosen(day.date)}
                    onFocus={(event) => showTip(event.currentTarget, day)}
                    onMouseEnter={(event) => showTip(event.currentTarget, day)}
                    onMouseLeave={() => setTip(undefined)}
                    type="button"
                  />
                ))}
              </div>
              {tip ? (
                <span
                  aria-hidden="true"
                  className="meeting-tip"
                  style={{ left: tip.x, top: tip.y }}
                >
                  {tip.text}
                </span>
              ) : null}
            </section>
          ) : null}
          <section aria-label={rangeLabel} className="flex flex-col gap-9">
            {days.length ? (
              groups.map((group) => (
                <div key={group.monthKey}>
                  {group.label ? (
                    <h3 className="m-0 mb-1 border-b border-border pb-2 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                      {group.label}
                    </h3>
                  ) : null}
                  {group.days.map((date) => (
                    <section
                      aria-label={t(m.meetingsOn, { date })}
                      className="meeting-day"
                      key={date}
                      ref={(node) => {
                        if (node) dayRefs.current.set(date, node);
                        else dayRefs.current.delete(date);
                      }}
                    >
                      <span
                        className="meeting-date-tile"
                        data-today={date === today ? "" : undefined}
                        title={formatMeetingDay(date, locale)}
                      >
                        <span>
                          {date === today
                            ? t(m.today)
                            : formatMeetingWeekday(date, locale)}
                        </span>
                        <span>{Number(date.slice(8))}</span>
                      </span>
                      <ul className="min-w-0">
                        {itemsByDate.get(date)!.map((meeting) => {
                          const name = meetingName(meeting);
                          return (
                            <li className="meeting-row" key={meeting.id}>
                              <Link
                                aria-label={name}
                                className="min-w-0"
                                title={
                                  meeting.title
                                    ? `${meeting.title} · ${formatMeetingWhen(meeting.date, meeting.time, t)}`
                                    : undefined
                                }
                                to={meetingPath(tenantId, meeting.id)}
                              >
                                <span className="block truncate text-sm text-app-ink">
                                  {name}
                                </span>
                                {meeting.title || meeting.summaryReady ? (
                                  <span className="mt-1 flex items-center gap-1.5 text-xs leading-[18px] text-app-muted">
                                    {meeting.summaryReady ? (
                                      // The meeting entry opens on its summary.
                                      <span className="rounded-md bg-app-warning/10 px-1.5 text-app-warning">
                                        {t(m.summary)}
                                      </span>
                                    ) : null}
                                    {meeting.title ? (
                                      <span className="tabular-nums">
                                        {meeting.time.slice(0, 5)}
                                      </span>
                                    ) : null}
                                  </span>
                                ) : null}
                              </Link>
                              <ActionMenu
                                buttonClassName="workspace-file-action"
                                items={[
                                  {
                                    danger: true,
                                    icon: (
                                      <Icon icon={Delete02Icon} size={16} />
                                    ),
                                    label: t(m.deleteMeeting),
                                    onSelect: (close) => {
                                      close();
                                      setDeleting({
                                        captureId: meeting.captureId,
                                        name,
                                      });
                                    },
                                    voiceRisk: "never",
                                  },
                                ]}
                                label={t(m.actionsFor, { name })}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ))}
                </div>
              ))
            ) : (
              <p className="py-3 text-sm text-app-muted">
                {needle
                  ? t(m.noMatch, { query: query.trim() })
                  : range === "today"
                    ? t(m.noneToday)
                    : range === "week"
                      ? t(m.noneThisWeek)
                      : t(m.noneYet)}
              </p>
            )}
          </section>
        </>
      )}
      {deleting ? (
        <HideMeetingDialog
          captureId={deleting.captureId}
          name={deleting.name}
          onClose={() => setDeleting(undefined)}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

/** How many days a `YYYY-MM` month has. */
function daysInMonth(monthKey: string) {
  const [year, month] = monthKey.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
