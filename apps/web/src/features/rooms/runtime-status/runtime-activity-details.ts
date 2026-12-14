import { isRecord } from "@linger/service-kit";

import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import type {
  RuntimeActivityContentBlock,
  RuntimeActivityEntry,
  RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import { toolNameLabel } from "./runtime-tool-presentation";
import { formatTeamHubActivityError } from "./teamhub-error";

/** Fixed daemon progress labels translated in cards and hidden once settled. */
export const FIXED_PROGRESS_LABELS: ReadonlyMap<
  string,
  Message<string>
> = new Map<string, Message<string>>([
  ["Working", m.stateWorking],
  ["Receiving output", m.progressReceivingOutput],
  ["Applying patch", m.progressApplyingPatch],
  ["Running tool", m.progressRunningTool],
  ["Running delegated task", m.progressRunningDelegatedTask],
]);

export function isEphemeralProgressLabel(detail: string): boolean {
  return FIXED_PROGRESS_LABELS.has(detail.trim());
}

const INTERNAL_INPUT_KEYS = new Set([
  "status_title",
  "status_steps",
  "status_actions",
]);
const internalInputProperty = new RegExp(
  `(?:^|[{,])\\s*["']?(?:${[...INTERNAL_INPUT_KEYS].join("|")})["']?\\s*:`,
);

const commandKeys = new Set(["command", "cmd"]);
const pathKeys = new Set([
  "file_path",
  "notebook_path",
  "path",
  "filename",
  "TargetFile",
  "Path",
  "AbsolutePath",
  "filePath",
  "paths",
]);
const shellMetadataKeys = new Set([
  ...pathKeys,
  "yield_time_ms",
  "duration_ms",
]);
const queryKeys = ["query", "pattern", "q"];
const urlKeys = ["url", "urls"];
const monospaceLabels = new Set([
  "error",
  "output",
  "command",
  "path",
  "file",
  "result",
  "response",
]);

const blockLabels = new Map<string, Message<string>>([
  ["input", m.blockInput],
  ["output", m.blockOutput],
  ["command", m.toolCommand],
  ["path", m.blockPath],
  ["file", m.blockFile],
  ["query", m.blockQuery],
  ["url", m.blockUrl],
  ["patch", m.blockPatch],
  ["diff", m.blockDiff],
  ["plan", m.blockPlan],
  ["result", m.blockResult],
  ["response", m.blockResponse],
  ["details", m.details],
  ["arguments", m.blockArguments],
]);

const fieldLabels = new Map<string, Message<string>>([
  ["command", m.toolCommand],
  ["cmd", m.toolCommand],
  ...[...pathKeys].map((key): [string, Message<string>] => [key, m.blockPath]),
  ["paths", m.fieldPaths],
  ["query", m.blockQuery],
  ["pattern", m.fieldPattern],
  ["q", m.blockQuery],
  ["url", m.blockUrl],
  ["urls", m.fieldUrls],
  ["target", m.fieldTarget],
  ["recipient", m.fieldRecipient],
  ["room_id", m.fieldRoomId],
  ["threadId", m.fieldThreadId],
  ["thread_id", m.fieldThreadId],
  ["task_name", m.fieldTaskName],
  ["agent_id", m.fieldAgentId],
  ["bundle_id", m.fieldBundleId],
  ["role", m.fieldRole],
  ["name", m.fieldName],
  ["direction", m.fieldDirection],
  ["key", m.fieldKey],
  ["keys", m.fieldKeys],
  ["actions", m.fieldActions],
  ["script", m.fieldScript],
  ["duration_ms", m.fieldDurationMs],
  ["yield_time_ms", m.fieldYieldTimeMs],
  ["plan", m.blockPlan],
  ["steps", m.fieldSteps],
  ["retry_reason", m.fieldRetryReason],
  ["error_code", m.fieldErrorCode],
]);

/** Collapses the home directory prefix for display. */
export function displayActivityPath(rawPath: string): string {
  return rawPath
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
    .replace(/^[a-z]:[/\\]Users[/\\][^/\\]+(?=[/\\]|$)/i, "~");
}

/** Reports whether a step carries detail payload worth expanding into a card. */
export function hasActivityDetails(
  entries: readonly RuntimeActivityEntry[],
  kind?: RuntimeActivityPresentation["kind"],
  outcome?: RuntimeActivityPresentation["outcome"],
): boolean {
  return entries.some((entry) => {
    if (entry.type === "progress") {
      const detail = entry.detail.trim();
      if (!detail) return false;
      if (outcome !== undefined && isEphemeralProgressLabel(detail))
        return false;
      return true;
    }
    const { block } = entry;
    if (block.label && INTERNAL_INPUT_KEYS.has(block.label.toLowerCase()))
      return false;
    const { input, rawText } = parseActivityBlock(block);
    if (isInputLabel(block.label)) {
      if (kind === "read")
        return Boolean(input && activityInputPaths(input).length > 1);
      if (kind === "command") return false;
      if (input && activityInputCommand(input)) {
        return Object.entries(input).some(
          ([key, value]) =>
            !commandKeys.has(key) &&
            !shellMetadataKeys.has(key) &&
            hasActivityFieldValue(value),
        );
      }
    }
    return input
      ? Object.values(input).some(hasActivityFieldValue)
      : Boolean(rawText.trim());
  });
}

/** Uses the original path or command as the tooltip for a quiet step. */
export function activityStepTooltip(
  entries: readonly RuntimeActivityEntry[],
  kind?: RuntimeActivityPresentation["kind"],
) {
  for (const entry of entries) {
    if (entry.type !== "content") continue;
    const { block } = entry;
    const label = block.label?.toLowerCase();
    if (isInputLabel(label) && block.format === "json") {
      const { input } = parseActivityBlock(block);
      if (!input) continue;
      const command = activityInputCommand(input);
      const [path] = activityInputPaths(input);
      const detail = kind === "read" ? (path ?? command) : (command ?? path);
      if (detail) return detail;
    } else if (
      label === "command" ||
      label === "path" ||
      label === "file" ||
      (isInputLabel(label) && (kind === "command" || kind === "read"))
    ) {
      const detail = block.content;
      if (detail.trim()) return detail;
    }
  }
  return undefined;
}

function isInputLabel(label?: string) {
  const normalized = label?.toLowerCase();
  return !normalized || normalized === "input" || normalized === "arguments";
}

function parseActivityBlock(block: RuntimeActivityContentBlock) {
  const { content } = block;
  if (block.format !== "json") return { rawText: content };
  let removed = false;
  try {
    const parsed: unknown = JSON.parse(content, (key, value: unknown) => {
      if (!INTERNAL_INPUT_KEYS.has(key)) return value;
      removed = true;
      return undefined;
    });
    if (isRecord(parsed)) return { input: parsed, rawText: "" };
    return { rawText: removed ? JSON.stringify(parsed) : content };
  } catch {
    return {
      rawText:
        isInputLabel(block.label) && internalInputProperty.test(content)
          ? ""
          : content,
    };
  }
}

/** Gets display text for native JSON arguments that have no named fields. */
export function activityJSONInputText(content: string) {
  return parseActivityBlock({ content, format: "json", label: "Input" })
    .rawText;
}

function hasActivityFieldValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasActivityFieldValue);
  if (isRecord(value)) return Object.values(value).some(hasActivityFieldValue);
  return Boolean(String(value).trim());
}

function fieldLabel(t: Translate, key: string) {
  const label = fieldLabels.get(key);
  return label
    ? t(label)
    : toolNameLabel(key.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase());
}

function fieldValue(t: Translate, key: string, value: unknown): string {
  if (Array.isArray(value)) {
    const values = value.flatMap((item) => {
      const text = fieldValue(t, "", item);
      return text.trim() ? [text] : [];
    });
    if (key === "plan" || key === "steps") {
      return values.map((item) => "• " + item).join("\n");
    }
    if (key === "keys") return values.join(" + ");
    if (key === "paths" || key === "urls") return values.join("\n");
    return values.join(", ");
  }
  if (isRecord(value))
    return copyActivityFields(activityDetailFields(t, value), ", ");
  return String(value);
}

export interface ActivityDetailField {
  key: string;
  label: string;
  text: string;
}

export function activityDetailFields(
  t: Translate,
  input: Record<string, unknown>,
): ActivityDetailField[] {
  return Object.entries(input).flatMap(([key, value]) => {
    if (INTERNAL_INPUT_KEYS.has(key)) return [];
    const text = fieldValue(t, key, value);
    return text.trim() ? [{ key, label: fieldLabel(t, key), text }] : [];
  });
}

export function copyActivityFields(
  fields: readonly ActivityDetailField[],
  separator = "\n",
) {
  return fields.map(({ label, text }) => label + ": " + text).join(separator);
}

function nonEmptyStrings(value: unknown) {
  const values = Array.isArray(value) ? value : [value];
  return values.filter(
    (item): item is string => typeof item === "string" && Boolean(item.trim()),
  );
}

function firstContentLine(text: string) {
  return text
    .split("\n")
    .find((line) => line.trim())
    ?.trim();
}

function activityInputCommand(input: Record<string, unknown>) {
  return [...commandKeys].flatMap((key) => nonEmptyStrings(input[key]))[0];
}

function activityInputPaths(input: Record<string, unknown>) {
  return [
    ...new Set([...pathKeys].flatMap((key) => nonEmptyStrings(input[key]))),
  ];
}

export function activityBlockDetail(
  t: Translate,
  kind: RuntimeActivityPresentation["kind"],
  block: RuntimeActivityContentBlock,
  options?: { isTeamHub?: boolean },
) {
  const normalized = block.label?.toLowerCase();
  if (normalized && INTERNAL_INPUT_KEYS.has(normalized)) return undefined;
  const isInput = isInputLabel(block.label);
  const isFile = kind === "read" || kind === "file_change";
  const isSearch = kind === "search" || kind === "browse";
  const isDiff = normalized === "diff" || normalized === "patch";
  const { input, rawText: parsedRawText } = parseActivityBlock(block);
  const rawText =
    normalized === "error"
      ? (formatTeamHubActivityError(
          t,
          parsedRawText,
          Boolean(options?.isTeamHub),
        ) ?? parsedRawText)
      : parsedRawText;
  const command = isInput && input ? activityInputCommand(input) : undefined;
  const paths =
    isInput && input && isFile && (!command || kind === "read")
      ? activityInputPaths(input)
      : [];
  const pathText = paths.join("\n");
  const fields = input
    ? activityDetailFields(t, input).filter(
        ({ key }) =>
          !(command && (commandKeys.has(key) || shellMetadataKeys.has(key))) &&
          !(pathText && pathKeys.has(key)),
      )
    : [];
  if (!rawText.trim() && !command && !pathText && !fields.length)
    return undefined;

  let headerText: string | undefined;
  let headerTitle: string | undefined;
  let monoHeader = false;
  let wrapHeader = false;
  const text = pathText || command || rawText;
  if (
    paths.length ||
    (isFile &&
      rawText &&
      (normalized === "path" ||
        normalized === "file" ||
        (isInput && block.format !== "json")))
  ) {
    headerTitle =
      paths[0] ?? rawText.split(/\r?\n/).find((line) => line.trim());
    headerText = headerTitle && displayActivityPath(headerTitle);
    monoHeader = true;
  } else if (
    command ||
    (rawText &&
      ((normalized === "command" && (kind === "command" || isFile)) ||
        (kind === "command" && isInput && block.format !== "json")))
  ) {
    headerText = command ?? rawText;
    monoHeader = true;
    wrapHeader = true;
  } else if (isSearch) {
    const keys =
      kind === "browse"
        ? [...urlKeys, ...queryKeys]
        : [...queryKeys, ...urlKeys];
    headerText =
      isInput && input
        ? keys.flatMap((key) => nonEmptyStrings(input[key]))[0]
        : normalized === "query" || normalized === "url"
          ? firstContentLine(text)
          : undefined;
  }

  const headerShowsText =
    text === (headerTitle ?? headerText) && (isInput || monoHeader);
  const headerField =
    isInput && isSearch && !command && headerText
      ? fields.find(
          ({ key, text }) =>
            text === headerText &&
            (queryKeys.includes(key) || urlKeys.includes(key)),
        )
      : undefined;
  const displayLabel =
    block.label &&
    normalized !== "error" &&
    !(isInput && (input || headerText));
  const labelMessage = normalized ? blockLabels.get(normalized) : undefined;
  const label = displayLabel
    ? labelMessage
      ? t(labelMessage)
      : block.label
    : undefined;
  return {
    copyText: [text, copyActivityFields(fields)].filter(Boolean).join("\n"),
    danger: normalized === "error",
    fields: headerField
      ? fields.filter((field) => field !== headerField)
      : fields,
    headerText,
    headerTitle,
    isDiff,
    label: headerShowsText ? undefined : label,
    monoBody: Boolean(
      monoHeader ||
      (normalized && monospaceLabels.has(normalized)) ||
      block.format !== "text",
    ),
    monoHeader,
    standaloneBody:
      headerShowsText || headerField ? { fields, label, text } : undefined,
    text: headerShowsText ? "" : text,
    wrapHeader,
  };
}
