import { isRecord } from "@linger/service-kit";

import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { isAbnormalActivityOutcome } from "./runtime-live-status";
import type {
  RuntimeActivityContentBlock,
  RuntimeActivityEntry,
  RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import { toolNameLabel } from "./runtime-tool-presentation";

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
const queryKeys = ["query", "pattern", "q"];
const urlKeys = ["url", "urls"];

const blockLabels = new Map<string, Message<string>>([
  ["input", m.blockInput],
  ["output", m.blockOutput],
  ["error", m.blockError],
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

/** Reports whether a step carries detail payload worth expanding into a card. */
export function hasActivityDetails(
  entries: readonly RuntimeActivityEntry[],
  outcome?: RuntimeActivityPresentation["outcome"],
): boolean {
  return (
    isAbnormalActivityOutcome(outcome) ||
    entries.some((entry) => {
      if (entry.type === "progress") return true;
      const { block } = entry;
      if (block.label && INTERNAL_INPUT_KEYS.has(block.label.toLowerCase()))
        return false;
      if (block.format === "json") {
        const fields = parseActivityFields(block.content);
        if (fields)
          return !isInputLabel(block.label) || Object.keys(fields).length > 0;
      }
      return Boolean(activityDetailText(block.content));
    })
  );
}

function isInputLabel(label?: string) {
  const normalized = label?.toLowerCase();
  return !normalized || normalized === "input" || normalized === "arguments";
}

function parseActivityFields(content: string) {
  try {
    const parsed: unknown = JSON.parse(content, (key, value: unknown) =>
      INTERNAL_INPUT_KEYS.has(key) ? undefined : value,
    );
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Omit raw payloads that would put private protocol properties back on display. */
export function activityDetailText(content: string) {
  return internalInputProperty.test(content) ? "" : content;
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
      return text ? [text] : [];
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
  return activityDetailText(String(value));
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
    return text ? [{ key, label: fieldLabel(t, key), text }] : [];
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
    (item): item is string =>
      typeof item === "string" &&
      Boolean(item.trim()) &&
      Boolean(activityDetailText(item)),
  );
}

function firstContentLine(text: string) {
  return text
    .split("\n")
    .find((line) => line.trim())
    ?.trim();
}

function fileCommandHeading(command: string) {
  const line = firstContentLine(command);
  // A simple cat has one unambiguous path. Keep more complex shell syntax as written.
  return line?.match(/^cat[ \t]+(?:--[ \t]+)?([./\w][./\w-]*)$/)?.[1] ?? line;
}

export function activityBlockDetail(
  t: Translate,
  kind: RuntimeActivityPresentation["kind"],
  block: RuntimeActivityContentBlock,
) {
  const normalized = block.label?.toLowerCase();
  if (normalized && INTERNAL_INPUT_KEYS.has(normalized)) return undefined;
  const isInput = isInputLabel(block.label);
  const isFile = kind === "read" || kind === "file_change";
  const isCommand = kind === "command";
  const isSearch = kind === "search" || kind === "browse";
  const isDiff = normalized === "diff" || normalized === "patch";
  const input =
    block.format === "json" ? parseActivityFields(block.content) : undefined;
  const command =
    isInput && input
      ? [...commandKeys].flatMap((key) => nonEmptyStrings(input[key]))[0]
      : undefined;
  const paths =
    isInput && isFile && input
      ? [
          ...new Set(
            [...pathKeys].flatMap((key) => nonEmptyStrings(input[key])),
          ),
        ]
      : [];
  const pathText = paths.join("\n");
  const primaryText =
    isCommand || isFile ? [command, pathText].filter(Boolean).join("\n") : "";
  const text = input ? primaryText : activityDetailText(block.content);
  const fields = input
    ? activityDetailFields(t, input).filter(
        ({ key }) =>
          !(primaryText && command && commandKeys.has(key)) &&
          !(pathText && pathKeys.has(key)),
      )
    : [];
  if (!text && !fields.length && !(input && !isInput)) return undefined;

  let headerText: string | undefined;
  let monoHeader = false;
  if (
    isCommand &&
    (primaryText ||
      normalized === "command" ||
      (isInput && block.format !== "json"))
  ) {
    headerText = firstContentLine(text);
    monoHeader = true;
  } else if (
    isFile &&
    (primaryText ||
      normalized === "path" ||
      normalized === "file" ||
      normalized === "command" ||
      (isInput && block.format !== "json"))
  ) {
    const shell = command || normalized === "command";
    headerText =
      paths[0] ?? (shell ? fileCommandHeading(text) : firstContentLine(text));
    monoHeader = Boolean(
      shell ||
      headerText?.includes("/") ||
      headerText?.includes("\\") ||
      kind === "file_change",
    );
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

  const displayLabel = block.label && !(isInput && (input || headerText));
  const labelMessage = normalized ? blockLabels.get(normalized) : undefined;
  return {
    copyText:
      primaryText ||
      [text, copyActivityFields(fields)].filter(Boolean).join("\n"),
    danger: normalized === "error",
    fields,
    headerText,
    isDiff,
    label: displayLabel
      ? labelMessage
        ? t(labelMessage)
        : block.label
      : undefined,
    monoBody: Boolean(
      primaryText ||
      ((isCommand || isFile) && headerText) ||
      block.format !== "text",
    ),
    monoHeader,
    text,
  };
}
