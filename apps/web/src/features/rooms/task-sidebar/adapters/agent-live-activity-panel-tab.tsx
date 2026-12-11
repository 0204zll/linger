import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { useInfiniteQuery } from "@tanstack/react-query";

import { ActorAvatar } from "../../members/actor-avatar";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { usePendingDecisionSince } from "../../cards/use-pending-decision-since";
import { roomMessagesInfiniteQueryOptions } from "../../room-queries";
import { RuntimeActivityPath } from "../../runtime-status/runtime-activity-path-view";
import type { RuntimeActivityLifecycle } from "../../runtime-status/runtime-activity-path";
import {
  isRunWaitingOnDecision,
  runtimeBackgroundLabel,
  runtimeQueueLabel,
} from "../../runtime-status/runtime-live-status";
import { runtimeStatusMessages } from "../../runtime-status/runtime-status.messages";
import {
  type FollowLiveRun,
  useRuntimePresentationEventRecords,
} from "../../runtime-status/use-runtime-presentation-event-records";
import { PanelLoading } from "../panel-loading";
import { sidePanelMessages } from "../side-panel.messages";
import { activityPanelMessages as m } from "./activity-panel.messages";
import { TaskConversationProvider } from "./task-conversation-dialog";

const EMPTY_MESSAGES: readonly TeamHubMessage[] = [];

export function AgentLiveActivityPanelTab({
  activationKey,
  actorId,
  actorName,
  currentActorId,
  runStatusId,
  runId,
  hidden,
  messages = EMPTY_MESSAGES,
  messagesRoomId,
  onBack,
  onFollowLiveRun,
  onSelectMessage,
  backLabel,
  roomId,
  tenantId,
}: {
  activationKey?: number;
  actorId: string;
  actorName: string;
  currentActorId?: string;
  runStatusId?: string;
  runId?: string;
  hidden: boolean;
  messages?: readonly TeamHubMessage[];
  messagesRoomId: string;
  onBack?: () => void;
  onFollowLiveRun?: FollowLiveRun;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  backLabel?: string;
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const back = backLabel ?? t(m.backToAgentInfo);
  const { client } = useTeamHubRuntime();
  // The sidebar supplies its parent Room's messages. A Thread Activity shares
  // the Thread conversation's existing query instead of reading that parent.
  const targetMessages = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
    enabled: !hidden && roomId !== messagesRoomId,
  });
  const activityMessages =
    roomId === messagesRoomId
      ? messages
      : (targetMessages.data?.pages.flatMap((page) => page.items) ??
        EMPTY_MESSAGES);
  const waitingDecisionSince = usePendingDecisionSince(
    activityMessages,
    currentActorId,
  );
  const events = useRuntimePresentationEventRecords({
    runStatusId: runStatusId ?? "",
    runId,
    actorId,
    enabled: !hidden,
    onFollowLiveRun,
    roomId,
    tenantId,
  });
  const hasEvents = events.items.length > 0;
  const pending = events.pending;
  const runStatus = events.runStatus;
  const waitingForDecision =
    runStatus !== undefined &&
    isRunWaitingOnDecision(runStatus, events.items, waitingDecisionSince);
  const emptyLiveStatus =
    runStatus?.status === "active"
      ? runStatus.visibility_kind?.startsWith("background_")
        ? runtimeBackgroundLabel(t, runStatus)
        : runStatus.queued ||
            runStatus.visibility_kind === "starting" ||
            (runStatus.queue_ahead ?? 0) > 0 ||
            !hasEvents
          ? runtimeQueueLabel(t, runStatus.queue_ahead)
          : t(runtimeStatusMessages.stateWorking)
      : undefined;
  const emptyStopped = !hasEvents && runStatus?.status === "aborted";
  const lifecycle: RuntimeActivityLifecycle =
    !runStatus || runStatus.status === "active"
      ? "active"
      : runStatus.status === "aborted" &&
          runStatus.stop_reason !== "task_terminal"
        ? "interrupted"
        : "ended";

  return (
    <TaskConversationProvider
      onSelectMessage={onSelectMessage}
      roomId={roomId}
      tenantId={tenantId}
    >
      <div
        className={hidden ? "hidden" : "flex h-full min-h-0 flex-col bg-card"}
        data-testid="agent-live-activity-panel"
        data-run-id={runId}
        hidden={hidden || undefined}
        inert={hidden || undefined}
      >
        <header className="flex min-h-14 shrink-0 items-center gap-2.5 bg-card px-4 py-2">
          {onBack ? (
            <button
              aria-label={back}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
              onClick={onBack}
              title={back}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={16} />
            </button>
          ) : null}
          <ActorAvatar
            actorId={actorId}
            kind="agent"
            name={actorName}
            size="xs"
          />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-foreground">
              {t(m.agentActivity, { name: actorName })}
            </h2>
            <p className="truncate text-xs font-normal leading-4 text-app-muted">
              {t(
                pending ||
                  hasEvents ||
                  emptyLiveStatus ||
                  emptyStopped ||
                  waitingForDecision
                  ? m.activity
                  : m.waitingForActivity,
              )}
            </p>
          </div>
        </header>
        {events.error && !hasEvents && !waitingForDecision ? (
          <LiveActivityState
            detail={t(m.activityLoadFailedDetail)}
            title={t(m.activityLoadFailedTitle)}
          />
        ) : pending && !waitingForDecision ? (
          <PanelLoading label={t(sidePanelMessages.loadingActivity)} />
        ) : hasEvents || emptyLiveStatus || waitingForDecision ? (
          <RuntimeActivityPath
            key={`${activationKey}:${hidden}:${runId ?? runStatusId}`}
            emptyLiveStatus={emptyLiveStatus}
            lifecycle={lifecycle}
            queueAhead={runStatus?.queue_ahead}
            messages={activityMessages}
            onSelectMessage={onSelectMessage}
            records={events.items}
            roomId={roomId}
            startedAt={runStatus?.created_at}
            updatedAt={runStatus?.updated_at}
            waitingForDecision={waitingForDecision}
          />
        ) : emptyStopped ? (
          <LiveActivityState title={t(runtimeStatusMessages.runStopped)} />
        ) : (
          <LiveActivityState
            detail={t(m.noActivityDetail)}
            title={t(m.noActivityTitle)}
          />
        )}
      </div>
    </TaskConversationProvider>
  );
}

function LiveActivityState({
  detail,
  title,
}: {
  detail?: string;
  title: string;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
      <h3 className="text-sm font-semibold text-app-ink">{title}</h3>
      {detail ? (
        <p className="mt-1.5 max-w-64 text-xs leading-5 text-app-muted">
          {detail}
        </p>
      ) : null}
    </div>
  );
}
