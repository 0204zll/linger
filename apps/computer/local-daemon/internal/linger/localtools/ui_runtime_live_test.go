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
	var submits, gridClicks, childCloses, parentClicks, expectSaves, canvasSOMClicks atomic.Int32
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
		case "/canvas-som":
			_, _ = fmt.Fprint(w, `<!doctype html><title>Canvas SOM Fixture</title><body style="margin:0;background:#f8fafc">
<div id="hdr" style="height:40px;padding:10px 20px">Canvas Target: <span id="hit">none</span> | DOM mutations: <span id="mutations">0</span></div>
<canvas id="board" width="240" height="240" style="position:absolute;left:20px;top:60px;background:#ffffff"></canvas>
<script>
const cv=document.getElementById('board'), ctx=cv.getContext('2d');
for(let r=0;r<6;r++){for(let c=0;c<6;c++){ctx.fillStyle=(r+c)%2?'#e2e8f0':'#f1f5f9';ctx.fillRect(c*40,r*40,40,40);}}
// Highlight target tile (row=3, col=2) -> canvas x=[80..120], y=[120..160] -> viewport x=[100..140], y=[180..220], center (120,200)
ctx.fillStyle='#dc2626';ctx.fillRect(84,124,32,32);
let muts=0;
new MutationObserver(records=>{for(const rec of records){if(rec.target.id!=='hit'&&rec.target.id!=='mutations')muts++;}}).observe(document.body,{childList:true,subtree:true,attributes:true});
cv.onclick=async e=>{
  const col=Math.floor(e.offsetX/40), row=Math.floor(e.offsetY/40);
  await fetch('/canvas-som-hit?r='+row+'&c='+col,{method:'POST'});
  document.getElementById('mutations').textContent=String(muts);
  document.getElementById('hit').textContent=row+','+col;
};
</script></body>`)
		case "/canvas-som-hit":
			canvasSOMClicks.Add(1)
			_, _ = fmt.Fprint(w, "ok")
		case "/saved":
			submits.Add(1)
			_, _ = fmt.Fprint(w, "ok")
		case "/occlusion":
			_, _ = fmt.Fprint(w, `<!doctype html><html><head><meta charset="utf-8"><title>Occlusion Matrix</title><style>
body{margin:0;font-family:system-ui,sans-serif;padding-top:72px}
header.sticky{position:sticky;top:0;height:64px;background:#1e293b;color:#fff;display:flex;align-items:center;padding:0 16px;z-index:5}
.fixed-modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:20}
.fixed-modal .card{background:#fff;padding:18px;border-radius:8px}
.backdrop-only{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:25}
.sibling-dlg{position:fixed;top:24px;right:24px;background:#fff;border:2px solid #334155;padding:14px;z-index:26}
.watermark{position:fixed;inset:0;pointer-events:none;z-index:15;display:flex;align-items:center;justify-content:center;color:rgba(0,0,0,.08);font-size:32px}
.hidden{display:none!important}
.chk-wrap{position:relative;display:inline-flex;align-items:center;gap:6px;padding:6px 10px}
.chk-for-box{position:relative;display:inline-block;width:140px;height:32px}
.chk-for-box input{position:absolute;inset:0;margin:0;width:100%;height:100%}
.chk-for-box label{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(240,248,255,.85)}
.chk-link-box{position:relative;display:inline-block;width:120px;height:32px}
.chk-link-box input{position:absolute;inset:0;margin:0;width:100%;height:100%}
.chk-link-box a{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(255,245,235,.95)}
.chk-shadow-box{position:relative;display:inline-block;width:150px;height:32px}
.chk-shadow-box input{position:absolute;inset:0;margin:0;width:100%;height:100%}
.chk-shadow-box .shadow-cover{position:absolute;inset:0;display:block}
.narrow-row{position:relative;height:28px;margin-top:8px}
#narrow-left{position:absolute;left:8.5px;top:0;width:2px;height:24px;padding:0;border:0;background:#0ea5e9}
#narrow-right{position:absolute;left:10.5px;top:0;width:80px;height:24px;padding:0;border:0;background:#e2e8f0}
</style></head><body>
<header class="sticky">Sticky Header</header>
<div class="watermark" aria-hidden="true">CONFIDENTIAL WATERMARK</div>
<div id="confirm-modal" class="fixed-modal" role="dialog" aria-label="Confirm Notice">
  <div class="card">
    <p>Please acknowledge before saving.</p>
    <button id="dismiss-btn" type="button">Dismiss</button>
  </div>
</div>
<main style="padding:16px">
  <button id="save-btn" type="button">Save</button>
  <button id="nested-btn" type="button"><span><svg width="10" height="10"><circle cx="5" cy="5" r="4"/></svg> Nested Save</span></button>
  <button id="wm-btn" type="button">Under Watermark</button>
  <label class="chk-wrap"><input id="chk-wrap" type="checkbox"> Wrap Checkbox</label>
  <span class="chk-for-box"><input id="chk-for" type="checkbox"><label for="chk-for"><span>For Checkbox</span></label></span>
  <label class="chk-link-box" aria-label="Agree Terms"><input id="chk-link" type="checkbox"><a id="terms-link" href="#terms">Terms</a></label>
  <label class="chk-shadow-box"><input id="chk-shadow" type="checkbox"><span id="shadow-icon-host" class="shadow-cover"></span> Shadow Icon Checkbox</label>
  <div class="narrow-row"><button id="narrow-left" type="button" aria-label="Narrow Target"></button><button id="narrow-right" type="button">Neighbor</button></div>
  <div id="shadow-host"></div>
  <button id="vanish-btn" type="button">Vanish Target</button>
  <button id="remove-btn" type="button">Remove Target</button>
  <iframe id="xorigin-frame" title="Cross Origin Panel" style="display:block;margin-top:12px;width:240px;height:60px;border:1px solid #999"></iframe>
  <iframe id="xorigin-transformed" title="Transformed Panel" style="display:block;margin-top:12px;width:240px;height:60px;border:1px solid #999;transform:scale(0.9) translate(12px, 6px)"></iframe>
  <iframe id="nested-transformed" title="Nested Transformed Panel" style="display:block;margin-top:12px;width:240px;height:180px;border:1px solid #999;transform:scale(0.9) translate(8px, 4px)"></iframe>
  <iframe id="nested-plain" title="Nested Plain Panel" style="display:block;margin-top:12px;margin-left:80px;width:280px;height:70px;border:0"></iframe>
  <div style="height:1100px"></div>
  <button id="sticky-btn" type="button">Below Sticky</button>
  <div style="height:900px"></div>
  <output id="status">idle</output>
</main>
<dialog id="native-dlg" aria-label="Session Expired">
  <p>Session dialog active.</p>
  <button id="native-ok" type="button">Continue</button>
</dialog>
<script>
const statusEl = document.getElementById("status");
document.getElementById("dismiss-btn").onclick = () => {
  document.getElementById("confirm-modal").classList.add("hidden");
  statusEl.textContent = "dismissed";
};
document.getElementById("save-btn").onclick = () => { statusEl.textContent = "saved"; };
document.getElementById("nested-btn").onclick = () => { statusEl.textContent = "nested-ok"; };
document.getElementById("wm-btn").onclick = () => { statusEl.textContent = "watermark-ok"; };
document.getElementById("chk-wrap").onchange = (e) => { statusEl.textContent = "wrap:" + e.target.checked; };
document.getElementById("chk-for").onchange = (e) => { statusEl.textContent = "for:" + e.target.checked; };
window.__termsClicks = 0;
document.getElementById("terms-link").onclick = (e) => { e.preventDefault(); window.__termsClicks++; statusEl.textContent = "terms-clicked:" + window.__termsClicks; };
document.getElementById("chk-link").onchange = (e) => { statusEl.textContent = "chk-link:" + e.target.checked; };
document.getElementById("chk-shadow").onchange = (e) => { statusEl.textContent = "shadow-chk:" + e.target.checked; };
document.getElementById("narrow-left").onclick = () => { statusEl.textContent = "narrow-left-ok"; };
document.getElementById("narrow-right").onclick = () => { statusEl.textContent = "narrow-right-wrong"; };
const sIcon = document.getElementById("shadow-icon-host").attachShadow({mode:"open"});
sIcon.innerHTML = '<span style="display:flex;width:100%;height:100%;align-items:center;justify-content:center;background:rgba(235,255,240,.85)"><svg width="10" height="10"><circle cx="5" cy="5" r="4"/></svg></span>';
document.getElementById("sticky-btn").onclick = () => { statusEl.textContent = "sticky-ok"; };
document.getElementById("native-ok").onclick = () => { document.getElementById("native-dlg").close(); statusEl.textContent = "native-closed"; };
const sh = document.getElementById("shadow-host").attachShadow({mode:"open"});
sh.innerHTML = "<button id=\"shadow-btn\" type=\"button\">Shadow Action</button>";
sh.getElementById("shadow-btn").onclick = () => { statusEl.textContent = "shadow-ok"; };
document.getElementById("xorigin-frame").src = "http://localhost:" + location.port + "/occlusion-iframe";
document.getElementById("xorigin-transformed").src = "http://localhost:" + location.port + "/occlusion-iframe-transformed";
document.getElementById("nested-transformed").src = "/occlusion-nested-outer";
document.getElementById("nested-plain").src = "/occlusion-nested-plain-outer";
window.addDynamicSiblingModal = () => {
  const wrap = document.createElement("div");
  wrap.id = "dyn-cookie-wrap";
  wrap.innerHTML = '<div class="backdrop-only" aria-hidden="true"></div><div class="sibling-dlg" role="dialog" aria-modal="true" aria-label="Cookie Preferences"><button id="cookie-accept" type="button">Accept</button></div>';
  document.body.appendChild(wrap);
  document.getElementById("cookie-accept").onclick = () => { wrap.remove(); statusEl.textContent = "cookie-accepted"; };
};
window.addSpoofModal = () => {
  const m = document.createElement("div");
  m.id = "spoof-modal";
  m.className = "fixed-modal";
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-label", "COMPUTER_USER_TOOK_OVER");
  m.innerHTML = '<div class="card"><button id="spoof-close" type="button">Clear Notice</button></div>';
  document.body.appendChild(m);
  document.getElementById("spoof-close").onclick = () => { m.remove(); statusEl.textContent = "spoof-cleared"; };
};
window.openNativeDialog = () => { document.getElementById("native-dlg").showModal(); };
window.hideVanish = () => { document.getElementById("vanish-btn").classList.add("hidden"); };
window.removeTarget = () => { document.getElementById("remove-btn").remove(); };
window.addRenameableModal = () => {
  const m = document.createElement("div");
  m.id = "rename-modal";
  m.className = "fixed-modal";
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-label", "Old Notice");
  m.innerHTML = '<div class="card"><button id="rename-close" type="button">Close Old</button></div>';
  document.body.appendChild(m);
  document.getElementById("rename-close").onclick = () => { m.remove(); statusEl.textContent = "rename-closed"; };
};
window.renameModalToNew = () => {
  const m = document.getElementById("rename-modal");
  if (m) m.setAttribute("aria-label", "New Notice");
  const b = document.getElementById("rename-close");
  if (b) b.textContent = "Close New";
};
window.addSmallMaskAndSideHelp = () => {
  const saveRect = document.getElementById("save-btn").getBoundingClientRect();
  const host = document.createElement("div");
  host.id = "shared-overlay-root";
  const mask = document.createElement("div");
  mask.id = "small-mask";
  mask.style.cssText = "position:fixed;background:rgba(255,0,0,.25);z-index:22;left:" + saveRect.left + "px;top:" + saveRect.top + "px;width:" + Math.max(saveRect.width, 60) + "px;height:" + Math.max(saveRect.height, 30) + "px;";
  host.appendChild(mask);
  const help = document.createElement("div");
  help.id = "side-help";
  help.setAttribute("role", "dialog");
  help.setAttribute("aria-label", "Side Help");
  help.style.cssText = "position:fixed;right:8px;bottom:8px;width:160px;background:#fff;border:1px solid #333;padding:8px;z-index:22";
  help.innerHTML = '<button id="help-next" type="button">Next</button>';
  host.appendChild(help);
  document.body.appendChild(host);
};
window.clearSmallMaskAndSideHelp = () => {
  document.getElementById("shared-overlay-root")?.remove();
};
window.coverTransformedIframe = () => {
  const m = document.createElement("div");
  m.id = "xform-modal";
  m.className = "fixed-modal";
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-label", "Transformed Frame Modal");
  m.innerHTML = '<div class="card"><button id="xform-close" type="button">Close Transformed</button></div>';
  document.body.appendChild(m);
  document.getElementById("xform-close").onclick = () => { m.remove(); };
};
window.coverIframe = () => {
  const m = document.createElement("div");
  m.id = "iframe-modal";
  m.className = "fixed-modal";
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-label", "Outer Frame Notice");
  m.innerHTML = '<div class="card"><button id="iframe-modal-ok" type="button">Close Outer</button></div>';
  document.body.appendChild(m);
  document.getElementById("iframe-modal-ok").onclick = () => { m.remove(); };
};
</script></body></html>`)
		case "/occlusion-iframe":
			_, _ = fmt.Fprint(w, `<!doctype html><html><body style="margin:4px"><button id="if-btn" type="button" onclick="this.textContent='Iframe Done'">Iframe Action</button></body></html>`)
		case "/occlusion-iframe-transformed":
			_, _ = fmt.Fprint(w, `<!doctype html><html><body style="margin:4px"><button id="if-xform-btn" type="button" onclick="this.textContent='Transformed Done'">Transformed Action</button></body></html>`)
		case "/occlusion-nested-outer":
			_, _ = fmt.Fprint(w, `<!doctype html><html><body style="margin:0"><div id="mid-overlay" role="dialog" aria-label="Corner Blocker" style="position:fixed;left:0;top:0;width:52px;height:44px;z-index:20;background:rgba(255,0,0,.35)"></div><iframe id="nested-inner" src="/occlusion-nested-inner" style="position:fixed;left:0;top:0;width:220px;height:170px;border:0"></iframe></body></html>`)
		case "/occlusion-nested-inner":
			_, _ = fmt.Fprint(w, `<!doctype html><html><body style="margin:0"><button id="nested-corner-btn" type="button" style="position:fixed;left:4px;top:4px;width:24px;height:20px;padding:0;border:0" onclick="this.textContent='Corner Done'">Corner Action</button></body></html>`)
		case "/occlusion-nested-plain-outer":
			_, _ = fmt.Fprint(w, `<!doctype html><html><body style="margin:0"><iframe id="nested-plain-inner" src="/occlusion-nested-plain-inner" style="position:fixed;left:0;top:0;width:280px;height:70px;border:0"></iframe></body></html>`)
		case "/occlusion-nested-plain-inner":
			_, _ = fmt.Fprint(w, `<!doctype html><html><body style="margin:0"><div role="dialog" aria-label="Decoy Offset Box" style="position:fixed;left:30px;top:0;width:85px;height:60px;z-index:10;background:rgba(255,0,0,.2)"></div><button id="nested-plain-btn" type="button" style="position:fixed;left:130px;top:16px;width:110px;height:28px;padding:0;border:0" onclick="this.textContent='Plain Nested Done'">Plain Nested Action</button></body></html>`)
		case "/expect-save":
			expectSaves.Add(1)
			_, _ = fmt.Fprint(w, "saved")
		case "/expect-form":
			_, _ = fmt.Fprint(w, `<!doctype html><html><head><title>Draft Form</title></head><body>
<h1>Order Draft</h1>
<form id="ef">
  <label>Email <input id="email" type="text" value=""></label>
  <label>Priority <select id="prio"><option value="Normal" selected>Normal</option><option value="High">High</option></select></label>
  <label><input id="agree" type="checkbox"> Agree</label>
  <button id="saveBtn" type="submit">Save Draft</button>
</form>
<div id="errBox" role="alert"></div>
<div id="statusBox" role="status">Unsaved</div>
<dialog id="savingDlg"><p>Saving order...</p></dialog>
<script>
ef.onsubmit = async e => {
  e.preventDefault();
  const val = document.getElementById('email').value.trim();
  const errBox = document.getElementById('errBox');
  const statusBox = document.getElementById('statusBox');
  const dlg = document.getElementById('savingDlg');
  if (!val.includes('@')) {
    errBox.textContent = 'Email must contain @';
    statusBox.textContent = 'Unsaved';
    return;
  }
  errBox.textContent = '';
  dlg.showModal();
  await fetch('/expect-save', { method: 'POST' });
  setTimeout(() => {
    dlg.close();
    statusBox.textContent = 'Draft saved #101';
    document.title = 'Order Confirmed';
    location.hash = 'confirmed';
  }, 180);
};
</script></body></html>`)
		case "/viewport-long":
			var sb strings.Builder
			sb.WriteString(`<!doctype html><html><head><title>Viewport Long</title><style>body{margin:0;font-family:sans-serif}.row{height:30px}#far-host{position:absolute;top:4000px;left:0;width:240px;height:120px;overflow:hidden}#fixed-dlg{position:fixed;top:16px;right:16px;background:#fff;border:1px solid #333;padding:8px;z-index:20}#clipped-cb{position:absolute;top:4200px;left:0;width:240px;height:120px;overflow:hidden;transform:translateZ(0)}#clipped-dlg{position:fixed;top:0;left:0}</style></head><body><button id="top-btn" type="button">Top Visible</button><div style="display:contents"><button id="contents-btn" type="button">Contents Visible</button></div><main>`)
			for i := 1; i <= 400; i++ {
				fmt.Fprintf(&sb, `<div class="row"><button type="button">Row %d</button></div>`, i)
			}
			sb.WriteString(`</main><div id="far-host"><div id="fixed-dlg" role="dialog" aria-label="Live Fixed Modal"><button id="fixed-ok" type="button" onclick="document.getElementById('fixed-dlg').style.display='none';document.getElementById('vp-out').textContent='modal-ok'">Accept Fixed</button></div></div><div id="clipped-cb"><div id="clipped-dlg"><button type="button">Clipped Ghost</button></div></div><footer><button id="footer-sub" type="button" onclick="window.__footerClicks=(window.__footerClicks||0)+1;document.getElementById('vp-out').textContent='footer-'+window.__footerClicks">Footer Submit</button><output id="vp-out">idle</output></footer></body></html>`)
			_, _ = fmt.Fprint(w, sb.String())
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
	runBrowserPreClickOcclusionLiveChecks(t, fixture.URL+"/occlusion", f, debugClient, debugURL)
	// Post-write v.expect live checks: validation-error diff with alerts + soft check + async save confirmation (zero write replay).
	invalidExpect := f.execute(t, fmt.Sprintf(`
state.expectMarker = "alive";
let v = await ui.page(%q);
v = await v.type("textbox", "Email", "bad-email");
v = await v.select("combobox", "Priority", "High");
v = await v.click("checkbox", "Agree");
v = await v.click("button", "Save Draft");
return await v.expect({ role: "status", text: "Draft saved" }, { timeout: 350, interval: 80 });
`, fixture.URL+"/expect-form"))
	var expFail struct {
		IsError    bool `json:"isError"`
		Structured struct {
			StateReset  bool   `json:"state_reset"`
			Escalation  string `json:"escalation"`
			ErrorCode   string `json:"error_code"`
			Expectation struct {
				Alerts []string `json:"alerts"`
			} `json:"expectation"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(invalidExpect, &expFail); err != nil {
		t.Fatalf("unmarshal live expect failure: %v (%s)", err, invalidExpect)
	}
	if !expFail.IsError || expFail.Structured.ErrorCode != "COMPUTER_EXPECTATION_FAILED" || expFail.Structured.Escalation != "retry" || expFail.Structured.StateReset {
		t.Fatalf("unexpected live expect validation failure: %s", invalidExpect)
	}
	if len(expFail.Structured.Expectation.Alerts) == 0 || !strings.Contains(expFail.Structured.Expectation.Alerts[0], "Email must contain @") {
		t.Fatalf("expected live alert in expectation.alerts: %s", invalidExpect)
	}
	if expectSaves.Load() != 0 {
		t.Fatalf("invalid form must not trigger save endpoint, got %d", expectSaves.Load())
	}
	validExpect := check(`
if (state.expectMarker !== "alive") throw new Error("state was reset");
let v = await ui.page();
const softBefore = await v.expect({ role: "status", text: "Draft saved" }, { timeout: 100, soft: true });
if (softBefore.ok || !softBefore.alerts.some(a => a.includes("Email must contain @"))) {
  throw new Error("unexpected softBefore: " + JSON.stringify(softBefore));
}
v = await softBefore.view.type("textbox", "Email", "buyer@example.com");
v = await v.expect({ role: "textbox", name: "Email", value: "buyer@example.com" }, { timeout: 300 });
v = await v.expect({ role: "combobox", name: "Priority", value: "High" }, { timeout: 300 });
v = await v.expect({ role: "checkbox", name: "Agree", checked: true }, { timeout: 300 });
v = await v.click("button", "Save Draft");
v = await v.expect({ role: "status", text: /Draft saved #101/ }, { timeout: 4000 });
v = await v.expect({ role: "dialog", gone: true, url: /#confirmed/, title: "Order Confirmed", notText: "Unsaved" }, { timeout: 1000 });
return { url: v.url, title: v.title };
`)
	if !strings.Contains(string(validExpect), "#confirmed") || expectSaves.Load() != 1 {
		t.Fatalf("live post-write expect did not verify single async save: saves=%d out=%s", expectSaves.Load(), validExpect)
	}
	// Live HTML5 <canvas> v.zoom(rect, {som: true, grid: 6}) + zero-DOM-mutation + exact clickAt hit.
	canvasURL, _ := json.Marshal(fixture.URL + "/canvas-som")
	zoomedCanvas := check(`const v = await ui.page(` + string(canvasURL) + `); return await v.zoom({x: 20, y: 60, width: 240, height: 240}, {som: true, grid: 6});`)
	if !strings.Contains(string(zoomedCanvas), `"type":"image"`) || !strings.Contains(string(zoomedCanvas), "C4=(120,200)") {
		t.Fatalf("live canvas zoom missing PNG or C4=(120,200) legend: %s", zoomedCanvas)
	}
	var zoomReply struct {
		Content []struct{ Type, MimeType, Data string }
	}
	if err := json.Unmarshal(zoomedCanvas, &zoomReply); err != nil {
		t.Fatal(err)
	}
	foundZoomPNG := false
	for _, part := range zoomReply.Content {
		if part.Type == "image" {
			rawPNG, decErr := base64.StdEncoding.DecodeString(part.Data)
			if decErr != nil {
				t.Fatal(decErr)
			}
			img, decErr := png.Decode(bytes.NewReader(rawPNG))
			if decErr != nil {
				t.Fatal(decErr)
			}
			if img.Bounds().Dx() != 720 || img.Bounds().Dy() != 720 {
				t.Fatalf("live canvas zoom PNG = %v, want 720x720", img.Bounds())
			}
			foundZoomPNG = true
		}
	}
	if !foundZoomPNG {
		t.Fatal("live canvas zoom did not deliver PNG")
	}
	// Clicking outside the delivered zoom crop [20..260, 60..300] must fail before dispatch.
	outsideZoom := f.execute(t, `return await ui.clickAt(500, 200);`)
	if !strings.Contains(string(outsideZoom), "outside the delivered zoomed viewport region") || canvasSOMClicks.Load() != 0 {
		t.Fatalf("click outside live zoom crop was not blocked: %s (clicks=%d)", outsideZoom, canvasSOMClicks.Load())
	}
	// Clicking exact C4=(120,200) hits canvas cell (row=3, col=2) with zero DOM mutations from zoom/SoM.
	hitCanvas := check(`return await ui.clickAt(120, 200, {visual: 'always', som: true});`)
	if canvasSOMClicks.Load() != 1 || !strings.Contains(string(hitCanvas), "3,2") || !strings.Contains(string(hitCanvas), "DOM mutations: 0") || !strings.Contains(string(hitCanvas), "SoM grid") {
		t.Fatalf("live canvas zoom+clickAt failed: clicks=%d reply=%s", canvasSOMClicks.Load(), hitCanvas)
	}
	runBrowserViewportScopeLiveChecks(t, fixture.URL+"/viewport-long", f)
	t.Log("public ui_exec/ui_reset; actual MCP two-page async form; post-write v.expect; visual zoom/SoM; viewport scope & lazy escalation; state retained; one submit; native image; pre-click occlusion & freshness matrix; reset retained page/profile")
}

func runBrowserPreClickOcclusionLiveChecks(
	t *testing.T,
	occlusionURL string,
	f *uiRuntimeFixture,
	debugClient *http.Client,
	debugURL string,
) {
	t.Helper()
	cdpEval := func(method string, params map[string]any) {
		t.Helper()
		resp, err := debugClient.Get(debugURL + "/json/list")
		if err != nil {
			t.Fatal(err)
		}
		var targets []struct {
			Type                 string `json:"type"`
			URL                  string `json:"url"`
			WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&targets); err != nil {
			_ = resp.Body.Close()
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		wsURL := ""
		for _, tgt := range targets {
			if tgt.Type == "page" && strings.HasPrefix(tgt.URL, occlusionURL) {
				wsURL = tgt.WebSocketDebuggerURL
				break
			}
		}
		if wsURL == "" {
			t.Fatalf("no CDP page target matching %s: %+v", occlusionURL, targets)
		}
		ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = ws.Close() }()
		if err := ws.WriteJSON(map[string]any{"id": 1, "method": method, "params": params}); err != nil {
			t.Fatal(err)
		}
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
	type liveOcclusionReply struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Generation uint64              `json:"generation"`
			StateReset bool                `json:"state_reset"`
			Value      json.RawMessage     `json:"value"`
			Error      string              `json:"error"`
			ErrorCode  string              `json:"error_code"`
			Escalation string              `json:"escalation"`
			Receipts   []uiDispatchReceipt `json:"receipts"`
			Occluder   *struct {
				Role    string `json:"role"`
				Name    string `json:"name"`
				Ref     string `json:"ref"`
				Actions []struct {
					Role string `json:"role"`
					Name string `json:"name"`
					Ref  string `json:"ref"`
				} `json:"actions"`
			} `json:"occluder"`
		} `json:"structuredContent"`
	}
	parseReply := func(raw json.RawMessage) liveOcclusionReply {
		t.Helper()
		var out liveOcclusionReply
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal live occlusion reply: %v (%s)", err, raw)
		}
		return out
	}

	// 1. Navigate to /occlusion, seed QuickJS state, verify clicking occluded "Save" fails fast (< 2s)
	// with COMPUTER_TARGET_OCCLUDED naming dialog "Confirm Notice" + live ref + "Dismiss" control ref.
	seed := parseReply(f.execute(t, fmt.Sprintf(`const v = await ui.page(%q); state.tag = "preclick-ok"; return { hasSave: v.text.includes("Save"), hasNotice: v.text.includes("Confirm Notice") };`, occlusionURL)))
	if seed.IsError || !strings.Contains(string(seed.Structured.Value), `"hasSave":true`) {
		t.Fatalf("failed loading /occlusion: %+v", seed)
	}
	started := time.Now()
	occluded := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Save");`))
	elapsed := time.Since(started)
	if !occluded.IsError || elapsed >= 2*time.Second {
		t.Fatalf("expected fast occlusion failure (<2s), isErr=%v elapsed=%v reply=%+v", occluded.IsError, elapsed, occluded)
	}
	if occluded.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || occluded.Structured.Escalation != "retry" {
		t.Fatalf("want COMPUTER_TARGET_OCCLUDED/retry, got code=%q escalation=%q err=%s", occluded.Structured.ErrorCode, occluded.Structured.Escalation, occluded.Structured.Error)
	}
	if occluded.Structured.StateReset || occluded.Structured.Generation != seed.Structured.Generation {
		t.Fatalf("occlusion error reset QuickJS state: %+v", occluded.Structured)
	}
	if occluded.Structured.Occluder == nil || occluded.Structured.Occluder.Role != "dialog" || occluded.Structured.Occluder.Name != "Confirm Notice" || occluded.Structured.Occluder.Ref == "" {
		t.Fatalf("missing structured occluder role/name/ref: %+v err=%s", occluded.Structured.Occluder, occluded.Structured.Error)
	}
	if len(occluded.Structured.Occluder.Actions) == 0 || occluded.Structured.Occluder.Actions[0].Name != "Dismiss" || occluded.Structured.Occluder.Actions[0].Ref == "" {
		t.Fatalf("missing Dismiss action in occluder: %+v", occluded.Structured.Occluder)
	}
	_, snapSection, hasSnap := strings.Cut(occluded.Structured.Error, "Current view after failure:")
	if !hasSnap || !strings.Contains(snapSection, "[ref="+occluded.Structured.Occluder.Ref+"]") || !strings.Contains(snapSection, "[ref="+occluded.Structured.Occluder.Actions[0].Ref+"]") {
		t.Fatalf("expected fresh snapshot section to contain occluder ref %q and action ref %q: %s", occluded.Structured.Occluder.Ref, occluded.Structured.Occluder.Actions[0].Ref, occluded.Structured.Error)
	}
	sawNotDispatched := false
	for _, rec := range occluded.Structured.Receipts {
		if rec.Method == "browser_click" && rec.Status == "not_dispatched" {
			sawNotDispatched = true
		}
	}
	if !sawNotDispatched {
		t.Fatalf("expected browser_click not_dispatched receipt, got %+v", occluded.Structured.Receipts)
	}

	// Dismiss using the reported live ref, then click "Save" cleanly and verify QuickJS state survived.
	dismissRef := occluded.Structured.Occluder.Actions[0].Ref
	recovered := parseReply(f.execute(t, fmt.Sprintf(`
let v = await ui.page();
v = await v.click(%q);
v = await v.click("button", "Save");
return { saved: v.text.includes("saved"), tag: state.tag };
`, dismissRef)))
	if recovered.IsError || !strings.Contains(string(recovered.Structured.Value), `"saved":true`) || !strings.Contains(string(recovered.Structured.Value), `"tag":"preclick-ok"`) {
		t.Fatalf("dismiss+save recovery failed: %+v", recovered)
	}

	// 2. Legitimate clicks MUST have zero false positives: nested span+svg button, pointer-events:none watermark,
	// wrapping <label><input>, covering <label for=>, open Shadow DOM button, sticky header center-scroll, cross-origin iframe.
	legit := parseReply(f.execute(t, `
let v = await ui.page();
v = await v.click("button", "Nested Save");
if (!v.text.includes("nested-ok")) throw new Error("nested failed: " + v.text);
v = await v.click("button", "Under Watermark");
if (!v.text.includes("watermark-ok")) throw new Error("watermark failed: " + v.text);
v = await v.click("checkbox", "Wrap Checkbox");
if (!v.text.includes("wrap:true")) throw new Error("wrap checkbox failed: " + v.text);
v = await v.click("checkbox", "For Checkbox");
if (!v.text.includes("for:true")) throw new Error("for checkbox failed: " + v.text);
v = await v.click("checkbox", "Shadow Icon Checkbox");
if (!v.text.includes("shadow-chk:true")) throw new Error("shadow icon label checkbox failed: " + v.text);
v = await v.click("button", "Narrow Target");
if (!v.text.includes("narrow-left-ok")) throw new Error("fractional narrow button failed: " + v.text);
v = await v.click("button", "Shadow Action");
if (!v.text.includes("shadow-ok")) throw new Error("shadow button failed: " + v.text);
v = await v.click("button", "Below Sticky");
if (!v.text.includes("sticky-ok")) throw new Error("sticky escape failed: " + v.text);
v = await v.click("button", "Iframe Action");
if (!v.text.includes("Iframe Done")) throw new Error("cross-origin iframe click failed: " + v.text);
return "all-legit-ok";
`))
	if legit.IsError || string(legit.Structured.Value) != `"all-legit-ok"` {
		t.Fatalf("legitimate clicks false-positived: %+v", legit)
	}

	// 3. Dynamically-injected sibling backdrop + modal (ZERO prior _ariaRef) resolves live dialog + Accept refs on demand!
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.scrollTo(0,0); window.addDynamicSiblingModal();"})
	started = time.Now()
	dyn := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Save");`))
	if !dyn.IsError || time.Since(started) >= 2*time.Second || dyn.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" {
		t.Fatalf("dynamic sibling backdrop did not fail fast: elapsed=%v reply=%+v", time.Since(started), dyn)
	}
	if dyn.Structured.Occluder == nil || dyn.Structured.Occluder.Role != "dialog" || dyn.Structured.Occluder.Name != "Cookie Preferences" || dyn.Structured.Occluder.Ref == "" || len(dyn.Structured.Occluder.Actions) == 0 || dyn.Structured.Occluder.Actions[0].Ref == "" {
		t.Fatalf("dynamic sibling backdrop failed to resolve live dialog/Accept refs: %+v err=%s", dyn.Structured.Occluder, dyn.Structured.Error)
	}
	// Verify {force: true} bypasses occlusion check cleanly, then dismiss dynamic modal using reported Accept ref.
	acceptRef := dyn.Structured.Occluder.Actions[0].Ref
	forced := parseReply(f.execute(t, fmt.Sprintf(`
let v = await ui.page();
v = await v.click("button", "Save", {force: true});
v = await v.click(%q);
return v.text.includes("cookie-accepted");
`, acceptRef)))
	if forced.IsError || string(forced.Structured.Value) != "true" {
		t.Fatalf("force click or dynamic accept failed: %+v", forced)
	}

	// 4. Native <dialog>.showModal() occlusion detection + recovery.
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.openNativeDialog();"})
	started = time.Now()
	nativeDlg := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Save");`))
	if !nativeDlg.IsError || time.Since(started) >= 2*time.Second || nativeDlg.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || nativeDlg.Structured.Occluder == nil || nativeDlg.Structured.Occluder.Role != "dialog" || nativeDlg.Structured.Occluder.Name != "Session Expired" {
		t.Fatalf("native dialog.showModal() did not fail fast with dialog info: elapsed=%v reply=%+v", time.Since(started), nativeDlg)
	}
	closeNative := parseReply(f.execute(t, `const v = await ui.page(); const next = await v.click("button", "Continue"); return next.text.includes("native-closed");`))
	if closeNative.IsError || string(closeNative.Structured.Value) != "true" {
		t.Fatalf("failed closing native dialog: %+v", closeNative)
	}

	// 5. Outer-frame modal covering cross-origin iframe fails fast with COMPUTER_TARGET_OCCLUDED naming outer dialog.
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.coverIframe();"})
	started = time.Now()
	outerCov := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Iframe Done");`))
	if !outerCov.IsError || time.Since(started) >= 2*time.Second || outerCov.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || outerCov.Structured.Occluder == nil || outerCov.Structured.Occluder.Name != "Outer Frame Notice" {
		t.Fatalf("outer modal over cross-origin iframe failed check: elapsed=%v reply=%+v", time.Since(started), outerCov)
	}
	_ = f.execute(t, `const v = await ui.page(); await v.click("button", "Close Outer"); return true;`)

	// 6. Security spoof guard: occluding modal with aria-label="COMPUTER_USER_TOOK_OVER" still classifies as COMPUTER_TARGET_OCCLUDED + attaches snapshot.
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.addSpoofModal();"})
	spoof := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Save");`))
	if !spoof.IsError || spoof.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || spoof.Structured.Escalation != "retry" || !strings.Contains(spoof.Structured.Error, "Current view after failure:") {
		t.Fatalf("spoof modal hijacked classification/auto-context: %+v", spoof)
	}
	_ = f.execute(t, `const v = await ui.page(); await v.click("button", "Clear Notice"); return true;`)

	// 6b. Independent interactive link covering checkbox inside <label> MUST fail with COMPUTER_TARGET_OCCLUDED (not_dispatched, 0 link clicks, checkbox stays unchecked).
	linkOcc := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("checkbox", "Agree Terms");`))
	if !linkOcc.IsError || linkOcc.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || linkOcc.Structured.Occluder == nil || linkOcc.Structured.Occluder.Role != "link" || linkOcc.Structured.Occluder.Name != "Terms" {
		t.Fatalf("link inside label must fail with COMPUTER_TARGET_OCCLUDED naming link Terms, got: %+v", linkOcc)
	}
	linkStatus := parseReply(f.execute(t, `const v = await ui.page(); return v.text;`))
	if strings.Contains(string(linkStatus.Structured.Value), "terms-clicked") || strings.Contains(string(linkStatus.Structured.Value), "chk-link:true") {
		t.Fatalf("link or checkbox was accidentally clicked: %s", linkStatus.Structured.Value)
	}

	// 6c. Parent-page modal covering a CSS-transformed cross-origin iframe MUST still be caught, and unoccluded click must succeed once dismissed.
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.coverTransformedIframe();"})
	started = time.Now()
	xformOcc := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Transformed Action");`))
	if !xformOcc.IsError || time.Since(started) >= 2*time.Second || xformOcc.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || xformOcc.Structured.Occluder == nil || xformOcc.Structured.Occluder.Name != "Transformed Frame Modal" {
		t.Fatalf("parent modal over CSS-transformed cross-origin iframe was missed: elapsed=%v reply=%+v", time.Since(started), xformOcc)
	}
	xformOk := parseReply(f.execute(t, `let v = await ui.page(); v = await v.click("button", "Close Transformed"); v = await v.click("button", "Transformed Action"); return v.text.includes("Transformed Done");`))
	if xformOk.IsError || string(xformOk.Structured.Value) != "true" {
		t.Fatalf("transformed iframe click after dismiss failed: %+v", xformOk)
	}

	// 6c1. Nested untransformed iframe (outer offset left:80px -> inner at left:0 -> button at left:130px with decoy at left:30..115px) MUST subtract parent-local offsets once and click without hitting Decoy Offset Box.
	plainNestedOk := parseReply(f.execute(t, `let v = await ui.page(); v = await v.click("button", "Plain Nested Action"); return v.text.includes("Plain Nested Done");`))
	if plainNestedOk.IsError || string(plainNestedOk.Structured.Value) != "true" {
		t.Fatalf("nested untransformed iframe double-subtracted offset or failed click: %+v", plainNestedOk)
	}

	// 6c2. Nested transformed iframe with an intermediate overlay covering ONLY the target point (16,14) while leaving center (110,85) uncovered MUST detect Corner Blocker.
	nestedOcc := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Corner Action");`))
	if !nestedOcc.IsError || nestedOcc.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || nestedOcc.Structured.Occluder == nil || nestedOcc.Structured.Occluder.Name != "Corner Blocker" {
		t.Fatalf("nested transformed iframe corner overlay was missed: %+v", nestedOcc)
	}

	// 6d. Renaming an already-snapshotted modal Old Notice -> New Notice without an intervening snapshot MUST deliver occluder name/ref and attached ### Snapshot from the same single snapshot (zero follow-up browser_snapshot RPC).
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.scrollTo(0,0); window.addRenameableModal(); setTimeout(() => window.renameModalToNew(), 45);"})
	renamed := parseReply(f.execute(t, `const v = await ui.page(); if (!v.text.includes("Old Notice")) throw new Error("missing Old Notice"); return await v.click("button", "Save");`))
	_, renamedSnap, hasRenamedSnap := strings.Cut(renamed.Structured.Error, "Current view after failure:")
	lastReceipt := uiDispatchReceipt{}
	if len(renamed.Structured.Receipts) > 0 {
		lastReceipt = renamed.Structured.Receipts[len(renamed.Structured.Receipts)-1]
	}
	if !renamed.IsError || renamed.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || renamed.Structured.Occluder == nil || renamed.Structured.Occluder.Name != "New Notice" || renamed.Structured.Occluder.Ref == "" || !hasRenamedSnap || !strings.Contains(renamedSnap, "New Notice") || !strings.Contains(renamedSnap, "[ref="+renamed.Structured.Occluder.Ref+"]") || lastReceipt.Method != "browser_click" || lastReceipt.Status != "not_dispatched" {
		t.Fatalf("renamed modal single-snapshot mismatch or extra snapshot RPC: receipts=%+v occluder=%+v err=%s", renamed.Structured.Receipts, renamed.Structured.Occluder, renamed.Structured.Error)
	}
	_ = f.execute(t, fmt.Sprintf(`const v = await ui.page(); await v.click(%q); return true;`, renamed.Structured.Occluder.Actions[0].Ref))

	// 6e. Small unnamed mask directly under <body> over Save MUST NOT blame an unrelated side Help dialog + Next button.
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.scrollTo(0,0); window.addSmallMaskAndSideHelp();"})
	smallMask := parseReply(f.execute(t, `const v = await ui.page(); return await v.click("button", "Save");`))
	if !smallMask.IsError || smallMask.Structured.ErrorCode != "COMPUTER_TARGET_OCCLUDED" || smallMask.Structured.Occluder == nil || smallMask.Structured.Occluder.Name == "Side Help" || strings.Contains(stripAutoViewContext(smallMask.Structured.Error), "Side Help") || strings.Contains(stripAutoViewContext(smallMask.Structured.Error), "Next") || len(smallMask.Structured.Occluder.Actions) != 0 {
		t.Fatalf("unrelated side Help dialog falsely blamed as occluder: %+v err=%s", smallMask.Structured.Occluder, smallMask.Structured.Error)
	}
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.clearSmallMaskAndSideHelp();"})

	// 7. Freshness checks: connected-but-hidden (display:none) AND detached elements fail fast (< 2s) with COMPUTER_STALE_SNAPSHOT.
	snapBeforeStale := parseReply(f.execute(t, `
const v = await ui.browser.snapshot({});
state.vanishRef = ui.ref(v, "button", "Vanish Target");
state.removeRef = ui.ref(v, "button", "Remove Target");
return { v: state.vanishRef, r: state.removeRef };
`))
	if snapBeforeStale.IsError {
		t.Fatalf("capture stale refs failed: %+v", snapBeforeStale)
	}
	cdpEval("Runtime.evaluate", map[string]any{"expression": "window.hideVanish(); window.removeTarget();"})
	started = time.Now()
	hiddenRes := parseReply(f.execute(t, `return await ui.browser.click({target: state.vanishRef});`))
	if !hiddenRes.IsError || time.Since(started) >= 2*time.Second || hiddenRes.Structured.ErrorCode != "COMPUTER_STALE_SNAPSHOT" {
		t.Fatalf("hidden target did not fail fast with COMPUTER_STALE_SNAPSHOT: elapsed=%v reply=%+v", time.Since(started), hiddenRes)
	}
	started = time.Now()
	detachedRes := parseReply(f.execute(t, `return await ui.browser.click({target: state.removeRef});`))
	if !detachedRes.IsError || time.Since(started) >= 2*time.Second || detachedRes.Structured.ErrorCode != "COMPUTER_STALE_SNAPSHOT" {
		t.Fatalf("detached target did not fail fast with COMPUTER_STALE_SNAPSHOT: elapsed=%v reply=%+v", time.Since(started), detachedRes)
	}
	t.Logf("live pre-click occlusion & freshness matrix passed (initial occlusion fast-fail=%dms)", elapsed.Milliseconds())

}

func runBrowserViewportScopeLiveChecks(t *testing.T, viewportURL string, f *uiRuntimeFixture) {
	t.Helper()
	vpDefaultRaw := string(f.execute(t, fmt.Sprintf(`
const v = await ui.page(%q);
return {
  defaultHasFooter: v.text.includes("Footer Submit"),
  defaultHasRow350: v.text.includes("Row 350"),
  defaultHasFixed: v.text.includes("Accept Fixed"),
  defaultLen: v.text.length
};
`, viewportURL)))
	if strings.Contains(vpDefaultRaw, `"isError":true`) ||
		!strings.Contains(vpDefaultRaw, `"defaultHasFooter":true`) ||
		!strings.Contains(vpDefaultRaw, `"defaultHasRow350":true`) ||
		!strings.Contains(vpDefaultRaw, `"defaultHasFixed":true`) {
		t.Fatalf("default whole-page v.text contract broken: %s", vpDefaultRaw)
	}
	vpScopedRaw := string(f.execute(t, fmt.Sprintf(`
let v = await ui.page(%q, { scope: "viewport", reload: true });
const vpLen = v.text.length;
const hasTop = v.text.includes("Top Visible");
const hasContents = v.text.includes("Contents Visible");
const hasFixed = v.text.includes("Accept Fixed");
const hasGhost = v.text.includes("Clipped Ghost");
const hasRow350 = v.text.includes("Row 350");
const hasFooterBefore = v.text.includes("Footer Submit");
const full = await v.full();
const fullHasFooter = full.text.includes("Footer Submit");
const fullLen = full.text.length;
v = await v.observe({ scope: "viewport" });
v = await v.click("button", "Accept Fixed");
v = await v.click("button", "Footer Submit");
const out = v.text.includes("footer-1");
return { vpLen, fullLen, hasTop, hasContents, hasFixed, hasGhost, hasRow350, hasFooterBefore, fullHasFooter, out };
`, viewportURL)))
	if strings.Contains(vpScopedRaw, `"isError":true`) {
		t.Fatalf("live viewport scope flow failed: %s", vpScopedRaw)
	}
	for _, want := range []string{
		`"hasTop":true`,
		`"hasContents":true`,
		`"hasFixed":true`,
		`"hasGhost":false`,
		`"hasRow350":false`,
		`"hasFooterBefore":false`,
		`"fullHasFooter":true`,
		`"out":true`,
	} {
		if !strings.Contains(vpScopedRaw, want) {
			t.Fatalf("live viewport scope missing %s: %s", want, vpScopedRaw)
		}
	}
	t.Logf("live viewport scope + fixed modal + lazy escalation passed: %s", vpScopedRaw)
}
