import { describe, expect, it } from "vitest";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { meetingsByDate } from "./meetings-calendar";

const meeting = (id: string, path: string, summary = false, title?: string) =>
  ({
    id,
    path,
    meeting: {
      recording_filename: `${id}.webm`,
      summary_ready: summary,
      ...(title !== undefined ? { title } : {}),
    },
  }) as unknown as TeamHubMemoryEntry;

describe("meeting calendar", () => {
  it("groups meetings by their folder date and orders a day by start time", () => {
    const days = meetingsByDate([
      meeting(
        "late",
        "Meetings/2026/10/01/Meeting 17-41-02",
        true,
        "  Release sync  ",
      ),
      meeting("early", "Meetings/2026/10/01/Meeting 09-05-00"),
      meeting("other", "Meetings/2026/09/30/Meeting 23-59-59", false, "   "),
      { id: "not-a-meeting", path: "Memory/notes" } as TeamHubMemoryEntry,
    ]);
    expect([...days.keys()].sort()).toEqual(["2026-09-30", "2026-10-01"]);
    expect(days.get("2026-10-01")!.map((item) => item.id)).toEqual([
      "early",
      "late",
    ]);
    expect(days.get("2026-10-01")![1]).toMatchObject({
      time: "17:41:02",
      title: "Release sync",
      recordingFilename: "late.webm",
      summaryReady: true,
    });
    expect(days.get("2026-10-01")![0]?.title).toBeUndefined();
    expect(days.get("2026-09-30")![0]?.title).toBeUndefined();
  });
});
