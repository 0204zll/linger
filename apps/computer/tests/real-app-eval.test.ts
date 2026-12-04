import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SUITE_TEST_PATH = path.resolve(
  THIS_DIR,
  "../benchmarks/real-app-eval/test_real_app_eval.mjs",
);

it("passes the real-app-eval self-test suite", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--test", SUITE_TEST_PATH],
    { timeout: 30_000 },
  );
  expect(stdout).toContain("fail 0");
}, 30_000);
