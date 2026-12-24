import { configDefaults, defineConfig } from "vitest/config";

const AGENT_PROCESS_TEST = "tests/agent/executor/agent-manager-process.test.ts";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    // Use 3 workers on 4-vCPU CI runners so nested worker_threads and
    // event-loop assertions keep 1 vCPU of headroom, while keeping local dev
    // at 2 so `pnpm dev` and real conversion workers stay responsive.
    maxWorkers: process.env.CI ? 3 : 2,
    testTimeout: 5_000,
    setupFiles: ["tests/wait-for-interval.ts"],
    environment: "node",
    // Memory's days follow the process time zone; pin one so dates in tests
    // hold on every machine. A test that needs another zone stubs TZ.
    env: { TZ: "Asia/Shanghai" },
    projects: [
      {
        extends: true,
        test: {
          name: "roles",
          include: ["tests/**/*.test.ts"],
          exclude: [
            ...configDefaults.exclude,
            "tests/agent/**",
            "tests/document/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "agent",
          include: ["tests/agent/**/*.test.ts"],
          exclude: [...configDefaults.exclude, AGENT_PROCESS_TEST],
        },
      },
      {
        // Document Runtime tests drive real WebSocket and HTTP servers on
        // ephemeral ports after the other roles' tests.
        extends: true,
        test: {
          name: "document",
          include: ["tests/document/**/*.test.ts"],
          sequence: { groupOrder: 1 },
        },
      },
      {
        // The real Agent Service process test runs alone, after every other
        // suite, so load from the parallel pool cannot delay its startup.
        extends: true,
        test: {
          name: "agent-process",
          include: [AGENT_PROCESS_TEST],
          fileParallelism: false,
          sequence: { groupOrder: 3 },
        },
      },
    ],
  },
});
