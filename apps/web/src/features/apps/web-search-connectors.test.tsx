import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWebSearchBackend } from "@/features/teamhub/teamhub-types";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { ConnectedAppsPage } from "./connected-apps-page";

describe("Web search connectors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists every backend after the app groups and filters to them", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    // Only API-key search providers appear; keyless scrapers are removed.
    expect(cardNames(section)).toEqual([
      "Tavily",
      "Brave Search",
      "Firecrawl",
      "Exa",
    ]);
    expect(card(section, "Tavily")).not.toHaveTextContent(
      "The real-time search engine for AI agents.",
    );
    expect(
      within(card(section, "Tavily")).getByRole("button", {
        name: "Connect Tavily",
      }),
    ).toBeVisible();

    fireEvent.click(
      within(
        screen.getByRole("group", { name: "Connector categories" }),
      ).getByRole("button", { name: "Web search" }),
    );
    expect(
      screen.queryByRole("region", { name: "Application connections" }),
    ).toBeNull();
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    const searchOnly = screen.getByRole("region", { name: "Web search" });
    expect(cardNames(searchOnly)).toHaveLength(4);
    fireEvent.click(
      within(card(searchOnly, "Exa")).getByRole("button", {
        name: "Connect Exa",
      }),
    );
    expect(await screen.findByRole("dialog", { name: "Exa" })).toBeVisible();
  });

  it("shows each provider's live quota on its card", async () => {
    const runtime = createTestTeamHubRuntime();
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    setBackends(runtime, {
      brave: saved({
        quota: {
          from: "last_response",
          limit: 1000,
          observed_at: twoHoursAgo,
          remaining: 986,
          unit: "requests",
        },
      }),
      firecrawl: saved({
        quota: { from: "unavailable", reason: "provider_unavailable" },
      }),
      tavily: saved({
        quota: {
          from: "provider",
          limit: 1000,
          remaining: 812,
          unit: "credits",
        },
      }),
      exa: saved({
        key_state: "rejected",
        quota: { from: "unavailable", reason: "key_rejected" },
        status: "key_rejected",
      }),
    });
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    expect(card(section, "Tavily")).toHaveTextContent(
      "Connected · 812 / 1,000 credits left",
    );
    expect(card(section, "Brave Search")).toHaveTextContent(
      "986 / 1,000 requests left, as of the last search 2 hours ago",
    );
    expect(card(section, "Firecrawl")).toHaveTextContent(
      "Usage unavailable right now",
    );
    expect(card(section, "Exa")).toHaveTextContent("Key rejected");
  });

  it("saves a key from the dialog without the Composio key flow", async () => {
    const runtime = createTestTeamHubRuntime();
    vi.spyOn(runtime.client, "listExternalApps").mockResolvedValue({
      ...(await runtime.client.listExternalApps()),
      provider_configured: false,
      provider_key: { can_save: true, source: "none" },
    });
    const composioKey = vi.spyOn(runtime.client, "saveExternalProviderKey");
    const bodies: unknown[] = [];
    runtime.server.on(
      "PUT",
      "/v0/web-search/backends/{backend}/key",
      ({ body }) => {
        bodies.push(body);
        setBackends(runtime, {
          tavily: saved({
            quota: {
              from: "provider",
              limit: 1000,
              remaining: 1000,
              unit: "credits",
            },
          }),
        });
        return backend(runtime, "tavily");
      },
    );
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(within(section).getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });
    expect(dialog).toHaveTextContent("DoesSearches the web and reads pages");
    expect(
      within(dialog).getByRole("link", { name: /app\.tavily\.com\/home/ }),
    ).toHaveAttribute("href", "https://app.tavily.com/home");
    expect(
      within(dialog).queryByRole("button", { name: "Make default" }),
    ).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Tavily API key"), {
      target: { value: " tvly-new " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    expect(
      await within(dialog).findByRole("button", { name: "Replace key" }),
    ).toBeVisible();
    expect(bodies).toEqual([{ api_key: "tvly-new" }]);
    expect(
      within(dialog).getByRole("button", { name: "Remove key" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Make default" }),
    ).toBeVisible();
    expect(card(section, "Tavily")).toHaveTextContent(
      "Connected · 1,000 / 1,000 credits left",
    );
    expect(composioKey).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: /Connect/ }),
    ).not.toBeInTheDocument();
  });

  it("makes a backend the default, clears it, and removes its key", async () => {
    const runtime = createTestTeamHubRuntime();
    setBackends(runtime, { tavily: saved() });
    const requests: string[] = [];
    runtime.server
      .on("PUT", "/v0/web-search/default", ({ body }) => {
        requests.push(`default ${JSON.stringify(body)}`);
        runtime.seed.webSearch = {
          ...runtime.seed.webSearch,
          chosen_default_search: "tavily",
          default_search: "tavily",
        };
        return { chosen_default_search: "tavily", default_search: "tavily" };
      })
      .on("DELETE", "/v0/web-search/default", () => {
        requests.push("clear default");
        const { chosen_default_search: _chosen, ...rest } =
          runtime.seed.webSearch;
        runtime.seed.webSearch = { ...rest, default_search: "tavily" };
        return { default_search: "tavily" };
      })
      .on("DELETE", "/v0/web-search/backends/{backend}/key", ({ params }) => {
        requests.push(`remove ${params.backend}`);
        setBackends(runtime, {
          tavily: {
            key_state: "none",
            quota: { from: "unavailable", reason: "no_key" },
            status: "key_required",
          },
        });
        return undefined;
      });
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(within(section).getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make default" }),
    );
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Clear default" }),
    );
    expect(
      await within(dialog).findByRole("button", { name: "Make default" }),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove key" }));
    expect(
      await within(dialog).findByRole("button", { name: "Save key" }),
    ).toBeVisible();
    expect(requests).toEqual([
      'default {"backend":"tavily"}',
      "clear default",
      "remove tavily",
    ]);
    expect(
      within(card(section, "Tavily")).getByRole("button", {
        name: "Connect Tavily",
      }),
    ).toBeVisible();
  });

  it("keeps only backends with a saved key under Connected only", async () => {
    const runtime = createTestTeamHubRuntime();
    setBackends(runtime, {
      firecrawl: saved({ key_state: "rejected", status: "key_rejected" }),
      tavily: saved(),
    });
    renderPage(runtime);

    await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(
      cardNames(
        screen.getByRole("region", { name: "Application connections" }),
      ),
    ).toEqual(["Gmail"]);
    expect(
      cardNames(screen.getByRole("region", { name: "Web search" })),
    ).toEqual(["Tavily", "Firecrawl"]);
  });

  it("hides Web search under Connected only when no search key is saved and shows empty state under Web search tab", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPage(runtime);

    await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(screen.queryByRole("region", { name: "Web search" })).toBeNull();

    fireEvent.click(
      within(
        screen.getByRole("group", { name: "Connector categories" }),
      ).getByRole("button", { name: "Web search" }),
    );
    const section = screen.getByRole("region", { name: "Web search" });
    expect(within(section).getByText("No connected apps yet.")).toBeVisible();
    const localSearchToggle = within(section).getByRole("button", {
      name: "Local search",
    });
    expect(localSearchToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      within(section).queryByRole("group", { name: "Local browser engines" }),
    ).toBeNull();
    fireEvent.click(localSearchToggle);
    expect(localSearchToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      within(section).getByRole("group", { name: "Local browser engines" }),
    ).toBeVisible();
    expect(
      within(section).getByRole("group", {
        name: "Parallel built-in free sources",
      }),
    ).toBeVisible();
    expect(within(section).queryByRole("switch")).toBeNull();
    expect(
      within(section).getByText("Authorized signed-in sites"),
    ).toBeVisible();
  });

  it("lists and revokes authorized signed-in websites", async () => {
    const runtime = createTestTeamHubRuntime();
    let grants = [
      {
        agent_actor_id: "agent_1",
        agent_display_name: "Researcher",
        created_at: "2026-12-07T00:00:00Z",
        id: "web_site_auth_1",
        scope: "always" as const,
        site_domain: "github.com",
      },
    ];
    const revoked: string[] = [];
    runtime.server
      .on("GET", "/v0/web-search/site-authorizations", () => ({
        items: grants,
      }))
      .on(
        "DELETE",
        "/v0/web-search/site-authorizations/{grantId}",
        ({ params }) => {
          revoked.push(params.grantId!);
          grants = grants.filter((item) => item.id !== params.grantId);
          return { status: 204 };
        },
      );
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    await within(section).findByText("github.com");
    expect(within(section).getByText("Researcher · Always")).toBeVisible();

    fireEvent.click(
      within(section).getByRole("button", {
        name: "Revoke github.com for Researcher",
      }),
    );
    await within(section).findByText("No signed-in sites authorized yet.");
    expect(revoked).toEqual(["web_site_auth_1"]);
  });

  it("explains a server that cannot store keys instead of showing a field", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.webSearch = {
      ...runtime.seed.webSearch,
      can_save_keys: false,
    };
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(within(section).getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });
    expect(dialog).toHaveTextContent("TEAMHUB_SECRET_ENCRYPTION_KEY");
    expect(within(dialog).queryByLabelText("Tavily API key")).toBeNull();
  });

  it("activates Web search from ?category=web-search and configures Local search", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPage(runtime, "/apps?category=web-search");

    const section = await screen.findByRole("region", { name: "Web search" });
    expect(screen.getByRole("button", { name: "Web search" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Local search starts collapsed; expand to reveal engine and free-source groups.
    const localSearchHeader = within(section).getByRole("button", {
      name: "Local search",
    });
    expect(localSearchHeader).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(localSearchHeader);

    // Default 3 local engines (Google, Bing, Baidu) and 2 parallel free sources are active.
    const enginesGroup = within(section).getByRole("group", {
      name: "Local browser engines",
    });
    expect(
      within(enginesGroup).getByRole("button", { name: "Google" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(enginesGroup).getByRole("button", { name: "Bing" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(enginesGroup).getByRole("button", { name: "Baidu" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(enginesGroup).getByRole("button", { name: "Yahoo" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      within(enginesGroup).queryByRole("button", { name: "360" }),
    ).toBeNull();

    // Selecting more than 4 engines is allowed without locking unselected chips.
    fireEvent.click(
      within(enginesGroup).getByRole("button", { name: "Brave (Web)" }),
    );
    await waitFor(() =>
      expect(
        within(enginesGroup).getByRole("button", { name: "Brave (Web)" }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
    const yahooButton = within(enginesGroup).getByRole("button", {
      name: "Yahoo",
    });
    expect(yahooButton).not.toBeDisabled();
    fireEvent.click(yahooButton);
    await waitFor(() =>
      expect(yahooButton).toHaveAttribute("aria-pressed", "true"),
    );

    // Only the two local search control groups are rendered (no results-per-search
    // selector, no provider-open card); Authorized signed-in sites stays accessible.
    expect(
      within(section).queryByRole("group", { name: "Results per search" }),
    ).toBeNull();
    expect(
      within(section).getByText("Authorized signed-in sites"),
    ).toBeVisible();

    // Toggle You.com free source off.
    const freeGroup = within(section).getByRole("group", {
      name: "Parallel built-in free sources",
    });
    fireEvent.click(within(freeGroup).getByRole("button", { name: "You.com" }));
    await waitFor(() =>
      expect(
        within(freeGroup).getByRole("button", { name: "You.com" }),
      ).toHaveAttribute("aria-pressed", "false"),
    );
    expect(runtime.seed.webSearch.local_search).toMatchObject({
      enabled: true,
      free_sources: ["duckduckgo"],
      limit: 10,
      sources: ["google", "bing", "baidu", "brave_web", "yahoo"],
    });
  });

  it("shows a Turn on recovery button when Local search is disabled via API", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.webSearch = {
      ...runtime.seed.webSearch,
      local_search: {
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
        enabled: false,
        free_sources: ["duckduckgo", "you"],
        limit: 10,
        max_engines: 7,
        sources: ["google", "bing", "baidu"],
      },
    };
    renderPage(runtime, "/apps?category=web-search");

    const section = await screen.findByRole("region", { name: "Web search" });
    expect(
      within(section).getByText(
        "Local search fallback is currently turned off for your account.",
      ),
    ).toBeVisible();
    fireEvent.click(within(section).getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(runtime.seed.webSearch.local_search?.enabled).toBe(true),
    );
    expect(
      within(section).queryByText(
        "Local search fallback is currently turned off for your account.",
      ),
    ).toBeNull();
  });

  it("serializes rapid Local search chip clicks and falls back cleanly on unknown engine IDs", async () => {
    const runtime = createTestTeamHubRuntime();
    const baseLocalSearch = {
      available_engines: [
        "google",
        "bing",
        "baidu",
        "brave_web",
        "sogou",
        "yahoo",
        "yandex",
        "future_engine",
      ] as NonNullable<
        typeof runtime.seed.webSearch.local_search
      >["available_engines"],
      available_free_sources: ["duckduckgo", "you"] as ("duckduckgo" | "you")[],
      enabled: true,
      free_sources: ["duckduckgo", "you"] as ("duckduckgo" | "you")[],
      limit: 10,
      max_engines: 7,
      sources: ["google", "bing", "baidu"] as (
        | "google"
        | "bing"
        | "baidu"
        | "brave_web"
        | "sogou"
        | "yahoo"
        | "yandex"
      )[],
    };
    runtime.seed.webSearch = {
      ...runtime.seed.webSearch,
      local_search: baseLocalSearch,
    };
    const seenBodies: unknown[] = [];
    const resolvers: Array<() => void> = [];
    runtime.server.on(
      "PUT",
      "/v0/web-search/local-search",
      async ({ body }) => {
        seenBodies.push(body);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        const patch = body as {
          enabled?: boolean;
          sources?: string[];
          free_sources?: string[];
        };
        runtime.seed.webSearch = {
          ...runtime.seed.webSearch,
          local_search: {
            ...runtime.seed.webSearch.local_search!,
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
            ...(patch.sources !== undefined
              ? { sources: patch.sources as never }
              : {}),
            ...(patch.free_sources !== undefined
              ? { free_sources: patch.free_sources as never }
              : {}),
          },
        };
        return runtime.seed.webSearch.local_search;
      },
    );
    renderPage(runtime, "/apps?category=web-search");

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(
      within(section).getByRole("button", { name: "Local search" }),
    );
    const enginesGroup = within(section).getByRole("group", {
      name: "Local browser engines",
    });
    expect(
      within(enginesGroup).getByRole("button", { name: "future_engine" }),
    ).toBeVisible();

    fireEvent.click(
      within(enginesGroup).getByRole("button", { name: "Brave (Web)" }),
    );
    fireEvent.click(
      within(enginesGroup).getByRole("button", { name: "Yahoo" }),
    );
    // Serialized mutation scope runs PUT #1 before starting PUT #2.
    await waitFor(() => expect(resolvers).toHaveLength(1));
    expect(seenBodies).toEqual([
      {
        enabled: true,
        sources: ["google", "bing", "baidu", "brave_web"],
      },
    ]);
    resolvers[0]!();
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(seenBodies[1]).toEqual({
      enabled: true,
      sources: ["google", "bing", "baidu", "brave_web", "yahoo"],
    });
    resolvers[1]!();
    await waitFor(() =>
      expect(runtime.seed.webSearch.local_search?.sources).toEqual([
        "google",
        "bing",
        "baidu",
        "brave_web",
        "yahoo",
      ]),
    );
  });
});

function saved(
  change: Partial<TeamHubWebSearchBackend> = {},
): Partial<TeamHubWebSearchBackend> {
  return { key_state: "verified", status: "ready", ...change };
}

function setBackends(
  runtime: TestTeamHubRuntime,
  changes: Partial<Record<string, Partial<TeamHubWebSearchBackend>>>,
) {
  runtime.seed.webSearch = {
    ...runtime.seed.webSearch,
    backends: runtime.seed.webSearch.backends.map((entry) => ({
      ...entry,
      ...changes[entry.id],
    })),
  };
}

function backend(runtime: TestTeamHubRuntime, id: string) {
  return runtime.seed.webSearch.backends.find((entry) => entry.id === id);
}

function cardNames(region: HTMLElement) {
  return within(region)
    .getAllByRole("article")
    .map((entry) => within(entry).getAllByRole("button")[0]!.ariaLabel);
}

function card(region: HTMLElement, name: string) {
  return within(region).getByRole("button", { name }).closest("article")!;
}

function renderPage(runtime: TestTeamHubRuntime, initialEntry = "/apps") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <ConnectedAppsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}
