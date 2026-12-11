import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { TaskConversationRun } from "./task-conversation-dialog";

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

function setup(initial: Partial<RunProps> = {}) {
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
});
