#!/usr/bin/env node
/**
 * trace_diff.mjs — Zero-dependency Codex vs Linger CUA & Browser-Use Trace-Diff
 * library and CLI.
 *
 * Parses real-world traces from:
 *   1. Codex session JSONL (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
 *   2. Linger diagnostic bundles (LD-*.zip or extracted directory containing
 *      desktop/logs/computer-daemon.log + linger-home/.../node-services.log)
 *   3. Standalone Linger computer-daemon.log, node-services.log, or Pi JSONL
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isDirectEntry } from "./env.mjs";
import { scanCodexRolloutJsonl } from "./harness_lib.mjs";

const USAGE = `Usage:
  node trace_diff.mjs [--codex <path>] [--linger <path>] [options]

Options:
  --codex <path>        Codex rollout-*.jsonl file
  --linger <path>       Linger LD-*.zip, extracted diagnostic dir, computer-daemon.log,
                        node-services.log, or Pi/agent session .jsonl
  --scenario <id>       Optional scenario tag (e.g. S1, S3, S7)
  --model <slug>        Optional model label recorded in scorecard header/JSON
  --effort <level>      Optional reasoning effort recorded in scorecard header/JSON
  --platform <os>       Optional platform tag (macos|windows|linux)
  --since <timestamp>   Filter events at/after timestamp (ISO or YYYY/MM/DD HH:MM:SS or HH:MM:SS)
  --until <timestamp>   Filter events at/before timestamp
  --run-id <id>         Filter Linger node-services events to a single local-run-* id
  --last-window <min>   Keep only the last N minutes of a multi-day Linger log (default: all)
  --out <file.md>       Write Markdown scorecard to file
  --json                Print machine-readable JSON output
  -h, --help            Show this help
`;

export function parseArgs(argv) {
  const opts = {
    codex: null,
    linger: null,
    scenario: "",
    model: "",
    effort: "",
    platform: "",
    since: null,
    until: null,
    runId: null,
    lastWindowMin: null,
    out: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      return opts;
    } else if (arg === "--codex") {
      opts.codex = argv[++i];
    } else if (arg === "--linger") {
      opts.linger = argv[++i];
    } else if (arg === "--scenario") {
      opts.scenario = argv[++i] ?? "";
    } else if (arg === "--model") {
      opts.model = argv[++i] ?? "";
    } else if (arg === "--effort") {
      opts.effort = argv[++i] ?? "";
    } else if (arg === "--platform") {
      opts.platform = argv[++i] ?? "";
    } else if (arg === "--since") {
      opts.since = argv[++i];
    } else if (arg === "--until") {
      opts.until = argv[++i];
    } else if (arg === "--run-id") {
      opts.runId = argv[++i];
    } else if (arg === "--last-window") {
      opts.lastWindowMin = Number(argv[++i]);
    } else if (arg === "--out") {
      opts.out = argv[++i];
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.codex && !opts.linger) {
    throw new Error(
      "Provide at least one of --codex <path> or --linger <path>. Use --help for usage.",
    );
  }
  return opts;
}

export function parseTimestampMs(raw, referenceDate = null) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const str = String(raw).trim();
  if (/^\d{13}$/.test(str)) return Number(str);
  const slashMatch =
    /^(\d{4})\/(\d{2})\/(\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(str);
  if (slashMatch) {
    return Date.parse(
      `${slashMatch[1]}-${slashMatch[2]}-${slashMatch[3]}T${slashMatch[4]}`,
    );
  }
  const timeOnly = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(str);
  if (timeOnly) {
    const base = referenceDate ? new Date(referenceDate) : new Date();
    const y = base.getFullYear();
    const m = String(base.getMonth() + 1).padStart(2, "0");
    const d = String(base.getDate()).padStart(2, "0");
    const ms = timeOnly[4] ? `.${timeOnly[4].padEnd(3, "0").slice(0, 3)}` : "";
    return Date.parse(
      `${y}-${m}-${d}T${timeOnly[1]}:${timeOnly[2]}:${timeOnly[3]}${ms}`,
    );
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

function makeEmptyMetrics(source, filePath) {
  return {
    source,
    path: filePath,
    model: null,
    effort: null,
    wallMs: 0,
    firstTs: null,
    lastTs: null,
    totalCalls: 0,
    uiExecCalls: 0,
    cuaCalls: 0,
    toolSearchCalls: 0,
    failedCalls: 0,
    firstTrySuccessRatePct: null,
    toolCounts: {},
    latency: {
      toolTotalMs: 0,
      driverMs: 0,
      focusMs: 0,
      estimatedLlmAndOverheadMs: 0,
      maxCallMs: 0,
      slowCallsOver1500Ms: 0,
    },
    tokens: {
      input: 0,
      cachedInput: 0,
      output: 0,
      available: false,
    },
    payloads: {
      outputCount: 0,
      totalOutputChars: 0,
      maxOutputChars: 0,
      screenshots: 0,
      nsImageDumps: 0,
    },
    wasted: {
      zero_action_ui_exec: 0,
      loop_guard_or_retry: 0,
      redundant_window_discovery: 0,
      focus_steal_or_refocus: 0,
      ax_tree_bloat_or_timeout: 0,
      permission_or_connect_spam: 0,
      modal_or_coord_miss: 0,
    },
    runsDetected: [],
    notes: [],
  };
}

function recordTs(m, ts) {
  if (ts == null || !Number.isFinite(ts)) return;
  if (m.firstTs == null || ts < m.firstTs) m.firstTs = ts;
  if (m.lastTs == null || ts > m.lastTs) m.lastTs = ts;
}

function bumpTool(m, name) {
  const key = name || "unknown";
  m.toolCounts[key] = (m.toolCounts[key] || 0) + 1;
}

function classifyOutputText(m, text) {
  if (!text) return;
  m.payloads.outputCount += 1;
  m.payloads.totalOutputChars += text.length;
  if (text.length > m.payloads.maxOutputChars) {
    m.payloads.maxOutputChars = text.length;
  }
  if (
    /image\/(?:png|jpeg|webp)|"type"\s*:\s*"image"|input_image|image_url/i.test(
      text,
    )
  ) {
    m.payloads.screenshots += 1;
  }
  if (/NSImageArrayRepProvider|<NSImage\s+0x/i.test(text)) {
    m.payloads.nsImageDumps += 1;
    m.wasted.ax_tree_bloat_or_timeout += 1;
  }
  if (text.length > 25000 && /window_id=|AXWindow|AXStaticText/i.test(text)) {
    m.wasted.ax_tree_bloat_or_timeout += 1;
  }
  if (/UI_NO_ACTION|0 browser\/desktop actions/i.test(text)) {
    m.wasted.zero_action_ui_exec += 1;
  }
  if (/UI_LOOP_GUARD|consecutive failures/i.test(text)) {
    m.wasted.loop_guard_or_retry += 1;
  }
  if (
    /COMPUTER_PERMISSION_REQUIRED|BROWSER_CONNECTION_REQUIRED|BROWSER_CONNECTION_INVALID/i.test(
      text,
    )
  ) {
    m.wasted.permission_or_connect_spam += 1;
  }
  if (
    /COMPUTER_INPUT_NOT_SENT|no longer in front|focus/i.test(text) &&
    /error|failed|not_sent/i.test(text)
  ) {
    m.wasted.focus_steal_or_refocus += 1;
  }
  if (/open dialog|modal|No control matches|window_id_not_found/i.test(text)) {
    m.wasted.modal_or_coord_miss += 1;
  }
}

function finalizeMetrics(m) {
  if (m.firstTs != null && m.lastTs != null && m.lastTs >= m.firstTs) {
    m.wallMs = m.lastTs - m.firstTs;
  }
  const activeToolMs = Math.max(
    m.latency.toolTotalMs,
    m.latency.driverMs + m.latency.focusMs,
  );
  m.latency.estimatedLlmAndOverheadMs =
    m.wallMs > activeToolMs ? m.wallMs - activeToolMs : 0;
  if (m.totalCalls > 0) {
    const succeeded = Math.max(0, m.totalCalls - m.failedCalls);
    m.firstTrySuccessRatePct = Number(
      ((succeeded / m.totalCalls) * 100).toFixed(1),
    );
  }
  return m;
}

export function parseCodexJsonl(filePath, opts = {}) {
  const m = makeEmptyMetrics("codex", filePath);
  const sinceMs = parseTimestampMs(opts.since);
  const untilMs = parseTimestampMs(opts.until);
  const s = scanCodexRolloutJsonl(filePath, { sinceMs, untilMs });

  m.model = s.actualModel;
  m.effort = s.actualEffort;
  m.firstTs = s.firstTs;
  m.lastTs = s.lastTs;
  m.totalCalls = s.totalToolCalls;
  m.toolSearchCalls = s.toolSearchCalls;
  m.uiExecCalls = s.uiExecCalls;
  m.cuaCalls = s.cuaCalls;
  m.failedCalls = s.failedCalls;
  m.toolCounts = { ...s.toolCounts };
  m.tokens = {
    input: s.tokens.input,
    cachedInput: s.tokens.cachedInput,
    output: s.tokens.output,
    available: s.tokens.available,
  };
  m.wasted.redundant_window_discovery += s.redundantListWindows;
  m.wasted.loop_guard_or_retry += s.consecutiveRetryLoops;

  for (const span of s.toolSpans) {
    m.latency.toolTotalMs += span.durationMs;
    if (span.durationMs > m.latency.maxCallMs) {
      m.latency.maxCallMs = span.durationMs;
    }
    if (span.durationMs >= 1500) {
      m.latency.slowCallsOver1500Ms += 1;
    }
  }
  for (const out of s.outputs) {
    classifyOutputText(m, out.text);
  }
  return finalizeMetrics(m);
}

export function parsePiSessionJsonl(filePath, opts = {}) {
  const m = makeEmptyMetrics("linger-pi-jsonl", filePath);
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const sinceMs = parseTimestampMs(opts.since);
  const untilMs = parseTimestampMs(opts.until);

  const callStart = new Map();
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = parseTimestampMs(entry.timestamp || entry.message?.timestamp);
    if (sinceMs != null && ts != null && ts < sinceMs) continue;
    if (untilMs != null && ts != null && ts > untilMs) continue;
    recordTs(m, ts);

    const msg = entry.message || entry;
    if (msg.usage && typeof msg.usage.input === "number") {
      m.tokens.available = true;
      m.tokens.input += msg.usage.input || 0;
      m.tokens.cachedInput += msg.usage.cacheRead || 0;
      m.tokens.output += msg.usage.output || 0;
    }
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const part of content) {
      if (part?.type === "toolCall") {
        const name = part.name || "unknown";
        m.totalCalls += 1;
        bumpTool(m, name);
        if (/ui_exec/i.test(name)) m.uiExecCalls += 1;
        if (/tool_search/i.test(name)) m.toolSearchCalls += 1;
        if (part.id && ts != null) callStart.set(part.id, { name, ts });
      }
    }
    if (msg.role === "toolResult") {
      const start = msg.toolCallId ? callStart.get(msg.toolCallId) : null;
      if (start && ts != null && ts >= start.ts) {
        const dur = ts - start.ts;
        m.latency.toolTotalMs += dur;
        if (dur > m.latency.maxCallMs) m.latency.maxCallMs = dur;
        if (dur >= 1500) m.latency.slowCallsOver1500Ms += 1;
      }
      if (msg.isError) m.failedCalls += 1;
      const text = content
        .map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
        .join("\n");
      classifyOutputText(m, text);
    }
  }
  return finalizeMetrics(m);
}

function collectLingerFiles(inputPath) {
  const stat = fs.statSync(inputPath);
  const cleanupDirs = [];
  let rootDir;
  const files = { daemonLogs: [], nodeLogs: [], piJsonls: [] };

  if (stat.isFile() && inputPath.toLowerCase().endsWith(".zip")) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-trace-diff-"));
    try {
      if (process.platform === "win32") {
        execFileSync("tar", ["-xf", inputPath, "-C", tmpDir], {
          stdio: "ignore",
        });
      } else {
        execFileSync("unzip", ["-qq", "-o", "--", inputPath, "-d", tmpDir], {
          stdio: "ignore",
        });
      }
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
    cleanupDirs.push(tmpDir);
    rootDir = tmpDir;
  } else if (stat.isDirectory()) {
    rootDir = inputPath;
  } else {
    const base = path.basename(inputPath).toLowerCase();
    if (base.endsWith(".jsonl")) {
      files.piJsonls.push(inputPath);
    } else if (base.includes("node-services")) {
      files.nodeLogs.push(inputPath);
    } else {
      files.daemonLogs.push(inputPath);
    }
    return { files, cleanupDirs };
  }

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (
          entry.name === "computer-daemon.log" ||
          /^computer-daemon.*\.log$/.test(entry.name)
        ) {
          files.daemonLogs.push(full);
        } else if (entry.name === "node-services.log") {
          files.nodeLogs.push(full);
        } else if (entry.name.endsWith(".jsonl")) {
          files.piJsonls.push(full);
        }
      }
    }
  };
  walk(rootDir);
  return { files, cleanupDirs };
}

export function parseLingerTrace(inputPath, opts = {}) {
  const { files, cleanupDirs } = collectLingerFiles(inputPath);
  try {
    let baseFromJsonl = null;
    if (files.piJsonls.length > 0 && files.nodeLogs.length === 0) {
      const firstLine =
        fs.readFileSync(files.piJsonls[0], "utf8").split(/\r?\n/)[0] || "";
      const isCodexRollout =
        firstLine.includes('"session_meta"') ||
        firstLine.includes('"response_item"');
      baseFromJsonl = isCodexRollout
        ? parseCodexJsonl(files.piJsonls[0], opts)
        : parsePiSessionJsonl(files.piJsonls[0], opts);
      baseFromJsonl.source = "linger";
      baseFromJsonl.path = inputPath;
      if (files.daemonLogs.length === 0) {
        return baseFromJsonl;
      }
    }

    const m = baseFromJsonl || makeEmptyMetrics("linger", inputPath);
    const hasOuterEvents = Boolean(baseFromJsonl);
    const sinceMs = parseTimestampMs(opts.since);
    const untilMs = parseTimestampMs(opts.until);

    const daemonEvents = [];
    const nodeToolEvents = [];

    for (const logPath of files.daemonLogs) {
      const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const cuaMatch =
          /^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})\s+\w+\s+cua\.call\.timing\s+(.*)$/.exec(
            line,
          );
        if (cuaMatch) {
          const ts = parseTimestampMs(cuaMatch[1]);
          const kv = {};
          for (const pair of cuaMatch[2].matchAll(/(\w+)=("[^"]*"|\S+)/g)) {
            kv[pair[1]] = pair[2].replace(/^"|"$/g, "");
          }
          daemonEvents.push({
            ts,
            kind: "cua",
            tool: kv.tool || "unknown",
            pid: kv.pid,
            windowId: kv.window_id,
            since: kv.since === "true",
            focusMs: Number(kv.focus_ms || 0),
            driverMs: Number(kv.driver_ms || 0),
            totalMs: Number(kv.total_ms || 0),
            failed: kv.failed === "true",
          });
          continue;
        }
        const tsPrefix = /^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})/.exec(
          line,
        );
        if (
          tsPrefix &&
          /UI_NO_ACTION|UI_LOOP_GUARD|COMPUTER_PERMISSION_REQUIRED|BROWSER_CONNECTION_REQUIRED|COMPUTER_BOT_WALL|COMPUTER_INPUT_NOT_SENT/.test(
            line,
          )
        ) {
          daemonEvents.push({
            ts: parseTimestampMs(tsPrefix[1]),
            kind: "signal",
            line,
          });
        }
      }
    }

    const runsSet = new Set();
    for (const logPath of files.nodeLogs) {
      const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let kv = null;
        if (trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (
              parsed &&
              typeof parsed === "object" &&
              (parsed.event === "agent.tool_call" ||
                typeof parsed.tool_name === "string")
            ) {
              kv = parsed;
            } else if (
              parsed &&
              typeof parsed === "object" &&
              typeof parsed.usage_input === "number"
            ) {
              if (!opts.runId || parsed.run_id === opts.runId) {
                m.tokens.available = true;
                m.tokens.input += Number(parsed.usage_input) || 0;
                m.tokens.cachedInput += Number(parsed.usage_cache_read) || 0;
                m.tokens.output += Number(parsed.usage_output) || 0;
              }
            }
          } catch {
            kv = null;
          }
        }

        if (!kv && trimmed.includes("tool_name=")) {
          kv = {};
          for (const pair of trimmed.matchAll(/(\w+)=("[^"]*"|\S+)/g)) {
            kv[pair[1]] = pair[2].replace(/^"|"$/g, "");
          }
        }
        if (!kv || !kv.tool_name) continue;

        const runId = String(kv.run_id || "");
        if (runId) runsSet.add(runId);
        if (opts.runId && runId !== opts.runId) continue;
        const rawTs =
          kv.called_at_unix_ms != null
            ? Number(kv.called_at_unix_ms)
            : (kv.timestamp ?? kv.ts ?? kv.time ?? null);
        const ts = parseTimestampMs(rawTs);
        nodeToolEvents.push({
          ts,
          runId,
          tool: String(kv.tool_name || "unknown"),
          isError: kv.is_error === true || kv.is_error === "true",
          durationMs: Number(kv.duration_ms || 0),
        });
      }
    }
    m.runsDetected = [...runsSet];

    let effectiveSinceMs = sinceMs;
    let effectiveUntilMs = untilMs;
    if (opts.runId && nodeToolEvents.length > 0) {
      let runMin = Infinity;
      let runMax = 0;
      for (const ev of nodeToolEvents) {
        if (ev.ts != null) {
          if (ev.ts < runMin) runMin = ev.ts;
          if (ev.ts + ev.durationMs > runMax) runMax = ev.ts + ev.durationMs;
        }
      }
      if (runMin < Infinity && runMax > 0) {
        if (effectiveSinceMs == null) effectiveSinceMs = runMin - 2000;
        if (effectiveUntilMs == null) effectiveUntilMs = runMax + 2000;
      }
    }
    if (
      opts.lastWindowMin &&
      Number.isFinite(opts.lastWindowMin) &&
      opts.lastWindowMin > 0
    ) {
      let maxTs = 0;
      for (const ev of daemonEvents) if (ev.ts && ev.ts > maxTs) maxTs = ev.ts;
      for (const ev of nodeToolEvents) {
        if (ev.ts && ev.ts > maxTs) maxTs = ev.ts;
      }
      if (maxTs > 0) {
        const winStart = maxTs - opts.lastWindowMin * 60_000;
        effectiveSinceMs =
          effectiveSinceMs != null
            ? Math.max(effectiveSinceMs, winStart)
            : winStart;
      }
    }

    let consecutiveUiExecErrors = 0;
    for (const ev of nodeToolEvents) {
      if (
        effectiveSinceMs != null &&
        ev.ts != null &&
        ev.ts < effectiveSinceMs
      ) {
        continue;
      }
      if (
        effectiveUntilMs != null &&
        ev.ts != null &&
        ev.ts > effectiveUntilMs
      ) {
        continue;
      }
      recordTs(m, ev.ts);
      m.totalCalls += 1;
      bumpTool(m, ev.tool);
      if (/ui_exec/i.test(ev.tool)) m.uiExecCalls += 1;
      if (/tool_search/i.test(ev.tool)) m.toolSearchCalls += 1;
      m.latency.toolTotalMs += ev.durationMs;
      if (ev.durationMs > m.latency.maxCallMs) {
        m.latency.maxCallMs = ev.durationMs;
      }
      if (ev.durationMs >= 1500) m.latency.slowCallsOver1500Ms += 1;
      if (ev.isError) {
        m.failedCalls += 1;
        if (/ui_exec/i.test(ev.tool)) {
          consecutiveUiExecErrors += 1;
          if (consecutiveUiExecErrors >= 2) m.wasted.loop_guard_or_retry += 1;
        }
      } else if (/ui_exec/i.test(ev.tool)) {
        consecutiveUiExecErrors = 0;
      }
    }

    let consecutiveListWindows = 0;
    let consecutiveGetWindowState = 0;
    for (const ev of daemonEvents) {
      if (
        effectiveSinceMs != null &&
        ev.ts != null &&
        ev.ts < effectiveSinceMs
      ) {
        continue;
      }
      if (
        effectiveUntilMs != null &&
        ev.ts != null &&
        ev.ts > effectiveUntilMs
      ) {
        continue;
      }
      recordTs(m, ev.ts);
      if (ev.kind === "signal") {
        classifyOutputText(m, ev.line);
        continue;
      }
      m.cuaCalls += 1;
      bumpTool(m, `cua.${ev.tool}`);
      if (!hasOuterEvents && nodeToolEvents.length === 0) {
        m.totalCalls += 1;
        if (ev.failed) m.failedCalls += 1;
        m.latency.toolTotalMs += ev.totalMs;
      }
      m.latency.driverMs += ev.driverMs;
      m.latency.focusMs += ev.focusMs;
      if (ev.totalMs > m.latency.maxCallMs) m.latency.maxCallMs = ev.totalMs;
      if (ev.totalMs >= 1500) {
        m.latency.slowCallsOver1500Ms += 1;
        if (ev.tool === "get_window_state") {
          m.wasted.ax_tree_bloat_or_timeout += 1;
        }
      }
      if (ev.focusMs > 0) m.wasted.focus_steal_or_refocus += 1;
      if (
        ev.tool === "list_windows" ||
        (ev.tool === "launch_app" && ev.failed)
      ) {
        consecutiveListWindows += 1;
        if (
          consecutiveListWindows >= 2 ||
          (ev.tool === "launch_app" && ev.failed)
        ) {
          m.wasted.redundant_window_discovery += 1;
        }
      } else {
        consecutiveListWindows = 0;
      }
      if (ev.tool === "get_window_state" && !ev.since) {
        consecutiveGetWindowState += 1;
        if (consecutiveGetWindowState >= 3) m.wasted.modal_or_coord_miss += 1;
      } else {
        consecutiveGetWindowState = 0;
      }
    }

    if (
      m.runsDetected.length > 1 &&
      !opts.runId &&
      !opts.since &&
      !opts.lastWindowMin
    ) {
      m.notes.push(
        `Detected ${m.runsDetected.length} runs in node-services.log; pass --run-id <id> or --since/--last-window to isolate a single scenario run.`,
      );
    }

    return finalizeMetrics(m);
  } finally {
    for (const dir of cleanupDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function fmtSec(ms) {
  if (!ms || ms <= 0) return "0.0s";
  return `${(ms / 1000).toFixed(1)}s`;
}

function sumWasted(m) {
  return Object.values(m.wasted).reduce((a, b) => a + b, 0);
}

export function diagnoseBottlenecks(codex, linger) {
  const findings = [];
  const target = linger || codex;
  if (!target) return findings;

  const w = target.wasted;
  const candidates = [
    {
      score: w.zero_action_ui_exec * 10,
      title: "Small-model zero-action ui_exec misinvocation",
      detail: `${w.zero_action_ui_exec} zero-action ui_exec signals detected; verify deferred computer MCP (tool_search) + artifact skill guidance.`,
    },
    {
      score: w.loop_guard_or_retry * 9,
      title: "Consecutive tool failure / retry loop",
      detail: `${w.loop_guard_or_retry} repeated-failure loops detected; inspect failing script error_code and escalation handling.`,
    },
    {
      score: w.redundant_window_discovery * 7,
      title: "Redundant list_windows / failed launch_app discovery",
      detail: `${w.redundant_window_discovery} redundant discovery calls; prefer ui.app(nameOrBundle) handle so PID & modals stay cached.`,
    },
    {
      score: w.ax_tree_bloat_or_timeout * 8,
      title: "AX tree bloat or slow get_window_state (>1.5s)",
      detail: `${w.ax_tree_bloat_or_timeout} slow/bloated AX reads (NSImage dumps=${target.payloads.nsImageDumps}, slow calls=${target.latency.slowCallsOver1500Ms}); prefer .screenshot() for pure polling and same-turn since='latest'.`,
    },
    {
      score:
        w.focus_steal_or_refocus * 7 + (target.latency.focusMs > 500 ? 5 : 0),
      title: "Foreground focus switching / stealing overhead",
      detail: `focus_ms=${fmtSec(target.latency.focusMs)}, focus signals=${w.focus_steal_or_refocus}; verify background delivery & focus restore guard.`,
    },
    {
      score: w.permission_or_connect_spam * 8,
      title: "Unnecessary macOS permission or Connect Chrome friction",
      detail: `${w.permission_or_connect_spam} permission/connect interruptions; ensure browser tasks never trigger macOS permission prompts.`,
    },
    {
      score: w.modal_or_coord_miss * 6,
      title: "Modal dialog tracking or repeated full-window polling",
      detail: `${w.modal_or_coord_miss} modal/polling misses; verify structured _meta.modal_window_ids and 1:1 Retina logical coordinate scaling.`,
    },
  ];

  if (codex && linger) {
    if (
      linger.totalCalls > codex.totalCalls * 1.4 &&
      linger.totalCalls - codex.totalCalls >= 3
    ) {
      candidates.push({
        score: (linger.totalCalls - codex.totalCalls) * 3,
        title: `Turn-count inflation vs Codex (+${linger.totalCalls - codex.totalCalls} calls)`,
        detail: `Linger took ${linger.totalCalls} calls vs Codex ${codex.totalCalls}; batch multi-step clicks/keys inside a single ui_exec script.`,
      });
    }
    if (
      linger.wallMs > codex.wallMs * 1.4 &&
      linger.wallMs - codex.wallMs >= 10_000
    ) {
      candidates.push({
        score: Math.round((linger.wallMs - codex.wallMs) / 5000) * 2,
        title: `Wall-clock gap vs Codex (+${fmtSec(linger.wallMs - codex.wallMs)})`,
        detail: `Linger wall=${fmtSec(linger.wallMs)} (driver=${fmtSec(linger.latency.driverMs)}, focus=${fmtSec(linger.latency.focusMs)}) vs Codex wall=${fmtSec(codex.wallMs)}.`,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    if (c.score > 0 && findings.length < 2) findings.push(c);
  }
  if (findings.length === 0) {
    findings.push({
      score: 0,
      title: "No structural bottleneck flagged in this trace",
      detail:
        "Zero major wasted-turn anomalies detected; inspect raw tool timeline if subtle UI accuracy issues remain.",
    });
  }
  return findings;
}

function topToolsSummary(m) {
  const entries = Object.entries(m.toolCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  if (entries.length === 0) return "-";
  return entries.map(([k, v]) => `\`${k}\`x${v}`).join(", ");
}

export function renderTraceDiffMarkdown(codex, linger, opts = {}) {
  const lines = [];
  const header = opts.scenario
    ? `# CUA Trace-Diff Scorecard - ${opts.scenario}`
    : `# CUA Trace-Diff Scorecard`;
  lines.push(header, "");
  if (codex) lines.push(`- **Codex trace**: \`${codex.path}\``);
  if (linger) lines.push(`- **Linger trace**: \`${linger.path}\``);
  const effModel = opts.model || linger?.model || codex?.model || "";
  const effEffort = opts.effort || linger?.effort || codex?.effort || "";
  if (effModel || effEffort) {
    lines.push(
      `- **Model / Effort**: \`${effModel || "unknown"}\` / \`${effEffort || "unknown"}\``,
    );
  }
  if (codex?.model || linger?.model) {
    const parts = [];
    if (codex?.model)
      parts.push(`Codex=\`${codex.model}@${codex.effort || "?"}\``);
    if (linger?.model) {
      parts.push(`Linger=\`${linger.model}@${linger.effort || "?"}\``);
    }
    lines.push(`- **Observed in rollout**: ${parts.join(", ")}`);
  }
  if (opts.platform) lines.push(`- **Platform**: \`${opts.platform}\``);
  if (opts.runId) lines.push(`- **Run ID filter**: \`${opts.runId}\``);
  if (opts.since || opts.until) {
    lines.push(
      `- **Time slice**: \`${opts.since || "*"}\` -> \`${opts.until || "*"}\``,
    );
  }
  lines.push("");

  const cols =
    codex && linger
      ? ["Metric", "Codex", "Linger", "Delta (Linger - Codex)"]
      : codex
        ? ["Metric", "Codex"]
        : ["Metric", "Linger"];

  lines.push(`| ${cols.join(" | ")} |`);
  lines.push(`| ${cols.map(() => "---").join(" | ")} |`);

  const row = (label, cVal, lVal, delta = "") => {
    if (codex && linger) {
      lines.push(`| ${label} | ${cVal} | ${lVal} | ${delta} |`);
    } else if (codex) {
      lines.push(`| ${label} | ${cVal} |`);
    } else {
      lines.push(`| ${label} | ${lVal} |`);
    }
  };

  row(
    "Total tool calls",
    codex ? String(codex.totalCalls) : "-",
    linger ? String(linger.totalCalls) : "-",
    codex && linger
      ? `${linger.totalCalls - codex.totalCalls >= 0 ? "+" : ""}${linger.totalCalls - codex.totalCalls}`
      : "",
  );
  row(
    "ui_exec / CUA driver / tool_search",
    codex
      ? `${codex.uiExecCalls} / ${codex.cuaCalls} / ${codex.toolSearchCalls}`
      : "-",
    linger
      ? `${linger.uiExecCalls} / ${linger.cuaCalls} / ${linger.toolSearchCalls}`
      : "-",
    "",
  );
  row(
    "Wall-clock time",
    codex ? fmtSec(codex.wallMs) : "-",
    linger ? fmtSec(linger.wallMs) : "-",
    codex && linger
      ? `${linger.wallMs - codex.wallMs >= 0 ? "+" : "-"}${fmtSec(Math.abs(linger.wallMs - codex.wallMs))}`
      : "",
  );
  row(
    "Tool / Driver / Focus time",
    codex
      ? `${fmtSec(codex.latency.toolTotalMs)} / ${fmtSec(codex.latency.driverMs)} / ${fmtSec(codex.latency.focusMs)}`
      : "-",
    linger
      ? `${fmtSec(linger.latency.toolTotalMs)} / ${fmtSec(linger.latency.driverMs)} / ${fmtSec(linger.latency.focusMs)}`
      : "-",
    "",
  );
  row(
    "Est. LLM + overhead time",
    codex ? fmtSec(codex.latency.estimatedLlmAndOverheadMs) : "-",
    linger ? fmtSec(linger.latency.estimatedLlmAndOverheadMs) : "-",
    "",
  );
  row(
    "Failed calls / First-try hit rate",
    codex
      ? `${codex.failedCalls} (${codex.firstTrySuccessRatePct ?? "-"}%)`
      : "-",
    linger
      ? `${linger.failedCalls} (${linger.firstTrySuccessRatePct ?? "-"}%)`
      : "-",
    "",
  );
  row(
    "Slow calls (>=1.5s) / Max call",
    codex
      ? `${codex.latency.slowCallsOver1500Ms} (${fmtSec(codex.latency.maxCallMs)})`
      : "-",
    linger
      ? `${linger.latency.slowCallsOver1500Ms} (${fmtSec(linger.latency.maxCallMs)})`
      : "-",
    "",
  );
  row(
    "Total wasted-turn signals",
    codex ? String(sumWasted(codex)) : "-",
    linger ? String(sumWasted(linger)) : "-",
    codex && linger
      ? `${sumWasted(linger) - sumWasted(codex) >= 0 ? "+" : ""}${sumWasted(linger) - sumWasted(codex)}`
      : "",
  );
  row(
    "Tokens (in / cached / out)",
    codex?.tokens.available
      ? `${codex.tokens.input} / ${codex.tokens.cachedInput} / ${codex.tokens.output}`
      : "n/a",
    linger?.tokens.available
      ? `${linger.tokens.input} / ${linger.tokens.cachedInput} / ${linger.tokens.output}`
      : "n/a",
    "",
  );
  row(
    "Top tools",
    codex ? topToolsSummary(codex) : "-",
    linger ? topToolsSummary(linger) : "-",
    "",
  );

  lines.push("", "## Wasted-Turn Taxonomy", "");
  lines.push(
    codex && linger ? "| Category | Codex | Linger |" : "| Category | Count |",
  );
  lines.push(codex && linger ? "| --- | --- | --- |" : "| --- | --- |");
  for (const key of Object.keys(makeEmptyMetrics("", "").wasted)) {
    const cVal = codex ? codex.wasted[key] : 0;
    const lVal = linger ? linger.wasted[key] : 0;
    if (codex && linger) lines.push(`| \`${key}\` | ${cVal} | ${lVal} |`);
    else lines.push(`| \`${key}\` | ${codex ? cVal : lVal} |`);
  }

  const findings = diagnoseBottlenecks(codex, linger);
  lines.push("", "## Top 1-2 Bottlenecks to Fix Next", "");
  findings.forEach((f, idx) => {
    lines.push(`${idx + 1}. **${f.title}** - ${f.detail}`);
  });

  const allNotes = [...(codex?.notes || []), ...(linger?.notes || [])];
  if (allNotes.length > 0) {
    lines.push("", "## Notes", "");
    for (const n of allNotes) lines.push(`- ${n}`);
  }
  lines.push("");
  return lines.join("\n");
}

function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  const codex = opts.codex
    ? parseCodexJsonl(path.resolve(opts.codex), opts)
    : null;
  const linger = opts.linger
    ? parseLingerTrace(path.resolve(opts.linger), opts)
    : null;

  const bottlenecks = diagnoseBottlenecks(codex, linger);
  if (opts.json) {
    const out = JSON.stringify(
      {
        scenario: opts.scenario || null,
        model: opts.model || linger?.model || codex?.model || null,
        effort: opts.effort || linger?.effort || codex?.effort || null,
        platform: opts.platform || null,
        codex,
        linger,
        bottlenecks,
      },
      null,
      2,
    );
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, out + "\n", "utf8");
    }
    process.stdout.write(out + "\n");
    return;
  }

  const md = renderTraceDiffMarkdown(codex, linger, opts);
  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, md, "utf8");
  }
  process.stdout.write(md);
}

if (isDirectEntry(import.meta.url)) {
  try {
    runCli();
  } catch (err) {
    process.stderr.write(
      `trace_diff error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
