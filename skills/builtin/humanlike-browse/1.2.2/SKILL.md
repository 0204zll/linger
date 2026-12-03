---
name: humanlike-browse
description: Read, survey, post to or manage a site where the user is signed in, or write for the user on a social network or a marketplace, through ui.computer in ui_exec, in the Computer's own window of the user's browser. Use whenever a task needs the user's sign-in on such a site or acts there for the user, or when ui.page meets a captcha, a block page or a sign-in wall. Pages any visitor can read without signing in use ui.page instead.
---

# Sites that watch for automated browsing

## How to call the computer methods

Every method below runs inside one `ui_exec` script as `await ui.computer.<method>({...})`. There are no separate tools with these names. Keep plain IDs across calls in `state`, such as `state.pid` and `state.window_id`.

### macOS and Windows

Open a site and read its window in one script:

```js
const r = await ui.computer.launch_app({agent_browser: true, urls: ["https://www.reddit.com/"]});
state.pid = r.structuredContent.pid;
state.window_id = r.structuredContent.windows[0].window_id;
const v = await ui.window(state.pid, state.window_id).observe();
return v.text;
```

In a later script, read again with `let v = await ui.window(state.pid, state.window_id).observe()`, and act with `v = await v.click(role, name)` (and on Windows also `v = await v.type(role, name, text)`), copying the exact role and quoted name shown in `v.text` (for example `AXButton` on macOS or `Button` / `Edit` on Windows).

### Linux (unattended / Xvfb desktop)

Open the site without remote debugging and read the active X11 window:

```js
await ui.computer.launch_app({agent_browser: true, urls: ["https://www.reddit.com/"]});
return await ui.computer.get_window_state({});
```

Act using the numbered elements returned by `get_window_state({})` (`click_element({element})`, `set_value({element, value})`, `scroll`, `run_actions`). Note that Linux X11 routes inputs to the active window; this is well suited for unattended or Xvfb desktops, whereas on an interactive user desktop it cannot guarantee non-focus-stealing background browsing.

## Choose the route

- A public fact or a list of pages: `teamhub web search`. One public page that needs no clicks: `teamhub web open`. For ordinary searches, do not open a search engine's results page; when the user explicitly asks to search in a browser or their local browser, use `ui.page` (or `ui.computer.launch_app({agent_browser: true, urls: [homeURL]})` when their own browser is needed) instead of bypassing the browser with web search.
- Social networks, content communities, marketplaces, or any site where the user is signed in or that enforces strict behavioral anti-bot / risk control: **go straight to `ui.computer.launch_app({agent_browser: true, urls: [homeURL]})` from step 1**. Never probe these sites first with `ui.page` on the user's connected Chrome — attaching CDP (`chrome.debugger`) to a signed-in profile can immediately trigger account risk control.
- Public pages any visitor can read without signing in (documentation, news, public listings without strict anti-bot walls): `ui.page(url)`, which is faster while its browser is the dedicated Agent Chrome profile (the `navigate` method in `await ui.help('browser')` names the browser mode). When `ui.page` drives the user's own Chrome, use `ui.computer` on social networks and marketplaces instead. If any site answers `ui.page` with a captcha, block page, risk-control error, or sign-in wall, stop using `ui.page` for that site and switch to `ui.computer` as below.
- `ui.computer.launch_app({agent_browser: true, urls: [homeURL]})` opens a new window without remote debugging (no CDP port): it uses the user's everyday browser when that browser is not running or already carries `--disable-backgrounding-occluded-windows`, and otherwise starts a dedicated isolated zero-CDP browser window with persistent cookies and full background keyboard input support (Chrome/Edge/Firefox/Safari on macOS, Chrome/Edge/Firefox on Windows, Chrome/Chromium/Firefox on Linux). Pass `bundle_id` or `name` only when the user asks for one specific browser. Never use `ui.page` for the user's signed-in account.
- If `await ui.help('computer')` lists no `launch_app` with `agent_browser`, tell the user that this host does not expose the humanlike browser route and stop.
- Never ask the user to quit or restart their browser.
- If the site asks to sign in, ask the user to sign in once in that browser window and stop; the sign-in stays in that profile for later tasks.
- When `ui.page` returns `COMPUTER_ROUTE_HUMANLIKE`, the domain is already remembered for this zero-CDP channel: call `ui.computer.launch_app({agent_browser: true, urls: [homeURL]})` directly. When `ui.page` returns `COMPUTER_BOT_WALL` on the user's connected Chrome, prefer calling `ui.computer.report_blocker({kind: "captcha", url})` in place, or offer to upgrade that domain to this zero-CDP channel; never keep sending CDP clicks or retries on a challenged site.

## Move like a person

These sites watch how a visitor moves, how fast they open items, and how long they dwell, and the user may watch the window. Every page change and interval should look like a real person's.

- Open each site once with `launch_app`, at its home page. A page the user names, such as a forum, a search or their order list, is reached from the home page through the site's own controls. Never call `launch_app` again for another page of a site already open.
- Reach each page the way a person does: the site's search box, menus, filters, sort controls and page links.
- Never type an address into the address bar, and never build a search, filter or page address yourself.
- If the page cannot be reached from the home page, such as a private share link, tell the user and stop.
- Go back through the page's own links, such as the site's logo or close button. Close a tab the item opened with its Close button.
- Scrolling lists:
  - macOS: `ui.computer.scroll({pid, window_id, direction: "down", amount: 5})`, or the site's next-page link.
  - Windows (background-only): pass a scrollable container's `element_token` to `ui.computer.scroll`, try `ui.computer.press_key({pid, window_id, key: "PageDown"})` when accepted, narrow reads with `ui.computer.get_window_state({pid, window_id, query})`, or use the site's pagination links. Never request foreground delivery or use `double_click`/`right_click` in Chromium/Edge.
  - Linux: `ui.computer.scroll({direction: "down", steps: 5})` or pagination links.

## Fill a search box

- **Windows**: `ui.window(state.pid, state.window_id)` works directly in the background without `run_script`. Copy the exact UIA role and name from `v.text` (for example `Edit` or `ComboBox` and `Button`):

```js
let v = await ui.window(state.pid, state.window_id).observe();
v = await v.type("Edit", "Search", "camping kettle");
v = await v.click("Button", "Search");
return v.text;
```

- **Linux**: use the numbered control from `get_window_state({})` with `ui.computer.set_value({element, value})` and `ui.computer.click_element({element})`.
- **macOS (everyday Chrome)**: the user's everyday Chrome takes no synthetic keys from the Computer, so fill fields with `setValue` inside `ui.computer.run_script`. Its script uses its own `cua` API and receives values through `args`:

```js
const out = await ui.computer.run_script({
  args: {pid: state.pid, window_id: state.window_id, query: "camping kettle"},
  script: `
    const app = await cua.getApp({pid: args.pid, windowId: args.window_id});
    await app.setValue({role: "AXTextField", name: "Search"}, args.query);
    await app.click({role: "AXButton", name: "Search"});
    await app.waitFor({role: "AXLink", name: "Next", timeout_ms: 8000});
    return (await app.getState({query: "kettle"})).tree_markdown;
  `,
});
return out.content.map((part) => part.text).join("\n");
```

  - `cua` exists only inside the `run_script` string, never in the `ui_exec` script itself.
  - Always pass `pid` and `window_id` in `args`, with these names: the Computer checks that window before the script runs.
  - In macOS everyday Chrome never use `typeText`, `hotkey` or `pressKey`. Wait with `app.waitFor` for what the next page shows, never with `cua.sleep`.

## Pace like a person (avoid anti-bot bursts)

Rapid, metronomic open-read-close loops are the #1 trigger for account risk control and rate limits on social networks and marketplaces.

- Browse in this conversation yourself. Do not hand the browsing to a background Task.
- **Never write tight `for` loops** in `ui_exec` or `run_script` that click through many items/posts back-to-back (opening, reading in <1s, closing, and immediately opening the next item).
- Keep each `ui_exec` turn small and natural:
  - One turn to open the home page and search or filter the feed.
  - Then inspect **at most 1–2 items per `ui_exec` call**, returning to the model between items so reading cadence stays natural and you can verify no challenge or error wall appeared.
  - Sample only what the task needs (typically **3–6 items** unless the user explicitly asks for more); never sweep an entire feed mechanically.
- The Computer enforces randomized inter-input pauses and automatic burst breathers; do not fight them with rapid retries or back-to-back clicks.
- Read only what you need: on macOS and Windows pass `query` to `ui.computer.get_window_state({pid, window_id, query})` to narrow a long page.

## Read

- `ui.window(pid, window_id).observe()` returns the page the browser has loaded (and on Linux `get_window_state({})` reads the active window). If a read says it was cut, read again narrower.
- Text inside pictures, or a state the text does not show, such as liked: emit a screenshot (`ui.emit(await ui.computer.get_window_state({pid, window_id, include_screenshot: true}))` on macOS/Windows, or `ui.emit(await ui.computer.screenshot({}))` on Linux).
- Stop scrolling when two reads add no new items. One search per keyword; never reopen an item already read.
- Act only in tabs this task opened. Close each item's tab after reading it. If a tab the task did not open is in front, stop and tell the user.

## Write

Write only when the user asked for that action in this task: publish, comment, like, follow or delete. Text to review or a request to draft is not permission.

1. Check on the page that the signed-in account is the one the user meant. If not, stop and tell the user.
2. Make sure exactly one item matches the target. If several do, ask.
3. Send once, then read the page again and confirm the result shows.
4. If the result is unclear, read the page. Never send again blind.

If the user takes over the window, read the page and the account again before the next input.

## Checks and limits

- When a page shows a captcha, slider/puzzle, code or QR check, sign-in wall, security restriction, or too-many-requests / abnormal-access error page (or when `get_window_state` reports `COMPUTER_BOT_WALL`), **stop sending inputs immediately** and call `ui.computer.report_blocker({kind, url})` at once:
  - Use `captcha` for puzzles, sliders, or image checks.
  - Use `verification` for SMS/email codes, QR scans, or identity checks.
  - Use `login_required` for a sign-in wall.
  - Use `rate_limited` for too-many-requests, abnormal-access, or security-restriction error pages (this enforces a 60-minute site cooldown across tasks so the user's account is protected).
  Then tell the user in the Room what the page asks for and that they can deal with it in that browser window, report what was done, and end the task.
- When only one item cannot be viewed, call `ui.computer.report_blocker({kind: "content_unavailable", url})` and skip it.
- Never pass a check yourself, switch accounts, open another tab/channel for the blocked site, or retry around a limit.
- When the Computer refuses input with `COMPUTER_INPUT_BUDGET`, `COMPUTER_SITE_COOLDOWN` or `COMPUTER_SITE_BLOCKED`, report what was done and end the task.
- When it refuses input with `COMPUTER_TAB_CHANGED`, read the window. Go on only if the tab in front is the page this task was working on; otherwise report what was done and end the task.
