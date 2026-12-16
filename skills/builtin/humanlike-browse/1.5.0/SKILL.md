---
name: humanlike-browse
description: Browse bot-watched social, community, or marketplace sites, or act in the user's signed-in everyday browser session via ui.humanPage in ui_exec (or after COMPUTER_ROUTE_HUMANLIKE / COMPUTER_BOT_WALL). Never load or use for ordinary local/static/public pages (localhost, 127.0.0.1, file://, public docs/news -> ui.page) or pure web search.
---

# Humanlike Browsing (`ui.humanPage`)

## 1. Channel Choice
- **Watched or signed-in sites** (social networks, communities, marketplaces, signed-in accounts): use `ui.humanPage(homeUrl)` in `ui_exec` from step 1. It opens or reuses a dedicated zero-CDP window in the user's everyday browser (Chrome, Edge, Firefox, or Safari), keeping the user's existing sign-ins without launching an isolated browser instance. Never probe signed-in accounts with `ui.page` first.
- **Ordinary pages & search**: use `ui.page(url)` for local (`127.0.0.1`, `localhost`, `file://`), static, or public pages, and `teamhub web search` for factual lookups. Switch to `ui.humanPage(homeUrl)` on `COMPUTER_ROUTE_HUMANLIKE` or `COMPUTER_BOT_WALL`.

```js
let v = await ui.humanPage("https://www.reddit.com/");
v = await v.fillAndSubmit(["AXTextField", "Search"], "camping kettle", ["AXButton", "Search"]);
return v;
```

## 2. Organic Navigation
- Open the site home/entry URL (`https://site.com/`) or an explicit user-provided direct item/profile URL. Reuse the open window on later turns via `let v = await ui.humanPage();` (`v.observe({ query })`, `v.type`, `v.click`, `v.scroll("down", 5)`, `v.waitFor`, `v.screenshot`). When `v.keysRefused` is true, synthetic keys are refused with `COMPUTER_KEYS_REFUSED`; use `v.type` / `v.setValue` and the page's own buttons/links instead.
- Type queries into the live search box and click results in-page. Never type into the address bar or construct synthetic `/search?q=...`, `/explore`, or filter query URLs (`COMPUTER_DEEPLINK_BLOCKED`; pass `{ allowDeepLink: true }` only for an explicit user-supplied URL).

## 3. Pacing, Draft-Only & Blockers
- **Pace**: run in this turn (no background Task); inspect at most 1-2 items per `ui_exec` call (no tight loops) and respect `COMPUTER_INPUT_BUDGET` / `COMPUTER_SITE_COOLDOWN`.
- **Draft only**: never auto-submit posts, comments, messages, payments, or irreversible actions unless explicitly authorized; never replay an unknown write.
- **Blockers**: on any CAPTCHA, anti-bot challenge, 2FA, login wall, or rate limit, **never** solve, click through, bypass, or guess credentials. Immediately call `await ui.computer.report_blocker({ kind, url })` (or `await v.reportBlocker(kind, url)`), report the blocker, and stop.

## 4. Window Not Visible (`COMPUTER_WINDOW_OCCLUDED`)
- When `ui_exec` returns `COMPUTER_WINDOW_OCCLUDED` (`escalation: "ask_user"`), **stop UI calls immediately and end your turn**. Never retry in a loop, never call `bring_to_front` to steal focus, never call `launch_app` again, and never switch a watched/signed-in site to `ui.page`.
- In your reply (using the user's language), explain:
  1. **Current situation** based on `window_occlusion.state` (and `covering_apps` when present):
     - `fully_covered`: the dedicated window in the user's everyday browser is 100% covered by other windows, so the browser paused rendering and accessibility updates.
     - `minimized`: the window is minimized.
     - `app_hidden`: the browser application is hidden (for example via Cmd+H).
     - `other_space`: the window is on another desktop (Space), or the user is currently in a full-screen app.
  2. **Progress completed so far**.
  3. **How to resolve it**:
     - `fully_covered`: move or resize the covering window slightly so even a small corner or edge of that browser window is visible on screen (it does not need foreground focus).
     - `minimized`: restore the window from the Dock or taskbar (it can stay in the background).
     - `app_hidden`: unhide the browser (e.g., click its Dock icon) and leave a small corner visible before switching back.
     - `other_space`: exit full-screen mode or move that browser window to the current desktop in Mission Control, leaving at least a small edge visible.
  4. **Optional long-term tip** (only when `window_occlusion.occlusion_sensitive` is true): when convenient, quitting the browser once and letting Linger start it next time enables background updates even when fully covered.
- Ask the user to reply once adjusted. On the next turn, call `await ui.humanPage()` to resume in the same browser window without opening a new one.
