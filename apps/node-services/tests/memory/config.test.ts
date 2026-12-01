import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readDailyModelTimeoutMs,
  readMemoryConfig,
} from "../../src/memory/config.js";
import { contextHostRoot } from "../../src/paths.js";

const seed = "test-seed-0123456789abcdef0123456789";

describe("readDailyModelTimeoutMs", () => {
  it("defers to the call's default when the setting is unset or blank", () => {
    expect(readDailyModelTimeoutMs({})).toBeUndefined();
    expect(
      readDailyModelTimeoutMs({ MEMORY_DAILY_MODEL_TIMEOUT_SECONDS: " " }),
    ).toBeUndefined();
  });

  it.each([
    ["1", 1_000],
    [" 900 ", 900_000],
    ["14400", 14_400_000],
  ])("converts %j seconds to milliseconds", (value, expected) => {
    expect(
      readDailyModelTimeoutMs({ MEMORY_DAILY_MODEL_TIMEOUT_SECONDS: value }),
    ).toBe(expected);
  });

  it.each(["0", "-1", "1.5", "14e2", "14401", "minutes"])(
    "rejects %j before trying a Runtime call",
    (value) => {
      expect(() =>
        readDailyModelTimeoutMs({ MEMORY_DAILY_MODEL_TIMEOUT_SECONDS: value }),
      ).toThrow(
        "MEMORY_DAILY_MODEL_TIMEOUT_SECONDS must be an integer from 1 to 14400",
      );
    },
  );
});

describe("readMemoryConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("schedules in the process time zone", () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    expect(readMemoryConfig({ LINGER_SECRET_SEED: seed })).toMatchObject({
      dataRoot: contextHostRoot({}),
      schedule: {
        timeZone: "Europe/Berlin",
        weeklyDay: 1,
      },
    });
  });
  it("writes into the Agent's Context Host root under AGENT_HOME", () => {
    expect(
      readMemoryConfig({
        LINGER_SECRET_SEED: seed,
        AGENT_HOME: "/srv/mirror",
      }).dataRoot,
    ).toBe(
      path.resolve(
        "/srv/mirror",
        "agent-manager",
        "workspaces",
        "context-host",
      ),
    );
  });
  it("requires the secret seed", () => {
    expect(() => readMemoryConfig({})).toThrow(
      "LINGER_SECRET_SEED is required",
    );
  });
});
