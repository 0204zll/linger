import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft02Icon,
  Building05Icon,
  Tag01Icon,
  Task01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, type ReactNode, Suspense, useId, useMemo } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { DesktopBarTitle } from "@/app/desktop-frame";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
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
  WikiCardHeader,
  WikiOverviewIntro,
  wikiSectionIcons,
} from "./wiki-get-started";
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

/** Row icons in a collection's list; the card header keeps the section's own
 * icon, so a row reads as one item and the header as the collection. */
export const wikiRowIcons = {
  clients: Building05Icon,
  projects: Task01Icon,
  topics: Tag01Icon,
} satisfies Partial<Record<WikiCollection, IconSvgElement>>;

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
  const card = { description, documentPath, tenantId };
  const status = (empty: Message<string>) =>
    collections.error ? (
      <p role="alert" className="wiki-card-note">
        {t(m.pagesUnavailable)}
      </p>
    ) : refreshing ? null : (
      <p className="wiki-card-note">{t(empty)}</p>
    );

  // Nothing written and nothing being written: show what will appear here.
  const nothingYet =
    !refreshing &&
    !collections.error &&
    reports.isSuccess &&
    daily.length === 0 &&
    [projects, topics, people, companies].every((items) => !items.length);

  return (
    <>
      <div className="landing-notices">
        <WikiRefreshBanner {...refresh} agentActorId={anotherMe} />
      </div>
      {/* Until the pages, reports and Wiki status load it is unknown whether
          the intro or the cards belong here; drawing either first would
          flash. The intro keeps the cards' layout, each led by its section's
          cover. */}
      {collections.pending !== false ||
      reports.isPending ||
      refresh.statusPending ? null : nothingYet ? (
        <WikiOverviewIntro tenantId={tenantId} />
      ) : (
        <div className="wiki-overview">
          <section className="wiki-card">
            <WikiCardHeader
              count={daily.length}
              icon={wikiSectionIcons.daily}
              more={
                daily.length
                  ? { label: t(m.viewAll), to: `${base}/graph` }
                  : undefined
              }
              title={t(m.dailyReport)}
            />
            {reports.error ? (
              <p role="alert" className="wiki-card-note">
                {t(m.reportsUnavailable)}
              </p>
            ) : daily.length ? (
              <DailyTimeline
                entries={daily.slice(0, 4)}
                locale={locale}
                onOpen={(day) =>
                  void navigate(`${base}/graph?day=${encodeURIComponent(day)}`)
                }
              />
            ) : (
              <p className="wiki-card-note">{t(m.noDailyReports)}</p>
            )}
          </section>
          <div className="wiki-overview-cards">
            <EntryCard
              {...card}
              empty={status(m.noProjects)}
              entries={projects}
              kind="projects"
              title={t(m.projects)}
              to={`${base}/projects`}
            />
            <EntryCard
              {...card}
              empty={status(m.noTopics)}
              entries={topics}
              kind="topics"
              title={t(m.topics)}
              to={`${base}/topics`}
            />
            <EntryCard
              {...card}
              empty={status(m.noPeople)}
              entries={people}
              kind="contacts"
              title={t(m.people)}
              to={`${base}/contacts`}
            />
            <EntryCard
              {...card}
              empty={status(m.noCompanies)}
              entries={companies}
              kind="clients"
              title={t(m.companies)}
              to={`${base}/clients`}
            />
          </div>
        </div>
      )}
    </>
  );
}

/** The latest reports as a timeline: the newest in full, earlier days short. */
function DailyTimeline({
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
  return (
    <ol className="wiki-timeline">
      {entries.map((entry, index) => {
        const day = reportDate(entry)!;
        const latest = index === 0;
        return (
          <li data-latest={latest ? "" : undefined} key={entry.id}>
            <button
              aria-describedby={`${summaryId}-${day}`}
              aria-label={t(m.openDaily, { day })}
              className="wiki-timeline-open"
              onClick={() => onOpen(day)}
              type="button"
            >
              <time className="wiki-timeline-date" dateTime={day}>
                {latest
                  ? formatReportDay(day)
                  : formatEntryShortDate(day, "daily", locale)}
              </time>
              <span
                className="wiki-timeline-summary"
                id={`${summaryId}-${day}`}
              >
                {parseDailyReport(entry, t).summary}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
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

/** A collection's card: its first three pages, each opening the page. */
function EntryCard({
  description,
  documentPath,
  empty,
  entries,
  kind,
  tenantId,
  title,
  to,
}: {
  description: (entry: WikiEntry) => string | undefined;
  documentPath: (page: TeamHubDocument) => string;
  empty: ReactNode;
  entries: WikiEntry[];
  kind: WikiCollection;
  tenantId: string;
  title: string;
  to: string;
}) {
  const t = useT();
  return (
    <section className="wiki-card">
      <WikiCardHeader
        count={entries.length}
        icon={wikiSectionIcons[kind]}
        more={entries.length ? { label: t(m.viewAll), to } : undefined}
        title={title}
      />
      {entries.length ? (
        <div className="wiki-card-rows">
          {entries.slice(0, 3).map((entry, index) => {
            const desc = description(entry);
            return (
              <WikiEntryLink
                className="wiki-card-row"
                documentPath={documentPath}
                entry={entry}
                key={entry.key}
                tenantId={tenantId}
              >
                {/* Each row takes the palette in order, as the collection
                    page does, so a page keeps its color in both places. */}
                <span
                  className="wiki-card-lead"
                  data-round={kind === "contacts" ? "" : undefined}
                  style={personAvatarStyle(index)}
                >
                  {kind === "contacts" ? (
                    initials(entryName(entry))
                  ) : (
                    <Icon icon={wikiRowIcons[kind]} size={14} />
                  )}
                </span>
                <span className="wiki-card-text">
                  <span className="wiki-card-name">{entryName(entry)}</span>
                  {desc ? <span className="wiki-card-desc">{desc}</span> : null}
                </span>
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
