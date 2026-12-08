// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  acceptRoomUpdates,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { RoomSettingsPanel } from "./room-settings-panel";

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("An iMessage Room's settings", () => {
  it("shows who can text Another Me and offers no Share or rename", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      imessage: {
        getStatus: vi.fn(async () => ({
          enabled: true,
          handles: ["+14155550100"],
          runtime: "ready",
          fullDisk: "granted",
          messagesAutomation: "granted",
          iMessageSignedIn: "yes",
          iMessageAccount: "anotherme@icloud.com",
          ready: true,
          bridge: "running",
        })),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(),
        act: vi.fn(),
      },
    };
    const runtime = createTestTeamHubRuntime();
    acceptRoomUpdates(runtime);
    const room = runtime.seed.rooms.find((item) => item.id === "room-all")!;
    Object.assign(room, { channel: "imessage", name: "iMessage" });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomSettingsPanel roomId="room-all" tenantId="tenant-northstar" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("+14155550100")).toBeVisible();
    expect(screen.getByRole("button", { name: "Add sender" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Share/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rename/u })).toBeNull();
  });
});
