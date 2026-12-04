import { describe, expect, it } from "vitest";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import {
  buildMonthStripCells,
  buildYearWeekCells,
  datedPageSearchText,
  formatEntryShortDate,
  formatEntrySubDate,
  formatMonthShortLabel,
  formatWeekRange,
  groupDaysByMonth,
  isoWeekNumber,
  isoWeekYear,
  matchesReportQuery,
  shiftMonth,
} from "./wiki-report-stream-model";

function memoryEntry(
  day: string,
  overrides: Partial<TeamHubMemoryEntry> = {},
): TeamHubMemoryEntry {
  return {
    id: day,
    kind: "daily",
    path: `timeline/daily/${day}.md`,
    date: day,
    title: `Daily ${day}`,
    summary: `Summary for ${day}`,
    updated_at: `${day}T00:00:00Z`,
    content: "",
    ...overrides,
  };
}

// ICU separates ranges with thin spaces; compare with plain ones.
function plain(text: string) {
  return text.replace(/\s/gu, " ");
}

describe("wiki-report-stream helpers", () => {
  it("shifts calendar months across year boundaries", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2025-12", 1)).toBe("2026-01");
    expect(shiftMonth("2026-12", -2)).toBe("2026-10");
  });

  it("builds exact day counts per month with current and future flags", () => {
    const entries = new Map([["2026-12-01", memoryEntry("2026-12-01")]]);
    const dec = buildMonthStripCells("2026-12", entries, "2026-12-03", "en-US");
    expect(dec).toHaveLength(31);
    expect(dec[0]!.entry?.id).toBe("2026-12-01");
    expect(dec[2]!.isCurrent).toBe(true);
    expect(dec[2]!.isFuture).toBe(false);
    expect(dec[3]!.isFuture).toBe(true);

    const feb = buildMonthStripCells("2026-02", entries, "2026-12-03", "en-US");
    expect(feb).toHaveLength(28);
  });

  it("builds ISO weeks for a calendar year without bleeding into next year", () => {
    const entries = new Map([
      ["2026-11-30", memoryEntry("2026-11-30", { kind: "weekly" })],
    ]);
    const weeks = buildYearWeekCells(2026, entries, "2026-12-03", "en-US");
    expect(weeks.length).toBeGreaterThanOrEqual(52);
    expect(weeks.length).toBeLessThanOrEqual(53);
    const current = weeks.find((cell) => cell.day === "2026-11-30");
    expect(current?.isCurrent).toBe(true);
    expect(current?.entry?.id).toBe("2026-11-30");
    expect(weeks.at(-1)!.isFuture).toBe(true);
  });

  it("assigns weeks near New Year to the ISO week-year of their Thursday", () => {
    expect(isoWeekYear("2025-12-29")).toBe(2026);
    expect(isoWeekNumber("2025-12-29")).toBe(1);
    expect(isoWeekYear("2027-01-01")).toBe(2026);
    expect(isoWeekNumber("2027-01-01")).toBe(53);
    expect(isoWeekYear("2026-06-15")).toBe(2026);
  });

  it("formats week ranges within and across months, with or without the year", () => {
    expect(plain(formatWeekRange("2026-12-07", "en-US", true))).toBe(
      "Dec 7 – 13, 2026",
    );
    expect(plain(formatWeekRange("2026-11-30", "en-US", true))).toBe(
      "Nov 30 – Dec 6, 2026",
    );
    expect(plain(formatWeekRange("2026-12-28", "en-US", true))).toBe(
      "Dec 28, 2026 – Jan 3, 2027",
    );
    expect(plain(formatWeekRange("2026-12-07", "en-US"))).toBe("Dec 7 – 13");
  });

  it("omits the year from short month labels only in the current year", () => {
    expect(formatMonthShortLabel("2026-12", 2026, "en-US")).toBe("Dec");
    expect(formatMonthShortLabel("2025-12", 2026, "en-US")).toBe("Dec 2025");
  });

  it("formats daily and weekly date rails and groups days by month", () => {
    expect(formatEntryShortDate("2026-12-02", "daily", "en-US")).toBe("Dec 2");
    expect(formatEntrySubDate("2026-12-02", "daily", "en-US")).toBe("Wed");
    expect(plain(formatEntryShortDate("2026-11-30", "weekly", "en-US"))).toBe(
      "Nov 30 – Dec 6",
    );
    expect(formatEntrySubDate("2026-11-30", "weekly", "en-US")).toBe("W49");

    const groups = groupDaysByMonth(
      ["2026-12-02", "2026-12-01", "2026-11-28"],
      "en-US",
    );
    expect(groups).toEqual([
      {
        monthKey: "2026-12",
        label: "December 2026",
        days: ["2026-12-02", "2026-12-01"],
      },
      {
        monthKey: "2026-11",
        label: "November 2026",
        days: ["2026-11-28"],
      },
    ]);
  });

  it("matches search queries against report summaries and dated Wiki pages", () => {
    const entry = memoryEntry("2026-12-01", {
      summary: "Tested attachment upload and interactive card.",
    });
    const pageText = datedPageSearchText(
      [
        {
          id: "sessions/2026-12-01/chat",
          title: "Lev8 Outbound",
          category: "Session",
          description: "Channel walkthrough",
          tags: ["imessage"],
          body: "",
          size: 1,
          links: [],
          backlinks: [],
        },
      ],
      new Map([["sessions/2026-12-01/chat", [{ day: "2026-12-01" }]]]),
      "day",
    );

    expect(
      matchesReportQuery(
        "2026-12-01",
        entry,
        "attachment",
        pageText.get("2026-12-01"),
        "daily",
        "en-US",
      ),
    ).toBe(true);
    expect(
      matchesReportQuery(
        "2026-12-01",
        entry,
        "lev8",
        pageText.get("2026-12-01"),
        "daily",
        "en-US",
      ),
    ).toBe(true);
    expect(
      matchesReportQuery(
        "2026-12-01",
        entry,
        "nonexistent",
        pageText.get("2026-12-01"),
        "daily",
        "en-US",
      ),
    ).toBe(false);

    // List entries carry no body, and an empty summary matches nothing.
    expect(
      matchesReportQuery(
        "2026-12-01",
        memoryEntry("2026-12-01", { summary: "" }),
        "timeline",
        undefined,
        "daily",
        "en-US",
      ),
    ).toBe(false);
  });
});
