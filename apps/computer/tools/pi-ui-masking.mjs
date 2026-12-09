// UI observation masking and zero-LLM synthetic compaction helpers for the
// managed Pi extension (staged alongside extensions/pi-mcp.mjs).

const UI_OBS_ESTIMATED_IMAGE_CHARS = 4800;
const UI_OBS_DETAILS_KEY = "lingerUiObsMeta";
const UI_OBS_ERROR_CODE_PATTERN =
  /^(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]{1,48}$/u;
const UI_OBS_RECEIPT_SERVERS = new Set(["browser", "computer"]);
const UI_OBS_RECEIPT_METHOD_PATTERN = /^[a-z][a-z0-9_]{0,47}$/u;
const UI_OBS_RECEIPT_STATUSES = new Set([
  "confirmed",
  "dispatched",
  "failed",
  "not_dispatched",
  "unknown",
]);
const UI_OBS_READ_ONLY_METHODS = new Set([
  "browser_console_messages",
  "browser_network_requests",
  "browser_snapshot",
  "browser_tabs",
  "browser_take_screenshot",
  "get_window_state",
  "inspect_window",
  "list_windows",
  "read_screen",
  "screenshot",
]);
const UI_OBS_ESCALATIONS = new Set([
  "ask_user",
  "retry",
  "stop",
  "use_different_tool",
]);
const UI_OBS_MAX_RECEIPTS = 6;
const UI_OBS_DEFAULT_WATERMARK_RATIO = 0.85;
const UI_OBS_DEFAULT_TARGET_RATIO = 0.68;
const UI_OBS_DEFAULT_EMERGENCY_RATIO = 0.94;
const UI_OBS_DEFAULT_MIN_CHARS = 400;
const UI_OBS_DEFAULT_MIN_SAVINGS_TOKENS = 250;
const UI_OBS_DEFAULT_MIN_EPOCH_COUNT = 3;
const UI_OBS_DEFAULT_MIN_EPOCH_SAVINGS_TOKENS = 2000;
const UI_OBS_MIN_RESERVE_TOKENS = 6144;
const UI_OBS_MAX_RESERVE_TOKENS = 16384;
const UI_OBS_MAX_PRESERVED_PROSE_CHARS = 3200;
const UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS = 2400;

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

export function fallbackCompactionReserveTokens(contextWindow) {
  const cw = positiveInt(contextWindow);
  if (cw === undefined) {
    return 0;
  }
  const bounded = Math.min(
    Math.max(Math.floor(cw / 4), UI_OBS_MIN_RESERVE_TOKENS),
    UI_OBS_MAX_RESERVE_TOKENS,
  );
  return Math.min(bounded, Math.floor(cw / 2));
}

export function isUiExecToolName(toolName) {
  return toolName === "mcp__computer__ui_exec" || toolName === "ui_exec";
}

export function estimateContentCharsAndImages(content) {
  if (typeof content === "string") {
    return { charLen: content.length, imageCount: 0, textBlocks: [content] };
  }
  if (!Array.isArray(content)) {
    return { charLen: 0, imageCount: 0, textBlocks: [] };
  }
  let charLen = 0;
  let imageCount = 0;
  const textBlocks = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    if (block.type === "text" && typeof block.text === "string") {
      charLen += block.text.length;
      textBlocks.push(block.text);
    } else if (block.type === "image") {
      imageCount += 1;
    }
  }
  return { charLen, imageCount, textBlocks };
}

function estimateContentTokens(content) {
  const { charLen, imageCount } = estimateContentCharsAndImages(content);
  return Math.ceil((charLen + imageCount * UI_OBS_ESTIMATED_IMAGE_CHARS) / 4);
}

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

function isTrustedUiExecSummaryObject(obj) {
  return (
    isPlainRecord(obj) &&
    nonNegativeSafeInt(obj.generation) !== undefined &&
    "receipts" in obj &&
    (Array.isArray(obj.receipts) || obj.receipts === null)
  );
}

function parseLastTextBlockSummary(textBlocks) {
  for (let i = textBlocks.length - 1; i >= 0; i -= 1) {
    const trimmed = textBlocks[i].trim();
    if (
      trimmed.startsWith("[Linger loop guard]") ||
      trimmed.startsWith("<ui_state_ledger>")
    ) {
      continue;
    }
    if (!trimmed.startsWith("{")) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(trimmed);
      return isTrustedUiExecSummaryObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseTrustedSummaryFromToolResultEvent(event) {
  const outer = event?.structuredContent;
  if (isPlainRecord(outer)) {
    if (isTrustedUiExecSummaryObject(outer.structuredContent)) {
      return outer.structuredContent;
    }
    if (Array.isArray(outer.content)) {
      const { textBlocks } = estimateContentCharsAndImages(outer.content);
      const fromRawContent = parseLastTextBlockSummary(textBlocks);
      if (fromRawContent) {
        return fromRawContent;
      }
    }
    if (isTrustedUiExecSummaryObject(outer)) {
      return outer;
    }
  }
  const { textBlocks } = estimateContentCharsAndImages(event?.content);
  return parseLastTextBlockSummary(textBlocks);
}

function extractAllowlistedSummaryFields(summary) {
  let errorCode = null;
  let escalation = null;
  const priorityReceipts = [];
  const readReceipts = [];
  const seenReceipts = new Set();
  let hadGuide = false;
  let generation = null;
  let stateReset = false;
  let currentGeneration = null;
  let hasUnknownActions = false;
  let stateLedger = null;
  let appHint = null;

  if (!summary) {
    return {
      summaryParsed: false,
      errorCode,
      escalation,
      receipts: [],
      hadGuide,
      generation,
      stateReset,
      currentGeneration,
      hasUnknownActions,
      stateLedger,
      appHint,
    };
  }

  generation = nonNegativeSafeInt(summary.generation) ?? null;
  stateReset = summary.state_reset === true;
  currentGeneration = nonNegativeSafeInt(summary.current_generation) ?? null;
  if (
    typeof summary.ui_state_ledger === "string" &&
    summary.ui_state_ledger.startsWith("<ui_state_ledger>") &&
    summary.ui_state_ledger.length <= 640
  ) {
    stateLedger = summary.ui_state_ledger;
  }
  if (
    typeof summary.app_hint === "string" &&
    summary.app_hint.trim().length > 0 &&
    summary.app_hint.length <= 480
  ) {
    appHint = summary.app_hint.trim();
  }
  if (
    typeof summary.error_code === "string" &&
    UI_OBS_ERROR_CODE_PATTERN.test(summary.error_code)
  ) {
    errorCode = summary.error_code;
    if (errorCode === "COMPUTER_ACTION_UNKNOWN") {
      hasUnknownActions = true;
    }
  }
  if (
    typeof summary.escalation === "string" &&
    UI_OBS_ESCALATIONS.has(summary.escalation)
  ) {
    escalation = summary.escalation;
  }
  if (typeof summary.ui_guide === "string" && summary.ui_guide.length > 0) {
    hadGuide = true;
  }
  if (
    Array.isArray(summary.unknown_actions) &&
    summary.unknown_actions.length > 0
  ) {
    hasUnknownActions = true;
  }
  const rawReceipts = Array.isArray(summary.receipts) ? summary.receipts : [];
  for (const item of rawReceipts) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const server =
      typeof item.server === "string" && UI_OBS_RECEIPT_SERVERS.has(item.server)
        ? item.server
        : "";
    const method =
      typeof item.method === "string" &&
      UI_OBS_RECEIPT_METHOD_PATTERN.test(item.method)
        ? item.method
        : "";
    const status =
      typeof item.status === "string" &&
      UI_OBS_RECEIPT_STATUSES.has(item.status)
        ? item.status
        : "";
    if (!server || !method || !status) {
      continue;
    }
    if (status === "unknown") {
      hasUnknownActions = true;
    }
    const token = `${server}.${method}:${status}`;
    if (seenReceipts.has(token)) {
      continue;
    }
    seenReceipts.add(token);
    if (status === "confirmed" && UI_OBS_READ_ONLY_METHODS.has(method)) {
      readReceipts.push(token);
    } else {
      priorityReceipts.push(token);
    }
  }

  return {
    summaryParsed: true,
    errorCode,
    escalation,
    receipts: [...priorityReceipts, ...readReceipts].slice(
      0,
      UI_OBS_MAX_RECEIPTS,
    ),
    hadGuide,
    generation,
    stateReset,
    currentGeneration,
    hasUnknownActions,
    stateLedger,
    appHint,
  };
}

function sanitizePersistedDetailsMeta(raw) {
  if (!isPlainRecord(raw) || raw.summaryParsed !== true) {
    return undefined;
  }
  const errorCode =
    typeof raw.errorCode === "string" &&
    UI_OBS_ERROR_CODE_PATTERN.test(raw.errorCode)
      ? raw.errorCode
      : null;
  const escalation =
    typeof raw.escalation === "string" && UI_OBS_ESCALATIONS.has(raw.escalation)
      ? raw.escalation
      : null;
  const receipts = [];
  const seen = new Set();
  if (Array.isArray(raw.receipts)) {
    for (const token of raw.receipts) {
      if (receipts.length >= UI_OBS_MAX_RECEIPTS) {
        break;
      }
      if (typeof token !== "string" || seen.has(token)) {
        continue;
      }
      if (
        !/^(browser|computer)\.([a-z][a-z0-9_]{0,47}):(confirmed|dispatched|failed|not_dispatched|unknown)$/u.test(
          token,
        )
      ) {
        continue;
      }
      seen.add(token);
      receipts.push(token);
    }
  }
  const hasUnknownActions =
    raw.hasUnknownActions === true ||
    errorCode === "COMPUTER_ACTION_UNKNOWN" ||
    receipts.some((token) => token.endsWith(":unknown"));
  const stateLedger =
    typeof raw.stateLedger === "string" &&
    raw.stateLedger.startsWith("<ui_state_ledger>") &&
    raw.stateLedger.length <= 640
      ? raw.stateLedger
      : null;
  const appHint =
    typeof raw.appHint === "string" &&
    raw.appHint.trim().length > 0 &&
    raw.appHint.length <= 480
      ? raw.appHint.trim()
      : null;
  return {
    summaryParsed: true,
    errorCode,
    escalation,
    receipts,
    hadGuide: raw.hadGuide === true,
    generation: nonNegativeSafeInt(raw.generation) ?? null,
    stateReset: raw.stateReset === true,
    currentGeneration: nonNegativeSafeInt(raw.currentGeneration) ?? null,
    hasUnknownActions,
    stateLedger,
    appHint,
  };
}

export function extractUiExecObservationMeta(result) {
  const { charLen, imageCount, textBlocks } = estimateContentCharsAndImages(
    result?.content,
  );
  const approxTokens = Math.ceil(
    (charLen + imageCount * UI_OBS_ESTIMATED_IMAGE_CHARS) / 4,
  );
  const isError = Boolean(result?.isError);
  const persisted = sanitizePersistedDetailsMeta(
    result?.details?.[UI_OBS_DETAILS_KEY],
  );
  const summaryFields =
    persisted ??
    extractAllowlistedSummaryFields(
      isTrustedUiExecSummaryObject(result?.details?.structuredContent)
        ? result.details.structuredContent
        : parseLastTextBlockSummary(textBlocks),
    );
  return {
    charLen,
    imageCount,
    approxTokens,
    isError,
    ...summaryFields,
  };
}

export function buildUiObservationMaskStub(entry) {
  const statusPart = `status=${entry.isError ? "error" : "ok"}`;
  const errorPart = entry.errorCode ? `, error_code=${entry.errorCode}` : "";
  const escalationPart = entry.escalation
    ? `, escalation=${entry.escalation}`
    : "";
  const unknownPart = entry.hasUnknownActions ? ", unknown_actions=true" : "";
  const receiptsPart =
    Array.isArray(entry.receipts) && entry.receipts.length > 0
      ? `, receipts=${entry.receipts.join(",")}`
      : "";
  let statePart;
  if (entry.summaryParsed === false) {
    statePart = "QuickJS state unknown";
  } else if (entry.stateReset) {
    const gen = entry.currentGeneration ?? entry.generation;
    statePart =
      gen !== null && gen !== undefined
        ? `QuickJS state reset (gen=${gen})`
        : "QuickJS state reset";
  } else if (entry.generation !== null && entry.generation !== undefined) {
    statePart = `QuickJS state persists (gen=${entry.generation})`;
  } else {
    statePart = "QuickJS state persists";
  }
  const guidePart = entry.hadGuide
    ? "; call ui.help('guide') if playbook needed"
    : "";
  return `[ui_exec obs #${entry.seq} masked (${entry.charLen} chars, ${entry.imageCount} image(s)); ${statusPart}${errorPart}${escalationPart}${unknownPart}${receiptsPart}; ${statePart}${guidePart}; current UI is in latest ui_exec]`;
}

function extractMessageText(content) {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function serializeCompactionFileOps(fileOps) {
  if (!isPlainRecord(fileOps)) {
    return { readFiles: [], modifiedFiles: [] };
  }
  const modifiedSet = new Set();
  for (const bucket of [fileOps.written, fileOps.edited]) {
    if (bucket instanceof Set || Array.isArray(bucket)) {
      for (const filePath of bucket) {
        if (typeof filePath === "string" && filePath) {
          modifiedSet.add(filePath);
        }
      }
    }
  }
  const readSet = new Set();
  if (fileOps.read instanceof Set || Array.isArray(fileOps.read)) {
    for (const filePath of fileOps.read) {
      if (
        typeof filePath === "string" &&
        filePath &&
        !modifiedSet.has(filePath)
      ) {
        readSet.add(filePath);
      }
    }
  }
  return {
    readFiles: [...readSet].sort(),
    modifiedFiles: [...modifiedSet].sort(),
  };
}

function capCarriedPreviousSummary(rawSummary) {
  if (typeof rawSummary !== "string") {
    return "";
  }
  const trimmed = rawSummary.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS) {
    return trimmed;
  }
  return trimmed.slice(-UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS).trimStart();
}

/**
 * Dual-hook zero-LLM compaction fallback for active UI loops: when Pi's
 * automatic compaction triggers during a UI task (including split turns with
 * turnPrefixMessages), returns a deterministic synthetic compaction summary
 * built solely from allowlisted UI receipts and the trailing state ledger.
 */
export function buildZeroLlmUiCompaction(event, _ctx, opts = {}) {
  const defaultFeatures = opts.activeUiFeatures ?? {
    mask: true,
    app_hints: true,
  };
  const enabled = opts.enabled ?? defaultFeatures.mask;
  if (!enabled || !event?.preparation || event?.reason === "manual") {
    return undefined;
  }
  const prep = event.preparation;
  const toSummarize = Array.isArray(prep.messagesToSummarize)
    ? prep.messagesToSummarize
    : [];
  const turnPrefix =
    prep.isSplitTurn && Array.isArray(prep.turnPrefixMessages)
      ? prep.turnPrefixMessages
      : [];
  const allMessages = [...toSummarize, ...turnPrefix];
  const uiMetaEntries = [];
  const preservedProse = [];
  let preservedProseChars = 0;
  let latestLedger = null;
  let latestAppHint = null;
  let seq = 0;

  for (const msg of allMessages) {
    if (msg?.role === "user" || msg?.role === "assistant") {
      const text = extractMessageText(msg.content);
      if (text) {
        preservedProseChars += text.length;
        if (preservedProseChars > UI_OBS_MAX_PRESERVED_PROSE_CHARS) {
          // Conversational or decision-heavy history exceeds lossless verbatim
          // preservation budget; defer to Pi's standard semantic compaction.
          return undefined;
        }
        preservedProse.push(`${msg.role}: ${text}`);
      }
      continue;
    }
    if (msg?.role !== "toolResult") {
      continue;
    }
    if (!isUiExecToolName(msg.toolName)) {
      // Non-UI tool outputs (bash, read, edit, etc.) carry non-UI state that
      // deterministic UI receipt compaction cannot summarize losslessly;
      // defer to Pi's standard compaction path.
      return undefined;
    }
    seq += 1;
    const meta = extractUiExecObservationMeta(msg);
    if (meta.stateLedger) {
      latestLedger = meta.stateLedger;
    }
    if (meta.appHint) {
      latestAppHint = meta.appHint;
    }
    uiMetaEntries.push({ seq, ...meta });
  }
  if (uiMetaEntries.length === 0) {
    return undefined;
  }

  const lines = [
    "Zero-LLM UI observation compaction (older UI snapshots replaced with verified action receipts):",
  ];
  if (preservedProse.length > 0) {
    lines.push("Preserved conversation context:");
    for (const proseLine of preservedProse) {
      lines.push(`- ${proseLine}`);
    }
  }
  for (const entry of uiMetaEntries.slice(-16)) {
    lines.push("- " + buildUiObservationMaskStub(entry));
  }
  if (latestAppHint && (opts.preserveAppHint ?? defaultFeatures.app_hints)) {
    lines.push("", `Active app hint: ${latestAppHint}`);
  }
  if (latestLedger) {
    lines.push("", latestLedger);
  }
  const carriedPrevious = capCarriedPreviousSummary(prep.previousSummary);
  if (carriedPrevious) {
    lines.unshift(carriedPrevious, "");
  }
  const { readFiles, modifiedFiles } = serializeCompactionFileOps(prep.fileOps);
  if (readFiles.length > 0) {
    lines.push("", `<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    lines.push(
      "",
      `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`,
    );
  }
  return {
    summary: lines.join("\n"),
    firstKeptEntryId: prep.firstKeptEntryId,
    tokensBefore: nonNegativeSafeInt(prep.tokensBefore) ?? 0,
    details: {
      zeroLlmUiCompaction: true,
      maskedUiObservations: uiMetaEntries.length,
      readFiles,
      modifiedFiles,
    },
  };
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
  if (keepOne.selected.length === 0 || keepOne.totalSaved < minSavingsTokens) {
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
        [UI_OBS_DETAILS_KEY]: extractAllowlistedSummaryFields(summary),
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
      fallbackCompactionReserveTokens(contextWindow);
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
