import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Server job and launcher suites exercise real atomic writes (fsync) into tmpdir.
    // Bound worker concurrency and give shared CI disks 15 s headroom while
    // keeping local runs strict at 5 s.
    testTimeout: process.env.CI ? 15_000 : 5_000,
    maxWorkers: 2,
  },
});
