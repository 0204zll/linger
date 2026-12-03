import { useQuery } from "@tanstack/react-query";
import {
  HierarchySquare01Icon,
  Loading03Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { lazy, Suspense, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  filterWikiGraph,
  useWikiDisplayState,
} from "@/features/wiki/wiki-display-state";
import { WikiBack } from "@/features/wiki/wiki-home-page";
import { usePersonalWikiRefresh } from "@/features/wiki/wiki-refresh";
import {
  WikiRefreshBanner,
  WikiRefreshFailureNotice,
} from "@/features/wiki/wiki-refresh-status";
import { useAnotherMeActorId } from "@/features/wiki/wiki-working-card";
import { wikiMessages } from "@/features/wiki/wiki.messages";
import {
  nodeMoments,
  parseEmbeddedWikiGraph,
  type TimeGranularity,
} from "./wiki-graph-model";
import type { PeriodReportKind } from "./wiki-period-reports";
import { WikiReportStream } from "./wiki-report-stream";
import { wikiTimelineMessages as m } from "./wiki-timeline.messages";

const DailyPanel = lazy(async () => {
  const { WikiGraphDailyPanel } = await import("./wiki-graph-daily-panel");
  return { default: WikiGraphDailyPanel };
});

// TeamHub names this state with a code, so it can be worded in the language
// on screen; any other error keeps the words it arrived with.
function graphErrorText(error: Error, t: Translate) {
  if (error instanceof TeamHubError && error.code === "GRAPH_UNAVAILABLE") {
    return t(m.graphUnavailable);
  }
  return error.message || t(m.unavailable);
}

interface SelectedReport {
  kind: PeriodReportKind;
  day: string;
  orderedDays?: string[];
}

export function WikiGraphPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams] = useSearchParams();
  const initialDay = searchParams.get("day");
  const anotherMe = useAnotherMeActorId(tenantId);
  const [granularity, setGranularity] = useState<TimeGranularity>("day");
  const [selectedReport, setSelectedReport] = useState<
    SelectedReport | undefined
  >(() =>
    initialDay && /^\d{4}-\d{2}-\d{2}$/.test(initialDay)
      ? { kind: "daily", day: initialDay }
      : undefined,
  );

  const refresh = usePersonalWikiRefresh(tenantId);
  const graph = useQuery({
    enabled: refresh.hasPublishedWiki,
    queryFn: () => client.getPersonalKnowledgeGraphVisualization(tenantId),
    queryKey: ["teamhub", tenantId, "personal-wiki", "graph"],
  });
  const display = useWikiDisplayState(tenantId);
  const parsedGraph = useMemo(
    () => (graph.data ? parseEmbeddedWikiGraph(graph.data) : undefined),
    [graph.data],
  );
  const filteredGraph = useMemo(
    () =>
      parsedGraph ? filterWikiGraph(parsedGraph, display.decisions) : undefined,
    [parsedGraph, display.decisions],
  );
  const timelineMoments = useMemo(
    () => (filteredGraph ? nodeMoments(filteredGraph) : undefined),
    [filteredGraph],
  );
  const graphBusy = refresh.refreshing || graph.isFetching;
  const statusFailed = Boolean(refresh.statusError && !graph.data);
  const timelineError =
    (statusFailed ? refresh.statusError : null) ?? graph.error;

  const isLoading =
    refresh.statusPending ||
    (refresh.hasPublishedWiki && graph.isPending) ||
    (refresh.initializing && !graph.data) ||
    (graphBusy && !graph.data && !timelineError);

  const showReportStream =
    !isLoading &&
    !timelineError &&
    (refresh.hasPublishedWiki || Boolean(graph.data)) &&
    Boolean(filteredGraph);

  const selectedIndex =
    selectedReport?.orderedDays?.indexOf(selectedReport.day) ?? -1;
  const newerDay =
    selectedIndex > 0
      ? selectedReport?.orderedDays?.[selectedIndex - 1]
      : undefined;
  const olderDay =
    selectedIndex >= 0 &&
    selectedReport?.orderedDays &&
    selectedIndex < selectedReport.orderedDays.length - 1
      ? selectedReport.orderedDays[selectedIndex + 1]
      : undefined;

  const failureNotice = (
    <WikiRefreshFailureNotice {...refresh} tenantId={tenantId} />
  );

  return (
    <main className="workspace-content-viewport workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-app-surface [scrollbar-gutter:stable]">
      <div className="mx-auto flex w-full max-w-[820px] flex-1 flex-col px-4 pt-6 pb-16 md:px-8">
        <WikiBack />

        {!showReportStream ? (
          <div className="mb-6 flex items-center justify-between gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {t(m.dailyReport)}
            </h1>
            {failureNotice}
          </div>
        ) : null}

        <div className="mb-4 empty:mb-0">
          <WikiRefreshBanner {...refresh} agentActorId={anotherMe} />
        </div>

        {isLoading ? (
          <div
            aria-busy="true"
            className="flex min-h-[360px] flex-1 items-center justify-center gap-2 text-sm text-app-muted"
          >
            <Icon icon={Loading03Icon} className="animate-spin" size={16} />
            <span
              className={refresh.initializing ? "town-shimmer-text" : undefined}
            >
              {refresh.initializing
                ? t(m.generating)
                : t(wikiMessages.loadingTimeline)}
            </span>
          </div>
        ) : timelineError ? (
          <div
            aria-label={graphErrorText(timelineError, t)}
            className="flex min-h-[360px] flex-1 flex-col items-center justify-center text-center"
            role="alert"
          >
            <Icon
              icon={HierarchySquare01Icon}
              className="mb-3 text-app-muted"
              size={24}
            />
            <p className="text-sm text-app-danger">
              {graphErrorText(timelineError, t)}
            </p>
            <Button
              className="mt-3"
              disabled={
                statusFailed ? refresh.statusFetching : graph.isFetching
              }
              onClick={() => {
                if (statusFailed) {
                  void refresh.refetchStatus();
                  return;
                }
                void graph.refetch();
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />{" "}
              {t(statusFailed ? commonMessages.retry : m.retryGraph)}
            </Button>
          </div>
        ) : !refresh.hasPublishedWiki && !graph.data ? (
          <div className="flex min-h-[360px] flex-1 flex-col items-center justify-center text-center">
            <Icon
              icon={HierarchySquare01Icon}
              className="mb-3 text-app-muted"
              size={24}
            />
            <p className="text-sm text-app-muted">{t(m.emptyTimeline)}</p>
          </div>
        ) : filteredGraph ? (
          <>
            <WikiReportStream
              granularity={granularity}
              headerNotice={failureNotice}
              key={`${tenantId}:${graph.dataUpdatedAt}`}
              moments={timelineMoments!}
              onGranularityChange={(next) => {
                setSelectedReport(undefined);
                setGranularity(next);
              }}
              onSelectReport={(kind, day, orderedDays) =>
                setSelectedReport({ kind, day, orderedDays })
              }
              pages={filteredGraph.nodes}
              tenantId={tenantId}
            />
            {selectedReport ? (
              // Nothing shows while the report's code loads, so the stream keeps
              // its layout until the dialog opens over it.
              <Suspense fallback={null}>
                <DailyPanel
                  day={selectedReport.day}
                  key={tenantId}
                  kind={selectedReport.kind}
                  newerDay={newerDay}
                  olderDay={olderDay}
                  onClose={() => setSelectedReport(undefined)}
                  onNavigate={(day) =>
                    setSelectedReport((current) =>
                      current ? { ...current, day } : current,
                    )
                  }
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
          </>
        ) : Object.values(display.decisions).includes("delete") ? (
          <p role="alert" className="py-4 text-sm text-app-muted">
            {t(m.hiddenPreferences)}
          </p>
        ) : (
          <iframe
            className="block min-h-[480px] w-full flex-1 border border-app-border bg-app-surface"
            key={tenantId}
            sandbox="allow-scripts"
            srcDoc={graph.data}
            title={t(m.graphFrame)}
          />
        )}
      </div>
    </main>
  );
}
