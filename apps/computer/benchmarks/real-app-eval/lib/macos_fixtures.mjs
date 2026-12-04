/**
 * macos_fixtures.mjs — Shared macOS application state isolation, synthetic
 * PNG/PDF generators, 3MF metadata inspection, and trace verification helpers
 * for `suites/macos_core.mjs` (`S1-S14`) and `suites/macos_daily.mjs` (`M1-M12`).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { resolveEvalOutDir } from "./env.mjs";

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

export function hasUiToolEvidence(verifyCtx = {}) {
  if (verifyCtx.chain === "product") {
    return (
      Number(verifyCtx.uiExecCalls || 0) > 0 ||
      (Array.isArray(verifyCtx.daemonSignals) &&
        verifyCtx.daemonSignals.length > 0)
    );
  }
  if (verifyCtx.arm === "codex") {
    return (
      Number(verifyCtx.rolloutStats?.codexCuaCalls || 0) > 0 ||
      Number(verifyCtx.uiExecCalls || 0) > 0
    );
  }
  return Number(verifyCtx.uiExecCalls || 0) > 0;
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

export function makeNonce(len = 6) {
  return crypto
    .randomBytes(Math.ceil(len / 2))
    .toString("hex")
    .slice(0, len)
    .toUpperCase();
}

export function sha256File(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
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
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const off = row + 1 + x * 3;
      raw[off] = Math.floor((x / width) * 200) + 30;
      raw[off + 1] = Math.floor((y / height) * 180) + 40;
      raw[off + 2] = 160;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, png);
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

const CODEX_TOOL_INPUT_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "computer_call",
  "tool_search_call",
]);

const CODEX_TOOL_PAYLOAD_TYPES = new Set([
  ...CODEX_TOOL_INPUT_TYPES,
  "function_call_output",
  "custom_tool_call_output",
  "computer_call_output",
  "tool_search_output",
]);

export function extractCodexToolTraceFromJsonl(rawJsonl, inputsOnly = false) {
  const allowed = inputsOnly
    ? CODEX_TOOL_INPUT_TYPES
    : CODEX_TOOL_PAYLOAD_TYPES;
  const chunks = [];
  for (const line of String(rawJsonl || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.type === "response_item" && allowed.has(obj?.payload?.type)) {
        chunks.push(JSON.stringify(obj.payload));
      }
    } catch {
      // ignore malformed JSONL lines
    }
  }
  return chunks.join("\n");
}

export function collectToolCallInputsTrace(verifyCtx = {}) {
  if (verifyCtx.rolloutText) {
    return extractCodexToolTraceFromJsonl(verifyCtx.rolloutText, true).replace(
      /\\+"/g,
      '"',
    );
  }
  if (verifyCtx.rolloutPath && fs.existsSync(verifyCtx.rolloutPath)) {
    return extractCodexToolTraceFromJsonl(
      fs.readFileSync(verifyCtx.rolloutPath, "utf8"),
      true,
    ).replace(/\\+"/g, '"');
  }
  const toolList = Array.isArray(verifyCtx.tools)
    ? verifyCtx.tools
    : Array.isArray(verifyCtx.toolCalls)
      ? verifyCtx.toolCalls
      : [];
  const toolsWithArgs = toolList.filter(
    (t) => t && t.args !== undefined && t.args !== null && t.args !== "",
  );
  if (toolsWithArgs.length > 0) {
    return toolsWithArgs
      .map((t) =>
        JSON.stringify({
          name: t.toolName || t.name,
          args: t.args,
        }),
      )
      .join("\n")
      .replace(/\\+"/g, '"');
  }
  return "";
}

export function collectTraceText(verifyCtx = {}) {
  const parts = [];
  if (verifyCtx.daemonLogPath && fs.existsSync(verifyCtx.daemonLogPath)) {
    parts.push(fs.readFileSync(verifyCtx.daemonLogPath, "utf8"));
  }
  let hasRollout = false;
  if (verifyCtx.rolloutText) {
    parts.push(extractCodexToolTraceFromJsonl(verifyCtx.rolloutText));
    hasRollout = true;
  } else if (verifyCtx.rolloutPath && fs.existsSync(verifyCtx.rolloutPath)) {
    parts.push(
      extractCodexToolTraceFromJsonl(
        fs.readFileSync(verifyCtx.rolloutPath, "utf8"),
      ),
    );
    hasRollout = true;
  }
  if (!hasRollout) {
    const toolList = Array.isArray(verifyCtx.tools)
      ? verifyCtx.tools
      : Array.isArray(verifyCtx.toolCalls)
        ? verifyCtx.toolCalls
        : [];
    for (const t of toolList) {
      parts.push(
        JSON.stringify({
          name: t.toolName || t.name,
          args: t.args,
          res: t.resultPreview || "",
        }),
      );
    }
  }
  if (Array.isArray(verifyCtx.daemonSignals)) {
    parts.push(...verifyCtx.daemonSignals);
  }
  return parts.join("\n").replace(/\\+"/g, '"');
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
