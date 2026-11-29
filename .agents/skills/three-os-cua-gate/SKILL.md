---
name: three-os-cua-gate
description: >-
  Run the reusable 5-stage concurrent 3-OS Computer-Use & Browser-Use release
  gate workflow via `run_workflow`: parallel macOS, Windows 11, Linux 117
  regression + cleanup, dedicated 6-leg Browser-Use Pipeline Gate, and
  repository PR gates with dual Codex/Claude adversarial code review,
  aggregated into one Go/No-Go summary table.
---

# 3-OS CUA & Browser-Use Release Gate Workflow

Use this skill whenever the user wants to run the pre-release 3-OS Computer-Use
and Browser-Use regression + Browser-Use Pipeline Gate + PR gate + dual
adversarial Code Review workflow after making changes, optimizations, or bug
fixes.

## How to Run

Call `run_workflow` with `ScriptPath` pointing to the repository workflow file:

```json
{
  "ScriptPath": "<repo-root>/apps/computer/benchmarks/ui-benchmark/workflows/three_os_release_gate.py",
  "Description": "Run 5-stage concurrent 3-OS CUA & Browser-Use regression, pipeline gate, PR gates, and dual code review",
  "Args": {
    "base_ref": "origin/main",
    "win_host": "<user>@<win11-host>",
    "linux_host": "<user>@<linux-host>",
    "tier_scope": "quick",
    "win_browser": "auto",
    "auto_fix": false
  }
}
```

## Parameters (`workflow.json`)

- `base_ref`: Git ref used for repository PR gates and adversarial diff review
  (default: `"origin/main"`).
- `win_host`: Unlocked Windows 11 SSH target (`user@host`) running Codex Desktop
  in Interactive Session 1; falls back to `LINGER_BENCH_WIN_HOST`.
- `linux_host`: Linux X11/Xvfb SSH target (`user@host`) with `openbox`,
  `xdotool`, `at-spi2-core`, and Codex CLI; falls back to `LINGER_BENCH_LINUX_HOST`.
- `tier_scope`: `"quick"` (Tier 0 + focused Tier 1/2/3 regression) or `"full"`
  (all 4 tiers across all 3 OSes).
- `win_browser`: Windows browser backend (`"auto"`, `"edge"`, or `"chrome"`).
- `auto_fix`: `false` (default, read-only parallel verification + report) or
  `true` (runs one serialized coordinator fix pass after Phase 1 when blockers
  exist, then re-verifies all 5 stages in parallel).

## 5-Stage Conflict-Free Design

1. **Phase 1 (Parallel)**: Five read-only stages run concurrently without
   editing git-tracked files:
   - **macOS Regression**: Computer-Use & Browser-Use (`browser_use_summary` required) + cleanup.
   - **Win11 Remote Regression**: Session-1 Computer-Use & Browser-Use (`browser_use_summary` required) + cleanup.
   - **Linux 117 Remote Regression**: Xvfb/AT-SPI Computer-Use & Browser-Use (`browser_use_summary` required) + cleanup.
   - **Browser-Use Pipeline Gate**: Verifies all 6 Browser-Use legs end-to-end:
     1. Dedicated Agent Chrome / Playwright MCP cold start & warm Op2 reuse (`reused=true`).
     2. QuickJS `ui.page()` direct `'eN'` refs, empty-name inputs, inline-text controls, `hover`/`press`/`scroll`/`drag`, and SPA hydration guard.
     3. Confined local workspace `file://` preview (`*os.Root`, dot-segment/symlink rejection).
     4. Viewport capture + `clickAt(x, y)` coordinate alignment + JPEG compression.
     5. Anti-bot `humanlike-browse` zero-CDP route (`launch_app({agent_browser: true})`), pacing, tab-switch guard, and structured bot-wall detection (`_meta.bot_wall`).
     6. Cross-browser matrix (macOS Chrome, Win11 Edge + Chrome, Linux Playwright Chromium) + Chrome Extension isolated-world overlay contract.
   - **Repo PR Gates + Dual Review**: Repository checks plus independent Codex and Claude adversarial reviews.
2. **Phase 2 (Optional Serialized Fix)**: If `auto_fix` is `true` and blockers
   are reported, one coordinator agent applies fixes cleanly, then all 5 stages
   re-run in parallel.
3. **Phase 3 (Aggregate)**: Combines all five structured stage reports into one
   Go/No-Go Markdown summary table with dedicated `Browser-Use` column and
   `Browser-Use Pipeline` row.
