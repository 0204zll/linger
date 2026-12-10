import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  relayNodesQueryKey,
  relayNodesQueryOptions,
  setRelaysEnabled,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { SettingsCard, SettingsSection } from "./settings-ui";

/**
 * Single-row Relay card parallel to DirectConnectionSection. Persists the
 * deployment-wide Relay master switch atomically via `PATCH /v0/mobile/relays`
 * so pausing and resuming Relay preserves every active official or custom
 * endpoint (and any disabled endpoint) across page unmounts and restarts, while
 * paired phones automatically select the lowest-latency active route.
 */
export function RelaySection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const nodes = useQuery(relayNodesQueryOptions(client));

  const toggle = useMutation({
    mutationFn: (nextEnabled: boolean) => setRelaysEnabled(client, nextEnabled),
    onSuccess: (updated) => {
      queryClient.setQueryData(relayNodesQueryKey(), updated);
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: relayNodesQueryKey() }),
  });

  const unavailable = Boolean(
    nodes.data && (nodes.data.links_off || nodes.data.items.length === 0),
  );
  const masterEnabled = nodes.data?.enabled ?? true;
  const enabled = Boolean(
    nodes.data &&
    !unavailable &&
    masterEnabled &&
    nodes.data.items.some((node) => node.enabled),
  );
  const connected = Boolean(
    nodes.data &&
    enabled &&
    nodes.data.items.some((node) => node.enabled && node.connected),
  );
  const status = unavailable
    ? { tone: "neutral" as const, text: t(m.relayUnavailable) }
    : !enabled
      ? { tone: "neutral" as const, text: t(m.relayOff) }
      : connected
        ? { tone: "success" as const, text: t(m.relayConnected) }
        : { tone: "neutral" as const, text: t(m.relayConnecting) };

  const switchDisabled = unavailable || toggle.isPending;

  return (
    <SettingsSection title={t(m.relayTitle)}>
      {nodes.isPending ? (
        <Skeleton className="h-14 w-full rounded-2xl" />
      ) : nodes.isError ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">{nodes.error.message}</FormFeedback>
          <Button onClick={() => void nodes.refetch()}>
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          <SettingsCard divided={false}>
            <label
              className={cn(
                "flex min-h-14 w-full items-center gap-4 rounded-2xl px-4 py-3 transition-colors duration-150 motion-reduce:transition-none",
                switchDisabled
                  ? "cursor-default"
                  : "cursor-pointer hover:bg-muted/45",
              )}
            >
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-sm font-medium text-foreground">
                  {t(m.relayToggle)}
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <StatusDot tone={status.tone} />
                  {status.text}
                </span>
              </span>
              <input
                aria-checked={enabled}
                aria-label={t(m.relayToggle)}
                checked={enabled}
                className="agent-connector-switch"
                disabled={switchDisabled}
                onChange={(event) => {
                  toggle.reset();
                  toggle.mutate(event.target.checked);
                }}
                role="switch"
                type="checkbox"
              />
            </label>
          </SettingsCard>
          {toggle.isError ? (
            <FormFeedback tone="danger">{toggle.error.message}</FormFeedback>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
