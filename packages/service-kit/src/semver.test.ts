import { describe, expect, it } from "vitest";

import { compareVersions, SEMVER_PATTERN } from "./semver.js";

describe("semver", () => {
  it("orders core versions numerically", () => {
    expect(compareVersions("0.1.16", "0.1.15")).toBeGreaterThan(0);
    expect(compareVersions("0.1.15", "0.1.16")).toBeLessThan(0);
    expect(compareVersions("0.2.0", "0.1.99")).toBeGreaterThan(0);
    expect(compareVersions("0.1.16", "0.1.16")).toBe(0);
  });

  it("orders prereleases before their release and compares identifiers", () => {
    expect(compareVersions("0.1.16", "0.1.16-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("0.1.16-rc.1", "0.1.16")).toBeLessThan(0);
    expect(compareVersions("0.1.16-rc.10", "0.1.16-rc.2")).toBeGreaterThan(0);
    expect(compareVersions("0.1.16-beta.1", "0.1.16-alpha.9")).toBeGreaterThan(
      0,
    );
    expect(compareVersions("0.1.16-1", "0.1.16-alpha")).toBeLessThan(0);
    expect(compareVersions("0.1.16-rc", "0.1.16-rc.1")).toBeLessThan(0);
  });

  it("validates canonical version strings with SEMVER_PATTERN", () => {
    expect(SEMVER_PATTERN.test("0.1.16")).toBe(true);
    expect(SEMVER_PATTERN.test("0.1.16-test.1")).toBe(true);
    expect(SEMVER_PATTERN.test("dev")).toBe(false);
    expect(SEMVER_PATTERN.test("")).toBe(false);
  });
});
