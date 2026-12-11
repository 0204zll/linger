import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ActivityMessageOutput } from "@/features/rooms/runtime-status/activity-message-output";
import { ActivityThoughtBlock } from "@/features/rooms/runtime-status/activity-thought-block";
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
        ) : item.kind === "message_output" ? (
          <ActivityMessageOutput
            className="mb-5 last:mb-0"
            key={item.key}
            text={item.text}
          />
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

interface HistoryCall extends IndexedActivityRecord {
  deliveryCommand?: string;
}

type ActivityTimelineItem =
  | { calls: HistoryCall[]; key: string; kind: "tool_calls" }
  | {
      command: TaskCommand;
      failed: boolean;
      key: string;
      kind: "task";
      taskId?: string;
    }
  | { key: string; kind: "message_output"; text: string }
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
    } else if (
      record.category !== "tool_result" &&
      record.category !== "tool_call"
    ) {
      continue;
    }
    const command =
      record.category === "tool_call" ? nativeCommand(record) : undefined;
    if (command?.messageText && !nativeToolResultFailed(result ?? record)) {
      items.push({
        key: `delivery-${position}`,
        kind: "message_output",
        text: command.messageText,
      });
      continue;
    }
    const taskCommand =
      command && !command.messageDelivery
        ? parseTaskCommand(command.text)
        : undefined;
    if (
      record.category === "tool_call" &&
      record.tool_name === "exec" &&
      !taskCommand &&
      !command?.messageDelivery
    )
      continue;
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
    const call = {
      record,
      result,
      position,
      deliveryCommand: command?.messageDelivery ? command.text : undefined,
    };
    const previous = items.at(-1);
    if (previous?.kind === "tool_calls") {
      previous.calls.push(call);
      continue;
    }
    items.push({
      calls: [call],
      key: `tool-calls-${position}`,
      kind: "tool_calls",
    });
  }
  return items;
}

function RuntimeToolCallsActivity({ calls }: { calls: HistoryCall[] }) {
  const t = useT();
  const panelId = useId();
  const [open, setOpen] = useState(false);

  const presentedCalls = calls.map((call) => presentHistoryCall(t, call));
  if (presentedCalls.length === 1) {
    return <HistoryToolRow call={presentedCalls[0]!} single />;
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
        className={cn(
          "group -ml-0.5 inline-flex max-w-full cursor-pointer items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] transition-[background-color,color] duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
          presentedCalls.every((call) => call.deliveryCommand)
            ? "text-app-ink"
            : "text-app-activity-muted hover:text-app-activity-muted-hover",
        )}
        onClick={() => setOpen((current) => !current)}
        title={groupLabel}
        type="button"
      >
        <span className="inline-flex size-[15px] shrink-0 items-center justify-center">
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
          {presentedCalls.map((call) => (
            <HistoryToolRow call={call} key={call.position} />
          ))}
        </ul>
      </ActivityAccordion>
    </li>
  );
}

function presentHistoryCall(
  t: Translate,
  { result, record, position, deliveryCommand }: HistoryCall,
) {
  const name = record.tool_name ?? result?.tool_name ?? t(m.toolCall);
  const invocation = asObject(nativePayload(record)?.invocation);
  const shownName = stringValue(invocation?.tool) ?? name;
  const inferredKind = deliveryCommand
    ? "message"
    : nativeToolKind(shownName, stringValue(invocation?.server));
  return {
    ...toolPresentation(t, inferredKind, shownName, undefined, {
      active: false,
    }),
    position,
    failed: nativeToolResultFailed(result ?? record),
    name: shownName,
    summary: toolNameLabel(shownName),
    deliveryCommand,
    output: deliveryCommand && result ? nativeOutput(result) : undefined,
  };
}

function HistoryToolRow({
  call,
  single,
}: {
  call: ReturnType<typeof presentHistoryCall>;
  single?: boolean;
}) {
  const t = useT();
  const { glyph, label, name, summary, failed, deliveryCommand, output } = call;
  const rowClass =
    "-ml-0.5 inline-flex max-w-full items-center gap-[7px] py-[3px] pr-1.5 pl-0.5 text-[13.5px] leading-[21px]";
  const content = (
    <>
      <span
        aria-label={label}
        className="inline-flex size-[15px] shrink-0 items-center justify-center"
        role="img"
      >
        <Icon icon={glyph} size={14} />
      </span>
      <span className="truncate">{single ? summary : name}</span>
      {failed && (
        <span className="text-xs text-app-danger">
          {t(runtimeStatusMessages.outcomeFailed)}
        </span>
      )}
    </>
  );
  return (
    <li
      className={cn(
        single && "mb-5 last:mb-0",
        deliveryCommand ? "text-app-ink" : "text-app-activity-muted",
      )}
    >
      {deliveryCommand ? (
        <details className="group/delivery">
          <summary
            className={cn(
              rowClass,
              "cursor-pointer list-none rounded-[6px] text-app-ink hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden",
            )}
            title={name}
          >
            {content}
            <Icon
              className="group-open/delivery:rotate-180"
              icon={ArrowDown01Icon}
              size={13}
            />
          </summary>
          <pre className="workspace-scrollbar max-h-72 overflow-auto px-4 py-3 font-mono text-xs whitespace-pre-wrap break-words">
            {deliveryCommand}
            {output && `\n\n${output}`}
          </pre>
        </details>
      ) : (
        <div
          className={cn(rowClass, "cursor-default text-app-activity-muted")}
          title={name}
        >
          {content}
        </div>
      )}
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
    return title ? (
      <ActivityThoughtBlock className="mb-3 last:mb-0" text={title} />
    ) : null;
  }
  return (
    <ActivityThoughtBlock
      authorKind={isAssistantMessage(record) ? "agent" : "human"}
      className="mb-5 last:mb-0"
      phase={record.phase}
      text={activityMessageText(t, record)}
    />
  );
}
