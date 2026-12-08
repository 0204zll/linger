package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// TestThreeOSComputerAndBrowserBench is Tier 0 of the 3-OS computer-use and
// browser-use benchmark suite (0-LLM driver, QuickJS runtime, Playwright CDP,
// workspace file:// preview, viewport coordinate input, and desktop contract
// & latency gate). Opt-in via LINGER_3OS_BENCH=1.
func TestThreeOSComputerAndBrowserBench(t *testing.T) {
	if os.Getenv("LINGER_3OS_BENCH") != "1" {
		t.Skip("opt-in Tier 0 3-OS computer/browser benchmark")
	}
	restoreRealMacWindowServer(t)

	nodePath := firstNonEmpty(os.Getenv("LINGER_NODE"), os.Getenv("LINGER_PLAYWRIGHT_COMPAT_NODE"))
	if nodePath == "" {
		if resolved, err := exec.LookPath("node"); err == nil {
			nodePath = resolved
		}
	}
	toolsDir := os.Getenv("LINGER_COMPUTER_TOOLS")
	playwrightEntry := os.Getenv("LINGER_PLAYWRIGHT_COMPAT_ENTRY")
	if playwrightEntry == "" && toolsDir != "" {
		playwrightEntry = filepath.Join(toolsDir, "node_modules", "@playwright", "mcp", "cli.js")
	}
	if playwrightEntry == "" {
		if candidate, err := filepath.Abs("../../../../node_modules/@playwright/mcp/cli.js"); err == nil {
			if _, statErr := os.Stat(candidate); statErr == nil {
				playwrightEntry = candidate
			}
		}
	}
	if nodePath == "" || playwrightEntry == "" {
		t.Fatal("set LINGER_NODE/LINGER_PLAYWRIGHT_COMPAT_NODE and LINGER_COMPUTER_TOOLS or LINGER_PLAYWRIGHT_COMPAT_ENTRY")
	}

	cuaPath := os.Getenv("LINGER_COMPUTER_CUA_PATH")
	if cuaPath == "" && toolsDir != "" {
		switch runtime.GOOS {
		case "darwin":
			cuaPath = filepath.Join(toolsDir, "cua", "cua-driver")
		case "windows":
			cuaPath = filepath.Join(toolsDir, "cua", "cua-driver.exe")
		}
	}
	if cuaPath != "" {
		if _, err := os.Stat(cuaPath); err != nil {
			cuaPath = ""
		}
	}

	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()

	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Local HTML file inside workspace to verify safe file:// preview routing.
	localHTMLPath := filepath.Join(workDir, "diorama-bench.html")
	localHTMLBody := `<!doctype html><html><head><meta charset="utf-8"><title>Local Diorama Bench</title></head><body><h1>Floating Island Bench</h1><button id="toggle">Toggle Axes</button><div id="out">ready</div><script>document.getElementById('toggle').onclick=()=>{document.getElementById('out').textContent='toggled';};</script></body></html>`
	if err := os.WriteFile(localHTMLPath, []byte(localHTMLBody), 0o600); err != nil {
		t.Fatal(err)
	}
	localFileURL := (&url.URL{Scheme: "file", Path: filepath.ToSlash(localHTMLPath)}).String()
	if runtime.GOOS == "windows" {
		localFileURL = "file:///" + filepath.ToSlash(localHTMLPath)
	}

	var submits, gridClicks atomic.Int32
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		switch r.URL.Path {
		case "/next":
			_, _ = fmt.Fprint(w, `<!doctype html><title>Form Page</title><h1>Second page</h1><form id="f"><label>Note<input name="note"></label><label>Route<select name="route"><option value="West">West</option><option value="East">East</option></select></label><button type="submit">Save #42</button></form><script>f.onsubmit=async e=>{e.preventDefault();const r=new FormData(f).get('route');await fetch('/saved',{method:'POST'});document.body.innerHTML='<h1>Saved OK ('+r+')</h1>';};</script>`)
		case "/saved":
			submits.Add(1)
			_, _ = fmt.Fprint(w, "ok")
		case "/grid":
			_, _ = fmt.Fprint(w, `<!doctype html><title>Grid Page</title><body style="margin:0"><div tabindex="0" style="cursor:pointer;width:max-content" onclick="this.textContent='Pointer Ready'">Launch Grid</div><canvas width="120" height="120" style="position:absolute;left:16px;top:64px;background:#00ff00"></canvas><output id="cell">none</output><script>document.querySelector('canvas').onclick=async e=>{await fetch('/grid-hit',{method:'POST'});document.getElementById('cell').textContent=Math.floor(e.offsetX/40)+','+Math.floor(e.offsetY/40);e.target.style.background='#00ffff';};</script></body>`)
		case "/grid-hit":
			gridClicks.Add(1)
			_, _ = fmt.Fprint(w, "ok")
		case "/occluded":
			_, _ = fmt.Fprint(w, `<!doctype html><title>Occluded Bench</title><style>.mask{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:10}.box{background:#fff;padding:16px}.hidden{display:none}</style><div id="m" class="mask" role="dialog" aria-label="Confirm Notice"><div class="box"><button id="d" type="button">Dismiss</button></div></div><button id="s" type="button">Save</button><output id="o">idle</output><script>d.onclick=()=>{m.classList.add("hidden");o.textContent="dismissed";};s.onclick=()=>{o.textContent="saved";};</script>`)
		case "/viewport-bench":
			var sb strings.Builder
			sb.WriteString(`<!doctype html><title>Viewport Bench</title><style>body{margin:0}.row{height:28px}#far{position:absolute;top:4000px;left:0;width:240px;height:120px;overflow:hidden}#fmodal{position:fixed;top:16px;right:16px;background:#fff;border:1px solid #333;padding:8px;z-index:20}#fclip{position:absolute;top:4200px;left:0;width:240px;height:120px;overflow:hidden;transform:translateZ(0)}#fclipd{position:fixed;top:0;left:0}</style><button id="top-b" type="button">Top Bench</button><main>`)
			for i := 1; i <= 600; i++ {
				fmt.Fprintf(&sb, `<div class="row"><button type="button">Item %d</button></div>`, i)
			}
			sb.WriteString(`</main><div id="far"><div id="fmodal" role="dialog" aria-label="Pinned Banner"><button id="fok" type="button" onclick="document.getElementById('fmodal').style.display='none'">Close Banner</button></div></div><div id="fclip"><div id="fclipd"><button type="button">Ghost Bench</button></div></div><footer><button id="bot-b" type="button" onclick="window.__bc=(window.__bc||0)+1;document.getElementById('bout').textContent='bench-'+window.__bc">Bottom Bench</button><output id="bout">idle</output></footer>`)
			_, _ = fmt.Fprint(w, sb.String())
		default:
			_, _ = fmt.Fprint(w, `<!doctype html><title>Start Page</title><h1>First page</h1><a href="/next">Next</a>`)
		}
	}))
	defer fixture.Close()

	env := map[string]string{}
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok && k != "" {
			env[k] = v
		}
	}
	// Keep everyday Chrome untouched; always benchmark isolated Agent browser.
	embeddedCuaSocket := resolveBenchMacEmbeddedCuaSocket()
	m, err := New(Options{
		StateDirectory:  filepath.Join(root, "state"),
		NodePath:        nodePath,
		PlaywrightEntry: playwrightEntry,
		CuaPath:         cuaPath,
		CuaEmbedded:     embeddedCuaSocket != "",
		CuaSocket:       embeddedCuaSocket,
		Environment:     env,
	})
	if err != nil {
		t.Fatal(err)
	}
	m.noEverydayChrome = true
	defer func() {
		if err := m.Close(); err != nil {
			t.Logf("manager close warning: %v", err)
		}
	}()
	attachBenchChromeOverride(t, ctx, m, "bench-agent-3os")

	results := map[string]any{
		"tier": "tier0",
		"os":   runtime.GOOS,
		"arch": runtime.GOARCH,
	}

	openOp := func(opID string) (*mcpproxy.Set, *uiRuntimeFixture, func()) {
		t.Helper()
		id := mcpproxy.OperationIdentity{OperationID: opID, ExecutionLeaseID: "lease-" + opID, RuntimeType: "pi"}
		set, err := mcpproxy.Open(ctx, nil, id)
		if err != nil {
			t.Fatalf("mcpproxy.Open(%s): %v", opID, err)
		}
		spec := provider.OperationSpec{AgentID: "bench-agent-3os", WorkingDirectory: workDir}
		if err := m.Bind(ctx, spec, id, set); err != nil {
			_ = set.Close()
			t.Fatalf("Bind(%s): %v", opID, err)
		}
		if err := m.BindUI(ctx, spec, id, set); err != nil {
			_ = set.Close()
			t.Fatalf("BindUI(%s): %v", opID, err)
		}
		releaseReviewer, err := set.RegisterToolReviewer(nil)
		if err != nil {
			_ = set.Close()
			t.Fatalf("RegisterToolReviewer(%s): %v", opID, err)
		}
		var cfg struct {
			Servers map[string]struct {
				URL string `json:"url"`
			} `json:"mcpServers"`
		}
		if err := json.Unmarshal(set.Config(), &cfg); err != nil {
			releaseReviewer()
			_ = set.Close()
			t.Fatalf("unmarshal config: %v", err)
		}
		f := &uiRuntimeFixture{set: set, url: cfg.Servers["computer"].URL}
		cleanup := func() {
			releaseReviewer()
			if err := set.Close(); err != nil {
				t.Logf("set.Close(%s) warning: %v", opID, err)
			}
		}
		return set, f, cleanup
	}

	execTimed := func(f *uiRuntimeFixture, code string) (json.RawMessage, bool, int64) {
		started := time.Now()
		raw := f.rpc(t, ctx, "tools/call", map[string]any{"name": "ui_exec", "arguments": map[string]any{"code": code}})
		ms := time.Since(started).Milliseconds()
		var reply struct {
			IsError bool `json:"isError"`
		}
		_ = json.Unmarshal(raw, &reply)
		return raw, reply.IsError, ms
	}
	resetUI := func(f *uiRuntimeFixture) int64 {
		started := time.Now()
		_ = f.rpc(t, ctx, "tools/call", map[string]any{"name": "ui_reset", "arguments": map[string]any{}})
		return time.Since(started).Milliseconds()
	}

	// =========================================================================
	// QuickJS cold / warm / post-error hot guest reset micro-bench
	// =========================================================================
	// Run synthetic probes on a dedicated Operation using pure ui.help() calls so
	// they stay exempt from UI_NO_ACTION/UI_LOOP_GUARD and leave op-1 state clean.
	func() {
		_, fMicro, closeMicro := openOp("op-micro")
		defer closeMicro()

		_, isErr, coldMs := execTimed(fMicro, `return await ui.help();`)
		results["ui_exec_cold_ms"] = coldMs
		results["ui_exec_cold_ok"] = !isErr

		_, isErr, warmMs := execTimed(fMicro, `return await ui.help();`)
		results["ui_exec_warm_ms"] = warmMs
		results["ui_exec_warm_ok"] = !isErr

		rawThrow, _, errMs := execTimed(fMicro, `state.microProbe = 42; throw new Error("intentional test error");`)
		results["ui_exec_throw_ms"] = errMs

		rawAfter, isErr, afterErrMs := execTimed(fMicro, `return { help: await ui.help(), kept: state.microProbe };`)
		results["ui_exec_after_js_error_ms"] = afterErrMs
		results["ui_exec_after_js_error_ok"] = !isErr
		var afterWrap struct {
			Structured struct {
				StateReset bool `json:"state_reset"`
				Value      struct {
					Kept int `json:"kept"`
				} `json:"value"`
			} `json:"structuredContent"`
		}
		results["ui_exec_state_preserved_ok"] = !isErr &&
			!strings.Contains(string(rawThrow), `"state_reset":true`) &&
			json.Unmarshal(rawAfter, &afterWrap) == nil &&
			!afterWrap.Structured.StateReset &&
			afterWrap.Structured.Value.Kept == 42
	}()

	// =========================================================================
	// Operation 1: Browser + Viewport ClickAt + Loop Guard + Desktop
	// =========================================================================
	_, f1, closeOp1 := openOp("op-1")

	// 2. Browser-use Op 1: cold start, multi-step form, screenshot, local file://,
	//    generic [cursor=pointer] click, and viewport capture() + clickAt(x,y)
	if os.Getenv("LINGER_BENCH_SKIP_BROWSER") != "1" {
		raw, isErr, firstPageMs := execTimed(f1, fmt.Sprintf(`const v = await ui.page(%q); return v.text;`, fixture.URL))
		results["browser_op1_first_page_ms"] = firstPageMs
		results["browser_op1_first_page_ok"] = !isErr && strings.Contains(string(raw), "First page")
		navExtraSnapshots := -1
		var firstPageWrap struct {
			Structured struct {
				Receipts []uiDispatchReceipt `json:"receipts"`
			} `json:"structuredContent"`
		}
		if !isErr && json.Unmarshal(raw, &firstPageWrap) == nil {
			extra := 0
			sawNav := false
			for _, rec := range firstPageWrap.Structured.Receipts {
				if rec.Method == "browser_navigate" {
					sawNav = true
				} else if rec.Method == "browser_snapshot" {
					extra++
				}
			}
			if sawNav {
				navExtraSnapshots = extra
			}
		}
		results["browser_nav_extra_snapshots"] = navExtraSnapshots
		results["browser_nav_reuse_snapshot_ok"] = navExtraSnapshots == 0
		if isErr {
			results["browser_op1_first_page_err"] = truncateBench(string(raw), 300)
		}

		if !isErr {
			rawFlow, flowErr, flowMs := execTimed(f1, `
const p1 = await ui.page();
const p2 = await p1.click('link', 'Next');
const p3 = await p2.type('textbox', 'Note', 'hello 3os');
const p4 = await p3.select('combobox', 'Route', 'East');
await p4.click('button', 'Save #42');
await ui.browser.wait_for({text: 'Saved OK (East)'});
const finalView = await ui.page();
return finalView.text;
`)
			results["browser_op1_flow_ms"] = flowMs
			results["browser_op1_flow_ok"] = !flowErr && submits.Load() == 1 && strings.Contains(string(rawFlow), "Saved OK (East)")
			if flowErr {
				results["browser_op1_flow_err"] = truncateBench(string(rawFlow), 300)
			}

			rawExpect, expectErr, expectMs := execTimed(f1, `
const p = await ui.page();
const okView = await p.expect({ text: "Saved OK (East)", notText: "First page" }, { timeout: 1000 });
const softMiss = await okView.expect({ role: "status", text: "Nonexistent Banner" }, { timeout: 100, soft: true });
if (softMiss.ok) throw new Error("expected soft miss");
return { ok: true, missDiffLen: softMiss.diff.length };
`)
			results["browser_expect_post_write_ms"] = expectMs
			results["browser_expect_post_write_ok"] = !expectErr && submits.Load() == 1 && strings.Contains(string(rawExpect), `"ok":true`)
			if expectErr {
				results["browser_expect_post_write_err"] = truncateBench(string(rawExpect), 300)
			}

			rawSkipFlow, skipFlowErr, skipFlowMs := execTimed(f1, fmt.Sprintf(`
let p = await ui.page(%q);
const noteRef = /textbox "Note"[^\n]*\[ref=([a-zA-Z0-9_-]+)\]/.exec(p.text)?.[1];
const routeRef = /combobox "Route"[^\n]*\[ref=([a-zA-Z0-9_-]+)\]/.exec(p.text)?.[1];
const saveRef = /button "Save #42"[^\n]*\[ref=([a-zA-Z0-9_-]+)\]/.exec(p.text)?.[1];
if (!noteRef || !routeRef || !saveRef) throw new Error("missing form refs in: " + p.text.slice(0, 300));
p = await p.type(noteRef, 'fast flow', { observe: false });
p = await p.select(routeRef, 'East', { observe: false });
p = await p.click(saveRef);
await ui.browser.wait_for({text: 'Saved OK (East)'});
const done = await ui.page();
return done.text;
`, fixture.URL+"/next?skip=1"))
			skipFlowSnapshots := -1
			var skipFlowWrap struct {
				Structured struct {
					Receipts []uiDispatchReceipt `json:"receipts"`
				} `json:"structuredContent"`
			}
			if !skipFlowErr && json.Unmarshal(rawSkipFlow, &skipFlowWrap) == nil {
				snaps := 0
				for _, rec := range skipFlowWrap.Structured.Receipts {
					if rec.Method == "browser_snapshot" {
						snaps++
					}
				}
				skipFlowSnapshots = snaps
			}
			results["browser_skip_observe_flow_ms"] = skipFlowMs
			results["browser_skip_observe_intermediate_snapshots"] = skipFlowSnapshots
			results["browser_skip_observe_flow_ok"] = !skipFlowErr && skipFlowSnapshots == 0 && submits.Load() == 2 && strings.Contains(string(rawSkipFlow), "Saved OK (East)")
			if results["browser_skip_observe_flow_ok"] != true {
				results["browser_skip_observe_flow_err"] = truncateBench(string(rawSkipFlow), 300)
			}

			rawShot, shotErr, shotMs := execTimed(f1, `const p = await ui.page(); const s = await p.screenshot(); return s;`)
			results["browser_page_screenshot_ms"] = shotMs
			results["browser_page_screenshot_ok"] = !shotErr && strings.Contains(string(rawShot), `"type":"image"`)
			if shotErr {
				results["browser_page_screenshot_err"] = truncateBench(string(rawShot), 240)
			}

			rawLocal, localErr, localMs := execTimed(f1, fmt.Sprintf(`const p = await ui.page(%q); const p2 = await p.click('button', 'Toggle Axes'); return p2.text;`, localFileURL))
			results["browser_local_file_ms"] = localMs
			results["browser_local_file_ok"] = !localErr && strings.Contains(string(rawLocal), "toggled")
			if localErr {
				results["browser_local_file_err"] = truncateBench(string(rawLocal), 280)
			}

			// Verify Codex-aligned generic [cursor=pointer] click + viewport capture()/clickAt(x,y)
			rawGeneric, genErr, genMs := execTimed(f1, fmt.Sprintf(`
let v = await ui.page(%q);
v = await v.click('generic', 'Launch Grid');
if (!v.text.includes('Pointer Ready')) throw new Error('pointer row did not activate: ' + v.text);
const frame = await v.capture();
state.viewport = frame._meta.viewportObservation;
return frame;
`, fixture.URL+"/grid"))
			results["browser_generic_pointer_ms"] = genMs
			results["browser_generic_pointer_ok"] = !genErr && strings.Contains(string(rawGeneric), `"type":"image"`)
			if genErr {
				results["browser_generic_pointer_err"] = truncateBench(string(rawGeneric), 280)
			} else {
				rawGrid, gridErr, gridMs := execTimed(f1, `
const v = await ui.page({viewportObservation: state.viewport});
const next = await v.clickAt(76, 156, {visual: 'always'});
if (!next.text.includes('1,2')) throw new Error('grid cell mismatch: ' + next.text);
return next;
`)
				results["browser_viewport_click_at_ms"] = gridMs
				results["browser_viewport_click_at_ok"] = !gridErr && gridClicks.Load() == 1 && strings.Contains(string(rawGrid), `"type":"image"`)
				if gridErr {
					results["browser_viewport_click_at_err"] = truncateBench(string(rawGrid), 280)
				}

				rawZoom, zoomErr, zoomMs := execTimed(f1, `
const v = await ui.page();
return await v.zoom({x: 16, y: 64, width: 120, height: 120}, {som: true, grid: 3});
`)
				results["browser_visual_zoom_som_ms"] = zoomMs
				results["browser_visual_zoom_som_ok"] = !zoomErr &&
					strings.Contains(string(rawZoom), `"type":"image"`) &&
					strings.Contains(string(rawZoom), "Zoom crop: logical viewport x=[16..135], y=[64..183]") &&
					strings.Contains(string(rawZoom), "B2=(76,124)")
				if zoomErr {
					results["browser_visual_zoom_som_err"] = truncateBench(string(rawZoom), 280)
				}
			}

			// Pre-click hit-test occlusion fast-fail (< 2s) + dismiss & save recovery.
			_, navOccErr, _ := execTimed(f1, fmt.Sprintf(`const v = await ui.page(%q); return v.text;`, fixture.URL+"/occluded"))
			if navOccErr {
				results["browser_preclick_occlusion_ok"] = false
			} else {
				rawOcc, occErr, occMs := execTimed(f1, `const v = await ui.page(); return await v.click("button", "Save");`)
				results["browser_preclick_occlusion_ms"] = occMs
				var occWrap struct {
					Structured struct {
						ErrorCode  string `json:"error_code"`
						Escalation string `json:"escalation"`
						Occluder   *struct {
							Role string `json:"role"`
							Name string `json:"name"`
							Ref  string `json:"ref"`
						} `json:"occluder"`
					} `json:"structuredContent"`
				}
				occParsed := occErr && json.Unmarshal(rawOcc, &occWrap) == nil &&
					occMs < 2000 &&
					occWrap.Structured.ErrorCode == "COMPUTER_TARGET_OCCLUDED" &&
					occWrap.Structured.Escalation == "retry" &&
					occWrap.Structured.Occluder != nil &&
					occWrap.Structured.Occluder.Role == "dialog" &&
					occWrap.Structured.Occluder.Name == "Confirm Notice" &&
					occWrap.Structured.Occluder.Ref != ""
				rawRec, recErr, _ := execTimed(f1, `let v = await ui.page(); v = await v.click("button", "Dismiss"); v = await v.click("button", "Save"); return v.text;`)
				results["browser_preclick_occlusion_ok"] = occParsed && !recErr && strings.Contains(string(rawRec), "saved")
				if results["browser_preclick_occlusion_ok"] != true {
					results["browser_preclick_occlusion_err"] = truncateBench(string(rawOcc)+" | "+string(rawRec), 300)
				}
			}

			// In-page CSS-safe viewport scope + position:fixed preservation + off-viewport Lazy Escalation.
			rawVpBench, vpBenchErr, vpBenchMs := execTimed(f1, fmt.Sprintf(`
let v = await ui.page(%q, { scope: "viewport" });
const vpBytes = v.text.length;
const fixedKept = v.text.includes("Close Banner");
const ghostPruned = !v.text.includes("Ghost Bench");
const deepPruned = !v.text.includes("Item 550") && !v.text.includes("Bottom Bench");
const full = await v.full();
const fullBytes = full.text.length;
v = await v.observe({ scope: "viewport" });
v = await v.click("button", "Close Banner");
v = await v.click("button", "Bottom Bench");
return { vpBytes, fullBytes, fixedKept, ghostPruned, deepPruned, fullHasBottom: full.text.includes("Bottom Bench"), escalatedClick: v.text.includes("bench-1") };
`, fixture.URL+"/viewport-bench"))
			results["browser_viewport_scope_ms"] = vpBenchMs
			vpBenchOK := !vpBenchErr &&
				strings.Contains(string(rawVpBench), `"fixedKept":true`) &&
				strings.Contains(string(rawVpBench), `"ghostPruned":true`) &&
				strings.Contains(string(rawVpBench), `"deepPruned":true`) &&
				strings.Contains(string(rawVpBench), `"fullHasBottom":true`) &&
				strings.Contains(string(rawVpBench), `"escalatedClick":true`)
			results["browser_viewport_scope_ok"] = vpBenchOK
			if !vpBenchOK {
				results["browser_viewport_scope_err"] = truncateBench(string(rawVpBench), 300)
			}
		}
	}

	// 3. Loop guard check: identical failing ui_exec alternating with ui_reset
	loopBlockedAt := 0
	for attempt := 1; attempt <= 4; attempt++ {
		rawLoop, loopErr, _ := execTimed(f1, `const x = {}; return x.missing.find(y => y);`)
		if loopErr && strings.Contains(string(rawLoop), "UI_LOOP_GUARD: this exact script") {
			loopBlockedAt = attempt
			break
		}
		resetUI(f1)
	}
	results["loop_guard_blocked_at_attempt"] = loopBlockedAt

	// 4. Desktop Computer-use benchmarks (platform-specific)
	desktopRequested := os.Getenv("LINGER_BENCH_SKIP_DESKTOP") != "1" && os.Getenv("LINGER_BENCH_BROWSER_ONLY") != "1"
	if desktopRequested && (runtime.GOOS == "linux" || cuaPath != "") {
		switch runtime.GOOS {
		case "windows":
			benchWindowsDesktop(t, f1, workDir, localFileURL, execTimed, results)
		case "linux":
			benchLinuxDesktop(t, f1, workDir, execTimed, results)
		case "darwin":
			benchDarwinDesktop(t, f1, execTimed, results)
		}
	} else if desktopRequested {
		results["desktop_skipped_reason"] = "cua-driver binary not configured"
	}

	closeOp1()

	// =========================================================================
	// Operation 2: Measure cross-Operation reuse latency (SAME AgentID!)
	// =========================================================================
	_, f2, closeOp2 := openOp("op-2")
	defer closeOp2()

	if os.Getenv("LINGER_BENCH_SKIP_BROWSER") != "1" && results["browser_op1_first_page_ok"] == true {
		raw2, isErr2, op2BrowserMs := execTimed(f2, fmt.Sprintf(`const v = await ui.page(%q); return v.text;`, fixture.URL))
		results["browser_op2_reuse_ms"] = op2BrowserMs
		results["browser_op2_reuse_ok"] = !isErr2 && strings.Contains(string(raw2), "First page")
		if isErr2 {
			results["browser_op2_reuse_err"] = truncateBench(string(raw2), 300)
		}
	}

	if desktopRequested && (runtime.GOOS == "linux" || cuaPath != "") {
		switch runtime.GOOS {
		case "windows":
			if results["win_cua_op1_list_ok"] == true {
				_, isErr2, ms2 := execTimed(f2, `const r = await ui.computer.list_windows({}); return r.structuredContent.windows.length;`)
				results["win_cua_op2_list_ms"] = ms2
				results["win_cua_op2_list_ok"] = !isErr2
			}
		case "linux":
			if results["linux_cua_op1_state_ok"] == true {
				_, isErr2, ms2 := execTimed(f2, `const r = await ui.computer.get_window_state({}); return ui.text(r).length;`)
				results["linux_cua_op2_state_ms"] = ms2
				results["linux_cua_op2_state_ok"] = !isErr2
			}
		case "darwin":
			if results["mac_cua_op1_list_ok"] == true {
				_, isErr2, ms2 := execTimed(f2, `const r = await ui.computer.list_windows({}); return r.structuredContent.windows.length;`)
				results["mac_cua_op2_list_ms"] = ms2
				results["mac_cua_op2_list_ok"] = !isErr2
				if !isErr2 {
					_, isWarmErr, warmMs := execTimed(f2, `const r = await ui.computer.list_windows({}); return r.structuredContent.windows.length;`)
					results["mac_cua_op2_warm_list_ms"] = warmMs
					results["mac_cua_op2_warm_list_ok"] = !isWarmErr
				}
				cgStarted := time.Now()
				_, cgErr := allFloatingPanels(ctx)
				results["mac_cg_query_ms"] = time.Since(cgStarted).Milliseconds()
				results["mac_cg_query_ok"] = cgErr == nil
				results["mac_cg_query_helper_active"] = macQueryHelperActive()
				results["mac_cg_query_native_expected"] = macQueryNativeExpected(ctx)
			}
		}
	}

	encoded, _ := json.MarshalIndent(results, "", "  ")
	if outPath := os.Getenv("LINGER_3OS_BENCH_OUT"); outPath != "" {
		if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
			t.Fatalf("mkdir report dir: %v", err)
		}
		if err := os.WriteFile(outPath, append(encoded, '\n'), 0o600); err != nil {
			t.Fatalf("write report: %v", err)
		}
	}
	t.Logf("\nBENCH_RESULT_JSON:\n%s\n", string(encoded))

	if os.Getenv("LINGER_BENCH_STRICT") == "1" {
		assertBenchStrict(t, results)
	}
}

func assertBenchStrict(t *testing.T, results map[string]any) {
	t.Helper()
	mustTrue := []string{"ui_exec_cold_ok", "ui_exec_warm_ok", "ui_exec_after_js_error_ok", "ui_exec_state_preserved_ok"}
	if os.Getenv("LINGER_BENCH_SKIP_BROWSER") != "1" {
		mustTrue = append(mustTrue,
			"browser_op1_first_page_ok",
			"browser_nav_reuse_snapshot_ok",
			"browser_op1_flow_ok",
			"browser_expect_post_write_ok",
			"browser_page_screenshot_ok",
			"browser_local_file_ok",
			"browser_generic_pointer_ok",
			"browser_viewport_click_at_ok",
			"browser_visual_zoom_som_ok",
			"browser_preclick_occlusion_ok",
			"browser_viewport_scope_ok",
			"browser_op2_reuse_ok",
		)
	}
	for _, key := range mustTrue {
		if results[key] != true {
			t.Fatalf("Tier 0 strict assertion failed: %s=%v", key, results[key])
		}
	}
	if results["loop_guard_blocked_at_attempt"] != 3 {
		t.Fatalf("Tier 0 strict assertion failed: loop_guard_blocked_at_attempt=%v, want 3", results["loop_guard_blocked_at_attempt"])
	}
	if nativeDesktop() && os.Getenv("LINGER_BENCH_BROWSER_ONLY") != "1" && os.Getenv("LINGER_BENCH_SKIP_DESKTOP") != "1" {
		if reason, _ := results["desktop_skipped_reason"].(string); reason != "" {
			t.Fatalf("Tier 0 strict assertion failed: desktop benchmark skipped (%s); configure LINGER_COMPUTER_CUA_PATH/LINGER_COMPUTER_TOOLS or set LINGER_BENCH_BROWSER_ONLY=1", reason)
		}
		if runtime.GOOS == "darwin" && results["mac_cua_op1_list_ok"] == true {
			if results["mac_cua_op2_list_ok"] != true || results["mac_cua_op2_warm_list_ok"] != true || results["mac_cg_query_ok"] != true {
				t.Fatalf("Tier 0 strict assertion failed: darwin list/query ok flags: op2=%v warm=%v cg=%v", results["mac_cua_op2_list_ok"], results["mac_cua_op2_warm_list_ok"], results["mac_cg_query_ok"])
			}
			if results["mac_cg_query_native_expected"] == true {
				if results["mac_cg_query_helper_active"] != true {
					t.Fatal("Tier 0 strict assertion failed: expected native macOS Swift query helper to be active")
				}
				if cgMs, ok := results["mac_cg_query_ms"].(int64); !ok || cgMs >= 30 {
					t.Fatalf("Tier 0 strict assertion failed: mac_cg_query_ms=%v, want < 30ms with native helper", results["mac_cg_query_ms"])
				}
			}
		}
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func benchWindowsDesktop(
	t *testing.T,
	f *uiRuntimeFixture,
	workDir string,
	localFileURL string,
	execTimed func(*uiRuntimeFixture, string) (json.RawMessage, bool, int64),
	results map[string]any,
) {
	// Check catalog for open_url and verify open_url policy enforcement.
	rawHelp, helpErr, _ := execTimed(f, `const h = await ui.help('computer'); return h.methods.map(m => m.name);`)
	results["win_has_open_url"] = !helpErr && strings.Contains(string(rawHelp), `"open_url"`)

	rawUnsafe, unsafeErr, _ := execTimed(f, `try { await ui.computer.open_url({url: "file:///C:/Windows/System32/cmd.exe"}); return "accepted"; } catch (e) { return e.message; }`)
	results["win_open_url_blocks_unsafe"] = !unsafeErr && strings.Contains(string(rawUnsafe), "COMPUTER_INPUT_NOT_SENT")

	if os.Getenv("LINGER_BENCH_FIRE_OPEN_URL") == "1" {
		rawOpen, openErr, openMs := execTimed(f, fmt.Sprintf(`return await ui.computer.open_url({url: %q});`, localFileURL))
		results["win_open_url_live_ms"] = openMs
		results["win_open_url_live_ok"] = !openErr && strings.Contains(string(rawOpen), "Opened")
		if openErr {
			results["win_open_url_live_err"] = truncateBench(string(rawOpen), 240)
		}
	}

	rawList, listErr, listMs := execTimed(f, `const r = await ui.computer.list_windows({}); return r.structuredContent.windows.length;`)
	results["win_cua_op1_list_ms"] = listMs
	results["win_cua_op1_list_ok"] = !listErr
	if listErr {
		results["win_cua_op1_list_err"] = truncateBench(string(rawList), 300)
		return
	}

	// Launch disposable Notepad with unique fixture file
	fixtureFile := filepath.Join(workDir, fmt.Sprintf("linger-win-bench-%d.txt", time.Now().UnixNano()))
	if err := os.WriteFile(fixtureFile, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	baseName := filepath.Base(fixtureFile)
	rawLaunch, launchErr, launchMs := execTimed(f, fmt.Sprintf(`
const r = await ui.computer.launch_app({name: "notepad", urls: [%q]});
return r.structuredContent;
`, fixtureFile))
	results["win_launch_notepad_ms"] = launchMs
	results["win_launch_notepad_ok"] = !launchErr
	if launchErr {
		results["win_launch_notepad_err"] = truncateBench(string(rawLaunch), 300)
		return
	}

	// Find notepad window for our unique file
	var pid, wid int64
	for attempt := 0; attempt < 20 && wid == 0; attempt++ {
		rawFind, findErr, _ := execTimed(f, fmt.Sprintf(`
const r = await ui.computer.list_windows({});
const match = r.structuredContent.windows.find(w => w.title && w.title.includes(%q));
return match || null;
`, baseName))
		if !findErr {
			var wrap struct {
				Structured struct {
					Value struct {
						PID      float64 `json:"pid"`
						WindowID float64 `json:"window_id"`
					} `json:"value"`
				} `json:"structuredContent"`
			}
			if json.Unmarshal(rawFind, &wrap) == nil && wrap.Structured.Value.WindowID > 0 {
				pid = int64(wrap.Structured.Value.PID)
				wid = int64(wrap.Structured.Value.WindowID)
				break
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	results["win_notepad_found"] = wid > 0
	if wid == 0 {
		return
	}
	defer func() {
		_ = exec.Command("taskkill", "/PID", fmt.Sprintf("%d", pid), "/F").Run()
	}()

	// Observe window via ui.window(pid, wid).observe()
	rawObs, obsErr, obsMs := execTimed(f, fmt.Sprintf(`
const v = await ui.window(%d, %d).observe();
return {hasImage: Array.isArray(v.content) && v.content.some(p => p.type === 'image'), hasObserve: typeof v.observe === 'function', hasType: typeof v.type === 'function', textLen: v.text.length, textHead: v.text.slice(0, 600)};
`, pid, wid))
	results["win_observe_ms"] = obsMs
	results["win_observe_ok"] = !obsErr
	if !obsErr {
		var wrap struct {
			Structured struct {
				Value struct {
					HasImage   bool   `json:"hasImage"`
					HasObserve bool   `json:"hasObserve"`
					HasType    bool   `json:"hasType"`
					TextLen    int    `json:"textLen"`
					TextHead   string `json:"textHead"`
				} `json:"value"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(rawObs, &wrap) == nil {
			results["win_observe_had_unwanted_image"] = wrap.Structured.Value.HasImage
			results["win_view_has_observe"] = wrap.Structured.Value.HasObserve
			results["win_view_has_type"] = wrap.Structured.Value.HasType
			results["win_observe_text_len"] = wrap.Structured.Value.TextLen
		}
	}

	// Test raw type_text latency + inspect whether returned post-input state is a full tree or delta diff
	rawType, typeErr, typeMs := execTimed(f, fmt.Sprintf(`
const v = await ui.window(%d, %d).observe();
const m = /snapshot_id=(s[0-9a-f]+)/.exec(v.text);
const row = /^\s*-\s+\[(\d+)\]\s+(?:Document|Edit)\b/m.exec(v.text);
if (!m || !row) throw new Error("no editable control in: " + v.text.slice(0, 300));
const res = await ui.computer.type_text({pid: %d, window_id: %d, element_token: m[1] + ":" + row[1], text: "Bench line 1"});
const txt = ui.text(res);
return {isDeltaOnly: txt.includes("since_status") || /^\s*[+~]\s+\[\d+\]/m.test(txt), hasWindowHeader: txt.includes("window_id=%d pid=%d "), textLen: txt.length};
`, pid, wid, pid, wid, wid, pid))
	results["win_type_text_ms"] = typeMs
	results["win_type_text_ok"] = !typeErr
	if typeErr {
		results["win_type_text_err"] = truncateBench(string(rawType), 300)
	} else {
		var wrap struct {
			Structured struct {
				Value struct {
					IsDeltaOnly     bool `json:"isDeltaOnly"`
					HasWindowHeader bool `json:"hasWindowHeader"`
					TextLen         int  `json:"textLen"`
				} `json:"value"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(rawType, &wrap) == nil {
			results["win_post_input_is_delta"] = wrap.Structured.Value.IsDeltaOnly
			results["win_post_input_has_full_header"] = wrap.Structured.Value.HasWindowHeader
		}
	}

	// Test chained ui.window().click() + visual unavailable receipt + v.observe()
	rawChain, chainErr, chainMs := execTimed(f, fmt.Sprintf(`
let v = await ui.window(%d, %d).observe();
const linesBefore = (v.text.match(/^\s*-\s+\[\d+\]\s+/gm) || []).length;
const menu = /^\s*-\s+\[\d+\]\s+(MenuItem)\s+"([^"]+)"/m.exec(v.text);
if (!menu) return {skipped: true, linesBefore};
v = await v.click(menu[1], menu[2], {visual: 'always'});
const visualStatus = v.visual_status;
const linesAfter = (v.text.match(/^\s*-\s+\[\d+\]\s+/gm) || []).length;
v = await v.press("Escape");
const vAgain = await v.observe();
return {linesBefore, linesAfter, visualStatus, fullTreePreserved: linesAfter >= linesBefore && linesAfter > 0, reObserveOk: vAgain.text.length > 0};
`, pid, wid))
	results["win_click_chain_ms"] = chainMs
	results["win_click_chain_ok"] = !chainErr
	if chainErr {
		results["win_click_chain_err"] = truncateBench(string(rawChain), 300)
	} else {
		var wrap struct {
			Structured struct {
				Value map[string]any `json:"value"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(rawChain, &wrap) == nil {
			results["win_click_chain_detail"] = wrap.Structured.Value
		}
	}
}

func benchLinuxDesktop(
	t *testing.T,
	f *uiRuntimeFixture,
	workDir string,
	execTimed func(*uiRuntimeFixture, string) (json.RawMessage, bool, int64),
	results map[string]any,
) {
	rawState, stateErr, stateMs := execTimed(f, `const r = await ui.computer.get_window_state({}); return ui.text(r).slice(0, 200);`)
	results["linux_cua_op1_state_ms"] = stateMs
	results["linux_cua_op1_state_ok"] = !stateErr
	if stateErr {
		results["linux_cua_op1_state_err"] = truncateBench(string(rawState), 300)
	}

	fixtureFile := filepath.Join(workDir, fmt.Sprintf("linger-linux-bench-%d.txt", time.Now().UnixNano()))
	if err := os.WriteFile(fixtureFile, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	editor := "gedit"
	if _, err := exec.LookPath(editor); err != nil {
		for _, candidate := range []string{"mousepad", "xed", "leafpad", "pluma"} {
			if _, lookErr := exec.LookPath(candidate); lookErr == nil {
				editor = candidate
				break
			}
		}
	}
	rawOpen, openErr, openMs := execTimed(f, fmt.Sprintf(`const r = await ui.computer.open_application({application: %q, path: %q}); return ui.text(r).slice(0, 300);`, editor, fixtureFile))
	results["linux_open_app_ms"] = openMs
	results["linux_open_app_ok"] = !openErr
	if openErr {
		results["linux_open_app_err"] = truncateBench(string(rawOpen), 300)
		return
	}

	// Measure 3 consecutive get_window_state reads
	var readTotal int64
	readOK := true
	for range 3 {
		_, err, ms := execTimed(f, `const r = await ui.computer.get_window_state({}); return ui.text(r).length;`)
		readTotal += ms
		if err {
			readOK = false
		}
	}
	results["linux_get_state_avg_ms"] = readTotal / 3
	results["linux_get_state_ok"] = readOK

	// Measure type_text (accented Latin + symbols) + save
	rawType, typeErr, typeMs := execTimed(f, `const r = await ui.computer.type_text({text: "Hello Linux 3OS cafe\u00e9 \u2713\n"}); return ui.text(r).slice(0, 200);`)
	results["linux_type_text_ms"] = typeMs
	results["linux_type_text_ok"] = !typeErr
	if typeErr {
		results["linux_type_text_err"] = truncateBench(string(rawType), 300)
	}

	rawSave, saveErr, saveMs := execTimed(f, `const r = await ui.computer.press_key({key: "ctrl+s"}); return ui.text(r).slice(0, 200);`)
	results["linux_save_ms"] = saveMs
	results["linux_save_ok"] = !saveErr
	if saveErr {
		results["linux_save_err"] = truncateBench(string(rawSave), 300)
	}
	var savedContent string
	for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if data, err := os.ReadFile(fixtureFile); err == nil && len(data) > 0 {
			savedContent = string(data)
			break
		}
	}
	results["linux_save_verified"] = strings.Contains(savedContent, "Hello Linux 3OS")
}

func benchDarwinDesktop(
	t *testing.T,
	f *uiRuntimeFixture,
	execTimed func(*uiRuntimeFixture, string) (json.RawMessage, bool, int64),
	results map[string]any,
) {
	rawList, listErr, listMs := execTimed(f, `const r = await ui.computer.list_windows({}); return r.structuredContent.windows.slice(0, 5);`)
	results["mac_cua_op1_list_ms"] = listMs
	results["mac_cua_op1_list_ok"] = !listErr
	if listErr {
		results["mac_cua_op1_list_err"] = truncateBench(string(rawList), 300)
		return
	}
	rawObs, obsErr, obsMs := execTimed(f, `
const r = await ui.computer.list_windows({});
const w = r.structuredContent.windows.find(x => x.window_id > 0 && x.pid > 0 && x.title);
if (!w) return {skipped: true};
const v = await ui.window(w.pid, w.window_id).observe();
return {hasImage: Array.isArray(v.content) && v.content.some(p => p.type === 'image'), hasObserve: typeof v.observe === 'function', hasType: typeof v.type === 'function', textLen: v.text.length};
`)
	results["mac_observe_ms"] = obsMs
	results["mac_observe_ok"] = !obsErr
	if obsErr {
		results["mac_observe_err"] = truncateBench(string(rawObs), 300)
	} else {
		var wrap struct {
			Structured struct {
				Value map[string]any `json:"value"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(rawObs, &wrap) == nil {
			results["mac_observe_detail"] = wrap.Structured.Value
		}
	}

	rawClickMany, clickManyErr, clickManyMs := execTimed(f, `
const app = await ui.app("Calculator");
let v = await app.observe();
const byId = new Map();
for (const line of v.text.split("\n")) {
  const m = /\[(\d+)\]\s+AXButton[^\n]*\[id=([A-Za-z]+)/.exec(line);
  if (m) byId.set(m[2], Number(m[1]));
}
const clearId = byId.has("AllClear") ? "AllClear" : "Clear";
const seqIds = [clearId, "One", "Two", "Eight", "Multiply", "Three", "Seven", "Add", "Four", "Five", "Six", "Equals"];
const targets = seqIds.map((id) => byId.get(id)).filter((idx) => Number.isInteger(idx));
if (targets.length !== 12) return { skipped: true, matched: targets.length };
const t0 = Date.now();
v = await v.clickMany(targets);
const batchMs = Date.now() - t0;
return { skipped: false, steps: targets.length, batchMs, has5192: /5,?192/.test(v.text), textLen: v.text.length };
`)
	var clickManyWrap struct {
		Structured struct {
			Value struct {
				Skipped bool  `json:"skipped"`
				Steps   int   `json:"steps"`
				BatchMs int64 `json:"batchMs"`
				Has5192 bool  `json:"has5192"`
			} `json:"value"`
		} `json:"structuredContent"`
	}
	clickManyParsed := !clickManyErr && json.Unmarshal(rawClickMany, &clickManyWrap) == nil
	results["click_many_12_ms"] = clickManyMs
	results["click_many_12_batch_ms"] = clickManyWrap.Structured.Value.BatchMs
	results["click_many_12_steps"] = clickManyWrap.Structured.Value.Steps
	results["click_many_12_has_5192"] = clickManyWrap.Structured.Value.Has5192
	results["click_many_12_ok"] = clickManyParsed && !clickManyWrap.Structured.Value.Skipped && clickManyWrap.Structured.Value.Steps == 12 && clickManyWrap.Structured.Value.Has5192
	if results["click_many_12_ok"] != true {
		results["click_many_12_err"] = truncateBench(string(rawClickMany), 300)
	}
}

func truncateBench(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}

// TestUIBenchmarkHost runs Linger's real unified ui_exec/ui_reset MCP server
// (with isolated Agent browser and real OS desktop driver) for head-to-head
// Tier 1 / Tier 2 / Tier 3 benchmark trials. Opt-in via LINGER_BENCH_HOST_DIR.
func TestUIBenchmarkHost(t *testing.T) {
	hostDir := os.Getenv("LINGER_BENCH_HOST_DIR")
	if hostDir == "" {
		t.Skip("opt-in live UI benchmark MCP host")
	}
	restoreRealMacWindowServer(t)
	nodePath := firstNonEmpty(os.Getenv("LINGER_NODE"), os.Getenv("LINGER_PLAYWRIGHT_COMPAT_NODE"))
	if nodePath == "" {
		if resolved, err := exec.LookPath("node"); err == nil {
			nodePath = resolved
		}
	}
	playwrightEntry := os.Getenv("LINGER_PLAYWRIGHT_COMPAT_ENTRY")
	if playwrightEntry == "" {
		if candidate, err := filepath.Abs("../../../../node_modules/@playwright/mcp/cli.js"); err == nil {
			if _, statErr := os.Stat(candidate); statErr == nil {
				playwrightEntry = candidate
			}
		}
	}
	if nodePath == "" || playwrightEntry == "" {
		t.Fatal("set LINGER_NODE and LINGER_PLAYWRIGHT_COMPAT_ENTRY")
	}
	cuaPath := os.Getenv("LINGER_COMPUTER_CUA_PATH")
	if cuaPath != "" {
		if _, err := os.Stat(cuaPath); err != nil {
			cuaPath = ""
		}
	}
	workDir := os.Getenv("LINGER_BENCH_WORKDIR")
	if workDir == "" {
		workDir = filepath.Join(hostDir, "workspace")
	}
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(hostDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{}
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok && k != "" {
			env[k] = v
		}
	}
	embeddedCuaSocket := resolveBenchMacEmbeddedCuaSocket()
	m, err := New(Options{
		StateDirectory:  stateDir,
		NodePath:        nodePath,
		PlaywrightEntry: playwrightEntry,
		CuaPath:         cuaPath,
		CuaEmbedded:     embeddedCuaSocket != "",
		CuaSocket:       embeddedCuaSocket,
		Environment:     env,
	})
	if err != nil {
		t.Fatal(err)
	}
	m.noEverydayChrome = true
	t.Cleanup(func() { _ = m.Close() })

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Minute)
	defer cancel()

	agentID := firstNonEmpty(os.Getenv("LINGER_BENCH_AGENT_ID"), "bench-ab-agent")
	attachBenchChromeOverride(t, ctx, m, agentID)

	spec := provider.OperationSpec{
		AgentID:          agentID,
		WorkingDirectory: workDir,
	}
	identity := mcpproxy.OperationIdentity{
		OperationID:      firstNonEmpty(os.Getenv("LINGER_BENCH_OP_ID"), "bench-ab-op"),
		ExecutionLeaseID: "bench-lease",
		RuntimeType:      "codex",
	}
	set, err := mcpproxy.Open(ctx, nil, identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = set.Close() })

	if err := m.Bind(ctx, spec, identity, set); err != nil {
		t.Fatalf("Bind: %v", err)
	}
	if err := m.BindUI(ctx, spec, identity, set); err != nil {
		t.Fatalf("BindUI: %v", err)
	}
	release, err := set.RegisterToolReviewer(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer release()

	var cfg struct {
		Servers map[string]struct {
			URL string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(set.Config(), &cfg); err != nil {
		t.Fatal(err)
	}
	url := cfg.Servers["computer"].URL
	if url == "" {
		t.Fatalf("missing unified computer endpoint: %s", set.Config())
	}
	toolGuide := MacToolGuide
	switch runtime.GOOS {
	case "windows":
		toolGuide = WindowsToolGuide
	case "linux":
		toolGuide = NativeLinuxToolGuide
	}
	if m.features().GuideV2 {
		toolGuide = toolGuide + "\n\n" + CodexUIExecDirectGuide
	}
	info, _ := json.MarshalIndent(map[string]any{
		"url":        url,
		"os":         runtime.GOOS,
		"arch":       runtime.GOARCH,
		"work_dir":   workDir,
		"tool_guide": toolGuide,
		"cua_active": cuaPath != "" || runtime.GOOS == "linux",
	}, "", "  ")
	readyTmp := filepath.Join(hostDir, "endpoint.json.tmp")
	readyPath := filepath.Join(hostDir, "endpoint.json")
	if err := os.WriteFile(readyTmp, info, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(readyTmp, readyPath); err != nil {
		t.Fatal(err)
	}

	stopPath := filepath.Join(hostDir, "stop")
	for ctx.Err() == nil {
		if _, err := os.Stat(stopPath); err == nil {
			return
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func attachBenchChromeOverride(t *testing.T, ctx context.Context, m *Manager, agentID string) {
	t.Helper()
	explicitChrome := os.Getenv("LINGER_UI_BROWSER_CHROME")
	if explicitChrome == "" {
		return
	}
	chromeProfile, mkErr := os.MkdirTemp("", "linger-bench-chrome-*")
	if mkErr != nil {
		t.Fatal(mkErr)
	}
	chromeCmd := exec.CommandContext(ctx, explicitChrome, "--headless=new", "--remote-debugging-port=0", "--user-data-dir="+chromeProfile, "--no-first-run", "--no-default-browser-check", "about:blank")
	if runtime.GOOS == "linux" {
		chromeCmd.Env = withoutEnvKey(os.Environ(), "DBUS_SESSION_BUS_ADDRESS")
	}
	if err := chromeCmd.Start(); err != nil {
		_ = os.RemoveAll(chromeProfile)
		t.Fatalf("start LINGER_UI_BROWSER_CHROME: %v", err)
	}
	chromeDone := make(chan struct{})
	go func() { _ = chromeCmd.Wait(); close(chromeDone) }()
	t.Cleanup(func() {
		m.mu.Lock()
		delete(m.browsers, agentID)
		m.mu.Unlock()
		if chromeCmd.Process != nil {
			_ = chromeCmd.Process.Kill()
		}
		<-chromeDone
		_ = os.RemoveAll(chromeProfile)
	})
	var debugPort string
	for deadline := time.Now().Add(30 * time.Second); debugPort == "" && time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if data, err := os.ReadFile(filepath.Join(chromeProfile, "DevToolsActivePort")); err == nil {
			debugPort, _, _ = strings.Cut(string(data), "\n")
		}
	}
	if debugPort == "" {
		t.Fatal("LINGER_UI_BROWSER_CHROME did not open debugging port")
	}
	m.mu.Lock()
	m.browsers[agentID] = &nativeBrowser{
		endpoint: "http://127.0.0.1:" + debugPort,
		stop: func() {
			if chromeCmd.Process != nil {
				_ = chromeCmd.Process.Kill()
			}
		},
		done: chromeDone,
	}
	m.mu.Unlock()
}

// resolveBenchMacEmbeddedCuaSocket binds live macOS benchmarks to Linger
// Desktop's running embedded Cua socket when active, matching production
// daemon startup where TCC permissions belong to the host Linger.app bundle.
func resolveBenchMacEmbeddedCuaSocket() string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, "Library", "Application Support", "Linger", "computer", "config.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		Desktop struct {
			CuaSocket string `json:"cua_socket"`
		} `json:"desktop"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return ""
	}
	sock := strings.TrimSpace(cfg.Desktop.CuaSocket)
	if sock == "" || !cuaSocketListening(sock) {
		return ""
	}
	return sock
}
