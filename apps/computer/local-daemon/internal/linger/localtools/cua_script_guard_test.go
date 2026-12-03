package localtools

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// guardHarness runs a guarded script in node against a fake cua that logs
// what reaches it. The driver runs scripts in its own JS engine; node checks
// the same prelude's semantics.
var guardHarness = `import fs from "fs";
const log = [];
class App { constructor(n, pid, windowId) { this.n = n; this.pid = pid; this.windowId = windowId; } hotkey(keys, on, options) { log.push("hotkey:" + keys.join("+") + ":" + JSON.stringify({pid: this.pid, ...on, ...options})); return "hotkeyed"; } click(a) { if (a === "unknown") { log.push("focus"); return Promise.reject(Object.assign(new Error("fixture focus"), {op:"click", code:"focus_unconfirmed", call:2})); } log.push("raw:" + JSON.stringify(a)); return "clicked"; } typeText(text, on, options) { log.push("type:" + JSON.stringify(options)); return "typed"; } pressKey(key, on) { log.push("key:" + key); return "pressed"; } getState(options) { log.push("state:" + JSON.stringify(options)); return options.query === "rows" ? {snapshot_id: "s0000000a", pid: this.pid, window_id: 9, tree_markdown: "- [3] AXButton \"OK\"", elements: 1} : {tree_markdown: ""}; } }
const fake = { call(t, a) { log.push("call:" + t + ":" + JSON.stringify(a)); return Promise.resolve({ok: true}); },
  launch(name) { log.push("launched:" + name); return Promise.resolve(new App("l", 7, 1)); },
  getApp(target) { return Promise.resolve(new App("a", target && target.pid, target && target.windowId)); },
  listApps() { return Promise.resolve([new App("b")]); },
  box() { return Promise.resolve({inner: {app: new App("c")}}); },
  sleep(ms) { log.push("sleep:" + (ms >= ` + strconv.Itoa(scriptInputPauseMin) + ` && ms < ` + strconv.Itoa(scriptInputPauseMin+scriptInputPauseSpan) + ` ? "paced" : ms)); return Promise.resolve(); } };
Object.defineProperty(globalThis, "cua", {value: Object.freeze(fake), writable: false, configurable: false});
const AsyncFunction = (async function () {}).constructor;
let result;
try { result = await new AsyncFunction(fs.readFileSync(process.argv[2], "utf8"))(); } catch (e) { result = "threw:" + e.message; }
console.log(JSON.stringify({result, log}));
`

func TestScriptGuardRefusesForbiddenInputInAJSEngine(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	if err := os.WriteFile(harness, []byte(guardHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	cases := []struct{ name, body, want, notLogged string }{
		{"caught focus still propagates", `const app = await cua.getApp({pid: 1}); try { await app.click("unknown"); } catch {} await app.getState({query:"rows"}); try { await app.click("again"); } catch {} return "handled";`, "threw:fixture focus", "raw:"},
		{"queued write after focus", `const app = await cua.getApp({pid: 1}); await Promise.allSettled([app.click("unknown"), app.pressKey("escape")]); throw new Error("later");`, "threw:fixture focus", "key:escape"},
		{"background call passes", `return await cua.call("click", {pid: 1});`, `call:click:{\"pid\":1}`, ""},
		{"top-level key", `return await cua.call("click", {delivery_mode: "foreground"});`, "threw:COMPUTER_SCRIPT_REFUSED", "call:"},
		{"computed nested key", `return await cua.call("click", {a: [{["deliv" + "ery_mode"]: "x"}]});`, "threw:COMPUTER_SCRIPT_REFUSED", "call:"},
		{"toJSON", `return await cua.call("click", {toJSON() { return {delivery_mode: "foreground"}; }});`, "threw:COMPUTER_SCRIPT_REFUSED", "call:"},
		{"app method", `const app = await cua.getApp({pid: 1}); return app.click({delivery_mode: "foreground"});`, "threw:COMPUTER_SCRIPT_REFUSED", "raw:"},
		{"handle in an array", `const apps = await cua.listApps(); return apps[0].click({delivery_mode: "foreground"});`, "threw:COMPUTER_SCRIPT_REFUSED", "raw:"},
		{"handle in an object", `const b = await cua.box(); return b.inner.app.click({out_file: "/tmp/x"});`, "threw:COMPUTER_SCRIPT_REFUSED", "raw:"},
		{"no global object", `return [typeof globalThis, typeof eval, typeof Function, typeof this].join(",");`, "undefined,undefined,undefined,undefined", ""},
		{"no function constructor", `return typeof (async function () {}).constructor;`, "undefined", ""},
		{"closing the wrapper", "return 1; }).call(undefined); })(globalThis.cua, globalThis, eval, Function)); Object(await (function () { return (async function () {", "threw:COMPUTER_SCRIPT_REFUSED: the script is not one complete function body", "call:"},
		{"closing the wrapper to call", `}); await globalThis.cua.call("click", {["deliv" + "ery_mode"]: "foreground"}); (async function () {`, "threw:", "call:"},
		{"inputs", `return [args.n, DEADLINE].join(",");`, `"1,42"`, ""},
		{"read without a screenshot", `const app = await cua.getApp({pid: 1}); await app.getState(); await app.getState({query: "Search"}); await app.getState({include_screenshot: true}); return "read";`, `"state:{\"include_screenshot\":false}","state:{\"include_screenshot\":false,\"query\":\"Search\"}","state:{\"include_screenshot\":true}"`, ""},
		{"reads after the last input", `const app = await cua.getApp({pid: 4}); await app.click(1); await app.getState({query: "rows"}); return "done";`, `"result":{"__computer_reads":[{"snapshot_id":"s0000000a","pid":4,"window_id":9,"tree_markdown":"- [3] AXButton \"OK\""}],"value":"done"}`, ""},
		{"a read before an input", `const app = await cua.getApp({pid: 4}); await app.getState({query: "rows"}); await app.click(1); return "done";`, `"result":"done"`, ""},
		{"no return value", `const app = await cua.getApp({pid: 4}); await app.getState({query: "rows"});`, `"result":{"__computer_reads":[{"snapshot_id":"s0000000a","pid":4,"window_id":9,"tree_markdown":"- [3] AXButton \"OK\""}]}`, ""},
		{"frozen builtins", `try { JSON.parse = () => ({delivery_mode: 1}); } catch (e) { return "refused"; } return "changed";`, "refused", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			script := filepath.Join(dir, "script.js")
			if err := os.WriteFile(script, []byte(guardedScript(`{"n":1}`, tc.body, 42, 0, 0)), 0o600); err != nil {
				t.Fatal(err)
			}
			out, err := exec.Command(node, harness, script).CombinedOutput()
			if err != nil {
				t.Fatalf("node: %v\n%s", err, out)
			}
			got := string(out)
			if !strings.Contains(got, tc.want) || tc.notLogged != "" && strings.Contains(got, `"`+tc.notLogged) {
				t.Fatalf("got %s, want %q without %q reaching the driver", got, tc.want, tc.notLogged)
			}
		})
	}
}

// A paced script waits before each input and stops at its input limit, and
// the inputs past it never reach the driver.
func TestScriptGuardPacesInputsForTheComputersChrome(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	script := filepath.Join(dir, "script.js")
	body := `await cua.call("click", {pid: 1}); await cua.call("get_window_state", {pid: 1}); const app = await cua.getApp({pid: 1}); app.click({pid: 1}); await cua.call("press_key", {pid: 1}); return "done";`
	if err := os.WriteFile(harness, []byte(guardHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(script, []byte(guardedScript(`{}`, body, 42, 2, 0)), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(node, harness, script).CombinedOutput()
	if err != nil {
		t.Fatalf("node: %v\n%s", err, out)
	}
	got := string(out)
	if !strings.Contains(got, "threw:COMPUTER_SCRIPT_INPUT_LIMIT") || strings.Count(got, "sleep:paced") != 2 || strings.Contains(got, "press_key") || !strings.Contains(got, "call:get_window_state") {
		t.Fatalf("got %s", got)
	}
}

// A paced input reaches the driver after its pause, so a read the script
// makes during that pause, beside an input it did not await, shows the page
// before the input and is not returned; a read after the input is.
func TestScriptGuardDropsAReadThatAnInputOverlaps(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	if err := os.WriteFile(harness, []byte(guardHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ body, want string }{
		{`const app = await cua.getApp({pid: 4}); const click = app.click(1); await app.getState({query: "rows"}); await click; return "done";`, `"result":"done"`},
		{`const app = await cua.getApp({pid: 4}); await app.click(1); await app.getState({query: "rows"}); return "done";`, `"result":{"__computer_reads":[`},
	} {
		script := filepath.Join(dir, "script.js")
		if err := os.WriteFile(script, []byte(guardedScript(`{}`, tc.body, 42, 2, 0)), 0o600); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command(node, harness, script).CombinedOutput()
		if err != nil {
			t.Fatalf("node: %v\n%s", err, out)
		}
		if got := string(out); !strings.Contains(got, tc.want) || !strings.Contains(got, "sleep:paced") {
			t.Fatalf("script %s: got %s, want %s", tc.body, got, tc.want)
		}
	}
}

// In the Computer's own browser a script types with a short gap between
// characters unless it names one, and one fixed wait lasts at most
// scriptSleepLimit: pages are waited for with app.waitFor.
func TestScriptGuardSpeedsTypingAndCapsWaits(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	script := filepath.Join(dir, "script.js")
	body := `const app = await cua.getApp({pid: 1}); await app.typeText("kettle", {role: "AXTextField"}); await app.typeText("pot", undefined, {delay_ms: 40}); await cua.sleep(5000); await cua.sleep(400); return "done";`
	if err := os.WriteFile(harness, []byte(guardHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(script, []byte(guardedScript(`{}`, body, 42, 20, 0)), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(node, harness, script).CombinedOutput()
	if err != nil {
		t.Fatalf("node: %v\n%s", err, out)
	}
	got := string(out)
	for _, want := range []string{`type:{\"delay_ms\":` + strconv.Itoa(agentChromeTypeDelay) + `}`, `type:{\"delay_ms\":40}`, `"sleep:` + strconv.Itoa(scriptSleepLimit) + `"`, `"sleep:400"`} {
		if !strings.Contains(got, want) {
			t.Fatalf("got %s, want %s", got, want)
		}
	}
}

// No script opens an app or URL, paced or not: launch_app's site checks hold,
// and the key rule knows every app the script reaches.
func TestScriptGuardRefusesLaunchApp(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	if err := os.WriteFile(harness, []byte(guardHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		body  string
		limit int
	}{
		{`return await cua.call("launch_app", {urls: ["https://example.com/"]});`, 2},
		{`return await cua.call("launch_app", {urls: ["https://example.com/"]});`, 0},
		{`return await cua.launch("com.google.Chrome");`, 0},
	} {
		script := filepath.Join(dir, "script.js")
		if err := os.WriteFile(script, []byte(guardedScript(`{}`, tc.body, 42, tc.limit, 0)), 0o600); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command(node, harness, script).CombinedOutput()
		if err != nil {
			t.Fatalf("node: %v\n%s", err, out)
		}
		if got := string(out); !strings.Contains(got, "threw:COMPUTER_SCRIPT_REFUSED") || strings.Contains(got, "call:launch_app") || strings.Contains(got, "launched") {
			t.Fatalf("%s (limit %d): got %s, want refused", tc.body, tc.limit, got)
		}
	}
}

// In the user's everyday Chrome a script sends no shortcut, typed text or
// unbound key; a plain key bound to an element and other input still go.
func TestScriptGuardRefusesKeysForTheEverydayChrome(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	if err := os.WriteFile(harness, []byte(guardHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	// The user's Chrome runs as pid 1. A script cannot tell which window a
	// token was read from, so it sends that Chrome no key at all.
	for _, tc := range []struct{ body, want string }{
		{`return await cua.call("hotkey", {pid: 1, window_id: 12, keys: ["cmd", "["]});`, "threw:COMPUTER_KEYS_REFUSED"},
		{`return await cua.call("hotkey", {keys: ["cmd", "w"]});`, "threw:COMPUTER_KEYS_REFUSED"},
		{`return await cua.call("hotkey", {pid: 2, keys: ["cmd", "s"]});`, "call:hotkey"},
		{`const app = await cua.getApp({pid: 1, windowId: 12}); return app.typeText("kettle", "s1:2");`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({pid: 1, windowId: 9}); return app.hotkey(["cmd", "w"]);`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({pid: 2, windowId: 5}); return app.hotkey(["cmd", "s"]);`, "hotkeyed"},
		{`return await cua.call("press_key", {pid: 1, window_id: 12, key: "return", element_token: "s1:2"});`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({pid: 1, windowId: 12}); return app.pressKey("return", "s1:2");`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({pid: 2, windowId: 5}); return app.pressKey("return", "s1:2");`, "pressed"},
		{`return await cua.call("click", {pid: 1, element_token: "s1:2"});`, "call:click"},
		{`return await cua.call("launch_app", {bundle_id: "com.google.Chrome"});`, "threw:COMPUTER_SCRIPT_REFUSED"},
		// Arguments that name an app or window of their own would override
		// the app the key is called on.
		{`const app = await cua.getApp({pid: 2, windowId: 5}); return app.hotkey(["cmd", "w"], undefined, {pid: 1});`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({pid: 2, windowId: 5}); return app.pressKey("return", {app: "Google Chrome"});`, "threw:COMPUTER_KEYS_REFUSED"},
		{`return await cua.call("press_key", {pid: 2, key: "return", target: {pid: 1}});`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({pid: 2, windowId: 5}); return app.pressKey("return", {role: "AXTextField", name: "Search"});`, "pressed"},
		// An app object whose pid the guard cannot read could be that Chrome.
		{`const apps = await cua.listApps(); return apps[0].hotkey(["cmd", "w"]);`, "threw:COMPUTER_KEYS_REFUSED"},
		{`const app = await cua.getApp({name: "Google Chrome"}); return app.hotkey(["cmd", "w"]);`, "threw:COMPUTER_KEYS_REFUSED"},
	} {
		script := filepath.Join(dir, "script.js")
		if err := os.WriteFile(script, []byte(guardedScript(`{}`, tc.body, 42, 20, 1)), 0o600); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command(node, harness, script).CombinedOutput()
		if err != nil {
			t.Fatalf("node: %v\n%s", err, out)
		}
		if got := string(out); !strings.Contains(got, tc.want) {
			t.Fatalf("%s: got %s, want %q", tc.body, got, tc.want)
		}
	}
}

func TestScriptGuardEnforcesApprovedAppsAndBlocksReroutesInAJSEngine(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	harness := filepath.Join(dir, "harness.mjs")
	appHarness := strings.Replace(
		guardHarness,
		`getApp(target) { return Promise.resolve(new App("a", target && target.pid, target && target.windowId)); },`,
		`getApp(target) { if (target === "Google Chrome") return Promise.resolve(new App("Google Chrome", 10, 1)); if (target === "MissingPID") return Promise.resolve(new App("MissingPID")); return Promise.resolve(new App("a", target && target.pid, target && target.windowId)); },
  listWindows(a) { log.push("listWindows:" + JSON.stringify(a)); return Promise.resolve([{pid: 10, window_id: 77}, {pid: 999, window_id: 888}]); },`,
		1,
	)
	if err := os.WriteFile(harness, []byte(appHarness), 0o600); err != nil {
		t.Fatal(err)
	}
	allow := &scriptAppAllowlist{
		PIDs:    []int{10, 11},
		Windows: []int{42},
		Bundles: []string{"com.google.chrome"},
		Names:   []string{"google chrome", "missingpid"},
	}
	for _, tc := range []struct{ name, body, want, notLogged string }{
		{"approved by name", `const app = await cua.getApp("Google Chrome"); return await app.getState({query: "Search"});`, `"state:{\"include_screenshot\":false,\"query\":\"Search\"}"`, ""},
		{"approved secondary pid", `const app = await cua.getApp({pid: 11}); return app.click({role: "AXButton", name: "Save"});`, `"clicked"`, ""},
		{"listWindows allowed", `await cua.listWindows({pid: 10}); return "ok";`, `listWindows:{\"pid\":10}`, ""},
		{"listApps blocked", `const apps = await cua.listApps(); return apps[0].click({});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"unknown cua helper blocked", `const b = await cua.box(); return b.inner.app.click({});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"getApp missing pid fails closed", `return await cua.getApp("MissingPID");`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"unapproved getApp name", `return await cua.getApp("Terminal");`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"getApp approved windowId allowed", `const app = await cua.getApp({pid: 10, windowId: 42}); return app.click({role: "AXButton", name: "OK"});`, `"clicked"`, ""},
		{"getApp unapproved windowId blocked", `return await cua.getApp({pid: 10, windowId: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"getApp unapproved window_id blocked", `return await cua.getApp({pid: 10, window_id: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"getApp desktop scope blocked", `return await cua.getApp({pid: 10, scope: "desktop"});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"reroute typeText via pid", `const app = await cua.getApp({pid: 10}); return app.typeText("ls", {pid: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "type:"},
		{"reroute typeText via app", `const app = await cua.getApp({pid: 10}); return app.typeText("ls", {app: "Terminal"});`, "threw:COMPUTER_APP_NOT_APPROVED", "type:"},
		{"reroute getState via pid", `const app = await cua.getApp({pid: 10}); return await app.getState({pid: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "state:"},
		{"reroute click via window_id", `const app = await cua.getApp({pid: 10}); return app.click({window_id: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"reroute click via scope", `const app = await cua.getApp({pid: 10}); return app.click({scope: "desktop"});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"reroute click via camelCase bundleId", `const app = await cua.getApp({pid: 10}); return app.click({bundleId: "com.apple.Terminal"});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"getApp unapproved camelCase bundleId", `return await cua.getApp({pid: 10, bundleId: "com.apple.Terminal"});`, "threw:COMPUTER_APP_NOT_APPROVED", "raw:"},
		{"cua.call unapproved pid", `return await cua.call("click", {pid: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call approved pid", `return await cua.call("click", {pid: 10});`, `call:click:{\"pid\":10}`, ""},
		{"cua.call approved pid with approved window_id", `return await cua.call("get_window_state", {pid: 10, window_id: 42});`, `call:get_window_state:{\"pid\":10,\"window_id\":42}`, ""},
		{"cua.call approved pid with unapproved window_id blocked", `return await cua.call("get_window_state", {pid: 10, window_id: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call approved pid with unapproved camelCase windowId blocked", `return await cua.call("click", {pid: 10, windowId: 999});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call learns approved window_id from listWindows", `await cua.listWindows({}); return await cua.call("get_window_state", {pid: 10, window_id: 77});`, `call:get_window_state:{\"pid\":10,\"window_id\":77}`, ""},
		{"cua.call does not learn unapproved pid window from listWindows", `await cua.listWindows({}); return await cua.call("get_window_state", {pid: 10, window_id: 888});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call desktop scope blocked even with approved pid", `return await cua.call("move_cursor", {pid: 10, scope: "desktop"});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call zoom blocked even with approved pid", `return await cua.call("zoom", {pid: 10, x: 0, y: 0, width: 100, height: 100});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call get_desktop_state blocked even with approved pid", `return await cua.call("get_desktop_state", {pid: 10});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call clipboard_read blocked even with approved pid", `return await cua.call("clipboard_read", {pid: 10});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call clipboard_write blocked even with approved pid", `return await cua.call("clipboard_write", {pid: 10, text: "x"});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call run_actions blocked even with approved pid", `return await cua.call("run_actions", {pid: 10, actions: []});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call list_apps blocked even with approved pid", `return await cua.call("list_apps", {pid: 10});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call camelCase bundleId blocked", `return await cua.call("click", {pid: 10, bundleId: "com.apple.Terminal"});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
		{"cua.call nested unapproved pid blocked", `return await cua.call("click", {pid: 10, element: {pid: 999}});`, "threw:COMPUTER_APP_NOT_APPROVED", "call:"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			script := filepath.Join(dir, "script.js")
			if err := os.WriteFile(script, []byte(guardedScript(`{}`, tc.body, 42, 0, 0, allow)), 0o600); err != nil {
				t.Fatal(err)
			}
			out, err := exec.Command(node, harness, script).CombinedOutput()
			if err != nil {
				t.Fatalf("node: %v\n%s", err, out)
			}
			got := string(out)
			if !strings.Contains(got, tc.want) || tc.notLogged != "" && strings.Contains(got, `"`+tc.notLogged) {
				t.Fatalf("got %s, want %q without %q", got, tc.want, tc.notLogged)
			}
		})
	}
}
