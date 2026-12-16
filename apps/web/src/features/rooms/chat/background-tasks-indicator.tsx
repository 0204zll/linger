import { suppressFollowUpClick } from "@/components/ui/suppress-follow-up-click";
import { ArrowUp01Icon, Clock01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRoomBackgroundTask } from "@/features/teamhub/teamhub-types";
import {
  backgroundTaskPillSummary,
  backgroundTaskPopoverStatusLabel,
  isBackgroundTaskQueuedOrLoadingStatus,
  type BackgroundTaskPillIndicator,
} from "../runtime-status/background-task-status";
import {
  backgroundTaskStatusFromSummary,
  type BackgroundTaskLiveStatus,
} from "../runtime-status/background-task-status-derive";
import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import { CancelTaskButton } from "./cancel-task-button";
import {
  useCancelRoomBackgroundTask,
  useRoomBackgroundTasks,
} from "./use-room-background-tasks";

const TaskConversationDialog = lazy(() =>
  import("../task-sidebar/adapters/task-conversation-dialog").then((m) => ({
    default: m.TaskConversationDialog,
  })),
);

/**
 * One floating line above the composer while this Room's Meta has background
 * Tasks active. It opens a compact two-line list showing each running Task's
 * brief or each waiting Task's live queue/model status, where each can be
 * opened or canceled, and disappears once every Task is done.
 */
export function BackgroundTasksIndicator({
  client,
  dockVisible = false,
  roomId,
  tasks: providedTasks,
  tenantId,
}: {
  client: TeamHubClient;
  dockVisible?: boolean;
  roomId: string;
  tasks?: readonly TeamHubRoomBackgroundTask[];
  tenantId: string;
}) {
  const fetchedTasks = useRoomBackgroundTasks({
    client,
    enabled: providedTasks === undefined,
    roomId,
    tenantId,
  });
  const tasks = providedTasks ?? fetchedTasks;
  const cancel = useCancelRoomBackgroundTask({ client, roomId, tenantId });
  // The opened Task stays open after it finishes and leaves the list.
  const [opened, setOpened] = useState<TeamHubRoomBackgroundTask>();
  const activeBackgroundTask = opened
    ? tasks.find((task) => task.id === opened.id)
    : undefined;
  return (
    <>
      {tasks.length ? (
        // Floats over the bottom of the timeline instead of pushing the composer.
        <div className="relative h-0">
          <BackgroundTasksPill
            dockVisible={dockVisible}
            onCancel={cancel}
            onOpen={setOpened}
            tasks={tasks}
          />
        </div>
      ) : null}
      {opened ? (
        <Suspense fallback={null}>
          <TaskConversationDialog
            backgroundTask={activeBackgroundTask}
            onClose={() => setOpened(undefined)}
            originRoomId={roomId}
            taskId={opened.id}
            tenantId={tenantId}
            title={activeBackgroundTask?.title ?? opened.title}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export function BackgroundTasksPill({
  dockVisible = false,
  onCancel,
  onOpen,
  tasks,
}: {
  dockVisible?: boolean;
  /** Stops one Task; it settles once the Task has left the list. */
  onCancel?: (taskId: string) => Promise<void>;
  /** Opens one Task's conversation. */
  onOpen?: (task: TeamHubRoomBackgroundTask) => void;
  tasks: readonly TeamHubRoomBackgroundTask[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const listId = useId();
  const pillStatusId = `${listId}-pill-status`;
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      // The paired click would otherwise reach the control underneath.
      if ((event.button ?? 0) === 0) suppressFollowUpClick(event);
      setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);
  const summary = backgroundTaskPillSummary(t, tasks);
  return (
    <div
      className={cn(
        "absolute left-1/2 z-20 -translate-x-1/2",
        dockVisible ? "bottom-10" : "bottom-2",
      )}
      ref={root}
    >
      {open ? (
        <section
          aria-label={t(m.backgroundTasks)}
          className="absolute bottom-full left-1/2 mb-1.5 flex max-h-[min(360px,calc(100dvh-140px))] w-[min(380px,calc(100vw-48px))] -translate-x-1/2 flex-col rounded-xl bg-popover p-1.5 shadow-md"
          id={listId}
        >
          <p className="shrink-0 px-2 pt-1 pb-1.5 text-[12px] leading-[18px] font-[470] text-app-muted">
            {t(m.backgroundTasks)}
          </p>
          <ul className="workspace-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto">
            {tasks.map((task) => {
              const live = backgroundTaskStatusFromSummary(task);
              const statusLabel = backgroundTaskPopoverStatusLabel(t, live);
              const requirement = task.requirement.trim();
              const statusId = `${listId}-status-${task.id}`;
              return (
                <li
                  className="flex items-center gap-1.5 rounded-md hover:bg-muted"
                  data-task-status={live.status}
                  key={task.id}
                >
                  <button
                    aria-describedby={statusId}
                    aria-label={t(m.openTask, { title: task.title })}
                    className="grid min-w-0 flex-1 grid-cols-[12px_minmax(0,1fr)] items-baseline gap-x-2 rounded-md py-1.5 pr-1 pl-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus disabled:cursor-default"
                    disabled={!onOpen}
                    onClick={() => {
                      setOpen(false);
                      onOpen?.(task);
                    }}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="flex items-center justify-center self-center"
                    >
                      <TaskRowStatusIcon live={live} />
                    </span>
                    <span className="truncate text-sm leading-5 text-app-ink">
                      {task.title}
                    </span>
                    {statusLabel ? (
                      <span
                        className="col-start-2 truncate text-[12px] leading-[18px] font-[470] text-app-warning"
                        id={statusId}
                      >
                        {statusLabel}
                      </span>
                    ) : (
                      <>
                        <span className="col-start-2 truncate text-[12px] leading-[18px] text-app-muted">
                          {requirement || t(m.taskStatusRunning)}
                        </span>
                        <span className="sr-only" id={statusId}>
                          {requirement
                            ? `${t(m.taskStatusRunning)}. ${requirement}`
                            : t(m.taskStatusRunning)}
                        </span>
                      </>
                    )}
                  </button>
                  {onCancel ? (
                    <span className="shrink-0 pr-1">
                      <CancelTaskButton
                        cancel={() => onCancel(task.id)}
                        title={task.title}
                      />
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <button
        aria-controls={open ? listId : undefined}
        aria-describedby={pillStatusId}
        aria-expanded={open}
        className="flex h-7 items-center gap-1.5 rounded-full bg-app-surface pr-2.5 pl-2 text-[12px] leading-[18px] font-[470] whitespace-nowrap text-app-ink shadow-sm transition-shadow hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/40"
        data-pill-indicator={summary.indicator}
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <PillStatusIndicator indicator={summary.indicator} />
        {summary.label}
        <span
          className={cn(
            "inline-flex text-app-muted transition-transform",
            open && "rotate-180",
          )}
        >
          <Icon icon={ArrowUp01Icon} size={12} />
        </span>
      </button>
      <span className="sr-only" id={pillStatusId}>
        {summary.statusDescription}
      </span>
    </div>
  );
}

function PillStatusIndicator({
  indicator,
}: {
  indicator: BackgroundTaskPillIndicator;
}) {
  if (indicator === "spinner") {
    return (
      <span
        aria-hidden="true"
        className="size-[11px] animate-spin rounded-full border-[1.5px] border-app-border-strong border-t-app-ink motion-reduce:animate-none"
      />
    );
  }
  if (indicator === "approval") {
    return (
      <span
        aria-hidden="true"
        className="size-2 rounded-full bg-app-warning motion-safe:animate-pulse"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex items-center justify-center text-app-warning"
    >
      <Icon icon={Clock01Icon} size={12} />
    </span>
  );
}

function TaskRowStatusIcon({ live }: { live: BackgroundTaskLiveStatus }) {
  if (live.status === "waiting_for_approval") {
    return <span className="size-1.5 rounded-full bg-app-warning" />;
  }
  if (isBackgroundTaskQueuedOrLoadingStatus(live.status)) {
    return (
      <span className="inline-flex text-app-warning">
        <Icon icon={Clock01Icon} size={12} />
      </span>
    );
  }
  return <span className="size-1.5 rounded-full bg-app-muted" />;
}
