import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  taskExecutionLifecycle,
  useTaskActivities,
} from "@/features/work-items/use-task-activities";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubTaskExecution,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { CancelTaskButton } from "../../chat/cancel-task-button";
import { useCancelRoomBackgroundTask } from "../../chat/use-room-background-tasks";
import { createRoomCardDecisionController } from "../../cards/room-card-decision-controller";
import {
  knownRoomMessageCard,
  RoomMessageCard,
} from "../../cards/room-message-card";
import { ActorAvatar } from "../../members/actor-avatar";
import {
  roomMessagesInfiniteQueryOptions,
  teamHubIdentityQueryOptions,
} from "../../room-queries";
import { RuntimeActivityPath } from "../../runtime-status/runtime-activity-path-view";
import {
  TaskActivityLinksProvider,
  TaskStatusPill,
} from "../../runtime-status/task-activity-block";
import { useTaskActivityEvents } from "../../runtime-status/use-task-activity-events";
import { useOpenRoomMessage } from "../../use-open-room-message";
import { PanelLoading } from "../panel-loading";
import { sidePanelMessages } from "../side-panel.messages";
import { activityPanelMessages as m } from "./activity-panel.messages";
import {
  hasVisibleTrajectoryItems,
  RuntimeTrajectoryView,
} from "./runtime-trajectory-view";
import { TaskInputBubble } from "./task-input-bubble";

/** Lets the task blocks in an activity log open their Task's conversation. */
export function TaskConversationProvider({
  children,
  onSelectMessage,
  roomId,
  tenantId,
}: {
  children: ReactNode;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  /** The Room whose Meta delegated these Tasks. */
  roomId: string;
  tenantId: string;
}) {
  const [task, setTask] = useState<{ id: string; title: string }>();
  const openTask = useCallback(
    (id: string, title: string) => setTask({ id, title }),
    [],
  );
  return (
    <TaskActivityLinksProvider openTask={openTask} tenantId={tenantId}>
      {children}
      {task ? (
        <TaskConversationDialog
          onClose={() => setTask(undefined)}
          onSelectMessage={onSelectMessage}
          originRoomId={roomId}
          taskId={task.id}
          tenantId={tenantId}
          title={task.title}
        />
      ) : null}
    </TaskActivityLinksProvider>
  );
}

/**
 * A Task, read like a Room: the Meta's brief and follow-ups on the right, and
 * on the left everything its AlterEgo thought, ran and replied, with the cards
 * it raised, answerable here.
 */
export function TaskConversationDialog({
  onClose,
  onSelectMessage,
  originRoomId,
  taskId,
  tenantId,
  title,
}: {
  onClose: () => void;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  /** The Room whose Meta delegated the Task; its members can cancel it. */
  originRoomId: string;
  taskId: string;
  tenantId: string;
  title: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const openMessage = useOpenRoomMessage(tenantId);
  const cancel = useCancelRoomBackgroundTask({
    client,
    roomId: originRoomId,
    tenantId,
  });
  const data = useTaskActivities({ enabled: true, taskId, tenantId });
  const execution = data.execution.data;
  const { active, paused } = taskExecutionLifecycle(execution);
  const live = active || paused;
  const messages = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, data.roomId ?? ""),
    enabled: Boolean(data.roomId),
    refetchInterval: live ? 2_000 : false,
  });
  const publicMessages = messages.data?.pages.flatMap((page) => page.items);
  const conversation = useQuery({
    queryKey: ["teamhub", tenantId, "task-conversation", taskId],
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tasks/{taskId}/conversation", {
          params: { path: { taskId } },
        }),
      ),
    refetchInterval: live ? 3_000 : false,
  });
  const entries = useMemo(
    () =>
      [
        ...(conversation.data?.inputs ?? []).map((input) => ({
          at: input.created_at,
          input,
          key: `input:${input.id}`,
          kind: "input" as const,
        })),
        ...data.runStatuses.map((runStatus) => ({
          at: runStatus.created_at,
          key: `run:${runStatus.id}`,
          kind: "run" as const,
          runStatus,
        })),
        ...(conversation.data?.cards ?? []).map((card) => ({
          at: card.created_at,
          card,
          key: `card:${card.decision_id}`,
          kind: "card" as const,
        })),
      ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    [conversation.data, data.runStatuses],
  );

  function selectMessage(messageId: string, messageRoomId?: string) {
    if (!messageRoomId) return;
    onClose();
    if (onSelectMessage) onSelectMessage(messageId, messageRoomId);
    else openMessage(messageId, messageRoomId);
  }

  return (
    <ModalDialog
      closeOnBackdrop
      footer={
        live ? (
          <CancelTaskButton
            cancel={async () => {
              await cancel(taskId);
              await data.execution.refetch();
            }}
            prominent
            title={title}
          />
        ) : undefined
      }
      onClose={onClose}
      size="lg"
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{title}</span>
          {execution ? <TaskStatusPill status={execution.status} /> : null}
        </span>
      }
    >
      <div
        aria-label={t(m.taskConversation)}
        className="flex min-h-64 flex-col gap-3 px-5 py-4 text-[15px] leading-[22px]"
        role="log"
      >
        {conversation.isPending || data.activities.isPending ? (
          <PanelLoading label={t(sidePanelMessages.loadingTask)} />
        ) : (
          entries.map((entry) =>
            entry.kind === "input" ? (
              entry.input.source === "system" ? (
                <p
                  className="px-12 text-center text-xs text-app-muted"
                  key={entry.key}
                >
                  {entry.input.body}
                </p>
              ) : (
                <TaskInputBubble
                  authorKind={entry.input.author.kind}
                  body={entry.input.body}
                  key={entry.key}
                />
              )
            ) : entry.kind === "run" ? (
              <TaskConversationRun
                key={`${tenantId}:${entry.key}`}
                messages={publicMessages}
                execution={execution}
                onSelectMessage={selectMessage}
                roomId={data.roomId ?? ""}
                runStatus={entry.runStatus}
                tenantId={tenantId}
              />
            ) : (
              <div className="pr-12 pl-11" key={entry.key}>
                <TaskApprovalCard
                  messageId={entry.card.message_id}
                  roomId={entry.card.room_id}
                  tenantId={tenantId}
                />
              </div>
            ),
          )
        )}
      </div>
    </ModalDialog>
  );
}

/** One AlterEgo turn, step by step: its own history, or live progress. */
export function TaskConversationRun({
  messages,
  execution,
  onSelectMessage,
  roomId,
  runStatus,
  tenantId,
}: {
  messages?: readonly TeamHubMessage[];
  execution?: TeamHubTaskExecution | null;
  onSelectMessage: (messageId: string, roomId?: string) => void;
  roomId: string;
  runStatus: TeamHubRunStatus;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const { active, paused, lifecycle } = taskExecutionLifecycle(
    execution,
    runStatus,
  );
  const { id, run_id: runId, revision } = runStatus;
  const requested = useRef({ runId, revision });
  const history = useQuery({
    enabled: Boolean(roomId),
    queryKey: ["teamhub", tenantId, "rooms", roomId, "runs", id, "activities"],
    queryFn: ({ signal }) => {
      requested.current = { runId, revision };
      return teamHubData(
        client.api.GET("/v0/rooms/{roomId}/runs/{runId}/activities", {
          signal,
          params: { path: { roomId, runId } },
        }),
      );
    },
    refetchInterval: active && roomId ? 3_000 : false,
    retry: false,
  });
  const refresh = useEffectEvent((cancelRefetch = false) => {
    void history.refetch({ cancelRefetch });
  });
  const isOpen = active || paused;
  const lastOpen = useRef<{ roomId: string; id: string; runId: string }>(
    undefined,
  );
  useEffect(() => {
    const previous = lastOpen.current;
    lastOpen.current = roomId && isOpen ? { roomId, id, runId } : undefined;
    if (
      isOpen ||
      previous?.roomId !== roomId ||
      previous.id !== id ||
      previous.runId !== runId
    )
      return;

    // The Computer can flush the last native result after TeamHub closes the Run.
    refresh(true);
    const timer = window.setTimeout(() => refresh(true), 2_000);
    return () => window.clearTimeout(timer);
  }, [roomId, id, runId, isOpen]);
  // A revision arriving during a read needs one follow-up with the newest revision.
  useEffect(() => {
    if (
      roomId &&
      !history.isFetching &&
      (requested.current.revision !== revision ||
        requested.current.runId !== runId)
    )
      refresh();
  }, [roomId, runId, revision, history.isFetching]);

  // Native history links a turn by its tool calls, so a turn without one,
  // or a live turn the Runtime has not written yet, has none; its published
  // steps stand in.
  const native =
    history.data?.status === "available" &&
    hasVisibleTrajectoryItems(t, history.data.records, active)
      ? history.data.records
      : undefined;
  const events = useTaskActivityEvents({
    tenantId,
    roomId,
    runStatusId: runStatus.id,
    revision: runStatus.revision,
    enabled: Boolean(roomId) && !native && !history.isPending,
  });
  return (
    <div className="flex gap-2 pr-12">
      <ActorAvatar
        actorId={runStatus.agent.id}
        kind="agent"
        name={runStatus.agent.display_name}
        size="sm"
      />
      <div className="min-w-0 flex-1">
        <p className="mb-1 flex items-center gap-2 text-sm text-app-ink">
          {runStatus.agent.display_name}
          {active ? (
            <span
              aria-label={t(m.agentWorking)}
              className="activity-shimmer text-xs text-app-activity-muted"
              role="img"
            >
              {t(m.runWorking)}
            </span>
          ) : paused ? (
            <span className="text-xs text-app-muted">{t(m.runPaused)}</span>
          ) : null}
        </p>
        {native ? (
          <RuntimeTrajectoryView live={active} records={native} />
        ) : events.data ? (
          <div className="[&_ol]:px-0 [&_ol]:py-1">
            <RuntimeActivityPath
              embedded
              lifecycle={lifecycle}
              messages={messages}
              onSelectMessage={onSelectMessage}
              records={events.data.items}
              roomId={roomId}
              startedAt={runStatus.created_at}
              updatedAt={runStatus.updated_at}
            />
          </div>
        ) : events.error ? (
          <div
            className="flex flex-wrap items-center gap-2 text-xs text-app-muted"
            role="alert"
          >
            <p>{t(m.activityLoadFailed)}</p>
            <Button
              disabled={events.isFetching}
              onClick={() => void events.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <PanelLoading label={t(sidePanelMessages.loadingActivity)} />
        )}
      </div>
    </div>
  );
}

/**
 * A card the Task's AlterEgo raised. The card itself is a Message in the Room
 * that delegated the Task; it is answerable here too.
 */
function TaskApprovalCard({
  messageId,
  roomId,
  tenantId,
}: {
  messageId: string;
  roomId: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => ["teamhub", tenantId, "rooms", roomId, "messages", messageId],
    [messageId, roomId, tenantId],
  );
  const message = useQuery({
    queryKey,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/rooms/{roomId}/messages/{messageId}", {
          params: { path: { roomId, messageId } },
        }),
      ),
    retry: false,
  });
  const controller = useMemo(
    () =>
      createRoomCardDecisionController({
        client,
        onResolved: (resolved) => {
          queryClient.setQueryData(queryKey, resolved);
          void queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "task-conversation"],
          });
        },
        roomId,
        tenantId,
      }),
    [client, queryClient, queryKey, roomId, tenantId],
  );
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const currentActorId = identity.data?.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const card = knownRoomMessageCard(message.data?.card);
  if (!card) return null;
  return (
    <RoomMessageCard
      card={card}
      currentActorId={currentActorId}
      messageId={messageId}
      onDecision={async (decision) => {
        await controller.decide(decision);
      }}
      roomId={roomId}
      tenantId={tenantId}
    />
  );
}
