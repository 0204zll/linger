// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  acceptRoomUpdates,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { RoomSettingsPanel } from "./room-settings-panel";

describe("A Channel Room's settings guard", () => {
  it("offers no Share, rename, or delete actions if a channel Room settings panel renders", async () => {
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

    expect(
      await screen.findByRole("heading", { name: "iMessage" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Share/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rename/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete/u })).toBeNull();
  });
});
