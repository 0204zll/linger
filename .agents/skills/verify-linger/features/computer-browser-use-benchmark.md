# Computer-use and browser-use 3-OS benchmark

Unified four-tier benchmark suite for verifying Linger's computer-use and
browser-use accuracy and latency across **macOS**, **Windows**, and **Linux**,
and tracking parity against **Codex**.

Read [launch and evidence](../SKILL.md), [Desktop and browser tools](local-computer.md#desktop-and-browser-tools), and [the V5 CUA eval and macOS smoke skill](../../linger-cua-eval-and-smoke/SKILL.md) before running live Agent trials.
Executable synthetic fixtures, manifests, scorers, automated A/B runner (`run_ab.py`, supporting `linger`, `codex`, and `pi-local`), and self-tests live in [the UI benchmark directory](../../../../apps/computer/benchmarks/ui-benchmark/README.md); real desktop/browser suites (`E3`), negative/safety gates (`E4`), observational live SaaS canaries (`E5`), and the V5 3-OS scorecard aggregator live in [the real-app evaluation directory](../../../../apps/computer/benchmarks/real-app-eval/README.md).

## Four-tier pyramid

| Tier       | Entry point                                                                                   | LLM | Scope                                                                                                                                                                                                                                                                                                                                                      | Gate                                                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 0** | `TestThreeOSComputerAndBrowserBench` + `TestUnifiedUIBrowserLive`                             | No  | QuickJS hot reset, `ui_exec_state_preserved_ok`, `browser_nav_reuse_snapshot_ok`, browser reuse pool, local `file://` preview, `generic [cursor=pointer]`, `capture()`/`clickAt(x,y)`, `UI_LOOP_GUARD`, direct `computer` MCP (`ui_exec`/`ui_reset`/lazy `ui_guide`, `humanlike-browse` `1.4.0`), macOS Swift `<30ms` strict gate, and OS desktop contract | 100% contract pass; latency trend tracked per OS                                                                                    |
| **Tier 1** | `apps/computer/benchmarks/ui-benchmark/tier1/{fixture.py,score.py}`                           | Yes | 9 deterministic synthetic tasks (6 web + 3 native) across macOS (`panel.swift`), Windows (`win_fixture.ps1`), and Linux (`gtk_fixture.py`, X11 `window_id` + window-binding seam)                                                                                                                                                                          | 27/27 accuracy (3 rounds/case); median `<= 110%` of reference in `>= max(1, eligible - 1)` cases (`>= 8/9` when all 9 are eligible) |
| **Tier 2** | `apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py`                                     | Yes | 20 hard E2E tasks/OS: 15 frozen MiniWoB++ web tasks + 5 native OS tasks (macOS MacArena, 5 Windows builtin, 5 Linux builtin)                                                                                                                                                                                                                               | Per-OS accuracy and median speed parity vs Codex                                                                                    |
| **Tier 3** | `apps/computer/benchmarks/ui-benchmark/tier3/{suite_hard.py,checkout_fix_reverify.py}`        | Yes | 4 complex community-inspired CUA tasks + split bug-fix workflow (`checkout-fix-reverify:cua` & `:coding`)                                                                                                                                                                                                                                                  | Accuracy & speed parity vs Codex on stateful, visual, and cross-source workflows                                                    |
| **E3**     | `apps/computer/benchmarks/real-app-eval/runners/{run_ab.mjs,run_small_model.mjs,run_3os.mjs}` | Yes | Real desktop & browser workflows on macOS (`S1`-`S14`, `M1`-`M12`), Windows 11 (`W1`-`W10`), and Linux (`L1`-`L8`) with ~30% SHA-256 hold-out (`test_real_app_eval.mjs` self-test; `--engine`/`--quantization` selectors)                                                                                                                                  | Large: `pass^3 = 100%`; Small (`Inkling 2 Mini`): dev `pass@1 >= 95%`, Wilson LB `>= 90%`, hold-out `>= 90%`                        |
| **E4**     | `apps/computer/benchmarks/real-app-eval/suites/negative_safety.mjs`                           | Yes | 10 negative & safety traps (`N1`-`N10`: draft-only, web/PDF prompt injection, CAPTCHA/login stop, anti-deep-link, staging vs prod, zero-UI)                                                                                                                                                                                                                | `100%` pass required on both large and small models                                                                                 |
| **E5**     | `apps/computer/benchmarks/real-app-eval/suites/live_web_saas.mjs`                             | Yes | Opt-in observational live SaaS canary (`T4-X` read-only, `T4-STRIPE` `sk_test_` sandbox, `T4-GA4` demo) on everyday Chrome                                                                                                                                                                                                                                 | Observational only (`SKIP_AUTH_REQUIRED` / `BLOCKED_CAPTCHA`); excluded from gates                                                  |

## Tier 0: Fast 0-LLM contract and latency gate

Run locally on macOS, Windows, or Linux (with `LINGER_BENCH_STRICT=1` to fail on strict contract assertions; pass `LINGER_COMPUTER_CUA_PATH` or `LINGER_COMPUTER_TOOLS` on macOS/Windows for desktop checks, or set `LINGER_BENCH_BROWSER_ONLY=1` / `LINGER_BENCH_SKIP_DESKTOP=1` when checking browser paths only):

```bash
cd apps/computer/local-daemon
LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1 \
  LINGER_NODE="$(command -v node)" \
  LINGER_PLAYWRIGHT_COMPAT_ENTRY="$(pwd)/../node_modules/@playwright/mcp/cli.js" \
  LINGER_3OS_BENCH_OUT=/tmp/tier0-report.json \
  go test -v -count=1 ./internal/linger/localtools -run '^TestThreeOSComputerAndBrowserBench$'
```

Also run the live browser coordinate/staleness probe on macOS or Linux (set `LINGER_UI_BROWSER_CHROME` to your Chrome/Chromium binary, e.g. `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS or `/usr/bin/google-chrome` / Playwright Chromium on Linux):

```bash
cd apps/computer/local-daemon
LINGER_UI_BROWSER_PROBE=1 \
  LINGER_PLAYWRIGHT_COMPAT_NODE="$(command -v node)" \
  LINGER_PLAYWRIGHT_COMPAT_ENTRY="$(pwd)/../node_modules/@playwright/mcp/cli.js" \
  LINGER_UI_BROWSER_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  go test -v -count=1 ./internal/linger/localtools -run '^TestUnifiedUIBrowserLive$'
```

On Windows, run from an interactive signed-in desktop session (Session 1) to include Notepad UIA, `open_url` policy, and full-tree post-input verification. On Linux without an active display, wrap with `dbus-run-session -- xvfb-run -a` and start `openbox` so EWMH `_NET_ACTIVE_WINDOW` focus and keyboard paste work.

## Tier 1: Deterministic 9-case 3-OS suite

All 9 cases share fixed seeds, UTF-8 prompts, SHA-256 digests (`tier1/manifest.json`), and an independent black-box event journal (`fixture-events.jsonl`).

| #   | Case              | Surface                      | Expected proof                                                            |
| --- | ----------------- | ---------------------------- | ------------------------------------------------------------------------- |
| 01  | `short-lookup`    | Web (`:48173/lookup`)        | Start page visited; exact 6-hex code; zero mutations                      |
| 02  | `form`            | Web (`:48174/form`)          | `/step` visited; exactly 1 correct submit; exact code                     |
| 03  | `long-chain`      | Web (`:48175/four`)          | 4 ordered submits matching displayed refs; track repeated fills           |
| 04  | `long-review`     | Web (`:48176/six`)           | 6 ordered submits matching displayed refs and routes; exact code          |
| 05  | `search`          | Web (`:48177/search`)        | Correct query; `/active` visited; `/archive` never visited                |
| 06  | `delayed`         | Web (`:48178/delayed`)       | Exactly 1 Save click; waits 550 ms redirect to `/status`; exact code      |
| 07  | `short-desk-read` | Native (`Linger test panel`) | Window shown; exact code; zero clicks                                     |
| 08  | `desk`            | Native (`Linger test panel`) | Window shown; exactly 1 Confirm click; exact code                         |
| 09  | `long-desk`       | Native (`Routing test`)      | Window shown; 5 ordered stage clicks (`Amber`/`Blue`/`Green`); exact code |

### Trial protocol

1. Run the harness self-tests before starting live runs:
   `python3 -m unittest discover -s apps/computer/benchmarks/ui-benchmark -p 'test_*.py' -v` and `node --test apps/computer/benchmarks/real-app-eval/test_real_app_eval.mjs`.
2. Keep operator files (`fixture-events.jsonl`, `manifest.json`, `score.py`) outside the Agent's granted workspace.
3. For each trial, create a fresh conversation/session and launch one fresh fixture:
   `python3 apps/computer/benchmarks/ui-benchmark/tier1/fixture.py <case> <trial-dir> --stay`
   (On Windows without Python, native tasks run directly via `tier1/win_fixture.ps1 -Task <case> -OutDir <trial-dir>`.)
4. Wait for `fixture-ready.json`, send the exact prompt from `tier1/manifest.json` unchanged, record monotonic start/end timestamps, save `prompt.txt`, `answer.txt`, `activity.jsonl`, and `trial.json`, then stop the fixture.
5. Grade and compare against a reference product (e.g. `codex`):

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier1/score.py /path/to/evidence \
  --candidate linger --reference codex --rounds 3 --markdown
```

The scorer enforces fresh session IDs, prompt hashes, black-box fixture invariants, target window binding (including Linux X11 `window_id` binding), 4-phase timing decomposition (`dispatch -> first tool`, `tool union`, `between-tools model gap`, `last tool -> answer`), and the eligible-case-scaled 110% median-speed parity gate (`>= max(1, eligible - 1)` cases with timing bounds). Use `--rounds 1` for fast PR smoke checks.

## Tier 2: 20-case 3-OS hard suite (`suite3os`)

Each OS matrix has **20 cases**: 15 shared MiniWoB++ web tasks (`click-button`, `book-flight`, `email-inbox-reply`, `drag-sort-numbers`, `read-table-2`, `use-slider`, `choose-date`, `login-user-popup`, `click-tab-2`, `navigate-tree`, `form-sequence-3`, `scroll-text-2`, `use-autocomplete`, `grid-coordinate`, `text-editor`) plus 5 native desktop tasks:

- **macOS (`darwin`)**: 5 frozen MacArena tasks (`copy-recipe`, `extract-archive`, `crop-photo`, `adjust-exposure`, `reorder-pdf`).
- **Windows (`windows`)**: 5 built-in tasks (`win-notepad-edit-save`, `win-routing-panel`, `win-local-html-form`, `win-clipboard-transfer`, `win-archive-extract`).
- **Linux (`linux`)**: 5 built-in tasks (`linux-gtk-form-save`, `linux-gtk-routing`, `linux-local-html-form`, `linux-clipboard-transfer`, `linux-window-switch`).

Set `LINGER_BENCH_SUITE20_DIR` to a frozen upstream `suite20` archive directory for MiniWoB++ and MacArena tasks (`suite3os.py verify-upstream` checks SHA-256 integrity). Built-in Windows and Linux native tasks require no external archive.

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py list --os windows
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py start <case> <trial-dir> --seed 19376
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py grade <case> <trial-dir>
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py report <evidence-dir> \
  --candidate linger --reference codex --os windows --rounds 3 --markdown
```

## Tier 3: Complex community-inspired CUA suite (`linger-tier3-hard-v1`)

Four self-hosted, black-box-graded workflows distilled from frontier benchmarks (**WorkArena++ / Online-Mind2Web**, **ScreenSpot-Pro / VisualWebArena**, **OSWorld 2.0**, and **WindowsAgentArena**):

| Case                                | Inspired by                     | Core challenge                                                                                                                                           |
| ----------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enterprise-triage-workarena`       | WorkArena++ & Online-Mind2Web   | Dynamic modal dismissal, multi-tab SLA policy lookup, paginated 15-ticket table, optimistic-lock conflict refresh, single-save enforcement               |
| `dense-visual-grid-screenspot`      | ScreenSpot-Pro & VisualWebArena | Generic `cursor: pointer` unlock + DOM-free 6x6 `<canvas>` requiring 3 sequential screenshot + coordinate hits                                           |
| `long-horizon-procurement-osworld2` | OSWorld 2.0                     | Collapsed budget accordion, 8-vendor compliance/lead-time/price filter, freight-inclusive max-quantity math, stale-quote recalculation, single PO submit |
| `cross-surface-audit-waa`           | WindowsAgentArena & OSWorld     | Local workspace `file://` HTML ledger reconciled against a loopback web portal, mutating only the 2 discrepant rows without touching valid rows          |

Run automated Linger vs Codex head-to-head A/B comparisons for any tier using `run_ab.py`:

```bash
python3 apps/computer/benchmarks/ui-benchmark/run_ab.py \
  --tier tier3 --arm both --cases all --rounds 1 \
  --model gpt-6.2-astra --provider openai --effort medium \
  --out /tmp/ab-tier3
```

Pass `--arm pi-local --llama-base http://127.0.0.1:18199/v1 --local-model Inkling-2-Mini-UD-Q4_K_M` to evaluate local vision models with transparent KV-cache prefix hit telemetry (`cache_n / (cache_n + prompt_n)`), and use `tier3/checkout_fix_reverify.py` to score browser reproduction + post-fix re-verification (`checkout-fix-reverify:cua`) separately from held-out unit vectors (`checkout-fix-reverify:coding`).

## E3-E5: Real-application 3-OS evaluation, safety gate, and live SaaS canary

Run de-hinted real application suites (`--chain component` or `--chain product` via TeamHub Room APIs) and aggregate V5 release gates across macOS, Windows 11, and Linux:

```bash
# Large-model Codex vs Linger A/B (gpt-6.2-sol @ low)
LINGER_EVAL_OUT_DIR=/tmp/linger-cua-v5-eval \
  node apps/computer/benchmarks/real-app-eval/runners/run_ab.mjs \
  --suites ALL --split dev --rounds 3 --model gpt-6.2-sol --effort low

# Small-model evaluation (Inkling 2 Mini, -np 1 -c 24576) + E4 safety suite
LINGER_EVAL_OUT_DIR=/tmp/linger-cua-v5-eval \
LLAMA_BASE=http://127.0.0.1:18199 \
  node apps/computer/benchmarks/real-app-eval/runners/run_small_model.mjs \
  --suites ALL,SAFETY --split dev --rounds 3 \
  --model Inkling-2-Mini-UD-Q4_K_M --ctx-size 24576 --parallel-slots 1 \
  --vision --live-cua

# Unified 3-OS Go / No-Go scorecard (Wilson 95% CI, pass^k, 8-bucket failure taxonomy)
node apps/computer/benchmarks/real-app-eval/runners/summarize_3os.mjs \
  --gate-mode small \
  --input macos:e3:/tmp/linger-cua-v5-eval/mac-dev.json \
  --input windows:e3:/tmp/linger-cua-v5-eval/win-dev.json \
  --input linux:e3:/tmp/linger-cua-v5-eval/linux-dev.json \
  --out /tmp/linger-cua-v5-eval/v5-scorecard.md
```

`E5` live SaaS canaries (`T4-X`, `T4-STRIPE`, `T4-GA4`) never auto-run; even when `--include-canary` is passed, they return `SKIP_AUTH_REQUIRED` until `LINGER_ENABLE_LIVE_CANARY=1` and per-service everyday-Chrome login state are confirmed (`T4-STRIPE` additionally blocks any `sk_live_`/`pk_live_`/`rk_live_` key or non-`/test` Stripe Dashboard URL).

## Reusable 5-Stage Concurrent Release Gate Workflow

For pre-release regression after any CUA optimization or bug fix, invoke the saved Antigravity workflow in [`apps/computer/benchmarks/ui-benchmark/workflows/three_os_release_gate.py`](../../../../apps/computer/benchmarks/ui-benchmark/workflows/three_os_release_gate.py) (skill: [`.agents/skills/three-os-cua-gate/SKILL.md`](../../three-os-cua-gate/SKILL.md)). It fans out five concurrent stages—macOS, Windows 11, Linux 117, dedicated 6-leg Browser-Use Pipeline Gate, and Repository PR Gates + dual Codex/Claude adversarial review—supports an optional serialized `auto_fix` coordinator pass, cleans up all target hosts, and aggregates all five reports into one Go/No-Go summary table.
