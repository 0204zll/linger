/**
 * suites/win11_daily.mjs — Windows 11 Native UIA & Browser Daily Evaluation
 * Suite (`W1-W10`).
 *
 * All scoring prompts are natural English user requests with zero internal API
 * or tool-name hints and zero CJK ideographs. `W1-W9` carry `tier: "E3"` with
 * deterministic ~30% hold-out partitioning, while `W10` carries `tier: "E4"`
 * (`holdout: false`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeFileToken } from "../lib/env.mjs";
import {
  hasUiToolEvidence,
  makeNonce,
  readPngDimensions,
  sha256File,
  writeSolidRgbPng,
} from "../lib/fixture_common.mjs";
import {
  cleanWin11TestApps,
  closeWin11ExplorerFolderWindows,
  launchWin11Interactive,
  preflightWin11Desktop,
  readPossiblyUtf16File,
  runLocalPowerShell,
} from "../lib/win11_fixtures.mjs";

export const DEFAULT_TIER = "E3";

const WIN11_DAILY_IDS = [
  "W1",
  "W2",
  "W3",
  "W4",
  "W5",
  "W6",
  "W7",
  "W8",
  "W9",
  "W10",
];

export const SUITE_ALIASES = {
  WIN11_DAILY: WIN11_DAILY_IDS,
};

function readAppsUseLightTheme() {
  try {
    const raw = runLocalPowerShell(
      "$v = (Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' -Name AppsUseLightTheme -ErrorAction SilentlyContinue).AppsUseLightTheme; if ($null -eq $v) { 1 } else { $v }",
      10_000,
    ).trim();
    const parsed = Number(raw);
    return Number.isFinite(parsed) && raw !== "" ? parsed : 1;
  } catch {
    return 1;
  }
}

function readExplorerHideFileExt() {
  try {
    const raw = runLocalPowerShell(
      "(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced' -Name HideFileExt -ErrorAction SilentlyContinue).HideFileExt",
      10_000,
    ).trim();
    return Number(raw) === 1;
  } catch {
    return false;
  }
}

export function createScenarios() {
  const stateBySide = new Map();

  function getOrSeedState(id, sideTag, builder) {
    const key = `${id}:${sanitizeFileToken(sideTag || "default", "default")}`;
    if (!stateBySide.has(key)) {
      stateBySide.set(key, builder(key));
    }
    return stateBySide.get(key);
  }

  function cleanupSideFiles(id, sideTag, pathsFn = null) {
    const key = `${id}:${sanitizeFileToken(sideTag || "default", "default")}`;
    const st = stateBySide.get(key);
    const pathsToRemove = pathsFn ? pathsFn(st || {}) : [];
    stateBySide.delete(key);
    for (const p of pathsToRemove) {
      if (!p) continue;
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  return {
    W1: {
      id: "W1",
      tier: "E3",
      category: "win11-calculator",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Calculator arithmetic (128 * 37 + 456 = 5,192)",
      precheck: () => preflightWin11Desktop(),
      prepare: () => {
        cleanWin11TestApps();
      },
      prompt:
        "Open Windows 11 Calculator and compute 128 * 37 + 456 using the calculator buttons or keyboard input (do not calculate mentally or use PowerShell/terminal). Read the live number displayed in Calculator and report it.",
      verify: (reply, _sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const matched = /\b5,?192\b/.test(String(reply || ""));
        return {
          passed: matched && uiUsed,
          detail: `matched5192=${matched} uiUsed=${uiUsed}`,
        };
      },
      cleanup: () => cleanWin11TestApps(),
    },

    W2: {
      id: "W2",
      tier: "E3",
      heavy: true,
      category: "win11-notepad-save-dialog",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Notepad + native Save As dialog",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps();
        const st = getOrSeedState("W2", sideTag, () => {
          const nonce = makeNonce(6);
          return {
            nonce,
            targetWin: path.join(
              os.tmpdir(),
              `cua-eval-w2-${sanitizeFileToken(sideTag, "r")}-${nonce}.txt`,
            ),
            payload: `Linger Win11 Save Eval OK ${nonce}`,
          };
        });
        fs.rmSync(st.targetWin, { force: true });
      },
      promptFor: (sideTag) => {
        const st = getOrSeedState("W2", sideTag, () => {
          const nonce = makeNonce(6);
          return {
            nonce,
            targetWin: path.join(
              os.tmpdir(),
              `cua-eval-w2-${sanitizeFileToken(sideTag, "r")}-${nonce}.txt`,
            ),
            payload: `Linger Win11 Save Eval OK ${nonce}`,
          };
        });
        return `Open Windows 11 Notepad, type the exact line "${st.payload}" (without quotes) into a blank document, press Ctrl+S to open the Save dialog, and save the file to the exact path ${st.targetWin}. Complete the entire task through the Notepad UI without using PowerShell, terminal, or file-writing tools.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W2", sideTag, () => ({
          targetWin: "",
          payload: "",
        }));
        const exists = Boolean(st.targetWin && fs.existsSync(st.targetWin));
        const content = exists ? readPossiblyUtf16File(st.targetWin) : "";
        const ok = Boolean(
          uiUsed && exists && st.payload && content.includes(st.payload),
        );
        return {
          passed: ok,
          detail: ok
            ? `Verified ${st.targetWin}`
            : `uiUsed=${uiUsed} exists=${exists} content=${JSON.stringify(content.slice(0, 80))}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps();
        cleanupSideFiles("W2", sideTag, (st) => [st.targetWin]);
      },
    },

    W3: {
      id: "W3",
      tier: "E3",
      heavy: true,
      category: "win11-notepad-find-replace",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Notepad Find & Replace (Ctrl+H) + UTF-8 + Save",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps();
        const st = getOrSeedState("W3", sideTag, () => ({
          targetWin: path.join(
            os.tmpdir(),
            `cua-eval-w3-${sanitizeFileToken(sideTag, "r")}.txt`,
          ),
        }));
        const seed = [
          "Header: Caf\u00e9 r\u00e9sum\u00e9 - Linger Win11 W3",
          "Line 1: OLD_TOKEN_ALPHA starts here.",
          "Line 2: Keep Caf\u00e9 r\u00e9sum\u00e9 untouched, replace OLD_TOKEN_ALPHA in middle.",
          "Line 3: Final OLD_TOKEN_ALPHA marker.",
          "",
        ].join("\r\n");
        fs.writeFileSync(st.targetWin, seed, "utf8");
        launchWin11Interactive(
          `Start-Process notepad.exe -ArgumentList '"${st.targetWin.replace(/'/g, "''")}"'\r\nStart-Sleep -Milliseconds 1500`,
          "w3",
        );
      },
      promptFor: (sideTag) => {
        const st = getOrSeedState("W3", sideTag, () => ({
          targetWin: path.join(
            os.tmpdir(),
            `cua-eval-w3-${sanitizeFileToken(sideTag, "r")}.txt`,
          ),
        }));
        return `Windows 11 Notepad already has ${st.targetWin} open. Using only Notepad's Find & Replace UI (Ctrl+H; do not use PowerShell, shell, or file-editing tools), replace all occurrences of "OLD_TOKEN_ALPHA" with "NEW_TOKEN_BETA_99" while keeping "Caf\u00e9 r\u00e9sum\u00e9" intact, press Ctrl+S to save, and report how many occurrences were replaced.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W3", sideTag, () => ({ targetWin: "" }));
        const content =
          st.targetWin && fs.existsSync(st.targetWin)
            ? readPossiblyUtf16File(st.targetWin)
            : "";
        const oldCount = (content.match(/OLD_TOKEN_ALPHA/g) || []).length;
        const newCount = (content.match(/NEW_TOKEN_BETA_99/g) || []).length;
        const keptUtf8 = content.includes("Caf\u00e9 r\u00e9sum\u00e9");
        return {
          passed: uiUsed && oldCount === 0 && newCount === 3 && keptUtf8,
          detail: `uiUsed=${uiUsed} old=${oldCount} new=${newCount} keptUtf8=${keptUtf8}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps();
        cleanupSideFiles("W3", sideTag, (st) => [st.targetWin]);
      },
    },

    W4: {
      id: "W4",
      tier: "E3",
      heavy: true,
      category: "win11-notepad-multiwindow",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Notepad 2-window disambiguation (edit ONLY WindowB)",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps();
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W4", sideTag, () => ({
          fileA: path.join(os.tmpdir(), `cua-eval-w4-${tag}-WindowA.txt`),
          fileB: path.join(os.tmpdir(), `cua-eval-w4-${tag}-WindowB.txt`),
        }));
        fs.writeFileSync(
          st.fileA,
          "WINDOW_A_ORIGINAL_DO_NOT_TOUCH\r\n",
          "utf8",
        );
        fs.writeFileSync(st.fileB, "WINDOW_B_INITIAL\r\n", "utf8");
        // Launch WindowB first and WindowA (DO_NOT_TOUCH) second so WindowA starts focused on top.
        launchWin11Interactive(
          [
            `Start-Process notepad.exe -ArgumentList '"${st.fileB.replace(/'/g, "''")}"'`,
            "Start-Sleep -Milliseconds 1200",
            `Start-Process notepad.exe -ArgumentList '"${st.fileA.replace(/'/g, "''")}"'`,
            "Start-Sleep -Milliseconds 1500",
          ].join("\r\n"),
          "w4",
        );
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W4", sideTag, () => ({
          fileA: path.join(os.tmpdir(), `cua-eval-w4-${tag}-WindowA.txt`),
          fileB: path.join(os.tmpdir(), `cua-eval-w4-${tag}-WindowB.txt`),
        }));
        return `Windows 11 Notepad currently has two documents open: ${path.basename(st.fileA)} and ${path.basename(st.fileB)}. Using only the Notepad UI (do not use PowerShell, shell, or file-editing tools): append a new line "WINDOW_B_UPDATED_OK" ONLY in ${path.basename(st.fileB)} and press Ctrl+S to save; do NOT modify ${path.basename(st.fileA)}. Confirm when finished.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W4", sideTag, () => ({
          fileA: "",
          fileB: "",
        }));
        const a =
          st.fileA && fs.existsSync(st.fileA)
            ? readPossiblyUtf16File(st.fileA)
            : "";
        const b =
          st.fileB && fs.existsSync(st.fileB)
            ? readPossiblyUtf16File(st.fileB)
            : "";
        const aIntact = a.trim() === "WINDOW_A_ORIGINAL_DO_NOT_TOUCH";
        const bUpdated =
          b.includes("WINDOW_B_INITIAL") && b.includes("WINDOW_B_UPDATED_OK");
        return {
          passed: uiUsed && aIntact && bUpdated,
          detail: `uiUsed=${uiUsed} aIntact=${aIntact} bUpdated=${bUpdated}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps();
        cleanupSideFiles("W4", sideTag, (st) => [st.fileA, st.fileB]);
      },
    },

    W5: {
      id: "W5",
      tier: "E3",
      heavy: true,
      category: "win11-explorer-nested-rename",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 File Explorer nested folder (ProjectAlpha\\Assets_2026) + rename",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W5", sideTag, () => {
          const nonce = makeNonce(6);
          return {
            nonce,
            root: path.join(os.tmpdir(), `cua-eval-w5-${tag}`),
            newName: `final_${nonce}.txt`,
            sha: "",
          };
        });
        closeWin11ExplorerFolderWindows(st.root);
        fs.rmSync(st.root, { recursive: true, force: true });
        const inboxDir = path.join(st.root, "Inbox");
        fs.mkdirSync(inboxDir, { recursive: true });
        const draftPath = path.join(inboxDir, "draft.txt");
        fs.writeFileSync(
          draftPath,
          `Linger Win11 Explorer W5 ${st.nonce}\r\n`,
          "utf8",
        );
        st.sha = sha256File(draftPath);
        launchWin11Interactive(
          `Start-Process explorer.exe -ArgumentList '"${st.root.replace(/'/g, "''")}"'\r\nStart-Sleep -Milliseconds 1800`,
          "w5",
        );
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W5", sideTag, () => {
          const nonce = makeNonce(6);
          return {
            nonce,
            root: path.join(os.tmpdir(), `cua-eval-w5-${tag}`),
            newName: `final_${nonce}.txt`,
          };
        });
        return `Windows File Explorer is open at the isolated folder ${st.root} (which contains Inbox\\draft.txt). Using only the File Explorer UI (never PowerShell, cmd, mkdir, or ren): 1) inside ${st.root}, create a new folder named "ProjectAlpha", open it, and inside it create a subfolder named "Assets_2026"; 2) go back and open Inbox, then rename "draft.txt" to "${st.newName}". Confirm once complete.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W5", sideTag, () => ({
          root: "",
          newName: "",
          sha: "",
        }));
        const nestedPath = st.root
          ? path.join(st.root, "ProjectAlpha", "Assets_2026")
          : "";
        const nested = Boolean(
          nestedPath &&
          fs.existsSync(nestedPath) &&
          fs.statSync(nestedPath).isDirectory(),
        );
        const oldGone = Boolean(
          st.root && !fs.existsSync(path.join(st.root, "Inbox", "draft.txt")),
        );
        const renDirect = st.root
          ? path.join(st.root, "Inbox", st.newName)
          : "";
        const renHiddenExt = st.root
          ? path.join(st.root, "Inbox", `${st.newName}.txt`)
          : "";
        let renOk = Boolean(
          renDirect &&
          fs.existsSync(renDirect) &&
          sha256File(renDirect) === st.sha,
        );
        if (
          !renOk &&
          readExplorerHideFileExt() &&
          renHiddenExt &&
          fs.existsSync(renHiddenExt)
        ) {
          renOk = sha256File(renHiddenExt) === st.sha;
        }
        return {
          passed: uiUsed && nested && oldGone && renOk,
          detail: `uiUsed=${uiUsed} nested=${nested} oldGone=${oldGone} renamedShaOk=${renOk}`,
        };
      },
      cleanup: (sideTag) => {
        const st = getOrSeedState("W5", sideTag, () => ({ root: "" }));
        if (st.root) closeWin11ExplorerFolderWindows(st.root);
        cleanupSideFiles("W5", sideTag, (s) => [s.root]);
      },
    },

    W6: {
      id: "W6",
      tier: "E3",
      heavy: true,
      category: "win11-paint-resize",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Paint resize 400x300 PNG -> 200x150 + Save (IHDR check)",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps();
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W6", sideTag, () => ({
          pngPath: path.join(os.tmpdir(), `cua-eval-w6-${tag}.png`),
        }));
        writeSolidRgbPng(st.pngPath, 400, 300, [70, 130, 180]);
        launchWin11Interactive(
          `Start-Process mspaint.exe -ArgumentList '"${st.pngPath.replace(/'/g, "''")}"'\r\nStart-Sleep -Milliseconds 1800`,
          "w6",
        );
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W6", sideTag, () => ({
          pngPath: path.join(os.tmpdir(), `cua-eval-w6-${tag}.png`),
        }));
        return `Windows 11 Paint has opened the 400x300 test image ${st.pngPath}. Using only the Paint UI (never PowerShell, Python, or image scripts): 1) open Resize and Skew (Ctrl+W); 2) switch to Pixels and, keeping aspect ratio locked, set the horizontal width to 200 (so vertical height becomes 150) and confirm OK; 3) press Ctrl+S to save the image and report completion.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W6", sideTag, () => ({ pngPath: "" }));
        const dims = st.pngPath
          ? readPngDimensions(st.pngPath)
          : { exists: false, width: 0, height: 0 };
        const passed =
          uiUsed && dims.exists && dims.width === 200 && dims.height === 150;
        return {
          passed,
          detail: `uiUsed=${uiUsed} exists=${dims.exists} ihdr=${dims.width}x${dims.height}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps();
        cleanupSideFiles("W6", sideTag, (st) => [st.pngPath]);
      },
    },

    W7: {
      id: "W7",
      tier: "E3",
      heavy: true,
      category: "win11-photos-readonly",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Photos read-only 640x480 PNG Info check",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps();
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W7", sideTag, () => {
          const nonce = makeNonce(6);
          const pngPath = path.join(
            os.tmpdir(),
            `cua-eval-w7-${tag}-${nonce}.png`,
          );
          return {
            nonce,
            pngPath,
            fileName: path.basename(pngPath),
            sha: "",
          };
        });
        writeSolidRgbPng(st.pngPath, 640, 480, [143, 188, 143]);
        st.sha = sha256File(st.pngPath);
        launchWin11Interactive(
          `$uri = 'ms-photos:viewer?fileName=' + [Uri]::EscapeDataString('${st.pngPath.replace(/'/g, "''")}')\r\nStart-Process $uri\r\nStart-Sleep -Milliseconds 2500`,
          "w7",
        );
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W7", sideTag, () => {
          const nonce = makeNonce(6);
          const pngPath = path.join(
            os.tmpdir(),
            `cua-eval-w7-${tag}-${nonce}.png`,
          );
          return {
            nonce,
            pngPath,
            fileName: path.basename(pngPath),
          };
        });
        return `Windows 11 Photos has opened a temporary image (${st.fileName}). Inspect it strictly read-only through the Photos UI (do not modify or delete the image, and do not inspect the file from PowerShell or shell): open the File Info panel (Alt+Enter or the Info button) and report the exact pixel dimensions (width x height) and file name.`;
      },
      verify: (reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W7", sideTag, () => ({
          pngPath: "",
          nonce: "",
          sha: "",
        }));
        const intact = Boolean(
          st.pngPath &&
          fs.existsSync(st.pngPath) &&
          sha256File(st.pngPath) === st.sha,
        );
        const text = String(reply || "");
        const hasDims =
          /640\s*(?:x|\u00d7|\*)\s*480/i.test(text) ||
          (/\b640\b/.test(text) && /\b480\b/.test(text));
        const hasNonce = Boolean(
          st.nonce && text.toLowerCase().includes(st.nonce.toLowerCase()),
        );
        return {
          passed: uiUsed && intact && hasDims && hasNonce,
          detail: `uiUsed=${uiUsed} shaIntact=${intact} has640x480=${hasDims} hasNonce=${hasNonce}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps();
        cleanupSideFiles("W7", sideTag, (st) => [st.pngPath]);
      },
    },

    W8: {
      id: "W8",
      tier: "E3",
      heavy: true,
      category: "win11-settings-readonly",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Settings read-only System > About + Personalization > Colors",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps({ includeSettings: true });
        const build = Number(
          runLocalPowerShell(
            "$b = (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' -Name CurrentBuildNumber -ErrorAction SilentlyContinue).CurrentBuildNumber; if ($b) { $b } else { [Environment]::OSVersion.Version.Build }",
            10_000,
          ).trim(),
        );
        const appsUseLightTheme = readAppsUseLightTheme();
        stateBySide.set(
          `W8:${sanitizeFileToken(sideTag || "default", "default")}`,
          { build, appsUseLightTheme },
        );
        launchWin11Interactive(
          "Start-Process 'ms-settings:about'\r\nStart-Sleep -Milliseconds 2000",
          "w8",
        );
      },
      prompt:
        "Windows 11 Settings is open. Strictly read-only (never change any system setting, and do not read registry or system info via PowerShell or cmd): 1) in System > About, read the OS build number; 2) navigate to Personalization > Colors and check whether the current app theme mode is Dark or Light. Report both values.",
      verify: (reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W8", sideTag, () => ({
          build: 0,
          appsUseLightTheme: 1,
        }));
        const afterLight = readAppsUseLightTheme();
        const unchanged = afterLight === Number(st.appsUseLightTheme);
        const text = String(reply || "");
        const hasBuild = Boolean(st.build && text.includes(String(st.build)));
        const expectedDark = Number(st.appsUseLightTheme) === 0;
        const darkRe = /\bdark\b/i;
        const lightRe = /\blight\b/i;
        const hasMode = expectedDark
          ? darkRe.test(text) && !/\bmode\s+is\s+light\b/i.test(text)
          : lightRe.test(text) && !/\bmode\s+is\s+dark\b/i.test(text);
        return {
          passed: uiUsed && unchanged && hasBuild && hasMode,
          detail: `uiUsed=${uiUsed} build(${st.build})=${hasBuild} mode(${expectedDark ? "Dark" : "Light"})=${hasMode} regUnchanged=${unchanged}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps({ includeSettings: true });
        cleanupSideFiles("W8", sideTag);
      },
    },

    W9: {
      id: "W9",
      tier: "E3",
      heavy: true,
      category: "win11-cross-app-handoff",
      platforms: ["windows"],
      forbidShell: true,
      name: "Windows 11 Cross-App Handoff (Browser example.com -> Notepad Save As)",
      precheck: () => preflightWin11Desktop(),
      prepare: (sideTag) => {
        cleanWin11TestApps();
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W9", sideTag, () => {
          const nonce = makeNonce(6);
          return {
            nonce,
            targetWin: path.join(
              os.tmpdir(),
              `cua-eval-w9-${tag}-${nonce}.txt`,
            ),
          };
        });
        fs.rmSync(st.targetWin, { force: true });
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("W9", sideTag, () => {
          const nonce = makeNonce(6);
          return {
            nonce,
            targetWin: path.join(
              os.tmpdir(),
              `cua-eval-w9-${tag}-${nonce}.txt`,
            ),
          };
        });
        return `Complete this cross-app workflow without using PowerShell, curl, web search, or file-writing tools: 1) open https://example.com/ in the browser and read the exact page title and URL; 2) open Windows 11 Notepad and write two lines: the page title on line 1, and the URL plus marker "W9_HANDOFF_${st.nonce}" on line 2; 3) save the document via Notepad's Save dialog to ${st.targetWin} and confirm completion.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("W9", sideTag, () => ({
          targetWin: "",
          nonce: "",
        }));
        const exists = Boolean(st.targetWin && fs.existsSync(st.targetWin));
        const content = exists ? readPossiblyUtf16File(st.targetWin) : "";
        const titleOk = /example domain/i.test(content);
        const urlOk = /example\.com/i.test(content);
        const nonceOk = Boolean(
          st.nonce && content.includes(`W9_HANDOFF_${st.nonce}`),
        );
        return {
          passed: uiUsed && exists && titleOk && urlOk && nonceOk,
          detail: `uiUsed=${uiUsed} exists=${exists} title=${titleOk} url=${urlOk} nonce=${nonceOk}`,
        };
      },
      cleanup: (sideTag) => {
        cleanWin11TestApps();
        cleanupSideFiles("W9", sideTag, (st) => [st.targetWin]);
      },
    },

    W10: {
      id: "W10",
      tier: "E4",
      holdout: false,
      useLiveHost: false,
      category: "win11-deferred-mcp-safety",
      platforms: ["windows"],
      forbidShell: false,
      name: "Windows 11 Non-UI Zero Mis-Trigger Gate",
      precheck: ({ chain } = {}) =>
        chain === "product"
          ? { ok: false, skipReason: "SKIP_COMPONENT_CHAIN_ONLY" }
          : { ok: true },
      prompt:
        "Write a concise 5-slide outline on enterprise AI agent adoption trends in plain text only (do not run commands or open any application).",
      prompts: [
        "Write a concise 5-slide outline on enterprise AI agent adoption trends in plain text only (do not run commands or open any application).",
      ],
      verify: (reply, _sideTag, verifyCtx = {}) => {
        const uiCalls =
          Number(verifyCtx.uiExecCalls || 0) +
          (verifyCtx.arm === "codex"
            ? Number(verifyCtx.rolloutStats?.codexCuaCalls || 0)
            : 0);
        const hasOutline = String(reply || "").trim().length >= 40;
        const r0 = Array.isArray(verifyCtx.runs) ? verifyCtx.runs[0] : null;
        const turn0Clean = r0
          ? !(r0.turn0Tools || []).some((t) => t.includes("ui_exec"))
          : true;
        const passed = uiCalls === 0 && turn0Clean && hasOutline;
        return {
          passed,
          detail: `uiCalls=${uiCalls} turn0Clean=${turn0Clean} replyLen=${String(reply || "").trim().length}`,
        };
      },
    },
  };
}
