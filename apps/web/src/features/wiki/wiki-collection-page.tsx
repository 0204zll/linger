import { lazy, Suspense, useMemo, useState } from "react";
import { Search01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import { Navigate, useParams } from "react-router";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useT } from "@/i18n/use-translation";
import {
  isWikiCollection,
  wikiCollections,
  type WikiCollection,
} from "./wiki-display-state";
import {
  editedLabel,
  entityColor,
  entryName,
  initials,
  personAvatarStyle,
  useWikiCollectionPages,
  useWikiGraphNodes,
  WikiBack,
  WikiEntryLink,
  WikiHomePage,
  wikiRowIcons,
} from "./wiki-home-page";
import { type WikiEntry, wikiPreviewPages } from "./wiki-preview-pages";
import { usePersonalWikiRefresh } from "./wiki-refresh";
import { WikiCollectionIntro } from "./wiki-get-started";
import { wikiMessages as m } from "./wiki.messages";

const GraphPage = lazy(async () => {
  const { WikiGraphPage } = await import("@/features/memory/wiki-graph-page");
  return { default: WikiGraphPage };
});

export function WikiCollectionPage() {
  const { collection, tenantId = "" } = useParams();
  const t = useT();
  if (!collection) return <WikiHomePage />;
  // Profile is the Wiki home's default tab.
  if (collection === "profile")
    return (
      <Navigate
        replace
        to={`/t/${encodeURIComponent(tenantId)}/library/wiki`}
      />
    );
  if (collection === "graph")
    return (
      // Daily may turn out empty and show its intro, so its loading draws nothing.
      <Suspense fallback={null}>
        <GraphPage />
      </Suspense>
    );
  return (
    <main className="workspace-scrollbar wiki-landing flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-app-surface">
      {isWikiCollection(collection) ? (
        <WikiCollectionContent collection={collection} />
      ) : (
        <p role="alert" className="p-4">
          {t(m.collectionUnavailable)}
        </p>
      )}
    </main>
  );
}

function WikiCollectionContent({ collection }: { collection: WikiCollection }) {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const collections = useWikiCollectionPages(tenantId);
  const { hasPublishedWiki, preview } = usePersonalWikiRefresh(tenantId);
  const nodes = useWikiGraphNodes(tenantId, hasPublishedWiki);
  const previews = useMemo(() => wikiPreviewPages(preview), [preview]);
  const [query, setQuery] = useState("");
  const t = useT();
  const all = collections.entries(collection, previews);
  const words = wikiCollections[collection];
  const description = (entry: WikiEntry) =>
    (entry.preview
      ? entry.preview.description
      : nodes.get(entry.key)?.description) ?? "";
  const needle = query.trim().toLowerCase();
  const pages = needle
    ? all.filter((entry) =>
        `${entryName(entry)} ${description(entry)}`
          .toLowerCase()
          .includes(needle),
      )
    : all;
  const documentPath = (page: TeamHubDocument) =>
    `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(page.id)}`;
  // Nothing written yet: there is nothing to search, only what will come.
  const empty = !collections.pending && !collections.error && !all.length;
  return (
    <div className="workspace-content mx-auto w-full px-4 py-6 md:px-8">
      <WikiBack />
      <h1 className="mb-6 text-2xl text-foreground">{t(words.label)}</h1>
      {/* Same search field as the Connectors catalog. */}
      {empty || collections.pending ? null : (
        <label className="relative mb-6 block">
          <Icon
            icon={Search01Icon}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
            size={14}
          />
          <input
            aria-label={t(words.search)}
            className="h-9 w-full rounded-lg border border-border bg-card pr-3 pl-9 text-sm text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus-visible:border-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t(words.search)}
            type="search"
            value={query}
          />
        </label>
      )}
      {/* Until the pages load it is unknown whether the list or the intro
          belongs here, so neither is drawn. */}
      {collections.pending ? null : collections.error ? (
        <p role="alert" className="text-sm text-muted-foreground">
          {t(m.documentsUnavailable)}
        </p>
      ) : pages.length ? (
        // One full-width row per page: the name and its description on the
        // left, the date on the right.
        <div className="flex flex-col gap-0.5">
          {pages.map((entry, index) => (
            <WikiEntryLink
              className="wiki-entity-card wiki-entity-row"
              documentPath={documentPath}
              entry={entry}
              key={entry.key}
              tenantId={tenantId}
            >
              {collection === "contacts" ? (
                <span
                  aria-hidden="true"
                  className="person-avatar"
                  style={personAvatarStyle(index)}
                >
                  {initials(entryName(entry))}
                </span>
              ) : collection === "clients" ? (
                <span
                  aria-hidden="true"
                  className="company-icon"
                  style={{ color: entityColor(index) }}
                >
                  <Icon icon={wikiRowIcons.clients} size={16} />
                </span>
              ) : null}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">
                  {entryName(entry)}
                </span>
                {description(entry) ? (
                  <span className="mt-0.5 block truncate text-sm text-muted-foreground">
                    {description(entry)}
                  </span>
                ) : null}
              </span>
              {entry.published ? (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {editedLabel(entry.published)}
                </span>
              ) : null}
            </WikiEntryLink>
          ))}
        </div>
      ) : empty ? (
        <WikiCollectionIntro kind={collection} tenantId={tenantId} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {t(words.noMatch, { query: query.trim() })}
        </p>
      )}
    </div>
  );
}
