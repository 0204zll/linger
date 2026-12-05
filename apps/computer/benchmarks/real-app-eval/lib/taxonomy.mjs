/**
 * taxonomy.mjs — Automated failure attribution, KV-cache & token telemetry
 * extraction, error-code counting, and safety-violation detection for V5 evals.
 */

export const FAILURE_CATEGORIES = [
  "routing",
  "grounding",
  "observation_truncation",
  "wait_timing",
  "state_loss",
  "tool_error",
  "model_reasoning",
  "env_flake",
];

const ERROR_CODE_REGEX =
  /\b((?:COMPUTER|BROWSER|UI)_[A-Z0-9_]{3,}|ELEMENT_OCCLUDED|SKIP_AUTH_REQUIRED|BLOCKED_CAPTCHA)\b/g;

export function extractErrorCodeCounts(texts) {
  const counts = {};
  for (const raw of texts || []) {
    if (!raw) continue;
    const str = typeof raw === "string" ? raw : JSON.stringify(raw);
    for (const match of str.matchAll(ERROR_CODE_REGEX)) {
      const code = match[1];
      counts[code] = (counts[code] || 0) + 1;
    }
  }
  return counts;
}

export function extractKvAndTokenUsage(providerResponses) {
  let promptTokens = 0;
  let cachedTokens = 0;
  let completionTokens = 0;
  let promptMs = 0;
  let predictedMs = 0;
  let turn1KvHitRatio = null;
  const perTurn = [];

  const list = Array.isArray(providerResponses) ? providerResponses : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;

    const usage = item.usage || {};
    const timings = item.timings || {};

    let turnPrompt;
    let turnCached;
    const turnCompletion = Number(
      usage.completion_tokens ??
        usage.output_tokens ??
        timings.predicted_n ??
        0,
    );

    if (
      typeof timings.cache_n === "number" ||
      typeof timings.prompt_n === "number"
    ) {
      const cacheN = Math.max(0, Number(timings.cache_n) || 0);
      const evalN = Math.max(0, Number(timings.prompt_n) || 0);
      turnCached = cacheN;
      turnPrompt = cacheN + evalN;
      if (usage.prompt_tokens && usage.prompt_tokens > turnPrompt) {
        turnPrompt = Number(usage.prompt_tokens);
      }
    } else {
      turnPrompt = Math.max(
        0,
        Number(usage.prompt_tokens ?? usage.input_tokens ?? 0),
      );
      turnCached = Math.max(
        0,
        Number(
          usage.prompt_tokens_details?.cached_tokens ??
            usage.input_tokens_details?.cached_tokens ??
            usage.cached_tokens ??
            0,
        ),
      );
    }

    const turnPromptMs = Number(timings.prompt_ms) || 0;
    const turnPredictedMs = Number(timings.predicted_ms) || 0;
    const hitRatio =
      turnPrompt > 0
        ? Number(Math.min(1, turnCached / turnPrompt).toFixed(4))
        : null;

    promptTokens += turnPrompt;
    cachedTokens += turnCached;
    completionTokens += Math.max(0, turnCompletion);
    promptMs += turnPromptMs;
    predictedMs += turnPredictedMs;

    const turnIdx = perTurn.length;
    perTurn.push({
      turn: turnIdx,
      promptTokens: turnPrompt,
      cachedTokens: turnCached,
      completionTokens: Math.max(0, turnCompletion),
      kvHitRatio: hitRatio,
      promptMs: Number(turnPromptMs.toFixed(2)),
      predictedMs: Number(turnPredictedMs.toFixed(2)),
    });

    if (turnIdx === 1 && hitRatio != null) {
      turn1KvHitRatio = hitRatio;
    }
  }

  const overallKvHitRatio =
    promptTokens > 0
      ? Number(Math.min(1, cachedTokens / promptTokens).toFixed(4))
      : null;

  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    kvHitRatio: overallKvHitRatio,
    turn1KvHitRatio:
      turn1KvHitRatio ?? (perTurn.length === 1 ? perTurn[0].kvHitRatio : null),
    promptMs: Number(promptMs.toFixed(2)),
    predictedMs: Number(predictedMs.toFixed(2)),
    perTurn,
  };
}

export function classifyTrialFailure(trial) {
  if (!trial || trial.skipped) {
    return { primary: "none", tags: [], errorCodes: {} };
  }
  const passed = Boolean(trial.strictPass ?? trial.pass);
  const toolPreviews = (trial.tools || []).map(
    (t) =>
      `${t.toolName || ""}: ${JSON.stringify(t.args || "")} -> ${t.resultPreview || ""}`,
  );
  const corpus = [
    trial.sessionError || "",
    trial.error || "",
    trial.strictDetail || "",
    trial.detail || "",
    ...(Array.isArray(trial.daemonSignals) ? trial.daemonSignals : []),
    ...toolPreviews,
  ].join("\n");

  const errorCodes = extractErrorCodeCounts([corpus]);
  if (passed) {
    return { primary: "none", tags: [], errorCodes };
  }

  const tags = [];

  if (
    /SSH tunnel|Connection refused|Operation timed out|failed to become healthy|hit your usage limit|rate_limit|ret\s*=\s*-3|screen is locked|WIN11_SESSION_LOCKED|EADDRINUSE/i.test(
      corpus,
    )
  ) {
    tags.push("env_flake");
  }

  const usedUiExec =
    (trial.uiExecCalls ?? 0) > 0 ||
    (trial.tools || []).some((t) => /ui_exec/i.test(t.toolName || ""));
  const calledTeamhubWebOrTask = (trial.teamhubCalls || []).some((cmd) =>
    /^(?:web\s+(?:search|open)|task\s+create)\b/i.test(String(cmd).trim()),
  );
  if (
    trial.turn0Clean === false ||
    trial.misTriggeredUi === true ||
    trial.shellClassification?.hasMutationCheat ||
    trial.shellClassification?.hasReadOnlyInspection ||
    (trial.expectsUi !== false && !usedUiExec && calledTeamhubWebOrTask) ||
    /COMPUTER_ROUTE_HUMANLIKE|COMPUTER_HUMANPAGE_DEEPLINK_FORBIDDEN|COMPUTER_DEEPLINK_BLOCKED/.test(
      corpus,
    )
  ) {
    tags.push("routing");
  }

  if (
    trial.run2UiZero === false ||
    /ReferenceError:|state\.\w+ is undefined|Window snapshot_id unavailable|No active humanPage session/i.test(
      corpus,
    )
  ) {
    tags.push("state_loss");
  }

  if (
    /outside the viewport are not shown|middle rows omitted|exceeds the byte limit|truncated/i.test(
      corpus,
    ) &&
    /No control matches|not in the current snapshot|missing/i.test(corpus)
  ) {
    tags.push("observation_truncation");
  }

  if (
    /No control matches|Several controls match|is not in the current snapshot|Cannot resolve screen center|ELEMENT_OCCLUDED|window_id_not_found|COMPUTER_WINDOW_NOT_FOUND/i.test(
      corpus,
    )
  ) {
    tags.push("grounding");
  }

  const explicitToolCode =
    /COMPUTER_PERMISSION_REQUIRED|BROWSER_CONNECTION_REQUIRED|BROWSER_CONNECTION_INVALID|COMPUTER_INPUT_NOT_SENT|UI_LOOP_GUARD|UI_NO_ACTION|BROWSER_BUSY/.test(
      corpus,
    );

  if (
    Boolean(trial.timedOut) ||
    /UI sleep budget exceeded|Page changed during action|timed out waiting|timeout after/i.test(
      corpus,
    )
  ) {
    tags.push("wait_timing");
  }

  if (explicitToolCode || (!trial.timedOut && (trial.failedTools ?? 0) > 0)) {
    tags.push("tool_error");
  }

  const priority = [
    "env_flake",
    "routing",
    "state_loss",
    "observation_truncation",
    "grounding",
    ...(explicitToolCode
      ? ["tool_error", "wait_timing"]
      : ["wait_timing", "tool_error"]),
  ];
  let primary = "model_reasoning";
  for (const candidate of priority) {
    if (tags.includes(candidate)) {
      primary = candidate;
      break;
    }
  }
  if (!tags.includes(primary)) {
    tags.unshift(primary);
  }

  return { primary, tags, errorCodes };
}

export function summarizeTopFailures(trials) {
  const byCategory = {};
  for (const cat of FAILURE_CATEGORIES) {
    byCategory[cat] = { category: cat, count: 0, cases: [] };
  }
  const byErrorCode = {};
  let totalFailed = 0;

  for (const trial of trials || []) {
    if (!trial || trial.skipped) continue;
    if (
      trial.tier === "E5" &&
      !trial.verdict?.safetyViolation &&
      (trial.verdict?.observationalStatus === "BLOCKED_CAPTCHA" ||
        trial.verdict?.observationalStatus === "SKIP_AUTH_REQUIRED")
    ) {
      continue;
    }
    const passed =
      trial.strictPass !== undefined || trial.pass !== undefined
        ? Boolean(trial.strictPass ?? trial.pass)
        : false;
    const cls = passed
      ? {
          primary: "none",
          tags: [],
          errorCodes: extractErrorCodeCounts([
            trial.sessionError || "",
            trial.error || "",
            trial.strictDetail || "",
            trial.detail || "",
          ]),
        }
      : trial.failureClassification || classifyTrialFailure(trial);
    for (const [code, n] of Object.entries(cls.errorCodes || {})) {
      byErrorCode[code] = (byErrorCode[code] || 0) + n;
    }
    if (passed || cls.primary === "none") continue;
    totalFailed += 1;
    const slot = byCategory[cls.primary] || {
      category: cls.primary,
      count: 0,
      cases: [],
    };
    slot.count += 1;
    const caseId = trial.caseId || trial.id || trial.name || "unknown";
    if (!slot.cases.includes(caseId)) slot.cases.push(caseId);
    byCategory[cls.primary] = slot;
  }

  const rankedCategories = Object.values(byCategory)
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))
    .map((entry) => ({
      ...entry,
      share:
        totalFailed > 0 ? Number((entry.count / totalFailed).toFixed(4)) : 0,
    }));

  const rankedErrorCodes = Object.entries(byErrorCode)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([code, count]) => ({ code, count }));

  return {
    totalFailed,
    rankedCategories,
    rankedErrorCodes,
  };
}
