"""Reusable 5-stage concurrent 3-OS CUA & Browser-Use release gate workflow for Antigravity run_workflow.

Runs five conflict-free agents in parallel:
  1. macOS local Computer-Use & Browser-Use regression + cleanup
  2. Windows 11 remote Session-1 Computer-Use & Browser-Use regression + cleanup
  3. Linux 117 remote Xvfb/openbox/AT-SPI Computer-Use & Browser-Use regression + cleanup
  4. Dedicated Browser-Use Pipeline Gate (all 6 browser-use legs end-to-end)
  5. Repository PR gates + dual adversarial code review (Codex + Claude)

Optionally runs a single serialized coordinator fix pass (when args["auto_fix"] is true)
followed by parallel re-verification of all stages, then aggregates all results into a
single Go/No-Go Markdown summary table.
"""

import json
import os

base_ref = args.get("base_ref", "origin/main")
win_host = args.get("win_host") or os.environ.get("LINGER_BENCH_WIN_HOST", "")
linux_host = args.get("linux_host") or os.environ.get("LINGER_BENCH_LINUX_HOST", "")
tier_scope = args.get("tier_scope", "quick")
win_browser = args.get("win_browser", "auto")
auto_fix = bool(args.get("auto_fix", False))
suite20_dir = args.get("suite20_dir") or os.environ.get("LINGER_BENCH_SUITE20_DIR", "")
repo_root = args.get("repo_root") or os.getcwd()

STAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "stage": {"type": "string"},
        "status": {"type": "string", "enum": ["pass", "warn", "fail"]},
        "tier0_summary": {"type": "string"},
        "browser_use_summary": {"type": "string"},
        "ab_summary": {"type": "string"},
        "codex_vs_linger": {"type": "string"},
        "blockers": {"type": "array", "items": {"type": "string"}},
        "proposed_fixes": {"type": "array", "items": {"type": "string"}},
        "cleanup_ok": {"type": "boolean"},
        "notes": {"type": "string"},
    },
    "required": [
        "stage",
        "status",
        "tier0_summary",
        "browser_use_summary",
        "ab_summary",
        "codex_vs_linger",
        "blockers",
        "proposed_fixes",
        "cleanup_ok",
    ],
}

BROWSER_PIPELINE_SCHEMA = {
    "type": "object",
    "properties": {
        "stage": {"type": "string"},
        "status": {"type": "string", "enum": ["pass", "warn", "fail"]},
        "cold_warm_reuse": {"type": "string"},
        "runtime_primitives": {"type": "string"},
        "local_file_preview": {"type": "string"},
        "viewport_capture": {"type": "string"},
        "humanlike_antibot": {"type": "string"},
        "cross_browser_extension": {"type": "string"},
        "blockers": {"type": "array", "items": {"type": "string"}},
        "proposed_fixes": {"type": "array", "items": {"type": "string"}},
        "cleanup_ok": {"type": "boolean"},
        "notes": {"type": "string"},
    },
    "required": [
        "stage",
        "status",
        "cold_warm_reuse",
        "runtime_primitives",
        "local_file_preview",
        "viewport_capture",
        "humanlike_antibot",
        "cross_browser_extension",
        "blockers",
        "proposed_fixes",
        "cleanup_ok",
    ],
}

REVIEW_SCHEMA = {
    "type": "object",
    "properties": {
        "stage": {"type": "string"},
        "status": {"type": "string", "enum": ["pass", "warn", "fail"]},
        "gates_summary": {"type": "string"},
        "codex_review_summary": {"type": "string"},
        "claude_review_summary": {"type": "string"},
        "blockers": {"type": "array", "items": {"type": "string"}},
        "proposed_fixes": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "stage",
        "status",
        "gates_summary",
        "codex_review_summary",
        "claude_review_summary",
        "blockers",
        "proposed_fixes",
    ],
}

tier_instruction = (
    "Run Tier 0 (`LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1` TestThreeOSComputerAndBrowserBench) plus full Tier 1, Tier 2, and Tier 3 Linger vs Codex AB."
    if tier_scope == "full"
    else "Run Tier 0 (`LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1` TestThreeOSComputerAndBrowserBench) plus focused Tier 1/2/3 regression cases covering browser reuse, native windows, and hard multi-step workflows."
)


def make_os_prompt(stage_name: str, target_details: str) -> str:
    return (
        f"Stage: {stage_name}\n"
        f"Repository root: {repo_root}\n"
        f"Scope: {tier_scope} ({tier_instruction})\n\n"
        "IMPORTANT ISOLATION RULE: Do NOT edit git-tracked source files in this stage; "
        "record any failures in `blockers` and exact actionable fixes in `proposed_fixes`.\n\n"
        "Verify BOTH Computer Use (native desktop windows/inputs) AND Browser Use "
        "(managed browser startup/reuse, ui.page primitives, local file:// preview, viewport capture, and web benchmarks) "
        "and report Browser-Use results explicitly in `browser_use_summary`.\n\n"
        f"{target_details}\n\n"
        "Always close all spawned test windows/popups and delete temporary staging files on the target host before finishing. "
        "Return a concise, verified JSON summary matching the schema."
    )


stages = [
    (
        "macOS Regression",
        make_os_prompt(
            "macOS",
            "Run locally on macOS (darwin/arm64). Build a temporary test binary in /tmp with "
            "`go test -c ./internal/linger/localtools` inside `apps/computer/local-daemon`, run "
            "`LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1` on `TestThreeOSComputerAndBrowserBench`, then run `apps/computer/benchmarks/ui-benchmark/run_ab.py` "
            f"using `--suite20-dir {suite20_dir}` when available. Quit any test TextEdit/Preview/benchmark windows and remove /tmp artifacts.",
        ),
        STAGE_SCHEMA,
        "macOS Regression & Re-Verify",
    ),
    (
        "Win11 Remote Regression",
        make_os_prompt(
            "Win11",
            f"Cross-compile `GOOS=windows GOARCH=amd64 go test -c ./internal/linger/localtools` to a private mktemp directory, "
            f"upload to `{win_host}` under `%LOCALAPPDATA%\\Temp\\linger-gate-run`, and execute `TestThreeOSComputerAndBrowserBench` with `LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1` in Interactive Session 1 "
            "via a one-shot Scheduled Task (`/IT`) with Linger's bundled cua-driver.exe, node.exe, Playwright MCP, "
            f"and `--win-browser {win_browser}` (auto-selecting Chrome when installed, otherwise Edge). Compare Linger vs Stock Codex. "
            "Remove the Scheduled Task, close any stray test windows, and delete the remote temp directory.",
        ),
        STAGE_SCHEMA,
        "Win11 Remote Regression",
    ),
    (
        "Linux 117 Remote Regression",
        make_os_prompt(
            "Linux117",
            f"Cross-compile `GOOS=linux GOARCH=amd64 go test -c ./internal/linger/localtools` to a private mktemp directory, "
            f"upload to `{linux_host}` under a private `mktemp -d /tmp/linger-gate-XXXXXX` directory, start an isolated `Xvfb + dbus-launch + openbox` desktop "
            "(with `GTK_MODULES=gail:atk-bridge`, `NO_AT_BRIDGE=0`, Playwright Chromium `LINGER_UI_BROWSER_CHROME`), "
            "run `LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1` on `TestThreeOSComputerAndBrowserBench` (including native X11/AT-SPI desktop) plus `run_ab.py` Tier 1/2/3. "
            "Stop Xvfb/openbox/dbus and delete that temporary directory before finishing.",
        ),
        STAGE_SCHEMA,
        "Linux 117 Remote Regression",
    ),
    (
        "Browser-Use Pipeline Gate",
        (
            "Stage: Browser-Use Pipeline Gate\n"
            f"Repository root: {repo_root}\n"
            f"Scope: {tier_scope} | Win Browser: {win_browser}\n\n"
            "IMPORTANT ISOLATION RULE: Do NOT edit git-tracked source files in this stage; "
            "verify all 6 Browser-Use pipeline legs end-to-end and report exact results in the schema fields:\n"
            "1. `cold_warm_reuse`: Dedicated Agent Chrome / Playwright MCP cold start & warm Op2 reuse (`reused=true`).\n"
            "2. `runtime_primitives`: QuickJS `ui.page()` direct `'eN'` refs, empty-name inputs, inline-text controls, "
            "`hover`/`press`/`scroll`/`drag`, and SPA hydration guard.\n"
            "3. `local_file_preview`: Confined local workspace `file://` preview (`*os.Root`, dot-segment/symlink rejection).\n"
            "4. `viewport_capture`: Viewport capture + `clickAt(x, y)` coordinate alignment + JPEG compression.\n"
            "5. `humanlike_antibot`: Anti-bot `humanlike-browse` zero-CDP route (`launch_app({agent_browser: true})`), "
            "pacing, tab-switch guard, and structured bot-wall detection (`_meta.bot_wall`).\n"
            "6. `cross_browser_extension`: Cross-browser matrix (macOS Chrome, Win11 Edge + Chrome, Linux Playwright Chromium) "
            "+ Chrome Extension isolated-world overlay contract.\n\n"
            "Run the targeted Go tests (`internal/uiruntime`, `internal/linger/localtools` browser/bot-wall/workspace-file/agent-browser tests) "
            "and Chrome extension checks where present, clean up any temporary files or test browser processes, "
            "and return a concise, verified JSON summary matching `BROWSER_PIPELINE_SCHEMA`."
        ),
        BROWSER_PIPELINE_SCHEMA,
        "Browser-Use Pipeline Gate",
    ),
    (
        "Repo PR Gates + Code Review",
        (
            f"Stage: Repo PR Gates + Dual Adversarial Code Review\n"
            f"Repository root: {repo_root}\n"
            f"Base ref: {base_ref}\n\n"
            "IMPORTANT ISOLATION RULE: Do NOT edit repository files in this stage; only run verification gates and reviews.\n"
            f"1. Run fast repository gates against `{base_ref}`: Go vet & unit tests (`go test -race` in `apps/computer/local-daemon`), "
            "cross-compilation for darwin/windows/linux, benchmark unit tests (`python3 -m unittest discover -s apps/computer/benchmarks/ui-benchmark -p 'test_*.py'`), "
            "`make check-docs`, `pnpm env:inventory:check`, `pnpm release-lockfiles:check`, "
            "`BUILTIN_SKILL_BASE_REF=" + base_ref + " bash apps/teamhub/scripts/check-builtin-skill-immutability.sh`, "
            "`scripts/ci/check-changed-files.sh`, and verify zero CJK characters in changed repository files.\n"
            f"2. Run an adversarial diff review via Codex CLI (`codex review --base {base_ref}` or `codex exec` on `git diff {base_ref}...HEAD`).\n"
            f"3. Run an independent second adversarial diff review via Claude CLI (`claude -p` on `git diff {base_ref}...HEAD`).\n"
            "4. Summarize all high/medium findings into `blockers` and `proposed_fixes`."
        ),
        REVIEW_SCHEMA,
        "Repo Gates & Dual Review",
    ),
]

phase("Parallel 5-Stage Verification")
log(f"Launching 5 independent stages concurrently (scope={tier_scope}, base={base_ref}, auto_fix={auto_fix})")


def launch_stage(item):
    _name, prompt, schema, role = item
    return agent(prompt, schema=schema, role=role, workspace="inherit")


results = await parallel(stages, launch_stage)
os_results = list(results[:3])
browser_pipeline_result = results[3]
gate_result = results[4]


def collect_blockers(stage_results):
    found = []
    for r in stage_results:
        for b in r.get("blockers", []):
            found.append(f"[{r['stage']}] {b}")
    return found


all_blockers = collect_blockers(os_results + [browser_pipeline_result, gate_result])

if auto_fix and all_blockers:
    phase("Serialized Coordinator Fix Pass")
    log(f"Found {len(all_blockers)} blocker(s); dispatching single coordinator fix agent.")
    fix_summary = await agent(
        (
            f"Repository root: {repo_root}\n"
            "Fix the following blockers reported by the 5-stage 3-OS CUA & Browser-Use release gate. "
            "Keep changes minimal, English-only, and add focused unit tests.\n\n"
            f"Findings JSON:\n{json.dumps(results, indent=2)}"
        ),
        schema={"type": "string"},
        role="Coordinator Fix Agent",
        workspace="inherit",
    )
    log(f"Coordinator fix summary: {fix_summary}")

    phase("Parallel Full Re-Verification After Fixes")
    log("Re-verifying all 5 stages concurrently after coordinator code changes so no stage keeps stale results.")
    results = await parallel(stages, launch_stage)
    os_results = list(results[:3])
    browser_pipeline_result = results[3]
    gate_result = results[4]

phase("Aggregate Release Summary")
final_blockers = collect_blockers(results)
overall_pass = (
    all(r.get("status") == "pass" for r in results)
    and not final_blockers
    and all(r.get("cleanup_ok") is True for r in os_results)
    and browser_pipeline_result.get("cleanup_ok") is True
)
verdict = "GO (All 5 stages passed)" if overall_pass else "NO-GO (Blockers remain)"

lines = [
    f"# 3-OS CUA & Browser-Use Release Gate Report — {verdict}",
    "",
    f"- **Scope**: `{tier_scope}` | **Base Ref**: `{base_ref}` | **Auto-Fix**: `{auto_fix}`",
    "",
    "## Stage Matrix",
    "",
    "| Stage | Status | Tier 0 / Gates | Browser-Use | AB / Review Summary | Parity / Notes | Cleanup | Blockers |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
]

for r in os_results:
    blk = "; ".join(r.get("blockers", [])) or "None"
    lines.append(
        f"| {r['stage']} | **{r['status'].upper()}** | {r['tier0_summary']} | "
        f"{r['browser_use_summary']} | {r['ab_summary']} | {r['codex_vs_linger']} | "
        f"{'OK' if r['cleanup_ok'] else 'WARN'} | {blk} |"
    )

bp_blk = "; ".join(browser_pipeline_result.get("blockers", [])) or "None"
lines.append(
    f"| Browser-Use Pipeline | **{browser_pipeline_result['status'].upper()}** | "
    f"Cold/Warm: {browser_pipeline_result['cold_warm_reuse']}; File://: {browser_pipeline_result['local_file_preview']} | "
    f"Primitives: {browser_pipeline_result['runtime_primitives']}; Viewport: {browser_pipeline_result['viewport_capture']} | "
    f"Anti-Bot: {browser_pipeline_result['humanlike_antibot']} | "
    f"Matrix/Ext: {browser_pipeline_result['cross_browser_extension']} | "
    f"{'OK' if browser_pipeline_result['cleanup_ok'] else 'WARN'} | {bp_blk} |"
)

g_blk = "; ".join(gate_result.get("blockers", [])) or "None"
lines.append(
    f"| {gate_result['stage']} | **{gate_result['status'].upper()}** | {gate_result['gates_summary']} | "
    f"N/A | Codex: {gate_result['codex_review_summary']} | Claude: {gate_result['claude_review_summary']} | N/A | {g_blk} |"
)

table = "\n".join(lines)
log(verdict)
print(table)
