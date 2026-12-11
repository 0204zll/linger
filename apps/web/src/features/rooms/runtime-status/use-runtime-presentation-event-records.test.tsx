import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRunStatusList,
  TeamHubRuntimePresentationEventPage,
} from "@/features/teamhub/teamhub-types";

import {
  roomRunStatusesQueryKey,
  roomRuntimePresentationEventsQueryKey,
} from "../room-queries";

import { useRoomRuntimePresentations } from "./use-room-runtime-presentations";
import { useRuntimePresentationEventRecords } from "./use-runtime-presentation-event-records";

describe("Runtime presentation event records", () => {
  it("loads a completed Run Status's events after Strict Mode replays effects", async () => {
    const runtime = createTestTeamHubRuntime();
    const page: TeamHubRuntimePresentationEventPage = {
      has_more: false,
      items: [
        {
          event: {
            status: "thinking",
            title: "Plan the reply",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "segment-1",
        },
      ],
      published_through_ordinal: "1",
    };
    runtime.server.on("GET", EVENTS_PATH, () => page);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const { result } = renderHook(
      () =>
        useRuntimePresentationEventRecords({
          runStatusId: "run-status-completed",
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.items).toEqual(page.items);
    expect(result.current.error).toBeNull();
  });

  it("reloads events when Strict Mode aborts the first in-flight fetch", async () => {
    const runtime = createTestTeamHubRuntime();
    const page: TeamHubRuntimePresentationEventPage = {
      has_more: false,
      items: [
        {
          event: {
            status: "thinking",
            title: "Plan the reply",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "segment-1",
        },
      ],
      published_through_ordinal: "1",
    };
    let release!: (value: TeamHubRuntimePresentationEventPage) => void;
    const listRoomRuntimePresentationEvents = vi.fn(
      () =>
        new Promise<TeamHubRuntimePresentationEventPage>((resolve) => {
          release = resolve;
        }),
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const { result } = renderHook(
      () =>
        useRuntimePresentationEventRecords({
          runStatusId: "run-status-completed",
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalled(),
    );
    release(page);
    await waitFor(() => expect(result.current.items).toEqual(page.items));
    expect(result.current.pending).toBe(false);
  });
});

const EVENTS_PATH =
  "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events";

const runEvents: TeamHubRuntimePresentationEventPage = {
  has_more: false,
  published_through_ordinal: "1",
  items: [
    {
      event_ordinal: "1",
      segment_id: "current-segment",
      event: {
        type: "status.changed",
        status: "thinking",
        title: "Current run activity",
      },
    },
  ],
};
const runStatusQuery: TeamHubRunStatus = {
  id: "current-run-status",
  run_id: "current-run",
  room_id: "room-1",
  agent: { id: "agent-1", kind: "agent", display_name: "Codex" },
  status: "active",
  replied: false,
  revision: 1,
  created_at: "2026-10-20T00:00:00Z",
  updated_at: "2026-10-20T00:00:00Z",
};
function runWrapper(
  listRunStatuses: () => Promise<TeamHubRunStatusList>,
  liveRunStatuses?: TeamHubRunStatus[],
) {
  const fixture = createTestTeamHubRuntime();
  const listEvents = vi.fn<TestRouteHandler>(() => runEvents);
  fixture.server.on("GET", EVENTS_PATH, listEvents);
  const runtime = {
    ...fixture,
    client: {
      ...fixture.client,
      listRoomRuntimePresentationRuns: listRunStatuses,
    },
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>
  );
  if (liveRunStatuses) {
    queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
      livePublishers: 1,
      items: liveRunStatuses,
    });
  }
  const subscribe = vi.spyOn(runtime.runStatuses, "subscribe");
  return {
    wrapper,
    listEvents,
    listCollection: vi.spyOn(runtime.client, "listRoomRunStatuses"),
    queryClient,
    subscribe,
    events: fixture.events,
  };
}
const runInput = {
  runStatusId: "previous-run-status",
  runId: "current-run",
  actorId: "agent-1",
  roomId: "room-1",
  tenantId: "tenant-1",
};

describe("following a new live Run", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const nextRun: TeamHubRunStatus = {
    ...runStatusQuery,
    id: "next-status",
    run_id: "next-run",
    created_at: "2026-10-20T00:01:00Z",
  };
  const completed: TeamHubRunStatus = {
    ...runStatusQuery,
    status: "completed",
  };

  function renderFollowing(initial = [runStatusQuery]) {
    const lookup = vi.fn().mockResolvedValue({ items: [runStatusQuery] });
    const { wrapper, queryClient, listCollection, subscribe } = runWrapper(
      lookup,
      initial,
    );
    const onFollowLiveRun = vi.fn();
    const initialProps: Parameters<
      typeof useRuntimePresentationEventRecords
    >[0] = {
      ...runInput,
      runStatusId: runStatusQuery.id,
    };
    const view = renderHook(
      (props) =>
        useRuntimePresentationEventRecords({ ...props, onFollowLiveRun }),
      { wrapper, initialProps },
    );
    async function publish(...items: TeamHubRunStatus[]) {
      await act(async () => {
        queryClient.setQueryData(
          roomRunStatusesQueryKey("tenant-1", "room-1"),
          { livePublishers: 1, items },
        );
        await vi.advanceTimersByTimeAsync(1);
      });
    }
    return {
      ...view,
      listCollection,
      lookup,
      onFollowLiveRun,
      publish,
      queryClient,
      subscribe,
    };
  }

  it.each([
    ["completes", completed],
    ["replies", { ...runStatusQuery, replied: true }],
  ] as const)(
    "keeps a queued Run waiting until the viewed Run %s",
    async (_, settled) => {
      const { listCollection, lookup, onFollowLiveRun, publish, subscribe } =
        renderFollowing();
      const queued = { ...nextRun, queued: true };
      await publish(runStatusQuery, queued);
      expect(onFollowLiveRun).not.toHaveBeenCalled();

      await publish(settled, queued);
      await publish(settled, { ...queued, queued: false, revision: 2 });
      expect(onFollowLiveRun).toHaveBeenCalledExactlyOnceWith({
        runId: nextRun.run_id,
        runStatusId: nextRun.id,
      });
      expect(lookup).not.toHaveBeenCalled();
      expect(listCollection).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
    },
  );

  it("follows an already-queued successor when the pin was opened on a working Run", async () => {
    const queued = { ...nextRun, queued: true };
    const { publish, onFollowLiveRun } = renderFollowing([
      runStatusQuery,
      queued,
    ]);
    await publish(completed, queued);
    expect(onFollowLiveRun).toHaveBeenCalledExactlyOnceWith({
      runId: queued.run_id,
      runStatusId: queued.id,
    });
  });

  it("respects a historical selection made while another Run is already active", async () => {
    const { rerender, onFollowLiveRun, publish } = renderFollowing([
      completed,
      nextRun,
    ]);
    await publish(completed, { ...nextRun, revision: 2 });
    expect(onFollowLiveRun).not.toHaveBeenCalled();

    const newest = {
      ...nextRun,
      id: "newest-status",
      run_id: "newest-run",
      revision: 3,
    };
    await publish(completed, nextRun, newest);
    expect(onFollowLiveRun).toHaveBeenCalledExactlyOnceWith({
      runId: newest.run_id,
      runStatusId: newest.id,
    });
    rerender({ ...runInput, runId: newest.run_id, runStatusId: newest.id });
    const later = {
      ...newest,
      id: "later-status",
      run_id: "later-run",
      revision: 4,
    };
    await publish(completed, newest, later);
    rerender({ ...runInput, runStatusId: completed.id });
    await publish(completed, newest, { ...later, revision: 5 });
    expect(onFollowLiveRun).toHaveBeenCalledOnce();
  });

  it("selects the newest working Run for the Agent in this Room ahead of queued Runs", async () => {
    const { onFollowLiveRun, publish } = renderFollowing([completed]);
    const older = { ...nextRun, created_at: "2026-10-19T23:59:00Z" };
    await publish(completed, older);
    expect(onFollowLiveRun).not.toHaveBeenCalled();
    const unrelated = [
      { ...nextRun, room_id: "other-room" },
      { ...nextRun, agent: { ...nextRun.agent, id: "other-agent" } },
      { ...nextRun, replied: true },
      { ...nextRun, run_id: completed.run_id },
      { ...nextRun, id: completed.id },
    ];
    await publish(completed, ...unrelated);
    expect(onFollowLiveRun).not.toHaveBeenCalled();

    await publish(
      completed,
      nextRun,
      { ...older, id: "earlier-status", run_id: "earlier-run" },
      {
        ...nextRun,
        id: "queued-status",
        run_id: "queued-run",
        queued: true,
        created_at: "2026-10-20T00:02:00Z",
      },
    );
    expect(onFollowLiveRun).toHaveBeenCalledExactlyOnceWith({
      runId: nextRun.run_id,
      runStatusId: nextRun.id,
    });
  });

  it("uses a stopped event to follow when the viewed Run drops from the live collection", async () => {
    const { onFollowLiveRun, publish, queryClient, rerender } =
      renderFollowing();
    rerender({ ...runInput, runId: undefined, runStatusId: runStatusQuery.id });
    await publish(runStatusQuery, nextRun);
    await act(async () => {
      queryClient.setQueryData(
        roomRuntimePresentationEventsQueryKey(
          "tenant-1",
          "room-1",
          runStatusQuery.id,
        ),
        {
          ...runEvents,
          items: [
            {
              ...runEvents.items[0],
              event: {
                type: "status.changed",
                status: "stopped",
                outcome: "completed",
              },
            },
          ],
        },
      );
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(onFollowLiveRun).not.toHaveBeenCalled();
    await publish(nextRun);
    expect(onFollowLiveRun).toHaveBeenCalledExactlyOnceWith({
      runId: nextRun.run_id,
      runStatusId: nextRun.id,
    });
  });
});

it("reads a completed Run Status once when it is absent from the live collection", async () => {
  const listRunStatuses = vi
    .fn()
    .mockResolvedValue({ items: [{ ...runStatusQuery, status: "completed" }] });
  const { wrapper, listEvents } = runWrapper(listRunStatuses);
  const { result, unmount } = renderHook(
    () => useRuntimePresentationEventRecords(runInput),
    { wrapper },
  );
  await waitFor(() => expect(result.current.items).toEqual(runEvents.items));
  expect(listRunStatuses).toHaveBeenCalledOnce();
  expect(listRunStatuses).toHaveBeenCalledWith("room-1", [], "current-run");
  expect(
    listEvents.mock.calls.every(
      ([request]) => request.params.runId === "current-run-status",
    ),
  ).toBe(true);
  unmount();
});

it("keeps the observed live Run Status when an earlier missing Run Status lookup resolves late", async () => {
  let release!: (page: TeamHubRunStatusList) => void;
  const listRunStatuses = vi.fn(
    () =>
      new Promise<TeamHubRunStatusList>((resolve) => {
        release = resolve;
      }),
  );
  const { wrapper, queryClient } = runWrapper(listRunStatuses);
  const { result, unmount } = renderHook(
    () => useRuntimePresentationEventRecords(runInput),
    { wrapper },
  );
  await waitFor(() => expect(listRunStatuses).toHaveBeenCalledOnce());
  await act(() =>
    queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
      livePublishers: 1,
      items: [{ ...runStatusQuery, status: "completed" }],
    }),
  );
  await waitFor(() => expect(result.current.items).toEqual(runEvents.items));
  await act(async () => {
    release({ items: [] });
  });
  await act(() =>
    queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
      livePublishers: 1,
      items: [],
    }),
  );
  await waitFor(() => expect(result.current.pending).toBe(false));
  expect(result.current.items).toEqual(runEvents.items);
  expect(listRunStatuses).toHaveBeenCalledOnce();
  unmount();
});

it("isolates a new Run from late old queries and unrelated Agent Run Statuses", async () => {
  let release!: (page: TeamHubRunStatusList) => void;
  const listRunStatuses = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<TeamHubRunStatusList>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue({
      items: [
        {
          ...runStatusQuery,
          run_id: "next-run",
          agent: { ...runStatusQuery.agent, id: "other-agent" },
        },
      ],
    });
  const { wrapper, listEvents } = runWrapper(listRunStatuses);
  const { result, rerender, unmount } = renderHook(
    ({ runId }) => useRuntimePresentationEventRecords({ ...runInput, runId }),
    { wrapper, initialProps: { runId: "current-run" } },
  );
  await waitFor(() => expect(listRunStatuses).toHaveBeenCalledTimes(1));
  rerender({ runId: "next-run" });
  release({ items: [runStatusQuery] });
  await waitFor(() => expect(result.current.pending).toBe(false));
  expect(result.current.items).toEqual([]);
  expect(listEvents).not.toHaveBeenCalled();
  unmount();
});

it.each([404, 503])(
  "reports Run Status lookup %s without reading the previous reply",
  async (httpStatus) => {
    const failure = new Error(`HTTP ${httpStatus}`);
    const { wrapper, listEvents } = runWrapper(
      vi.fn().mockRejectedValue(failure),
    );
    const { result, unmount } = renderHook(
      () => useRuntimePresentationEventRecords(runInput),
      { wrapper },
    );
    await waitFor(() => expect(result.current.error).toBe(failure));
    expect(result.current.items).toEqual([]);
    expect(listEvents).not.toHaveBeenCalled();
    unmount();
  },
);

describe("Run Status collection synchronization", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    "collection drop",
    "status-only collection drop",
    "stream resync",
  ] as const)(
    "reconciles the pinned Run after a %s and reads its missed stop event",
    async (trigger) => {
      const terminal: TeamHubRunStatus = {
        ...runStatusQuery,
        status: "completed",
        revision: 2,
      };
      const listRunStatuses = vi.fn();
      const live = trigger !== "stream resync";
      if (!live)
        listRunStatuses.mockResolvedValueOnce({ items: [runStatusQuery] });
      listRunStatuses
        .mockRejectedValueOnce(
          new TeamHubTransportError("Connection interrupted"),
        )
        .mockResolvedValue({ items: [terminal] });
      const { wrapper, queryClient, listEvents, subscribe, events } =
        runWrapper(listRunStatuses, live ? [runStatusQuery] : []);
      const stopped: TeamHubRuntimePresentationEventPage["items"][number] = {
        event_ordinal: "2",
        segment_id: "current-segment",
        event: {
          type: "status.changed",
          status: "stopped",
          outcome: "completed",
        },
      };
      let ended = false;
      listEvents.mockImplementation(({ query }) => {
        if (query.get("after") === "0" && !ended) return runEvents;
        return {
          has_more: false,
          published_through_ordinal: ended ? "2" : "1",
          items: ended
            ? query.get("after") === "0"
              ? [...runEvents.items, stopped]
              : [stopped]
            : [],
        };
      });
      const input =
        trigger === "status-only collection drop"
          ? { ...runInput, runStatusId: runStatusQuery.id, runId: undefined }
          : runInput;
      const { result, unmount } = renderHook(
        () => useRuntimePresentationEventRecords(input),
        { wrapper },
      );
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(result.current.runStatus).toEqual(runStatusQuery);
      expect(result.current.items).toEqual(runEvents.items);
      const earlierReads = listRunStatuses.mock.calls.length;

      ended = true;
      act(() => {
        if (live) {
          queryClient.setQueryData(
            roomRunStatusesQueryKey("tenant-1", "room-1"),
            {
              livePublishers: 1,
              items: [
                {
                  ...runStatusQuery,
                  id: "replacement-status",
                  run_id: "replacement-run",
                },
              ],
            },
          );
        } else {
          events.emitSignal({ type: "stream.resync" });
        }
      });
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(listRunStatuses).toHaveBeenCalledTimes(earlierReads + 2);
      expect(listRunStatuses).toHaveBeenLastCalledWith(
        "room-1",
        [],
        "current-run",
      );
      expect(result.current.runStatus).toEqual(terminal);
      expect(result.current.items).toEqual([...runEvents.items, stopped]);
      expect(
        listEvents.mock.calls.every(
          ([request]) => request.params.runId === terminal.id,
        ),
      ).toBe(true);
      act(() => events.emitSignal({ type: "stream.resync" }));
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(listRunStatuses).toHaveBeenCalledTimes(earlierReads + 2);
      expect(subscribe).not.toHaveBeenCalled();
      unmount();
    },
  );

  it.each([403, 404, 503])(
    "does not poll or retry a Run Status lookup rejected with HTTP %s",
    async (status) => {
      const failure = new TeamHubError({
        code: "unavailable",
        message: "rejected",
        status,
      });
      const listRunStatuses = vi.fn().mockRejectedValue(failure);
      const { wrapper, subscribe } = runWrapper(listRunStatuses);
      const { result, rerender, unmount } = renderHook(
        () => useRuntimePresentationEventRecords(runInput),
        { wrapper },
      );
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(result.current.error).toBe(failure);
      rerender();
      await act(() => vi.advanceTimersByTimeAsync(180_000));
      expect(listRunStatuses).toHaveBeenCalledOnce();
      expect(subscribe).not.toHaveBeenCalled();
      unmount();
    },
  );

  it("follows a later live Run Status after the one missing Run Status lookup, without polling", async () => {
    const listRunStatuses = vi.fn().mockResolvedValue({ items: [] });
    const { wrapper, listEvents, queryClient, subscribe } =
      runWrapper(listRunStatuses);
    const { result, unmount } = renderHook(
      () => useRuntimePresentationEventRecords(runInput),
      { wrapper },
    );
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    expect(listRunStatuses).toHaveBeenCalledOnce();
    expect(listEvents).not.toHaveBeenCalled();
    act(() => {
      queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
        livePublishers: 1,
        items: [runStatusQuery],
      });
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.items).toEqual(runEvents.items);
    expect(listRunStatuses).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
    unmount();
  });

  it("shares a page between the conversation and the pin and catches a revision received during the read", async () => {
    const { wrapper, listEvents, queryClient } = runWrapper(vi.fn(), [
      runStatusQuery,
    ]);
    let complete!: (page: typeof runEvents) => void;
    const second = { ...runEvents.items[0]!, event_ordinal: "2" };
    listEvents
      .mockImplementationOnce(
        () =>
          new Promise<typeof runEvents>((resolve) => {
            complete = resolve;
          }),
      )
      .mockImplementation(({ query }) => {
        expect(query.get("after")).toBe("1");
        return {
          items: [second],
          has_more: false,
          published_through_ordinal: "2",
        };
      });
    const statuses = [runStatusQuery];
    const next = [{ ...runStatusQuery, revision: 2 }];
    const { result, rerender } = renderHook(
      ({ runs }) => {
        const room = useRoomRuntimePresentations({
          roomId: "room-1",
          tenantId: "tenant-1",
          runStatuses: runs,
        });
        const pin = useRuntimePresentationEventRecords(runInput);
        return {
          room: room.eventsByRunStatusId[runStatusQuery.id],
          pin: pin.items,
        };
      },
      { wrapper, initialProps: { runs: statuses } },
    );
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(listEvents).toHaveBeenCalledOnce();
    await act(() =>
      queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
        livePublishers: 1,
        items: next,
      }),
    );
    rerender({ runs: next });
    await act(async () => {
      complete(runEvents);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.room).toBe(result.current.pin);
    expect(result.current.room).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(listEvents).toHaveBeenCalledTimes(2);
    expect(result.current.room).toBe(result.current.pin);
    expect(result.current.room).toEqual([...runEvents.items, second]);
  });

  it("reconciles a detached collection and keeps the newer terminal revision when a stale stream attaches", async () => {
    const terminal = {
      ...runStatusQuery,
      revision: 3,
      status: "completed" as const,
    };
    const lookup = vi.fn().mockResolvedValue({ items: [terminal] });
    const { wrapper, queryClient } = runWrapper(lookup);
    const key = roomRunStatusesQueryKey("tenant-1", "room-1");
    queryClient.setQueryData(key, {
      livePublishers: 0,
      items: [runStatusQuery],
    });
    const { result } = renderHook(
      () =>
        useRuntimePresentationEventRecords({
          ...runInput,
          runId: undefined,
          runStatusId: runStatusQuery.id,
        }),
      { wrapper },
    );
    expect(result.current.runStatus).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(lookup).toHaveBeenCalledWith("room-1", [], runStatusQuery.run_id);
    expect(result.current.runStatus).toEqual(terminal);
    await act(() =>
      queryClient.setQueryData(key, {
        livePublishers: 1,
        items: [runStatusQuery],
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.runStatus).toEqual(terminal);
  });

  it("uses the detached pin's Room hints to catch a stop with no conversation open", async () => {
    const lookup = vi
      .fn()
      .mockResolvedValueOnce({ items: [runStatusQuery] })
      .mockResolvedValue({
        items: [{ ...runStatusQuery, status: "completed", revision: 2 }],
      });
    const { wrapper, events, subscribe } = runWrapper(lookup);
    const { result } = renderHook(
      () => useRuntimePresentationEventRecords(runInput),
      { wrapper },
    );
    await act(() => vi.advanceTimersByTimeAsync(200));
    function hint(id: string) {
      act(() =>
        events.emitSignal({
          type: "resource.invalidated",
          hint: { resource: "room", tenant_id: "tenant-1", id },
        }),
      );
    }
    hint("other-room");
    expect(lookup).toHaveBeenCalledOnce();
    hint("room-1");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.runStatus?.status).toBe("completed");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("reuses the live Run Status and syncs newer revisions without recreating its subscription", async () => {
    const listRunStatuses = vi.fn().mockResolvedValue({ items: [] });
    const { wrapper, listEvents, queryClient, subscribe } = runWrapper(
      listRunStatuses,
      [runStatusQuery],
    );
    const nextEvent = {
      ...runEvents.items[0]!,
      event_ordinal: "2",
      event: {
        type: "status.changed" as const,
        status: "thinking" as const,
        title: "Next step",
      },
    };
    listEvents.mockImplementation(({ query }) =>
      query.get("after") === "0"
        ? runEvents
        : {
            has_more: false,
            published_through_ordinal: "2",
            items: [nextEvent],
          },
    );
    const { result, rerender, unmount } = renderHook(
      ({ enabled }) =>
        useRuntimePresentationEventRecords({ ...runInput, enabled }),
      { wrapper, initialProps: { enabled: true } },
    );
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.items).toEqual(runEvents.items);
    const settledCalls = listEvents.mock.calls.length;
    rerender({ enabled: true });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(listEvents).toHaveBeenCalledTimes(settledCalls);
    act(() => {
      queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
        livePublishers: 1,
        items: [{ ...runStatusQuery, revision: 2, status: "completed" }],
      });
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.items).toEqual([...runEvents.items, nextEvent]);
    expect(listRunStatuses).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    act(() => {
      queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
        livePublishers: 1,
        items: [],
      });
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.items).toEqual([...runEvents.items, nextEvent]);
    expect(listRunStatuses).not.toHaveBeenCalled();
    rerender({ enabled: false });
    act(() => {
      queryClient.setQueryData(roomRunStatusesQueryKey("tenant-1", "room-1"), {
        livePublishers: 1,
        items: [{ ...runStatusQuery, revision: 3 }],
      });
    });
    const disabledCalls = listEvents.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(listEvents).toHaveBeenCalledTimes(disabledCalls);
    unmount();
  });
});
