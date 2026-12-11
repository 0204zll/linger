import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import { ActivityAccordion } from "@/features/rooms/runtime-status/runtime-activity-morph";
import { runtimeStatusMessages } from "@/features/rooms/runtime-status/runtime-status.messages";
import {
  nativeToolKind,
  toolGroupPresentation,
  toolNameLabel,
  toolPresentation,
} from "@/features/rooms/runtime-status/runtime-tool-presentation";
import { TaskActivityBlock } from "@/features/rooms/runtime-status/task-activity-block";
import {
  createdTaskId,
  parseTaskCommand,
  type TaskCommand,
} from "@/features/rooms/runtime-status/task-command";
import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  activityMessageText,
  asObject,
  indexToolCalls,
  isAssistantMessage,
  isEventRecord,
  isOmittedTooLarge,
  isUserMessage,
  nativeCommand,
  nativeOutput,
  nativePayload,
  reasoningText,
  stringValue,
  nativeToolResultFailed,
  type IndexedActivityRecord,
} from "./native-activity-records";
import { runPanelMessages as m } from "./run-panel.messages";

export function RuntimeHistoryView({
  records,
}: {
  records: TeamHubMessageActivityRecord[];
}) {
  const t = useT();
  const items = useMemo(
    () => activityTimelineItems(t, indexToolCalls(records)),
    [t, records],
  );
  return (
    <ol
      aria-label={t(runtimeStatusMessages.activityLog)}
      className="bg-card px-[26px] pt-2 pb-[76px] text-[13.5px] font-normal text-app-activity-muted"
    >
      {items.map((item) =>
        item.kind === "tool_calls" ? (
          <RuntimeToolCallsActivity calls={item.calls} key={item.key} />
        ) : item.kind === "task" ? (
          <TaskActivityBlock
            command={item.command}
            outcome={item.failed ? "failed" : undefined}
            key={item.key}
            taskId={item.taskId}
          />
        ) : item.kind === "omitted" ? (
          <li className="mb-5 text-xs text-app-muted last:mb-0" key={item.key}>
            {t(m.recordOmittedTooLarge)}
          </li>
        ) : (
          <RuntimeActivityRecord key={item.key} record={item.record} />
        ),
      )}
    </ol>
  );
}

type ActivityTimelineItem =
  | { calls: IndexedActivityRecord[]; key: string; kind: "tool_calls" }
  | {
      command: TaskCommand;
      failed: boolean;
      key: string;
      kind: "task";
      taskId?: string;
    }
  | { key: string; kind: "omitted" }
  | {
      kind: "record";
      key: string;
      record: TeamHubMessageActivityRecord;
    };

function activityTimelineItems(
  t: Translate,
  records: IndexedActivityRecord[],
): ActivityTimelineItem[] {
  const items: ActivityTimelineItem[] = [];
  const thinkingTitles = new Set<string>();
  // Later steps name a Task only by id; reuse the name it was created with.
  const taskNames = new Map<string, string>();
  for (const entry of records) {
    let { record } = entry;
    const { result, position } = entry;
    if (isOmittedTooLarge(record)) {
      items.push({
        key: `omitted-${record.ordinal}-${items.length}`,
        kind: "omitted",
      });
      continue;
    }
    if (record.native_type === "event_msg.mcp_tool_call_end") {
      const invocation = asObject(nativePayload(record)?.invocation);
      record = {
        ...record,
        category: "tool_call",
        tool_name: toolNameLabel(
          stringValue(invocation?.tool) ?? t(m.toolCall),
        ),
      };
    } else if (record.category === "tool_call") {
      if (
        record.tool_name === "exec" &&
        !parseTaskCommand(nativeCommand(record) ?? "")
      )
        continue;
    } else if (record.category === "reasoning") {
      const summary = reasoningText(t, record);
      if (!summary?.trim()) continue;
      if (thinkingTitles.has(summary)) continue;
      thinkingTitles.add(summary);
    } else if (record.category === "message") {
      if (
        isEventRecord(record) ||
        (!isAssistantMessage(record) && !isUserMessage(record)) ||
        (isUserMessage(record) && activityMessageText(t, record).length > 240)
      )
        continue;
    } else if (record.category !== "tool_result") {
      continue;
    }
    const taskCommand =
      record.category === "tool_call"
        ? parseTaskCommand(nativeCommand(record) ?? "")
        : undefined;
    if (taskCommand) {
      const taskId =
        taskCommand.taskId ??
        (taskCommand.operation === "create" && result
          ? createdTaskId(nativeOutput(result))
          : undefined);
      if (taskId && taskCommand.name) taskNames.set(taskId, taskCommand.name);
      const name = taskCommand.name ?? (taskId && taskNames.get(taskId));
      items.push({
        command: name ? { ...taskCommand, name } : taskCommand,
        key: `task-${record.ordinal}-${items.length}`,
        kind: "task",
        failed: nativeToolResultFailed(result ?? record),
        taskId,
      });
      continue;
    }
    if (record.category !== "tool_call" && record.category !== "tool_result") {
      items.push({
        kind: "record",
        key: `record-${record.ordinal}-${items.length}`,
        record,
      });
      continue;
    }
    const previous = items.at(-1);
    if (previous?.kind === "tool_calls") {
      previous.calls.push({ result, record, position });
      continue;
    }
    items.push({
      calls: [{ result, record, position }],
      key: `tool-calls-${position}`,
      kind: "tool_calls",
    });
  }
  return items;
}

function RuntimeToolCallsActivity({
  calls,
}: {
  calls: IndexedActivityRecord[];
}) {
  const t = useT();
  const panelId = useId();
  const [open, setOpen] = useState(false);

  const presentedCalls = calls.map(({ result, record, position }) => {
    const name = record.tool_name ?? result?.tool_name ?? t(m.toolCall);
    const invocation = asObject(nativePayload(record)?.invocation);
    // Native history carries tool names, not activity kinds: infer the icon
    // kind from the tool name while keeping the formatted tool name as summary.
    const shownName = stringValue(invocation?.tool) ?? name;
    const inferredKind = nativeToolKind(
      shownName,
      stringValue(invocation?.server),
    );
    const presentation = toolPresentation(
      t,
      inferredKind,
      shownName,
      undefined,
      { active: false },
    );
    return {
      position,
      failed: nativeToolResultFailed(result ?? record),
      name: shownName,
      ...presentation,
      summary: toolNameLabel(shownName),
    };
  });
  if (presentedCalls.length === 1) {
    const only = presentedCalls[0]!;
    return (
      <li className="mb-5 last:mb-0">
        <div
          className="-ml-0.5 inline-flex max-w-full cursor-default items-center gap-[7px] py-[3px] pr-1.5 pl-0.5 text-[13.5px] leading-[21px] text-app-activity-muted"
          title={only.name}
        >
          <span
            aria-label={only.label}
            className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted"
            role="img"
          >
            <Icon icon={only.glyph} size={14} />
          </span>
          <span className="truncate">{only.summary}</span>
          {only.failed && (
            <span className="text-xs text-app-danger">
              {t(runtimeStatusMessages.outcomeFailed)}
            </span>
          )}
        </div>
      </li>
    );
  }

  const { glyph: groupGlyph, label: groupLabel } = toolGroupPresentation(
    t,
    presentedCalls,
  );
  return (
    <li className="mb-5 last:mb-0">
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className="group -ml-0.5 inline-flex max-w-full cursor-pointer items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] text-app-activity-muted transition-[background-color,color] duration-150 hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        onClick={() => setOpen((current) => !current)}
        title={groupLabel}
        type="button"
      >
        <span className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted transition-colors duration-150 group-hover:text-app-activity-muted-hover">
          <Icon icon={groupGlyph} size={14} />
        </span>
        <span className="min-w-0 truncate">{groupLabel}</span>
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
        <ul className="flex flex-col gap-2 pt-1.5">
          {presentedCalls.map(({ position, name, glyph, label, failed }) => (
            <li
              className="-ml-0.5 flex items-center gap-[7px] py-[3px] pl-0.5 text-[13.5px] leading-[21px] text-app-activity-muted"
              key={position}
            >
              <span
                aria-label={label}
                className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted"
                role="img"
              >
                <Icon icon={glyph} size={14} />
              </span>
              <span className="truncate" title={name}>
                {name}
              </span>
              {failed && (
                <span className="text-xs text-app-danger">
                  {t(runtimeStatusMessages.outcomeFailed)}
                </span>
              )}
            </li>
          ))}
        </ul>
      </ActivityAccordion>
    </li>
  );
}

function RuntimeActivityRecord({
  record,
}: {
  record: TeamHubMessageActivityRecord;
}) {
  const t = useT();
  if (record.category === "reasoning") {
    const title = reasoningText(t, record)?.replace(
      /^\*\*([\s\S]+)\*\*$/,
      "$1",
    );
    return (
      <li className="activity-stage-enter mb-3 text-[15px] leading-[1.66] font-normal tracking-[-0.005em] whitespace-pre-wrap break-words text-app-ink last:mb-0">
        {title}
      </li>
    );
  }
  return (
    <li className="mb-5 text-app-ink last:mb-0">
      <MessageMarkdown
        authorKind={isAssistantMessage(record) ? "agent" : "human"}
        body={activityMessageText(t, record)}
      />
    </li>
  );
}
