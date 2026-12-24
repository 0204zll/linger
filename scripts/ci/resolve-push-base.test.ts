import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { resolvePushBase, ZERO_SHA } from "./resolve-push-base.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const resolvePushBaseCli = path.join(
  repositoryRoot,
  "scripts/ci/resolve-push-base.mjs",
);
const repositoryGateScript = path.join(
  repositoryRoot,
  "scripts/ci/check-repository-gate.sh",
);

interface GitCommitSpec {
  content: string;
  file: string;
  message: string;
}

interface RepoFixture {
  commits: string[];
  git: (args: string[]) => string;
  root: string;
}

function createRepoFixture(commitsToCreate: GitCommitSpec[]): RepoFixture {
  const root = mkdtempSync(path.join(tmpdir(), "resolve-push-base-"));
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

  git(["init", "-q"]);
  const commits: string[] = [];
  for (const spec of commitsToCreate) {
    const target = path.join(root, spec.file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, spec.content);
    git(["add", "."]);
    git(["commit", "-q", "-m", spec.message]);
    commits.push(git(["rev-parse", "HEAD"]).trim());
  }
  return { commits, git, root };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withMockServer(
  handler: http.RequestListener,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("resolvePushBase", { timeout: 30_000 }, () => {
  it("returns diff mode against the previous successful commit on a normal push", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      {
        file: "apps/web/a.ts",
        content: "export const a = 1;\n",
        message: "feat: B",
      },
    ]);
    try {
      const [shaA, shaB] = fixture.commits;
      const requestedUrls: string[] = [];
      const result = await resolvePushBase({
        apiUrl: "https://api.github.test/",
        before: shaA,
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return jsonResponse({
            workflow_runs: [{ id: 10, head_sha: shaA, conclusion: "success" }],
          });
        },
        git: fixture.git,
        headSha: shaB,
        refName: "main",
        repo: "org/linger",
        retryDelayMs: 0,
        runId: "11",
        token: "test-token",
      });

      expect(result).toEqual({ mode: "diff", base: shaA });
      expect(requestedUrls).toEqual([
        "https://api.github.test/repos/org/linger/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=100&page=1",
      ]);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("returns cumulative base A across a failed or coalesced intermediate push B", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      {
        file: "scripts/foo.mjs",
        content: "export const x = 1;\n",
        message: "feat: B",
      },
      { file: "docs/note.md", content: "# note\n", message: "docs: C" },
    ]);
    try {
      const [shaA, shaB, shaC] = fixture.commits;
      const result = await resolvePushBase({
        apiUrl: "https://api.github.test",
        before: shaB,
        fetchImpl: async () =>
          jsonResponse({
            workflow_runs: [
              { id: 12, head_sha: shaB, conclusion: "failure" },
              { id: 11, head_sha: shaA, conclusion: "success" },
            ],
          }),
        git: fixture.git,
        headSha: shaC,
        refName: "main",
        repo: "org/linger",
        retryDelayMs: 0,
        runId: "13",
        token: "test-token",
      });

      expect(result).toEqual({ mode: "diff", base: shaA });
      const diffFiles = fixture
        .git(["diff", "--name-only", "--no-renames", result.base, "HEAD"])
        .trim()
        .split("\n");
      expect(diffFiles).toEqual(["docs/note.md", "scripts/foo.mjs"]);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("fails closed on HTTP errors, network failures, invalid JSON, or missing workflow_runs", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      {
        file: "scripts/foo.mjs",
        content: "export const x = 1;\n",
        message: "feat: B",
      },
      { file: "docs/note.md", content: "# note\n", message: "docs: C" },
    ]);
    try {
      const [, shaB, shaC] = fixture.commits;
      const baseArgs = {
        apiUrl: "https://api.github.test",
        before: shaB,
        git: fixture.git,
        headSha: shaC,
        refName: "main",
        repo: "org/linger",
        retryDelayMs: 0,
        runId: "13",
        sleep: async () => {},
        token: "test-token",
      };

      let attempts500 = 0;
      await expect(
        resolvePushBase({
          ...baseArgs,
          fetchImpl: async () => {
            attempts500 += 1;
            return new Response("internal error", { status: 500 });
          },
        }),
      ).rejects.toThrow("HTTP 500");
      expect(attempts500).toBe(3);

      let attempts403 = 0;
      await expect(
        resolvePushBase({
          ...baseArgs,
          fetchImpl: async () => {
            attempts403 += 1;
            return new Response("forbidden", { status: 403 });
          },
        }),
      ).rejects.toThrow("HTTP 403");
      expect(attempts403).toBe(1);

      let attemptsNetwork = 0;
      await expect(
        resolvePushBase({
          ...baseArgs,
          fetchImpl: async () => {
            attemptsNetwork += 1;
            throw new Error("ETIMEDOUT");
          },
        }),
      ).rejects.toThrow("ETIMEDOUT");
      expect(attemptsNetwork).toBe(3);

      await expect(
        resolvePushBase({
          ...baseArgs,
          fetchImpl: async () =>
            new Response("<html>not json</html>", { status: 200 }),
        }),
      ).rejects.toThrow("invalid JSON");

      await expect(
        resolvePushBase({
          ...baseArgs,
          fetchImpl: async () => jsonResponse({ total_count: 1 }),
        }),
      ).rejects.toThrow("workflow_runs array");

      await expect(
        resolvePushBase({
          ...baseArgs,
          token: "",
        }),
      ).rejects.toThrow("Missing GitHub Actions API environment");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("paginates status=success runs across multiple pages and fails closed if maxPages are full without an ancestor", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      {
        file: "scripts/foo.mjs",
        content: "export const x = 1;\n",
        message: "feat: B",
      },
      { file: "docs/note.md", content: "# note\n", message: "docs: C" },
    ]);
    try {
      const [shaA, shaB, shaC] = fixture.commits;
      const unrelatedSha = "e".repeat(40);
      const requestedUrls: string[] = [];

      // Page 1 is full with non-ancestor / self runs; page 2 has valid ancestor A.
      const recovered = await resolvePushBase({
        apiUrl: "https://api.github.test",
        before: shaB,
        fetchImpl: async (url) => {
          const textUrl = String(url);
          requestedUrls.push(textUrl);
          if (textUrl.endsWith("&page=1")) {
            return jsonResponse({
              workflow_runs: [
                { id: 13, head_sha: shaC, conclusion: "success" },
                { id: 12, head_sha: unrelatedSha, conclusion: "success" },
              ],
            });
          }
          return jsonResponse({
            workflow_runs: [{ id: 11, head_sha: shaA, conclusion: "success" }],
          });
        },
        git: fixture.git,
        headSha: shaC,
        maxPages: 3,
        perPage: 2,
        refName: "main",
        repo: "org/linger",
        retryDelayMs: 0,
        runId: "13",
        token: "test-token",
      });
      expect(recovered).toEqual({ mode: "diff", base: shaA });
      expect(requestedUrls).toEqual([
        "https://api.github.test/repos/org/linger/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=2&page=1",
        "https://api.github.test/repos/org/linger/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=2&page=2",
      ]);

      // All maxPages pages are full without finding an ancestor success -> fail closed.
      let pageFetches = 0;
      await expect(
        resolvePushBase({
          apiUrl: "https://api.github.test",
          before: shaB,
          fetchImpl: async () => {
            pageFetches += 1;
            return jsonResponse({
              workflow_runs: [
                {
                  id: pageFetches * 10,
                  head_sha: unrelatedSha,
                  conclusion: "success",
                },
                {
                  id: pageFetches * 10 + 1,
                  head_sha: unrelatedSha,
                  conclusion: "success",
                },
              ],
            });
          },
          git: fixture.git,
          headSha: shaC,
          maxPages: 2,
          perPage: 2,
          refName: "main",
          repo: "org/linger",
          retryDelayMs: 0,
          runId: "99",
          token: "test-token",
        }),
      ).rejects.toThrow("No prior successful ancestor push run found");
      expect(pageFetches).toBe(2);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("retries transient 503 and 429 responses and recovers on 200", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      { file: "docs/note.md", content: "v2\n", message: "docs: B" },
    ]);
    try {
      const [shaA, shaB] = fixture.commits;
      const sleeps: number[] = [];
      let attempt = 0;
      const result = await resolvePushBase({
        apiUrl: "https://api.github.test",
        before: shaA,
        fetchImpl: async () => {
          attempt += 1;
          if (attempt === 1)
            return new Response("unavailable", { status: 503 });
          if (attempt === 2) return new Response("rate limit", { status: 429 });
          return jsonResponse({
            workflow_runs: [{ id: 10, head_sha: shaA, conclusion: "success" }],
          });
        },
        git: fixture.git,
        headSha: shaB,
        refName: "main",
        repo: "org/linger",
        retryDelayMs: 250,
        runId: "11",
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        token: "test-token",
      });

      expect(result).toEqual({ mode: "diff", base: shaA });
      expect(attempt).toBe(3);
      expect(sleeps).toEqual([250, 500]);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("returns mode=all with base=HEAD when before has no ancestor, and preserves before when no prior ancestor success exists", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      { file: "docs/note.md", content: "v2\n", message: "docs: B" },
    ]);
    try {
      const [shaA, shaB] = fixture.commits;
      let fetchCalled = false;
      const uncalledFetch = async () => {
        fetchCalled = true;
        throw new Error("should not call API");
      };

      // First push on a new branch (all-zero before SHA).
      await expect(
        resolvePushBase({
          apiUrl: "https://api.github.test",
          before: ZERO_SHA,
          fetchImpl: uncalledFetch,
          git: fixture.git,
          headSha: shaB,
          refName: "main",
          repo: "org/linger",
          runId: "11",
          token: "test-token",
        }),
      ).resolves.toEqual({ mode: "all", base: shaB });
      expect(fetchCalled).toBe(false);

      // Force-push where before is not an ancestor of HEAD.
      const unrelatedSha = "f".repeat(40);
      await expect(
        resolvePushBase({
          apiUrl: "https://api.github.test",
          before: unrelatedSha,
          fetchImpl: uncalledFetch,
          git: fixture.git,
          headSha: shaB,
          refName: "main",
          repo: "org/linger",
          runId: "11",
          token: "test-token",
        }),
      ).resolves.toEqual({ mode: "all", base: shaB });
      expect(fetchCalled).toBe(false);

      // Genuine first CI run or recovery after first push failed (0 successes):
      // preserves verified ancestor `before` instead of collapsing base to HEAD.
      await expect(
        resolvePushBase({
          apiUrl: "https://api.github.test",
          before: shaA,
          fetchImpl: async () => jsonResponse({ workflow_runs: [] }),
          git: fixture.git,
          headSha: shaB,
          refName: "main",
          repo: "org/linger",
          runId: "11",
          token: "test-token",
        }),
      ).resolves.toEqual({ mode: "all", base: shaA });

      // Last successful run came from a rewritten history no longer in HEAD,
      // while `before` IS a valid ancestor: preserve `before`.
      await expect(
        resolvePushBase({
          apiUrl: "https://api.github.test",
          before: shaA,
          fetchImpl: async () =>
            jsonResponse({
              workflow_runs: [
                { id: 9, head_sha: unrelatedSha, conclusion: "success" },
              ],
            }),
          git: fixture.git,
          headSha: shaB,
          refName: "main",
          repo: "org/linger",
          runId: "11",
          token: "test-token",
        }),
      ).resolves.toEqual({ mode: "all", base: shaA });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("skips current runId/headSha on re-runs and ignores malformed or zero SHAs", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: A" },
      { file: "docs/note.md", content: "v2\n", message: "docs: B" },
    ]);
    try {
      const [shaA, shaB] = fixture.commits;
      const result = await resolvePushBase({
        apiUrl: "https://api.github.test",
        before: shaA,
        fetchImpl: async () =>
          jsonResponse({
            workflow_runs: [
              { id: 20, head_sha: shaB, conclusion: "success" },
              { id: 19, head_sha: shaB?.toUpperCase(), conclusion: "success" },
              {
                id: 18,
                head_sha: "not-a-sha\nBASE=injected",
                conclusion: "success",
              },
              { id: 17, head_sha: ZERO_SHA, conclusion: "success" },
              { id: 16, head_sha: shaA?.toUpperCase(), conclusion: "success" },
            ],
          }),
        git: fixture.git,
        headSha: shaB,
        refName: "main",
        repo: "org/linger",
        retryDelayMs: 0,
        runId: "20",
        token: "test-token",
      });

      expect(result).toEqual({ mode: "diff", base: shaA });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("integrates with the CLI and check-repository-gate.sh so failed push B is never dropped", async () => {
    const fixture = createRepoFixture([
      { file: "README.md", content: "v1\n", message: "feat: baseline A" },
      {
        file: "scripts/broken.mjs",
        content: "export const broken = 1;\n",
        message: "feat: push B",
      },
      { file: "docs/note.md", content: "# note\n", message: "docs: push C" },
    ]);
    const bin = path.join(fixture.root, ".test-bin");
    const commandLog = path.join(fixture.root, ".commands.log");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "pnpm"),
      `#!/usr/bin/env bash
printf 'pnpm %s\\n' "$*" >> "$COMMAND_LOG"
exit 0
`,
    );
    writeFileSync(
      path.join(bin, "make"),
      `#!/usr/bin/env bash
printf 'make %s\\n' "$*" >> "$COMMAND_LOG"
exit 0
`,
    );
    chmodSync(path.join(bin, "pnpm"), 0o755);
    chmodSync(path.join(bin, "make"), 0o755);

    const [shaA, shaB, shaC] = fixture.commits;
    let mode: "ok" | "empty" | "error" = "ok";

    try {
      await withMockServer(
        (_req, res) => {
          if (mode === "error") {
            res.writeHead(500);
            res.end("boom");
            return;
          }
          if (mode === "empty") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ workflow_runs: [] }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              workflow_runs: [
                { id: 101, head_sha: shaA, conclusion: "success" },
              ],
            }),
          );
        },
        async (apiUrl) => {
          const cliEnv = {
            ...process.env,
            API_URL: apiUrl,
            GH_TOKEN: "test-token",
            HEAD_SHA: shaC,
            PUSH_BEFORE: shaB,
            REF_NAME: "main",
            REPO: "org/linger",
            RUN_ID: "103",
          };

          // 1. Successful lookup resolves cumulative base A, so check-repository-gate.sh
          //    lints scripts/broken.mjs and runs check-scripts-fast.
          const { stdout } = await execFileAsync(
            process.execPath,
            [resolvePushBaseCli],
            { cwd: fixture.root, env: cliEnv, encoding: "utf8" },
          );
          expect(stdout).toBe(`mode=diff\nbase=${shaA}\n`);

          const gateOk = spawnSync("bash", [repositoryGateScript], {
            cwd: fixture.root,
            encoding: "utf8",
            env: {
              ...process.env,
              BASE: shaA,
              COMMAND_LOG: commandLog,
              PATH: `${bin}:${process.env.PATH}`,
            },
          });
          expect(gateOk.status).toBe(0);
          const ranCommands = readFileSync(commandLog, "utf8")
            .trim()
            .split("\n");
          expect(ranCommands).toContain("pnpm exec eslint scripts/broken.mjs");
          expect(ranCommands).toContain("make check-scripts-fast check-docs");

          // 2. Zero prior successful runs (first CI run or failed push #1):
          //    preserves before=B (does not collapse to HEAD=C) so check-repository-gate.sh
          //    still runs commitlint and prettier on docs/note.md AND forces check-scripts-fast.
          mode = "empty";
          rmSync(commandLog, { force: true });
          const { stdout: firstSuccessOut } = await execFileAsync(
            process.execPath,
            [resolvePushBaseCli],
            { cwd: fixture.root, env: cliEnv, encoding: "utf8" },
          );
          expect(firstSuccessOut).toBe(`mode=all\nbase=${shaB}\n`);

          const gatePreserved = spawnSync("bash", [repositoryGateScript], {
            cwd: fixture.root,
            encoding: "utf8",
            env: {
              ...process.env,
              BASE: shaB,
              COMMAND_LOG: commandLog,
              PATH: `${bin}:${process.env.PATH}`,
              REPOSITORY_GATE_FORCE_SCRIPTS_FAST: "true",
            },
          });
          expect(gatePreserved.status).toBe(0);
          const preservedCommands = readFileSync(commandLog, "utf8")
            .trim()
            .split("\n");
          expect(preservedCommands).toEqual([
            `pnpm exec commitlint --from ${shaB} --to ${shaC} --verbose`,
            "pnpm env:inventory:check",
            "pnpm exec prettier --check docs/note.md",
            "make check-scripts-fast check-docs",
          ]);

          // 3. API failure exits non-zero with ::error:: instead of falling back to B.
          mode = "error";
          const failed = await execFileAsync(
            process.execPath,
            [resolvePushBaseCli],
            { cwd: fixture.root, env: cliEnv, encoding: "utf8" },
          ).catch(
            (error: { code: number; stdout: string; stderr: string }) => error,
          );
          expect(failed).toMatchObject({ code: 1 });
          expect(failed.stdout).toBe("");
          expect(failed.stderr).toContain("::error::");
          expect(failed.stderr).toContain("HTTP 500");

          // 4. Brand-new branch (before=ZERO_SHA) returns mode=all and base=HEAD so
          //    check-repository-gate.sh treats the range as empty and runs check-scripts-fast.
          rmSync(commandLog, { force: true });
          const { stdout: bootstrapOut } = await execFileAsync(
            process.execPath,
            [resolvePushBaseCli],
            {
              cwd: fixture.root,
              env: { ...cliEnv, PUSH_BEFORE: ZERO_SHA },
              encoding: "utf8",
            },
          );
          expect(bootstrapOut).toBe(`mode=all\nbase=${shaC}\n`);

          const gateBootstrap = spawnSync("bash", [repositoryGateScript], {
            cwd: fixture.root,
            encoding: "utf8",
            env: {
              ...process.env,
              BASE: shaC,
              COMMAND_LOG: commandLog,
              PATH: `${bin}:${process.env.PATH}`,
            },
          });
          expect(gateBootstrap.status).toBe(0);
          expect(existsSync(commandLog)).toBe(true);
          expect(readFileSync(commandLog, "utf8").trim().split("\n")).toContain(
            "make check-scripts-fast check-docs",
          );
        },
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
