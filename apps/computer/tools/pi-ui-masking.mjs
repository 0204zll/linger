// Turn-end epochal UI observation masking for the managed Pi extension
// (staged alongside extensions/pi-mcp.mjs).

import {
  UI_OBS_DETAILS_KEY,
  buildUiObservationMaskStub,
  estimateContentTokens,
  extractUiExecObservationMeta,
  finiteNonNegative,
  isPlainRecord,
  isUiExecToolName,
  nonNegativeSafeInt,
  normalizeAllowlistedUiSummary,
  parseTrustedSummaryFromToolResultEvent,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

const UI_OBS_DEFAULT_WATERMARK_RATIO = 0.85;
const UI_OBS_DEFAULT_TARGET_RATIO = 0.68;
const UI_OBS_DEFAULT_EMERGENCY_RATIO = 0.94;
const UI_OBS_DEFAULT_MIN_CHARS = 400;
const UI_OBS_DEFAULT_MIN_SAVINGS_TOKENS = 250;
const UI_OBS_DEFAULT_MIN_EPOCH_COUNT = 3;
const UI_OBS_DEFAULT_MIN_EPOCH_SAVINGS_TOKENS = 2000;

function mergeCurrentSystemMessage(messages) {
  const contentParts = [];
  const sections = new Map();
  const tools = new Map();
  let timestamp;
  for (const message of messages) {
    if (message?.role !== "system") {
      continue;
    }
    timestamp = message.timestamp;
    const text =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .filter((b) => b?.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join("")
          : "";
    if (text.length > 0) {
      contentParts.push(text);
    }
    if (isPlainRecord(message.sections)) {
      for (const [name, value] of Object.entries(message.sections)) {
        if (value === null) {
          sections.delete(name);
        } else if (typeof value === "string") {
          sections.set(name, value);
        }
      }
    }
    if (Array.isArray(message.toolsRemoved)) {
      for (const tool of message.toolsRemoved) {
        if (typeof tool?.name === "string") {
          tools.delete(tool.name);
        }
      }
    }
    if (Array.isArray(message.toolsAdded)) {
      for (const tool of message.toolsAdded) {
        if (typeof tool?.name === "string") {
          tools.set(tool.name, tool);
        }
      }
    }
  }
  if (
    timestamp === undefined &&
    tools.size === 0 &&
    contentParts.length === 0 &&
    sections.size === 0
  ) {
    return undefined;
  }
  return {
    role: "system",
    content: contentParts.join("\n\n"),
    ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
    ...(tools.size > 0 ? { toolsAdded: [...tools.values()] } : {}),
    timestamp: timestamp ?? 0,
  };
}

function safeEstimateMessageTokens(message, estimateTokensFn) {
  if (!message || typeof message !== "object") {
    return 0;
  }
  if (message.role === "assistant" && !Array.isArray(message.content)) {
    return 0;
  }
  if (typeof estimateTokensFn === "function") {
    try {
      return estimateTokensFn(message);
    } catch {
      return estimateContentTokens(message.content);
    }
  }
  return estimateContentTokens(message.content);
}

function estimateProjectedMessagesTokens(messages, estimateTokensFn) {
  if (!Array.isArray(messages)) {
    return 0;
  }
  const currentSystem = mergeCurrentSystemMessage(messages);
  let tokens = currentSystem
    ? safeEstimateMessageTokens(currentSystem, estimateTokensFn)
    : 0;
  for (const message of messages) {
    if (message && typeof message === "object" && message.role !== "system") {
      tokens += safeEstimateMessageTokens(message, estimateTokensFn);
    }
  }
  return tokens;
}

function extractUsageContextTokens(usage, calculateContextTokensFn) {
  if (!isPlainRecord(usage)) {
    return 0;
  }
  const normalized = {
    input: finiteNonNegative(usage.input),
    output: finiteNonNegative(usage.output),
    cacheRead: finiteNonNegative(usage.cacheRead),
    cacheWrite: finiteNonNegative(usage.cacheWrite),
    totalTokens: finiteNonNegative(usage.totalTokens),
  };
  if (typeof calculateContextTokensFn === "function") {
    return calculateContextTokensFn(normalized);
  }
  return (
    normalized.input +
    normalized.output +
    normalized.cacheRead +
    normalized.cacheWrite
  );
}

function extractUsageInputTokens(usage) {
  if (!isPlainRecord(usage)) {
    return 0;
  }
  return (
    finiteNonNegative(usage.input) +
    finiteNonNegative(usage.cacheRead) +
    finiteNonNegative(usage.cacheWrite)
  );
}

function resolveUiMaskingCompactionSettings(pi, model, SettingsManagerCtor) {
  try {
    if (
      typeof pi?.getSettings !== "function" ||
      typeof SettingsManagerCtor?.inMemory !== "function"
    ) {
      return undefined;
    }
    const rawSettings = pi.getSettings();
    if (!isPlainRecord(rawSettings)) {
      return undefined;
    }
    return SettingsManagerCtor.inMemory(rawSettings).getCompactionSettings(
      model,
    );
  } catch {
    return undefined;
  }
}

function isCurrentTurnBoundaryEntry(
  sourceEntry,
  entryIndex,
  assistantBoundaryIndex,
  currentTurnEntryIds,
  currentTurnResultObjects,
) {
  if (assistantBoundaryIndex >= 0 && entryIndex >= assistantBoundaryIndex) {
    return true;
  }
  if (
    typeof sourceEntry?.id === "string" &&
    currentTurnEntryIds.has(sourceEntry.id)
  ) {
    return true;
  }
  if (
    sourceEntry?.message &&
    currentTurnResultObjects.has(sourceEntry.message)
  ) {
    return true;
  }
  return false;
}

function resolveProjectionEntries(event, ctx, buildSessionProjectionFn) {
  if (Array.isArray(event?.context?.contextEntries)) {
    const items = event.context.contextEntries;
    const messages = Array.isArray(event?.context?.contextMessages)
      ? event.context.contextMessages
      : items.flatMap((item) =>
          Array.isArray(item?.messages) ? item.messages : [],
        );
    return { projectionItems: items, projectionMessages: messages };
  }
  if (
    typeof ctx?.sessionManager?.getBranch === "function" &&
    typeof buildSessionProjectionFn === "function"
  ) {
    const rawBranch = ctx.sessionManager.getBranch();
    if (!Array.isArray(rawBranch) || rawBranch.length === 0) {
      return undefined;
    }
    const projection = buildSessionProjectionFn(rawBranch);
    return {
      projectionItems: projection.entries,
      projectionMessages: projection.messages,
    };
  }
  return undefined;
}

function collectEditedEntryIds(priorEntries, projectionItems) {
  const pendingEditedIds = new Set();
  let priorHadContextEdit = false;
  for (const draft of priorEntries) {
    if (
      draft?.type === "context_edit" &&
      typeof draft.targetId === "string" &&
      draft.targetId.length > 0
    ) {
      pendingEditedIds.add(draft.targetId);
      priorHadContextEdit = true;
    }
  }
  const committedEditedIds = new Set();
  for (const item of projectionItems) {
    const src = item?.sourceEntry;
    if (
      src?.type === "context_edit" &&
      typeof src.targetId === "string" &&
      src.targetId.length > 0
    ) {
      committedEditedIds.add(src.targetId);
    }
  }
  return { pendingEditedIds, committedEditedIds, priorHadContextEdit };
}

function collectObservedUiEntries(
  event,
  projectionItems,
  committedEditedIds,
  pendingEditedIds,
) {
  const toolResults = Array.isArray(event?.toolResults)
    ? event.toolResults
    : [];
  const currentTurnResultObjects = new Set(toolResults);
  const currentTurnEntryIds = new Set();
  const rawToolResultIds = Array.isArray(event?.toolResultEntryIds)
    ? event.toolResultEntryIds
    : [];
  if (rawToolResultIds.length === toolResults.length) {
    for (const id of rawToolResultIds) {
      if (typeof id === "string" && id.length > 0) {
        currentTurnEntryIds.add(id);
      }
    }
  }
  let turnToolTokens = 0;
  for (const result of toolResults) {
    if (result && typeof result === "object") {
      turnToolTokens += estimateContentTokens(result.content);
    }
  }
  let assistantBoundaryIndex = -1;
  for (let i = projectionItems.length - 1; i >= 0; i -= 1) {
    const src = projectionItems[i]?.sourceEntry;
    if (
      (typeof event?.messageEntryId === "string" &&
        event.messageEntryId.length > 0 &&
        src?.id === event.messageEntryId) ||
      (event?.message && src?.message === event.message)
    ) {
      assistantBoundaryIndex = i;
      break;
    }
  }
  const observations = [];
  let seq = 0;
  for (let i = 0; i < projectionItems.length; i += 1) {
    const item = projectionItems[i];
    const src = item?.sourceEntry;
    if (
      src?.type !== "message" ||
      src.message?.role !== "toolResult" ||
      !isUiExecToolName(src.message.toolName) ||
      typeof src.id !== "string" ||
      src.id.length === 0 ||
      !Array.isArray(item.messages) ||
      item.messages.length === 0
    ) {
      continue;
    }
    seq += 1;
    observations.push({
      seq,
      entryId: src.id,
      ...extractUiExecObservationMeta(item.messages[0]),
      masked: committedEditedIds.has(src.id) || pendingEditedIds.has(src.id),
      currentTurn: isCurrentTurnBoundaryEntry(
        src,
        i,
        assistantBoundaryIndex,
        currentTurnEntryIds,
        currentTurnResultObjects,
      ),
    });
  }
  return { observations, turnToolTokens };
}

function selectMaskingCandidates(
  observations,
  pendingEditedIds,
  {
    minChars,
    minSavingsTokens,
    baseProjectionTokens,
    projectedTokens,
    targetTokens,
    compactThreshold,
  },
) {
  const buildCandidates = (slice) => {
    const selected = [];
    let totalSaved = 0;
    for (const entry of slice) {
      if (
        entry.masked ||
        entry.currentTurn ||
        entry.hasUnknownActions ||
        (entry.isError && entry.summaryParsed === false) ||
        pendingEditedIds.has(entry.entryId) ||
        (entry.charLen < minChars && entry.imageCount === 0)
      ) {
        continue;
      }
      const stub = buildUiObservationMaskStub(entry);
      const stubTokens = estimateContentTokens(stub);
      const saved = entry.approxTokens - stubTokens;
      if (saved <= 0) {
        continue;
      }
      selected.push({ entry, stub, stubTokens, saved });
      totalSaved += saved;
    }
    return { selected, totalSaved };
  };
  const meetsTarget = (totalSaved) =>
    baseProjectionTokens - totalSaved <= targetTokens &&
    projectedTokens - totalSaved <= targetTokens;

  const keepTwo =
    observations.length >= 3
      ? buildCandidates(observations.slice(0, -2))
      : { selected: [], totalSaved: 0 };
  if (
    keepTwo.selected.length > 0 &&
    keepTwo.totalSaved >= minSavingsTokens &&
    meetsTarget(keepTwo.totalSaved)
  ) {
    return keepTwo;
  }
  const keepOne = buildCandidates(observations.slice(0, -1));
  if (
    keepOne.selected.length === 0 ||
    keepOne.totalSaved < minSavingsTokens ||
    baseProjectionTokens - keepOne.totalSaved > compactThreshold
  ) {
    return undefined;
  }
  return keepOne;
}

function preserveLatestMaskedAppHint(chosen, observations, appHintsEnabled) {
  if (!appHintsEnabled) {
    return;
  }
  let latestMaskedAppHint = null;
  for (const item of chosen.selected) {
    if (item.entry.appHint) {
      latestMaskedAppHint = item.entry.appHint;
    }
  }
  if (!latestMaskedAppHint) {
    return;
  }
  const maskedIds = new Set(chosen.selected.map((item) => item.entry.entryId));
  const keptHasSameHint = observations.some(
    (obs) => !maskedIds.has(obs.entryId) && obs.appHint === latestMaskedAppHint,
  );
  if (!keptHasSameHint) {
    const lastItem = chosen.selected[chosen.selected.length - 1];
    lastItem.stub += `\nActive app hint: ${latestMaskedAppHint}`;
  }
}

export function registerUiObservationMasking(pi, opts = {}, deps = {}) {
  const activeUiFeatures = opts.activeUiFeatures ??
    deps.activeUiFeatures ?? { mask: true, app_hints: true };
  const enabled = opts.enabled ?? activeUiFeatures.mask;
  if (!enabled || typeof pi?.on !== "function") {
    return false;
  }
  const watermarkRatio =
    typeof opts.watermarkRatio === "number" &&
    opts.watermarkRatio > 0 &&
    opts.watermarkRatio < 1
      ? opts.watermarkRatio
      : UI_OBS_DEFAULT_WATERMARK_RATIO;
  const targetRatio =
    typeof opts.targetRatio === "number" &&
    opts.targetRatio > 0 &&
    opts.targetRatio < watermarkRatio
      ? opts.targetRatio
      : Math.min(UI_OBS_DEFAULT_TARGET_RATIO, watermarkRatio * 0.85);
  const emergencyRatio =
    typeof opts.emergencyRatio === "number" &&
    opts.emergencyRatio > watermarkRatio &&
    opts.emergencyRatio <= 1
      ? opts.emergencyRatio
      : Math.max(UI_OBS_DEFAULT_EMERGENCY_RATIO, watermarkRatio);
  const minChars =
    nonNegativeSafeInt(opts.minChars) ?? UI_OBS_DEFAULT_MIN_CHARS;
  const minSavingsTokens =
    nonNegativeSafeInt(opts.minSavingsTokens) ??
    UI_OBS_DEFAULT_MIN_SAVINGS_TOKENS;
  const minEpochCount =
    nonNegativeSafeInt(opts.minEpochCount) ?? UI_OBS_DEFAULT_MIN_EPOCH_COUNT;
  const minEpochSavingsTokens =
    nonNegativeSafeInt(opts.minEpochSavingsTokens) ??
    UI_OBS_DEFAULT_MIN_EPOCH_SAVINGS_TOKENS;

  pi.on("tool_result", (event) => {
    if (!isUiExecToolName(event?.toolName)) {
      return undefined;
    }
    const summary = parseTrustedSummaryFromToolResultEvent(event);
    if (!summary) {
      return undefined;
    }
    return {
      details: {
        ...(isPlainRecord(event.details) ? event.details : {}),
        [UI_OBS_DETAILS_KEY]: normalizeAllowlistedUiSummary(summary),
      },
    };
  });

  pi.on("turn_end", (event, ctx) => {
    const stopReason = event?.message?.stopReason;
    if (
      event?.outcome === "aborted" ||
      event?.outcome === "error" ||
      stopReason === "error" ||
      stopReason === "aborted" ||
      stopReason === "length"
    ) {
      return undefined;
    }
    const contextWindow = positiveInt(ctx?.model?.contextWindow);
    if (contextWindow === undefined) {
      return undefined;
    }
    const usageTokens = extractUsageContextTokens(
      event?.message?.usage,
      deps.calculateContextTokens,
    );
    const usageInputTokens = extractUsageInputTokens(event?.message?.usage);
    if (
      stopReason === "stop" &&
      (usageTokens > contextWindow || usageInputTokens > contextWindow)
    ) {
      return undefined;
    }
    const compactionSettings = resolveUiMaskingCompactionSettings(
      pi,
      ctx?.model,
      deps.SettingsManager,
    );
    if (compactionSettings?.enabled === false) {
      return undefined;
    }
    const reserveTokens =
      nonNegativeSafeInt(compactionSettings?.reserveTokens) ??
      nonNegativeSafeInt(deps.DEFAULT_COMPACTION_SETTINGS?.reserveTokens) ??
      0;
    const compactThreshold = contextWindow - reserveTokens;
    if (compactThreshold <= 0) {
      return undefined;
    }
    const projection = resolveProjectionEntries(
      event,
      ctx,
      deps.buildSessionProjection,
    );
    if (!projection) {
      return undefined;
    }
    const priorEntries = Array.isArray(event?.entries) ? event.entries : [];
    const { pendingEditedIds, committedEditedIds, priorHadContextEdit } =
      collectEditedEntryIds(priorEntries, projection.projectionItems);
    const { observations, turnToolTokens } = collectObservedUiEntries(
      event,
      projection.projectionItems,
      committedEditedIds,
      pendingEditedIds,
    );
    const baseProjectionTokens = estimateProjectedMessagesTokens(
      projection.projectionMessages,
      deps.estimateTokens,
    );

    const watermarkTokens = Math.floor(compactThreshold * watermarkRatio);
    const targetTokens = Math.floor(compactThreshold * targetRatio);
    const emergencyTokens = Math.floor(compactThreshold * emergencyRatio);
    let projectedTokens;
    if (priorHadContextEdit) {
      projectedTokens = baseProjectionTokens;
    } else {
      const ctxTokens = positiveInt(ctx?.getContextUsage?.()?.tokens);
      if (ctxTokens !== undefined) {
        projectedTokens = ctxTokens;
      } else if (usageTokens > 0) {
        projectedTokens = usageTokens + turnToolTokens;
      } else {
        projectedTokens = baseProjectionTokens;
      }
    }
    if (projectedTokens < watermarkTokens || observations.length < 2) {
      return undefined;
    }

    const chosen = selectMaskingCandidates(observations, pendingEditedIds, {
      minChars,
      minSavingsTokens,
      baseProjectionTokens,
      projectedTokens,
      targetTokens,
      compactThreshold,
    });
    if (!chosen) {
      return undefined;
    }
    if (
      projectedTokens < emergencyTokens &&
      chosen.selected.length < minEpochCount &&
      chosen.totalSaved < minEpochSavingsTokens
    ) {
      return undefined;
    }

    preserveLatestMaskedAppHint(
      chosen,
      observations,
      activeUiFeatures.app_hints,
    );
    const edits = chosen.selected.map((item) => ({
      type: "context_edit",
      targetId: item.entry.entryId,
      replacement: {
        content: [{ type: "text", text: item.stub }],
      },
    }));
    return {
      entries: [...priorEntries, ...edits],
    };
  });

  return true;
}
