import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft02Icon,
  ArrowRight02Icon,
  Building03Icon,
} from "@hugeicons/core-free-icons";
import { lazy, type ReactNode, Suspense, useId, useMemo } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { DesktopBarTitle } from "@/app/desktop-frame";
import { Icon } from "@/components/ui/icon";
import { useTabIndicator } from "@/components/ui/tab-indicator";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubMemoryEntry,
} from "@/features/teamhub/teamhub-types";
import { documentFileName } from "@/features/library/document-display-name";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { useWikiDocuments } from "./knowledge-sidebar-trees";
import { formatReportDay, parseDailyReport } from "./wiki-daily-card";
import {
  wikiEntries,
  type WikiEntry,
  wikiPreviewPages,
  type WikiPreviewPage,
} from "./wiki-preview-pages";
import { WikiProfileEditButton } from "./wiki-profile-edit-button";
import { usePersonalWikiRefresh, type WikiRefreshStatus } from "./wiki-refresh";
import {
  WikiRefreshBanner,
  WikiRefreshFailureNotice,
} from "./wiki-refresh-status";
import { useAnotherMeActorId } from "./wiki-working-card";
import { wikiPreviewPath } from "./wiki-preview-page";
import {
  useWikiDisplayState,
  wikiCollection,
  wikiPageKey,
  wikiPagePath,
  type WikiCollection,
} from "./wiki-display-state";
import { parseEmbeddedWikiGraph } from "@/features/memory/wiki-graph-model";
import {
  reportDate,
  usePeriodReports,
} from "@/features/memory/wiki-period-reports";
import { formatEntryShortDate } from "@/features/memory/wiki-report-stream-model";
import { wikiMessages as m } from "./wiki.messages";
import "./wiki-home-page.css";

const entityHues = [
  "#1c509c",
  "#9c731c",
  "#4a1c9c",
  "#1c9c2f",
  "#9c2a1c",
  "#5e9c1c",
];

/** People and companies take the palette in order for their initials and icon stroke. */
export function entityColor(index: number): string {
  return entityHues[Math.abs(index) % entityHues.length]!;
}

/** A person's initials sit on a light tint of their color. */
export function personAvatarStyle(index: number) {
  const color = entityColor(index);
  return { background: `${color}1a`, color };
}

export function pageName(page: TeamHubDocument) {
  return documentFileName(page).replace(/\.md$/i, "");
}

export function initials(name: string) {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  return (
    words.length > 1
      ? `${words[0]![0]}${words[words.length - 1]![0]}`
      : (words[0] ?? "?").slice(0, 2)
  ).toUpperCase();
}

/** When the page last changed, as a short date. */
export function editedLabel(page: TeamHubDocument) {
  const date = new Date(page.updated_at);
  return Number.isNaN(date.valueOf())
    ? ""
    : new Intl.DateTimeFormat(formatLocale(), {
        month: "short",
        day: "numeric",
      }).format(date);
}

/** Graph nodes by Wiki page key; descriptions and links feed the cards. */
export function useWikiGraphNodes(tenantId: string, enabled = true) {
  const { client } = useTeamHubRuntime();
  const graph = useQuery({
    enabled,
    queryFn: () => client.getPersonalKnowledgeGraphVisualization(tenantId),
    queryKey: ["teamhub", tenantId, "personal-wiki", "graph"],
    retry: false,
  });
  return useMemo(
    () =>
      new Map(
        (graph.data ? parseEmbeddedWikiGraph(graph.data)?.nodes : [])?.map(
          (node) => [node.id, node],
        ),
      ),
    [graph.data],
  );
}

export function useWikiCollectionPages(tenantId: string) {
  const documents = useWikiDocuments(tenantId);
  const display = useWikiDisplayState(tenantId);
  const pages = (
    documents.data?.pages.flatMap((page) => page.items) ?? []
  ).filter(
    (page) =>
      page.from.some((source) => source.binding_kind === "wiki_page") &&
      !/\/index\.md$/i.test(wikiPagePath(page)) &&
      display.decisions[wikiPageKey(wikiPagePath(page))] !== "delete",
  );
  const of = (collection: WikiCollection) =>
    pages.filter((page) => wikiCollection(page) === collection);
  return {
    pending: documents.isPending,
    error: Boolean(documents.error),
    of,
    /** The collection's cards with the running refresh's pages in place. */
    entries: (collection: WikiCollection, previews: WikiPreviewPage[]) =>
      wikiEntries(
        of(collection),
        previews.filter((page) => display.decisions[page.key] !== "delete"),
        collection,
      ),
  };
}

const homeTabs = [
  { id: "profile", label: m.profileTab },
  { id: "wiki", label: m.title },
] as const;
type WikiHomeTab = (typeof homeTabs)[number]["id"];

const ProfilePage = lazy(async () => {
  const { WikiProfilePage } = await import("./wiki-profile-page");
  return { default: WikiProfilePage };
});

/**
 * Wiki opens on the reader's Profile; the Wiki tab holds the generated pages.
 */
export function WikiHomePage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const tab: WikiHomeTab =
    searchParams.get("tab") === "wiki" ? "wiki" : "profile";
  const refresh = usePersonalWikiRefresh(tenantId);
  const { tabRef, indicator } = useTabIndicator(tab);
  const t = useT();
  return (
    <main className="workspace-content-viewport workspace-scrollbar wiki-landing min-w-0 flex-1 overflow-y-auto bg-app-surface [scrollbar-gutter:stable]">
      {/* Same column, heading and tabs as the Library page. */}
      <div className="workspace-file-browser">
        <DesktopBarTitle>
          <h1 className="mb-5 text-2xl text-foreground">{t(m.title)}</h1>
        </DesktopBarTitle>
        <header className="wiki-home-header flex items-center gap-3">
          <div
            aria-label={t(m.views)}
            className="workspace-file-tabs relative -ml-3 flex max-w-full gap-1 overflow-x-auto"
            role="tablist"
          >
            {homeTabs.map((candidate) => (
              <button
                aria-selected={candidate.id === tab}
                className="workspace-view-tab inline-flex h-8 shrink-0 items-center rounded-md px-3 text-lg font-semibold text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                key={candidate.id}
                onClick={() =>
                  setSearchParams(
                    candidate.id === "wiki" ? { tab: "wiki" } : {},
                  )
                }
                ref={tabRef(candidate.id)}
                role="tab"
                type="button"
              >
                {t(candidate.label)}
              </button>
            ))}
            {indicator}
          </div>
          {tab === "wiki" ? (
            <WikiRefreshFailureNotice
              className="ml-auto"
              {...refresh}
              tenantId={tenantId}
            />
          ) : (
            <WikiProfileEditButton tenantId={tenantId} />
          )}
        </header>
        {tab === "wiki" ? (
          <WikiOverview refresh={refresh} tenantId={tenantId} />
        ) : (
          <div className="landing-profile-tab">
            <Suspense
              fallback={
                <p role="status" className="text-sm text-app-muted">
                  {t(m.loadingProfile)}
                </p>
              }
            >
              <ProfilePage />
            </Suspense>
          </div>
        )}
      </div>
    </main>
  );
}

/** The generated Wiki: Daily reports and the page collections. While a
 * refresh runs, the pages it has written appear in their collections. */
function WikiOverview({
  refresh,
  tenantId,
}: {
  refresh: WikiRefreshStatus;
  tenantId: string;
}) {
  const { preview, refreshing } = refresh;
  const navigate = useNavigate();
  const collections = useWikiCollectionPages(tenantId);
  const nodes = useWikiGraphNodes(tenantId, refresh.hasPublishedWiki);
  const reports = usePeriodReports(tenantId, "daily");
  const previews = useMemo(() => wikiPreviewPages(preview), [preview]);
  const anotherMe = useAnotherMeActorId(tenantId);
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const base = `/t/${encodeURIComponent(tenantId)}/library/wiki`;
  const documentPath = (page: TeamHubDocument) =>
    `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(page.id)}`;
  const daily = [...(reports.data ?? [])]
    .filter(reportDate)
    .sort((a, b) => (reportDate(b) ?? "").localeCompare(reportDate(a) ?? ""));
  const projects = collections.entries("projects", previews);
  const topics = collections.entries("topics", previews);
  const people = collections.entries("contacts", previews);
  const companies = collections.entries("clients", previews);
  const description = (entry: WikiEntry) =>
    entry.preview
      ? entry.preview.description
      : nodes.get(entry.key)?.description;
  const card = { documentPath, tenantId };
  const status = (empty: Message<string>) =>
    collections.pending ? (
      <p className="landing-empty">{t(commonMessages.loading)}</p>
    ) : collections.error ? (
      <p role="alert" className="landing-empty">
        {t(m.pagesUnavailable)}
      </p>
    ) : refreshing ? null : (
      <p className="landing-empty">{t(empty)}</p>
    );

  return (
    <>
      <div className="landing-notices">
        <WikiRefreshBanner {...refresh} agentActorId={anotherMe} />
      </div>
      <div className="landing-grid">
        <div className="landing-col landing-col-left">
          <section className="landing-section landing-daily">
            <SectionHeader
              showViewAll={daily.length > 0}
              title={t(m.dailyReport)}
              to={`${base}/graph`}
            />
            {reports.isPending ? (
              <p className="landing-empty">{t(m.loadingReports)}</p>
            ) : reports.error ? (
              <p role="alert" className="landing-empty">
                {t(m.reportsUnavailable)}
              </p>
            ) : daily.length ? (
              <DailyReportPreview
                entries={daily.slice(0, 3)}
                locale={locale}
                onOpen={(day) =>
                  void navigate(`${base}/graph?day=${encodeURIComponent(day)}`)
                }
              />
            ) : (
              <p className="landing-empty">{t(m.noDailyReports)}</p>
            )}
          </section>
          <EntryCards
            {...card}
            className="landing-projects"
            title={t(m.projects)}
            to={`${base}/projects`}
            entries={projects}
            empty={status(m.noProjects)}
            description={description}
          />
          <EntryCards
            {...card}
            className="landing-topics"
            title={t(m.topics)}
            to={`${base}/topics`}
            entries={topics}
            empty={status(m.noTopics)}
            description={description}
          />
        </div>
        <div className="landing-col landing-col-right">
          <section className="landing-section landing-people">
            <SectionHeader
              showViewAll={people.length > 0}
              title={t(m.people)}
              to={`${base}/contacts`}
            />
            {people.length ? (
              <div className="people-list">
                {people.slice(0, 6).map((entry, index) => (
                  <WikiEntryLink
                    {...card}
                    className="person-card"
                    entry={entry}
                    key={entry.key}
                  >
                    <span
                      className="person-avatar"
                      style={personAvatarStyle(index)}
                    >
                      {initials(entryName(entry))}
                    </span>
                    <span className="person-name">{entryName(entry)}</span>
                  </WikiEntryLink>
                ))}
              </div>
            ) : (
              status(m.noPeople)
            )}
          </section>
          <section className="landing-section landing-companies">
            <SectionHeader
              showViewAll={companies.length > 0}
              title={t(m.companies)}
              to={`${base}/clients`}
            />
            {companies.length ? (
              <div className="companies-grid">
                {companies.slice(0, 6).map((entry, index) => (
                  <WikiEntryLink
                    {...card}
                    className="company-card"
                    entry={entry}
                    key={entry.key}
                  >
                    <span
                      className="company-icon"
                      style={{ color: entityColor(index) }}
                    >
                      <Icon icon={Building03Icon} size={16} />
                    </span>
                    <span className="company-name">{entryName(entry)}</span>
                  </WikiEntryLink>
                ))}
              </div>
            ) : (
              status(m.noCompanies)
            )}
          </section>
        </div>
      </div>
    </>
  );
}

/** Latest report on one quiet warm surface, followed by compact recent lines. */
function DailyReportPreview({
  entries,
  locale,
  onOpen,
}: {
  entries: TeamHubMemoryEntry[];
  locale: string;
  onOpen: (day: string) => void;
}) {
  const t = useT();
  // The buttons are named for what they open; the summaries describe them.
  const summaryId = useId();
  const [latest, ...recent] = entries;
  if (!latest) return null;
  const latestDay = reportDate(latest)!;
  const latestSummary = parseDailyReport(latest, t).summary;

  return (
    <div className="mt-3 space-y-1">
      <button
        aria-describedby={`${summaryId}-latest`}
        aria-label={t(m.openDaily, { day: latestDay })}
        className="w-full cursor-pointer rounded-[var(--app-card-radius)] bg-muted/50 px-5 py-4 text-left transition-colors duration-150 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => onOpen(latestDay)}
        type="button"
      >
        <time
          className="block text-xs font-medium text-muted-foreground tabular-nums"
          dateTime={latestDay}
        >
          {formatReportDay(latestDay)}
        </time>
        <span
          className="mt-1.5 line-clamp-3 min-w-0 text-[15px] leading-relaxed font-medium text-foreground"
          id={`${summaryId}-latest`}
        >
          {latestSummary}
        </span>
      </button>

      {recent.length ? (
        <div className="flex flex-col gap-0.5 pt-1">
          {recent.map((entry) => {
            const day = reportDate(entry)!;
            const summary = parseDailyReport(entry, t).summary;
            return (
              <button
                aria-describedby={`${summaryId}-${day}`}
                aria-label={t(m.openDaily, { day })}
                className="-mx-3 flex w-[calc(100%+1.5rem)] cursor-pointer items-baseline gap-4 rounded-[var(--app-card-radius)] px-3 py-2 text-left transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                key={entry.id}
                onClick={() => onOpen(day)}
                type="button"
              >
                <time
                  className="w-12 shrink-0 text-xs text-muted-foreground tabular-nums"
                  dateTime={day}
                >
                  {formatEntryShortDate(day, "daily", locale)}
                </time>
                <span
                  className="min-w-0 flex-1 truncate text-sm text-foreground"
                  id={`${summaryId}-${day}`}
                >
                  {summary}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function entryName(entry: WikiEntry) {
  return entry.preview ? entry.preview.name : pageName(entry.published);
}

/** A card opens its page: the published Document, or the page the running
 * refresh is writing, in the same page layout. */
export function WikiEntryLink({
  children,
  className,
  documentPath,
  entry,
  tenantId,
}: {
  children: ReactNode;
  className: string;
  documentPath: (page: TeamHubDocument) => string;
  entry: WikiEntry;
  tenantId: string;
}) {
  return (
    <Link
      className={className}
      to={
        entry.published
          ? documentPath(entry.published)
          : wikiPreviewPath(tenantId, entry.preview.path)
      }
    >
      {children}
    </Link>
  );
}

/** Projects and Topics: three flush-aligned frameless cards with a title and short description. */
function EntryCards({
  className,
  title,
  to,
  entries,
  empty,
  documentPath,
  tenantId,
  description,
}: {
  className: string;
  title: string;
  to: string;
  entries: WikiEntry[];
  empty: ReactNode;
  documentPath: (page: TeamHubDocument) => string;
  tenantId: string;
  description: (entry: WikiEntry) => string | undefined;
}) {
  return (
    <section className={`landing-section ${className}`}>
      <SectionHeader showViewAll={entries.length > 0} title={title} to={to} />
      {entries.length ? (
        <div className="projects-grid">
          {entries.slice(0, 3).map((entry) => {
            const desc = description(entry);
            return (
              <WikiEntryLink
                className="project-card"
                documentPath={documentPath}
                entry={entry}
                key={entry.key}
                tenantId={tenantId}
              >
                <span className="project-card-title">{entryName(entry)}</span>
                {desc ? (
                  <span className="project-card-desc">{desc}</span>
                ) : null}
              </WikiEntryLink>
            );
          })}
        </div>
      ) : (
        empty
      )}
    </section>
  );
}

function SectionHeader({
  title,
  to,
  showViewAll = true,
}: {
  title: string;
  to: string;
  showViewAll?: boolean;
}) {
  const t = useT();
  return (
    <header className="landing-section-header">
      <h2 className="landing-section-title">{title}</h2>
      {showViewAll ? (
        <Link className="landing-view-all" to={to}>
          {t(m.viewAll)}
          <Icon icon={ArrowRight02Icon} size={13} />
        </Link>
      ) : null}
    </header>
  );
}

export function WikiBack() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const t = useT();
  return (
    <Link
      aria-label={t(m.backToWiki)}
      className="wiki-back"
      to={`/t/${encodeURIComponent(tenantId)}/library/wiki?tab=wiki`}
    >
      <Icon icon={ArrowLeft02Icon} size={16} />
      {t(commonMessages.back)}
    </Link>
  );
}
