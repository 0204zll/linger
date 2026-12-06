"use strict";
// The trusted wrapper only exchanges JSON strings with the guest realm.
const version = process.versions.node.split(".").map(Number);
if (version[0] < 26 || (version[0] === 26 && version[1] < 5)) {
  throw new Error("UI runtime requires Node 26.5 or newer");
}
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
const limits = JSON.parse(process.argv[2] ?? process.argv[1]);
const engineBase = pathToFileURL(limits.engineDirectory + path.sep);
const { QuickJS, Intrinsics } = await import(
  new URL("dist/index.js", engineBase)
);
const wasm = await WebAssembly.compile(
  await readFile(new URL("quickjs.wasm", engineBase)),
);
// Only this wrapper owns the protocol pipes. Neither VM receives host I/O,
// module loaders, native extensions, callbacks, or a shared memory object.
const wasi = () => ({ fd_write: () => 8, fd_fdstat_get: () => 8 });
let deadline = Infinity;
const options = {
  wasm,
  wasi,
  memoryLimit: limits.heapBytes,
  interruptHandler: () => performance.now() >= deadline,
};
const compiler = await QuickJS.create(options);
// QuickJS reports a promise as handled only after reporting it unhandled, and
// its promise handle is not a stable identity, so a count tracks the balance.
let unhandled = 0;
let guest = null;
const drain = compiler.compile("__uiBridge.drain()");
let execution = 0,
  waiting = 0,
  sleepTimer = null,
  sleepCount = 0,
  sleepTotalMs = 0,
  active = false,
  dead = false;
const MAX_EXEC_SLEEPS = 30;
const MAX_EXEC_SLEEP_MS = 16000;
function clearSleepTimer() {
  if (sleepTimer) {
    clearTimeout(sleepTimer);
    sleepTimer = null;
  }
}
function send(message) {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text) >= limits.maxProtocolBytes)
    throw new Error("UI protocol frame exceeds byte limit");
  process.stdout.write(text + "\n");
}
function fail(message) {
  if (dead) return;
  dead = true;
  clearSleepTimer();
  try {
    send({ type: "fatal", error: message.slice(0, 4096) });
  } finally {
    process.exitCode = 1;
    process.stdin.destroy();
  }
}
// The CPU budget bounds guest work. The trusted bridge setup runs unbounded,
// so a slow host cannot fail the runtime before it is ready.
function evaluate(source, budgetMs = limits.pumpMs) {
  // Only bytecode produced by our own compiler enters the guest.
  const bytecode =
    source instanceof Uint8Array
      ? source
      : source === drain
        ? drain
        : compiler.compile(source);
  deadline = performance.now() + budgetMs;
  try {
    return guest.withScope(() => {
      using value = guest.evalBytecode(bytecode);
      guest.executePendingJobs();
      if (unhandled > 0) throw new Error("UI unhandled asynchronous rejection");
      return value.typeof === "string" ? value.toString() : undefined;
    });
  } finally {
    deadline = Infinity;
  }
}
// Functions, Promises and errors below originate inside the context. Go treats
// every bridge request as untrusted and applies its own limits and validation.
const MAX_COMPACT_VIEW_ITEMS = 250;
const MAX_COMPACT_VIEW_BYTES = 8200;
const COMPACT_BYPASS_LINES = 120;
const COMPACT_BYPASS_BYTES = 6144;
function wordSet(words) {
  return new Set(words.split(" "));
}
const DESKTOP_WRAPPER_ROLES_WORDS =
  "axgroup axsplitgroup axscrollarea axlayoutarea axlayoutitem axlist axoutline axtable axtoolbar axunknown axscrollbar axsplitter group pane custom scrollviewer scrollbar thumb panel filler scrollpane viewport layeredpane rootpane separator";
const DESKTOP_DIALOG_ROLES_WORDS =
  "axsheet axdialog axsystemdialog dialog alert alertdialog filechooser";
const desktopWrapperRoles = wordSet(DESKTOP_WRAPPER_ROLES_WORDS);
const desktopDialogRoles = wordSet(DESKTOP_DIALOG_ROLES_WORDS);
function buildWindowRoleGroups() {
  const out = Object.create(null);
  for (const [canon, aliases] of [
    ["button", "axbutton button pushbutton togglebutton splitbutton"],
    [
      "textinput",
      "axtextfield axtextarea axsearchfield axsecuretextfield axedit textfield textarea searchfield textbox searchbox edit document input entry passwordtext",
    ],
    ["checkbox", "checkbox axcheckbox"],
    [
      "menuitem",
      "menuitem axmenuitem checkmenuitem radiomenuitem menubaritem axmenubaritem",
    ],
    ["statictext", "statictext axstatictext label"],
    ["link", "link axlink hyperlink"],
    [
      "combobox",
      "combobox axcombobox popupbutton axpopupbutton dropdown select",
    ],
    ["slider", "slider axslider"],
    [
      "tabradio",
      "tabgroup axtabgroup radiobutton axradiobutton tabitem pagetab tab radio",
    ],
    ["item", "listitem treeitem dataitem axrow"],
  ]) {
    for (const alias of aliases.split(" ")) out[alias] = canon;
  }
  return out;
}
const windowRoleGroups = buildWindowRoleGroups();
function canonicalWindowRole(role) {
  if (typeof role !== "string") return "";
  const trimmed = role.trim();
  if (!trimmed) return "";
  // Keep Windows UIA static "Text" separate from Linux AT-SPI editable "text".
  if (trimmed === "Text") return "statictext";
  if (trimmed === "text") return "textinput";
  return windowRoleGroups[trimmed.toLowerCase().replace(/[\s_-]+/g, "")] || "";
}
function unquoteRowField(raw) {
  if (!raw) return "";
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}
function findLastSnapshotYaml(normalized) {
  if (!normalized) return null;
  const marker = "### Snapshot\n```yaml\n";
  let searchEnd = normalized.length;
  let lastBodyStart = -1;
  let lastHeaderStart = -1;
  while (searchEnd >= 0) {
    const idx = normalized.lastIndexOf(marker, searchEnd);
    if (idx < 0) break;
    if (idx === 0 || normalized.charCodeAt(idx - 1) === 10) {
      lastHeaderStart = idx;
      lastBodyStart = idx + marker.length;
      break;
    }
    searchEnd = idx - 1;
  }
  if (lastBodyStart < 0) return null;
  if (
    normalized.startsWith("```", lastBodyStart) &&
    (lastBodyStart + 3 === normalized.length ||
      normalized.charCodeAt(lastBodyStart + 3) === 10)
  ) {
    return {
      start: lastHeaderStart,
      bodyStart: lastBodyStart,
      bodyEnd: lastBodyStart,
      body: "",
      fenced: true,
    };
  }
  let fencePos = lastBodyStart;
  let bodyEnd = normalized.length;
  while (fencePos < normalized.length) {
    const nlFence = normalized.indexOf("\n```", fencePos);
    if (nlFence < 0) break;
    const afterFence = nlFence + 4;
    if (
      afterFence === normalized.length ||
      normalized.charCodeAt(afterFence) === 10
    ) {
      bodyEnd = nlFence;
      break;
    }
    fencePos = nlFence + 1;
  }
  return {
    start: lastHeaderStart,
    bodyStart: lastBodyStart,
    bodyEnd,
    body: normalized.slice(lastBodyStart, bodyEnd),
    fenced: true,
  };
}
const sharedBridgeHelpersSource = [
  buildWindowRoleGroups.toString(),
  "const windowRoleGroups = buildWindowRoleGroups();",
  canonicalWindowRole.toString(),
  unquoteRowField.toString(),
  findLastSnapshotYaml.toString(),
].join("\n");
function isPurePunctuation(str) {
  return /^[\s|\u2022\u00b7/\\()[\]{}<>.,:;\u2013\u2014-]+$/.test(str);
}
function truncateCompactPreview(str, maxLen = 180) {
  const clean = String(str || "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return { text: clean, truncated: false };
  return {
    text: clean.slice(0, maxLen - 3).trimEnd() + "...",
    truncated: true,
  };
}
function compactViewFooter(shown, total) {
  return `- Compact view: showing ${shown} of ${total} items (full text is in v.text inside ui_exec; filter v.text in JS or call await v.full({ compact: false }) when needed).`;
}
function selectCompactCandidates(candidates, totalItems, anyTruncated) {
  const ranked = candidates
    .slice()
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx);
  const chosen = [];
  let shownItems = 0;
  let usedBytes = 0;
  for (const c of ranked) {
    const isCountedItem = c.kind !== "banner";
    if (isCountedItem && shownItems >= MAX_COMPACT_VIEW_ITEMS) continue;
    const lineBytes = Buffer.byteLength(c.line, "utf8") + 1;
    if (usedBytes + lineBytes > MAX_COMPACT_VIEW_BYTES) {
      if (
        !(
          c.tier <= 1 &&
          (!isCountedItem || shownItems < MAX_COMPACT_VIEW_ITEMS) &&
          usedBytes + lineBytes <= MAX_COMPACT_VIEW_BYTES + 800
        )
      ) {
        continue;
      }
    }
    chosen.push(c);
    if (isCountedItem) shownItems++;
    usedBytes += lineBytes;
  }
  chosen.sort((a, b) => a.idx - b.idx);
  const effectiveTotal = Math.max(totalItems, shownItems);
  const outLines = chosen.map((c) => c.line);
  if (shownItems < effectiveTotal || anyTruncated) {
    outLines.push(compactViewFooter(shownItems, effectiveTotal));
  }
  return outLines;
}
function isWindowHeaderDelta(allLines, firstItemIdx) {
  const firstLine = (allLines[0] || "").trim();
  if (/^no change since\s+s[0-9a-f]+\b/.test(firstLine)) return true;
  const limit = firstItemIdx >= 0 ? firstItemIdx : allLines.length;
  for (let i = 0; i < limit; i++) {
    const hdr = allLines[i].trim();
    if (!hdr) continue;
    if (/^since\s+s[0-9a-f]+:/.test(hdr)) return true;
    if (
      /^(?:window_id=|-\s+)/.test(hdr) &&
      /\bsince_status=(?:diff|no_change)\b/.test(hdr)
    ) {
      return true;
    }
  }
  return false;
}
function formatCompactWindowTree(rawText, ignoreHeaderDelta = false) {
  if (typeof rawText !== "string" || !rawText) return rawText;
  const normalized =
    rawText.indexOf("\r") >= 0 ? rawText.replace(/\r\n/g, "\n") : rawText;
  if (
    !normalized.startsWith("window_id=") &&
    !normalized.startsWith('Window "')
  )
    return rawText;
  const allLines = normalized.split("\n");
  let firstItemIdx = -1;
  let lastItemIdx = -1;
  let nonEmptyBodyLines = 0;
  let totalItems = 0;
  const itemLineRe =
    /^(\s*)(?:-\s+)?\[(\d+)\]\*?\s+([^\s"=([\]]+(?:\s+(?:menu\s+item|button|box|item|tab|bar|cell|text|pane|chooser))?)(.*)$/;
  for (let i = 1; i < allLines.length; i++) {
    const trimmed = allLines[i].trim();
    if (!trimmed) continue;
    nonEmptyBodyLines++;
    if (itemLineRe.test(allLines[i])) {
      if (firstItemIdx < 0) firstItemIdx = i;
      lastItemIdx = i;
      totalItems++;
    }
  }
  if (!ignoreHeaderDelta && isWindowHeaderDelta(allLines, firstItemIdx)) {
    return rawText;
  }
  if (firstItemIdx < 0) return rawText;
  if (
    nonEmptyBodyLines <= COMPACT_BYPASS_LINES &&
    totalItems <= MAX_COMPACT_VIEW_ITEMS &&
    Buffer.byteLength(normalized, "utf8") < COMPACT_BYPASS_BYTES
  ) {
    return rawText;
  }
  const headerBlock = allLines.slice(0, firstItemIdx).join("\n");
  const trailingBlock =
    lastItemIdx + 1 < allLines.length
      ? allLines.slice(lastItemIdx + 1).join("\n")
      : "";
  const nodes = [];
  const stack = [];
  let anyTruncated = false;
  for (let i = firstItemIdx; i <= lastItemIdx; i++) {
    const line = allLines[i].trimEnd();
    const trimmed = line.trimStart();
    if (!trimmed) continue;
    const m = itemLineRe.exec(line);
    if (!m) {
      if (/^(?:Viewport:|Note:|Modal:|NEW_OWNED_WINDOW)/i.test(trimmed)) {
        nodes.push({
          idx: nodes.length,
          kind: "banner",
          tier: 0,
          line: trimmed,
        });
      }
      continue;
    }
    const indent = m[1].length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const itemNum = m[2];
    const role = m[3].trim();
    const roleCompact = role.toLowerCase().replace(/[\s_-]+/g, "");
    const tail = m[4] || "";
    const nameMatch = /^\s+("(?:[^"\\]|\\.)*")/.exec(tail);
    const quotedName = nameMatch ? nameMatch[1] : "";
    const afterNameOffset = nameMatch ? nameMatch[0].length : 0;
    const afterName = tail.slice(afterNameOffset);
    const valMatch = /^(\s+=\s+)("(?:[^"\\]|\\.)*"|[^\s()[\]]+)/.exec(
      afterName,
    );
    const rawVal = valMatch ? valMatch[2] : "";
    const lowLine = line.toLowerCase();
    const focused =
      lowLine.includes("[focused]") || /\([^)]*\bfocused\b[^)]*\)/i.test(tail);
    const selected =
      lowLine.includes("[selected]") ||
      /\([^)]*\bselected\b[^)]*\)/i.test(tail);
    const checked =
      lowLine.includes("[checked]") || /\([^)]*\bchecked\b[^)]*\)/i.test(tail);
    const isDefault =
      lowLine.includes("[default]") ||
      roleCompact === "axdefaultbutton" ||
      tail.includes("id=OKButton");
    if (parent) parent.hasElementChild = true;
    const isDialogNode =
      desktopDialogRoles.has(roleCompact) || lowLine.includes("[modal]");
    const inDialog = Boolean((parent && parent.inDialog) || isDialogNode);
    const rawTrimmed = trimmed.startsWith("- ") ? trimmed : "- " + trimmed;
    const headLenInTrimmed = rawTrimmed.length - tail.length + afterNameOffset;
    const node = {
      idx: nodes.length,
      kind: "item",
      indent,
      itemNum,
      role,
      roleCompact,
      quotedName,
      nameSpanStart:
        rawTrimmed.length -
        tail.length +
        (nameMatch ? nameMatch[0].indexOf('"') : 0),
      nameSpanEnd: rawTrimmed.length - tail.length + afterNameOffset,
      rawVal,
      valSpanStart: valMatch ? headLenInTrimmed + valMatch[1].length : -1,
      valSpanEnd: valMatch ? headLenInTrimmed + valMatch[0].length : -1,
      focused,
      selected,
      checked,
      isDefault,
      isDialogNode,
      inDialog,
      hasElementChild: false,
      rawTrimmed,
    };
    nodes.push(node);
    stack.push(node);
  }
  const candidates = [];
  const footerThreshold = Math.max(nodes.length - 18, 0);
  for (let idx = 0; idx < nodes.length; idx++) {
    const n = nodes[idx];
    if (n.kind === "banner") {
      candidates.push(n);
      continue;
    }
    const canon = canonicalWindowRole(n.role);
    const isStateful = n.focused || n.selected || n.checked || n.isDefault;
    const isFooterRegion = idx >= footerThreshold;
    if (
      desktopWrapperRoles.has(n.roleCompact) &&
      !isStateful &&
      !n.isDialogNode
    ) {
      if (!n.quotedName && !n.rawVal) continue;
      if (n.hasElementChild && n.quotedName.length > 80) continue;
    }
    if (canon === "statictext" && !isStateful) {
      const txt = unquoteRowField(n.quotedName || n.rawVal || "");
      if (!txt.trim() || isPurePunctuation(txt)) continue;
    }
    let renderedLine = n.rawTrimmed;
    if (renderedLine.length > 220) {
      if (n.rawVal && n.valSpanStart >= 0 && n.valSpanEnd >= n.valSpanStart) {
        const valPreview = truncateCompactPreview(
          unquoteRowField(n.rawVal),
          160,
        );
        if (valPreview.truncated) {
          anyTruncated = true;
          renderedLine =
            renderedLine.slice(0, n.valSpanStart) +
            JSON.stringify(valPreview.text) +
            renderedLine.slice(n.valSpanEnd);
        }
      } else if (
        (canon === "statictext" || (!canon && n.quotedName.length > 180)) &&
        n.quotedName &&
        n.nameSpanStart >= 0 &&
        n.nameSpanEnd >= n.nameSpanStart
      ) {
        const txtPreview = truncateCompactPreview(
          unquoteRowField(n.quotedName),
          160,
        );
        if (txtPreview.truncated) {
          anyTruncated = true;
          renderedLine =
            renderedLine.slice(0, n.nameSpanStart) +
            JSON.stringify(txtPreview.text) +
            renderedLine.slice(n.nameSpanEnd);
        }
      }
    }
    if (n.inDialog && !n.isDialogNode) {
      renderedLine = "  " + renderedLine;
    }
    let tier = 4;
    if (n.inDialog) tier = 0;
    else if (
      isStateful ||
      n.roleCompact === "axalert" ||
      n.roleCompact === "alert" ||
      (isFooterRegion &&
        (canon === "button" || canon === "textinput" || canon === "combobox"))
    )
      tier = 1;
    else if (
      canon === "textinput" ||
      canon === "button" ||
      canon === "combobox" ||
      canon === "checkbox" ||
      canon === "slider" ||
      canon === "tabradio" ||
      canon === "menuitem" ||
      canon === "link"
    )
      tier = 2;
    else if (
      n.roleCompact === "axheading" ||
      n.roleCompact === "heading" ||
      canon === "statictext"
    )
      tier = 3;
    candidates.push({
      idx: n.idx,
      kind: "item",
      tier,
      line: renderedLine,
    });
  }
  const outLines = selectCompactCandidates(
    candidates,
    totalItems,
    anyTruncated,
  );
  let rebuilt = headerBlock + "\n" + outLines.join("\n");
  if (trailingBlock.trim()) rebuilt += "\n" + trailingBlock;
  return rebuilt;
}
const bridgeBytecode =
  compiler.compile(`((__hostUtf8Bytes, __hostCompactWindow) => {
  'use strict';
  const stringify = globalThis.JSON.stringify, parse = globalThis.JSON.parse;
  const JSON = Object.freeze({ stringify, parse });
  const wmGet = Function.prototype.call.bind(WeakMap.prototype.get);
  const wmSet = Function.prototype.call.bind(WeakMap.prototype.set);
  const wmHas = Function.prototype.call.bind(WeakMap.prototype.has);
  const defineProperty = Object.defineProperty;
  const hasOwn = Object.prototype.hasOwnProperty;
  const dateNow = Date.now;
  const arrayShift = Array.prototype.shift;
  const arrayPush = Array.prototype.push;
  const pending = new Map();
  let queue = [], outputs = [], outputSize = 0, next = 0;
  let active = false, completed = false, finalValue = undefined, lastHelpValue = undefined, failure = '', resourceFailure = false, epoch = 0;
  const maxCalls = ${limits.maxCalls}, maxOutput = ${limits.maxOutputBytes}, maxFrame = ${limits.maxProtocolBytes}, maxReturnedText = ${limits.maxReturnedTextBytes || 8192};
  ${sharedBridgeHelpersSource}
  const utf8ByteLength = str => {
    if (!/[^\\x00-\\x7f]/.test(str)) return str.length;
    return __hostUtf8Bytes(str);
  };
  const platform = ${JSON.stringify(String(limits.platform || ""))};
  const isDarwin = platform === 'darwin';
  const pasteModifier = isDarwin ? 'cmd' : 'ctrl';
  const windowRowCaches = new Map();
  const appHandleCache = new Map();
  const appHandleLastView = new WeakMap();
  let linuxBringToFrontMethod = null;
  const rawReplyCompact = new WeakMap();
  const viewWireText = new WeakMap();
  const viewCompactWire = new WeakMap();
  const viewParsedInfo = new WeakMap();
  const windowCoordClickDispatch = new WeakMap();
  let uncompactedOutputSlots = [];
  let emittedDisplayBytes = 0;
  const extractAfterFirstLine = str => {
    if (typeof str !== 'string' || !str) return '';
    const nl = str.indexOf('\\n');
    return nl >= 0 ? str.slice(nl + 1) : '';
  };
  const estimateExpandedDisplayBytes = (val, serialized, precomputedBytes, depth = 0) => {
    if (depth > 1) return 0;
    if (typeof val === 'string') return utf8ByteLength(val);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      return precomputedBytes !== null ? precomputedBytes : utf8ByteLength(serialized ?? stringify(val));
    }
    if (val.type === 'image') return 0;
    if (Array.isArray(val.content)) {
      let sum = 0;
      for (let i = 0; i < val.content.length; i++) {
        sum += estimateExpandedDisplayBytes(val.content[i], null, null, depth + 1);
        if (sum > maxReturnedText) return sum;
      }
      return sum;
    }
    if (val.type === 'text' && typeof val.text === 'string') {
      return utf8ByteLength(val.text);
    }
    return precomputedBytes !== null ? precomputedBytes : utf8ByteLength(serialized ?? stringify(val));
  };
  const replaceSingleContentTextPart = (contentArr, rawPartText, nextPartText) => {
    if (!Array.isArray(contentArr) || typeof rawPartText !== 'string' || !rawPartText) return contentArr;
    let replaced = false;
    return contentArr.map(part => {
      if (!replaced && part && typeof part === 'object' && part.type === 'text' && part.text === rawPartText) {
        replaced = true;
        return { ...part, text: nextPartText };
      }
      return part;
    });
  };
  const materializeWireView = val => {
    if (!val || typeof val !== 'object') return val;
    if (wmHas(viewWireText, val)) {
      const wireSpec = wmGet(viewWireText, val);
      const nextWireText = typeof wireSpec === 'string' ? wireSpec : wireSpec.text;
      const rawPart = typeof wireSpec === 'object' && wireSpec ? wireSpec.rawPartText : '';
      const nextPart = typeof wireSpec === 'object' && wireSpec ? wireSpec.partText : nextWireText;
      const nextContent = rawPart && Array.isArray(val.content)
        ? replaceSingleContentTextPart(val.content, rawPart, nextPart)
        : val.content;
      return {
        ...val,
        text: nextWireText,
        ...(nextContent !== undefined ? { content: nextContent } : {}),
      };
    }
    if (wmHas(viewCompactWire, val)) {
      const cw = wmGet(viewCompactWire, val);
      let nextContent = val.content;
      if (Array.isArray(cw.compactParts) && Array.isArray(val.content)) {
        const baseImages = new Set(
          cw.compactParts
            .filter(p => p && p.type === 'image' && p.image_id)
            .map(p => p.image_id),
        );
        const extraImages = val.content.filter(
          p => p && p.type === 'image' && p.image_id && !baseImages.has(p.image_id),
        );
        nextContent = extraImages.length > 0 ? [...cw.compactParts, ...extraImages] : cw.compactParts;
      } else if (cw.rawPartText && Array.isArray(val.content)) {
        nextContent = replaceSingleContentTextPart(val.content, cw.rawPartText, cw.partText);
      }
      return {
        ...val,
        text: cw.text,
        ...(nextContent !== undefined ? { content: nextContent } : {}),
      };
    }
    return val;
  };
  let humanPageSession = null;
  const extractOrigin = raw => {
    const s = String(raw || '').trim();
    if (!s || /[\\s\\x00-\\x1f\\x7f]/.test(s)) return '';
    const m = /^(https?:\\/\\/[^/?#@]+)(?=[/?#]|$)/i.exec(s);
    return m ? m[1].toLowerCase() : '';
  };
  const isNonRootPath = (url, origin) => { const rest = url.slice(origin.length); return rest !== '' && rest !== '/'; };
  const humanPageDirectPathNote = 'Note: Navigate further in-page via links and search inputs; do not construct search or filter URLs.';
  const parseScrollArgs = (dirOrOpts = 'down', amt = 5) => {
    let direction = 'down';
    let amount = 5;
    let element_token;
    if (typeof dirOrOpts === 'number' && Number.isFinite(dirOrOpts)) {
      direction = dirOrOpts < 0 ? 'up' : 'down';
      amount = Math.max(1, Math.min(20, Math.round(Math.abs(dirOrOpts) / 100) || 1));
    } else if (dirOrOpts && typeof dirOrOpts === 'object') {
      direction = typeof dirOrOpts.direction === 'string' && dirOrOpts.direction.trim()
        ? dirOrOpts.direction.trim().toLowerCase()
        : (Number(dirOrOpts.deltaY) < 0 ? 'up' : 'down');
      amount = Math.max(1, Math.min(20, Math.round(Number(dirOrOpts.amount ?? dirOrOpts.steps ?? (typeof dirOrOpts.deltaY === 'number' ? Math.abs(dirOrOpts.deltaY) / 100 : 5)) || 5)));
      if (typeof dirOrOpts.element_token === 'string' && dirOrOpts.element_token.trim()) {
        element_token = dirOrOpts.element_token.trim();
      }
    } else {
      direction = typeof dirOrOpts === 'string' && dirOrOpts.trim() ? dirOrOpts.trim().toLowerCase() : 'down';
      amount = Math.max(1, Math.min(20, Math.round(Number(amt) || 5)));
    }
    return { direction, amount, element_token };
  };
  const sensitiveWordRe = /\\b(?:password|passwd|passcode|secret|otp|pin|cvv|token)\\b/i;
  const isSensitiveField = (role, ...fields) => {
    const rLow = String(role || '').toLowerCase();
    if (rLow === 'axsecuretextfield' || rLow === 'password text') return true;
    for (const f of fields) {
      const s = String(f || '');
      if (!s) continue;
      if (/\\baxsecuretextfield\\b/i.test(s) || sensitiveWordRe.test(s)) return true;
    }
    return false;
  };
  const extractAllModalWindowIds = res => {
    const out = [];
    const addFrom = ids => {
      if (!Array.isArray(ids)) return;
      for (const raw of ids) {
        const num = Number(raw);
        if (Number.isSafeInteger(num) && num > 0 && !out.includes(num)) {
          out.push(num);
        }
      }
    };
    addFrom(res?._meta?.modal_window_ids);
    addFrom(res?.structuredContent?.modal_window_ids);
    return out;
  };
  const extractModalWindowId = res => {
    const all = extractAllModalWindowIds(res);
    return all.length > 0 ? all[0] : 0;
  };
  const syncAppHandleCacheFromWindowResult = (pid, windowId, result, snapshotId) => {
    if (!(pid > 0) || !(windowId > 0) || !appHandleCache.size) return;
    const nextModal = extractModalWindowId(result);
    if (nextModal > 0 && nextModal !== windowId) {
      for (const entry of appHandleCache.values()) {
        if (entry.pid === pid && (entry.windowId === windowId || entry.modalWindowId === windowId)) {
          entry.modalWindowId = nextModal;
          entry.pendingModalWindowId = nextModal;
        }
      }
      return;
    }
    const isClosed = result?._meta?.window_closed === true ||
      (!snapshotId && result?._meta?.window_other_space !== true);
    if (isClosed) {
      for (const [key, entry] of appHandleCache.entries()) {
        if (entry.pid !== pid) continue;
        if (entry.windowId === windowId) {
          appHandleCache.delete(key);
        } else if (entry.modalWindowId === windowId || entry.pendingModalWindowId === windowId) {
          entry.modalWindowId = 0;
          entry.pendingModalWindowId = 0;
        }
      }
    }
  };
  const clone = value => {
    const text = stringify(value);
    if (text === undefined) return null;
    if (text.length > maxFrame) {
      resourceFailure = true;
      throw new Error('UI value exceeds byte limit');
    }
    return parse(text);
  };
  const errorText = error => {
    try {
      const name = error && typeof error.name === 'string' && error.name !== 'Error' ? error.name + ': ' : '';
      return (name + String(error && error.message || error)).slice(0, 8192);
    }
    catch { return 'UI script failed'; }
  };
  const revisions = {browser:0, computer:0};
  let lastPageURL = '';
  const normalizeLF = text => {
    if (typeof text !== 'string') return '';
    return text.indexOf('\\r') >= 0 ? text.replace(/\\r\\n/g, '\\n') : text;
  };
  const extractLastPageSection = text => {
    const normalized = normalizeLF(text);
    if (!normalized) return '';
    const snap = findLastSnapshotYaml(normalized);
    const candidate = snap ? normalized.slice(0, snap.start) : normalized;
    const headerRe = /(?:^|\\n)### Page(?=\\n|$)/g;
    let match;
    let lastEnd = -1;
    while ((match = headerRe.exec(candidate)) !== null) {
      lastEnd = match.index + match[0].length;
    }
    if (lastEnd < 0) return candidate;
    const rest = candidate[lastEnd] === '\\n' ? candidate.slice(lastEnd + 1) : candidate.slice(lastEnd);
    const nextHeading = rest.search(/(?:^|\\n)### /);
    return nextHeading >= 0 ? rest.slice(0, nextHeading) : rest;
  };
  const extractPageURL = text => {
    const section = extractLastPageSection(text);
    if (!section) return '';
    const match = /(?:^|\\n)- Page URL:[ \\t]*(\\S+)/.exec(section);
    return match ? match[1].trim() : '';
  };
  const extractPageTitle = text => {
    const section = extractLastPageSection(text);
    if (!section) return '';
    const match = /(?:^|\\n)- Page Title:[ \\t]*([^\\n]+)/.exec(section);
    return match ? match[1].trim() : '';
  };
  let sleepSeq = 0;
  let execSleepCount = 0;
  let execSleepTotalMs = 0;
  const maxExecSleeps = 30;
  const maxExecSleepMs = 16000;
  const sleepMs = (owner, ms) => {
    if (owner !== epoch || !active || completed) return Promise.reject(new Error('UI execution is not active'));
    const clamped = Math.max(10, Math.min(2000, Math.round(Number(ms) || 200)));
    if (execSleepCount + 1 > maxExecSleeps || execSleepTotalMs + clamped > maxExecSleepMs) {
      failure = 'UI sleep budget exceeded';
      resourceFailure = true;
      // Return a never-settling promise so a guest try/catch loop cannot spin
      // synchronously past failure; drain() immediately terminates the run.
      return new Promise(() => {});
    }
    execSleepCount += 1;
    execSleepTotalMs += clamped;
    const id = -(++sleepSeq);
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    arrayPush.call(queue, { type: 'sleep', id, ms: clamped });
    return promise;
  };
  const call = (owner, namespace, method, args) => {
    if (owner !== epoch || !active || completed) return Promise.reject(new Error('UI execution is not active'));
    // Serialize before taking an ID: a thrown argument must not leave a gap
    // in the call sequence that the Daemon validates.
    const argumentsValue = clone(args === undefined ? {} : args);
    if (platform === 'linux' && namespace === 'computer' && argumentsValue && typeof argumentsValue === 'object' && !Array.isArray(argumentsValue)) {
      if (method === 'click' && typeof argumentsValue.element === 'number' && argumentsValue.element >= 1 && argumentsValue.x === undefined && argumentsValue.y === undefined && (argumentsValue.button === undefined || argumentsValue.button === 'left')) {
        method = 'click_element';
        delete argumentsValue.button;
      } else if (method === 'run_actions' && Array.isArray(argumentsValue.actions)) {
        for (const step of argumentsValue.actions) {
          if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
          if (step.tool === undefined) {
            if (typeof step.type === 'string') {
              step.tool = step.type;
              delete step.type;
            } else if (typeof step.action === 'string') {
              step.tool = step.action;
              delete step.action;
            }
          }
          if (step.tool === 'click' && typeof step.element === 'number' && step.element >= 1 && step.x === undefined && step.y === undefined && (step.button === undefined || step.button === 'left')) {
            step.tool = 'click_element';
            delete step.button;
          }
        }
      }
    }
    if (++next > maxCalls) {
      failure = 'UI call limit exceeded';
      resourceFailure = true;
      return Promise.reject(new Error(failure));
    }
    if (namespace !== 'help') lastHelpValue = undefined;
    if ((namespace === 'browser' && !(method === 'take_screenshot' && !argumentsValue?.expectedObservation)) || (namespace === 'computer' && !(method === 'get_window_state' && argumentsValue?.include_accessibility_tree === false))) ++revisions[namespace];
    const id = next;
    const promise = new Promise((resolve, reject) => pending.set(id, {
      resolve: value => {
        if (namespace === 'computer' && value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.content)) {
          const readContentText = () => value.content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.length > 0)
            .map(part => part.text)
            .join(String.fromCharCode(10));
          try {
            if (!hasOwn.call(value, 'text')) {
              defineProperty(value, 'text', {
                get: readContentText,
                set: nextVal => {
                  defineProperty(value, 'text', { value: nextVal, writable: true, enumerable: true, configurable: true });
                },
                configurable: true
              });
            }
            if (!hasOwn.call(value, 'toString')) {
              defineProperty(value, 'toString', {
                value: () => readContentText() || '[object Object]',
                writable: true,
                configurable: true
              });
            }
          } catch {}
        }
        resolve(value);
      },
      reject
    }));
    arrayPush.call(queue, { type: 'call', id, namespace, method, arguments: argumentsValue });
    return promise;
  };
  const namespace = (owner, name) => new Proxy(Object.create(null), {
    get(_, key) {
      if (typeof key !== 'string' || key === 'then') return undefined;
      return args => call(owner, name, key, args);
    }
  });
  const formatCandidates = items => items.length ? ' Available controls: ' + items.slice(0, 15).join(', ') + (items.length > 15 ? ' (+' + (items.length - 15) + ' more)' : '') : '';
  const tokenizeLabel = value => {
    if (typeof value !== 'string' || !value) return [];
    return value.toLowerCase().split(/[\\s"':;,./\\\\|()\\[\\]{}<>!?@#$%^&*+=~\\x60-]+/).filter(Boolean);
  };
  const rolesMatchAlias = (requestedRole, entryRole) => {
    const reqGroup = canonicalWindowRole(requestedRole);
    if (!reqGroup) return false;
    return reqGroup === canonicalWindowRole(entryRole);
  };
  const rankCandidates = (items, targetRole, targetName) => {
    if (!items.length) return items;
    const seen = new Set();
    const unique = [];
    for (const item of items) {
      if (!seen.has(item)) { seen.add(item); unique.push(item); }
    }
    const query = typeof targetName === 'string' ? targetName.trim().toLowerCase() : '';
    const queryTokens = Array.from(new Set(tokenizeLabel(query)));
    if (!queryTokens.length && !targetRole) return unique;
    const scored = unique.map((item, idx) => {
      const quoteIdx = item.indexOf(' "');
      const space = quoteIdx >= 0 ? quoteIdx : item.indexOf(' ');
      const candRole = space >= 0 ? item.slice(0, space) : item;
      const candLabel = (space >= 0 ? item.slice(space + 1) : '').toLowerCase();
      const candTokens = tokenizeLabel(candLabel);
      let overlap = 0;
      if (queryTokens.length) {
        const tokenSet = new Set(candTokens);
        for (const tok of queryTokens) {
          if (tokenSet.has(tok)) overlap += 3;
          else if (candTokens.some(c => c.includes(tok) || tok.includes(c))) overlap += 1;
        }
        if (query && candLabel.includes(query)) overlap += 4;
      }
      let score = overlap * 10;
      if (targetRole && (candRole === targetRole || rolesMatchAlias(targetRole, candRole))) score += overlap > 0 ? 5 : 1;
      return { item, score, idx };
    });
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.map(entry => entry.item);
  };
  const normalizePageRef = value => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    const match = /^(?:\\[\\s*ref\\s*=\\s*((?:f\\d+)?e\\d+)\\s*\\]|ref\\s*=\\s*((?:f\\d+)?e\\d+)|((?:f\\d+)?e\\d+))$/.exec(trimmed);
    return match ? (match[1] || match[2] || match[3]) : '';
  };
  const isDirectPageRef = value => normalizePageRef(value) !== '';
  const normalizeWindowIndex = value => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    const match = /^(?:\\[\\s*(\\d+)\\s*\\]|e(\\d+)|(\\d+))$/.exec(trimmed);
    return match ? (match[1] || match[2] || match[3]) : '';
  };
  const isNumericIndex = value => normalizeWindowIndex(value) !== '';
  const isExplicitWindowToken = value => typeof value === 'string' && /^s[0-9a-f]+:\\d+$/.test(value.trim());
  const isRoleNameTuple = value => Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string';
  const splitKeyCombo = spec => {
    const trimmed = spec.trim();
    if (!trimmed.includes('+') || trimmed === '+') return [trimmed];
    const trailingPlus = /\\+\\s*\\+$/.test(trimmed);
    const head = trailingPlus ? trimmed.replace(/\\+\\s*\\+$/, '') : trimmed;
    const parts = head.split('+').map(s => s.trim()).filter(Boolean);
    if (trailingPlus) parts.push('+');
    return parts;
  };
  const desktopKeyAliases = Object.assign(Object.create(null), {
    left: 'left',
    arrowleft: 'left',
    right: 'right',
    arrowright: 'right',
    up: 'up',
    arrowup: 'up',
    down: 'down',
    arrowdown: 'down',
    home: 'home',
    end: 'end',
    return: 'return',
    enter: 'return',
    escape: 'escape',
    esc: 'escape',
    tab: 'tab',
    space: 'space',
    spacebar: 'space',
    pageup: 'pageup',
    page_up: 'pageup',
    pgup: 'pageup',
    pagedown: 'pagedown',
    page_down: 'pagedown',
    pgdn: 'pagedown',
    delete: 'delete',
    del: 'delete',
    insert: 'insert',
    ins: 'insert',
  });
  const normalizeDesktopKey = (raw, inChord = false) => {
    if (typeof raw !== 'string') return '';
    if (raw === ' ') return 'space';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const lower = trimmed.toLowerCase();
    if (lower === 'cmd' || lower === 'command') return isDarwin ? 'cmd' : 'ctrl';
    if (lower === 'super' || lower === 'meta') return isDarwin ? 'cmd' : (inChord ? 'ctrl' : lower);
    if (lower === 'ctrl' || lower === 'control') return 'ctrl';
    if (lower === 'option' || lower === 'opt') return isDarwin ? 'option' : 'alt';
    if (lower === 'alt') return 'alt';
    if (lower === 'shift') return 'shift';
    if (lower === 'backspace') return isDarwin ? 'delete' : 'backspace';
    if (Object.prototype.hasOwnProperty.call(desktopKeyAliases, lower)) return desktopKeyAliases[lower];
    if (/^f(?:[1-9]|1[0-2])$/.test(lower)) return lower;
    if (inChord && /^[A-Z]$/.test(trimmed)) return lower;
    return trimmed;
  };
  const normalizeDesktopChord = keys => keys.map(k => normalizeDesktopKey(k, true));
  const parseDesktopHotkeyKeys = (args, validateTargetObj) => {
    let keys = args[0];
    if (args.length > 1 && args.every(x => typeof x === 'string')) {
      keys = args;
    } else if (typeof keys === 'string' && keys.includes('+')) {
      keys = splitKeyCombo(keys);
    } else if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
      if (validateTargetObj) validateTargetObj(keys);
      if (Array.isArray(keys.keys)) keys = keys.keys;
      else if (typeof keys.key === 'string') keys = splitKeyCombo(keys.key);
    }
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every(k => typeof k === 'string')) {
      throw new Error("hotkey requires an array of key strings, e.g. v.hotkey(['" + pasteModifier + "', 's'])");
    }
    const normalized = normalizeDesktopChord(keys);
    if (normalized.some(k => !k)) {
      throw new Error("hotkey requires non-empty key strings, e.g. v.hotkey(['" + pasteModifier + "', 's'])");
    }
    return normalized;
  };
  const normalizePageKey = raw => {
    if (typeof raw !== 'string') return '';
    if (raw === ' ') return ' ';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (isDarwin || !trimmed.includes('+')) return trimmed;
    const parts = splitKeyCombo(trimmed);
    if (parts.length < 2) return trimmed;
    return parts.map((part, idx) => {
      if (idx === parts.length - 1) return part;
      const lower = part.toLowerCase();
      if (lower === 'cmd' || lower === 'command' || lower === 'super' || lower === 'meta' || lower === 'ctrl' || lower === 'control') return 'Control';
      if (lower === 'option' || lower === 'opt' || lower === 'alt') return 'Alt';
      if (lower === 'shift') return 'Shift';
      return part;
    }).join('+');
  };
  const isUnavailableMethodError = error => /UI method is unavailable|not available on Windows|unknown (?:tool|method)/i.test(errorText(error));
  const hasSnapshotBlock = result => {
    if (result?._meta?.hasSnapshot === false) return false;
    if (result?._meta?.hasSnapshot === true && result?._meta?.ariaEmpty === true) return true;
    return Boolean(
      Array.isArray(result?.content) &&
      result.content.some(p => p && p.type === 'text' && findLastSnapshotYaml(normalizeLF(p.text)) !== null)
    );
  };
  const coerceScalarText = (raw, errMsg) => {
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    if (typeof raw === 'boolean') return String(raw);
    throw new Error(errMsg);
  };
  const typeValueErr = 'type requires a string, finite number, or boolean value, e.g. v.type("textbox", "Note", "hello")';
  const selectValueErr = 'select requires string, finite number, or boolean values, e.g. v.select("combobox", "Route", "East")';
  const normalizeTypeText = raw => coerceScalarText(raw, typeValueErr);
  const normalizeSelectValues = raw => Array.isArray(raw)
    ? Array.from(raw, item => coerceScalarText(item, selectValueErr))
    : [coerceScalarText(raw, selectValueErr)];
  const extractSnapshotLines = text => {
    const normalized = normalizeLF(text);
    const snap = findLastSnapshotYaml(normalized);
    if (!snap) return normalized.split('\\n');
    return snap.body ? snap.body.split('\\n') : [];
  };
  const countSnapshotElementLines = text => extractSnapshotLines(text).filter(line => line.trim().length > 0).length;
  const hasInteractiveSnapshotControl = text => extractSnapshotLines(text).some(line => {
    const trimmed = line.trimStart();
    return /^- (?:'?(?:link|button|textbox|searchbox|combobox|heading)\\b)/.test(trimmed) || trimmed.includes('[cursor=pointer]');
  });
  const needsSPAHydrationRetry = text => {
    const normalized = normalizeLF(text);
    const snap = findLastSnapshotYaml(normalized);
    const body = snap ? snap.body : normalized;
    if (!body) return true;
    let nonEmpty = 0;
    let pos = 0;
    const len = body.length;
    while (pos < len) {
      let nl = body.indexOf('\\n', pos);
      if (nl < 0) nl = len;
      for (let k = pos; k < nl; k++) {
        const ch = body.charCodeAt(k);
        if (ch !== 32 && ch !== 9) {
          nonEmpty++;
          break;
        }
      }
      if (nonEmpty >= 25) return false;
      pos = nl + 1;
    }
    if (nonEmpty === 0) return true;
    return !hasInteractiveSnapshotControl(body);
  };
  const fatalAutoContextCodes = new Set([
    'COMPUTER_USER_TOOK_OVER',
    'COMPUTER_BOT_WALL',
    'COMPUTER_ROUTE_HUMANLIKE',
    'COMPUTER_POLICY_DENIED',
    'COMPUTER_DESKTOP_LOCKED',
    'COMPUTER_SESSION_NONINTERACTIVE',
    'COMPUTER_BUSY',
    'BROWSER_BUSY',
    'COMPUTER_ACTION_UNKNOWN',
    'COMPUTER_INPUT_BUDGET',
    'COMPUTER_SITE_COOLDOWN',
    'COMPUTER_SITE_BLOCKED',
    'COMPUTER_UNAVAILABLE',
    'COMPUTER_BROWSER_UNAVAILABLE',
    'COMPUTER_BROWSER_REFUSED',
    'COMPUTER_KEYS_REFUSED',
    'COMPUTER_HOME_PAGE_ONLY',
    'COMPUTER_DEEPLINK_BLOCKED',
    'COMPUTER_APP_NOT_APPROVED',
    'COMPUTER_WINDOW_MISMATCH',
    'COMPUTER_MULTI_APP_BATCH',
    'COMPUTER_MULTI_APP_SCRIPT',
    'COMPUTER_TARGET_REQUIRED',
    'BROWSER_UNAVAILABLE',
    'BROWSER_DISCONNECTED',
    'BROWSER_TOKEN_REJECTED',
    'BROWSER_FILE_ACCESS_DISABLED',
    'COMPUTER_INPUT_PARTIAL',
    'UI_LOOP_GUARD',
  ]);
  const structuredErrorCodePattern = /\\b(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]+\\b/g;
  const isFatalAutoContextCode = code => (
    fatalAutoContextCodes.has(code) ||
    code.startsWith('COMPUTER_PERMISSION_') ||
    code.startsWith('BROWSER_CONNECTION_') ||
    code.startsWith('FILE_URL_')
  );
  const shouldAttachAutoContext = err => {
    if (!active || completed || failure) return false;
    if (err && typeof err === 'object' && err.__noAutoContext === true) return false;
    if (err && typeof err === 'object' && typeof err.__errorCode === 'string' && err.__errorCode) {
      return !isFatalAutoContextCode(err.__errorCode);
    }
    const msg = typeof err === 'string' ? err : errorText(err);
    if (!msg) return false;
    const codes = msg.match(structuredErrorCodePattern);
    if (!codes) return true;
    for (const code of codes) {
      if (isFatalAutoContextCode(code)) {
        return false;
      }
    }
    return true;
  };
  const attachViewContext = async (error, readFreshText) => {
    if (!shouldAttachAutoContext(error)) throw error;
    const baseMsg = errorText(error);
    let freshText = '';
    if (error && typeof error === 'object' && typeof error.__errorSnapshot === 'string' && error.__errorSnapshot.trim()) {
      freshText = error.__errorSnapshot.trim();
    } else {
      try {
        freshText = String((await readFreshText()) || '').trim();
      } catch (followUpErr) {
        if (!shouldAttachAutoContext(followUpErr)) throw followUpErr;
        throw error;
      }
    }
    if (!freshText) throw error;
    const clipped = freshText.length > 4000 ? freshText.slice(0, 4000) + '\\n...(truncated)' : freshText;
    const wrapped = new Error(baseMsg + '\\nCurrent view after failure:\\n' + clipped);
    if (error && typeof error === 'object') {
      if (typeof error.__errorReason === 'string' && error.__errorReason) {
        wrapped.__errorReason = error.__errorReason;
      }
      if (typeof error.__errorCode === 'string' && error.__errorCode) {
        wrapped.__errorCode = error.__errorCode;
      }
    }
    throw wrapped;
  };
  const emptyTrailingAttrs = Object.freeze({ elemId: '', focused: false, isDefault: false, disabled: false, attrValue: '' });
  const parseTrailingAttrs = tail => {
    if (!tail || tail.indexOf(']') < 0) return emptyTrailingAttrs;
    const trimmed = tail.trim();
    if (!trimmed.endsWith(']')) return emptyTrailingAttrs;
    let elemId = '';
    let focused = false;
    let isDefault = false;
    let disabled = false;
    let attrValue = '';
    // Collect trailing balanced [...] blocks at the end of tail while skipping
    // quoted strings and balanced (...) AXDescription annotations of any depth.
    const blocks = [];
    let inQuotes = false;
    let escaped = false;
    let parenDepth = 0;
    let bracketDepth = 0;
    let blockStart = -1;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) { escaped = false; continue; }
      if (inQuotes) {
        if (ch === '\\\\') escaped = true;
        else if (ch === '"') inQuotes = false;
        continue;
      }
      if (ch === '"') { inQuotes = true; continue; }
      if (bracketDepth === 0) {
        if (ch === '(') { parenDepth++; blocks.length = 0; continue; }
        if (ch === ')') { if (parenDepth > 0) parenDepth--; continue; }
        if (parenDepth > 0) continue;
        if (ch === '[') {
          blockStart = i;
          bracketDepth = 1;
          continue;
        }
        if (ch !== ' ' && ch !== '\\t') {
          blocks.length = 0;
        }
        continue;
      }
      if (ch === '[') {
        bracketDepth++;
      } else if (ch === ']') {
        bracketDepth--;
        if (bracketDepth === 0 && blockStart >= 0) {
          blocks.push(trimmed.slice(blockStart + 1, i));
          blockStart = -1;
        }
      }
    }
    if (bracketDepth !== 0 || inQuotes || parenDepth !== 0 || blocks.length === 0) {
      return { elemId, focused, isDefault, disabled, attrValue };
    }
    const knownKeys = new Set(['id', 'actions', 'help', 'placeholder', 'role_desc', 'subrole', 'focused', 'disabled', 'selected', 'checked', 'expanded', 'bounds', 'frame', 'value', 'class', 'automation_id', 'url', 'title', 'range']);
    const knownFlags = new Set(['focused', 'disabled', 'selected', 'checked', 'expanded', 'default', 'AXDefaultButton']);
    for (const inner of blocks) {
      // Split inner into top-level tokens respecting quoted strings and nested
      // brackets such as actions=[press,confirm].
      const tokens = [];
      let tokStart = -1;
      let tQuotes = false;
      let tEsc = false;
      let tBrack = 0;
      for (let i = 0; i <= inner.length; i++) {
        const ch = i < inner.length ? inner[i] : ' ';
        if (tEsc) { tEsc = false; continue; }
        if (tQuotes) {
          if (ch === '\\\\') tEsc = true;
          else if (ch === '"') tQuotes = false;
          continue;
        }
        if (ch === '"') {
          if (tokStart < 0) tokStart = i;
          tQuotes = true;
          continue;
        }
        if (ch === '[') {
          if (tokStart < 0) tokStart = i;
          tBrack++;
          continue;
        }
        if (ch === ']' && tBrack > 0) {
          tBrack--;
          continue;
        }
        if (tBrack === 0 && (ch === ' ' || ch === '\\t')) {
          if (tokStart >= 0) {
            tokens.push(inner.slice(tokStart, i));
            tokStart = -1;
          }
          continue;
        }
        if (tokStart < 0) tokStart = i;
      }
      for (let idx = 0; idx < tokens.length; idx++) {
        const tok = tokens[idx];
        if (tok === 'focused' || tok === 'focused=true') {
          focused = true;
        } else if (tok === 'disabled' || tok === 'disabled=true') {
          disabled = true;
        } else if (tok === 'default' || tok === 'default=true' || tok === 'subrole=AXDefaultButton' || tok === 'AXDefaultButton') {
          isDefault = true;
        } else if (tok.startsWith('value=')) {
          attrValue = tok.slice(6).trim();
        } else if (tok.startsWith('id=')) {
          const rawVal = tok.slice(3);
          if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
            try { elemId = JSON.parse(rawVal).trim(); } catch { elemId = rawVal.slice(1, -1).trim(); }
          } else {
            const parts = [rawVal];
            while (idx + 1 < tokens.length) {
              const next = tokens[idx + 1];
              const eq = next.indexOf('=');
              if (eq > 0 && knownKeys.has(next.slice(0, eq))) break;
              if (knownFlags.has(next)) break;
              parts.push(next);
              idx++;
            }
            elemId = parts.join(' ').trim();
          }
        }
      }
    }
    if (elemId === 'OKButton') isDefault = true;
    return { elemId, focused, isDefault, disabled, attrValue };
  };
  const isEmptyDesktopTree = (treeText, rows) => {
    if (rows === true || (rows && rows.size > 0)) return false;
    const normalized = String(treeText || '').replace(/\\r\\n/g, '\\n');
    const lines = normalized.split('\\n');
    const header = (lines[0] || '').trim();
    if (!header) return true;
    if (header.startsWith('Window "')) {
      return true;
    }
    const hasBodyLine = lines.slice(1).some(line => line.trim().length > 0);
    if (header.startsWith('window_id=')) {
      return !hasBodyLine;
    }
    return false;
  };
  const parseLinuxNativeRows = linuxText => {
    const rows = new Map();
    for (const line of String(linuxText || '').split('\\n')) {
      const match = /^\\s*(?:-\\s+)?\\[(\\d+)\\]\\*?\\s+([^\\s"=(\\[\\]]+(?:\\s+(?:menu\\s+item|button|box|item|tab|bar|cell|text))?)(?:\\s+("(?:[^"\\\\]|\\\\.)*"))?(?:\\s+=\\s+("(?:[^"\\\\]|\\\\.)*"|[^\\s()\\[\\]]+))?/.exec(line);
      if (!match) continue;
      const tail = line.slice(match[0].length);
      const { elemId, focused: bracketFocused, isDefault, disabled: bracketDisabled, attrValue } = parseTrailingAttrs(tail);
      let focused = bracketFocused;
      let disabled = bracketDisabled;
      const trimmedTail = tail.trim();
      if (trimmedTail.endsWith(')')) {
        const openParen = trimmedTail.lastIndexOf('(');
        if (openParen >= 0) {
          const states = trimmedTail.slice(openParen + 1, -1).split(',').map(s => s.trim().toLowerCase());
          if (states.includes('focused')) focused = true;
          if (states.includes('disabled')) disabled = true;
        }
      }
      const rawVal = match[4] || attrValue || '';
      const quotedValue = rawVal ? (rawVal.startsWith('"') ? rawVal : stringify(rawVal)) : '';
      rows.set(match[1], { role: match[2], quotedName: match[3] || '', quotedValue, desc: '', elemId, focused, isDefault, disabled, rawLine: line });
    }
    return rows;
  };
  const parseWindowView = (cacheKey, result, text, isFullTreeRead = true) => {
    const sc = result && typeof result.structuredContent === 'object' && result.structuredContent ? result.structuredContent : null;
    const headerSlice = text.length > 1024 ? text.slice(0, 1024) : text;
    const stamp = /^.*?\\bsnapshot_id=(s[0-9a-f]+)\\b/.exec(headerSlice);
    const snapshotId = (typeof sc?.snapshot_id === 'string' && sc.snapshot_id) || (stamp ? stamp[1] : '');
    const sinceStatus = typeof sc?.since_status === 'string' ? sc.since_status : '';
    const noChangeMatch = /^no change since\\s+(s[0-9a-f]+)\\b/m.exec(headerSlice);
    const isNoChange = sinceStatus === 'no_change' || /\\bsince_status=no_change\\b/.test(headerSlice) || Boolean(noChangeMatch);
    const isDiff = sinceStatus === 'diff' || /\\bsince_status=diff\\b/.test(headerSlice) || (/^since\\s+s[0-9a-f]+:/m.test(headerSlice) && !isNoChange);
    const reindexed = sinceStatus === 'reindexed' || /\\bsince_status=reindexed\\b/.test(headerSlice) || (typeof sc?.tree_diff === 'string' && /^reindexed:/m.test(sc.tree_diff)) || /^reindexed:/m.test(headerSlice);
    const sinceMatch = /^since\\s+(s[0-9a-f]+):/m.exec(headerSlice) || /\\bsince=(s[0-9a-f]+)\\b/.exec(headerSlice) || noChangeMatch;
    const baselineId = (typeof sc?.since === 'string' && sc.since) || (sinceMatch ? sinceMatch[1] : '');
    const windowItemRegex = /^\\s*(?:([-+~])\\s+)?\\[(\\d+)\\]\\*?\\s+([^\\s"=(\\[\\]]+(?:\\s+(?:menu\\s+item|button|box|item|tab|bar|cell|text))?)(?:\\s+("(?:[^"\\\\]|\\\\.)*"))?(?:\\s+=\\s+("(?:[^"\\\\]|\\\\.)*"|[^\\s()\\[\\]]+))?(?:\\s+\\(([^()\\n]*(?:\\([^()\\n]*\\)[^()\\n]*)*)\\))?(?:\\s+=\\s+("(?:[^"\\\\]|\\\\.)*"|[^\\s()\\[\\]]+))?(?=\\s|$)/;
    const parseRowsInto = (targetMap, sourceText, isDiffView) => {
      for (const line of sourceText.split('\\n')) {
        if (isDiffView) {
          const removedRange = /^\\s*-\\s+\\[(\\d+)\\.\\.(\\d+)\\](?:\\s|$)/.exec(line);
          if (removedRange) {
            const start = Number(removedRange[1]), end = Number(removedRange[2]);
            if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && end - start <= 100000) {
              for (let id = start; id <= end; id++) targetMap.delete(String(id));
            }
            continue;
          }
        }
        const match = windowItemRegex.exec(line);
        if (!match) continue;
        if (isDiffView && match[1] === '-') {
          targetMap.delete(match[2]);
          continue;
        }
        const { elemId, focused, isDefault, disabled, attrValue } = parseTrailingAttrs(line.slice(match[0].length));
        const rawVal = match[5] || match[7] || attrValue || '';
        const quotedValue = rawVal ? (rawVal.startsWith('"') ? rawVal : stringify(rawVal)) : '';
        const normalizedLine = isDiffView ? line.replace(/^(\\s*)[+~]\\s+/, '$1- ') : line;
        targetMap.set(match[2], { role: match[3], quotedName: match[4] || '', quotedValue, desc: match[6] ? match[6].trim() : '', elemId, focused, isDefault, disabled, rawLine: normalizedLine });
      }
      return targetMap;
    };
    const prev = windowRowCaches.get(cacheKey);
    const baselineMatches = Boolean(prev && prev.hasRows && baselineId && prev.snapshotId === baselineId);
    if ((isDiff || isNoChange) && !reindexed && !baselineMatches) {
      windowRowCaches.delete(cacheKey);
      const empty = new Map();
      return { snapshotId, hasRows: false, getRows: () => empty, rows: empty, baselineMismatch: true, unchangedFrom: new Set() };
    }
    const buildExpandedTree = (headerLine, cachedFullText, getRowsFn) => {
      if (typeof cachedFullText === 'string' && cachedFullText) {
        const treeStart = cachedFullText.search(/^\\s*-\\s+\\[\\d+\\]/m);
        if (treeStart >= 0) {
          const body = cachedFullText.slice(treeStart);
          return (headerLine ? headerLine + '\\n\\n' : '') + body;
        }
      }
      const rowMap = typeof getRowsFn === 'function' ? getRowsFn() : getRowsFn;
      if (!rowMap || rowMap.size === 0) return '';
      const lines = [];
      for (const entry of rowMap.values()) {
        if (entry.rawLine) lines.push(entry.rawLine);
      }
      if (!lines.length) return '';
      return (headerLine ? headerLine + '\\n\\n' : '') + lines.join('\\n');
    };
    const baselineDelivered = Boolean(baselineMatches && prev && prev.deliveredToModel === true);
    const prevDelivered = Boolean(isNoChange && baselineDelivered);
    let hasRows = false;
    let getRows;
    const unchangedFrom = new Set();
    let expandedText = '';
    let nextFullText = '';
    const firstNl = text.indexOf('\\n');
    const nextHeaderLine = firstNl >= 0 ? text.slice(0, firstNl) : text;
    let compactExpandedText = '';
    let nextCompactAfterFirstLine = '';
    if (isNoChange && baselineMatches) {
      hasRows = prev.hasRows;
      getRows = prev.getRows;
      if (prev.unchangedFrom) {
        for (const id of Array.from(prev.unchangedFrom).slice(-15)) {
          unchangedFrom.add(id);
        }
      }
      unchangedFrom.add(baselineId);
      expandedText = buildExpandedTree(nextHeaderLine || prev.headerLine || '', prev.fullText, getRows);
      nextFullText = expandedText;
      if (expandedText) {
        if (prev.compactAfterFirstLine) {
          compactExpandedText = (nextHeaderLine || prev.headerLine || '') + '\\n' + prev.compactAfterFirstLine;
          nextCompactAfterFirstLine = prev.compactAfterFirstLine;
        } else {
          const cand = __hostCompactWindow(expandedText, true);
          if (cand !== expandedText) {
            compactExpandedText = cand;
            nextCompactAfterFirstLine = extractAfterFirstLine(cand);
          }
        }
      }
    } else if (!isDiff && !reindexed) {
      // Defer parsing thousands of rows until an action resolves a target on this view.
      hasRows = /^\\s*(?:[-+~]\\s+)?\\[\\d+\\]\\*?\\s+/m.test(text);
      let lazyRows = null;
      getRows = () => {
        if (!lazyRows) lazyRows = hasRows ? parseRowsInto(new Map(), text, false) : new Map();
        return lazyRows;
      };
      if (isFullTreeRead && hasRows) {
        nextFullText = text;
        if (result && typeof result === 'object' && wmHas(rawReplyCompact, result)) {
          nextCompactAfterFirstLine = extractAfterFirstLine(wmGet(rawReplyCompact, result).partText);
        }
      }
    } else {
      const mergedRows = (isDiff && !reindexed && baselineMatches) ? new Map(prev.getRows()) : new Map();
      parseRowsInto(mergedRows, text, true);
      hasRows = mergedRows.size > 0;
      getRows = () => mergedRows;
      if (isDiff && !reindexed && baselineMatches && isFullTreeRead && hasRows) {
        nextFullText = buildExpandedTree(nextHeaderLine, '', getRows);
        if (!baselineDelivered) {
          expandedText = nextFullText;
        }
        const cand = __hostCompactWindow(nextFullText, true);
        if (cand !== nextFullText) {
          nextCompactAfterFirstLine = extractAfterFirstLine(cand);
          if (expandedText) compactExpandedText = cand;
        }
      }
    }
    if (!isFullTreeRead || !hasRows || reindexed) {
      windowRowCaches.delete(cacheKey);
    } else if (snapshotId) {
      const isFullRead = !(isDiff || isNoChange);
      // Keep expandedUndelivered scoped to isNoChange so a diff over an
      // undelivered baseline still performs one clean full read on the next
      // turn rather than chaining auto-diffs (see TestWindowCacheDeliveryOffscreenEvictionAndInputArgs).
      const expandedUndelivered = Boolean(isNoChange && !baselineDelivered && expandedText);
      const deliveredCandidateText = expandedUndelivered ? expandedText : text;
      const fitsModelTextCap = deliveredCandidateText.length <= maxReturnedText && utf8ByteLength(deliveredCandidateText) <= maxReturnedText;
      const canDeliverComplete = Boolean((isFullRead || baselineDelivered || expandedUndelivered) && fitsModelTextCap);
      const deliveryText = canDeliverComplete ? deliveredCandidateText : '';
      const deliveredToModel = Boolean(isNoChange && baselineDelivered);
      windowRowCaches.set(cacheKey, {
        snapshotId,
        hasRows,
        getRows,
        get rows() { return getRows(); },
        deliveredToModel,
        canDeliverComplete,
        deliveryText,
        unchangedFrom: new Set(unchangedFrom),
        fullText: nextFullText,
        headerLine: nextHeaderLine,
        compactAfterFirstLine: nextCompactAfterFirstLine,
      });
    }
    return {
      snapshotId,
      hasRows,
      getRows,
      get rows() { return getRows(); },
      baselineMismatch: false,
      reindexed,
      unchangedFrom,
      expandedText,
      compactExpandedText,
      fullText: nextFullText,
      priorDelivered: prevDelivered,
    };
  };
  const resolveWindowTarget = (snapshotId, rows, targetOrRole, name, unchangedFrom) => {
    if (!snapshotId) throw new Error("Window snapshot_id unavailable; observe again (if this window has no accessibility tree, click logical screenshot coordinates with v.click({x, y}) or send keys with v.press('escape')/'return').");
    if (name === undefined && isExplicitWindowToken(targetOrRole)) {
      const trimmed = targetOrRole.trim();
      const colon = trimmed.indexOf(':');
      const tokSnap = trimmed.slice(0, colon);
      const tokIdx = trimmed.slice(colon + 1);
      if (tokSnap !== snapshotId && !(unchangedFrom && unchangedFrom.has(tokSnap))) {
        throw new Error('Element token ' + trimmed + ' belongs to snapshot ' + tokSnap + ', not current ' + snapshotId + '; observe again or use an index from the latest v.text.');
      }
      targetOrRole = tokIdx;
    }
    if (name === undefined && isNumericIndex(targetOrRole)) {
      const idx = normalizeWindowIndex(targetOrRole);
      if (!rows.has(idx)) {
        const candidates = [];
        for (const [id, entry] of rows.entries()) {
          if (candidates.length >= 20) break;
          const label = entry.quotedName || (entry.desc ? '(' + entry.desc + ')' : (entry.elemId ? '[id=' + entry.elemId + ']' : (entry.quotedValue ? '= ' + entry.quotedValue : '')));
          candidates.push('[' + id + '] ' + entry.role + (label ? ' ' + label : ''));
        }
        throw new Error('No control with index [' + idx + '] in current window observation; inspect v.text or call v.observe().' + formatCandidates(candidates));
      }
      return snapshotId + ':' + idx;
    }
    const candidates = [];
    const wanted = stringify(name);
    const wantedDesc = typeof name === 'string' ? name : '';
    const collectMatches = matchRole => {
      const matched = [];
      const unnamedMatched = [];
      const untitledDescMatched = [];
      const titledDescMatched = [];
      const idMatched = [];
      const valueMatched = [];
      for (const [id, entry] of rows.entries()) {
        if (!matchRole(entry.role)) continue;
        const hasQuoted = Boolean(entry.quotedName && entry.quotedName !== '""');
        if (entry.quotedName === wanted) matched.push(id);
        else if (name === '' && !hasQuoted) unnamedMatched.push(id);
        else if (wantedDesc && entry.desc === wantedDesc) {
          if (!hasQuoted) untitledDescMatched.push(id);
          else titledDescMatched.push(id);
        } else if (wantedDesc && entry.elemId && entry.elemId === wantedDesc) {
          idMatched.push(id);
        } else if (entry.quotedValue && entry.quotedValue === wanted) {
          valueMatched.push(id);
        }
      }
      if (matched.length > 0) return matched;
      if (unnamedMatched.length > 0) return unnamedMatched;
      if (untitledDescMatched.length > 0) return untitledDescMatched;
      if (titledDescMatched.length > 0) return titledDescMatched;
      if (idMatched.length > 0) return idMatched;
      return valueMatched;
    };
    for (const [, entry] of rows.entries()) {
      const hasQuoted = Boolean(entry.quotedName && entry.quotedName !== '""');
      const display = hasQuoted ? entry.quotedName : (entry.desc ? stringify(entry.desc) : (entry.elemId ? stringify(entry.elemId) : (entry.quotedValue || entry.quotedName)));
      if (candidates.length < 500 && display) candidates.push(entry.role + ' ' + display);
    }
    // Always try exact role match first; only fall back to canonical cross-OS
    // role aliases when exact role match finds 0 controls.
    let resolved = collectMatches(role => role === targetOrRole);
    if (resolved.length === 0) {
      resolved = collectMatches(role => rolesMatchAlias(targetOrRole, role));
    }
    if (resolved.length !== 1) {
      const ranked = rankCandidates(candidates, targetOrRole, name);
      throw new Error((resolved.length > 1 ? 'Several controls match ' : 'No control matches ') + targetOrRole + ' ' + wanted + '; copy the role and the quoted name exactly from v.text.' + formatCandidates(ranked));
    }
    return snapshotId + ':' + resolved[0];
  };
  const makeUI = owner => {
    const b = namespace(owner, 'browser');
    const c = namespace(owner, 'computer');
    const textOf = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\\n');
    const NON_EDITABLE_PAGE_ROLES = new Set(['separator', 'img', 'progressbar']);
    const POPUP_ITEM_ROLES = new Set([
      'option', 'listbox', 'menu', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
    ]);
    const parsePageLineAttrs = rawLine => {
      let row = String(rawLine || '').trim();
      if (row.startsWith("- '")) {
        const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
        if (quoted) row = '- ' + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
      }
      const m = /^- ([^\\s"[:]+)(?:\\s+"(?:[^"\\\\]|\\\\.)*")?/.exec(row);
      if (!m) return null;
      const role = m[1].toLowerCase();
      const rest = row.slice(m[0].length);
      const attrs = [];
      let ref = '';
      let i = 0;
      while (i < rest.length) {
        while (i < rest.length && (rest[i] === ' ' || rest[i] === '\\t')) i++;
        if (i >= rest.length || rest[i] === ':') break;
        if (rest[i] !== '[') break;
        const close = rest.indexOf(']', i + 1);
        if (close < 0) break;
        const tok = rest.slice(i + 1, close).trim();
        if (tok.startsWith('ref=')) ref = tok.slice(4);
        else if (tok) attrs.push(tok.toLowerCase());
        i = close + 1;
      }
      return { role, ref, attrs };
    };
    const findPageRefMetaFromText = (snapText, inlineRows, targetRef) => {
      if (!targetRef) return null;
      const needle = '[ref=' + targetRef + ']';
      const checkLines = lines => {
        for (const line of lines) {
          if (!line.includes(needle)) continue;
          const parsed = parsePageLineAttrs(line);
          if (!parsed || parsed.ref !== targetRef) continue;
          const isDisabled = parsed.attrs.includes('disabled') || parsed.attrs.includes('disabled=true');
          const isExpanded = parsed.attrs.includes('expanded') || parsed.attrs.includes('expanded=true');
          const isPopupTrigger = parsed.role === 'combobox';
          return {
            role: parsed.role,
            ref: parsed.ref,
            attrs: parsed.attrs,
            isDisabled,
            isExpanded,
            isNonEditable: NON_EDITABLE_PAGE_ROLES.has(parsed.role),
            isPopupTrigger,
          };
        }
        return null;
      };
      return checkLines(extractSnapshotLines(snapText)) || (Array.isArray(inlineRows) ? checkLines(inlineRows) : null);
    };
    const countPopupItemsInText = snapText => {
      let count = 0;
      for (const line of extractSnapshotLines(snapText)) {
        const parsed = parsePageLineAttrs(line);
        if (parsed && POPUP_ITEM_ROLES.has(parsed.role)) count++;
      }
      return count;
    };
    const snapshotLinesOf = snapshot => (snapshot?._meta?.hasSnapshot === false || snapshot?._meta?.ariaEmpty === true)
      ? []
      : extractSnapshotLines(textOf(snapshot));
    const verifyPageRef = (snapshot, ref) => {
      const normalized = normalizePageRef(ref);
      if (!normalized) throw new Error('Expected a ref such as "e4" from v.text');
      const needle = '[ref=' + normalized + ']';
      const lines = snapshotLinesOf(snapshot);
      if (lines.some(line => line.includes(needle)) || (snapshot._meta?.inlineGenericRows ?? []).some(row => row.includes(needle)))
        return normalized;
      throw new Error('Ref ' + normalized + ' is not in the current snapshot; observe again or copy a ref from v.text.');
    };
    const pageViewInlineRows = new WeakMap();
    const carryPageWireMeta = (targetObj, sourceView) => {
      if (!targetObj || typeof targetObj !== 'object' || !sourceView || typeof sourceView !== 'object') return targetObj;
      if (wmHas(viewWireText, sourceView)) wmSet(viewWireText, targetObj, wmGet(viewWireText, sourceView));
      if (wmHas(viewCompactWire, sourceView)) wmSet(viewCompactWire, targetObj, wmGet(viewCompactWire, sourceView));
      if (wmHas(pageViewInlineRows, sourceView)) wmSet(pageViewInlineRows, targetObj, wmGet(pageViewInlineRows, sourceView));
      return targetObj;
    };
    const parseWaitForTarget = targetOrPredicate => {
      if (typeof targetOrPredicate === 'number' && Number.isFinite(targetOrPredicate) && targetOrPredicate > 0) {
        return { mode: 'delay', delayMs: Math.max(50, Math.min(5000, Math.round(targetOrPredicate))), fn: null, textNeedle: '', roleWanted: '', nameWanted: undefined, gone: false, requireEnabled: false, desc: targetOrPredicate + 'ms' };
      }
      if (typeof targetOrPredicate === 'function') {
        return { mode: 'fn', fn: targetOrPredicate, textNeedle: '', roleWanted: '', nameWanted: undefined, gone: false, requireEnabled: false, desc: 'predicate' };
      }
      if (typeof targetOrPredicate === 'string' && targetOrPredicate.trim()) {
        return { mode: 'text', fn: null, textNeedle: targetOrPredicate.trim().toLowerCase(), roleWanted: '', nameWanted: undefined, gone: false, requireEnabled: false, desc: stringify(targetOrPredicate.trim()) };
      }
      if (Array.isArray(targetOrPredicate) && targetOrPredicate.length === 2 && typeof targetOrPredicate[0] === 'string' && targetOrPredicate[0].trim()) {
        return { mode: 'control', fn: null, textNeedle: '', roleWanted: targetOrPredicate[0].trim(), nameWanted: targetOrPredicate[1], gone: false, requireEnabled: false, desc: stringify(targetOrPredicate) };
      }
      if (targetOrPredicate && typeof targetOrPredicate === 'object' && !Array.isArray(targetOrPredicate)) {
        const hasText = typeof targetOrPredicate.text === 'string' && targetOrPredicate.text.trim().length > 0;
        const hasRole = typeof targetOrPredicate.role === 'string' && targetOrPredicate.role.trim().length > 0;
        if (!hasText && !hasRole) {
          throw new Error('waitFor object target requires non-empty text and/or role');
        }
        const hasGone = typeof targetOrPredicate.gone === 'boolean';
        const hasAbsent = typeof targetOrPredicate.absent === 'boolean';
        if (hasGone && hasAbsent && targetOrPredicate.gone !== targetOrPredicate.absent) {
          throw new Error('waitFor object target cannot set conflicting gone and absent values');
        }
        return {
          mode: 'obj',
          fn: null,
          textNeedle: hasText ? targetOrPredicate.text.trim().toLowerCase() : '',
          roleWanted: hasRole ? targetOrPredicate.role.trim() : '',
          nameWanted: hasRole ? targetOrPredicate.name : undefined,
          gone: targetOrPredicate.gone === true || targetOrPredicate.absent === true,
          requireEnabled: targetOrPredicate.enabled === true,
          desc: stringify(targetOrPredicate),
        };
      }
      throw new Error('waitFor requires a non-empty string, [role, name], {text/role/name/gone/absent/enabled}, or predicate function');
    };
    const runWaitFor = async (initialView, observeFn, targetOrPredicate, opts, surfaceKind, ui, checkInitialRev, useWaitPoll = false) => {
      const spec = parseWaitForTarget(targetOrPredicate);
      if (checkInitialRev) checkInitialRev();
      const optsObj = opts && typeof opts === 'object' ? opts : {};
      const timeoutMs = Math.max(100, Math.min(15000, Math.round(Number(optsObj.timeoutMs ?? optsObj.timeout ?? 8000) || 8000)));
      const intervalMs = Math.max(50, Math.min(2000, Math.round(Number(optsObj.intervalMs ?? optsObj.interval ?? 400) || 400)));
      const wantShot = optsObj.screenshot === true;
      const matchPageLines = (text, inlineRows, role, name, needEnabled) => {
        const rLow = role.toLowerCase();
        const wantQuoted = name !== undefined ? stringify(name) : '';
        const scan = lines => {
          for (const line of lines) {
            const parsed = parsePageLineAttrs(line);
            if (!parsed || parsed.role !== rLow) continue;
            if (needEnabled && (parsed.attrs.includes('disabled') || parsed.attrs.includes('disabled=true'))) continue;
            if (name === undefined) return true;
            let row = String(line || '').trim();
            if (row.startsWith("- '")) {
              const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
              if (quoted) row = '- ' + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
            }
            if (row.startsWith('- ' + role + ' ' + wantQuoted + ' ') || row.startsWith('- ' + rLow + ' ' + wantQuoted + ' ')) return true;
            if (name === '' && (row.startsWith('- ' + role + ' [') || row.startsWith('- ' + rLow + ' ['))) return true;
            const colon = row.indexOf(': ');
            if (colon >= 0) {
              const label = row.slice(colon + 2).trim();
              if (label === name || label === wantQuoted) return true;
            }
          }
          return false;
        };
        return scan(extractSnapshotLines(text)) || (Array.isArray(inlineRows) && scan(inlineRows));
      };
      const hasControlInView = (view, role, name, needEnabled) => {
        if (surfaceKind === 'page') {
          const text = String(view?.text || '');
          const inlineRows = wmGet(pageViewInlineRows, view);
          if (name === undefined) {
            return matchPageLines(text, inlineRows, role, undefined, needEnabled);
          }
          try {
            const synth = { content: [{ type: 'text', text }], _meta: inlineRows ? { inlineGenericRows: inlineRows } : {} };
            const ref = ui.ref(synth, role, name);
            if (!needEnabled) return true;
            const meta = findPageRefMetaFromText(text, inlineRows, ref);
            return !(meta && meta.isDisabled);
          } catch (err) {
            if (/^Several controls match /.test(errorText(err))) {
              return !needEnabled || matchPageLines(text, inlineRows, role, name, true);
            }
            return false;
          }
        }
        const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
        const rows = info?.rows;
        if (!rows || !rows.size) return false;
        if (name === undefined) {
          for (const r of rows.values()) {
            if (r.role === role || rolesMatchAlias(role, r.role)) {
              if (needEnabled && r.disabled) continue;
              return true;
            }
          }
          return false;
        }
        try {
          const tok = resolveWindowTarget('wait', rows, role, name, info.unchangedFrom);
          if (!needEnabled) return true;
          const entry = rows.get(tok.slice(tok.indexOf(':') + 1));
          return !(entry && entry.disabled);
        } catch (err) {
          if (/^Several controls match /.test(errorText(err))) {
            if (!needEnabled) return true;
            const wanted = stringify(name);
            for (const r of rows.values()) {
              if (!(r.role === role || rolesMatchAlias(role, r.role))) continue;
              if (r.disabled) continue;
              if (r.quotedName === wanted || r.desc === name || r.elemId === name || r.quotedValue === wanted) return true;
            }
          }
          return false;
        }
      };
      const assertNotAborted = view => {
        if (view?._meta?.bot_wall?.detected) {
          throw new Error('COMPUTER_BOT_WALL: waitFor aborted because a bot wall or challenge appeared.');
        }
        if (view?._meta?.window_closed === true) {
          throw new Error('COMPUTER_WINDOW_NOT_FOUND: waitFor aborted because the target window closed.');
        }
      };
      const textForMatch = view => {
        if (surfaceKind === 'desktop') {
          const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
          if (info && typeof info.fullText === 'string' && info.fullText) return info.fullText;
        }
        return String(view?.text || '');
      };
      const unreadableReason = view => {
        if (surfaceKind === 'desktop') {
          if (view?._meta?.window_other_space === true) return 'window_other_space';
          if (view?._meta?.window_offscreen === true) return 'window_offscreen';
          const degraded =
            (typeof view?._meta?.degraded_reason === 'string' && view._meta.degraded_reason.trim()) ||
            (typeof view?.structuredContent?.degraded_reason === 'string' && view.structuredContent.degraded_reason.trim()) ||
            '';
          if (degraded) return 'degraded (' + degraded + ')';
          if (view?._meta?.window_tree_empty === true) return 'empty window tree';
          const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
          if (info && (info.hasTreeText === false || info.emptyTree === true)) return 'empty window tree';
          if (!info && (!view?.text || !String(view.text).trim())) return 'empty window tree';
          return '';
        }
        if (surfaceKind === 'page') {
          if (typeof view?.text !== 'string') return 'empty page snapshot';
          const inlineRows = wmGet(pageViewInlineRows, view);
          if (countSnapshotElementLines(view.text) === 0 && !(Array.isArray(inlineRows) && inlineRows.length > 0)) {
            return 'empty page snapshot';
          }
          return '';
        }
        return '';
      };
      const checkMatch = view => {
        assertNotAborted(view);
        if (spec.mode === 'fn') return Boolean(spec.fn(view));
        if (unreadableReason(view)) return false;
        if (spec.mode === 'text') return textForMatch(view).toLowerCase().includes(spec.textNeedle);
        if (spec.mode === 'control') return hasControlInView(view, spec.roleWanted, spec.nameWanted, false);
        let ok = true;
        if (spec.textNeedle) ok = ok && textForMatch(view).toLowerCase().includes(spec.textNeedle);
        if (spec.roleWanted) ok = ok && hasControlInView(view, spec.roleWanted, spec.nameWanted, spec.requireEnabled);
        return spec.gone ? !ok : ok;
      };
      const finalizeMatch = async (view, isInitial) => {
        if (isInitial && checkInitialRev) checkInitialRev();
        if (wantShot) {
          if (surfaceKind === 'desktop' && !(Array.isArray(view?.content) && view.content.some(p => p && p.type === 'image'))) {
            const shotView = await observeFn({ full: true, screenshot: true });
            assertNotAborted(shotView);
            return shotView;
          }
          if (surfaceKind === 'page') {
            const shot = await b.take_screenshot({ type: 'jpeg' });
            const shotImages = Array.isArray(shot?.content) ? shot.content.filter(p => p && p.type === 'image') : [];
            if (shotImages.length > 0) {
              const baseParts = Array.isArray(view?.content) ? view.content : [{ type: 'text', text: view.text }];
              return carryPageWireMeta(Object.freeze({ ...view, content: [...baseParts, ...shotImages] }), view);
            }
          }
        }
        return view;
      };
      const startedAt = dateNow();
      const deadline = startedAt + timeoutMs;
      const maxPolls = 25;
      let current = initialView;
      if (spec.mode === 'delay') {
        assertNotAborted(current);
        let remainingDelay = spec.delayMs;
        while (remainingDelay > 0) {
          const step = Math.min(2000, remainingDelay);
          await sleepMs(owner, step);
          remainingDelay -= step;
        }
        current = surfaceKind === 'desktop'
          ? await observeFn({ full: true, screenshot: wantShot })
          : await observeFn();
        assertNotAborted(current);
        return surfaceKind === 'desktop' ? current : finalizeMatch(current, false);
      }
      if (checkMatch(current)) return finalizeMatch(current, true);
      const pollOpts = useWaitPoll
        ? { full: true, screenshot: false, wait_poll: true }
        : { full: true, screenshot: false };
      for (let poll = 0; poll < maxPolls; poll++) {
        const remaining = deadline - dateNow();
        if (remaining <= 0) break;
        await sleepMs(owner, Math.min(intervalMs, remaining));
        current = surfaceKind === 'desktop'
          ? await observeFn(pollOpts)
          : await observeFn();
        if (checkMatch(current)) return finalizeMatch(current, false);
      }
      const reason = unreadableReason(current);
      const preview = textForMatch(current).replace(/\\s+/g, ' ').slice(0, 200);
      throw new Error(
        'waitFor timed out after ' +
          (dateNow() - startedAt) +
          'ms waiting for ' +
          spec.desc +
          (reason ? '; last view unreadable: ' + reason : '') +
          (preview ? '; last view: ' + preview : ''),
      );
    };
    const buildPageView = (snapshot, revision, ui, viewOpts = null) => {
      const wantCompact = !(viewOpts && typeof viewOpts === 'object' && viewOpts.compact === false);
      const read = async (obsOpts) => {
        const nextCompact = (obsOpts && typeof obsOpts === 'object' && typeof obsOpts.compact === 'boolean')
          ? obsOpts.compact
          : wantCompact;
        const pending = b.snapshot({});
        const nextRevision = revisions.browser;
        return buildPageView(await pending, nextRevision, ui, { compact: nextCompact });
      };
      const snapshotText = ui.text(snapshot);
      const pageURL = typeof snapshot?._meta?.pageURL === 'string'
        ? snapshot._meta.pageURL.trim()
        : typeof snapshot?.structuredContent?.url === 'string'
          ? snapshot.structuredContent.url.trim()
          : extractPageURL(snapshotText);
      const pageTitle = typeof snapshot?._meta?.pageTitle === 'string'
        ? snapshot._meta.pageTitle.trim()
        : typeof snapshot?.structuredContent?.title === 'string'
          ? snapshot.structuredContent.title.trim()
          : extractPageTitle(snapshotText);
      if (snapshot._meta?.bot_wall?.detected) {
        lastPageURL = '';
      } else if (pageURL) {
        lastPageURL = pageURL;
      }
      const checkRevision = () => {
        if (revision !== revisions.browser) throw new Error('This page view is stale: a newer browser call (another ui.page() or ui.browser.*) replaced it; act on the latest view');
      };
      const expectedObservation = snapshot._meta?.viewportObservation;
      const resolveTarget = (roleOrRef, name) => {
        if (isDirectPageRef(roleOrRef)) return verifyPageRef(snapshot, roleOrRef);
        if (name === undefined && isRoleNameTuple(roleOrRef)) return ui.ref(snapshot, roleOrRef[0], roleOrRef[1]);
        return ui.ref(snapshot, roleOrRef, name);
      };
      const capture = async () => {
        checkRevision();
        if (!expectedObservation) throw new Error('Capture requires a current viewport observation');
        const pending = b.take_screenshot({type: 'png', expectedObservation});
        const nextRevision = revisions.browser;
        const frame = await pending;
        if (nextRevision !== revisions.browser || !frame._meta?.viewportObservation || !frame.content.some(p => p.type === 'image'))
          throw new Error('Viewport capture unavailable; observe again');
        const nextSnapshot = {...snapshot, _meta: {...snapshot._meta, viewportObservation: frame._meta.viewportObservation}};
        if (wmHas(rawReplyCompact, snapshot)) wmSet(rawReplyCompact, nextSnapshot, wmGet(rawReplyCompact, snapshot));
        const nextView = buildPageView(nextSnapshot, nextRevision, ui, { compact: wantCompact });
        return carryPageWireMeta(Object.freeze({...frame, ...nextView}), nextView);
      };
      const clickAt = async (x, y, {visual} = {}) => {
        checkRevision();
        if (!Number.isSafeInteger(x) || x < 0 || !Number.isSafeInteger(y) || y < 0)
          throw new Error('Click requires nonnegative integer CSS coordinates');
        if (visual !== undefined && visual !== 'always') throw new Error('Unsupported viewport visual mode');
        const args = expectedObservation ? {x, y, expectedObservation} : {x, y};
        const pending = b.mouse_click_xy(args);
        const nextRevision = revisions.browser;
        const receipt = await pending;
        const next = buildPageView(receipt, nextRevision, ui, { compact: wantCompact });
        if (receipt._meta?.viewportObservation && nextRevision === revisions.browser) {
          if (!visual) return carryPageWireMeta(Object.freeze({...receipt, ...next}), next);
          try {
            return await next.capture();
          } catch (error) {
            return carryPageWireMeta(Object.freeze({...receipt, text: next.text, visual_status: 'unavailable', visual_error: errorText(error)}), next);
          }
        }
        return carryPageWireMeta(Object.freeze({...receipt, text: next.text, visual_status: 'unavailable'}), next);
      };
      const assertActionableTarget = (target, method) => {
        const meta = findPageRefMetaFromText(snapshotText, snapshot._meta?.inlineGenericRows, target);
        if (!meta) return null;
        if (meta.isDisabled) {
          throw new Error('Ref ' + target + ' (' + meta.role + ') is disabled in the current snapshot; wait for it to become enabled or satisfy prerequisites before acting.');
        }
        if (method === 'type' && meta.isNonEditable) {
          throw new Error('Ref ' + target + ' has non-editable role "' + meta.role + '"; target a textbox, searchbox, or combobox instead.');
        }
        return meta;
      };
      const act = async (method, argumentsForView) => {
        checkRevision();
        const callArgs = argumentsForView();
        let targetMeta = null;
        if ((method === 'click' || method === 'type' || method === 'select_option') && typeof callArgs?.target === 'string') {
          targetMeta = assertActionableTarget(callArgs.target, method);
        } else if (method === 'fill_form' && Array.isArray(callArgs?.fields)) {
          for (const f of callArgs.fields) {
            if (typeof f?.target === 'string') assertActionableTarget(f.target, 'fill_form');
          }
        }
        const trackPopup = Boolean(
          (method === 'type' && targetMeta?.isPopupTrigger) ||
          (method === 'click' && targetMeta?.isPopupTrigger && !targetMeta.isExpanded)
        );
        const prePopupCount = trackPopup ? countPopupItemsInText(snapshotText) : 0;
        const pending = b[method](callArgs);
        const nextRevision = revisions.browser;
        let result;
        try {
          result = await pending;
        } catch (error) {
          await attachViewContext(error, async () => {
            const fresh = await b.snapshot({});
            if (fresh?._meta?.bot_wall?.detected) lastPageURL = '';
            return ui.text(fresh);
          });
        }
        if (nextRevision !== revisions.browser) throw new Error('Page changed during action; observe again');
        // Some Playwright actions return delivery only. Read once, without replaying the input.
        const resultHasSnapshot = hasSnapshotBlock(result);
        let finalResult = result;
        let currentSnap = result;
        let next;
        if (resultHasSnapshot) {
          next = buildPageView(result, nextRevision, ui, { compact: wantCompact });
        } else {
          const snapPending = b.snapshot({});
          const snapRev = revisions.browser;
          currentSnap = await snapPending;
          if (snapRev !== revisions.browser) throw new Error('Page changed during action; observe again');
          next = buildPageView(currentSnap, snapRev, ui, { compact: wantCompact });
        }
        // Event-aware <=200ms micro-wait for async combobox dropdowns when the
        // post-action snapshot did not already surface updated popup items or [expanded].
        if (trackPopup && !next._meta?.bot_wall?.detected && (!next.url || !pageURL || next.url === pageURL)) {
          const postPopupCount = countPopupItemsInText(next.text);
          const postMeta = findPageRefMetaFromText(next.text, currentSnap._meta?.inlineGenericRows, callArgs.target);
          const popupChanged = method === 'type'
            ? (postPopupCount !== prePopupCount || Boolean(postMeta?.isExpanded && !targetMeta?.isExpanded))
            : (postPopupCount > prePopupCount || Boolean(postMeta?.isExpanded));
          if (!popupChanged) {
            const waitPending = b.wait_for({time: 0.2});
            const waitRev = revisions.browser;
            try {
              await waitPending;
            } catch (waitErr) {
              if (!isUnavailableMethodError(waitErr)) throw waitErr;
            }
            if (waitRev !== revisions.browser) throw new Error('Page changed during action; observe again');
            const settledPending = b.snapshot({});
            const settledRev = revisions.browser;
            const settledSnap = await settledPending;
            if (settledRev !== revisions.browser) throw new Error('Page changed during action; observe again');
            finalResult = settledSnap;
            next = buildPageView(settledSnap, settledRev, ui, { compact: wantCompact });
          }
        }
        return carryPageWireMeta(Object.freeze({...finalResult, ...next}), next);
      };
      const reportBlocker = (kind, blockerUrl) => c.report_blocker({
        kind: String(kind || '').trim(),
        url: (typeof blockerUrl === 'string' && blockerUrl.trim()) ? blockerUrl.trim() : (pageURL || lastPageURL || ''),
      });
      const full = async (fullOpts) => {
        const nextCompact = (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean')
          ? fullOpts.compact
          : false;
        const forceReload = Boolean(fullOpts && typeof fullOpts === 'object' && fullOpts.reload === true);
        if (!forceReload && revision === revisions.browser) {
          return buildPageView(snapshot, revision, ui, { compact: nextCompact });
        }
        return read({ compact: nextCompact });
      };
      let pageView;
      const waitFor = (target, opts) => runWaitFor(pageView, read, target, opts, 'page', ui, checkRevision, false);
      pageView = Object.freeze({
        ...(snapshot._meta?.bot_wall ? { _meta: snapshot._meta } : {}),
        text: snapshotText,
        url: pageURL,
        title: pageTitle,
        observe: read,
        snapshot: read,
        full,
        waitFor,
        wait_for: waitFor,
        capture,
        clickAt,
        screenshot: opts => b.take_screenshot({type: 'jpeg', ...(opts && typeof opts === 'object' ? opts : {})}),
        click: (roleOrRef, nameOrOpts, maybeOpts) => act('click', () => {
          const opts = (maybeOpts && typeof maybeOpts === 'object')
            ? maybeOpts
            : (nameOrOpts && typeof nameOrOpts === 'object' && !Array.isArray(nameOrOpts) ? nameOrOpts : null);
          const name = opts === nameOrOpts ? undefined : nameOrOpts;
          const args = {target: resolveTarget(roleOrRef, name)};
          if (opts?.force === true) args.force = true;
          return args;
        }),
        hover: (roleOrRef, name) => act('hover', () => ({target: resolveTarget(roleOrRef, name)})),
        type: (roleOrRef, nameOrText, maybeText) => act('type', () => {
          if (maybeText === undefined && isDirectPageRef(roleOrRef)) {
            return {target: verifyPageRef(snapshot, roleOrRef), text: normalizeTypeText(nameOrText)};
          }
          if (maybeText === undefined && isRoleNameTuple(roleOrRef)) {
            return {target: ui.ref(snapshot, roleOrRef[0], roleOrRef[1]), text: normalizeTypeText(nameOrText)};
          }
          return {target: ui.ref(snapshot, roleOrRef, nameOrText), text: normalizeTypeText(maybeText)};
        }),
        select: (roleOrRef, nameOrValues, maybeValues) => act('select_option', () => {
          if (maybeValues === undefined && isDirectPageRef(roleOrRef)) {
            return {target: verifyPageRef(snapshot, roleOrRef), values: normalizeSelectValues(nameOrValues)};
          }
          if (maybeValues === undefined && isRoleNameTuple(roleOrRef)) {
            return {target: ui.ref(snapshot, roleOrRef[0], roleOrRef[1]), values: normalizeSelectValues(nameOrValues)};
          }
          return {target: ui.ref(snapshot, roleOrRef, nameOrValues), values: normalizeSelectValues(maybeValues)};
        }),
        press: key => act('press_key', () => {
          const normalized = normalizePageKey(key);
          if (!normalized) throw new Error('press requires a non-empty key name');
          return {key: normalized};
        }),
        scroll: (deltaY = 500) => act('mouse_wheel', () => {
          if (deltaY && typeof deltaY === 'object') {
            const dx = deltaY.deltaX ?? 0, dy = deltaY.deltaY ?? 500;
            if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy))
              throw new Error('scroll requires finite numeric deltas');
            return {deltaX: dx, deltaY: dy};
          }
          if (typeof deltaY !== 'number' || !Number.isFinite(deltaY))
            throw new Error('scroll requires a finite numeric deltaY');
          return {deltaX: 0, deltaY};
        }),
        drag: (fromRef, toRef) => act('drag', () => ({
          startTarget: verifyPageRef(snapshot, fromRef),
          endTarget: verifyPageRef(snapshot, toRef),
        })),
        fill: fields => act('fill_form', () => {
          if (!Array.isArray(fields) || !fields.length) throw new Error('Expected at least one form field');
          const targets = new Set();
          return {fields: fields.map(({type, name, value}) => {
            const target = ui.ref(snapshot, type, name);
            if (targets.has(target)) throw new Error('Form field appears more than once');
            targets.add(target);
            return {target, type, name, value};
          })};
        }),
        reportBlocker,
        report_blocker: reportBlocker,
      });
      if (Array.isArray(snapshot?._meta?.inlineGenericRows)) {
        wmSet(pageViewInlineRows, pageView, snapshot._meta.inlineGenericRows);
      }
      if (wantCompact && wmHas(rawReplyCompact, snapshot)) {
        const info = wmGet(rawReplyCompact, snapshot);
        wmSet(viewCompactWire, pageView, {
          text: info.text,
          partText: info.partText,
          rawPartText: info.rawPartText,
          ...(Array.isArray(info.compactParts) ? { compactParts: info.compactParts } : {}),
        });
      }
      return pageView;
    };
    const normalizeObserveExtra = raw => {
      const out = raw && typeof raw === 'object' ? {...raw} : {};
      if (out.maxDepth !== undefined) {
        if (out.max_depth === undefined) out.max_depth = out.maxDepth;
        delete out.maxDepth;
      }
      if (out.maxElements !== undefined) {
        if (out.max_elements === undefined) out.max_elements = out.maxElements;
        delete out.maxElements;
      }
      if (out.includeScreenshot !== undefined) {
        if (out.include_screenshot === undefined) out.include_screenshot = out.includeScreenshot;
        delete out.includeScreenshot;
      }
      if (out.includeAccessibilityTree !== undefined) {
        if (out.include_accessibility_tree === undefined) out.include_accessibility_tree = out.includeAccessibilityTree;
        delete out.includeAccessibilityTree;
      }
      if (out.timeoutMs !== undefined) {
        if (out.timeout_ms === undefined) out.timeout_ms = out.timeoutMs;
        delete out.timeoutMs;
      }
      if (out.fullOutput !== undefined) {
        if (out.full === undefined) out.full = out.fullOutput;
        delete out.fullOutput;
      }
      return out;
    };
    const hasAttachedMacSheetRows = rowMap => {
      if (!rowMap || typeof rowMap.values !== 'function') return false;
      for (const entry of rowMap.values()) {
        if (
          entry.role === 'AXSheet' ||
          entry.elemId === 'save-panel' ||
          entry.elemId === 'open-panel' ||
          entry.elemId === 'GoToWindow' ||
          entry.elemId === 'PathTextField'
        ) {
          return true;
        }
      }
      return false;
    };
    const isMacFrontWindowGuardError = err =>
      Boolean(isDarwin && err && typeof err === 'object' && err.__errorReason === 'front_window_blocked');
    let ui;
    const pageFn = (url, opts) => {
      // Resume coordinate input from a delivered frame without replacing it with a snapshot.
      // Attach clickAt to both the returned Promise and resolved handle so both
      // await ui.page({viewportObservation}).clickAt(...) and
      // (await ui.page({viewportObservation})).clickAt(...) work.
      if (url && typeof url === 'object' && 'viewportObservation' in url) {
        const meta = typeof url.viewportObservation === 'string' && url.viewportObservation ? {viewportObservation: url.viewportObservation} : {};
        const saved = buildPageView({_meta: meta, content: []}, revisions.browser, ui);
        const handle = Object.freeze({clickAt: saved.clickAt});
        const promise = Promise.resolve(handle);
        promise.clickAt = saved.clickAt;
        return promise;
      }
      let navURL = url;
      let pageOpts = opts;
      if (url && typeof url === 'object' && !Array.isArray(url) && opts === undefined) {
        navURL = undefined;
        pageOpts = url;
      }
      const wantCompact = !(pageOpts && typeof pageOpts === 'object' && pageOpts.compact === false);
      return (async () => {
        const read = async () => {
          const pending = b.snapshot({});
          const revision = revisions.browser;
          return buildPageView(await pending, revision, ui, { compact: wantCompact });
        };
        let didNavigateHTTP = false;
        let navResult = null;
        let navRevision = -1;
        if (typeof navURL === 'string') {
          const target = navURL.trim();
          const forceReload = Boolean(pageOpts && typeof pageOpts === 'object' && pageOpts.reload === true);
          const isHTTP = /^https?:\\/\\//i.test(target);
          if (!forceReload && isHTTP && target && lastPageURL && lastPageURL === target) {
            const current = await read();
            if (!current._meta?.bot_wall?.detected && current.url === target) return current;
          }
          const navPending = b.navigate({url: target});
          navRevision = revisions.browser;
          navResult = await navPending;
          didNavigateHTTP = isHTTP;
          lastPageURL = (isHTTP && !navResult?._meta?.bot_wall?.detected) ? target : '';
        } else if (navURL !== undefined) {
          const navPending = b.navigate({url: navURL});
          navRevision = revisions.browser;
          navResult = await navPending;
        }
        // Reuse the snapshot serialized by browser_navigate when no concurrent
        // browser call interleaved; fall back to snapshot() only when navigate
        // returned no snapshot block or the browser revision advanced.
        const canReuseNav = Boolean(navResult && navRevision === revisions.browser && hasSnapshotBlock(navResult));
        let view = canReuseNav ? buildPageView(navResult, navRevision, ui, { compact: wantCompact }) : await read();
        const needsHydration = canReuseNav && navResult?._meta?.ariaEmpty === true
          ? true
          : needsSPAHydrationRetry(view.text);
        if (didNavigateHTTP && !view._meta?.bot_wall?.detected && needsHydration) {
          try {
            await b.wait_for({time: 0.2});
          } catch {}
          view = await read();
        }
        return view;
      })();
    };
    pageFn.open = Object.freeze((url, opts) => pageFn(url, opts));
    Object.freeze(pageFn);
    ui = Object.freeze({
    computer: c, browser: b,
    text(result) {
      return textOf(result);
    },
    ref(snapshot, role, name) {
      const prefix = '- ' + role + ' ' + stringify(name) + ' ';
      const refs = [];
      const candidates = [];
      const snapshotText = this.text(snapshot);
      const hasInlineGenericMeta = Array.isArray(snapshot._meta?.inlineGenericRows);
      if (hasInlineGenericMeta && typeof name === 'string' && name.length) {
        for (const row of snapshot._meta.inlineGenericRows) {
          const match = /^- generic (?:\\[[^\\]]+\\] )*?\\[ref=([a-zA-Z0-9_-]+)\\] \\[cursor=pointer\\]: (.+)$/.exec(row);
          if (!match) continue;
          const label = match[2];
          if (candidates.length < 500) candidates.push('generic ' + (label.startsWith('"') ? label : stringify(label)));
          if (role === 'generic' && (label.startsWith('"') ? label === stringify(name) : label === name)) {
            refs.push(match[1]);
          }
        }
      }
      for (const line of snapshotLinesOf(snapshot)) {
        let row = line.trimStart();
        // Playwright quotes an entire YAML key when a name contains e.g. ": " or " #".
        if (row.startsWith("- '")) {
          const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
          if (!quoted) continue;
          row = '- ' + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
        }
        if (candidates.length < 500) {
          const cand = /^- ([^\\s"]+) ("(?:[^"\\\\]|\\\\.)*") (?:\\[[^\\]\\n]*\\] )*\\[ref=[a-zA-Z0-9_-]+\\]/.exec(row);
          if (cand) candidates.push(cand[1] + ' ' + cand[2]);
        }
        if (row.startsWith(prefix)) {
          const match = /^(?:\\[[^\\]\\n]*\\] )*\\[ref=([a-zA-Z0-9_-]+)\\](?=(?: \\[[^\\]\\n]*\\])*[: \\t]|$)/.exec(row.slice(prefix.length));
          if (match) { refs.push(match[1]); continue; }
        }
        if (name === '' && row.startsWith('- ' + role + ' [')) {
          const match = /^(?:\\[[^\\]\\n]*\\] )*\\[ref=([a-zA-Z0-9_-]+)\\](?=(?: \\[[^\\]\\n]*\\])*[: \\t]|$)/.exec(row.slice(role.length + 3));
          if (match) { refs.push(match[1]); continue; }
        }
        if (typeof name === 'string' && name.length) {
          const inline = /^- ([^\\s"]+) ((?:\\[[^\\]\\n]*\\] )*)\\[ref=([a-zA-Z0-9_-]+)\\]((?: \\[[^\\]\\n]*\\])*): (.+)$/.exec(row);
          if (inline) {
            const inlineRole = inline[1], attrs = inline[2] + inline[4], inlineRef = inline[3], label = inline[5];
            const isPointerGeneric = inlineRole === 'generic' && attrs.includes('[cursor=pointer]');
            if (!(isPointerGeneric && hasInlineGenericMeta) && candidates.length < 500) {
              candidates.push(inlineRole + ' ' + (label.startsWith('"') ? label : stringify(label)));
            }
            const labelMatch = label.startsWith('"') ? label === stringify(name) : label === name;
            if (labelMatch && inlineRole === role && !(isPointerGeneric && hasInlineGenericMeta)) {
              refs.push(inlineRef);
            }
          }
        }
      }
      if (refs.length !== 1) {
        const pageURL = (typeof snapshot?._meta?.pageURL === 'string' && snapshot._meta.pageURL.trim()) || extractPageURL(snapshotText) || lastPageURL;
        const urlContext = pageURL ? ' (Page URL: ' + pageURL + ')' : '';
        const ranked = rankCandidates(candidates, role, name);
        throw new Error((refs.length ? 'Several controls match ' : 'No control matches ') + role + ' ' + stringify(name) + urlContext + '; copy the role and the quoted name exactly from a line such as - button "Save" [ref=e4] in v.text.' + formatCandidates(ranked));
      }
      return refs[0];
    },
    clickAt(x, y, opts) {
      const saved = buildPageView({_meta: {}, content: []}, revisions.browser, this);
      return saved.clickAt(x, y, opts);
    },
    page: pageFn,
    async humanPage(homeURL, opts) {
      const ui = this;
      let rawURL = homeURL;
      let optsObj = opts && typeof opts === 'object' ? opts : {};
      if (rawURL && typeof rawURL === 'object' && !Array.isArray(rawURL) && opts === undefined) {
        optsObj = rawURL;
        rawURL = undefined;
      }
      const hasURL = typeof rawURL === 'string' && rawURL.trim().length > 0;
      const trimmedURL = hasURL ? rawURL.trim() : '';
      const requestedOrigin = hasURL ? extractOrigin(trimmedURL) : '';
      if (hasURL && !requestedOrigin) {
        throw new Error('ui.humanPage requires a valid http:// or https:// URL');
      }
      const allowDeepLink = optsObj.allowDeepLink === true || optsObj.allow_deep_link === true;
      const initialAdvisoryNote = hasURL && isNonRootPath(trimmedURL, requestedOrigin) ? humanPageDirectPathNote : '';
      const pickWid = sc => {
        const wins = Array.isArray(sc?.windows) ? sc.windows : [];
        const pick = wins.find(w => w && w.on_screen !== false && w.is_on_screen !== false && Number(w.window_id) > 0) || wins.find(w => w && Number(w.window_id) > 0);
        const id = Number(pick?.window_id ?? sc?.window_id);
        return Number.isSafeInteger(id) && id > 0 ? id : 0;
      };
      const normLinuxObs = o => {
        const out = normalizeObserveExtra(o);
        delete out.full;
        delete out.compact;
        delete out.wait_poll;
        if (out.screenshot === true) { out.include_screenshot = true; }
        delete out.screenshot;
        return out;
      };
      const parseTypeCall = (a, bArg, cArg) => {
        if (Array.isArray(a) && a.length === 2 && typeof a[0] === 'string' && cArg === undefined) {
          if (bArg === undefined) throw new Error('type requires text');
          return { r: a[0], n: a[1], t: String(bArg) };
        }
        if (cArg === undefined && a && typeof a === 'object' && !Array.isArray(a) && typeof a.role === 'string') {
          const val = bArg !== undefined ? bArg : a.text;
          if (val === undefined) throw new Error('type requires text');
          return { r: a.role, n: a.name, t: String(val) };
        }
        if (cArg === undefined && (isNumericIndex(a) || isExplicitWindowToken(a))) {
          if (bArg === undefined) throw new Error('type requires text');
          return { r: a, n: undefined, t: String(bArg) };
        }
        if (cArg === undefined) throw new Error('humanPage.type requires target and text, e.g. v.type("AXTextField", "Search", "query")');
        return { r: a, n: bArg, t: String(cArg) };
      };
      const redactIfSensitive = (err, entry, callerRole, callerName) => {
        const sensitive = entry
          ? isSensitiveField(entry.role, unquoteRowField(entry.quotedName || ''), entry.desc, entry.elemId, entry.rawLine, callerRole, callerName)
          : isSensitiveField(callerRole, callerName);
        if (!sensitive) throw err;
        const rawMsg = errorText(err);
        const codeMatch = /\\b((?:COMPUTER|BROWSER|UI)_[A-Z0-9_]+)\\b/.exec(rawMsg);
        const prefix = codeMatch ? codeMatch[1] + ': ' : '';
        throw new Error(prefix + 'Failed to set sensitive field value (value redacted)');
      };
      const wrap = (sess, baseView, linRows = null, wrapOpts = null) => {
        const resolvedWrapOpts = typeof wrapOpts === 'string'
          ? { advisoryNote: wrapOpts, compact: true }
          : (wrapOpts && typeof wrapOpts === 'object' ? wrapOpts : {});
        const hpCompact = resolvedWrapOpts.compact !== false;
        const advisoryNote = typeof resolvedWrapOpts.advisoryNote === 'string' ? resolvedWrapOpts.advisoryNote : '';
        const rewrap = (nextBase, nextLinRows = null) => wrap(sess, nextBase, nextLinRows, { compact: hpCompact });
        const everyday = isDarwin && sess.channel === 'everyday_chrome';
        const baseInfo = baseView && typeof baseView === 'object' ? wmGet(viewParsedInfo, baseView) : null;
        const obs = async o => {
          const oObj = o && typeof o === 'object' ? o : {};
          const nextCompact = typeof oObj.compact === 'boolean' ? oObj.compact : hpCompact;
          if (sess.linuxActive) {
            const raw = await c.get_window_state(normLinuxObs(oObj));
            const txt = textOf(raw);
            const wrappedRaw = {...raw, text: txt};
            if (wmHas(rawReplyCompact, raw)) wmSet(rawReplyCompact, wrappedRaw, wmGet(rawReplyCompact, raw));
            return wrap(sess, wrappedRaw, parseLinuxNativeRows(txt), { compact: nextCompact });
          }
          return wrap(sess, await ui.window(sess.pid, sess.window_id).observe({...oObj, compact: nextCompact}), null, { compact: nextCompact });
        };
        const wrapLinuxOrObs = async res => {
          const parts = Array.isArray(res?.content) ? res.content : [];
          const hasTree = parts.some(p => p && p.type === 'text' && typeof p.text === 'string' && p.text.startsWith('Window "'));
          if (hasTree) {
            const txt = textOf(res);
            const wrappedRes = {...res, text: txt};
            if (wmHas(rawReplyCompact, res)) wmSet(rawReplyCompact, wrappedRes, wmGet(rawReplyCompact, res));
            return rewrap(wrappedRes, parseLinuxNativeRows(txt));
          }
          return obs();
        };
        const wrapHydratedOrObs = async nextWin => {
          const info = nextWin && typeof nextWin === 'object' ? wmGet(viewParsedInfo, nextWin) : null;
          if (info && (info.hasRows || (info.rows && info.rows.size > 0))) {
            return rewrap(nextWin);
          }
          return obs();
        };
        const rowsOf = () => sess.linuxActive ? (linRows || new Map()) : (baseInfo?.rows || new Map());
        const findEntryForRedaction = (r, n) => {
          const rows = rowsOf();
          if (!rows.size) return null;
          try {
            const snapId = sess.linuxActive ? 'linux' : ((/\\bsnapshot_id=(s[0-9a-f]+)\\b/.exec(String(baseView?.text || '')) || [])[1] || windowRowCaches.get(sess.pid + ':' + sess.window_id)?.snapshotId || '');
            if (!snapId) return null;
            const tok = resolveWindowTarget(snapId, rows, r, n, baseInfo?.unchangedFrom);
            return rows.get(tok.slice(tok.indexOf(':') + 1)) || null;
          } catch {
            return null;
          }
        };
        const setText = async (method, a, bArg, cArg) => {
          const p = parseTypeCall(a, bArg, cArg);
          const entry = findEntryForRedaction(p.r, p.n);
          try {
            if (sess.linuxActive) {
              const tok = resolveWindowTarget('linux', rowsOf(), p.r, p.n, undefined);
              const res = await c.set_value({element: Number(tok.slice(tok.indexOf(':') + 1)), value: p.t});
              return wrapLinuxOrObs(res);
            }
            // On macOS everyday Chrome, c.set_value (baseView.setValue) is directly
            // permitted in the background, avoiding run_script double-pacing and extra rereads.
            const targetMethod = everyday ? 'setValue' : method;
            const nextWin = p.n === undefined ? await baseView[targetMethod](p.r, p.t) : await baseView[targetMethod](p.r, p.n, p.t);
            return rewrap(nextWin);
          } catch (err) {
            redactIfSensitive(err, entry, typeof p.r === 'string' ? p.r : '', p.n);
          }
        };
        const click = async (target, name, o) => {
          if (sess.linuxActive) {
            if (Array.isArray(target) && target.length === 2 && typeof target[0] === 'number' && typeof target[1] === 'number') {
              return wrapLinuxOrObs(await c.click({x: Math.round(target[0]), y: Math.round(target[1])}));
            }
            if (target && typeof target === 'object' && !Array.isArray(target) && typeof target.x === 'number' && typeof target.y === 'number') {
              return wrapLinuxOrObs(await c.click({x: Math.round(target.x), y: Math.round(target.y)}));
            }
            const tok = (Array.isArray(target) && target.length === 2 && name === undefined)
              ? resolveWindowTarget('linux', rowsOf(), target[0], target[1], undefined)
              : (name === undefined && target && typeof target === 'object' && typeof target.role === 'string')
                ? resolveWindowTarget('linux', rowsOf(), target.role, target.name, undefined)
                : resolveWindowTarget('linux', rowsOf(), target, name, undefined);
            return wrapLinuxOrObs(await c.click_element({element: Number(tok.slice(tok.indexOf(':') + 1))}));
          }
          if (name === undefined && target && typeof target === 'object' && !Array.isArray(target) && typeof target.role === 'string') {
            return rewrap(o !== undefined ? await baseView.click(target.role, target.name, o) : await baseView.click(target.role, target.name));
          }
          return rewrap(o !== undefined ? await baseView.click(target, name, o) : (name !== undefined ? await baseView.click(target, name) : await baseView.click(target)));
        };
        const scroll = async (d = 'down', amt = 5) => {
          const { direction, amount, element_token } = parseScrollArgs(d, amt);
          if (sess.linuxActive) return wrapLinuxOrObs(await c.scroll({direction, steps: amount}));
          let nextWin;
          if (platform === 'windows' && !element_token) {
            nextWin = await baseView.press(direction === 'up' ? 'PageUp' : 'PageDown');
          } else {
            const sArgs = {direction, amount};
            if (element_token) sArgs.element_token = element_token;
            nextWin = await baseView.scroll(sArgs);
          }
          return wrapHydratedOrObs(nextWin);
        };
        const press = async (...args) => {
          if (everyday) throw new Error("COMPUTER_KEYS_REFUSED: the user's everyday Chrome takes no synthetic keys; use v.type(...) or v.click(...) instead.");
          if (sess.linuxActive) {
            const first = args[0];
            const res = (typeof first === 'string' && first.includes('+'))
              ? await c.hotkey({keys: normalizeDesktopChord(splitKeyCombo(first))})
              : await c.press_key({key: normalizeDesktopKey(first, false)});
            return wrapLinuxOrObs(res);
          }
          return rewrap(await baseView.press(...args));
        };
        const hotkey = async (...args) => {
          if (everyday) throw new Error("COMPUTER_KEYS_REFUSED: the user's everyday Chrome takes no synthetic keys; use v.type(...) or v.click(...) instead.");
          if (sess.linuxActive) {
            const rawKeys = args.length === 1 && typeof args[0] === 'string' && args[0].includes('+') ? splitKeyCombo(args[0]) : (Array.isArray(args[0]) ? args[0] : args);
            return wrapLinuxOrObs(await c.hotkey({keys: normalizeDesktopChord(rawKeys)}));
          }
          return rewrap(await baseView.hotkey(...args));
        };
        const reportBlocker = (kind, blockerUrl) => c.report_blocker({kind: String(kind || '').trim(), url: (typeof blockerUrl === 'string' && blockerUrl.trim()) ? blockerUrl.trim() : sess.url});
        const fillAndSubmit = async (fieldTarget, value, submitTarget) => {
          const valStr = String(value ?? '');
          const isArr = Array.isArray(fieldTarget) && fieldTarget.length === 2;
          const fRole = isArr ? fieldTarget[0] : (fieldTarget && typeof fieldTarget === 'object' ? fieldTarget.role : '');
          const fName = isArr ? fieldTarget[1] : (fieldTarget && typeof fieldTarget === 'object' ? fieldTarget.name : '');
          const afterType = isArr ? await setText('type', fRole, fName, valStr) : await setText('type', fieldTarget, valStr);
          if (valStr.trim() && !isSensitiveField(fRole, fName)) {
            const postRows = wmGet(viewParsedInfo, afterType)?.rows;
            if (postRows && postRows.size > 0) {
              let row = isNumericIndex(fieldTarget) ? (postRows.get(normalizeWindowIndex(fieldTarget)) || null) : null;
              if (!row && fRole && fName) {
                for (const r of postRows.values()) {
                  if ((r.role === fRole || rolesMatchAlias(fRole, r.role)) && (unquoteRowField(r.quotedName || '') === fName || r.desc === fName || r.elemId === fName)) {
                    row = r;
                    break;
                  }
                }
              }
              if (row && !isSensitiveField(row.role, unquoteRowField(row.quotedName || ''), row.desc, row.elemId, row.rawLine)) {
                const observedVal = unquoteRowField(row.quotedValue || '');
                if (observedVal.trim() === '') {
                  throw new Error('Pre-submit check failed: target input remained empty after typing; aborted submit click.');
                }
              }
            }
          }
          return Array.isArray(submitTarget) && submitTarget.length === 2 ? afterType.click(submitTarget[0], submitTarget[1]) : afterType.click(submitTarget);
        };
        const hvRevision = sess.linuxActive ? revisions.computer : (baseInfo?.revision ?? revisions.computer);
        let hv;
        const checkHvRev = () => {
          if (hvRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
        };
        const waitFor = (target, opts) => runWaitFor(hv, obs, target, opts, 'desktop', ui, checkHvRev, !sess.linuxActive);
        const baseDegraded = typeof baseView?.structuredContent?.degraded_reason === 'string' ? baseView.structuredContent.degraded_reason.trim() : '';
        const hvMeta = baseView?._meta || baseDegraded
          ? { ...(baseView?._meta && typeof baseView._meta === 'object' ? baseView._meta : {}), ...(baseDegraded && !baseView?._meta?.degraded_reason ? { degraded_reason: baseDegraded } : {}) }
          : null;
        const rawBaseText = typeof baseView?.text === 'string' ? baseView.text : textOf(baseView || {content: []});
        const hvText = advisoryNote ? (rawBaseText ? rawBaseText + '\\n' + advisoryNote : advisoryNote) : rawBaseText;
        hv = Object.freeze({
          ...(hvMeta ? { _meta: hvMeta } : {}),
          ...(Array.isArray(baseView?.content) ? { content: baseView.content } : {}),
          ...(advisoryNote ? { note: advisoryNote } : {}),
          text: hvText,
          pid: sess.pid, window_id: sess.window_id, windowId: sess.window_id,
          channel: sess.channel, isolated: sess.isolated, url: sess.url,
          observe: obs,
          full: fullOpts => obs({ ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}), full: true, compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false }),
          waitFor,
          wait_for: waitFor,
          screenshot: o => sess.linuxActive ? c.screenshot(o || {}) : ui.window(sess.pid, sess.window_id).screenshot(),
          capture: o => sess.linuxActive ? c.screenshot(o || {}) : ui.window(sess.pid, sess.window_id).screenshot(),
          click,
          type: (a, bArg, cArg) => setText('type', a, bArg, cArg),
          setValue: (a, bArg, cArg) => setText('setValue', a, bArg, cArg),
          scroll, press, hotkey, reportBlocker, report_blocker: reportBlocker, fillAndSubmit, fill_and_submit: fillAndSubmit,
        });
        const appendAdvisory = txt => advisoryNote ? (txt ? txt + '\\n' + advisoryNote : advisoryNote) : txt;
        if (baseView && typeof baseView === 'object' && wmHas(viewWireText, baseView)) {
          const baseWire = wmGet(viewWireText, baseView);
          if (typeof baseWire === 'string') {
            wmSet(viewWireText, hv, appendAdvisory(baseWire));
          } else {
            wmSet(viewWireText, hv, { ...baseWire, text: appendAdvisory(baseWire.text) });
          }
        } else if (baseView && typeof baseView === 'object' && wmHas(viewCompactWire, baseView)) {
          const baseCw = wmGet(viewCompactWire, baseView);
          wmSet(viewCompactWire, hv, { ...baseCw, text: appendAdvisory(baseCw.text) });

        } else if (sess.linuxActive && hpCompact && baseView && typeof baseView === 'object' && wmHas(rawReplyCompact, baseView)) {
          const info = wmGet(rawReplyCompact, baseView);
          wmSet(viewCompactWire, hv, {
            text: appendAdvisory(info.partText),
            partText: info.partText,
            rawPartText: info.rawPartText,
          });
        }
        if (sess.linuxActive && linRows) {
          const parts = Array.isArray(baseView?.content) ? baseView.content : [];
          const linuxState = parts.find(p => p && p.type === 'text' && typeof p.text === 'string' && p.text.startsWith('Window "'));
          const hasTreeText = Boolean(linuxState);
          const emptyTree = Boolean(linuxState && isEmptyDesktopTree(linuxState.text, linRows));
          wmSet(viewParsedInfo, hv, { rows: linRows, reindexed: false, linuxNative: true, fullText: rawBaseText, revision: revisions.computer, hasTreeText, emptyTree });
        } else if (baseInfo) {
          wmSet(viewParsedInfo, hv, baseInfo);
        }
        return hv;
      };
      const obsOpts = {};
      if (typeof optsObj.query === 'string' && optsObj.query.trim()) obsOpts.query = optsObj.query.trim();
      if (optsObj.screenshot === true) obsOpts.screenshot = true;
      const wantHpCompact = optsObj.compact !== false;
      if (typeof optsObj.compact === 'boolean') obsOpts.compact = optsObj.compact;
      const openSessionView = async sess => {
        if (sess.linuxActive) {
          const raw = await c.get_window_state(normLinuxObs(obsOpts));
          const txt = textOf(raw);
          const wrappedRaw = {...raw, text: txt};
          if (wmHas(rawReplyCompact, raw)) wmSet(rawReplyCompact, wrappedRaw, wmGet(rawReplyCompact, raw));
          return wrap(sess, wrappedRaw, parseLinuxNativeRows(txt), { compact: wantHpCompact, advisoryNote: initialAdvisoryNote });
        }
        return wrap(sess, await ui.window(sess.pid, sess.window_id).observe(obsOpts), null, { compact: wantHpCompact, advisoryNote: initialAdvisoryNote });
      };
      const sameURLAllowed = trimmedURL === humanPageSession?.url && (!humanPageSession?.deepLinkAllowed || allowDeepLink);
      const isRootOrSameURL = !hasURL || sameURLAllowed || (requestedOrigin && !isNonRootPath(trimmedURL, requestedOrigin));
      if (humanPageSession && optsObj.reopen !== true && (!hasURL || (requestedOrigin === humanPageSession.origin && isRootOrSameURL))) {
        try {
          const reusedView = await openSessionView(humanPageSession);
          if (reusedView?._meta?.window_closed === true) {
            humanPageSession = null;
            if (!hasURL) throw new Error('The humanPage browser window was closed; open it again with await ui.humanPage("https://...")');
          } else {
            return reusedView;
          }
        } catch (err) {
          if (/\\bCOMPUTER_WINDOW_NOT_FOUND\\b/.test(errorText(err))) {
            humanPageSession = null;
            if (!hasURL) throw err;
          } else {
            throw err;
          }
        }
      }
      if (!hasURL) throw new Error('No active humanPage session; open one first with await ui.humanPage("https://...")');
      const launchArgs = { agent_browser: true, urls: [trimmedURL] };
      if (allowDeepLink) launchArgs.allow_deep_link = true;
      if (typeof optsObj.bundle_id === 'string' && optsObj.bundle_id.trim()) launchArgs.bundle_id = optsObj.bundle_id.trim();
      if (typeof optsObj.name === 'string' && optsObj.name.trim()) launchArgs.name = optsObj.name.trim();
      const sc = (await c.launch_app(launchArgs))?.structuredContent || {};
      const pid = Number(sc.pid) || 0;
      let window_id = pickWid(sc);
      if (pid > 0 && !(window_id > 0) && platform !== 'linux') window_id = pickWid((await c.list_windows({pid}))?.structuredContent);
      if (platform !== 'linux' && (!(pid > 0) || !(window_id > 0))) throw new Error('ui.humanPage could not locate the opened browser window from launch_app');
      humanPageSession = { origin: requestedOrigin, url: trimmedURL, deepLinkAllowed: allowDeepLink, pid, window_id, channel: typeof sc.channel === 'string' ? sc.channel : '', isolated: sc.isolated_profile === true, linuxActive: platform === 'linux' && (!(pid > 0) || !(window_id > 0)) };
      return openSessionView(humanPageSession);
    },
    human_page(homeURL, opts) {
      return this.humanPage(homeURL, opts);
    },
    window(pid, window_id) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(window_id) || window_id <= 0)
        throw new Error('A window requires positive numeric process and window identifiers');
      const cacheKey = pid + ':' + window_id;
      const prefix = 'window_id=' + window_id + ' pid=' + pid + ' ';
      const invalidateDeliveredCache = () => {
        const entry = windowRowCaches.get(cacheKey);
        if (entry) entry.deliveredToModel = false;
      };
      const parseLinuxNativeView = (linuxText) => ({
        snapshotId: 'linux',
        rows: parseLinuxNativeRows(linuxText),
        baselineMismatch: false,
        reindexed: false,
        unchangedFrom: new Set(),
        expandedText: '',
        priorDelivered: false,
        linuxNative: true,
      });
      const hydrateView = async (result, revision, fallbackOpts, isFullTreeRead = true, isActionResult = false, fallbackOnReindexed = false, wantCompact = true) => {
        const parts = Array.isArray(result.content) ? result.content : [];
        let stateIndex = parts.findIndex(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(prefix));
        const state = stateIndex >= 0 ? parts[stateIndex] : undefined;
        if (!state) {
          if (platform === 'linux') {
            const linuxIndex = parts.findIndex(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.startsWith('Window "'));
            if (linuxIndex >= 0) {
              return view(result, revision, parseLinuxNativeView(parts[linuxIndex].text), wantCompact);
            }
          }
          if (!isFullTreeRead) windowRowCaches.delete(cacheKey);
          if (isActionResult || result?._meta?.window_closed === true) {
            syncAppHandleCacheFromWindowResult(pid, window_id, result, '');
          }
          return view(result, revision, { snapshotId: '', rows: new Map(), baselineMismatch: false, reindexed: false, unchangedFrom: new Set(), expandedText: '', priorDelivered: false }, wantCompact);
        }
        const parsed = parseWindowView(cacheKey, result, state.text, isFullTreeRead);
        if (parsed.baselineMismatch || (fallbackOnReindexed && parsed.reindexed)) {
          const priorImages = parts.filter(part => part && part.type === 'image');
          const priorNotes = parts
            .slice(stateIndex + 1)
            .filter(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '');
          const fullPending = c.get_window_state({...(fallbackOpts || {}), pid, window_id});
          const fullRevision = revisions.computer;
          const fullResult = await fullPending;
          const fullContent = Array.isArray(fullResult.content) ? [...fullResult.content] : [];
          if (priorImages.length > 0 && !fullContent.some(part => part && part.type === 'image')) {
            fullContent.push(...priorImages);
          }
          for (const note of priorNotes) {
            if (!fullContent.some(part => part && part.type === 'text' && part.text === note.text)) {
              fullContent.push(note);
            }
          }
          const mergedResult = {...fullResult, content: fullContent};
          if (wmHas(rawReplyCompact, fullResult)) {
            wmSet(rawReplyCompact, mergedResult, wmGet(rawReplyCompact, fullResult));
          }
          if (result.visual_status !== undefined && mergedResult.visual_status === undefined) {
            mergedResult.visual_status = result.visual_status;
          }
          if (result._window_frame !== undefined && mergedResult._window_frame === undefined) {
            mergedResult._window_frame = result._window_frame;
          }
          if (result._meta && typeof result._meta === 'object') {
            mergedResult._meta = {...result._meta, ...(mergedResult._meta && typeof mergedResult._meta === 'object' ? mergedResult._meta : {})};
          }
          const fullState = mergedResult.content.find(part => part.type === 'text' && part.text.startsWith(prefix));
          const fullParsed = fullState ? parseWindowView(cacheKey, mergedResult, fullState.text, true) : { snapshotId: '', rows: new Map(), baselineMismatch: false, reindexed: false, unchangedFrom: new Set(), expandedText: '', priorDelivered: false };
          if (isActionResult || mergedResult?._meta?.window_closed === true) {
            syncAppHandleCacheFromWindowResult(pid, window_id, mergedResult, fullParsed.snapshotId);
          }
          return view(mergedResult, fullRevision, fullParsed, wantCompact);
        }
        if (isActionResult || result?._meta?.window_closed === true) {
          syncAppHandleCacheFromWindowResult(pid, window_id, result, parsed.snapshotId);
        }
        return view(result, revision, parsed, wantCompact);
      };
      const dispatchWindowCall = async (method, buildArgs, wantCompact = true) => {
        const args = buildArgs();
        invalidateDeliveredCache();
        const pending = c[method](args);
        const nextRevision = revisions.computer;
        let res;
        try {
          res = await pending;
        } catch (error) {
          await attachViewContext(error, async () => {
            const fresh = await c.get_window_state({pid, window_id});
            return textOf(fresh);
          });
        }
        return hydrateView(res, nextRevision, null, true, true, false, wantCompact);
      };
      const assertBoundWindowTarget = obj => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        if (obj.pid !== undefined && obj.pid !== pid) {
          throw new Error('Target pid ' + obj.pid + ' does not match window pid ' + pid);
        }
        const targetWid = obj.window_id !== undefined ? obj.window_id : obj.windowId;
        if (targetWid !== undefined && targetWid !== window_id) {
          throw new Error('Target window_id ' + targetWid + ' does not match window ' + window_id);
        }
      };
      const normalizeMenuPath = (pathOrObj, rest) => {
        let path;
        if (Array.isArray(pathOrObj)) {
          path = pathOrObj;
        } else if (pathOrObj && typeof pathOrObj === 'object' && Array.isArray(pathOrObj.path)) {
          assertBoundWindowTarget(pathOrObj);
          path = pathOrObj.path;
        } else if (typeof pathOrObj === 'string' && rest.every(x => typeof x === 'string')) {
          path = [pathOrObj, ...rest];
        }
        if (!Array.isArray(path) || path.length === 0 || !path.every(item => typeof item === 'string' && item.trim().length > 0)) {
          throw new Error("invokeMenu requires a non-empty array of menu path strings, e.g. v.invokeMenu(['File', 'Save'])");
        }
        return path.map(item => item.trim());
      };
      const invokeMenu = (pathOrObj, ...rest) => {
        if (platform !== 'darwin') {
          return Promise.reject(new Error('invokeMenu is only supported on macOS; use v.hotkey(...) or v.click(...) instead'));
        }
        return dispatchWindowCall('invoke_menu', () => ({
          pid,
          window_id,
          path: normalizeMenuPath(pathOrObj, rest),
        }));
      };
      const observe = async opts => {
        const extra = normalizeObserveExtra(opts);
        const forceFull = extra.full === true;
        const wantCompact = extra.compact !== false;
        delete extra.full;
        delete extra.compact;
        if (platform === 'linux' || extra.wait_poll !== true) {
          delete extra.wait_poll;
        }
        if (extra.screenshot === true) {
          extra.include_screenshot = true;
          if (extra.include_accessibility_tree === undefined) extra.include_accessibility_tree = true;
        } else if (extra.screenshot === false) {
          extra.include_screenshot = false;
        }
        delete extra.screenshot;
        const isFiltered =
          extra.query !== undefined ||
          extra.max_depth !== undefined ||
          extra.max_elements !== undefined ||
          extra.include_accessibility_tree === false;
        const cached = windowRowCaches.get(cacheKey);
        const canAutoDiff = !forceFull &&
          extra.since === undefined &&
          !isFiltered &&
          Boolean(cached && cached.deliveredToModel === true && cached.hasRows);
        if (canAutoDiff) extra.since = 'latest';
        const fallbackOpts = extra.include_screenshot === true ? {include_screenshot: true} : null;
        const pending = c.get_window_state({...extra, pid, window_id});
        const revision = revisions.computer;
        return hydrateView(await pending, revision, fallbackOpts, !isFiltered, false, canAutoDiff, wantCompact);
      };
      const screenshot = () => c.get_window_state({pid, window_id, include_screenshot: true, include_accessibility_tree: false});
      let linuxBringToFrontProbeCalls = 0;
      const bringToFront = async () => {
        linuxBringToFrontProbeCalls = 0;
        if (isDarwin) {
          linuxBringToFrontProbeCalls = 1;
          return c.bring_to_front({pid, window_id});
        }
        if (platform === 'windows') {
          return Object.freeze({
            ok: true,
            background_only: true,
            pid,
            window_id,
            windowId: window_id,
            content: [{type: 'text', text: 'Windows desktop inputs run in the background without bringing windows to the front; proceed with v.observe(), v.click(), v.type(), or v.hotkey() directly.'}],
          });
        }
        if (platform === 'linux') {
          const unsupported = () => Object.freeze({
            ok: false,
            supported: false,
            pid,
            window_id,
            windowId: window_id,
            content: [{type: 'text', text: 'Window focusing is unavailable on this desktop; act directly on the window or use ui.computer tools.'}],
          });
          if (linuxBringToFrontMethod === 'none') return unsupported();
          if (linuxBringToFrontMethod === 'bring_to_front') {
            linuxBringToFrontProbeCalls = 1;
            return c.bring_to_front({pid, window_id});
          }
          if (linuxBringToFrontMethod === 'focus_window') {
            linuxBringToFrontProbeCalls = 1;
            return c.focus_window({pid, window_id});
          }
          try {
            linuxBringToFrontProbeCalls++;
            const out = await c.bring_to_front({pid, window_id});
            linuxBringToFrontMethod = 'bring_to_front';
            return out;
          } catch (error) {
            if (!isUnavailableMethodError(error)) throw error;
          }
          try {
            linuxBringToFrontProbeCalls++;
            const out = await c.focus_window({pid, window_id});
            linuxBringToFrontMethod = 'focus_window';
            return out;
          } catch (error) {
            if (!isUnavailableMethodError(error)) throw error;
            linuxBringToFrontMethod = 'none';
            return unsupported();
          }
        }
        linuxBringToFrontProbeCalls = 1;
        return c.bring_to_front({pid, window_id});
      };
      const view = (result, revision, parsed, wantCompact = true) => {
        const parts = Array.isArray(result.content) ? result.content : [];
        const stateIndex = parts.findIndex(part => part.type === 'text' && typeof part.text === 'string' && (part.text.startsWith(prefix) || (parsed.linuxNative && part.text.startsWith('Window "'))));
        const state = stateIndex >= 0 ? parts[stateIndex] : undefined;
        let wireText = state?.text ?? 'Window tree unavailable; inspect the result or observe again.';
        let notesSuffix = '';
        if (stateIndex >= 0) {
          const notes = parts
            .slice(stateIndex + 1)
            .filter(part => part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '')
            .map(part => part.text);
          if (notes.length > 0) {
            notesSuffix = '\\n\\n' + notes.join('\\n');
            wireText += notesSuffix;
          }
        }
        const text = parsed.expandedText ? (parsed.expandedText + notesSuffix) : wireText;
        let activeRevision = revision;
        const send = async (method, buildArgs) => {
          if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          return dispatchWindowCall(method, buildArgs, wantCompact);
        };
        const viewBringToFront = async () => {
          const before = revisions.computer;
          const out = await bringToFront();
          if (activeRevision === before && linuxBringToFrontProbeCalls > 0 && revisions.computer === before + linuxBringToFrontProbeCalls) {
            activeRevision = revisions.computer;
          }
          return out;
        };
        // Keyboard actions address the window by pid/window_id without relying
        // on snapshot element_tokens, so chaining await v.hotkey(...) then
        // await v.press(...) without reassigning v stays valid. When window_id
        // actively hosts an attached macOS AXSheet right behind its unresolved
        // WindowServer sheet CGWindowID, retry single un-sent key calls with
        // attached_sheet=true while keeping window_id bound so the daemon
        // re-verifies target ownership atomically at dispatch time.
        const hasCachedAttachedSheet = () => {
          if (!isDarwin || !(pid > 0) || !(window_id > 0)) return false;
          const cachedRows = windowRowCaches.get(cacheKey)?.rows;
          const rows = cachedRows && cachedRows.size > 0 ? cachedRows : parsed.rows;
          return hasAttachedMacSheetRows(rows);
        };
        const callKeyWithSheetFallback = async (method, args) => {
          const pending = c[method](args);
          const dispatchRevision = revisions.computer;
          try {
            return { res: await pending, revision: dispatchRevision, usedSheetFallback: false };
          } catch (err) {
            if (method === 'run_actions' || !isMacFrontWindowGuardError(err) || !hasCachedAttachedSheet()) {
              throw err;
            }
            const retryPending = c[method]({...args, attached_sheet: true});
            const retryRev = revisions.computer;
            const retryRes = await retryPending;
            const retryParts = Array.isArray(retryRes?.content) ? retryRes.content : [];
            if (retryParts.some(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(prefix))) {
              return { res: retryRes, revision: retryRev, usedSheetFallback: true };
            }
            const freshPending = c.get_window_state({pid, window_id});
            const freshRev = revisions.computer;
            return { res: await freshPending, revision: freshRev, usedSheetFallback: true };
          }
        };
        const sendKey = async (method, buildArgs) => {
          const args = buildArgs();
          invalidateDeliveredCache();
          let outcome;
          try {
            outcome = await callKeyWithSheetFallback(method, args);
          } catch (error) {
            await attachViewContext(error, async () => {
              const fresh = await c.get_window_state({pid, window_id});
              return textOf(fresh);
            });
          }
          return hydrateView(outcome.res, outcome.revision, null, true, true, false, wantCompact);
        };
        const runRepeatedKey = async (method, args, repeatCount) => {
          if (repeatCount <= 1) return sendKey(method, () => args);
          if (platform === 'linux') {
            let nextView;
            for (let i = 0; i < repeatCount; i++) {
              nextView = await sendKey(method, () => args);
            }
            return nextView;
          }
          let remaining = repeatCount;
          let nextView;
          while (remaining > 0) {
            const batchLen = Math.min(remaining, 20);
            const actions = Array.from({length: batchLen}, () => ({tool: method, ...args}));
            try {
              nextView = await sendKey('run_actions', () => ({actions}));
            } catch (batchErr) {
              if (isMacFrontWindowGuardError(batchErr)) {
                for (let i = 0; i < remaining; i++) {
                  nextView = await sendKey(method, () => args);
                }
                return nextView;
              }
              throw batchErr;
            }
            remaining -= batchLen;
          }
          return nextView;
        };
        const parseRepeatCount = raw => {
          if (raw === undefined) return 1;
          if (typeof raw !== 'number' || !Number.isFinite(raw)) {
            throw new Error('press repeat count must be a finite number between 1 and 50');
          }
          return Math.min(50, Math.max(1, Math.trunc(raw)));
        };
        const parseCoordTarget = target => {
          if (Array.isArray(target) && target.length === 2 && typeof target[0] === 'number' && typeof target[1] === 'number') {
            if (!Number.isFinite(target[0]) || !Number.isFinite(target[1]) || target[0] < 0 || target[1] < 0)
              throw new Error('Window click coordinates [x, y] must be finite non-negative numbers');
            return {x: target[0], y: target[1]};
          }
          if (target && typeof target === 'object' && !Array.isArray(target) && ('x' in target || 'y' in target)) {
            if (typeof target.x !== 'number' || typeof target.y !== 'number' || !Number.isFinite(target.x) || !Number.isFinite(target.y) || target.x < 0 || target.y < 0)
              throw new Error('Window click coordinates {x, y} must be finite non-negative numbers');
            return {x: target.x, y: target.y};
          }
          return null;
        };
        const validateClickManyTargetShape = item => {
          if (parseCoordTarget(item)) return;
          if (isNumericIndex(item)) return;
          if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') return;
          if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.role === 'string') return;
          throw new Error('clickMany target must be a numeric index, [role, name], {role, name}, {x, y}, or [x, y]');
        };
        const buildClickManyAction = item => {
          const coords = parseCoordTarget(item);
          if (coords) return {tool: 'click', pid, window_id, x: coords.x, y: coords.y};
          if (isNumericIndex(item)) {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item, undefined, parsed.unchangedFrom)};
          }
          if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item[0], item[1], parsed.unchangedFrom)};
          }
          if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.role === 'string') {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item.role, item.name, parsed.unchangedFrom)};
          }
          throw new Error('clickMany target must be a numeric index, [role, name], {role, name}, {x, y}, or [x, y]');
        };
        const clickMany = async (targets, opts) => {
          if (!Array.isArray(targets) || targets.length === 0) {
            throw new Error('clickMany requires a non-empty array of click targets');
          }
          if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
            throw new Error('clickMany options must be an object');
          }
          const options = opts || {};
          if (options.visual !== undefined) {
            throw new Error('clickMany does not accept visual mode; pass {screenshot: true} for a final screenshot');
          }
          const wantScreenshot = options.screenshot === true || options.include_screenshot === true;
          for (const item of targets) validateClickManyTargetShape(item);
          const MAX_BATCH = 20;
          const chunk = targets.slice(0, MAX_BATCH);
          const isFinalChunk = targets.length <= MAX_BATCH;
          const nextView = await send('run_actions', () => {
            const actions = chunk.map(buildClickManyAction);
            const batchArgs = {actions};
            if (isFinalChunk && wantScreenshot) {
              batchArgs.read = {pid, window_id, include_screenshot: true};
            }
            return batchArgs;
          });
          if (isFinalChunk) return nextView;
          return nextView.clickMany(targets.slice(MAX_BATCH), opts);
        };
        const buildPointerArgs = (roleOrIdx, nameOrOpts, maybeOpts, allowVisual = true) => {
          if (isRoleNameTuple(roleOrIdx)) {
            maybeOpts = nameOrOpts;
            nameOrOpts = roleOrIdx[1];
            roleOrIdx = roleOrIdx[0];
          }
          const coords = parseCoordTarget(roleOrIdx);
          const byDirect = !coords && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx)) && (nameOrOpts === undefined || typeof nameOrOpts === 'object');
          const optSource = coords
            ? ((nameOrOpts && typeof nameOrOpts === 'object' && !Array.isArray(nameOrOpts))
              ? nameOrOpts
              : (roleOrIdx && typeof roleOrIdx === 'object' && !Array.isArray(roleOrIdx) ? roleOrIdx : {}))
            : ((byDirect ? nameOrOpts : maybeOpts) || {});
          const {visual, delivery_mode} = optSource || {};
          if (visual !== undefined) {
            if (!allowVisual) throw new Error('visual mode is only supported on click');
            if (visual !== 'always' && visual !== 'if_changed')
              throw new Error('Unsupported window visual mode; use always or if_changed');
          }
          if (delivery_mode !== undefined && delivery_mode !== 'background' && delivery_mode !== 'foreground')
            throw new Error('Unsupported window delivery_mode; use background or foreground');
          const args = coords
            ? {pid, window_id, x: coords.x, y: coords.y}
            : {pid, window_id, element_token: byDirect
                ? resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, undefined, parsed.unchangedFrom)
                : resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrOpts, parsed.unchangedFrom)};
          if (visual !== undefined) args.visual = visual;
          if (delivery_mode !== undefined) args.delivery_mode = delivery_mode;
          return args;
        };
        const doubleClick = (roleOrIdx, nameOrOpts, maybeOpts) => send('double_click', () => buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts, false));
        const rightClick = (roleOrIdx, nameOrOpts, maybeOpts) => send('right_click', () => buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts, false));
        const viewObserve = obsOpts => observe({
          ...(obsOpts && typeof obsOpts === 'object' ? obsOpts : {}),
          compact: (obsOpts && typeof obsOpts === 'object' && typeof obsOpts.compact === 'boolean') ? obsOpts.compact : wantCompact,
        });
        const viewInvokeMenu = (pathOrObj, ...rest) => {
          if (platform !== 'darwin') {
            return Promise.reject(new Error('invokeMenu is only supported on macOS; use v.hotkey(...) or v.click(...) instead'));
          }
          return dispatchWindowCall('invoke_menu', () => ({
            pid,
            window_id,
            path: normalizeMenuPath(pathOrObj, rest),
          }), wantCompact);
        };
        const fullWindow = fullOpts => observe({
          ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}),
          full: true,
          compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false,
        });
        const viewObj = Object.freeze({
          ...result,
          pid,
          window_id,
          windowId: window_id,
          text,
          observe: viewObserve,
          full: fullWindow,
          screenshot,
          capture: screenshot,
          bringToFront: viewBringToFront,
          bring_to_front: viewBringToFront,
          raiseToFront: viewBringToFront,
          invokeMenu: viewInvokeMenu,
          invoke_menu: viewInvokeMenu,
          click: (roleOrIdx, nameOrOpts, maybeOpts) => {
            if (parsed.linuxNative && !parseCoordTarget(roleOrIdx)) {
              return send('click_element', () => {
                const args = buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts);
                const tok = String(args.element_token || '');
                const idx = Number(tok.slice(tok.indexOf(':') + 1));
                return {element: idx};
              });
            }
            return send('click', () => buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts));
          },
          clickAt: (x, y, maybeOpts) => {
            if (platform === 'linux') {
              return Promise.reject(new Error('Window-relative clickAt(x, y) is not supported on Linux desktop views because Linux pointer coordinates are screen-relative; use v.click(role, name), v.click(index), or ui.computer.click({x, y}) with full-screen coordinates'));
            }
            return viewObj.click({x, y}, maybeOpts);
          },
          doubleClick,
          double_click: doubleClick,
          rightClick,
          right_click: rightClick,
          clickMany,
          type: (roleOrIdx, nameOrValue, maybeValue) => {
            if (nameOrValue === undefined && maybeValue === undefined && typeof roleOrIdx === 'string') {
              return sendKey('type_text', () => ({pid, window_id, text: roleOrIdx}));
            }
            const typeIntoTarget = async (token, rawText) => {
              if (parsed.linuxNative) {
                if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
                const idx = Number(token.slice(token.indexOf(':') + 1));
                invalidateDeliveredCache();
                await c.click_element({element: idx});
                const typedResult = await c.type_text({pid, window_id, text: String(rawText)});
                return hydrateView(typedResult, revisions.computer, null, true, true, false, wantCompact);
              }
              return send('type_text', () => ({pid, window_id, element_token: token, text: String(rawText)}));
            };
            if (
              maybeValue === undefined &&
              roleOrIdx &&
              typeof roleOrIdx === 'object' &&
              !Array.isArray(roleOrIdx) &&
              typeof roleOrIdx.element_token === 'string'
            ) {
              assertBoundWindowTarget(roleOrIdx);
              const rawText = nameOrValue !== undefined ? nameOrValue : roleOrIdx.text;
              if (rawText === undefined) return Promise.reject(new Error('type requires text'));
              try {
                return typeIntoTarget(resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx.element_token, undefined, parsed.unchangedFrom), rawText);
              } catch (err) {
                return Promise.reject(err);
              }
            }
            if (
              maybeValue === undefined &&
              roleOrIdx &&
              typeof roleOrIdx === 'object' &&
              !Array.isArray(roleOrIdx) &&
              typeof roleOrIdx.role !== 'string'
            ) {
              const hasWindowFields = 'pid' in roleOrIdx || 'window_id' in roleOrIdx || 'windowId' in roleOrIdx;
              if (nameOrValue === undefined && typeof roleOrIdx.text === 'string') {
                return sendKey('type_text', () => {
                  assertBoundWindowTarget(roleOrIdx);
                  return {pid, window_id, text: roleOrIdx.text};
                });
              }
              if (hasWindowFields) {
                return sendKey('type_text', () => {
                  if (nameOrValue === undefined) throw new Error('type requires text');
                  assertBoundWindowTarget(roleOrIdx);
                  return {pid, window_id, text: String(nameOrValue)};
                });
              }
            }
            try {
              let token;
              let rawText;
              if (isRoleNameTuple(roleOrIdx) && maybeValue === undefined) {
                if (nameOrValue === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx[0], roleOrIdx[1], parsed.unchangedFrom);
                rawText = nameOrValue;
              } else if (maybeValue === undefined && roleOrIdx && typeof roleOrIdx === 'object' && !Array.isArray(roleOrIdx) && typeof roleOrIdx.role === 'string') {
                assertBoundWindowTarget(roleOrIdx);
                rawText = nameOrValue !== undefined ? nameOrValue : roleOrIdx.text;
                if (rawText === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx.role, roleOrIdx.name, parsed.unchangedFrom);
              } else if (maybeValue === undefined && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx))) {
                if (nameOrValue === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, undefined, parsed.unchangedFrom);
                rawText = nameOrValue;
              } else {
                if (maybeValue === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrValue, parsed.unchangedFrom);
                rawText = maybeValue;
              }
              return typeIntoTarget(token, rawText);
            } catch (err) {
              return Promise.reject(err);
            }
          },
          setValue: (roleOrIdx, nameOrValue, maybeValue) => send('set_value', () => {
            let token;
            let val;
            if (isRoleNameTuple(roleOrIdx) && maybeValue === undefined) {
              token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx[0], roleOrIdx[1], parsed.unchangedFrom);
              val = nameOrValue;
            } else if (maybeValue === undefined && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx))) {
              token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, undefined, parsed.unchangedFrom);
              val = nameOrValue;
            } else {
              token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrValue, parsed.unchangedFrom);
              val = maybeValue;
            }
            if (parsed.linuxNative) {
              const idx = Number(token.slice(token.indexOf(':') + 1));
              return {element: idx, value: String(val ?? '')};
            }
            return {pid, window_id, element_token: token, value: val};
          }),
          paste: async text => {
            const payload = String(text);
            if (parsed.linuxNative) {
              invalidateDeliveredCache();
              const typedResult = await c.type_text({pid, window_id, text: payload});
              return hydrateView(typedResult, revisions.computer, null, true, true, false, wantCompact);
            }
            let previous = null;
            let canPreserveClipboard = false;
            try {
              const prior = await c.clipboard_read({});
              const sc = prior && typeof prior.structuredContent === 'object' ? prior.structuredContent : null;
              // Only use clipboard_write + paste hotkey when clipboard_read
              // confirms plain text (or an explicitly empty clipboard with
              // is_text: true or types: []) that we can faithfully restore;
              // otherwise fall back to type_text so non-text (image/file)
              // clipboards are never clobbered.
              if (
                sc &&
                typeof sc.text === 'string' &&
                sc.has_image !== true &&
                sc.is_text !== false &&
                (sc.text.length > 0 || sc.is_text === true || (Array.isArray(sc.types) && sc.types.length === 0))
              ) {
                previous = sc.text;
                canPreserveClipboard = true;
              }
            } catch {
              canPreserveClipboard = false;
            }
            invalidateDeliveredCache();
            if (!canPreserveClipboard) {
              const typedOutcome = await callKeyWithSheetFallback('type_text', {pid, window_id, text: payload});
              return hydrateView(typedOutcome.res, typedOutcome.revision, null, true, true, false, wantCompact);
            }
            let pastedOutcome;
            let restoreCalls = 0;
            try {
              await c.clipboard_write({text: payload});
              pastedOutcome = await callKeyWithSheetFallback('hotkey', {pid, window_id, keys: [pasteModifier, 'v']});
            } finally {
              if (previous !== null) {
                try {
                  restoreCalls++;
                  const current = await c.clipboard_read({});
                  if (current?.structuredContent?.text === payload) {
                    restoreCalls++;
                    await c.clipboard_write({text: previous});
                  }
                } catch {}
              }
            }
            const effectiveRev = revisions.computer === pastedOutcome.revision + restoreCalls
              ? revisions.computer
              : pastedOutcome.revision;
            return hydrateView(pastedOutcome.res, effectiveRev, null, true, true, false, wantCompact);
          },
          press: (keyOrObj, ...rest) => {
            if (
              rest.length >= 1 &&
              !Array.isArray(rest[0]) &&
              (typeof keyOrObj === 'number' ||
                isExplicitWindowToken(keyOrObj) ||
                (typeof keyOrObj === 'string' && /^\\d+$/.test(keyOrObj) && rest[0] && typeof rest[0] === 'object' && (typeof rest[0].key === 'string' || Array.isArray(rest[0].keys))) ||
                (keyOrObj && typeof keyOrObj === 'object' && !Array.isArray(keyOrObj) && keyOrObj.key === undefined && keyOrObj.keys === undefined))
            ) {
              assertBoundWindowTarget(keyOrObj);
              keyOrObj = rest.shift();
            }
            const invalidKeyErr = () => new Error("press requires a key string like v.press('return') or v.press('" + pasteModifier + "+a')");
            if (typeof keyOrObj === 'string' && rest.length === 1 && rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0])) {
              keyOrObj = {...rest[0], key: keyOrObj};
              rest = [];
            }
            if (keyOrObj && typeof keyOrObj === 'object' && !Array.isArray(keyOrObj)) {
              assertBoundWindowTarget(keyOrObj);
              const repeatCount = parseRepeatCount(keyOrObj.n !== undefined ? keyOrObj.n : keyOrObj.repeat);
              if (Array.isArray(keyOrObj.keys)) {
                const keys = normalizeDesktopChord(keyOrObj.keys);
                if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
                return runRepeatedKey('hotkey', {pid, window_id, keys}, repeatCount);
              }
              if (typeof keyOrObj.key !== 'string' || (keyOrObj.key !== ' ' && !keyOrObj.key.trim())) {
                throw invalidKeyErr();
              }
              const parts = keyOrObj.key === ' ' ? ['space'] : splitKeyCombo(keyOrObj.key);
              const mods = Array.isArray(keyOrObj.modifiers) ? keyOrObj.modifiers.filter(m => typeof m === 'string' && m.trim()) : [];
              if (parts.length >= 2) {
                const keys = normalizeDesktopChord([...mods, ...parts]);
                if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
                return runRepeatedKey('hotkey', {pid, window_id, keys}, repeatCount);
              }
              if (mods.length > 0) {
                const normMods = normalizeDesktopChord(mods);
                const normKey = normalizeDesktopKey(parts[0], true);
                if (!normKey || normMods.some(m => !m)) throw invalidKeyErr();
                return runRepeatedKey('press_key', {pid, window_id, key: normKey, modifiers: normMods}, repeatCount);
              }
              const normKey = normalizeDesktopKey(parts[0], false);
              if (!normKey) throw invalidKeyErr();
              return runRepeatedKey('press_key', {pid, window_id, key: normKey}, repeatCount);
            }
            if (rest.length === 1 && Array.isArray(rest[0])) {
              if (typeof keyOrObj !== 'string') throw invalidKeyErr();
              const normKey = normalizeDesktopKey(keyOrObj, true);
              const normMods = normalizeDesktopChord(rest[0]);
              if (!normKey || normMods.some(m => !m)) throw invalidKeyErr();
              return sendKey('press_key', () => ({pid, window_id, key: normKey, modifiers: normMods}));
            }
            if (rest.length >= 1 && typeof keyOrObj === 'string' && rest.every(x => typeof x === 'string')) {
              const keys = normalizeDesktopChord([keyOrObj, ...rest]);
              if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
              return sendKey('hotkey', () => ({pid, window_id, keys}));
            }
            if (typeof keyOrObj !== 'string') throw invalidKeyErr();
            if (keyOrObj.includes('+')) {
              const parts = splitKeyCombo(keyOrObj);
              if (parts.length >= 2) {
                const keys = normalizeDesktopChord(parts);
                if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
                return sendKey('hotkey', () => ({pid, window_id, keys}));
              }
            }
            const normKey = normalizeDesktopKey(keyOrObj, false);
            if (!normKey) throw invalidKeyErr();
            return sendKey('press_key', () => ({pid, window_id, key: normKey}));
          },
          hotkey: (...args) => sendKey('hotkey', () => ({
            pid,
            window_id,
            keys: parseDesktopHotkeyKeys(args, assertBoundWindowTarget),
          })),
          scroll: (dirOrOpts = 'down', amt = 5) => dispatchWindowCall('scroll', () => {
            if (dirOrOpts && typeof dirOrOpts === 'object') assertBoundWindowTarget(dirOrOpts);
            const { direction, amount, element_token } = parseScrollArgs(dirOrOpts, amt);
            if (parsed.linuxNative) {
              return {direction, steps: amount};
            }
            const args = {pid, window_id, direction, amount};
            if (element_token) args.element_token = element_token;
            return args;
          }, wantCompact),
          waitFor: (target, opts) => runWaitFor(viewObj, viewObserve, target, opts, 'desktop', ui, () => {
            if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          }, true),
          wait_for: (target, opts) => runWaitFor(viewObj, viewObserve, target, opts, 'desktop', ui, () => {
            if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          }, true),
        });
        const hasTreeText = Boolean(state);
        const parsedHasRows = parsed.hasRows !== undefined ? Boolean(parsed.hasRows) : Boolean(parsed.rows && parsed.rows.size > 0);
        const resolveParsedRows = typeof parsed.getRows === 'function' ? parsed.getRows : () => parsed.rows;
        const emptyTree = Boolean(state && isEmptyDesktopTree(state.text, parsedHasRows));
        wmSet(viewParsedInfo, viewObj, {
          hasRows: parsedHasRows,
          get rows() { return resolveParsedRows(); },
          reindexed: Boolean(parsed.reindexed),
          linuxNative: Boolean(parsed.linuxNative),
          unchangedFrom: parsed.unchangedFrom,
          fullText: parsed.fullText ? (parsed.fullText + notesSuffix) : text,
          revision: activeRevision,
          hasTreeText,
          emptyTree,
        });
        if (text !== wireText && parsed.priorDelivered === true) {
          wmSet(viewWireText, viewObj, { text: wireText, partText: state ? state.text : wireText, rawPartText: state ? state.text : '' });
        } else if (wantCompact) {
          if (!parsed.expandedText && wmHas(rawReplyCompact, result)) {
            const info = wmGet(rawReplyCompact, result);
            wmSet(viewCompactWire, viewObj, {
              text: info.partText + notesSuffix,
              partText: info.partText,
              rawPartText: info.rawPartText,
            });
          } else if (parsed.expandedText && parsed.compactExpandedText) {
            wmSet(viewCompactWire, viewObj, {
              text: parsed.compactExpandedText + notesSuffix,
              partText: parsed.compactExpandedText,
              rawPartText: state ? state.text : '',
            });
          }
        }
        return viewObj;
      };
      const unread = () => { throw new Error('Read the window first: let v = await ui.window(pid, window_id).observe()'); };
      const dispatchCoordClick = (x, y, maybeOpts) => {
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || typeof y !== 'number' || !Number.isFinite(y) || y < 0) {
          return Promise.reject(new Error('click({x, y}) requires finite non-negative numbers x and y'));
        }
        const optSource = maybeOpts && typeof maybeOpts === 'object' && !Array.isArray(maybeOpts) ? maybeOpts : {};
        const {visual, delivery_mode} = optSource;
        if (visual !== undefined && visual !== 'always' && visual !== 'if_changed') {
          return Promise.reject(new Error('Unsupported window visual mode; use always or if_changed'));
        }
        if (delivery_mode !== undefined && delivery_mode !== 'background' && delivery_mode !== 'foreground') {
          return Promise.reject(new Error('Unsupported window delivery_mode; use background or foreground'));
        }
        return dispatchWindowCall('click', () => {
          const args = {pid, window_id, x, y};
          if (visual !== undefined) args.visual = visual;
          if (delivery_mode !== undefined) args.delivery_mode = delivery_mode;
          return args;
        });
      };
      const winHandle = Object.freeze({
        pid,
        window_id,
        windowId: window_id,
        observe,
        full: fullOpts => observe({ ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}), full: true, compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false }),
        waitFor: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false, wait_poll: true }), observe, target, opts, 'desktop', ui, null, true); },
        wait_for: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false, wait_poll: true }), observe, target, opts, 'desktop', ui, null, true); },
        screenshot,
        capture: screenshot,
        bringToFront,
        bring_to_front: bringToFront,
        raiseToFront: bringToFront,
        invokeMenu,
        invoke_menu: invokeMenu,
        get text() { return unread(); },
        get click() { return unread(); },
        get clickAt() { return unread(); },
        get doubleClick() { return unread(); },
        get double_click() { return unread(); },
        get rightClick() { return unread(); },
        get right_click() { return unread(); },
        get clickMany() { return unread(); },
        get type() { return unread(); },
        get setValue() { return unread(); },
        get paste() { return unread(); },
        get press() { return unread(); },
        get hotkey() { return unread(); },
      });
      windowCoordClickDispatch.set(winHandle, dispatchCoordClick);
      return winHandle;
    },
    async app(nameOrBundle, opts) {
      if (typeof nameOrBundle !== 'string' || !nameOrBundle.trim()) {
        throw new Error('ui.app requires a non-empty app name or bundle_id');
      }
      const ui = this;
      const target = nameOrBundle.trim();
      const targetLower = target.toLowerCase();
      const options = opts && typeof opts === 'object' ? opts : {};
      const isBundleId = /^[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+){2,}$/.test(target);
      const hasWindowSnapshot = (res, wid) => {
        if (!res || !Array.isArray(res.content) || !(wid > 0)) return false;
        const head = 'window_id=' + wid + ' ';
        return res.content.some(part => part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(head) && /\\bsnapshot_id=s[0-9a-f]+\\b/.test(part.text));
      };
      const windowArea = w => {
        const b = w && typeof w.bounds === 'object' && w.bounds ? w.bounds : null;
        const width = Number(b?.width ?? b?.w ?? 0);
        const height = Number(b?.height ?? b?.h ?? 0);
        return width > 0 && height > 0 ? width * height : 0;
      };
      const isTinyWindow = w => {
        const b = w && typeof w.bounds === 'object' && w.bounds ? w.bounds : null;
        if (!b) return false;
        const width = Number(b.width ?? b.w ?? 0);
        const height = Number(b.height ?? b.h ?? 0);
        return (width > 0 || height > 0) && (width <= 40 || height <= 40);
      };
      const windowVisibilityScore = w => {
        if (!w || typeof w !== 'object') return 0;
        if (w.is_on_screen !== false && w.on_screen !== false) return 2;
        if (w.on_current_space === false && w.minimized !== true) return 1;
        return 0;
      };
      const sortBestWindow = list => {
        if (!Array.isArray(list) || !list.length) return null;
        const sorted = [...list].sort((a, b) => {
          const aVis = windowVisibilityScore(a);
          const bVis = windowVisibilityScore(b);
          if (aVis !== bVis) return bVis - aVis;
          const aTiny = isTinyWindow(a) ? 1 : 0;
          const bTiny = isTinyWindow(b) ? 1 : 0;
          if (aTiny !== bTiny) return aTiny - bTiny;
          const aElevated = (Number(a.layer) || 0) > 0 ? 1 : 0;
          const bElevated = (Number(b.layer) || 0) > 0 ? 1 : 0;
          if (aElevated !== bElevated) return aElevated - bElevated;
          const aPlaceholder = String(a.title || '').trim() === 'Window' && windowArea(a) > 0 && windowArea(a) < 10000 ? 1 : 0;
          const bPlaceholder = String(b.title || '').trim() === 'Window' && windowArea(b) > 0 && windowArea(b) < 10000 ? 1 : 0;
          if (aPlaceholder !== bPlaceholder) return aPlaceholder - bPlaceholder;
          return (Number(b.z_index) || 0) - (Number(a.z_index) || 0);
        });
        return sorted[0] || null;
      };
      const genericWrapperHosts = new Set([
        'applicationframehost',
        'powershell',
        'pwsh',
        'python',
        'python3',
        'pythonw',
        'javaw',
        'java',
        'wscript',
        'cscript',
        'mshta',
      ]);
      const normalizeAppName = value => String(value || '').trim().toLowerCase().replace(/\\.(?:app|exe)$/i, '').replace(/[\\s_-]+/g, '');
      const targetNorm = normalizeAppName(target);
      const matchAppWindow = list => {
        if (!Array.isArray(list)) return null;
        const exact = list.filter(w => {
          const appName = String(w.app_name || '').trim().toLowerCase();
          if (!appName) return false;
          return appName === targetLower || (targetNorm.length >= 2 && normalizeAppName(appName) === targetNorm);
        });
        if (exact.length) return sortBestWindow(exact);
        const partial = list.filter(w => {
          const appName = String(w.app_name || '').trim().toLowerCase();
          if (!appName) return false;
          if (appName.includes(targetLower)) return true;
          return targetNorm.length >= 2 && normalizeAppName(appName).includes(targetNorm);
        });
        if (partial.length) return sortBestWindow(partial);
        // Only fall back to window titles when app_name misses:
        // - Exact title match on all OSes (never hijacks e.g. VS Code "notes.md — repo").
        // - Trailing " - <app>" / " — <app>" title segment match on non-Darwin for
        //   localized Windows/Linux app titles (e.g. "file.png - Paint").
        // - Substring title match on non-Darwin ONLY for generic wrapper hosts
        //   (e.g. WinForms powershell.exe, UWP ApplicationFrameHost, GTK python3).
        const titleExact = list.filter(w => {
          const title = String(w.title || '').trim().toLowerCase();
          if (!title) return false;
          return title === targetLower || (targetNorm.length >= 2 && normalizeAppName(title) === targetNorm);
        });
        if (titleExact.length) return sortBestWindow(titleExact);
        const titleSuffixExcludedApps = new Set([
          'chrome', 'googlechrome', 'msedge', 'chromium', 'chromiumbrowser', 'firefox', 'brave', 'vivaldi', 'opera', 'safari', 'arc', 'helium',
          'windowsterminal', 'cmd', 'conhost', 'powershell', 'pwsh',
          'gnometerminal', 'gnometerminalserver', 'konsole', 'alacritty', 'kitty', 'wezterm', 'xterm', 'xfce4terminal', 'tilix', 'terminator', 'foot', 'urxvt', 'st',
          'code', 'codeinsiders', 'cursor', 'windsurf', 'codium', 'vscodium', 'idea64', 'pycharm64', 'webstorm64', 'goland64', 'clion64', 'rider64',
          'explorer', 'nautilus', 'thunar', 'dolphin',
        ]);
        if (!isDarwin) {
          if (targetNorm.length >= 2) {
            const titleSuffix = list.filter(w => {
              if (titleSuffixExcludedApps.has(normalizeAppName(w.app_name))) return false;
              const title = String(w.title || '').trim().toLowerCase();
              if (!title) return false;
              const sep = /\\s+[-\\u2013\\u2014]\\s+/g;
              let lastEnd = -1;
              for (let m; (m = sep.exec(title)) !== null;) lastEnd = m.index + m[0].length;
              if (lastEnd < 0 || lastEnd >= title.length) return false;
              const suffix = title.slice(lastEnd).trim();
              if (!suffix) return false;
              return suffix === targetLower || normalizeAppName(suffix) === targetNorm;
            });
            if (titleSuffix.length) return sortBestWindow(titleSuffix);
          }
          const titlePartial = list.filter(w => {
            if (!genericWrapperHosts.has(normalizeAppName(w.app_name))) return false;
            const title = String(w.title || '').trim().toLowerCase();
            if (!title) return false;
            if (title.includes(targetLower)) return true;
            return targetNorm.length >= 2 && normalizeAppName(title).includes(targetNorm);
          });
          if (titlePartial.length) return sortBestWindow(titlePartial);
        }
        return null;
      };
      let pid = 0;
      let currentWindowId = 0;
      let modalWindowId = 0;
      let pendingModalWindowId = 0;
      let windowResolvedFresh = false;
      let fromCache = false;
      const hasUrls = Array.isArray(options.urls) && options.urls.length > 0;
      const saveAppCache = () => {
        if (!hasUrls && pid > 0 && currentWindowId > 0) {
          appHandleCache.set(targetLower, {pid, windowId: currentWindowId, modalWindowId, pendingModalWindowId});
        }
      };
      const discoverApp = async () => {
        pid = 0;
        currentWindowId = 0;
        modalWindowId = 0;
        pendingModalWindowId = 0;
        if (!hasUrls && !isBundleId) {
          let listed = await c.list_windows({app: target});
          let found = sortBestWindow(listed?.structuredContent?.windows);
          if (!found) {
            listed = await c.list_windows({});
            found = matchAppWindow(listed?.structuredContent?.windows);
          }
          if (found && Number.isSafeInteger(found.pid) && found.pid > 0) {
            pid = found.pid;
            currentWindowId = Number(found.window_id) || 0;
            const detected = extractModalWindowId(listed);
            if (detected > 0) {
              modalWindowId = detected;
              if (detected !== currentWindowId) pendingModalWindowId = detected;
            }
          }
        }
        if (!pid) {
          let launched;
          if (platform === 'linux' && !hasUrls && !isBundleId) {
            const opened = await c.open_application({application: target});
            let openMeta = opened?.structuredContent && typeof opened.structuredContent === 'object' ? opened.structuredContent : null;
            if (!openMeta || !(Number.isSafeInteger(openMeta.pid) && openMeta.pid > 0)) {
              const firstText = Array.isArray(opened?.content) ? opened.content.find(p => p && p.type === 'text' && typeof p.text === 'string')?.text : '';
              if (firstText && firstText.trim().startsWith('{')) {
                try { openMeta = parse(firstText); } catch {}
              }
            }
            if (openMeta && Number.isSafeInteger(openMeta.pid) && openMeta.pid > 0) {
              pid = openMeta.pid;
              currentWindowId = Number(openMeta.window_id) || 0;
            }
            if (!pid) {
              const listed = await c.list_windows({});
              const found = matchAppWindow(listed?.structuredContent?.windows);
              if (found && Number.isSafeInteger(found.pid) && found.pid > 0) {
                pid = found.pid;
                currentWindowId = Number(found.window_id) || 0;
              }
            }
          } else {
            const launchArgs = isBundleId ? {bundle_id: target} : {name: target};
            if (hasUrls) launchArgs.urls = options.urls;
            launched = await c.launch_app(launchArgs);
          }
          const sc = launched?.structuredContent;
          if (!pid && sc && Number.isSafeInteger(sc.pid) && sc.pid > 0) {
            pid = sc.pid;
            const win = sortBestWindow(sc.windows);
            currentWindowId = Number(win?.window_id) || 0;
          }
          if (!pid) throw new Error('Could not resolve running pid for app ' + stringify(target));
        }
        windowResolvedFresh = currentWindowId > 0;
        fromCache = false;
        saveAppCache();
      };
      if (hasUrls) {
        appHandleCache.delete(targetLower);
      }
      const cachedHandle = !hasUrls ? appHandleCache.get(targetLower) : null;
      if (cachedHandle && Number.isSafeInteger(cachedHandle.pid) && cachedHandle.pid > 0 && Number.isSafeInteger(cachedHandle.windowId) && cachedHandle.windowId > 0) {
        pid = cachedHandle.pid;
        currentWindowId = cachedHandle.windowId;
        modalWindowId = Number(cachedHandle.modalWindowId) || 0;
        pendingModalWindowId = Number(cachedHandle.pendingModalWindowId) || 0;
        windowResolvedFresh = true;
        fromCache = true;
      } else {
        await discoverApp();
      }
      let lastView = null;
      let lastRevision = -1;
      let coordObservation = null;
      const resolveWindow = async (preferredWindowId) => {
        if (Number.isSafeInteger(preferredWindowId) && preferredWindowId > 0) {
          currentWindowId = preferredWindowId;
          pendingModalWindowId = 0;
          windowResolvedFresh = false;
          saveAppCache();
          return currentWindowId;
        }
        if (pendingModalWindowId > 0) {
          currentWindowId = pendingModalWindowId;
          pendingModalWindowId = 0;
          windowResolvedFresh = false;
          saveAppCache();
          return currentWindowId;
        }
        if (windowResolvedFresh && currentWindowId > 0) {
          windowResolvedFresh = false;
          return currentWindowId;
        }
        const listed = await c.list_windows({pid});
        const detectedModal = extractModalWindowId(listed);
        if (detectedModal > 0) {
          modalWindowId = detectedModal;
          pendingModalWindowId = 0;
          currentWindowId = detectedModal;
          saveAppCache();
          return currentWindowId;
        }
        modalWindowId = 0;
        pendingModalWindowId = 0;
        const win = sortBestWindow(listed?.structuredContent?.windows);
        if (win && Number(win.window_id) > 0) {
          currentWindowId = Number(win.window_id);
          saveAppCache();
          return currentWindowId;
        }
        currentWindowId = 0;
        appHandleCache.delete(targetLower);
        const noWinErr = new Error('No visible window found for app ' + stringify(target) + ' (pid ' + pid + ')');
        noWinErr.__noVisibleWindow = true;
        throw noWinErr;
      };
      const runWithAppWindow = async (explicitWid, fn) => {
        const hasExplicitWid = Number.isSafeInteger(explicitWid) && explicitWid > 0;
        const usedFastPath = !hasExplicitWid && (pendingModalWindowId > 0 || windowResolvedFresh || fromCache);
        const wasCached = !hasExplicitWid && fromCache;
        let checkCachedOffscreen = wasCached;
        let wid = await resolveWindow(explicitWid);
        let res;
        try {
          res = await fn(pid, wid);
        } catch (error) {
          if (!shouldAttachAutoContext(error)) throw error;
          if (wasCached) {
            checkCachedOffscreen = false;
            appHandleCache.delete(targetLower);
            await discoverApp();
            wid = await resolveWindow(0);
            res = await fn(pid, wid);
          } else if (!hasExplicitWid && ((modalWindowId > 0 && wid === modalWindowId) || usedFastPath)) {
            if (modalWindowId > 0 && wid === modalWindowId) {
              modalWindowId = 0;
              pendingModalWindowId = 0;
            }
            windowResolvedFresh = false;
            wid = await resolveWindow(0);
            res = await fn(pid, wid);
          } else {
            throw error;
          }
        }
        fromCache = false;
        if (checkCachedOffscreen && (res?._meta?.window_offscreen === true || res?._meta?.window_other_space === true || res?._meta?.window_closed === true)) {
          appHandleCache.delete(targetLower);
          let listed = null;
          try {
            listed = await c.list_windows({pid});
          } catch (listErr) {
            if (!shouldAttachAutoContext(listErr)) throw listErr;
          }
          let switched = false;
          if (listed) {
            const detectedModal = extractModalWindowId(listed);
            const freshWin = sortBestWindow(listed?.structuredContent?.windows);
            const minVisScore = res?._meta?.window_other_space === true ? 2 : 1;
            const nextWid = detectedModal > 0
              ? detectedModal
              : (freshWin && windowVisibilityScore(freshWin) >= minVisScore ? Number(freshWin.window_id) || 0 : 0);
            if (nextWid > 0 && nextWid !== wid) {
              const prevModal = modalWindowId;
              const prevPending = pendingModalWindowId;
              const prevCur = currentWindowId;
              if (detectedModal > 0) {
                modalWindowId = detectedModal;
                pendingModalWindowId = 0;
              } else {
                modalWindowId = 0;
                pendingModalWindowId = 0;
              }
              currentWindowId = nextWid;
              try {
                res = await fn(pid, nextWid);
                wid = nextWid;
                switched = true;
              } catch (retryErr) {
                if (!shouldAttachAutoContext(retryErr)) throw retryErr;
                modalWindowId = prevModal;
                pendingModalWindowId = prevPending;
                currentWindowId = prevCur;
              }
            }
          }
          if (!switched && res?._meta?.window_closed !== true) {
            // list_windows incremented revisions.computer (even if it threw a
            // non-fatal error or found no replacement); re-run so returned view
            // stays at the current revision.
            res = await fn(pid, wid);
          }
        } else if (
          !hasExplicitWid &&
          isDarwin &&
          (res?._meta?.degraded_reason === 'ax_window_unresolved' || res?.structuredContent?.degraded_reason === 'ax_window_unresolved') &&
          res?._meta?.window_other_space !== true &&
          res?._meta?.window_offscreen !== true &&
          res?._meta?.window_closed !== true
        ) {
          const initialRev = revisions.computer;
          let listed = null;
          try {
            listed = await c.list_windows({pid});
          } catch (listErr) {
            if (!shouldAttachAutoContext(listErr)) throw listErr;
          }
          const sheetHosts = [];
          if (listed) {
            const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
            const candidates = wins
              .filter(w => w && w.is_on_screen !== false && Number(w.layer || 0) === 0 && Number(w.window_id) > 0 && Number(w.window_id) !== wid);
            for (const cand of candidates) {
              const candWid = Number(cand.window_id);
              try {
                const candRes = await fn(pid, candWid);
                const candDegraded = candRes?._meta?.degraded_reason || candRes?.structuredContent?.degraded_reason || '';
                if (candDegraded) continue;
                const candRows = viewParsedInfo.get(candRes)?.rows;
                if (hasAttachedMacSheetRows(candRows)) {
                  sheetHosts.push({ wid: candWid, res: candRes });
                  if (sheetHosts.length > 1) break;
                }
              } catch (candErr) {
                if (!shouldAttachAutoContext(candErr)) throw candErr;
              }
            }
          }
          if (sheetHosts.length === 1) {
            const match = sheetHosts[0];
            if (modalWindowId === wid) {
              modalWindowId = 0;
              pendingModalWindowId = 0;
            }
            currentWindowId = match.wid;
            wid = match.wid;
            if (viewParsedInfo.get(match.res)?.revision !== undefined && viewParsedInfo.get(match.res).revision !== revisions.computer) {
              res = await fn(pid, match.wid);
            } else {
              res = match.res;
            }
          } else if (revisions.computer !== initialRev) {
            res = await fn(pid, wid);
          }
        }
        const nextModal = extractModalWindowId(res);
        if (!hasExplicitWid && usedFastPath && nextModal > 0 && nextModal !== wid) {
          modalWindowId = nextModal;
          pendingModalWindowId = 0;
          currentWindowId = nextModal;
          try {
            res = await fn(pid, nextModal);
          } catch (modalErr) {
            if (!shouldAttachAutoContext(modalErr)) throw modalErr;
            modalWindowId = 0;
            currentWindowId = wid;
            // Re-run on main window so any returned view revision matches revisions.computer.
            res = await fn(pid, wid);
          }
        } else if (nextModal > 0 && nextModal !== wid) {
          modalWindowId = nextModal;
          pendingModalWindowId = nextModal;
        }
        if (res?._meta?.window_offscreen === true || res?._meta?.window_closed === true) {
          appHandleCache.delete(targetLower);
        } else {
          saveAppCache();
        }
        return res;
      };
      const observe = async (observeOpts) => {
        const optsObj = normalizeObserveExtra(observeOpts);
        delete optsObj.wait_poll;
        const explicitWid = optsObj.window_id;
        delete optsObj.window_id;
        const autoSwitchSpace = optsObj.autoSwitchSpace !== false;
        delete optsObj.autoSwitchSpace;
        lastView = await runWithAppWindow(explicitWid, (p, w) => ui.window(p, w).observe(optsObj));
        const observedWid = Number(lastView?.window_id) || currentWindowId;
        if (
          isDarwin &&
          autoSwitchSpace &&
          optsObj.include_accessibility_tree !== false &&
          lastView?._meta?.window_other_space === true &&
          lastView?._meta?.window_ax_unresolved === true &&
          lastView?._meta?.window_auto_surface === true &&
          pid > 0 &&
          observedWid > 0
        ) {
          try {
            await c.bring_to_front({pid, window_id: observedWid, respect_user_focus: true});
          } catch (switchErr) {
            if (!shouldAttachAutoContext(switchErr) || errorText(switchErr).includes('COMPUTER_USER_TOOK_OVER')) {
              throw switchErr;
            }
          }
          // Even when bring_to_front returns a non-fatal verification error (such as
          // bring_to_front_exact_window_unverified because a modal dialog on Space 2
          // is in front of observedWid), re-observe through runWithAppWindow so the
          // Space-2 modal is detected and pivoted to with a fresh revision.
          currentWindowId = observedWid;
          windowResolvedFresh = true;
          lastView = await runWithAppWindow(explicitWid, (p, w) => ui.window(p, w).observe({...optsObj, full: true}));
        }
        lastRevision = revisions.computer;
        const finalObservedWid = Number(lastView?.window_id) || currentWindowId;
        if (finalObservedWid > 0 && lastView?._meta?.window_closed !== true) {
          coordObservation = {
            windowId: finalObservedWid,
            revision: lastRevision,
            explicit: Number.isSafeInteger(explicitWid) && explicitWid > 0,
          };
        } else {
          coordObservation = null;
        }
        return lastView;
      };
      const ensureView = async () => {
        if (lastView && lastRevision === revisions.computer && pendingModalWindowId === 0 && (modalWindowId === 0 || modalWindowId === currentWindowId)) {
          return lastView;
        }
        return observe();
      };
      const recordAppActionResult = (next, preserveExplicit = false) => {
        const nextModal = extractModalWindowId(next);
        if (nextModal > 0 && nextModal !== currentWindowId) {
          modalWindowId = nextModal;
          pendingModalWindowId = nextModal;
          lastView = null;
          lastRevision = -1;
          coordObservation = null;
          saveAppCache();
        } else if (hasWindowSnapshot(next, currentWindowId)) {
          lastView = next;
          lastRevision = revisions.computer;
          coordObservation = { windowId: currentWindowId, revision: lastRevision, explicit: Boolean(preserveExplicit) };
          saveAppCache();
        } else {
          // Post-action result carries no snapshot for currentWindowId (for
          // example a dialog or document window closed); evict cached handle so
          // the next ui.app() call re-discovers live windows cleanly.
          lastView = null;
          lastRevision = -1;
          coordObservation = null;
          if (modalWindowId > 0 && currentWindowId === modalWindowId) {
            modalWindowId = 0;
            pendingModalWindowId = 0;
          }
          currentWindowId = 0;
          appHandleCache.delete(targetLower);
        }
        return next;
      };
      const actOnApp = async (method, args) => {
        let v;
        try {
          v = await ensureView();
        } catch (err) {
          if (isDarwin && pid > 0 && err?.__noVisibleWindow === true && method === 'hotkey' && args.length >= 1) {
            const keys = parseDesktopHotkeyKeys(args, obj => {
              if (obj.pid !== undefined && obj.pid !== pid) {
                throw new Error('Target pid ' + obj.pid + ' does not match app pid ' + pid);
              }
              const targetWid = obj.window_id !== undefined ? obj.window_id : obj.windowId;
              if (targetWid !== undefined) {
                throw err;
              }
            });
            const hkRes = await c.hotkey({pid, keys});
            try {
              return await observe();
            } catch (obsErr) {
              if (obsErr?.__noVisibleWindow === true) return hkRes;
              throw obsErr;
            }
          }
          throw err;
        }
        const keepExplicit = Boolean(coordObservation?.explicit && coordObservation.windowId === currentWindowId);
        return recordAppActionResult(await v[method](...args), keepExplicit);
      };
      const screenshot = async () => {
        let shotWid = 0;
        const out = await runWithAppWindow(0, (p, w) => {
          shotWid = w;
          return ui.window(p, w).screenshot();
        });
        if (shotWid > 0) {
          coordObservation = { windowId: shotWid, revision: revisions.computer, explicit: false };
        } else {
          coordObservation = null;
        }
        return out;
      };
      const clickAt = async (x, y, opts) => {
        if (platform === 'linux') {
          throw new Error('Window-relative clickAt(x, y) is not supported on Linux desktop handles because Linux pointer coordinates are screen-relative; use app.click(role, name) or ui.computer.click({x, y}) with full-screen coordinates');
        }
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || typeof y !== 'number' || !Number.isFinite(y) || y < 0) {
          throw new Error('click({x, y}) requires finite non-negative numbers x and y');
        }
        if (
          !coordObservation ||
          !(coordObservation.windowId > 0) ||
          coordObservation.revision !== revisions.computer ||
          pendingModalWindowId > 0 ||
          (modalWindowId > 0 && modalWindowId !== coordObservation.windowId)
        ) {
          throw new Error('Window coordinate observation expired or missing; call await app.observe({screenshot: true}) or await app.screenshot() before app.clickAt(x, y)');
        }
        const boundWid = coordObservation.windowId;
        const wasExplicit = coordObservation.explicit === true;
        coordObservation = null;
        const listedPending = c.list_windows({pid});
        const expectedRevAfterList = revisions.computer;
        const listed = await listedPending;
        if (revisions.computer !== expectedRevAfterList) {
          lastView = null;
          lastRevision = -1;
          throw new Error('Window coordinate observation expired due to concurrent input; call await app.observe({screenshot: true}) or await app.screenshot() before app.clickAt(x, y)');
        }
        const detectedModal = extractModalWindowId(listed);
        const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
        const topWin = sortBestWindow(wins);
        const liveWid = detectedModal > 0 ? detectedModal : (Number(topWin?.window_id) || 0);
        const boundStillOnScreen =
          detectedModal === boundWid ||
          wins.some(w => w && w.is_on_screen !== false && w.on_screen !== false && Number(w.window_id) === boundWid);
        const mismatch = wasExplicit
          ? (!boundStillOnScreen || (detectedModal > 0 && detectedModal !== boundWid))
          : (liveWid !== boundWid);
        if (mismatch) {
          if (detectedModal > 0) {
            modalWindowId = detectedModal;
            pendingModalWindowId = detectedModal;
          } else if (liveWid > 0) {
            currentWindowId = liveWid;
          }
          lastView = null;
          lastRevision = -1;
          saveAppCache();
          throw new Error('Active window changed from ' + boundWid + ' to ' + (liveWid || 'none') + ' since observation; observe window ' + (liveWid || boundWid) + ' before calling clickAt');
        }
        currentWindowId = boundWid;
        const winHandle = ui.window(pid, boundWid);
        const dispatchCoord = windowCoordClickDispatch.get(winHandle);
        return recordAppActionResult(await dispatchCoord(x, y, opts), wasExplicit);
      };
      const bringToFront = async () => {
        try {
          return await runWithAppWindow(0, (p, w) => ui.window(p, w).bringToFront());
        } catch (err) {
          if (isDarwin && pid > 0 && err?.__noVisibleWindow === true) {
            return c.bring_to_front({pid});
          }
          throw err;
        }
      };
      const invokeMenu = async (...args) => {
        if (platform !== 'darwin') {
          throw new Error('invokeMenu is only supported on macOS; use v.hotkey(...) or v.click(...) instead');
        }
        let wid;
        if (fromCache) {
          windowResolvedFresh = false;
          pendingModalWindowId = 0;
          try {
            wid = await resolveWindow(0);
          } catch (error) {
            if (!shouldAttachAutoContext(error)) throw error;
            appHandleCache.delete(targetLower);
            await discoverApp();
            wid = await resolveWindow(0);
          }
          fromCache = false;
        } else {
          wid = await resolveWindow(0);
        }
        return recordAppActionResult(await ui.window(pid, wid).invokeMenu(...args));
      };
        const mapToSheetRows = rowMap => {
          const out = [];
          if (!rowMap || typeof rowMap.entries !== 'function') return out;
          for (const [idStr, entry] of rowMap.entries()) {
            out.push({
              index: Number(idStr),
              role: entry.role || '',
              name: unquoteRowField(entry.quotedName || ''),
              value: unquoteRowField(entry.quotedValue || ''),
              elemId: entry.elemId || '',
              focused: Boolean(entry.focused),
              isDefault: Boolean(entry.isDefault),
            });
          }
          return out;
        };
        // Read merged rows already maintained by parseWindowView (which applies
        // diff deletions and preserves unchanged controls). On reindexed or
        // uncached post-action readbacks, refresh once with {full: true}.
        const resolveViewRows = async viewObj => {
          if (viewObj?._meta?.window_closed === true) {
            return { view: viewObj, rows: [] };
          }
          const info = wmGet(viewParsedInfo, viewObj);
          if (info && (info.linuxNative || !info.reindexed)) {
            return { view: viewObj, rows: mapToSheetRows(info.rows) };
          }
          const targetWid = Number(viewObj?.window_id) || currentWindowId;
          if (targetWid > 0) {
            try {
              const fresh = await ui.window(pid, targetWid).observe({full: true});
              const freshInfo = wmGet(viewParsedInfo, fresh);
              if (freshInfo) return { view: fresh, rows: mapToSheetRows(freshInfo.rows) };
            } catch (obsErr) {
              if (!shouldAttachAutoContext(obsErr)) throw obsErr;
            }
          }
          return { view: viewObj, rows: [] };
        };
        // setField re-observes targetWid cleanly before click+paste fallback so
        // an expired view after a failed set_value never throws.
        const setField = async (viewObj, row, val) => {
          const targetWid = Number(viewObj?.window_id) || currentWindowId;
          try {
            const nextV = await viewObj.setValue(row.index, val);
            recordAppActionResult(nextV);
            return nextV;
          } catch (setErr) {
            if (!shouldAttachAutoContext(setErr)) throw setErr;
            let fresh = await ui.window(pid, targetWid).observe({full: true});
            const resolved = await resolveViewRows(fresh);
            fresh = resolved.view;
            const freshRows = resolved.rows;
            const target =
              (row.elemId ? freshRows.find(r => r.elemId === row.elemId) : null) ||
              freshRows.find(r => r.role === row.role && r.name === row.name) ||
              freshRows.find(r => r.index === row.index && r.role === row.role) ||
              freshRows.find(r => r.role === row.role && r.focused);
            if (!target) throw setErr;
            fresh = await fresh.click(target.index);
            fresh = await fresh.hotkey([pasteModifier, 'a']);
            fresh = await fresh.paste(val);
            recordAppActionResult(fresh);
            return fresh;
          }
        };
        const isMacGoToRole = r => r.role === 'AXTextField' || r.role === 'AXComboBox';
        // Unambiguous Go-to-Folder detection: never matches an NSSavePanel's
        // default-focused filename field (e.g. saveAsNameTextField, "Name:",
        // localized labels, or empty labels) or an arbitrary panel AXComboBox.
        const findExplicitMacGoToField = (rows, preFieldKeys = null, fieldKeyFn = null) => {
          const byId = rows.find(r => isMacGoToRole(r) && r.elemId === 'PathTextField');
          if (byId) return byId;
          const byLabel = rows.find(r => isMacGoToRole(r) && r.elemId !== 'saveAsNameTextField' && /go\\s*to\\s*(?:the\\s*)?folder/i.test(r.name));
          if (byLabel) return byLabel;
          if (rows.some(r => r.elemId === 'GoToWindow')) {
            const topIsGoToWindow = rows[0]?.elemId === 'GoToWindow';
            const goToCandidates = rows.filter(r =>
              isMacGoToRole(r) &&
              r.elemId !== 'saveAsNameTextField' &&
              !/save\\s*as|export\\s*as|search/i.test(r.name) &&
              (preFieldKeys && fieldKeyFn ? !preFieldKeys.has(fieldKeyFn(r)) : topIsGoToWindow),
            );
            return goToCandidates.find(r => r.focused) || goToCandidates[0] || null;
          }
          return null;
        };
        const isMacPanelRow = (row, panelId) =>
          row.role === 'AXSheet' ||
          ((row.role === 'AXWindow' || row.role === 'AXDialog') && (row.elemId === panelId || row.elemId === 'GoToWindow')) ||
          ((row.role === 'AXTextField' || row.role === 'AXComboBox') && row.elemId === 'PathTextField') ||
          (row.role === 'AXButton' && row.elemId === 'OKButton');
        const ensureMacDialog = async (optsObj, isDialogRows, notFoundMsg) => {
          let v = await observe();
          let resolved = await resolveViewRows(v);
          v = resolved.view;
          let rows = resolved.rows;
          const originWid = Number(v?.window_id) || currentWindowId;
          const originWasUnresolved = (v?._meta?.degraded_reason || v?.structuredContent?.degraded_reason) === 'ax_window_unresolved';
          const hasOpenShortcut = Array.isArray(optsObj.openShortcut) && optsObj.openShortcut.length > 0;
          const preExistingWids = new Set(extractAllModalWindowIds(v));
          if (!isDialogRows(rows)) {
            if (hasOpenShortcut) {
              const listedBefore = await c.list_windows({pid});
              for (const preModal of extractAllModalWindowIds(listedBefore)) {
                preExistingWids.add(preModal);
              }
              const winsBefore = Array.isArray(listedBefore?.structuredContent?.windows) ? listedBefore.structuredContent.windows : [];
              for (const w of winsBefore) {
                const id = Number(w?.window_id);
                if (id > 0) preExistingWids.add(id);
              }
              if (originWid > 0 && (Number(v?.window_id) !== originWid || v !== lastView || lastRevision !== revisions.computer)) {
                v = await observe({window_id: originWid});
              }
              v = await v.hotkey(optsObj.openShortcut);
              recordAppActionResult(v);
              if (originWid > 0 && pendingModalWindowId > 0 && preExistingWids.has(pendingModalWindowId) && pendingModalWindowId !== originWid) {
                if (modalWindowId === pendingModalWindowId) modalWindowId = 0;
                pendingModalWindowId = 0;
                currentWindowId = originWid;
                saveAppCache();
              }
              if (originWid > 0 && Number(v?.window_id) !== originWid) {
                v = await observe({window_id: originWid, max_depth: 3});
              }
              resolved = await resolveViewRows(v);
              v = resolved.view;
              rows = resolved.rows;
            }
            // Native NSOpenPanel/NSSavePanel opened by a shortcut can take a few
            // hundred ms to register with WindowServer; stay strictly bound to
            // originWid or a newly spawned standalone modal panel so we never
            // submit into another document's pre-existing or attached sheet.
            for (let wait = 0; wait < 3 && !isDialogRows(rows); wait++) {
              if (originWid > 0 && !originWasUnresolved) {
                v = await observe({window_id: originWid, max_depth: 3});
                resolved = await resolveViewRows(v);
                v = resolved.view;
                rows = resolved.rows;
                if (isDialogRows(rows)) break;
              }
              const listed = await c.list_windows({pid});
              const modalCands = [...new Set([...extractAllModalWindowIds(listed), ...extractAllModalWindowIds(v)])];
              const allowedModals = modalCands.filter(id => id > 0 && (!hasOpenShortcut || !preExistingWids.has(id) || id === originWid));
              let matchedModal = false;
              for (const candWid of allowedModals) {
                if (candWid === originWid && !originWasUnresolved) continue;
                const candView = await observe({window_id: candWid, max_depth: 3});
                const candResolved = await resolveViewRows(candView);
                if (!isDialogRows(candResolved.rows)) continue;
                // An AXSheet is always attached to its own host AXWindow; any
                // other window ID exposing AXSheet belongs to a sibling document.
                if (originWid > 0 && !originWasUnresolved && candWid !== originWid && candResolved.rows.some(r => r.role === 'AXSheet')) {
                  continue;
                }
                currentWindowId = candWid;
                v = candResolved.view;
                rows = candResolved.rows;
                matchedModal = true;
                break;
              }
              if (matchedModal || isDialogRows(rows)) break;
              if (!(originWid > 0 && !originWasUnresolved)) {
                v = await observe();
                resolved = await resolveViewRows(v);
                v = resolved.view;
                rows = resolved.rows;
                if (isDialogRows(rows)) break;
              }
              if (!isDialogRows(rows) && !hasOpenShortcut && originWasUnresolved) {
                const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
                const siblings = wins
                  .filter(w => w && w.is_on_screen !== false && Number(w.layer || 0) === 0 && Number(w.window_id) > 0 && Number(w.window_id) !== originWid);
                const matchingSiblings = [];
                for (const sib of siblings) {
                  const sibWid = Number(sib.window_id);
                  const sibView = await observe({window_id: sibWid, max_depth: 3});
                  const sibResolved = await resolveViewRows(sibView);
                  if (isDialogRows(sibResolved.rows)) {
                    matchingSiblings.push({ wid: sibWid, view: sibResolved.view, rows: sibResolved.rows });
                    if (matchingSiblings.length > 1) break;
                  }
                }
                if (matchingSiblings.length === 1) {
                  currentWindowId = matchingSiblings[0].wid;
                  v = matchingSiblings[0].view;
                  rows = matchingSiblings[0].rows;
                }
              }
            }
          }
          const dialogWid = Number(v?.window_id) || currentWindowId;
          if (!isDialogRows(rows) || !(dialogWid > 0)) {
            throw new Error(notFoundMsg);
          }
          if (originWid > 0 && !originWasUnresolved && dialogWid !== originWid) {
            if ((hasOpenShortcut && preExistingWids.has(dialogWid)) || rows.some(r => r.role === 'AXSheet')) {
              throw new Error(notFoundMsg);
            }
          }
          return { view: v, rows, originWid, dialogWid, preExistingWids };
        };
        const navigateMacGoToFolder = async (v, rows, targetPath, missingFieldMsg, dialogCtx = null) => {
          const preWid = dialogCtx?.dialogWid || Number(v?.window_id) || 0;
          const preExistingWids = dialogCtx?.preExistingWids instanceof Set ? dialogCtx.preExistingWids : new Set();
          const preGoModals = new Set([...preExistingWids, ...extractAllModalWindowIds(v)]);
          const fieldKey = r => (r.elemId ? 'id:' + r.elemId : r.index + ':' + r.role + ':' + r.name);
          const preFieldKeys = new Set(rows.filter(isMacGoToRole).map(fieldKey));
          const pickAllowedGoToModal = (...sources) => {
            for (const src of sources) {
              for (const id of extractAllModalWindowIds(src)) {
                if (id === preWid || !preGoModals.has(id)) return id;
              }
            }
            return 0;
          };
          const observeAfterGoToStep = async (curView, goWid, goWasSeparate) => {
            if (goWasSeparate && goWid > 0) {
              const listed = await c.list_windows({pid});
              const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
              const goStillOpen =
                extractAllModalWindowIds(listed).includes(goWid) ||
                wins.some(w => w && w.is_on_screen !== false && Number(w.window_id) === goWid);
              if (goStillOpen) {
                return observe({window_id: goWid});
              }
            }
            if (preWid > 0) {
              return observe({window_id: preWid});
            }
            return observe();
          };
          let goField = findExplicitMacGoToField(rows);
          if (!goField) {
            v = await v.hotkey(['cmd', 'shift', 'g']);
            recordAppActionResult(v);
            for (let attempt = 0; attempt < 4; attempt++) {
              const resolved = await resolveViewRows(v);
              v = resolved.view;
              const currWid = Number(v?.window_id) || 0;
              goField = findExplicitMacGoToField(resolved.rows, preFieldKeys, fieldKey);
              if (!goField) {
                const isNewPopup = currWid > 0 && preWid > 0 && currWid !== preWid && !preGoModals.has(currWid);
                const candidates = resolved.rows.filter(r =>
                  isMacGoToRole(r) &&
                  r.elemId !== 'saveAsNameTextField' &&
                  !/save\\s*as|export\\s*as|search/i.test(r.name) &&
                  (isNewPopup || !preFieldKeys.has(fieldKey(r))),
                );
                goField =
                  candidates.find(r => r.role === 'AXComboBox') ||
                  candidates.find(r => r.focused) ||
                  (isNewPopup ? candidates[0] : null);
              }
              if (goField) break;
              const listed = await c.list_windows({pid});
              const mWid = pickAllowedGoToModal(v, listed);
              if (mWid > 0 && mWid !== Number(v?.window_id)) {
                v = await observe({window_id: mWid});
              } else if (mWid > 0) {
                v = await observe({window_id: mWid, full: true});
              } else if (preWid > 0) {
                v = await observe({window_id: preWid, full: true});
              } else {
                v = await observe({full: true});
              }
            }
          }
          if (!goField) {
            throw new Error(missingFieldMsg);
          }
          const goWid = Number(v?.window_id) || 0;
          const goKey = fieldKey(goField);
          const goWasSeparate = goWid > 0 && preWid > 0 && goWid !== preWid;
          const findRetryGoToField = candidateRows =>
            candidateRows.find(r => isMacGoToRole(r) && r.elemId === 'PathTextField') ||
            candidateRows.find(r => isMacGoToRole(r) && fieldKey(r) === goKey) ||
            null;
          const isGoToStillOpen = (candidateRows, wid) =>
            candidateRows.some(r => r.elemId === 'GoToWindow' || r.elemId === 'PathTextField') ||
            Boolean(findRetryGoToField(candidateRows) && (goWasSeparate || !preFieldKeys.has(goKey))) ||
            (goWasSeparate && wid === goWid && candidateRows.some(isMacGoToRole));
          v = await setField(v, goField, targetPath);
          v = await v.press('return');
          recordAppActionResult(v);
          v = await observeAfterGoToStep(v, goWid, goWasSeparate);
          let after = await resolveViewRows(v);
          let afterWid = Number(after.view?.window_id) || 0;
          let stayedOpen = isGoToStillOpen(after.rows, afterWid);
          if (stayedOpen) {
            const retryField = findRetryGoToField(after.rows);
            if (retryField) {
              v = after.view;
              const otherInitiallyFocused = after.rows.some(r => r.focused && r.index !== retryField.index);
              let fieldReady = Boolean(retryField.focused && !otherInitiallyFocused);
              if (!fieldReady) {
                let clickSucceeded = false;
                try {
                  v = await v.click(retryField.index);
                  clickSucceeded = true;
                } catch (clickErr) {
                  if (!shouldAttachAutoContext(clickErr)) throw clickErr;
                  v = await observeAfterGoToStep(v, goWid, goWasSeparate);
                }
                after = await resolveViewRows(v);
                afterWid = Number(after.view?.window_id) || 0;
                const postClickField = findRetryGoToField(after.rows);
                if (postClickField) {
                  const otherFocused = after.rows.some(r => r.focused && r.index !== postClickField.index);
                  fieldReady = Boolean(postClickField.focused || (clickSucceeded && !otherFocused));
                } else {
                  fieldReady = false;
                }
                v = after.view;
              }
              if (fieldReady) {
                v = await v.hotkey([pasteModifier, 'a']);
                v = await v.type(targetPath);
                v = await v.press('return');
                recordAppActionResult(v);
                await sleepMs(owner, 120);
                v = await observeAfterGoToStep(v, goWid, goWasSeparate);
                after = await resolveViewRows(v);
                afterWid = Number(after.view?.window_id) || 0;
                stayedOpen = isGoToStillOpen(after.rows, afterWid);
              } else {
                stayedOpen = true;
              }
            } else {
              stayedOpen = true;
            }
          }
          if (!stayedOpen && preWid > 0 && Number(after.view?.window_id) !== preWid) {
            v = await observe({window_id: preWid});
            after = await resolveViewRows(v);
          }
          return { view: after.view, rows: after.rows, stayedOpen };
        };
        const findWindowsDialog = async (optsObj, titlePattern, matchConfirm, notFoundMsg) => {
          if (Array.isArray(optsObj.openShortcut) && optsObj.openShortcut.length > 0) {
            await actOnApp('hotkey', [optsObj.openShortcut]);
          }
          let ownerWid = currentWindowId;
          if (!ownerWid) {
            try {
              ownerWid = await resolveWindow(0);
            } catch (resolveErr) {
              if (!shouldAttachAutoContext(resolveErr)) throw resolveErr;
            }
          }
          const preExistingWids = new Set();
          if (ownerWid > 0) preExistingWids.add(ownerWid);
          const candidateWids = [];
          const pushCand = wid => {
            const num = Number(wid);
            if (Number.isSafeInteger(num) && num > 0 && !candidateWids.includes(num)) candidateWids.push(num);
          };
          try {
            const listed = await c.list_windows({pid});
            const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
            const visible = wins.filter(w => w && w.is_on_screen !== false && Number(w.window_id) > 0);
            for (const w of visible) preExistingWids.add(Number(w.window_id));
            for (const w of visible) {
              if (titlePattern.test(String(w.title || ''))) pushCand(w.window_id);
            }
            for (const w of visible) {
              if (Number(w.window_id) !== ownerWid) pushCand(w.window_id);
            }
          } catch (listErr) {
            if (!shouldAttachAutoContext(listErr)) throw listErr;
          }
          pushCand(ownerWid);
          for (const candWid of candidateWids) {
            const candView = await ui.window(pid, candWid).observe();
            const resolved = await resolveViewRows(candView);
            const candRows = resolved.rows;
            if (!candRows.some(matchConfirm)) continue;
            const candField =
              candRows.find(r => (r.role === 'Edit' || r.role === 'ComboBox') && /file\\s*name|\\bname\\b/i.test(r.name)) ||
              (candWid !== ownerWid ? candRows.find(r => (r.role === 'Edit' || r.role === 'ComboBox') && !/search|address/i.test(r.name)) : null);
            if (candField) {
              return { view: resolved.view, nameField: candField, activeDialogWid: candWid, ownerWid, preExistingWids };
            }
          }
          throw new Error(notFoundMsg);
        };
        const runLinuxFileDialog = async (optsObj, full, matchConfirm, matchOverwrite, allowOverwrite, notFoundMsg) => {
          if (Array.isArray(optsObj.openShortcut) && optsObj.openShortcut.length > 0) {
            await actOnApp('hotkey', [optsObj.openShortcut]);
          }
          let v = await observe();
          let resolved = await resolveViewRows(v);
          v = resolved.view;
          let rows = resolved.rows;
          let nameField = rows.find(r => r.role.toLowerCase() === 'text' && /name|location|file/i.test(r.name));
          if (!nameField && rows.some(matchConfirm)) {
            v = await v.hotkey(['ctrl', 'l']);
            recordAppActionResult(v);
            resolved = await resolveViewRows(v);
            v = resolved.view;
            rows = resolved.rows;
            nameField = rows.find(r => r.role.toLowerCase() === 'text' && (r.focused || /location|name|file/i.test(r.name))) ||
              rows.find(r => r.role.toLowerCase() === 'text');
          }
          if (!nameField || !rows.some(matchConfirm)) {
            throw new Error(notFoundMsg);
          }
          v = await setField(v, nameField, full);
          const afterSet = await resolveViewRows(v);
          v = afterSet.view;
          const confirmBtn = afterSet.rows.find(matchConfirm);
          if (confirmBtn) {
            v = await v.click(confirmBtn.index);
          } else {
            v = await v.press('return');
          }
          recordAppActionResult(v);
          if (allowOverwrite && matchOverwrite) {
            const afterConfirm = await resolveViewRows(v);
            v = afterConfirm.view;
            const replaceBtn = afterConfirm.rows.find(matchOverwrite);
            if (replaceBtn) {
              v = await v.click(replaceBtn.index);
              recordAppActionResult(v);
            }
          }
          const finalResolved = await resolveViewRows(v);
          v = finalResolved.view;
          const stillOpen = finalResolved.rows.some(matchConfirm) || (Boolean(matchOverwrite) && finalResolved.rows.some(matchOverwrite));
          return { view: v, stillOpen };
        };
        const openSheet = async (filePath, openOpts) => {
          if (typeof filePath !== 'string' || !filePath.trim()) {
            throw new Error('openSheet requires a non-empty file path');
          }
          const optsObj = openOpts && typeof openOpts === 'object' ? openOpts : {};
          const full = filePath.trim();
          const confirmLabel = typeof optsObj.confirmButton === 'string' && optsObj.confirmButton.trim() ? optsObj.confirmButton.trim().toLowerCase() : '';
          const matchOpenConfirm = row => {
            if (!row) return false;
            const roleLow = row.role.toLowerCase();
            if (roleLow !== 'axbutton' && roleLow !== 'button' && roleLow !== 'push button') return false;
            const n = row.name.trim().toLowerCase();
            if (confirmLabel) return n === confirmLabel;
            if (row.elemId === 'OKButton') return true;
            if (row.isDefault && !n.includes('cancel')) return true;
            if (!n || n.includes('cancel')) return false;
            return /^(open|choose|select|import|ok)(\\b|…|\\.\\.\\.)/.test(n);
          };
          const isMacOpenDialogRows = rows => rows.some(r => isMacPanelRow(r, 'open-panel'));
          if (isDarwin) {
            const initial = await ensureMacDialog(
              optsObj,
              isMacOpenDialogRows,
              'No Open dialog detected; open the Open dialog first (e.g. Cmd+O) or pass {openShortcut: ["cmd", "o"]}',
            );
            const nav = await navigateMacGoToFolder(
              initial.view,
              initial.rows,
              full,
              'Go-to-Folder input did not appear after Cmd+Shift+G; aborting openSheet',
              initial,
            );
            let v = nav.view;
            if (nav.stayedOpen) {
              return {opened: false, pending_dialog: true, path: full, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? ''};
            }
            if (isMacOpenDialogRows(nav.rows)) {
              if (initial.dialogWid > 0 && Number(v?.window_id) !== initial.dialogWid) {
                throw new Error('Open dialog target window changed from ' + initial.dialogWid + ' to ' + (v?.window_id ?? 'none') + '; aborting openSheet');
              }
              const confirmBtn = nav.rows.find(matchOpenConfirm);
              if (confirmBtn) {
                v = await v.click(confirmBtn.index);
              } else {
                v = await v.press('return');
              }
              recordAppActionResult(v);
            }
            const post = await resolveViewRows(v);
            v = post.view;
            const stillOpen = isMacOpenDialogRows(post.rows) ||
              extractAllModalWindowIds(v).some(id => id === initial.dialogWid || !initial.preExistingWids.has(id));
            return {opened: !stillOpen, pending_dialog: stillOpen, path: full, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? ''};
          }
          if (platform === 'windows') {
            const dlg = await findWindowsDialog(
              optsObj,
              /open|import|choose/i,
              matchOpenConfirm,
              'No Open dialog detected on Windows; open the Open dialog first or pass {openShortcut: ["ctrl", "o"]}',
            );
            let v = await setField(dlg.view, dlg.nameField, full);
            const afterSet = await resolveViewRows(v);
            v = afterSet.view;
            const confirmBtn = afterSet.rows.find(matchOpenConfirm);
            if (confirmBtn) {
              v = await v.click(confirmBtn.index);
            } else {
              v = await v.press('return');
            }
            recordAppActionResult(v);
            const post = await resolveViewRows(v);
            v = post.view;
            let stillOpen = post.rows.some(matchOpenConfirm);
            if (dlg.activeDialogWid !== dlg.ownerWid) {
              try {
                const postList = await c.list_windows({pid});
                const postWins = Array.isArray(postList?.structuredContent?.windows) ? postList.structuredContent.windows : [];
                stillOpen = stillOpen || postWins.some(w => w && w.is_on_screen !== false && Number(w.window_id) === dlg.activeDialogWid);
              } catch {
                stillOpen = true;
              }
            }
            return {opened: !stillOpen, pending_dialog: stillOpen, path: full, window_id: v?.window_id ?? dlg.activeDialogWid, text: v?.text ?? ''};
          }
          const linuxRes = await runLinuxFileDialog(
            optsObj,
            full,
            matchOpenConfirm,
            null,
            false,
            'No Open dialog detected on Linux; open the Open dialog first or pass {openShortcut: ["ctrl", "o"]}',
          );
          return {opened: !linuxRes.stillOpen, pending_dialog: linuxRes.stillOpen, path: full, window_id: linuxRes.view?.window_id ?? currentWindowId, text: linuxRes.view?.text ?? ''};
        };
        const saveSheet = async (targetPath, saveOpts) => {
          if (typeof targetPath !== 'string' || !targetPath.trim()) {
            throw new Error('saveSheet requires a non-empty target file path');
          }
          const optsObj = saveOpts && typeof saveOpts === 'object' ? saveOpts : {};
          const full = targetPath.trim();
          const sep = Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\\\'));
          const dir = sep >= 0 ? (full.slice(0, sep) || (full.startsWith('/') ? '/' : '')) : '';
          const name = sep >= 0 ? full.slice(sep + 1) : full;
          if (!name) {
            throw new Error('saveSheet targetPath must include a file name: ' + stringify(targetPath));
          }
          const allowOverwrite = optsObj.overwrite !== false;
          const confirmLabel = typeof optsObj.confirmButton === 'string' && optsObj.confirmButton.trim() ? optsObj.confirmButton.trim().toLowerCase() : '';
          const overwriteLabel = typeof optsObj.overwriteButton === 'string' && optsObj.overwriteButton.trim() ? optsObj.overwriteButton.trim().toLowerCase() : '';
          const matchConfirm = row => {
            if (!row) return false;
            const roleLow = row.role.toLowerCase();
            if (roleLow !== 'axbutton' && roleLow !== 'button' && roleLow !== 'push button') return false;
            const n = row.name.trim().toLowerCase();
            if (confirmLabel) return n === confirmLabel;
            if (row.elemId === 'OKButton') return true;
            if (row.isDefault && !n.includes('cancel')) return true;
            if (!n || n.includes('save as') || n.includes('cancel')) return false;
            return /^(save|export|ok|done|choose)(\\b|…|\\.\\.\\.)/.test(n);
          };
          const matchOverwrite = row => {
            if (!row) return false;
            const roleLow = row.role.toLowerCase();
            if (roleLow !== 'axbutton' && roleLow !== 'button' && roleLow !== 'push button') return false;
            const n = row.name.trim().toLowerCase();
            if (overwriteLabel) return n === overwriteLabel;
            return n === 'replace' || n === 'yes' || n === 'overwrite';
          };
          const isMacSaveDialogRows = rows => {
            if (rows.some(r => isMacPanelRow(r, 'save-panel'))) return true;
            const hasSaveField = rows.some(r => r.role === 'AXTextField' && r.elemId !== 'PathTextField' && /save\\s*as|export\\s*as|file\\s*name/i.test(r.name));
            return hasSaveField && rows.some(matchConfirm);
          };

          if (isDarwin) {
            const initial = await ensureMacDialog(
              optsObj,
              isMacSaveDialogRows,
              'No Save/Export dialog detected; open the Save sheet first (e.g. Cmd+S) or pass {openShortcut: ["cmd", "s"]}',
            );
            let v = initial.view;
            let sheetRows = initial.rows;
            if (dir) {
              const nav = await navigateMacGoToFolder(
                v,
                sheetRows,
                dir,
                'Go-to-Folder input did not appear after Cmd+Shift+G; aborting saveSheet without modifying document',
                initial,
              );
              v = nav.view;
              sheetRows = nav.rows;
              if (nav.stayedOpen) {
                throw new Error('Go-to-Folder dialog stayed open or lost target input before navigating; check directory path and retry');
              }
            }
            if (initial.dialogWid > 0 && Number(v?.window_id) !== initial.dialogWid) {
              throw new Error('Save dialog target window changed from ' + initial.dialogWid + ' to ' + (v?.window_id ?? 'none') + '; aborting saveSheet without confirming');
            }
            const nameField =
              sheetRows.find(r => r.role === 'AXTextField' && r.elemId === 'saveAsNameTextField') ||
              sheetRows.find(r => r.role === 'AXTextField' && r.elemId !== 'PathTextField' && /save\\s*as|export\\s*as|file\\s*name|\\bname\\b/i.test(r.name)) ||
              sheetRows.find(r => r.role === 'AXTextField' && r.elemId !== 'PathTextField' && !/search/i.test(r.name));
            if (!nameField) {
              throw new Error('Save dialog file name field not found; aborting saveSheet without confirming');
            }
            const preConfirmModals = new Set([...initial.preExistingWids, ...extractAllModalWindowIds(v)]);
            v = await setField(v, nameField, name);
            const afterSet = await resolveViewRows(v);
            v = afterSet.view;
            if (initial.dialogWid > 0 && Number(v?.window_id) !== initial.dialogWid) {
              throw new Error('Save dialog target window changed from ' + initial.dialogWid + ' to ' + (v?.window_id ?? 'none') + '; aborting saveSheet without confirming');
            }
            const confirmBtn = afterSet.rows.find(matchConfirm);
            if (confirmBtn) {
              v = await v.click(confirmBtn.index);
            } else {
              v = await v.press('return');
            }
            recordAppActionResult(v);
            if (allowOverwrite) {
              let afterConfirm = await resolveViewRows(v);
              v = afterConfirm.view;
              let replaceBtn = afterConfirm.rows.find(matchOverwrite);
              const postModalWid = extractAllModalWindowIds(v).find(id => id > 0 && !preConfirmModals.has(id)) || 0;
              if (!replaceBtn && postModalWid > 0) {
                const alertView = await observe({window_id: postModalWid});
                const alertResolved = await resolveViewRows(alertView);
                if (!alertResolved.rows.some(r => r.role === 'AXSheet') || postModalWid === initial.dialogWid) {
                  v = alertResolved.view;
                  afterConfirm = alertResolved;
                  replaceBtn = afterConfirm.rows.find(matchOverwrite);
                }
              }
              if (replaceBtn) {
                v = await v.click(replaceBtn.index);
                recordAppActionResult(v);
              }
            }
            const post = await resolveViewRows(v);
            v = post.view;
            const stillOpen = isMacSaveDialogRows(post.rows) ||
              post.rows.some(matchOverwrite) ||
              extractAllModalWindowIds(v).some(id => id === initial.dialogWid || !initial.preExistingWids.has(id));
            return {saved: !stillOpen, pending_dialog: stillOpen, path: full, dir, name, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? ''};
          }

          if (platform === 'windows') {
            const dlg = await findWindowsDialog(
              optsObj,
              /save|export/i,
              matchConfirm,
              'No Save/Export dialog detected on Windows; open Save As first or pass {openShortcut: ["ctrl", "s"]}',
            );
            const isSeparateDialog = dlg.activeDialogWid !== dlg.ownerWid;
            let v = await setField(dlg.view, dlg.nameField, full);
            const afterSet = await resolveViewRows(v);
            v = afterSet.view;
            const confirmBtn = afterSet.rows.find(matchConfirm);
            if (confirmBtn) {
              v = await v.click(confirmBtn.index);
            } else {
              v = await v.press('return');
            }
            recordAppActionResult(v);
            if (allowOverwrite) {
              const afterConfirm = await resolveViewRows(v);
              v = afterConfirm.view;
              let yesBtn = afterConfirm.rows.find(matchOverwrite);
              if (!yesBtn) {
                try {
                  const listedAfter = await c.list_windows({pid});
                  const winsAfter = Array.isArray(listedAfter?.structuredContent?.windows) ? listedAfter.structuredContent.windows : [];
                  const freshWins = winsAfter.filter(w => w && w.is_on_screen !== false && Number(w.window_id) > 0 && !dlg.preExistingWids.has(Number(w.window_id)));
                  const fallbackWins = freshWins.length > 0
                    ? freshWins
                    : winsAfter.filter(w => w && w.is_on_screen !== false && Number(w.window_id) > 0 && Number(w.window_id) !== dlg.ownerWid && Number(w.window_id) !== dlg.activeDialogWid);
                  for (const confirmWin of fallbackWins) {
                    const candConfirmView = await ui.window(pid, Number(confirmWin.window_id)).observe();
                    const candResolved = await resolveViewRows(candConfirmView);
                    const foundYes = candResolved.rows.find(matchOverwrite);
                    if (foundYes) {
                      v = candResolved.view;
                      yesBtn = foundYes;
                      break;
                    }
                  }
                } catch (confirmErr) {
                  if (!shouldAttachAutoContext(confirmErr)) throw confirmErr;
                }
              }
              if (yesBtn) {
                v = await v.click(yesBtn.index);
                recordAppActionResult(v);
              }
            }
            const post = await resolveViewRows(v);
            v = post.view;
            let stillOpen = post.rows.some(matchConfirm) || post.rows.some(matchOverwrite);
            if (isSeparateDialog) {
              try {
                const postList = await c.list_windows({pid});
                const postWins = Array.isArray(postList?.structuredContent?.windows) ? postList.structuredContent.windows : [];
                stillOpen = stillOpen || postWins.some(w => w && w.is_on_screen !== false && Number(w.window_id) === dlg.activeDialogWid);
              } catch {
                stillOpen = true;
              }
            }
            return {saved: !stillOpen, pending_dialog: stillOpen, path: full, dir, name, window_id: v?.window_id ?? dlg.activeDialogWid, text: v?.text ?? ''};
          }

          const linuxRes = await runLinuxFileDialog(
            optsObj,
            full,
            matchConfirm,
            matchOverwrite,
            allowOverwrite,
            'No Save/Export dialog detected on Linux; open Save dialog first or pass {openShortcut: ["ctrl", "s"]}',
          );
          return {saved: !linuxRes.stillOpen, pending_dialog: linuxRes.stillOpen, path: full, dir, name, window_id: linuxRes.view?.window_id ?? currentWindowId, text: linuxRes.view?.text ?? ''};
        };
      const handle = Object.freeze({
        get pid() { return pid; },
        get windowId() { return currentWindowId; },
        get window_id() { return currentWindowId; },
        windows: () => c.list_windows({pid}),
        window: (wid) => ui.window(pid, wid ?? currentWindowId),
        observe,
        full: fullOpts => observe({ ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}), full: true, compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false }),
        waitFor: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false }), observe, target, opts, 'desktop', ui, null, false); },
        wait_for: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false }), observe, target, opts, 'desktop', ui, null, false); },
        screenshot,
        capture: screenshot,
        bringToFront,
        bring_to_front: bringToFront,
        raiseToFront: bringToFront,
        invokeMenu,
        invoke_menu: invokeMenu,
        saveSheet,
        save_sheet: saveSheet,
        openSheet,
        open_sheet: openSheet,
        click: (...args) => actOnApp('click', args),
        clickAt,
        doubleClick: (...args) => actOnApp('doubleClick', args),
        double_click: (...args) => actOnApp('doubleClick', args),
        rightClick: (...args) => actOnApp('rightClick', args),
        right_click: (...args) => actOnApp('rightClick', args),
        clickMany: (...args) => actOnApp('clickMany', args),
        type: (...args) => actOnApp('type', args),
        setValue: (...args) => actOnApp('setValue', args),
        paste: (...args) => actOnApp('paste', args),
        press: (...args) => actOnApp('press', args),
        hotkey: (...args) => actOnApp('hotkey', args),
      });
      wmSet(appHandleLastView, handle, () => lastView);
      return handle;
    },
    help(topic = "") {
      if (typeof topic !== 'string' || topic.length > 256) throw new Error('UI help requires a topic');
      return call(owner, 'help', topic, {}).then(res => {
        if (owner === epoch) lastHelpValue = res;
        return res;
      });
    },
    emit(value) {
      if (owner !== epoch || !active || completed) throw new Error('UI execution is not active');
      const isPreCompacted = Boolean(value && typeof value === 'object' && wmHas(viewCompactWire, value));
      const materialized = materializeWireView(value);
      const copy = clone(materialized);
      const serialized = stringify(copy);
      if (outputSize + serialized.length > maxOutput) {
        failure = 'UI output exceeds byte limit'; resourceFailure = true; throw new Error(failure);
      }
      const size = utf8ByteLength(serialized);
      if (outputSize + size > maxOutput) {
        failure = 'UI output exceeds byte limit'; resourceFailure = true; throw new Error(failure);
      }
      if (emittedDisplayBytes <= maxReturnedText) {
        const itemDisplayBytes = estimateExpandedDisplayBytes(copy, serialized, size, 0);
        if (!isPreCompacted && emittedDisplayBytes + itemDisplayBytes <= maxReturnedText) {
          arrayPush.call(uncompactedOutputSlots, serialized);
        }
        emittedDisplayBytes += itemDisplayBytes;
      }
      outputSize += size; arrayPush.call(outputs, copy);
    }
    });
    return ui;
  };
  Object.defineProperty(globalThis, 'state', { value: Object.create(null) });
  // Scripts habitually log. Console lines join this execution's output within
  // a quarter of its byte budget, so a log never crowds out the return value;
  // later lines are dropped instead of failing the script.
  let consoleBytes = 0;
  const log = (...values) => {
    if (!active || completed) return;
    const line = values.map(value => {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return errorText(value);
      try { return stringify(value) ?? String(value); } catch { return String(value); }
    }).join(' ');
    const size = utf8ByteLength(stringify(line));
    if (consoleBytes + size > Math.floor(maxOutput / 4) || outputSize + size > maxOutput) return;
    consoleBytes += size; outputSize += size; emittedDisplayBytes += utf8ByteLength(line); arrayPush.call(outputs, line);
  };
  Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log, info: log, warn: log, error: log, debug: log }) });
  Object.defineProperty(globalThis, '__uiBridge', { value: Object.freeze({
    restoreHumanSession(text) {
      try { humanPageSession = parse(text); } catch { humanPageSession = null; }
    },
    start(fn) {
      if (active || pending.size) throw new Error('UI runtime is busy');
      queue = []; outputs = []; outputSize = 0; consoleBytes = 0; next = 0;
      uncompactedOutputSlots = []; emittedDisplayBytes = 0;
      execSleepCount = 0; execSleepTotalMs = 0;
      completed = false; failure = ''; resourceFailure = false; finalValue = undefined; lastHelpValue = undefined; active = true;
      fn(makeUI(++epoch)).then(value => { finalValue = value; completed = true; }, error => {
        const text = errorText(error);
        if (
          text === 'UI call limit exceeded' ||
          text === 'UI sleep budget exceeded' ||
          text === 'UI output exceeds byte limit' ||
          text === 'UI value exceeds byte limit' ||
          text.startsWith('InternalError: out of memory')
        ) {
          resourceFailure = true;
        }
        failure = text; completed = true;
      });
    },
    reply(text) {
      const message = parse(text), item = pending.get(message.id);
      if (!item) throw new Error('Unknown UI reply');
      pending.delete(message.id);
      if (typeof message.error === 'string') {
        const err = new Error(message.error);
        if (message.no_auto_context === true) err.__noAutoContext = true;
        if (typeof message.error_code === 'string' && message.error_code) err.__errorCode = message.error_code;
        if (typeof message.error_snapshot === 'string' && message.error_snapshot) err.__errorSnapshot = message.error_snapshot;
        if (typeof message.error_reason === 'string') err.__errorReason = message.error_reason;
        item.reject(err);
      } else {
        if (message.compact_info && message.value && typeof message.value === 'object') {
          wmSet(rawReplyCompact, message.value, message.compact_info);
        }
        item.resolve(message.value);
      }
    },
    drain() {
      if (failure) {
        const errText = failure;
        const settled = !resourceFailure && !errText.startsWith('InternalError: out of memory') && pending.size === 0 && queue.length === 0;
        const out = outputs;
        lastHelpValue = undefined;
        if (settled) {
          active = false;
          completed = false;
          finalValue = undefined;
          failure = '';
          outputs = [];
          uncompactedOutputSlots = [];
          emittedDisplayBytes = 0;
          outputSize = 0;
          consoleBytes = 0;
        }
        return stringify({ type: 'done', error: errText, ...(settled ? { settled: true } : {}), output: out, human_session: humanPageSession });
      }
      if (completed) {
        if (pending.size) return stringify({ type: 'done', error: 'UI calls must be awaited before execution completes', human_session: humanPageSession });
        let resolvedFinal = finalValue;
        if (resolvedFinal && typeof resolvedFinal === 'object' && wmHas(appHandleLastView, resolvedFinal)) {
          const latestView = wmGet(appHandleLastView, resolvedFinal)();
          if (latestView) resolvedFinal = latestView;
        } else if (resolvedFinal === undefined && outputs.length === 0 && lastHelpValue !== undefined) {
          resolvedFinal = lastHelpValue;
        }
        const finalWasPreCompacted = Boolean(resolvedFinal && typeof resolvedFinal === 'object' && wmHas(viewCompactWire, resolvedFinal));
        resolvedFinal = materializeWireView(resolvedFinal);
        const value = clone(resolvedFinal);
        const serializedValue = stringify(value);
        if (outputSize + serializedValue.length > maxOutput || outputSize + utf8ByteLength(serializedValue) > maxOutput) {
          throw new Error('UI output exceeds byte limit');
        }
        const valueFitsModelCap =
          !finalWasPreCompacted &&
          (typeof value !== 'string' || (value.length <= maxReturnedText && utf8ByteLength(value) <= maxReturnedText)) &&
          !(value && typeof value === 'object' && typeof value.text === 'string' && (value.text.length > maxReturnedText || utf8ByteLength(value.text) > maxReturnedText));
        const uncompactedSerializedOutputs = uncompactedOutputSlots.length > 0 ? uncompactedOutputSlots.join('\\n') : '';
        for (const entry of windowRowCaches.values()) {
          if (!entry.snapshotId || !entry.canDeliverComplete || !entry.deliveryText) continue;
          const encodedBody = stringify(entry.deliveryText).slice(1, -1);
          if (!encodedBody) continue;
          if (
            (valueFitsModelCap && serializedValue.includes(encodedBody)) ||
            (uncompactedSerializedOutputs && uncompactedSerializedOutputs.includes(encodedBody))
          ) {
            entry.deliveredToModel = true;
          }
        }
        lastHelpValue = undefined;
        uncompactedOutputSlots = [];
        emittedDisplayBytes = 0;
        active = false;
        return stringify({
          type: 'done',
          value,
          output: outputs,
          human_session: humanPageSession,
        });
      }
      if (queue.length) return stringify(arrayShift.call(queue));
      return '';
    }
  }) });
})`);

let persistedHumanSession = null;

async function initGuest(preserveSession = false) {
  clearSleepTimer();
  sleepCount = 0;
  sleepTotalMs = 0;
  if (!preserveSession) {
    persistedHumanSession = null;
  }
  if (guest) {
    try {
      guest.dispose();
    } catch {
      // Old VM is discarded regardless of disposal error.
    }
    guest = null;
  }
  unhandled = 0;
  guest = await QuickJS.create({
    ...options,
    intrinsics: Intrinsics.ALL & ~Intrinsics.EVAL,
    onUnhandledRejection(_promise, _reason, handled) {
      unhandled += handled ? -1 : 1;
    },
  });
  deadline = Infinity;
  guest.withScope(() => {
    using initBridge = guest.evalBytecode(bridgeBytecode);
    using hostUtf8Fn = guest.newFunction("__hostUtf8Bytes", (strHandle) =>
      guest.newNumber(Buffer.byteLength(strHandle.toString(), "utf8")),
    );
    using hostCompactWinFn = guest.newFunction(
      "__hostCompactWindow",
      (rawHandle, ignoreDeltaHandle) =>
        guest.newString(
          formatCompactWindowTree(
            rawHandle.toString(),
            Boolean(
              ignoreDeltaHandle &&
              !ignoreDeltaHandle.isUndefined &&
              ignoreDeltaHandle.toString() === "true",
            ),
          ),
        ),
    );
    using bootResult = guest.callFunction(
      initBridge,
      guest.undefined,
      hostUtf8Fn,
      hostCompactWinFn,
    );
    void bootResult;
    guest.executePendingJobs();
  });
  if (preserveSession && persistedHumanSession) {
    evaluate(
      `__uiBridge.restoreHumanSession(${JSON.stringify(JSON.stringify(persistedHumanSession))})`,
      Infinity,
    );
  }
}

await initGuest();

let currentCode = "";
const errorHintModifier = limits.platform === "darwin" ? "cmd" : "ctrl";
function annotateGuestError(errMessage) {
  if (typeof errMessage !== "string") {
    return errMessage;
  }
  if (errMessage.startsWith("ReferenceError: setTimeout is not defined")) {
    return `${errMessage} (setTimeout is unavailable in this sandbox; actions settle automatically, or use await v.waitFor(...) to wait for a UI condition)`;
  }
  if (
    /^ReferenceError:\s*['"]?(?:v|app|w|win|p|page)['"]?\s+is\s+(?:not defined|not initialized)\b|^ReferenceError:\s*cannot access\s+['"]?(?:v|app|w|win|p|page)['"]?\s+before initialization/i.test(
      errMessage,
    )
  ) {
    return `${errMessage} (local variables do not persist across ui_exec calls; re-bind const app = await ui.app('...') and let v = await app.observe() in each call, or store data on state.*)`;
  }
  if (!errMessage.startsWith("TypeError: not a function")) {
    return errMessage;
  }
  if (/\.(?:text|url|title)\s*\(/.test(currentCode)) {
    return `${errMessage} (v.text, v.url, and v.title are plain strings, not functions; read them without ())`;
  }
  if (
    /(?:^|[^\w$.])ui\.(?:click|doubleClick|double_click|rightClick|right_click|clickMany|press|type|type_text|press_key|hotkey|run_actions|run_script|set_value|setValue|paste|observe|screenshot|capture|bring_to_front|bringToFront|invoke_menu|invokeMenu|list_windows|get_window_state)\s*\(/.test(
      currentCode,
    )
  ) {
    return `${errMessage} (ui has no such direct method; call v.click/v.type/v.press/v.hotkey(['${errorHintModifier}','s']) on an observed view v, or call ui.computer.<method>({...}))`;
  }
  if (
    /(?:^|[^\w$.])(?!computer\b)[A-Za-z_$][\w$]*\.(?:press_key|type_text|run_script|set_value|run_actions|get_window_state|list_windows|pickMenuItem)\s*\(/.test(
      currentCode,
    )
  ) {
    const menuHint =
      limits.platform === "darwin" ? " v.invokeMenu([...])," : "";
    return `${errMessage} (use v.press(key), v.hotkey(['${errorHintModifier}','s']), v.paste(text), v.type(text),${menuHint} or ui.computer.<method>({...}))`;
  }
  if (
    /\blist_windows\b/.test(currentCode) &&
    /\.(?:find|filter|map|forEach)\s*\(/.test(currentCode)
  ) {
    return `${errMessage} (list_windows returns {structuredContent: {windows: [...]}}; iterate res.structuredContent.windows)`;
  }
  return errMessage;
}

const interactivePageRoles = wordSet(
  "button link textbox searchbox combobox listbox option checkbox radio switch slider spinbutton menuitem menuitemcheckbox menuitemradio tab treeitem summary",
);
const primaryControlPageRoles = wordSet(
  "textbox searchbox combobox listbox checkbox radio switch slider spinbutton button menuitem menuitemcheckbox menuitemradio tab",
);
const landmarkPageRoles = wordSet(
  "heading dialog alertdialog alert status progressbar meter timer",
);
const namedSectionPageRoles = wordSet("region navigation main banner form");
function stripPriorSnapshotBlocks(prefix) {
  if (!prefix || !/(?:^|\n)### Snapshot\n```yaml\n/.test(prefix)) {
    return { cleanPrefix: prefix, hadPriorSnapshot: false };
  }
  let stripped = prefix.replace(
    /(?:^|\n)### Snapshot\n```yaml\n(?:```(?=\n|$)|[\s\S]*?(?:\n```(?=\n|$)|$))\n?/g,
    "\n",
  );
  const pageHeaderRe = /(?:^|\n)### Page(?=\n|$)/g;
  let match;
  let lastPageIdx = -1;
  while ((match = pageHeaderRe.exec(stripped)) !== null) {
    lastPageIdx = match.index + (stripped[match.index] === "\n" ? 1 : 0);
  }
  if (lastPageIdx >= 0) {
    stripped = stripped.slice(lastPageIdx);
  } else {
    stripped = stripped.replace(/^\n+/, "");
  }
  if (stripped && !stripped.endsWith("\n")) stripped += "\n";
  return { cleanPrefix: stripped, hadPriorSnapshot: true };
}
function extractHostPageSnapBounds(normalized) {
  const snap = findLastSnapshotYaml(normalized);
  if (snap) return snap;
  const allLines = normalized.split("\n");
  let firstTreeIdx = -1;
  let lastTreeIdx = -1;
  let treeLines = 0;
  for (let i = 0; i < allLines.length; i++) {
    const trimmed = allLines[i].trimStart();
    if (!trimmed) continue;
    const isHeader =
      /^(?:###\s|-\s+Page (?:URL|Title):|Page (?:URL|Title):|Viewport:|Note:)/i.test(
        trimmed,
      );
    if (!isHeader && trimmed.startsWith("- ")) {
      if (firstTreeIdx < 0) firstTreeIdx = i;
      lastTreeIdx = i;
      treeLines++;
    }
  }
  if (firstTreeIdx < 0 || treeLines === 0) return null;
  const prefixLines = allLines.slice(0, firstTreeIdx);
  const bodyLines = allLines.slice(firstTreeIdx, lastTreeIdx + 1);
  const bodyStart =
    prefixLines.length > 0 ? prefixLines.join("\n").length + 1 : 0;
  const body = bodyLines.join("\n");
  const bodyEnd = bodyStart + body.length;
  return { start: bodyStart, bodyStart, bodyEnd, body, fenced: false };
}
function formatCompactPageSnapshot(rawText) {
  if (typeof rawText !== "string" || !rawText) return rawText;
  const normalized =
    rawText.indexOf("\r") >= 0 ? rawText.replace(/\r\n/g, "\n") : rawText;
  const snap = extractHostPageSnapBounds(normalized);
  if (!snap) return rawText;
  const { cleanPrefix, hadPriorSnapshot } = snap.fenced
    ? stripPriorSnapshotBlocks(normalized.slice(0, snap.start))
    : { cleanPrefix: normalized.slice(0, snap.start), hadPriorSnapshot: false };
  const rawLines = snap.body ? snap.body.split("\n") : [];
  let nonEmptyLines = 0;
  let totalRefs = 0;
  for (const l of rawLines) {
    if (l.trim().length > 0) {
      nonEmptyLines++;
      if (/\[ref=[a-zA-Z0-9_-]+\]/.test(l)) totalRefs++;
    }
  }
  if (
    nonEmptyLines <= COMPACT_BYPASS_LINES &&
    nonEmptyLines <= MAX_COMPACT_VIEW_ITEMS &&
    totalRefs <= MAX_COMPACT_VIEW_ITEMS &&
    Buffer.byteLength(snap.body, "utf8") < COMPACT_BYPASS_BYTES
  ) {
    return hadPriorSnapshot
      ? cleanPrefix + normalized.slice(snap.start)
      : rawText;
  }
  const nodes = [];
  const stack = [];
  let anyTruncated = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trimStart();
    if (!trimmed) continue;
    const indent = line.length - trimmed.length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    let row = trimmed;
    if (row.startsWith("- '")) {
      const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
      if (quoted) {
        row =
          "- " + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
      }
    }
    const propMatch = /^-\s+\/(url|placeholder):\s*(.*)$/.exec(row);
    if (propMatch) {
      if (parent) {
        if (propMatch[1] === "url") parent.urlProp = propMatch[2].trim();
        else if (propMatch[1] === "placeholder")
          parent.placeholderProp = propMatch[2].trim();
      }
      continue;
    }
    const textMatch = /^-\s+text:\s*(.*)$/.exec(row);
    if (textMatch) {
      let val = textMatch[1].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!parent || !parent.inAriaHidden) {
        nodes.push({
          idx: nodes.length,
          kind: "text",
          indent,
          textVal: val,
          inDialog: Boolean(parent && parent.inDialog),
          inAriaHidden: false,
          hasElementChild: false,
        });
      }
      continue;
    }
    const elemMatch = /^-\s+([^\s"[\]:]+)(.*)$/.exec(row);
    if (!elemMatch) continue;
    const role = elemMatch[1].toLowerCase();
    let rest = elemMatch[2];
    let quotedName = "";
    const nameMatch = /^\s+("(?:[^"\\]|\\.)*")/.exec(rest);
    if (nameMatch) {
      quotedName = nameMatch[1];
      rest = rest.slice(nameMatch[0].length);
    }
    let ref = "";
    const keptAttrs = [];
    let ariaHidden = false,
      cursorPointer = false,
      focused = false,
      selected = false,
      checked = false,
      expanded = false,
      modal = false;
    const attrRe = /\s+\[([^\][\n]+)\]/g;
    let am;
    let lastAttrEnd = 0;
    while ((am = attrRe.exec(rest)) !== null) {
      if (
        am.index !== lastAttrEnd &&
        rest.slice(lastAttrEnd, am.index).trim() !== ""
      )
        break;
      lastAttrEnd = am.index + am[0].length;
      const attr = am[1].trim();
      if (attr.startsWith("ref=")) {
        ref = attr.slice(4);
      } else if (attr === "aria-hidden") {
        ariaHidden = true;
      } else if (attr === "cursor=pointer") {
        cursorPointer = true;
      } else {
        const lowAttr = attr.toLowerCase();
        if (lowAttr === "focused") focused = true;
        else if (lowAttr === "selected") selected = true;
        else if (lowAttr === "checked" || lowAttr.startsWith("checked="))
          checked = true;
        else if (lowAttr === "expanded" || lowAttr.startsWith("expanded="))
          expanded = true;
        else if (lowAttr === "modal") modal = true;
        keptAttrs.push("[" + attr + "]");
      }
    }
    const afterAttrs = rest.slice(lastAttrEnd);
    let inlineVal = "";
    const colonMatch = /^:\s+(.+)$/.exec(afterAttrs);
    if (colonMatch) inlineVal = colonMatch[1].trim();
    if (parent) parent.hasElementChild = true;
    const inDialog = Boolean(
      (parent && parent.inDialog) ||
      role === "dialog" ||
      role === "alertdialog" ||
      modal,
    );
    const inAriaHidden = Boolean((parent && parent.inAriaHidden) || ariaHidden);
    const node = {
      idx: nodes.length,
      kind: "elem",
      indent,
      role,
      quotedName,
      ref,
      keptAttrs,
      cursorPointer,
      focused,
      selected,
      checked,
      expanded,
      inlineVal,
      urlProp: "",
      placeholderProp: "",
      inDialog,
      inAriaHidden,
      hasElementChild: false,
    };
    nodes.push(node);
    stack.push(node);
  }
  const candidates = [];
  let textCount = 0;
  let totalMeaningfulItems = 0;
  for (const n of nodes) {
    if (n.inAriaHidden && !(interactivePageRoles.has(n.role) && n.quotedName))
      continue;
    if (n.kind === "text") {
      const preview = truncateCompactPreview(n.textVal, 180);
      if (!preview.text || isPurePunctuation(preview.text)) continue;
      totalMeaningfulItems++;
      if (textCount >= 80) {
        anyTruncated = true;
        continue;
      }
      if (preview.truncated) anyTruncated = true;
      textCount++;
      candidates.push({
        idx: n.idx,
        kind: "text",
        tier: n.inDialog ? 0 : 4,
        line:
          (n.inDialog ? "  " : "") + "- text: " + JSON.stringify(preview.text),
      });
      continue;
    }
    const isInteractive =
      interactivePageRoles.has(n.role) ||
      (n.cursorPointer && Boolean(n.quotedName || n.inlineVal)) ||
      n.focused ||
      n.selected ||
      n.checked ||
      n.expanded;
    const isLandmark =
      landmarkPageRoles.has(n.role) ||
      (namedSectionPageRoles.has(n.role) &&
        Boolean(n.quotedName) &&
        n.quotedName.length <= 120);
    let keep = false;
    if (isInteractive || isLandmark) {
      keep = true;
    } else if (!n.hasElementChild || n.inlineVal) {
      const rawLeaf = n.inlineVal || unquoteRowField(n.quotedName || "");
      const preview = truncateCompactPreview(rawLeaf, 180);
      if (preview.text && !isPurePunctuation(preview.text)) {
        keep = true;
      }
    }
    if (!keep) continue;
    totalMeaningfulItems++;
    let tier = 4;
    if (n.inDialog) tier = 0;
    else if (
      n.focused ||
      n.selected ||
      n.checked ||
      n.expanded ||
      n.role === "alert" ||
      n.role === "status"
    )
      tier = 1;
    else if (primaryControlPageRoles.has(n.role)) tier = 2;
    else if (n.role === "heading") tier = 3;
    const parts = [
      (n.inDialog && n.role !== "dialog" && n.role !== "alertdialog"
        ? "  - "
        : "- ") + n.role,
    ];
    if (n.quotedName) {
      const unquoted = unquoteRowField(n.quotedName);
      if (unquoted.length > 160 && !isInteractive) {
        const preview = truncateCompactPreview(unquoted, 160);
        anyTruncated = true;
        parts.push(JSON.stringify(preview.text));
      } else {
        parts.push(n.quotedName);
      }
    }
    for (const a of n.keptAttrs) parts.push(a);
    if (n.ref) parts.push("[ref=" + n.ref + "]");
    if (n.cursorPointer && n.role === "generic") parts.push("[cursor=pointer]");
    let rendered = parts.join(" ");
    if (n.inlineVal) {
      const preview = truncateCompactPreview(n.inlineVal, 180);
      if (preview.truncated) anyTruncated = true;
      rendered += ": " + preview.text;
    } else if (
      n.role === "link" &&
      n.urlProp &&
      n.urlProp !== "javascript:void(0)" &&
      n.urlProp !== "#"
    ) {
      const u = n.urlProp.length > 160 ? n.urlProp.slice(0, 160) : n.urlProp;
      rendered += ":\n" + (n.inDialog ? "    " : "  ") + "- /url: " + u;
    } else if (n.placeholderProp && !n.quotedName) {
      const preview = truncateCompactPreview(n.placeholderProp, 80);
      rendered +=
        ":\n" +
        (n.inDialog ? "    " : "  ") +
        "- /placeholder: " +
        preview.text;
    }
    candidates.push({
      idx: n.idx,
      kind: "elem",
      tier,
      line: rendered,
    });
  }
  const totalCount = Math.max(totalRefs, totalMeaningfulItems);
  const outLines = selectCompactCandidates(
    candidates,
    totalCount,
    anyTruncated,
  );
  const snapLead = normalized.slice(snap.start, snap.bodyStart);
  const suffix = normalized.slice(snap.bodyEnd);
  const sep = suffix.length > 0 && suffix[0] !== "\n" ? "\n" : "";
  return cleanPrefix + snapLead + outLines.join("\n") + sep + suffix;
}
function stripSnapshotAndPageFromPart(rawPartText) {
  const norm = rawPartText.replace(/\r\n/g, "\n");
  const withoutSnap = norm.replace(
    /(?:^|\n)### Snapshot\n```yaml\n(?:```(?=\n|$)|[\s\S]*?(?:\n```(?=\n|$)|$))\n?/g,
    "\n",
  );
  const withoutPage = withoutSnap.replace(
    /(?:^|\n)### Page\n(?:- [^\n]*\n)*(?:Viewport:[^\n]*\n?)?/g,
    "\n",
  );
  const lines = withoutPage.split("\n");
  const kept = lines.filter((l) => !/\[ref=[a-zA-Z0-9_-]+\]/.test(l));
  return kept.join("\n").trim();
}
function computeReplyCompactInfo(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.content)) {
    return null;
  }
  const parts = value.content;
  const winIdx = parts.findIndex(
    (p) =>
      p &&
      p.type === "text" &&
      typeof p.text === "string" &&
      (p.text.startsWith("window_id=") || p.text.startsWith('Window "')),
  );
  if (winIdx >= 0) {
    const rawPart = parts[winIdx].text;
    const compacted = formatCompactWindowTree(rawPart, false);
    if (compacted !== rawPart) {
      return {
        surface: "window",
        text: compacted,
        partText: compacted,
        rawPartText: rawPart,
      };
    }
    return null;
  }
  let lastSnapIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p && p.type === "text" && typeof p.text === "string") {
      const norm =
        p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
      if (
        findLastSnapshotYaml(norm) !== null ||
        /\[ref=[a-zA-Z0-9_-]+\]/.test(norm)
      ) {
        lastSnapIdx = i;
        break;
      }
    }
  }
  if (lastSnapIdx < 0) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      if (p && p.type === "text" && typeof p.text === "string") {
        const norm =
          p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
        if (extractHostPageSnapBounds(norm) !== null) {
          lastSnapIdx = i;
          break;
        }
      }
    }
  }
  if (lastSnapIdx < 0) return null;
  const compactParts = [];
  let partsChanged = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (
      i < lastSnapIdx &&
      p &&
      p.type === "text" &&
      typeof p.text === "string"
    ) {
      const norm =
        p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
      if (
        /(?:^|\n)### Snapshot\n```yaml\n/.test(norm) ||
        /\[ref=[a-zA-Z0-9_-]+\]/.test(norm)
      ) {
        partsChanged = true;
        const remainder = stripSnapshotAndPageFromPart(norm);
        if (remainder) {
          compactParts.push({ ...p, text: remainder });
        }
        continue;
      }
    }
    if (i === lastSnapIdx) {
      const compactedSnap = formatCompactPageSnapshot(p.text);
      if (compactedSnap !== p.text) partsChanged = true;
      compactParts.push({ ...p, text: compactedSnap });
      continue;
    }
    compactParts.push(p);
  }
  const rawJoined = parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
  const compactedJoined = compactParts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
  if (partsChanged || compactedJoined !== rawJoined) {
    return {
      surface: "page",
      text: compactedJoined,
      partText: compactedJoined,
      rawPartText: "",
      compactParts,
    };
  }
  return null;
}
function pump() {
  if (dead || !active || waiting) return;
  if (process.memoryUsage().rss > limits.rssBytes)
    return fail("UI RSS supervision limit exceeded");
  const text = evaluate(drain);
  if (typeof text !== "string") throw new Error("Invalid UI bridge result");
  if (!text) return;
  if (Buffer.byteLength(text) >= limits.maxProtocolBytes)
    throw new Error("UI protocol frame exceeds byte limit");
  const message = JSON.parse(text);
  if (message.type === "sleep") {
    if (!Number.isSafeInteger(message.id) || message.id >= 0) {
      return fail("Invalid UI sleep message");
    }
    const sleepId = message.id;
    const sleepExec = execution;
    const delay = Math.max(
      10,
      Math.min(2000, Math.round(Number(message.ms) || 200)),
    );
    if (
      sleepCount + 1 > MAX_EXEC_SLEEPS ||
      sleepTotalMs + delay > MAX_EXEC_SLEEP_MS
    ) {
      return fail("UI sleep budget exceeded");
    }
    sleepCount += 1;
    sleepTotalMs += delay;
    waiting = sleepId;
    clearSleepTimer();
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      if (dead || !active || waiting !== sleepId || execution !== sleepExec)
        return;
      waiting = 0;
      try {
        evaluate(
          "__uiBridge.reply(" +
            JSON.stringify(JSON.stringify({ id: sleepId, value: true })) +
            ")",
        );
        pump();
      } catch (error) {
        fail(`UI protocol or execution failed: ${error?.message ?? error}`);
      }
    }, delay);
    return;
  }
  if (message.type === "call") waiting = message.id;
  else if (message.type === "done") {
    active = false;
    if ("human_session" in message) {
      persistedHumanSession = message.human_session || null;
      delete message.human_session;
    }

    if (typeof message.error === "string") {
      message.error = annotateGuestError(message.error);
    }
    currentCode = "";
  } else throw new Error("Invalid UI bridge message");
  send({ ...message, execution });
}
async function receive(message) {
  if (dead) return;
  if (message.type === "reset") {
    if (active || waiting) throw new Error("Invalid UI reset while active");
    if (process.memoryUsage().rss > limits.rssBytes)
      return fail("UI RSS supervision limit exceeded");
    currentCode = "";
    await initGuest(message.preserve_session === true);
    send({ type: "reset_ok" });
    return;
  }
  if (message.type === "exec") {
    if (
      active ||
      waiting ||
      typeof message.code !== "string" ||
      !Number.isSafeInteger(message.execution)
    )
      throw new Error("Invalid UI execution");
    const wrappedSource =
      '__uiBridge.start(async function(ui) {\n"use strict";\n' +
      message.code +
      "\n})";
    let bytecode;
    deadline = performance.now() + limits.pumpMs;
    try {
      bytecode =
        typeof compiler.withScope === "function"
          ? compiler.withScope(() => compiler.compile(wrappedSource))
          : compiler.compile(wrappedSource);
    } catch (compileErr) {
      const rawMsg = String(compileErr?.message ?? compileErr);
      if (
        compileErr instanceof SyntaxError ||
        rawMsg.startsWith("SyntaxError:") ||
        rawMsg.startsWith("Compilation error: SyntaxError:")
      ) {
        const rawErr = rawMsg.startsWith("Compilation error: ")
          ? rawMsg.slice("Compilation error: ".length)
          : rawMsg;
        currentCode = message.code;
        const annotated = annotateGuestError(rawErr);
        currentCode = "";
        send({
          type: "done",
          execution: message.execution,
          error: annotated,
          settled: true,
          output: [],
        });
        return;
      }
      throw compileErr;
    } finally {
      deadline = Infinity;
    }
    execution = message.execution;
    currentCode = message.code;
    sleepCount = 0;
    sleepTotalMs = 0;
    active = true;
    evaluate(bytecode);
  } else if (message.type === "reply") {
    if (
      !active ||
      !waiting ||
      sleepTimer !== null ||
      message.execution !== execution ||
      message.id !== waiting
    )
      throw new Error("Invalid UI reply");
    waiting = 0;
    const compactInfo =
      typeof message.error === "string"
        ? null
        : computeReplyCompactInfo(message.value);
    const bridgeReply = compactInfo
      ? { ...message, compact_info: compactInfo }
      : message;
    const serializedReply = JSON.stringify(bridgeReply);
    deadline = performance.now() + limits.pumpMs;
    try {
      guest.withScope(() => {
        using bridgeObj = guest.global.getProp("__uiBridge");
        using replyFn = bridgeObj.getProp("reply");
        using argStr = guest.newString(serializedReply);
        using res = guest.callFunction(replyFn, bridgeObj, argStr);
        void res;
        guest.executePendingJobs();
        if (unhandled > 0)
          throw new Error("UI unhandled asynchronous rejection");
      });
    } finally {
      deadline = Infinity;
    }
  } else throw new Error("Invalid UI request");
  pump();
}
let input = Buffer.alloc(0);
let messageChain = Promise.resolve();
process.stdin.on("data", (chunk) => {
  if (dead) return;
  try {
    input = Buffer.concat([input, chunk]);
    const lines = [];
    for (;;) {
      const end = input.indexOf(10);
      if (end === -1) break;
      if (end >= limits.maxProtocolBytes)
        throw new Error("UI protocol frame exceeds byte limit");
      lines.push(input.subarray(0, end).toString("utf8"));
      input = input.subarray(end + 1);
    }
    if (input.length >= limits.maxProtocolBytes)
      throw new Error("UI protocol frame exceeds byte limit");
    for (const line of lines) {
      const parsed = JSON.parse(line);
      messageChain = messageChain
        .then(() => receive(parsed))
        .catch((error) =>
          fail(`UI protocol or execution failed: ${error?.message ?? error}`),
        );
    }
  } catch (error) {
    fail(`UI protocol or execution failed: ${error?.message ?? error}`);
  }
});
process.stdin.on("end", () => {
  dead = true;
  clearSleepTimer();
  process.exitCode = 0;
});
process.on("unhandledRejection", () =>
  fail("UI unhandled asynchronous rejection"),
);
const supervision = setInterval(() => {
  if (dead) {
    clearInterval(supervision);
    return;
  }
  try {
    if (process.memoryUsage().rss > limits.rssBytes)
      return fail("UI RSS supervision limit exceeded");
    pump();
  } catch {
    fail("UI execution exceeded its CPU or serialization budget");
  }
}, 10);
supervision.unref();
send({ type: "ready" });
