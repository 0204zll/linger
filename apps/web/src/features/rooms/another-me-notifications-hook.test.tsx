import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { useAnotherMeNotifications } from "./another-me-notifications";

const agent = {
  id: "actor_agent",
  tenant_id: "tenant_1",
  kind: "agent",
  display_name: "Another Me",
} as const;
const human = {
  ...agent,
  id: "actor_human",
  kind: "human",
  display_name: "Bo",
} as const;

function room(latestId: string): TeamHubRoomListItem {
  return {
    id: "room_1",
    tenant_id: "tenant_1",
    kind: "direct",
    name: "Another Me",
    created_by: human,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    latest_room_seq: 2,
    read_through_room_seq: 1,
    unread_message_count: 1,
    unread_mention_count: 0,
    latest_message: {
      id: latestId,
      room_seq: 2,
      author: agent,
      raw_message: "A proactive message from Another Me.",
      created_at: "2026-12-08T00:00:00Z",
    },
  };
}

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static instances: FakeNotification[] = [];

  readonly title: string;
  readonly options: NotificationOptions;
  onclick: (() => void) | null = null;
  readonly close = vi.fn();

  constructor(title: string, options: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }
}

function renderHookWith(
  rooms: TeamHubRoomListItem[],
  open: (roomId: string) => void,
) {
  return renderHook(
    ({ rooms: currentRooms }) =>
      useAnotherMeNotifications({
        rooms: currentRooms,
        roomId: "room_1",
        agentActorId: agent.id,
        open,
      }),
    { initialProps: { rooms } },
  );
}

const desktop = window as { lingerDesktop?: unknown };

describe("useAnotherMeNotifications", () => {
  let hasFocusSpy: ReturnType<typeof vi.spyOn>;
  let focusSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete desktop.lingerDesktop;
    FakeNotification.instances = [];
    FakeNotification.permission = "granted";
    vi.stubGlobal("Notification", FakeNotification);
    hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    focusSpy = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    delete desktop.lingerDesktop;
    hasFocusSpy.mockRestore();
    focusSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("records the first reading silently and notifies on the next new message", () => {
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);

    expect(FakeNotification.instances).toHaveLength(0);

    hook.rerender({ rooms: [room("msg_2")] });

    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0]?.title).toBe("Another Me");
    expect(FakeNotification.instances[0]?.options.body).toContain(
      "proactive message",
    );
  });

  it("keeps the message id as Notification tag in plain browsers", () => {
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });

    const notice = FakeNotification.instances[0];
    expect(notice).toBeDefined();
    expect(notice?.options.tag).toBe("msg_2");
  });

  it.each(["darwin", "win32"] as const)(
    "keeps the message id as Notification tag on %s desktop",
    (platform) => {
      desktop.lingerDesktop = { platform };
      const open = vi.fn();
      const hook = renderHookWith([room("msg_1")], open);
      hook.rerender({ rooms: [room("msg_2")] });

      const notice = FakeNotification.instances[0];
      expect(notice).toBeDefined();
      expect(notice?.options.tag).toBe("msg_2");
    },
  );

  it("keeps the message id as Notification tag when desktop platform is missing", () => {
    desktop.lingerDesktop = {};
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });

    const notice = FakeNotification.instances[0];
    expect(notice).toBeDefined();
    expect(notice?.options.tag).toBe("msg_2");
  });

  it("omits Notification tag on Linux desktop", () => {
    desktop.lingerDesktop = { platform: "linux" };
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });

    const notice = FakeNotification.instances[0];
    expect(notice).toBeDefined();
    expect(notice?.options.tag).toBeUndefined();
    expect("tag" in (notice?.options ?? {})).toBe(false);
  });

  it("focuses the window, opens the room and closes the notification in a macrotask on click", async () => {
    vi.useFakeTimers();
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });

    const notice = FakeNotification.instances[0];
    notice?.onclick?.();

    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("room_1");
    expect(notice?.close).not.toHaveBeenCalled();

    // Flush microtasks to verify close() waits for a macrotask turn.
    await Promise.resolve();
    await Promise.resolve();
    expect(notice?.close).not.toHaveBeenCalled();

    vi.runAllTimers();
    expect(notice?.close).toHaveBeenCalledTimes(1);
  });

  it("does not notify while the document has focus", () => {
    hasFocusSpy.mockReturnValue(true);
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });

    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("does not notify when notification permission is not granted", () => {
    FakeNotification.permission = "denied";
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });

    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("does not notify again when the same seen message is re-rendered", () => {
    const open = vi.fn();
    const hook = renderHookWith([room("msg_1")], open);
    hook.rerender({ rooms: [room("msg_2")] });
    expect(FakeNotification.instances).toHaveLength(1);

    hook.rerender({ rooms: [room("msg_2")] });
    expect(FakeNotification.instances).toHaveLength(1);
  });
});
