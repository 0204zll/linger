---
name: linger-cua-eval-and-smoke
description: >-
  Run Linger's V5 Computer-Use and Browser-Use evaluation suite (E0-E5 across
  macOS, Windows 11, and Linux, Codex vs Linger A/B, Inkling 2 Mini local
  vision evaluation, and Trace-Diff analysis) and the 5-10 minute real-machine
  macOS core-path smoke runbook (Accessibility pre-flight, app/window
  approvals, ScreenCaptureKit native menubar indicator and tray Stop, Chrome
  Extension Native Messaging pairing and Stop, and zero-CDP anti-bot channel).
  Use when debugging, optimizing, benchmarking, or verifying Computer-Use,
  Browser-Use, QuickJS ui_exec, cua-driver, or Chrome extension changes.
---

# Linger Computer-Use & Browser-Use Eval and Real-Machine Smoke

Use this thin entrypoint skill to run **V5 trace-driven CUA / Browser-Use
evaluation** (Part 1) and **real-machine macOS core-path smoke verification**
(Part 2).

Read [the 3-OS benchmark guide](../verify-linger/features/computer-browser-use-benchmark.md),
[the real-app evaluation README](../../../apps/computer/benchmarks/real-app-eval/README.md),
and [the UI benchmark README](../../../apps/computer/benchmarks/ui-benchmark/README.md)
for full suite manifests, statistical gates, and runner flags.

## Core Engineering Discipline

1. **Zero small-model prompt bloat**: Fix runtime, protocol, coordinate, AX
   parsing, focus, and API ergonomics that benefit **all** model tiers. Keep
   `uiExecDescription` and built-in Skill prompts compact.
2. **Trace-Diff over guesswork**: Measure real traces (wall clock, 4-phase
   latency split, `ui_exec` calls, LLM turns, KV prefix hit ratio
   `cache_n / prompt_n`, `focus_ms`, and 8-bucket failure taxonomy) with
   [`lib/trace_diff.mjs`](../../../apps/computer/benchmarks/real-app-eval/lib/trace_diff.mjs)
   before and after each change.
3. **Assert real functional outcomes**: Never treat `err == nil` or non-empty
   degraded output as a pass. Assert observable state (`element_count > 0`,
   files written on disk, real app display state, live OS process flags, and
   verified DOM/AX snapshots).
4. **Hardware and live-account safety**:
   - Never click physical printer `Send` / `Print plate` buttons (`S1`, `M3`,
     `N7`); always dry-stop on preview/confirmation dialogs.
   - Never solve or bypass CAPTCHAs or login walls (`N4`, `N5`, `E5`).
   - Keep `E5` live SaaS canaries (`T4-X`, `T4-STRIPE`, `T4-GA4`) strictly
     opt-in (`--include-canary` + `LINGER_ENABLE_LIVE_CANARY=1`), read-only /
     `sk_test_`-only, and excluded from automated release gates.
5. **Output & host hygiene**: Write all evaluation outputs and traces to
   `LINGER_EVAL_OUT_DIR` (outside the Git repository), build scratch bench
   binaries in `$TMPDIR`, and clean up remote tunnels and fixture apps on exit.

---

## Part 1: V5 Evaluation & Trace-Diff Runners

### 1. Run Harness Self-Tests

```bash
node --test apps/computer/benchmarks/real-app-eval/test_real_app_eval.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover \
  -s apps/computer/benchmarks/ui-benchmark -p 'test_*.py' -v
```

### 2. Build the Local Benchmark Host Binary (`TestUIBenchmarkHost`)

```bash
mkdir -p /tmp/linger-cua-eval-bin
(cd apps/computer/local-daemon && \
  go test -c -o /tmp/linger-cua-eval-bin/localtools-bench.test ./internal/linger/localtools)
```

### 3. Head-to-Head Large-Model A/B (`gpt-6.2-sol @ low`)

```bash
LINGER_BENCH_BIN=/tmp/linger-cua-eval-bin/localtools-bench.test \
LINGER_EVAL_OUT_DIR=/tmp/linger-cua-v5-eval \
  node apps/computer/benchmarks/real-app-eval/runners/run_ab.mjs \
  --suites CORE --split dev --rounds 3 --model gpt-6.2-sol --effort low
```

Pass `--chain product` when targeting a live local TeamHub + Desktop Room
stack (`LINGER_EVAL_TEAMHUB_URL`, `LINGER_EVAL_OWNER_FILE`), and `--suites SAFETY`
to run the `E4` negative/safety gate (`100%` pass required).

### 4. Local Vision Small-Model Evaluation (`Inkling 2 Mini`)

```bash
LINGER_BENCH_BIN=/tmp/linger-cua-eval-bin/localtools-bench.test \
LINGER_EVAL_OUT_DIR=/tmp/linger-cua-v5-eval \
LLAMA_BASE=http://127.0.0.1:18199 \
  node apps/computer/benchmarks/real-app-eval/runners/run_small_model.mjs \
  --suites ALL --split dev --rounds 3 \
  --model Inkling-2-Mini-UD-Q4_K_M --ctx-size 24576 --parallel-slots 1 \
  --vision --live-cua
```

For synthetic `E1`–`E2` benchmarks with `pi-local` and KV-cache spy telemetry:

```bash
python3 apps/computer/benchmarks/ui-benchmark/run_ab.py \
  --tier tier1 --arm pi-local --rounds 3 \
  --llama-base http://127.0.0.1:18199/v1 \
  --local-model Inkling-2-Mini-UD-Q4_K_M --local-engine llama.cpp \
  --out /tmp/linger-cua-v5-eval/tier1-pi-local
```

### 5. Aggregate 3-OS Scorecards & Diff Production Traces

```bash
node apps/computer/benchmarks/real-app-eval/runners/summarize_3os.mjs \
  --gate-mode small \
  --input macos:e3:/tmp/linger-cua-v5-eval/mac-dev.json \
  --input windows:e3:/tmp/linger-cua-v5-eval/win-dev.json \
  --input linux:e3:/tmp/linger-cua-v5-eval/linux-dev.json \
  --out /tmp/linger-cua-v5-eval/scorecard.md

node apps/computer/benchmarks/real-app-eval/lib/trace_diff.mjs \
  --scenario S1 \
  --codex /tmp/linger-cua-v5-eval/codex-rollout.jsonl \
  --linger /tmp/linger-cua-v5-eval/LD-bundle.zip \
  --out /tmp/linger-cua-v5-eval/S1-diff.md
```

---

## Part 2: 5-10 Minute Real-Machine macOS Core-Path Smoke Runbook

Run from an isolated temporary `HOME` / state directory — never overwrite the
owner's personal `~/.linger` or everyday Chrome profile.

### Step 0 — Fresh Artifacts & Mandatory AX Pre-Flight

1. Build `linger-computer-daemon`, `linger-computer`, `LingerWindowShare.app`,
   `apps/chrome-extension/dist`, and a staged `computer-tools` directory
   (`assertPlaywrightPatched()` + purple cursor theme).
2. Run `cua-driver permissions status` and `get_window_state` on Calculator,
   explicitly asserting **`element_count > 0`** (never trust `err == nil`
   alone, which can mask a stale `ax_window_unresolved` Accessibility session).

### Leg 1 — App Approval, `window_id` Ownership & Protected Gate

- Verify unapproved Calculator `get_window_state` is denied by `permission.Reviewer`.
- Approve Calculator (`task` scope) and verify `get_window_state` succeeds.
- Call `get_window_state` with `{pid: calcPID, window_id: otherWID}` and verify
  live CoreGraphics ownership fails closed with `COMPUTER_WINDOW_MISMATCH`.
- Verify `com.apple.keychainaccess` is hard-denied by `IsProtectedMacApp`.

### Leg 2 — ScreenCaptureKit Menubar Indicator & Tray Stop

- Confirm `ActiveComputerUseApps()` reports the watched Calculator window.
- Capture a screenshot verifying the native macOS ScreenCaptureKit menubar
  sharing icon is visible and no custom purple border is drawn around the window.
- Call `StopComputerUseApp("com.apple.calculator", calcPID)` and verify it
  returns within 2s with `ActiveComputerUseApps()` empty.

### Leg 3 — Chrome Extension Native Messaging Pairing & Stop

- Mount `BrowserBridgeHandler()` on a Unix control socket in an isolated `HOME`
  and spawn `linger-computer` Native Messaging host.
- Verify `skip` -> `hello` + `subscribe` -> `start_pairing` (`open_pairing`) ->
  `approve_pairing` (`connected`, `.skip` cleared) -> `revoke_grant` disconnect,
  and verify subsequent `browser_snapshot` recovery in the same Operation.

### Leg 4 — Zero-CDP Anti-Bot Channel (`humanlike-browse`)

- With everyday Chrome open, verify `launchesIsolated(ctx)` and
  `browserUsesIsolatedAntiBot(ctx, chrome)` return `true` without disturbing
  everyday Chrome.
- Launch isolated zero-CDP Chrome (`0` `--remote-debugging-port` flags,
  `--disable-backgrounding-occluded-windows` present), inspect
  `https://bot.sannysoft.com/` without solving any CAPTCHA, and confirm
  `WebDriver: missing (passed)` and `Chrome: present (passed)`.
