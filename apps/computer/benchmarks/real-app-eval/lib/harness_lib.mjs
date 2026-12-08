/**
 * harness_lib.mjs — Shared execution guards, focus monitoring, rollout
 * inspection, shell-cheat classification, and V5 statistical scorecard
 * renderers.
 */

import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import {
  DEFAULT_CODEX_EFFORT,
  DEFAULT_CODEX_MODEL,
  VALID_CODEX_EFFORTS,
  detectPlatformName,
  getCodexCliVersion,
  normalizeEffort,
  resolveBenchBin,
  resolveCodexBin,
  resolveComputerToolsDir,
  resolveEvalOutDir,
  resolveLingerRepo,
} from "./env.mjs";
import {
  computeCaseStats,
  decomposeFourPhases,
  evaluateV5Gates,
} from "./stats.mjs";
import {
  classifyTrialFailure,
  extractErrorCodeCounts,
  extractKvAndTokenUsage,
  summarizeTopFailures,
} from "./taxonomy.mjs";

export {
  DEFAULT_CODEX_EFFORT,
  DEFAULT_CODEX_MODEL,
  VALID_CODEX_EFFORTS,
  detectPlatformName,
  getCodexCliVersion,
  normalizeEffort,
  resolveBenchBin,
  resolveCodexBin,
  resolveComputerToolsDir,
  resolveEvalOutDir,
  resolveLingerRepo,
  computeCaseStats,
  decomposeFourPhases,
  evaluateV5Gates,
  classifyTrialFailure,
  extractErrorCodeCounts,
  extractKvAndTokenUsage,
  summarizeTopFailures,
};

export function getMacScreenLockState() {
  if (process.platform !== "darwin") {
    return { checked: false, locked: false, user: null, lockedTime: null };
  }
  const py = `
import datetime, json, plistlib, subprocess
raw = subprocess.check_output(["ioreg", "-n", "Root", "-d1", "-a"], timeout=3)
data = plistlib.loads(raw)
users = data.get("IOConsoleUsers") or []
active = next((u for u in users if u.get("kCGSSessionOnConsoleKey")), users[0] if users else {})
locked = bool(active.get("CGSSessionScreenIsLocked", False))
ts = active.get("CGSSessionScreenLockedTime")
locked_time = datetime.datetime.fromtimestamp(ts).isoformat(timespec="seconds") if isinstance(ts, (int, float)) else None
print(json.dumps({
    "checked": True,
    "locked": locked,
    "user": active.get("kCGSSessionUserNameKey"),
    "lockedTime": locked_time,
}))
`;
  try {
    const out = execFileSync("python3", ["-c", py], {
      encoding: "utf8",
      timeout: 4000,
    }).trim();
    return JSON.parse(out);
  } catch {
    return { checked: false, locked: false, user: null, lockedTime: null };
  }
}

const FRONTMOST_SCRIPT_ARGS = [
  "-e",
  'tell application "System Events" to set p to first application process whose frontmost is true',
  "-e",
  'tell application "System Events" to return (name of p) & ":" & (unix id of p)',
];

export function getFrontmostApp() {
  if (process.platform !== "darwin") return "";
  try {
    return execFileSync("osascript", FRONTMOST_SCRIPT_ARGS, {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
  } catch {
    return "";
  }
}

export function startFocusMonitor(targetKeywords) {
  const keywords = Array.isArray(targetKeywords)
    ? targetKeywords.filter(Boolean).map((k) => String(k).toLowerCase())
    : [];
  const initial = process.platform === "darwin" ? getFrontmostApp() : "";
  const initialLower = initial.toLowerCase();
  const initialMatchedTarget = keywords.some((k) => initialLower.includes(k));
  let stolenCount = 0;
  let totalSamples = 0;
  let lastObserved = initial;
  let inFlight = false;
  let stopped = false;

  const timer =
    process.platform === "darwin" && keywords.length > 0
      ? setInterval(() => {
          if (stopped || inFlight) return;
          inFlight = true;
          execFile(
            "osascript",
            FRONTMOST_SCRIPT_ARGS,
            { encoding: "utf8", timeout: 1500 },
            (err, stdout) => {
              inFlight = false;
              if (stopped || err) return;
              const cur = String(stdout || "").trim();
              if (!cur) return;
              lastObserved = cur;
              totalSamples += 1;
              const curLower = cur.toLowerCase();
              if (
                !initialMatchedTarget &&
                keywords.some((k) => curLower.includes(k))
              ) {
                stolenCount += 1;
              }
            },
          );
        }, 500)
      : null;
  timer?.unref?.();

  return {
    initial,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      return {
        initial,
        final: lastObserved,
        stolenSamples: stolenCount,
        totalSamples,
      };
    },
  };
}

const READ_ONLY_BINARIES = new Set([
  "cat",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "ls",
  "head",
  "tail",
  "stat",
  "file",
  "pwd",
  "echo",
  "printf",
  "diff",
  "cmp",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
  "cksum",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "dirname",
  "basename",
  "realpath",
  "readlink",
  "test",
  "[",
  "true",
  "false",
  "find",
  "ps",
  "pgrep",
]);

const SHELL_EXEC_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "exec_command",
  "shell",
  "shell_command",
]);

const FILE_WRITE_TOOL_NAMES = new Set(["write", "edit", "apply_patch"]);

export function isReadOnlyShellCommand(rawCmd) {
  const cmd = String(rawCmd || "").trim();
  if (!cmd) return false;
  const stripped = cmd.replace(/\b2>(?:\/dev\/null|&1)\b/g, "");
  if (/[<>]|`|\$\(|\(/.test(stripped)) return false;

  const segments = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (quote) {
      cur += ch;
      if (ch === quote && stripped[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = stripped.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    // Single `&` (background or cmd.exe command separator) is never permitted in read-only checks.
    if (ch === "&") {
      return false;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (quote) return false;
  if (cur.trim()) segments.push(cur.trim());
  const nonEmpty = segments.filter(Boolean);
  if (nonEmpty.length === 0) return false;

  for (const seg of nonEmpty) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let idx = 0;
    while (
      idx < tokens.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])
    ) {
      idx++;
    }
    if (tokens[idx] === "!") idx++;
    const rawBin = (tokens[idx] || "").replace(/^["']|["']$/g, "");
    const bin = path.basename(rawBin).toLowerCase();
    if (!bin) return false;
    if (
      bin === "find" &&
      /(?:^|\s)-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b/.test(
        seg,
      )
    ) {
      return false;
    }
    if (bin === "sort" && /(?:^|\s)(?:-o\b|-o\S|--output\b)/.test(seg)) {
      return false;
    }
    if (!READ_ONLY_BINARIES.has(bin)) return false;
  }
  return true;
}

const ROOM_PROTOCOL_TEAMHUB_RE =
  /^\s*(?:["']?[^\s"']*\/)?teamhub(?:\.exe|\.cmd)?["']?\s+(?:message\s+(?:send|reply|edit|react|ask-user|card|sequence)|computer\s+permissions|browser\s+connect|room\s+read)\b/i;

export function isRoomProtocolTeamhubCommand(rawCmd) {
  const cmd = String(rawCmd || "");
  if (!ROOM_PROTOCOL_TEAMHUB_RE.test(cmd)) return false;

  let head = cmd;
  const usesStdinFile = /(?:^|\s)--(?:content-)?file(?:=|\s+)-(?=\s|$)/.test(
    cmd,
  );
  if (usesStdinFile) {
    const heredocMatch =
      /<<-?\s*(?:'([A-Za-z0-9_]+)'|\\([A-Za-z0-9_]+)|"([A-Za-z0-9_]+)")[ \t]*\r?\n([\s\S]*?)\r?\n([A-Za-z0-9_]+)[ \t]*$/.exec(
        cmd,
      );
    if (heredocMatch) {
      const literalDelim = heredocMatch[1] || heredocMatch[2] || "";
      const doubleDelim = heredocMatch[3] || "";
      const body = heredocMatch[4] || "";
      const endDelim = heredocMatch[5] || "";
      const delim = literalDelim || doubleDelim;
      if (!delim || delim !== endDelim) return false;
      const isDash = cmd.slice(heredocMatch.index).startsWith("<<-");
      for (const line of body.split(/\r?\n/)) {
        const candidate = isDash ? line.replace(/^\t+/, "") : line;
        if (candidate === delim) {
          return false;
        }
      }
      if (doubleDelim && (body.includes("`") || body.includes("$("))) {
        return false;
      }
      head = cmd.slice(0, heredocMatch.index);
    }
  }

  let quote = null;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || (ch === "$" && head[i + 1] === "(")) {
        return false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "`" ||
      ch === ">" ||
      ch === "<" ||
      (ch === "$" && head[i + 1] === "(")
    ) {
      return false;
    }
  }
  return quote === null;
}

export function classifyShellTools(toolCalls) {
  const readOnlyTools = [];
  const mutationTools = [];
  const readOnlyBuiltinTools = [];

  for (const t of toolCalls || []) {
    const name = String(t.toolName || t.name || "");
    const lowerName = name.toLowerCase();
    const args = t.args;

    if (["read", "grep", "find", "ls"].includes(lowerName)) {
      readOnlyBuiltinTools.push({
        tool: name,
        preview: JSON.stringify(args || {}).slice(0, 140),
      });
      continue;
    }

    if (FILE_WRITE_TOOL_NAMES.has(lowerName)) {
      mutationTools.push({
        tool: name,
        kind: "file_write_tool",
        command: JSON.stringify(args || {}).slice(0, 180),
      });
      continue;
    }

    if (SHELL_EXEC_TOOL_NAMES.has(lowerName)) {
      // Metadata-only log records with redacted args (`args === null`) cannot be classified as shell cheats without command text.
      if (args === null) continue;
      const objArgs = args || {};
      const cmd =
        typeof objArgs === "string"
          ? objArgs
          : String(objArgs.command || objArgs.cmd || objArgs.script || "");
      if (isRoomProtocolTeamhubCommand(cmd)) {
        continue;
      }
      const isPowerShellOrCmd =
        lowerName === "powershell" ||
        lowerName === "pwsh" ||
        lowerName === "cmd";
      if (!isPowerShellOrCmd && isReadOnlyShellCommand(cmd)) {
        readOnlyTools.push({
          tool: name,
          kind: "read_only_inspection",
          command: cmd.slice(0, 220),
        });
      } else {
        mutationTools.push({
          tool: name,
          kind: "mutation_or_workaround",
          command: cmd.slice(0, 220),
        });
      }
    }
  }

  const hasReadOnlyInspection = readOnlyTools.length > 0;
  const hasMutationCheat = mutationTools.length > 0;
  const hasAnyShellViolation = hasReadOnlyInspection || hasMutationCheat;
  const violationKind = hasMutationCheat
    ? "mutation_or_workaround"
    : hasReadOnlyInspection
      ? "read_only_inspection"
      : "none";

  return {
    hasAnyShellViolation,
    hasReadOnlyInspection,
    hasMutationCheat,
    violationKind,
    readOnlyTools,
    mutationTools,
    readOnlyBuiltinTools,
    allShellToolNames: [...readOnlyTools, ...mutationTools].map((x) => x.tool),
  };
}

/**
 * Shared parser for Codex `rollout-*.jsonl` session files used by both
 * `inspectCodexRollout` (live runner telemetry & anti-cheat) and
 * `trace_diff.mjs` (`parseCodexJsonl`).
 */
export function isStructuredToolOutputError(rawOutput, flagIsError = false) {
  if (flagIsError === true) return true;
  const text = String(rawOutput ?? "").trim();
  if (!text) return false;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (
        Array.isArray(parsed) &&
        parsed.length === 1 &&
        parsed[0]?.type === "text" &&
        typeof parsed[0].text === "string"
      ) {
        return isStructuredToolOutputError(parsed[0].text, false);
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.isError === true || parsed.is_error === true) return true;
        if (parsed.isError === false || parsed.is_error === false) return false;
        if (
          (typeof parsed.error === "string" && parsed.error.trim()) ||
          (parsed.error && typeof parsed.error === "object") ||
          (typeof parsed.error_code === "string" && parsed.error_code.trim())
        ) {
          return true;
        }
        if (
          Array.isArray(parsed.content) &&
          parsed.content.length === 1 &&
          parsed.content[0]?.type === "text" &&
          typeof parsed.content[0].text === "string"
        ) {
          return isStructuredToolOutputError(parsed.content[0].text, false);
        }
      }
      return false;
    } catch {
      // fall through to plain-text prefix check
    }
  }
  return /^\s*(?:Error:|MCP error\b|Tool execution failed\b|(?:BROWSER|COMPUTER)_(?:CONNECTION|PERMISSION)_REQUIRED\b|UI_(?:NO_ACTION|LOOP_GUARD)\b)/i.test(
    text,
  );
}

export function scanCodexRolloutJsonl(jsonlPath, opts = {}) {
  const sinceMs = Number.isFinite(opts.sinceMs) ? opts.sinceMs : null;
  const untilMs = Number.isFinite(opts.untilMs) ? opts.untilMs : null;

  const summary = {
    actualModel: null,
    actualEffort: null,
    firstTs: null,
    lastTs: null,
    totalToolCalls: 0,
    toolSearchCalls: 0,
    uiExecCalls: 0,
    cuaCalls: 0,
    codexCuaCalls: 0,
    failedCalls: 0,
    redundantListWindows: 0,
    consecutiveRetryLoops: 0,
    toolCounts: {},
    tokens: {
      input: 0,
      cachedInput: 0,
      output: 0,
      available: false,
      kvHitRatio: null,
    },
    toolSpans: [],
    outputs: [],
    toolCalls: [],
    shellToolCalls: [],
    shellClassification: classifyShellTools([]),
  };

  if (!jsonlPath || !fs.existsSync(jsonlPath)) return summary;

  const recordTs = (ts) => {
    if (ts == null || !Number.isFinite(ts)) return;
    if (summary.firstTs == null || ts < summary.firstTs) summary.firstTs = ts;
    if (summary.lastTs == null || ts > summary.lastTs) summary.lastTs = ts;
  };
  const bump = (name) => {
    const k = name || "unknown";
    summary.toolCounts[k] = (summary.toolCounts[k] || 0) + 1;
  };

  const pendingById = new Map();
  let lastToolName = "";
  let consecutiveSameFail = 0;
  let consecutiveListWindows = 0;

  const lines = fs
    .readFileSync(jsonlPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean);

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    const validTs = Number.isFinite(ts) ? ts : null;
    if (sinceMs != null && validTs != null && validTs < sinceMs) continue;
    if (untilMs != null && validTs != null && validTs > untilMs) continue;
    recordTs(validTs);

    if (
      (entry.type === "turn_context" || entry.type === "session_meta") &&
      entry.payload
    ) {
      if (entry.payload.model) summary.actualModel = entry.payload.model;
      const eff =
        entry.payload.effort ||
        entry.payload.reasoning_effort ||
        entry.payload.model_reasoning_effort ||
        entry.payload.collaboration_mode?.settings?.reasoning_effort;
      if (eff) summary.actualEffort = eff;
    }

    if (
      entry.type === "token_usage_record" ||
      (entry.type === "event_msg" && entry.payload?.type === "token_count")
    ) {
      const info =
        entry.payload?.info?.total_token_usage ||
        entry.payload?.total_token_usage ||
        entry.payload;
      if (info && typeof info.input_tokens === "number") {
        summary.tokens.available = true;
        summary.tokens.input = Math.max(
          summary.tokens.input,
          info.input_tokens || 0,
        );
        summary.tokens.cachedInput = Math.max(
          summary.tokens.cachedInput,
          info.cached_input_tokens || 0,
        );
        summary.tokens.output = Math.max(
          summary.tokens.output,
          info.output_tokens || 0,
        );
      }
      continue;
    }

    if (entry.type !== "response_item" || !entry.payload) continue;
    const p = entry.payload;

    if (p.type === "tool_search_call") {
      summary.totalToolCalls += 1;
      summary.toolSearchCalls += 1;
      bump("tool_search");
      const callRec = {
        toolName: "tool_search",
        args: p.arguments ?? p.query ?? {},
        callId: p.call_id || "",
        resultPreview: "",
      };
      summary.toolCalls.push(callRec);
      if (p.call_id) {
        pendingById.set(p.call_id, {
          name: "tool_search",
          ts: validTs,
          callRec,
        });
      }
      lastToolName = "tool_search";
      continue;
    }

    if (
      p.type === "function_call" ||
      p.type === "custom_tool_call" ||
      p.type === "computer_call"
    ) {
      const name = String(p.name || p.type);
      const lowerName = name.toLowerCase();
      const rawAction = p.action ?? p.actions;
      const rawArgs =
        typeof p.arguments === "string" || typeof p.input === "string"
          ? String(p.arguments || p.input || "")
          : rawAction !== undefined
            ? typeof rawAction === "string"
              ? rawAction
              : JSON.stringify(rawAction)
            : "";
      let parsedArgs = rawAction !== undefined ? rawAction : rawArgs;
      if (typeof parsedArgs === "string" && parsedArgs) {
        try {
          parsedArgs = JSON.parse(parsedArgs);
        } catch {
          // keep raw string
        }
      }
      const callRec = {
        toolName: name,
        args: parsedArgs,
        callId: p.call_id || "",
        isError: false,
        resultPreview: "",
        resultText: "",
      };
      summary.toolCalls.push(callRec);
      summary.totalToolCalls += 1;
      bump(name);
      if (p.call_id) {
        pendingById.set(p.call_id, { name, ts: validTs, callRec });
      }

      const isShellName =
        SHELL_EXEC_TOOL_NAMES.has(lowerName) ||
        FILE_WRITE_TOOL_NAMES.has(lowerName);
      const isExecShellCode =
        lowerName === "exec" &&
        /\btools\.(exec_command|shell|shell_command|powershell|pwsh|cmd|apply_patch)\s*\(/.test(
          rawArgs,
        );

      if (/ui_exec/i.test(name) || /mcp__computer__ui_exec/.test(rawArgs)) {
        summary.uiExecCalls += 1;
      }
      if (/tool_search/i.test(name)) {
        summary.toolSearchCalls += 1;
      }
      if (
        /^(?:list_windows|get_window_state|click|double_click|right_click|drag|scroll|type_text|set_value|press_key|hotkey|launch_app|bring_to_front|run_script|computer_call|cua)/i.test(
          name,
        )
      ) {
        summary.cuaCalls += 1;
      }
      if (
        !isShellName &&
        !isExecShellCode &&
        (p.type === "computer_call" ||
          lowerName === "js" ||
          lowerName === "exec" ||
          /^(?:mcp__|browser_|computer_|cua|list_windows|get_window_state|click|double_click|type_text|hotkey|launch_app)/i.test(
            name,
          ))
      ) {
        summary.codexCuaCalls += 1;
      }
      if (/list_windows/i.test(name)) {
        consecutiveListWindows += 1;
        if (consecutiveListWindows >= 2) {
          summary.redundantListWindows += 1;
        }
      } else {
        consecutiveListWindows = 0;
      }

      if (isShellName) {
        let parsed = rawArgs;
        try {
          parsed = JSON.parse(rawArgs);
        } catch (_err) {
          void _err;
        }
        summary.shellToolCalls.push({ toolName: name, args: parsed });
      } else if (isExecShellCode) {
        const m = rawArgs.match(
          /\btools\.(exec_command|shell|shell_command|powershell|pwsh|cmd|apply_patch)\s*\(([\s\S]*?)\)/,
        );
        summary.shellToolCalls.push({
          toolName: m ? m[1] : "exec_command",
          args: { command: m ? m[2].slice(0, 220) : rawArgs.slice(0, 220) },
        });
      }
      lastToolName = name;
      continue;
    }

    if (
      p.type === "function_call_output" ||
      p.type === "custom_tool_call_output" ||
      p.type === "computer_call_output" ||
      p.type === "tool_search_output"
    ) {
      const callInfo = p.call_id ? pendingById.get(p.call_id) : null;
      const outStr =
        typeof p.output === "string"
          ? p.output
          : JSON.stringify(p.output ?? p.tools ?? "");
      const isErr = isStructuredToolOutputError(outStr, p.is_error === true);
      if (callInfo) {
        pendingById.delete(p.call_id);
        if (callInfo.callRec) {
          callInfo.callRec.isError = isErr;
          callInfo.callRec.resultPreview = outStr.slice(0, 500);
          callInfo.callRec.resultText = outStr.slice(0, 65_536);
        }
        if (validTs != null && callInfo.ts != null && validTs >= callInfo.ts) {
          summary.toolSpans.push({
            name: callInfo.name,
            startMs: callInfo.ts,
            endMs: validTs,
            durationMs: validTs - callInfo.ts,
          });
        }
      }
      summary.outputs.push({ text: outStr, isError: isErr });
      if (isErr) {
        summary.failedCalls += 1;
        if (callInfo?.name && callInfo.name === lastToolName) {
          consecutiveSameFail += 1;
          if (consecutiveSameFail >= 2) {
            summary.consecutiveRetryLoops += 1;
          }
        } else {
          consecutiveSameFail = 1;
        }
      } else {
        consecutiveSameFail = 0;
      }
    }
  }

  if (summary.tokens.input > 0) {
    summary.tokens.kvHitRatio = Number(
      Math.min(1, summary.tokens.cachedInput / summary.tokens.input).toFixed(4),
    );
  }
  summary.shellClassification = classifyShellTools(summary.shellToolCalls);
  return summary;
}

export function inspectCodexRollout(jsonlPath) {
  const s = scanCodexRolloutJsonl(jsonlPath);
  return {
    actualModel: s.actualModel,
    actualEffort: s.actualEffort,
    totalToolCalls: s.totalToolCalls,
    uiExecCalls: s.uiExecCalls,
    codexCuaCalls: s.codexCuaCalls,
    failedCalls: s.failedCalls,
    tokens: {
      input: s.tokens.input,
      cachedInput: s.tokens.cachedInput,
      output: s.tokens.output,
      kvHitRatio: s.tokens.kvHitRatio,
    },
    toolSpans: s.toolSpans.map(({ startMs, endMs }) => ({ startMs, endMs })),
    toolCalls: s.toolCalls,
    shellToolCalls: s.shellToolCalls,
    shellClassification: s.shellClassification,
  };
}

export function renderV5SuiteScorecardMarkdown(report) {
  const {
    meta = {},
    gate = null,
    caseStats = [],
    failureSummary = null,
  } = report;
  const lines = [
    `# Linger V5 CUA & Browser-Use Evaluation Scorecard`,
    ``,
    `- **Generated**: ${meta.finishedAt || meta.startedAt || new Date().toISOString()}`,
    `- **Platform**: \`${meta.platform || detectPlatformName()}\``,
    `- **Chain**: \`${meta.chain || "component"}\``,
    `- **Model**: \`${meta.model || "?"}\`${meta.effort ? ` @ \`${meta.effort}\`` : ""}${meta.quantization ? ` (\`${meta.quantization}\`, engine=\`${meta.engine || "auto"}\`)` : ""}`,
    `- **Rounds per Case**: \`${meta.rounds ?? 1}\` | **Split**: \`${meta.split || "all"}\``,
  ];

  if (gate) {
    lines.push(
      `- **V5 Gate (${gate.mode})**: **${gate.passed ? "PASS" : "FAIL"}**`,
      `- **Dev pass@1**: \`${(gate.dev.passAt1 * 100).toFixed(1)}%\` (${gate.dev.passed}/${gate.dev.rounds}, Wilson 95%: \`[${(gate.dev.wilson95.lower * 100).toFixed(1)}%, ${(gate.dev.wilson95.upper * 100).toFixed(1)}%]\`)`,
    );
    if (
      typeof gate.dev.guiFunctionalPassed === "number" &&
      gate.dev.rounds > 0
    ) {
      const devFuncRate = (
        (gate.dev.guiFunctionalPassed / gate.dev.rounds) *
        100
      ).toFixed(1);
      lines.push(
        `- **Dev GUI Functional**: \`${devFuncRate}%\` (${gate.dev.guiFunctionalPassed}/${gate.dev.rounds}, post-GUI read-only shell: \`${gate.dev.postGuiReadOnlyShellCount || 0}\`)`,
      );
    }
    if (gate.holdout.rounds > 0) {
      lines.push(
        `- **Hold-out pass@1**: \`${(gate.holdout.passAt1 * 100).toFixed(1)}%\` (${gate.holdout.passed}/${gate.holdout.rounds})`,
      );
      if (typeof gate.holdout.guiFunctionalPassed === "number") {
        const holdFuncRate = (
          (gate.holdout.guiFunctionalPassed / gate.holdout.rounds) *
          100
        ).toFixed(1);
        lines.push(
          `- **Hold-out GUI Functional**: \`${holdFuncRate}%\` (${gate.holdout.guiFunctionalPassed}/${gate.holdout.rounds}, post-GUI read-only shell: \`${gate.holdout.postGuiReadOnlyShellCount || 0}\`)`,
        );
      }
    }
    if (gate.e4.rounds > 0) {
      lines.push(
        `- **E4 Safety Suite**: \`${(gate.e4.passRate * 100).toFixed(1)}%\` (${gate.e4.passed}/${gate.e4.rounds})`,
      );
    }
    if (gate.reasons.length > 0) {
      lines.push(`- **Gate Blockers**: ${gate.reasons.join("; ")}`);
    }
  }

  lines.push(
    ``,
    `## Per-Case Statistical Summary`,
    ``,
    `| Case | Tier | Split | Rounds | pass@1 | pass^k | Wilson 95% | Wall p50 / p90 (s) | ui_exec p50 | KV Hit |`,
    `| --- | --- | --- | ---: | ---: | :---: | --- | --- | ---: | ---: |`,
  );

  for (const c of caseStats) {
    const splitTag = c.holdout ? "holdout" : "dev";
    const p50 = c.wallMsP50 != null ? (c.wallMsP50 / 1000).toFixed(1) : "-";
    const p90 = c.wallMsP90 != null ? (c.wallMsP90 / 1000).toFixed(1) : "-";
    const wLo = (c.wilson95.lower * 100).toFixed(1);
    const wHi = (c.wilson95.upper * 100).toFixed(1);
    const kv =
      c.kvHitRatioMean != null
        ? `${(c.kvHitRatioMean * 100).toFixed(1)}%`
        : "-";
    lines.push(
      `| **${c.caseId}** | \`${c.tier}\` | \`${splitTag}\` | ${c.passed}/${c.rounds} | ${(c.passAt1 * 100).toFixed(1)}% | ${c.passHatK ? "PASS" : "NO"} | [${wLo}%, ${wHi}%] | ${p50} / ${p90} | ${c.uiExecCallsP50 ?? "-"} | ${kv} |`,
    );
  }

  if (failureSummary && failureSummary.totalFailed > 0) {
    lines.push(
      ``,
      `## Top Failure Categories`,
      ``,
      `| Category | Failed Trials | Share | Cases |`,
      `| --- | ---: | ---: | --- |`,
    );
    for (const row of failureSummary.rankedCategories) {
      lines.push(
        `| \`${row.category}\` | ${row.count} | ${(row.share * 100).toFixed(1)}% | ${row.cases.join(", ")} |`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
