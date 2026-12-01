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
  active = false,
  dead = false;
function send(message) {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text) >= limits.maxProtocolBytes)
    throw new Error("UI protocol frame exceeds byte limit");
  process.stdout.write(text + "\n");
}
function fail(message) {
  if (dead) return;
  dead = true;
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
  deadline = performance.now() + budgetMs;
  try {
    // Only bytecode produced by our own compiler enters the guest.
    const bytecode =
      source instanceof Uint8Array
        ? source
        : source === drain
          ? drain
          : compiler.compile(source);
    using value = guest.evalBytecode(bytecode);
    guest.executePendingJobs();
    if (unhandled > 0) throw new Error("UI unhandled asynchronous rejection");
    return value.typeof === "string" ? value.toString() : undefined;
  } finally {
    deadline = Infinity;
  }
}
// Functions, Promises and errors below originate inside the context. Go treats
// every bridge request as untrusted and applies its own limits and validation.
const bridgeBytecode = compiler.compile(`(() => {
  'use strict';
  const stringify = JSON.stringify, parse = JSON.parse;
  const pending = new Map();
  let queue = [], outputs = [], outputSize = 0, next = 0;
  let active = false, completed = false, finalValue = null, failure = '', epoch = 0;
  const maxCalls = ${limits.maxCalls}, maxOutput = ${limits.maxOutputBytes}, maxFrame = ${limits.maxProtocolBytes};
  const pasteModifier = ${JSON.stringify(limits.platform === "darwin" ? "cmd" : "ctrl")};
  const windowRowCaches = new Map();
  const appHandleCache = new Map();
  const clone = value => {
    const text = stringify(value);
    if (text === undefined) return null;
    if (text.length > maxFrame) throw new Error('UI value exceeds byte limit');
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
  const extractPageURL = text => {
    if (typeof text !== 'string' || !text) return '';
    const match = /^- Page URL:[ \\t]*(\\S+)/m.exec(text);
    return match ? match[1].trim() : '';
  };
  const extractPageTitle = text => {
    if (typeof text !== 'string' || !text) return '';
    const match = /^- Page Title:[ \\t]*([^\\r\\n]+)/m.exec(text);
    return match ? match[1].trim() : '';
  };
  const call = (owner, namespace, method, args) => {
    if (owner !== epoch || !active || completed) return Promise.reject(new Error('UI execution is not active'));
    // Serialize before taking an ID: a thrown argument must not leave a gap
    // in the call sequence that the Daemon validates.
    const argumentsValue = clone(args === undefined ? {} : args);
    if (++next > maxCalls) {
      failure = 'UI call limit exceeded';
      return Promise.reject(new Error(failure));
    }
    if ((namespace === 'browser' && !(method === 'take_screenshot' && !argumentsValue?.expectedObservation)) || namespace === 'computer') ++revisions[namespace];
    const id = next;
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    queue.push({ type: 'call', id, namespace, method, arguments: argumentsValue });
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
      const space = item.indexOf(' ');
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
      if (targetRole && candRole === targetRole) score += overlap > 0 ? 5 : 1;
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
  const isNumericIndex = value => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) || (typeof value === 'string' && /^\\d+$/.test(value));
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
  const extractSnapshotLines = text => {
    const raw = text.split('\\n');
    if (!/^### Snapshot\\n\`\`\`yaml\\n/m.test(text)) return raw;
    const out = [];
    let sawHeader = false, inYaml = false;
    for (const line of raw) {
      if (!inYaml) {
        if (line === '### Snapshot') { sawHeader = true; continue; }
        if (sawHeader && line === '\`\`\`yaml') { inYaml = true; sawHeader = false; continue; }
        sawHeader = false;
        continue;
      }
      if (line === '\`\`\`') { inYaml = false; continue; }
      out.push(line);
    }
    return out;
  };
  const countSnapshotElementLines = text => extractSnapshotLines(text).filter(line => line.trim().length > 0).length;
  const hasInteractiveSnapshotControl = text => extractSnapshotLines(text).some(line => {
    const trimmed = line.trimStart();
    return /^- (?:'?(?:link|button|textbox|searchbox|combobox|heading)\\b)/.test(trimmed) || trimmed.includes('[cursor=pointer]');
  });
  const needsSPAHydrationRetry = text => {
    const count = countSnapshotElementLines(text);
    if (count === 0) return true;
    return count < 25 && !hasInteractiveSnapshotControl(text);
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
    'COMPUTER_APP_NOT_APPROVED',
    'COMPUTER_WINDOW_MISMATCH',
    'COMPUTER_MULTI_APP_BATCH',
    'COMPUTER_MULTI_APP_SCRIPT',
    'COMPUTER_TARGET_REQUIRED',
    'BROWSER_UNAVAILABLE',
    'BROWSER_DISCONNECTED',
    'BROWSER_TOKEN_REJECTED',
    'BROWSER_FILE_ACCESS_DISABLED',
    'UI_LOOP_GUARD',
  ]);
  const structuredErrorCodePattern = /\\b(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]+\\b/g;
  const shouldAttachAutoContext = err => {
    if (!active || completed || failure) return false;
    if (err && typeof err === 'object' && err.__noAutoContext === true) return false;
    const msg = typeof err === 'string' ? err : errorText(err);
    if (!msg) return false;
    const codes = msg.match(structuredErrorCodePattern);
    if (!codes) return true;
    for (const code of codes) {
      if (
        fatalAutoContextCodes.has(code) ||
        code.startsWith('COMPUTER_PERMISSION_') ||
        code.startsWith('BROWSER_CONNECTION_') ||
        code.startsWith('FILE_URL_')
      ) {
        return false;
      }
    }
    return true;
  };
  const attachViewContext = async (error, readFreshText) => {
    if (!shouldAttachAutoContext(error)) throw error;
    const baseMsg = errorText(error);
    let freshText = '';
    try {
      freshText = String((await readFreshText()) || '').trim();
    } catch {
      throw error;
    }
    if (!freshText) throw error;
    const clipped = freshText.length > 4000 ? freshText.slice(0, 4000) + '\\n...(truncated)' : freshText;
    throw new Error(baseMsg + '\\nCurrent view after failure:\\n' + clipped);
  };
  const parseWindowView = (cacheKey, result, text, isFullTreeRead = true, turnEpoch = 0) => {
    const sc = result && typeof result.structuredContent === 'object' && result.structuredContent ? result.structuredContent : null;
    const stamp = /^.*?\\bsnapshot_id=(s[0-9a-f]+)\\b/.exec(text);
    const snapshotId = (typeof sc?.snapshot_id === 'string' && sc.snapshot_id) || (stamp ? stamp[1] : '');
    const sinceStatus = typeof sc?.since_status === 'string' ? sc.since_status : '';
    const isNoChange = sinceStatus === 'no_change' || /\\bsince_status=no_change\\b/.test(text);
    const isDiff = sinceStatus === 'diff' || /\\bsince_status=diff\\b/.test(text) || (/^since\\s+s[0-9a-f]+:/m.test(text) && !isNoChange);
    const reindexed = sinceStatus === 'reindexed' || (typeof sc?.tree_diff === 'string' && /^reindexed:/m.test(sc.tree_diff)) || /^reindexed:/m.test(text);
    const sinceMatch = /^since\\s+(s[0-9a-f]+):/m.exec(text) || /\\bsince=(s[0-9a-f]+)\\b/.exec(text);
    const baselineId = (typeof sc?.since === 'string' && sc.since) || (sinceMatch ? sinceMatch[1] : '');
    const prev = windowRowCaches.get(cacheKey);
    const baselineMatches = Boolean(prev && prev.rows.size > 0 && baselineId && prev.snapshotId === baselineId);
    if ((isDiff || isNoChange) && !reindexed && !baselineMatches) {
      windowRowCaches.delete(cacheKey);
      return { snapshotId, rows: new Map(), baselineMismatch: true };
    }
    let rows;
    if (isNoChange && baselineMatches) {
      rows = new Map(prev.rows);
    } else {
      rows = (isDiff && !reindexed && baselineMatches) ? new Map(prev.rows) : new Map();
      for (const line of text.split('\\n')) {
        if (isDiff) {
          const removedRange = /^\\s*-\\s+\\[(\\d+)\\.\\.(\\d+)\\](?:\\s|$)/.exec(line);
          if (removedRange) {
            const start = Number(removedRange[1]), end = Number(removedRange[2]);
            if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && end - start <= 100000) {
              for (let id = start; id <= end; id++) rows.delete(String(id));
            }
            continue;
          }
        }
        const match = /^\\s*(?:([-+~])\\s+)?\\[(\\d+)\\]\\s+([^\\s"]+)(?:\\s+("(?:[^"\\\\]|\\\\.)*"))?(?:\\s+=\\s+(?:"(?:[^"\\\\]|\\\\.)*"|[^\\s()\\[\\]]+))?(?:\\s+\\(([^()\\n]*(?:\\([^()\\n]*\\)[^()\\n]*)*)\\))?(?=\\s|$)/.exec(line);
        if (!match) continue;
        if (isDiff && match[1] === '-') {
          rows.delete(match[2]);
          continue;
        }
        rows.set(match[2], { role: match[3], quotedName: match[4] || '', desc: match[5] ? match[5].trim() : '' });
      }
    }
    if (!isFullTreeRead || rows.size === 0) {
      windowRowCaches.delete(cacheKey);
    } else if (snapshotId) {
      windowRowCaches.set(cacheKey, { snapshotId, rows: new Map(rows), autoDiffEpoch: turnEpoch });
    }
    return { snapshotId, rows, baselineMismatch: false };
  };
  const resolveWindowTarget = (snapshotId, rows, targetOrRole, name) => {
    if (!snapshotId) throw new Error('Window snapshot_id unavailable; observe again.');
    if (name === undefined && isExplicitWindowToken(targetOrRole)) {
      const trimmed = targetOrRole.trim();
      const colon = trimmed.indexOf(':');
      const tokSnap = trimmed.slice(0, colon);
      const tokIdx = trimmed.slice(colon + 1);
      if (tokSnap !== snapshotId) {
        throw new Error('Element token ' + trimmed + ' belongs to snapshot ' + tokSnap + ', not current ' + snapshotId + '; observe again or use an index from the latest v.text.');
      }
      targetOrRole = tokIdx;
    }
    if (name === undefined && isNumericIndex(targetOrRole)) {
      const idx = String(targetOrRole);
      if (!rows.has(idx)) {
        const candidates = [];
        for (const [id, entry] of rows.entries()) {
          if (candidates.length >= 20) break;
          const label = entry.quotedName || (entry.desc ? '(' + entry.desc + ')' : '');
          candidates.push('[' + id + '] ' + entry.role + (label ? ' ' + label : ''));
        }
        throw new Error('No control with index [' + idx + '] in current window observation; inspect v.text or call v.observe().' + formatCandidates(candidates));
      }
      return snapshotId + ':' + idx;
    }
    const matched = [];
    const untitledDescMatched = [];
    const titledDescMatched = [];
    const candidates = [];
    const wanted = stringify(name);
    const wantedDesc = typeof name === 'string' ? name : '';
    for (const [id, entry] of rows.entries()) {
      const hasQuoted = Boolean(entry.quotedName && entry.quotedName !== '""');
      const display = hasQuoted ? entry.quotedName : (entry.desc ? stringify(entry.desc) : entry.quotedName);
      if (candidates.length < 500 && display) candidates.push(entry.role + ' ' + display);
      if (entry.role === targetOrRole) {
        if (entry.quotedName === wanted) matched.push(id);
        else if (wantedDesc && entry.desc === wantedDesc) {
          if (!hasQuoted) untitledDescMatched.push(id);
          else titledDescMatched.push(id);
        }
      }
    }
    const resolved = matched.length > 0 ? matched : (untitledDescMatched.length > 0 ? untitledDescMatched : titledDescMatched);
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
    const verifyPageRef = (snapshot, ref) => {
      const normalized = normalizePageRef(ref);
      if (!normalized) throw new Error('Expected a ref such as "e4" from v.text');
      const needle = '[ref=' + normalized + ']';
      const lines = extractSnapshotLines(textOf(snapshot));
      if (lines.some(line => line.includes(needle)) || (snapshot._meta?.inlineGenericRows ?? []).some(row => row.includes(needle)))
        return normalized;
      throw new Error('Ref ' + normalized + ' is not in the current snapshot; observe again or copy a ref from v.text.');
    };
    const buildPageView = (snapshot, revision, ui) => {
      const read = async () => {
        const pending = b.snapshot({});
        const nextRevision = revisions.browser;
        return buildPageView(await pending, nextRevision, ui);
      };
      const snapshotText = ui.text(snapshot);
      const pageURL = typeof snapshot?.structuredContent?.url === 'string'
        ? snapshot.structuredContent.url.trim()
        : extractPageURL(snapshotText);
      const pageTitle = typeof snapshot?.structuredContent?.title === 'string'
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
      const resolveTarget = (roleOrRef, name) => isDirectPageRef(roleOrRef)
        ? verifyPageRef(snapshot, roleOrRef)
        : ui.ref(snapshot, roleOrRef, name);
      const capture = async () => {
        checkRevision();
        if (!expectedObservation) throw new Error('Capture requires a current viewport observation');
        const pending = b.take_screenshot({type: 'png', expectedObservation});
        const nextRevision = revisions.browser;
        const frame = await pending;
        if (nextRevision !== revisions.browser || !frame._meta?.viewportObservation || !frame.content.some(p => p.type === 'image'))
          throw new Error('Viewport capture unavailable; observe again');
        const nextSnapshot = {...snapshot, _meta: {...snapshot._meta, viewportObservation: frame._meta.viewportObservation}};
        return Object.freeze({...frame, ...buildPageView(nextSnapshot, nextRevision, ui)});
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
        const next = buildPageView(receipt, nextRevision, ui);
        if (receipt._meta?.viewportObservation && nextRevision === revisions.browser) {
          if (!visual) return Object.freeze({...receipt, ...next});
          try {
            return await next.capture();
          } catch (error) {
            return Object.freeze({...receipt, text: next.text, visual_status: 'unavailable', visual_error: errorText(error)});
          }
        }
        return Object.freeze({...receipt, text: next.text, visual_status: 'unavailable'});
      };
      const act = async (method, argumentsForView) => {
        checkRevision();
        const pending = b[method](argumentsForView());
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
        const next = result.content?.some(p => p.type === 'text' && /^### Snapshot\\n\`\`\`yaml\\n/m.test(p.text))
          ? buildPageView(result, nextRevision, ui) : await read();
        return Object.freeze({...result, ...next});
      };
      return Object.freeze({
        ...(snapshot._meta?.bot_wall ? { _meta: snapshot._meta } : {}),
        text: snapshotText,
        url: pageURL,
        title: pageTitle,
        observe: read,
        capture,
        clickAt,
        screenshot: opts => b.take_screenshot({type: 'jpeg', ...(opts && typeof opts === 'object' ? opts : {})}),
        click: (roleOrRef, name) => act('click', () => ({target: resolveTarget(roleOrRef, name)})),
        hover: (roleOrRef, name) => act('hover', () => ({target: resolveTarget(roleOrRef, name)})),
        type: (roleOrRef, nameOrText, maybeText) => act('type', () => {
          if (maybeText === undefined && isDirectPageRef(roleOrRef)) {
            return {target: verifyPageRef(snapshot, roleOrRef), text: String(nameOrText)};
          }
          return {target: ui.ref(snapshot, roleOrRef, nameOrText), text: maybeText};
        }),
        select: (roleOrRef, nameOrValues, maybeValues) => act('select_option', () => {
          if (maybeValues === undefined && isDirectPageRef(roleOrRef)) {
            return {target: verifyPageRef(snapshot, roleOrRef), values: nameOrValues};
          }
          return {target: ui.ref(snapshot, roleOrRef, nameOrValues), values: maybeValues};
        }),
        press: key => act('press_key', () => {
          if (typeof key !== 'string' || !key) throw new Error('press requires a non-empty key name');
          return {key};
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
      });
    };
    return Object.freeze({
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
      for (const line of extractSnapshotLines(snapshotText)) {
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
        const pageURL = extractPageURL(snapshotText) || lastPageURL;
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
    page(url, opts) {
      const ui = this;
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
      return (async () => {
        const read = async () => {
          const pending = b.snapshot({});
          const revision = revisions.browser;
          return buildPageView(await pending, revision, ui);
        };
        let didNavigateHTTP = false;
        if (typeof url === 'string') {
          const target = url.trim();
          const forceReload = Boolean(opts && typeof opts === 'object' && opts.reload === true);
          const isHTTP = /^https?:\\/\\//i.test(target);
          if (!forceReload && isHTTP && target && lastPageURL && lastPageURL === target) {
            const current = await read();
            if (!current._meta?.bot_wall?.detected && current.url === target) return current;
          }
          const navResult = await b.navigate({url: target});
          didNavigateHTTP = isHTTP;
          lastPageURL = (isHTTP && !navResult?._meta?.bot_wall?.detected) ? target : '';
        } else if (url !== undefined) {
          await b.navigate({url});
        }
        // Return the observed page itself: scripts read v.text right after
        // navigating, and every view can observe again.
        let view = await read();
        if (didNavigateHTTP && !view._meta?.bot_wall?.detected && needsSPAHydrationRetry(view.text)) {
          try {
            await b.wait_for({time: 0.2});
          } catch {}
          view = await read();
        }
        return view;
      })();
    },
    window(pid, window_id) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(window_id) || window_id <= 0)
        throw new Error('A window requires positive numeric process and window identifiers');
      const cacheKey = pid + ':' + window_id;
      const prefix = 'window_id=' + window_id + ' pid=' + pid + ' ';
      const hydrateView = async (result, revision, fallbackOpts, isFullTreeRead = true) => {
        const state = result.content?.find(part => part.type === 'text' && part.text.startsWith(prefix));
        if (!state) {
          if (!isFullTreeRead) windowRowCaches.delete(cacheKey);
          return view(result, revision, { snapshotId: '', rows: new Map(), baselineMismatch: false });
        }
        const parsed = parseWindowView(cacheKey, result, state.text, isFullTreeRead, owner);
        if (parsed.baselineMismatch) {
          const priorImages = Array.isArray(result.content) ? result.content.filter(part => part && part.type === 'image') : [];
          const fullPending = c.get_window_state({...(fallbackOpts || {}), pid, window_id});
          const fullRevision = revisions.computer;
          const fullResult = await fullPending;
          const fullContent = Array.isArray(fullResult.content) ? [...fullResult.content] : [];
          if (priorImages.length > 0 && !fullContent.some(part => part && part.type === 'image')) {
            fullContent.push(...priorImages);
          }
          const mergedResult = {...fullResult, content: fullContent};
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
          const fullParsed = fullState ? parseWindowView(cacheKey, mergedResult, fullState.text, true, owner) : { snapshotId: '', rows: new Map(), baselineMismatch: false };
          return view(mergedResult, fullRevision, fullParsed);
        }
        return view(result, revision, parsed);
      };
      const observe = async opts => {
        const extra = opts && typeof opts === 'object' ? {...opts} : {};
        const forceFull = extra.full === true;
        delete extra.full;
        if (extra.screenshot === true) {
          extra.include_screenshot = true;
          if (extra.include_accessibility_tree === undefined) extra.include_accessibility_tree = true;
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
          Boolean(cached && cached.autoDiffEpoch === owner && cached.rows.size > 0);
        if (canAutoDiff) extra.since = 'latest';
        const fallbackOpts = extra.include_screenshot === true ? {include_screenshot: true} : null;
        const pending = c.get_window_state({...extra, pid, window_id});
        const revision = revisions.computer;
        return hydrateView(await pending, revision, fallbackOpts, !isFiltered);
      };
      const screenshot = () => c.get_window_state({pid, window_id, include_screenshot: true, include_accessibility_tree: false, display_only: true});
      const bringToFront = () => c.bring_to_front({pid, window_id});
      const view = (result, revision, parsed) => {
        const parts = Array.isArray(result.content) ? result.content : [];
        const stateIndex = parts.findIndex(part => part.type === 'text' && part.text.startsWith(prefix));
        const state = stateIndex >= 0 ? parts[stateIndex] : undefined;
        let text = state?.text ?? 'Window tree unavailable; inspect the result or observe again.';
        if (stateIndex >= 0) {
          const notes = parts
            .slice(stateIndex + 1)
            .filter(part => part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '')
            .map(part => part.text);
          if (notes.length > 0) {
            text += '\\n\\n' + notes.join('\\n');
          }
        }
        const dispatchWindowCall = async (method, buildArgs) => {
          const pending = c[method](buildArgs());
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
          return hydrateView(res, nextRevision);
        };
        const send = async (method, buildArgs) => {
          if (revision !== revisions.computer) throw new Error('Window observation expired; observe again');
          return dispatchWindowCall(method, buildArgs);
        };
        // Keyboard actions address the window by pid/window_id without relying
        // on snapshot element_tokens, so chaining await v.hotkey(...) then
        // await v.press(...) without reassigning v stays valid.
        const sendKey = (method, buildArgs) => dispatchWindowCall(method, buildArgs);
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
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item)};
          }
          if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item[0], item[1])};
          }
          if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.role === 'string') {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item.role, item.name)};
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
        return Object.freeze({
          ...result,
          pid,
          window_id,
          text,
          observe,
          screenshot,
          bringToFront,
          bring_to_front: bringToFront,
          click: (roleOrIdx, nameOrOpts, maybeOpts) => send('click', () => {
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
            if (visual !== undefined && visual !== 'always' && visual !== 'if_changed')
              throw new Error('Unsupported window visual mode; use always or if_changed');
            if (delivery_mode !== undefined && delivery_mode !== 'background' && delivery_mode !== 'foreground')
              throw new Error('Unsupported window delivery_mode; use background or foreground');
            const args = coords
              ? {pid, window_id, x: coords.x, y: coords.y}
              : {pid, window_id, element_token: byDirect
                  ? resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx)
                  : resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrOpts)};
            if (visual !== undefined) args.visual = visual;
            if (delivery_mode !== undefined) args.delivery_mode = delivery_mode;
            return args;
          }),
          clickMany,
          type: (roleOrIdx, nameOrValue, maybeValue) => {
            if (nameOrValue === undefined && maybeValue === undefined && typeof roleOrIdx === 'string') {
              return sendKey('type_text', () => ({pid, window_id, text: roleOrIdx}));
            }
            return send('type_text', () => {
              if (isRoleNameTuple(roleOrIdx) && maybeValue === undefined) {
                if (nameOrValue === undefined) throw new Error('type requires text');
                return {pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx[0], roleOrIdx[1]), text: String(nameOrValue)};
              }
              if (maybeValue === undefined && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx))) {
                if (nameOrValue === undefined) throw new Error('type requires text');
                return {pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx), text: String(nameOrValue)};
              }
              if (maybeValue === undefined) throw new Error('type requires text');
              return {pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrValue), text: String(maybeValue)};
            });
          },
          setValue: (roleOrIdx, nameOrValue, maybeValue) => send('set_value', () => {
            if (isRoleNameTuple(roleOrIdx) && maybeValue === undefined) {
              return {pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx[0], roleOrIdx[1]), value: nameOrValue};
            }
            if (maybeValue === undefined && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx))) {
              return {pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx), value: nameOrValue};
            }
            return {pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrValue), value: maybeValue};
          }),
          paste: async text => {
            const payload = String(text);
            let previous = null;
            let canPreserveClipboard = false;
            try {
              const prior = await c.clipboard_read({});
              const sc = prior && typeof prior.structuredContent === 'object' ? prior.structuredContent : null;
              // Only use clipboard_write + paste hotkey when clipboard_read
              // confirms plain text we can faithfully restore; otherwise fall
              // back to type_text so non-text (image/file) clipboards are never
              // clobbered.
              if (sc && typeof sc.text === 'string' && sc.text.length > 0 && sc.has_image !== true && sc.is_text !== false) {
                previous = sc.text;
                canPreserveClipboard = true;
              }
            } catch {
              canPreserveClipboard = false;
            }
            if (!canPreserveClipboard) {
              const typedResult = await c.type_text({pid, window_id, text: payload});
              return hydrateView(typedResult, revisions.computer);
            }
            let pastedResult;
            try {
              await c.clipboard_write({text: payload});
              pastedResult = await c.hotkey({pid, window_id, keys: [pasteModifier, 'v']});
            } finally {
              if (previous !== null) {
                try {
                  const current = await c.clipboard_read({});
                  if (current?.structuredContent?.text === payload) {
                    await c.clipboard_write({text: previous});
                  }
                } catch {}
              }
            }
            return hydrateView(pastedResult, revisions.computer);
          },
          press: (keyOrObj, ...rest) => {
            if (keyOrObj && typeof keyOrObj === 'object' && !Array.isArray(keyOrObj) && typeof keyOrObj.key === 'string') {
              return sendKey('press_key', () => (keyOrObj.modifiers ? {pid, window_id, key: keyOrObj.key, modifiers: keyOrObj.modifiers} : {pid, window_id, key: keyOrObj.key}));
            }
            if (rest.length === 1 && Array.isArray(rest[0])) {
              return sendKey('press_key', () => ({pid, window_id, key: keyOrObj, modifiers: rest[0]}));
            }
            if (rest.length >= 1 && typeof keyOrObj === 'string' && rest.every(x => typeof x === 'string')) {
              return sendKey('hotkey', () => ({pid, window_id, keys: [keyOrObj, ...rest]}));
            }
            if (typeof keyOrObj === 'string' && keyOrObj.includes('+')) {
              const parts = splitKeyCombo(keyOrObj);
              if (parts.length >= 2) return sendKey('hotkey', () => ({pid, window_id, keys: parts}));
            }
            return sendKey('press_key', () => ({pid, window_id, key: keyOrObj}));
          },
          hotkey: (...args) => sendKey('hotkey', () => {
            let keys = args[0];
            if (args.length > 1 && args.every(x => typeof x === 'string')) {
              keys = args;
            } else if (typeof keys === 'string' && keys.includes('+')) {
              keys = splitKeyCombo(keys);
            } else if (keys && typeof keys === 'object' && !Array.isArray(keys) && Array.isArray(keys.keys)) {
              keys = keys.keys;
            }
            return {pid, window_id, keys};
          }),
        });
      };
      const unread = () => { throw new Error('Read the window first: let v = await ui.window(pid, window_id).observe()'); };
      return Object.freeze({
        observe,
        screenshot,
        bringToFront,
        bring_to_front: bringToFront,
        get text() { return unread(); },
        get click() { return unread(); },
        get clickMany() { return unread(); },
        get type() { return unread(); },
        get setValue() { return unread(); },
        get paste() { return unread(); },
        get press() { return unread(); },
        get hotkey() { return unread(); },
      });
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
      const extractModalWindowId = res => {
        const ids = res?._meta?.modal_window_ids ?? res?.structuredContent?.modal_window_ids;
        if (!Array.isArray(ids)) return 0;
        for (const raw of ids) {
          const num = Number(raw);
          if (Number.isSafeInteger(num) && num > 0) return num;
        }
        return 0;
      };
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
      const sortBestWindow = list => {
        if (!Array.isArray(list) || !list.length) return null;
        const sorted = [...list].sort((a, b) => {
          const aVis = a.is_on_screen !== false && a.on_screen !== false ? 1 : 0;
          const bVis = b.is_on_screen !== false && b.on_screen !== false ? 1 : 0;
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
      const normalizeAppName = value => String(value || '').trim().toLowerCase().replace(/\\.app$/i, '').replace(/[\\s_-]+/g, '');
      const targetNorm = normalizeAppName(target);
      const matchAppWindow = list => {
        if (!Array.isArray(list)) return null;
        const exact = list.filter(w => String(w.app_name || '').trim().toLowerCase() === targetLower);
        if (exact.length) return sortBestWindow(exact);
        const partial = list.filter(w => {
          const appName = String(w.app_name || '').trim().toLowerCase();
          if (!appName) return false;
          if (appName.includes(targetLower)) return true;
          return targetNorm.length >= 2 && normalizeAppName(appName).includes(targetNorm);
        });
        return sortBestWindow(partial);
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
          const launchArgs = isBundleId ? {bundle_id: target} : {name: target};
          if (hasUrls) launchArgs.urls = options.urls;
          const launched = await c.launch_app(launchArgs);
          const sc = launched?.structuredContent;
          if (sc && Number.isSafeInteger(sc.pid) && sc.pid > 0) {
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
        throw new Error('No visible window found for app ' + stringify(target) + ' (pid ' + pid + ')');
      };
      const runWithAppWindow = async (explicitWid, fn) => {
        const hasExplicitWid = Number.isSafeInteger(explicitWid) && explicitWid > 0;
        const usedFastPath = !hasExplicitWid && (pendingModalWindowId > 0 || windowResolvedFresh || fromCache);
        const wasCached = !hasExplicitWid && fromCache;
        let wid = await resolveWindow(explicitWid);
        let res;
        try {
          res = await fn(pid, wid);
        } catch (error) {
          if (!shouldAttachAutoContext(error)) throw error;
          if (wasCached) {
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
        saveAppCache();
        return res;
      };
      const observe = async (observeOpts) => {
        const optsObj = observeOpts && typeof observeOpts === 'object' ? {...observeOpts} : {};
        const explicitWid = optsObj.window_id;
        delete optsObj.window_id;
        lastView = await runWithAppWindow(explicitWid, (p, w) => ui.window(p, w).observe(optsObj));
        lastRevision = revisions.computer;
        return lastView;
      };
      const ensureView = async () => {
        if (lastView && lastRevision === revisions.computer && pendingModalWindowId === 0 && (modalWindowId === 0 || modalWindowId === currentWindowId)) {
          return lastView;
        }
        return observe();
      };
      const actOnApp = async (method, args) => {
        const v = await ensureView();
        const next = await v[method](...args);
        const nextModal = extractModalWindowId(next);
        if (nextModal > 0 && nextModal !== currentWindowId) {
          modalWindowId = nextModal;
          pendingModalWindowId = nextModal;
          lastView = null;
          lastRevision = -1;
          saveAppCache();
        } else if (hasWindowSnapshot(next, currentWindowId)) {
          lastView = next;
          lastRevision = revisions.computer;
          saveAppCache();
        } else {
          // Post-action result carries no snapshot for currentWindowId (for
          // example a modal closed); clear cached view so the next action re-resolves.
          lastView = null;
          lastRevision = -1;
          if (modalWindowId > 0 && currentWindowId === modalWindowId) {
            modalWindowId = 0;
            pendingModalWindowId = 0;
            currentWindowId = 0;
            appHandleCache.delete(targetLower);
          } else {
            saveAppCache();
          }
        }
        return next;
      };
      const bringToFront = () => runWithAppWindow(0, (p, w) => ui.window(p, w).bringToFront());
      return Object.freeze({
        get pid() { return pid; },
        get windowId() { return currentWindowId; },
        windows: () => c.list_windows({pid}),
        window: (wid) => ui.window(pid, wid ?? currentWindowId),
        observe,
        screenshot: () => runWithAppWindow(0, (p, w) => ui.window(p, w).screenshot()),
        bringToFront,
        bring_to_front: bringToFront,
        click: (...args) => actOnApp('click', args),
        clickMany: (...args) => actOnApp('clickMany', args),
        type: (...args) => actOnApp('type', args),
        setValue: (...args) => actOnApp('setValue', args),
        paste: (...args) => actOnApp('paste', args),
        press: (...args) => actOnApp('press', args),
        hotkey: (...args) => actOnApp('hotkey', args),
      });
    },
    help(topic = "") {
      if (typeof topic !== 'string' || topic.length > 256) throw new Error('UI help requires a topic');
      return call(owner, 'help', topic, {});
    },
    emit(value) {
      if (owner !== epoch || !active || completed) throw new Error('UI execution is not active');
      const copy = clone(value), size = stringify(copy).length;
      if (outputSize + size > maxOutput) {
        failure = 'UI output exceeds byte limit'; throw new Error(failure);
      }
      outputSize += size; outputs.push(copy);
    }
    });
  };
  Object.defineProperty(globalThis, 'state', { value: Object.create(null) });
  // Scripts habitually log. Console lines join this execution's output within
  // a quarter of its byte budget, so a log never crowds out the return value;
  // later lines are dropped instead of failing the script.
  const utf8Bytes = text => {
    let size = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) size += 1;
      else if (code < 0x800) size += 2;
      else if (code >= 0xd800 && code < 0xdc00 && i + 1 < text.length) { size += 4; i++; }
      else size += 3;
    }
    return size;
  };
  let consoleBytes = 0;
  const log = (...values) => {
    if (!active || completed) return;
    const line = values.map(value => {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return errorText(value);
      try { return stringify(value) ?? String(value); } catch { return String(value); }
    }).join(' ');
    const size = utf8Bytes(stringify(line));
    if (consoleBytes + size > Math.floor(maxOutput / 4) || outputSize + size > maxOutput) return;
    consoleBytes += size; outputSize += size; outputs.push(line);
  };
  Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log, info: log, warn: log, error: log, debug: log }) });
  Object.defineProperty(globalThis, '__uiBridge', { value: Object.freeze({
    start(fn) {
      if (active || pending.size) throw new Error('UI runtime is busy');
      queue = []; outputs = []; outputSize = 0; consoleBytes = 0; next = 0;
      completed = false; failure = ''; finalValue = null; active = true;
      fn(makeUI(++epoch)).then(value => { finalValue = value; completed = true; }, error => {
        failure = errorText(error); completed = true;
      });
    },
    reply(text) {
      const message = parse(text), item = pending.get(message.id);
      if (!item) throw new Error('Unknown UI reply');
      pending.delete(message.id);
      if (typeof message.error === 'string') {
        const err = new Error(message.error);
        if (message.no_auto_context === true) err.__noAutoContext = true;
        item.reject(err);
      } else {
        item.resolve(message.value);
      }
    },
    drain() {
      if (failure) return stringify({ type: 'done', error: failure, output: outputs });
      if (completed) {
        if (pending.size) return stringify({ type: 'done', error: 'UI calls must be awaited before execution completes' });
        const value = clone(finalValue);
        if (outputSize + stringify(value).length > maxOutput) throw new Error('UI output exceeds byte limit');
        active = false;
        return stringify({ type: 'done', value, output: outputs });
      }
      if (queue.length) return stringify(queue.shift());
      return '';
    }
  }) });
})()`);

async function initGuest() {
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
  evaluate(bridgeBytecode, Infinity);
}

await initGuest();

let currentCode = "";
function annotateGuestError(errMessage) {
  if (typeof errMessage !== "string") {
    return errMessage;
  }
  if (errMessage.startsWith("ReferenceError: setTimeout is not defined")) {
    return `${errMessage} (setTimeout is unavailable in this sandbox; actions settle automatically, so remove setTimeout and await the next action directly)`;
  }
  if (!errMessage.startsWith("TypeError: not a function")) {
    return errMessage;
  }
  if (/\.(?:text|url|title)\s*\(/.test(currentCode)) {
    return `${errMessage} (v.text, v.url, and v.title are plain strings, not functions; read them without ())`;
  }
  if (
    /(?:^|[^\w$.])(?!computer\b)[A-Za-z_$][\w$]*\.(?:press_key|type_text|run_script)\s*\(|(?:^|[^\w$.])ui\.run_script\s*\(/.test(
      currentCode,
    )
  ) {
    return `${errMessage} (use v.press(key), v.hotkey(['cmd','s']), v.paste(text), v.type(text), or ui.computer.<method>({...}))`;
  }
  return errMessage;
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
  if (message.type === "call") waiting = message.id;
  else if (message.type === "done") {
    active = false;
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
    await initGuest();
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
    execution = message.execution;
    currentCode = message.code;
    active = true;
    evaluate(
      '__uiBridge.start(async function(ui) {\n"use strict";\n' +
        message.code +
        "\n})",
    );
  } else if (message.type === "reply") {
    if (
      !active ||
      !waiting ||
      message.execution !== execution ||
      message.id !== waiting
    )
      throw new Error("Invalid UI reply");
    waiting = 0;
    evaluate(
      "__uiBridge.reply(" + JSON.stringify(JSON.stringify(message)) + ")",
    );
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
