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
      "apps/computer/local-daemon/internal/linger/localtools/mac_cg_query_darwin.swift",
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
      "apps/desktop/scripts/build-daemon.mjs",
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
    "teamhub-launcher-go": [
      "apps/computer/local-daemon/cmd/linger-teamhub-launcher/main.go",
      "apps/computer/local-daemon/internal/platform/privatefs/privatefs.go",
      "apps/computer/local-daemon/internal/platform/winprocess/process_windows.go",
      "apps/computer/local-daemon/go.mod",
      "apps/computer/local-daemon/go.sum",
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
      [
        ...nodeKeys,
        "teamhub",
        "computer-go",
        "teamhub-launcher-go",
        "teamhub-migrations",
      ].sort(),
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

  it("decouples desktop from general local-daemon changes while keeping Swift and build-daemon coverage", () => {
    expect(
      ci(["apps/computer/local-daemon/internal/daemon/daemon.go"]),
    ).toMatchObject({
      "computer-go": "true",
      desktop: "false",
      "teamhub-launcher-go": "false",
    });
    expect(
      ci([
        "apps/computer/local-daemon/internal/linger/localtools/mac_cg_query_darwin.swift",
      ]),
    ).toMatchObject({
      "computer-go": "true",
      desktop: "true",
    });
    expect(ci(["apps/desktop/scripts/build-daemon.mjs"])).toMatchObject({
      "computer-go": "true",
      desktop: "true",
    });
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
      "check-windows-console-spawns",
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
      "check-windows-console-spawns",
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
      "check-windows-console-spawns",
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
      "check-windows-console-spawns",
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

  it("keeps script-tested app and package files on check-scripts-fast while routing other app sources to check-windows-console-spawns", () => {
    for (const file of [
      "apps/node-services/scripts/dev-supervisor.ts",
      "apps/node-services/scripts/generate-feature-catalog.ts",
      "apps/node-services/src/teamhub-health.ts",
      "apps/node-services/src/teamhub-base-url.ts",
      "packages/local-installation/src/localmodels-active.ts",
    ]) {
      expect(local([file]), file).toContain("check-scripts-fast");
    }

    const otherAppFile =
      "apps/node-services/src/agent/agent-features/compose.ts";
    expect(local([otherAppFile])).toContain("check-windows-console-spawns");
    expect(local([otherAppFile])).not.toContain("check-scripts-fast");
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

  it("routes pure runner-gateway changes to contracts, node-services, computer-go, and teamhub", () => {
    const files = [
      "contracts/runner-gateway/envelope.schema.json",
      "contracts/generated/typescript/src/generated/runner-gateway/types.ts",
      "contracts/generated/go/runnergateway/wire.gen.go",
    ];
    expect(selectedCiKeys(files)).toEqual([
      "computer-go",
      "contracts",
      "node-services",
      "teamhub",
    ]);
    expect(ci(files)).toMatchObject({
      desktop: "false",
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
      desktop: "false",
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
        `check-desktop no longer compiles local-daemon for contracts-go/${pkg}`,
      ).not.toContain("check-desktop");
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

  function stripGoComments(source: string): string {
    return source.replace(
      /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
      (token) => (token.startsWith("/") ? "" : token),
    );
  }

  function extractGoImportPaths(source: string): string[] {
    const withoutComments = stripGoComments(source);
    const imports: string[] = [];
    for (const match of withoutComments.matchAll(
      /(?:^|\n)\s*import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/g,
    )) {
      if (match[1]) imports.push(match[1]);
    }
    for (const match of withoutComments.matchAll(
      /(?:^|\n)\s*import\s*\(([\s\S]*?)\)/g,
    )) {
      for (const spec of (match[1] ?? "").matchAll(/"([^"]+)"/g)) {
        if (spec[1]) imports.push(spec[1]);
      }
    }
    return imports;
  }

  function traceLocalGoPackages(
    startPackageDir: string,
    modulePath: string,
    moduleRootDir: string,
  ): { packages: Set<string>; externalRepoImports: Set<string> } {
    const repoModulePrefix = "github.com/simplexai-labs/linger/";
    const visited = new Set<string>();
    const externalRepoImports = new Set<string>();
    const pending = [startPackageDir];

    while (pending.length > 0) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const absoluteDir = path.join(repositoryRoot, current);
      for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".go") ||
          entry.name.endsWith("_test.go")
        ) {
          continue;
        }
        const text = readFileSync(path.join(absoluteDir, entry.name), "utf8");
        for (const importPath of extractGoImportPaths(text)) {
          if (!importPath.startsWith(repoModulePrefix)) continue;
          if (importPath === modulePath) {
            pending.push(moduleRootDir);
          } else if (importPath.startsWith(`${modulePath}/`)) {
            const sub = importPath.slice(modulePath.length + 1);
            pending.push(path.posix.join(moduleRootDir, sub));
          } else {
            externalRepoImports.add(importPath);
          }
        }
      }
    }
    return { packages: visited, externalRepoImports };
  }

  function extractHashFilesPatterns(keyExpression: string): string[] {
    const match = /hashFiles\(([^)]+)\)/.exec(keyExpression);
    expect(match, `expected hashFiles(...) in ${keyExpression}`).not.toBeNull();
    return Array.from(
      match![1]!.matchAll(/'([^']+)'|"([^"]+)"/g),
      (item) => item[1] ?? item[2] ?? "",
    ).filter(Boolean);
  }

  function hashFilesPatternsCoverPackage(
    pkgDir: string,
    patterns: string[],
  ): boolean {
    return patterns.some((pattern) => {
      if (pattern.endsWith("/**")) {
        const prefix = pattern.slice(0, -3);
        return pkgDir === prefix || pkgDir.startsWith(`${prefix}/`);
      }
      if (pattern.endsWith("/*")) {
        return pkgDir === pattern.slice(0, -2);
      }
      return false;
    });
  }

  it("extracts Go imports even when comments inside import blocks contain parentheses", () => {
    const sample = `
      package demo
      import (
        "fmt" // close paren ) in comment
        /* another ) in block comment */
        "github.com/simplexai-labs/linger/apps/teamhub/internal/config"
      )
    `;
    expect(extractGoImportPaths(sample)).toEqual([
      "fmt",
      "github.com/simplexai-labs/linger/apps/teamhub/internal/config",
    ]);
  });

  it("covers every transitive Go package imported by cmd/linger-teamhub-launcher in teamhub-launcher-go", () => {
    const traced = traceLocalGoPackages(
      "apps/computer/local-daemon/cmd/linger-teamhub-launcher",
      "github.com/simplexai-labs/linger/apps/computer/local-daemon",
      "apps/computer/local-daemon",
    );
    expect([...traced.externalRepoImports]).toEqual([]);
    expect(traced.packages.size).toBeGreaterThanOrEqual(3);
    for (const pkgDir of traced.packages) {
      expect(
        ci([`${pkgDir}/source.go`])["teamhub-launcher-go"],
        `${pkgDir} is imported by cmd/linger-teamhub-launcher`,
      ).toBe("true");
    }
  });

  it("keeps every transitive Go package imported by apps/teamhub/cmd/migrate inside the migrate-bin cache scope", () => {
    interface MigrateCacheStep {
      id?: string;
      with?: { key?: string };
    }
    const ciWorkflow = parse(
      readFileSync(
        path.join(repositoryRoot, ".github/workflows/ci.yml"),
        "utf8",
      ),
    ) as { jobs: { node_services: { steps?: MigrateCacheStep[] } } };
    const checkAction = parse(
      readFileSync(
        path.join(repositoryRoot, ".github/actions/check/action.yml"),
        "utf8",
      ),
    ) as { runs: { steps: MigrateCacheStep[] } };

    const ciKey =
      ciWorkflow.jobs.node_services.steps?.find(
        (step) => step.id === "migrate-bin",
      )?.with?.key ?? "";
    const checkKey =
      checkAction.runs.steps.find((step) => step.id === "migrate-bin")?.with
        ?.key ?? "";
    expect(ciKey).not.toBe("");
    expect(checkKey).toBe(ciKey);

    const patterns = extractHashFilesPatterns(ciKey);
    expect(patterns).toContain("apps/teamhub/go.mod");
    expect(patterns).toContain("apps/teamhub/go.sum");

    const traced = traceLocalGoPackages(
      "apps/teamhub/cmd/migrate",
      "github.com/simplexai-labs/linger/apps/teamhub",
      "apps/teamhub",
    );
    expect([...traced.externalRepoImports]).toEqual([]);
    expect(traced.packages.size).toBeGreaterThan(1);
    for (const pkgDir of traced.packages) {
      expect(
        hashFilesPatternsCoverPackage(pkgDir, patterns),
        `${pkgDir} is imported by apps/teamhub/cmd/migrate and must match migrate-bin hashFiles(${patterns.join(", ")})`,
      ).toBe(true);
    }
  });

  it("keeps check-windows-console-spawns paths aligned with scripts/windows-console-spawns.test.ts", () => {
    const testSource = readFileSync(
      path.join(repositoryRoot, "scripts/windows-console-spawns.test.ts"),
      "utf8",
    );
    const extractArray = (name: string): string[] => {
      const match = new RegExp(
        `const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`,
      ).exec(testSource);
      expect(match, `expected ${name} array`).not.toBeNull();
      return Array.from(
        match![1]!.matchAll(/["']([^"']+)["']/g),
        (item) => item[1]!,
      );
    };
    const roots = extractArray("roots");
    const scriptEntries = extractArray("scripts");
    expect(roots.length).toBeGreaterThan(0);
    expect(scriptEntries).toContain(
      "apps/node-services/scripts/dev-supervisor.ts",
    );

    for (const root of roots) {
      const selectedTargets = planChecks(
        [`${root}/example.ts`],
        workspace,
      ).selected.map((target) => target.target);
      expect(selectedTargets, `root ${root}`).toContain(
        "check-windows-console-spawns",
      );
    }
    for (const entry of scriptEntries) {
      const selectedTargets = planChecks([entry], workspace).selected.map(
        (target) => target.target,
      );
      if (entry.startsWith("scripts/")) {
        expect(selectedTargets, `script ${entry}`).toContain(
          "check-scripts-fast",
        );
      } else {
        expect(selectedTargets, `script ${entry}`).toContain(
          "check-windows-console-spawns",
        );
      }
    }
  });

  it("keeps the CI changes job fail-closed, cumulative on main pushes, and free of rename detection", () => {
    interface CiStep {
      env?: Record<string, string>;
      id?: string;
      if?: string;
      name?: string;
      run?: string;
      uses?: string;
      with?: Record<string, string | boolean>;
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
        teamhub_cli_windows: CiJob;
        web: CiJob;
      };
    }
    interface CompositeAction {
      runs: {
        steps: CiStep[];
      };
    }
    const workflow = parse(
      readFileSync(
        path.join(repositoryRoot, ".github/workflows/ci.yml"),
        "utf8",
      ),
    ) as CiWorkflow;
    const checkAction = parse(
      readFileSync(
        path.join(repositoryRoot, ".github/actions/check/action.yml"),
        "utf8",
      ),
    ) as CompositeAction;
    const desktopBuildAction = parse(
      readFileSync(
        path.join(repositoryRoot, ".github/actions/desktop-build/action.yml"),
        "utf8",
      ),
    ) as CompositeAction;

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
    expect(workflow.jobs.changes.outputs?.["teamhub-launcher-go"]).toBe(
      "${{ steps.filter.outputs['teamhub-launcher-go'] }}",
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

    // Desktop check no longer requires the Go toolchain, and desktop-build
    // falls back to computer-go's Go build cache instead of an orphaned
    // go-desktop-* prefix.
    const checkPlanStep = checkAction.runs.steps.find(
      (step) => step.id === "plan",
    );
    expect(checkPlanStep?.run).toMatch(
      /desktop[^;\n]*is_go=false node=true install=true/,
    );
    expect(checkPlanStep?.run).not.toMatch(/desktop[^;\n]*is_go=true/);
    const desktopBuildGoCache = desktopBuildAction.runs.steps.find(
      (step) => step.id === "gobuild",
    );
    expect(String(desktopBuildGoCache?.with?.["restore-keys"] ?? "")).toContain(
      "go-computer-go-${{ runner.os }}-",
    );
    expect(
      String(desktopBuildGoCache?.with?.["restore-keys"] ?? ""),
    ).not.toContain("go-desktop-");

    // teamhub_cli_windows is scoped to teamhub-launcher-go, skips Windows
    // node_modules caching in favor of setup-node's flat pnpm store +
    // pnpm-verified cache + filtered install, and restores Windows Go caches.
    const teamhubCliWindows = workflow.jobs.teamhub_cli_windows;
    expect(teamhubCliWindows.if).toContain(
      "needs.changes.outputs['teamhub-launcher-go'] == 'true'",
    );
    expect(teamhubCliWindows.if).not.toContain(
      "needs.changes.outputs['computer-go']",
    );
    const cliWindowsSetup = teamhubCliWindows.steps?.find(
      (step) => step.uses === "./.github/actions/setup",
    );
    expect(cliWindowsSetup?.with).toMatchObject({
      go: false,
      "cache-node-modules": false,
      "save-pnpm-verified": "${{ github.event_name == 'push' }}",
    });
    expect(
      String(cliWindowsSetup?.with?.["pnpm-filters"] ?? "")
        .trim()
        .split(/\s+/),
    ).toEqual([".", "@linger/teamhub-cli..."]);
    expect(
      teamhubCliWindows.steps?.some(
        (step) =>
          step.run?.includes("GOCACHE=$RUNNER_TEMP/go-build") &&
          step.run?.includes("GOMODCACHE=$RUNNER_TEMP/go-mod"),
      ),
    ).toBe(true);
    expect(
      teamhubCliWindows.steps?.some(
        (step) =>
          step.uses === "actions/cache/restore@v6" &&
          String(step.with?.key ?? "").startsWith("gomod-Windows-"),
      ),
    ).toBe(true);
    expect(
      teamhubCliWindows.steps?.some(
        (step) =>
          step.uses === "actions/cache/restore@v6" &&
          String(step.with?.key ?? "").startsWith("go-computer-go-windows-"),
      ),
    ).toBe(true);

    // Prebuilt cmd/migrate binary cache uses the exact same key (with zero
    // restore-keys) and static CGO_ENABLED=0 builds in node_services and
    // check (teamhub).
    const nodeServicesMigrateRestore = workflow.jobs.node_services.steps?.find(
      (step) => step.id === "migrate-bin",
    );
    const checkMigrateLookup = checkAction.runs.steps.find(
      (step) => step.id === "migrate-bin",
    );
    expect(nodeServicesMigrateRestore?.uses).toBe("actions/cache/restore@v6");
    expect(nodeServicesMigrateRestore?.with?.path).toBe(
      "~/.cache/linger-teamhub-migrate",
    );
    expect(nodeServicesMigrateRestore?.with?.["restore-keys"]).toBeUndefined();
    expect(String(nodeServicesMigrateRestore?.with?.key ?? "")).toMatch(
      /^teamhub-migrate-/,
    );
    expect(checkMigrateLookup?.uses).toBe("actions/cache/restore@v6");
    expect(checkMigrateLookup?.with?.["lookup-only"]).toBe(true);
    expect(checkMigrateLookup?.with?.path).toBe(
      nodeServicesMigrateRestore?.with?.path,
    );
    expect(checkMigrateLookup?.with?.key).toBe(
      nodeServicesMigrateRestore?.with?.key,
    );
    expect(checkMigrateLookup?.with?.["restore-keys"]).toBeUndefined();
    const nodeServicesSetup = workflow.jobs.node_services.steps?.find(
      (step) => step.uses === "./.github/actions/setup",
    );
    expect(nodeServicesSetup?.with?.go).toBe(
      "${{ steps.migrate-bin.outputs.cache-hit != 'true' }}",
    );
    expect(
      workflow.jobs.node_services.steps?.some((step) =>
        step.run?.includes(
          "CGO_ENABLED=0 go build -o ~/.cache/linger-teamhub-migrate/migrate ./cmd/migrate",
        ),
      ),
    ).toBe(true);
    expect(
      checkAction.runs.steps.some((step) =>
        step.run?.includes(
          "CGO_ENABLED=0 go build -o ~/.cache/linger-teamhub-migrate/migrate ./cmd/migrate",
        ),
      ),
    ).toBe(true);
    expect(
      workflow.jobs.node_services.steps?.some(
        (step) =>
          step.uses === "actions/cache/save@v6" &&
          step.with?.path === "~/.cache/linger-teamhub-migrate" &&
          step.if?.includes("github.event_name == 'push'") &&
          step.if?.includes("needs.changes.outputs.teamhub != 'true'"),
      ),
    ).toBe(true);
    expect(
      checkAction.runs.steps.some(
        (step) =>
          step.uses === "actions/cache/save@v6" &&
          step.with?.path === "~/.cache/linger-teamhub-migrate" &&
          step.if?.includes("github.event_name == 'push'") &&
          step.if?.includes("inputs.app == 'teamhub'"),
      ),
    ).toBe(true);

    // Incremental TypeScript caches for web and node-services.
    const tscWebRestore = workflow.jobs.web.steps?.find(
      (step) => step.id === "tsc-web",
    );
    expect(tscWebRestore?.uses).toBe("actions/cache/restore@v6");
    expect(tscWebRestore?.with?.path).toBe("apps/web/tsconfig.tsbuildinfo");
    expect(String(tscWebRestore?.with?.key ?? "")).toMatch(/^tsc-web-/);
    expect(String(tscWebRestore?.with?.["restore-keys"] ?? "")).toContain(
      "tsc-web-",
    );
    expect(
      workflow.jobs.web.steps?.some(
        (step) =>
          step.uses === "actions/cache/save@v6" &&
          step.with?.path === "apps/web/tsconfig.tsbuildinfo" &&
          step.if?.includes("success()") &&
          step.if?.includes("github.event_name == 'push'"),
      ),
    ).toBe(true);

    const tscNodeServicesRestore = workflow.jobs.node_services.steps?.find(
      (step) => step.id === "tsc-node-services",
    );
    expect(tscNodeServicesRestore?.uses).toBe("actions/cache/restore@v6");
    expect(tscNodeServicesRestore?.with?.path).toBe(
      "apps/node-services/tsconfig.tsbuildinfo",
    );
    expect(String(tscNodeServicesRestore?.with?.key ?? "")).toMatch(
      /^tsc-node-services-/,
    );
    expect(
      String(tscNodeServicesRestore?.with?.["restore-keys"] ?? ""),
    ).toContain("tsc-node-services-");
    expect(
      workflow.jobs.node_services.steps?.some(
        (step) =>
          step.uses === "actions/cache/save@v6" &&
          step.with?.path === "apps/node-services/tsconfig.tsbuildinfo" &&
          step.if?.includes("success()") &&
          step.if?.includes("github.event_name == 'push'") &&
          step.if?.includes("needs.changes.outputs['node-services'] == 'true'"),
      ),
    ).toBe(true);
  });
});
