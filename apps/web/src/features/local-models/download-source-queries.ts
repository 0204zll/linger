import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type DownloadSourceView = Schemas["DownloadSourceView"];
export type DownloadSourcePreference = Schemas["DownloadSourcePreference"];

const downloadSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source";
const redetectPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source/redetect";

export function downloadSourceQueryKey(tenantId: string, computerId: string) {
  return ["teamhub", tenantId, "download-source", computerId] as const;
}

export function downloadSourceQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(downloadSourcePath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: downloadSourceQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    retry: false,
    staleTime: 30_000,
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

export function redetectDownloadSource(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(redetectPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}
