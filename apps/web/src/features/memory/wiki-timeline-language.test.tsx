import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { buildTimeline } from "./wiki-graph-model";
import { WikiReportStream } from "./wiki-report-stream";

const words = zhCN.wikiTimeline;

function chinese(day: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("zh-CN", {
    ...options,
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

function entry(day: string, kind: "daily" | "weekly"): TeamHubMemoryEntry {
  return {
    id: `${kind}-${day}`,
    kind,
    path: `timeline/${kind}/${day}.md`,
    date: day,
    title: `${kind} ${day}`,
    summary: `Report ${day}`,
    updated_at: `${day}T00:00:00Z`,
    content: `## Daily Work\n- Report ${day}`,
  };
}

function wrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(
    ["teamhub", "tenant-northstar", "personal-memory", "daily-entries"],
    [entry("2026-09-03", "daily")],
  );
  queryClient.setQueryData(
    ["teamhub", "tenant-northstar", "personal-memory", "weekly-entries"],
    [entry("2026-08-31", "weekly")],
  );
  const runtime = createTestTeamHubRuntime();
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  };
}

describe("Wiki Timeline in the language on screen", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-03T12:00:00+08:00"));
  });
  afterEach(() => {
    vi.useRealTimers();
    resetLanguageForTest();
  });

  it("names the months of the timeline model in that language", async () => {
    const moments = new Map([
      ["a", [{ day: "2026-08-31", strength: "session" as const }]],
    ]);
    const months = () =>
      buildTimeline(moments, "day", "2026-09-01").buckets.map(
        (bucket) => bucket.monthLabel,
      );
    expect(months()).toEqual(["Aug", "Sep"]);
    await setLanguage("zh-CN");
    expect(months()).toEqual([
      chinese("2026-08-31", { month: "short" }),
      chinese("2026-09-01", { month: "short" }),
    ]);
    expect(
      buildTimeline(moments, "day", "2026-09-01", "en-US").buckets[0]!
        .monthLabel,
    ).toBe("Aug");
  });

  it("words the report stream in Chinese and switches back to English in place", async () => {
    await setLanguage("zh-CN");
    const onGranularityChange = vi.fn();
    render(
      <WikiReportStream
        granularity="day"
        moments={new Map()}
        onGranularityChange={onGranularityChange}
        onSelectReport={vi.fn()}
        pages={[]}
        tenantId="tenant-northstar"
      />,
      { wrapper: wrapper() },
    );

    expect(
      screen.getByRole("heading", { level: 1, name: words.dailyReport }),
    ).toBeVisible();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      words.day,
      words.week,
    ]);
    expect(
      screen.getByRole("searchbox", { name: words.searchDaily }),
    ).toHaveAttribute("placeholder", words.searchDaily);
    expect(
      screen.getByRole("region", { name: words.dailyHeatmap }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: words.week }));
    expect(onGranularityChange).toHaveBeenCalledWith("week");

    await act(() => setLanguage("en"));
    expect(
      screen.getByRole("heading", { level: 1, name: "Daily report" }),
    ).toBeVisible();
    expect(
      screen.getByRole("searchbox", { name: "Search daily reports" }),
    ).toBeVisible();
  });
});
