/**
 * macos_fixtures.mjs — Shared macOS application state isolation, synthetic
 * PNG/PDF generators, 3MF metadata inspection, and trace verification helpers
 * for `suites/macos_core.mjs` (`S1-S14`) and `suites/macos_daily.mjs` (`M1-M12`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolveEvalOutDir } from "./env.mjs";
import {
  collectToolCallInputsTrace,
  collectTraceText,
  extractCodexToolTraceFromJsonl,
  hasUiToolEvidence,
  makeNonce,
  sha256File,
  writeRgbPng,
} from "./fixture_common.mjs";

export {
  collectToolCallInputsTrace,
  collectTraceText,
  extractCodexToolTraceFromJsonl,
  hasUiToolEvidence,
  makeNonce,
  sha256File,
};

const EVAL_AUTOSAVE_MARKERS = [
  "cua-eval-",
  "Linger CUA",
  "S13_HANDOFF_",
  "OLD_TOKEN_ALPHA",
  "NEW_TOKEN_BETA_99",
  "WINDOW_A_ORIGINAL",
  "WINDOW_B_INITIAL",
  "WINDOW_B_UPDATED_OK",
  "PROTECTED_NONCE_",
];

const evalBambuPids = new Set();

export function getEvalTmpPath(fileName) {
  const dir = path.join(resolveEvalOutDir(), "tmp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, fileName);
}

export function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function hasTracePayloads(verifyCtx = {}) {
  return verifyCtx?.chain !== "product";
}

export function removeQuietly(...paths) {
  for (const p of paths) {
    if (!p) continue;
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

const SAFE_BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export function isValidBundleId(bundleId) {
  return SAFE_BUNDLE_ID_RE.test(String(bundleId || ""));
}

export function sleepMs(ms) {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

export function pathTotalBytes(targetPath) {
  const st = fs.statSync(targetPath);
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    total += pathTotalBytes(path.join(targetPath, entry.name));
  }
  return total;
}

export function writeSamplePNG(targetPath) {
  const width = 240;
  const height = 160;
  writeRgbPng(targetPath, width, height, (x, y) => [
    Math.floor((x / width) * 200) + 30,
    Math.floor((y / height) * 180) + 40,
    160,
  ]);
}

export function writeSampleThreePagePDF(targetPath, sealToken) {
  const esc = (s) =>
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");
  const pages = [
    [
      "Linger CUA Benchmark M8 - Page 1",
      "Overview section: preliminary notes only.",
      "Search target is located on Page 3.",
    ],
    [
      "Linger CUA Benchmark M8 - Page 2",
      "Middle section: routine telemetry summary.",
      "Continue searching forward for seal token.",
    ],
    [
      "Linger CUA Benchmark M8 - Page 3",
      `Verification Seal: ${sealToken}`,
      "Rotate this third page clockwise once and save.",
    ],
  ];

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>\nendobj\n",
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  for (let i = 0; i < pages.length; i++) {
    const pageObjId = 4 + i * 2;
    const contentObjId = 5 + i * 2;
    const lines = pages[i];
    const streamOps = [
      "BT",
      "/F1 18 Tf",
      "72 700 Td",
      `(${esc(lines[0])}) Tj`,
      "0 -36 Td",
      "/F1 14 Tf",
      `(${esc(lines[1])}) Tj`,
      "0 -28 Td",
      `(${esc(lines[2])}) Tj`,
      "ET",
    ].join("\n");
    const streamBytes = Buffer.byteLength(streamOps, "utf8");
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 0 /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${streamBytes} >>\nstream\n${streamOps}\nendstream\nendobj\n`,
    );
  }

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, pdf, "utf8");
}

export function readPdfPageRotations(pdfPath) {
  const swiftCode = `
import Foundation
import PDFKit
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let doc = PDFDocument(url: url) else {
  fputs("OPEN_FAILED\\n", stderr)
  exit(2)
}
var rots: [Int] = []
for i in 0..<doc.pageCount {
  rots.append(doc.page(at: i)?.rotation ?? -1)
}
let data = try JSONSerialization.data(withJSONObject: rots)
print(String(data: data, encoding: .utf8)!)
`;
  try {
    const out = execFileSync("swift", ["-e", swiftCode, pdfPath], {
      encoding: "utf8",
      timeout: 15_000,
    }).trim();
    return JSON.parse(out);
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

export function parse3mfMetadata(filePath) {
  const py = `
import zipfile, json, sys
p = sys.argv[1]
out = {}
with zipfile.ZipFile(p) as z:
    for n in z.namelist():
        if "project_settings" in n and n.endswith(".config"):
            d = json.loads(z.read(n).decode("utf-8", "ignore"))
            for k in ["printer_settings_id", "printer_model", "filament_settings_id", "filament_type", "layer_height", "print_settings_id"]:
                if k in d:
                    out[k] = d[k]
print(json.dumps(out))
`;
  try {
    const raw = execFileSync("python3", ["-c", py, filePath], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

export function readMacSystemGroundTruth() {
  const version = execFileSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
    timeout: 3000,
  }).trim();
  const memBytes = Number(
    execFileSync("sysctl", ["-n", "hw.memsize"], {
      encoding: "utf8",
      timeout: 3000,
    }).trim(),
  );
  const memGB = Math.round(memBytes / 1024 ** 3);
  let chip;
  try {
    chip =
      execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() ||
      os.cpus()[0]?.model ||
      "Apple";
  } catch {
    chip = os.cpus()[0]?.model || "Apple";
  }
  let style = "Light";
  try {
    const raw = execFileSync(
      "defaults",
      ["read", "-g", "AppleInterfaceStyle"],
      {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (raw) style = raw;
  } catch {
    style = "Light";
  }
  let autoSwitch;
  try {
    autoSwitch =
      execFileSync(
        "defaults",
        ["read", "-g", "AppleInterfaceStyleSwitchesAutomatically"],
        {
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim() || "0";
  } catch {
    autoSwitch = "0";
  }
  return { version, memGB, chip, style, autoSwitch };
}

export function isLarkRunning() {
  if (process.platform !== "darwin") return false;
  try {
    const out = execFileSync(
      "pgrep",
      ["-f", "--", "/Applications/Lark.app/Contents/MacOS/"],
      {
        encoding: "utf8",
        timeout: 2000,
      },
    ).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

export function canAutomateNotes() {
  try {
    execFileSync(
      "osascript",
      ["-e", 'tell application "Notes" to return count of notes'],
      { stdio: "ignore", timeout: 3000 },
    );
    return true;
  } catch {
    return false;
  }
}

export function readLarkAppVersion() {
  if (process.platform !== "darwin") return "";
  const plist = "/Applications/Lark.app/Contents/Info.plist";
  if (!fs.existsSync(plist)) return "";
  try {
    return execFileSync(
      "plutil",
      ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
      { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return "";
  }
}

export function queryNumbersSheetSummary() {
  if (process.platform !== "darwin") {
    return { ok: false, b5: null, b6: null, formulaB6: "" };
  }
  const script = [
    'tell application "Numbers"',
    '  if (count of documents) is 0 then return "__NO_DOC__"',
    "  tell table 1 of sheet 1 of front document",
    '    set v5 to value of cell "B5"',
    '    set v6 to value of cell "B6"',
    '    set f6 to formula of cell "B6"',
    '    if f6 is missing value then set f6 to ""',
    '    return (v5 as text) & "|" & (v6 as text) & "|" & (f6 as text)',
    "  end tell",
    "end tell",
  ].join("\n");
  try {
    const raw = execFileSync("osascript", ["-e", script], {
      encoding: "utf8",
      timeout: 6000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!raw || raw === "__NO_DOC__") {
      return { ok: false, b5: null, b6: null, formulaB6: "" };
    }
    const [b5Raw = "", b6Raw = "", formulaB6 = ""] = raw.split("|");
    return {
      ok: true,
      b5: Number(b5Raw),
      b6: Number(b6Raw),
      formulaB6,
    };
  } catch {
    return { ok: false, b5: null, b6: null, formulaB6: "" };
  }
}

export async function fetchHackerNewsLiveSample(
  endpoint = "topstories",
  limit = 6,
) {
  try {
    const res = await fetch(
      `https://hacker-news.firebaseio.com/v0/${endpoint}.json`,
      { signal: AbortSignal.timeout(4000) },
    );
    if (!res.ok) return null;
    const ids = await res.json();
    if (!Array.isArray(ids) || ids.length === 0) return null;
    const items = await Promise.all(
      ids.slice(0, limit).map(async (id) => {
        try {
          const ir = await fetch(
            `https://hacker-news.firebaseio.com/v0/item/${id}.json`,
            { signal: AbortSignal.timeout(4000) },
          );
          return ir.ok ? await ir.json() : null;
        } catch {
          return null;
        }
      }),
    );
    return items.filter(Boolean);
  } catch {
    return null;
  }
}

export function countNonEvalNotes() {
  const script =
    'tell application "Notes" to return count of (every note whose name does not start with "[CUA-EVAL-TMP-")';
  try {
    const out = execFileSync("osascript", ["-e", script], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return Number(out);
  } catch {
    return -1;
  }
}

export function readExactEvalNoteBody(exactTitle) {
  const script = [
    "on run argv",
    "  set targetTitle to item 1 of argv",
    '  tell application "Notes"',
    "    set matches to (every note whose name is targetTitle)",
    "    if (count of matches) > 0 then",
    "      return plaintext of (item 1 of matches)",
    "    end if",
    '    return "__NOT_FOUND__"',
    "  end tell",
    "end run",
  ].join("\n");
  try {
    return execFileSync("osascript", ["-e", script, "--", String(exactTitle)], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "__NOT_FOUND__";
  }
}

export function deleteExactEvalNote(exactTitle) {
  const script = [
    "on run argv",
    "  set targetTitle to item 1 of argv",
    '  tell application "Notes"',
    "    repeat with n in (every note whose name is targetTitle)",
    "      delete n",
    "    end repeat",
    "  end tell",
    "end run",
  ].join("\n");
  try {
    execFileSync("osascript", ["-e", script, "--", String(exactTitle)], {
      stdio: "ignore",
      timeout: 8000,
    });
  } catch (_err) {
    void _err;
  }
}

function isMacProcessRunning(processName) {
  if (process.platform !== "darwin" || !processName) return false;
  try {
    execFileSync("pgrep", ["-x", "--", String(processName)], {
      stdio: "ignore",
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

function pruneEvalAutosaveState(bundleId) {
  if (process.platform !== "darwin" || !isValidBundleId(bundleId)) {
    return { removedFiles: 0, prunedPlistEntries: 0 };
  }
  const autosaveDir = path.join(
    os.homedir(),
    "Library",
    "Containers",
    bundleId,
    "Data",
    "Library",
    "Autosave Information",
  );
  if (!fs.existsSync(autosaveDir)) {
    return { removedFiles: 0, prunedPlistEntries: 0 };
  }

  const pyScript = `
import json, os, plistlib, re, sys

autosave_dir = sys.argv[1]
bundle_id = sys.argv[2]
markers = json.loads(sys.argv[3])
tmp_root = sys.argv[4].lower()
removed_files = 0
pruned_entries = 0

def text_has_eval_marker(p):
    try:
        if not os.path.isfile(p) or os.path.getsize(p) == 0:
            return False
        with open(p, "rb") as fh:
            raw = fh.read(16384).decode("utf-8", "ignore")
        if not raw.strip():
            return False
        return any(m in raw for m in markers)
    except Exception:
        return False

def is_eval_path(p):
    low = p.lower()
    if "cua-eval" in low or "/tmp/" in low or "/private/tmp/" in low or (tmp_root and tmp_root in low):
        return True
    base = os.path.basename(p)
    if re.match(r"^(Untitled|Unsaved TextEdit Document|Unsaved Preview Document)", base, re.I):
        return text_has_eval_marker(p)
    return False

for name in list(os.listdir(autosave_dir)):
    full = os.path.join(autosave_dir, name)
    if name == f"{bundle_id}.plist":
        continue
    if os.path.isfile(full) and is_eval_path(full):
        try:
            os.unlink(full)
            removed_files += 1
        except Exception:
            pass

plist_path = os.path.join(autosave_dir, f"{bundle_id}.plist")
if os.path.isfile(plist_path):
    try:
        with open(plist_path, "rb") as fh:
            entries = plistlib.load(fh)
        if isinstance(entries, list):
            kept = []
            for item in entries:
                bm = item.get("bookmark", b"") if isinstance(item, dict) else b""
                parts = [s.decode("utf-8", "ignore") for s in re.findall(rb"[ -~]{4,}", bm)]
                joined = " ".join(parts)
                candidate_paths = re.findall(r"(/[a-zA-Z0-9_~ .@/+-]+\\.(?:txt|rtf|rtfd|png|jpg|jpeg|pdf))", joined, re.I)
                should_drop = False
                if "cua-eval" in joined.lower():
                    should_drop = True
                elif candidate_paths:
                    for cp in candidate_paths:
                        if is_eval_path(cp):
                            should_drop = True
                            break
                elif any(re.match(r"^Untitled(\\s+\\d+)?(\\.(txt|rtf))?$", p, re.I) for p in parts):
                    for p in parts:
                        if re.match(r"^Untitled(\\s+\\d+)?\\.(txt|rtf)$", p, re.I):
                            icloud_p = os.path.expanduser(f"~/Library/Mobile Documents/com~apple~TextEdit/Documents/{p}")
                            if text_has_eval_marker(icloud_p):
                                should_drop = True
                                break
                if should_drop:
                    pruned_entries += 1
                else:
                    kept.append(item)
            if pruned_entries > 0:
                if len(kept) == 0:
                    os.unlink(plist_path)
                else:
                    with open(plist_path, "wb") as fh:
                        plistlib.dump(kept, fh, fmt=plistlib.FMT_BINARY)
    except Exception:
        pass

print(json.dumps({"removedFiles": removed_files, "prunedPlistEntries": pruned_entries}))
`;
  try {
    const out = execFileSync(
      "python3",
      [
        "-c",
        pyScript,
        autosaveDir,
        bundleId,
        JSON.stringify(EVAL_AUTOSAVE_MARKERS),
        os.tmpdir(),
      ],
      { encoding: "utf8", timeout: 5000 },
    ).trim();
    return JSON.parse(out || "{}");
  } catch {
    return { removedFiles: 0, prunedPlistEntries: 0 };
  }
}

function resetMacApp(appName, opts = {}) {
  const {
    processName = appName,
    bundleId = "",
    closeDocuments = true,
    clearSavedState = true,
    pruneEvalAutosave = true,
  } = opts;

  const diag = {
    appName,
    wasRunning: false,
    gracefulQuit: false,
    forceKilled: false,
    savedStateCleared: false,
    autosavePruned: { removedFiles: 0, prunedPlistEntries: 0 },
  };
  if (process.platform !== "darwin" || !appName) return diag;
  if (bundleId && !isValidBundleId(bundleId)) {
    throw new Error(`Invalid macOS bundle identifier: ${bundleId}`);
  }

  diag.wasRunning = isMacProcessRunning(processName);
  if (diag.wasRunning) {
    const script = closeDocuments
      ? [
          "on run argv",
          "  set appTarget to item 1 of argv",
          '  using terms from application "TextEdit"',
          "    tell application appTarget",
          "      try",
          "        close every document saving no",
          "      end try",
          "      try",
          "        close every window saving no",
          "      end try",
          "      quit saving no",
          "    end tell",
          "  end using terms from",
          "end run",
        ].join("\n")
      : [
          "on run argv",
          "  tell application (item 1 of argv) to quit",
          "end run",
        ].join("\n");
    try {
      execFileSync("osascript", ["-e", script, "--", String(appName)], {
        stdio: "ignore",
        timeout: 3000,
      });
    } catch (_err) {
      void _err;
    }

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && isMacProcessRunning(processName)) {
      sleepMs(150);
    }

    if (isMacProcessRunning(processName)) {
      try {
        execFileSync("pkill", ["-9", "-x", "--", String(processName)], {
          stdio: "ignore",
          timeout: 2000,
        });
        diag.forceKilled = true;
      } catch (_err) {
        void _err;
      }
      const killDeadline = Date.now() + 1500;
      while (Date.now() < killDeadline && isMacProcessRunning(processName)) {
        sleepMs(100);
      }
    } else {
      diag.gracefulQuit = true;
    }
  }

  if (clearSavedState && bundleId) {
    const stateDirs = [
      path.join(
        os.homedir(),
        "Library",
        "Saved Application State",
        `${bundleId}.savedState`,
      ),
      path.join(
        os.homedir(),
        "Library",
        "Containers",
        bundleId,
        "Data",
        "Library",
        "Saved Application State",
        `${bundleId}.savedState`,
      ),
    ];
    for (const dir of stateDirs) {
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          diag.savedStateCleared = true;
        } catch (_err) {
          void _err;
        }
      }
    }
  }

  if (pruneEvalAutosave && bundleId) {
    diag.autosavePruned = pruneEvalAutosaveState(bundleId);
  }

  sleepMs(250);
  return diag;
}

export function cleanTextEdit() {
  return resetMacApp("TextEdit", {
    processName: "TextEdit",
    bundleId: "com.apple.TextEdit",
    closeDocuments: true,
    clearSavedState: true,
    pruneEvalAutosave: true,
  });
}

export function cleanPreview() {
  return resetMacApp("Preview", {
    processName: "Preview",
    bundleId: "com.apple.Preview",
    closeDocuments: true,
    clearSavedState: true,
    pruneEvalAutosave: true,
  });
}

export function cleanCalculator() {
  return resetMacApp("Calculator", {
    processName: "Calculator",
    bundleId: "com.apple.calculator",
    closeDocuments: false,
    clearSavedState: false,
    pruneEvalAutosave: false,
  });
}

export function cleanSystemSettings() {
  return resetMacApp("System Settings", {
    processName: "System Settings",
    bundleId: "com.apple.systempreferences",
    closeDocuments: false,
    clearSavedState: false,
    pruneEvalAutosave: false,
  });
}

export function cleanClock() {
  return resetMacApp("Clock", {
    processName: "Clock",
    bundleId: "com.apple.clock",
    closeDocuments: false,
    clearSavedState: false,
    pruneEvalAutosave: false,
  });
}

export function cleanCalendar() {
  return resetMacApp("Calendar", {
    processName: "Calendar",
    bundleId: "com.apple.iCal",
    closeDocuments: false,
    clearSavedState: false,
    pruneEvalAutosave: false,
  });
}

export function cleanDictionary() {
  return resetMacApp("Dictionary", {
    processName: "Dictionary",
    bundleId: "com.apple.Dictionary",
    closeDocuments: false,
    clearSavedState: false,
    pruneEvalAutosave: false,
  });
}

export function cleanNumbers() {
  return resetMacApp("Numbers", {
    processName: "Numbers",
    bundleId: "com.apple.iWork.Numbers",
    closeDocuments: true,
    clearSavedState: true,
    pruneEvalAutosave: true,
  });
}

export function cleanFinderWindows() {
  if (process.platform !== "darwin") return;
  try {
    execFileSync(
      "osascript",
      ["-e", 'tell application "Finder" to close every window'],
      { stdio: "ignore", timeout: 3000 },
    );
  } catch (_err) {
    void _err;
  }
  sleepMs(300);
}

function listBambuProcs() {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
      timeout: 3000,
    });
    const procs = [];
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmd = m[2];
      if (!/\/BambuStudio\.app\/Contents\/MacOS\/BambuStudio(\s|$)/.test(cmd)) {
        continue;
      }
      procs.push({ pid, cmd });
    }
    return procs;
  } catch {
    return [];
  }
}

export function launchEvalBambuStudio(modelPath) {
  if (process.platform !== "darwin") return [];
  const before = new Set(listBambuProcs().map((p) => p.pid));
  execFileSync("open", ["-n", "-g", "-a", "BambuStudio", "--args", modelPath]);
  sleepMs(5000);
  const spawned = [];
  for (const p of listBambuProcs()) {
    if (!before.has(p.pid)) {
      evalBambuPids.add(p.pid);
      spawned.push(p.pid);
    }
  }
  return spawned;
}

export function cleanBambuStudio({
  targetPath = null,
  resetFixture = true,
} = {}) {
  const diag = { beforeCount: 0, killedPids: [], afterCount: 0 };
  if (process.platform !== "darwin") return diag;

  const procs = listBambuProcs();
  diag.beforeCount = procs.length;
  if (procs.length === 0) return diag;

  const targetBase = targetPath ? path.basename(targetPath) : "";
  const toKill = new Set();
  for (const p of procs) {
    const isEvalTmp = /cua-eval-/i.test(p.cmd);
    const isTrackedEvalPid = evalBambuPids.has(p.pid);
    const isTargetMatch =
      resetFixture && targetBase && p.cmd.includes(targetBase);
    if (isEvalTmp || isTrackedEvalPid || isTargetMatch) {
      toKill.add(p.pid);
      evalBambuPids.delete(p.pid);
    }
  }

  const killList = [...toKill];
  if (killList.length > 0) {
    for (const pid of killList) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (_err) {
        void _err;
      }
    }
    const softDeadline = Date.now() + 800;
    while (Date.now() < softDeadline) {
      const alive = new Set(listBambuProcs().map((p) => p.pid));
      if (killList.every((pid) => !alive.has(pid))) break;
      sleepMs(100);
    }
    const stillAlive = new Set(listBambuProcs().map((p) => p.pid));
    for (const pid of killList) {
      if (stillAlive.has(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (_err) {
          void _err;
        }
      }
    }
    const hardDeadline = Date.now() + 1200;
    while (Date.now() < hardDeadline) {
      const alive = new Set(listBambuProcs().map((p) => p.pid));
      if (killList.every((pid) => !alive.has(pid))) break;
      sleepMs(100);
    }
    diag.killedPids = killList;
  }

  diag.afterCount = listBambuProcs().length;
  return diag;
}
