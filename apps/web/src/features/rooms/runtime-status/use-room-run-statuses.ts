import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { reportTeamHubAuthenticationRequired } from "@/features/teamhub/teamhub-authentication";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRunStatusList,
} from "@/features/teamhub/teamhub-types";

import {
  type RoomRunStatusCollection,
  roomRunStatusesQueryKey,
  roomRunStatusesQueryOptions,
  roomMessageRunStatusesQueryRoot,
  tenantRoomActivityQueryKey,
} from "../room-queries";

interface RoomRunStatusSubscription {
  enabled?: boolean;
  roomId: string;
  tenantId: string;
}

const emptyRunStatuses: readonly TeamHubRunStatus[] = [];

export function useRoomRunStatusCollection({
  enabled = true,
  roomId,
  tenantId,
}: RoomRunStatusSubscription) {
  const { client, runStatuses } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const runStatusQuery = useQuery({
    ...roomRunStatusesQueryOptions(client, tenantId, roomId),
    enabled: false,
  });

  useEffect(() => {
    if (!enabled) return undefined;
    const runStatusQueryKey = roomRunStatusesQueryKey(tenantId, roomId);
    let previousActiveRunStatusIds = collectActiveRunStatusIds(
      queryClient.getQueryData<TeamHubRunStatusList>(runStatusQueryKey)
        ?.items ?? [],
    );
    let published = false;
    const unsubscribe = runStatuses.subscribe({
      onCollection: (items) => {
        queryClient.setQueryData<RoomRunStatusCollection>(
          runStatusQueryKey,
          (previous) => ({
            items,
            livePublishers:
              (previous?.livePublishers ?? 0) + (published ? 0 : 1),
          }),
        );
        published = true;
        const activeRunStatusIds = collectActiveRunStatusIds(items);
        if (
          [...previousActiveRunStatusIds].some(
            (runStatusId) => !activeRunStatusIds.has(runStatusId),
          )
        ) {
          void queryClient.invalidateQueries({
            queryKey: roomMessageRunStatusesQueryRoot(tenantId, roomId),
          });
          void queryClient.invalidateQueries({
            queryKey: tenantRoomActivityQueryKey(tenantId),
          });
        }
        previousActiveRunStatusIds = activeRunStatusIds;
      },
      onSessionExpired: reportTeamHubAuthenticationRequired,
      roomId,
    });
    return () => {
      unsubscribe();
      if (published)
        queryClient.setQueryData<RoomRunStatusCollection>(
          runStatusQueryKey,
          (previous) =>
            previous && {
              ...previous,
              livePublishers: Math.max(0, (previous.livePublishers ?? 0) - 1),
            },
        );
    };
  }, [client, enabled, queryClient, roomId, runStatuses, tenantId]);

  return {
    items: runStatusQuery.data?.items ?? emptyRunStatuses,
    synchronized: enabled && (runStatusQuery.data?.livePublishers ?? 0) > 0,
  };
}

function collectActiveRunStatusIds(items: readonly TeamHubRunStatus[]) {
  const activeRunStatusIds = new Set<string>();
  for (const item of items) {
    if (item.status === "active") {
      activeRunStatusIds.add(item.id);
    }
  }
  return activeRunStatusIds;
}
