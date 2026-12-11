import {
  SentIcon,
  TaskAdd01Icon,
  TaskDaily01Icon,
  TaskDone01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, type ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTaskExecution } from "@/features/teamhub/teamhub-types";
import { tenantWorkItemTargetQueryOptions } from "@/features/work-items/work-item-queries";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActivityPureCard } from "./runtime-activity-entries";
import { runtimeActivityOutcomeLabel } from "./runtime-live-status";
import type { RuntimeActivityPresentation } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import type { TaskCommand } from "./task-command";

interface TaskActivityLinks {
  tenantId: string;
  openTask?: (taskId: string, title: string) => void;
}

const TaskActivityLinksContext = createContext<TaskActivityLinks | null>(null);

/** Lets task blocks inside an activity log read Tasks and open one. */
export function TaskActivityLinksProvider({
  children,
  openTask,
  tenantId,
}: TaskActivityLinks & { children: ReactNode }) {
  const links = useMemo(() => ({ openTask, tenantId }), [openTask, tenantId]);
  return (
    <TaskActivityLinksContext.Provider value={links}>
      {children}
    </TaskActivityLinksContext.Provider>
  );
}

const VERBS: Record<TaskCommand["operation"], Message<string>> = {
  create: m.taskStarted,
  send: m.taskSentTo,
  stop: m.taskStopped,
  check: m.tasksChecked,
};
const GLYPHS = {
  create: TaskAdd01Icon,
  send: SentIcon,
  stop: TaskDone01Icon,
  check: TaskDaily01Icon,
};

/**
 * One `teamhub task …` step of a Meta's activity: rendered as a single-row
 * pure white hairline card with a 24px rounded tile icon, calm title/summary,
 * and plain-text status on the right (no pill badges).
 */
export function TaskActivityBlock({
  active = false,
  command,
  outcome,
  taskId,
}: {
  active?: boolean;
  command: TaskCommand;
  outcome?: RuntimeActivityPresentation["outcome"];
  taskId?: string;
}) {
  const t = useT();
  const links = useContext(TaskActivityLinksContext);
  const { client } = useTeamHubRuntime();
  const tenantId = links?.tenantId ?? "";
  const readable = Boolean(taskId && tenantId) && command.operation !== "check";
  const item = useQuery({
    ...tenantWorkItemTargetQueryOptions(client, tenantId, taskId ?? ""),
    enabled: readable && !command.name,
    retry: false,
  });
  const execution = useQuery({
    queryKey: ["teamhub", tenantId, "task-execution", taskId],
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tasks/{taskId}/execution", {
          params: { path: { taskId: taskId ?? "" } },
        }),
      ),
    enabled: readable,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.status === "running" ||
      query.state.data?.status === "waiting_for_approval"
        ? 5_000
        : false,
  });
  const title =
    command.operation === "check"
      ? undefined
      : (command.name ?? item.data?.title);
  const open =
    taskId && title !== undefined && links?.openTask
      ? () => links.openTask?.(taskId, title)
      : undefined;

  const subtitle =
    command.operation === "send" && command.message
      ? `“${command.message}”`
      : undefined;

  const unsuccessful = outcome && outcome !== "succeeded" ? outcome : undefined;
  const stateLabel = unsuccessful
    ? runtimeActivityOutcomeLabel(t, unsuccessful)
    : execution.data
      ? taskStateLabel(t, execution.data.status)
      : active
        ? t(m.taskStatusRunning)
        : undefined;
  const isRunningState =
    !unsuccessful && (execution.data?.status === "running" || active);

  const row = (
    <div className="flex w-full items-center justify-between gap-2.5 px-4 py-3 text-left">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-app-surface-soft text-app-activity-muted-hover">
          <Icon icon={GLYPHS[command.operation]} size={14} />
        </span>
        <div className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-1.5 text-[13px] leading-[1.4]">
            <span
              className={cn(
                "shrink-0 text-app-activity-muted",
                active && "activity-shimmer",
              )}
            >
              {t(VERBS[command.operation])}
            </span>
            {title ? (
              <span className="min-w-0 truncate text-app-activity-muted">
                {title}
              </span>
            ) : null}
          </div>
          {subtitle ? (
            <p className="mt-0.5 line-clamp-2 text-[12px] leading-[1.4] text-app-activity-muted">
              {subtitle}
            </p>
          ) : null}
        </div>
      </div>
      {stateLabel ? (
        <span
          className={cn(
            "shrink-0 text-[12px] whitespace-nowrap",
            unsuccessful === "failed" ||
              (!unsuccessful && execution.data?.status === "failed")
              ? "text-app-danger"
              : isRunningState
                ? "activity-shimmer"
                : "text-app-activity-muted",
          )}
        >
          {stateLabel}
        </span>
      ) : null}
    </div>
  );

  return (
    <li className="activity-stage-enter mb-5 last:mb-0">
      <ActivityPureCard>
        {open ? (
          <button
            aria-label={t(m.openTask, { title: title ?? "" })}
            className="block w-full cursor-pointer text-left transition-colors duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus"
            onClick={open}
            type="button"
          >
            {row}
          </button>
        ) : (
          row
        )}
      </ActivityPureCard>
    </li>
  );
}

function taskStateLabel(
  t: ReturnType<typeof useT>,
  status: TeamHubTaskExecution["status"],
): string {
  switch (status) {
    case "running":
      return t(m.taskStatusRunning);
    case "waiting_for_approval":
      return t(m.taskStatusNeedsApproval);
    case "idle":
      return t(m.taskStatusFinished);
    case "failed":
      return t(m.taskStatusFailed);
    case "canceled":
      return t(m.taskStatusStopped);
  }
}

/** A Task's execution state in a word, as its conversation header shows it. */
export function TaskStatusPill({
  status,
}: {
  status: TeamHubTaskExecution["status"];
}) {
  const t = useT();
  switch (status) {
    case "running":
      return <StatusPill tone="neutral">{t(m.taskStatusRunning)}</StatusPill>;
    case "waiting_for_approval":
      return (
        <StatusPill tone="warning">{t(m.taskStatusNeedsApproval)}</StatusPill>
      );
    case "idle":
      return <StatusPill tone="success">{t(m.taskStatusFinished)}</StatusPill>;
    case "failed":
      return <StatusPill tone="danger">{t(m.taskStatusFailed)}</StatusPill>;
    case "canceled":
      return <StatusPill>{t(m.taskStatusStopped)}</StatusPill>;
  }
}
