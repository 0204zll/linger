import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Calendar03Icon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { parseDailyReport } from "@/features/wiki/wiki-daily-card";
import { WikiCollectionIntro } from "@/features/wiki/wiki-get-started";
import { wikiMessages } from "@/features/wiki/wiki.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { dayKey } from "@/lib/date-format";
import type {
  NodeMoment,
  TimeGranularity,
  WikiGraphNode,
} from "./wiki-graph-model";
import {
  reportDate,
  usePeriodReport,
  usePeriodReports,
  type PeriodReportKind,
} from "./wiki-period-reports";
import {
  buildMonthStripCells,
  buildYearWeekCells,
  datedPageSearchText,
  formatEntryShortDate,
  formatEntrySubDate,
  formatMonthShortLabel,
  groupDaysByMonth,
  isoWeekYear,
  matchesReportQuery,
  monthKeyOf,
  shiftMonth,
  type HeatmapCell,
} from "./wiki-report-stream-model";
import { wikiTimelineMessages as m } from "./wiki-timeline.messages";

const PAGE_SIZE = 15;

const TOOLTIP_ID = "wiki-report-heatmap-tooltip";

// The nearest scrolling ancestor, so lazy loading measures against what the
// reader actually scrolls rather than the window.
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

interface TooltipState {
  day: string;
  label: string;
  summary: string;
  x: number;
  y: number;
}

export function WikiReportStream({
  tenantId,
  pages,
  moments,
  granularity,
  headerNotice,
  onGranularityChange,
  onSelectReport,
}: {
  tenantId: string;
  pages: WikiGraphNode[];
  moments: Map<string, NodeMoment[]>;
  granularity: TimeGranularity;
  headerNotice?: ReactNode;
  onGranularityChange: (next: TimeGranularity) => void;
  onSelectReport: (
    kind: PeriodReportKind,
    day: string,
    orderedDays: string[],
  ) => void;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const daily = granularity === "day";
  const kind: PeriodReportKind = daily ? "daily" : "weekly";

  const today = dayKey(new Date());
  const todayMonth = monthKeyOf(today);
  // Weeks belong to the ISO week-year that holds their Thursday.
  const currentYear = isoWeekYear(today);

  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [rawMonth, setRawMonth] = useState(todayMonth);
  const [rawYear, setRawYear] = useState(currentYear);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const reports = usePeriodReports(tenantId, kind);

  const entriesByDate = useMemo(() => {
    const map = new Map<string, TeamHubMemoryEntry>();
    for (const entry of reports.data ?? []) {
      const date = reportDate(entry);
      if (date) map.set(date, entry);
    }
    return map;
  }, [reports.data]);

  const sortedDays = useMemo(
    () => [...entriesByDate.keys()].sort((a, b) => b.localeCompare(a)),
    [entriesByDate],
  );

  // Clamp month/year navigation to the earliest recorded report on the left
  // and the current (or latest recorded) period on the right.
  const earliestDay = sortedDays.at(-1);
  const latestDay = sortedDays[0];
  const minMonth = earliestDay
    ? monthKeyOf(earliestDay) < todayMonth
      ? monthKeyOf(earliestDay)
      : todayMonth
    : todayMonth;
  const maxMonth = latestDay
    ? monthKeyOf(latestDay) > todayMonth
      ? monthKeyOf(latestDay)
      : todayMonth
    : todayMonth;
  const viewedMonth =
    rawMonth < minMonth ? minMonth : rawMonth > maxMonth ? maxMonth : rawMonth;

  const minYear = earliestDay
    ? Math.min(isoWeekYear(earliestDay), currentYear)
    : currentYear;
  const maxYear = latestDay
    ? Math.max(isoWeekYear(latestDay), currentYear)
    : currentYear;
  const viewedYear = Math.min(maxYear, Math.max(minYear, rawYear));

  const pageSearchByBucket = useMemo(
    () => datedPageSearchText(pages, moments, granularity),
    [granularity, moments, pages],
  );

  const needle = query.trim();
  const filteredDays = useMemo(
    () =>
      needle
        ? sortedDays.filter((day) =>
            matchesReportQuery(
              day,
              entriesByDate.get(day)!,
              needle,
              pageSearchByBucket.get(day),
              kind,
              locale,
            ),
          )
        : sortedDays,
    [entriesByDate, kind, locale, needle, pageSearchByBucket, sortedDays],
  );

  const displayedDays = useMemo(
    () => filteredDays.slice(0, visibleCount),
    [filteredDays, visibleCount],
  );
  const hasMore = filteredDays.length > displayedDays.length;
  const monthGroups = useMemo(
    () => groupDaysByMonth(displayedDays, locale),
    [displayedDays, locale],
  );

  const heatmapCells = useMemo(
    () =>
      daily
        ? buildMonthStripCells(viewedMonth, entriesByDate, today, locale)
        : buildYearWeekCells(viewedYear, entriesByDate, today, locale),
    [daily, entriesByDate, locale, today, viewedMonth, viewedYear],
  );

  const loadMore = useCallback(() => {
    setVisibleCount((count) => count + PAGE_SIZE);
  }, []);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore();
        }
      },
      { root: scrollParent(sentinel), rootMargin: "220px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadMore, displayedDays.length]);

  const tabs: readonly SegmentedTab<TimeGranularity>[] = useMemo(
    () => [
      { id: "day", label: t(m.day) },
      { id: "week", label: t(m.week) },
    ],
    [t],
  );

  function showCellTooltip(target: HTMLElement, cell: HeatmapCell) {
    const rect = target.getBoundingClientRect();
    const summary = cell.entry ? parseDailyReport(cell.entry, t).summary : "";
    setTooltip({
      day: cell.day,
      label: cell.label,
      summary,
      x: rect.left + rect.width / 2,
      y: rect.top,
    });
  }

  function handleSelectCell(day: string) {
    setTooltip(null);
    onSelectReport(kind, day, sortedDays);
  }

  function handleGranularityChange(next: TimeGranularity) {
    setVisibleCount(PAGE_SIZE);
    setTooltip(null);
    onGranularityChange(next);
  }

  return (
    <div className="flex flex-col">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {t(daily ? m.dailyReport : m.weeklyReport)}
          </h1>
          {headerNotice}
        </div>
        {/* Before the first report there is no week to switch to, and while
            the reports load it is not yet known whether one exists, so the
            switch would flash. The weekly view keeps it to return to days. */}
        {daily &&
        (reports.isPending ||
          (reports.isSuccess && sortedDays.length === 0)) ? null : (
          <SegmentedTabs
            items={tabs}
            label={t(m.granularity)}
            onChange={handleGranularityChange}
            value={granularity}
          />
        )}
      </div>

      {/* Daily may turn out empty and show its intro, so it draws nothing
          until the reports load rather than flash a skeleton. */}
      {reports.isPending ? (
        daily ? null : (
          <LoadingSkeleton label={t(m.loadingWeekly)} />
        )
      ) : reports.error ? (
        <div
          className="flex items-center justify-between gap-4 rounded-[var(--app-card-radius)] border border-app-danger-border bg-app-status-danger-surface px-5 py-4"
          role="alert"
        >
          <p className="m-0 text-sm text-app-danger">{reports.error.message}</p>
          <Button
            onClick={() => void reports.refetch()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={14} />
            {t(m.retryReports)}
          </Button>
        </div>
      ) : sortedDays.length === 0 && daily ? (
        <WikiCollectionIntro kind="daily" tenantId={tenantId} />
      ) : sortedDays.length === 0 ? (
        <div className="flex flex-col items-center py-20 text-center">
          <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Icon icon={Calendar03Icon} size={18} />
          </div>
          <p className="m-0 text-sm font-medium text-foreground">
            {t(m.noWeeklyReports)}
          </p>
          <p className="mt-1 mb-0 max-w-xs text-xs text-muted-foreground">
            {t(m.noWeeklyReportsDetail)}
          </p>
        </div>
      ) : (
        <>
          <div className="mb-7 space-y-3.5">
            <label className="relative block w-full">
              <Icon
                icon={Search01Icon}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                size={14}
              />
              <input
                aria-label={t(daily ? m.searchDaily : m.searchWeekly)}
                className="h-9 w-full rounded-lg border border-border bg-card pr-3 pl-9 text-sm text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus-visible:border-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => {
                  setQuery(event.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder={t(daily ? m.searchDaily : m.searchWeekly)}
                type="search"
                value={query}
              />
            </label>

            {!needle ? (
              <section
                aria-label={t(daily ? m.dailyHeatmap : m.weeklyHeatmap)}
                className="rounded-[var(--app-card-radius)] border border-border bg-card px-4 py-3.5"
              >
                <div className="mb-3 flex items-center justify-center">
                  <div className="inline-flex items-center gap-1">
                    <Button
                      aria-label={t(daily ? m.previousMonth : m.previousYear)}
                      disabled={
                        daily ? viewedMonth <= minMonth : viewedYear <= minYear
                      }
                      onClick={() => {
                        setTooltip(null);
                        if (daily) setRawMonth(shiftMonth(viewedMonth, -1));
                        else setRawYear(viewedYear - 1);
                      }}
                      size="compactIcon"
                      tone="ghost"
                    >
                      <Icon icon={ArrowLeft01Icon} size={16} />
                    </Button>
                    <span className="min-w-[56px] text-center text-xs font-semibold text-foreground tabular-nums">
                      {daily
                        ? formatMonthShortLabel(
                            viewedMonth,
                            currentYear,
                            locale,
                          )
                        : String(viewedYear)}
                    </span>
                    <Button
                      aria-label={t(daily ? m.nextMonth : m.nextYear)}
                      disabled={
                        daily ? viewedMonth >= maxMonth : viewedYear >= maxYear
                      }
                      onClick={() => {
                        setTooltip(null);
                        if (daily) setRawMonth(shiftMonth(viewedMonth, 1));
                        else setRawYear(viewedYear + 1);
                      }}
                      size="compactIcon"
                      tone="ghost"
                    >
                      <Icon icon={ArrowRight01Icon} size={16} />
                    </Button>
                  </div>
                </div>

                {/* Fixed 31-slot grid in Day mode and fixed h-5 bars in both modes prevent layout shift across months and granularities. */}
                <div
                  className={cn(
                    "grid",
                    daily ? "gap-0.5 sm:gap-1.5" : "gap-[2px] sm:gap-[3px]",
                  )}
                  style={{
                    gridTemplateColumns: `repeat(${daily ? 31 : heatmapCells.length}, minmax(0, 1fr))`,
                  }}
                >
                  {heatmapCells.map((cell) => {
                    const hasReport = Boolean(cell.entry);
                    return (
                      <button
                        aria-describedby={
                          tooltip?.day === cell.day ? TOOLTIP_ID : undefined
                        }
                        aria-label={
                          hasReport
                            ? t(
                                daily
                                  ? wikiMessages.openDaily
                                  : wikiMessages.openWeekly,
                                { day: cell.day },
                              )
                            : cell.label
                        }
                        className={cn(
                          "h-5 w-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          daily ? "rounded-[4px]" : "rounded-[3px]",
                          cell.isFuture
                            ? "bg-muted/40 opacity-35"
                            : hasReport
                              ? "bg-muted-foreground/60"
                              : "bg-muted/70",
                          hasReport
                            ? "cursor-pointer hover:ring-1 hover:ring-foreground"
                            : "cursor-default",
                          cell.isCurrent && "ring-1 ring-foreground",
                        )}
                        disabled={!hasReport}
                        key={cell.day}
                        onBlur={() => setTooltip(null)}
                        onClick={() => handleSelectCell(cell.day)}
                        onFocus={(event) =>
                          showCellTooltip(event.currentTarget, cell)
                        }
                        onMouseEnter={(event) =>
                          showCellTooltip(event.currentTarget, cell)
                        }
                        onMouseLeave={() => setTooltip(null)}
                        type="button"
                      />
                    );
                  })}
                </div>
              </section>
            ) : null}
          </div>

          {displayedDays.length === 0 ? (
            <div className="flex flex-col items-center py-16 text-center">
              <p className="m-0 text-sm text-muted-foreground">
                {t(m.noMatchingReports, { query: needle })}
              </p>
              <Button
                className="mt-3"
                onClick={() => {
                  setQuery("");
                  setVisibleCount(PAGE_SIZE);
                }}
                size="compact"
                tone="secondary"
              >
                {t(m.clearSearch)}
              </Button>
            </div>
          ) : (
            <section
              aria-label={t(daily ? m.dailyStream : m.weeklyStream)}
              className="space-y-9"
            >
              {monthGroups.map((group) => (
                <div key={group.monthKey}>
                  <div className="mb-1 border-b border-border pb-2">
                    <h2 className="m-0 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                      {group.label}
                    </h2>
                  </div>
                  <div className="divide-y divide-border">
                    {group.days.map((day) => (
                      <ReportStreamRow
                        day={day}
                        entry={entriesByDate.get(day)!}
                        key={day}
                        kind={kind}
                        locale={locale}
                        onOpen={() => onSelectReport(kind, day, filteredDays)}
                        tenantId={tenantId}
                      />
                    ))}
                  </div>
                </div>
              ))}

              {hasMore ? (
                <div className="flex justify-center pt-2" ref={sentinelRef}>
                  <Button onClick={loadMore} size="compact" tone="secondary">
                    {t(m.loadMoreReports)}
                  </Button>
                </div>
              ) : null}
            </section>
          )}
        </>
      )}

      {tooltip ? (
        <div
          className="pointer-events-none fixed z-50 max-w-[280px] -translate-x-1/2 -translate-y-full rounded-lg border border-border bg-popover px-3 py-2 shadow-md"
          id={TOOLTIP_ID}
          role="tooltip"
          style={{
            left: Math.max(
              152,
              Math.min(
                typeof window === "undefined"
                  ? tooltip.x
                  : window.innerWidth - 152,
                tooltip.x,
              ),
            ),
            top: Math.max(12, tooltip.y - 8),
          }}
        >
          <div className="text-xs font-semibold text-foreground">
            {tooltip.label}
          </div>
          {tooltip.summary ? (
            <div className="mt-0.5 min-w-0">
              <p className="m-0 line-clamp-2 text-xs leading-snug text-muted-foreground">
                {tooltip.summary}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ReportStreamRow({
  tenantId,
  kind,
  day,
  entry,
  locale,
  onOpen,
}: {
  tenantId: string;
  kind: PeriodReportKind;
  day: string;
  entry: TeamHubMemoryEntry;
  locale: string;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  // List entries may omit full content; hydrate lazily only for mounted rows.
  const full = usePeriodReport(tenantId, kind, day, entry, !entry.content);
  const parts = parseDailyReport(full.data ?? entry, t);
  const daily = kind === "daily";

  return (
    // The overlay button makes the whole row open the report while the
    // summary and highlights stay ordinary, readable content.
    <article className="group relative -mx-3 flex flex-col gap-2.5 rounded-xl px-3 py-5 transition-colors duration-150 hover:bg-muted/55 sm:flex-row sm:gap-8">
      <button
        aria-label={t(
          daily ? wikiMessages.openDaily : wikiMessages.openWeekly,
          { day },
        )}
        className="absolute inset-0 z-[1] cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpen}
        type="button"
      />
      <div className="flex shrink-0 items-baseline gap-2 pt-0.5 sm:w-32 sm:flex-col sm:items-start sm:gap-0.5">
        <time
          className="text-sm font-semibold text-foreground tabular-nums"
          dateTime={day}
        >
          {formatEntryShortDate(day, kind, locale)}
        </time>
        <span className="text-xs text-muted-foreground">
          {formatEntrySubDate(day, kind, locale)}
        </span>
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-3">
          <p className="m-0 line-clamp-3 min-w-0 flex-1 break-words text-[15px] leading-snug font-semibold text-foreground">
            {parts.summary}
          </p>
          <span
            aria-hidden="true"
            className="mt-0.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100"
          >
            <Icon icon={ArrowUpRight01Icon} size={15} />
          </span>
        </div>

        {parts.highlights.length ? (
          <ul className="mt-2.5 mb-0 list-none space-y-1 pl-0">
            {parts.highlights.map((item) => (
              <li
                className="relative truncate pl-3.5 text-sm leading-relaxed text-muted-foreground"
                key={item}
              >
                <span
                  aria-hidden="true"
                  className="absolute top-[9px] left-0.5 size-1 rounded-full bg-muted-foreground/60"
                />
                {item}
              </li>
            ))}
          </ul>
        ) : null}

        {parts.next ? (
          <div className="mt-2.5 flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground">
            <span className="shrink-0 font-semibold tracking-wider uppercase">
              {t(wikiMessages.next)}
            </span>
            <span className="truncate">{parts.next}</span>
          </div>
        ) : null}
      </div>
    </article>
  );
}

function LoadingSkeleton({ label }: { label: string }) {
  return (
    <div aria-busy="true" className="space-y-6" role="status">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-9 w-full" />
      <div className="space-y-3 rounded-[var(--app-card-radius)] border border-border bg-card px-4 py-3.5">
        <div className="flex justify-center">
          <Skeleton className="h-5 w-16 rounded" />
        </div>
        <Skeleton className="h-5 w-full rounded" />
      </div>
      <div className="divide-y divide-border">
        {[0, 1, 2].map((index) => (
          <div
            className="flex flex-col gap-3 py-5 sm:flex-row sm:gap-8"
            key={index}
          >
            <div className="shrink-0 space-y-1.5 sm:w-32">
              <Skeleton className="h-4 w-16 rounded" />
              <Skeleton className="h-3 w-10 rounded" />
            </div>
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-4/5 rounded" />
              <Skeleton className="h-3.5 w-3/5 rounded" />
              <Skeleton className="h-3.5 w-2/5 rounded" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
