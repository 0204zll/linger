import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  downloadSourceQueryKey,
  downloadSourceQueryOptions,
  redetectDownloadSource,
  setDownloadSourcePreference,
  type DownloadSourcePreference,
} from "./download-source-queries";
import { localModelsMessages as m } from "./local-models.messages";

export function DownloadSourceControl({
  computerId,
  tenantId,
}: {
  computerId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const query = useQuery(
    downloadSourceQueryOptions(client, tenantId, computerId),
  );
  const mutation = useMutation({
    mutationFn: (preference: DownloadSourcePreference) =>
      setDownloadSourcePreference(client, tenantId, computerId, preference),
    onMutate: () => {
      redetect.reset();
    },
    onSuccess: (next) => {
      queryClient.setQueryData(
        downloadSourceQueryKey(tenantId, computerId),
        next,
      );
    },
  });
  const redetect = useMutation({
    mutationFn: () => redetectDownloadSource(client, tenantId, computerId),
    onMutate: () => {
      mutation.reset();
    },
    onSuccess: (next) => {
      queryClient.setQueryData(
        downloadSourceQueryKey(tenantId, computerId),
        next,
      );
    },
  });
  const state = query.data;
  if (!state || query.isError) return null;
  const locked = state.env_forced || !state.viewer_is_owner || !state.online;
  const pending = mutation.isPending || redetect.isPending;
  const errorText = downloadSourceErrorText(mutation.error ?? redetect.error);
  return (
    <div
      className={`flex flex-wrap items-center gap-2 ${locked ? "opacity-70" : ""}`}
    >
      <span className="text-xs text-muted-foreground">
        {t(m.downloadSourceLabel)}
      </span>
      <SegmentedTabs
        disabled={locked || pending}
        items={[
          { id: "auto", label: t(m.downloadSourceAuto) },
          { id: "cn", label: t(m.downloadSourceCn) },
          { id: "global", label: t(m.downloadSourceGlobal) },
        ]}
        label={t(m.downloadSourceLabel)}
        onChange={(preference) => {
          if (locked || pending || preference === state.preference) return;
          mutation.mutate(preference);
        }}
        value={state.preference}
      />
      <Button
        disabled={locked || pending || state.preference !== "auto"}
        loading={redetect.isPending}
        onClick={() => redetect.mutate()}
        size="compact"
        tone="ghost"
      >
        {t(m.downloadSourceRedetect)}
      </Button>
      {state.env_forced ? (
        <span className="text-xs text-muted-foreground">
          {t(m.downloadSourceEnvForced)}
        </span>
      ) : null}
      {errorText ? (
        <span className="text-xs text-destructive" role="alert">
          {t(errorText)}
        </span>
      ) : null}
    </div>
  );
}

function downloadSourceErrorText(error: unknown) {
  if (!error) return null;
  if (error instanceof TeamHubError) {
    if (error.code === "DOWNLOAD_SOURCE_ENV_FORCED") {
      return m.downloadSourceEnvForced;
    }
    if (error.code === "LOCAL_COMPUTER_OFFLINE") {
      return m.downloadSourceErrorOffline;
    }
    if (error.code === "DOWNLOAD_SOURCE_FAILED") {
      return m.downloadSourceErrorFailed;
    }
  }
  return m.downloadSourceErrorNetwork;
}
