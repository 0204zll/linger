import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteRequest } from "@/test/teamhub-test-server";
import type { TeamHubRoomBackgroundTask } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { tenantRoomActivityQueryKey } from "../room-queries";
import {
  BackgroundTasksIndicator,
  BackgroundTasksPill,
  runningFor,
} from "./background-tasks-indicator";

const now = Date.parse("2026-10-28T14:31:00Z");

const tasks: TeamHubRoomBackgroundTask[] = [
  {
    id: "task-1",
    title: "Summarize last week's competitor table",
    requirement: "Find last week's competitor table and write the conclusions.",
    created_at: "2026-10-28T14:05:00Z",
  },
  {
    id: "task-2",
    title: "Draft the launch email to Lena",
    requirement: "Use the November 6 launch date from the recording.",
    created_at: "2026-10-28T14:27:00Z",
  },
];

describe("BackgroundTasksPill", () => {
  it("counts running Tasks and opens a short list of what each one does", () => {
    render(<BackgroundTasksPill now={now} tasks={tasks} />);
    const pill = screen.getByRole("button", {
      name: "2 tasks running in the background",
    });
    expect(pill).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("region", { name: "Background tasks" }),
    ).toBeNull();

    fireEvent.click(pill);
    const list = screen.getByRole("region", { name: "Background tasks" });
    expect(pill).toHaveAttribute("aria-expanded", "true");
    expect(
      within(list).getByText("Summarize last week's competitor table"),
    ).toBeVisible();
    expect(
      within(list).getByText(
        "Use the November 6 launch date from the recording.",
      ),
    ).toBeVisible();
    expect(within(list).getByText("26 min")).toBeVisible();
    expect(within(list).getByText("4 min")).toBeVisible();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("region", { name: "Background tasks" }),
    ).toBeNull();
    fireEvent.click(pill);
    fireEvent.pointerDown(document.body);
    expect(
      screen.queryByRole("region", { name: "Background tasks" }),
    ).toBeNull();
  });

  it("closes on an outside click without activating what is under the panel", () => {
    render(<BackgroundTasksPill now={now} tasks={tasks} />);
    const pill = screen.getByRole("button", {
      name: "2 tasks running in the background",
    });
    fireEvent.click(pill);
    expect(
      screen.getByRole("region", { name: "Background tasks" }),
    ).toBeVisible();

    // A control that sits under the pointer when the person clicks blank space.
    const under = document.createElement("button");
    const onUnder = vi.fn();
    under.addEventListener("click", onUnder);
    document.body.append(under);
    try {
      fireEvent.pointerDown(under, { button: 0, pointerId: 1 });
      fireEvent.click(under, { pointerId: 1 });
      expect(
        screen.queryByRole("region", { name: "Background tasks" }),
      ).toBeNull();
      // The dismissal swallows the paired click, so the control never fires.
      expect(onUnder).not.toHaveBeenCalled();
    } finally {
      under.remove();
    }
  });

  it("says one task in the singular", () => {
    render(<BackgroundTasksPill now={now} tasks={tasks.slice(0, 1)} />);
    expect(
      screen.getByRole("button", { name: "1 task running in the background" }),
    ).toBeVisible();
  });

  it("shifts upward above the status dock only when dockVisible is set", () => {
    const { container, rerender } = render(
      <BackgroundTasksPill now={now} tasks={tasks} />,
    );
    expect(container.firstElementChild).toHaveClass("bottom-2");
    expect(container.firstElementChild).not.toHaveClass("bottom-10");

    rerender(<BackgroundTasksPill dockVisible now={now} tasks={tasks} />);
    expect(container.firstElementChild).toHaveClass("bottom-10");
    expect(container.firstElementChild).not.toHaveClass("bottom-2");
  });
});

describe("BackgroundTasksIndicator", () => {
  function renderIndicator(
    items: TeamHubRoomBackgroundTask[],
    dockVisible?: boolean,
  ) {
    const { client, server } = createTestTeamHubRuntime();
    let current = items;
    const list = vi.fn(() => ({ items: current }));
    const cancel = vi.fn(({ params }: TestRouteRequest) => {
      current = current.filter((task) => task.id !== params.taskId);
      return { task_id: params.taskId, status: "canceled" };
    });
    server.on("GET", "/v0/rooms/{roomId}/background-tasks", list);
    server.on(
      "POST",
      "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel",
      cancel,
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <BackgroundTasksIndicator
          client={client}
          dockVisible={dockVisible}
          roomId="room-1"
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );
    return { cancel, list, queryClient, ...view };
  }

  it("shows nothing when no background Task runs", async () => {
    const { container, list } = renderIndicator([]);
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ params: { roomId: "room-1" } }),
      ),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("floats the pill while Tasks run", async () => {
    renderIndicator(tasks);
    expect(
      await screen.findByRole("button", {
        name: "2 tasks running in the background",
      }),
    ).toBeVisible();
  });

  it("cancels one Task and drops it from the list while invalidating room activity", async () => {
    const { cancel, queryClient } = renderIndicator(tasks);
    const activityKey = tenantRoomActivityQueryKey("tenant-1");
    queryClient.setQueryData(activityKey, {
      failed_room_ids: [],
      running_room_ids: ["room-1"],
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "2 tasks running in the background",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Cancel Draft the launch email to Lena",
      }),
    );
    await waitFor(() =>
      expect(cancel).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { roomId: "room-1", taskId: "task-2" },
        }),
      ),
    );
    expect(
      await screen.findByRole("button", {
        name: "1 task running in the background",
      }),
    ).toBeVisible();
    expect(queryClient.getQueryState(activityKey)?.isInvalidated).toBe(true);
  });

  it("re-fetches room activity after an overlapping initial fetch settles on cancel", async () => {
    const { cancel, queryClient } = renderIndicator(tasks.slice(0, 1));
    const activityKey = tenantRoomActivityQueryKey("tenant-1");
    let resolveInitialFetch!: (value: {
      failed_room_ids: string[];
      running_room_ids: string[];
    }) => void;
    const readActivity = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{
            failed_room_ids: string[];
            running_room_ids: string[];
          }>((resolve) => {
            resolveInitialFetch = resolve;
          }),
      )
      .mockResolvedValue({ failed_room_ids: [], running_room_ids: [] });
    const stop = new QueryObserver(queryClient, {
      queryFn: readActivity,
      queryKey: activityKey,
      staleTime: 2_000,
    }).subscribe(() => undefined);
    try {
      await waitFor(() => expect(readActivity).toHaveBeenCalledTimes(1));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "1 task running in the background",
        }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "Cancel Summarize last week's competitor table",
        }),
      );
      await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      // Cancellation must not block on the slow room-activity read.
      await waitFor(() =>
        expect(
          screen.queryByRole("button", {
            name: "1 task running in the background",
          }),
        ).toBeNull(),
      );
      resolveInitialFetch({
        failed_room_ids: [],
        running_room_ids: ["room-1"],
      });
      await waitFor(() => expect(readActivity).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(queryClient.getQueryData(activityKey)).toEqual({
          failed_room_ids: [],
          running_room_ids: [],
        }),
      );
    } finally {
      stop();
    }
  });

  it("forwards dockVisible to offset the floating pill", async () => {
    const { container } = renderIndicator(tasks, true);
    await screen.findByRole("button", {
      name: "2 tasks running in the background",
    });
    expect(container.querySelector(".bottom-10")).not.toBeNull();
    expect(container.querySelector(".bottom-2")).toBeNull();
  });

  it("renders pre-fetched tasks without issuing a duplicate list query", async () => {
    const { client, server } = createTestTeamHubRuntime();
    const list = vi.fn(() => ({ items: [] }));
    server.on("GET", "/v0/rooms/{roomId}/background-tasks", list);
    const { container } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <BackgroundTasksIndicator
          client={client}
          dockVisible
          roomId="room-1"
          tasks={tasks}
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("button", { name: "2 tasks running in the background" }),
    ).toBeVisible();
    expect(container.querySelector(".bottom-10")).not.toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
});

describe("runningFor", () => {
  it("uses the coarsest unit that fits", () => {
    expect(runningFor("2026-10-28T14:30:30Z", now, translate)).toBe("just now");
    expect(runningFor("2026-10-28T12:00:00Z", now, translate)).toBe("2 h");
    expect(runningFor("2026-10-25T14:31:00Z", now, translate)).toBe("3 d");
  });
});
