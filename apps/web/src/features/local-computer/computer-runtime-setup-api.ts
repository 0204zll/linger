import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

export type ManagedSetupRuntime = components["schemas"]["ManagedSetupRuntime"];
export type RuntimeSetupAction = components["schemas"]["RuntimeSetupAction"];
export type RuntimeSetupLoginMethod =
  components["schemas"]["RuntimeSetupLoginMethod"];
export type RuntimeSetupStatus = components["schemas"]["RuntimeSetupStatus"];

export function isManagedSetupRuntime(
  runtime: TeamHubLocalRuntimeType,
): runtime is ManagedSetupRuntime {
  return (
    runtime === "codex" || runtime === "claude" || runtime === "antigravity"
  );
}

export function getLocalComputerRuntimeSetup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtimeType: ManagedSetupRuntime,
  signal?: AbortSignal,
): Promise<RuntimeSetupStatus> {
  return teamHubData(
    client.api.GET(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup/{runtimeType}",
      {
        params: { path: { tenantId, computerId, runtimeType } },
        signal,
      },
    ),
  );
}

export interface RuntimeSetupActionOptions {
  readonly method?: RuntimeSetupLoginMethod;
  readonly code?: string;
}

export function actOnLocalComputerRuntimeSetup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtime: ManagedSetupRuntime,
  action: RuntimeSetupAction,
  options?: RuntimeSetupActionOptions,
  signal?: AbortSignal,
): Promise<RuntimeSetupStatus> {
  return teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      {
        params: { path: { tenantId, computerId } },
        body: {
          runtime,
          action,
          ...(options?.method ? { method: options.method } : {}),
          ...(options?.code ? { code: options.code } : {}),
        },
        signal,
      },
    ),
  );
}
