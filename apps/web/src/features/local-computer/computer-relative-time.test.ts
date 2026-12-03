import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { relativeTime } from "./computer-relative-time";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("relativeTime", () => {
  const now = Date.UTC(2026, 9, 22, 12, 0, 0);
  const offset = (ms: number) => new Date(now + ms).toISOString();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("truncates past durations toward zero at minute, hour, and day boundaries", () => {
    expect(relativeTime(offset(0))).toBe("just now");
    expect(relativeTime(offset(-30_000))).toBe("just now");
    expect(relativeTime(offset(-59_999))).toBe("just now");
    expect(relativeTime(offset(-60_000))).toBe("1 minute ago");
    expect(relativeTime(offset(-59.6 * MINUTE))).toBe("59 minutes ago");
    expect(relativeTime(offset(-60 * MINUTE))).toBe("1 hour ago");
    expect(relativeTime(offset(-23.6 * HOUR))).toBe("23 hours ago");
    expect(relativeTime(offset(-24 * HOUR))).toBe("yesterday");
    expect(relativeTime(offset(-2 * DAY))).toBe("2 days ago");
  });

  it("truncates future durations toward zero and falls back on invalid dates", () => {
    expect(relativeTime(offset(59_999))).toBe("just now");
    expect(relativeTime(offset(59.6 * MINUTE))).toBe("in 59 minutes");
    expect(relativeTime(offset(23.6 * HOUR))).toBe("in 23 hours");
    expect(relativeTime(offset(24 * HOUR))).toBe("tomorrow");
    expect(relativeTime("not-a-date")).toBe("just now");
  });
});
