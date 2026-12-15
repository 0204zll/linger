import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildWindowsProcessListScript,
  isDirectRun,
  parseWindowsCimProcesses,
  parseWindowsNetstatListeners,
  redactObject,
  snapshotHostProcesses,
} from "../.agents/skills/verify-linger/scripts/host-helpers.mjs";
import {
  compareSemver,
  detectOldPathProcesses,
  evaluateUpgradeCheckpoint,
  isDefaultUserHome,
  parseSha256Sums,
  resolveDefaultInstallerEntry,
  verifyArtifactDigest,
} from "../.agents/skills/verify-linger/scripts/verify-desktop-upgrade.mjs";
import {
  classifyListenerExposure,
  inspectDiagnosticsZip,
  isForbiddenDiagnosticEntry,
  isLoopbackAddress,
  readZipEntries,
  scanDirectoryForCanaries,
  shouldScanHomeFileForCanaries,
} from "../.agents/skills/verify-linger/scripts/verify-local-client.mjs";
import {
  resolveEvidenceBase,
  runSelfTest,
  startFaultProxy,
  verifySha256,
} from "../.agents/skills/verify-linger/scripts/verify-network-faults.mjs";
import { selectSupervisedServiceChild } from "../.agents/skills/verify-linger/scripts/verify-sleep-quit.mjs";
import {
  ALL_TEST_MAP_CASE_IDS,
  buildWindowsPrivateAclScript,
  evaluateBreakpointResume,
  evaluateWindowsPrivateAcl,
  filterCasesForPlatform,
  formatBaselineReportMarkdown,
  inspectPartialFiles,
  inspectSandboxState,
  inspectSealedKit,
  resolveSandboxPaths,
  safeRemoveSandbox,
  selectBestCudaGpu,
  startMockByokServer,
  statPrivateFileOnly,
  sumPartRangesBytes,
  TEST_MAP_CASES,
} from "../.agents/skills/verify-linger/scripts/verify-models-setup-live.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..");
const skillsScriptDir = path.join(
  repoRoot,
  ".agents",
  "skills",
  "verify-linger",
  "scripts",
);

it.each(["VERIFY_VOICE", "VERIFY_MODELS_SETUP"])(
  "isolates %s servers from inherited speech keys",
  async (flag) => {
    vi.resetModules();
    vi.stubEnv("PLAYWRIGHT_SKIP_WEB_SERVER", undefined);
    vi.stubEnv("TEST_DATABASE_URL", undefined);
    vi.stubEnv("VERIFY_LINGER_EVIDENCE", tmpdir());
    vi.stubEnv(flag, "1");
    vi.stubEnv("OPENAI_LIVE_API_KEY", "inherited-test-value");
    try {
      const { default: config } =
        await import("../.agents/skills/verify-linger/playwright.config.js");
      const servers = Array.isArray(config.webServer) ? config.webServer : [];
      expect(servers.length).toBeGreaterThan(0);
      for (const server of servers)
        expect(server.env).toMatchObject({
          SONIOX_API_KEY: "",
          XAI_API_KEY: "",
          OPENAI_LIVE_API_KEY: "",
        });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  },
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface ZipFixtureEntry {
  readonly name: string;
  readonly content: string | Buffer;
  readonly method?: 0 | 8;
  readonly dataDescriptor?: boolean;
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries: readonly ZipFixtureEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const method = entry.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = crc32(raw);
    const useDescriptor = Boolean(entry.dataDescriptor);
    const flags = useDescriptor ? 0x0008 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(useDescriptor ? 0 : checksum, 14);
    lfh.writeUInt32LE(useDescriptor ? 0 : compressed.length, 18);
    lfh.writeUInt32LE(useDescriptor ? 0 : raw.length, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28);

    const descriptor = useDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (useDescriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(compressed.length, 8);
      descriptor.writeUInt32LE(raw.length, 12);
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(checksum, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);

    localChunks.push(lfh, nameBytes, compressed, descriptor);
    centralChunks.push(cd, nameBytes);
    offset +=
      lfh.length + nameBytes.length + compressed.length + descriptor.length;
  }

  const centralBuffer = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuffer, eocd]);
}

describe("verify-desktop-upgrade helpers", () => {
  it("parses SHA256SUMS.txt with double-space and binary-star lines, ignoring blanks and comments", () => {
    const hashA = "a".repeat(64);
    const hashB = "B".repeat(64);
    const sums = parseSha256Sums(
      [
        "# Release checksums",
        "",
        `${hashA}  Linger-0.16.33-macos-arm64.dmg`,
        `${hashB} *Linger-0.16.33-windows-x64-setup.exe`,
        "   ",
      ].join("\n"),
    );
    expect(sums.get("Linger-0.16.33-macos-arm64.dmg")).toBe(hashA);
    expect(sums.get("Linger-0.16.33-windows-x64-setup.exe")).toBe(
      "b".repeat(64),
    );
    expect(sums.size).toBe(2);
    expect(() => parseSha256Sums("not-a-valid-line")).toThrow();
  });

  it("verifies valid and tampered artifact digests", async () => {
    const dir = makeTempDir("linger-digest-");
    const artifact = path.join(dir, "Linger.dmg");
    const payload = Buffer.from("deterministic-release-artifact-bytes");
    writeFileSync(artifact, payload);
    const expected = createHash("sha256").update(payload).digest("hex");

    const okResult = await verifyArtifactDigest(artifact, expected);
    expect(okResult).toEqual({ ok: true, actual: expected, expected });

    writeFileSync(artifact, Buffer.from("tampered-release-artifact-bytes"));
    const badResult = await verifyArtifactDigest(artifact, expected);
    expect(badResult.ok).toBe(false);
    expect(badResult.expected).toBe(expected);
    expect(badResult.actual).not.toBe(expected);
  });

  it("compares SemVer versions including prereleases accurately", () => {
    expect(compareSemver("0.16.33-rc.1", "0.16.33")).toBeLessThan(0);
    expect(compareSemver("0.16.32", "0.16.33-rc.1")).toBeLessThan(0);
    expect(compareSemver("0.16.33-rc.2", "0.16.33-rc.10")).toBeLessThan(0);
    expect(compareSemver("0.16.33", "0.16.33")).toBe(0);
    expect(compareSemver("v0.17.0", "0.16.33")).toBeGreaterThan(0);
  });

  it("detects processes still running from old source or changed app path on POSIX and Windows", () => {
    const posixProcs = [
      {
        pid: 101,
        ppid: 1,
        cmd: "/home/u/.simplexai/sources/0.16.32/apps/teamhub/teamhub",
      },
      {
        pid: 102,
        ppid: 1,
        cmd: "/home/u/.simplexai/sources/0.16.32-next/apps/teamhub/teamhub",
      },
      { pid: 103, ppid: 1, cmd: "/opt/linger-old/linger --flag" },
      { pid: 104, ppid: 1, cmd: "/opt/linger-new/linger --flag" },
    ];
    const leakedPosix = detectOldPathProcesses(posixProcs, {
      oldAppExe: "/opt/linger-old/linger",
      newAppExe: "/opt/linger-new/linger",
      oldSourceDir: "/home/u/.simplexai/sources/0.16.32",
      platform: "linux",
    });
    expect(leakedPosix.map((p) => p.pid)).toEqual([101, 103]);

    // When appExe did not change (in-place upgrade), only oldSourceDir matches.
    const inPlacePosix = detectOldPathProcesses(posixProcs, {
      oldAppExe: "/opt/linger-new/linger",
      newAppExe: "/opt/linger-new/linger",
      oldSourceDir: "/home/u/.simplexai/sources/0.16.32",
      platform: "linux",
    });
    expect(inPlacePosix.map((p) => p.pid)).toEqual([101]);

    // Case-insensitive & slash-normalized matching on Windows.
    const winProcs = [
      {
        pid: 201,
        ppid: 4,
        cmd: '"C:\\USERS\\ALICE\\.SIMPLEXAI\\SOURCES\\0.16.32\\bin\\teamhub.exe" --serve',
      },
      {
        pid: 202,
        ppid: 4,
        cmd: '"C:\\Users\\alice\\.simplexai\\sources\\0.16.33\\bin\\teamhub.exe" --serve',
      },
    ];
    const leakedWin = detectOldPathProcesses(winProcs, {
      oldAppExe:
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
      newAppExe:
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
      oldSourceDir: "C:\\Users\\alice\\.simplexai\\sources\\0.16.32",
      platform: "win32",
    });
    expect(leakedWin.map((p) => p.pid)).toEqual([201]);
  });

  it("identifies default user homes (.simplexai and .linger) safely", () => {
    expect(isDefaultUserHome("/Users/dev/.simplexai", "/Users/dev")).toBe(true);
    expect(isDefaultUserHome("/Users/dev/.linger/", "/Users/dev")).toBe(true);
    expect(isDefaultUserHome("/private/tmp/isolated-home", "/Users/dev")).toBe(
      false,
    );
    expect(
      isDefaultUserHome("C:\\Users\\Alice\\.SIMPLEXAI", "C:\\Users\\alice"),
    ).toBe(true);
    expect(isDefaultUserHome("D:\\disposable\\home", "C:\\Users\\alice")).toBe(
      false,
    );
  });

  it("evaluates upgrade checkpoints cleanly and catches every regression class", () => {
    const baseline = {
      version: "0.16.32",
      sourceDir: "/home/u/.simplexai/sources/0.16.32",
      appExe: "/opt/linger/linger",
      localModelPortsCount: 2,
      usesLocalModels: true,
      computer: { computer_id: "comp_123", status: "online" },
    };

    const cleanCurrent = {
      version: "0.16.33",
      sourceDir: "/home/u/.simplexai/sources/0.16.33",
      appExe: "/opt/linger/linger",
      mainCount: 1,
      daemonCount: 1,
      localModelPortsCount: 2,
      piDefaultModel: "bifrost/qwen3",
      processes: [
        {
          pid: 500,
          ppid: 1,
          cmd: "/home/u/.simplexai/sources/0.16.33/apps/teamhub/teamhub",
        },
      ],
      computer: { computer_id: "comp_123", status: "online" },
      baselineMessageReadable: true,
      baselineDocumentReadable: true,
      journeyOutcome: "verified",
    };

    const pass = evaluateUpgradeCheckpoint({
      phase: "upgrade",
      baseline,
      current: cleanCurrent,
      toVersion: "0.16.33",
      platform: "linux",
    });
    expect(pass.passed).toBe(true);
    expect(pass.checks).toHaveLength(8);
    expect(pass.checks.every((c) => c.ok)).toBe(true);

    // Unchanged sourceDir fails.
    expect(
      evaluateUpgradeCheckpoint({
        phase: "upgrade",
        baseline,
        current: { ...cleanCurrent, sourceDir: baseline.sourceDir },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);

    // Version downgrade fails.
    expect(
      evaluateUpgradeCheckpoint({
        phase: "upgrade",
        baseline,
        current: { ...cleanCurrent, version: "0.16.31" },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);

    // Old-path process leak fails.
    expect(
      evaluateUpgradeCheckpoint({
        phase: "upgrade",
        baseline,
        current: {
          ...cleanCurrent,
          processes: [
            {
              pid: 499,
              ppid: 1,
              cmd: "/home/u/.simplexai/sources/0.16.32/apps/teamhub/teamhub",
            },
          ],
        },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);

    // computer_id drift fails.
    expect(
      evaluateUpgradeCheckpoint({
        phase: "upgrade",
        baseline,
        current: {
          ...cleanCurrent,
          computer: { computer_id: "comp_999", status: "online" },
        },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);

    // Missing baseline message or Document fails.
    expect(
      evaluateUpgradeCheckpoint({
        phase: "upgrade",
        baseline,
        current: { ...cleanCurrent, baselineMessageReadable: false },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);
    expect(
      evaluateUpgradeCheckpoint({
        phase: "upgrade",
        baseline,
        current: { ...cleanCurrent, baselineDocumentReadable: false },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);

    // Windows magpie.exe leak and magpie/ Pi default fail unless allowLegacyMagpie is true.
    const magpieState = {
      ...cleanCurrent,
      piDefaultModel: "magpie/qwen3",
      processes: [
        ...cleanCurrent.processes,
        {
          pid: 777,
          ppid: 1,
          cmd: "C:\\Users\\u\\.simplexai\\magpie.exe serve",
        },
      ],
    };
    expect(
      evaluateUpgradeCheckpoint({
        phase: "quit-reopen",
        baseline,
        current: magpieState,
        toVersion: "0.16.33",
        platform: "win32",
        allowLegacyMagpie: false,
      }).passed,
    ).toBe(false);
    expect(
      evaluateUpgradeCheckpoint({
        phase: "quit-reopen",
        baseline,
        current: magpieState,
        toVersion: "0.16.33",
        platform: "win32",
        allowLegacyMagpie: true,
      }).passed,
    ).toBe(true);

    // Aborted room-journey fails.
    expect(
      evaluateUpgradeCheckpoint({
        phase: "cold-restart",
        baseline,
        current: { ...cleanCurrent, journeyOutcome: "aborted" },
        toVersion: "0.16.33",
        platform: "linux",
      }).passed,
    ).toBe(false);
  });

  it("resolves packaged app/dist/installer/installer.js ahead of legacy and checkout fallback paths", () => {
    const macAppExe = "/Applications/Linger.app/Contents/MacOS/Linger";
    const macCurrent = path.resolve(
      path.dirname(macAppExe),
      "../Resources/app/dist/installer/installer.js",
    );
    const macLegacy = path.resolve(
      path.dirname(macAppExe),
      "../Resources/installer/installer.js",
    );
    expect(
      resolveDefaultInstallerEntry(macAppExe, {
        exists: (candidate) =>
          candidate === macCurrent || candidate === macLegacy,
        rootDir: "/repo",
      }),
    ).toBe(macCurrent);
    expect(
      resolveDefaultInstallerEntry(macAppExe, {
        exists: (candidate) => candidate === macLegacy,
        rootDir: "/repo",
      }),
    ).toBe(macLegacy);

    const linuxExe = "/opt/linger/linger";
    const linuxCurrent = path.resolve(
      path.dirname(linuxExe),
      "resources/app/dist/installer/installer.js",
    );
    expect(
      resolveDefaultInstallerEntry(linuxExe, {
        exists: (candidate) => candidate === linuxCurrent,
        rootDir: "/repo",
      }),
    ).toBe(linuxCurrent);

    expect(
      resolveDefaultInstallerEntry(linuxExe, {
        exists: () => false,
        rootDir: "/repo",
      }),
    ).toBe(
      path.join("/repo", "apps", "linger-installer", "dist", "installer.js"),
    );
  });
});

describe("verify-sleep-quit helpers", () => {
  it("selects a direct supervised teamhub/node-services child and never selects supervisor or postgres", () => {
    const services = [
      {
        pid: 10,
        ppid: 1,
        cmd: "node /home/u/.simplexai/installer/native-process-worker.mjs --service postgres",
      },
      {
        pid: 11,
        ppid: 10,
        cmd: "/home/u/.simplexai/runtime/postgres/bin/postgres -D /home/u/.simplexai/instances/desktop/postgres-data",
      },
      {
        pid: 20,
        ppid: 1,
        cmd: "node /home/u/.simplexai/installer/native-process-worker.mjs --service teamhub",
      },
      {
        pid: 21,
        ppid: 20,
        cmd: "/home/u/.simplexai/sources/0.16.33/apps/teamhub/teamhub --port 8080",
      },
      {
        pid: 22,
        ppid: 21,
        cmd: "/home/u/.simplexai/sources/0.16.33/apps/teamhub/helper-child",
      },
      {
        pid: 30,
        ppid: 1,
        cmd: "node /home/u/.simplexai/installer/native-process-worker.mjs --service node-services",
      },
      {
        pid: 31,
        ppid: 30,
        cmd: "node /home/u/.simplexai/sources/0.16.33/apps/node-services/dist/index.js",
      },
    ];

    const picked = selectSupervisedServiceChild(services);
    expect(picked?.pid).toBe(21);

    // Explicitly targeting node-services skips teamhub and selects PID 31.
    const pickedNode = selectSupervisedServiceChild(services, [
      "node-services",
    ]);
    expect(pickedNode?.pid).toBe(31);

    // Even if only postgres and workers exist (or caller asks for postgres), never select them.
    const onlyPostgres = [services[0], services[1], services[2]];
    expect(
      selectSupervisedServiceChild(onlyPostgres, ["postgres", "teamhub"]),
    ).toBeUndefined();

    // Grandchild whose ppid is not a worker PID is never selected.
    const onlyGrandchild = [services[2], services[4]];
    expect(
      selectSupervisedServiceChild(onlyGrandchild, ["helper-child", "teamhub"]),
    ).toBeUndefined();

    // Case-insensitive matching on Windows paths.
    const winServices = [
      {
        pid: 40,
        ppid: 4,
        cmd: '"C:\\Program Files\\Node\\node.exe" native-process-worker.mjs',
      },
      {
        pid: 41,
        ppid: 40,
        cmd: '"C:\\Users\\u\\.simplexai\\bin\\TEAMHUB.EXE" --serve',
      },
    ];
    expect(selectSupervisedServiceChild(winServices)?.pid).toBe(41);
  });
});

describe("verify-network-faults self-test and control API", () => {
  it("runs all 6 deterministic proofs and writes private 0600 evidence", async () => {
    const evidenceBase = makeTempDir("linger-net-faults-");
    const result = await runSelfTest({ evidenceBase });
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("passed");
    expect(result.checks.map((c) => c.name)).toEqual([
      "offline-vs-loopback",
      "mid-stream-drop",
      "transient-flap",
      "rate-limit-vs-5xx-vs-timeout",
      "download-range-resume",
      "corrupt-sha256-rejected",
    ]);
    expect(result.checks.every((c) => c.passed)).toBe(true);

    const proofFile = path.join(result.evidenceDir, "proof.json");
    const logFile = path.join(result.evidenceDir, "run.log");
    const exitFile = path.join(result.evidenceDir, "exit-code.txt");
    expect(readFileSync(exitFile, "utf8").trim()).toBe("0");
    expect(JSON.parse(readFileSync(proofFile, "utf8")).status).toBe("passed");
    expect(readFileSync(logFile, "utf8")).toContain(
      "[PASS] download-range-resume",
    );

    if (process.platform !== "win32") {
      expect(statSync(result.evidenceDir).mode & 0o777).toBe(0o700);
      expect(statSync(proofFile).mode & 0o777).toBe(0o600);
      expect(statSync(logFile).mode & 0o777).toBe(0o600);
      expect(statSync(exitFile).mode & 0o777).toBe(0o600);
    }
  }, 15_000);

  it("enforces Bearer auth, rejects invalid fault modes, reports stats, and shuts down cleanly", async () => {
    const proxy = await startFaultProxy();
    try {
      const noAuth = await fetch(`${proxy.controlUrl}/stats`);
      expect(noAuth.status).toBe(401);

      const badAuth = await fetch(`${proxy.controlUrl}/stats`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(badAuth.status).toBe(401);

      const invalidMode = await fetch(`${proxy.controlUrl}/fault`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode: "not_a_real_mode" }),
      });
      expect(invalidMode.status).toBe(400);

      const statsRes = await fetch(`${proxy.controlUrl}/stats`, {
        headers: { Authorization: `Bearer ${proxy.token}` },
      });
      expect(statsRes.status).toBe(200);
      const statsBody = (await statsRes.json()) as {
        fault: { mode: string };
        stats: { requests: number };
      };
      expect(statsBody.fault.mode).toBe("pass");
      expect(statsBody.stats.requests).toBe(0);

      const shutdownRes = await fetch(`${proxy.controlUrl}/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.token}` },
      });
      expect(shutdownRes.status).toBe(200);
    } finally {
      await proxy.close();
    }
  });

  it("handles HTTPS CONNECT tunnels for rate_limit and offline modes", async () => {
    const proxy = await startFaultProxy({
      initialFault: { mode: "rate_limit", retryAfterSeconds: 2 },
    });
    try {
      const rateLimitReply = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(proxy.port, "127.0.0.1", () => {
          socket.write(
            "CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n",
          );
        });
        let data = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          data += chunk;
        });
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });
      expect(rateLimitReply).toContain("429 Too Many Requests");
      expect(rateLimitReply).toContain("Retry-After: 2");

      proxy.setFault({ mode: "offline" });
      const offlineClosed = await new Promise<boolean>((resolve) => {
        const socket = net.connect(proxy.port, "127.0.0.1", () => {
          socket.write(
            "CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n",
          );
        });
        let received = "";
        socket.on("data", (chunk) => {
          received += chunk.toString("utf8");
        });
        socket.on("error", () => resolve(received.length === 0));
        socket.on("close", () => resolve(received.length === 0));
      });
      expect(offlineClosed).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("verifies SHA-256 digests on both Buffers and file paths", async () => {
    expect(verifyArtifactDigest).toBe(verifySha256);
    const buf = Buffer.from("verify-sha256-sample");
    const expected = createHash("sha256").update(buf).digest("hex");
    expect((await verifySha256(buf, expected)).ok).toBe(true);
    expect((await verifySha256(buf, "0".repeat(64))).ok).toBe(false);

    const dir = makeTempDir("linger-sha-");
    const file = path.join(dir, "sample.bin");
    writeFileSync(file, buf);
    expect((await verifySha256(file, expected)).ok).toBe(true);
  });
});

describe("verify-linger host-helpers", () => {
  it("groups app, daemon, services, controller, local models, and ports and omits all by default", () => {
    const processes = [
      { pid: 100, ppid: 1, cmd: "/opt/linger/linger" },
      { pid: 101, ppid: 100, cmd: "/opt/linger/linger --type=renderer" },
      {
        pid: 200,
        ppid: 100,
        cmd: "/home/alice/.simplexai/bin/linger-computer-daemon --config /home/alice/.simplexai/daemon.json",
      },
      { pid: 201, ppid: 200, cmd: "/usr/bin/node /tmp/agent-run.js" },
      {
        pid: 299,
        ppid: 1,
        cmd: "/opt/other/linger-computer-daemon --config /other/daemon.json",
      },
      {
        pid: 300,
        ppid: 1,
        cmd: "node /home/alice/.simplexai/installer/native-process-worker.mjs --service teamhub",
      },
      {
        pid: 301,
        ppid: 300,
        cmd: "/home/alice/.simplexai/sources/0.16.33/apps/teamhub/teamhub --port 8080",
      },
      {
        pid: 400,
        ppid: 1,
        cmd: "/home/alice/.simplexai/tools/localmodels/bin/localmodels foundations serve --home /home/alice/.simplexai",
      },
      {
        pid: 500,
        ppid: 1,
        cmd: "/home/alice/.local/share/bifrost-http --port 4100",
      },
      {
        pid: 501,
        ppid: 1,
        cmd: "/home/alice/.simplexai/runtime/localmodels/llama-server --port 4101",
      },
      { pid: 502, ppid: 501, cmd: "/usr/bin/helper-worker" },
      { pid: 999, ppid: 1, cmd: "/usr/bin/unrelated-app" },
    ];
    const ports = new Map<number, Set<number>>([
      [100, new Set([9222])],
      [301, new Set([8080])],
      [400, new Set([4099])],
      [500, new Set([4100])],
      [501, new Set([4101])],
      [999, new Set([1234])],
    ]);

    const snap = snapshotHostProcesses({
      appExe: "/opt/linger/linger",
      home: "/home/alice/.simplexai",
      processes,
      ports,
      platform: "linux",
    });

    expect(snap.main.map((p) => p.pid)).toEqual([100]);
    expect(snap.app.map((p) => p.pid)).toEqual([100, 101]);
    expect(snap.daemon.map((p) => p.pid)).toEqual([200]);
    expect(snap.daemonTree.map((p) => p.pid)).toEqual([201]);
    expect(snap.services.map((p) => p.pid)).toEqual([300, 301]);
    expect(snap.controller.map((p) => p.pid)).toEqual([400]);
    expect(snap.localModels.map((p) => p.pid)).toEqual([500, 501, 502]);
    expect(snap.serving).toEqual([301, 400, 500, 501]);
    expect(snap.ports).toEqual({
      app: [9222],
      services: [8080],
      localModels: [4100, 4101],
    });
    expect("all" in snap).toBe(false);

    const snapWithAll = snapshotHostProcesses({
      appExe: "/opt/linger/linger",
      home: "/home/alice/.simplexai",
      includeAll: true,
      processes,
      ports,
      platform: "linux",
    });
    expect(snapWithAll.all).toEqual(processes);
  });

  it("matches Windows paths case-insensitively using win32 path semantics", () => {
    const processes = [
      {
        pid: 10,
        ppid: 4,
        cmd: '"C:\\USERS\\ALICE\\APPDATA\\LOCAL\\PROGRAMS\\LINGER\\LINGER.EXE"',
      },
      {
        pid: 11,
        ppid: 10,
        cmd: '"C:\\Users\\Alice\\.simplexai\\bin\\linger-computer-daemon.exe" --config C:\\Users\\Alice\\.simplexai\\daemon.json',
      },
      {
        pid: 12,
        ppid: 4,
        cmd: "C:\\Users\\Alice\\AppData\\Local\\localmodels\\bifrost-http.exe --port 4100",
      },
      {
        pid: 13,
        ppid: 4,
        cmd: "C:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\llama.exe --port 4101",
      },
    ];
    const ports = new Map<number, Set<number>>([
      [12, new Set([4100])],
      [13, new Set([4101])],
    ]);

    const snap = snapshotHostProcesses({
      appExe: "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
      home: "C:\\Users\\alice\\.simplexai",
      processes,
      ports,
      platform: "win32",
    });

    expect(snap.main.map((p) => p.pid)).toEqual([10]);
    expect(snap.daemon.map((p) => p.pid)).toEqual([11]);
    expect(snap.localModels.map((p) => p.pid)).toEqual([12, 13]);
    expect(snap.ports.localModels).toEqual([4100, 4101]);
    expect("all" in snap).toBe(false);
  });

  it("parses Windows netstat.exe -ano TCP and optional UDP listeners across locales", () => {
    const output = [
      "",
      "Active Connections",
      "",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:41234        0.0.0.0:0              LISTENING       1001",
      "  TCP    127.0.0.1:41234        0.0.0.0:0              LISTENING       1001",
      "  TCP    [::1]:41235            [::]:0                 EN \u00c9COUTE       1002",
      "  TCP    [::]:445               [::]:0                 ABH\u00d6REN         1003",
      "  TCP    [fe80::1%12]:8443      [::]:0                 \u4fa6\u542c            1004",
      "  TCP    127.0.0.1:41234        127.0.0.1:52001        ESTABLISHED     1001",
      "  TCP    127.0.0.1:52001        127.0.0.1:41234        TIME_WAIT       0",
      "  TCP    127.0.0.1:41234        127.0.0.1:52002        CLOSE_WAIT      1001",
      "  TCP    127.0.0.1:41236        0.0.0.0:0              LISTENING       0",
      "  TCP    127.0.0.1:41237        0.0.0.0:0              1001",
      "  UDP    0.0.0.0:7882           *:*                                    1005",
      "  UDP    0.0.0.0:7882           *:*                                    1005",
      "  UDP    [::]:5353              *:*                                    1006",
      "  UDP    [::1]:55123            *:*                                    1002",
      "  UDP    0.0.0.0:*              *:*                                    1005",
      "  UDP    [::]:*                 *:*                                    1006",
      "  UDP    0.0.0.0:5354           *:*                                    0",
      "   ",
    ].join("\r\n");

    const tcpOnly = parseWindowsNetstatListeners(output);
    expect(tcpOnly).toEqual([
      { pid: 1001, address: "127.0.0.1", port: 41234, protocol: "tcp" },
      { pid: 1002, address: "[::1]", port: 41235, protocol: "tcp" },
      { pid: 1003, address: "[::]", port: 445, protocol: "tcp" },
      { pid: 1004, address: "[fe80::1%12]", port: 8443, protocol: "tcp" },
    ]);

    const withUdp = parseWindowsNetstatListeners(output, { includeUdp: true });
    expect(withUdp).toEqual([
      ...tcpOnly,
      { pid: 1005, address: "0.0.0.0", port: 7882, protocol: "udp" },
      { pid: 1006, address: "[::]", port: 5353, protocol: "udp" },
      { pid: 1002, address: "[::1]", port: 55123, protocol: "udp" },
    ]);
  });

  it("parses Windows CIM process JSON envelopes, single objects, filtering, and special command-line characters", () => {
    expect(parseWindowsCimProcesses("")).toEqual([]);
    expect(parseWindowsCimProcesses("   \r\n  ")).toEqual([]);
    expect(parseWindowsCimProcesses(JSON.stringify({ p: [] }))).toEqual([]);
    expect(parseWindowsCimProcesses(JSON.stringify({ p: null }))).toEqual([]);

    const specialCmd =
      '"C:\\Program Files\\Linger\\Linger.exe" --arg "has\\tliteral\ttab" --quote "\\"quoted\\""';
    const envelopeJson = `\uFEFF${JSON.stringify({
      p: [
        { p: 101, q: 4, l: specialCmd },
        { p: 102, q: null, l: "C:\\Tools\\node.exe installer.js" },
        { p: 103, q: 4, l: "" },
        { p: 104, q: 4, l: "   \t  " },
        { p: 105, q: 4, l: null },
        { p: 0, q: 0, l: "System Idle Process" },
        { p: -5, q: 4, l: "negative-pid.exe" },
        { p: "bad", q: 4, l: "nan-pid.exe" },
        { p: 106.5, q: 4, l: "float-pid.exe" },
      ],
    })}`;
    expect(parseWindowsCimProcesses(envelopeJson)).toEqual([
      { pid: 101, ppid: 4, cmd: specialCmd },
      { pid: 102, ppid: 0, cmd: "C:\\Tools\\node.exe installer.js" },
    ]);

    // PowerShell ConvertTo-Json single-item shapes: { p: { ... } } and bare object.
    expect(
      parseWindowsCimProcesses(
        JSON.stringify({
          p: { p: 201, q: 10, l: '"C:\\Linger\\node.exe" --home C:\\home' },
        }),
      ),
    ).toEqual([
      { pid: 201, ppid: 10, cmd: '"C:\\Linger\\node.exe" --home C:\\home' },
    ]);

    expect(
      parseWindowsCimProcesses(
        JSON.stringify({
          p: 202,
          q: 11,
          l: "C:\\Linger\\teamhub.exe --port 8080",
        }),
      ),
    ).toEqual([
      { pid: 202, ppid: 11, cmd: "C:\\Linger\\teamhub.exe --port 8080" },
    ]);

    // Bare JSON array shape.
    expect(
      parseWindowsCimProcesses(
        JSON.stringify([{ p: 203, l: "C:\\Linger\\daemon.exe" }]),
      ),
    ).toEqual([{ pid: 203, ppid: 0, cmd: "C:\\Linger\\daemon.exe" }]);
  });

  it("builds a UTF-16LE-encodable Windows process listing script with native Win32 fallback and UTF-8 stdout", () => {
    const script = buildWindowsProcessListScript();
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(script);
    // PowerShell single-quoted here-string terminators must start at column 0.
    expect(script).toMatch(/\n'@\n/);
    expect(script).toContain(
      "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
    );
    expect(script).toContain("Get-CimInstance Win32_Process");
    expect(script).toContain("NtQueryInformationProcess");
    expect(script).toContain("OpenProcess(0x1000u, false, pid)");
    expect(script).toContain("rl <= 131072");
    expect(script).toContain("[Console]::OpenStandardOutput()");
  });

  it("detects direct runs across direct, relative, symlinked, empty/non-matching, and win32 case-insensitive paths", () => {
    const dir = makeTempDir("linger-direct-run-");
    const realDir = path.join(dir, "real");
    mkdirSync(realDir, { recursive: true });
    const entryFile = path.join(realDir, "entry.mjs");
    writeFileSync(entryFile, "export {};\n");
    const metaUrl = pathToFileURL(realpathSync(entryFile)).href;

    expect(isDirectRun(metaUrl, entryFile)).toBe(true);

    const networkFaultsPath = path.join(
      skillsScriptDir,
      "verify-network-faults.mjs",
    );
    const relativeScriptPath = path.relative(process.cwd(), networkFaultsPath);
    expect(path.isAbsolute(relativeScriptPath)).toBe(false);
    expect(
      isDirectRun(pathToFileURL(networkFaultsPath).href, relativeScriptPath),
    ).toBe(true);

    if (process.platform !== "win32") {
      const symlinkDir = path.join(dir, "linked");
      symlinkSync(realDir, symlinkDir);
      const symlinkEntry = path.join(symlinkDir, "entry.mjs");
      expect(isDirectRun(metaUrl, symlinkEntry)).toBe(true);
      expect(isDirectRun(pathToFileURL(symlinkEntry).href, entryFile)).toBe(
        true,
      );
    }

    expect(isDirectRun(metaUrl)).toBe(false);
    expect(isDirectRun(metaUrl, null)).toBe(false);
    expect(isDirectRun(metaUrl, "")).toBe(false);
    expect(isDirectRun(metaUrl, "   ")).toBe(false);
    expect(isDirectRun(metaUrl, path.join(realDir, "other.mjs"))).toBe(false);
    expect(isDirectRun(metaUrl, path.join(dir, "nonexistent.mjs"))).toBe(false);

    // Use a non-existent path so realpath falls back to path.resolve and keeps
    // exact casing even on case-insensitive filesystems such as macOS APFS.
    const syntheticPath = path.join(dir, "MixedCaseDir", "VerifyEntry.mjs");
    const syntheticUrl = pathToFileURL(syntheticPath).href;
    expect(
      isDirectRun(syntheticUrl, syntheticPath.toLowerCase(), "win32"),
    ).toBe(true);
    expect(
      isDirectRun(syntheticUrl, syntheticPath.toLowerCase(), "linux"),
    ).toBe(false);
  });
});

describe("verify-local-client security & privacy audit helpers", () => {
  it("classifies loopback vs wildcard/external addresses accurately", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("[::1]")).toBe(true);
    expect(isLoopbackAddress("[::1%1]")).toBe(true);
    expect(isLoopbackAddress("[::1]%lo0")).toBe(true);
    expect(isLoopbackAddress("localhost")).toBe(true);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackAddress("*")).toBe(false);
    expect(isLoopbackAddress("::")).toBe(false);
    expect(isLoopbackAddress("[::]")).toBe(false);
    expect(isLoopbackAddress("[fe80::1%12]")).toBe(false);
    expect(isLoopbackAddress("192.168.1.42")).toBe(false);
  });

  it("classifies listeners into loopbackTcp, exposedTcp, and udp (with LiveKit UDP noted)", () => {
    const result = classifyListenerExposure([
      {
        pid: 1,
        address: "127.0.0.1",
        port: 8080,
        protocol: "tcp",
        cmd: "teamhub",
      },
      {
        pid: 2,
        address: "[::1]",
        port: 4319,
        protocol: "tcp",
        cmd: "node-services",
      },
      {
        pid: 3,
        address: "0.0.0.0",
        port: 9999,
        protocol: "tcp",
        cmd: "exposed-svc",
      },
      {
        pid: 4,
        address: "0.0.0.0",
        port: 7882,
        protocol: "udp",
        cmd: "livekit-server.exe",
      },
    ]);
    expect(result.loopbackTcp.map((l) => l.pid)).toEqual([1, 2]);
    expect(result.exposedTcp.map((l) => l.pid)).toEqual([3]);
    expect(result.udp).toHaveLength(1);
    expect(result.udp[0]?.note).toBe("windows-livekit-udp");
    expect(result.windowsLivekitUdp).toHaveLength(1);
  });

  it("classifies parsed Windows netstat.exe -ano IPv4/IPv6 TCP and UDP entries accurately", () => {
    const netstatOutput = [
      "Active Connections",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       11",
      "  TCP    [::1]:4319             [::]:0                 EN \u00c9COUTE       12",
      "  TCP    [::]:9998              [::]:0                 LISTENING       13",
      "  TCP    [fe80::1%12]:8443      [::]:0                 ABH\u00d6REN         14",
      "  UDP    0.0.0.0:7882           *:*                                    15",
      "  UDP    [::]:5353              *:*                                    16",
    ].join("\r\n");
    const cmdByPid = new Map<number, string>([
      [11, "teamhub.exe"],
      [12, "node.exe node-services"],
      [13, "exposed-ipv6.exe"],
      [14, "exposed-link-local.exe"],
      [15, "C:\\Users\\alice\\.simplexai\\livekit-server.exe"],
      [16, "mdns.exe"],
    ]);
    const parsed = parseWindowsNetstatListeners(netstatOutput, {
      includeUdp: true,
    }).map((entry) => ({
      ...entry,
      cmd: cmdByPid.get(entry.pid) ?? "",
    }));

    const result = classifyListenerExposure(parsed);
    expect(result.loopbackTcp.map((l) => [l.pid, l.address, l.port])).toEqual([
      [11, "127.0.0.1", 8080],
      [12, "[::1]", 4319],
    ]);
    expect(result.exposedTcp.map((l) => [l.pid, l.address, l.port])).toEqual([
      [13, "[::]", 9998],
      [14, "[fe80::1%12]", 8443],
    ]);
    expect(result.udp.map((l) => [l.pid, l.address, l.port])).toEqual([
      [15, "0.0.0.0", 7882],
      [16, "[::]", 5353],
    ]);
    expect(result.windowsLivekitUdp.map((l) => l.pid)).toEqual([15]);
    expect(result.windowsLivekitUdp[0]?.note).toBe("windows-livekit-udp");
  });

  it("mirrors Desktop diagnostics exclusion rules accurately", () => {
    const forbidden = [
      "linger-home/runtime/localmodels/models/deployments/d1/api-key",
      "linger-home/instances/desktop/byok.json",
      "linger-home/instances/desktop/gateway.json",
      "linger-home/caller.key",
      "linger-home/control.key",
      "desktop/computer/credential.json",
      "linger-home/installer/launch.html",
      "linger-home/instances/desktop/local-account.json",
      "linger-home/instances/desktop/postgres-password",
      "desktop/auth.json",
      "desktop/.credentials.json",
      "desktop/Cookies",
      "desktop/Cookies-journal",
      "linger-home/.env",
      "linger-home/.env.local",
      "linger-home/instances/desktop/native.env",
      "linger-home/installer/job-1.input.json",
      "linger-home/tls/server.pem",
      "linger-home/tls/cert.p12",
      "linger-home/installer/manager.sqlite",
      "linger-home/installer/manager.sqlite-wal",
      "linger-home/installer/manager.sqlite-shm",
      "linger-home/state.db",
      "linger-home/instances/desktop/backups/pre-upgrade.dump",
      "linger-home/custom-secret-file.txt",
      "linger-home/my-credentials-backup.json",
    ];
    for (const entry of forbidden) {
      expect(isForbiddenDiagnosticEntry(entry), entry).toBe(true);
    }

    const allowed = [
      "summary.json",
      "linger-home/desktop/local-server.json",
      "linger-home/installer/local-models-stop.log",
      "linger-home/runtime/localmodels/state/model-source.json",
      "desktop/logs/main.log",
    ];
    for (const entry of allowed) {
      expect(isForbiddenDiagnosticEntry(entry), entry).toBe(false);
    }
  });

  it("scopes home canary scans to log/state files and skips database, source, runtime, and secret trees", () => {
    const skipped = [
      "instances/desktop/native/postgres-data/base/16384/12345",
      "instances\\desktop\\native\\postgres-data\\PG_VERSION",
      "instances/desktop/data/blob.txt",
      "instances/desktop/backups/pre-upgrade.log",
      "instances\\desktop\\backups\\snapshot.json",
      "desktop/source/node_modules/pkg/index.json",
      "desktop/node/bin/node.txt",
      "sources/0.16.33/package.json",
      "store/blobs/manifest.json",
      "infra/postgres/service.log",
      "downloads/release-manifest.json",
      "cache/runtime-manifest.json",
      "tools/helper/config.json",
      "runtime/harness/state.json",
      "runtime/localmodels/models/weights.bin",
      "runtime/localmodels/models/deployments/d1/server.log",
      "instances/desktop/services.env",
      "instances/desktop/local-account.json",
      "installer/job-1.input.json",
      "custom/node_modules/foo/package.json",
      "desktop/binary-artifact.bin",
    ];
    for (const rel of skipped) {
      expect(shouldScanHomeFileForCanaries(rel), rel).toBe(false);
    }

    const scanned = [
      "installer/local-models-stop.log",
      "instances/desktop/logs/teamhub.log",
      "runtime/model-services/controller.log",
      "desktop/local-server.json",
      "installer/events.ndjson",
      "installer/trace.jsonl",
      "installer/notes.txt",
    ];
    for (const rel of scanned) {
      expect(shouldScanHomeFileForCanaries(rel), rel).toBe(true);
    }
  });

  it("scans directories for canaries without echoing secrets and skips symlinks", () => {
    const dir = makeTempDir("linger-canary-");
    const secret = "sk-test-never-echo-9f8e7d6c5b4a";
    const outsideDir = makeTempDir("linger-canary-outside-");
    const outsideSecretFile = path.join(outsideDir, "leaked.log");
    writeFileSync(outsideSecretFile, `outside ${secret}\n`);

    mkdirSync(path.join(dir, "logs"), { recursive: true });
    writeFileSync(path.join(dir, "logs", "clean.log"), "healthy startup\n");
    writeFileSync(
      path.join(dir, "logs", "bad.log"),
      `first=${secret} second=${secret}\n`,
    );
    symlinkSync(outsideSecretFile, path.join(dir, "logs", "linked.log"));

    const result = scanDirectoryForCanaries(dir, [secret]);
    expect(result.scannedFiles).toBe(2);
    expect(result.violations).toEqual([
      { relativePath: "logs/bad.log", matchCount: 2 },
    ]);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("inspects Stored and Deflate diagnostics ZIPs for forbidden files and canary leaks", () => {
    const dir = makeTempDir("linger-zip-");
    const canary = "sk-zip-canary-112233445566";

    // 1. Clean Stored ZIP passes.
    const cleanStoredPath = path.join(dir, "clean-stored.zip");
    writeFileSync(
      cleanStoredPath,
      buildZipBuffer([
        { name: "summary.json", content: '{"version":"0.16.33"}', method: 0 },
        { name: "desktop/logs/main.log", content: "ready\n", method: 0 },
      ]),
    );
    const storedAudit = inspectDiagnosticsZip(cleanStoredPath, [canary]);
    expect(storedAudit.passed).toBe(true);
    expect(storedAudit.entryCount).toBe(2);

    // 2. Clean Deflate ZIP (with data descriptors, matching yazl) passes.
    const cleanDeflatePath = path.join(dir, "clean-deflate.zip");
    writeFileSync(
      cleanDeflatePath,
      buildZipBuffer([
        {
          name: "summary.json",
          content: '{"version":"0.16.33"}',
          method: 8,
          dataDescriptor: true,
        },
        {
          name: "desktop/logs/main.log",
          content: "line 1\nline 2\nline 3\n",
          method: 8,
          dataDescriptor: true,
        },
      ]),
    );
    const deflateAudit = inspectDiagnosticsZip(cleanDeflatePath, [canary]);
    expect(deflateAudit.passed).toBe(true);
    expect(readZipEntries(readFileSync(cleanDeflatePath))).toHaveLength(2);

    // 3. ZIP containing .env fails with forbiddenEntries.
    const envZipPath = path.join(dir, "forbidden-env.zip");
    writeFileSync(
      envZipPath,
      buildZipBuffer([
        { name: "summary.json", content: "{}", method: 8 },
        { name: "linger-home/.env", content: "FOO=bar\n", method: 8 },
      ]),
    );
    const envAudit = inspectDiagnosticsZip(envZipPath, [canary]);
    expect(envAudit.passed).toBe(false);
    expect(envAudit.forbiddenEntries).toEqual(["linger-home/.env"]);

    // 4. ZIP containing canary inside .log fails without echoing raw canary.
    const leakZipPath = path.join(dir, "canary-leak.zip");
    writeFileSync(
      leakZipPath,
      buildZipBuffer([
        { name: "summary.json", content: "{}", method: 0 },
        {
          name: "desktop/logs/main.log",
          content: `Authorization: Bearer ${canary}\n`,
          method: 8,
          dataDescriptor: true,
        },
      ]),
    );
    const leakAudit = inspectDiagnosticsZip(leakZipPath, [canary]);
    expect(leakAudit.passed).toBe(false);
    expect(leakAudit.canaryViolations).toEqual([
      { entry: "desktop/logs/main.log", matchCount: 1 },
    ]);
    expect(JSON.stringify(leakAudit)).not.toContain(canary);
  });
});

describe("verify-linger CLI --help smoke", () => {
  const scripts = [
    "verify-desktop-upgrade.mjs",
    "verify-sleep-quit.mjs",
    "verify-network-faults.mjs",
    "verify-local-client.mjs",
    "verify-models-setup-live.mjs",
  ];

  for (const scriptName of scripts) {
    it(`${scriptName} --help exits 0 with usage text`, () => {
      const scriptPath = path.join(skillsScriptDir, scriptName);
      const res = spawnSync(process.execPath, [scriptPath, "--help"], {
        cwd: repoRoot,
        encoding: "utf8",
        windowsHide: true,
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Usage:");
    }, 10_000);
  }

  it("verify-desktop-upgrade.mjs fails closed (exit 2) on default user home without --confirm-disposable-host", () => {
    const scriptPath = path.join(skillsScriptDir, "verify-desktop-upgrade.mjs");
    const res = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--app-exe",
        "/opt/linger/linger",
        "--launch",
        "/opt/linger/linger",
        "--upgrade-command",
        "true",
        "--from-version",
        "0.16.32",
        "--to-version",
        "0.16.33",
        "--home",
        path.join(homedir(), ".simplexai"),
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--confirm-disposable-host");
  }, 10_000);

  it("verify-network-faults.mjs --help executes main() through a symlinked directory on POSIX", () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir("linger-verify-symlink-");
    const symlinkDir = path.join(dir, "scripts-link");
    symlinkSync(skillsScriptDir, symlinkDir);

    const res = spawnSync(
      process.execPath,
      [path.join(symlinkDir, "verify-network-faults.mjs"), "--help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Usage:");
  }, 10_000);
});

describe("verify-models-setup-live helpers", () => {
  it("exposes all 57 unique permanent Case IDs and filters by platform and group", () => {
    expect(ALL_TEST_MAP_CASE_IDS).toHaveLength(57);
    expect(new Set(ALL_TEST_MAP_CASE_IDS).size).toBe(57);
    expect(ALL_TEST_MAP_CASE_IDS).toContain("MOD-XPAGE-01");

    const linuxCases = filterCasesForPlatform({ platform: "linux" });
    expect(linuxCases.some((c) => c.id === "SETUP-01")).toBe(true);
    expect(linuxCases.some((c) => c.id === "MOD-WEB-03")).toBe(false);

    const webRequired = filterCasesForPlatform({
      platform: "web",
      includePartial: false,
    });
    expect(webRequired.some((c) => c.id === "MOD-WEB-03")).toBe(true);
    expect(webRequired.some((c) => c.id === "SETUP-01")).toBe(false);

    const setupOnly = filterCasesForPlatform({
      platform: "macos",
      filter: "setup",
    });
    expect(setupOnly).toHaveLength(12);
    expect(setupOnly.every((c) => c.id.startsWith("SETUP-"))).toBe(true);

    const explicitList = filterCasesForPlatform({
      platform: "windows",
      filter: "MOD-INT-01,MOD-BYOK-02",
    });
    expect(explicitList.map((c) => c.id)).toEqual([
      "MOD-INT-01",
      "MOD-BYOK-02",
    ]);
  });

  it("enforces macOS /private/tmp canonicalization and refuses default user homes", () => {
    const mac = resolveSandboxPaths({
      sandboxDir: "/tmp/linger-mac-test",
      platform: "darwin",
      homeDir: "/Users/alice",
    });
    expect(mac.root).toBe("/private/tmp/linger-mac-test");
    expect(mac.lingerHome).toBe("/private/tmp/linger-mac-test/home");

    expect(() =>
      resolveSandboxPaths({
        sandboxDir: "/Users/alice/.simplexai",
        platform: "darwin",
        homeDir: "/Users/alice",
      }),
    ).toThrow(/default Linger\/Simplex user home/i);
  });

  it("selects the NVIDIA GPU with highest free VRAM MiB", () => {
    const parsed = selectBestCudaGpu(
      [
        "0, RTX PRO 6000, 97887, 82467, 14782",
        "1, RTX PRO 6000, 97887, 51933, 45316",
        "2, RTX PRO 6000, 97887, 88516, 8733",
      ].join("\n"),
    );
    expect(parsed.gpus).toHaveLength(3);
    expect(parsed.best?.index).toBe(1);
    expect(parsed.best?.freeMiB).toBe(45316);
  });

  it("inventories partial files (including .part.ranges and allocatedBytes) and evaluates breakpoint resume without reset to zero", () => {
    const dir = makeTempDir("linger-partials-");
    mkdirSync(path.join(dir, "models"), { recursive: true });
    writeFileSync(
      path.join(dir, "models", "weights.gguf.part"),
      Buffer.alloc(4096),
    );
    writeFileSync(
      path.join(dir, "models", "weights.gguf.part.ranges"),
      "0-4096\n",
    );
    writeFileSync(path.join(dir, "config.json"), '{"ok":true}');

    const inv = inspectPartialFiles(dir);
    expect(inv.exists).toBe(true);
    expect(inv.partialBytes).toBe(4096 + 7);
    expect(inv.totalBytes).toBe(4096 + 7 + 11);
    expect(inv.partialAllocatedBytes).toBeGreaterThan(0);
    expect(
      inv.files.find((f) => f.relativePath.endsWith(".part.ranges")),
    ).toMatchObject({ isPartial: true, isRangeFile: true });

    expect(
      evaluateBreakpointResume({
        preKillBytes: 4096,
        firstResumeBytes: 4096,
        finalBytes: 16384,
        finalState: "idle",
      }).passed,
    ).toBe(true);

    expect(
      evaluateBreakpointResume({
        preKillBytes: 4096,
        firstResumeBytes: 0,
        finalBytes: 16384,
        finalState: "idle",
      }).passed,
    ).toBe(false);
  });

  it("inspects sealed kits, redacts secrets in sandbox inspection, and safely cleans read-only kits", () => {
    const sandbox = makeTempDir("linger-sandbox-");
    const paths = resolveSandboxPaths({ sandboxDir: sandbox });
    const kitDir = path.join(paths.toolsDir, "95fe1b05abcdef01");
    mkdirSync(kitDir, { recursive: true });
    mkdirSync(path.join(paths.toolsDir, "lock"), { recursive: true });
    mkdirSync(paths.stateDir, { recursive: true });
    mkdirSync(path.dirname(paths.credentialJson), { recursive: true });

    writeFileSync(
      `${kitDir}.verified.json`,
      JSON.stringify({ version: "0.1.0.dev111", sha256: "95fe1b05" }),
    );
    writeFileSync(
      paths.configJson,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:8080",
        token: "secret-abc",
      }),
    );
    writeFileSync(paths.byokJson, '{"api_key":"sk-super-secret"}');
    writeFileSync(paths.credentialJson, '{"token":"cred-secret"}');
    if (process.platform !== "win32") {
      chmodSync(paths.byokJson, 0o600);
      chmodSync(`${kitDir}.verified.json`, 0o600);
      chmodSync(kitDir, 0o500);
    }

    const kit = inspectSealedKit(paths.lingerHome);
    expect(kit.found).toBe(true);
    expect(kit.kits).toHaveLength(1);
    expect(kit.kits[0]?.hasVerifiedStamp).toBe(true);
    expect(kit.kits[0]?.sealed).toBe(true);

    const state = inspectSandboxState(sandbox);
    expect(state.config.data?.token).toBe("<redacted>");
    expect(state.byokFile.exists).toBe(true);
    expect("data" in state.byokFile).toBe(false);
    expect(JSON.stringify(state)).not.toContain("sk-super-secret");
    expect(JSON.stringify(state)).not.toContain("cred-secret");

    const cleanup = safeRemoveSandbox(sandbox);
    expect(cleanup.removed).toBe(true);
  });

  it("serves OpenAI-compatible 401/404/200 responses from mock BYOK server and formats reports", async () => {
    const mock = await startMockByokServer({
      validApiKey: "sk-test-valid",
      modelId: "mock-gpt-test",
    });
    try {
      const badAuth = await fetch(mock.modelsUrl, {
        headers: { Authorization: "Bearer wrong-key" },
      });
      expect(badAuth.status).toBe(401);

      const goodModels = await fetch(mock.modelsUrl, {
        headers: { Authorization: "Bearer sk-test-valid" },
      });
      expect(goodModels.status).toBe(200);
      const modelsBody = (await goodModels.json()) as {
        data: Array<{ id: string }>;
      };
      expect(modelsBody.data[0]?.id).toBe("mock-gpt-test");

      const badModel = await fetch(mock.chatUrl, {
        method: "POST",
        headers: {
          Authorization: "Bearer sk-test-valid",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "missing-model", messages: [] }),
      });
      expect(badModel.status).toBe(404);

      const goodChat = await fetch(mock.chatUrl, {
        method: "POST",
        headers: {
          Authorization: "Bearer sk-test-valid",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "mock-gpt-test",
          messages: [{ role: "user", content: "ping" }],
        }),
      });
      expect(goodChat.status).toBe(200);
      const chatBody = (await goodChat.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(chatBody.choices[0]?.message.content).toContain("BYOK-MOCK-OK");
    } finally {
      await mock.close();
    }

    const md = formatBaselineReportMarkdown({
      title: "Sample Report",
      metadata: { platform: "linux", sha: "95095a7a4" },
      results: [
        {
          id: "SETUP-01",
          platform: "linux",
          status: "PASS",
          detail: "Kit sealed 0500",
          evidence: "setup-01.png",
        },
      ],
    });
    expect(md).toContain("PASS=1, FAIL=0");
    expect(md).toContain("PASS=1, FAIL=0");
    expect(md).toContain("`SETUP-01`");
  });

  it("blocks unsafe sandbox roots, home/temp directories, default-home descendants, and out-of-tree cleanup --linger-home", () => {
    for (const dangerous of [
      "/",
      "/tmp",
      "/private/tmp",
      "/var",
      "/private",
      "/var/folders/ab/cd/T",
      "/private/var/folders/ab/cd/T",
      "/Users/alice",
      "/Users",
      "/Users/alice/.simplexai",
      "/Users/alice/.simplexai/runtime",
      "/Users/alice/.linger/models",
    ]) {
      expect(() =>
        resolveSandboxPaths({
          sandboxDir: dangerous,
          platform: "darwin",
          homeDir: "/Users/alice",
          tmpDir: "/var/folders/ab/cd/T",
        }),
      ).toThrow(/Refusing/i);
    }

    // Also reject /var, /private/var, and /var/tmp even when os.tmpdir() is /tmp.
    for (const varDangerous of [
      "/var",
      "/private/var",
      "/var/tmp",
      "/private/var/tmp",
    ]) {
      expect(() =>
        resolveSandboxPaths({
          sandboxDir: varDangerous,
          platform: "darwin",
          homeDir: "/Users/alice",
          tmpDir: "/tmp",
        }),
      ).toThrow(/Refusing/i);
    }

    // A dedicated subdirectory under macOS TMPDIR (including ..-prefixed names) is allowed.
    const macUnderTmp = resolveSandboxPaths({
      sandboxDir: "/var/folders/ab/cd/T/..linger-sb",
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/var/folders/ab/cd/T",
    });
    expect(macUnderTmp.root).toBe("/private/var/folders/ab/cd/T/..linger-sb");

    for (const winDangerous of [
      "C:\\",
      "C:\\Temp",
      "C:\\Windows",
      "C:\\Windows\\Temp",
      "C:\\Users\\Alice",
      "C:\\Users\\Alice\\AppData",
      "C:\\Users\\Alice\\AppData\\Local\\Temp",
      "C:\\Users\\Alice\\.simplexai\\runtime",
    ]) {
      expect(() =>
        resolveSandboxPaths({
          sandboxDir: winDangerous,
          platform: "win32",
          homeDir: "C:\\Users\\Alice",
          tmpDir: "C:\\Users\\Alice\\AppData\\Local\\Temp",
        }),
      ).toThrow(/Refusing/i);
    }

    const sbA = makeTempDir("linger-sb-a-");
    const sbB = makeTempDir("linger-sb-b-");
    expect(() =>
      safeRemoveSandbox(sbA, { lingerHome: path.join(sbB, "home") }),
    ).toThrow(/out-of-tree --linger-home/i);
  });

  it("guards empty appExe in snapshotHostProcesses so unrelated host processes and ports are never matched", () => {
    const processes = [
      { pid: 10, ppid: 1, cmd: "/usr/bin/unrelated-app --secret=topsecret" },
      {
        pid: 11,
        ppid: 10,
        cmd: "/usr/local/bin/linger-computer-daemon --config /other/daemon.json",
      },
      {
        pid: 20,
        ppid: 1,
        cmd: "/tmp/sb/home/tools/localmodels/abc/python/bin/python3.12 -m localmodels",
      },
      {
        pid: 21,
        ppid: 1,
        cmd: "node /tmp/sb/home/desktop/source/native-process-worker.js",
      },
    ];
    const ports = new Map<number, Set<number>>([
      [10, new Set([9999])],
      [20, new Set([18101])],
      [21, new Set([19703])],
    ]);
    const snap = snapshotHostProcesses({
      appExe: "",
      home: "/tmp/sb/home",
      processes,
      ports,
      platform: "linux",
    });
    expect(snap.main).toEqual([]);
    expect(snap.app).toEqual([]);
    expect(snap.daemon).toEqual([]);
    expect(snap.ports.app).toEqual([]);
    expect(snap.localModels.map((p) => p.pid)).toEqual([20]);
    expect(snap.services.map((p) => p.pid)).toEqual([21]);
    expect(snap.ports.localModels).toEqual([18101]);
    expect(snap.ports.services).toEqual([19703]);
  });

  it("parses { manifestSha256, stamps }, Windows SID DACLs via PowerShell Get-Acl, Windows tool.json sealing, sparse .part.ranges/null allocatedBytes, and win32 attrib cleanup", () => {
    const sandbox = makeTempDir("linger-custom-home-");
    const customHome = path.join(sandbox, "home", ".simplexai");
    const paths = resolveSandboxPaths({
      sandboxDir: sandbox,
      lingerHome: customHome,
    });
    expect(paths.lingerHome).toBe(customHome);
    expect(paths.toolsDir).toBe(path.join(customHome, "tools", "localmodels"));

    const macCustom = resolveSandboxPaths({
      sandboxDir: "/tmp/linger-mac-sb",
      lingerHome: "/tmp/linger-mac-sb/home/.simplexai",
      platform: "darwin",
      homeDir: "/Users/alice",
    });
    expect(macCustom.lingerHome).toBe(
      "/private/tmp/linger-mac-sb/home/.simplexai",
    );

    const kitDir = path.join(paths.toolsDir, "a60ca71911eb0001");
    mkdirSync(kitDir, { recursive: true });
    mkdirSync(path.dirname(paths.piModelsJson), { recursive: true });
    const toolJson = path.join(kitDir, "tool.json");
    writeFileSync(toolJson, '{"version":"0.1.0.dev111"}\n');
    writeFileSync(
      `${kitDir}.verified.json`,
      JSON.stringify({
        manifestSha256: "dba88a28deadbeef",
        stamps: {
          "python/python.exe": [1024, 1796415000000],
          "kit.py": [2048, 1796415000000],
        },
      }),
    );
    writeFileSync(paths.piModelsJson, '{"apiKey":"sk-pi-secret"}');

    // On win32, writable tool.json must report sealed: false even when .verified.json exists.
    expect(inspectSealedKit(customHome, "win32").kits[0]?.sealed).toBe(false);
    if (process.platform !== "win32") {
      chmodSync(toolJson, 0o400);
      expect(inspectSealedKit(customHome, "win32").kits[0]?.sealed).toBe(true);
      chmodSync(paths.piModelsJson, 0o600);
      chmodSync(`${kitDir}.verified.json`, 0o600);
      chmodSync(kitDir, 0o500);
    }

    const state = inspectSandboxState(sandbox, { lingerHome: customHome });
    expect(state.lingerHome).toBe(customHome);
    expect(state.sealedKit.kits[0]?.stampSummary).toEqual({
      manifestSha256: "dba88a28deadbeef",
      stampCount: 2,
      version: null,
      sha256: "dba88a28deadbeef",
      stampFile: "a60ca71911eb0001.verified.json",
    });
    expect(state.piModelsFile.exists).toBe(true);
    expect(state.piModelsFile.ownerPrivate).toBe(true);
    expect(JSON.stringify(state)).not.toContain("sk-pi-secret");

    // Windows PowerShell SID allowlist script & evaluator (matching windows-private.ts)
    const psScript = buildWindowsPrivateAclScript();
    expect(
      Buffer.from(
        Buffer.from(psScript, "utf16le").toString("base64"),
        "base64",
      ).toString("utf16le"),
    ).toBe(psScript);
    expect(psScript).toContain(
      "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
    );
    expect(psScript).toContain(
      "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)",
    );
    expect(psScript).toContain("[Security.Principal.SecurityIdentifier]");

    const userSid = "S-1-5-21-100-200-300-1001";
    const strictAcl = evaluateWindowsPrivateAcl(
      JSON.stringify({
        currentUserSid: userSid,
        areAccessRulesProtected: true,
        allowSids: [userSid, "S-1-5-18"],
        denySids: [],
      }),
    );
    expect(strictAcl.checked).toBe(true);
    expect(strictAcl.ownerPrivate).toBe(true);
    expect(strictAcl.unexpectedAllowSids).toEqual([]);

    // Reject BUILTIN\Administrators (S-1-5-32-544), Everyone (S-1-1-0), or another user SID
    for (const sharedSid of [
      "S-1-5-32-544",
      "S-1-1-0",
      "S-1-5-32-545",
      "S-1-5-21-100-200-300-1002",
    ]) {
      const shared = evaluateWindowsPrivateAcl(
        JSON.stringify({
          currentUserSid: userSid,
          areAccessRulesProtected: true,
          allowSids: [userSid, "S-1-5-18", sharedSid],
        }),
      );
      expect(shared.ownerPrivate).toBe(false);
      expect(shared.unexpectedAllowSids).toEqual([sharedSid]);
    }

    const psCalls: Array<{
      cmd: string;
      args: string[];
      input?: string;
    }> = [];
    const winStat = statPrivateFileOnly(paths.piModelsJson, {
      platform: "win32",
      runCommandFn: (cmd: string, args: string[], opts: { input?: string }) => {
        psCalls.push({ cmd, args, input: opts?.input });
        return {
          status: 0,
          stdout: JSON.stringify({
            currentUserSid: userSid,
            areAccessRulesProtected: true,
            allowSids: [userSid, "S-1-5-18"],
          }),
          stderr: "",
        };
      },
    });
    expect(winStat.ownerPrivatePosix).toBeNull();
    expect(winStat.ownerPrivate).toBe(true);
    expect(psCalls[0]?.cmd.toLowerCase()).toContain("powershell.exe");
    expect(psCalls[0]?.input).toBe(paths.piModelsJson);

    // Sparse .part on Windows (undefined st.blocks): uses .part.ranges sum when present, null when absent
    const winPartialDir = makeTempDir("linger-win-partials-");
    mkdirSync(path.join(winPartialDir, "models"), { recursive: true });
    const partA = path.join(winPartialDir, "models", "a.gguf.part");
    const partB = path.join(winPartialDir, "models", "b.gguf.part");
    writeFileSync(partA, Buffer.alloc(16384));
    writeFileSync(
      `${partA}.ranges`,
      JSON.stringify({
        ranges: [
          [0, 1024],
          [2048, 4096],
        ],
      }),
    );
    writeFileSync(partB, Buffer.alloc(16384));
    expect(sumPartRangesBytes(`${partA}.ranges`)).toBe(3072);

    const noBlocksLstat = (target: string) => {
      const st = statSync(target);
      return {
        isSymbolicLink: () => false,
        isDirectory: () => st.isDirectory(),
        isFile: () => st.isFile(),
        size: st.size,
        blocks: undefined,
        mtimeMs: st.mtimeMs,
      };
    };
    const winInv = inspectPartialFiles(winPartialDir, {
      lstatFn: noBlocksLstat,
    });
    expect(
      winInv.files.find((f) => f.relativePath === "models/a.gguf.part")
        ?.allocatedBytes,
    ).toBe(3072);
    expect(
      winInv.files.find((f) => f.relativePath === "models/b.gguf.part")
        ?.allocatedBytes,
    ).toBeNull();
    expect(winInv.partialAllocatedBytes).toBeNull();

    // Shared redactObject helper
    expect(
      redactObject({ token: "x", nested: { api_key: "y", ok: 1 } }),
    ).toEqual({
      token: "<redacted>",
      nested: { api_key: "<redacted>", ok: 1 },
    });
    expect(redactObject({ secret: "z" }, "[REDACTED]")).toEqual({
      secret: "[REDACTED]",
    });

    const attribCalls: Array<{ cmd: string; args: string[] }> = [];
    const removedRoots: string[] = [];
    const winCleanup = safeRemoveSandbox("C:\\Temp\\linger-win-clean", {
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
      existsFn: () => true,
      rmFn: (target: string) => {
        removedRoots.push(target);
      },
      runCommandFn: (cmd: string, args: string[]) => {
        attribCalls.push({ cmd, args });
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(winCleanup.removed).toBe(true);
    expect(removedRoots).toEqual(["C:\\Temp\\linger-win-clean"]);
    expect(attribCalls).toEqual([
      {
        cmd: "attrib",
        args: [
          "-R",
          "-S",
          "-H",
          "C:\\Temp\\linger-win-clean\\*",
          "/S",
          "/D",
          "/L",
        ],
      },
      {
        cmd: "attrib",
        args: ["-R", "-S", "-H", "C:\\Temp\\linger-win-clean", "/L"],
      },
    ]);

    const posixCleanup = safeRemoveSandbox(sandbox, { lingerHome: customHome });
    expect(posixCleanup.removed).toBe(true);
  });

  it("validates Linux 0700 and decoupled active.json kits, rejects world-readable modes, and filters staging dirs", () => {
    const sandbox = makeTempDir("linger-kit-modes-");
    const toolsDir = path.join(sandbox, "tools", "localmodels");
    const linuxKit = path.join(toolsDir, "1111222233334444");
    const activeKit = path.join(toolsDir, "5555666677778888");
    const worldReadableKit = path.join(toolsDir, "9999aaaabbbbcccc");
    mkdirSync(linuxKit, { recursive: true });
    mkdirSync(activeKit, { recursive: true });
    mkdirSync(worldReadableKit, { recursive: true });
    mkdirSync(path.join(toolsDir, ".staging"), { recursive: true });
    mkdirSync(path.join(toolsDir, "pending-123456"), { recursive: true });
    mkdirSync(path.join(toolsDir, "lock"), { recursive: true });

    writeFileSync(
      `${linuxKit}.verified.json`,
      JSON.stringify({ version: "0.1.0.dev113", sha256: "11112222" }),
    );
    writeFileSync(
      path.join(toolsDir, "active.json"),
      JSON.stringify({
        schema: "linger.localmodels-active/v1",
        kitDir: activeKit,
      }),
    );

    if (process.platform !== "win32") {
      chmodSync(linuxKit, 0o700);
      chmodSync(activeKit, 0o700);
      chmodSync(worldReadableKit, 0o555);

      const linuxInspect = inspectSealedKit(sandbox, "linux");
      expect(linuxInspect.found).toBe(true);
      expect(linuxInspect.kits.map((k) => k.dirName).sort()).toEqual([
        "1111222233334444",
        "5555666677778888",
        "9999aaaabbbbcccc",
      ]);
      expect(
        linuxInspect.kits.find((k) => k.dirName === "1111222233334444"),
      ).toMatchObject({
        sealed: true,
        hasVerifiedStamp: true,
        inActiveRecord: false,
      });
      expect(
        linuxInspect.kits.find((k) => k.dirName === "5555666677778888"),
      ).toMatchObject({
        sealed: true,
        inActiveRecord: true,
      });
      expect(
        linuxInspect.kits.find((k) => k.dirName === "9999aaaabbbbcccc"),
      ).toMatchObject({
        sealed: false,
      });

      // On macOS, a non-active 0700 pinned kit is rejected while a 0700 kit in
      // active.json (Go decoupled unpack) and a 0500 pinned kit are accepted.
      const darwinInspect = inspectSealedKit(sandbox, "darwin");
      expect(
        darwinInspect.kits.find((k) => k.dirName === "1111222233334444")
          ?.sealed,
      ).toBe(false);
      expect(
        darwinInspect.kits.find((k) => k.dirName === "5555666677778888")
          ?.sealed,
      ).toBe(true);
      expect(
        darwinInspect.kits.find((k) => k.dirName === "9999aaaabbbbcccc")
          ?.sealed,
      ).toBe(false);

      chmodSync(linuxKit, 0o500);
      expect(
        inspectSealedKit(sandbox, "darwin").kits.find(
          (k) => k.dirName === "1111222233334444",
        )?.sealed,
      ).toBe(true);
      chmodSync(linuxKit, 0o700);
      chmodSync(worldReadableKit, 0o700);
    }

    // Windows decoupled active.json kit: writable tool.json + differently-cased
    // path in active.json uses case-insensitive matching and NTFS ACL inspection.
    const winToolJson = path.join(activeKit, "tool.json");
    writeFileSync(winToolJson, '{"version":"0.1.0.dev113"}\n');
    writeFileSync(
      path.join(toolsDir, "active.json"),
      JSON.stringify({
        schema: "linger.localmodels-active/v1",
        kitDir: activeKit.toUpperCase(),
      }),
    );
    const winUserSid = "S-1-5-21-100-200-300-1001";
    const winAclTargets: string[] = [];
    const winPrivateInspect = inspectSealedKit(sandbox, "win32", {
      runCommandFn: (
        _cmd: string,
        _args: string[],
        opts: { input?: string },
      ) => {
        if (opts?.input) winAclTargets.push(opts.input);
        return {
          status: 0,
          stdout: JSON.stringify({
            currentUserSid: winUserSid,
            areAccessRulesProtected: true,
            allowSids: [winUserSid, "S-1-5-18"],
          }),
          stderr: "",
        };
      },
    });
    expect(
      winPrivateInspect.kits.find((k) => k.dirName === "5555666677778888"),
    ).toMatchObject({
      inActiveRecord: true,
      sealed: true,
    });
    expect(winAclTargets).toContain(winToolJson);

    const winSharedInspect = inspectSealedKit(sandbox, "win32", {
      runCommandFn: () => ({
        status: 0,
        stdout: JSON.stringify({
          currentUserSid: winUserSid,
          areAccessRulesProtected: true,
          allowSids: [winUserSid, "S-1-5-18", "S-1-1-0"],
        }),
        stderr: "",
      }),
    });
    expect(
      winSharedInspect.kits.find((k) => k.dirName === "5555666677778888"),
    ).toMatchObject({
      inActiveRecord: true,
      sealed: false,
    });
  });

  it("resolves symlinks across platforms in canonicalizePath so safeRemoveSandbox cannot bypass home guards", () => {
    if (process.platform !== "win32") {
      // Real POSIX symlink test: /tmp/.../home-link -> fakeHome, then try to delete home-link/.simplexai.
      const base = makeTempDir("linger-symlink-guard-");
      const realDataHome = path.join(base, "data-home");
      const fakeHome = path.join(realDataHome, "alice");
      const fakeSimplex = path.join(fakeHome, ".simplexai");
      mkdirSync(fakeSimplex, { recursive: true });
      const sentinel = path.join(fakeSimplex, "keep.txt");
      writeFileSync(sentinel, "do-not-delete");

      const symlinkedHomeParent = path.join(base, "home-alias");
      symlinkSync(realDataHome, symlinkedHomeParent);
      const aliasedHome = path.join(symlinkedHomeParent, "alice");

      const sneakLink = path.join(base, "sneaky-sb");
      symlinkSync(fakeHome, sneakLink);

      for (const dangerous of [
        path.join(sneakLink, ".simplexai"),
        path.join(sneakLink, ".simplexai", "nonexistent-child"),
        path.join(aliasedHome, ".simplexai"),
        sneakLink,
      ]) {
        expect(() =>
          safeRemoveSandbox(dangerous, {
            homeDir: aliasedHome,
            tmpDir: base,
          }),
        ).toThrow(/Refusing/i);
      }
      expect(existsSync(sentinel)).toBe(true);

      // Symlinked ~/.simplexai and ~/.linger targets (e.g., ~/.simplexai -> /mnt/data/simplexai)
      // must also be protected against direct deletion and deletion through symlinks.
      const bobHome = path.join(base, "bob-home");
      const externalSimplex = path.join(base, "data-vol", "simplexai");
      const externalLinger = path.join(base, "data-vol", "linger");
      mkdirSync(bobHome, { recursive: true });
      mkdirSync(externalSimplex, { recursive: true });
      mkdirSync(externalLinger, { recursive: true });
      const externalSentinel = path.join(externalSimplex, "keep-external.txt");
      writeFileSync(externalSentinel, "do-not-delete");
      symlinkSync(externalSimplex, path.join(bobHome, ".simplexai"));
      symlinkSync(externalLinger, path.join(bobHome, ".linger"));
      const aliasToSimplex = path.join(base, "alias-to-simplex");
      symlinkSync(path.join(bobHome, ".simplexai"), aliasToSimplex);

      for (const dangerous of [
        path.join(bobHome, ".simplexai"),
        path.join(bobHome, ".simplexai", "runtime"),
        externalSimplex,
        aliasToSimplex,
        path.join(bobHome, ".linger"),
      ]) {
        expect(() =>
          safeRemoveSandbox(dangerous, {
            homeDir: bobHome,
            tmpDir: base,
          }),
        ).toThrow(/Refusing/i);
      }
      expect(existsSync(externalSentinel)).toBe(true);
    }

    // Simulated macOS symlink under /tmp/<link>/.simplexai (must resolve after /tmp -> /private/tmp).
    const darwinRealpath = (candidate: string) => {
      if (candidate === "/private/tmp/sneak") return "/Users/alice";
      if (candidate === "/private/tmp") return "/private/tmp";
      if (candidate === "/Users/alice") return "/Users/alice";
      const err = new Error(`ENOENT: ${candidate}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    expect(() =>
      safeRemoveSandbox("/tmp/sneak/.simplexai/runtime", {
        platform: "darwin",
        homeDir: "/Users/alice",
        tmpDir: "/tmp",
        realpathFn: darwinRealpath,
        existsFn: () => true,
        rmFn: () => {
          throw new Error("rmFn must never be called on symlinked home");
        },
      }),
    ).toThrow(/Refusing/i);

    // Simulated Windows junction under C:\Temp\link\.simplexai -> C:\Users\Alice\.simplexai.
    const winRealpath = (candidate: string) => {
      if (candidate.toLowerCase() === "c:\\temp\\link") {
        return "C:\\Users\\Alice";
      }
      if (candidate.toLowerCase() === "c:\\users\\alice") {
        return "C:\\Users\\Alice";
      }
      const err = new Error(`ENOENT: ${candidate}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    expect(() =>
      safeRemoveSandbox("C:\\Temp\\link\\.simplexai", {
        platform: "win32",
        homeDir: "C:\\Users\\Alice",
        tmpDir: "C:\\Temp",
        realpathFn: winRealpath,
        existsFn: () => true,
        rmFn: () => {
          throw new Error("rmFn must never be called on junctioned home");
        },
      }),
    ).toThrow(/Refusing/i);
  });

  it("keeps TEST_MAP_CASES IDs and platform matrices in exact parity with the Markdown feature maps", () => {
    function parseMatrixLevels(markdownPath: string, offset: number) {
      const text = readFileSync(markdownPath, "utf8");
      const map = new Map<
        string,
        { web: string; linux: string; darwin: string; win32: string }
      >();
      const normLevel = (cell: string) => {
        const lower = cell.trim().toLowerCase();
        if (lower.startsWith("required")) return "required";
        if (lower.startsWith("partial")) return "partial";
        if (lower === "n/a") return "na";
        throw new Error(`Unexpected platform level cell: ${cell}`);
      };
      for (const line of text.split(/\r?\n/)) {
        const match = /^\| `([A-Z]+(?:-[A-Z0-9]+)+)`\s+\|/.exec(line);
        if (!match) continue;
        const cells = line
          .split("|")
          .slice(1, -1)
          .map((c) => c.trim());
        map.set(match[1], {
          web: normLevel(cells[offset]),
          linux: normLevel(cells[offset + 1]),
          darwin: normLevel(cells[offset + 2]),
          win32: normLevel(cells[offset + 3]),
        });
      }
      return map;
    }

    const setupMd = parseMatrixLevels(
      path.join(
        repoRoot,
        ".agents",
        "skills",
        "verify-linger",
        "features",
        "first-run-local-model-setup.md",
      ),
      2,
    );
    const modelsMd = parseMatrixLevels(
      path.join(
        repoRoot,
        ".agents",
        "skills",
        "verify-linger",
        "features",
        "local-models-and-byok.md",
      ),
      3,
    );
    const combined = new Map([...setupMd, ...modelsMd]);
    expect(combined.size).toBe(TEST_MAP_CASES.length);
    for (const item of TEST_MAP_CASES) {
      expect(combined.get(item.id)).toEqual(item.platforms);
    }
  });

  it("resolves verify-network-faults evidenceBase explicitly, inside repo, and standalone tmpdir fallback", () => {
    const explicit = resolveEvidenceBase({
      evidenceDir: "/tmp/custom-nf-evidence",
    });
    expect(explicit).toBe(path.resolve("/tmp/custom-nf-evidence"));

    const inRepo = resolveEvidenceBase({ baseDir: skillsScriptDir });
    expect(inRepo).toBe(path.join(repoRoot, "test-results", "verify-linger"));

    const standaloneBase = makeTempDir("linger-nf-standalone-");
    const fakeTmp = path.join(standaloneBase, "tmp");
    const standalone = resolveEvidenceBase({
      baseDir: standaloneBase,
      tmpDir: fakeTmp,
    });
    expect(standalone).toBe(path.join(fakeTmp, "linger-verify-network-faults"));
    expect(standalone).not.toBe("/test-results/verify-linger");
  });
});
