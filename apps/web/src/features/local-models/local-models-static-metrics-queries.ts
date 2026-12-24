import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type LocalModelsStaticMetricsView =
  Schemas["LocalModelsStaticMetricsView"];
export type LocalModelStaticMetrics = Schemas["LocalModelStaticMetrics"];
export type LocalModelMetricPoint = Schemas["LocalModelMetricPoint"];
export type LocalModelRequestMetricsView =
  Schemas["LocalModelRequestMetricsView"];
export type LocalModelRequestMetrics = Schemas["LocalModelRequestMetrics"];

const staticMetricsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/static-metrics";
const requestMetricsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/request-metrics";

/** Query key for one Computer's on-demand static local model metrics. */
export function localModelsStaticMetricsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    "teamhub",
    tenantId,
    "local-models-static-metrics",
    computerId,
  ] as const;
}

/**
 * Purely static, zero-polling (0 Hz) query for Settings -> Models performance
 * averages and recent sparkline points. Refetched only on page visit or after
 * explicit user model actions (Recheck memory, Start, Stop).
 */
export function localModelsStaticMetricsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(staticMetricsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localModelsStaticMetricsQueryKey(tenantId, computerId),
    refetchInterval: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });
}

export interface FetchLocalModelRequestMetricsInput {
  readonly tenantId: string;
  readonly computerId: string;
  readonly roomId: string;
  readonly messageCreatedAtMs: number;
  readonly agentId?: string;
  readonly agentActorId?: string;
  readonly agentName?: string;
  readonly modelLabel?: string;
  readonly signal?: AbortSignal;
}

/**
 * On-demand single-message lookup triggered strictly when the user clicks the
 * message action bar metrics button. Zero background polling.
 */
export function fetchLocalModelRequestMetrics(
  client: TeamHubClient,
  input: FetchLocalModelRequestMetricsInput,
): Promise<LocalModelRequestMetricsView> {
  return teamHubData(
    client.api.GET(requestMetricsPath, {
      params: {
        path: {
          computerId: input.computerId,
          tenantId: input.tenantId,
        },
        query: {
          room_id: input.roomId,
          message_created_at_ms: input.messageCreatedAtMs,
          ...(input.agentId ? { agent_id: input.agentId } : {}),
          ...(input.agentActorId ? { agent_actor_id: input.agentActorId } : {}),
          ...(input.agentName ? { agent_name: input.agentName } : {}),
          ...(input.modelLabel ? { model_label: input.modelLabel } : {}),
        },
      },
      signal: input.signal,
    }),
  );
}
