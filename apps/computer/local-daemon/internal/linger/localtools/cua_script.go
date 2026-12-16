package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// macScriptDescription replaces Cua's run_script description with the
// Computer's rules: background input only, and a bounded result.
const macScriptDescription = "Run a JavaScript program that drives apps on this Mac in ONE call: loops, waits, reads and checks between inputs, and only its return value comes back. Use it to repeat a flow over several items, such as open each result, read it and close it, instead of one model turn per input. The script is the body of an async function: use await and return a JSON value. The only API is cua:\n" +
	"- const app = await cua.getApp({pid, windowId}) or cua.getApp(\"Google Chrome\"); cua.sleep(ms), where ms must be a whole number: a fraction returns at once without waiting, and in the Computer's own browser one sleep lasts at most 1.5 s: wait for a page with app.waitFor; cua.listWindows({pid})\n" +
	"- app.getState({query?, max_elements?, timeout_ms?, since?: \"latest\", tree_format?: \"elements\"}) returns {tree_markdown, window_title, snapshot_id, pid, window_id, truncated?, elements?}; rows read as in get_window_state. It takes no screenshot, which costs seconds on a busy page, unless you pass include_screenshot: true. In a script the walk stops after 250 nodes and 1000 ms unless you pass max_elements and timeout_ms, which cuts a browser page: pass about 3000 and 4000 there\n" +
	"- app.query({role?, name?}) finds the elements whose label holds name, ignoring case, {element_token, role, label, frame}; app.waitFor({role?, name?, text?, gone?, timeout_ms?}) waits, at most 10000 ms, until the window shows (or no longer shows) them; text also matches static text\n" +
	"- app.click(t), doubleClick(t), typeText(text, t?), pressKey(\"escape\", t?), hotkey([\"cmd\",\"s\"]), scroll(t, \"down\", amount?), setValue(t, value), where t is {role, name, nth?}, whose name must equal the label exactly, spaces included (for a long label, query a short part of it and click the element_token it returns), an element_token, a row number of a getState() earlier in this same script (a row of a get_window_state call is its element_token string), or [x, y] pixels of its last screenshot\n" +
	"- cua.call(tool, args) for click, press_key, type_text, scroll, get_window_state or list_windows with their usual arguments. A script opens no app or URL: call launch_app as its own tool first.\n" +
	"Inputs go to the app in the background, as the other computer tools do; a control that reacts only to a real pointer needs the click tool with delivery_mode \"foreground\". A failed call throws (catch it to recover), and the error names the line. timeout_ms is the wall-time limit (default 60000, at most 100000); max_calls bounds driver calls (default 100, at most 500). A Skill that ships a script names it with script_file and passes its inputs as args, read in the script as the constant args. Return only what you need, such as extracted text; the result is cut at 40000 characters and carries no screenshots: call get_window_state to look at the window."

// scriptTimeoutMs bounds a script below the two-minute limit of one local
// tool call, so the Computer still answers when the script runs out of time.
const (
	scriptTimeoutMs        = 60000
	scriptMaxTimeoutMs     = 100000
	scriptResultCharacters = 40000
	scriptCallLogHead      = 4
	scriptCallLogTail      = 16
	// scriptCleanupMargin is the part of the call's remaining time kept for
	// the driver to end the script and answer, so a script that runs out of
	// time ends as a script error and not as an action of unknown outcome.
	scriptCleanupMargin = 15 * time.Second
)

func macScriptSchema() json.RawMessage {
	encoded, _ := json.Marshal(schema(map[string]any{
		"script":      map[string]any{"type": "string", "description": "JavaScript: the body of an async function. return the result."},
		"script_file": map[string]any{"type": "string", "description": "Instead of script: the absolute path of a .js file that a Skill ships, such as <skill dir>/scripts/read.js."},
		"args":        map[string]any{"type": "object", "description": "JSON values the script reads as the frozen constant args, such as {pid, window_id}."},
		"timeout_ms":  map[string]any{"type": "integer", "description": "Wall-time limit; default 60000, at most 100000."},
		"max_calls":   map[string]any{"type": "integer", "description": "Most driver calls; default 100, at most 500."},
	}))
	return encoded
}

// scriptForbidden are driver options a script may not use: foreground input
// would move the user's pointer and front windows without the Computer's
// takeover check, and the output-file options write outside the workspace.
var scriptForbidden = []string{"delivery_mode", "foreground", "screenshot_out_file", "debug_image_out", "out_file"}

// guardedScript puts args, DEADLINE and a guarded cua on the script's first
// line, so an error's line number still points into the body. The driver runs
// every cua call itself, so the guard checks each call as it runs: it copies
// the arguments to plain JSON, which is what the driver receives, and throws
// on an object key that names a forbidden option, however the script built
// it. A driver value with methods is wrapped wherever it sits in a result. The
// guard keeps its own references to the builtins it uses; the prelude then
// freezes the shared builtins and removes the function constructors. The body
// runs in strict mode with cua, globalThis, eval and Function shadowed. Before
// it runs, the prelude compiles the body on its own as one function body: one
// that does not compile alone could close the wrapper around it and reach the
// driver directly, so it is refused. DEADLINE is when the driver stops the
// script, in Unix milliseconds, so it can refuse an input whose result it
// could not verify in time. A script reads text, so getState takes no
// screenshot unless the script asks for one: Cua's default captures one per
// read, which took seconds on a busy page. The guard returns the window reads
// made after the script's last input beside its value, under scriptReadsKey:
// a read that started before an input finished, such as one beside an input
// the script did not await, is dropped, since it may show the page before
// that input,
// for scriptResultReads to take out. It keeps a read by the pid and window_id
// that Cua puts in every getState and get_window_state result, as in a tool
// read, so a script read lands on the same window key as the Computer's own. A positive inputLimit paces the script for the
// Computer's own browser: the guard waits a person's pause before each input,
// throws once the script tries to send more than inputLimit inputs, and
// refuses to open an app or URL, whose site checks run only in the Daemon's
// own launch_app and which could start Chrome with a pid the guard does not
// know. While the user's everyday Chrome runs as chrome, the guard refuses
// every key to it, every key that names no app, and every key whose
// arguments name an app or window of their own, which Cua lets override the
// app the call is made on. This is the rule tool calls follow: no key
// reaches the user's Chrome.
func guardedScript(args, body string, deadline int64, inputLimit int, chrome int, allowedApps ...*scriptAppAllowlist) string {
	var refusedPIDs []int
	if chrome > 0 {
		refusedPIDs = []int{chrome}
	}
	return guardedScriptWithRefusedPIDs(args, body, deadline, inputLimit, refusedPIDs, allowedApps...)
}

func guardedScriptWithRefusedPIDs(args, body string, deadline int64, inputLimit int, refusedPIDs []int, allowedApps ...*scriptAppAllowlist) string {
	pattern := make([]string, 0, len(scriptForbidden))
	for _, word := range scriptForbidden {
		pattern = append(pattern, regexp.QuoteMeta(word))
	}
	refusedPIDMap := make(map[string]bool, len(refusedPIDs))
	for _, pid := range refusedPIDs {
		if pid > 0 {
			refusedPIDMap[strconv.Itoa(pid)] = true
		}
	}
	hasRefusedKeyBrowser := len(refusedPIDMap) > 0
	refusedKeyPIDsJSON := "{}"
	if hasRefusedKeyBrowser {
		if b, err := json.Marshal(refusedPIDMap); err == nil {
			refusedKeyPIDsJSON = string(b)
		}
	}
	enforceApps := false
	allowedPIDsJSON := "{}"
	allowedWindowsJSON := "{}"
	allowedBundlesJSON := "{}"
	allowedNamesJSON := "{}"
	if len(allowedApps) > 0 && allowedApps[0] != nil {
		enforceApps = true
		pidMap := make(map[string]bool, len(allowedApps[0].PIDs))
		for _, pid := range allowedApps[0].PIDs {
			pidMap[strconv.Itoa(pid)] = true
		}
		winMap := make(map[string]bool, len(allowedApps[0].Windows))
		for _, wid := range allowedApps[0].Windows {
			winMap[strconv.Itoa(wid)] = true
		}
		bundleMap := make(map[string]bool, len(allowedApps[0].Bundles))
		for _, bundle := range allowedApps[0].Bundles {
			bundleMap[strings.ToLower(bundle)] = true
		}
		nameMap := make(map[string]bool, len(allowedApps[0].Names))
		for _, name := range allowedApps[0].Names {
			nameMap[strings.ToLower(name)] = true
		}
		if b, err := json.Marshal(pidMap); err == nil {
			allowedPIDsJSON = string(b)
		}
		if b, err := json.Marshal(winMap); err == nil {
			allowedWindowsJSON = string(b)
		}
		if b, err := json.Marshal(bundleMap); err == nil {
			allowedBundlesJSON = string(b)
		}
		if b, err := json.Marshal(nameMap); err == nil {
			allowedNamesJSON = string(b)
		}
	}
	source, _ := json.Marshal(`"use strict"; ` + body + "\n")
	return strings.ReplaceAll(`const args = Object.freeze(`+args+`), DEADLINE = `+strconv.FormatInt(deadline, 10)+`; const __guarded = (() => {
const keys = Object.keys, names = Object.getOwnPropertyNames, proto = Object.getPrototypeOf, define = Object.defineProperty, freeze = Object.freeze, isArray = Array.isArray;
const apply = Reflect.apply, stringify = JSON.stringify, parse = JSON.parse, test = RegExp.prototype.test, then = Promise.prototype.then, slice = Array.prototype.slice;
const plainProtos = [Object.prototype, Array.prototype, null], real = globalThis.cua;
const bad = /`+strings.Join(pattern, "|")+`/;
const limit = `+strconv.Itoa(inputLimit)+`, hasRefusedKeyBrowser = `+strconv.FormatBool(hasRefusedKeyBrowser)+`, refusedKeyPIDs = Object.assign(Object.create(null), `+refusedKeyPIDsJSON+`), rest = real.sleep, random = Math.random, floor = Math.floor; let sent = 0, reads = [], readChars = 0, inputs = 0;
const enforceApps = `+strconv.FormatBool(enforceApps)+`, allowedPIDs = Object.assign(Object.create(null), `+allowedPIDsJSON+`), allowedWindows = Object.assign(Object.create(null), `+allowedWindowsJSON+`), allowedBundles = Object.assign(Object.create(null), `+allowedBundlesJSON+`), allowedNames = Object.assign(Object.create(null), `+allowedNamesJSON+`);
const appAgnosticOps = {__proto__: null, list_windows: true, check_permissions: true, report_blocker: true};
const allowedAppCallOps = {__proto__: null, click: true, double_click: true, right_click: true, move_cursor: true, drag: true, scroll: true, type_text: true, set_value: true, press_key: true, hotkey: true, get_window_state: true, bring_to_front: true, set_window_frame: true};
const appErr = "COMPUTER_APP_NOT_APPROVED: script may only target approved apps";
const pidAllowed = p => typeof p === "number" && allowedPIDs[String(p)] === true;
const winAllowed = w => typeof w === "number" && allowedWindows[String(w)] === true;
const bundleAllowed = s => typeof s === "string" && allowedBundles[s.toLowerCase()] === true;
const nameAllowed = s => typeof s === "string" && allowedNames[s.toLowerCase()] === true;
const appStringAllowed = s => bundleAllowed(s) || nameAllowed(s);
const recordWindow = item => { if (item === null || typeof item !== "object" || !pidAllowed(item.pid)) return; if (typeof item.window_id === "number" && item.window_id > 0) allowedWindows[String(item.window_id)] = true; if (typeof item.windowId === "number" && item.windowId > 0) allowedWindows[String(item.windowId)] = true; };
const rememberWindows = (k, c, x) => { if (!enforceApps || x === null || typeof x !== "object") return; if (k === "listWindows" || k === "call" && c[0] === "list_windows") { const list = isArray(x) ? x : isArray(x.windows) ? x.windows : x.structuredContent && isArray(x.structuredContent.windows) ? x.structuredContent.windows : null; if (list) for (let i = 0; i < list.length; i++) recordWindow(list[i]); } else if (k === "getApp" || k === "getState" || k === "call" && c[0] === "get_window_state") { recordWindow(x); if (x.structuredContent) recordWindow(x.structuredContent); } };
const checkReroute = v => { if (v === null || typeof v !== "object") return; if (v.app !== undefined || v.target !== undefined || v.bundle_id !== undefined || v.bundleId !== undefined || v.window_id !== undefined || v.windowId !== undefined || v.scope !== undefined) throw new Error(appErr); if (v.pid !== undefined && !pidAllowed(v.pid)) throw new Error(appErr); const ks = keys(v); for (let i = 0; i < ks.length; i++) checkReroute(v[ks[i]]); };
const checkAppCall = (k, c, o) => { if (!enforceApps) return; if (o === real) { if (k === "getApp") { const t = c[0]; if (typeof t === "string") { if (!appStringAllowed(t)) throw new Error(appErr); } else if (t !== null && typeof t === "object") { if (t.scope !== undefined) throw new Error(appErr); if (t.window_id !== undefined && t.window_id !== null && !winAllowed(t.window_id)) throw new Error(appErr); if (t.windowId !== undefined && t.windowId !== null && !winAllowed(t.windowId)) throw new Error(appErr); let matched = false; if (t.pid !== undefined) { if (!pidAllowed(t.pid)) throw new Error(appErr); matched = true; } if (t.bundle_id !== undefined) { if (!bundleAllowed(t.bundle_id)) throw new Error(appErr); matched = true; } if (t.bundleId !== undefined) { if (!bundleAllowed(t.bundleId)) throw new Error(appErr); matched = true; } if (t.name !== undefined) { if (!appStringAllowed(t.name)) throw new Error(appErr); matched = true; } if (t.app !== undefined) { if (!appStringAllowed(t.app)) throw new Error(appErr); matched = true; } if (!matched) throw new Error(appErr); } else { throw new Error(appErr); } } else if (k === "call") { const opName = c[0], opArgs = c[1]; if (typeof opName === "string" && appAgnosticOps[opName] === true) return; if (typeof opName !== "string" || allowedAppCallOps[opName] !== true) throw new Error(appErr); if (opArgs === null || typeof opArgs !== "object" || !pidAllowed(opArgs.pid) || opArgs.app !== undefined || opArgs.target !== undefined || opArgs.bundle_id !== undefined || opArgs.bundleId !== undefined || opArgs.scope !== undefined) throw new Error(appErr); if (opArgs.window_id !== undefined && opArgs.window_id !== null && !winAllowed(opArgs.window_id)) throw new Error(appErr); if (opArgs.windowId !== undefined && opArgs.windowId !== null && !winAllowed(opArgs.windowId)) throw new Error(appErr); const ks = keys(opArgs); for (let i = 0; i < ks.length; i++) { const key = ks[i]; if (key === "pid" || key === "window_id" || key === "windowId") continue; checkReroute(opArgs[key]); } } else if (k !== "sleep" && k !== "listWindows") { throw new Error(appErr); } } else { if (typeof o.pid !== "number" || !pidAllowed(o.pid)) throw new Error(appErr); for (let i = 0; i < c.length; i++) checkReroute(c[i]); } };
const checkAppResult = (k, x) => { if (!enforceApps || k !== "getApp") return; if (x === null || typeof x !== "object" || typeof x.pid !== "number" || !pidAllowed(x.pid)) throw new Error(appErr); };
let uncertainFocus, pendingInput;
const reading = (k, c) => k === "getState" || k === "call" && c[0] === "get_window_state";
const keep = r => { if (r === null || typeof r !== "object" || typeof r.snapshot_id !== "string" || typeof r.pid !== "number" || typeof r.window_id !== "number") return; const read = {snapshot_id: r.snapshot_id, pid: r.pid, window_id: r.window_id}; for (const f of ["tree_markdown", "tree_diff", "since", "since_status"]) if (typeof r[f] === "string") read[f] = r[f]; const size = (read.tree_markdown || "").length + (read.tree_diff || "").length; reads[reads.length] = read; readChars += size; while (reads.length > `+strconv.Itoa(scriptReadsKept)+` || readChars > `+strconv.Itoa(scriptReadCharacters)+` && reads.length > 0) { const first = reads[0]; readChars -= (first.tree_markdown || "").length + (first.tree_diff || "").length; reads = apply(slice, reads, [1]); } };
const keyOps = {__proto__: null, hotkey: true, type_text: true, press_key: true, invoke_menu: true}, keyMethods = {__proto__: null, hotkey: true, typeText: true, pressKey: true};
const routes = v => v !== null && typeof v === "object" && (v.pid !== undefined || v.app !== undefined || v.target !== undefined || v.window_id !== undefined || v.windowId !== undefined);
const rerouted = c => { for (let i = 0; i < c.length; i++) if (routes(c[i])) return true; return false; };
const keyed = (k, c, o) => hasRefusedKeyBrowser && (k === "call" ? keyOps[c[0]] === true && (c[1] === null || typeof c[1] !== "object" || typeof c[1].pid !== "number" || refusedKeyPIDs[String(c[1].pid)] === true || c[1].app !== undefined || c[1].target !== undefined) : keyMethods[k] === true && (typeof o.pid !== "number" || refusedKeyPIDs[String(o.pid)] === true || rerouted(c)));
const launches = (k, c) => k === "launch" || k === "launchApp" || k === "call" && c[0] === "launch_app";
const inputMethods = {__proto__: null, click: true, doubleClick: true, rightClick: true, drag: true, scroll: true, typeText: true, pressKey: true, hotkey: true, setValue: true};
const inputOps = {__proto__: null, click: true, double_click: true, right_click: true, drag: true, scroll: true, type_text: true, press_key: true, hotkey: true, set_value: true, move_cursor: true, invoke_menu: true};
const input = (k, c) => inputMethods[k] === true || k === "call" && typeof c[0] === "string" && inputOps[c[0]] === true;
const check = v => { if (v !== null && typeof v === "object") { const ks = keys(v); for (let i = 0; i < ks.length; i++) { if (apply(test, bad, [ks[i]])) throw new Error("COMPUTER_SCRIPT_REFUSED: a script sends input in the background only and writes no files, so it may not use " + ks[i]); check(v[ks[i]]); } } };
const plain = v => { if (v === undefined || typeof v === "function") return undefined; const copy = parse(stringify(v)); check(copy); return copy; };
const live = v => { if (v === null || typeof v !== "object" && typeof v !== "function") return false; const p = proto(v); if (p !== plainProtos[0] && p !== plainProtos[1] && p !== plainProtos[2]) return true; const ks = keys(v); for (let i = 0; i < ks.length; i++) if (typeof v[ks[i]] === "function") return true; return false; };
const out = r => { if (live(r)) return wrap(r); if (r === null || typeof r !== "object") return r; const ks = keys(r); let c = null;
for (let i = 0; i < ks.length; i++) { const v = r[ks[i]], w = out(v); if (w === v) continue; if (!c) { c = proto(r) === plainProtos[1] ? [] : {}; for (let j = 0; j < ks.length; j++) define(c, ks[j], {value: r[ks[j]], enumerable: true, writable: true, configurable: true}); } define(c, ks[i], {value: w, enumerable: true, writable: true, configurable: true}); }
return c || r; };
const wrap = o => { const w = {}, seen = {};
for (let q = o; q && q !== plainProtos[0]; q = proto(q)) { const ns = names(q); for (let i = 0; i < ns.length; i++) { const k = ns[i]; if (k === "constructor" || seen[k]) continue; seen[k] = true;
define(w, k, {enumerable: true, get() { const v = o[k]; if (typeof v !== "function") return out(v); return function (...a) { let c = {length: a.length}; for (let i = 0; i < a.length; i++) define(c, i, {value: plain(a[i])});
if (limit > 0 && k === "typeText") { const given = c.length > 2 && c[2] !== null && typeof c[2] === "object" ? c[2] : {}; const t = {length: 3}; define(t, 0, {value: c[0]}); define(t, 1, {value: c[1]}); define(t, 2, {value: {delay_ms: `+strconv.Itoa(agentChromeTypeDelay)+`, ...given}}); c = t; }
if (k === "getState" && (c.length === 0 || c[0] === undefined || c[0] !== null && typeof c[0] === "object" && c[0].include_screenshot === undefined)) { const t = {length: 1}; define(t, 0, {value: {include_screenshot: false, ...(c.length > 0 && c[0] !== undefined ? c[0] : {})}}); c = t; }
if (limit > 0 && k === "sleep" && o === real && typeof c[0] === "number" && c[0] > `+strconv.Itoa(scriptSleepLimit)+`) { const t = {length: 1}; define(t, 0, {value: `+strconv.Itoa(scriptSleepLimit)+`}); c = t; }
const sends = input(k, c), fence = () => { reads = []; readChars = 0; inputs++; };
const run = () => { if (sends && uncertainFocus) throw uncertainFocus; if (sends) fence(); const at = inputs, r = apply(v, o, c); const seen = x => { checkAppResult(k, x); rememberWindows(k, c, x); if (sends) fence(); else if (reading(k, c) && at === inputs) keep(x); return out(x); }; const missed = e => { if (sends) fence(); if ((k === "click" || k === "call" && c[0] === "click") && e && e.op === "click" && e.code === "focus_unconfirmed") uncertainFocus = freeze(e); throw e; }; return r !== null && typeof r === "object" && typeof r.then === "function" ? apply(then, r, [seen, missed]) : seen(r); };
if (launches(k, c)) throw new Error("COMPUTER_SCRIPT_REFUSED: a script opens no app or URL, so the site checks of launch_app hold and the key rule knows every app the script reaches; call launch_app as its own tool");
checkAppCall(k, c, o);
if (keyed(k, c, o)) throw new Error(`+strconv.Quote(everydayChromeKeysRefused)+`);
if (!sends) return run();
if (limit > 0 && ++sent > limit) throw new Error("COMPUTER_SCRIPT_INPUT_LIMIT: a script sends at most " + limit + " inputs to the Computer's own browser; return what you have, look at the window, then continue in a new script");
const dispatch = () => limit <= 0 ? run() : apply(then, apply(rest, real, [`+strconv.Itoa(scriptInputPauseMin)+` + floor(random() * `+strconv.Itoa(scriptInputPauseSpan)+`)]), [run]);
const result = pendingInput ? apply(then, pendingInput, [dispatch]) : dispatch();
if (result && typeof result.then === "function") pendingInput = apply(then, result, [() => {}, () => {}]);
return result; }; }}); } }
return freeze(w); };
return {api: wrap(real), finish: async () => { await pendingInput; if (uncertainFocus) throw uncertainFocus; }, done: v => reads.length === 0 ? v : v === undefined ? {`+scriptReadsKey+`: reads} : {`+scriptReadsKey+`: reads, value: v}}; })();
try { new ((async function () {}).constructor)(`+string(source)+`); } catch (e) { throw new Error("COMPUTER_SCRIPT_REFUSED: the script is not one complete function body: " + e.message); }
for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(Object.getPrototypeOf(f), "constructor", {value: undefined, writable: false, configurable: false});
for (const b of [Object, Object.prototype, Array, Array.prototype, Function.prototype, Promise, Promise.prototype, JSON, Reflect, RegExp, RegExp.prototype, String.prototype, Symbol]) Object.freeze(b);
try { return __guarded.done(await (function (cua, globalThis, eval, Function) { return (async function () { "use strict"; `, "\n", " ") + body + scriptEpilogue
}

// scriptEpilogue closes what guardedScript opened.
const scriptEpilogue = "\n}).call(undefined); })(__guarded.api, undefined, undefined, undefined)); } finally { await __guarded.finish(); }"

// forbiddenKey reports whether value holds an object key that names word.
func forbiddenKey(value any, word string) bool {
	switch typed := value.(type) {
	case map[string]any:
		for key, inner := range typed {
			if strings.Contains(key, word) || forbiddenKey(inner, word) {
				return true
			}
		}
	case []any:
		for _, inner := range typed {
			if forbiddenKey(inner, word) {
				return true
			}
		}
	}
	return false
}

// scriptArguments checks a run_script call, reads a Skill's script file into
// script with args as a constant on its first line, and fits its time limit
// into what remains of the call after waiting for the desktop lane. In a
// reviewed Run, whose review scope is not empty, a script file runs only as
// the judge allowed it in that scope: the body it read and the args it saw.
func scriptArguments(ctx context.Context, arguments map[string]any, reviewScope string, inputLimit int, chrome int, allowedApps ...*scriptAppAllowlist) error {
	var refusedPIDs []int
	if chrome > 0 {
		refusedPIDs = []int{chrome}
	}
	return scriptArgumentsWithRefusedPIDs(ctx, arguments, reviewScope, inputLimit, refusedPIDs, allowedApps...)
}

func scriptArgumentsWithRefusedPIDs(ctx context.Context, arguments map[string]any, reviewScope string, inputLimit int, refusedPIDs []int, allowedApps ...*scriptAppAllowlist) error {
	for key := range arguments {
		switch key {
		case "script", "script_file", "args", "timeout_ms", "max_calls":
		default:
			return fmt.Errorf("run_script takes script or script_file, args, timeout_ms and max_calls, not %s: %w", key, errNotSent)
		}
	}
	script, _ := arguments["script"].(string)
	if path, _ := arguments["script_file"].(string); path != "" {
		if strings.TrimSpace(script) != "" {
			return fmt.Errorf("run_script takes script or script_file, not both: %w", errNotSent)
		}
		body, err := permission.SkillScript(path)
		if err == nil && reviewScope != "" {
			err = permission.TakeApprovedScript(reviewScope, path, body, arguments["args"], time.Now())
		}
		if err != nil {
			return fmt.Errorf("%s: %w", err.Error(), errNotSent)
		}
		script = body
	}
	// Forbidden driver options are looked for in the script's own code and
	// among the keys of args, which the script could hand to a driver call
	// whole; the values of args carry page and user text and are not.
	for _, word := range scriptForbidden {
		if strings.Contains(script, word) || forbiddenKey(arguments["args"], word) {
			return codedErrorf("COMPUTER_SCRIPT_REFUSED", "a script sends input in the background only and writes no files, so it may not use %s; send a foreground click with the click tool: %w", word, errNotSent)
		}
	}
	if strings.TrimSpace(script) == "" {
		return fmt.Errorf("run_script needs a script or script_file: %w", errNotSent)
	}
	values := map[string]any{}
	if raw, present := arguments["args"]; present {
		var ok bool
		if values, ok = raw.(map[string]any); !ok {
			return fmt.Errorf("run_script args must be an object: %w", errNotSent)
		}
	}
	encoded, err := json.Marshal(values)
	if err != nil {
		return fmt.Errorf("run_script args are not JSON: %w", errNotSent)
	}
	timeout, ok := arguments["timeout_ms"].(float64)
	if !ok || timeout <= 0 {
		timeout = scriptTimeoutMs
	}
	timeout = min(timeout, scriptMaxTimeoutMs)
	if deadline, ok := ctx.Deadline(); ok {
		left := float64((time.Until(deadline) - scriptCleanupMargin).Milliseconds())
		if left < 5000 {
			return codedErrorf("COMPUTER_BUSY", "too little of this call's time is left after waiting for other input; send the script again: %w", errNotSent)
		}
		timeout = min(timeout, left)
	}
	arguments["timeout_ms"] = timeout
	delete(arguments, "script_file")
	delete(arguments, "args")
	arguments["script"] = guardedScriptWithRefusedPIDs(string(encoded), script, time.Now().Add(time.Duration(timeout)*time.Millisecond).UnixMilli(), inputLimit, refusedPIDs, allowedApps...)
	return nil
}

// scriptReadsKey names the reads the guard adds to a script's return value.
// The guard keeps at most scriptReadsKept of them and scriptReadCharacters of
// tree text, the latest first kept: an Agent acts on its latest read, and a
// whole busy page is a few hundred thousand characters.
const (
	scriptReadsKey       = "__computer_reads"
	scriptReadsKept      = 4
	scriptReadCharacters = 2000000
)

// scriptValueCharacters is where Cua cuts a return value in a script's text.
const scriptValueCharacters = 8000

// The script engine reports exceptions by operation and timeouts by call log.
// Only a complete call log can establish that a refused click was the sole write.
func scriptInputError(result json.RawMessage) error {
	var reply struct {
		IsError    bool
		Structured struct {
			Error struct {
				Kind, Op, Code string
				Call           int
			}
			DriverCalls int `json:"driver_calls"`
			Calls       []struct {
				Call int
				Op   string
				OK   *bool
			}
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &reply) == nil && reply.IsError {
		s := reply.Structured
		if s.Error.Kind == "timeout" {
			// A numbered call is logged after dispatch returns or times out. The
			// engine increments driver_calls before validation, so that count
			// alone cannot identify a dispatched write.
			for _, call := range s.Calls {
				if (inputTools[call.Op] || call.Op == "set_value" || call.Op == "move_cursor" || call.Op == "launch_app") &&
					(call.OK == nil || !*call.OK) {
					return fmt.Errorf("script timed out with an unconfirmed %s call; inspect the window and do not replay the script: %w", call.Op, errOutcomeUnknown)
				}
			}
			return nil
		}
		if s.Error.Op != "click" {
			return nil
		}
		switch s.Error.Code {
		case "focus_unconfirmed":
			return errEditorFocusUnconfirmed
		case "editor_focus_refused":
			if s.Error.Call < 1 || s.Error.Call > len(s.Calls) || len(s.Calls) != s.DriverCalls {
				break
			}
			for i, call := range s.Calls {
				if call.Call != i+1 {
					return nil
				}
				if call.Call == s.Error.Call {
					if call.Op != "click" || call.OK == nil || *call.OK {
						return nil
					}
					continue
				}
				switch call.Op {
				case "get_app", "find", "wait_for", "sleep", "get_window_state", "list_windows", "list_apps", "verify_state", "zoom":
				default:
					return fmt.Errorf("editor focus was refused at call %d; other script input may have taken effect; do not replay the script", s.Error.Call)
				}
			}
			return errEditorFocusRefused
		}
	}
	return nil
}

// scriptResultReads takes the window reads the guard added to a script's
// return value out of the result, and puts the value the script returned
// back into the text Cua wrote for it. They are the script's reads after its
// last input, so the Computer's own reads before the next call can carry the
// tokens of those rows over, as they do for the Agent's own reads. A result
// without them is returned as it is.
func scriptResultReads(result json.RawMessage) (json.RawMessage, []windowRead) {
	var reply map[string]json.RawMessage
	var structured map[string]json.RawMessage
	var value map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || json.Unmarshal(reply["structuredContent"], &structured) != nil ||
		json.Unmarshal(structured["value"], &value) != nil {
		return result, nil
	}
	_, inner := value["value"]
	if _, ok := value[scriptReadsKey]; !ok || len(value) > 2 || len(value) == 2 && !inner {
		return result, nil
	}
	var reads []windowRead
	if json.Unmarshal(value[scriptReadsKey], &reads) != nil {
		return result, nil
	}
	returned := json.RawMessage("null")
	if inner {
		var compact bytes.Buffer
		if json.Compact(&compact, value["value"]) != nil {
			return result, nil
		}
		returned = compact.Bytes()
	}
	structured["value"] = returned
	text := string(returned)
	if runes := []rune(text); len(runes) > scriptValueCharacters {
		text = string(runes[:scriptValueCharacters]) + "…"
	}
	var content []map[string]any
	if json.Unmarshal(reply["content"], &content) == nil {
		for _, item := range content {
			if body, ok := item["text"].(string); ok {
				item["text"] = withReturnValue(body, text)
			}
		}
	}
	encodedContent, contentErr := json.Marshal(content)
	encodedStructured, structuredErr := json.Marshal(structured)
	if contentErr != nil || structuredErr != nil {
		return result, nil
	}
	reply["content"], reply["structuredContent"] = encodedContent, encodedStructured
	unwrapped, err := json.Marshal(reply)
	if err != nil {
		return result, nil
	}
	return unwrapped, reads
}

// withReturnValue replaces the return value line of a script's text, which
// runs to the console or call log section after it.
func withReturnValue(text, value string) string {
	const label = "\nreturn value: "
	start := strings.Index(text, label)
	if start < 0 {
		return text
	}
	start += len(label)
	end := len(text)
	for _, next := range []string{"\nconsole (", "\ncalls:\n"} {
		if at := strings.Index(text[start:], next); at >= 0 && start+at < end {
			end = start + at
		}
	}
	return text[:start] + value + text[end:]
}

// compactScriptResult keeps a script's result small in the model's context:
// the driver call log keeps its first and last lines, the text is cut at a
// fixed length, and the screenshots of the reads the script made are dropped.
// A screenshot the script did not return invites the model to second-guess
// the return value; get_window_state shows the window when it is needed.
func compactScriptResult(result json.RawMessage) json.RawMessage {
	var reply map[string]json.RawMessage
	var content []map[string]any
	if json.Unmarshal(result, &reply) != nil || json.Unmarshal(reply["content"], &content) != nil {
		return result
	}
	kept := []map[string]any{}
	for _, item := range content {
		if item["type"] != "text" {
			continue
		}
		if text, ok := item["text"].(string); ok {
			item["text"] = compactScriptText(text)
		}
		kept = append(kept, item)
	}
	encoded, err := json.Marshal(kept)
	if err != nil {
		return result
	}
	reply["content"] = encoded
	compacted, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return compacted
}

func compactScriptText(text string) string {
	head, calls, found := strings.Cut(text, "\ncalls:\n")
	if found {
		lines := strings.Split(strings.TrimRight(calls, "\n"), "\n")
		if len(lines) > scriptCallLogHead+scriptCallLogTail {
			omitted := len(lines) - scriptCallLogHead - scriptCallLogTail
			lines = append(append(lines[:scriptCallLogHead:scriptCallLogHead], fmt.Sprintf("  … %d calls omitted …", omitted)), lines[len(lines)-scriptCallLogTail:]...)
		}
		text = head + "\ncalls:\n" + strings.Join(lines, "\n")
	}
	if runes := []rune(text); len(runes) > scriptResultCharacters {
		text = string(runes[:scriptResultCharacters]) + "\n… the result was cut here; return less, such as only the fields you need."
	}
	return text
}
