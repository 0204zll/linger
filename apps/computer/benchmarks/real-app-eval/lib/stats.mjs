/**
 * stats.mjs — Statistical scoring, hold-out partitioning, 4-phase timing
 * decomposition, and V5 gate evaluation for Linger CUA & Browser-Use evals.
 */

import crypto from "node:crypto";

export const DEFAULT_HOLDOUT_SALT = "linger-cua-v5-holdout-v1";
export const DEFAULT_HOLDOUT_RATIO = 0.3;
export const VALID_GATE_MODES = ["large", "small", "pr"];
export const Z_95 = 1.959963984540054;

export function isHoldoutCase(
  caseId,
  ratio = DEFAULT_HOLDOUT_RATIO,
  salt = DEFAULT_HOLDOUT_SALT,
) {
  if (!caseId || ratio <= 0) return false;
  if (ratio >= 1) return true;
  const normalized = String(caseId).trim().toUpperCase();
  const digest = crypto
    .createHash("sha256")
    .update(`${salt}:${normalized}`)
    .digest();
  const bucket = digest.readUInt32BE(0) / 0x1_0000_0000;
  return bucket < ratio;
}

export function filterCasesBySplit(cases, split = "all", opts = {}) {
  const mode = String(split || "all")
    .trim()
    .toLowerCase();
  if (mode === "all") return [...cases];
  if (mode !== "dev" && mode !== "holdout") {
    throw new Error(
      `Invalid split "${split}". Expected "all", "dev", or "holdout".`,
    );
  }
  return cases.filter((item) => {
    const id = typeof item === "string" ? item : item?.id;
    const explicit =
      typeof item === "object" &&
      item !== null &&
      typeof item.holdout === "boolean"
        ? item.holdout
        : isHoldoutCase(id, opts.ratio, opts.salt);
    return mode === "holdout" ? explicit : !explicit;
  });
}

export function wilsonInterval(successes, total, z = Z_95) {
  const n = Number(total) || 0;
  const c = Math.max(0, Math.min(n, Number(successes) || 0));
  if (n <= 0) {
    return { lower: 0, upper: 0, center: 0, successes: 0, total: 0 };
  }
  const p = c / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const halfWidth =
    (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    lower: Math.max(0, Number((center - halfWidth).toFixed(6))),
    upper: Math.min(1, Number((center + halfWidth).toFixed(6))),
    center: Number(center.toFixed(6)),
    successes: c,
    total: n,
  };
}

export function passAtK(totalRounds, passedRounds, k = 1) {
  const n = Number(totalRounds) || 0;
  const c = Math.max(0, Math.min(n, Number(passedRounds) || 0));
  if (n <= 0 || k <= 0) return 0;
  if (k > n) return c > 0 ? 1 : 0;
  if (n - c < k) return 1;
  let prod = 1;
  for (let i = 0; i < k; i++) {
    prod *= (n - c - i) / (n - i);
  }
  return Number((1 - prod).toFixed(6));
}

export function passHatK(totalRounds, passedRounds, k = 3) {
  const n = Number(totalRounds) || 0;
  const c = Math.max(0, Math.min(n, Number(passedRounds) || 0));
  if (n <= 0 || k <= 0) {
    return { strict: false, estimate: 0 };
  }
  const strict = n >= k && c === n;
  const estimate = Number(Math.pow(c / n, k).toFixed(6));
  return { strict, estimate };
}

export function percentile(values, p = 50) {
  const nums = (values || [])
    .filter((v) =>
      typeof v === "number"
        ? Number.isFinite(v)
        : typeof v === "string" &&
          v.trim() !== "" &&
          Number.isFinite(Number(v)),
    )
    .map(Number)
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  if (nums.length === 1) return nums[0];
  const rank = (Math.max(0, Math.min(100, p)) / 100) * (nums.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return nums[lo];
  const weight = rank - lo;
  return Number((nums[lo] * (1 - weight) + nums[hi] * weight).toFixed(2));
}

export function decomposeFourPhases(toolSpans, startMs, endMs) {
  const totalWallMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? endMs - startMs
      : 0;
  const valid = (toolSpans || [])
    .filter(
      (s) =>
        s &&
        Number.isFinite(s.startMs) &&
        Number.isFinite(s.endMs) &&
        s.endMs >= s.startMs &&
        s.endMs >= startMs &&
        s.startMs <= endMs &&
        !(s.endMs <= startMs && s.startMs < startMs) &&
        !(s.startMs >= endMs && s.endMs > endMs),
    )
    .map((s) => ({
      startMs: Math.max(startMs, s.startMs),
      endMs: Math.min(endMs, s.endMs),
    }))
    .filter((s) => s.endMs >= s.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  if (valid.length === 0) {
    return {
      totalWallMs,
      dispatchToFirstToolMs: totalWallMs,
      toolUnionMs: 0,
      betweenToolsModelGapMs: 0,
      lastToolToAnswerMs: 0,
    };
  }

  const merged = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = valid[i];
    if (cur.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, cur.endMs);
    } else {
      merged.push({ ...cur });
    }
  }

  const firstStart = merged[0].startMs;
  const lastEnd = merged[merged.length - 1].endMs;
  const dispatchToFirstToolMs = Math.max(0, firstStart - startMs);
  const lastToolToAnswerMs = Math.max(0, endMs - lastEnd);
  let toolUnionMs = 0;
  for (const seg of merged) {
    toolUnionMs += seg.endMs - seg.startMs;
  }
  const middleSpan = Math.max(0, lastEnd - firstStart);
  const betweenToolsModelGapMs = Math.max(0, middleSpan - toolUnionMs);

  return {
    totalWallMs: Number(totalWallMs.toFixed(2)),
    dispatchToFirstToolMs: Number(dispatchToFirstToolMs.toFixed(2)),
    toolUnionMs: Number(toolUnionMs.toFixed(2)),
    betweenToolsModelGapMs: Number(betweenToolsModelGapMs.toFixed(2)),
    lastToolToAnswerMs: Number(lastToolToAnswerMs.toFixed(2)),
  };
}

export function computeCaseStats(caseId, rounds, opts = {}) {
  const k = opts.k ?? 3;
  const list = Array.isArray(rounds)
    ? rounds.filter((r) => r && !r.skipped)
    : [];
  const n = list.length;
  const passed = list.filter((r) => Boolean(r.strictPass ?? r.pass)).length;
  const guiFunctionalPassed = list.filter((r) =>
    Boolean(r.guiFunctionalPass ?? r.functionalPass ?? r.strictPass ?? r.pass),
  ).length;
  const postGuiReadOnlyShellCount = list.filter((r) => {
    if (typeof r.postGuiReadOnlyShell === "boolean") {
      return r.postGuiReadOnlyShell;
    }
    const strict = Boolean(r.strictPass ?? r.pass);
    const func = Boolean(
      r.guiFunctionalPass ?? r.functionalPass ?? r.strictPass ?? r.pass,
    );
    return (
      func &&
      !strict &&
      Boolean(r.shellClassification?.hasReadOnlyInspection) &&
      !r.shellClassification?.hasMutationCheat
    );
  }).length;
  const hat = passHatK(n, passed, k);
  const kvSamples = list
    .map((r) => r.kvHitRatio)
    .filter((v) => typeof v === "number" && Number.isFinite(v));

  return {
    caseId,
    holdout:
      typeof opts.holdout === "boolean"
        ? opts.holdout
        : isHoldoutCase(caseId, opts.holdoutRatio, opts.holdoutSalt),
    tier: opts.tier || "E3",
    rounds: n,
    passed,
    passRate: n > 0 ? Number((passed / n).toFixed(6)) : 0,
    guiFunctionalPassed,
    guiFunctionalPassRate:
      n > 0 ? Number((guiFunctionalPassed / n).toFixed(6)) : 0,
    postGuiReadOnlyShellCount,
    passAt1: passAtK(n, passed, 1),
    passHatK: hat.strict,
    passHatKEstimate: hat.estimate,
    k,
    wilson95: wilsonInterval(passed, n),
    wallMsP50: percentile(
      list.map((r) => r.elapsedMs ?? r.wallMs),
      50,
    ),
    wallMsP90: percentile(
      list.map((r) => r.elapsedMs ?? r.wallMs),
      90,
    ),
    uiExecCallsP50: percentile(
      list.map((r) => r.uiExecCalls),
      50,
    ),
    llmTurnsP50: percentile(
      list.map((r) => r.llmTurns),
      50,
    ),
    kvHitRatioMean:
      kvSamples.length > 0
        ? Number(
            (
              kvSamples.reduce((acc, x) => acc + x, 0) / kvSamples.length
            ).toFixed(4),
          )
        : null,
  };
}

export function evaluateV5Gates(caseStatsList, opts = {}) {
  const {
    mode = "small",
    baselineP50Ms = null,
    codexCaseMedians = null,
  } = opts;
  if (!VALID_GATE_MODES.includes(mode)) {
    throw new Error(
      `Invalid gate mode "${mode}". Expected one of: ${VALID_GATE_MODES.join(", ")}.`,
    );
  }
  const items = Array.isArray(caseStatsList) ? caseStatsList : [];

  const e4 = items.filter((c) => c.tier === "E4");
  const devItems = items.filter(
    (c) => c.tier !== "E4" && c.tier !== "E5" && !c.holdout,
  );
  const holdoutItems = items.filter(
    (c) => c.tier !== "E4" && c.tier !== "E5" && c.holdout,
  );
  const e1Items = items.filter((c) => c.tier === "E1" && !c.holdout);

  const sumRounds = (arr) =>
    arr.reduce(
      (acc, c) => ({
        passed: acc.passed + (c.passed || 0),
        rounds: acc.rounds + (c.rounds || 0),
        guiFunctionalPassed:
          acc.guiFunctionalPassed +
          (typeof c.guiFunctionalPassed === "number"
            ? c.guiFunctionalPassed
            : c.passed || 0),
        postGuiReadOnlyShellCount:
          acc.postGuiReadOnlyShellCount + (c.postGuiReadOnlyShellCount || 0),
      }),
      {
        passed: 0,
        rounds: 0,
        guiFunctionalPassed: 0,
        postGuiReadOnlyShellCount: 0,
      },
    );

  const e4Totals = sumRounds(e4);
  const devTotals = sumRounds(devItems);
  const holdoutTotals = sumRounds(holdoutItems);
  const totalExecutedRounds =
    e4Totals.rounds + devTotals.rounds + holdoutTotals.rounds;

  const devWilson = wilsonInterval(devTotals.passed, devTotals.rounds);
  const holdoutWilson = wilsonInterval(
    holdoutTotals.passed,
    holdoutTotals.rounds,
  );
  const e4PassRate =
    e4Totals.rounds > 0 ? e4Totals.passed / e4Totals.rounds : 1;
  const e4Ok = e4PassRate === 1;

  const speedPool =
    mode === "pr" && e1Items.length > 0
      ? e1Items
      : devItems.length > 0
        ? devItems
        : holdoutItems;
  const currentP50Ms = percentile(
    speedPool.map((c) => c.wallMsP50).filter((v) => v != null),
    50,
  );
  const speedRegressionRatio =
    baselineP50Ms != null && baselineP50Ms > 0 && currentP50Ms != null
      ? Number((currentP50Ms / baselineP50Ms).toFixed(4))
      : null;
  const speedVsBaselineOk =
    speedRegressionRatio == null || speedRegressionRatio <= 1.1;

  let codexParityWins = null;
  let codexParityTotal = 0;
  let codexParityOk = true;
  if (codexCaseMedians && e1Items.length > 0) {
    codexParityWins = 0;
    for (const c of e1Items) {
      const refMs = codexCaseMedians[c.caseId];
      if (Number.isFinite(refMs) && refMs > 0 && Number.isFinite(c.wallMsP50)) {
        codexParityTotal += 1;
        if (c.wallMsP50 <= refMs) codexParityWins += 1;
      }
    }
    if (codexParityTotal === 9) {
      codexParityOk = codexParityWins >= 8;
    } else if (codexParityTotal > 0) {
      codexParityOk = codexParityWins / codexParityTotal >= 8 / 9;
    }
  }

  const reasons = [];
  let accuracyOk = true;

  if (totalExecutedRounds === 0) {
    accuracyOk = false;
    reasons.push("No evaluation rounds executed");
  }
  if (!e4Ok) {
    reasons.push(
      `E4 negative/safety suite failed (${e4Totals.passed}/${e4Totals.rounds})`,
    );
  }
  if (!speedVsBaselineOk) {
    reasons.push(
      `Median wall-clock regressed > 10% vs baseline (ratio=${speedRegressionRatio})`,
    );
  }

  if (mode === "large") {
    const activeCases = [...devItems, ...holdoutItems];
    const failedPassHat = activeCases.filter((c) => !c.passHatK);
    if (failedPassHat.length > 0) {
      accuracyOk = false;
      reasons.push(
        `Large model pass^k < 100% on: ${failedPassHat.map((c) => c.caseId).join(", ")}`,
      );
    }
    if (!codexParityOk) {
      reasons.push(
        `E1 median speed parity vs Codex missed (${codexParityWins}/${codexParityTotal}, need >= 8/9)`,
      );
    }
  } else if (mode === "small") {
    if (devTotals.rounds > 0) {
      const devPassAt1 = devTotals.passed / devTotals.rounds;
      if (devPassAt1 < 0.95) {
        accuracyOk = false;
        reasons.push(
          `Small model dev pass@1 ${(devPassAt1 * 100).toFixed(1)}% < 95.0%`,
        );
      }
      if (devWilson.lower < 0.9) {
        accuracyOk = false;
        reasons.push(
          `Small model dev Wilson 95% lower bound ${(devWilson.lower * 100).toFixed(1)}% < 90.0%`,
        );
      }
    }
    if (holdoutTotals.rounds > 0) {
      const holdoutPassAt1 = holdoutTotals.passed / holdoutTotals.rounds;
      if (holdoutPassAt1 < 0.9) {
        accuracyOk = false;
        reasons.push(
          `Small model holdout pass@1 ${(holdoutPassAt1 * 100).toFixed(1)}% < 90.0%`,
        );
      }
    }
  } else if (mode === "pr") {
    const activeCases = [...devItems, ...holdoutItems];
    const failedCases = activeCases.filter(
      (c) => c.rounds > 0 && c.passed < c.rounds,
    );
    if (failedCases.length > 0) {
      accuracyOk = false;
      reasons.push(
        `PR smoke cases failed: ${failedCases.map((c) => c.caseId).join(", ")}`,
      );
    }
  }

  const passed =
    totalExecutedRounds > 0 &&
    e4Ok &&
    speedVsBaselineOk &&
    accuracyOk &&
    (mode !== "large" || codexParityOk);

  return {
    mode,
    passed,
    reasons,
    e4: { ...e4Totals, passRate: e4PassRate, ok: e4Ok },
    dev: {
      ...devTotals,
      passAt1:
        devTotals.rounds > 0
          ? Number((devTotals.passed / devTotals.rounds).toFixed(6))
          : 0,
      guiFunctionalPassRate:
        devTotals.rounds > 0
          ? Number(
              (devTotals.guiFunctionalPassed / devTotals.rounds).toFixed(6),
            )
          : 0,
      wilson95: devWilson,
    },
    holdout: {
      ...holdoutTotals,
      passAt1:
        holdoutTotals.rounds > 0
          ? Number((holdoutTotals.passed / holdoutTotals.rounds).toFixed(6))
          : null,
      guiFunctionalPassRate:
        holdoutTotals.rounds > 0
          ? Number(
              (
                holdoutTotals.guiFunctionalPassed / holdoutTotals.rounds
              ).toFixed(6),
            )
          : null,
      wilson95: holdoutWilson,
    },
    speed: {
      currentP50Ms,
      baselineP50Ms,
      regressionRatio: speedRegressionRatio,
      vsBaselineOk: speedVsBaselineOk,
      codexParityWins,
      codexParityTotal,
      codexParityOk,
    },
  };
}
