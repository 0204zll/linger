import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  LeftToRightListBulletIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useEffect, useRef, useState } from "react";
import {
  extractRenderedDocumentHeadings,
  type DocumentHeading,
} from "@/components/document-headings";
import { ReadOnlyBlockNoteDocument } from "@/components/read-only-blocknote-document";
import { useDocumentAnchorLinks } from "@/components/document-anchor-links";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import { resolveMemoryDocumentLink } from "./memory-document-links";

import "./wiki-knowledge-graph.css";
import {
  periodLabel,
  reportDate,
  usePeriodReport,
  usePeriodReports,
  type PeriodReportKind,
} from "./wiki-period-reports";
import { wikiTimelineMessages as m } from "./wiki-timeline.messages";

export function WikiGraphDailyPanel({
  tenantId,
  day,
  kind = "daily",
  orderedDays,
  onNavigate,
  onClose,
}: {
  tenantId: string;
  day: string;
  kind?: PeriodReportKind;
  /** Newest first; defaults to every report of this kind. */
  orderedDays?: readonly string[];
  onNavigate?: (day: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const isDaily = kind === "daily";
  const contentRef = useRef<HTMLDivElement>(null);
  // Contents opens on demand, so the report gets the full reading width.
  const [tocOpen, setTocOpen] = useState(false);
  const [headings, setHeadings] = useState<DocumentHeading[]>([]);
  const [activeHeading, setActiveHeading] = useState<string>();
  const reports = usePeriodReports(tenantId, kind);
  const listedEntry = reports.data?.find((item) => reportDate(item) === day);
  const days =
    orderedDays ??
    (reports.data ?? [])
      .map(reportDate)
      .filter((date): date is string => Boolean(date))
      .sort((a, b) => b.localeCompare(a));
  const index = days.indexOf(day);
  const newerDay = index > 0 ? days[index - 1] : undefined;
  const olderDay = index >= 0 ? days[index + 1] : undefined;
  const daily = usePeriodReport(tenantId, kind, day, listedEntry);
  const entry = daily.data;
  const pending =
    reports.isPending || (Boolean(listedEntry) && daily.isPending);
  const error = reports.error ?? daily.error;
  const anchors = useDocumentAnchorLinks(
    contentRef,
    entry ? `${tenantId}:${entry.id}` : undefined,
  );
  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    root.scrollTop = 0;
    setActiveHeading(undefined);
    const update = () => {
      const next = extractRenderedDocumentHeadings(root);
      setHeadings((current) =>
        JSON.stringify(current) === JSON.stringify(next) ? current : next,
      );
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [day, entry?.id]);
  function jumpToHeading(heading: DocumentHeading) {
    setActiveHeading(heading.id);
    const target = contentRef.current?.querySelector<HTMLElement>(
      `[data-id="${CSS.escape(heading.id)}"]`,
    );
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    target?.scrollIntoView({
      behavior: reducedMotion ? "instant" : "smooth",
      block: "start",
    });
  }
  const minHeadingLevel = headings.length
    ? Math.min(...headings.map((heading) => heading.level))
    : 1;
  const hasNavigation = Boolean(onNavigate && (olderDay || newerDay));

  return (
    <ModalDialog
      className="wiki-report-dialog"
      closeOnBackdrop
      headerActions={
        <>
          {hasNavigation ? (
            <>
              <Button
                aria-label={t(m.previousReport)}
                disabled={!olderDay}
                onClick={() => {
                  if (olderDay) onNavigate?.(olderDay);
                }}
                size="icon"
                title={t(m.previousReport)}
                tone="ghost"
              >
                <Icon icon={ArrowLeft01Icon} size={16} />
              </Button>
              <Button
                aria-label={t(m.nextReport)}
                disabled={!newerDay}
                onClick={() => {
                  if (newerDay) onNavigate?.(newerDay);
                }}
                size="icon"
                title={t(m.nextReport)}
                tone="ghost"
              >
                <Icon icon={ArrowRight01Icon} size={16} />
              </Button>
            </>
          ) : null}
          <Button
            aria-expanded={tocOpen}
            aria-label={t(
              isDaily ? m.toggleDailyContents : m.toggleWeeklyContents,
            )}
            onClick={() => setTocOpen((open) => !open)}
            size="icon"
            title={t(m.contents)}
            tone="ghost"
          >
            <Icon icon={LeftToRightListBulletIcon} size={16} />
          </Button>
        </>
      }
      onClose={onClose}
      // The date is the visible title; the report kind names the drawer for
      // screen readers.
      title={
        <>
          <span className="sr-only">
            {t(isDaily ? m.dailyReport : m.weeklyReport)}{" "}
          </span>
          <time dateTime={day}>{periodLabel(day, kind)}</time>
        </>
      }
    >
      <div className="wiki-graph-daily-reading">
        {headings.length > 0 ? (
          // Stays mounted so its width can slide; closed, it is inert and
          // hidden from assistive technology.
          <nav
            aria-hidden={!tocOpen}
            aria-label={t(isDaily ? m.dailyContents : m.weeklyContents)}
            className="wiki-graph-daily-toc"
            data-open={tocOpen}
            inert={!tocOpen}
          >
            <div className="wiki-graph-daily-toc-list">
              {headings.map((heading) => (
                <button
                  key={heading.id}
                  type="button"
                  style={{
                    paddingLeft: 12 + (heading.level - minHeadingLevel) * 12,
                  }}
                  aria-current={
                    activeHeading === heading.id ? "location" : undefined
                  }
                  onClick={() => jumpToHeading(heading)}
                >
                  {heading.text}
                </button>
              ))}
            </div>
          </nav>
        ) : null}
        <div
          ref={contentRef}
          className="wiki-graph-daily-content"
          onClickCapture={anchors.openAnchor}
          onKeyDownCapture={(event) => {
            if (event.key === "Enter") anchors.openAnchor(event);
          }}
        >
          {pending ? (
            <p role="status" className="p-6 text-sm text-app-muted">
              {t(isDaily ? m.loadingDaily : m.loadingWeekly)}
            </p>
          ) : error ? (
            <div role="alert" className="p-6 text-sm">
              <p className="text-app-danger">{error.message}</p>
              <Button
                className="mt-3"
                onClick={() =>
                  void (reports.error ? reports.refetch() : daily.refetch())
                }
                tone="secondary"
              >
                {t(isDaily ? m.retryDaily : m.retryWeekly)}
              </Button>
            </div>
          ) : entry ? (
            <ReadOnlyBlockNoteDocument
              ariaLabel={t(isDaily ? m.dailyContent : m.weeklyContent, {
                day,
              })}
              markdown={entry.content || entry.summary}
              presentation="knowledge"
              documentTitle={entry.title}
              resolveLink={resolveMemoryDocumentLink}
            />
          ) : (
            <p className="p-6 text-sm text-app-muted">
              {t(isDaily ? m.noDailyReport : m.noWeeklyReport)}
            </p>
          )}
          {anchors.error ? (
            <p role="alert" className="px-6 py-2 text-sm text-app-danger">
              {anchors.error}
            </p>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
