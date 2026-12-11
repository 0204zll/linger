import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  downloadSourceQueryKey,
  downloadSourceQueryOptions,
  setDownloadSourcePreference,
} from "./download-source-queries";

export interface UseAutoDownloadSourceOptions {
  readonly computerId: string;
  readonly enabled: boolean;
  readonly tenantId: string;
}

interface AutoResetTarget {
  readonly computerId: string;
  readonly tenantId: string;
}

// Scoped to the active QueryClient so convergence runs at most once per
// Computer per browser session while keeping test QueryClients isolated.
const attemptedAutoResets = new WeakMap<QueryClient, Set<string>>();

function attemptedComputersFor(queryClient: QueryClient) {
  let attempted = attemptedAutoResets.get(queryClient);
  if (!attempted) {
    attempted = new Set<string>();
    attemptedAutoResets.set(queryClient, attempted);
  }
  return attempted;
}

/**
 * Silently resets a Computer's manual download-source preference (`cn` or
 * `global`) back to `auto` once per Computer per session when an owner visits
 * Settings › Models or Settings › Voice (Local).
 *
 * Scoped intentionally to the settings boundaries so hiding manual selection
 * remains a reversible frontend-only change; daemon and installer entry points
 * (Speech/TTS, kit updates, runtime downloads) continue reading the Computer's
 * persisted region preference independently until retired at the Computer
 * boundary. Does nothing while offline, non-owner, already `auto`, or
 * overridden by `SIMPLEX_REGION`, and swallows transient or unsupported-server
 * failures without UI jitter.
 */
export function useAutoDownloadSource({
  computerId,
  enabled,
  tenantId,
}: UseAutoDownloadSourceOptions) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const query = useQuery({
    ...downloadSourceQueryOptions(client, tenantId, computerId),
    enabled,
  });

  const { mutate } = useMutation({
    mutationFn: (target: AutoResetTarget) =>
      setDownloadSourcePreference(
        client,
        target.tenantId,
        target.computerId,
        "auto",
      ),
    onSuccess: (next, target) => {
      queryClient.setQueryData(
        downloadSourceQueryKey(target.tenantId, target.computerId),
        next,
      );
    },
  });

  const state = query.data;
  const shouldResetToAuto = Boolean(
    enabled &&
    state &&
    state.computer_id === computerId &&
    state.online &&
    state.viewer_is_owner &&
    !state.env_forced &&
    state.preference !== "auto",
  );

  useEffect(() => {
    if (!shouldResetToAuto) return;
    const attempted = attemptedComputersFor(queryClient);
    const key = `${tenantId}:${computerId}`;
    if (attempted.has(key)) return;
    attempted.add(key);
    mutate({ computerId, tenantId });
  }, [computerId, mutate, queryClient, shouldResetToAuto, tenantId]);
}
