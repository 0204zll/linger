import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { WikiReportStream } from "./wiki-report-stream";
import {
  formatMonthHeading,
  formatMonthShortLabel,
} from "./wiki-report-stream-model";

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
    content: "",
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
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory/{entryId}", () =>
    entry("2026-09-03", "daily"),
  );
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

  it("names report months in the language passed in", () => {
    expect(formatMonthHeading("2026-08", "en-US")).toBe("August 2026");
    expect(formatMonthHeading("2026-08", "zh-CN")).toBe(
      chinese("2026-08-01", { month: "long", year: "numeric" }),
    );
    expect(formatMonthShortLabel("2026-08", 2026, "en-US")).toBe("Aug");
    expect(formatMonthShortLabel("2025-08", 2026, "zh-CN")).toBe(
      chinese("2025-08-01", { month: "short", year: "numeric" }),
    );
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
