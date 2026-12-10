import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import {
  afterEach,
  beforeEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { LibraryLayout } from "@/features/library/library-layout";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubPersonalWiki,
  TeamHubMemoryEntry,
} from "@/features/teamhub/teamhub-types";

import { serveWikiStatus, wikiStatus } from "@/features/wiki/wiki.test-support";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { WikiGraphPage } from "./wiki-graph-page";

afterEach(() => vi.restoreAllMocks());
// jsdom supplies no scroll geometry; the real-service proof verifies movement.
beforeEach(() => {
  defineGlobalProperty(HTMLElement.prototype, "scrollTo", { value: vi.fn() });
});

describe("WikiGraphPage", () => {
  // These tests assert report interactions; prepare the lazy dialog first.
  beforeAll(async () => {
    await import("./wiki-graph-daily-panel");
  }, 30_000);

  it("renders dated Daily and Weekly streams, opens and navigates reports in the dialog, and toggles contents", async () => {
    const runtime = await loggedInRuntime();
    serveWikiStatus(runtime).mockResolvedValue(wikiStatus());
    vi.spyOn(
      runtime.client,
      "getPersonalKnowledgeGraphVisualization",
    ).mockResolvedValue(
      "const graph=" +
        JSON.stringify({
          types: ["Session"],
          nodes: [
            {
              id: "sessions/2026-09-01/kickoff",
              title: "Kickoff",
              category: "Session",
              body: "Related date: 2026-09-03",
              size: 1,
              links: [],
              backlinks: [],
              tags: [],
              description: "",
            },
          ],
          edges: [],
          timelineEvents: [
            { id: "event-1", day: "2026-09-03", title: "A dated event" },
          ],
        }) +
        ";\n",
    );
    const entry = (
      day: string,
      kind: "daily" | "weekly" = "daily",
    ): TeamHubMemoryEntry => ({
      id: day,
      kind,

      path: `${kind === "daily" ? "timeline/daily" : "timeline/weekly"}/${day}.md`,
      date: day,
      title: `${kind === "daily" ? "Daily" : "Weekly"} ${day}`,
      summary: "",
      updated_at: `${day}T00:00:00Z`,
      content: `---\nformatter: internal-only\ndate: ${day}\n---\n# Daily ${day}\n\n## Work\n\nReport for ${day}.\n\n### Follow-up\n\nPending tasks.\n\n## Pattern\n\nReviewed next steps.\n\n## Sources\n\nPrivate source scaffolding.\n\n### Internal session\n\nHidden session details.`,
    });
    const list = vi.fn<TestRouteHandler>(({ query }) =>
      query.get("kind") === "weekly"
        ? { items: [entry("2026-08-31", "weekly")] }
        : query.get("cursor")
          ? { items: [entry("2026-09-01"), entry("2026-09-02")] }
          : { items: [], next_cursor: "next" },
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", list);
    const get = vi.fn<TestRouteHandler>(({ params: { entryId = "" } }) =>
      entry(entryId, entryId === "2026-08-31" ? "weekly" : "daily"),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory/{entryId}", get);
    const listRequests = () =>
      list.mock.calls.map(([request]) => ({
        params: request.params,
        query: Object.fromEntries(request.query),
      }));
    renderPage(runtime);
    expect(screen.queryByRole("dialog", { name: /^Daily report/ })).toBeNull();
    expect(await screen.findByRole("tab", { name: "Day" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.queryByText("Related date: 2026-09-03"),
    ).not.toBeInTheDocument();
    const stream = await screen.findByRole("region", { name: "Daily reports" });
    expect(
      screen.getByRole("region", { name: "Daily report heatmap" }),
    ).toBeVisible();
    fireEvent.click(
      within(stream).getByRole("button", { name: "Open Daily for 2026-09-01" }),
    );
    const first = await screen.findByRole("article", {
      name: "2026-09-01 Daily content",
    });
    expect(
      await screen.findByRole("heading", { name: "Pattern" }),
    ).toBeVisible();
    expect(first).toHaveTextContent("Report for 2026-09-01.");
    expect(first).toHaveAttribute("data-editable", "false");
    expect(first).not.toHaveTextContent("internal-only");
    expect(first).not.toHaveTextContent("Private source scaffolding");
    expect(first).not.toHaveTextContent("Hidden session details");
    const panel = screen.getByRole("dialog", { name: /^Daily report/ });
    // Contents opens on demand.
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle Daily contents" }),
    );
    const toc = await screen.findByRole("navigation", {
      name: "Daily contents",
    });
    const work = within(toc).getByRole("button", { name: "Work" });
    const child = within(toc).getByRole("button", {
      name: "Follow-up",
    });
    expect(Number.parseInt(child.style.paddingLeft)).toBeGreaterThan(
      Number.parseInt(work.style.paddingLeft),
    );
    expect(toc).not.toHaveTextContent("Source Sessions");
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    fireEvent.click(child);
    expect(child).toHaveAttribute("aria-current", "location");
    expect(scroll).toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle Daily contents" }),
    );
    expect(
      screen.queryByRole("navigation", { name: "Daily contents" }),
    ).toBeNull();
    expect(listRequests()).toContainEqual({
      params: { tenantId: "tenant-northstar" },
      query: { kind: "daily", limit: "100", cursor: "next" },
    });

    // Step to the newer report inside the dialog header.
    fireEvent.click(
      within(panel).getByRole("button", { name: "Newer report" }),
    );
    expect(
      await screen.findByRole("article", { name: "2026-09-02 Daily content" }),
    ).toHaveTextContent("Report for 2026-09-02.");
    expect(
      screen.queryByRole("article", { name: "2026-09-01 Daily content" }),
    ).toBeNull();
    expect(
      screen.getAllByRole("dialog", { name: /^Daily report/ }),
    ).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: /^Daily report/ })).toBe(panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: /^Daily report/ })).toBeNull();

    // Reopen the same report from the stream and close via backdrop click.
    fireEvent.click(
      within(stream).getByRole("button", { name: "Open Daily for 2026-09-02" }),
    );
    expect(
      await screen.findByRole("article", { name: "2026-09-02 Daily content" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("dialog", { name: /^Daily report/ }));
    expect(screen.queryByRole("dialog", { name: /^Daily report/ })).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);

    // Switch to Week reports.
    fireEvent.click(screen.getByRole("tab", { name: "Week" }));
    const weeklyStream = await screen.findByRole("region", {
      name: "Weekly reports",
    });
    expect(
      screen.getByRole("region", { name: "Weekly report heatmap" }),
    ).toBeVisible();
    fireEvent.click(
      within(weeklyStream).getByRole("button", {
        name: "Open Weekly for 2026-08-31",
      }),
    );
    const weekly = await screen.findByRole("article", {
      name: "2026-08-31 Weekly content",
    });
    expect(weekly).toHaveTextContent("Report for 2026-08-31.");
    expect(weekly).not.toHaveTextContent("Hidden session details");
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle Weekly contents" }),
    );
    expect(
      await screen.findByRole("navigation", { name: "Weekly contents" }),
    ).toBeVisible();
    expect(listRequests()).toContainEqual({
      params: { tenantId: "tenant-northstar" },
      query: { kind: "weekly", limit: "100" },
    });
    fireEvent.click(screen.getByRole("tab", { name: "Day" }));
    expect(screen.queryByRole("dialog", { name: /^Weekly report/ })).toBeNull();
  });
  it("steps through Daily reports when one opens from a link", async () => {
    const runtime = await loggedInRuntime();
    serveWikiStatus(runtime).mockResolvedValue(wikiStatus());
    vi.spyOn(
      runtime.client,
      "getPersonalKnowledgeGraphVisualization",
    ).mockResolvedValue(
      `const graph=${JSON.stringify({ types: [], nodes: [], edges: [] })};\n`,
    );
    const report = (day: string): TeamHubMemoryEntry => ({
      id: day,
      kind: "daily",
      path: `timeline/daily/${day}.md`,
      date: day,
      title: `Daily ${day}`,
      summary: `Summary ${day}`,
      updated_at: `${day}T00:00:00Z`,
      content: "",
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: ["2026-09-01", "2026-09-02", "2026-09-03"].map(report),
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/memory/{entryId}",
      ({ params: { entryId = "" } }) => ({
        ...report(entryId),
        content: `# Daily ${entryId}\n\nReport for ${entryId}.`,
      }),
    );
    renderPage(
      runtime,
      "/t/tenant-northstar/library/wiki/graph?day=2026-09-02",
    );

    const panel = await screen.findByRole("dialog", { name: /^Daily report/ });
    expect(
      await screen.findByRole("article", { name: "2026-09-02 Daily content" }),
    ).toBeVisible();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Older report" }),
    );
    expect(
      await screen.findByRole("article", { name: "2026-09-01 Daily content" }),
    ).toBeVisible();
    expect(
      within(panel).getByRole("button", { name: "Older report" }),
    ).toBeDisabled();
    expect(
      within(panel).getByRole("button", { name: "Newer report" }),
    ).toBeEnabled();
  });

  it("keeps the existing graph while an update fails", async () => {
    const runtime = await loggedInRuntime();
    const html = "<!doctype html><title>Existing graph</title>";
    let wiki: TeamHubPersonalWiki = wikiStatus({
      published_generation: 1,
      state: "refreshing",
    });
    serveWikiStatus(runtime).mockImplementation(async () => ({ ...wiki }));
    vi.spyOn(
      runtime.client,
      "getPersonalKnowledgeGraphVisualization",
    ).mockResolvedValue(html);
    const { queryClient } = renderPage(runtime);
    const frame = await screen.findByTitle("Personal knowledge graph");
    wiki = wikiStatus({
      failure_reason: "runtime_auth_required",
      published_generation: 1,
      state: "failed",
      updated_at: "2026-09-18T12:00:00Z",
    });
    await queryClient.refetchQueries({
      queryKey: ["teamhub", "tenant-northstar", "personal-wiki", "status"],
    });
    const trigger = await screen.findByRole("button", {
      name: "Wiki update paused — sign in to your local Runtime to resume.",
    });
    expect(trigger).toBeVisible();
    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki update paused — sign in to your local Runtime to resume.",
    );
    expect(screen.getByTitle("Personal knowledge graph")).toBe(frame);
    expect(frame).toHaveAttribute("srcdoc", html);
  });
  it("renders the tenant-scoped graph in a script-only sandbox", async () => {
    const runtime = await loggedInRuntime();
    const html = "<!doctype html><title>Knowledge Graph</title>";
    const getGraph = vi
      .spyOn(runtime.client, "getPersonalKnowledgeGraphVisualization")
      .mockResolvedValue(html);
    renderPage(runtime);

    const frame = await screen.findByTitle("Personal knowledge graph");
    expect(getGraph).toHaveBeenCalledWith("tenant-northstar");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame).toHaveAttribute("srcdoc", html);
    expect(
      screen.queryByRole("navigation", { name: "Wiki directory" }),
    ).toBeNull();
    expect(screen.queryByLabelText("Upload Wiki source")).toBeNull();
  });

  it("shows a retryable error without rendering stale HTML", async () => {
    const runtime = await loggedInRuntime();
    const getGraph = vi
      .spyOn(runtime.client, "getPersonalKnowledgeGraphVisualization")
      .mockRejectedValueOnce(new Error("Graph has not been generated yet."))
      .mockResolvedValueOnce("<!doctype html><title>Recovered</title>");
    renderPage(runtime);

    expect(
      await screen.findByRole("alert", {
        name: "Graph has not been generated yet.",
      }),
    ).toBeVisible();
    expect(screen.queryByTitle("Personal knowledge graph")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry graph" }));
    await waitFor(() => expect(getGraph).toHaveBeenCalledTimes(2));
    expect(await screen.findByTitle("Personal knowledge graph")).toBeVisible();
  });

  it("words the graph-unavailable state itself and keeps other errors as sent", async () => {
    const runtime = await loggedInRuntime();
    vi.spyOn(
      runtime.client,
      "getPersonalKnowledgeGraphVisualization",
    ).mockRejectedValue(
      new TeamHubError({
        code: "GRAPH_UNAVAILABLE",
        message: "words from the server",
        status: 503,
      }),
    );
    renderPage(runtime);

    expect(
      await screen.findByRole("alert", {
        name: "Personal Knowledge Graph is unavailable",
      }),
    ).toBeVisible();
    expect(screen.queryByText("words from the server")).toBeNull();
  });

  it("shows generation progress instead of a graph failure before the first revision", async () => {
    const runtime = await loggedInRuntime();
    serveWikiStatus(runtime).mockResolvedValue(
      wikiStatus({
        published_generation: 0,
        state: "refreshing",
      }),
    );
    vi.spyOn(
      runtime.client,
      "getPersonalKnowledgeGraphVisualization",
    ).mockRejectedValue(new Error("Graph has not been generated yet."));

    renderPage(runtime);

    expect(
      await screen.findAllByText("Wiki is being generated…"),
    ).not.toHaveLength(0);
    expect(
      screen.queryByRole("alert", {
        name: "Graph has not been generated yet.",
      }),
    ).toBeNull();
  });

  it("shows the Daily report intro without requesting the graph when no Wiki generation exists yet", async () => {
    const runtime = await loggedInRuntime();
    serveWikiStatus(runtime).mockResolvedValue(
      wikiStatus({
        published_generation: 0,
        state: "idle",
      }),
    );
    const getGraph = vi.spyOn(
      runtime.client,
      "getPersonalKnowledgeGraphVisualization",
    );

    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [],
    }));

    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Reports arrive each night" }),
    ).toBeVisible();
    // The stream draws the page title, so it is not drawn twice.
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(getGraph).not.toHaveBeenCalled();
  });

  it("lists Memory daily reports before the first Wiki generation", async () => {
    const runtime = await loggedInRuntime();
    serveWikiStatus(runtime).mockResolvedValue(
      wikiStatus({ published_generation: 0, state: "idle" }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items:
        query.get("kind") === "daily"
          ? [
              {
                id: "2026-09-01",
                kind: "daily",
                path: "timeline/daily/2026-09-01.md",
                date: "2026-09-01",
                title: "Daily 2026-09-01",
                summary: "",
                content:
                  "---\ndate: 2026-09-01\n---\n# Daily 2026-09-01\n\n## Work\n\nReport for 2026-09-01.",
                updated_at: "2026-09-01T20:00:00Z",
              },
            ]
          : [],
    }));

    renderPage(runtime);

    const stream = await screen.findByRole("region", { name: "Daily reports" });
    expect(
      within(stream).getByRole("button", { name: "Open Daily for 2026-09-01" }),
    ).toBeVisible();
  });

  it("shows a retryable error instead of an infinite loading spinner when personal-wiki status fails", async () => {
    const runtime = await loggedInRuntime();
    const status = serveWikiStatus(runtime)
      .mockResolvedValueOnce(
        teamHubErrorResponse(
          503,
          "WIKI_UNAVAILABLE",
          "Personal wiki status is unavailable.",
        ),
      )
      .mockResolvedValueOnce(wikiStatus({ published_generation: 1 }));
    const getGraph = vi
      .spyOn(runtime.client, "getPersonalKnowledgeGraphVisualization")
      .mockResolvedValue("<!doctype html><title>Recovered timeline</title>");

    renderPage(runtime);

    expect(
      await screen.findByRole("alert", {
        name: "Personal wiki status is unavailable.",
      }),
    ).toBeVisible();
    expect(screen.queryByText("Loading timeline…")).toBeNull();
    expect(
      screen.queryByText(
        "No timeline yet. Add a source or have a conversation to build your Wiki.",
      ),
    ).toBeNull();
    expect(getGraph).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(await screen.findByTitle("Personal knowledge graph")).toBeVisible();
  });

  it("waits for Wiki publication before reloading the graph", async () => {
    const runtime = await loggedInRuntime();
    let wiki: TeamHubPersonalWiki = wikiStatus({
      published_generation: 1,
      state: "refreshing",
    });
    let graphHtml = "<!doctype html><title>Stale graph</title>";
    serveWikiStatus(runtime).mockImplementation(async () => ({ ...wiki }));
    const getGraph = vi
      .spyOn(runtime.client, "getPersonalKnowledgeGraphVisualization")
      .mockImplementation(async () => graphHtml);
    const { queryClient } = renderPage(runtime);

    expect(
      await screen.findByTitle("Personal knowledge graph"),
    ).toHaveAttribute("srcdoc", graphHtml);
    expect(
      await screen.findByText("Another Me is writing your Wiki"),
    ).toBeVisible();
    const graphCallsBeforePublish = getGraph.mock.calls.length;

    wiki = wikiStatus({
      published_generation: 2,
      state: "idle",
    });
    graphHtml = "<!doctype html><title>Published graph</title>";
    await queryClient.refetchQueries({
      queryKey: ["teamhub", "tenant-northstar", "personal-wiki", "status"],
    });
    await waitFor(() =>
      expect(screen.getByTitle("Personal knowledge graph")).toHaveAttribute(
        "srcdoc",
        graphHtml,
      ),
    );
    expect(getGraph.mock.calls.length).toBeGreaterThan(graphCallsBeforePublish);
  });
});

async function loggedInRuntime() {
  const runtime = createTestTeamHubRuntime();

  return runtime;
}

function renderPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  path = "/t/tenant-northstar/library/wiki/graph",
) {
  window.sessionStorage.setItem(
    "linger:library-owned-collapsed:v2:tenant-northstar",
    "false",
  );
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: <LibraryLayout />,
        children: [
          {
            element: <WikiGraphPage />,
            path: "/t/:tenantId/library/wiki/graph",
          },
          {
            element: <div>Wiki pages</div>,
            path: "/t/:tenantId/library/wiki/graph",
          },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient };
}
