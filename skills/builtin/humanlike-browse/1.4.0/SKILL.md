---
name: humanlike-browse
description: Browse bot-watched social, community, or marketplace sites, or act in the user's signed-in browser session via ui.humanPage in ui_exec (or after COMPUTER_ROUTE_HUMANLIKE / COMPUTER_BOT_WALL). Never load or use for ordinary local/static/public pages (localhost, 127.0.0.1, file://, public docs/news -> ui.page) or pure web search.
---

# Humanlike Browsing (`ui.humanPage`)

## 1. Channel Choice
- **Watched or signed-in sites** (social networks, communities, marketplaces, signed-in accounts): use `ui.humanPage(homeUrl)` in `ui_exec` from step 1 (everyday Chrome / zero-CDP `agent_browser` channel). Never probe signed-in accounts with `ui.page` first.
- **Ordinary pages & search**: use `ui.page(url)` for local (`127.0.0.1`, `localhost`, `file://`), static, or public pages, and `teamhub web search` for factual lookups. Switch to `ui.humanPage(homeUrl)` on `COMPUTER_ROUTE_HUMANLIKE` or `COMPUTER_BOT_WALL`.

```js
let v = await ui.humanPage("https://www.reddit.com/");
v = await v.fillAndSubmit(["AXTextField", "Search"], "camping kettle", ["AXButton", "Search"]);
return v;
```

## 2. Organic Navigation
- Open the site home/entry URL (`https://site.com/`) or an explicit user-provided direct item/profile URL. Reuse the open window on later turns via `let v = await ui.humanPage();` (`v.observe({ query })`, `v.type`, `v.click`, `v.scroll("down", 5)`, `v.waitFor`, `v.screenshot`; everyday Chrome refuses synthetic keys via `COMPUTER_KEYS_REFUSED`).
- Type queries into the live search box and click results in-page. Never type into the address bar or construct synthetic `/search?q=...`, `/explore`, or filter query URLs (`COMPUTER_DEEPLINK_BLOCKED`; pass `{ allowDeepLink: true }` only for an explicit user-supplied URL).

## 3. Pacing, Draft-Only & Blockers
- **Pace**: run in this turn (no background Task); inspect at most 1-2 items per `ui_exec` call (no tight loops) and respect `COMPUTER_INPUT_BUDGET` / `COMPUTER_SITE_COOLDOWN`.
- **Draft only**: never auto-submit posts, comments, messages, payments, or irreversible actions unless explicitly authorized; never replay an unknown write.
- **Blockers**: on any CAPTCHA, anti-bot challenge, 2FA, login wall, or rate limit, **never** solve, click through, bypass, or guess credentials. Immediately call `await ui.computer.report_blocker({ kind, url })` (or `await v.reportBlocker(kind, url)`), report the blocker, and stop.
