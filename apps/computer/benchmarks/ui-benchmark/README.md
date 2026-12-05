# Computer-Use & Browser-Use 3-OS Benchmark Suite

Unified, independent benchmark pyramid for measuring Linger's computer-use and
browser-use accuracy and latency across **macOS**, **Windows**, and **Linux**,
with direct speed and accuracy parity scoring against **Codex**.

## Four-Tier Pyramid

| Tier       | Scope                                                                                                                                                                                             | LLM Required            | Runtime / OS                             | When to Run                                                                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 0** | Driver & `ui_exec` contract + latency probe (`TestThreeOSComputerAndBrowserBench` + `TestUnifiedUIBrowserLive`)                                                                                   | No                      | ~15–60 s                                 | Every local-daemon / UI runtime / browser change                                                                                                                                                           |
| **Tier 1** | 9 deterministic synthetic tasks (6 web + 3 native) across all 3 OSes (`tier1/`)                                                                                                                   | Yes (or scripted smoke) | ~5–10 min (1 round) / ~20 min (3 rounds) | PR A/B, prompt/helper tuning, fast Codex parity gate (27/27 accuracy, `<=110%` median in `>=max(1, eligible-1)` eligible cases; `>=8/9` when all 9 are eligible, `>=5/6` when native cases are ineligible) |
| **Tier 2** | 20 hard E2E tasks/OS (`tier2/suite3os.py`: 15 frozen MiniWoB++ web + 5 native OS tasks)                                                                                                           | Yes                     | ~30–60 min                               | Major releases, full Codex parity benchmark, any future driver swap A/B                                                                                                                                    |
| **Tier 3** | Complex community-inspired CUA tasks (`tier3/suite_hard.py`: WorkArena++, ScreenSpot-Pro, OSWorld 2.0, WindowsAgentArena) + split CUA/Coding bug-fix benchmark (`tier3/checkout_fix_reverify.py`) | Yes                     | ~5–15 min                                | Deep stress tests for stateful recovery, visual canvas grounding, multi-constraint math, `file://` audits, and same-session fix re-verification                                                            |

## Quick Commands

### Run benchmark self-tests (zero external deps)

```bash
python3 -m unittest discover -s apps/computer/benchmarks/ui-benchmark -p 'test_*.py' -v
```

### Tier 0: 0-LLM Driver & Runtime Contract Benchmark

```bash
cd apps/computer/local-daemon
LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1 \
  LINGER_NODE="$(which node)" \
  LINGER_PLAYWRIGHT_COMPAT_ENTRY="$(pwd)/../node_modules/@playwright/mcp/cli.js" \
  go test -v -count=1 ./internal/linger/localtools -run '^TestThreeOSComputerAndBrowserBench$'
```

Pass `LINGER_3OS_BENCH_OUT=/path/to/report.json` to emit a machine-readable JSON report.

### Tier 1: Deterministic 9-Case 3-OS Suite

Start one fresh fixture trial (macOS builds `Linger UI Benchmark.app` automatically
into `$TMPDIR`; Linux uses `gtk_fixture.py`; Windows uses built-in PowerShell WinForms
`win_fixture.ps1`):

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier1/fixture.py long-chain /tmp/trial/linger/long-chain/r1 --stay
```

On Windows without Python installed, native desktop cases can also be launched directly:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File apps\computer\benchmarks\ui-benchmark\tier1\win_fixture.ps1 -Task long-desk -OutDir C:\Temp\trial-r1
```

Score a completed evidence directory (JSON or Markdown table with 4-phase latency split):

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier1/score.py /path/to/evidence \
  --candidate linger --reference codex --rounds 3 --markdown
```

### Tier 2: 20-Case 3-OS Hard Suite (`suite3os`)

List all 20 cases for each OS:

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py list --os darwin
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py list --os windows
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py list --os linux
```

Start and grade a trial (set `LINGER_BENCH_SUITE20_DIR` for frozen MiniWoB++ and MacArena
upstream archives; Windows and Linux native tasks are 100% self-contained):

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py start win-local-html-form /tmp/t2/r1 --seed 19376 --os windows
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py grade win-local-html-form /tmp/t2/r1
python3 apps/computer/benchmarks/ui-benchmark/tier2/suite3os.py report /tmp/t2 --candidate linger --reference codex --os windows --rounds 3 --markdown
```

### Tier 3: Complex Community-Inspired CUA Suite (`linger-tier3-hard-v1`)

Four self-hosted, deterministic, black-box-graded tasks targeting real-world failure modes from **WorkArena++ / Online-Mind2Web**, **ScreenSpot-Pro / VisualWebArena**, **OSWorld 2.0**, and **WindowsAgentArena**:

1. `enterprise-triage-workarena`: dismiss maintenance modal, cross-reference SLA policy tab, paginate 15 tickets to find the unique active `P1`/`EMEA` incident, recover from an optimistic-concurrency lock conflict, and save once.
2. `dense-visual-grid-screenspot`: unlock via a generic `cursor: pointer` div, visually read a DOM-free 6x6 HTML5 `<canvas>`, and hit 3 sequential colored targets via viewport screenshot + coordinate click.
3. `long-horizon-procurement-osworld2`: expand a collapsed budget accordion, filter 8 vendors by compliance/lead-time/unit price, compute maximum freight-inclusive quantity, recalculate quote, and submit one PO.
4. `cross-surface-audit-waa`: read a local workspace `file://` HTML ledger, reconcile 5 invoices on a loopback portal, update only the 2 discrepant invoices without mutating valid rows, and finalize once.

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier3/suite_hard.py list
python3 apps/computer/benchmarks/ui-benchmark/tier3/suite_hard.py start enterprise-triage-workarena /tmp/t3/r1 --seed 29101
python3 apps/computer/benchmarks/ui-benchmark/tier3/suite_hard.py grade enterprise-triage-workarena /tmp/t3/r1
python3 apps/computer/benchmarks/ui-benchmark/tier3/suite_hard.py report /tmp/t3 --candidate linger --reference codex --rounds 1 --markdown
```

For the hybrid CUA + Coding workflow (`checkout-fix-reverify`), `tier3/checkout_fix_reverify.py` scores browser reproduction/same-session re-verification (`checkout-fix-reverify:cua`) separately from held-out formula unit vectors (`checkout-fix-reverify:coding`):

```bash
python3 apps/computer/benchmarks/ui-benchmark/tier3/checkout_fix_reverify.py start /tmp/chk/linger/checkout-fix-reverify/r1 --seed 41011
python3 apps/computer/benchmarks/ui-benchmark/tier3/checkout_fix_reverify.py grade /tmp/chk/linger/checkout-fix-reverify/r1
python3 apps/computer/benchmarks/ui-benchmark/tier3/checkout_fix_reverify.py report /tmp/chk --candidate linger --reference codex --rounds 1 --markdown
```

### Automated Head-to-Head Linger vs Codex Runner (`run_ab.py`)

Run real-model head-to-head comparisons across Tier 1, Tier 2, or Tier 3 with identical prompts, model, reasoning effort, and independent grading:

```bash
python3 apps/computer/benchmarks/ui-benchmark/run_ab.py \
  --tier tier1 --arm both --cases all --rounds 1 \
  --model gpt-6.2-astra --provider openai --effort medium \
  --out /tmp/ab-tier1
```

To evaluate a local small model (such as `Inkling-2-Mini-UD-Q4_K_M` on `llama-server -c 24576 -np 1` or `UD-Q3_K_XL` on PolyStrata) across Tier 1, Tier 2, or Tier 3 with per-turn KV prefix cache telemetry (`cache_n / (cache_n + prompt_n)`):

```bash
python3 apps/computer/benchmarks/ui-benchmark/run_ab.py \
  --tier tier1 --arm pi-local --cases all --rounds 3 \
  --local-model Inkling-2-Mini-UD-Q4_K_M --llama-base http://127.0.0.1:18080/v1 \
  --llama-ctx 24576 --local-engine llama.cpp \
  --out /tmp/pi-local-tier1
```

### Reusable 4-Stage Release Gate Workflow (`workflows/three_os_release_gate.py`)

To run macOS regression, Windows 11 remote regression, Linux 117 remote Xvfb/AT-SPI regression, and Repository PR Gates + dual adversarial Code Review (Codex + Claude) concurrently and aggregate all four results into one Go/No-Go Markdown table, invoke the saved Antigravity workflow via [`three-os-cua-gate`](../../../../.agents/skills/three-os-cua-gate/SKILL.md) (entry script: [`workflows/three_os_release_gate.py`](./workflows/three_os_release_gate.py), schema: [`workflows/workflow.json`](./workflows/workflow.json)).

## Ownership & Skill Entry

See [`.agents/skills/verify-linger/features/computer-browser-use-benchmark.md`](../../../../.agents/skills/verify-linger/features/computer-browser-use-benchmark.md)
for the operator protocol and evidence rules.
