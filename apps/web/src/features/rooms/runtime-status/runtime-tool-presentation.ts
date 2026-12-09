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

import type { RuntimeActivityEntry } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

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

function readTargetFromEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): { skillName?: string; fileName?: string } | undefined {
  const fields = inputFields(toolInputFromEntries(entries));
  const firstListedPath = Array.isArray(fields.paths)
    ? fields.paths.find(
        (item): item is string =>
          typeof item === "string" && item.trim() !== "",
      )
    : undefined;
  const rawPath = firstNonEmptyString(
    fields.file_path,
    fields.path,
    fields.filename,
    fields.Path,
    fields.AbsolutePath,
    fields.filePath,
    firstListedPath,
  );
  if (!rawPath) return undefined;
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const skillMatch = /(?:^|\/)skills\/([^/]+)(?:\/|$)/i.exec(normalized);
  if (skillMatch?.[1]) {
    return { skillName: skillMatch[1] };
  }
  const base = normalized.split("/").pop()?.trim();
  if (!base || base === "." || base === "..") return undefined;
  return { fileName: base };
}

function statusTitleFromEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): string | undefined {
  const fields = inputFields(toolInputFromEntries(entries));
  const title =
    typeof fields.status_title === "string" ? fields.status_title.trim() : "";
  return title || undefined;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * How a tool call is shown in the Activity log. Prefers structured localized
 * read/edit targets (skill name or file basename) and explicit Runtime
 * `status_title` descriptions over generic fallbacks, ignoring daemon-synthesized
 * English present-progressive `status_steps` meant for the live status line.
 */
export function toolPresentation(
  t: Translate,
  kind: string,
  name?: string,
  entries?: readonly RuntimeActivityEntry[],
  options?: { active?: boolean },
) {
  const active = options?.active ?? true;
  const category = kinds[kind] ?? "tool";
  const { glyph } = presentations[category];
  const label: Message<string> = presentations[category].label;
  const retryMessage =
    category === "recovery" ? recoveryRetryMessage(entries) : undefined;
  const readTarget =
    category === "read" || category === "edit"
      ? readTargetFromEntries(entries)
      : undefined;
  const statusTitle = statusTitleFromEntries(entries);
  const named = category === "tool" && name ? toolNameLabel(name) : "";

  let summary: string;
  if (retryMessage) {
    summary = t(retryMessage);
  } else if (category === "read" && readTarget?.skillName) {
    summary = t(active ? m.readSkillActive : m.readSkillDone, {
      name: readTarget.skillName,
    });
  } else if (category === "read" && readTarget?.fileName) {
    summary = t(active ? m.readFileActive : m.readFileDone, {
      name: readTarget.fileName,
    });
  } else if (category === "edit" && readTarget?.fileName) {
    summary = t(active ? m.editFileActive : m.editFileDone, {
      name: readTarget.fileName,
    });
  } else if (statusTitle) {
    summary = statusTitle;
  } else if (named) {
    summary = named;
  } else {
    summary = t(
      active ? activeSummaries[category] : settledSummaries[category],
    );
  }

  return {
    category,
    glyph,
    label: t(label),
    summary,
  };
}

/** A tool call's kind and Hugeicons glyph, which read the same in every language. */
export function toolAppearance(kind: string) {
  const category = kinds[kind] ?? "tool";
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

// Phrases for Activities the Computer does not name itself, such as an MCP
// tool. An unnamed command has none: the status line keeps its last text.
const statusPhrases: Record<
  Exclude<ToolCategory, "command">,
  Message<string>
> = {
  read: m.phraseRead,
  edit: m.phraseEdit,
  search: m.phraseSearch,
  browser: m.phraseBrowser,
  message: m.phraseMessage,
  message_read: m.readingMessages,
  delegation: m.phraseDelegation,
  image: m.workingWithImages,
  interaction: m.stateWaitingForInput,
  recovery: m.recoveringTask,
  review: m.reviewingResults,
  tool: m.phraseTool,
};

/** How the Room status line names an Activity. */
export interface ActivityStatusLine {
  /** The Runtime's own description, which starts a new group of the line. */
  title?: string;
  /** The steps the Activity takes, in order. */
  steps: readonly string[];
}

/**
 * The Room status line's words for an Activity: the Runtime's description or
 * the steps the Computer read from it, else its kind's phrase.
 */
export function activityStatusLine(
  t: Translate,
  kind: string,
  input?: unknown,
): ActivityStatusLine {
  const fields = inputFields(input);
  const title =
    typeof fields.status_title === "string" ? fields.status_title.trim() : "";
  if (title) return { steps: [], title };
  const steps = Array.isArray(fields.status_steps)
    ? fields.status_steps.filter(
        (step): step is string =>
          typeof step === "string" && step.trim() !== "",
      )
    : [];
  if (steps.length > 0) return { steps };
  const category = toolAppearance(kind).category;
  return { steps: category === "command" ? [] : [t(statusPhrases[category])] };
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
