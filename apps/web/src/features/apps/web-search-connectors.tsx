import { ArrowRight01Icon, Globe02Icon } from "@hugeicons/core-free-icons";
import {
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubUpdateWebLocalSearchConfigRequest,
  TeamHubWebFreeSearchSource,
  TeamHubWebLocalSearchConfig,
  TeamHubWebLocalSearchEngine,
  TeamHubWebSearchBackend,
  TeamHubWebSearchBackendList,
  TeamHubWebSearchKeyBackend,
  TeamHubWebSiteAuthorization,
} from "@/features/teamhub/teamhub-types";
import {
  isWebSearchKeyBackend,
  type ShownWebSearchBackend,
  webSearchBackendsQueryOptions,
  webSearchQueryKey,
} from "@/features/web-search/web-search-backends";
import { WebSearchKeyForm } from "@/features/web-search/web-search-key-form";
import { WebSearchKeysUnavailable } from "@/features/web-search/web-search-keys-unavailable";
import { webSearchBackendLogo } from "@/features/web-search/web-search-logos";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translation } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatUpdatedAt } from "@/lib/date-format";
import { cn } from "@/lib/cn";
import { webSearchBackendFreeTier } from "@/features/web-search/web-search-backend-text";

import { WEB_SEARCH_FILTER } from "./app-groups";
import { AppLogo } from "./app-logo";
import { connectorMessages as m } from "./connectors.messages";

/**
 * The web search backends as Connectors cards. They need no Composio key:
 * each provider's own key is saved in TeamHub, and the list loads and fails
 * on its own.
 */
export function WebSearchSection({
  backends,
  className,
  heading,
  list,
  tenantId,
}: {
  /** The backends to show, narrowed by Connected only. */
  backends: readonly ShownWebSearchBackend[];
  className?: string;
  heading: boolean;
  list: UseQueryResult<TeamHubWebSearchBackendList>;
  tenantId?: string;
}) {
  const t = useT();
  const [openID, setOpenID] = useState<string | null>(null);
  const opened = backends.find((backend) => backend.id === openID);
  const headingId = "connector-group-web-search";
  return (
    <section
      aria-label={heading ? undefined : t(WEB_SEARCH_FILTER.label)}
      aria-labelledby={heading ? headingId : undefined}
      className={className}
    >
      {heading ? (
        <h2
          className="mb-2.5 text-[14px] font-medium text-muted-foreground"
          id={headingId}
        >
          {t(WEB_SEARCH_FILTER.label)}
        </h2>
      ) : null}
      {list.isPending ? (
        <p className="py-3 text-sm text-muted-foreground" role="status">
          {t(m.loadingWebSearch)}
        </p>
      ) : list.error ? (
        <div className="flex items-center gap-3 py-3" role="alert">
          <p className="text-sm text-app-danger">{list.error.message}</p>
          <Button onClick={() => void list.refetch()} size="compact">
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          {backends.length > 0 ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {backends.map((backend) => (
                <WebSearchBackendCard
                  backend={backend}
                  isDefault={list.data.default_search === backend.id}
                  key={backend.id}
                  onOpen={() => setOpenID(backend.id)}
                />
              ))}
            </div>
          ) : (
            <p
              className="py-8 text-center text-sm text-muted-foreground"
              role="status"
            >
              {t(m.noConnectedApps)}
            </p>
          )}
          <LocalSearchSettingsSection
            config={list.data.local_search}
            tenantId={tenantId}
          />
          <AuthorizedSitesSection />
        </>
      )}
      {opened && list.data ? (
        <WebSearchBackendDialog
          backend={opened}
          list={list.data}
          onClose={() => setOpenID(null)}
        />
      ) : null}
    </section>
  );
}

/**
 * A backend card in the app cards' shape: the provider's own description
 * until it is usable, then a status dot and line, and Connect while a key
 * can still be added.
 */
function WebSearchBackendCard({
  backend,
  isDefault,
  onOpen,
}: {
  backend: ShownWebSearchBackend;
  isDefault: boolean;
  onOpen: () => void;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const state = connectionState(backend, translation);
  const canConnect =
    isWebSearchKeyBackend(backend) &&
    (backend.key_state === "none" || state?.tone === "danger");
  return (
    <article className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 transition-colors duration-150 hover:bg-accent motion-reduce:transition-none">
      <button
        aria-label={backend.name}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpen}
        type="button"
      >
        <BackendLogoTile backend={backend} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">
              {backend.name}
            </span>
            {isDefault ? (
              <span className="shrink-0 text-xs text-muted-foreground">
                {t(m.defaultBackend)}
              </span>
            ) : null}
          </span>
          {state ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  state.tone === "danger"
                    ? "bg-[var(--app-status-danger-text)]"
                    : "bg-[var(--app-status-success-text)]",
                )}
              />
              <span className="truncate" title={state.label}>
                {state.label}
              </span>
            </span>
          ) : null}
        </span>
      </button>
      {canConnect ? (
        <Button
          aria-label={t(m.connectApp, { app: backend.name })}
          className="px-2.5"
          onClick={onOpen}
          size="compact"
          tone="secondary"
        >
          {t(m.connect)}
        </Button>
      ) : null}
    </article>
  );
}

function WebSearchBackendDialog({
  backend,
  list,
  onClose,
}: {
  backend: ShownWebSearchBackend;
  list: TeamHubWebSearchBackendList;
  onClose: () => void;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const usage = usageLine(backend, translation);
  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="md"
      title={backend.name}
    >
      <div className="space-y-5 px-5 py-5 text-sm text-app-body">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          <Fact label={t(m.factDoes)}>
            {backend.commands.includes("open")
              ? t(m.searchesAndReads)
              : t(m.searches)}
          </Fact>
          {backend.free_tier ? (
            <Fact label={t(m.factFreeTier)}>
              {webSearchBackendFreeTier(backend, t) ?? ""}
            </Fact>
          ) : null}
          {usage ? <Fact label={t(m.factUsage)}>{usage}</Fact> : null}
        </dl>
        {isWebSearchKeyBackend(backend) ? (
          <KeySection backend={backend} canSave={list.can_save_keys} />
        ) : null}
        <DefaultSection backend={backend} list={list} />
      </div>
    </ModalDialog>
  );
}

function KeySection({
  backend,
  canSave,
}: {
  backend: TeamHubWebSearchBackend & { id: TeamHubWebSearchKeyBackend };
  canSave: boolean;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const saved = backend.key_state !== "none";
  const remove = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/web-search/backends/{backend}/key", {
          params: { path: { backend: backend.id } },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: webSearchQueryKey }),
  });
  return (
    <section aria-label={t(m.apiKey)} className="space-y-3">
      {saved ? <p>{savedKeyText(backend, t)}</p> : null}
      {canSave ? (
        <WebSearchKeyForm
          backend={backend}
          submitLabel={saved ? t(m.replaceKey) : t(m.saveKey)}
        />
      ) : (
        <WebSearchKeysUnavailable />
      )}
      {saved ? (
        <div className="space-y-1.5">
          <Button
            data-voice-risk="never"
            loading={remove.isPending}
            onClick={() => remove.mutate()}
            tone="danger"
          >
            {t(m.removeKey)}
          </Button>
          {remove.error ? (
            <p className="text-xs text-app-danger" role="alert">
              {remove.error.message}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function DefaultSection({
  backend,
  list,
}: {
  backend: ShownWebSearchBackend;
  list: TeamHubWebSearchBackendList;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const chosen = list.chosen_default_search === backend.id;
  const change = useMutation({
    mutationFn: (makeDefault: boolean) =>
      teamHubData(
        makeDefault
          ? client.api.PUT("/v0/web-search/default", {
              body: { backend: backend.id },
            })
          : client.api.DELETE("/v0/web-search/default"),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: webSearchQueryKey }),
  });
  const text = t(
    chosen
      ? m.defaultChosen
      : list.default_search === backend.id
        ? m.defaultFirstReady
        : backend.status === "ready"
          ? m.defaultOffer
          : m.defaultNeedsKey,
    { backend: backend.name },
  );
  return (
    <section aria-label={t(m.defaultSearchBackend)} className="space-y-2">
      <p className="text-muted-foreground">{text}</p>
      {chosen ? (
        <Button
          loading={change.isPending}
          onClick={() => change.mutate(false)}
          tone="secondary"
        >
          {t(m.clearDefault)}
        </Button>
      ) : backend.status === "ready" ? (
        <Button
          loading={change.isPending}
          onClick={() => change.mutate(true)}
          tone="secondary"
        >
          {t(m.makeDefault)}
        </Button>
      ) : null}
      {change.error ? (
        <p className="text-xs text-app-danger" role="alert">
          {change.error.message}
        </p>
      ) : null}
    </section>
  );
}

const webSiteAuthorizationsQueryKey = [
  "teamhub",
  "web-site-authorizations",
] as const;

function AuthorizedSitesSection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryFn: () =>
      teamHubData(client.api.GET("/v0/web-search/site-authorizations")),
    queryKey: webSiteAuthorizationsQueryKey,
  });
  const revoke = useMutation({
    mutationFn: (grantId: string) =>
      teamHubDone(
        client.api.DELETE("/v0/web-search/site-authorizations/{grantId}", {
          params: { path: { grantId } },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: webSiteAuthorizationsQueryKey,
      }),
  });
  const items: readonly TeamHubWebSiteAuthorization[] = query.data?.items ?? [];

  return (
    <div className="mt-3 flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/20 px-4 py-3">
      <div>
        <p className="text-sm font-medium text-foreground">
          {t(m.authorizedSitesHeading)}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(m.authorizedSitesDescription)}
        </p>
      </div>
      {query.isPending ? null : query.error ? (
        <p className="text-xs text-app-danger" role="alert">
          {query.error.message}
        </p>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t(m.authorizedSitesEmpty)}
        </p>
      ) : (
        <ul className="divide-y divide-border/50">
          {items.map((grant) => {
            const agentLabel = grant.agent_display_name || grant.agent_actor_id;
            return (
              <li
                className="flex items-center justify-between gap-3 py-2 first:pt-1 last:pb-0"
                key={grant.id}
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {grant.site_domain}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {agentLabel} ·{" "}
                    {t(
                      grant.scope === "always"
                        ? m.authorizedSiteScopeAlways
                        : m.authorizedSiteScopeOnce,
                    )}
                  </p>
                </div>
                <Button
                  aria-label={t(m.revokeSiteAuthorizationFor, {
                    agent: agentLabel,
                    site: grant.site_domain,
                  })}
                  data-voice-risk="confirm"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(grant.id)}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.revokeSiteAuthorization)}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {revoke.error ? (
        <p className="text-xs text-app-danger" role="alert">
          {revoke.error.message}
        </p>
      ) : null}
    </div>
  );
}

const LOCAL_ENGINE_LABELS: Record<TeamHubWebLocalSearchEngine, Message> = {
  google: m.localSearchEngineGoogle,
  bing: m.localSearchEngineBing,
  baidu: m.localSearchEngineBaidu,
  brave_web: m.localSearchEngineBraveWeb,
  sogou: m.localSearchEngineSogou,
  yahoo: m.localSearchEngineYahoo,
  yandex: m.localSearchEngineYandex,
};

const FREE_SOURCE_LABELS: Record<TeamHubWebFreeSearchSource, Message> = {
  duckduckgo: m.localSearchFreeDuckDuckGo,
  you: m.localSearchFreeYou,
};

const DEFAULT_LOCAL_SEARCH_CONFIG: TeamHubWebLocalSearchConfig = {
  enabled: true,
  sources: ["google", "bing", "baidu"],
  free_sources: ["duckduckgo", "you"],
  limit: 10,
  available_engines: [
    "google",
    "bing",
    "baidu",
    "brave_web",
    "sogou",
    "yahoo",
    "yandex",
  ],
  available_free_sources: ["duckduckgo", "you"],
  max_engines: 7,
};

function LocalSearchSettingsSection({
  config,
  tenantId,
}: {
  config?: TeamHubWebLocalSearchConfig;
  tenantId?: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const inFlightCountRef = useRef(0);
  const baselineRef = useRef<TeamHubWebSearchBackendList | undefined>(
    undefined,
  );
  const queryKey = webSearchBackendsQueryOptions(client, tenantId).queryKey;
  const current = config ?? DEFAULT_LOCAL_SEARCH_CONFIG;

  const update = useMutation({
    scope: { id: `web-local-search:${tenantId ?? ""}` },
    mutationFn: (body: TeamHubUpdateWebLocalSearchConfigRequest) =>
      teamHubData(
        client.api.PUT("/v0/web-search/local-search", {
          body,
          ...(tenantId ? { params: { query: { tenant_id: tenantId } } } : {}),
        }),
      ),
    onMutate: (body) => {
      void queryClient.cancelQueries({ queryKey });
      if (inFlightCountRef.current === 0) {
        baselineRef.current =
          queryClient.getQueryData<TeamHubWebSearchBackendList>(queryKey);
      }
      inFlightCountRef.current += 1;
      queryClient.setQueryData<TeamHubWebSearchBackendList>(queryKey, (old) => {
        if (!old) return old;
        const base = old.local_search ?? DEFAULT_LOCAL_SEARCH_CONFIG;
        return {
          ...old,
          local_search: {
            ...base,
            ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
            ...(body.sources !== undefined ? { sources: body.sources } : {}),
            ...(body.free_sources !== undefined
              ? { free_sources: body.free_sources }
              : {}),
            ...(body.limit !== undefined ? { limit: body.limit } : {}),
          },
        };
      });
    },
    onError: () => {
      if (baselineRef.current !== undefined) {
        queryClient.setQueryData(queryKey, baselineRef.current);
      }
      void queryClient.invalidateQueries({ queryKey });
    },
    onSuccess: (updated) => {
      if (inFlightCountRef.current <= 1) {
        queryClient.setQueryData<TeamHubWebSearchBackendList>(
          queryKey,
          (old) => (old ? { ...old, local_search: updated } : old),
        );
      }
    },
    onSettled: () => {
      inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
      if (inFlightCountRef.current === 0) {
        baselineRef.current = undefined;
      }
    },
  });

  function latestLocalSearch(): TeamHubWebLocalSearchConfig {
    return (
      queryClient.getQueryData<TeamHubWebSearchBackendList>(queryKey)
        ?.local_search ?? current
    );
  }

  function toggleEngine(engine: TeamHubWebLocalSearchEngine) {
    const latest = latestLocalSearch();
    const selected = latest.sources.includes(engine);
    if (selected) {
      if (latest.sources.length <= 1) return;
      update.mutate({
        enabled: true,
        sources: latest.sources.filter((item) => item !== engine),
      });
      return;
    }
    update.mutate({ enabled: true, sources: [...latest.sources, engine] });
  }

  function toggleFreeSource(source: TeamHubWebFreeSearchSource) {
    const latest = latestLocalSearch();
    const selected = latest.free_sources.includes(source);
    const next = selected
      ? latest.free_sources.filter((item) => item !== source)
      : [...latest.free_sources, source];
    update.mutate({ enabled: true, free_sources: next });
  }

  const isDisabled = !current.enabled;

  return (
    <div className="mt-4 flex flex-col rounded-xl border border-border/70 bg-muted/20">
      <button
        aria-expanded={expanded}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-4 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setExpanded((open) => !open)}
        type="button"
      >
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          {t(m.localSearchHeading)}
          {isDisabled ? (
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {t(m.localSearchOffBadge)}
            </span>
          ) : null}
        </span>
        <Icon
          aria-hidden="true"
          className={cn(
            "shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-90",
          )}
          icon={ArrowRight01Icon}
          size={16}
        />
      </button>

      {isDisabled ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-4 py-2.5">
          <p className="text-xs text-muted-foreground">
            {t(m.localSearchDisabledNotice)}
          </p>
          <Button
            loading={update.isPending}
            onClick={() => update.mutate({ enabled: true })}
            size="compact"
            tone="secondary"
          >
            {t(m.localSearchEnable)}
          </Button>
        </div>
      ) : null}

      {expanded ? (
        <div className="flex flex-col gap-3 border-t border-border/50 px-4 pt-3 pb-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {t(m.localSearchEnginesLabel)}
            </p>
            <div
              aria-label={t(m.localSearchEnginesLabel)}
              className="flex flex-wrap items-center gap-1.5"
              role="group"
            >
              {current.available_engines.map((engine) => {
                const selected = current.sources.includes(engine);
                const atMin = selected && current.sources.length <= 1;
                const label = LOCAL_ENGINE_LABELS[engine];
                return (
                  <button
                    aria-pressed={selected}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45",
                      selected
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                    )}
                    disabled={atMin}
                    key={engine}
                    onClick={() => toggleEngine(engine)}
                    type="button"
                  >
                    {label ? t(label) : engine}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {t(m.localSearchFreeSourcesLabel)}
            </p>
            <div
              aria-label={t(m.localSearchFreeSourcesLabel)}
              className="flex flex-wrap items-center gap-1.5"
              role="group"
            >
              {current.available_free_sources.map((source) => {
                const selected = current.free_sources.includes(source);
                const label = FREE_SOURCE_LABELS[source];
                return (
                  <button
                    aria-pressed={selected}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                    )}
                    key={source}
                    onClick={() => toggleFreeSource(source)}
                    type="button"
                  >
                    {label ? t(label) : source}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {update.error ? (
        <p className="mt-3 text-xs text-app-danger" role="alert">
          {update.error.message}
        </p>
      ) : null}
    </div>
  );
}

function Fact({ children, label }: { children: string; label: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="[overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

function BackendLogoTile({ backend }: { backend: TeamHubWebSearchBackend }) {
  const logo = webSearchBackendLogo(backend.id);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-10 shrink-0 items-center justify-center",
        logo ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {logo ? (
        <AppLogo name={backend.name} url={logo} />
      ) : (
        <Icon icon={Globe02Icon} size={20} />
      )}
    </span>
  );
}

/**
 * The status line of a backend that has a saved key; null for one that still
 * needs a key, whose card shows its description.
 */
function connectionState(
  backend: TeamHubWebSearchBackend,
  translation: Translation,
): { label: string; tone: "danger" | "success" } | null {
  const { t } = translation;
  if (backend.key_state === "rejected" || backend.status === "key_rejected")
    return { label: t(m.searchKeyRejected), tone: "danger" };
  if (backend.key_state !== "none") {
    const usage = usageLine(backend, translation);
    return {
      label: usage ? t(m.connectedWithUsage, { usage }) : t(m.connected),
      tone: "success",
    };
  }
  return null;
}

function savedKeyText(
  backend: TeamHubWebSearchBackend,
  t: Translation["t"],
): string {
  if (backend.key_state === "rejected")
    return t(m.savedKeyRefused, { backend: backend.name });
  if (backend.key_state === "unverified")
    return t(m.savedKeyUnverified, { backend: backend.name });
  return t(m.keySaved);
}

/**
 * What is left on the account, from the live quota; null when the provider
 * reported no numbers worth a line. Amounts are in USD whatever the language.
 */
function usageLine(
  backend: TeamHubWebSearchBackend,
  translation: Translation,
): string | null {
  const { t } = translation;
  const quota = backend.quota;
  if (!quota) return null;
  if (quota.from === "unavailable") {
    switch (quota.reason) {
      case "not_observed":
        return t(m.usageAfterFirstSearch);
      case "provider_unavailable":
        return t(m.usageUnavailable);
      default:
        return null;
    }
  }
  if (quota.remaining === undefined) return null;
  const format = new Intl.NumberFormat(
    formatLocale(translation.language),
    quota.unit === "usd" ? { currency: "USD", style: "currency" } : {},
  );
  const amount = `${format.format(quota.remaining)}${
    quota.limit === undefined ? "" : ` / ${format.format(quota.limit)}`
  }`;
  const left = t(
    quota.unit === "credits"
      ? m.usageCreditsLeft
      : quota.unit === "requests"
        ? m.usageRequestsLeft
        : m.usageLeft,
    { amount },
  );
  return quota.from === "last_response" && quota.observed_at
    ? t(m.usageAsOf, {
        left,
        when: formatUpdatedAt(quota.observed_at, undefined, translation),
      })
    : left;
}
