import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  TaskConversationDialog,
  TaskConversationRun,
} from "./task-conversation-dialog";

const active: TeamHubRunStatus = {
  agent: { id: "agent-codex", display_name: "Codex", kind: "agent" },
  created_at: "2026-10-09T09:00:00Z",
  updated_at: "2026-10-09T09:00:00Z",
  id: "status-a",
  run_id: "run-a",
  room_id: "room-all",
  revision: 1,
  status: "active",
  replied: false,
};
const completed = { ...active, status: "completed" as const };
type RunProps = ComponentProps<typeof TaskConversationRun>;

function setup(
  initial: Partial<RunProps> = {},
  configure?: (runtime: ReturnType<typeof createTestTeamHubRuntime>) => void,
) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
    },
  });
  const subscribe = vi.spyOn(runtime.runStatuses, "subscribe");
  let text = "First native entry";
  const read = vi.fn(() => ({
    status: "available",
    provider_kind: "codex",
    has_native_turn: true,
    truncated: false,
    records: [
      {
        ordinal: 0,
        category: "message",
        role: "assistant",
        native_type: "response_item.message",
        native_record: { payload: { text } },
        redacted_fields: [],
      },
    ],
  }));
  runtime.server.on("GET", "/v0/rooms/{roomId}/runs/{runId}/activities", read);
  configure?.(runtime);
  const props = {
    tenantId: "tenant-a",
    roomId: active.room_id,
    runStatus: active,
    onSelectMessage: vi.fn(),
    ...initial,
  };
  const view = render(<TaskConversationRun {...props} />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
  return {
    read,
    queryClient,
    subscribe,
    runtime,
    unmount: view.unmount,
    update: (next: Partial<RunProps>) =>
      view.rerender(<TaskConversationRun {...props} {...next} />),
    publish: (next: string) => {
      text = next;
    },
  };
}

function tick(ms: number) {
  return act(() => vi.advanceTimersByTimeAsync(ms));
}

describe("Task conversation native history", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("reads quiet native progress every three seconds and keeps the polling deadline across presentation changes", async () => {
    const intervals = vi.spyOn(window, "setInterval");
    const { update, publish, read, subscribe, queryClient } = setup();
    await tick(1);
    expect(screen.getByText("First native entry")).toBeVisible();
    publish("Quiet progress");
    await tick(1_999);
    const timerCount = intervals.mock.calls.length;
    update({
      messages: [],
      runStatus: {
        ...active,
        agent: { ...active.agent, display_name: "Renamed" },
      },
    });
    expect(intervals.mock.calls).toHaveLength(timerCount);
    await tick(999);
    expect(read).toHaveBeenCalledTimes(1);
    await tick(2);
    expect(screen.getByText("Quiet progress")).toBeVisible();
    publish("Revised progress");
    update({ runStatus: { ...active, revision: 8 } });
    await tick(1);
    expect(screen.getByText("Revised progress")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(3);
    expect(
      queryClient
        .getQueryCache()
        .findAll({
          queryKey: ["teamhub", "tenant-a", "rooms", active.room_id, "runs"],
        })
        .map((query) => query.queryKey),
    ).toEqual([
      [
        "teamhub",
        "tenant-a",
        "rooms",
        active.room_id,
        "runs",
        active.id,
        "activities",
      ],
    ]);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("coalesces revisions during a pending read into one follow-up on the same historical Run", async () => {
    const { read, runtime, update } = setup({ runStatus: completed });
    await tick(1);
    let finish: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const reads = vi.fn(async () => {
      await pending;
      return read();
    });
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/activities",
      reads,
    );
    for (const revision of [2, 3, 4]) {
      update({ runStatus: { ...completed, revision } });
      await tick(1);
    }
    expect(reads).toHaveBeenCalledTimes(1);
    finish();
    await tick(1);
    await tick(1);
    expect(reads).toHaveBeenCalledTimes(2);
    await tick(9_000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("aborts an in-flight native read when its Run unmounts", async () => {
    const { unmount, runtime, update } = setup();
    await tick(1);
    const aborted = vi.fn();
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/activities",
      ({ request }) =>
        new Promise<void>((resolve) => {
          request.signal.addEventListener(
            "abort",
            () => {
              aborted();
              resolve();
            },
            { once: true },
          );
        }),
    );
    update({ runStatus: { ...active, revision: 2 } });
    await tick(1);
    unmount();
    expect(aborted).toHaveBeenCalledOnce();
  });

  it.each(["active", "paused"] as const)(
    "refreshes a closing %s Run immediately and once after the last writes flush",
    async (state) => {
      const timeouts = vi.spyOn(window, "setTimeout");
      const { update, read, publish } = setup();
      await tick(1);
      if (state === "paused") {
        update({
          execution: {
            status: "waiting_for_approval",
          } as RunProps["execution"],
        });
        expect(screen.getByText("Paused")).toBeVisible();
        expect(screen.queryByRole("img", { name: "Agent working" })).toBeNull();
        await tick(6_000);
        expect(read).toHaveBeenCalledTimes(1);
      }
      publish("Terminal transcript");
      update({ runStatus: { ...completed, revision: 2 } });
      await tick(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Terminal transcript")).toBeVisible();
      publish("Late tool result");
      await tick(999);
      update({ runStatus: { ...completed, revision: 2 }, messages: [] });
      expect(
        timeouts.mock.calls.filter(([, delay]) => delay === 2_000),
      ).toHaveLength(1);
      await tick(999);
      expect(read).toHaveBeenCalledTimes(2);
      await tick(2);
      expect(screen.getByText("Late tool result")).toBeVisible();
      await tick(9_000);
      expect(read).toHaveBeenCalledTimes(3);
    },
  );

  it("opens historical Runs without starting a poll or a terminal refresh timer", async () => {
    const timeouts = vi.spyOn(window, "setTimeout");
    const intervals = vi.spyOn(window, "setInterval");
    const { read, update } = setup({ runStatus: completed });
    await tick(1);
    update({ runStatus: { ...completed, id: "history-b", run_id: "run-b" } });
    await tick(12_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(
      timeouts.mock.calls.filter(([, delay]) => delay === 2_000),
    ).toHaveLength(0);
    expect(
      intervals.mock.calls.filter(([, delay]) => delay === 3_000),
    ).toHaveLength(0);
  });

  it.each(["unmount", "room", "run status", "run"] as const)(
    "clears the terminal timer exactly once on %s",
    async (change) => {
      const timeouts = vi.spyOn(window, "setTimeout");
      const clear = vi.spyOn(window, "clearTimeout");
      const { read, update, unmount } = setup();
      await tick(1);
      update({ runStatus: completed });
      await tick(1);
      const index = timeouts.mock.calls.findIndex(
        ([, delay]) => delay === 2_000,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const timer = timeouts.mock.results[index]!.value;
      if (change === "unmount") unmount();
      else
        update({
          roomId: change === "room" ? "room-b" : active.room_id,
          runStatus: {
            ...completed,
            id: change === "run status" ? "status-b" : active.id,
            run_id: change === "run" ? "run-b" : active.run_id,
          },
        });
      await tick(1);
      expect(read).toHaveBeenCalledTimes(change === "unmount" ? 2 : 3);
      const count = read.mock.calls.length;
      await tick(6_000);
      expect(read).toHaveBeenCalledTimes(count);
      expect(clear.mock.calls.filter(([id]) => id === timer)).toHaveLength(1);
      expect(
        timeouts.mock.calls.filter(([, delay]) => delay === 2_000),
      ).toHaveLength(1);
    },
  );

  it("shows live yielded status even when native trajectory records already exist", async () => {
    setup({}, (runtime) => {
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        () => ({
          has_more: false,
          published_through_ordinal: "2",
          items: [
            {
              event_ordinal: "1",
              segment_id: "run-a",
              event: { type: "status.changed", status: "working" },
            },
            {
              event_ordinal: "2",
              segment_id: "run-a",
              event: {
                type: "status.changed",
                status: "queued",
                stage: "yielded",
                queue_ahead: 2,
              },
            },
          ],
        }),
      );
    });
    await tick(1);
    expect(screen.getByText("First native entry")).toBeVisible();
    expect(screen.getByTestId("task-run-header-status")).toHaveTextContent(
      "Queued · 2 ahead",
    );
    expect(screen.queryByRole("img", { name: "Agent working" })).toBeNull();
    // Only the single middle run-header status is rendered (no duplicate bottom notice).
    expect(screen.queryByTestId("task-live-status-notice")).toBeNull();
    expect(screen.getAllByText("Queued · 2 ahead")).toHaveLength(1);
  });

  it("keeps an unconfirmed native message delivery as a command when yielded instead of marking it delivered", async () => {
    setup({}, (runtime) => {
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/activities",
        () => ({
          status: "available",
          provider_kind: "codex",
          has_native_turn: true,
          truncated: false,
          records: [
            {
              ordinal: 0,
              category: "tool_call",
              role: "assistant",
              native_type: "response_item.function_call",
              tool_name: "exec_command",
              native_record: {
                payload: {
                  call_id: "call-msg-1",
                  name: "exec_command",
                  arguments: JSON.stringify({
                    cmd: 'teamhub message send --content "Done sending"',
                  }),
                },
              },
              redacted_fields: [],
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        () => ({
          has_more: false,
          published_through_ordinal: "2",
          items: [
            {
              event_ordinal: "1",
              segment_id: "run-a",
              event: { type: "status.changed", status: "working" },
            },
            {
              event_ordinal: "2",
              segment_id: "run-a",
              event: {
                type: "status.changed",
                status: "queued",
                stage: "yielded",
                queue_ahead: 1,
              },
            },
          ],
        }),
      );
    });
    await tick(1);
    expect(screen.getByTestId("task-run-header-status")).toHaveTextContent(
      "Queued · 1 ahead",
    );
    // Unconfirmed message delivery stays rendered as a command, never as delivered message output.
    expect(
      screen.getByText('Ran teamhub message send --content "Done sending"'),
    ).toBeVisible();
    expect(screen.queryByText("Done sending")).toBeNull();
  });

  it("keeps unconfirmed native message deliveries unsettled on approval pause and terminal stop", async () => {
    const { update } = setup({}, (runtime) => {
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/activities",
        () => ({
          status: "available",
          provider_kind: "codex",
          has_native_turn: true,
          truncated: false,
          records: [
            {
              ordinal: 0,
              category: "tool_call",
              role: "assistant",
              native_type: "response_item.function_call",
              tool_name: "exec_command",
              native_record: {
                payload: {
                  call_id: "call-msg-1",
                  name: "exec_command",
                  arguments: JSON.stringify({
                    cmd: 'teamhub message send --content "Done sending"',
                  }),
                },
              },
              redacted_fields: [],
            },
          ],
        }),
      );
    });
    await tick(1);
    expect(
      screen.getByText('Ran teamhub message send --content "Done sending"'),
    ).toBeVisible();
    update({
      execution: {
        status: "waiting_for_approval",
      } as RunProps["execution"],
    });
    expect(
      screen.getByText('Ran teamhub message send --content "Done sending"'),
    ).toBeVisible();
    expect(screen.queryByText("Done sending")).toBeNull();
    update({
      execution: { status: "idle" } as RunProps["execution"],
      runStatus: completed,
    });
    expect(
      screen.getByText('Ran teamhub message send --content "Done sending"'),
    ).toBeVisible();
    expect(screen.queryByText("Done sending")).toBeNull();
  });

  it("retries presentation refetch once an overlapping stale fetch completes behind a fresher summary", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;
    const eventFetch = vi.fn(async ({ query }) => {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
        return {
          has_more: false,
          published_through_ordinal: "1",
          items: [
            {
              event_ordinal: "1",
              segment_id: "run-a",
              event: { type: "status.changed", status: "working" },
            },
          ],
        };
      }
      const tailItems = [
        {
          event_ordinal: "2",
          segment_id: "run-a",
          event: { type: "status.changed", status: "working" },
        },
        {
          event_ordinal: "3",
          segment_id: "run-a",
          event: {
            type: "status.changed",
            status: "queued",
            stage: "yielded",
            queue_ahead: 4,
          },
        },
      ];
      return {
        has_more: false,
        published_through_ordinal: "3",
        items:
          query.get("after") === "1"
            ? tailItems
            : [
                {
                  event_ordinal: "1",
                  segment_id: "run-a",
                  event: { type: "status.changed", status: "working" },
                },
                ...tailItems,
              ],
      };
    });
    const { update } = setup(
      { runStatus: { ...active, revision: 2 } },
      (runtime) => {
        runtime.server.on(
          "GET",
          "/v0/rooms/{roomId}/runs/{runId}/activities",
          () => ({
            status: "unavailable",
            provider_kind: "codex",
            has_native_turn: false,
            truncated: false,
            records: [],
          }),
        );
        runtime.server.on(
          "GET",
          "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
          eventFetch,
        );
      },
    );

    // Read #1 starts on mount at revision 2 and stays in flight.
    await tick(1);
    expect(eventFetch).toHaveBeenCalledTimes(1);

    // Fresher summary (ordinal 3, queue_ahead 1) arrives while read #1 is still in flight.
    update({
      runStatus: { ...active, revision: 2 },
      backgroundTask: {
        id: "task-1",
        title: "Work",
        requirement: "Do work",
        created_at: "2026-10-09T09:00:00Z",
        status: "yielded",
        active_run_id: "run-a",
        event_ordinal: "3",
        queue_ahead: 1,
      },
    });
    await tick(1);
    expect(eventFetch).toHaveBeenCalledTimes(1);

    releaseFirst();
    await tick(200);
    expect(eventFetch).toHaveBeenCalledTimes(2);
    // Queue count 4 comes exclusively from the newly fetched ordinal-3 event (not summary's 1),
    // and renders once in the run header without duplicating a bottom notice.
    expect(screen.getByTestId("task-run-header-status")).toHaveTextContent(
      "Queued · 4 ahead",
    );
    expect(screen.getAllByText("Queued · 4 ahead")).toHaveLength(1);
  });

  it("stops working indicators when cached events already contain a terminal stopped event", async () => {
    setup({}, (runtime) => {
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/activities",
        () => ({
          status: "unavailable",
          provider_kind: "codex",
          has_native_turn: false,
          truncated: false,
          records: [],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        () => ({
          has_more: false,
          published_through_ordinal: "2",
          items: [
            {
              event_ordinal: "1",
              segment_id: "run-a",
              event: { type: "status.changed", status: "working" },
            },
            {
              event_ordinal: "2",
              segment_id: "run-a",
              event: {
                type: "status.changed",
                status: "stopped",
                outcome: "completed",
              },
            },
          ],
        }),
      );
    });
    await tick(1);
    expect(screen.queryByRole("img", { name: "Agent working" })).toBeNull();
    expect(screen.queryByText("Working")).toBeNull();
  });

  it("suppresses the shimmering Working timer while yielded", async () => {
    setup({}, (runtime) => {
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/activities",
        () => ({
          status: "unavailable",
          provider_kind: "codex",
          has_native_turn: false,
          truncated: false,
          records: [],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        () => ({
          has_more: false,
          published_through_ordinal: "2",
          items: [
            {
              event_ordinal: "1",
              segment_id: "run-a",
              event: { type: "status.changed", status: "working" },
            },
            {
              event_ordinal: "2",
              segment_id: "run-a",
              event: {
                type: "status.changed",
                status: "queued",
                stage: "yielded",
                queue_ahead: 1,
              },
            },
          ],
        }),
      );
    });
    await tick(1);
    expect(screen.getByTestId("task-run-header-status")).toHaveTextContent(
      "Queued · 1 ahead",
    );
    expect(screen.queryByTestId("activity-elapsed-bar")).toBeNull();
  });

  it("shows pending status in TaskConversationDialog before the first run starts", async () => {
    vi.useRealTimers();
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    runtime.server.on("GET", "/v0/work-items/{workItemId}", () => ({
      id: "task-pending",
      tenant_id: "tenant-a",
      number: 42,
      kind: "task",
      title: "Generate report",
      description: "Build the weekly summary.",
      referenced_actors: [],
      priority: "medium",
      state: "in_progress",
      version: 1,
      created_by: {
        id: "actor-1",
        tenant_id: "tenant-a",
        kind: "human",
        display_name: "Alice",
      },
      updated_by: {
        id: "actor-1",
        tenant_id: "tenant-a",
        kind: "human",
        display_name: "Alice",
      },
      assignees: [],
      explicit_access_grants: [],
      work_room_id: "room-work",
      created_at: "2026-10-09T09:00:00Z",
      updated_at: "2026-10-09T09:00:00Z",
    }));
    runtime.server.on("GET", "/v0/tasks/{taskId}/execution", () => ({
      task_id: "task-pending",
      generation: 1,
      status: "running",
      execution_revision: 1,
      desired_control: "run",
      control_revision: 0,
      control_settled_revision: 0,
      run_spec: {
        schema_version: 1,
        result_agent_actor_id: "agent-codex",
        attempt_policy: {
          policy_version: 1,
          timeout_seconds: 60,
          max_retries: 0,
          retry_on_agent_failure: false,
          retry_on_timeout: false,
        },
      },
      execution_updated_at: "2026-10-09T09:00:00Z",
    }));
    runtime.server.on("GET", "/v0/tasks/{taskId}/conversation", () => ({
      inputs: [],
      cards: [],
    }));
    vi.spyOn(runtime.client.workItems, "listActivities").mockResolvedValue({
      work_room_id: "room-work",
      active_items: [],
      history_items: [],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TaskConversationDialog
              backgroundTask={{
                id: "task-pending",
                title: "Generate report",
                requirement: "Build the weekly summary.",
                created_at: "2026-10-09T09:00:00Z",
                status: "pending",
              }}
              onClose={vi.fn()}
              originRoomId="room-origin"
              taskId="task-pending"
              tenantId="tenant-a"
              title="Generate report"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const notice = await screen.findByTestId("task-live-status-notice");
    expect(notice).toHaveAttribute("data-task-status", "pending");
    expect(notice).toHaveTextContent("Queued");
    // Only the single middle notice renders (no duplicate title pill).
    expect(screen.getAllByText("Queued")).toHaveLength(1);
  });

  it("does not duplicate Needs approval when execution is unavailable and summary is waiting_for_approval", async () => {
    vi.useRealTimers();
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    runtime.server.on("GET", "/v0/work-items/{workItemId}", () => ({
      id: "task-approval",
      tenant_id: "tenant-a",
      number: 43,
      kind: "task",
      title: "Approve deployment",
      description: "Wait for operator confirmation.",
      referenced_actors: [],
      priority: "medium",
      state: "in_progress",
      version: 1,
      created_by: {
        id: "actor-1",
        tenant_id: "tenant-a",
        kind: "human",
        display_name: "Alice",
      },
      updated_by: {
        id: "actor-1",
        tenant_id: "tenant-a",
        kind: "human",
        display_name: "Alice",
      },
      assignees: [],
      explicit_access_grants: [],
      work_room_id: "room-work",
      created_at: "2026-10-09T09:00:00Z",
      updated_at: "2026-10-09T09:00:00Z",
    }));
    runtime.server.on("GET", "/v0/tasks/{taskId}/execution", () => {
      throw new Error("execution temporarily unavailable");
    });
    runtime.server.on("GET", "/v0/tasks/{taskId}/conversation", () => ({
      inputs: [
        {
          id: "input-1",
          body: "Wait for operator confirmation.",
          source: "user",
          created_at: "2026-10-09T09:00:00Z",
          author: {
            id: "actor-1",
            display_name: "Alice",
            kind: "human",
          },
        },
      ],
      cards: [],
    }));
    vi.spyOn(runtime.client.workItems, "listActivities").mockResolvedValue({
      work_room_id: "room-work",
      active_items: [],
      history_items: [],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TaskConversationDialog
              backgroundTask={{
                id: "task-approval",
                title: "Approve deployment",
                requirement: "Wait for operator confirmation.",
                created_at: "2026-10-09T09:00:00Z",
                status: "waiting_for_approval",
              }}
              onClose={vi.fn()}
              originRoomId="room-origin"
              taskId="task-approval"
              tenantId="tenant-a"
              title="Approve deployment"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Wait for operator confirmation."),
    ).toBeVisible();
    expect(screen.getByText("Needs approval")).toBeVisible();
    expect(screen.queryByTestId("task-live-status-notice")).toBeNull();
    expect(screen.getAllByText("Needs approval")).toHaveLength(1);
  });

  it("keeps RuntimeActivityPath active when a fresher summary is still running", async () => {
    const { update, runtime } = setup(
      {
        backgroundTask: {
          id: "task-1",
          title: "Investigate timeout",
          requirement: "Inspect logs.",
          created_at: "2026-10-09T09:00:00Z",
          status: "running",
          active_run_id: "run-a",
          event_ordinal: "3",
          activity_kind: "command",
        },
      },
      (rt) => {
        rt.server.on(
          "GET",
          "/v0/rooms/{roomId}/runs/{runId}/activities",
          () => ({
            status: "unavailable",
            provider_kind: "codex",
            has_native_turn: false,
            truncated: false,
            records: [],
          }),
        );
        rt.server.on(
          "GET",
          "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
          ({ query }) => {
            const after = query.get("after");
            if (after === "2") {
              // Keep cached events behind the fresher running summary ordinal.
              return {
                has_more: false,
                published_through_ordinal: "2",
                items: [],
              };
            }
            return {
              has_more: false,
              published_through_ordinal: "2",
              items: [
                {
                  event_ordinal: "1",
                  segment_id: "run-a",
                  event: {
                    type: "plan.updated",
                    steps: [{ content: "Inspect logs", status: "in_progress" }],
                  },
                },
                {
                  event_ordinal: "2",
                  segment_id: "run-a",
                  event: {
                    type: "activity.started",
                    activity_id: "cmd-1",
                    kind: "command",
                    title: "pytest",
                  },
                },
              ],
            };
          },
        );
      },
    );

    await tick(1);
    expect(screen.queryByText(/Unconfirmed/)).toBeNull();
    expect(screen.queryByTestId("task-live-status-notice")).toBeNull();
    expect(screen.getByTestId("activity-elapsed-bar")).toBeVisible();

    // Even when events.data.items is still empty while a fresher running summary
    // arrives at ordinal 1, emptyLiveStatus stays visible instead of blank.
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
      () => ({
        has_more: false,
        published_through_ordinal: "0",
        items: [],
      }),
    );
    update({
      runStatus: { ...active, id: "run-b", run_id: "run-b", revision: 1 },
      backgroundTask: {
        id: "task-1",
        title: "Investigate timeout",
        requirement: "Inspect logs.",
        created_at: "2026-10-09T09:00:00Z",
        status: "running",
        active_run_id: "run-b",
        event_ordinal: "1",
        activity_kind: "command",
      },
    });
    await tick(1);
    expect(screen.getByText("Running command")).toBeVisible();
    expect(screen.queryByTestId("task-live-status-notice")).toBeNull();
  });
});
