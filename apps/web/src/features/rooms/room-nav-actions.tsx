import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Cancel01Icon,
  Delete02Icon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { tenantLocalModelsQueryKey } from "@/features/local-models/local-models-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoomPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { canDeleteTenantAgent } from "./members/agent-permissions";
import { roomDialogMessages } from "./room-dialogs.messages";
import { roomListMessages } from "./room-list.messages";
import {
  anotherMeQueryKey,
  requireRoomScope,
  roomMembersQueryOptions,
  roomQueriesKey,
  roomQueryKey,
  teamHubIdentityQueryOptions,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryOptions,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "./room-queries";

const AgentDeleteDialog = lazy(async () => ({
  default: (await import("./room-nav-agent-delete-dialog"))
    .RoomNavAgentDeleteDialog,
}));

export interface ContextMenuPoint {
  x: number;
  y: number;
}

/** Pinned Rooms lead their section, the most recently pinned first. */
export function pinnedFirst(rooms: TeamHubRoomListItem[]) {
  const pinned = rooms
    .filter((room) => room.pinned_at)
    .sort((left, right) =>
      (right.pinned_at ?? "").localeCompare(left.pinned_at ?? ""),
    );
  return [...pinned, ...rooms.filter((room) => !room.pinned_at)];
}

export function useRoomPin(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = tenantRoomsQueryKey(tenantId);
  const applyPin = (roomId: string, pinnedAt: string | undefined) =>
    queryClient.setQueryData<TeamHubRoomPage>(queryKey, (current) =>
      current
        ? {
            ...current,
            items: current.items.map((room) =>
              room.id === roomId ? { ...room, pinned_at: pinnedAt } : room,
            ),
          }
        : current,
    );
  return useMutation({
    mutationFn: (intent: { pinned: boolean; roomId: string }) =>
      teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/pin", {
          params: { path: { roomId: intent.roomId } },
          body: { pinned: intent.pinned },
        }),
      ),
    // The row moves at once; the server's pin time replaces the guess. An
    // in-flight list read is cancelled so it can't land on top of the guess.
    onMutate: async ({ pinned, roomId }) => {
      await queryClient.cancelQueries({ queryKey });
      applyPin(roomId, pinned ? new Date().toISOString() : undefined);
    },
    onSuccess: (state) => applyPin(state.room_id, state.pinned_at),
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });
}

export function useRoomRename(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (intent: { name: string; roomId: string }) =>
      teamHubData(
        client.api.PATCH("/v0/rooms/{roomId}", {
          params: { path: { roomId: intent.roomId } },
          body: { name: intent.name },
        }),
      ).then((updated) => requireRoomScope(updated, tenantId, intent.roomId)),
    onSuccess: async (updated) => {
      // PATCH /v0/rooms/{roomId} omits `participation`, so update only when
      // the Room detail query is already cached and keep its participation.
      queryClient.setQueryData<TeamHubRoom>(
        roomQueryKey(tenantId, updated.id),
        (current) =>
          current
            ? { ...updated, participation: current.participation }
            : current,
      );
      queryClient.setQueryData<TeamHubRoomPage>(
        tenantRoomsQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.map((room) =>
                  room.id === updated.id
                    ? { ...room, name: updated.name }
                    : room,
                ),
              }
            : current,
      );
      await queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryKey(tenantId),
      });
    },
  });
}

export async function invalidateAgentProfileQueries(
  queryClient: QueryClient,
  tenantId: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: tenantActorsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentAvailabilityQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: anotherMeQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantLocalModelsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantRoomsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: roomQueriesKey(tenantId),
    }),
  ]);
}

export function useAgentRename(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (intent: {
      agentId: string;
      expectedConfigurationRevision: number;
      name: string;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: { path: { tenantId, agentId: intent.agentId } },
          body: {
            expected_configuration_revision:
              intent.expectedConfigurationRevision,
            name: intent.name,
          },
        }),
      ),
    onSuccess: async (_updated, intent) => {
      queryClient.setQueryData<TeamHubRoomPage>(
        tenantRoomsQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.map((room) =>
                  room.kind === "direct" &&
                  room.direct_peer?.id === intent.agentId
                    ? {
                        ...room,
                        name: intent.name,
                        direct_peer: {
                          ...room.direct_peer,
                          display_name: intent.name,
                        },
                      }
                    : room,
                ),
              }
            : current,
      );
      await invalidateAgentProfileQueries(queryClient, tenantId);
    },
  });
}

// Row actions sit flat until the pointer is on the icon itself (or its menu is
// open); the row's own hover tint is enough to announce them.
const roomNavActionClass =
  "flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.075] hover:text-foreground aria-expanded:bg-foreground/[0.075] aria-expanded:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const frostedMenuClass = "room-nav-action-menu fixed z-[100]";
const frostedMenuItemClass = "room-nav-action-item";
const frostedMenuSepClass = "room-nav-action-sep";

/** Collaboration Room row menu: Pin/Unpin, Rename, and Delete Room. */
export function RoomRowMenu({
  anchorPoint,
  onOpenChange,
  onRequestDelete,
  onStartRename,
  onTogglePin,
  open,
  room,
  tenantId,
}: {
  anchorPoint?: ContextMenuPoint | null;
  onOpenChange: (open: boolean) => void;
  onRequestDelete: () => void;
  onStartRename: () => void;
  onTogglePin: () => void;
  open: boolean;
  room: TeamHubRoomListItem;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const { data: identity } = useQuery(teamHubIdentityQueryOptions(client));
  const { data: members } = useQuery({
    ...roomMembersQueryOptions(client, tenantId, room.id),
    enabled: open,
  });
  const currentActorId = identity?.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const isOwner = members
    ? members.items.some(
        (member) =>
          member.actor.id === currentActorId && member.role === "owner",
      )
    : currentActorId !== undefined && room.created_by.id === currentActorId;
  const pinned = Boolean(room.pinned_at);

  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      buttonClassName={roomNavActionClass}
      itemClassName={frostedMenuItemClass}
      items={[
        {
          icon: pinned ? (
            <Icon icon={PinOffIcon} size={14} />
          ) : (
            <Icon icon={PinIcon} size={14} />
          ),
          label: t(pinned ? roomListMessages.unpin : roomListMessages.pin),
          onSelect: onTogglePin,
        },
        {
          disabled: !isOwner,
          icon: <Icon icon={PencilEdit02Icon} size={14} />,
          label: t(roomListMessages.rename),
          onSelect: onStartRename,
        },
        {
          danger: true,
          disabled: !isOwner,
          icon: <Icon icon={Delete02Icon} size={14} />,
          label: t(roomListMessages.deleteRoom),
          onSelect: onRequestDelete,
          separatorBefore: true,
          voiceRisk: "never",
        },
      ]}
      label={t(roomListMessages.moreActions, { name: room.name })}
      menuClassName={frostedMenuClass}
      onOpenChange={onOpenChange}
      open={open}
      placement="right-start"
      separatorClassName={frostedMenuSepClass}
    />
  );
}

/** Agent chat row menu: Pin/Unpin, Rename, and Delete Agent. */
export function AgentRowMenu({
  agentId,
  anchorPoint,
  anotherMeRoomId,
  name,
  onOpenChange,
  onStartRename,
  onTogglePin,
  open,
  pinned,
  tenantId,
  working = false,
}: {
  agentId: string | undefined;
  anchorPoint?: ContextMenuPoint | null;
  anotherMeRoomId?: string;
  name: string;
  onOpenChange: (open: boolean) => void;
  onStartRename: (registration: TeamHubTenantAgent) => void;
  onTogglePin: () => void;
  open: boolean;
  pinned: boolean;
  tenantId: string;
  working?: boolean;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const { data: identity } = useQuery(teamHubIdentityQueryOptions(client));
  const { data: agents } = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: agentId !== undefined,
  });
  const currentActorId = identity?.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const registration = agents?.items.find(
    (agent) => agent.actor.id === agentId,
  );
  const canDelete = canDeleteTenantAgent(registration, currentActorId);
  const canRename =
    registration !== undefined &&
    registration.created_by.id === currentActorId &&
    !working;
  return (
    <>
      <ActionMenu
        anchorPoint={anchorPoint}
        buttonClassName={roomNavActionClass}
        itemClassName={frostedMenuItemClass}
        items={[
          {
            icon: pinned ? (
              <Icon icon={PinOffIcon} size={14} />
            ) : (
              <Icon icon={PinIcon} size={14} />
            ),
            label: t(pinned ? roomListMessages.unpin : roomListMessages.pin),
            onSelect: onTogglePin,
          },
          {
            disabled: !canRename,
            icon: <Icon icon={PencilEdit02Icon} size={14} />,
            label: t(roomListMessages.rename),
            onSelect: () => {
              if (registration) onStartRename(registration);
            },
          },
          {
            danger: true,
            disabled: !canDelete,
            icon: <Icon icon={Delete02Icon} size={14} />,
            voiceRisk: "never",
            label: t(roomListMessages.deleteAgent),
            onSelect: () => setDeleting(true),
            separatorBefore: true,
          },
        ]}
        label={t(roomListMessages.moreActions, { name })}
        menuClassName={frostedMenuClass}
        onOpenChange={onOpenChange}
        open={open}
        placement="right-start"
        separatorClassName={frostedMenuSepClass}
      />
      {deleting && agentId && registration
        ? // The row's action strip is pointer-events: none whenever the
          // pointer leaves the row, and that is inherited through the DOM
          // even by a top-layer dialog, so the dialog lives outside the row.
          createPortal(
            <Suspense fallback={null}>
              <AgentDeleteDialog
                agentId={agentId}
                fallbackRoomId={anotherMeRoomId}
                name={name}
                onClose={() => setDeleting(false)}
                tenantId={tenantId}
              />
            </Suspense>,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * macOS Finder-style inline rename row that stays strictly inside the 2-line
 * sidebar row height (`min-h-14`): lifted white porcelain surface, borderless
 * auto-selected input on line 1, inline confirm/cancel icons, and whisper-quiet
 * keyboard micro-hint (or error) on line 2.
 */
export function NavRowInlineRename({
  avatar,
  initialName,
  storedName,
  onCancel,
  onCommit,
}: {
  avatar: ReactNode;
  initialName: string;
  /** Canonical stored name; typing it back counts as unchanged too. */
  storedName?: string;
  onCancel: () => void;
  onCommit: (nextName: string) => Promise<unknown>;
}) {
  const t = useT();
  const [draft, setDraft] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const cancelledRef = useRef(false);
  const savingRef = useRef(false);
  const lastFailedDraftRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== input && !cancelledRef.current) {
        input.focus();
        input.select();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  function cancel() {
    if (savingRef.current) return;
    cancelledRef.current = true;
    onCancel();
  }

  async function commit(source: "blur" | "explicit") {
    if (cancelledRef.current || savingRef.current) return;
    const trimmed = draft.trim();
    if (
      !trimmed ||
      trimmed === initialName ||
      (storedName !== undefined && trimmed === storedName)
    ) {
      cancelledRef.current = true;
      onCancel();
      return;
    }
    if (source === "blur" && trimmed === lastFailedDraftRef.current) {
      cancelledRef.current = true;
      onCancel();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(undefined);
    try {
      await onCommit(trimmed);
      cancelledRef.current = true;
      onCancel();
    } catch (cause) {
      lastFailedDraftRef.current = trimmed;
      const message =
        cause instanceof TeamHubError
          ? cause.code === "ROOM_NAME_TAKEN"
            ? t(roomDialogMessages.nameTaken)
            : cause.message
          : t(roomListMessages.renameFailed);
      setError(message);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div
      className="workspace-nav-row room-nav-row-renaming flex min-h-14 items-center gap-2 rounded-lg px-2 py-2"
      data-renaming="true"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          void commit("blur");
        }
      }}
    >
      {avatar}
      <span className="min-w-0 flex-1 px-1">
        <span className="flex items-center gap-1">
          <input
            aria-label={t(roomListMessages.renameChat, { name: initialName })}
            className="room-nav-rename-input min-w-0 flex-1"
            disabled={saving}
            maxLength={120}
            onChange={(event) => {
              setDraft(event.target.value);
              if (error) setError(undefined);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onKeyDown={(event) => {
              if (composingRef.current || isImeComposition(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void commit("explicit");
              } else if (event.key === "Escape") {
                event.preventDefault();
                cancel();
              }
            }}
            ref={inputRef}
            type="text"
            value={draft}
          />
          <span className="flex shrink-0 items-center gap-0.5">
            <button
              aria-label={t(roomListMessages.saveRename)}
              className="room-nav-rename-btn room-nav-rename-btn-confirm"
              disabled={saving}
              onClick={() => void commit("explicit")}
              onMouseDown={(event) => event.preventDefault()}
              title={t(roomListMessages.saveRename)}
              type="button"
            >
              <Icon icon={Tick02Icon} size={12} />
            </button>
            <button
              aria-label={t(roomListMessages.cancelRename)}
              className="room-nav-rename-btn"
              disabled={saving}
              onClick={cancel}
              onMouseDown={(event) => event.preventDefault()}
              title={t(roomListMessages.cancelRename)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </span>
        </span>
        {error ? (
          <span
            className="mt-0.5 block truncate text-[11.5px] leading-4 text-destructive"
            role="alert"
            title={error}
          >
            {error}
          </span>
        ) : (
          <span className="mt-0.5 block truncate text-[11.5px] leading-4 text-muted-foreground/75">
            {t(roomListMessages.renameHint)}
          </span>
        )}
      </span>
    </div>
  );
}
