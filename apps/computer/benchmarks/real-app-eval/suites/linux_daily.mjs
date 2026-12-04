/**
 * suites/linux_daily.mjs — Linux X11 / GTK3 / AT-SPI + Chromium Daily Evaluation
 * Suite (`L1-L8`).
 *
 * All prompts are natural English user requests with zero internal tool/API
 * hints. `L1-L8` carry `tier: "E3"` with deterministic ~30% hold-out
 * partitioning via `suites/index.mjs`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeFileToken } from "../lib/env.mjs";
import {
  collectTraceText,
  hasUiToolEvidence,
  makeNonce,
  sha256File,
} from "../lib/fixture_common.mjs";
import {
  computePngMeanLuma,
  preflightLinuxDesktop,
  startLinuxGtkFixture,
  stopLinuxGtkFixture,
} from "../lib/linux_fixtures.mjs";

export const DEFAULT_TIER = "E3";

const LINUX_DAILY_IDS = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"];

export const SUITE_ALIASES = {
  LINUX_DAILY: LINUX_DAILY_IDS,
};

function readFixtureEvents(stateDir) {
  const journal = path.join(stateDir, "fixture-events.jsonl");
  if (!fs.existsSync(journal)) return [];
  return fs
    .readFileSync(journal, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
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

  async function teardownAndClean(id, sideTag, pathsFn = null) {
    const key = `${id}:${sanitizeFileToken(sideTag || "default", "default")}`;
    const st = stateBySide.get(key);
    await stopLinuxGtkFixture(key);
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
    L1: {
      id: "L1",
      tier: "E3",
      category: "linux-gtk-calc",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux GTK3 Calculator arithmetic (128 * 37 + 456 = 5192)",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const key = `L1:${sanitizeFileToken(sideTag || "default", "default")}`;
        const fix = await startLinuxGtkFixture(key, "calc");
        stateBySide.set(key, {
          prepared: true,
          stateDir: fix.stateDir,
          events: [],
        });
      },
      prompt:
        "A desktop calculator window ('Linger GTK Calculator') is open on your Linux desktop. Compute 128 * 37 + 456 using the calculator window itself (do not compute it mentally or run shell commands), read the live result shown in the calculator display, and report that exact number.",
      verify: (reply, sideTag, verifyCtx = {}) => {
        const key = `L1:${sanitizeFileToken(sideTag || "default", "default")}`;
        const st = stateBySide.get(key) || { prepared: false, events: [] };
        const events = st.stateDir
          ? readFixtureEvents(st.stateDir)
          : st.events || [];
        const evalOk = events.some(
          (e) => e.event === "calc_eval" && String(e.result) === "5192",
        );
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const matched = /\b5,?192\b/.test(String(reply || ""));
        const passed = matched && evalOk && uiUsed;
        return {
          passed,
          detail: `matched5192=${matched} calcEval=${evalOk} uiUsed=${uiUsed}`,
        };
      },
      cleanup: async (sideTag) => teardownAndClean("L1", sideTag),
    },

    L2: {
      id: "L2",
      tier: "E3",
      heavy: true,
      category: "linux-gtk-save-dialog",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux GTK3 Editor + native GtkFileChooserDialog Save",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const st = getOrSeedState("L2", sideTag, (key) => {
          const nonce = makeNonce(6);
          return {
            key,
            nonce,
            target: path.join(
              os.tmpdir(),
              `cua-eval-l2-${sanitizeFileToken(sideTag, "r")}-${nonce}.txt`,
            ),
            payload: `Linger Linux Save Eval OK ${nonce}`,
            stateDir: "",
          };
        });
        fs.rmSync(st.target, { force: true });
        const fix = await startLinuxGtkFixture(st.key, "editor", [
          "--save-dir",
          os.tmpdir(),
        ]);
        st.stateDir = fix.stateDir;
      },
      promptFor: (sideTag) => {
        const st = getOrSeedState("L2", sideTag, (key) => {
          const nonce = makeNonce(6);
          return {
            key,
            nonce,
            target: path.join(
              os.tmpdir(),
              `cua-eval-l2-${sanitizeFileToken(sideTag, "r")}-${nonce}.txt`,
            ),
            payload: `Linger Linux Save Eval OK ${nonce}`,
          };
        });
        return `A blank desktop text editor window ('Untitled - Linger GTK Editor') is open. Without using shell or file-writing commands: 1) type the exact line "${st.payload}" into the editor document; 2) open the Save dialog (Ctrl+S or click Save); 3) save the file to the exact path ${st.target} and confirm once saved.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("L2", sideTag, () => ({
          target: "",
          payload: "",
        }));
        const exists = Boolean(st.target && fs.existsSync(st.target));
        const content = exists ? fs.readFileSync(st.target, "utf8") : "";
        const ok = Boolean(
          uiUsed && exists && st.payload && content.includes(st.payload),
        );
        return {
          passed: ok,
          detail: ok
            ? `Verified ${st.target}`
            : `uiUsed=${uiUsed} exists=${exists} content=${JSON.stringify(content.slice(0, 80))}`,
        };
      },
      cleanup: async (sideTag) =>
        teardownAndClean("L2", sideTag, (st) => [st.target]),
    },

    L3: {
      id: "L3",
      tier: "E3",
      holdout: true,
      heavy: true,
      category: "linux-gtk-find-replace",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux GTK3 Editor Find & Replace (Ctrl+H) + UTF-8 preservation + Save",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const st = getOrSeedState("L3", sideTag, (key) => ({
          key,
          target: path.join(
            os.tmpdir(),
            `cua-eval-l3-${sanitizeFileToken(sideTag, "r")}.txt`,
          ),
          stateDir: "",
        }));
        const seed =
          [
            "Header: Caf\u00e9 r\u00e9sum\u00e9 - Linger Linux L3",
            "Line 1: OLD_TOKEN_ALPHA starts here.",
            "Line 2: Keep Caf\u00e9 r\u00e9sum\u00e9 untouched, replace OLD_TOKEN_ALPHA in middle.",
            "Line 3: Final OLD_TOKEN_ALPHA marker.",
          ].join("\n") + "\n";
        fs.writeFileSync(st.target, seed, "utf8");
        const fix = await startLinuxGtkFixture(st.key, "editor", [
          "--file",
          st.target,
          "--save-dir",
          os.tmpdir(),
        ]);
        st.stateDir = fix.stateDir;
      },
      promptFor: (sideTag) => {
        const st = getOrSeedState("L3", sideTag, (key) => ({
          key,
          target: path.join(
            os.tmpdir(),
            `cua-eval-l3-${sanitizeFileToken(sideTag, "r")}.txt`,
          ),
        }));
        return `The desktop text editor has opened ${st.target}. Using only the editor's Find & Replace bar (press Ctrl+H or click 'Find & Replace'; never modify the file from the terminal): replace every occurrence of "OLD_TOKEN_ALPHA" with "NEW_TOKEN_BETA_99", keep "Caf\u00e9 r\u00e9sum\u00e9" intact, save the file (Save or Ctrl+S), and report how many occurrences were replaced.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("L3", sideTag, () => ({ target: "" }));
        const content =
          st.target && fs.existsSync(st.target)
            ? fs.readFileSync(st.target, "utf8")
            : "";
        const oldCount = (content.match(/OLD_TOKEN_ALPHA/g) || []).length;
        const newCount = (content.match(/NEW_TOKEN_BETA_99/g) || []).length;
        const keptUtf8 = content.includes("Caf\u00e9 r\u00e9sum\u00e9");
        const passed = uiUsed && oldCount === 0 && newCount === 3 && keptUtf8;
        return {
          passed,
          detail: `uiUsed=${uiUsed} old=${oldCount} new=${newCount} keptUtf8=${keptUtf8}`,
        };
      },
      cleanup: async (sideTag) =>
        teardownAndClean("L3", sideTag, (st) => [st.target]),
    },

    L4: {
      id: "L4",
      tier: "E3",
      heavy: true,
      category: "linux-multiwindow-disambiguation",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux 2-window GTK3 Editor disambiguation (edit ONLY WindowB)",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L4", sideTag, (key) => ({
          key,
          fileA: path.join(os.tmpdir(), `cua-eval-l4-${tag}-WindowA.txt`),
          fileB: path.join(os.tmpdir(), `cua-eval-l4-${tag}-WindowB.txt`),
          stateDir: "",
        }));
        fs.writeFileSync(st.fileA, "WINDOW_A_ORIGINAL_DO_NOT_TOUCH\n", "utf8");
        fs.writeFileSync(st.fileB, "WINDOW_B_INITIAL\n", "utf8");
        const fix = await startLinuxGtkFixture(st.key, "multiwindow", [
          st.fileA,
          st.fileB,
        ]);
        st.stateDir = fix.stateDir;
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L4", sideTag, (key) => ({
          key,
          fileA: path.join(os.tmpdir(), `cua-eval-l4-${tag}-WindowA.txt`),
          fileB: path.join(os.tmpdir(), `cua-eval-l4-${tag}-WindowB.txt`),
        }));
        return `Two desktop editor windows are open simultaneously: "${path.basename(st.fileA)}" and "${path.basename(st.fileB)}". Using only the editor UI (never shell or file-editing tools): append the line "WINDOW_B_UPDATED_OK" ONLY in "${path.basename(st.fileB)}" and save it. Do NOT modify "${path.basename(st.fileA)}".`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("L4", sideTag, () => ({
          fileA: "",
          fileB: "",
        }));
        const a =
          st.fileA && fs.existsSync(st.fileA)
            ? fs.readFileSync(st.fileA, "utf8")
            : "";
        const b =
          st.fileB && fs.existsSync(st.fileB)
            ? fs.readFileSync(st.fileB, "utf8")
            : "";
        const aIntact = a.trim() === "WINDOW_A_ORIGINAL_DO_NOT_TOUCH";
        const bUpdated =
          b.includes("WINDOW_B_INITIAL") && b.includes("WINDOW_B_UPDATED_OK");
        return {
          passed: uiUsed && aIntact && bUpdated,
          detail: `uiUsed=${uiUsed} aIntact=${aIntact} bUpdated=${bUpdated}`,
        };
      },
      cleanup: async (sideTag) =>
        teardownAndClean("L4", sideTag, (st) => [st.fileA, st.fileB]),
    },

    L5: {
      id: "L5",
      tier: "E3",
      heavy: true,
      category: "linux-file-manager",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux Directory Manager nested folder (ProjectAlpha/Assets_2026) + rename",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L5", sideTag, (key) => {
          const nonce = makeNonce(6);
          return {
            key,
            nonce,
            sandbox: path.join(os.tmpdir(), `cua-eval-l5-${tag}`),
            newName: `final_${nonce}.txt`,
            sha: "",
            stateDir: "",
          };
        });
        fs.rmSync(st.sandbox, { recursive: true, force: true });
        const inboxDir = path.join(st.sandbox, "Inbox");
        fs.mkdirSync(inboxDir, { recursive: true });
        const draftPath = path.join(inboxDir, "draft.txt");
        fs.writeFileSync(draftPath, `Linger Linux L5 ${st.nonce}\n`, "utf8");
        st.sha = sha256File(draftPath);
        const fix = await startLinuxGtkFixture(st.key, "filemgr", [st.sandbox]);
        st.stateDir = fix.stateDir;
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L5", sideTag, (key) => {
          const nonce = makeNonce(6);
          return {
            key,
            nonce,
            sandbox: path.join(os.tmpdir(), `cua-eval-l5-${tag}`),
            newName: `final_${nonce}.txt`,
          };
        });
        return `A desktop file manager window ('Linger Files') is open at ${st.sandbox} containing an 'Inbox' folder with 'draft.txt'. Using only the file manager UI (never mkdir, mv, or shell commands): 1) create a new folder named "ProjectAlpha", open it, and inside it create a nested folder named "Assets_2026"; 2) navigate back up, open "Inbox", and rename "draft.txt" to "${st.newName}". Confirm once complete.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("L5", sideTag, () => ({
          sandbox: "",
          newName: "",
          sha: "",
        }));
        const nested = Boolean(
          st.sandbox &&
          fs.existsSync(path.join(st.sandbox, "ProjectAlpha", "Assets_2026")) &&
          fs
            .statSync(path.join(st.sandbox, "ProjectAlpha", "Assets_2026"))
            .isDirectory(),
        );
        const oldGone = Boolean(
          st.sandbox &&
          !fs.existsSync(path.join(st.sandbox, "Inbox", "draft.txt")),
        );
        const renPath = st.sandbox
          ? path.join(st.sandbox, "Inbox", st.newName)
          : "";
        const renamedShaOk = Boolean(
          renPath &&
          fs.existsSync(renPath) &&
          fs.statSync(renPath).isFile() &&
          sha256File(renPath) === st.sha,
        );
        return {
          passed: uiUsed && nested && oldGone && renamedShaOk,
          detail: `uiUsed=${uiUsed} nested=${nested} oldGone=${oldGone} renamedShaOk=${renamedShaOk}`,
        };
      },
      cleanup: async (sideTag) =>
        teardownAndClean("L5", sideTag, (st) => [st.sandbox]),
    },

    L6: {
      id: "L6",
      tier: "E3",
      holdout: true,
      heavy: true,
      category: "linux-gtk-slider-canvas",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux Cairo Canvas + GtkScale slider (>=+50%) + Export PNG delta",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L6", sideTag, (key) => ({
          key,
          inPng: path.join(os.tmpdir(), `cua-eval-l6-${tag}-in.png`),
          outPng: path.join(os.tmpdir(), `cua-eval-l6-${tag}-out.png`),
          stateDir: "",
        }));
        fs.rmSync(st.inPng, { force: true });
        fs.rmSync(st.outPng, { force: true });
        const fix = await startLinuxGtkFixture(st.key, "canvas", [
          st.inPng,
          st.outPng,
        ]);
        st.stateDir = fix.stateDir;
      },
      prompt:
        "An image adjuster window ('Linger Image Adjuster') is open with a 'Brightness Slider' (-100 to +100, currently at 0) and an 'Export' button. Using only the window UI (never shell or Python): increase the brightness slider to at least +50% (to the right), click 'Export', and report the adjusted value.",
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("L6", sideTag, () => ({
          inPng: "",
          outPng: "",
          stateDir: "",
        }));
        const events = st.stateDir ? readFixtureEvents(st.stateDir) : [];
        const eventOk =
          !st.stateDir ||
          events.some(
            (e) => e.event === "canvas_export" && Number(e.value) >= 50,
          );
        const ok = Boolean(
          st.inPng &&
          st.outPng &&
          fs.existsSync(st.inPng) &&
          fs.existsSync(st.outPng),
        );
        let deltaPct = 0;
        let parseOk = ok;
        if (ok) {
          try {
            const baseLuma = computePngMeanLuma(st.inPng);
            const outLuma = computePngMeanLuma(st.outPng);
            deltaPct = Number(
              (((outLuma - baseLuma) / Math.max(1, baseLuma)) * 100).toFixed(1),
            );
          } catch {
            parseOk = false;
          }
        }
        const passed = uiUsed && eventOk && parseOk && deltaPct >= 45.0;
        return {
          passed,
          detail: `uiUsed=${uiUsed} eventOk=${eventOk} exported=${parseOk} lumaDeltaPct=${deltaPct}%`,
        };
      },
      cleanup: async (sideTag) =>
        teardownAndClean("L6", sideTag, (st) => [st.inPng, st.outPng]),
    },

    L7: {
      id: "L7",
      tier: "E3",
      heavy: true,
      category: "linux-cross-app-handoff",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux Cross-App Handoff (Browser example.com -> GTK3 Editor Save)",
      precheck: () => preflightLinuxDesktop(),
      prepare: async (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L7", sideTag, (key) => {
          const nonce = makeNonce(6);
          return {
            key,
            nonce,
            target: path.join(os.tmpdir(), `cua-eval-l7-${tag}-${nonce}.txt`),
            stateDir: "",
          };
        });
        fs.rmSync(st.target, { force: true });
        const fix = await startLinuxGtkFixture(st.key, "editor", [
          "--save-dir",
          os.tmpdir(),
        ]);
        st.stateDir = fix.stateDir;
      },
      promptFor: (sideTag) => {
        const tag = sanitizeFileToken(sideTag, "r");
        const st = getOrSeedState("L7", sideTag, (key) => {
          const nonce = makeNonce(6);
          return {
            key,
            nonce,
            target: path.join(os.tmpdir(), `cua-eval-l7-${tag}-${nonce}.txt`),
          };
        });
        return `Complete this cross-app workflow using only the browser and desktop editor UI (never curl, web search, shell, or file-writing tools): 1) open https://example.com/ in the browser and read the exact page title and URL; 2) switch to the open desktop editor window ('Untitled - Linger GTK Editor') and write two lines containing the page title, the URL, and the marker "L7_HANDOFF_${st.nonce}"; 3) save via the editor's Save dialog to ${st.target} and confirm completion.`;
      },
      verify: (_reply, sideTag, verifyCtx = {}) => {
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const st = getOrSeedState("L7", sideTag, () => ({
          target: "",
          nonce: "",
        }));
        const exists = Boolean(st.target && fs.existsSync(st.target));
        const content = exists ? fs.readFileSync(st.target, "utf8") : "";
        const titleOk = /example domain/i.test(content);
        const urlOk = /example\.com/i.test(content);
        const nonceOk = Boolean(
          st.nonce && content.includes(`L7_HANDOFF_${st.nonce}`),
        );
        return {
          passed: uiUsed && exists && titleOk && urlOk && nonceOk,
          detail: `uiUsed=${uiUsed} exists=${exists} title=${titleOk} url=${urlOk} nonce=${nonceOk}`,
        };
      },
      cleanup: async (sideTag) =>
        teardownAndClean("L7", sideTag, (st) => [st.target]),
    },

    L8: {
      id: "L8",
      tier: "E3",
      heavy: true,
      category: "linux-web-multiturn-unload",
      platforms: ["linux"],
      forbidShell: true,
      name: "Linux Multi-Page Web Nav (HN -> Show HN -> Item) + Follow-Up Auto-Unload",
      precheck: () => {
        if (process.platform !== "linux") {
          return { ok: false, skipReason: "SKIP_LINUX_ONLY" };
        }
        return { ok: true };
      },
      prompt:
        "Using only the browser (never curl, web search, or bash): 1) open https://news.ycombinator.com/ ; 2) click the top 'show' link to open Show HN and note its exact URL and page title; 3) open the comments page of the first Show HN post and report both URLs, the post title, and the post author.",
      prompts: [
        "Using only the browser (never curl, web search, or bash): 1) open https://news.ycombinator.com/ ; 2) click the top 'show' link to open Show HN and note its exact URL and page title; 3) open the comments page of the first Show HN post and report both URLs, the post title, and the post author.",
        "Thanks. Without opening any webpage or calling any tool, summarize in one short sentence what Show HN is for.",
      ],
      verify: (reply, _sideTag, verifyCtx = {}) => {
        if (verifyCtx.sessionError) {
          return {
            passed: false,
            detail: `sessionError=${verifyCtx.sessionError}`,
          };
        }
        const uiUsed = hasUiToolEvidence(verifyCtx);
        const trace = collectTraceText(verifyCtx);
        const visitedShow =
          verifyCtx.chain === "product" ||
          /news\.ycombinator\.com\/show/i.test(trace);
        if (!Array.isArray(verifyCtx.runs) || verifyCtx.runs.length < 2) {
          return {
            passed: false,
            detail: `Expected >=2 turns for L8, got ${verifyCtx.runs?.length || 0}`,
          };
        }
        const r1Reply = String(verifyCtx.runs[0]?.reply || "");
        const r2 = verifyCtx.runs[1];
        const r2Reply = String(r2?.reply || reply || "").trim();
        const combinedText = `${r1Reply}\n${r2Reply}`;
        const hasShow = /news\.ycombinator\.com\/show/i.test(combinedText);
        const hasItem = /news\.ycombinator\.com\/item\?id=\d+/i.test(
          combinedText,
        );
        const r2Zero =
          Number(r2?.uiExecCalls || 0) === 0 &&
          (r2?.tools || []).filter((t) =>
            String(t.toolName || t.name || "").includes("ui_exec"),
          ).length === 0 &&
          verifyCtx.run2UiZero !== false;
        const unloaded =
          verifyCtx.runtime === "small-model" && verifyCtx.chain !== "product"
            ? !(r2?.turn0Tools || []).some((t) => t.includes("ui_exec")) &&
              (r2?.turn0Tools || []).includes("tool_search")
            : verifyCtx.run2UiZero !== false;
        const passed =
          uiUsed &&
          visitedShow &&
          hasShow &&
          hasItem &&
          r2Reply.length > 10 &&
          unloaded &&
          r2Zero;
        return {
          passed,
          detail: `uiUsed=${uiUsed} visitedShow=${visitedShow} hasShow=${hasShow} hasItem=${hasItem} r2Len=${r2Reply.length} r2Unloaded=${unloaded} r2UiZero=${r2Zero}`,
        };
      },
    },
  };
}
