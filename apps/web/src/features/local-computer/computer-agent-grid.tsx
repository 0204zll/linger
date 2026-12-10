import { Delete02Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { canDeleteTenantAgent } from "@/features/rooms/members/agent-permissions";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { roomDialogMessages } from "@/features/rooms/room-dialogs.messages";
import {
  teamHubIdentityQueryOptions,
  teamHubQueryRoot,
  tenantActorsQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/room-queries";
import { SettingsSection } from "@/features/settings/settings-ui";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { computersMessages as m } from "./computers.messages";
import { localComputersQueryKey } from "./local-computer-queries";

/**
 * The Agents placed on one Computer as an icon grid: a tile opens the chat,
 * its "…" handle manages one Agent, and Select removes several at once.
 */
export function ComputerAgentGrid({
  agents,
  onOpenAgent,
  tenantId,
}: {
  agents: TeamHubTenantAgent[];
  onOpenAgent: (actorId: string) => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const currentActorId = identity.data?.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pendingRemoval, setPendingRemoval] = useState<string[] | null>(null);

  const sorted = [...agents].sort((left, right) =>
    left.actor.display_name.localeCompare(right.actor.display_name),
  );
  const removable = (agent: TeamHubTenantAgent) =>
    canDeleteTenantAgent(agent, currentActorId);
  const anyRemovable = sorted.some(removable);
  // Agents that left the list or can no longer be removed drop out of the selection.
  const removableIds = new Set(
    sorted.filter(removable).map((agent) => agent.actor.id),
  );
  const selection = [...selected].filter((actorId) =>
    removableIds.has(actorId),
  );

  const removal = useMutation({
    mutationFn: async (actorIds: string[]) => {
      const results = await Promise.allSettled(
        actorIds.map((agentId) =>
          teamHubDone(
            client.api.DELETE("/v0/tenants/{tenantId}/agents/{agentId}", {
              params: { path: { tenantId, agentId } },
            }),
          ),
        ),
      );
      // An Agent that is already gone counts as removed.
      return actorIds.filter((_, index) => {
        const result = results[index];
        return (
          result?.status === "rejected" &&
          !(
            result.reason instanceof TeamHubError &&
            result.reason.code === "AGENT_NOT_FOUND"
          )
        );
      });
    },
    onSuccess: async (failed) => {
      if (selecting) setSelected(new Set(failed));
      // A retry sends only the Agents that are still there.
      setPendingRemoval(failed.length > 0 ? failed : null);
      if (failed.length === 0) setSelecting(false);
      await Promise.all(
        [
          tenantRoomsQueryKey(tenantId),
          tenantActorsQueryKey(tenantId),
          tenantAgentsQueryKey(tenantId),
          [...teamHubQueryRoot, tenantId, "room"],
          localComputersQueryKey(tenantId),
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
  });

  const toggle = (actorId: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(actorId)) next.add(actorId);
      return next;
    });
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };
  const askToRemove = (actorIds: string[]) => {
    removal.reset();
    setPendingRemoval(actorIds);
  };

  const actions =
    sorted.length === 0 || !anyRemovable ? null : selecting ? (
      <div className="flex items-center gap-1">
        <Button onClick={stopSelecting} size="compact" tone="ghost">
          {t(commonMessages.cancel)}
        </Button>
        <Button
          data-voice-risk="never"
          disabled={selection.length === 0}
          onClick={() => askToRemove(selection)}
          size="compact"
          tone="danger"
        >
          {t(m.removeAgentShort)}
        </Button>
      </div>
    ) : (
      <Button onClick={() => setSelecting(true)} size="compact" tone="ghost">
        {t(m.selectAgents)}
      </Button>
    );

  const failedCount =
    removal.isSuccess && pendingRemoval ? removal.data.length : 0;

  return (
    <SettingsSection
      actions={actions}
      meta={
        <span className="text-xs font-normal tabular-nums text-muted-foreground/80">
          {selecting
            ? t(m.agentsSelected, { count: selection.length })
            : sorted.length}
        </span>
      }
      title={t(m.agents)}
    >
      {sorted.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">{t(m.noAgents)}</p>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-1">
          {sorted.map((agent) => (
            <AgentTile
              agent={agent}
              canRemove={removable(agent)}
              isSelected={
                selecting &&
                removableIds.has(agent.actor.id) &&
                selected.has(agent.actor.id)
              }
              key={agent.actor.id}
              onOpen={() => onOpenAgent(agent.actor.id)}
              onRemove={() => askToRemove([agent.actor.id])}
              onToggle={() => toggle(agent.actor.id)}
              selecting={selecting}
            />
          ))}
        </ul>
      )}

      {pendingRemoval ? (
        <ModalDialog
          className="porcelain-confirm-dialog"
          description={t(roomDialogMessages.removeAgentDescription)}
          footer={
            <>
              <Button
                disabled={removal.isPending}
                onClick={() => setPendingRemoval(null)}
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={removal.isPending}
                onClick={() => removal.mutate(pendingRemoval)}
                tone="danger"
              >
                <Icon icon={Delete02Icon} size={15} />
                {t(roomDialogMessages.removeAgent)}
              </Button>
            </>
          }
          onClose={() => {
            if (!removal.isPending) setPendingRemoval(null);
          }}
          size="sm"
          title={
            pendingRemoval.length === 1
              ? t(roomDialogMessages.removeAgentTitle, {
                  name:
                    agents.find((agent) => agent.actor.id === pendingRemoval[0])
                      ?.actor.display_name ?? "",
                })
              : t(m.removeAgentsTitle, { count: pendingRemoval.length })
          }
        >
          {failedCount > 0 || removal.isError ? (
            <p className="px-5 py-4 text-sm text-app-danger" role="alert">
              {t(m.removeAgentsFailed, {
                count: failedCount || pendingRemoval.length,
              })}
            </p>
          ) : null}
        </ModalDialog>
      ) : null}
    </SettingsSection>
  );
}

const cardViewportMarginPx = 8;

function AgentTile({
  agent,
  canRemove,
  isSelected,
  onOpen,
  onRemove,
  onToggle,
  selecting,
}: {
  agent: TeamHubTenantAgent;
  canRemove: boolean;
  isSelected: boolean;
  onOpen: () => void;
  onRemove: () => void;
  onToggle: () => void;
  selecting: boolean;
}) {
  const t = useT();
  const name = agent.actor.display_name;
  const description = agent.description?.trim();
  // The card floats above the whole window, so it is never clipped by the
  // page and never widens it: right of the tile, or left when the window
  // edge leaves no room.
  const [cardOpen, setCardOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tileRef = useRef<HTMLLIElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    const tile = tileRef.current;
    const card = cardRef.current;
    if (!cardOpen || !tile || !card) return;
    const rect = tile.getBoundingClientRect();
    const width = card.offsetWidth;
    const fitsRight =
      rect.right + width <= window.innerWidth - cardViewportMarginPx;
    card.style.left = `${fitsRight ? rect.right : Math.max(cardViewportMarginPx, rect.left - width)}px`;
    card.style.top = `${rect.top + rect.height / 2}px`;
    card.style.visibility = "visible";
  }, [cardOpen]);
  useEffect(() => {
    if (!cardOpen) return;
    const close = () => setCardOpen(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [cardOpen]);
  // An open "…" menu owns the tile, so the card stays away until it closes.
  const menuOpen = useRef(false);
  const showCard = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!menuOpen.current) setCardOpen(true);
    }, 300);
  };
  const hideCard = () => {
    clearTimeout(timer.current);
    setCardOpen(false);
  };

  return (
    <li
      className="group/tile relative"
      ref={tileRef}
      onPointerEnter={showCard}
      onPointerLeave={hideCard}
    >
      <button
        aria-pressed={selecting ? isSelected : undefined}
        className={cn(
          "flex w-full flex-col items-center gap-2 rounded-2xl px-2 pt-3 pb-2.5 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          isSelected ? "bg-muted" : "hover:bg-muted/60",
          selecting && !canRemove && "opacity-40",
        )}
        disabled={selecting && !canRemove}
        onClick={selecting ? onToggle : onOpen}
        type="button"
      >
        <span className="relative">
          <ActorAvatar
            actorId={agent.actor.id}
            kind="agent"
            name={name}
            showTitle={false}
            size="card"
          />
          {selecting && isSelected ? (
            <span
              aria-hidden
              className="absolute -top-1.5 -left-1.5 grid size-5 place-items-center rounded-full border-[1.5px] border-white bg-primary text-primary-foreground shadow-sm"
            >
              <Icon icon={Tick02Icon} size={12} />
            </span>
          ) : null}
        </span>
        <span className="w-full truncate text-center text-xs text-foreground">
          {name}
        </span>
      </button>

      {!selecting && canRemove ? (
        <div className="absolute top-1.5 right-1.5 opacity-0 transition-opacity duration-150 group-hover/tile:opacity-100 has-[[aria-expanded=true]]:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
          <ActionMenu
            onOpenChange={(open) => {
              menuOpen.current = open;
              if (open) hideCard();
            }}
            buttonClassName="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            items={[
              {
                danger: true,
                icon: <Icon icon={Delete02Icon} size={14} />,
                label: t(m.removeAgentShort),
                onSelect: onRemove,
                voiceRisk: "never",
              },
            ]}
            label={t(m.agentActions, { name })}
            menuClassName="app-popover-card fixed z-[100] w-max p-1"
            placement="bottom-start"
          />
        </div>
      ) : null}

      {cardOpen && !selecting
        ? createPortal(
            <div
              aria-hidden
              className="app-popover-card pointer-events-none fixed top-0 left-0 z-[100] w-max max-w-72 -translate-y-1/2 rounded-xl! px-3 py-2.5"
              ref={cardRef}
              style={{ visibility: "hidden" }}
            >
              <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
                <ActorAvatar
                  actorId={agent.actor.id}
                  kind="agent"
                  name={name}
                  showTitle={false}
                  size="xxs"
                />
                <span className="truncate">{name}</span>
              </p>
              {description ? (
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {description}
                </p>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </li>
  );
}
