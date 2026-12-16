import {
  BookOpen01Icon,
  BubbleChatIcon,
  CheckListIcon,
  CommandLineIcon,
  FileEditIcon,
  Globe02Icon,
  Image01Icon,
  RefreshIcon,
  Search01Icon,
  SearchVisualIcon,
  UserGroupIcon,
  UserIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";

import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import type {
  RuntimeActivityEntry,
  RuntimeActivityPresentation,
  RuntimeActivityProgress,
} from "./runtime-presentation-events";
import {
  runtimeStatusMessages as m,
  statusActionDetailMessages,
  statusActionFailedDetailMessages,
  statusActionFailedMessages,
  statusActionMessages,
} from "./runtime-status.messages";
import { extractTeamHubWebOpenSite } from "./teamhub-command";
import { commandFromActivityEntries } from "./teamhub-error";

const presentations = {
  command: { glyph: CommandLineIcon, label: m.toolCommand },
  read: { glyph: BookOpen01Icon, label: m.toolRead },
  edit: { glyph: FileEditIcon, label: m.toolEdit },
  search: { glyph: Search01Icon, label: m.toolSearch },
  browser: { glyph: Globe02Icon, label: m.toolBrowser },
  message: { glyph: BubbleChatIcon, label: m.toolMessage },
  message_read: { glyph: BubbleChatIcon, label: m.toolMessageRead },
  delegation: { glyph: UserGroupIcon, label: m.toolDelegation },
  image: { glyph: Image01Icon, label: m.toolImage },
  interaction: { glyph: UserIcon, label: m.toolInteraction },
  recovery: { glyph: RefreshIcon, label: m.toolRecovery },
  review: { glyph: SearchVisualIcon, label: m.toolReview },
  tool: { glyph: Wrench01Icon, label: m.tool },
};
export type ToolCategory = keyof typeof presentations;

// The Computer classifies each Runtime's tools into these runtime-neutral kinds.
const kinds: Record<string, ToolCategory> = {
  command: "command",
  read: "read",
  file_change: "edit",
  search: "search",
  browse: "browser",
  message: "message",
  message_read: "message_read",
  image: "image",
  delegation: "delegation",
  response: "message",
  interaction: "interaction",
  recovery: "recovery",
  review: "review",
  tool: "tool",
};

const RETRY_REASON_MESSAGES: Readonly<Record<string, Message<string>>> = {
  network_error: m.retryingModelConnection,
  rate_limited: m.retryingModelRateLimited,
  model_service_error: m.retryingModelServiceError,
  retrying: m.retryingModelRequest,
};

/**
 * Resolves the localized status message for a model retry recovery activity
 * from its structured JSON content block (`retry_reason`), never from prose.
 */
export function recoveryRetryMessage(
  entries: readonly RuntimeActivityEntry[] = [],
): Message<string> | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.type !== "content" || entry.block.format !== "json") {
      continue;
    }
    const fields = inputFields(entry.block.content);
    const reason =
      typeof fields.retry_reason === "string" ? fields.retry_reason.trim() : "";
    if (reason && Object.hasOwn(RETRY_REASON_MESSAGES, reason)) {
      return RETRY_REASON_MESSAGES[reason];
    }
  }
  return undefined;
}

const activeSummaries: Record<ToolCategory, Message<string>> = {
  command: m.summaryCommand,
  read: m.summaryRead,
  edit: m.summaryEdit,
  search: m.summarySearch,
  browser: m.summaryBrowser,
  message: m.summaryMessage,
  message_read: m.readingMessages,
  delegation: m.summaryDelegation,
  image: m.workingWithImages,
  interaction: m.stateWaitingForInput,
  recovery: m.recoveringTask,
  review: m.reviewingResults,
  tool: m.summaryTool,
};

const settledSummaries: Record<ToolCategory, Message<string>> = {
  command: m.summaryCommandDone,
  read: m.summaryReadDone,
  edit: m.summaryEditDone,
  search: m.summarySearchDone,
  browser: m.summaryBrowserDone,
  message: m.summaryMessageDone,
  message_read: m.readingMessagesDone,
  delegation: m.summaryDelegationDone,
  image: m.workingWithImagesDone,
  interaction: m.stateWaitingForInput,
  recovery: m.recoveringTaskDone,
  review: m.reviewingResultsDone,
  tool: m.summaryToolDone,
};

const failedSummaries: Readonly<
  Partial<Record<ToolCategory, Message<string>>>
> = {
  search: m.summarySearchFailed,
  browser: m.summaryBrowserFailed,
  message: m.summaryMessageFailed,
};

interface StatusAction {
  id: string;
  target?: string;
  count?: number;
}

const fixedActions: Readonly<Partial<Record<string, Message<string>>>> = {
  ...statusActionMessages,
  ...statusActionFailedMessages,
  read_files: m.summaryRead,
  read_files_done: m.summaryReadDone,
  teamhub_read_messages: m.readingMessages,
  teamhub_read_messages_done: m.readingMessagesDone,
};

type DetailMessage = Message<`${string}{${"target" | "count"}}${string}`>;
const actionDetails: Readonly<Partial<Record<string, DetailMessage>>> = {
  ...statusActionDetailMessages,
  ...statusActionFailedDetailMessages,
};

const mediaActions = new Set([
  "media_check_models",
  "media_check_job",
  "media_generate",
]);

function normalizeStatusAction(
  action: StatusAction,
  command?: string | string[],
): { action: StatusAction; upgradedBrowse: boolean } {
  if (action.id === "teamhub_open_web") {
    const site =
      action.target ||
      (command ? extractTeamHubWebOpenSite(command) : undefined);
    return {
      action: { id: "fetch_web", ...(site ? { target: site } : {}) },
      upgradedBrowse: true,
    };
  }
  return { action, upgradedBrowse: false };
}

export function formatStatusAction(
  t: Translate,
  { id, target, count }: StatusAction,
  { active, failed = false }: { active: boolean; failed?: boolean },
): string | undefined {
  const suffixes = active ? [""] : failed ? ["_failed", "_done"] : ["_done"];
  if (id === "read_files" && target) {
    return t(active ? m.readFileActive : m.readFileDone, { name: target });
  }
  const detailId = id === "search_web" && target ? "search_text" : id;
  for (const suffix of suffixes) {
    const detailKey = target
      ? `${detailId}_target${suffix}`
      : count !== undefined && count > 1
        ? `${detailId}_count${suffix}`
        : "";
    if (Object.hasOwn(actionDetails, detailKey)) {
      return t(actionDetails[detailKey]!, {
        target: target ?? "",
        count: count ?? 0,
      });
    }
  }
  if (mediaActions.has(id) && target !== "image" && target !== "video") {
    return undefined;
  }
  for (const suffix of suffixes) {
    const key = mediaActions.has(id)
      ? `${id}_${target}${suffix}`
      : `${id}${suffix}`;
    if (Object.hasOwn(fixedActions, key)) return t(fixedActions[key]!);
  }
  return undefined;
}

// The active English sources also serve as the old Daemon's wire spellings.
const legacyFixedActions = new Map(
  Object.entries(fixedActions).flatMap(
    ([id, message]): [string, StatusAction][] => {
      if (!message || id.endsWith("_done") || id.endsWith("_failed")) return [];
      const media = /^(media_.+)_(image|video)$/.exec(id);
      return [
        [message.source, media ? { id: media[1]!, target: media[2]! } : { id }],
      ];
    },
  ),
);

const legacyConnectorTargets = new Set([
  "Feishu Mail",
  "Figma",
  "Calendar",
  "Google Drive",
  "GitHub",
  "Gmail",
  "Notion",
  "Outlook",
  "Slack",
]);

const legacyDetails = [
  [
    m.readFileActive.source.replace("{name}", "{target}"),
    "read_files",
    "target",
  ],
  ...Object.entries(statusActionDetailMessages).flatMap(([key, message]) => {
    const match = /^(.+)_(target|count)$/.exec(key);
    return match ? [[message.source, match[1]!, match[2]!]] : [];
  }),
] as const;

/** Compatibility for English steps emitted by Daemons without status_actions. */
export function parseLegacyStatusStep(text: string): StatusAction | undefined {
  text = text.trim();
  const fixed = legacyFixedActions.get(text);
  if (fixed) return fixed;

  // Counts outrank single targets, and known Connector names disambiguate
  // `Updating Slack` from the legacy named Agent operation.
  let named: StatusAction | undefined;
  for (const [template, id, parameter] of legacyDetails) {
    const [prefix = "", suffix = ""] = template.split(`{${parameter}}`);
    if (!text.startsWith(prefix) || !text.endsWith(suffix)) continue;
    const value = text.slice(prefix.length, text.length - suffix.length).trim();
    if (!value) continue;
    if (parameter === "count") {
      const count = Number(value);
      if (/^[0-9]+$/.test(value) && Number.isSafeInteger(count) && count > 1) {
        return { id, count };
      }
    } else if (id.startsWith("connector_")) {
      if (legacyConnectorTargets.has(value)) return { id, target: value };
    } else {
      named ??= { id, target: value };
    }
  }
  return named;
}

function activityStepsInfo(
  t: Translate,
  fields: Record<string, unknown>,
  active: boolean,
  failed: boolean,
  command?: string | string[],
) {
  const legacy = Array.isArray(fields.status_steps) ? fields.status_steps : [];
  const structured = Array.isArray(fields.status_actions)
    ? fields.status_actions
    : [];
  let lastUpgradedBrowse = false;
  const steps = (structured.length > 0 ? structured : legacy).flatMap(
    (value, index) => {
      const raw = legacy[index];
      const text = typeof raw === "string" && raw.trim() ? raw : "";
      const action = inputFields(value);
      let resolved: StatusAction | undefined;
      if (typeof action.id === "string") {
        resolved = {
          id: action.id,
          target: firstNonEmptyString(action.target),
          count:
            typeof action.count === "number" &&
            Number.isSafeInteger(action.count)
              ? action.count
              : undefined,
        };
      }
      if (resolved) {
        const normalized = normalizeStatusAction(resolved, command);
        const summary = formatStatusAction(t, normalized.action, {
          active,
          failed,
        });
        if (summary) {
          lastUpgradedBrowse = normalized.upgradedBrowse;
          return [summary];
        }
      }
      if (!text) return [];
      const parsed = parseLegacyStatusStep(text);
      if (parsed) {
        const normalized = normalizeStatusAction(parsed, command);
        const summary =
          formatStatusAction(t, normalized.action, { active, failed }) ?? text;
        lastUpgradedBrowse = normalized.upgradedBrowse;
        return [summary];
      }
      if (active) {
        lastUpgradedBrowse = false;
        return [text];
      }
      return [];
    },
  );
  return { steps, upgradedBrowse: lastUpgradedBrowse };
}

function readTarget(fields: Record<string, unknown>) {
  const paths = Array.isArray(fields.paths)
    ? fields.paths.filter(
        (path): path is string =>
          typeof path === "string" && path.trim() !== "",
      )
    : [];
  if (paths.length > 1) return undefined;
  const rawPath = firstNonEmptyString(
    fields.file_path,
    fields.notebook_path,
    fields.path,
    fields.filename,
    fields.TargetFile,
    fields.Path,
    fields.AbsolutePath,
    fields.filePath,
    paths[0],
  );
  if (!rawPath) return undefined;
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const skillName = /(?:^|\/)skills\/([^/]+)(?:\/|$)/i.exec(normalized)?.[1];
  const fileName = normalized.split("/").pop()?.trim();
  return {
    skillName,
    fileName:
      fileName && fileName !== "." && fileName !== ".." ? fileName : undefined,
  };
}

function inputTargetSummary(
  t: Translate,
  category: ToolCategory,
  fields: Record<string, unknown>,
  active: boolean,
  steps: readonly string[],
) {
  if ((category !== "read" && category !== "edit") || steps.length > 1) {
    return undefined;
  }
  const target = readTarget(fields);
  if (category === "read" && target?.skillName) {
    return t(active ? m.readSkillActive : m.readSkillDone, {
      name: target.skillName,
    });
  }
  if (steps.length > 0 || !target?.fileName) return undefined;
  return t(
    category === "read"
      ? active
        ? m.readFileActive
        : m.readFileDone
      : active
        ? m.editFileActive
        : m.editFileDone,
    { name: target.fileName },
  );
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export type RuntimeCompositionPhase =
  | "compose_command"
  | "compose_file_change"
  | "compose_read"
  | "compose_search"
  | "compose_tool";

const compositionMessages = new Map<string, Message<string>>([
  ["compose_command", m.preparingCommand],
  ["compose_file_change", m.preparingFileChange],
  ["compose_read", m.preparingRead],
  ["compose_search", m.preparingSearch],
  ["compose_tool", m.preparingTool],
]);

export function isCompositionPhase(
  title: string,
): title is RuntimeCompositionPhase {
  return compositionMessages.has(title);
}

interface PhaseActivity {
  kind: string;
  activityId?: string;
  title?: string;
  entries?: readonly RuntimeActivityEntry[];
  progress?: RuntimeActivityProgress;
}

function prefillProgressPercent(
  progress?: RuntimeActivityProgress,
): number | undefined {
  if (!progress) return undefined;
  const total = progress.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) {
    return undefined;
  }
  let raw: number | undefined;
  if (
    typeof progress.percent === "number" &&
    Number.isFinite(progress.percent)
  ) {
    raw = progress.percent;
  } else if (
    typeof progress.done === "number" &&
    Number.isFinite(progress.done)
  ) {
    raw = (progress.done / total) * 100;
  }
  if (raw === undefined || !Number.isFinite(raw)) return undefined;
  const clamped = Math.floor(raw);
  if (clamped < 0) return 0;
  if (clamped > 99) return 99;
  return clamped;
}

/** Reads machine titles even when the Room omits activity content. */
export function activityPhaseLabel(
  t: Translate,
  activity: PhaseActivity,
): string | undefined {
  const { kind, title, activityId, entries, progress } = activity;
  if (kind === "recovery") {
    if (title === "context_compaction") return t(m.compactingContext);
    const retry =
      recoveryRetryMessage(entries) ??
      (title === "model_retry" ? m.retryingModelRequest : undefined);
    return retry ? t(retry) : undefined;
  }
  if (kind === "review") {
    if (title === "permission_review") return t(m.reviewingPermission);
    if (title === "stop_review") return t(m.checkingCompletion);
  }
  if (kind === "response") {
    if (title === "awaiting_model") return t(m.awaitingModel);
    if (title === "prefilling_context") {
      const percent = prefillProgressPercent(progress);
      return percent !== undefined
        ? t(m.prefillingContextPercent, { percent })
        : t(m.prefillingContext);
    }
    if (title === "responding") return t(m.stateTyping);
  }
  const message =
    kind === "tool" && title ? compositionMessages.get(title) : undefined;
  if (!message) return undefined;
  if (activityId?.startsWith("phase-")) return t(message);
  const { status_actions } = inputFields(toolInputFromEntries(entries));
  if (
    Array.isArray(status_actions) &&
    status_actions.some((action) => inputFields(action).id === title)
  )
    return t(message);
  return undefined;
}

function fieldCommand(fields: Record<string, unknown>) {
  const cmd = fields.cmd ?? fields.command;
  if (typeof cmd === "string" && cmd.trim()) return cmd;
  if (
    Array.isArray(cmd) &&
    cmd.length > 0 &&
    cmd.every((item): item is string => typeof item === "string")
  ) {
    return cmd;
  }
  return undefined;
}

/** How a tool call is shown in the Activity log. */
export function toolPresentation(
  t: Translate,
  kind: string,
  name?: string,
  entries?: readonly RuntimeActivityEntry[],
  options?: {
    active?: boolean;
    activityId?: string;
    outcome?: RuntimeActivityPresentation["outcome"];
    progress?: RuntimeActivityProgress;
  },
) {
  const active = options?.active ?? true;
  const failed = !active && options?.outcome === "failed";
  const fields = inputFields(toolInputFromEntries(entries));
  const command = commandFromActivityEntries(entries) ?? fieldCommand(fields);
  const { steps, upgradedBrowse } = activityStepsInfo(
    t,
    fields,
    active,
    failed,
    command,
  );
  const effectiveKind = upgradedBrowse && kind === "read" ? "browse" : kind;
  const { category, glyph } = toolAppearance(effectiveKind);
  const label: Message<string> = presentations[category].label;
  const summary =
    activityPhaseLabel(t, {
      kind: effectiveKind,
      title: name,
      entries,
      activityId: options?.activityId,
      progress: options?.progress,
    }) ??
    firstNonEmptyString(fields.status_title) ??
    inputTargetSummary(t, category, fields, active, steps) ??
    steps.at(-1) ??
    (category === "tool" && name ? toolNameLabel(name) : undefined) ??
    t(
      active
        ? activeSummaries[category]
        : (failed && failedSummaries[category]) || settledSummaries[category],
    );

  return { category, glyph, label: t(label), summary };
}

const NATIVE_TOOL_KINDS: Readonly<Record<string, string>> = {
  agent: "delegation",
  apply_patch: "file_change",
  bash: "command",
  browser_subagent: "browse",
  edit: "file_change",
  edit_file: "file_change",
  exec_command: "command",
  find: "search",
  find_by_name: "search",
  glob: "search",
  grep: "search",
  grep_search: "search",
  list_dir: "read",
  local_shell: "command",
  local_shell_call: "command",
  ls: "read",
  multi_replace_file_content: "file_change",
  multiedit: "file_change",
  notebookedit: "file_change",
  open_url: "browse",
  patch_apply: "file_change",
  powershell: "command",
  read: "read",
  read_file: "read",
  read_multiple_files: "read",
  read_url_content: "browse",
  replace_file_content: "file_change",
  run_command: "command",
  search: "search",
  search_web: "search",
  shell: "command",
  shell_command: "command",
  spawn_agent: "delegation",
  str_replace_based_edit_tool: "file_change",
  task: "delegation",
  view: "read",
  view_code_item: "read",
  view_file: "read",
  view_file_outline: "read",
  web_fetch: "browse",
  web_search: "search",
  web_search_call: "search",
  webfetch: "browse",
  websearch: "search",
  write: "file_change",
  write_file: "file_change",
  write_to_file: "file_change",
};

/**
 * Infers the runtime-neutral activity kind of a native history tool call from
 * its tool name (and optional MCP server) across Codex, Claude Code, Pi, and
 * Antigravity.
 */
export function nativeToolKind(name: string, server?: string): string {
  if (server === "browser") return "browse";
  if (name.startsWith("mcp__")) {
    const mcpServer = name.slice(5).split("__")[0];
    return mcpServer === "browser" ? "browse" : "tool";
  }
  const normalized = name.trim().toLowerCase();
  if (Object.hasOwn(NATIVE_TOOL_KINDS, normalized)) {
    return NATIVE_TOOL_KINDS[normalized]!;
  }
  return "tool";
}

/** A tool call's kind and Hugeicons glyph, which read the same in every language. */
export function toolAppearance(kind: string) {
  const category = Object.hasOwn(kinds, kind) ? kinds[kind]! : "tool";
  const { glyph } = presentations[category];
  return { category, glyph };
}

/**
 * A tool name as words, without an MCP server prefix:
 * `mcp__computer__get_window_state` reads "Get window state".
 */
export function toolNameLabel(name: string) {
  const tool = name.startsWith("mcp__")
    ? name.slice(name.lastIndexOf("__") + 2)
    : name;
  const words = tool.replaceAll("_", " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

export function toolGroupPresentation(
  t: Translate,
  calls: readonly ReturnType<typeof toolPresentation>[],
) {
  const single = calls.length === 1 ? calls[0] : undefined;
  if (single) {
    return { glyph: single.glyph, label: single.summary };
  }
  const lead = calls[0];
  if (!lead) {
    return {
      glyph: CheckListIcon,
      label: t(m.workingThroughTask),
    };
  }
  return {
    glyph: lead.glyph,
    label: t(m.activityGroupSummary, {
      lead: lead.summary,
      count: calls.length,
    }),
  };
}

export function toolInputFromEntries(
  entries: readonly RuntimeActivityEntry[] = [],
) {
  const entry = entries.find(
    (entry) =>
      entry.type === "content" &&
      entry.block.label?.toLowerCase() === "input" &&
      entry.block.format === "json",
  );
  if (entry?.type === "content") return entry.block.content;
  const fields: Record<string, string> = {};
  const keys: Record<string, string> = {
    command: "command",
    path: "path",
    file: "file_path",
    query: "query",
    url: "url",
  };
  for (const entry of entries) {
    if (entry.type !== "content") continue;
    const key = keys[entry.block.label?.toLowerCase() ?? ""];
    if (key) fields[key] = entry.block.content;
  }
  return fields;
}

/** How the Room status line names an Activity. */
export interface ActivityStatusLine {
  /** The Runtime's own description, which starts a new group of the line. */
  title?: string;
  /** The steps the Activity takes, in order. */
  steps: readonly string[];
  /** Effective activity kind when legacy metadata upgrades the icon (e.g. `browse`). */
  iconKind?: string;
}

/**
 * The Room status line's words for an Activity: the Runtime's description or
 * the steps the Computer read from it, else its kind's phrase.
 */
export function activityStatusLine(
  t: Translate,
  kind: string,
  input?: unknown,
  toolName?: string,
): ActivityStatusLine {
  const fields = inputFields(input);
  const title = firstNonEmptyString(fields.status_title);
  if (title) return { steps: [], title };
  const { steps, upgradedBrowse } = activityStepsInfo(
    t,
    fields,
    true,
    false,
    fieldCommand(fields),
  );
  const iconKind = upgradedBrowse && kind === "read" ? "browse" : undefined;
  const category = toolAppearance(iconKind ?? kind).category;
  const target = inputTargetSummary(t, category, fields, true, steps);
  if (target) return { steps: [target], ...(iconKind ? { iconKind } : {}) };
  if (steps.length > 0) return { steps, ...(iconKind ? { iconKind } : {}) };
  if (category === "tool" && toolName?.startsWith("mcp__"))
    return { steps: [toolNameLabel(toolName)] };
  return {
    steps: category === "command" ? [] : [t(activeSummaries[category])],
    ...(iconKind ? { iconKind } : {}),
  };
}

function inputFields(input: unknown): Record<string, unknown> {
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return {};
    }
  }
  return input && typeof input === "object"
    ? (input as Record<string, unknown>)
    : {};
}
