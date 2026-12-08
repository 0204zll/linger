#!/usr/bin/env node
// Cross-platform (Linux x64, macOS arm64, Windows x64) helper and live harness
// for the First-Run Local Model Setup (SETUP-01..12) and Settings -> Models
// (MOD-CAT/DL/INT/NET/LIFE/BYOK/VOICE/WEB/XPAGE-*) Test Maps.
//
// Provides:
//   - Authoritative 57-case permanent Case ID inventory and platform matrix
//   - Isolated sandbox path resolution (macOS /private/tmp check, default-home guard)
//   - GPU/VRAM probing and highest-free-VRAM CUDA device selection
//   - Sealed localmodels kit (.verified.json + 0500/0400) & redacted sandbox state inspection
//   - On-disk partial file inventory and breakpoint-resume proof evaluation
//   - Ephemeral loopback OpenAI-compatible mock BYOK server (401/404/200)
//   - Safe sandbox cleanup (unlocking read-only sealed kits before removal)
//   - Standardized results.json + Markdown baseline report generator

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  isDirectRun,
  redactObject,
  snapshotHostProcesses,
} from "./host-helpers.mjs";
import { isDefaultUserHome } from "./verify-desktop-upgrade.mjs";

// --- Authoritative 57-Case Permanent Test Map Inventory --------------------

export const TEST_MAP_CASES = Object.freeze([
  // First-Run Local Model Setup (features/first-run-local-model-setup.md)
  {
    id: "SETUP-01",
    group: "setup",
    title: "Cold-start launch, intro handoff, kit download, SHA-256 & sealing",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-02",
    group: "setup",
    title: "Hardware/VRAM/RAM/disk probe, Step 1 card & auto-pick",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-03",
    group: "setup",
    title: "Step 2 model review, #model-sheet switch & custom drive validation",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-04",
    group: "setup",
    title:
      "Constrained/blocked-now/unavailable & Windows NVIDIA driver blocker",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-05",
    group: "setup",
    title: "Engine + recommended model download progress",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-06",
    group: "setup",
    title: "Mid-download switch-away & background handoff",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-07",
    group: "setup",
    title: "Mid-setup abnormal kill -> lock release -> reopen & resume",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-08",
    group: "setup",
    title: "Offline / unreachable proxy at setup -> bounded error -> recovery",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-09",
    group: "setup",
    title: "Skip local model via BYOK (3-field direct Pi) or Subscription",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-10",
    group: "setup",
    title: "Ready screen, Sign-in details, password change & main app handoff",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-11",
    group: "setup",
    title:
      "Post-setup on-disk state, Computer Online, Pi ready & starter reply",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "SETUP-12",
    group: "setup",
    title: "Post-setup Quit -> Reopen restore & offline.html Set Up Again",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: Discovery & Hardware (MOD-CAT-01..07)
  {
    id: "MOD-CAT-01",
    group: "mod-cat",
    title: "Navigation, /settings/local-models redirect, tabs & status dots",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-CAT-02",
    group: "mod-cat",
    title: "Recheck memory (202) & Details modal (pools, hardware, storage)",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-CAT-03",
    group: "mod-cat",
    title: "Catalog sections (Spotlight, Installed, Available) & badges",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-CAT-04",
    group: "mod-cat",
    title: "Multi-variant <Select> switcher & expand/collapse ModelFacts",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-CAT-05",
    group: "mod-cat",
    title: "Model storage open-folder row Desktop vs Web parity",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-CAT-06",
    group: "mod-cat",
    title: "ComputerPicker & No computers yet empty state",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-CAT-07",
    group: "mod-cat",
    title: "Offline banner/5s poll, read-only 403 & unavailable states",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: Download Lifecycle (MOD-DL-01..05)
  {
    id: "MOD-DL-01",
    group: "mod-dl",
    title: "Fresh download (202), live %/speed/ETA/mirror via SSE & completion",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-DL-02",
    group: "mod-dl",
    title: "Graceful Cancel mid-download (202) -> clean reset",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-DL-03",
    group: "mod-dl",
    title: "Retry / Resume download & Discard download after cancel/failure",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-DL-04",
    group: "mod-dl",
    title: "Concurrent download guard & 409 LOCAL_MODEL_JOB_RUNNING",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-DL-05",
    group: "mod-dl",
    title:
      "Reload/reopen/Go Daemon restart -> zero-Python adopted job recovery",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: Abnormal Interruption & Breakpoint Resume (MOD-INT-01..03)
  {
    id: "MOD-INT-01",
    group: "mod-int",
    title: "Hard kill (SIGKILL/taskkill /F) mid-download -> partial disk proof",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-INT-02",
    group: "mod-int",
    title: "Breakpoint resume after hard kill (continues from partial offset)",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-INT-03",
    group: "mod-int",
    title:
      "Abrupt network drop mid-download -> reconnect -> SHA-256 completion",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: Network Switching & Resilience (MOD-NET-01..05)
  {
    id: "MOD-NET-01",
    group: "mod-net",
    title:
      "Auto-only download source (selector hidden), silent auto convergence & 409 lock",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-NET-02",
    group: "mod-net",
    title: "System proxy inheritance with loopback Proxy: nil bypass",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-NET-03",
    group: "mod-net",
    title:
      "Unreachable proxy / offline error UX (bounded timeout, no stuck UI)",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-NET-04",
    group: "mod-net",
    title: "Online recovery after network outage / proxy fix without restart",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-NET-05",
    group: "mod-net",
    title: "Offline local inference once downloaded & loaded",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: Load / Inference / Unload / Switch / Uninstall (MOD-LIFE-01..07)
  {
    id: "MOD-LIFE-01",
    group: "mod-life",
    title:
      "Load idle model, concurrency probe, /health 200, VRAM delta & Pi sync",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-LIFE-02",
    group: "mod-life",
    title: "Real inference & Room chat completion smoke + fresh reload read",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-LIFE-03",
    group: "mod-life",
    title: "Unload model (dialog when used_by) -> engine exit & VRAM reclaimed",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-LIFE-04",
    group: "mod-life",
    title: "Switch model, Make room (unload_first) & Load Anyway (force: true)",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-LIFE-05",
    group: "mod-life",
    title:
      "Uninstall / Remove idle model -> disk reclaimed & UI returns to Available",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-LIFE-06",
    group: "mod-life",
    title:
      "Uninstall / Remove active loaded model -> engine stop, VRAM & disk freed",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-LIFE-07",
    group: "mod-life",
    title: "Quit -> Reopen startup restore & crash/service-kill recovery",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: BYOK (MOD-BYOK-01..07)
  {
    id: "MOD-BYOK-01",
    group: "mod-byok",
    title: "3-field direct-Pi BYOK form, URL validation & SSRF refusal",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-BYOK-02",
    group: "mod-byok",
    title:
      "Invalid key (409 BYOK_AUTH_FAILED / 401) & bad path (404) sticky alert",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-BYOK-03",
    group: "mod-byok",
    title: "List models combobox & valid Test (Connected auto-fading toast)",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-BYOK-04",
    group: "mod-byok",
    title:
      "Save & Switch to BYOK, Active-Run guard (409) & local VRAM coexistence",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-BYOK-05",
    group: "mod-byok",
    title:
      "Saved Connection Card, same-origin reuse, tab draft & discard blocker",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-BYOK-06",
    group: "mod-byok",
    title: "Real BYOK Room turn & secrecy audit (0600 byok.json, zero leaks)",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-BYOK-07",
    group: "mod-byok",
    title: "Switch back BYOK -> Local model via inline Switch",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Settings -> Models: Voice STT & TTS Models (MOD-VOICE-01..06)
  {
    id: "MOD-VOICE-01",
    group: "mod-voice",
    title: "Voice tab STT/TTS active catalog, retired filtering & 503 gating",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-VOICE-02",
    group: "mod-voice",
    title:
      "Review model license opt-in modal (SenseVoice & MOSS) vs Apache-2.0",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-VOICE-03",
    group: "mod-voice",
    title:
      "STT model download, cancel, Use activation & Delete speech-to-text model",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-VOICE-04",
    group: "mod-voice",
    title: "TTS model download, cancel, Use, synthesis (WAV/PCM16) & delete",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-VOICE-05",
    group: "mod-voice",
    title: "Voice <-> Models cross-links & Voice tab green/red status dots",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-VOICE-06",
    group: "mod-voice",
    title: "VRAM coexistence (yield_to_llm) & GPU fallback reporting",
    platforms: {
      web: "partial",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Web & Cross-Platform Parity (MOD-WEB-01..04)
  {
    id: "MOD-WEB-01",
    group: "mod-web",
    title:
      "Standalone Web browser vs Desktop embedded window parity & 0 errors",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-WEB-02",
    group: "mod-web",
    title:
      "Responsive layout (1440x900 & 390x844) & non-truncated status lines",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
  {
    id: "MOD-WEB-03",
    group: "mod-web",
    title:
      "Isolated real-stack Web proof (VERIFY_MODELS_SETUP=1 & VERIFY_VOICE=1)",
    platforms: {
      web: "required",
      linux: "na",
      darwin: "na",
      win32: "na",
    },
  },
  {
    id: "MOD-WEB-04",
    group: "mod-web",
    title:
      "OS-specific invariants (Linux CUDA/0500, macOS Metal/TCC, Windows CUDA/DACL)",
    platforms: {
      web: "na",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },

  // Cross-Page Cache & Non-Interference (MOD-XPAGE-01)
  {
    id: "MOD-XPAGE-01",
    group: "mod-xpage",
    title:
      "SPA navigation between Settings Models (absent-first cache) and non-Pi Agent chat preserves pill, tooltip, dialog & profile",
    platforms: {
      web: "required",
      linux: "required",
      darwin: "required",
      win32: "required",
    },
  },
]);

export const ALL_TEST_MAP_CASE_IDS = Object.freeze(
  TEST_MAP_CASES.map((entry) => entry.id),
);

// --- Exported pure helpers -------------------------------------------------

export function normalizePlatformName(input = process.platform) {
  const lower = String(input ?? process.platform)
    .trim()
    .toLowerCase();
  if (lower === "macos" || lower === "osx" || lower === "darwin") {
    return "darwin";
  }
  if (lower === "windows" || lower === "win" || lower === "win32") {
    return "win32";
  }
  if (lower === "linux") return "linux";
  if (lower === "web") return "web";
  throw new Error(`Unsupported platform: ${String(input)}`);
}

export function filterCasesForPlatform({
  platform = process.platform,
  filter = "all",
  includePartial = true,
} = {}) {
  const normalizedPlatform = normalizePlatformName(platform);
  const rawFilter = String(filter ?? "all")
    .trim()
    .toLowerCase();
  const tokens = rawFilter
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  return TEST_MAP_CASES.filter((entry) => {
    const level = entry.platforms[normalizedPlatform];
    if (level === "na") return false;
    if (level === "partial" && !includePartial) return false;
    if (tokens.length === 0 || tokens.includes("all")) return true;
    const idLower = entry.id.toLowerCase();
    const groupLower = entry.group.toLowerCase();
    return tokens.some((token) => {
      if (token === "models") return groupLower.startsWith("mod-");
      if (token === "setup") return groupLower === "setup";
      return (
        idLower === token ||
        groupLower === token ||
        idLower.startsWith(`${token}-`)
      );
    });
  });
}

function isSameOrDescendant(candidate, base, pathImpl, caseInsensitive) {
  const norm = (value) => (caseInsensitive ? value.toLowerCase() : value);
  const rel = pathImpl.relative(norm(base), norm(candidate));
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${pathImpl.sep}`) &&
      !pathImpl.isAbsolute(rel))
  );
}

function assertSafeSandboxPath(
  targetPath,
  { label, pathImpl, normalizedPlatform, canonicalizePath, homeDir, tmpDir },
) {
  const caseInsensitive = normalizedPlatform === "win32";
  const norm = (value) => (caseInsensitive ? value.toLowerCase() : value);
  const resolved = canonicalizePath(targetPath);

  if (pathImpl.dirname(resolved) === resolved) {
    throw new Error(`Refusing filesystem root as ${label}: ${resolved}`);
  }

  const tempRoots = new Set();
  if (normalizedPlatform === "win32") {
    tempRoots.add("C:\\Temp");
    tempRoots.add("C:\\Windows\\Temp");
  } else {
    tempRoots.add("/tmp");
    tempRoots.add("/private/tmp");
    tempRoots.add("/var/tmp");
    tempRoots.add("/private/var/tmp");
  }
  if (typeof tmpDir === "string" && tmpDir.trim().length > 0) {
    const resolvedTmp = pathImpl.resolve(tmpDir);
    tempRoots.add(resolvedTmp);
    tempRoots.add(canonicalizePath(resolvedTmp));
    if (normalizedPlatform === "darwin") {
      if (resolvedTmp === "/tmp" || resolvedTmp.startsWith("/tmp/")) {
        tempRoots.add(`/private${resolvedTmp}`);
      }
      if (resolvedTmp === "/var" || resolvedTmp.startsWith("/var/")) {
        tempRoots.add(`/private${resolvedTmp}`);
      }
    }
  }
  for (const tempRoot of tempRoots) {
    // Reject temp roots themselves and any ancestor (e.g., /var, /private, C:\Windows, AppData).
    if (isSameOrDescendant(tempRoot, resolved, pathImpl, caseInsensitive)) {
      throw new Error(
        `Refusing temp root or ancestor directory as ${label}; use a dedicated subdirectory: ${resolved}`,
      );
    }
  }

  if (typeof homeDir === "string" && homeDir.trim().length > 0) {
    const resolvedHomes = new Set([
      pathImpl.resolve(homeDir),
      canonicalizePath(homeDir),
    ]);
    for (const resolvedHome of resolvedHomes) {
      if (
        norm(resolved) === norm(resolvedHome) ||
        isSameOrDescendant(resolvedHome, resolved, pathImpl, caseInsensitive)
      ) {
        throw new Error(
          `Refusing user home or ancestor directory as ${label}: ${resolved}`,
        );
      }
      const protectedHomes = new Set([
        pathImpl.resolve(resolvedHome, ".simplexai"),
        canonicalizePath(pathImpl.resolve(resolvedHome, ".simplexai")),
        pathImpl.resolve(resolvedHome, ".linger"),
        canonicalizePath(pathImpl.resolve(resolvedHome, ".linger")),
      ]);
      for (const defaultHome of protectedHomes) {
        if (
          isSameOrDescendant(
            resolved,
            defaultHome,
            pathImpl,
            caseInsensitive,
          ) ||
          isSameOrDescendant(defaultHome, resolved, pathImpl, caseInsensitive)
        ) {
          throw new Error(
            `Refusing to use default Linger/Simplex user home as ${label}: ${resolved}`,
          );
        }
      }
    }
  }

  if (isDefaultUserHome(resolved, homeDir)) {
    throw new Error(
      `Refusing to use default Linger/Simplex user home as ${label}: ${resolved}`,
    );
  }
}

function resolveDeepestExisting(resolved, pathImpl, resolveFn) {
  let current = resolved;
  const tail = [];
  while (true) {
    try {
      const real = resolveFn(current);
      return tail.length > 0 ? pathImpl.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (code && code !== "ENOENT" && code !== "ENOTDIR") {
        return resolved;
      }
      const parent = pathImpl.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(pathImpl.basename(current));
      current = parent;
    }
  }
}

export function resolveSandboxPaths({
  sandboxDir,
  lingerHome: lingerHomeOverride,
  platform = process.platform,
  homeDir = homedir(),
  tmpDir = tmpdir(),
  realpathFn,
} = {}) {
  if (typeof sandboxDir !== "string" || sandboxDir.trim().length === 0) {
    throw new Error("sandboxDir is required");
  }
  const normalizedPlatform = normalizePlatformName(platform);
  const hostPlatform = normalizePlatformName(process.platform);
  const pathImpl = normalizedPlatform === "win32" ? path.win32 : path.posix;
  const activeRealpathFn =
    typeof realpathFn === "function"
      ? realpathFn
      : normalizedPlatform === hostPlatform
        ? (realpathSync.native ?? realpathSync)
        : null;

  function canonicalizePath(target) {
    let resolved = pathImpl.resolve(target);
    if (normalizedPlatform === "darwin") {
      if (resolved === "/tmp" || resolved.startsWith("/tmp/")) {
        resolved = `/private${resolved}`;
      } else if (resolved === "/var" || resolved.startsWith("/var/")) {
        resolved = `/private${resolved}`;
      }
    }
    if (activeRealpathFn) {
      resolved = resolveDeepestExisting(resolved, pathImpl, activeRealpathFn);
    }
    if (normalizedPlatform === "darwin") {
      if (resolved === "/tmp" || resolved.startsWith("/tmp/")) {
        resolved = `/private${resolved}`;
      } else if (resolved === "/var" || resolved.startsWith("/var/")) {
        resolved = `/private${resolved}`;
      }
      if (resolved === "/tmp" || resolved.startsWith("/tmp/")) {
        throw new Error(
          "macOS sandboxes must reside under /private/tmp (localmodels rejects symlinked /tmp)",
        );
      }
    }
    return resolved;
  }

  const root = canonicalizePath(sandboxDir);
  const lingerHome =
    typeof lingerHomeOverride === "string" &&
    lingerHomeOverride.trim().length > 0
      ? canonicalizePath(lingerHomeOverride)
      : pathImpl.join(root, "home");
  const userData = pathImpl.join(root, "userdata");
  const bridgeStateDir = pathImpl.join(root, "bridge");
  assertSafeSandboxPath(root, {
    label: "sandbox",
    pathImpl,
    normalizedPlatform,
    canonicalizePath,
    homeDir,
    tmpDir,
  });
  assertSafeSandboxPath(lingerHome, {
    label: "lingerHome",
    pathImpl,
    normalizedPlatform,
    canonicalizePath,
    homeDir,
    tmpDir,
  });

  const localModelsRoot = pathImpl.join(lingerHome, "runtime", "localmodels");
  const stateDir = pathImpl.join(localModelsRoot, "state");
  return {
    root,
    lingerHome,
    userData,
    bridgeStateDir,
    toolsDir: pathImpl.join(lingerHome, "tools", "localmodels"),
    localServerJson: pathImpl.join(lingerHome, "desktop", "local-server.json"),
    configJson: pathImpl.join(userData, "config.json"),
    credentialJson: pathImpl.join(userData, "computer", "credential.json"),
    daemonStateDir: pathImpl.join(userData, "computer", "state"),
    localModelsRoot,
    modelsDir: pathImpl.join(localModelsRoot, "models"),
    stateDir,
    planJson: pathImpl.join(localModelsRoot, "plan.json"),
    resumeModelsFile: pathImpl.join(localModelsRoot, "resume-models.json"),
    modelSourceJson: pathImpl.join(stateDir, "model-source.json"),
    piModelsJson: pathImpl.join(
      stateDir,
      "pi-home",
      ".pi",
      "agent",
      "models.json",
    ),
    byokJson: pathImpl.join(stateDir, "byok.json"),
    regionFile: pathImpl.join(lingerHome, "installer", "region.json"),
    legacyRegionFile: pathImpl.join(lingerHome, "runtime", "region.json"),
    localmodelsRegionFile: pathImpl.join(stateDir, "region.json"),
    quitStopLog: pathImpl.join(lingerHome, "installer", "quit-stop.log"),
  };
}

export function selectBestCudaGpu(nvidiaSmiCsv) {
  const gpus = [];
  for (const rawLine of String(nvidiaSmiCsv ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 5) continue;
    const index = Number(parts[0]);
    const name = parts[1];
    const totalMiB = Number(parts[2].replace(/\s*MiB$/i, ""));
    const usedMiB = Number(parts[3].replace(/\s*MiB$/i, ""));
    const freeMiB = Number(parts[4].replace(/\s*MiB$/i, ""));
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      !Number.isFinite(totalMiB) ||
      !Number.isFinite(usedMiB) ||
      !Number.isFinite(freeMiB)
    ) {
      continue;
    }
    gpus.push({ index, name, totalMiB, usedMiB, freeMiB });
  }
  if (gpus.length === 0) return { best: null, gpus: [] };
  const sorted = [...gpus].sort(
    (a, b) => b.freeMiB - a.freeMiB || a.index - b.index,
  );
  return { best: sorted[0], gpus };
}

export function probeHostGpu(platform = process.platform) {
  const normalized = normalizePlatformName(platform);
  if (normalized === "darwin") {
    const mem = spawnSync("sysctl", ["-n", "hw.memsize"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    const brand = spawnSync("sysctl", ["-n", "machdep.cpu.brand_string"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    const totalBytes = Number(String(mem.stdout ?? "").trim());
    return {
      platform: normalized,
      kind: "unified",
      chip: String(brand.stdout ?? "").trim() || "Apple Silicon",
      totalMiB: Number.isFinite(totalBytes)
        ? Math.round(totalBytes / (1024 * 1024))
        : null,
      best: null,
      gpus: [],
    };
  }
  const smi = spawnSync(
    "nvidia-smi",
    [
      "--query-gpu=index,name,memory.total,memory.used,memory.free",
      "--format=csv,noheader,nounits",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (smi.error || smi.status !== 0) {
    return {
      platform: normalized,
      kind: "none",
      error:
        smi.error?.message ?? (smi.stderr || "nvidia-smi unavailable").trim(),
      best: null,
      gpus: [],
    };
  }
  const parsed = selectBestCudaGpu(smi.stdout);
  return {
    platform: normalized,
    kind: parsed.gpus.length > 0 ? "cuda" : "none",
    ...parsed,
  };
}

export function sumPartRangesBytes(rangesFilePath) {
  if (!rangesFilePath || !existsSync(rangesFilePath)) return null;
  let raw;
  try {
    raw = readFileSync(rangesFilePath, "utf8").trim();
  } catch {
    return null;
  }
  if (!raw) return 0;

  // Support JSON range maps (e.g., [[start, end]], { ranges/completed: [[s, e]] }, [{ start, end }])
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.ranges)
          ? parsed.ranges
          : Array.isArray(parsed?.completed)
            ? parsed.completed
            : Array.isArray(parsed?.chunks)
              ? parsed.chunks
              : null;
      if (!list) return null;
      let sum = 0;
      for (const item of list) {
        if (Array.isArray(item) && item.length >= 2) {
          const start = Number(item[0]);
          const end = Number(item[1]);
          if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
            return null;
          }
          sum += end - start;
        } else if (item && typeof item === "object") {
          const start = Number(item.start ?? item.offset);
          const end = Number(item.end);
          const len = Number(item.length ?? item.bytes ?? item.done);
          if (Number.isFinite(len) && len >= 0) {
            sum += len;
          } else if (
            Number.isFinite(start) &&
            Number.isFinite(end) &&
            end >= start
          ) {
            sum += end - start;
          } else {
            return null;
          }
        } else {
          return null;
        }
      }
      return sum;
    } catch {
      return null;
    }
  }

  // Support plain line-based range entries: "start-end", "start..end", "start:end", or "start end"
  let sum = 0;
  let matchedAny = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(\d+)\s*(?:-|\.\.|:|,|\s+)\s*(\d+)$/.exec(line);
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      return null;
    }
    sum += end - start;
    matchedAny = true;
  }
  return matchedAny ? sum : null;
}

export function inspectPartialFiles(modelsDir, { lstatFn = lstatSync } = {}) {
  if (!modelsDir || !existsSync(modelsDir)) {
    return {
      exists: false,
      totalBytes: 0,
      allocatedBytes: 0,
      partialBytes: 0,
      partialAllocatedBytes: 0,
      files: [],
    };
  }
  const files = [];
  let totalBytes = 0;
  let allocatedBytes = 0;
  let partialBytes = 0;
  let partialAllocatedBytes = 0;
  let hasUnknownAllocated = false;
  let hasUnknownPartialAllocated = false;

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      let st;
      try {
        st = lstatFn(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(fullPath);
      } else if (st.isFile()) {
        const rel = path
          .relative(modelsDir, fullPath)
          .split(path.sep)
          .join("/");
        const lower = rel.toLowerCase();
        const isRangeFile = lower.endsWith(".part.ranges");
        const isPartFile = lower.endsWith(".part");
        const isPartial =
          isRangeFile ||
          isPartFile ||
          lower.endsWith(".incomplete") ||
          lower.endsWith(".tmp") ||
          lower.endsWith(".download") ||
          lower.includes("/.cache/") ||
          lower.includes("/blobs/");
        // Localmodels preallocates sparse .gguf.part files alongside .part.ranges.
        // Prefer exact .part.ranges sum, else POSIX st.blocks*512, else null for
        // partial files when st.blocks is unavailable (Windows) so sparse st.size
        // is never reported as written bytes.
        let diskAllocated = null;
        if (isPartFile) {
          const rangesSum = sumPartRangesBytes(`${fullPath}.ranges`);
          if (rangesSum !== null) {
            diskAllocated = Math.min(st.size, rangesSum);
          }
        }
        if (diskAllocated === null) {
          if (Number.isFinite(st.blocks) && st.blocks >= 0) {
            diskAllocated = Math.min(st.size, st.blocks * 512);
          } else if (!isPartial || isRangeFile) {
            diskAllocated = st.size;
          }
        }
        totalBytes += st.size;
        if (diskAllocated === null) {
          hasUnknownAllocated = true;
        } else {
          allocatedBytes += diskAllocated;
        }
        if (isPartial) {
          partialBytes += st.size;
          if (diskAllocated === null) {
            hasUnknownPartialAllocated = true;
          } else {
            partialAllocatedBytes += diskAllocated;
          }
        }
        files.push({
          relativePath: rel,
          bytes: st.size,
          allocatedBytes: diskAllocated,
          isPartial,
          isRangeFile,
          mtimeMs: Math.round(st.mtimeMs),
        });
      }
    }
  }

  walk(modelsDir);
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    exists: true,
    totalBytes,
    allocatedBytes: hasUnknownAllocated ? null : allocatedBytes,
    partialBytes,
    partialAllocatedBytes: hasUnknownPartialAllocated
      ? null
      : partialAllocatedBytes,
    files,
  };
}

export function evaluateBreakpointResume({
  preKillBytes,
  firstResumeBytes,
  finalBytes,
  finalState,
} = {}) {
  const pre = Number(preKillBytes);
  const resume = Number(firstResumeBytes);
  const fin = Number(finalBytes);
  const checks = [
    {
      name: "partial_bytes_before_kill",
      ok: Number.isFinite(pre) && pre > 0,
      detail: `preKillBytes=${pre}`,
    },
    {
      name: "resumed_without_zero_reset",
      ok: Number.isFinite(resume) && Number.isFinite(pre) && resume >= pre,
      detail: `firstResumeBytes=${resume} vs preKillBytes=${pre}`,
    },
    {
      name: "final_size_at_least_partial",
      ok: Number.isFinite(fin) && Number.isFinite(pre) && fin >= pre,
      detail: `finalBytes=${fin}`,
    },
    {
      name: "terminal_idle_state",
      ok: finalState === "idle" || finalState === "loaded",
      detail: `finalState=${String(finalState)}`,
    },
  ];
  return {
    passed: checks.every((check) => check.ok),
    checks,
  };
}

function normalizeKitPathKey(target, normalizedPlatform) {
  const pathImpl = normalizedPlatform === "win32" ? path.win32 : path.posix;
  const resolved = pathImpl.resolve(target);
  return normalizedPlatform === "win32" ? resolved.toLowerCase() : resolved;
}

function readActiveKitDirs(toolsDir, normalizedPlatform) {
  const dirs = new Set();
  const activePath = path.join(toolsDir, "active.json");
  if (!existsSync(activePath)) return dirs;
  const pathImpl = normalizedPlatform === "win32" ? path.win32 : path.posix;
  try {
    const parsed = JSON.parse(readFileSync(activePath, "utf8"));
    const candidates = [parsed?.kitDir, parsed?.previous?.kitDir];
    for (const candidate of candidates) {
      if (typeof candidate !== "string" || candidate.trim().length === 0) {
        continue;
      }
      const trimmed = candidate.trim();
      const resolved = pathImpl.isAbsolute(trimmed)
        ? pathImpl.resolve(trimmed)
        : pathImpl.resolve(toolsDir, trimmed);
      dirs.add(normalizeKitPathKey(resolved, normalizedPlatform));
      try {
        const real = (realpathSync.native ?? realpathSync)(trimmed);
        dirs.add(normalizeKitPathKey(real, normalizedPlatform));
      } catch {
        // Keep unresolved path when target cannot be canonicalized yet.
      }
    }
  } catch {
    // Ignore unreadable or malformed active.json during inspection.
  }
  return dirs;
}

export function inspectSealedKit(
  lingerHome,
  platform = process.platform,
  { runCommandFn = spawnSync } = {},
) {
  const normalized = normalizePlatformName(platform);
  const toolsDir = path.join(lingerHome, "tools", "localmodels");
  if (!existsSync(toolsDir)) {
    return { found: false, kits: [] };
  }
  const activeKitDirs = readActiveKitDirs(toolsDir, normalized);
  const kits = [];
  for (const entry of readdirSync(toolsDir, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name === "lock" ||
      entry.name === ".staging" ||
      entry.name.startsWith(".") ||
      entry.name.startsWith("pending-")
    ) {
      continue;
    }
    const kitDir = path.join(toolsDir, entry.name);
    const resolvedKey = normalizeKitPathKey(kitDir, normalized);
    let canonicalKey = resolvedKey;
    try {
      canonicalKey = normalizeKitPathKey(
        (realpathSync.native ?? realpathSync)(kitDir),
        normalized,
      );
    } catch {
      // Keep resolvedKey when realpath is unavailable.
    }
    const inActiveRecord =
      activeKitDirs.has(resolvedKey) || activeKitDirs.has(canonicalKey);
    const siblingVerifiedPath = `${kitDir}.verified.json`;
    const innerVerifiedPath = path.join(kitDir, ".verified.json");
    const verifiedPath = existsSync(siblingVerifiedPath)
      ? siblingVerifiedPath
      : innerVerifiedPath;
    const hasVerifiedStamp = existsSync(verifiedPath);
    const dirMode = statSync(kitDir).mode & 0o777;
    let sealed;
    if (normalized === "win32") {
      // On Windows, pinned kits leave kitDir writable while individual kit files
      // (such as tool.json) are sealed read-only (0o400). Go-unpacked decoupled
      // kits referenced in active.json keep tool.json writable (0o600) and protect
      // it with owner+SYSTEM NTFS ACLs (privatefs.ProtectFile).
      const toolJsonPath = path.join(kitDir, "tool.json");
      if (existsSync(toolJsonPath)) {
        const readOnly = (statSync(toolJsonPath).mode & 0o200) === 0;
        if (readOnly) {
          sealed = true;
        } else if (inActiveRecord) {
          const aclStat = statPrivateFileOnly(toolJsonPath, {
            platform: "win32",
            runCommandFn,
          });
          sealed = aclStat.ownerPrivate === true;
        } else {
          sealed = false;
        }
      } else {
        const topFiles = readdirSync(kitDir, { withFileTypes: true }).filter(
          (child) => child.isFile(),
        );
        if (
          topFiles.length > 0 &&
          topFiles.every(
            (child) =>
              (statSync(path.join(kitDir, child.name)).mode & 0o200) === 0,
          )
        ) {
          sealed = true;
        } else if (inActiveRecord) {
          const aclStat = statPrivateFileOnly(kitDir, {
            platform: "win32",
            runCommandFn,
          });
          sealed = aclStat.ownerPrivate === true;
        } else {
          sealed = topFiles.length === 0 && (dirMode & 0o200) === 0;
        }
      }
    } else if (normalized === "linux") {
      // Current Linux builds and Go's decoupled kit updater publish owner-private
      // 0o700 kit directories; legacy Linux fixtures may still be sealed 0o500.
      sealed =
        (dirMode & 0o077) === 0 && (dirMode === 0o700 || dirMode === 0o500);
    } else {
      // macOS pinned kits are sealed 0o500; Go-unpacked decoupled kits referenced
      // in active.json use owner-private 0o700.
      sealed =
        (dirMode & 0o077) === 0 &&
        (dirMode === 0o500 || (inActiveRecord && dirMode === 0o700));
    }
    let stampSummary = null;
    if (hasVerifiedStamp) {
      try {
        const parsed = JSON.parse(readFileSync(verifiedPath, "utf8"));
        const stampEntries =
          parsed.stamps && typeof parsed.stamps === "object"
            ? Object.keys(parsed.stamps)
            : [];
        const manifestSha256 = parsed.manifestSha256 ?? null;
        stampSummary = {
          manifestSha256,
          stampCount: stampEntries.length,
          version: parsed.version ?? parsed.packageVersion ?? null,
          sha256:
            manifestSha256 ?? parsed.sha256 ?? parsed.archiveSha256 ?? null,
          stampFile: path.basename(verifiedPath),
        };
      } catch {
        stampSummary = { parseError: true };
      }
    }
    kits.push({
      dirName: entry.name,
      dirModeOctal: `0${dirMode.toString(8)}`,
      hasVerifiedStamp,
      inActiveRecord,
      sealed,
      stampSummary,
    });
  }
  return { found: kits.length > 0, kits };
}

function safeReadRedactedJson(filePath) {
  if (!existsSync(filePath)) return { exists: false };
  const mode = statSync(filePath).mode & 0o777;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return {
      exists: true,
      modeOctal: `0${mode.toString(8)}`,
      data: redactObject(parsed),
    };
  } catch (error) {
    return {
      exists: true,
      modeOctal: `0${mode.toString(8)}`,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

const WINDOWS_SYSTEM_SID = "S-1-5-18";

export function buildWindowsPrivateAclScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
    "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)",
    "$target = [Console]::In.ReadToEnd().Trim()",
    "if ([string]::IsNullOrWhiteSpace($target)) { throw 'TARGET_REQUIRED' }",
    "$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$acl = Get-Acl -LiteralPath $target",
    "$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))",
    "$allowSids = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique)",
    "$denySids = @($rules | Where-Object { $_.AccessControlType -eq 'Deny' } | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique)",
    "$payload = [pscustomobject]@{ currentUserSid = $currentSid; areAccessRulesProtected = [bool]$acl.AreAccessRulesProtected; allowSids = $allowSids; denySids = $denySids }",
    "$json = $payload | ConvertTo-Json -Compress -Depth 3",
    "$bytes = [Text.Encoding]::UTF8.GetBytes($json)",
    "$out = [Console]::OpenStandardOutput()",
    "$out.Write($bytes, 0, $bytes.Length)",
    "$out.Flush()",
  ].join("\n");
}

export function evaluateWindowsPrivateAcl(rawInput) {
  let parsed;
  if (typeof rawInput === "string") {
    const cleaned = rawInput.replace(/^\uFEFF/, "").trim();
    if (!cleaned) {
      return {
        checked: false,
        currentUserSid: null,
        areAccessRulesProtected: false,
        allowSids: [],
        unexpectedAllowSids: [],
        currentUserAllowed: false,
        ownerPrivate: false,
        error: "Empty Windows ACL payload",
      };
    }
    try {
      parsed = JSON.parse(cleaned);
    } catch (error) {
      return {
        checked: false,
        currentUserSid: null,
        areAccessRulesProtected: false,
        allowSids: [],
        unexpectedAllowSids: [],
        currentUserAllowed: false,
        ownerPrivate: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  } else if (rawInput && typeof rawInput === "object") {
    parsed = rawInput;
  } else {
    return {
      checked: false,
      currentUserSid: null,
      areAccessRulesProtected: false,
      allowSids: [],
      unexpectedAllowSids: [],
      currentUserAllowed: false,
      ownerPrivate: false,
      error: "Invalid Windows ACL payload",
    };
  }

  const currentUserSid =
    typeof parsed.currentUserSid === "string" &&
    parsed.currentUserSid.trim().length > 0
      ? parsed.currentUserSid.trim().toUpperCase()
      : null;
  const rawAllow = Array.isArray(parsed.allowSids)
    ? parsed.allowSids
    : typeof parsed.allowSids === "string"
      ? [parsed.allowSids]
      : [];
  const allowSids = [
    ...new Set(
      rawAllow
        .map((sid) =>
          String(sid ?? "")
            .trim()
            .toUpperCase(),
        )
        .filter(Boolean),
    ),
  ];
  const allowedSet = new Set(
    [currentUserSid, WINDOWS_SYSTEM_SID].filter(Boolean),
  );
  const unexpectedAllowSids = allowSids.filter((sid) => !allowedSet.has(sid));
  const currentUserAllowed =
    currentUserSid !== null && allowSids.includes(currentUserSid);
  const areAccessRulesProtected = Boolean(parsed.areAccessRulesProtected);

  return {
    checked: currentUserSid !== null,
    currentUserSid,
    areAccessRulesProtected,
    allowSids,
    unexpectedAllowSids,
    currentUserAllowed,
    // Matches packages/service-kit/src/windows-private.ts: every Allow SID
    // must be in [currentUserSid, S-1-5-18] and the current user must be allowed.
    ownerPrivate:
      currentUserSid !== null &&
      currentUserAllowed &&
      unexpectedAllowSids.length === 0,
  };
}

export function statPrivateFileOnly(
  filePath,
  { platform = process.platform, runCommandFn = spawnSync } = {},
) {
  if (!existsSync(filePath)) return { exists: false };
  const normalized = normalizePlatformName(platform);
  const st = statSync(filePath);
  const mode = st.mode & 0o777;
  if (normalized === "win32") {
    const systemRoot =
      (typeof process.env.SystemRoot === "string"
        ? process.env.SystemRoot.trim()
        : "") || "C:\\Windows";
    const powershellExe = path.win32.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const encodedCommand = Buffer.from(
      buildWindowsPrivateAclScript(),
      "utf16le",
    ).toString("base64");
    const res = runCommandFn(
      powershellExe,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand],
      {
        input: filePath,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      },
    );
    const windowsAcl =
      !res?.error && res?.status === 0
        ? evaluateWindowsPrivateAcl(res.stdout)
        : {
            checked: false,
            currentUserSid: null,
            areAccessRulesProtected: false,
            allowSids: [],
            unexpectedAllowSids: [],
            currentUserAllowed: false,
            ownerPrivate: false,
            error:
              res?.error?.message ??
              String(res?.stderr || "PowerShell Get-Acl unavailable").trim(),
          };
    return {
      exists: true,
      sizeBytes: st.size,
      modeOctal: `0${mode.toString(8)}`,
      ownerPrivatePosix: null,
      windowsAcl,
      ownerPrivate: windowsAcl.ownerPrivate,
    };
  }
  const ownerPrivatePosix = (mode & 0o077) === 0;
  return {
    exists: true,
    sizeBytes: st.size,
    modeOctal: `0${mode.toString(8)}`,
    ownerPrivatePosix,
    ownerPrivate: ownerPrivatePosix,
  };
}

export function inspectSandboxState(
  sandboxDir,
  platformOrOptions = process.platform,
) {
  const opts =
    typeof platformOrOptions === "string"
      ? { platform: platformOrOptions }
      : { ...(platformOrOptions ?? {}) };
  const platform = opts.platform ?? process.platform;
  const paths = resolveSandboxPaths({
    sandboxDir,
    lingerHome: opts.lingerHome,
    platform,
    homeDir: opts.homeDir,
    tmpDir: opts.tmpDir,
  });
  const statOpts = { platform, runCommandFn: opts.runCommandFn };
  return {
    sandboxRoot: paths.root,
    lingerHome: paths.lingerHome,
    sealedKit: inspectSealedKit(paths.lingerHome, platform, statOpts),
    localServer: safeReadRedactedJson(paths.localServerJson),
    config: safeReadRedactedJson(paths.configJson),
    plan: safeReadRedactedJson(paths.planJson),
    modelSource: safeReadRedactedJson(paths.modelSourceJson),
    resumeModels: safeReadRedactedJson(paths.resumeModelsFile),
    region: safeReadRedactedJson(paths.regionFile),
    legacyRegion: safeReadRedactedJson(paths.legacyRegionFile),
    localmodelsRegion: safeReadRedactedJson(paths.localmodelsRegionFile),
    // Never read contents of credential, BYOK key, or direct-Pi models files; inspect mode/ACL/size only.
    credentialFile: statPrivateFileOnly(paths.credentialJson, statOpts),
    byokFile: statPrivateFileOnly(paths.byokJson, statOpts),
    piModelsFile: statPrivateFileOnly(paths.piModelsJson, statOpts),
    modelsDisk: inspectPartialFiles(paths.modelsDir),
  };
}

export function safeRemoveSandbox(
  sandboxDir,
  {
    platform = process.platform,
    homeDir = homedir(),
    tmpDir = tmpdir(),
    lingerHome,
    realpathFn,
    runCommandFn = spawnSync,
    existsFn = existsSync,
    rmFn = rmSync,
  } = {},
) {
  const paths = resolveSandboxPaths({
    sandboxDir,
    lingerHome,
    platform,
    homeDir,
    tmpDir,
    realpathFn,
  });
  const normalized = normalizePlatformName(platform);
  const pathImpl = normalized === "win32" ? path.win32 : path.posix;
  if (
    !isSameOrDescendant(
      paths.lingerHome,
      paths.root,
      pathImpl,
      normalized === "win32",
    )
  ) {
    throw new Error(
      `Refusing cleanup-sandbox with out-of-tree --linger-home (${paths.lingerHome} is outside ${paths.root}); keep --linger-home inside --sandbox or clean it explicitly.`,
    );
  }
  if (!existsFn(paths.root)) {
    return { removed: false, reason: "not_found", root: paths.root };
  }
  if (normalized === "win32") {
    // Clear ReadOnly/System/Hidden attributes on sealed kit trees without
    // traversing symbolic links or directory junctions (/L) before rmSync.
    runCommandFn(
      "attrib",
      ["-R", "-S", "-H", path.win32.join(paths.root, "*"), "/S", "/D", "/L"],
      {
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      },
    );
    runCommandFn("attrib", ["-R", "-S", "-H", paths.root, "/L"], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
  } else {
    function unlock(target) {
      let st;
      try {
        st = lstatSync(target);
      } catch {
        return;
      }
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        try {
          chmodSync(target, 0o700);
        } catch {
          // Best-effort unlock.
        }
        for (const entry of readdirSync(target)) {
          unlock(path.join(target, entry));
        }
      } else {
        try {
          chmodSync(target, 0o600);
        } catch {
          // Best-effort unlock.
        }
      }
    }
    unlock(paths.root);
  }
  rmFn(paths.root, { recursive: true, force: true });
  return { removed: true, root: paths.root };
}

export async function startMockByokServer({
  port = 0,
  validApiKey = `sk-mock-${randomBytes(8).toString("hex")}`,
  modelId = "mock-byok-model-1",
  contextWindow = 32768,
  replyPrefix = "BYOK-MOCK-OK",
} = {}) {
  const stats = { modelsCalls: 0, chatCalls: 0, authFailures: 0, notFound: 0 };

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = String(req.headers.authorization ?? "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";

    if (req.method === "GET" && parsed.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}\n');
      return;
    }

    if (bearer !== validApiKey) {
      stats.authFailures += 1;
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "Invalid API key provided to mock BYOK server",
            type: "authentication_error",
            code: "invalid_api_key",
          },
        }),
      );
      return;
    }

    if (req.method === "GET" && parsed.pathname === "/v1/models") {
      stats.modelsCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: modelId,
              object: "model",
              owned_by: "mock-byok",
              context_length: contextWindow,
            },
            {
              id: `${modelId}-alt`,
              object: "model",
              owned_by: "mock-byok",
              context_length: 16384,
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && parsed.pathname === "/v1/chat/completions") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        stats.chatCalls += 1;
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":{"message":"Invalid JSON"}}\n');
          return;
        }
        const reqModel = String(payload.model ?? "");
        if (reqModel !== modelId && reqModel !== `${modelId}-alt`) {
          stats.notFound += 1;
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: `Model '${reqModel}' not found`,
                type: "invalid_request_error",
                code: "model_not_found",
              },
            }),
          );
          return;
        }
        const replyText = `${replyPrefix}:${reqModel}`;
        if (payload.stream === true) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          const chunk = {
            id: "chatcmpl-mock-stream",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: reqModel,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: replyText },
                finish_reason: "stop",
              },
            ],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock-1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: reqModel,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: replyText },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 6,
              total_tokens: 18,
            },
          }),
        );
      });
      return;
    }

    stats.notFound += 1;
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: { message: `Unknown route ${parsed.pathname}` },
      }),
    );
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    chatUrl: `http://127.0.0.1:${boundPort}/v1/chat/completions`,
    modelsUrl: `http://127.0.0.1:${boundPort}/v1/models`,
    validApiKey,
    modelId,
    contextWindow,
    simulatedEndpoint: true,
    stats,
    close: () =>
      new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  };
}

export function formatBaselineReportMarkdown({
  title = "Models & First-Run Setup Baseline Report",
  metadata = {},
  results = [],
  bugs = [],
} = {}) {
  const byId = new Map(results.map((row) => [row.id, row]));
  const counts = { PASS: 0, FAIL: 0, "VERIFIED-UNREACHABLE": 0, SKIP: 0 };
  for (const row of results) {
    if (row.status in counts) counts[row.status] += 1;
  }
  const lines = [
    `# ${title}`,
    "",
    "## Run metadata",
    "",
    ...Object.entries(metadata).map(([k, v]) => `- **${k}:** ${String(v)}`),
    `- **Summary:** PASS=${counts.PASS}, FAIL=${counts.FAIL}, VERIFIED-UNREACHABLE=${counts["VERIFIED-UNREACHABLE"]}, SKIP=${counts.SKIP}`,
    "",
    "## Case results",
    "",
    "| Case ID | Platform | Status | Metrics / Detail | Evidence |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const spec of TEST_MAP_CASES) {
    const row = byId.get(spec.id);
    if (!row) continue;
    const esc = (value) =>
      String(value ?? "")
        .replace(/\|/g, "\\|")
        .replace(/\r?\n/g, " ");
    lines.push(
      `| \`${spec.id}\` | ${esc(row.platform ?? metadata.platform ?? "")} | **${esc(row.status)}** | ${esc(row.detail)} | ${esc(row.evidence ?? "")} |`,
    );
  }
  if (bugs.length > 0) {
    lines.push("", "## Product gaps / bugs found", "");
    for (const bug of bugs) {
      lines.push(
        `- **[${bug.severity}] ${bug.title}** (${bug.caseIds?.join(", ") ?? "general"}): ${bug.summary}`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --mode <mode> [options]",
      "",
      "Modes:",
      "  list-cases       Print permanent Test Map Case IDs for a platform",
      "  gpu-probe        Probe NVIDIA CUDA GPUs (selects highest free VRAM) or macOS unified memory",
      "  inspect-sandbox  Inspect redacted setup/localmodels/kit/partial-file state in an isolated sandbox",
      "  cleanup-sandbox  Unlock sealed read-only kits (chmod u+w / attrib -R -S -H) and delete an isolated sandbox safely",
      "  mock-byok        Start an ephemeral 127.0.0.1 OpenAI-compatible mock BYOK server (401/404/200)",
      "  snapshot-vram    Write combined GPU VRAM + host Linger process snapshot JSON",
      "  format-report    Render Markdown baseline report from a JSON results file",
      "",
      "Options:",
      "  --platform <linux|darwin|win32|web>  Target platform (default: process.platform)",
      "  --cases <all|setup|models|csv>       Case filter for list-cases (default: all)",
      "  --sandbox <dir>                      Isolated sandbox root (macOS: /private/tmp/...)",
      "  --linger-home <dir>                  Optional LINGER_HOME override (e.g., <sandbox>/home/.simplexai)",
      "  --app-exe <path>                     Desktop executable path for snapshot-vram process grouping",
      "  --port <num>                         Loopback port for mock-byok (default: 0)",
      "  --api-key <key>                      Valid API key for mock-byok",
      "  --model <id>                         Model ID for mock-byok (default: mock-byok-model-1)",
      "  --results <file>                     Input results JSON path for format-report",
      "  --out <file>                         Output path for snapshot-vram or format-report",
      "  --json                               Emit JSON output",
      "  --help                               Show this help text",
      "",
      "Examples:",
      "  node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --mode list-cases --platform darwin --json",
      "  node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --mode gpu-probe --json",
      "  node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --mode inspect-sandbox --sandbox /private/tmp/linger-verify",
      "  node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --mode cleanup-sandbox --sandbox /tmp/linger-verify",
      "",
    ].join("\n"),
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: "string" },
      platform: { type: "string" },
      cases: { type: "string", default: "all" },
      sandbox: { type: "string" },
      "linger-home": { type: "string" },
      "app-exe": { type: "string" },
      port: { type: "string", default: "0" },
      "api-key": { type: "string" },
      model: { type: "string", default: "mock-byok-model-1" },
      results: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help || !values.mode) {
    printHelp();
    process.exit(values.help ? 0 : 2);
  }

  const platform = normalizePlatformName(values.platform ?? process.platform);

  if (values.mode === "list-cases") {
    const filtered = filterCasesForPlatform({
      platform,
      filter: values.cases,
    });
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ platform, count: filtered.length, cases: filtered }, null, 2)}\n`,
      );
    } else {
      for (const item of filtered) {
        process.stdout.write(
          `${item.id}\t[${item.platforms[platform]}]\t${item.title}\n`,
        );
      }
    }
    return;
  }

  if (values.mode === "gpu-probe") {
    const result = probeHostGpu(platform);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (values.mode === "inspect-sandbox") {
    const state = inspectSandboxState(values.sandbox, {
      platform,
      lingerHome: values["linger-home"],
    });
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    return;
  }

  if (values.mode === "cleanup-sandbox") {
    const res = safeRemoveSandbox(values.sandbox, {
      platform,
      lingerHome: values["linger-home"],
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (values.mode === "snapshot-vram") {
    const gpu = probeHostGpu(platform);
    const paths = values.sandbox
      ? resolveSandboxPaths({
          sandboxDir: values.sandbox,
          lingerHome: values["linger-home"],
          platform,
        })
      : null;
    const processes = paths
      ? snapshotHostProcesses({
          appExe: values["app-exe"] ?? "",
          home: paths.lingerHome,
          platform,
        })
      : null;
    const payload = {
      capturedAt: new Date().toISOString(),
      platform,
      gpu,
      processes,
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    if (values.out) {
      mkdirSync(path.dirname(values.out), { recursive: true });
      writeFileSync(values.out, text, "utf8");
    }
    process.stdout.write(text);
    return;
  }

  if (values.mode === "mock-byok") {
    const server = await startMockByokServer({
      port: Number(values.port) || 0,
      validApiKey: values["api-key"] || undefined,
      modelId: values.model,
    });
    process.stdout.write(
      `${JSON.stringify({
        pid: process.pid,
        port: server.port,
        baseUrl: server.baseUrl,
        chatUrl: server.chatUrl,
        modelsUrl: server.modelsUrl,
        apiKey: server.validApiKey,
        modelId: server.modelId,
        simulatedEndpoint: true,
      })}\n`,
    );
    const stop = async () => {
      await server.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  if (values.mode === "format-report") {
    if (!values.results) {
      throw new Error("--results <file> is required for format-report");
    }
    const raw = JSON.parse(readFileSync(values.results, "utf8"));
    const md = formatBaselineReportMarkdown(raw);
    if (values.out) {
      mkdirSync(path.dirname(values.out), { recursive: true });
      writeFileSync(values.out, md, "utf8");
    } else {
      process.stdout.write(md);
    }
    return;
  }

  throw new Error(`Unsupported mode: ${values.mode}`);
}

if (isDirectRun(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
