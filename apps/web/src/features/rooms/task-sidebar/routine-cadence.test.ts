import { describe, expect, it } from "vitest";

import {
  cadenceFromDraft,
  cadenceLabel,
  draftFromRoutine,
  dayHeading,
  emptyRoutineDraft,
  formatWhen,
} from "./routine-cadence";

describe("editing a legacy Routine timezone", () => {
  it.each(["Local", "localtime", " LOCALTIME "])(
    "submits the browser zone instead of %s",
    (timezone) => {
      const routine = {
        instruction: "Check",
        cadence: { kind: "daily", timezone, hour: 9, minute: 15 },
      } as Parameters<typeof draftFromRoutine>[0];
      const cadence = cadenceFromDraft(draftFromRoutine(routine));
      expect(cadence.timezone).toBe(emptyRoutineDraft().timezone);
      expect(cadence.hour).toBe(9);
      expect(cadence.minute).toBe(15);
    },
  );

  it("keeps an explicit timezone", () => {
    const routine = {
      instruction: "Check",
      cadence: { kind: "daily", timezone: "Asia/Tokyo", hour: 9, minute: 15 },
    } as Parameters<typeof draftFromRoutine>[0];
    expect(draftFromRoutine(routine).timezone).toBe("Asia/Tokyo");
  });
});

describe("once Routine cadence", () => {
  it("displays dates in English while using the local time", () => {
    const date = new Date(2026, 10, 1, 9, 0);
    expect(formatWhen(date.toISOString())).toMatch(/Nov 1, 9:00 AM/);
    expect(dayHeading(date, new Date(2026, 9, 28)).day).toBe("Nov 1");
  });

  it("turns the chosen local time into run_at and back", () => {
    const draft = {
      ...emptyRoutineDraft(),
      kind: "once" as const,
      runAt: "2026-10-22T14:30",
    };
    const cadence = cadenceFromDraft(draft);
    expect(cadence.kind).toBe("once");
    expect(cadence.run_at).toBe(new Date("2026-10-22T14:30").toISOString());
    expect(cadenceLabel(cadence)).toMatch(/^Once · /u);
    const routine = {
      name: "check",
      instruction: "look",
      cadence,
      enabled: false,
    } as Parameters<typeof draftFromRoutine>[0];
    expect(draftFromRoutine(routine).runAt).toBe("2026-10-22T14:30");
  });

  it("asks for a time before saving", () => {
    expect(() =>
      cadenceFromDraft({ ...emptyRoutineDraft(), kind: "once", runAt: "" }),
    ).toThrow("Choose when the Routine runs.");
  });
});

describe("minute-interval Routine cadence", () => {
  it("formats every_n_minutes as Every N min and refuses draft conversion", () => {
    const cadence = {
      kind: "every_n_minutes" as const,
      timezone: "UTC",
      interval_minutes: 10,
    };
    expect(cadenceLabel(cadence)).toBe("Every 10 min");
    expect(
      cadenceLabel({
        kind: "every_n_minutes",
        timezone: "UTC",
        interval_minutes: 90,
      }),
    ).toBe("Every 90 min");
    const routine = {
      name: "Poll",
      instruction: "Check",
      cadence,
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    expect(() => draftFromRoutine(routine)).toThrow(
      "Minute-interval routines can only be edited by an Agent.",
    );
  });
});
