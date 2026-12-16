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
import { tenantRoomActivityQueryKey } from "../room-queries";
import {
  BackgroundTasksIndicator,
  BackgroundTasksPill,
} from "./background-tasks-indicator";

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
  it("counts running Tasks and opens a compact list without elapsed timestamps", () => {
    render(<BackgroundTasksPill tasks={tasks} />);
    const pill = screen.getByRole("button", {
      name: "2 tasks",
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
    expect(
      within(list).queryByText(/^(just now|\d+\s*(min|h|d))$/i),
    ).toBeNull();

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
    render(<BackgroundTasksPill tasks={tasks} />);
    const pill = screen.getByRole("button", {
      name: "2 tasks",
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
    render(<BackgroundTasksPill tasks={tasks.slice(0, 1)} />);
    expect(screen.getByRole("button", { name: "1 task" })).toBeVisible();
  });

  it("shifts upward above the status dock only when dockVisible is set", () => {
    const { container, rerender } = render(
      <BackgroundTasksPill tasks={tasks} />,
    );
    expect(container.firstElementChild).toHaveClass("bottom-2");
    expect(container.firstElementChild).not.toHaveClass("bottom-10");

    rerender(<BackgroundTasksPill dockVisible tasks={tasks} />);
    expect(container.firstElementChild).toHaveClass("bottom-10");
    expect(container.firstElementChild).not.toHaveClass("bottom-2");
  });

  it("shows queued, loading, and running states in compact two-line rows with no blue status line", () => {
    const queuedTask: TeamHubRoomBackgroundTask = {
      ...tasks[0]!,
      status: "queued",
      queue_ahead: 2,
    };
    const { rerender } = render(<BackgroundTasksPill tasks={[queuedTask]} />);
    const queuedPill = screen.getByRole("button", {
      name: "1 task",
    });
    expect(queuedPill).toHaveAttribute("data-pill-indicator", "clock");
    expect(queuedPill).toHaveAccessibleDescription("Queued");
    expect(queuedPill.querySelector(".animate-spin")).toBeNull();
    fireEvent.click(queuedPill);
    const list = screen.getByRole("region", { name: "Background tasks" });
    expect(within(list).getByText("Queued · 2 ahead")).toBeVisible();
    expect(within(list).queryByText(queuedTask.requirement)).toBeNull();
    const openQueuedButton = within(list).getByRole("button", {
      name: `Open task ${queuedTask.title}`,
    });
    expect(openQueuedButton).toHaveAccessibleDescription("Queued · 2 ahead");

    // Preempted/yielded tasks collapse into the unified Queued state for users.
    const yieldedTask: TeamHubRoomBackgroundTask = {
      ...tasks[1]!,
      status: "yielded",
      queue_ahead: 1,
    };
    rerender(<BackgroundTasksPill tasks={[yieldedTask]} />);
    const yieldedPill = screen.getByRole("button", { name: "1 task" });
    expect(yieldedPill).toBeVisible();
    expect(yieldedPill).toHaveAttribute("data-pill-indicator", "clock");
    expect(yieldedPill).toHaveAccessibleDescription("Queued");
    const yieldedList = screen.getByRole("region", {
      name: "Background tasks",
    });
    expect(within(yieldedList).getByText("Queued · 1 ahead")).toBeVisible();
    expect(within(yieldedList).queryByText(yieldedTask.requirement)).toBeNull();

    // Loading local model surfaces as the dedicated waiting corner case.
    const loadingTask: TeamHubRoomBackgroundTask = {
      ...tasks[1]!,
      status: "loading_local_model",
    };
    rerender(<BackgroundTasksPill tasks={[loadingTask]} />);
    const loadingPill = screen.getByRole("button", { name: "1 task" });
    expect(loadingPill).toHaveAttribute("data-pill-indicator", "clock");
    expect(loadingPill).toHaveAccessibleDescription("Loading local model…");
    const loadingList = screen.getByRole("region", {
      name: "Background tasks",
    });
    expect(within(loadingList).getByText("Loading local model…")).toBeVisible();
    expect(within(loadingList).queryByText(loadingTask.requirement)).toBeNull();

    const mixedTasks: TeamHubRoomBackgroundTask[] = [
      { ...tasks[0]!, status: "running", activity_kind: "command" },
      { ...tasks[1]!, status: "queued", queue_ahead: 2 },
    ];
    rerender(<BackgroundTasksPill tasks={mixedTasks} />);
    const mixedPill = screen.getByRole("button", {
      name: "2 tasks",
    });
    expect(mixedPill).toHaveAttribute("data-pill-indicator", "spinner");
    expect(mixedPill).toHaveAccessibleDescription("Running");
    const spinner = mixedPill.querySelector(".animate-spin");
    expect(spinner).not.toBeNull();
    expect(spinner?.className).not.toContain("app-link");
    const mixedList = screen.getByRole("region", { name: "Background tasks" });
    // Running row stays two lines (title + requirement) with neutral dot and accessible description.
    const runningRow = within(mixedList).getByRole("button", {
      name: `Open task ${tasks[0]!.title}`,
    });
    expect(runningRow).toHaveAccessibleDescription(
      `Running. ${tasks[0]!.requirement}`,
    );
    expect(runningRow.innerHTML).not.toContain("app-link");
    expect(within(runningRow).getByText(tasks[0]!.requirement)).toBeVisible();
    expect(within(runningRow).queryByText("Running command")).toBeNull();
    // Queued row stays two lines (title + soft warning status) and hides requirement.
    const queuedRow = within(mixedList).getByRole("button", {
      name: `Open task ${tasks[1]!.title}`,
    });
    const queuedLabel = within(queuedRow).getByText("Queued · 2 ahead");
    expect(queuedLabel).toBeVisible();
    expect(queuedLabel.className).toContain("text-app-warning");
    expect(within(queuedRow).queryByText(tasks[1]!.requirement)).toBeNull();
    expect(mixedList.className).toContain("max-h-");
    expect(within(mixedList).getByRole("list").className).toContain(
      "overflow-y-auto",
    );

    // Running row with empty or whitespace-only requirement falls back to muted Running on line 2.
    rerender(
      <BackgroundTasksPill
        tasks={[
          {
            ...tasks[0]!,
            requirement: "   ",
            status: "running",
          },
        ]}
      />,
    );
    const emptyReqList = screen.getByRole("region", {
      name: "Background tasks",
    });
    const emptyReqRow = within(emptyReqList).getByRole("button", {
      name: `Open task ${tasks[0]!.title}`,
    });
    expect(emptyReqRow).toHaveAccessibleDescription("Running");
    const visibleFallback = within(emptyReqRow)
      .getAllByText("Running")
      .find((el) => !el.className.includes("sr-only"));
    expect(visibleFallback).toBeVisible();
    expect(visibleFallback?.className).toContain("text-app-muted");
    expect(visibleFallback?.className).not.toContain("app-link");

    rerender(
      <BackgroundTasksPill
        tasks={[
          {
            ...tasks[0]!,
            status: "running",
            activity_phase: "prefilling_context",
          },
        ]}
      />,
    );
    const prefillingPill = screen.getByRole("button", {
      name: "1 task",
    });
    expect(prefillingPill).toBeVisible();
    expect(prefillingPill).toHaveAttribute("data-pill-indicator", "spinner");
    const prefillingList = screen.getByRole("region", {
      name: "Background tasks",
    });
    expect(
      within(prefillingList).getByText(tasks[0]!.requirement),
    ).toBeVisible();
    expect(
      within(prefillingList).queryByText("Prefilling your context"),
    ).toBeNull();

    rerender(
      <BackgroundTasksPill
        tasks={[{ ...tasks[0]!, status: "waiting_for_approval" }]}
      />,
    );
    const approvalPill = screen.getByRole("button", {
      name: "1 task",
    });
    expect(approvalPill).toHaveAttribute("data-pill-indicator", "approval");
    expect(approvalPill).toHaveAccessibleDescription("Needs approval");
    expect(approvalPill.querySelector(".animate-spin")).toBeNull();
    const approvalList = screen.getByRole("region", {
      name: "Background tasks",
    });
    expect(within(approvalList).getByText("Needs approval")).toBeVisible();
    expect(within(approvalList).queryByText(tasks[0]!.requirement)).toBeNull();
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
        name: "2 tasks",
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
        name: "2 tasks",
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
        name: "1 task",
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
          name: "1 task",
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
            name: "1 task",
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
      name: "2 tasks",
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
    expect(screen.getByRole("button", { name: "2 tasks" })).toBeVisible();
    expect(container.querySelector(".bottom-10")).not.toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
});
