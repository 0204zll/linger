import { useRoomRenderTiming } from "./room-render-timing";
/* oxlint-disable react-doctor/no-giant-component -- Navigation owns Room grouping, activity state, and the create-Agent flow so these controls share one sidebar lifecycle. */
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  Cancel01Icon,
  PinIcon,
  Search01Icon,
  SidebarLeftIcon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  lazy,
  type MouseEvent,
  type PointerEvent,
  Suspense,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { searchShortcutLabel } from "@/features/search/search-shortcut";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";

import { AgentCreateMenu, navPlusButtonClass } from "./agent-create-menu";
import type {
  TeamHubRoomListItem,
  TeamHubTenant,
} from "@/features/teamhub/teamhub-types";

import { ChannelBrandIcon } from "./channel-icon";
import { displayRoomLatestMessage } from "./cards/agent-opening";
import { ActorAvatar } from "./members/actor-avatar";
import { useAgentAvatarRecord } from "./members/actor-avatar-image";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "./members/agent-avatar";
import { RoomAvatar } from "./members/room-avatar";
import { PocketNoteLauncher } from "./pocket-notes/pocket-note-launcher";
import { RecordingEntry } from "./voice-control/recording-entry";
import { roomListMessages } from "./room-list.messages";
import { navigationMessages } from "./room-navigation.messages";
import { useNavReorderFlip } from "./use-nav-reorder-flip";

import {
  AgentRowMenu,
  type ContextMenuPoint,
  NavRowInlineRename,
  pinnedFirst,
  RoomRowMenu,
  useAgentRename,
  useRoomPin,
  useRoomRename,
} from "./room-nav-actions";
const QuickCreateLocalAgentDialog = lazy(async () => ({
  default: (await import("./quick-create-local-agent-dialog"))
    .QuickCreateLocalAgentDialog,
}));
const LazyRoomDeleteDialog = lazy(async () => ({
  default: (await import("./room-delete-dialog")).RoomDeleteDialog,
}));

export function RoomSecondaryNavigation({
  activeRoomId,
  anotherMeRoomId,
  navigationStatus,
  onCloseMobile,
  onCollapse,
  onCreateRoom,
  onOpenSearch,
  rooms,
  failedRoomIds = [],
  runningRoomIds = [],
  tenant,
}: {
  activeRoomId?: string;
  anotherMeRoomId?: string;
  navigationStatus?: ReactNode;
  onCloseMobile: () => void;
  /**
   * Given on the desktop app: the header carries the module title and a
   * collapse control, and Search moves into the list.
   */
  onCollapse?: () => void;
  onCreateRoom: () => void;
  onOpenSearch?: () => void;
  rooms: TeamHubRoomListItem[];
  failedRoomIds?: readonly string[];
  runningRoomIds?: readonly string[];
  tenant: TeamHubTenant;
}) {
  const t = useT();
  const searchTitle = t(roomListMessages.searchShortcut, {
    shortcut: searchShortcutLabel(),
  });
  const [localAgentOpen, setLocalAgentOpen] = useState(false);
  const runningRooms = new Set(runningRoomIds);
  const failedRooms = new Set(failedRoomIds);
  const visibleRoomIds = new Set(
    rooms.flatMap((room) =>
      room.parent_room_id ? [room.parent_room_id] : [room.id],
    ),
  );
  const anotherMeRoom = rooms.find((room) => room.id === anotherMeRoomId);
  const channelRooms = rooms
    .filter((room) => Boolean(room.channel) && visibleRoomIds.has(room.id))
    .sort(
      (left, right) =>
        Date.parse(right.latest_message?.created_at ?? right.created_at) -
        Date.parse(left.latest_message?.created_at ?? left.created_at),
    );
  const chats = pinnedFirst(
    rooms
      .filter(
        (room) =>
          !room.channel &&
          (room.kind === "room" ||
            (room.kind === "direct" &&
              room.id !== anotherMeRoomId &&
              room.direct_peer?.kind === "agent")),
      )
      .sort(
        (left, right) =>
          Date.parse(right.latest_message?.created_at ?? right.created_at) -
          Date.parse(left.latest_message?.created_at ?? left.created_at),
      ),
  );
  const roomPin = useRoomPin(tenant.id);
  const roomRename = useRoomRename(tenant.id);
  const agentRename = useAgentRename(tenant.id);
  const [openMenu, setOpenMenu] = useState<{
    anchorPoint: ContextMenuPoint | null;
    roomId: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<
    | { kind: "room"; roomId: string }
    | {
        agentId: string;
        expectedConfigurationRevision: number;
        kind: "agent";
        roomId: string;
      }
    | null
  >(null);
  const [deletingRoom, setDeletingRoom] = useState<{
    active: boolean;
    room: TeamHubRoomListItem;
  } | null>(null);
  function togglePin(room: TeamHubRoomListItem) {
    roomPin.mutate({ pinned: !room.pinned_at, roomId: room.id });
  }
  function handleMenuOpenChange(roomId: string, nextOpen: boolean) {
    setOpenMenu((current) => {
      if (nextOpen) return { anchorPoint: null, roomId };
      return current?.roomId === roomId ? null : current;
    });
  }
  function handleRowContextMenu(
    event: MouseEvent<HTMLDivElement>,
    roomId: string,
  ) {
    if (renaming?.roomId === roomId) return;
    event.preventDefault();
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    setOpenMenu({
      anchorPoint: isKeyboard ? null : { x: event.clientX, y: event.clientY },
      roomId,
    });
  }
  const visibleAnotherMeRoom =
    anotherMeRoom && visibleRoomIds.has(anotherMeRoom.id)
      ? anotherMeRoom
      : undefined;
  const visibleChats = chats.filter((room) => visibleRoomIds.has(room.id));
  const listRef = useRef<HTMLDivElement>(null);
  const reorderKey = visibleChats
    .map((room) => `${room.id}:${room.pinned_at ? 1 : 0}`)
    .join("|");
  useNavReorderFlip(listRef, reorderKey);
  const navigate = useNavigate();
  function completeNavigation(
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) {
    onCloseMobile();
    // A pointer click into another Room means "write here"; keyboard
    // activation, touch, and modified clicks keep the default navigation.
    if (
      event.detail === 0 ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      roomId === activeRoomId ||
      window.matchMedia("(pointer: coarse)").matches
    )
      return;
    event.preventDefault();
    void navigate(`/t/${tenant.id}/rooms/${roomId}/chat`, {
      state: { focusComposer: true },
    });
  }

  const searchButton = (
    <button
      aria-keyshortcuts="Control+k Meta+k"
      aria-label={t(roomListMessages.search)}
      className="room-secondary-navigation-search flex h-7 w-full min-w-0 shrink items-center justify-between gap-1.5 rounded-lg bg-card px-2.5 text-xs text-muted-foreground shadow-outline transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
      onClick={() => {
        onOpenSearch?.();
        onCloseMobile();
      }}
      title={searchTitle}
      type="button"
    >
      <span className="truncate">{t(roomListMessages.searchChats)}</span>
      <Icon className="shrink-0" icon={Search01Icon} size={14} />
    </button>
  );

  return (
    <nav
      aria-label={t(roomListMessages.navigation)}
      data-voice-area="sidebar"
      className="app-secondary-navigation relative flex w-[var(--sidebar-width)] min-w-0 flex-col bg-card"
    >
      {onCollapse ? (
        // Shares the 57px height of the chat header so both titles sit on
        // one line; a hairline fades in under it once the list scrolls.
        <header
          aria-label={t(roomListMessages.messageActions)}
          className="app-secondary-navigation-header room-secondary-navigation-header relative z-40 flex h-(--app-header-height) shrink-0 items-center justify-between gap-2 pl-px pr-4"
          role="toolbar"
        >
          <span className="room-secondary-navigation-title truncate">
            {t(roomListMessages.messages)}
          </span>
          <div className="flex items-center gap-0.5">
            <PocketNoteLauncher
              anotherMeRoomId={anotherMeRoomId}
              tenantId={tenant.id}
            />
            <RecordingEntry
              anotherMeRoomId={anotherMeRoomId}
              tenantId={tenant.id}
            />
          </div>
          <button
            data-voice-close
            aria-label={t(roomListMessages.hideChatList)}
            className="room-secondary-navigation-collapse flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
            onClick={onCollapse}
            title={t(roomListMessages.hideChatList)}
            type="button"
          >
            <Icon icon={SidebarLeftIcon} />
          </button>
        </header>
      ) : (
        <div
          className="xs-nav-quick flex shrink-0 items-center gap-1.5 pl-0 pr-1.5 pt-3"
          aria-label={t(roomListMessages.quickAccess)}
        >
          <PocketNoteLauncher
            anotherMeRoomId={anotherMeRoomId}
            tenantId={tenant.id}
          />
          <RecordingEntry
            anotherMeRoomId={anotherMeRoomId}
            tenantId={tenant.id}
          />
          <button
            aria-keyshortcuts="Control+k Meta+k"
            aria-label={t(roomListMessages.search)}
            title={searchTitle}
            className="xs-nav-search"
            onClick={() => {
              onOpenSearch?.();
              onCloseMobile();
            }}
            type="button"
          >
            <Icon icon={Search01Icon} size={16} />
          </button>
        </div>
      )}

      <div className="room-nav-controls pr-2 md:hidden">
        <div className="mt-1 flex items-center justify-end">
          <Button
            data-voice-close
            aria-label={t(navigationMessages.closeNavigation)}
            className="md:hidden"
            onClick={onCloseMobile}
            size="icon"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </Button>
        </div>
      </div>

      {localAgentOpen ? (
        <Suspense fallback={null}>
          <QuickCreateLocalAgentDialog
            onClose={() => setLocalAgentOpen(false)}
            tenantId={tenant.id}
          />
        </Suspense>
      ) : null}

      <div
        data-voice-scroll="sidebar"
        className="room-secondary-navigation-list workspace-scrollbar flex-1 space-y-3 overflow-y-auto pb-1 pt-2"
        ref={listRef}
      >
        {onCollapse ? searchButton : null}
        {/* While the list loads only its skeleton shows; the card and list
            land together once everything has settled. */}
        {navigationStatus ?? (
          <>
            {visibleAnotherMeRoom ? (
              <AnotherMeCard
                active={visibleAnotherMeRoom.id === activeRoomId}
                failed={failedRooms.has(visibleAnotherMeRoom.id)}
                onNavigate={(event) =>
                  completeNavigation(event, visibleAnotherMeRoom.id)
                }
                room={visibleAnotherMeRoom}
                tenantId={tenant.id}
                working={runningRooms.has(visibleAnotherMeRoom.id)}
              />
            ) : null}
            <NavSection
              action={
                <Link
                  aria-label={t(roomListMessages.connectChannel)}
                  className={navPlusButtonClass}
                  onClick={onCloseMobile}
                  title={t(roomListMessages.connectChannel)}
                  to={`/t/${tenant.id}/settings/channels`}
                >
                  <Icon icon={PlusSignIcon} size={16} />
                </Link>
              }
              title={t(roomListMessages.channels)}
            >
              {channelRooms.map((room) => (
                <NavRow active={room.id === activeRoomId} key={room.id}>
                  <ChannelRoomLink
                    active={room.id === activeRoomId}
                    displayName={
                      room.channel === "wechat"
                        ? t(roomListMessages.channelWeChat)
                        : room.channel === "imessage"
                          ? t(roomListMessages.channelIMessage)
                          : room.name
                    }
                    failed={failedRooms.has(room.id)}
                    onNavigate={(event) => completeNavigation(event, room.id)}
                    room={room}
                    tenantId={tenant.id}
                    working={runningRooms.has(room.id)}
                  />
                </NavRow>
              ))}
            </NavSection>
            <NavSection
              action={
                <AgentCreateMenu
                  onCreateRoom={onCreateRoom}
                  onCreateAgent={() => {
                    setLocalAgentOpen(true);
                    onCloseMobile();
                  }}
                />
              }
              title={t(roomListMessages.messages)}
            >
              {visibleChats.map((room) => {
                const isMenuOpen = openMenu?.roomId === room.id;
                const menuAnchor = isMenuOpen ? openMenu.anchorPoint : null;
                const isRenamingRow = renaming?.roomId === room.id;
                if (room.kind === "room") {
                  if (isRenamingRow && renaming.kind === "room") {
                    return (
                      <NavRowInlineRename
                        avatar={
                          <RoomAvatar members={room.member_preview ?? []} />
                        }
                        initialName={room.name}
                        key={room.id}
                        onCancel={() =>
                          setRenaming((current) =>
                            current?.roomId === room.id ? null : current,
                          )
                        }
                        onCommit={(name) =>
                          roomRename.mutateAsync({ name, roomId: room.id })
                        }
                      />
                    );
                  }
                  return (
                    <NavRow
                      actions={
                        <RoomRowMenu
                          anchorPoint={menuAnchor}
                          onOpenChange={(nextOpen) =>
                            handleMenuOpenChange(room.id, nextOpen)
                          }
                          onRequestDelete={() =>
                            setDeletingRoom({
                              active: room.id === activeRoomId,
                              room,
                            })
                          }
                          onStartRename={() =>
                            setRenaming({ kind: "room", roomId: room.id })
                          }
                          onTogglePin={() => togglePin(room)}
                          open={isMenuOpen}
                          room={room}
                          tenantId={tenant.id}
                        />
                      }
                      active={room.id === activeRoomId}
                      key={room.id}
                      menuOpen={isMenuOpen}
                      onContextMenu={(event) =>
                        handleRowContextMenu(event, room.id)
                      }
                    >
                      <Link
                        aria-current={
                          room.id === activeRoomId ? "page" : undefined
                        }
                        aria-label={room.name}
                        className={roomNavClass()}
                        onClick={(event) => completeNavigation(event, room.id)}
                        to={`/t/${tenant.id}/rooms/${room.id}/chat`}
                      >
                        <RoomAvatar members={room.member_preview ?? []} />
                        <span className="min-w-0 flex-1 px-1">
                          <RoomRowTitle pinned={Boolean(room.pinned_at)}>
                            {room.name}
                          </RoomRowTitle>
                          {room.latest_message ? (
                            <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
                              {markdownPlainText(
                                room.latest_message.raw_message,
                              )}
                            </span>
                          ) : null}
                        </span>
                        <RoomRowStatus
                          failed={failedRooms.has(room.id)}
                          room={room}
                          working={runningRooms.has(room.id)}
                        />
                      </Link>
                    </NavRow>
                  );
                }
                const peer = room.direct_peer!;
                const name = peer.display_name;
                const displayName = actorDisplayName(peer, t);
                const isWorking = runningRooms.has(room.id);
                if (isRenamingRow && renaming.kind === "agent") {
                  return (
                    <NavRowInlineRename
                      avatar={
                        <ActorAvatar
                          actorId={peer.id}
                          kind={peer.kind}
                          name={name}
                          size="nav"
                        />
                      }
                      initialName={displayName}
                      storedName={name}
                      key={room.id}
                      onCancel={() =>
                        setRenaming((current) =>
                          current?.roomId === room.id ? null : current,
                        )
                      }
                      onCommit={(nextName) =>
                        agentRename.mutateAsync({
                          agentId: renaming.agentId,
                          expectedConfigurationRevision:
                            renaming.expectedConfigurationRevision,
                          name: nextName,
                        })
                      }
                    />
                  );
                }
                return (
                  <NavRow
                    actions={
                      <AgentRowMenu
                        agentId={
                          room.direct_peer_active === false
                            ? undefined
                            : peer.id
                        }
                        anchorPoint={menuAnchor}
                        anotherMeRoomId={anotherMeRoomId}
                        name={actorDisplayName(peer, t)}
                        onOpenChange={(nextOpen) =>
                          handleMenuOpenChange(room.id, nextOpen)
                        }
                        onStartRename={(registration) =>
                          setRenaming({
                            agentId: registration.actor.id,
                            expectedConfigurationRevision:
                              registration.configuration_revision,
                            kind: "agent",
                            roomId: room.id,
                          })
                        }
                        onTogglePin={() => togglePin(room)}
                        open={isMenuOpen}
                        pinned={Boolean(room.pinned_at)}
                        tenantId={tenant.id}
                        working={isWorking}
                      />
                    }
                    active={room.id === activeRoomId}
                    key={room.id}
                    menuOpen={isMenuOpen}
                    onContextMenu={(event) =>
                      handleRowContextMenu(event, room.id)
                    }
                  >
                    <DirectRoomLink
                      active={room.id === activeRoomId}
                      onNavigate={(event) => completeNavigation(event, room.id)}
                      room={room}
                      failed={failedRooms.has(room.id)}
                      working={isWorking}
                      tenantId={tenant.id}
                    />
                  </NavRow>
                );
              })}
            </NavSection>
          </>
        )}
      </div>
      {deletingRoom
        ? createPortal(
            <Suspense fallback={null}>
              <LazyRoomDeleteDialog
                closeAfterNavigation
                fallbackRoomId={anotherMeRoomId}
                navigateOnDelete={deletingRoom.active}
                onClose={() => setDeletingRoom(null)}
                room={deletingRoom.room}
                tenantId={tenant.id}
              />
            </Suspense>,
            document.body,
          )
        : null}
    </nav>
  );
}

function NavSection({
  action,
  children,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  title: string;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <section className="space-y-1">
      <div
        className={`flex h-7 items-center gap-1 rounded-lg pl-2 ${action ? "pr-0" : "pr-2"}`}
      >
        <h2 className="min-w-0 flex-1">
          <button
            aria-expanded={!collapsed}
            className="flex h-7 w-full min-w-0 items-center gap-1 text-left text-sm leading-[18px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
            onClick={() => setCollapsed((value) => !value)}
            type="button"
          >
            <Icon
              className={`size-3.5 shrink-0 transition-transform ${collapsed ? "-rotate-90" : ""}`}
              icon={ArrowDown01Icon}
              size={14}
            />
            <span className="truncate">{title}</span>
          </button>
        </h2>
        {action ? (
          <div className="relative flex shrink-0 items-center">{action}</div>
        ) : null}
      </div>
      {collapsed ? null : <div className="space-y-1">{children}</div>}
    </section>
  );
}

function roomNavClass() {
  return "workspace-nav-row flex min-h-14 items-center gap-2 rounded-lg px-2 py-2 text-foreground";
}

/**
 * The row, not its link, carries the tint, so the title fading out beneath the
 * revealed actions never fades the tint with it.
 */
function NavRow({
  actions,
  active,
  children,
  fade = "36px",
  menuOpen = false,
  onContextMenu,
}: {
  actions?: ReactNode;
  active: boolean;
  children: ReactNode;
  fade?: string;
  menuOpen?: boolean;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      className={`group rounded-lg ${
        active
          ? "bg-muted"
          : menuOpen
            ? "bg-muted/85"
            : "transition-colors duration-150 hover:bg-muted/85"
      }`}
      data-menu-open={menuOpen ? "true" : undefined}
      onContextMenu={onContextMenu}
      style={{ "--row-reveal-fade": fade } as CSSProperties}
    >
      {children}
      {actions ? (
        <div className="row-reveal-action flex items-center gap-0.5">
          {actions}
        </div>
      ) : null}
    </div>
  );
}

function RoomRowTitle({
  children,
  pinned,
}: {
  children: ReactNode;
  pinned: boolean;
}) {
  const t = useT();
  return (
    <span className="flex min-w-0 items-center gap-1 text-sm leading-[18px] font-medium text-foreground">
      <span className="min-w-0 truncate">{children}</span>
      {pinned ? (
        <span
          aria-label={t(roomListMessages.pinned)}
          className="room-pin-badge town-pill-pop ml-0.5 flex shrink-0 text-muted-foreground"
          role="img"
        >
          <Icon icon={PinIcon} size={12} />
        </span>
      ) : null}
    </span>
  );
}

function ChannelRoomLink({
  active,
  displayName,
  failed,
  onNavigate,
  room,
  tenantId,
  working,
}: {
  active: boolean;
  displayName: string;
  failed?: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  tenantId: string;
  working: boolean;
}) {
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={displayName}
      className={roomNavClass()}
      onClick={onNavigate}
      to={`/t/${tenantId}/rooms/${room.id}/chat`}
    >
      <ChannelBrandIcon
        channel={room.channel ?? ""}
        className="rounded-[10px]"
        size={40}
      />
      <span className="min-w-0 flex-1 px-1">
        <RoomRowTitle pinned={false}>{displayName}</RoomRowTitle>
        {room.latest_message ? (
          <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
            {markdownPlainText(room.latest_message.raw_message)}
          </span>
        ) : null}
      </span>
      <RoomRowStatus failed={failed} room={room} working={working} />
    </Link>
  );
}

function DirectRoomLink({
  active,
  failed,
  working,
  onNavigate,
  room,
  tenantId,
}: {
  active: boolean;
  failed?: boolean;
  working: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  tenantId: string;
}) {
  const peer = room.direct_peer!;
  const inactive = room.direct_peer_active === false;
  const t = useT();
  const displayName = actorDisplayName(peer, t);
  const [hovered, setHovered] = useState(false);
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={
        inactive
          ? t(roomListMessages.deletedChat, { name: displayName })
          : displayName
      }
      className={roomNavClass()}
      onClick={onNavigate}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      to={`/t/${tenantId}/rooms/${room.id}/chat`}
    >
      <ActorAvatar
        actorId={peer.id}
        animate={!inactive && (hovered || working)}
        kind={peer.kind}
        name={displayName}
        size="nav"
      />
      <span className="min-w-0 flex-1 px-1">
        <RoomRowTitle pinned={Boolean(room.pinned_at)}>
          {displayName}
        </RoomRowTitle>
        {inactive || room.latest_message ? (
          <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
            {inactive
              ? t(roomListMessages.deleted)
              : markdownPlainText(displayRoomLatestMessage(room, t))}
          </span>
        ) : null}
      </span>
      <RoomRowStatus failed={failed} room={room} working={working} />
    </Link>
  );
}

function RoomAttentionBadge({ room }: { room: TeamHubRoomListItem }) {
  const t = useT();
  if (room.unread_message_count === 0 && room.unread_mention_count === 0) {
    return null;
  }

  const mentions = room.unread_mention_count > 0;
  const count = mentions
    ? room.unread_mention_count
    : room.unread_message_count;
  const label = t(
    mentions
      ? roomListMessages.unreadMentions
      : roomListMessages.unreadMessages,
    { count },
  );

  return (
    <span
      aria-label={label}
      className="town-pill-pop inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-medium text-(--app-unread-foreground)"
      title={label}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * Another Me is pinned above the lists as the Human's own card. Its actions
 * live in the toolbar above the card.
 * The card takes its colour from the Agent's avatar background: a glow of it
 * follows the pointer, and the open card fills with it.
 */
function AnotherMeCard({
  active,
  failed,
  onNavigate,
  room,
  tenantId,
  working,
}: {
  active: boolean;
  failed: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  tenantId: string;
  working: boolean;
}) {
  const t = useT();
  const name = room.direct_peer?.display_name ?? "Another Me";
  const agentRecord = useAgentAvatarRecord(room.direct_peer?.id);
  const brand = agentAvatarAppearance(
    resolveAgentAvatarKey({
      actorId: room.direct_peer?.id,
      name,
      storedKey: agentRecord?.avatarKey,
    }),
  ).color;
  // Avatar backgrounds are user-selectable, including white and pale figures.
  const luminance = [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const channel =
      parseInt(brand.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    return (
      sum +
      weight *
        (channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4)
    );
  }, 0);
  const darkText = luminance > 0.179;
  // Dark text is the ink #1a1a16, whose relative luminance is about 0.0097.
  const contrast = darkText
    ? (luminance + 0.05) / 0.0597
    : 1.05 / (luminance + 0.05);
  const [hovered, setHovered] = useState(false);
  const tiltFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(tiltFrame.current), []);
  function tilt(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse") return;
    const card = event.currentTarget;
    const bounds = card.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    cancelAnimationFrame(tiltFrame.current);
    tiltFrame.current = requestAnimationFrame(() => {
      card.style.setProperty(
        "--am-tilt-x",
        `${((0.5 - y) * 18).toFixed(2)}deg`,
      );
      card.style.setProperty(
        "--am-tilt-y",
        `${((x - 0.5) * 16).toFixed(2)}deg`,
      );
      card.style.setProperty("--am-glow-x", `${x * 100}%`);
      card.style.setProperty("--am-glow-y", `${y * 100}%`);
    });
  }
  function settle(event: PointerEvent<HTMLDivElement>) {
    cancelAnimationFrame(tiltFrame.current);
    for (const property of [
      "--am-tilt-x",
      "--am-tilt-y",
      "--am-glow-x",
      "--am-glow-y",
    ]) {
      event.currentTarget.style.removeProperty(property);
    }
  }
  return (
    <div
      className="another-me-card"
      data-active={active ? "true" : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={(event) => {
        setHovered(false);
        settle(event);
      }}
      onPointerMove={tilt}
      style={
        {
          "--am-brand": brand,
          "--am-text": darkText ? "#1a1a16" : "#fff",
          "--am-sub-opacity": contrast >= 7 ? 0.82 : 1,
        } as CSSProperties
      }
    >
      <Link
        aria-current={active ? "page" : undefined}
        aria-label={t(roomListMessages.anotherMeChat)}
        className="workspace-nav-row another-me-card-link flex text-app-ink"
        onClick={onNavigate}
        to={`/t/${tenantId}/rooms/${room.id}/chat`}
      >
        <span className="another-me-card-avatar shrink-0">
          <ActorAvatar
            actorId={room.direct_peer?.id}
            animate={hovered || working}
            kind="agent"
            name={name}
            size="card"
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="another-me-card-title block truncate text-sm leading-[18px] font-medium text-app-ink">
            {name}
          </span>
          <span className="another-me-card-sub mt-0.5 block truncate text-xs leading-4 text-app-muted">
            {room.latest_message
              ? markdownPlainText(displayRoomLatestMessage(room, t))
              : t(roomListMessages.personalAgent)}
          </span>
        </span>
        <RoomRowStatus failed={failed} room={room} working={working} />
      </Link>
    </div>
  );
}

function RoomRowStatus({
  failed = false,
  room,
  working,
}: {
  failed?: boolean;
  room: TeamHubRoomListItem;
  working: boolean;
}) {
  const t = useT();
  useRoomRenderTiming("room_list", {
    roomId: room.id,
    result: working ? "working" : "stopped",
  });
  return (
    <span className="row-reveal-hide ml-auto flex shrink-0 items-center gap-1.5">
      <RoomAttentionBadge room={room} />
      <span className="flex size-4 shrink-0 items-center justify-center">
        {working ? (
          <svg
            aria-label={t(roomListMessages.agentWorking)}
            className="size-3.5 animate-spin text-app-muted motion-reduce:animate-none"
            fill="none"
            role="img"
            viewBox="0 0 16 16"
          >
            <title>{t(roomListMessages.agentWorking)}</title>
            <circle
              cx="8"
              cy="8"
              r="5.75"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth="1.5"
            />
            <path
              d="M8 2.25a5.75 5.75 0 0 1 5.75 5.75"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.5"
            />
          </svg>
        ) : failed ? (
          <span
            aria-label={t(roomListMessages.lastRunFailed)}
            className="flex text-app-danger"
            role="img"
          >
            <Icon icon={AlertCircleIcon} size={14} />
          </span>
        ) : null}
      </span>
    </span>
  );
}
