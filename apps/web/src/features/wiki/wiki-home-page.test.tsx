import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it, vi } from "vitest";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { WikiHomePage } from "./wiki-home-page";
import {
  serveWikiDocuments,
  serveWikiStatus,
  wikiDocument,
} from "./wiki.test-support";

it("shows real collection pages on the Wiki tab and returns to Profile", async () => {
  const runtime = createTestTeamHubRuntime();
  const page = wikiDocument("project-one", "Launch.md", "wiki_page");
  page.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [page],
    page: { has_more: false },
  });
  const router = createMemoryRouter(
    [
      { path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> },
      {
        path: "/t/:tenantId/documents/:documentId",
        element: <div>Document</div>,
      },
    ],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("link", { name: /Launch/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/project-one",
  );
  fireEvent.click(screen.getByRole("tab", { name: "Profile" }));
  expect(screen.getByRole("tab", { name: "Profile" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByRole("link", { name: /Launch/ })).toBeNull();
});

it("shows the pages a refresh has written as ordinary cards that open as pages", async () => {
  const runtime = createTestTeamHubRuntime();
  const published = wikiDocument("project-one", "Launch.md", "wiki_page");
  published.from[0]!.page_key = "projects/launch.md";
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [published],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-1",
    owner_actor_id: "actor-human",
    preview_revision: 1,
    published_generation: 1,
    state: "refreshing",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/preview",
    () => ({
      "projects/atlas.md": `---\n${JSON.stringify({ type: "Project", title: "Project Atlas", description: "Delivery analytics migration" })}\n---\n\n# Project Atlas\n\nBudget USD 210,000.\n`,
      "contacts/tom.md": `---\n${JSON.stringify({ type: "Contact", title: "Tom Becker", description: "Northwind sponsor" })}\n---\n\n# Tom Becker\n`,
    }),
  );
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  const atlas = await screen.findByRole("link", { name: /Project Atlas/ });
  expect(atlas).toHaveTextContent("Delivery analytics migration");
  expect(atlas).not.toHaveTextContent("Updating");
  expect(atlas).toHaveAttribute(
    "href",
    "/t/tenant-northstar/wiki-preview?page=projects%2Fatlas.md",
  );
  expect(screen.getByRole("link", { name: /Launch/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/project-one",
  );
  expect(screen.getByRole("link", { name: /Tom Becker/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/wiki-preview?page=contacts%2Ftom.md",
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "Another Me is writing your Wiki",
  );
  expect(
    screen.queryByText(
      "Topics appear as Linger learns from your chats, meetings and Library pages.",
    ),
  ).toBeNull();
});

it("shows the actionable failure reason when the latest Wiki refresh failed", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    failure_reason: "runtime_incompatible",
    id: "wiki-tenant-northstar",
    latest_refresh_id: "refresh-2",
    owner_actor_id: "actor-human",
    published_generation: 0,
    state: "failed",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  const trigger = await screen.findByRole("button", {
    name: "Wiki update paused — update your local Runtime or check its model setting.",
  });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Wiki update paused — update your local Runtime or check its model setting.",
  );
  expect(
    screen.getByRole("link", { name: "Open Settings › Computers" }),
  ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");
});

it("does not request the personal wiki graph before a Wiki generation is published", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [],
    page: { has_more: false },
  });
  serveWikiStatus(runtime).mockResolvedValue({
    created_at: "2026-08-23T00:00:00.000Z",
    id: "wiki-tenant-northstar",
    owner_actor_id: "actor-human",
    published_generation: 0,
    state: "idle",
    tenant_id: "tenant-northstar",
    updated_at: "2026-08-23T00:00:00.000Z",
  });
  const getGraph = vi.spyOn(
    runtime.client,
    "getPersonalKnowledgeGraphVisualization",
  );
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> }],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("Give Linger something to read"),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: /Projects/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/library/wiki/projects",
  );
  expect(getGraph).not.toHaveBeenCalled();
});

it("shows the first rows of each card and lets the next one peek in, out of reach", async () => {
  const runtime = createTestTeamHubRuntime();
  const pages = ["Atlas", "Beacon", "Comet", "Delta"].map((name, index) => {
    const page = wikiDocument(`project-${index}`, `${name}.md`, "wiki_page");
    page.from[0]!.page_key = `projects/${name.toLowerCase()}.md`;
    return page;
  });
  serveWikiDocuments(runtime).mockResolvedValue({
    items: pages,
    page: { has_more: false },
  });
  const days = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((day) => `2026-09-0${day}`);
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
    items: days.map((day) => ({
      id: day,
      kind: "daily",
      path: `timeline/daily/${day}.md`,
      date: day,
      title: `Daily ${day}`,
      summary: `Summary ${day}`,
      updated_at: `${day}T00:00:00Z`,
      // The list leaves out each report's body, as the Memory service does.
      content: "",
    })),
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/memory/{entryId}",
    ({ params: { entryId = "" } }) => ({
      id: entryId,
      kind: "daily",
      path: `timeline/daily/${entryId}.md`,
      date: entryId,
      title: `Daily ${entryId}`,
      summary: `Summary ${entryId}`,
      updated_at: `${entryId}T00:00:00Z`,
      content: "## Tomorrow Focus\n\n- Ship the launch plan\n",
    }),
  );
  const router = createMemoryRouter(
    [
      { path: "/t/:tenantId/library/wiki", element: <WikiHomePage /> },
      { path: "/t/:tenantId/library/wiki/graph", element: <div>Timeline</div> },
    ],
    { initialEntries: ["/t/tenant-northstar/library/wiki?tab=wiki"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  const latest = await screen.findByRole("button", {
    name: "Open Daily for 2026-09-09",
  });
  expect(latest).toHaveTextContent("Summary 2026-09-09");
  await waitFor(() =>
    expect(latest).toHaveTextContent("Next Ship the launch plan"),
  );
  expect(
    runtime.server.requestsTo("GET", "/v0/tenants/{tenantId}/memory/{entryId}"),
  ).toHaveLength(1);
  expect(
    screen.getByRole("button", { name: "Open Daily for 2026-09-08" }),
  ).not.toHaveTextContent("Next");
  expect(
    screen.getAllByRole("button", { name: /^Open Daily for/ }),
  ).toHaveLength(7);
  const peekingDay = screen.getByText("Summary 2026-09-02").closest("[inert]");
  expect(peekingDay).toHaveAttribute("aria-hidden", "true");
  expect(screen.queryByText("Summary 2026-09-01")).toBeNull();

  expect(
    screen.getAllByRole("link", { name: /Atlas|Beacon|Comet|Delta/ }),
  ).toHaveLength(3);
  const peekingPage = screen.getByText("Delta").closest("[inert]");
  expect(peekingPage).toHaveAttribute("aria-hidden", "true");
  expect(
    screen
      .getAllByRole("link", { name: /View all/ })
      .map((link) => link.getAttribute("href")),
  ).toEqual([
    "/t/tenant-northstar/library/wiki/graph",
    "/t/tenant-northstar/library/wiki/projects",
  ]);

  fireEvent.click(latest);
  expect(await screen.findByText("Timeline")).toBeVisible();
  expect(router.state.location.search).toBe("?day=2026-09-09");
});
