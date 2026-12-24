import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { parse } from "yaml";

const repositoryRoot = new URL("../../..", import.meta.url);
const currentTestFile = fileURLToPath(import.meta.url);
const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const concurrentlyCli = join(
  dirname(require.resolve("concurrently/package.json")),
  "dist/bin/index.js",
);

it
  .skipIf(process.platform === "win32")
  .each(["none", "typecheck", "lint", "test"])(
  "joins both static checks before tests and propagates %s failure",
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), "node-services-check-"));
    const { scripts } = JSON.parse(await readFile("package.json", "utf8")) as {
      scripts: { check: string };
    };
    try {
      await writeFile(
        join(root, "pnpm"),
        `#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "exec" && args[1] === "concurrently") {
  const child = cp.spawnSync(process.execPath, [${JSON.stringify(concurrentlyCli)}, ...args.slice(2)], { stdio: "inherit" });
  process.exit(child.status ?? 1);
}
const task = args[0];
const root = process.env.CHECK_PROBE;
if (!["typecheck", "lint", "test"].includes(task)) process.exit(99);
fs.writeFileSync(root + "/" + task + ".started", "");
if (task === "test") {
  if (!["typecheck", "lint"].every(name => fs.existsSync(root + "/" + name + ".finished"))) process.exit(97);
  fs.writeFileSync(root + "/test.finished", "");
  process.exit(process.env.CHECK_FAILURE === task ? 23 : 0);
}
const deadline = Date.now() + 3000;
const timer = setInterval(() => {
  if (!["typecheck", "lint"].every(name => fs.existsSync(root + "/" + name + ".started"))) {
    if (Date.now() > deadline) process.exit(98);
    return;
  }
  clearInterval(timer);
  setTimeout(() => {
    fs.writeFileSync(root + "/" + task + ".finished", "");
    process.exit(process.env.CHECK_FAILURE === task ? 23 : 0);
  }, process.env.CHECK_FAILURE === task ? 0 : 100);
}, 10);
`,
        { mode: 0o755 },
      );
      const result = await execFileAsync("/bin/sh", ["-c", scripts.check], {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          CHECK_PROBE: root,
          CHECK_FAILURE: failure,
        },
        timeout: 8_000,
      }).then(
        () => 0,
        () => 1,
      );
      expect(result).toBe(failure === "none" ? 0 : 1);
      const files = await readdir(root);
      expect(files).toContain("typecheck.finished");
      expect(files).toContain("lint.finished");
      expect(files.includes("test.started")).toBe(
        ["none", "test"].includes(failure),
      );
      if (["none", "test"].includes(failure))
        expect(files).toContain("test.finished");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

it("keeps node-services CI projects and PostgreSQL test list in sync", async () => {
  const readRepositoryFile = (repoRelativePath: string) =>
    readFile(new URL(repoRelativePath, repositoryRoot), "utf8");

  const vitestConfig = await readRepositoryFile(
    "apps/node-services/vitest.config.ts",
  );
  const projectsIndex = vitestConfig.indexOf("projects:");
  expect(projectsIndex).toBeGreaterThan(-1);
  const declaredProjects = Array.from(
    vitestConfig.slice(projectsIndex).matchAll(/\bname:\s*["']([^"']+)["']/g),
    (match) => match[1] ?? "",
  ).filter(Boolean);
  expect(declaredProjects.length).toBeGreaterThan(0);

  interface CiStep {
    env?: Record<string, string>;
    run?: string;
  }
  interface CiWorkflow {
    jobs: {
      node_services: {
        env?: Record<string, string>;
        steps: CiStep[];
      };
    };
  }
  const ci = parse(
    await readRepositoryFile(".github/workflows/ci.yml"),
  ) as CiWorkflow;
  const nodeServicesJob = ci.jobs.node_services;
  expect(nodeServicesJob.env?.MEMORY_CHUNK_TEST_DATABASE_URL).toBeUndefined();
  expect(nodeServicesJob.env?.MEMORY_SOURCE_TEST_DATABASE_URL).toBeUndefined();

  const runCommands = nodeServicesJob.steps
    .map((step) => step.run ?? "")
    .filter(Boolean);
  expect(
    runCommands.some((run) =>
      /\bmake\s+check-node-services-static\b/.test(run),
    ),
  ).toBe(true);
  expect(
    runCommands.some((run) =>
      /\bmake\s+check-node-services-postgres\b/.test(run),
    ),
  ).toBe(true);

  const unitTestSteps = nodeServicesJob.steps.filter((step) =>
    /\bmake\s+check-node-services-tests\b/.test(step.run ?? ""),
  );
  expect(unitTestSteps.length).toBeGreaterThan(0);
  for (const step of unitTestSteps) {
    expect(step.env?.MEMORY_CHUNK_TEST_DATABASE_URL).toBeUndefined();
    expect(step.env?.MEMORY_SOURCE_TEST_DATABASE_URL).toBeUndefined();
  }
  const runsAllProjectsUnfiltered = unitTestSteps.some(
    (step) => !/\bPROJECTS=/.test(step.run ?? ""),
  );
  if (!runsAllProjectsUnfiltered) {
    const ciProjects = unitTestSteps.flatMap((step) => {
      const match = (step.run ?? "").match(
        /\bPROJECTS=(?:"([^"]+)"|'([^']+)'|(\S+))/,
      );
      return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    });
    expect(ciProjects.length).toBe(new Set(ciProjects).size);
    expect([...ciProjects].sort()).toEqual([...declaredProjects].sort());
  }

  const nodeServicesRoot = fileURLToPath(
    new URL("apps/node-services", repositoryRoot),
  );
  const entries = await readdir(join(nodeServicesRoot, "tests"), {
    recursive: true,
    withFileTypes: true,
  });
  const postgresTestFiles: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
      continue;
    }
    const absolutePath = join(entry.parentPath, entry.name);
    if (absolutePath === currentTestFile) {
      continue;
    }
    const source = await readFile(absolutePath, "utf8");
    if (/\bMEMORY_(?:CHUNK|SOURCE)_TEST_DATABASE_URL\b/.test(source)) {
      postgresTestFiles.push(
        relative(nodeServicesRoot, absolutePath).split(sep).join("/"),
      );
    }
  }
  expect(postgresTestFiles.length).toBeGreaterThan(0);

  const makefile = (await readRepositoryFile("Makefile")).replace(
    /\r\n/g,
    "\n",
  );
  const listMatch = makefile.match(
    /^NODE_SERVICES_POSTGRES_TESTS\s*:?=\s*((?:.*\\\n)*.*)$/m,
  );
  const rawPostgresTests = listMatch?.[1];
  expect(rawPostgresTests).toBeTruthy();
  const makefilePostgresTests = (rawPostgresTests ?? "")
    .replace(/\\\n/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  expect(makefilePostgresTests.length).toBe(
    new Set(makefilePostgresTests).size,
  );
  expect([...makefilePostgresTests].sort()).toEqual(
    [...postgresTestFiles].sort(),
  );
});
