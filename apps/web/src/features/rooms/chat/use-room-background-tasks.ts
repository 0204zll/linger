import { useQuery, useQueryClient } from "@tanstack/react-query";
import { refreshQueriesInBackground } from "@/features/teamhub/background-query-refresh";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRoomBackgroundTask } from "@/features/teamhub/teamhub-types";
import {
  roomBackgroundTasksQueryKey,
  tenantRoomActivityQueryKey,
} from "../room-queries";

const EMPTY_BACKGROUND_TASKS: readonly TeamHubRoomBackgroundTask[] = [];

/**
 * The background Tasks this Room's Meta delegated that are still active. New
 * Tasks arrive with work_item.changed, live scheduling and execution changes
 * arrive with room-background-tasks invalidation hints, and a light poll stays
 * active while any Task remains so missed hints or older servers still refresh.
 */
export function useRoomBackgroundTasks({
  client,
  enabled = true,
  roomId,
  tenantId,
}: {
  client: TeamHubClient;
  enabled?: boolean;
  roomId: string;
  tenantId: string;
}) {
  const tasks = useQuery({
    queryKey: roomBackgroundTasksQueryKey(tenantId, roomId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/rooms/{roomId}/background-tasks", {
          params: { path: { roomId } },
        }),
      ),
    enabled: enabled && Boolean(roomId),
    refetchInterval: (query) =>
      query.state.data?.items.length ? 5_000 : false,
  });
  return tasks.data?.items ?? EMPTY_BACKGROUND_TASKS;
}

/**
 * Cancels one of this Room's background Tasks, as its list and the Task's
 * conversation both offer. It settles once the list has refreshed.
 */
export function useCancelRoomBackgroundTask({
  client,
  roomId,
  tenantId,
}: {
  client: TeamHubClient;
  roomId: string;
  tenantId: string;
}) {
  const queryClient = useQueryClient();
  return async (taskId: string) => {
    await teamHubData(
      client.api.POST("/v0/rooms/{roomId}/background-tasks/{taskId}/cancel", {
        params: { path: { roomId, taskId } },
      }),
    );
    void refreshQueriesInBackground(queryClient, {
      queryKey: tenantRoomActivityQueryKey(tenantId),
    });
    await queryClient.invalidateQueries({
      queryKey: roomBackgroundTasksQueryKey(tenantId, roomId),
    });
  };
}
