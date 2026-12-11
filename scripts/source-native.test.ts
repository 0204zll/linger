import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  NATIVE_COMPUTER_PROJECTS,
  NATIVE_DEPENDENCY_STORE,
  NATIVE_SERVICE_PROJECTS,
  OFFLINE_DIRECTORY,
  planNativeCommand,
  PREBUILT_DIRECTORY,
  readOffline,
  readPrebuilt,
  teamhubBinary,
} from "./source-native.mjs";

describe("native source commands", () => {
  const repo = path.resolve("private", "source checkout");
  const tools = {
    node: "/private/node",
    pnpm: "/private/pnpm",
    go: "/private/go",
  };
  it("migrates with the existing Go entry and keeps compiler work bounded", () => {
    const plan = planNativeCommand("migrate", repo, tools);
    expect(plan).toMatchObject({
      command: tools.go,
      args: ["run", "./cmd/migrate"],
      cwd: path.join(repo, "apps/teamhub"),
      env: { GOMAXPROCS: "2", GOFLAGS: "-p=2 -buildvcs=false" },
    });
  });
  it("inherits stdin and never puts the owner password in argv", () => {
    expect(
      planNativeCommand("owner", repo, tools, {
        OWNER_EMAIL: "owner@test.local",
      }),
    ).toMatchObject({
      args: [
        "run",
        "./cmd/account",
        "create-owner",
        "--email",
        "owner@test.local",
        "--password-stdin",
      ],
    });
  });
  it("runs the desktop's prebuilt TeamHub commands instead of Go", () => {
    const binary = (name: string) => ({
      file: `/private/prebuilt/${name}.exe`,
      sha256: name.padEnd(64, "0"),
    });
    const prebuilt = {
      teamhub: binary("teamhub"),
      migrate: binary("migrate"),
      account: binary("account"),
    };
    const withBinaries = { ...tools, prebuilt };
    expect(planNativeCommand("migrate", repo, withBinaries)).toMatchObject({
      command: prebuilt.migrate.file,
      args: [],
      cwd: path.join(repo, "apps/teamhub"),
      verify: prebuilt.migrate.sha256,
    });
    expect(
      planNativeCommand("owner", repo, withBinaries, {
        OWNER_EMAIL: "owner@test.local",
      }),
    ).toMatchObject({
      command: prebuilt.account.file,
      args: ["create-owner", "--email", "owner@test.local", "--password-stdin"],
      verify: prebuilt.account.sha256,
    });
    const teamhub = planNativeCommand("teamhub", repo, withBinaries);
    expect(teamhub).toMatchObject({
      command: prebuilt.teamhub.file,
      args: [],
      env: { GIN_MODE: "release" },
      verify: prebuilt.teamhub.sha256,
    });
    expect(teamhub).not.toHaveProperty("run");
  });
  it("runs the desktop's built services instead of the development servers", () => {
    const offline = path.join(repo, OFFLINE_DIRECTORY);
    const withServices = { ...tools, offline };
    expect(
      planNativeCommand("node-services", repo, withServices),
    ).toMatchObject({
      command: tools.node,
      args: [
        "--conditions=linger-production",
        path.join(offline, "node-services/dist/supervisor.js"),
        "--compiled",
      ],
      // Relative settings such as AGENT_HOME stay outside the runtime.
      cwd: repo,
    });
    expect(planNativeCommand("web", repo, withServices)).toMatchObject({
      command: tools.node,
      args: [path.join(offline, "web/static-host.mjs")],
      cwd: path.join(offline, "web"),
    });
    for (const operation of ["node-services", "web"])
      expect(planNativeCommand(operation, repo, withServices).command).not.toBe(
        tools.pnpm,
      );
  });
  it("reads built services only for this computer", () => {
    const checkout = mkdtempSync(path.join(os.tmpdir(), "source-offline-"));
    try {
      expect(readOffline(checkout, "win32-x64")).toBeUndefined();
      const directory = path.join(checkout, OFFLINE_DIRECTORY);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, "files.json"),
        JSON.stringify({ schema: 1, target: "win32-x64", files: {} }),
      );
      expect(readOffline(checkout, "win32-x64")).toBe(directory);
      expect(readOffline(checkout, "linux-x64")).toBeUndefined();
      // The layout of another desktop release.
      writeFileSync(
        path.join(directory, "files.json"),
        JSON.stringify({ target: "win32-x64", files: {} }),
      );
      expect(readOffline(checkout, "win32-x64")).toBeUndefined();
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
  it("reads prebuilt commands only for this computer", () => {
    const checkout = mkdtempSync(path.join(os.tmpdir(), "source-prebuilt-"));
    try {
      expect(readPrebuilt(checkout, "win32-x64")).toBeUndefined();
      const directory = path.join(checkout, PREBUILT_DIRECTORY);
      mkdirSync(directory, { recursive: true });
      const manifest = (file: string) =>
        writeFileSync(
          path.join(directory, "manifest.json"),
          JSON.stringify({
            target: "win32-x64",
            binaries: { teamhub: { file, sha256: "a".repeat(64) } },
          }),
        );
      manifest("teamhub.exe");
      expect(readPrebuilt(checkout, "win32-x64")).toEqual({
        teamhub: {
          file: path.join(directory, "teamhub.exe"),
          sha256: "a".repeat(64),
        },
      });
      expect(readPrebuilt(checkout, "linux-x64")).toBeUndefined();
      manifest("../teamhub.exe");
      expect(() => readPrebuilt(checkout, "win32-x64")).toThrow(
        "Invalid prebuilt TeamHub file",
      );
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
  it("uses the existing watchers and release builder with no container preparation", () => {
    expect(planNativeCommand("teamhub", repo, tools)).toMatchObject({
      command: tools.go,
      args: ["build", "-o", teamhubBinary(repo), "./cmd/teamhub"],
      cwd: path.join(repo, "apps/teamhub"),
      env: { GIN_MODE: "release" },
      run: teamhubBinary(repo),
    });
    expect(planNativeCommand("node-services", repo, tools)).toMatchObject({
      command: tools.pnpm,
      cwd: repo,
      args: [
        "exec",
        "tsx",
        "watch",
        "--include",
        "apps/node-services/src/**/*",
        "--include",
        "packages/**/*.ts",
        "--include",
        "contracts/generated/typescript/src/**/*.ts",
        "apps/node-services/scripts/dev-supervisor.ts",
      ],
    });
    expect(planNativeCommand("web", repo, tools).args).toEqual([
      "--filter",
      "@linger/web",
      "dev",
    ]);
    expect(
      planNativeCommand("computer-release", repo, tools, {
        COMPUTER_RELEASE_DIR: "/private/release",
      }).args,
    ).toEqual([
      path.join(repo, "scripts/prepare-local-computer-release.mjs"),
      "--targets",
      `${process.platform}-${process.arch}`,
      "--output",
      "/private/release",
    ]);
    for (const op of [
      "prepare",
      "prepare-computer",
      "migrate",
      "owner",
      "computer-release",
      "teamhub",
      "node-services",
      "web",
    ])
      expect(JSON.stringify(planNativeCommand(op, repo, tools))).not.toContain(
        "docker",
      );
  });
  it("installs only the projects the native services run, patiently", () => {
    const flags = [
      "--frozen-lockfile",
      "--trust-lockfile",
      "--prefer-offline",
      "--reporter",
      "append-only",
      "--fetch-timeout",
      "1800000",
      "--fetch-retries",
      "5",
      "--fetch-retry-mintimeout",
      "10000",
      "--fetch-retry-maxtimeout",
      "120000",
    ];
    expect(planNativeCommand("prepare", repo, tools)).toMatchObject({
      command: tools.pnpm,
      cwd: repo,
      args: [
        "install",
        "--filter",
        "@linger/node-services...",
        "--filter",
        "@linger/web...",
        ...flags,
      ],
    });
    expect(planNativeCommand("prepare-computer", repo, tools).args).toEqual([
      "install",
      "--filter",
      "@linger/computer...",
      "--filter",
      "@linger/teamhub-cli...",
      ...flags,
    ]);
  });
  it("covers every project whose code a native operation runs", () => {
    const name = (directory: string) =>
      JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"))
        .name;
    const checkout = ".";
    const nodeServices = planNativeCommand("node-services", checkout, tools);
    expect(NATIVE_SERVICE_PROJECTS).toContain(
      name(path.dirname(path.dirname(nodeServices.args.at(-1)!))),
    );
    expect(NATIVE_SERVICE_PROJECTS).toContain(
      planNativeCommand("web", checkout, tools).args[1],
    );
    const release = readFileSync(
      "scripts/prepare-local-computer-release.mjs",
      "utf8",
    );
    for (const directory of ["apps/computer", "apps/teamhub-cli"]) {
      expect(release).toContain(directory);
      expect(NATIVE_COMPUTER_PROJECTS).toContain(name(directory));
    }
  });
  it("installs offline from a bundled dependency store", () => {
    const checkout = mkdtempSync(
      path.join(os.tmpdir(), "source-native-store-"),
    );
    try {
      expect(planNativeCommand("prepare", checkout, tools).args).not.toContain(
        "--store-dir",
      );
      mkdirSync(path.join(checkout, NATIVE_DEPENDENCY_STORE), {
        recursive: true,
      });
      expect(
        planNativeCommand("prepare", checkout, tools).args.slice(-2),
      ).toEqual(["--store-dir", path.join(checkout, NATIVE_DEPENDENCY_STORE)]);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
  it("rejects unknown operations", () =>
    expect(() => planNativeCommand("up", repo, tools)).toThrow(
      "Unknown native source operation",
    ));
});

function populateNativeCheckout(root: string) {
  mkdirSync(path.join(root, "scripts"));
  for (const name of [
    "source-native.mjs",
    "with-local-env.mjs",
    "replace-process.mjs",
    "env-inventory.json",
  ]) {
    copyFileSync(
      path.join(import.meta.dirname, name),
      path.join(root, "scripts", name),
    );
  }
  writeFileSync(path.join(root, ".env.example"), "");
}

function withNativeFixture(check: (root: string) => void) {
  const root = mkdtempSync(path.join(os.tmpdir(), "source native "));
  try {
    populateNativeCheckout(root);
    mkdirSync(path.join(root, "apps/teamhub"), { recursive: true });
    mkdirSync(path.join(root, "bin"));
    writeFileSync(path.join(root, "instance.env"), "");
    if (process.platform === "win32") {
      // Give each real .exe launcher the argv shape of the script it stands in for.
      writeFileSync(
        path.join(root, "load-tool.mjs"),
        `
import path from 'node:path';
const name = path.basename(process.execPath, '.exe');
if (name === 'go' || name === 'teamhub') {
  const args = process.argv.slice(1);
  if (args[0]) args[0] = path.basename(args[0]);
  const script = path.join(import.meta.dirname, name + '.mjs');
  process.argv = [process.execPath, script, ...args];
  await import('./' + name + '.mjs');
  process.exit(0);
}
`,
      );
    }
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

let windowsToolImage: string | undefined;
afterAll(() => {
  if (windowsToolImage)
    rmSync(windowsToolImage, { recursive: true, force: true });
});

function installFixtureTool(
  root: string,
  name: "go" | "teamhub",
  script: string,
  directory = path.join(root, "bin"),
) {
  if (process.platform !== "win32") {
    const file = path.join(directory, name);
    writeFileSync(file, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
    return file;
  }
  // Keep one immutable native launcher image and give every case its own names and scripts.
  if (!windowsToolImage) {
    windowsToolImage = mkdtempSync(
      path.join(os.tmpdir(), "source-native-image-"),
    );
    copyFileSync(process.execPath, path.join(windowsToolImage, "node.exe"));
  }
  const file = path.join(directory, name + ".exe");
  linkSync(path.join(windowsToolImage, "node.exe"), file);
  writeFileSync(path.join(root, name + ".mjs"), script);
  return file;
}

function launchNativeFixture(
  root: string,
  operation: "owner" | "teamhub",
  input?: string,
) {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(path|owner_email|node_options)$/i.test(name),
    ),
  );
  return spawnSync(
    process.execPath,
    [path.join(root, "scripts/source-native.mjs"), operation],
    {
      cwd: root,
      env: {
        ...environment,
        LOCAL_ENV_FILE: "instance.env",
        PATH: path.join(root, "bin"),
        ...(process.platform === "win32"
          ? {
              NODE_OPTIONS: `--import=${pathToFileURL(path.join(root, "load-tool.mjs")).href}`,
            }
          : {}),
      },
      input,
      encoding: "utf8",
    },
  );
}

it("merges the instance environment, preserves cwd and passes owner stdin to the existing CLI", () => {
  withNativeFixture((root) => {
    const record = path.join(root, "result.json");
    writeFileSync(
      path.join(root, "instance.env"),
      "OWNER_EMAIL=from-instance@example.test\n",
    );
    installFixtureTool(
      root,
      "go",
      `import {readFileSync,writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(record)}, JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),input:readFileSync(0,'utf8'),jobs:process.env.GOMAXPROCS}));`,
    );
    const result = launchNativeFixture(root, "owner", "private-password");
    if (result.status !== 0) throw new Error(result.stderr);
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
      args: [
        "run",
        "./cmd/account",
        "create-owner",
        "--email",
        "from-instance@example.test",
        "--password-stdin",
      ],
      cwd: path.join(root, "apps/teamhub"),
      input: "private-password",
      jobs: "2",
    });
    expect(result.stdout + result.stderr).not.toContain("private-password");
    expect(result.stderr).not.toContain(
      "sets names no service reads: OWNER_EMAIL",
    );
  });
});

it("names the TeamHub binary so Windows can run it", () => {
  expect(teamhubBinary("/repo", "win32")).toBe(
    path.join("/repo", ".simplexai-runtime/teamhub", "teamhub.exe"),
  );
  expect(teamhubBinary("/repo", "linux")).toBe(
    path.join("/repo", ".simplexai-runtime/teamhub", "teamhub"),
  );
});

describe("native TeamHub", () => {
  function recordTeamHub(record: string) {
    return `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(record)}, JSON.stringify({cwd:process.cwd(),mode:process.env.GIN_MODE}));`;
  }

  function prebuild(root: string, record: string, tamper = false) {
    const directory = path.join(root, PREBUILT_DIRECTORY);
    mkdirSync(directory, { recursive: true });
    const executable = installFixtureTool(
      root,
      "teamhub",
      recordTeamHub(record),
      directory,
    );
    const sha256 = createHash("sha256")
      .update(tamper ? "tampered" : readFileSync(executable))
      .digest("hex");
    writeFileSync(
      path.join(directory, "manifest.json"),
      JSON.stringify({
        target: `${process.platform}-${process.arch}`,
        binaries: { teamhub: { file: path.basename(executable), sha256 } },
      }),
    );
    return executable;
  }

  it("runs the prebuilt TeamHub without Go", () => {
    withNativeFixture((root) => {
      const record = path.join(root, "ran.json");
      prebuild(root, record);
      installFixtureTool(
        root,
        "go",
        `console.error("go must not run"); process.exit(3);`,
      );
      const result = launchNativeFixture(root, "teamhub");
      if (result.status !== 0) throw new Error(result.stderr);
      expect(result.stdout).not.toContain("building...");
      expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
        cwd: path.join(root, "apps/teamhub"),
        mode: "release",
      });
    });
  });

  it("refuses a prebuilt TeamHub that no longer matches its manifest", () => {
    withNativeFixture((root) => {
      const executable = prebuild(
        root,
        path.join(root, "never-written.json"),
        true,
      );
      installFixtureTool(root, "go", "process.exit(3);");
      const result = launchNativeFixture(root, "teamhub");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        `${path.basename(executable)} does not match its manifest`,
      );
    });
  });

  it("builds once and runs the binary in place of a watcher", () => {
    withNativeFixture((root) => {
      const ran = path.join(root, "ran.json");
      const built = path.join(root, "built.json");
      const executable = installFixtureTool(
        root,
        "teamhub",
        recordTeamHub(ran),
      );
      installFixtureTool(
        root,
        "go",
        `import {linkSync,writeFileSync} from 'node:fs';
const args = process.argv.slice(2);
linkSync(${JSON.stringify(executable)}, args[args.indexOf('-o') + 1]);
writeFileSync(${JSON.stringify(built)}, JSON.stringify(args));`,
      );
      const result = launchNativeFixture(root, "teamhub");
      if (result.status !== 0) throw new Error(result.stderr);
      expect(result.stdout).toContain("building...");
      expect(JSON.parse(readFileSync(built, "utf8"))).toEqual([
        "build",
        "-o",
        teamhubBinary(root),
        "./cmd/teamhub",
      ]);
      expect(JSON.parse(readFileSync(ran, "utf8"))).toEqual({
        cwd: path.join(root, "apps/teamhub"),
        mode: "release",
      });
    });
  });

  it("logs a failed build the way the installer reads it", () => {
    withNativeFixture((root) => {
      installFixtureTool(
        root,
        "go",
        `console.error("internal/artifact/storage.go:276:17: undefined: unix.Statfs_t"); process.exit(2);`,
      );
      const result = launchNativeFixture(root, "teamhub");
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("building...");
      expect(result.stderr).toContain(
        "internal/artifact/storage.go:276:17: undefined: unix.Statfs_t\nfailed to build, error: exit status 2",
      );
    });
  });
});

describe("native source launcher", () => {
  // Windows cannot replace a process, so a launcher between the installer and
  // the service would stay resident; the environment merges in this process.
  it("merges the checkout's environment itself and starts the service directly", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "source-native-launch-"));
    try {
      populateNativeCheckout(root);
      writeFileSync(
        path.join(root, "scripts/local-defaults.env"),
        "PORT=1\nHOST=0.0.0.0\n",
      );
      writeFileSync(path.join(root, "native.env"), "PORT=4321\n");
      // A web server that prints what it was started with.
      const offline = path.join(root, OFFLINE_DIRECTORY);
      mkdirSync(path.join(offline, "web"), { recursive: true });
      writeFileSync(
        path.join(offline, "web/static-host.mjs"),
        "console.log(JSON.stringify({ port: process.env.PORT, host: process.env.HOST }));",
      );
      writeFileSync(
        path.join(offline, "files.json"),
        JSON.stringify({
          schema: 1,
          target: `${process.platform}-${process.arch}`,
        }),
      );
      const plan = spawnSync(
        process.execPath,
        [path.join(root, "scripts/source-native.mjs"), "web"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            LOCAL_ENV_FILE: "native.env",
            HOST: "127.0.0.1",
          },
        },
      );
      expect(plan.stderr).toBe("");
      expect(JSON.parse(plan.stdout)).toMatchObject({
        port: "4321",
        host: "127.0.0.1",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
