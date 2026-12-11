import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { parseTeamHubMessageDelivery } from "../../runtime-status/teamhub-command";
import { nativeToolKind } from "../../runtime-status/runtime-tool-presentation";
import { runPanelMessages as m } from "./run-panel.messages";

// Reads native Runtime history records of every Runtime's shape: Codex
// response items, Claude Code transcript lines, Pi session messages, and
// Antigravity transcript entries.

type HistoryCategory = TeamHubMessageActivityRecord["category"];

/** The shell command a native tool call ran, for any Runtime's shape. */
export function nativeCommand(record: TeamHubMessageActivityRecord) {
  const payload = nativePayload(record);
  const invocation = asObject(payload?.invocation);
  const block = nativeContentBlock(record, payload);
  const input =
    asObject(block?.input) ??
    asObject(block?.arguments) ??
    asObject(payload?.args) ??
    parseObject(invocation?.arguments) ??
    parseObject(payload?.arguments) ??
    asObject(payload?.action) ??
    payload;
  const command = input?.CommandLine ?? input?.cmd ?? input?.command;
  if (typeof command !== "string" && !Array.isArray(command)) return undefined;
  if (Array.isArray(command) && !command.every(isString)) return undefined;
  const text = typeof command === "string" ? command : command.join(" ");
  if (!text.trim()) return undefined;
  const name =
    stringValue(invocation?.tool) ??
    record.tool_name ??
    stringValue(block?.name) ??
    stringValue(payload?.name) ??
    record.native_type.split(".").at(-1) ??
    "";
  const shell =
    name === "exec" ||
    nativeToolKind(name, stringValue(invocation?.server)) === "command";
  const delivery =
    record.category === "tool_call" && shell
      ? parseTeamHubMessageDelivery(command)
      : undefined;
  return {
    text,
    messageDelivery: delivery !== undefined,
    messageText: delivery?.messageText,
  };
}

export function nativeOutput(record: TeamHubMessageActivityRecord) {
  const payload = nativePayload(record);
  const block = nativeContentBlock(record, payload);
  return (
    stringValue(payload?.output) ??
    textContent(block?.content) ??
    textContent(payload?.content)
  );
}

export function parseObject(value: unknown) {
  if (typeof value !== "string") return asObject(value);
  try {
    return asObject(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function activityMessageText(
  t: Translate,
  record: TeamHubMessageActivityRecord,
) {
  const payload = nativePayload(record);
  return (
    stringValue(payload?.message) ??
    stringValue(payload?.text) ??
    textContent(payload?.content) ??
    t(m.noMessageText)
  );
}

export function nativePayload(record: TeamHubMessageActivityRecord) {
  const nativeRecord = asObject(record.native_record);
  return (
    asObject(nativeRecord?.payload) ??
    asObject(nativeRecord?.message) ??
    nativeRecord
  );
}

function contentBlockCategory(type: unknown): HistoryCategory | undefined {
  switch (type) {
    case "text":
      return "message";
    case "thinking":
    case "redacted_thinking":
      return "reasoning";
    case "tool_use":
    case "server_tool_use":
    case "toolCall":
      return "tool_call";
    case "tool_result":
      return "tool_result";
    default:
      if (typeof type === "string" && type.endsWith("_tool_result")) {
        return "tool_result";
      }
      return undefined;
  }
}

function contentBlockRecords(
  record: TeamHubMessageActivityRecord,
): TeamHubMessageActivityRecord[] {
  const native = asObject(record.native_record);
  if (native?.type === "PLANNER_RESPONSE") {
    const expanded = antigravityPlannerRecords(record, native);
    if (expanded.length > 0) return expanded;
    return [record];
  }
  const blocks = messageContentBlocks(record);
  if (!blocks) return [record];
  const message = asObject(native!.message)!;
  return blocks.flatMap((block) => {
    const category = contentBlockCategory(block.type);
    if (!category) return [];
    const callId = stringValue(
      category === "tool_result" ? (block.tool_use_id ?? block.id) : block.id,
    );
    return [
      {
        ...record,
        category,
        tool_call_id: callId,
        tool_name:
          stringValue(block.name) ??
          (callId && callId === record.tool_call_id
            ? record.tool_name
            : undefined),
        native_record: {
          ...native!,
          message: { ...message, content: [block] },
        },
      },
    ];
  });
}

function antigravityPlannerRecords(
  record: TeamHubMessageActivityRecord,
  native: JsonObject,
): TeamHubMessageActivityRecord[] {
  const { tool_calls: rawToolCalls, ...base } = native;
  const result: TeamHubMessageActivityRecord[] = [];
  if (typeof native.content === "string" && native.content.trim().length > 0) {
    result.push({
      ...record,
      category: "message",
      role: "assistant",
      tool_call_id: undefined,
      tool_name: undefined,
      native_record: base,
    });
  }
  if (Array.isArray(rawToolCalls)) {
    const { content: _content, ...toolBase } = base;
    for (let toolIndex = 0; toolIndex < rawToolCalls.length; toolIndex += 1) {
      const call = asObject(rawToolCalls[toolIndex]);
      if (!call) continue;
      const name = stringValue(call.name);
      const rawArgs = asObject(call.args);
      const args = rawArgs ? decodeAntigravityArgs(rawArgs) : undefined;
      result.push({
        ...record,
        category: "tool_call",
        role: "assistant",
        tool_call_id:
          stringValue(call.id) ??
          `antigravity-tool-${record.ordinal}-${toolIndex}`,
        tool_name: name,
        native_record: {
          ...toolBase,
          ...(name !== undefined ? { name } : {}),
          ...(args !== undefined ? { args } : {}),
        },
      });
    }
  }
  return result;
}

/**
 * Antigravity transcripts serialize string values inside
 * `PLANNER_RESPONSE.tool_calls[*].args` as JSON string literals. Unwrap those
 * while leaving plain strings and non-string values unchanged.
 */
function decodeAntigravityArgs(args: JsonObject): JsonObject {
  const decoded: JsonObject = {};
  for (const [key, value] of Object.entries(args)) {
    decoded[key] = decodeAntigravityArgValue(value);
  }
  return decoded;
}

function decodeAntigravityArgValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeAntigravityArgValue);
  }
  const object = asObject(value);
  if (object) {
    return decodeAntigravityArgs(object);
  }
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    trimmed.length < 2 ||
    !trimmed.startsWith('"') ||
    !trimmed.endsWith('"')
  ) {
    return value;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : value;
  } catch {
    return value;
  }
}

export function reasoningText(
  t: Translate,
  record: TeamHubMessageActivityRecord,
): string | undefined {
  const payload = nativePayload(record);
  const block = nativeContentBlock(record, payload);
  if (block?.type === "thinking" || block?.type === "redacted_thinking") {
    return thinkingSummary(block) ?? t(m.thinkingHidden);
  }
  return stringValue(payload?.text) ?? textContent(payload?.summary);
}

export function nativeContentBlock(
  record: TeamHubMessageActivityRecord,
  payload: JsonObject | undefined,
) {
  if (!Array.isArray(payload?.content)) return undefined;
  const blocks = payload.content.flatMap((value) => {
    const block = asObject(value);
    return block ? [block] : [];
  });
  switch (record.category) {
    case "tool_call":
      return blocks.find(
        (block) =>
          contentBlockCategory(block.type) === "tool_call" &&
          (!record.tool_call_id || block.id === record.tool_call_id),
      );
    case "tool_result":
      return blocks.find(
        (block) =>
          contentBlockCategory(block.type) === "tool_result" &&
          (!record.tool_call_id ||
            (block.tool_use_id ?? block.id) === record.tool_call_id),
      );
    case "reasoning":
      return blocks.find(
        (block) =>
          block.type === "thinking" || block.type === "redacted_thinking",
      );
    default:
      return undefined;
  }
}

export function isUserMessage(record: TeamHubMessageActivityRecord) {
  return record.role === "user" || record.native_type.endsWith(".user_message");
}

export function isAssistantMessage(record: TeamHubMessageActivityRecord) {
  return (
    record.role === "assistant" || record.native_type.endsWith(".agent_message")
  );
}

export function isEventRecord(record: TeamHubMessageActivityRecord) {
  return record.native_type.startsWith("event_msg.");
}

const FAILED_TOOL_STATUSES = new Set([
  "failed",
  "error",
  "cancelled",
  "canceled",
  "declined",
  "ERROR",
  "CORTEX_STEP_STATUS_ERROR",
  "CANCELED",
  "CANCELLED",
]);

/** Whether a native tool result record reports a failed, denied, or canceled call. */
export function nativeToolResultFailed(
  record: TeamHubMessageActivityRecord,
): boolean {
  const native = asObject(record.native_record);
  const payload = nativePayload(record);
  const block = nativeContentBlock(record, payload);
  if (
    block?.is_error === true ||
    payload?.is_error === true ||
    payload?.isError === true ||
    native?.isError === true ||
    native?.is_error === true
  ) {
    return true;
  }
  const blockContent = asObject(block?.content);
  if (blockContent) {
    if (stringValue(blockContent.error_code)) return true;
    const contentType = stringValue(blockContent.type);
    if (contentType && contentType.endsWith("_error")) return true;
  }
  const payloadStatus = stringValue(payload?.status);
  if (payloadStatus && FAILED_TOOL_STATUSES.has(payloadStatus)) return true;
  const nativeStatus = stringValue(native?.status);
  if (nativeStatus && FAILED_TOOL_STATUSES.has(nativeStatus)) return true;
  if (typeof payload?.exit_code === "number" && payload.exit_code !== 0) {
    return true;
  }
  if (typeof native?.exit_code === "number" && native.exit_code !== 0) {
    return true;
  }
  return false;
}

/** Whether Daemon page-fitting omitted this native record because of its size. */
export function isOmittedTooLarge(
  record: TeamHubMessageActivityRecord,
): boolean {
  const native = asObject(record.native_record);
  if (native?.omitted_too_large === true) return true;
  return record.redacted_fields.some(
    (field) => field.reason === "omitted_too_large" && field.path === "",
  );
}

function textContent(value: unknown): string | undefined {
  const parts = collectText(value).filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function collectText(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectText);
  const object = asObject(value);
  if (!object) return [];
  if (typeof object.text === "string") return [object.text];
  return object.content === undefined ? [] : collectText(object.content);
}

export interface IndexedActivityRecord {
  record: TeamHubMessageActivityRecord;
  result?: TeamHubMessageActivityRecord;
  position: number;
}

interface ToolOccurrence extends IndexedActivityRecord {
  turn?: string;
  parent?: string | null;
}

function toolScope(record: TeamHubMessageActivityRecord) {
  const native = record.native_record;
  const payload = nativePayload(record);
  const block = nativeContentBlock(record, payload);
  const turn = record.turn_id;
  // Without a prompt, some Runtimes put the individual transcript row ID in turn_id.
  const rowTurn =
    (native.type === "message" && turn === native.id) ||
    ((native.type === "assistant" || native.type === "user") &&
      turn === native.uuid) ||
    ((native.type === "PLANNER_RESPONSE" || native.type === "GENERIC") &&
      turn ===
        (typeof native.step_index !== "number"
          ? `ordinal-${record.ordinal}`
          : `step-${native.step_index}`));
  return {
    turn:
      stringValue(block?.turn_id) ??
      (rowTurn ? undefined : turn) ??
      stringValue(payload?.turn_id ?? native.turn_id),
    parent: [
      block?.parent_tool_use_id,
      native.parent_tool_use_id,
      payload?.parent_tool_use_id,
    ].find(
      (id): id is string | null =>
        id === null || (typeof id === "string" && id.length > 0),
    ),
  };
}

function compatible(left: ToolOccurrence, right: ToolOccurrence) {
  return (
    (!left.turn || !right.turn || left.turn === right.turn) &&
    (left.parent === undefined ||
      right.parent === undefined ||
      left.parent === right.parent)
  );
}

function sameNativeRecord(
  left: TeamHubMessageActivityRecord,
  right: TeamHubMessageActivityRecord,
) {
  if (left === right) return true;
  if (
    left.tool_name !== right.tool_name ||
    left.native_type !== right.native_type ||
    nativeToolResultFailed(left) !== nativeToolResultFailed(right)
  )
    return false;
  // Transport timestamps can differ when a Runtime replays the same content block.
  const leftPayload = nativePayload(left);
  const rightPayload = nativePayload(right);
  return (
    JSON.stringify(nativeContentBlock(left, leftPayload) ?? leftPayload) ===
    JSON.stringify(nativeContentBlock(right, rightPayload) ?? rightPayload)
  );
}

/** Collapse copies of one native record without crossing a reused ID's result boundary. */
function uniqueOccurrences(
  entries: ToolOccurrence[],
  hidden: Set<ToolOccurrence>,
  boundaries: ToolOccurrence[] = [],
) {
  const unique: ToolOccurrence[] = [];
  for (const entry of entries) {
    const matches = unique.filter((other) => compatible(other, entry));
    const latest = matches.at(-1);
    const hasInterveningBoundary = (other: ToolOccurrence) =>
      boundaries.some(
        (result) =>
          result.position > other.position &&
          result.position < entry.position &&
          compatible(result, other),
      );
    const identical = matches.filter((other) =>
      sameNativeRecord(other.record, entry.record),
    );
    const copy =
      identical.find((other) => !hasInterveningBoundary(other)) ??
      identical.find(
        (other) =>
          other.result &&
          entry.result &&
          !isOmittedTooLarge(other.result) &&
          !isOmittedTooLarge(entry.result) &&
          sameNativeRecord(other.result, entry.result),
      );
    const placeholder =
      latest &&
      (isOmittedTooLarge(latest.record) || isOmittedTooLarge(entry.record)) &&
      !hasInterveningBoundary(latest);
    const prior = copy ?? (placeholder ? latest : undefined);
    if (!prior) {
      unique.push(entry);
      continue;
    }
    if (isOmittedTooLarge(prior.record)) prior.record = entry.record;
    if (!prior.result || isOmittedTooLarge(prior.result))
      prior.result = entry.result ?? prior.result;
    prior.turn ??= entry.turn;
    if (prior.parent === undefined) prior.parent = entry.parent;
    hidden.add(entry);
  }
  return unique;
}

function matchingCall(calls: ToolOccurrence[], result: ToolOccurrence) {
  // Among equally scoped matches use the nearest preceding call, or the
  // first following call when the transcript reports a result out of order.
  let best: ToolOccurrence | undefined;
  let bestScope = -1;
  for (const call of calls) {
    if (!compatible(call, result)) continue;
    const scope =
      Number(Boolean(call.turn && result.turn)) +
      Number(call.parent !== undefined && result.parent !== undefined);
    if (
      scope > bestScope ||
      (scope === bestScope && call.position < result.position)
    ) {
      best = call;
      bestScope = scope;
    }
  }
  return best;
}

function pairOccurrences(group: ToolOccurrence[], hidden: Set<ToolOccurrence>) {
  const results = group.filter(
    (entry) => entry.record.category === "tool_result",
  );
  const calls = group.filter((entry) => entry.record.category === "tool_call");
  const byCall = new Map<ToolOccurrence | undefined, ToolOccurrence[]>();
  for (const result of results) {
    const call = matchingCall(calls, result);
    if (call) {
      call.turn ??= result.turn;
      if (call.parent === undefined) call.parent = result.parent;
    }
    const matches = byCall.get(call);
    if (matches) matches.push(result);
    else byCall.set(call, [result]);
  }
  for (const [call, matches] of byCall) {
    const distinct = uniqueOccurrences(matches, hidden);
    if (!call) continue;
    call.result = distinct.at(-1)!.record;
    for (const match of distinct) hidden.add(match);
  }
  // Pair before folding repeated calls: identical inputs can have different outcomes.
  for (const call of uniqueOccurrences(calls, hidden, results)) {
    if (!call.result) continue;
    if (isOmittedTooLarge(call.result)) {
      const omitted = results.find((entry) => entry.record === call.result);
      if (omitted && !isOmittedTooLarge(call.record)) hidden.delete(omitted);
    } else if (isOmittedTooLarge(call.record)) {
      call.record = call.result;
    }
  }
}

/** Ordered display occurrences, with a result attached only to its own call. */
export function indexToolCalls(
  records: readonly TeamHubMessageActivityRecord[],
): IndexedActivityRecord[] {
  const ordered = [...records]
    .sort((a, b) => a.ordinal - b.ordinal)
    .flatMap(contentBlockRecords);
  const entries: ToolOccurrence[] = ordered.map((record, position) => ({
    record,
    position,
    ...(record.category === "tool_result" ? { result: record } : {}),
  }));
  const groups = new Map<string, ToolOccurrence[]>();
  for (const entry of entries) {
    const { record } = entry;
    if (
      !record.tool_call_id ||
      (record.category !== "tool_call" && record.category !== "tool_result")
    )
      continue;
    Object.assign(entry, toolScope(record));
    const group = groups.get(record.tool_call_id);
    if (group) group.push(entry);
    else groups.set(record.tool_call_id, [entry]);
  }
  const hidden = new Set<ToolOccurrence>();
  for (const group of groups.values()) {
    if (group.length > 1) pairOccurrences(group, hidden);
  }
  return entries.filter((entry) => !hidden.has(entry));
}

type JsonObject = Record<string, unknown>;

/**
 * The content blocks of a Runtime that records a whole message per line:
 * Claude Code's user and assistant lines, and Pi's assistant messages. A Pi
 * tool result is its own line, already a tool_result record.
 */
function messageContentBlocks(
  record: TeamHubMessageActivityRecord,
): JsonObject[] | undefined {
  const native = asObject(record.native_record);
  const message = asObject(native?.message);
  const claudeLine = native?.type === "user" || native?.type === "assistant";
  const piAssistant =
    native?.type === "message" && message?.role === "assistant";
  if (!claudeLine && !piAssistant) return undefined;
  if (typeof message?.content === "string")
    return [{ type: "text", text: message.content }];
  return Array.isArray(message?.content)
    ? message.content.flatMap((value) => {
        const block = asObject(value);
        return block ? [block] : [];
      })
    : undefined;
}

export function thinkingSummary(block: JsonObject): string | undefined {
  if (typeof block.summary === "string") return block.summary;
  if (!Array.isArray(block.summary)) return undefined;
  return (
    block.summary
      .flatMap((part) => {
        const text = asObject(part)?.text;
        return typeof text === "string" ? [text] : [];
      })
      .join("\n\n") || undefined
  );
}

export function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

export function stringValue(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
