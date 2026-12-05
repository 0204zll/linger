package localtools

import (
	"runtime"
	"strings"
)

// uiExecDescription returns the concise, always-on ui_exec tool description
// tailored to targetOS. Detailed OS-specific mechanics are injected lazily on
// the first ui_exec call (and reloaded on demand via ui.help('guide')) to keep
// non-UI turns lean and eliminate cross-OS prompt leakage.
func uiExecDescription(targetOS string) string {
	var desktopLine string
	switch targetOS {
	case "linux":
		desktopLine = "Linux desktop: call await ui.computer.get_window_state({}) to read the active window as numbered controls, then act with click_element(n), set_value(n, value), or run_actions; use ui.emit(await ui.computer.screenshot({})) for screenshot pixels."
	case "windows":
		desktopLine = "Windows desktop: open/attach with const app=await ui.app(name); let v=await app.observe(); return v; (or ui.computer.list_windows({}) + ui.window(w.pid,w.window_id).observe()); act with v=await v.click(role,name), v.click({x,y}), v.clickMany([targets...]), or v.type(role,name,text). All input stays in the background."
	default:
		desktopLine = "macOS desktop: open/attach with const app=await ui.app(nameOrBundle); let v=await app.observe(); return v; (text-first, auto-attaches screenshots on custom/canvas windows and auto-tracks popped modals; pass {screenshot:true} when you specifically need pixels); act with v=await v.click(role,name), v.click({x,y}), v.clickMany([targets...]), v.type(role,name,text), or await app.openSheet(path) / app.saveSheet(path)."
	}
	return "Execute one async JavaScript body for live browser or desktop GUI automation only (never for chat replies, ask-user cards, web search, shell/teamhub commands, or delivering generated HTML files), then return the verified outcome. " +
		"Sandbox rule: write top-level await statements directly (already async—do NOT wrap in an IIFE); v is NOT a Playwright Page and has no evaluate/url/title/waitForSelector/$$eval/fs/.save—v.text already holds the full snapshot/AX tree, and `return v;` or `return await v.screenshot();` delivers text and screenshot pixels directly to you. " +
		"Only plain data on global state persists across calls (never view objects); state survives ordinary script errors (use ui_reset only to clear it; unawaited calls, timeouts, or memory/output limits still reset the sandbox). " +
		"Browser: use this tool whenever the user explicitly asks to browse or search in a browser or their local browser (do not bypass it with web search); let v=await ui.page(url) opens url (reusing the open page if already at url; call ui.page() with no args to read the current page without navigating); act with v.click(refOrRole,name?), v.type(refOrRole,nameOrText,text?), v.select(refOrRole,nameOrValues,values?), v.hover(refOrRole,name?), v.press(key), v.scroll(deltaY?), v.drag(fromRef,toRef), or v.fill([{type,name,value},...]) using either a direct ref like 'e4' from v.text or exact (role, name). " +
		"For visual grids/canvases, capture a viewport frame (return await v.capture()) then click in the next call via await ui.clickAt(x,y,{visual:'always'}). " +
		desktopLine + " " +
		"The first ui_exec call returns the full OS-specific playbook in ui_guide; call ui.help('guide') after context compaction, or ui.help('computer'), ui.help('browser'), or ui.help() for method schemas. Never replay an unknown write."
}

// buildUIPlaybook builds the lazy, OS-scoped and surface-scoped playbook
// attached once to the first ui_exec reply and returned by ui.help('guide').
func buildUIPlaybook(targetOS string, hasBrowser, hasComputer bool) string {
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	var sections []string
	sections = append(sections, strings.TrimSpace(`
Core ui_exec workflow:
- Batch deterministic multi-step actions and bounded stage loops into one ui_exec script; return to the model only on completion, ambiguity, or visual judgment.
- When the user explicitly asks to complete a local desktop workflow (such as slicing, exporting, or starting a print job), carry it through to completion using the app's existing defaults instead of pausing to re-confirm intermediate or final steps; stop and ask only for a genuine blocker, an unexpected error/warning, or a missing choice that cannot be inferred.
- Observation helpers include built-in settle waits; do not insert redundant sleeps between actions. For genuine async transitions (slicing, exports, modals, or delayed badges), use bounded await v.waitFor(textOrRoleTupleOrObjOrFn, {timeoutMs?}) (or app.waitFor(...)) in the same ui_exec turn instead of multi-turn polling.
- Only plain values on global state persist across ui_exec calls (e.g. state.pid, state.window_id, state.viewport). Never store view handles in state; local variables do not persist across calls. State and window caches survive ordinary script errors (call ui_reset only to clear them; unawaited calls, timeouts, or memory/output limits still reset the sandbox).
- Returning an observation or calling ui.emit(result) delivers retained images to the model in the same call. Inspect existing field values before retrying after an error, and never replay an action whose receipt status is unknown.
- Failed ui_exec replies include escalation ("retry" to adjust and retry safely, "use_different_tool" to switch tool/channel, "ask_user" for permissions/locks/browser connection, or "stop" to halt without replaying a write) and optional UPPER_SNAKE error_code.
- Call await ui.help('guide') to reload this playbook after context compaction, or await ui.help('browser') / await ui.help('computer') for raw method schemas.
`))
	if hasBrowser {
		sections = append(sections, strings.TrimSpace(`
Browser surface (ui.page / ui.browser):
- Use ui.page(url) whenever the user explicitly asks to browse or search in a browser or their local browser (instead of bypassing the browser with web search). Open a URL with let v = await ui.page(url), or read the already-open page without navigating using let v = await ui.page(). Calling ui.page(url) when already at url reuses the live page instead of reloading (pass {reload: true} only when a hard reload is intentionally required). Read v.text and chain v = await v.click(refOrRole, name?), v.type(refOrRole, nameOrText, text?), v.select(refOrRole, nameOrValues, values?), v.hover(refOrRole, name?), v.press(key), v.scroll(deltaY?), v.drag(fromRef, toRef), v.fill([{type, name, value}, ...]), or v.screenshot().
- Watched/signed-in sites (humanlike-browse): use let v = await ui.humanPage(homeURL) from step 1 (zero-CDP; reuses the open window across calls without state.pid/window_id, supports v.observe, v.click, v.type, v.scroll, v.fillAndSubmit, v.screenshot); never probe social/marketplace accounts with ui.page first.
- Pace naturally (at most 1–2 items per turn, no tight open/close loops); verify account and single target before any user-requested write.
- On any captcha, verification, sign-in wall, or rate-limit page (or COMPUTER_BOT_WALL), stop inputs immediately, call await v.reportBlocker(kind, url) (or await ui.computer.report_blocker({kind, url})), tell the user, and end the task.
- Controls can be addressed directly by their ref from v.text (e.g. v.click('e4'), v.type('e5', 'hello')) or by exact (role, name) (including empty name '' for unnamed controls like - textbox [ref=e5] and inline-text controls of any role).
- Workspace HTML files open directly via ui.page('file:///...'); never start an ad-hoc HTTP server just to preview local workspace HTML.
- For pixel-targeted grids or canvases, capture a viewport frame (return await v.capture()). Only a CSS viewport image delivered in a successful reply authorizes one coordinate click. In the next call, click directly via return await ui.clickAt(x, y, {visual: 'always'}) (no token shuttling required). If the viewport changed, capture again; if post-click readback fails, keep the confirmed click receipt and observe without replaying the click.
`))
	}
	if hasComputer {
		switch targetOS {
		case "windows":
			sections = append(sections, strings.TrimSpace(`
Windows desktop surface (ui.window / ui.computer, background-only):
- Discover and read a target window in one call: call ui.computer.list_windows({}) without an app filter when the process name may differ from the window title (such as PowerShell, WinForms, or Electron apps), and match by w.title === windowTitle (or case-insensitive substring); if list_windows({app}) returns empty, immediately fall back to list_windows({}). Then run let v = await ui.window(match.pid, match.window_id).observe().
- Copy the exact UIA role and name shown in v.text (e.g. Button, Edit, Document), address a control by its numeric [N] index (v.click(n), v.type(n, text), v.setValue(n, value)), click logical coordinates (v.click({x, y}) or v.click([x, y])), or paste multi-line/accented text via v.paste(text). For multi-click sequences on one window (such as calculator keys or repeated taps), batch them in one call with v = await v.clickMany([['Button', '1'], ['Button', '2'], ...]) (or numeric indices / {x, y} targets) instead of a slow per-click loop. Delta readbacks merge into the window view automatically.
- Background-only invariant: every input targets one window by pid and window_id in the background without stealing focus or moving the user's pointer. Never retry refused calls with foreground delivery or desktop scope.
- Owned modals and dialogs on Windows often open as a separate top-level HWND; if an expected dialog or popup does not appear inside the owner window's tree, call ui.computer.list_windows({}) to locate the new window_id. For Save As dialogs, prefer await app.saveSheet(targetPath).
- If a minimized window is restored behind the user's foreground app, or if transient occlusion (such as StartMenuExperienceHost) interrupts a read, re-read the target window once before sending the next input.
- Visual click readback (visual: 'always' | 'if_changed') returns visual_status: 'unavailable' on Windows because the driver cannot verify unoccluded pixels; keep the click receipt and observe without replaying. Use get_window_state({pid, window_id, include_screenshot: true}) when a visual check is explicitly needed.
- Scrolling: on classic panes pass the scrollable pane's element_token to ui.computer.scroll; in background Chrome/Edge/Electron windows prefer get_window_state({pid, window_id, query}), scrollable container tokens, PageDown when accepted, or page pagination links.
- User-visible URLs: use ui.computer.open_url({url}) to open a page in the user's default browser. For watched or signed-in sites (humanlike-browse), use await ui.humanPage(homeURL) + v.reportBlocker(kind, url).
`))
		case "linux":
			sections = append(sections, strings.TrimSpace(`
Linux desktop surface (ui.computer, X11/AT-SPI):
- Read the active window first with await ui.computer.get_window_state({}). Prefer numbered controls via click_element({element: n}) and set_value({element: n, value}) over raw coordinates.
- Batch deterministic sequences (such as open_application followed by type_text and press_key) in one ui.computer.run_actions({actions: [...]}) call; it waits for launches and stops early if the active window changes unexpectedly.
- Use ui.emit(await ui.computer.screenshot({})) when the accessibility tree omits visual state; click/move/drag coordinates are screenshot pixels.
- Open apps with open_application and user-visible URLs with open_url. For watched or signed-in sites (humanlike-browse, best suited for unattended/Xvfb displays), use await ui.humanPage(homeURL) + v.reportBlocker(kind, url).
`))
		default:
			sections = append(sections, strings.TrimSpace(`
macOS desktop surface (ui.app / ui.window / ui.computer):
- Preferred: const app = await ui.app(nameOrBundle) reuses a running PID or launches the app in the background; let v = await app.observe() (or app.observe({screenshot: true}) for AX + image in one call) automatically follows open modal dialogs and returns to the main window when they close. For explicit window IDs, call ui.computer.list_windows({}) then ui.window(pid, window_id).observe() or .screenshot(); ignore untitled, off-screen, or unreadable auxiliary/overlay windows unless your target window is actually blocked.
- Copy the exact AX role and name shown in v.text (e.g. AXButton, AXTextField), address a control by its numeric [N] index (v.click(n), v.type(n, text), v.setValue(n, value)), click 1:1 logical screenshot coordinates (v.click({x, y}) or v.click([x, y])), or paste multi-line/accented text via v.paste(text). For multi-click sequences on one window (such as calculator buttons or repeated clicks), batch them in one call with v = await v.clickMany([['AXButton', '1'], ['AXButton', '2'], ...]) (accepts numeric indices, [role, name], {role, name}, {x, y}, or [x, y]; pass {screenshot: true} for a final image) instead of a slow per-click for loop. Never click buttons annotated as [window close button (AXCloseButton)] unless closing the window; screenshot pixels and click({x, y}) share 1:1 logical window coordinates. Each action returns the next observation (delta readbacks merge automatically).
- For same-window pixel verification after a named click, use v.click(role, name, {visual: 'always'}) or {visual: 'if_changed'} (which omits unchanged frames compared to the last frame delivered to the model). If visual_status is unavailable, keep the click receipt and observe without replaying.
- For Open/Save modal sheets, prefer await app.openSheet(filePath, opts?) / await app.saveSheet(targetPath, opts?) which deterministically run Cmd+Shift+G path navigation (PathTextField), confirm Open/Save, and confirm Replace if prompted. Manual fallback: read the focused window with max_depth: 3, send hotkey({pid, keys:['cmd','shift','g']}), enter the path + return, then confirm.
- Custom-drawn toolbars (3D/CAD/wxWidgets apps): if a toolbar button is absent from the AX tree or sits on another Space, prefer native menus via v.invokeMenu([...]) or inspect the app's Help/Shortcuts menu to use built-in keyboard shortcuts via v.hotkey([...]).
- Finder & sibling windows: in Finder, Cmd+O opens a selected folder (Return starts inline rename, NOT open), Cmd+C then Cmd+Option+V moves files, and Cmd+I opens a separate Get Info window reported in NEW_OWNED_WINDOW (inspect it via ui.window(pid, newWid).observe()).
- For AXSlider controls (such as Preview's Adjust Color floating panel sliders), prefer v.setValue(idxOrRole, value) / ui.computer.set_value directly, or ui.computer.click({pid, window_id, element_token, action: 'increment'}) / 'decrement', or arrow keys.
- For watched or signed-in sites (humanlike-browse), use await ui.humanPage(homeURL) (auto-reuses the zero-CDP window and drives macOS everyday Chrome text input via direct setValue) + v.reportBlocker(kind, url).
`))
		}
	}
	return strings.Join(sections, "\n\n")
}
