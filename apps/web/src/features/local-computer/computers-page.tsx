import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";

import { Add01Icon, ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { modelSourceQueryOptions } from "@/features/local-models/model-source-queries";
import {
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { projectAgentAvailabilitySnapshots } from "./agent-availability";
import { ComputerBrowserConnection } from "./browser-connection/computer-browser-connection";
import { ComputerAppGrants } from "./computer-app-grants";
import { ComputerDetail } from "./computer-detail";
import { ComputerDirectory } from "./computer-directory";
import {
  ConnectComputerDialog,
  NoComputers,
  UnavailableComputer,
} from "./computer-empty-states";
import { computerSetupMessages } from "./computer-setup.messages";
import { computersMessages } from "./computers.messages";
import { useCliInstallAvailable } from "./desktop-computer";
import { subscribeLocalComputerEnrollment } from "./local-computer-enrollment-events";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "./local-computer-queries";
import { RemoveComputerDialog } from "./remove-computer-dialog";

export function ComputersPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const navigate = useNavigate();
  const openAgent = useMutation({
    mutationFn: async (peerActorId: string) =>
      (
        await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
            params: { path: { tenantId } },
            body: { peer_actor_id: peerActorId },
          }),
        )
      ).id,
    onSuccess: async (roomId) => {
      await queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryOptions(client, tenantId).queryKey,
      });
      await navigate(`/t/${tenantId}/rooms/${roomId}/chat`, {
        state: { focusComposer: true },
      });
    },
  });

  const [searchParams, setSearchParams] = useSearchParams();
  const cliInstallAvailable = useCliInstallAvailable();
  const [setupOpen, setSetupOpen] = useState(false);
  const [expectedComputerId, setExpectedComputerId] = useState<string | null>(
    null,
  );
  const [knownComputerIds, setKnownComputerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [removeComputerId, setRemoveComputerId] = useState<string | null>(null);
  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const { data: agents } = useSuspenseQuery(
    tenantAgentsQueryOptions(client, tenantId),
  );
  const { data: agentAvailability } = useSuspenseQuery(
    tenantAgentAvailabilityQueryOptions(client, tenantId),
  );
  const agentAvailabilities = projectAgentAvailabilitySnapshots(
    agentAvailability.items,
  );
  const requestedComputerId = searchParams.get("computer");
  const selectedComputer = requestedComputerId
    ? inventory.items.find(
        (computer) => computer.computer_id === requestedComputerId,
      )
    : inventory.items.length === 1
      ? inventory.items[0]
      : undefined;
  const removeComputer = inventory.items.find(
    (computer) => computer.computer_id === removeComputerId,
  );
  const selectedAgents = selectedComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === selectedComputer.computer_id,
      )
    : [];
  const modelSource = useQuery({
    ...modelSourceQueryOptions(
      client,
      tenantId,
      selectedComputer?.computer_id ?? "",
    ),
    enabled: Boolean(selectedComputer && selectedComputer.status === "online"),
  });
  const removeAgents = removeComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === removeComputer.computer_id,
      )
    : [];
  const removeMutation = useMutation({
    mutationFn: (computerId: string) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/local-computers/{computerId}",
          { params: { path: { tenantId, computerId } } },
        ),
      ),
    onSuccess: async (_, computerId) => {
      setRemoveComputerId(null);
      if (requestedComputerId === computerId) {
        setSearchParams(
          (current) => {
            const next = new URLSearchParams(current);
            next.delete("computer");
            return next;
          },
          { replace: true },
        );
      }
      await queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenantId),
      });
    },
  });
  const setupConnected =
    setupOpen &&
    inventory.items.some((computer) => {
      if (computer.status !== "online") return false;
      return expectedComputerId
        ? computer.computer_id === expectedComputerId
        : !knownComputerIds.has(computer.computer_id);
    });

  useEffect(
    () =>
      subscribeLocalComputerEnrollment((event) => {
        if (event.tenantId === tenantId)
          setExpectedComputerId(event.computerId);
      }),
    [tenantId],
  );

  function openSetup() {
    setExpectedComputerId(null);
    setKnownComputerIds(
      () => new Set(inventory.items.map(({ computer_id }) => computer_id)),
    );
    setSetupOpen(true);
  }

  function closeSetup() {
    setSetupOpen(false);
    setExpectedComputerId(null);
    setKnownComputerIds(() => new Set());
  }

  function showDirectory() {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("computer");
      return next;
    });
  }

  function selectComputer(computerId: string) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("computer", computerId);
        return next;
      },
      { flushSync: true },
    );
  }

  const showBackButton = Boolean(
    requestedComputerId && inventory.items.length > 1,
  );

  return (
    <>
      <main
        aria-hidden={setupOpen ? true : undefined}
        // Keeps its content's height so the Settings viewport owns scrolling
        // without shrinking main below overflowing detail cards.
        className="mx-auto flex w-full max-w-(--app-settings-width) shrink-0 flex-col pb-10"
      >
        <header className="space-y-1.5">
          {showBackButton ? (
            <button
              aria-label={t(computersMessages.allComputers)}
              className="-ml-2 inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              onClick={showDirectory}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
              {t(computersMessages.allComputers)}
            </button>
          ) : null}
          <div className="flex items-center justify-between gap-4">
            <h1 className="text-2xl text-foreground">
              {t(computersMessages.pageTitle)}
            </h1>
            {cliInstallAvailable && inventory.items.length ? (
              <Button
                aria-label={t(computerSetupMessages.label)}
                onClick={openSetup}
                size="compact"
              >
                <Icon icon={Add01Icon} size={14} />
                {t(computersMessages.connect)}
              </Button>
            ) : null}
          </div>
        </header>

        <div className="mt-6 min-w-0">
          {openAgent.error ? (
            <p
              role="alert"
              className="mb-4 rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-3 text-sm text-app-danger"
            >
              {openAgent.error.message}
            </p>
          ) : null}
          {inventory.items.length === 0 ? (
            <NoComputers
              onConnect={cliInstallAvailable ? openSetup : undefined}
            />
          ) : selectedComputer ? (
            <ComputerDetail
              activeRuntime={modelSource.data?.status?.runtime}
              agentAvailabilities={agentAvailabilities}
              agents={selectedAgents}
              appGrants={
                <ComputerAppGrants
                  computerId={selectedComputer.computer_id}
                  tenantId={tenantId}
                />
              }
              browserConnection={(variant) => (
                <ComputerBrowserConnection
                  computerId={selectedComputer.computer_id}
                  online={selectedComputer.status === "online"}
                  tenantId={tenantId}
                  variant={variant}
                />
              )}
              cliInstallAvailable={cliInstallAvailable}
              computer={selectedComputer}
              key={selectedComputer.computer_id}
              localModelsHref={`/t/${tenantId}/settings/models?computer=${encodeURIComponent(selectedComputer.computer_id)}`}
              onConnect={cliInstallAvailable ? openSetup : undefined}
              onOpenAgent={(actorId) => {
                if (!openAgent.isPending) openAgent.mutate(actorId);
              }}
              onRemove={() => {
                removeMutation.reset();
                setRemoveComputerId(selectedComputer.computer_id);
              }}
            />
          ) : requestedComputerId ? (
            <UnavailableComputer
              onBack={showDirectory}
              onConnect={cliInstallAvailable ? openSetup : undefined}
            />
          ) : (
            <ComputerDirectory
              agents={agents.items}
              computers={inventory.items}
              onSelect={selectComputer}
            />
          )}
        </div>
      </main>

      {cliInstallAvailable && setupOpen ? (
        <ConnectComputerDialog
          tenantId={tenantId}
          connected={setupConnected}
          onClose={closeSetup}
          onDone={closeSetup}
        />
      ) : null}
      {removeComputer ? (
        <RemoveComputerDialog
          agents={removeAgents}
          computer={removeComputer}
          computers={inventory.items}
          error={removeMutation.error}
          onClose={() => setRemoveComputerId(null)}
          onConfirm={() => removeMutation.mutate(removeComputer.computer_id)}
          onConnect={
            cliInstallAvailable
              ? () => {
                  setRemoveComputerId(null);
                  openSetup();
                }
              : undefined
          }
          pending={removeMutation.isPending}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}
