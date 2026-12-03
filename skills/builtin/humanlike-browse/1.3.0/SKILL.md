---
name: humanlike-browse
description: Read, survey, post to or manage a site where the user is signed in, or write for the user on a social network or a marketplace, through ui.humanPage in ui_exec (zero-CDP browser window). Use whenever a task needs the user's sign-in on such a site or acts there for the user, or when ui.page meets a captcha, block page, or sign-in wall. Public pages without strict anti-bot walls use ui.page instead.
---

# Sites that watch for automated browsing

## Use `ui.humanPage(homeURL)` inside `ui_exec`

Open and drive watched or signed-in sites with the cross-OS `ui.humanPage` primitive (zero CDP; automatically reuses the opened window across calls without managing `state.pid`/`state.window_id`, and routes macOS everyday Chrome text input through direct `setValue` while refusing synthetic keys):

```js
let v = await ui.humanPage("https://www.reddit.com/");
v = await v.fillAndSubmit(["AXTextField", "Search"], "camping kettle", ["AXButton", "Search"]);
return v;
```

- Later turns: call `let v = await ui.humanPage();` (or the same `homeURL`) to reuse the existing window, then chain `v.observe({query?})`, `v.click(...)`, `v.type(...)`, `v.scroll("down", 5)`, `v.screenshot()`, or `v.reportBlocker(kind, url?)`.
- Pass `{bundle_id}` or `{name}` only when the user asks for one specific browser. Never ask the user to quit or restart their browser.
- Older Daemon fallback (`typeof ui.humanPage !== "function"`): call `await ui.computer.launch_app({agent_browser: true, urls: [homeURL]})`, drive via `ui.window(pid, window_id)` with `setValue` on macOS everyday Chrome (or `get_window_state` + `click_element`/`set_value` on Linux), and report walls via `ui.computer.report_blocker({kind, url})`.
- If `await ui.help("computer")` lists no `launch_app` with `agent_browser`, tell the user this host does not expose the humanlike route and stop.

## Route & navigation rules

- **Social networks, content communities, marketplaces, or signed-in accounts**: start with `ui.humanPage(homeURL)` from step 1 — never probe signed-in accounts first with `ui.page` (CDP).
- **Public fact / single public page**: use `teamhub web search` / `teamhub web open`, or `ui.page(url)` for public interactive pages (switch to `ui.humanPage(homeURL)` on `COMPUTER_ROUTE_HUMANLIKE` or `COMPUTER_BOT_WALL`).
- Open each site once at its home page, then navigate strictly through the site's own search box, menus, filters, pagination, and links. Never type URLs into the address bar or construct search/filter URLs; if a page cannot be reached from the home page (such as a private share link), tell the user and stop.
- Act only in tabs this task opened; close each item's tab after reading it. If the site asks to sign in, ask the user to sign in once in that window and stop. If the user takes over the window, re-read the page and signed-in account before the next input.

## Human pacing & write safety

- Browse directly in this conversation (do not delegate to a background Task).
- **Never write tight `for` loops** clicking through items back-to-back. Inspect **at most 1–2 items per `ui_exec` call**, typically sampling **3–6 items** unless asked for more. Narrow long reads with `v.observe({query})`.
- **Write only when explicitly asked** (publish, comment, like, follow, delete; drafting is not permission): verify the signed-in account and unique target first, send once, and re-read to confirm. Never replay blindly.

## Blockers & limits

- On any captcha, slider/puzzle, SMS/QR verification, sign-in wall, security restriction, or rate-limit page (or `COMPUTER_BOT_WALL`), **stop sending inputs immediately** and call `await v.reportBlocker(kind, url)` (`captcha`, `verification`, `login_required`, `rate_limited`, or `content_unavailable` to skip one missing item). Report what was done and end the task — never bypass a check or retry around a limit.
- Stop and report what was done on `COMPUTER_INPUT_BUDGET`, `COMPUTER_SITE_COOLDOWN`, or `COMPUTER_SITE_BLOCKED`. On `COMPUTER_TAB_CHANGED`, re-read and continue only if the front tab is still this task's page.
