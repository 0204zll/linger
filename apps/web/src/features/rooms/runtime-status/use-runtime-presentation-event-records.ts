import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRunStatusList,
} from "@/features/teamhub/teamhub-types";

import { roomRunStatusesQueryOptions } from "../room-queries";

import { roomRuntimePresentationEventsQueryOptions } from "./runtime-presentation-events-query";
import { createRuntimePresentationEventsSync } from "./runtime-presentation-events-sync";
import { runtimeStoppedEvent } from "./runtime-presentation-events";

export function useRuntimePresentationEventRecords({
  runStatusId: inputRunStatusId,
  runId,
  actorId,
  enabled = true,
  roomId,
  tenantId,
}: {
  runStatusId: string;
  runId?: string;
  actorId?: string;
  enabled?: boolean;
  roomId: string;
  tenantId: string;
}) {
  const { client, events } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  // The conversation owns the Run Status stream; observing its Query adds no SSE.
  const collection = useQuery({
    ...roomRunStatusesQueryOptions(client, tenantId, roomId),
    enabled: false,
  });
  const matchesRun = (item: TeamHubRunStatus) =>
    (runId ? item.run_id === runId : item.id === inputRunStatusId) &&
    (!actorId || item.agent.id === actorId);
  const liveRunStatus = collection.data?.items.find(matchesRun);
  const runStatusQueryKey = useMemo(
    () => [
      "teamhub",
      tenantId,
      "room",
      roomId,
      "activity-run-status",
      runId ? ["run", runId] : ["status", inputRunStatusId],
      actorId,
    ],
    [tenantId, roomId, runId, inputRunStatusId, actorId],
  );
  const runStatusQuery = useQuery({
    queryKey: runStatusQueryKey,
    queryFn: async () => {
      const previous = queryClient
        .getQueryData<TeamHubRunStatusList>(runStatusQueryKey)
        ?.items.find(matchesRun);
      const exactRunId = runId ?? previous?.run_id;
      if (!exactRunId) return { items: [] };
      const snapshot = await client.listRoomRuntimePresentationRuns(
        roomId,
        [],
        exactRunId,
      );
      const next = snapshot.items.find(matchesRun);
      return previous && (!next || next.revision < previous.revision)
        ? { items: [previous] }
        : snapshot;
    },
    enabled: (query) =>
      enabled &&
      !liveRunStatus &&
      Boolean(runId ?? query.state.data?.items.find(matchesRun)?.run_id),
    // Losing a live Run can mean the reconnect snapshot omitted a success.
    // Re-enable the exact lookup on that transition, even with cached active data.
    staleTime: (query) => {
      const cached = query.state.data?.items.find(matchesRun);
      return cached && cached.status !== "active" ? Infinity : 0;
    },
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    retry: (count, error) =>
      count < 2 &&
      (error instanceof TeamHubTransportError ||
        (error instanceof TeamHubError && error.retryable)),
  });
  useEffect(() => {
    if (liveRunStatus) {
      // Keep the latest observed Run Status when a later snapshot drops a terminal
      // Run. Cancel a read that may have preceded its latest publication.
      void queryClient.cancelQueries({
        queryKey: runStatusQueryKey,
        exact: true,
      });
      queryClient.setQueryData(runStatusQueryKey, { items: [liveRunStatus] });
    }
  }, [queryClient, runStatusQueryKey, liveRunStatus]);
  const runStatus =
    liveRunStatus ?? runStatusQuery.data?.items.find(matchesRun);
  const runStatusId = runId ? (runStatus?.id ?? "") : inputRunStatusId;
  const syncRef =
    useRef<ReturnType<typeof createRuntimePresentationEventsSync>>(undefined);
  const query = useQuery({
    ...roomRuntimePresentationEventsQueryOptions(
      client,
      tenantId,
      roomId,
      runStatusId,
    ),
    enabled: enabled && Boolean(runStatusId),
    retry: false,
  });

  const reconcileOnResync = useEffectEvent(() => {
    if (liveRunStatus || runtimeStoppedEvent(query.data?.items)) return;
    if (runStatus && runStatus.status !== "active") return;
    if (runId || runStatus?.run_id) {
      void runStatusQuery.refetch({ cancelRefetch: false });
    } else if (runStatusId) {
      void query.refetch({ cancelRefetch: false });
    }
  });
  useEffect(() => {
    if (!enabled || (!runId && !inputRunStatusId)) return;
    return events.subscribeSignals((signal) => {
      if (signal.type === "stream.resync") reconcileOnResync();
    });
  }, [enabled, events, roomId, tenantId, actorId, runId, inputRunStatusId]);

  useEffect(() => {
    if (!enabled || !runStatusId) return;
    const sync = createRuntimePresentationEventsSync({
      client,
      queryClient,
      roomId,
      tenantId,
    });
    syncRef.current = sync;
    sync.retain(new Set([runStatusId]));
    return () => {
      sync.dispose();
      syncRef.current = undefined;
    };
  }, [client, queryClient, roomId, tenantId, runStatusId, enabled]);
  useEffect(() => {
    if (enabled && runStatusId)
      syncRef.current?.request(runStatusId, runStatus?.revision ?? 0);
  }, [
    client,
    queryClient,
    roomId,
    tenantId,
    runStatusId,
    runStatus?.revision,
    enabled,
  ]);

  return {
    error:
      runId && !liveRunStatus
        ? (runStatusQuery.error ?? query.error)
        : query.error,
    items: query.data?.items ?? [],
    pending:
      (Boolean(runId) && !liveRunStatus && runStatusQuery.isLoading) ||
      (Boolean(runStatusId) && query.isLoading),
    runStatus,
  };
}
