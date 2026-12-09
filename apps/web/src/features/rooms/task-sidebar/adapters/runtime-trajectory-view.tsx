import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  ActivityPureCard,
  countDiffLines,
  DiffLinesBody,
} from "@/features/rooms/runtime-status/runtime-activity-entries";
import { ActivityAccordion } from "@/features/rooms/runtime-status/runtime-activity-morph";
import {
  toolAppearance,
  toolNameLabel,
} from "@/features/rooms/runtime-status/runtime-tool-presentation";
import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { formatMessageParts } from "@/i18n/messages";
import { RichMessage, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { MessageMarkdown } from "../../chat/message-markdown";
import { runtimeStatusMessages } from "../../runtime-status/runtime-status.messages";
import {
  activityMessageText,
  asObject,
  contentBlockRecords,
  indexToolCalls,
  isAssistantMessage,
  isEventRecord,
  nativeCommand,
  nativeContentBlock,
  nativeOutput,
  nativePayload,
  parseObject,
  reasoningText,
  stringValue,
  thinkingSummary,
  type ToolCallPair,
} from "./native-activity-records";
import { runPanelMessages as m } from "./run-panel.messages";

/** What a call did, worded around what it acted on. */
type CallVerb = (typeof m)[
  | "ran"
  | "read"
  | "edited"
  | "wrote"
  | "searched"
  | "listed"
  | "fetched"
  | "delegated"
  | "called"];

type TrajectoryItem =
  | { key: string; kind: "reasoning"; text: string }
  | { key: string; kind: "reply"; text: string }
  | { key: string; kind: "call"; call: TrajectoryCall };

interface TrajectoryCall {
  /** What the call acted on: a command, a path, a query. */
  detail: string;
  /** Lines added and removed, shown as a diff in place of the output. */
  diff?: string;
  /** The full input, when it says more than the detail. */
  input?: string;
  /** The Runtime-neutral tool kind that picks the row's icon. */
  kind: string;
  output?: string;
  pending: boolean;
  verb: CallVerb;
}

/**
 * A Runtime's native turn, one row per step: full stage narrative prose, each
 * quiet command or tool call with silky accordion pure-white card disclosure,
 * and the assistant reply. Reads Codex, Claude Code, Pi, and Antigravity records.
 */
export function RuntimeTrajectoryView({
  live,
  records,
}: {
  /** Whether the turn is still running, so a call without a result is pending. */
  live: boolean;
  records: TeamHubMessageActivityRecord[];
}) {
  const { t } = useTranslation();
  const items = useMemo(
    () => trajectoryItems(t, records, live),
    [t, records, live],
  );
  return (
    <ol
      aria-label={t(runtimeStatusMessages.activityLog)}
      className="flex flex-col gap-2 text-[13.5px] leading-[21px] font-normal text-app-activity-muted"
    >
      {items.map((item) =>
        item.kind === "reasoning" ? (
          <li
            className="activity-stage-enter mb-1 text-[15px] leading-[1.66] font-normal tracking-[-0.005em] whitespace-pre-wrap break-words text-app-ink"
            key={item.key}
          >
            {item.text}
          </li>
        ) : item.kind === "reply" ? (
          <li className="py-1.5 text-app-ink" key={item.key}>
            <MessageMarkdown authorKind="agent" body={item.text} />
          </li>
        ) : (
          <TrajectoryCallRow call={item.call} key={item.key} />
        ),
      )}
    </ol>
  );
}

function TrajectoryCallRow({ call }: { call: TrajectoryCall }) {
  const { catalog, language, t } = useTranslation();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const { glyph } = toolAppearance(call.kind);
  const output = call.diff ?? call.output;
  const values = { detail: call.detail };
  const titleText = formatMessageParts(call.verb, language, catalog, values)
    .map((part) => part.text)
    .join("");
  const label = (
    <span
      className={cn("min-w-0 truncate", call.pending && "activity-shimmer")}
      title={titleText}
    >
      <RichMessage
        message={call.verb}
        tags={{
          detail: (text) => (
            <span
              className={
                call.pending ? undefined : "text-app-activity-muted-hover"
              }
            >
              {text}
            </span>
          ),
        }}
        values={values}
      />
    </span>
  );

  if (!output && !call.input) {
    return (
      <li className="min-w-0">
        <div className="-ml-0.5 inline-flex max-w-full cursor-default items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-[13.5px] leading-[21px] text-app-activity-muted">
          <span className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted">
            <Icon icon={glyph} size={14} />
          </span>
          {label}
        </div>
      </li>
    );
  }

  const diffStats = call.diff ? countDiffLines(call.diff) : undefined;
  const copyPayload = [call.input, output].filter(Boolean).join("\n\n");
  const isSearchCard = call.kind === "search" || call.kind === "browse";

  return (
    <li className="min-w-0">
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className="group -ml-0.5 inline-flex max-w-full cursor-pointer items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] text-app-activity-muted transition-[background-color,color] duration-150 hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <span className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted transition-colors duration-150 group-hover:text-app-activity-muted-hover">
          <Icon icon={glyph} size={14} />
        </span>
        {label}
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[14px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-app-activity-muted-hover motion-reduce:transition-none",
            open && "rotate-180",
          )}
        >
          <Icon icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
      <ActivityAccordion id={panelId} open={open}>
        <ActivityPureCard
          ariaLabel={t(call.diff ? m.changes : output ? m.output : m.input)}
          copyText={isSearchCard ? undefined : copyPayload || undefined}
          diffStats={diffStats}
          headerText={call.detail}
          monoHeader={
            call.kind === "command" ||
            call.kind === "file_change" ||
            call.kind === "read"
          }
        >
          {call.input ? (
            <div className="workspace-scrollbar max-h-72 overflow-auto border-b border-app-activity-hairline-inner px-4 py-3 font-mono text-[12px] leading-[1.7] whitespace-pre-wrap break-words text-app-body last:border-b-0">
              {call.input.replace(/\n+$/, "")}
            </div>
          ) : null}
          {call.diff ? (
            <DiffLinesBody diff={call.diff} />
          ) : output ? (
            <pre className="workspace-scrollbar max-h-72 overflow-auto px-4 py-3 font-mono text-[12px] leading-[1.7] whitespace-pre-wrap break-words text-app-body">
              {output.replace(/\n+$/, "")}
            </pre>
          ) : null}
        </ActivityPureCard>
      </ActivityAccordion>
    </li>
  );
}

function trajectoryItems(
  t: Translate,
  records: TeamHubMessageActivityRecord[],
  live: boolean,
): TrajectoryItem[] {
  const ordered = [...records]
    .sort((left, right) => left.ordinal - right.ordinal)
    .flatMap(contentBlockRecords);
  const pairs = indexToolCalls(ordered);
  const items: TrajectoryItem[] = [];
  const seenReasoning = new Set<string>();
  for (const record of ordered) {
    const key = `${record.ordinal}:${items.length}`;
    if (record.category === "reasoning") {
      const text = reasoningSummary(t, record);
      if (!text || seenReasoning.has(text)) continue;
      seenReasoning.add(text);
      items.push({ key, kind: "reasoning", text });
    } else if (
      record.category === "message" &&
      isAssistantMessage(record) &&
      !isEventRecord(record)
    ) {
      items.push({ key, kind: "reply", text: activityMessageText(t, record) });
    } else if (record.category === "tool_call") {
      const pair = record.tool_call_id
        ? pairs.get(record.tool_call_id)
        : undefined;
      items.push({
        call: trajectoryCall(t, record, pair, live),
        key,
        kind: "call",
      });
    }
  }
  return items;
}

/**
 * The readable summary of a reasoning step. Private thinking without a
 * summary says nothing to show, so it is left out.
 */
function reasoningSummary(t: Translate, record: TeamHubMessageActivityRecord) {
  const block = nativeContentBlock(record, nativePayload(record));
  const text = block ? thinkingSummary(block) : reasoningText(t, record);
  return text?.replace(/^\*\*([\s\S]+)\*\*$/, "$1").trim();
}

/**
 * Names a call by what its tool does. Each Runtime names its tools its own
 * way: Codex `exec_command` and `apply_patch`, Claude Code `Bash`, `Read` and
 * `Edit`, Pi `bash`, `read` and `edit`; MCP tools keep their own names.
 */
function trajectoryCall(
  t: Translate,
  record: TeamHubMessageActivityRecord,
  pair: ToolCallPair | undefined,
  live: boolean,
): TrajectoryCall {
  const payload = nativePayload(record);
  const block = nativeContentBlock(record, payload);
  const nativeKind = record.native_type.split(".").pop() ?? "";
  const name =
    record.tool_name ??
    stringValue(block?.name) ??
    stringValue(payload?.name) ??
    nativeKind;
  const rawInput =
    stringValue(payload?.input) ?? stringValue(payload?.arguments);
  const args =
    asObject(block?.input) ??
    asObject(block?.arguments) ??
    asObject(payload?.args) ??
    parseObject(payload?.arguments) ??
    asObject(payload?.action);
  // A hosted search reports its own completion and has no result record.
  const settled = Boolean(pair?.result) || payload?.status === "completed";
  const base = {
    output: pair?.result ? nativeOutput(pair.result) : undefined,
    pending: live && !settled,
  };
  const tool = name.toLowerCase();
  const command = nativeCommand(record);
  if (
    command &&
    [
      "exec_command",
      "shell",
      "local_shell",
      "local_shell_call",
      "bash",
      "powershell",
      "run_command",
    ].includes(tool)
  )
    return { ...base, detail: command, kind: "command", verb: m.ran };
  const path = stringValue(
    args?.AbsolutePath ??
      args?.Path ??
      args?.path ??
      args?.file_path ??
      args?.filePath,
  );
  if (["read", "read_file", "view", "view_file"].includes(tool) && path)
    return { ...base, detail: path, kind: "read", verb: m.read };
  if (tool === "apply_patch") {
    const patch = stringValue(args?.input) ?? rawInput ?? "";
    return {
      ...base,
      detail: patchFiles(patch) || t(m.files),
      diff: patchLines(patch),
      kind: "file_change",
      verb: m.edited,
    };
  }
  if (
    [
      "edit",
      "edit_file",
      "multiedit",
      "write",
      "write_file",
      "str_replace_based_edit_tool",
    ].includes(tool) &&
    path
  )
    return {
      ...base,
      detail: path,
      diff: editLines(args) || undefined,
      kind: "file_change",
      verb: tool === "write" || tool === "write_file" ? m.wrote : m.edited,
    };
  const query = stringValue(
    args?.Query ?? args?.Pattern ?? args?.query ?? args?.pattern,
  );
  if (
    [
      "web_search",
      "web_search_call",
      "websearch",
      "grep",
      "grep_search",
      "glob",
      "find",
      "find_by_name",
    ].includes(tool) &&
    query
  ) {
    const scope = stringValue(
      args?.SearchPath ?? args?.SearchDirectory ?? args?.path,
    );
    return {
      ...base,
      detail: scope ? t(m.searchIn, { query, scope }) : query,
      kind: "search",
      verb: m.searched,
    };
  }
  if (tool === "ls" || tool === "list_dir")
    return {
      ...base,
      detail: stringValue(args?.DirectoryPath) ?? path ?? ".",
      kind: "read",
      verb: m.listed,
    };
  const url = stringValue(args?.url);
  if (["web_fetch", "webfetch"].includes(tool) && url)
    return { ...base, detail: url, kind: "browse", verb: m.fetched };
  const task = stringValue(args?.description);
  if (["task", "agent"].includes(tool) && task)
    return { ...base, detail: task, kind: "delegation", verb: m.delegated };
  const input = args ? JSON.stringify(args, null, 2) : rawInput;
  return {
    ...base,
    detail: toolNameLabel(name),
    ...(input ? { input } : {}),
    kind: "tool",
    verb: m.called,
  };
}

function patchFiles(patch: string) {
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
    .map((match) => match[1]!.trim())
    .join(", ");
}

/** A Codex patch's lines; its envelope only repeats the files the row names. */
function patchLines(patch: string) {
  return patch
    .split("\n")
    .filter(
      (line) =>
        !/^\*\*\* (Begin Patch|End Patch|Add File:|Update File:|Delete File:)|^@@$/.test(
          line,
        ),
    )
    .join("\n");
}

/**
 * An edit tool's input as removed and added lines: Claude Code's
 * `old_string`/`new_string` (or `edits` of them, or `content` to write),
 * Pi's `oldText`/`newText`, and Antigravity's `Target`/`Replacement`/`Content`.
 */
function editLines(args: Record<string, unknown> | undefined) {
  const prefix = (text: unknown, mark: string) =>
    typeof text === "string" ? text.split("\n").map((line) => mark + line) : [];
  const content = args?.content ?? args?.Content;
  if (typeof content === "string") return prefix(content, "+").join("\n");
  const listed = args?.edits;
  const edits = Array.isArray(listed) ? listed : [args];
  return edits
    .flatMap((value) => {
      const edit = asObject(value);
      const lines = [
        ...prefix(edit?.old_string ?? edit?.oldText ?? edit?.Target, "-"),
        ...prefix(edit?.new_string ?? edit?.newText ?? edit?.Replacement, "+"),
      ];
      return lines.length ? [lines.join("\n")] : [];
    })
    .join("\n\n");
}
