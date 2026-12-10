import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { WikiReportStream } from "./wiki-report-stream";

// The list API returns entries without a body, like TeamHub does.
function makeEntry(
  day: string,
  kind: "daily" | "weekly" = "daily",
  summary = `Summary for ${day}`,
): TeamHubMemoryEntry {
  return {
    id: `${kind}-${day}`,
    kind,
    path: `timeline/${kind}/${day}.md`,
    date: day,
    title: `${kind} ${day}`,
    summary,
    updated_at: `${day}T00:00:00Z`,
    content: "",
  };
}

function withBody(entry: TeamHubMemoryEntry): TeamHubMemoryEntry {
  return {
    ...entry,
    content: `---\ndescription: ${entry.summary}\n---\n## Daily Work\n- Work ${entry.date}: Detail for ${entry.date}.`,
  };
}

/** `daily: null` leaves the daily reports uncached, so they are still loading. */
function createWrapper(
  daily: TeamHubMemoryEntry[] | null,
  weekly: TeamHubMemoryEntry[] = [],
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (daily) {
    queryClient.setQueryData(
      ["teamhub", "tenant-northstar", "personal-memory", "daily-entries"],
      daily,
    );
  }
  queryClient.setQueryData(
    ["teamhub", "tenant-northstar", "personal-memory", "weekly-entries"],
    weekly,
  );
  const runtime = createTestTeamHubRuntime();
  const byID = new Map(
    [...(daily ?? []), ...weekly].map((item) => [item.id, item]),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/memory/{entryId}",
    ({ params }) => withBody(byID.get(params.entryId ?? "")!),
  );
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  };
}

describe("WikiReportStream", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clamps the monthly heatmap to earliest recorded month and opens reports directly on click", async () => {
    const onSelectReport = vi.fn();
    render(
      <WikiReportStream
        granularity="day"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={onSelectReport}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      {
        wrapper: createWrapper([
          makeEntry("2026-12-02", "daily", "Greeting in iMessage."),
          makeEntry("2026-11-28", "daily", "Wiki card layout update."),
        ]),
      },
    );

    const heatmap = screen.getByRole("region", {
      name: "Daily report heatmap",
    });
    expect(within(heatmap).getByText("Dec")).toBeVisible();
    const prev = within(heatmap).getByRole("button", {
      name: "Previous month",
    });
    const next = within(heatmap).getByRole("button", { name: "Next month" });
    expect(prev).toBeEnabled();
    expect(next).toBeDisabled();

    // Clicking a day square opens that report directly.
    fireEvent.click(
      within(heatmap).getByRole("button", {
        name: "Open Daily for 2026-12-02",
      }),
    );
    expect(onSelectReport).toHaveBeenCalledWith("daily", "2026-12-02", [
      "2026-12-02",
      "2026-11-28",
    ]);

    // Stepping back stops at the earliest recorded month (Nov).
    fireEvent.click(prev);
    expect(within(heatmap).getByText("Nov")).toBeVisible();
    expect(prev).toBeDisabled();
    expect(next).toBeEnabled();

    // Clicking a square in the earlier month opens it directly too.
    fireEvent.click(
      within(heatmap).getByRole("button", {
        name: "Open Daily for 2026-11-28",
      }),
    );
    expect(onSelectReport).toHaveBeenLastCalledWith("daily", "2026-11-28", [
      "2026-12-02",
      "2026-11-28",
    ]);

    // Each visible row loads its body for the highlights.
    expect(
      await screen.findByText("Work 2026-12-02: Detail for 2026-12-02."),
    ).toBeVisible();

    // Clamped summary lines must never stack Tailwind's `block` with `line-clamp-*`.
    const summary = screen.getByText("Greeting in iMessage.");
    expect(summary.className).toContain("line-clamp-3");
    expect(summary.className.split(/\s+/)).not.toContain("block");
  });

  it("shows a yearly weekly heatmap clamped to earliest recorded year", () => {
    const onSelectReport = vi.fn();
    render(
      <WikiReportStream
        granularity="week"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={onSelectReport}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      {
        wrapper: createWrapper(
          [],
          [
            makeEntry("2026-11-30", "weekly", "Week 49 summary."),
            makeEntry("2025-12-15", "weekly", "Year-end 2025 summary."),
          ],
        ),
      },
    );

    const heatmap = screen.getByRole("region", {
      name: "Weekly report heatmap",
    });
    expect(within(heatmap).getByText("2026")).toBeVisible();
    const prev = within(heatmap).getByRole("button", { name: "Previous year" });
    const next = within(heatmap).getByRole("button", { name: "Next year" });
    expect(prev).toBeEnabled();
    expect(next).toBeDisabled();

    fireEvent.click(prev);
    expect(within(heatmap).getByText("2025")).toBeVisible();
    expect(prev).toBeDisabled();
    fireEvent.click(
      within(heatmap).getByRole("button", {
        name: "Open Weekly for 2025-12-15",
      }),
    );
    expect(onSelectReport).toHaveBeenCalledWith("weekly", "2025-12-15", [
      "2026-11-30",
      "2025-12-15",
    ]);
  });

  it("opens on the ISO week-year that holds the current week around New Year", () => {
    vi.setSystemTime(new Date("2025-12-30T12:00:00Z"));
    render(
      <WikiReportStream
        granularity="week"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={vi.fn()}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      {
        wrapper: createWrapper(
          [],
          [makeEntry("2025-12-29", "weekly", "First week of 2026.")],
        ),
      },
    );

    const heatmap = screen.getByRole("region", {
      name: "Weekly report heatmap",
    });
    expect(within(heatmap).getByText("2026")).toBeVisible();
    expect(
      within(heatmap).getByRole("button", { name: "Previous year" }),
    ).toBeDisabled();
    expect(
      within(heatmap).getByRole("button", {
        name: "Open Weekly for 2025-12-29",
      }),
    ).toBeEnabled();
  });

  it("renders 15 reports initially and loads more on demand", () => {
    const many = Array.from({ length: 20 }, (_, index) => {
      const day = `2026-11-${String(25 - index).padStart(2, "0")}`;
      return makeEntry(day, "daily", `Report number ${index + 1}`);
    });
    render(
      <WikiReportStream
        granularity="day"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={vi.fn()}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      { wrapper: createWrapper(many) },
    );

    const stream = screen.getByRole("region", { name: "Daily reports" });
    expect(within(stream).getAllByRole("article")).toHaveLength(15);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(within(stream).getAllByRole("article")).toHaveLength(20);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("filters across all reports by search and clears cleanly", () => {
    render(
      <WikiReportStream
        granularity="day"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={vi.fn()}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      {
        wrapper: createWrapper([
          makeEntry("2026-12-02", "daily", "Alpha milestone shipped."),
          makeEntry("2026-11-10", "daily", "Beta review notes."),
        ]),
      },
    );

    const search = screen.getByRole("searchbox", {
      name: "Search daily reports",
    });
    fireEvent.change(search, { target: { value: "beta" } });
    expect(
      screen.queryByRole("region", { name: "Daily report heatmap" }),
    ).toBeNull();
    expect(screen.getByText("Beta review notes.")).toBeVisible();
    expect(screen.queryByText("Alpha milestone shipped.")).toBeNull();

    fireEvent.change(search, { target: { value: "unmatched" } });
    expect(screen.getByText("No reports match “unmatched”.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(
      screen.getByRole("region", { name: "Daily report heatmap" }),
    ).toBeVisible();
  });

  it("explains nightly reports instead of search and heatmap when none exist", () => {
    render(
      <WikiReportStream
        granularity="day"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={vi.fn()}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      { wrapper: createWrapper([]) },
    );

    expect(
      screen.getByRole("heading", { name: "Reports arrive each night" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: /Add a Library page/ }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Daily report heatmap" }),
    ).toBeNull();
    expect(screen.queryByRole("tablist", { name: "Report view" })).toBeNull();
  });

  it("holds back the Day and Week switch while daily reports load", () => {
    render(
      <WikiReportStream
        granularity="day"
        moments={new Map()}
        onGranularityChange={vi.fn()}
        onSelectReport={vi.fn()}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      { wrapper: createWrapper(null) },
    );

    expect(screen.queryByRole("tablist", { name: "Report view" })).toBeNull();
  });
});
