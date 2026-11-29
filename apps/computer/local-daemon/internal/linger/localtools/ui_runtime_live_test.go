//go:build darwin || linux

package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// Exercises the public unified HTTP surface against the pinned MCP and an
// isolated Chrome. No user's profile or extension participates.
func TestUnifiedUIBrowserLive(t *testing.T) {
	if os.Getenv("LINGER_UI_BROWSER_PROBE") != "1" {
		t.Skip("opt-in real unified browser probe")
	}
	node, entry, chrome := os.Getenv("LINGER_PLAYWRIGHT_COMPAT_NODE"), os.Getenv("LINGER_PLAYWRIGHT_COMPAT_ENTRY"), os.Getenv("LINGER_UI_BROWSER_CHROME")
	if node == "" || entry == "" || chrome == "" {
		t.Fatal("set browser probe paths")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	profile := t.TempDir()
	process := exec.CommandContext(ctx, chrome, "--headless=new", "--site-per-process", "--remote-debugging-port=0", "--user-data-dir="+profile, "--no-first-run", "--no-default-browser-check", "about:blank")
	if runtime.GOOS == "linux" {
		process.Env = withoutEnvKey(os.Environ(), "DBUS_SESSION_BUS_ADDRESS")
	}
	process.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	chromeDone := make(chan struct{})
	go func() { _ = process.Wait(); close(chromeDone) }()
	stopChrome := func() { _ = syscall.Kill(-process.Process.Pid, syscall.SIGKILL) }
	t.Cleanup(func() { stopChrome(); <-chromeDone; time.Sleep(150 * time.Millisecond) })
	var port string
	for deadline := time.Now().Add(30 * time.Second); port == "" && time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if data, err := os.ReadFile(filepath.Join(profile, "DevToolsActivePort")); err == nil {
			port, _, _ = strings.Cut(string(data), "\n")
		}
	}
	if port == "" {
		t.Fatal("Chrome did not open debugging port")
	}
	var submits, gridClicks, childCloses, parentClicks atomic.Int32
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		switch r.URL.Path {
		case "/twins":
			_, _ = fmt.Fprint(w, `<body style="background:blue"><button onclick="window.open(location.href)">Open twin</button>
<canvas width="120" height="120" style="position:absolute;left:16px;top:64px"></canvas>
<button style="position:absolute;left:160px;top:64px" onclick="navigator.sendBeacon(window.opener?'/close-child':'/parent');if(window.opener)window.close()">Close</button>
<div tabindex="0" style="cursor:pointer;width:max-content" onclick="this.textContent='Ready'">Démarrer</div><output id="cell"></output>
<div style="height:3000px"><div id="scroller" style="display:grid;grid-template-rows:300px;position:absolute;left:320px;top:30px;width:20px;height:50px;overflow:auto;background:linear-gradient(red,blue) local"></div></div>
<aside style="position:absolute;left:400px;top:20px"></aside>
<iframe title="Sidebar" style="position:absolute;left:440px;top:60px;width:80px;height:40px"></iframe>
<script>document.querySelector('iframe').src='http://localhost:'+location.port+'/sidebar';
let ticks=0;setInterval(()=>document.querySelector('aside').replaceChildren(String(++ticks)),25);
const shadow=document.body.appendChild(document.createElement('div')).attachShadow({mode:'closed'});
shadow.innerHTML='<div style="position:absolute;left:360px;top:30px;height:50px;width:20px;overflow:auto"><div style="height:300px"></div></div>';
window.scrollShadow=()=>{shadow.firstChild.scrollTop=60;if(shadow.firstChild.scrollTop!==60)throw Error('shadow did not scroll')};
if(window.opener)document.title='Child twin';if(window.opener)document.body.style.background='lime';
document.querySelector('canvas').onclick=e=>{navigator.sendBeacon(window.opener?'/grid':'/parent');cell.textContent=Math.floor(e.offsetX/40)+','+Math.floor(e.offsetY/40);document.body.style.background='cyan'}</script>`)
		case "/sidebar":
			_, _ = fmt.Fprint(w, "<p>Sidebar</p>")
		case "/grid":
			gridClicks.Add(1)
		case "/close-child":
			childCloses.Add(1)
		case "/parent":
			parentClicks.Add(1)
		case "/next":
			_, _ = fmt.Fprint(w, `<h1>Second page</h1><form id="f"><label>Note: Jo's order<input name="note"></label><button>Save #42</button></form><script>f.onsubmit=async e=>{e.preventDefault();await fetch('/saved',{method:'POST'});setTimeout(()=>document.body.innerHTML='<h1>Saved</h1>',150)}</script>`)
		case "/saved":
			submits.Add(1)
			_, _ = fmt.Fprint(w, "ok")
		default:
			_, _ = fmt.Fprint(w, `<h1>First page</h1><a href="/next">Next</a>`)
		}
	}))
	defer fixture.Close()
	m := laneManager(t, t.TempDir())
	m.options = Options{NodePath: node, PlaywrightEntry: entry, StateDirectory: t.TempDir()}
	m.env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir()}
	// Supply only the test's existing Chrome. Bind discovers its own tool
	// catalog and applies the same Operation policy as a normal Agent run.
	m.noEverydayChrome = true
	spec := provider.OperationSpec{AgentID: "unified-live", WorkingDirectory: t.TempDir()}
	m.browsers[spec.AgentID] = &nativeBrowser{endpoint: "http://127.0.0.1:" + port, done: chromeDone, stop: stopChrome}
	identity := mcpproxy.OperationIdentity{OperationID: t.Name(), ExecutionLeaseID: "lease", RuntimeType: "codex"}
	set, err := mcpproxy.Open(ctx, nil, identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := set.Close(); err != nil {
			t.Error(err)
		}
	})
	if err = m.Bind(ctx, spec, identity, set); err != nil {
		t.Fatal(err)
	}
	if err = m.BindUI(ctx, spec, identity, set); err != nil {
		t.Fatal(err)
	}
	release, err := set.RegisterToolReviewer(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	var config struct {
		Servers map[string]struct {
			URL string `json:"url"`
		} `json:"mcpServers"`
	}
	if err = json.Unmarshal(set.Config(), &config); err != nil {
		t.Fatal(err)
	}
	if len(config.Servers) != 1 || config.Servers["computer"].URL == "" {
		t.Fatalf("private drivers exposed: %s", set.Config())
	}
	f := &uiRuntimeFixture{set: set, url: config.Servers["computer"].URL}
	listed := f.rpc(t, ctx, "tools/list", nil)
	var catalog struct {
		Tools []tool `json:"tools"`
	}
	if err = json.Unmarshal(listed, &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog.Tools) != 2 || catalog.Tools[0].Name != "ui_exec" || catalog.Tools[1].Name != "ui_reset" {
		t.Fatalf("public catalog: %s", listed)
	}
	check := func(code string) json.RawMessage {
		t.Helper()
		got := f.execute(t, code)
		if strings.Contains(string(got), `"isError":true`) {
			t.Fatalf("exec failed: %s", got)
		}
		return got
	}
	checkFrame := func(raw json.RawMessage, text string, green, blue uint32) {
		t.Helper()
		var result struct{ Content []struct{ Type, Data string } }
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, part := range result.Content {
			if part.Type == "image" {
				count++
				data, err := base64.StdEncoding.DecodeString(part.Data)
				if err != nil {
					t.Fatal(err)
				}
				img, err := png.Decode(bytes.NewReader(data))
				if err != nil {
					t.Fatal(err)
				}
				r, g, b, _ := img.At(img.Bounds().Max.X/2, img.Bounds().Max.Y/2).RGBA()
				if r != 0 || g != green || b != blue {
					t.Fatalf("wrong viewport pixel (%d,%d,%d)", r, g, b)
				}
			}
		}
		if count != 1 || !strings.Contains(string(raw), text) {
			t.Fatalf("missing page text %q or frame, images=%d", text, count)
		}
	}
	url, _ := json.Marshal(fixture.URL)
	check(`const help=await ui.help('browser');
if(!help.methods.some(x=>x.name==='mouse_click_xy') || help.methods.some(x=>['evaluate','run_code','run_code_unsafe','mouse_drag_xy'].includes(x.name))) throw Error('unsafe capability exposed');
const first=await ui.page(` + string(url) + `);
await first.click('link','Next');
state.note='retained across calls'; return 'second page';`)
	got := check(`const second=await ui.page();
const filled=await second.type('textbox',"Note: Jo's order",state.note);
if(!filled.text.includes(state.note)) throw Error('state lost');
await filled.click('button','Save #42');
await ui.browser.wait_for({text:'Saved'});
ui.emit(await ui.browser.snapshot({})); ui.emit(await ui.browser.take_screenshot({})); return state.note;`)
	if submits.Load() != 1 || !strings.Contains(string(got), "Saved") || !strings.Contains(string(got), `"type":"image"`) || !strings.Contains(string(got), `"mimeType":"image/png"`) {
		t.Fatalf("completion or native image missing; submits=%d result=%s", submits.Load(), got)
	}
	reset := f.rpc(t, ctx, "tools/call", map[string]any{"name": "ui_reset", "arguments": map[string]any{}})
	if !strings.Contains(string(reset), `"reset":true`) {
		t.Fatal(string(reset))
	}
	after := check(`if(Object.keys(state).length)throw Error('state not reset');const snapshot=await ui.browser.snapshot({});ui.emit(snapshot);return 'reset retained page';`)
	if !strings.Contains(string(after), "Saved") || submits.Load() != 1 {
		t.Fatalf("reset changed page: %s", after)
	}
	if _, err = os.Stat(profile); err != nil {
		t.Fatal("reset removed profile", err)
	}
	twins, _ := json.Marshal(fixture.URL + "/twins")
	check(`let v=await ui.page(` + string(twins) + `);
try { await v.click('button','Démarrer'); throw Error('wrong role accepted'); } catch(e) { if(!e.message.includes('No control matches')) throw e; }
v=await v.click('generic','Démarrer'); if(!v.text.includes('Ready'))throw Error(v.text);
await v.click('button','Open twin'); await ui.browser.tabs({action:'select',index:1});`)
	child := check(`const frame=await (await ui.page()).capture(); state.child=frame._meta.viewportObservation; return frame;`)
	checkFrame(child, "Close", 65535, 0)
	check(`await ui.browser.tabs({action:'select',index:0});
for(const method of ['take_screenshot','mouse_click_xy']){
  try { await ui.browser[method]({expectedObservation:state.child,x:117,y:120}); throw Error('accepted foreign tab'); }
  catch(e){ if(!e.message.includes('observation expired')) throw e; }
}
await ui.browser.tabs({action:'select',index:1});`)
	capture := func() {
		t.Helper()
		result := check(`const f=await (await ui.page()).capture();state.child=f._meta.viewportObservation;ui.emit(f.content.find(p=>p.type==='image'));`)
		if !strings.Contains(string(result), `"type":"image"`) {
			t.Fatal("viewport not delivered")
		}
	}
	refused := func(code string) {
		t.Helper()
		result := check(`try {` + code + `;return 'accepted'} catch {return 'rejected'}`)
		if !strings.Contains(string(result), `"text":"rejected"`) {
			t.Fatalf("expected refusal: %s", result)
		}
	}
	const rawClick = `await ui.browser.mouse_click_xy({x:117,y:120,expectedObservation:state.child})`
	refused(`await (await ui.page()).clickAt(117,120)`)
	check(`const f=await (await ui.page()).capture();state.child=f._meta.viewportObservation;return f.text;`)
	refused(rawClick)
	for _, options := range []string{`{fullPage:true}`, `{scale:'device'}`, `{target:ui.ref(s,'button','Close')}`} {
		result := check(`const s=await ui.browser.snapshot({}); const f=await ui.browser.take_screenshot({... ` + options + `,expectedObservation:s._meta.viewportObservation});state.child=f._meta?.viewportObservation;if(state.child)throw Error('wrong screenshot granted input');return f;`)
		if !strings.Contains(string(result), `"type":"image"`) {
			t.Fatal("legacy screenshot unavailable")
		}
		refused(rawClick)
	}
	for _, point := range []string{"-1,1", "1.5,1", "1,1e8"} {
		capture()
		refused(`await (await ui.page({viewportObservation:state.child})).clickAt(` + point + `)`)
	}

	// The separate CDP connection changes this isolated tab without advancing the Engine revision.
	debugURL := "http://127.0.0.1:" + port
	debugClient := &http.Client{Timeout: 5 * time.Second}
	childTarget := func() (string, string) {
		t.Helper()
		list, err := debugClient.Get(debugURL + "/json/list")
		if err != nil {
			t.Fatal(err)
		}
		defer list.Body.Close()
		var targets []struct{ ID, URL, Title, WebSocketDebuggerURL string }
		if err := json.NewDecoder(list.Body).Decode(&targets); err != nil {
			t.Fatal(err)
		}
		for _, target := range targets {
			if target.Title == "Child twin" && target.URL == fixture.URL+"/twins" {
				return target.ID, target.WebSocketDebuggerURL
			}
		}
		t.Fatal("isolated child target not found")
		return "", ""
	}
	_, socketURL := childTarget()
	ws, _, err := websocket.DefaultDialer.DialContext(ctx, socketURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	command := func(method string, params map[string]any) {
		t.Helper()
		if err := ws.WriteJSON(map[string]any{"id": 1, "method": method, "params": params}); err != nil {
			t.Fatal(err)
		}
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			var reply struct {
				ID     int
				Error  json.RawMessage
				Result struct{ ExceptionDetails json.RawMessage }
			}
			if err := ws.ReadJSON(&reply); err != nil {
				t.Fatal(err)
			}
			if reply.ID != 1 {
				continue
			}
			if reply.Error != nil || reply.Result.ExceptionDetails != nil {
				t.Fatalf("CDP %s failed: %+v", method, reply)
			}
			return
		}
	}
	// The empty grid has scrollable tracks but no moving child bounds.
	for _, change := range []struct{ expr, point string }{
		{"window.scrollTo(0,150);if(scrollY!==150)throw Error('window did not scroll')", "79,159"},
		{"scroller.scrollTop=45;if(scroller.scrollTop!==45)throw Error('container did not scroll')", "325,40"},
		{"scrollShadow()", "365,40"},
		{"document.querySelector('canvas').getContext('2d').fillRect(58,90,12,12)", "79,159"},
	} {
		capture()
		command("Runtime.evaluate", map[string]any{"expression": change.expr})
		stale := f.execute(t, `try {await (await ui.page({viewportObservation:state.child})).clickAt(`+change.point+`)} catch(e) { return e.message }`)
		receipts := cancellationSummary(t, stale).Structured.Receipts
		if len(receipts) != 1 || receipts[0].Status != "not_dispatched" || !strings.Contains(string(stale), "Viewport changed before the click") {
			t.Fatalf("change %s: %s", change.expr, stale)
		}
		command("Runtime.evaluate", map[string]any{"expression": "window.scrollTo(0,0)"})
	}
	capture()
	command("Emulation.setDeviceMetricsOverride", map[string]any{"width": 633, "height": 410, "deviceScaleFactor": 1, "mobile": false})
	refused(rawClick)
	command("Runtime.evaluate", map[string]any{"expression": "window.scrollTo(0,0); scroller.scrollTop=0"})
	capture()
	command("Page.enable", map[string]any{})
	command("Runtime.evaluate", map[string]any{"expression": "setTimeout(()=>alert('Pause'),20)"})
	for {
		var event struct{ Method string }
		if err := ws.ReadJSON(&event); err != nil {
			t.Fatal(err)
		}
		if event.Method == "Page.javascriptDialogOpening" {
			break
		}
	}
	modal := cancellationSummary(t, f.execute(t, rawClick))
	if receipts := modal.Structured.Receipts; len(receipts) != 1 || receipts[0].Status != "not_dispatched" {
		t.Fatalf("modal receipts: %+v", receipts)
	}
	command("Page.handleJavaScriptDialog", map[string]any{"accept": true})
	capture()
	command("Runtime.evaluate", map[string]any{"expression": "scroller.scrollTop=90; const firstTick=ticks; new Promise(resolve=>setTimeout(()=>resolve(ticks-firstTick),100)).then(n=>{if(n<2)throw Error('timer stalled')})", "awaitPromise": true})
	painted := check(`const v=await ui.page({viewportObservation:state.child});state.previous=state.child;const next=await v.clickAt(79,159,{visual:'always'});
if(!next.text.includes('1,2'))throw Error(next.text);
state.child=next._meta.viewportObservation;return next;`)
	checkFrame(painted, "1,2", 65535, 65535)
	refused(`await (await ui.page({viewportObservation:state.previous})).clickAt(79,159)`)
	closed := check(`const v=await ui.page({viewportObservation:state.child}); const receipt=await v.clickAt(180,72,{visual:'always'});
if(receipt.visual_status!=='unavailable'||receipt.content.some(p=>p.type==='image'))throw Error('wrong closed-tab readback');return receipt;`)
	var reply struct {
		Summary struct{ Receipts []uiDispatchReceipt } `json:"structuredContent"`
	}
	if err := json.Unmarshal(closed, &reply); err != nil {
		t.Fatal(err)
	}
	if receipts := reply.Summary.Receipts; len(receipts) != 1 || receipts[0].Method != "browser_mouse_click_xy" || receipts[0].Status != "confirmed" {
		t.Fatalf("closed-tab receipts: %+v", receipts)
	}
	parent := check(`return await (await ui.page()).capture();`)
	checkFrame(parent, "Ready", 0, 65535)
	// Close the observed target outside the Engine. Its revision is still
	// current, so only the driver's tab identity can protect the same-URL parent.
	check(`await (await ui.page()).click('button','Open twin');
await ui.browser.tabs({action:'select',index:1});
const frame=await (await ui.page()).capture();state.child=frame._meta.viewportObservation;return frame;`)
	childID, _ := childTarget()
	closeTarget, err := debugClient.Get(debugURL + "/json/close/" + childID)
	if err != nil {
		t.Fatal(err)
	}
	if err := closeTarget.Body.Close(); err != nil {
		t.Fatal(err)
	}
	if closeTarget.StatusCode != http.StatusOK {
		t.Fatal(closeTarget.Status)
	}
	rejected := cancellationSummary(t, f.execute(t, rawClick))
	if receipts := rejected.Structured.Receipts; len(receipts) != 1 || receipts[0].Status != "not_dispatched" {
		t.Fatalf("stale child receipts: %+v", receipts)
	}
	if gridClicks.Load() != 1 || childCloses.Load() != 1 || parentClicks.Load() != 0 {
		t.Fatalf("grid=%d closes=%d parent=%d", gridClicks.Load(), childCloses.Load(), parentClicks.Load())
	}
	t.Log("public ui_exec/ui_reset; actual MCP two-page async form; state retained; one submit; native image; reset retained page/profile")
}
