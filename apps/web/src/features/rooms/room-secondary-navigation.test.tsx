import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as renderInDocument,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactElement, type ReactNode, useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAnotherMe,
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { TeamHubTestServer } from "@/test/teamhub-test-server";

import * as avatarImages from "./members/actor-avatar-image";
import { agentOpeningMessages } from "./cards/agent-opening.messages";
import { cardPromptsMessages } from "./cards/card-prompts.messages";
import { roomQueryKey, tenantRoomsQueryKey } from "./room-queries";
import { roomListMessages } from "./room-list.messages";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";

/** Row actions read the Room list cache and the runtime client. */
function NavigationProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

function render(ui: ReactElement) {
  return renderInDocument(ui, { wrapper: NavigationProviders });
}

describe("RoomSecondaryNavigation attention", () => {
  it("shows newly created Agents and Rooms first after updates and reloads", () => {
    const olderRoom = {
      ...room("older-room", 0, 0),
      updated_at: "2026-07-26T09:00:00Z",
    };
    const newerRoom = {
      ...room("newer-room", 0, 0),
      created_at: "2026-07-25T09:00:00Z",
    };
    const olderAgent = {
      ...deletedDirectRoom(),
      id: "older-agent",
      direct_peer_active: true,
      updated_at: olderRoom.updated_at,
      name: "Older Agent",
      direct_peer: {
        ...deletedDirectRoom().direct_peer!,
        display_name: "Older Agent",
      },
    };
    const newerAgent = {
      ...olderAgent,
      id: "newer-agent",
      name: "Newer Agent",
      created_at: newerRoom.created_at,
      direct_peer: { ...olderAgent.direct_peer, display_name: "Newer Agent" },
    };
    const anotherMe = { ...olderAgent, id: "another-me", name: "Another Me" };
    const initialRooms = [anotherMe, olderAgent, olderRoom];
    const updatedRooms = [...initialRooms, newerAgent, newerRoom];
    const navigation = (rooms: TeamHubRoomListItem[]) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          anotherMeRoomId="another-me"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={rooms}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: olderRoom.created_at,
          }}
        />
      </MemoryRouter>
    );
    const assertOrder = () => {
      const links = screen
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
        .filter((href) => href?.startsWith("/t/tenant-a/rooms/"));
      expect(links).toEqual(
        [
          "another-me",
          "newer-agent",
          "newer-room",
          "older-agent",
          "older-room",
        ].map((id) => `/t/tenant-a/rooms/${id}/chat`),
      );
    };
    const view = render(navigation(initialRooms));
    view.rerender(navigation(updatedRooms));
    assertOrder();
    expect(updatedRooms.map((item) => item.id)).toEqual([
      "another-me",
      "older-agent",
      "older-room",
      "newer-agent",
      "newer-room",
    ]);
    view.unmount();
    render(navigation(updatedRooms));
    assertOrder();
  });

  it("puts capture tools and Search in the header row and a plus beside AGENTS and ROOMS", () => {
    const queryClient = new QueryClient();
    const onCreateRoom = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <Routes>
              <Route
                element={
                  <RoomSecondaryNavigation
                    onCloseMobile={() => undefined}
                    onCreateRoom={onCreateRoom}
                    rooms={[room("room-active", 0, 0)]}
                    tenant={{
                      created_at: "2026-07-24T09:00:00Z",
                      id: "tenant-a",
                      name: "Northstar",
                    }}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const quickAccess = screen.getByLabelText("Quick access");
    expect(
      within(quickAccess).getByRole("button", { name: "Pocket Notes" }),
    ).toBeVisible();
    expect(
      within(quickAccess).getByRole("button", { name: "Meetings" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Search" })).toBeVisible();
    const chats = screen
      .getByRole("button", { name: "Messages" })
      .closest("section")!;
    fireEvent.click(within(chats).getByRole("button", { name: "Create chat" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Create Room" }));
    expect(onCreateRoom).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("textbox", { name: "Search Rooms" }),
    ).not.toBeInTheDocument();
  });

  it("opens Local Agent setup from Create Agent without navigating away", async () => {
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <RoomSecondaryNavigation
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[room("room-active", 0, 0)]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Create Agent" }));

    expect(
      await screen.findByRole("dialog", { name: "Create local agent" }),
    ).toBeVisible();
    expect(screen.queryByText("/t/tenant-a/agents/new?type=local")).toBeNull();
  });

  it("uses one compact badge and gives Mentions priority", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    room("room-active", 0, 0),
                    room("room-mentioned", 3, 1),
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(
      screen.queryByLabelText("3 unread messages"),
    ).not.toBeInTheDocument();
  });

  it("keeps a Mention visible when the Room has no unread Messages", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    room("room-active", 0, 0),
                    room("room-mentioned", 0, 1),
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(screen.queryByLabelText(/unread messages/)).not.toBeInTheDocument();
  });

  it("leaves Thread Rooms out of the Room navigation", () => {
    const anotherMe = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      name: "Another Me",
    };
    const agentDirect = {
      ...deletedDirectRoom(),
      direct_peer: {
        display_name: "118 Service",
        id: "actor-118",
        kind: "agent" as const,
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      id: "room-agent-118",
      name: "118 Service",
    };

    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-thread/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  activeRoomId="room-thread"
                  anotherMeRoomId={anotherMe.id}
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    anotherMe,
                    agentDirect,
                    room("room-active", 0, 0),
                    {
                      ...room("room-thread", 1, 0),
                      kind: "thread",
                      name: "Checklist thread",
                      parent_room_id: "room-active",
                      root_message_id: "message-2",
                    },
                    {
                      ...room("room-direct-thread", 2, 0),
                      kind: "thread",
                      name: "Workflow discussion",
                      parent_room_id: anotherMe.id,
                      root_message_id: "message-workflow-card",
                    },
                    {
                      ...room("room-agent-thread", 3, 0),
                      kind: "thread",
                      name: "118 Service Thread",
                      parent_room_id: agentDirect.id,
                      root_message_id: "message-agent-thread",
                    },
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByRole("link", { name: "room-active" })).toBeVisible();
    expect(screen.getByRole("link", { name: "118 Service" })).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Checklist thread" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Workflow discussion" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "118 Service Thread" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/unread message/)).not.toBeInTheDocument();
  });

  it("marks a deleted Agent beside its retained Direct Room", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-direct/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[deletedDirectRoom()]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByRole("link", { name: "Codex, Deleted" })).toBeVisible();
  });

  it("lists parent Rooms but keeps thread Rooms out of the sidebar", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  activeRoomId="room-active"
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    room("room-active", 0, 0),
                    room("room-other", 0, 0),
                    {
                      ...room("room-thread", 0, 0),
                      kind: "thread",
                      name: "Release discussion",
                      parent_room_id: "room-active",
                      root_message_id: "message-1",
                    },
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByRole("link", { name: "room-active" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "room-other" })).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Release discussion" }),
    ).not.toBeInTheDocument();
  });
});

function deletedDirectRoom(): TeamHubRoomListItem {
  return {
    ...room("room-direct", 0, 0),
    direct_peer: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: false,
    kind: "direct",
    name: "Codex",
  };
}

function room(
  id: string,
  unreadMessageCount: number,
  unreadMentionCount: number,
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-24T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: unreadMessageCount ? 1 : 4,
    tenant_id: "tenant-a",
    unread_mention_count: unreadMentionCount,
    unread_message_count: unreadMessageCount,
    updated_at: "2026-07-24T10:00:00Z",
  };
}

function liveRuntime(): TeamHubRuntime {
  return {
    client: {} as TeamHubRuntime["client"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
    events: {} as TeamHubRuntime["events"],
  };
}

describe("Room navigation working indicator", () => {
  it("shows activity only for its Room, keeps unread badges, and clears on completion", () => {
    const group = room("room-working", 2, 1);
    const direct = { ...deletedDirectRoom(), direct_peer_active: true };
    const renderNavigation = (runningRoomIds: readonly string[]) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={group.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[group, direct, room("room-idle", 0, 0)]}
          runningRoomIds={runningRoomIds}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(renderNavigation([group.id, direct.id]));
    for (const name of [group.name, "Codex"]) {
      expect(
        within(screen.getByRole("link", { name })).getByRole("img", {
          name: "Agent working",
        }),
      ).toBeVisible();
    }
    expect(
      within(screen.getByRole("link", { name: "room-idle" })).queryByRole(
        "img",
        { name: "Agent working" },
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    rerender(renderNavigation([direct.id]));
    expect(
      within(screen.getByRole("link", { name: group.name })).queryByRole(
        "img",
        { name: "Agent working" },
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Agent working" })).toBeVisible();
    rerender(renderNavigation([]));
    expect(
      screen.queryByRole("img", { name: "Agent working" }),
    ).not.toBeInTheDocument();
  });

  it("shows a failed mark that yields to a working spinner", () => {
    const group = room("room-failed", 1, 0);
    const renderNavigation = (
      runningRoomIds: readonly string[],
      failedRoomIds: readonly string[] = [],
    ) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={group.id}
          failedRoomIds={failedRoomIds}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[group, room("room-idle", 0, 0)]}
          runningRoomIds={runningRoomIds}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(renderNavigation([], [group.id]));
    expect(
      within(screen.getByRole("link", { name: group.name })).getByRole("img", {
        name: "Last run failed",
      }),
    ).toBeVisible();
    expect(
      within(screen.getByRole("link", { name: "room-idle" })).queryByRole(
        "img",
        { name: "Last run failed" },
      ),
    ).not.toBeInTheDocument();
    rerender(renderNavigation([group.id], [group.id]));
    expect(
      within(screen.getByRole("link", { name: group.name })).getByRole("img", {
        name: "Agent working",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("img", { name: "Last run failed" }),
    ).not.toBeInTheDocument();
  });
});

describe("Another Me card", () => {
  it.each([
    ["FFFFFF", "#1a1a16", "0.82"],
    ["8DA488", "#1a1a16", "1"],
    ["010101", "#fff", "0.82"],
    ["777777", "#1a1a16", "1"],
    ["6E3CED", "#fff", "1"],
  ])("keeps text readable on avatar background %s", (color, text, opacity) => {
    const record = vi
      .spyOn(avatarImages, "useAgentAvatarRecord")
      .mockReturnValue({ avatarKey: `figure:beat_03:${color}` });
    try {
      const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
      render(
        <MemoryRouter>
          <RoomSecondaryNavigation
            activeRoomId={anotherMe.id}
            anotherMeRoomId={anotherMe.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[anotherMe]}
            tenant={{
              id: "tenant-a",
              name: "Northstar",
              created_at: anotherMe.created_at,
            }}
          />
        </MemoryRouter>,
      );
      const card = screen.getByRole("link", {
        name: "Another Me Chat",
      }).parentElement!;
      expect(card.style.getPropertyValue("--am-brand")).toBe(`#${color}`);
      expect(card.style.getPropertyValue("--am-text")).toBe(text);
      expect(card.style.getPropertyValue("--am-sub-opacity")).toBe(opacity);
    } finally {
      record.mockRestore();
    }
  });

  it("fills the current card with the Agent's colour and keeps the working and failed icons", () => {
    const anotherMe = {
      ...deletedDirectRoom(),
      direct_peer: {
        display_name: "Jenny's Delegate",
        id: "actor-another-me",
        kind: "agent" as const,
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      id: "room-another-me",
      name: "Jenny's Delegate",
    };
    const renderCard = (state: {
      running?: string[];
      failed?: string[];
      active?: boolean;
    }) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={state.active ? anotherMe.id : "room-other"}
          anotherMeRoomId={anotherMe.id}
          failedRoomIds={state.failed ?? []}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[anotherMe, room("room-other", 0, 0)]}
          runningRoomIds={state.running ?? []}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>
    );
    const card = () => screen.getByRole("link", { name: "Another Me Chat" });

    const { rerender } = render(renderCard({ running: [anotherMe.id] }));
    expect(card().parentElement).not.toHaveAttribute("data-active");
    // The card glows and fills with the Agent's avatar background colour.
    expect(card().parentElement!.style.getPropertyValue("--am-brand")).toMatch(
      /^#[0-9A-F]{6}$/,
    );
    expect(
      within(card()).getByRole("img", { name: "Agent working" }),
    ).toBeVisible();

    rerender(renderCard({ active: true, failed: [anotherMe.id] }));
    expect(card().parentElement).toHaveAttribute("data-active", "true");
    expect(
      within(card()).getByRole("img", { name: "Last run failed" }),
    ).toBeVisible();
  });
});

describe("Another Me before its Computer connects", () => {
  function renderWithAnotherMe(
    anotherMe: TeamHubAnotherMe,
    rooms: TeamHubRoomListItem[] = [],
  ) {
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              anotherMeRoomId={anotherMe.room_id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={rooms}
              tenant={{
                id: "tenant-a",
                name: "Northstar",
                created_at: "2026-07-24T09:00:00Z",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  }

  it("shows no Another Me until it exists", () => {
    renderWithAnotherMe({});
    expect(screen.queryByRole("link", { name: "Another Me Chat" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the Another Me card once it exists", () => {
    const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
    renderWithAnotherMe(
      { agent_actor_id: anotherMe.direct_peer!.id, room_id: anotherMe.id },
      [anotherMe],
    );
    expect(screen.getByRole("link", { name: "Another Me Chat" })).toBeVisible();
  });
});

describe("Room navigation pins", () => {
  function renderPinnedNavigation(
    rooms: TeamHubRoomListItem[],
    // Identity and Agent reads fail unless a test routes them, which leaves
    // Agent deletion unavailable.
    server = new TeamHubTestServer().allowUnhandledRoutes(),
    anotherMeRoomId?: string,
  ) {
    const updateRoomPin = vi.fn((roomId: string, pinned: boolean) => ({
      room_id: roomId,
      ...(pinned ? { pinned_at: "2026-07-25T00:00:00Z" } : {}),
    }));
    server.on("PUT", "/v0/rooms/{roomId}/pin", ({ body, params }) =>
      updateRoomPin(params.roomId!, (body as { pinned: boolean }).pinned),
    );
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              anotherMeRoomId={anotherMeRoomId}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={rooms}
              tenant={{
                id: "tenant-a",
                name: "Northstar",
                created_at: "2026-07-24T09:00:00Z",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    return updateRoomPin;
  }

  it("leads each section with pinned chats, the most recently pinned first", () => {
    const agent = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      pinned_at: "2026-07-01T00:00:00Z",
    };
    const otherAgent = {
      ...agent,
      direct_peer: { ...agent.direct_peer!, display_name: "Claude" },
      id: "room-claude",
      name: "Claude",
      pinned_at: undefined,
    };
    renderPinnedNavigation([
      room("room-plain", 0, 0),
      { ...room("room-older-pin", 0, 0), pinned_at: "2026-07-01T00:00:00Z" },
      { ...room("room-newer-pin", 0, 0), pinned_at: "2026-07-02T00:00:00Z" },
      otherAgent,
      agent,
    ]);

    const chats = screen
      .getByRole("heading", { name: "Messages" })
      .closest("section")!;
    const links = within(chats)
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label"));
    expect(links.slice(0, 3)).toEqual([
      "room-newer-pin",
      "room-older-pin",
      "Codex",
    ]);
    expect(links).toEqual(expect.arrayContaining(["room-plain", "Claude"]));
    expect(
      within(screen.getByRole("link", { name: "room-newer-pin" })).getByRole(
        "img",
        { name: "Pinned" },
      ),
    ).toBeInTheDocument();
  });

  it("unifies Room and Agent rows behind a single More menu with Pin, Rename, and Delete", async () => {
    const agent = { ...deletedDirectRoom(), direct_peer_active: true };
    const updateRoomPin = renderPinnedNavigation([
      room("room-plain", 0, 0),
      agent,
    ]);

    // No duplicate standalone pin buttons remain on either Room or Agent rows.
    expect(screen.queryByRole("button", { name: "Pin room-plain" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pin Codex" })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for room-plain" }),
    );
    const roomMenu = await screen.findByRole("menu", {
      name: "More actions for room-plain",
    });
    expect(
      within(roomMenu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Pin", "Rename", "Delete Room"]);
    expect(
      within(roomMenu).getByRole("menuitem", { name: "Rename" }),
    ).toBeDisabled();
    expect(
      within(roomMenu).getByRole("menuitem", { name: "Delete Room" }),
    ).toBeDisabled();
    fireEvent.click(within(roomMenu).getByRole("menuitem", { name: "Pin" }));
    await waitFor(() =>
      expect(updateRoomPin).toHaveBeenCalledWith("room-plain", true),
    );

    // Right-clicking an Agent row opens the exact same menu.
    fireEvent.contextMenu(screen.getByRole("link", { name: "Codex" }), {
      clientX: 120,
      clientY: 180,
    });
    const menu = await screen.findByRole("menu", {
      name: "More actions for Codex",
    });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Pin", "Rename", "Delete Agent"]);
    // Only the Human who registered the Agent may rename or remove it.
    expect(
      within(menu).getByRole("menuitem", { name: "Rename" }),
    ).toBeDisabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Delete Agent" }),
    ).toBeDisabled();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Pin" }));
    await waitFor(() =>
      expect(updateRoomPin).toHaveBeenCalledWith(agent.id, true),
    );
  });

  it("supports Finder-style inline Room rename with IME guard, Escape cancel, and name-conflict feedback", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const ownedRoom: TeamHubRoomListItem = {
      ...room("room-plain", 0, 0),
      created_by: jenny,
      name: "Design Ops",
    };
    const patchRoom = vi.fn(({ body }: { body: unknown }) => {
      const nextName = (body as { name: string }).name;
      if (nextName === "Taken Name") {
        return new Response(
          JSON.stringify({
            error: { code: "ROOM_NAME_TAKEN", message: "Duplicate name" },
          }),
          {
            headers: { "content-type": "application/json" },
            status: 409,
          },
        );
      }
      return { ...ownedRoom, name: nextName };
    });
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/rooms/{roomId}", ({ body }) => patchRoom({ body }))
      .allowUnhandledRoutes();
    renderPinnedNavigation([ownedRoom], server);

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Design Ops" }),
    );
    const renameItem = await screen.findByRole("menuitem", { name: "Rename" });
    await waitFor(() => expect(renameItem).toBeEnabled());
    fireEvent.click(renameItem);

    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Rename Design Ops",
    });
    expect(input.closest("[data-renaming='true']")).toHaveClass(
      "workspace-nav-row",
      "room-nav-row-renaming",
    );
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Design Ops".length);
    expect(screen.getByText("\u21b5 Save \u00b7 Esc Cancel")).toBeVisible();

    // IME Enter while composing must not submit prematurely.
    fireEvent.change(input, { target: { value: "Product Studio" } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(patchRoom).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    // Escape cancels and restores the link without calling PATCH.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(patchRoom).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Design Ops" })).toBeVisible();

    // Conflict surfaces inline alert in line 2, and blurring the same failed value exits cleanly.
    fireEvent.contextMenu(screen.getByRole("link", { name: "Design Ops" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const retryInput = screen.getByRole("textbox", {
      name: "Rename Design Ops",
    });
    fireEvent.change(retryInput, { target: { value: "Taken Name" } });
    fireEvent.keyDown(retryInput, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You already have a Room with this name",
    );
    expect(patchRoom).toHaveBeenCalledTimes(1);
    fireEvent.blur(retryInput);
    expect(patchRoom).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Design Ops" })).toBeVisible();

    // Valid name submits on Enter and closes rename mode.
    fireEvent.contextMenu(screen.getByRole("link", { name: "Design Ops" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const finalInput = screen.getByRole("textbox", {
      name: "Rename Design Ops",
    });
    fireEvent.change(finalInput, { target: { value: "  Product Studio  " } });
    fireEvent.keyDown(finalInput, { key: "Enter" });
    await waitFor(() =>
      expect(patchRoom).toHaveBeenLastCalledWith({
        body: { name: "Product Studio" },
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Rename Design Ops" }),
      ).toBeNull(),
    );
  });

  it("renames a localized Starter Agent from its localized display name using expected_configuration_revision", async () => {
    const room = deletedDirectRoom();
    const name = "Code Reviewer";
    const agent = {
      ...room,
      name,
      direct_peer: { ...room.direct_peer!, display_name: name },
      direct_peer_active: true,
    };
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const patchAgent = vi.fn(({ body }: { body: unknown }) => ({
      actor: {
        ...agent.direct_peer,
        display_name: (body as { name: string }).name,
      },
      agent_type: "general",
      configuration_revision: 8,
      created_by: jenny,
      status: "active",
    }));
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agent.direct_peer,
            agent_type: "general",
            configuration_revision: 7,
            created_by: jenny,
            status: "active",
          },
        ],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}", ({ body }) =>
        patchAgent({ body }),
      )
      .allowUnhandledRoutes();
    renderPinnedNavigation([agent], server);
    expect(screen.getByRole("link", { name })).toBeVisible();
    await act(() => setLanguage("zh-CN"));
    const displayName = zhCN.starterAgent.reviewName;
    expect(screen.getByRole("link", { name: displayName })).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: displayName }),
      }),
    );
    const rename = await screen.findByRole("menuitem", {
      name: translate(roomListMessages.rename),
    });
    await waitFor(() => expect(rename).toBeEnabled());
    fireEvent.click(rename);

    const input = screen.getByRole("textbox", {
      name: translate(roomListMessages.renameChat, { name: displayName }),
    });
    expect(input).toHaveValue(displayName);
    expect(patchAgent).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "Architect" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.saveRename),
      }),
    );
    await waitFor(() =>
      expect(patchAgent).toHaveBeenCalledWith({
        body: { expected_configuration_revision: 7, name: "Architect" },
      }),
    );
  });

  it("localizes default New Agent names and built-in opening previews in the sidebar", async () => {
    const base = deletedDirectRoom();
    const blankPeer = {
      ...base.direct_peer!,
      id: "actor-new-agent",
      display_name: "New Agent",
    };
    const blankRoom: TeamHubRoomListItem = {
      ...base,
      id: "room-new-agent",
      name: "New Agent",
      direct_peer: blankPeer,
      direct_peer_active: true,
      latest_room_seq: 2,
      latest_message: {
        id: "msg-opening-card",
        room_seq: 2,
        author: blankPeer,
        raw_message: agentOpeningMessages.title.source,
        created_at: "2026-08-20T09:00:00Z",
      },
    };
    const laterPeer = {
      ...base.direct_peer!,
      id: "actor-later",
      display_name: "Custom Agent",
    };
    const laterRoom: TeamHubRoomListItem = {
      ...base,
      id: "room-later",
      name: "Custom Agent",
      direct_peer: laterPeer,
      direct_peer_active: true,
      latest_room_seq: 5,
      latest_message: {
        id: "msg-later",
        room_seq: 5,
        author: laterPeer,
        raw_message: agentOpeningMessages.title.source,
        created_at: "2026-08-20T09:01:00Z",
      },
    };
    const anotherMePeer = {
      ...base.direct_peer!,
      id: "actor-another-me",
      display_name: "Linger",
    };
    const anotherMeRoom: TeamHubRoomListItem = {
      ...base,
      id: "room-another-me",
      name: "Linger",
      direct_peer: anotherMePeer,
      direct_peer_active: true,
      latest_room_seq: 2,
      latest_message: {
        id: "msg-setup-apps",
        room_seq: 2,
        author: anotherMePeer,
        raw_message: cardPromptsMessages.profileSetupApps.source,
        created_at: "2026-08-20T09:02:00Z",
      },
    };
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    renderPinnedNavigation(
      [anotherMeRoom, blankRoom, laterRoom],
      server,
      anotherMeRoom.id,
    );
    expect(screen.getByRole("link", { name: "New Agent" })).toBeVisible();
    await act(() => setLanguage("zh-CN"));

    expect(
      screen.getByRole("link", { name: zhCN.starterAgent.newAgentName }),
    ).toBeVisible();
    expect(screen.getByText(zhCN.agentOpening.title)).toBeVisible();
    expect(screen.getByText(zhCN.cardPrompts.profileSetupApps)).toBeVisible();
    // A later message with the same text is not treated as an opening card.
    expect(screen.getByText(agentOpeningMessages.title.source)).toBeVisible();

    const sourcesAnotherMe: TeamHubRoomListItem = {
      ...anotherMeRoom,
      id: "room-another-me-sources",
      latest_room_seq: 5,
      latest_message: {
        id: "msg-setup-sources",
        room_seq: 5,
        author: anotherMePeer,
        raw_message: cardPromptsMessages.profileSetupSources.source,
        created_at: "2026-08-20T09:03:00Z",
      },
    };
    renderPinnedNavigation([sourcesAnotherMe], server, sourcesAnotherMe.id);
    expect(
      screen.getByText(zhCN.cardPrompts.profileSetupSources),
    ).toBeVisible();
  });

  it("disables inline rename for an Agent while its room is running", async () => {
    const agent = { ...deletedDirectRoom(), direct_peer_active: true };
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agent.direct_peer,
            agent_type: "general",
            configuration_revision: 7,
            created_by: jenny,
            status: "active",
          },
        ],
        page: { has_more: false },
      }))
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              activeRoomId={agent.id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[agent]}
              runningRoomIds={[agent.id]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Codex" }),
    );
    const rename = await screen.findByRole("menuitem", { name: "Rename" });
    const remove = await screen.findByRole("menuitem", {
      name: "Delete Agent",
    });
    await waitFor(() => expect(remove).toBeEnabled());
    expect(rename).toBeDisabled();
  });

  it("deletes an inactive Room from the sidebar without navigating away and falls back to Another Me when active", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const anotherMe: TeamHubRoomListItem = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      id: "room-another-me",
      name: "Another Me",
    };
    const activeRoom: TeamHubRoomListItem = {
      ...room("room-active", 0, 0),
      created_by: jenny,
      name: "Active Room",
    };
    const otherRoom: TeamHubRoomListItem = {
      ...room("room-other", 0, 0),
      created_by: jenny,
      name: "Other Room",
    };
    const deletedIds: string[] = [];
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("DELETE", "/v0/rooms/{roomId}", ({ params }) => {
        deletedIds.push(params.roomId!);
        return new Response(null, { status: 204 });
      })
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    function PathProbe() {
      const location = useLocation();
      return <output aria-label="Current path">{location.pathname}</output>;
    }
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <RoomSecondaryNavigation
              activeRoomId="room-active"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe, activeRoom, otherRoom]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
            <PathProbe />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Deleting an inactive Room keeps the current route intact.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Other Room" }),
    );
    const deleteOther = await screen.findByRole("menuitem", {
      name: "Delete Room",
    });
    await waitFor(() => expect(deleteOther).toBeEnabled());
    fireEvent.click(deleteOther);
    const otherDialog = await screen.findByRole("dialog", {
      name: "Delete Room",
    });
    expect(otherDialog).toHaveClass("porcelain-confirm-dialog");
    fireEvent.click(
      within(otherDialog).getByRole("button", { name: "Delete Room" }),
    );
    await waitFor(() => expect(deletedIds).toEqual(["room-other"]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByLabelText("Current path")).toHaveTextContent(
      "/t/tenant-a/rooms/room-active/chat",
    );

    // Deleting the active Room navigates back to Another Me.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Active Room" }),
    );
    const deleteActive = await screen.findByRole("menuitem", {
      name: "Delete Room",
    });
    await waitFor(() => expect(deleteActive).toBeEnabled());
    fireEvent.click(deleteActive);
    const activeDialog = await screen.findByRole("dialog", {
      name: "Delete Room",
    });
    fireEvent.click(
      within(activeDialog).getByRole("button", { name: "Delete Room" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Current path")).toHaveTextContent(
        "/t/tenant-a/rooms/room-another-me/chat",
      ),
    );
  });

  it("keeps the Delete dialog outside the row's pointer-transparent actions", async () => {
    const agent = { ...deletedDirectRoom(), direct_peer_active: true };
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    };
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agent.direct_peer,
            agent_type: "general",
            configuration_revision: 1,
            created_by: jenny,
            status: "active",
          },
        ],
        page: { has_more: false },
      }));
    renderPinnedNavigation([agent], server);

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Codex" }),
    );
    const remove = await screen.findByRole("menuitem", {
      name: "Delete Agent",
    });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);

    const dialog = await waitFor(() => {
      const element = document.querySelector("dialog");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(dialog).toHaveClass("porcelain-confirm-dialog");
    // The strip ignores the pointer whenever the row is not hovered, and a
    // dialog inheriting that renders but cannot be clicked.
    expect(dialog.closest(".row-reveal-action")).toBeNull();
  });

  it("preserves cached room participation on rename and avoids seeding uncached room details", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const leftRoom: TeamHubRoomListItem = {
      ...room("room-left", 0, 0),
      created_by: jenny,
      name: "Left Room",
    };
    const uncachedRoom: TeamHubRoomListItem = {
      ...room("room-uncached", 0, 0),
      created_by: jenny,
      name: "Uncached Room",
    };
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/rooms/{roomId}", ({ body, params }) => ({
        created_at: "2026-07-24T09:00:00Z",
        created_by: jenny,
        id: params.roomId!,
        kind: "room",
        name: (body as { name: string }).name,
        tenant_id: "tenant-a",
      }))
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    const queryClient = new QueryClient();
    queryClient.setQueryData<TeamHubRoom>(
      roomQueryKey("tenant-a", "room-left"),
      {
        created_at: "2026-07-24T09:00:00Z",
        created_by: jenny,
        id: "room-left",
        kind: "room",
        name: "Left Room",
        participation: "left",
        tenant_id: "tenant-a",
        updated_at: "2026-07-24T09:00:00Z",
      },
    );
    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-left/chat"]}>
            <RoomSecondaryNavigation
              activeRoomId="room-left"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[leftRoom, uncachedRoom]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Rename cached Room: participation stays "left" even though PATCH omits it.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Left Room" }),
    );
    const renameLeft = await screen.findByRole("menuitem", { name: "Rename" });
    await waitFor(() => expect(renameLeft).toBeEnabled());
    fireEvent.click(renameLeft);
    const leftInput = await screen.findByLabelText("Rename Left Room");
    fireEvent.change(leftInput, { target: { value: "Left Room v2" } });
    fireEvent.keyDown(leftInput, { key: "Enter" });
    await waitFor(() =>
      expect(
        queryClient.getQueryData<TeamHubRoom>(
          roomQueryKey("tenant-a", "room-left"),
        ),
      ).toMatchObject({ name: "Left Room v2", participation: "left" }),
    );

    // Rename uncached Room: roomQueryKey stays uncached.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Uncached Room" }),
    );
    const renameUncached = await screen.findByRole("menuitem", {
      name: "Rename",
    });
    await waitFor(() => expect(renameUncached).toBeEnabled());
    fireEvent.click(renameUncached);
    const uncachedInput = await screen.findByLabelText("Rename Uncached Room");
    fireEvent.change(uncachedInput, { target: { value: "Uncached Room v2" } });
    fireEvent.keyDown(uncachedInput, { key: "Enter" });
    await waitFor(() =>
      expect(screen.queryByLabelText("Rename Uncached Room")).toBeNull(),
    );
    expect(
      queryClient.getQueryData(roomQueryKey("tenant-a", "room-uncached")),
    ).toBeUndefined();
  });

  it("does not commit inline rename when focus moves to its own cancel button", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const targetRoom: TeamHubRoomListItem = {
      ...room("room-focus", 0, 0),
      created_by: jenny,
      name: "Focus Room",
    };
    let patchCalls = 0;
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/rooms/{roomId}", () => {
        patchCalls += 1;
        return targetRoom;
      })
      .allowUnhandledRoutes();
    renderPinnedNavigation([targetRoom], server);

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Focus Room" }),
    );
    const renameItem = await screen.findByRole("menuitem", { name: "Rename" });
    await waitFor(() => expect(renameItem).toBeEnabled());
    fireEvent.click(renameItem);

    const input = await screen.findByLabelText("Rename Focus Room");
    const cancelBtn = screen.getByRole("button", { name: "Cancel rename" });
    fireEvent.change(input, { target: { value: "Should Not Save" } });
    fireEvent.blur(input, { relatedTarget: cancelBtn });
    expect(patchCalls).toBe(0);
    expect(screen.getByLabelText("Rename Focus Room")).toBeInTheDocument();

    fireEvent.click(cancelBtn);
    expect(screen.queryByLabelText("Rename Focus Room")).toBeNull();
    expect(patchCalls).toBe(0);
  });

  it("keeps the active Room cache intact until navigation commits when the sidebar reads tenantRoomsQueryKey", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const anotherMe: TeamHubRoomListItem = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      id: "room-another-me",
      name: "Another Me",
    };
    const activeRoom: TeamHubRoomListItem = {
      ...room("room-active", 0, 0),
      created_by: jenny,
      name: "Active Room",
    };
    let roomRefetchCalls = 0;
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/rooms/{roomId}", ({ params }) => {
        if (params.roomId === "room-active") {
          roomRefetchCalls += 1;
          return new Response(null, { status: 404 });
        }
        return anotherMe;
      })
      .on(
        "DELETE",
        "/v0/rooms/{roomId}",
        () => new Response(null, { status: 204 }),
      )
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const initialPage: TeamHubRoomPage = {
      items: [anotherMe, activeRoom],
      page: { has_more: false },
    };
    queryClient.setQueryData(tenantRoomsQueryKey("tenant-a"), initialPage);
    queryClient.setQueryData<TeamHubRoom>(
      roomQueryKey("tenant-a", "room-active"),
      {
        created_at: "2026-07-24T09:00:00Z",
        created_by: jenny,
        id: "room-active",
        kind: "room",
        name: "Active Room",
        tenant_id: "tenant-a",
        updated_at: "2026-07-24T09:00:00Z",
      },
    );

    function ActiveRoomSubscriber() {
      const { data } = useQuery<TeamHubRoom>({
        queryFn: () => {
          roomRefetchCalls += 1;
          return Promise.reject(
            new Error("should not refetch deleted active room"),
          );
        },
        queryKey: roomQueryKey("tenant-a", "room-active"),
        staleTime: Infinity,
      });
      return <div data-testid="active-room-surface">{data?.name}</div>;
    }

    function LiveSidebarShell() {
      const location = useLocation();
      const { data } = useQuery({
        initialData: initialPage,
        queryFn: async () => initialPage,
        queryKey: tenantRoomsQueryKey("tenant-a"),
        staleTime: Infinity,
      });
      return (
        <>
          <RoomSecondaryNavigation
            activeRoomId={
              location.pathname.includes("room-active")
                ? "room-active"
                : "room-another-me"
            }
            anotherMeRoomId="room-another-me"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={data.items}
            tenant={{
              created_at: "2026-07-24T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
          <Routes>
            <Route
              element={<ActiveRoomSubscriber />}
              path="/t/tenant-a/rooms/room-active/chat"
            />
            <Route
              element={<div data-testid="fallback-surface">Another Me</div>}
              path="/t/tenant-a/rooms/room-another-me/chat"
            />
          </Routes>
        </>
      );
    }

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <LiveSidebarShell />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Active Room" }),
    );
    const deleteItem = await screen.findByRole("menuitem", {
      name: "Delete Room",
    });
    await waitFor(() => expect(deleteItem).toBeEnabled());
    fireEvent.click(deleteItem);
    const dialog = await screen.findByRole("dialog", { name: "Delete Room" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete Room" }),
    );

    await screen.findByTestId("fallback-surface");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        queryClient.getQueryData(roomQueryKey("tenant-a", "room-active")),
      ).toBeUndefined(),
    );
    expect(roomRefetchCalls).toBe(0);
  });

  it("anchors keyboard-invoked context menus to the trigger instead of viewport origin", async () => {
    const targetRoom = room("room-kbd", 0, 0);
    renderPinnedNavigation([targetRoom]);
    const trigger = screen.getByRole("button", {
      name: "More actions for room-kbd",
    });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 240,
      height: 26,
      left: 220,
      right: 246,
      toJSON: () => ({}),
      top: 214,
      width: 26,
      x: 220,
      y: 214,
    });

    fireEvent.contextMenu(screen.getByRole("link", { name: "room-kbd" }), {
      clientX: 0,
      clientY: 0,
    });
    const menu = await screen.findByRole("menu");
    expect(menu.style.left).not.toBe("0px");
    expect(menu.style.top).not.toBe("0px");
    expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(100);
  });
});

describe("Room navigation composer focus", () => {
  function StateProbe() {
    const location = useLocation();
    return (
      <output aria-label="Location state">{`${location.pathname}|${JSON.stringify(location.state)}`}</output>
    );
  }
  function navigation() {
    return (
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
        <RoomSecondaryNavigation
          activeRoomId="room-active"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[room("room-active", 0, 0), room("room-other", 0, 0)]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
        <StateProbe />
      </MemoryRouter>
    );
  }

  it("asks the next Room to focus its composer after a mouse click", () => {
    render(navigation());
    fireEvent.click(screen.getByRole("link", { name: "room-other" }), {
      detail: 1,
    });
    expect(screen.getByLabelText("Location state")).toHaveTextContent(
      '/t/tenant-a/rooms/room-other/chat|{"focusComposer":true}',
    );
  });

  it("keeps keyboard activation and touch navigation without composer focus", () => {
    render(navigation());
    fireEvent.click(screen.getByRole("link", { name: "room-other" }), {
      detail: 0,
    });
    expect(screen.getByLabelText("Location state")).toHaveTextContent(
      "/t/tenant-a/rooms/room-other/chat|null",
    );
  });

  it("does not focus the composer from a coarse pointer", () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(pointer: coarse)",
          media: query,
        }) as MediaQueryList,
    );
    render(navigation());
    fireEvent.click(screen.getByRole("link", { name: "room-other" }), {
      detail: 1,
    });
    expect(screen.getByLabelText("Location state")).toHaveTextContent(
      "/t/tenant-a/rooms/room-other/chat|null",
    );
    matchMedia.mockRestore();
  });

  it("groups channel Rooms under Channels and excludes them from Messages", () => {
    const iMessageRoom: TeamHubRoomListItem = {
      ...room("room-imessage", 1, 0),
      name: "iMessage",
      channel: "imessage",
    };
    const weChatRoom: TeamHubRoomListItem = {
      ...room("room-wechat", 0, 0),
      name: "WeChat",
      channel: "wechat",
    };
    const regularRoom = room("room-regular", 0, 0);
    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-imessage/chat"]}>
        <RoomSecondaryNavigation
          activeRoomId="room-imessage"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[iMessageRoom, weChatRoom, regularRoom]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    const channelsSection = screen
      .getByRole("button", { name: "Channels" })
      .closest("section")!;
    expect(
      within(channelsSection).getByRole("link", { name: "Connect channel" }),
    ).toHaveAttribute("href", "/t/tenant-a/settings/channels");
    expect(
      within(channelsSection).getByRole("link", { name: "iMessage" }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-imessage/chat");
    expect(
      within(channelsSection).getByRole("link", { name: "WeChat" }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-wechat/chat");
    const messagesSection = screen
      .getByRole("button", { name: "Messages" })
      .closest("section")!;
    expect(
      within(messagesSection).queryByRole("link", { name: "iMessage" }),
    ).toBeNull();
    expect(
      within(messagesSection).queryByRole("link", { name: "WeChat" }),
    ).toBeNull();
    expect(
      within(messagesSection).getByRole("link", { name: "room-regular" }),
    ).toBeVisible();
  });
});
