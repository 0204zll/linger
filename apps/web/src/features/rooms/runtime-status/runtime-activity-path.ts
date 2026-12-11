import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

import { isRunInterruption } from "./runtime-failure-message";
import { isAbnormalActivityOutcome } from "./runtime-live-status";
import {
  projectRuntimeChatPresentation,
  runtimeStoppedEvent,
  type RuntimeActivityEntry,
  type RuntimeActivityPresentation,
  type RuntimeExecutionFailure,
  type RuntimeOutputPresentation,
  type RuntimePlanPresentation,
} from "./runtime-presentation-events";
import {
  parseTaskCommand,
  createdTaskId,
  type TaskCommand,
} from "./task-command";

export type RuntimeActivityLifecycle =
  | "active"
  | "ended"
  | "interrupted"
  | "paused";

type ActivityOutcome = NonNullable<RuntimeActivityPresentation["outcome"]>;

interface RuntimeActivityNotice {
  active: true;
  key: string;
  kind: "status_notice";
  stateKind:
    | "thinking"
    | "loading_local_model"
    | "queued"
    | "waiting_background";
  queueAhead?: number;
}

export type RuntimeActivityPathItem =
  | RuntimeActivityNotice
  | {
      active: boolean;
      kind: "thinking";
      key: string;
      title: string;
    }
  | {
      active: boolean;
      entries: readonly RuntimeActivityEntry[];
      key: string;
      kind: "command";
      name: string;
      outcome?: ActivityOutcome;
      title: string;
      unconfirmed?: boolean;
    }
  | {
      active: boolean;
      activityKind: "interaction";
      entries: readonly RuntimeActivityEntry[];
      key: string;
      kind: "activity";
      outcome?: ActivityOutcome;
      unconfirmed?: boolean;
      title: string;
    }
  | {
      calls: readonly RuntimeActivityPathToolCall[];
      kind: "tool_calls";
      key: string;
    }
  | {
      active: boolean;
      command: TaskCommand;
      outcome?: ActivityOutcome;
      key: string;
      kind: "task";
      taskId?: string;
    }
  | {
      explanation?: string;
      key: string;
      kind: "plan";
      steps: RuntimePlanPresentation["steps"];
    }
  | {
      key: string;
      kind: "reply";
      outputId: string;
      outputKind: RuntimeOutputPresentation["kind"];
      messageId?: string;
      messageRoomId?: string;
      text?: string;
    }
  | {
      kind: "outcome";
      key: string;
      /** Why the Run failed, for the words the view shows. */
      failure?: RuntimeExecutionFailure;
      tone: "canceled" | "failed" | "attention";
      unconfirmedFollowUps?: true;
    };

export interface RuntimeActivityPathToolCall {
  active: boolean;
  entries: readonly RuntimeActivityEntry[];
  id: string;
  kind: RuntimeActivityPresentation["kind"];
  name: string;
  outcome?: ActivityOutcome;
  unconfirmed?: boolean;
}

const TOOL_KINDS = new Set<RuntimeActivityPresentation["kind"]>([
  "browse",
  "delegation",
  "file_change",
  "image",
  "message",
  "message_read",
  "read",
  "recovery",
  "review",
  "search",
  "tool",
]);

export function projectRuntimeActivityPath(
  records: readonly TeamHubRuntimePresentationEventRecord[],
  replies: ReadonlyMap<string, string> = new Map(),
  lifecycle: RuntimeActivityLifecycle = "active",
): RuntimeActivityPathItem[] {
  const activities = indexActivities(records);
  const items: RuntimeActivityPathItem[] = [];
  let notice: RuntimeActivityNotice | undefined;

  const markThinkingInactive = () => {
    const previous = items.at(-1);
    if (previous?.kind !== "thinking" || !previous.active) return;
    items[items.length - 1] = { ...previous, active: false };
  };

  const upsertThinking = (eventOrdinal: string, title: string) => {
    const previous = items.at(-1);
    if (previous?.kind === "thinking" && previous.title === title) {
      items[items.length - 1] = { ...previous, active: true };
      return;
    }
    if (previous?.kind === "thinking") {
      items[items.length - 1] = { ...previous, active: false };
    }
    items.push({
      active: true,
      kind: "thinking",
      key: `thinking:${eventOrdinal}`,
      title,
    });
  };

  for (const record of records) {
    const event = record.event;
    if (event.type === "status.changed") {
      if (
        event.status === "thinking" ||
        event.status === "queued" ||
        event.status === "waiting_background"
      ) {
        const title =
          event.status === "thinking" ? event.title?.trim() : undefined;
        if (title) {
          notice = undefined;
          upsertThinking(record.event_ordinal, title);
        } else {
          const previous = items.at(-1);
          if (
            event.status === "thinking" &&
            previous?.kind === "thinking" &&
            previous.active
          )
            continue;
          markThinkingInactive();
          notice = {
            active: true,
            key: notice?.key ?? `notice:${record.event_ordinal}`,
            kind: "status_notice",
            stateKind:
              event.stage === "loading_local_model" && event.status === "queued"
                ? "loading_local_model"
                : event.status,
            ...(event.status === "queued" && event.queue_ahead !== undefined
              ? { queueAhead: event.queue_ahead }
              : {}),
          };
        }
        continue;
      }
      notice = undefined;
      markThinkingInactive();
      if (event.status === "stopped") {
        const unconfirmedFollowUps = Boolean(
          event.unconfirmed_input_ids?.length,
        );
        if (event.outcome !== "completed" || unconfirmedFollowUps) {
          items.push({
            kind: "outcome",
            key: `outcome:${record.segment_id}:${record.event_ordinal}`,
            ...(event.outcome === "failed" && event.failure
              ? { failure: event.failure }
              : {}),
            ...(unconfirmedFollowUps ? { unconfirmedFollowUps: true } : {}),
            tone:
              event.outcome === "completed"
                ? "attention"
                : event.outcome === "failed" &&
                    !isRunInterruption(event.failure)
                  ? "failed"
                  : "canceled",
          });
        }
      }
      continue;
    }
    if (event.type === "plan.updated") {
      notice = undefined;
      upsertPlan(items, event);
      continue;
    }
    if (event.type === "presentation.output_created") {
      notice = undefined;
      markThinkingInactive();
      const messageId =
        record.message_id ??
        (event.surface === "room_timeline" ? event.output_id : undefined);
      const text = messageId ? replies.get(messageId)?.trim() : undefined;
      items.push({
        key: `reply:${event.output_id}`,
        kind: "reply",
        outputId: event.output_id,
        outputKind: event.output_kind,
        messageId,
        ...(record.message_room_id
          ? { messageRoomId: record.message_room_id }
          : {}),
        ...(text ? { text } : {}),
      });
      continue;
    }
    if (event.type !== "activity.started") continue;
    notice = undefined;
    const activity = activities.get(event.activity_id);
    if (!activity) continue;
    markThinkingInactive();
    pushActivity(items, activity);
  }
  const stopped = runtimeStoppedEvent(records);
  if (lifecycle === "active" && !stopped) {
    if (notice) items.push(notice);
    return items;
  }
  return items.map((item) => {
    if (item.kind === "tool_calls")
      return {
        ...item,
        calls: item.calls.map((call) => ({
          ...call,
          active: false,
          unconfirmed: call.outcome === undefined,
        })),
      };
    if (item.kind === "command" || item.kind === "activity")
      return {
        ...item,
        active: false,
        unconfirmed: item.outcome === undefined,
      };
    if (item.kind === "thinking" || item.kind === "task")
      return { ...item, active: false };
    if (item.kind === "plan")
      return {
        ...item,
        steps: item.steps.map((step) =>
          step.status === "in_progress"
            ? { ...step, status: "pending" as const }
            : step,
        ),
      };
    return item;
  });
}

function upsertPlan(
  items: RuntimeActivityPathItem[],
  event: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "plan.updated" }
  >,
) {
  const plan: RuntimeActivityPathItem = {
    ...(event.explanation === undefined
      ? {}
      : { explanation: event.explanation }),
    key: "plan",
    kind: "plan",
    steps: event.steps.map((step) => ({ ...step })),
  };
  const index = items.findIndex((item) => item.kind === "plan");
  if (index >= 0) {
    items[index] = plan;
    return;
  }
  items.push(plan);
}

function indexActivities(
  records: readonly TeamHubRuntimePresentationEventRecord[],
) {
  const activities = new Map<string, RuntimeActivityPresentation>();
  for (const item of projectRuntimeChatPresentation(records).items) {
    if (item.type !== "status") continue;
    for (const activity of item.activities ?? []) {
      activities.set(activity.activityId, activity);
    }
  }
  return activities;
}

function pushActivity(
  items: RuntimeActivityPathItem[],
  activity: RuntimeActivityPresentation,
) {
  const entries = activity.entries ?? [];
  const active = activity.outcome === undefined;
  if (activity.kind === "response") return;
  // The Computer names a TeamHub command by what it does, so a Task step can
  // arrive as any kind; its `teamhub task` command line is what marks it.
  const input = inputBlock(entries);
  const task = parseTaskCommand(commandText(input));
  if (task) {
    const taskId =
      task.taskId ??
      (task.operation === "create"
        ? createdTaskId(outputText(entries, input))
        : undefined);
    items.push({
      active,
      command: task,
      ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
      key: activity.activityId,
      kind: "task",
      ...(taskId ? { taskId } : {}),
    });
    return;
  }
  if (activity.kind === "command") {
    items.push({
      active,
      entries,
      key: activity.activityId,
      kind: "command",
      name: commandSummary(activity),
      title: activity.title,
      ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
    });
    return;
  }
  if (activity.kind === "interaction") {
    items.push({
      active,
      activityKind: activity.kind,
      entries,
      key: activity.activityId,
      kind: "activity",
      title: activity.title,
      ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
    });
    return;
  }
  if (!TOOL_KINDS.has(activity.kind)) return;
  const call: RuntimeActivityPathToolCall = {
    active,
    entries,
    id: activity.activityId,
    kind: activity.kind,
    name: activity.title,
    ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
  };
  const previous = items.at(-1);
  if (previous?.kind === "tool_calls") {
    items[items.length - 1] = {
      ...previous,
      calls: [...previous.calls, call],
    };
    return;
  }
  items.push({
    calls: [call],
    kind: "tool_calls",
    key: `tools:${activity.activityId}`,
  });
}

/** An Activity's input: its first code or JSON block. */
function inputBlock(entries: readonly RuntimeActivityEntry[]) {
  return entries.find(
    (entry) =>
      entry.type === "content" &&
      (entry.block.format === "code" || entry.block.format === "json"),
  );
}

/** The command line an Activity ran, from its input block. */
function commandText(block: RuntimeActivityEntry | undefined) {
  if (block?.type !== "content") return "";
  if (block.block.format === "code") return block.block.content;
  try {
    const input = JSON.parse(block.block.content) as {
      cmd?: unknown;
      command?: unknown;
    };
    const command = input.cmd ?? input.command;
    if (typeof command === "string") return command;
    if (Array.isArray(command)) return command.join(" ");
  } catch {
    // An unreadable input is not a Task command.
  }
  return "";
}

/** What the Activity published besides its input, such as a CLI receipt. */
function outputText(
  entries: readonly RuntimeActivityEntry[],
  input: RuntimeActivityEntry | undefined,
) {
  return entries
    .map((entry) =>
      entry !== input && entry.type === "content" ? entry.block.content : "",
    )
    .join("\n");
}

function commandSummary(activity: RuntimeActivityPresentation) {
  const codeBlock = activity.entries?.find(
    (entry) =>
      entry.type === "content" &&
      (entry.block.format === "code" || entry.block.format === "json"),
  );
  if (codeBlock?.type === "content") {
    const firstLine = codeBlock.block.content.split("\n", 1)[0]?.trim();
    if (firstLine) return truncateCommand(firstLine);
  }
  return activity.detail ?? activity.title;
}

function truncateCommand(value: string) {
  return value.length > 88 ? `${value.slice(0, 85).trimEnd()}...` : value;
}

/** One flattened action call inside a consecutive tool-call cluster. */
export interface ActivityClusterStep {
  active: boolean;
  entries: readonly RuntimeActivityEntry[];
  id: string;
  kind: RuntimeActivityPresentation["kind"];
  name: string;
  outcome?: ActivityOutcome;
  tool: string;
  unconfirmed?: boolean;
}

export type RuntimeActivityDisplayBlock =
  | {
      active: boolean;
      key: string;
      kind: "thinking";
      title: string;
    }
  | {
      key: string;
      kind: "action_cluster";
      live: boolean;
      steps: readonly ActivityClusterStep[];
    }
  | Extract<
      RuntimeActivityPathItem,
      { kind: "task" | "plan" | "reply" | "outcome" | "status_notice" }
    >;

/**
 * Groups consecutive tool/command/interaction actions between narrative beats
 * into unified clusters. While the run is still active and a cluster sits at
 * the live frontier with running steps, it renders as a single in-place
 * blur-morph row; once settled (another narrative arrives or the run ends),
 * 1 step renders directly and >=2 steps collapse into a single summary row.
 */
export function buildActivityDisplayBlocks(
  items: readonly RuntimeActivityPathItem[],
  options: { isRunActive: boolean; includeIntermediate?: boolean },
): RuntimeActivityDisplayBlock[] {
  const { isRunActive, includeIntermediate = false } = options;
  const lastReplyKey = [...items]
    .reverse()
    .find((item) => item.kind === "reply")?.key;

  const blocks: RuntimeActivityDisplayBlock[] = [];

  const appendSteps = (key: string, steps: readonly ActivityClusterStep[]) => {
    const filtered = includeIntermediate
      ? steps
      : steps.filter(
          (step) =>
            !(
              step.kind === "message" &&
              !isAbnormalActivityOutcome(step.outcome) &&
              !step.unconfirmed
            ),
        );
    if (filtered.length === 0) return;
    const previous = blocks.at(-1);
    if (previous?.kind === "action_cluster") {
      blocks[blocks.length - 1] = {
        ...previous,
        steps: [...previous.steps, ...filtered],
      };
      return;
    }
    blocks.push({
      key,
      kind: "action_cluster",
      live: false,
      steps: [...filtered],
    });
  };

  for (const item of items) {
    if (item.kind === "reply") {
      if (!includeIntermediate && item.key !== lastReplyKey) continue;
      blocks.push(item);
      continue;
    }
    if (item.kind === "command") {
      appendSteps(`cluster:${item.key}`, [
        {
          active: item.active,
          entries: item.entries,
          id: item.key,
          kind: "command",
          name: item.name,
          tool: item.title,
          ...(item.outcome === undefined ? {} : { outcome: item.outcome }),
          ...(item.unconfirmed ? { unconfirmed: true } : {}),
        },
      ]);
      continue;
    }
    if (item.kind === "activity") {
      appendSteps(`cluster:${item.key}`, [
        {
          active: item.active,
          entries: item.entries,
          id: item.key,
          kind: item.activityKind,
          name: item.title,
          tool: item.title,
          ...(item.outcome === undefined ? {} : { outcome: item.outcome }),
          ...(item.unconfirmed ? { unconfirmed: true } : {}),
        },
      ]);
      continue;
    }
    if (item.kind === "tool_calls") {
      appendSteps(
        `cluster:${item.key}`,
        item.calls.map((call) => ({
          active: call.active,
          entries: call.entries,
          id: call.id,
          kind: call.kind,
          name: call.name,
          tool: call.name,
          ...(call.outcome === undefined ? {} : { outcome: call.outcome }),
          ...(call.unconfirmed ? { unconfirmed: true } : {}),
        })),
      );
      continue;
    }
    blocks.push(item);
  }

  if (!isRunActive || blocks.length === 0) return blocks;

  // Mark the trailing action cluster live only while it actually contains an
  // active step. If an earlier step in that cluster already failed/canceled/
  // declined, split the settled prefix ahead of the live frontier so neither
  // the failure nor the active step is hidden.
  const lastIndex = blocks.length - 1;
  const tail = blocks[lastIndex];
  if (
    tail?.kind === "action_cluster" &&
    tail.steps.some((step) => step.active)
  ) {
    let lastFailedIndex = -1;
    for (let i = 0; i < tail.steps.length; i += 1) {
      const outcome = tail.steps[i]!.outcome;
      if (isAbnormalActivityOutcome(outcome)) {
        lastFailedIndex = i;
      }
    }
    if (lastFailedIndex >= 0 && lastFailedIndex < tail.steps.length - 1) {
      const settledPrefix = tail.steps.slice(0, lastFailedIndex + 1);
      const liveSuffix = tail.steps.slice(lastFailedIndex + 1);
      if (liveSuffix.some((step) => step.active)) {
        blocks.splice(
          lastIndex,
          1,
          {
            key: tail.key,
            kind: "action_cluster",
            live: false,
            steps: settledPrefix,
          },
          {
            key: `cluster:${liveSuffix[0]!.id}`,
            kind: "action_cluster",
            live: true,
            steps: liveSuffix,
          },
        );
        return blocks;
      }
    }
    if (lastFailedIndex < 0) {
      blocks[lastIndex] = {
        ...tail,
        live: true,
      };
    }
  }
  return blocks;
}
