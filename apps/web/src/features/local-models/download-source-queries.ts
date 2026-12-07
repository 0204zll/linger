import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type DownloadSourcePreference = Schemas["DownloadSourcePreference"];

const downloadSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source";

export function downloadSourceQueryKey(tenantId: string, computerId: string) {
  return ["teamhub", tenantId, "download-source", computerId] as const;
}

export function downloadSourceQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    gcTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(downloadSourcePath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: downloadSourceQueryKey(tenantId, computerId),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
    retryOnMount: false,
    staleTime: (query) =>
      query.state.data?.online ? Number.POSITIVE_INFINITY : 0,
  });
}

export function setDownloadSourcePreference(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  preference: DownloadSourcePreference,
) {
  return teamHubData(
    client.api.PUT(downloadSourcePath, {
      body: { preference },
      params: { path: { computerId, tenantId } },
    }),
  );
}
