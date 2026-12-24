import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { contractEntries } from "../contracts/codegen/contracts.ts";
import {
  CI_KEYS,
  EVERYTHING_PATHS,
  OPENAPI_ENTRYPOINTS,
  WIRE_CONTRACT_DOMAINS,
  formatPlan,
  planChecks,
  planFromBase,
  planFromList,
  readOpenApiDomains,
  readWorkspace,
} from "./check-plan.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const workspace = readWorkspace();
const openApiDomains = readOpenApiDomains();
const local = (changed: string[] | "ALL") =>
  formatPlan(planChecks(changed, workspace, { openApiDomains }), "make").split(
    " ",
  );
const ci = (changed: string[], options?: Parameters<typeof planChecks>[2]) =>
  Object.fromEntries(
    formatPlan(
      planChecks(changed, workspace, { openApiDomains, ...options }),
      "github",
    )
      .split("\n")
      .map((line) => line.split("=")),
  );
const selectedCiKeys = (
  changed: string[],
  options?: Parameters<typeof planChecks>[2],
) =>
  Object.entries(ci(changed, options))
    .filter(([, value]) => value === "true")
    .map(([key]) => key)
    .sort();
const allLocal = formatPlan(planChecks("ALL", {}), "make").split(" ");

describe("CI outputs", () => {
  // One path per alternative of the regexes the CI changes job used before
  // it read this plan; each must still select its key.
  const previousRegexExamples: Record<string, string[]> = {
    web: [
      "apps/web/src/main.tsx",
      "packages/service-kit/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    "node-services": [
      "apps/node-services/src/main.ts",
      "apps/teamhub-cli/src/main.ts",
      "apps/computer/local-daemon/internal/permission/action.go",
      "apps/teamhub/internal/permissionreview/service.go",
      "apps/teamhub/internal/typedcard/decision_runtime_permission.go",
      "packages/document-model/src/index.ts",
      "contracts/runner-gateway/envelope.schema.json",
      "scripts/test-fixtures/example.mjs",
    ],
    packages: [
      "packages/document-model/src/index.ts",
      "contracts/fixtures/example.json",
    ],
    "teamhub-cli": [
      "apps/teamhub-cli/src/main.ts",
      "packages/service-kit/src/index.ts",
      "contracts/openapi/teamhub-agent-api/openapi.yaml",
    ],
    "chrome-extension": ["apps/chrome-extension/src/background.ts"],
    installer: [
      "apps/linger-installer/src/main.ts",
      "packages/local-installation/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    desktop: [
      "apps/desktop/src/main/index.ts",
      "apps/computer/local-daemon/go.mod",
      "apps/computer/package.json",
      "packages/local-installation/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    contracts: ["contracts/openapi/components/example.yaml"],
    teamhub: [
      "apps/teamhub/internal/app/app.go",
      "skills/builtin/catalog.yaml",
      "contracts/generated/go/teamhub/types.go",
      "contracts/fixtures/example.json",
      ".golangci.yml",
      "Makefile",
      ".github/workflows/ci.yml",
    ],
    "computer-go": [
      "apps/computer/package.json",
      "pnpm-lock.yaml",
      "apps/computer/local-daemon/internal/daemon/daemon.go",
      "apps/computer/run-test.sh",
      "contracts/generated/go/runnergateway/types.go",
      "contracts/runner-gateway/fixtures/example.json",
      "scripts/managed-tools-install.mjs",
      "scripts/local-computer-node-distributions.mjs",
      "scripts/test-fixtures/managed-tools-fixture.mjs",
      "Makefile",
      ".github/workflows/ci.yml",
    ],
    "teamhub-migrations": [
      "apps/teamhub/cmd/migrate/main.go",
      "apps/teamhub/migrations/00898_voice_settings.sql",
      "apps/teamhub/internal/platform/migrations/migrations.go",
      "apps/teamhub/tests/integration/fresh_postgres_migration_test.go",
      "apps/teamhub/tests/integration/repository_path_test.go",
      "apps/teamhub/tests/testsupport/database/control.go",
      "apps/teamhub/scripts/with-test-database.sh",
      "apps/teamhub/go.mod",
      ".github/workflows/ci.yml",
    ],
  };
  const nodeEverything = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".node-version",
    "patches/example.patch",
    "eslint.config.mjs",
    "tsconfig.base.json",
    "vitest.config.ts",
    "Makefile",
    ".github/actions/setup/action.yml",
  ];
  const nodeKeys = [
    "web",
    "node-services",
    "packages",
    "teamhub-cli",
    "chrome-extension",
    "installer",
    "desktop",
    "contracts",
  ];

  it("lists the CI output keys", () => {
    expect([...CI_KEYS].sort()).toEqual(
      [...nodeKeys, "teamhub", "computer-go", "teamhub-migrations"].sort(),
    );
  });

  for (const [key, paths] of Object.entries(previousRegexExamples)) {
    for (const file of paths) {
      it(`${file} selects ${key}`, () => {
        expect(ci([file])[key]).toBe("true");
      });
    }
  }

  for (const file of nodeEverything) {
    it(`${file} selects every Node key`, () => {
      const outputs = ci([file]);
      for (const key of nodeKeys) expect(outputs[key]).toBe("true");
    });
  }

  it("selects nothing for an unrelated path", () => {
    expect(Object.values(ci(["README.md"]))).toEqual(
      CI_KEYS.map(() => "false"),
    );
  });

  it("skips the fresh migration job for other TeamHub changes", () => {
    const outputs = ci(["apps/teamhub/internal/app/app.go"]);
    expect(outputs.teamhub).toBe("true");
    expect(outputs["teamhub-migrations"]).toBe("false");
    expect(outputs["node-services"]).toBe("false");
  });

  it("keeps a nested package.json out of the everything set", () => {
    const outputs = ci(["apps/teamhub/package.json"]);
    expect(outputs.teamhub).toBe("true");
    expect(outputs.web).toBe("false");
  });
});

describe("local plan", () => {
  it("runs only TeamHub for a TeamHub change", () => {
    expect(local(["apps/teamhub/internal/app/app.go"])).toEqual([
      "check-repository",
      "check-docs",
      "check-teamhub",
    ]);
  });

  it("follows workspace dependencies from packages/service-kit", () => {
    expect(local(["packages/service-kit/src/index.ts"])).toEqual([
      "check-repository",
      "check-docs",
      "check-packages",
      "check-voice-runtime",
      "check-teamhub-cli",
      "check-installer",
      "check-desktop",
      "check-scripts-fast",
      "check-web",
      "check-node-services",
      "check-computer",
    ]);
  });

  it("runs the Daemon process test for any Node Services change", () => {
    expect(
      local(["apps/node-services/src/agent/agent-features/compose.ts"]),
    ).toEqual([
      "check-repository",
      "check-docs",
      "check-scripts-fast",
      "check-node-services",
      "check-computer",
    ]);
  });

  it("runs check-packages and its dependents for packages/local-installation", () => {
    expect(local(["packages/local-installation/src/index.ts"])).toEqual([
      "check-repository",
      "check-docs",
      "check-packages",
      "check-installer",
      "check-desktop",
      "check-scripts-fast",
    ]);
    expect(ci(["packages/local-installation/src/index.ts"])).toMatchObject({
      packages: "true",
      installer: "true",
      desktop: "true",
      web: "false",
      "node-services": "false",
      "teamhub-cli": "false",
    });
  });

  it("scopes packages/document-model to the apps that actually depend on it", () => {
    expect(ci(["packages/document-model/src/index.ts"])).toMatchObject({
      packages: "true",
      web: "true",
      "node-services": "true",
      installer: "false",
      desktop: "false",
      "teamhub-cli": "false",
    });
  });

  it("includes the TeamHub CLI that Node Services depends on", () => {
    expect(local(["apps/teamhub-cli/src/main.ts"])).toContain(
      "check-node-services",
    );
  });

  it("includes the Pi extension whose text a Node Services test reads", () => {
    expect(local(["apps/computer/tools/pi-mcp.mjs"])).toContain(
      "check-node-services",
    );
    expect(local(["apps/computer/tools/browser.mjs"])).not.toContain(
      "check-node-services",
    );
  });

  it("runs every check for each everything-set path", () => {
    for (const prefix of EVERYTHING_PATHS) {
      const file = prefix.endsWith("/") ? `${prefix}x` : prefix;
      expect(local([file])).toEqual(allLocal);
      expect(planChecks([file], workspace).all).toBe(true);
    }
  });

  it("never runs the CI-only computer Go target locally", () => {
    expect(allLocal).not.toContain("check-computer-go");
    expect(local(["apps/computer/local-daemon/go.mod"])).toContain(
      "check-computer",
    );
  });

  it("plans a mixed change set", () => {
    expect(
      local([
        "apps/web/src/x.ts",
        "apps/node-services/src/agent/runner-gateway/y.ts",
        "apps/computer/local-daemon/internal/daemon/z.go",
        "apps/desktop/src/main/a.ts",
        "packages/local-installation/src/b.ts",
      ]),
    ).toEqual([
      "check-repository",
      "check-docs",
      "check-packages",
      "check-installer",
      "check-desktop",
      "check-scripts-fast",
      "check-web",
      "check-node-services",
      "check-computer",
    ]);
  });

  it("runs only the always-on checks for a docs change", () => {
    expect(local(["docs/index.md"])).toEqual([
      "check-repository",
      "check-docs",
    ]);
  });

  it("runs check-scripts-fast for verify-linger script changes", () => {
    const file =
      ".agents/skills/verify-linger/scripts/verify-network-faults.mjs";
    expect(local([file])).toEqual([
      "check-repository",
      "check-docs",
      "check-scripts-fast",
    ]);
    expect(Object.values(ci([file]))).toEqual(CI_KEYS.map(() => "false"));
  });

  it("runs check-scripts-fast for linger-release script changes", () => {
    const file = ".agents/skills/linger-release/scripts/check-release-plan.mjs";
    expect(local([file])).toEqual([
      "check-repository",
      "check-docs",
      "check-scripts-fast",
    ]);
    expect(Object.values(ci([file]))).toEqual(CI_KEYS.map(() => "false"));
  });
});

describe("failures select every check", () => {
  const failingGit = () => {
    throw new Error("fatal: Not a valid object name nope");
  };

  it("on a git failure or unresolvable base", () => {
    const plan = planFromBase("nope", {
      git: failingGit,
      workspace: () => workspace,
    });
    expect(plan.all).toBe(true);
    expect(formatPlan(plan, "make").split(" ")).toEqual(allLocal);
    expect(formatPlan(plan, "scope")).toBe("all");
  });

  it("on an empty merge base", () => {
    const plan = planFromBase("main", {
      git: () => "",
      workspace: () => workspace,
    });
    expect(plan.all).toBe(true);
  });

  it("on an unreadable workspace", () => {
    const plan = planFromList("apps/web/x.ts\n", () => {
      throw new Error("ENOENT");
    });
    expect(plan.all).toBe(true);
  });

  it("for the literal ALL", () => {
    expect(planFromList("ALL\n", () => workspace).all).toBe(true);
    expect(
      planFromList("ALL\0", () => workspace, { nullDelimited: true }).all,
    ).toBe(true);
  });

  it("handles NUL-delimited non-ASCII paths and fails closed on Git-quoted newline input", () => {
    const nullPlan = planFromList(
      "apps/web/src/caf\u00e9.ts\0",
      () => workspace,
      {
        nullDelimited: true,
      },
    );
    expect(nullPlan.all).toBe(false);
    expect(nullPlan.selected.map((entry) => entry.ci)).toContain("web");
    expect(formatPlan(nullPlan, "github").split("\n")).toContain("web=true");

    const quotedPlan = planFromList(
      '"apps/web/src/caf\\303\\251.ts"\n',
      () => workspace,
    );
    expect(quotedPlan.all).toBe(true);
    expect(quotedPlan.reason).toBe("quoted path input requires -z/--null");
  });

  it("reads committed, uncommitted, deleted and untracked paths", () => {
    const calls: string[][] = [];
    const git = (args: string[]) => {
      calls.push(args);
      if (args[0] === "merge-base") return "abc\n";
      if (args[0] === "diff")
        return "apps/teamhub/a.go\0apps/teamhub/gone.go\0";
      return "skills/new.md\0";
    };
    const plan = planFromBase("main", { git, workspace: () => workspace });
    expect(calls[1]).toEqual([
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      "abc",
    ]);
    expect(formatPlan(plan, "make")).toBe(
      "check-repository check-docs check-teamhub",
    );
  });
});

describe("contract-domain routing", () => {
  it("routes pure teamhub-internal changes only to contracts, teamhub, and node-services", () => {
    expect(
      selectedCiKeys([
        "contracts/openapi/components/proactive.yaml",
        "contracts/generated/typescript/src/generated/teamhub-internal/types.ts",
        "contracts/generated/go/teamhubinternal/openapi.gen.go",
      ]),
    ).toEqual(["contracts", "node-services", "teamhub"]);
  });

  it("routes shared agent-runtime-state.yaml plus teamhub-internal outputs without triggering web or desktop", () => {
    const outputs = ci([
      "contracts/openapi/components/agent-runtime-state.yaml",
      "contracts/generated/typescript/src/generated/teamhub-internal/types.ts",
      "contracts/generated/go/teamhubinternal/openapi.gen.go",
    ]);
    expect(
      selectedCiKeys([
        "contracts/openapi/components/agent-runtime-state.yaml",
        "contracts/generated/typescript/src/generated/teamhub-internal/types.ts",
        "contracts/generated/go/teamhubinternal/openapi.gen.go",
      ]),
    ).toEqual(["contracts", "node-services", "teamhub", "teamhub-cli"]);
    expect(outputs).toMatchObject({
      web: "false",
      desktop: "false",
      installer: "false",
      packages: "false",
      "computer-go": "false",
      "chrome-extension": "false",
    });
  });

  it("routes pure teamhub-public changes to contracts, teamhub, web, desktop, and teamhub-cli", () => {
    const files = [
      "contracts/openapi/components/account-email.yaml",
      "contracts/generated/typescript/src/generated/teamhub-public/types.ts",
      "contracts/generated/go/teamhubpublic/openapi.gen.go",
    ];
    expect(selectedCiKeys(files)).toEqual([
      "contracts",
      "desktop",
      "teamhub",
      "teamhub-cli",
      "web",
    ]);
    expect(ci(files)).toMatchObject({
      "node-services": "false",
      installer: "false",
      packages: "false",
      "computer-go": "false",
    });
  });

  it("selects web when contracts/openapi/components/human-events.yaml changes alone", () => {
    expect(ci(["contracts/openapi/components/human-events.yaml"]).web).toBe(
      "true",
    );
  });

  it("routes pure teamhub-agent-api changes only to contracts, teamhub, and teamhub-cli", () => {
    const files = [
      "contracts/openapi/components/agent-api-errors.yaml",
      "contracts/generated/typescript/src/generated/teamhub-agent-api/types.ts",
      "contracts/generated/go/teamhubagentapi/openapi.gen.go",
    ];
    expect(selectedCiKeys(files)).toEqual([
      "contracts",
      "teamhub",
      "teamhub-cli",
    ]);
    expect(ci(files)).toMatchObject({
      web: "false",
      desktop: "false",
      installer: "false",
      packages: "false",
      "node-services": "false",
      "computer-go": "false",
    });
  });

  it("routes pure node-services-internal changes to contracts, teamhub, node-services, web, and teamhub-cli", () => {
    const files = [
      "contracts/openapi/components/agent-runs.yaml",
      "contracts/generated/typescript/src/generated/node-services-internal/types.ts",
      "contracts/generated/go/nodeservicesinternal/openapi.gen.go",
    ];
    expect(selectedCiKeys(files)).toEqual([
      "contracts",
      "node-services",
      "teamhub",
      "teamhub-cli",
      "web",
    ]);
    expect(ci(files)).toMatchObject({
      desktop: "false",
      installer: "false",
      packages: "false",
      "computer-go": "false",
    });
  });

  it("routes pure linger-installer changes only to contracts and installer", () => {
    expect(
      selectedCiKeys([
        "contracts/openapi/linger-installer/openapi.yaml",
        "contracts/generated/typescript/src/generated/linger-installer/types.ts",
      ]),
    ).toEqual(["contracts", "installer"]);
  });

  it("routes pure runner-gateway changes to contracts, node-services, computer-go, desktop, and teamhub", () => {
    const files = [
      "contracts/runner-gateway/envelope.schema.json",
      "contracts/generated/typescript/src/generated/runner-gateway/types.ts",
      "contracts/generated/go/runnergateway/wire.gen.go",
    ];
    expect(selectedCiKeys(files)).toEqual([
      "computer-go",
      "contracts",
      "desktop",
      "node-services",
      "teamhub",
    ]);
    expect(ci(files)).toMatchObject({
      web: "false",
      "teamhub-cli": "false",
      installer: "false",
      packages: "false",
    });
  });

  it("fails closed for shared or unknown wire-contracts paths", () => {
    for (const file of [
      "contracts/generated/typescript/package.json",
      "contracts/generated/typescript/src/generated/unknown-domain/types.ts",
    ]) {
      expect(ci([file]), file).toMatchObject({
        contracts: "true",
        web: "true",
        "node-services": "true",
        "teamhub-cli": "true",
        installer: "true",
        desktop: "true",
      });
    }
  });

  it("fails closed for deleted or unreferenced OpenAPI files", () => {
    expect(
      selectedCiKeys(["contracts/openapi/components/deleted-spec.yaml"]),
    ).toEqual(["contracts", "teamhub", "teamhub-cli"]);
  });

  it("fails closed when reading OpenAPI reachability throws", () => {
    expect(
      selectedCiKeys(["contracts/openapi/linger-installer/openapi.yaml"], {
        openApiDomains: () => {
          throw new Error("EIO");
        },
      }),
    ).toEqual(["contracts", "teamhub", "teamhub-cli"]);
  });

  it("routes all Go contract files under contracts/generated/go to teamhub", () => {
    expect(ci(["contracts/generated/go/go.mod"]).teamhub).toBe("true");
    expect(
      ci(["contracts/generated/go/unknownpkg/openapi.gen.go"]).teamhub,
    ).toBe("true");
    expect(
      ci(["contracts/generated/go/runnergateway/wire.gen.go"]),
    ).toMatchObject({
      teamhub: "true",
      "computer-go": "true",
      desktop: "true",
      contracts: "true",
      web: "false",
      "teamhub-cli": "false",
      installer: "false",
      packages: "false",
    });
  });

  it("routes direct contract fixtures read by TeamHub and local-daemon tests", () => {
    expect(selectedCiKeys(["contracts/mobile-session/vectors.json"])).toEqual([
      "contracts",
      "teamhub",
    ]);
    expect(local(["contracts/mobile-session/vectors.json"])).toContain(
      "check-relay",
    );

    expect(
      selectedCiKeys(["contracts/fixtures/localmodels-manifest-vectors.json"]),
    ).toEqual(["computer-go", "contracts", "packages", "teamhub"]);
    expect(
      local(["contracts/fixtures/localmodels-manifest-vectors.json"]),
    ).toContain("check-computer");
  });

  it(
    "lazy-loads OpenAPI reachability by default when planChecks is called with two arguments",
    { timeout: 15_000 },
    () => {
      const plan = planChecks(
        ["contracts/openapi/components/proactive.yaml"],
        workspace,
      );
      expect(
        plan.selected
          .map((entry) => entry.ci)
          .filter((key): key is string => Boolean(key))
          .sort(),
      ).toEqual(["contracts", "teamhub"]);
    },
  );
});

describe("contract-routing drift prevention", { timeout: 30_000 }, () => {
  const IGNORED_DIRS = new Set([
    ".cache",
    ".git",
    ".tools",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "out",
    "playwright-report",
    "release",
    "test-results",
  ]);

  function walkFiles(directory: string, pattern: RegExp): string[] {
    const matches: string[] = [];
    const visit = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          visit(path.join(current, entry.name));
        } else if (entry.isFile() && pattern.test(entry.name)) {
          matches.push(path.join(current, entry.name));
        }
      }
    };
    visit(directory);
    return matches;
  }

  const CONTRACTS_NEEDLE = Buffer.from("contracts");
  const fileMatchesCache = new Map<string, Promise<Map<string, string>>>();

  // Reads matching source files asynchronously in bounded batches and keeps
  // only files mentioning "contracts", avoiding thousands of blocking reads
  // across parallel Vitest workers.
  function readContractReferencingFiles(
    relativeDir: string,
    pattern: RegExp,
  ): Promise<Map<string, string>> {
    const cacheKey = `${relativeDir}::${pattern.source}`;
    let cached = fileMatchesCache.get(cacheKey);
    if (!cached) {
      cached = (async () => {
        const files = walkFiles(
          path.join(repositoryRoot, relativeDir),
          pattern,
        );
        const matches = new Map<string, string>();
        const batchSize = 64;
        for (let index = 0; index < files.length; index += batchSize) {
          const batch = files.slice(index, index + batchSize);
          const buffers = await Promise.all(
            batch.map((file) => readFile(file)),
          );
          for (let offset = 0; offset < batch.length; offset += 1) {
            const buffer = buffers[offset];
            if (buffer?.includes(CONTRACTS_NEEDLE)) {
              matches.set(batch[offset]!, buffer.toString("utf8"));
            }
          }
        }
        return matches;
      })();
      fileMatchesCache.set(cacheKey, cached);
    }
    return cached;
  }

  function collectYamlRefs(value: unknown, refs: string[] = []): string[] {
    if (Array.isArray(value)) {
      for (const child of value) collectYamlRefs(child, refs);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (key === "$ref" && typeof child === "string") refs.push(child);
        else collectYamlRefs(child, refs);
      }
    }
    return refs;
  }

  it("keeps WIRE_CONTRACT_DOMAINS and OPENAPI_ENTRYPOINTS in sync with contracts/codegen/contracts.ts", () => {
    const expectedDomains = [
      ...contractEntries.map((entry) => entry.id),
      "runner-gateway",
    ].sort();
    expect([...WIRE_CONTRACT_DOMAINS].sort()).toEqual(expectedDomains);

    const expectedEntrypoints = Object.fromEntries(
      contractEntries.map((entry) => [entry.id, entry.entrypoint]),
    );
    expect(OPENAPI_ENTRYPOINTS).toEqual(expectedEntrypoints);
  });

  it("selects each app or package target for every @linger/wire-contracts domain it imports", async () => {
    const targetByApp: Record<string, string> = {
      "apps/web": "check-web",
      "apps/desktop": "check-desktop",
      "apps/linger-installer": "check-installer",
      "apps/teamhub-cli": "check-teamhub-cli",
      "apps/voice-runtime": "check-voice-runtime",
      "apps/node-services": "check-node-services",
      "apps/computer": "check-computer",
    };
    const wireImportPattern = /@linger\/wire-contracts\/([^/"'\s]+)/g;

    for (const parent of ["apps", "packages"] as const) {
      const parentPath = path.join(repositoryRoot, parent);
      for (const entry of readdirSync(parentPath, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const relativeDir = `${parent}/${entry.name}`;
        const importedDomains = new Set<string>();
        const sourceFiles = await readContractReferencingFiles(
          relativeDir,
          /\.(?:ts|tsx|mts|js|mjs)$/,
        );
        for (const text of sourceFiles.values()) {
          for (const match of text.matchAll(wireImportPattern)) {
            if (match[1]) importedDomains.add(match[1]);
          }
        }
        if (importedDomains.size === 0) continue;
        const expectedTarget =
          parent === "packages" ? "check-packages" : targetByApp[relativeDir];
        expect(
          expectedTarget,
          `add ${relativeDir} to contract target map`,
        ).toBeDefined();
        for (const domain of importedDomains) {
          const changedFile = `contracts/generated/typescript/src/generated/${domain}/types.ts`;
          const selectedTargets = planChecks(
            [changedFile],
            workspace,
          ).selected.map((target) => target.target);
          expect(
            selectedTargets,
            `${relativeDir} imports @linger/wire-contracts/${domain}`,
          ).toContain(expectedTarget);
        }
      }
    }
  });

  it("selects Go targets for every contracts-go package imported by TeamHub and local-daemon", async () => {
    const goImportPattern =
      /github\.com\/simplexai-labs\/linger\/contracts-go\/([^/"'\s]+)/g;
    const scanGoPackages = async (
      relativeDir: string,
    ): Promise<Set<string>> => {
      const packages = new Set<string>();
      const sourceFiles = await readContractReferencingFiles(
        relativeDir,
        /\.go$/,
      );
      for (const text of sourceFiles.values()) {
        for (const match of text.matchAll(goImportPattern)) {
          if (match[1]) packages.add(match[1]);
        }
      }
      return packages;
    };

    const teamhubPackages = await scanGoPackages("apps/teamhub");
    expect(teamhubPackages.size).toBeGreaterThan(0);
    for (const pkg of teamhubPackages) {
      const selectedTargets = planChecks(
        [`contracts/generated/go/${pkg}/types.go`],
        workspace,
      ).selected.map((target) => target.target);
      expect(
        selectedTargets,
        `apps/teamhub imports contracts-go/${pkg}`,
      ).toContain("check-teamhub");
    }

    const daemonPackages = await scanGoPackages("apps/computer/local-daemon");
    expect(daemonPackages.size).toBeGreaterThan(0);
    for (const pkg of daemonPackages) {
      const selectedTargets = planChecks(
        [`contracts/generated/go/${pkg}/types.go`],
        workspace,
      ).selected.map((target) => target.target);
      expect(
        selectedTargets,
        `apps/computer/local-daemon imports contracts-go/${pkg}`,
      ).toContain("check-computer-go");
      expect(
        selectedTargets,
        `apps/computer/local-daemon imports contracts-go/${pkg}`,
      ).toContain("check-desktop");
    }
  });

  it("matches full YAML parsing for OpenAPI $ref reachability across contracts/openapi", () => {
    const openApiRoot = path.join(repositoryRoot, "contracts/openapi");
    const allYamlFiles = walkFiles(openApiRoot, /\.ya?ml$/u)
      .map((file) =>
        path.relative(repositoryRoot, file).split(path.sep).join("/"),
      )
      .sort();
    expect(allYamlFiles.length).toBeGreaterThan(0);

    const parsedByYaml = new Map<string, Set<string>>();
    for (const [domain, entrypoint] of Object.entries(OPENAPI_ENTRYPOINTS)) {
      const visited = new Set<string>();
      const visit = (file: string) => {
        if (visited.has(file)) return;
        visited.add(file);
        let domains = parsedByYaml.get(file);
        if (!domains) {
          domains = new Set();
          parsedByYaml.set(file, domains);
        }
        domains.add(domain);
        const doc = parse(
          readFileSync(path.join(repositoryRoot, file), "utf8"),
        ) as unknown;
        for (const reference of collectYamlRefs(doc)) {
          const filePart = reference.split("#", 1)[0];
          if (!filePart) continue;
          if (
            /^[a-z][a-z0-9+.-]*:/iu.test(filePart) ||
            filePart.startsWith("/")
          ) {
            continue;
          }
          const target = path.posix.normalize(
            path.posix.join(
              path.posix.dirname(file),
              decodeURIComponent(filePart),
            ),
          );
          if (!target.startsWith("contracts/openapi/")) continue;
          visit(target);
        }
      };
      visit(entrypoint);
    }

    const actual = readOpenApiDomains(repositoryRoot);
    const toSortedRecord = (map: Map<string, Set<string>>) =>
      Object.fromEntries(
        [...map.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([file, domains]) => [file, [...domains].sort()]),
      );

    expect([...parsedByYaml.keys()].sort()).toEqual(allYamlFiles);
    expect(toSortedRecord(actual)).toEqual(toSortedRecord(parsedByYaml));
  });

  it("routes every direct contract fixture reference across apps and packages", async () => {
    const literalFixturePattern =
      /\b(contracts\/(?:fixtures|mobile-session|runner-gateway\/fixtures)(?:\/[A-Za-z0-9._-]+)*)/g;
    const joinedFixturePattern =
      /["']contracts["']\s*,\s*["'](fixtures|mobile-session|runner-gateway)["']((?:\s*,\s*["'][^"'\\]+["'])*)/g;
    const segmentPattern = /["']([^"'\\]+)["']/g;
    const directoryFixtureRoots = new Set([
      "contracts/fixtures",
      "contracts/mobile-session",
      "contracts/runner-gateway/fixtures",
    ]);

    function extractFixturePaths(text: string): string[] {
      const found = new Set<string>();
      for (const match of text.matchAll(literalFixturePattern)) {
        const candidate = match[1];
        if (!candidate) continue;
        found.add(
          directoryFixtureRoots.has(candidate)
            ? `${candidate}/example.json`
            : candidate,
        );
      }
      for (const match of text.matchAll(joinedFixturePattern)) {
        const area = match[1];
        const tail = match[2] ?? "";
        if (!area) continue;
        const tailSegments = Array.from(
          tail.matchAll(segmentPattern),
          (segment) => segment[1] ?? "",
        ).filter(Boolean);
        if (area === "runner-gateway" && tailSegments[0] !== "fixtures") {
          continue;
        }
        const joined = path.posix.join("contracts", area, ...tailSegments);
        found.add(
          directoryFixtureRoots.has(joined) ? `${joined}/example.json` : joined,
        );
      }
      return [...found].sort();
    }

    interface FixtureScope {
      directory: string;
      extension: RegExp;
      requiredTargets: string[];
      requireNonEmpty: boolean;
    }
    const scopes: FixtureScope[] = [
      {
        directory: "apps/teamhub",
        extension: /\.go$/,
        requiredTargets: ["check-teamhub"],
        requireNonEmpty: true,
      },
      {
        directory: "apps/computer/local-daemon",
        extension: /\.go$/,
        requiredTargets: ["check-computer-go", "check-computer"],
        requireNonEmpty: true,
      },
      {
        directory: "apps/web",
        extension: /\.(?:ts|tsx|mts|js|mjs)$/,
        requiredTargets: ["check-web"],
        requireNonEmpty: false,
      },
      {
        directory: "apps/teamhub-cli",
        extension: /\.(?:ts|tsx|mts|js|mjs)$/,
        requiredTargets: ["check-teamhub-cli"],
        requireNonEmpty: false,
      },
      {
        directory: "packages",
        extension: /\.(?:ts|tsx|mts|js|mjs)$/,
        requiredTargets: ["check-packages"],
        requireNonEmpty: true,
      },
    ];

    for (const scope of scopes) {
      const fixturePaths = new Set<string>();
      const sourceFiles = await readContractReferencingFiles(
        scope.directory,
        scope.extension,
      );
      for (const text of sourceFiles.values()) {
        for (const fixturePath of extractFixturePaths(text)) {
          fixturePaths.add(fixturePath);
        }
      }
      if (scope.requireNonEmpty) {
        expect(
          fixturePaths.size,
          `${scope.directory} should match at least one direct contract fixture`,
        ).toBeGreaterThan(0);
      }
      for (const fixturePath of fixturePaths) {
        const selectedTargets = planChecks(
          [fixturePath],
          workspace,
        ).selected.map((target) => target.target);
        for (const requiredTarget of scope.requiredTargets) {
          expect(
            selectedTargets,
            `${scope.directory} reads ${fixturePath}`,
          ).toContain(requiredTarget);
        }
      }
    }
  });

  it("keeps the CI changes job fail-closed, cumulative on main pushes, and free of rename detection", () => {
    interface CiStep {
      env?: Record<string, string>;
      id?: string;
      if?: string;
      run?: string;
      uses?: string;
    }
    interface CiJob {
      if?: string;
      needs?: string | string[];
      outputs?: Record<string, string>;
      permissions?: Record<string, string>;
      "timeout-minutes"?: number;
      steps?: CiStep[];
    }
    interface CiWorkflow {
      on: {
        workflow_dispatch?: {
          inputs?: {
            base?: {
              required?: boolean;
              type?: string;
            };
          };
        };
      };
      jobs: {
        changes: CiJob;
        node_services: CiJob;
        "repository-gate": CiJob;
        teamhub: CiJob;
        web: CiJob;
      };
    }
    const workflow = parse(
      readFileSync(
        path.join(repositoryRoot, ".github/workflows/ci.yml"),
        "utf8",
      ),
    ) as CiWorkflow;

    expect(workflow.on.workflow_dispatch?.inputs?.base).toMatchObject({
      required: false,
      type: "string",
    });

    expect(workflow.jobs.changes.permissions).toEqual({
      contents: "read",
      actions: "read",
    });
    expect(workflow.jobs.changes.outputs?.base).toBe(
      "${{ steps.filter.outputs.base }}",
    );
    expect(workflow.jobs.changes.outputs?.["force-scripts-fast"]).toBe(
      "${{ steps.filter.outputs['force-scripts-fast'] }}",
    );

    const filterStep = workflow.jobs.changes.steps?.find(
      (step) => step.id === "filter",
    );
    expect(filterStep).toBeDefined();
    expect(filterStep?.env?.PUSH_BEFORE).toBe("${{ github.event.before }}");
    expect(filterStep?.env?.DISPATCH_BASE).toBe("${{ inputs.base }}");
    const script = filterStep?.run ?? "";
    const diffCalls = script.match(/git diff[^\n]+/g) ?? [];
    expect(diffCalls.length).toBeGreaterThan(0);
    for (const call of diffCalls) {
      expect(call).toContain("-z");
      expect(call).toContain("--name-only");
      expect(call).toContain("--no-renames");
    }
    expect(script).not.toContain("$(git diff");
    expect(script).toContain(
      "node scripts/check-plan.mjs --files-from - -z --format github",
    );
    expect(script).toContain("node scripts/ci/resolve-push-base.mjs");
    expect(script).toContain('echo "base=$base" >>"$GITHUB_OUTPUT"');
    expect(script).toContain(
      'echo "force-scripts-fast=true" >>"$GITHUB_OUTPUT"',
    );
    expect(script).toContain("HEAD~1^{commit}");
    expect(script).not.toContain("${{");

    const repositoryGate = workflow.jobs["repository-gate"];
    const repositoryGateNeeds = Array.isArray(repositoryGate.needs)
      ? repositoryGate.needs
      : repositoryGate.needs
        ? [repositoryGate.needs]
        : [];
    expect(repositoryGateNeeds).toContain("changes");
    expect(repositoryGate.if).toContain("!cancelled()");
    expect(repositoryGate.if).toContain(
      "github.event.pull_request.draft != true",
    );
    const gateStep = repositoryGate.steps?.find((step) =>
      step.run?.includes('make check-repository-gate BASE="$BASE"'),
    );
    expect(gateStep?.env?.REPOSITORY_GATE_FORCE_SCRIPTS_FAST).toBe(
      "${{ needs.changes.outputs['force-scripts-fast'] }}",
    );

    for (const jobName of ["repository-gate", "web", "teamhub"] as const) {
      const steps = workflow.jobs[jobName].steps ?? [];
      const baseIndex = steps.findIndex(
        (step) =>
          step.if?.includes("needs.changes.outputs.base != ''") &&
          step.env?.CHANGES_BASE === "${{ needs.changes.outputs.base }}" &&
          step.run?.includes("BASE=$CHANGES_BASE") &&
          step.run?.includes('"$GITHUB_ENV"'),
      );
      const actionIndex = steps.findIndex(
        (step) =>
          step.uses === "./.github/actions/setup" ||
          step.uses === "./.github/actions/check",
      );
      expect(
        baseIndex,
        `${jobName} should propagate changes.outputs.base`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        actionIndex,
        `${jobName} should invoke setup or check action`,
      ).toBeGreaterThan(baseIndex);
    }

    expect(workflow.jobs.web["timeout-minutes"]).toBeGreaterThanOrEqual(35);
    expect(
      workflow.jobs.node_services["timeout-minutes"],
    ).toBeGreaterThanOrEqual(35);
  });
});
