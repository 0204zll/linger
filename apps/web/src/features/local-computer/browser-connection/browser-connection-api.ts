import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

const browserConnectionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/browser-connection";

const browserConnectionPairingPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/browser-connection/pairing";

export function browserConnectionQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    "teamhub",
    tenantId,
    "local-computer-browser-connection",
    computerId,
  ] as const;
}

// The cached value is the status only.
export function browserConnectionQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(browserConnectionPath, {
          params: { path: { tenantId, computerId } },
          signal,
        }),
      ),
    queryKey: browserConnectionQueryKey(tenantId, computerId),
    retry: false,
    staleTime: 10_000,
  });
}

export function disconnectBrowserConnection(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.DELETE(browserConnectionPath, {
      params: { path: { tenantId, computerId } },
    }),
  );
}

export function startBrowserPairing(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  profile?: string,
) {
  return teamHubData(
    client.api.POST(browserConnectionPairingPath, {
      params: { path: { tenantId, computerId } },
      body: profile ? { profile } : {},
    }),
  );
}

export function cancelBrowserPairing(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.DELETE(browserConnectionPairingPath, {
      params: { path: { tenantId, computerId } },
    }),
  );
}
