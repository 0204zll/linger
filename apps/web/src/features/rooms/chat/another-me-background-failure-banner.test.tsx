import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { anotherMeQueryKey } from "../room-queries";

import { AnotherMeBackgroundFailureBanner } from "./another-me-background-failure-banner";
import {
  clearAllChatNoticeDismissals,
  clearDismissedBackgroundFailure,
} from "./chat-notice-dismissal";

interface AnotherMe {
  agent_actor_id?: string;
  room_id?: string;
  background_failure?: { consecutive_failures: number; reason: string };
}

function renderBanner(
  initial: AnotherMe,
  roomId = "room-another-me",
  runtimeType?: TeamHubLocalRuntimeType,
) {
  const { client, server } = createTestTeamHubRuntime();
  let current = initial;
  const read = vi.fn(() => current);
  server.on("GET", "/v0/tenants/{tenantId}/another-me", read);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const rendered = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <AnotherMeBackgroundFailureBanner
          client={client}
          roomId={roomId}
          runtimeType={runtimeType}
          tenantId="tenant-1"
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return {
    read,
    unmount: rendered.unmount,
    /** What TeamHub answers next, refetched as an another-me hint would. */
    answer: async (next: AnotherMe) => {
      current = next;
      await queryClient.invalidateQueries({
        queryKey: anotherMeQueryKey("tenant-1"),
      });
    },
  };
}

async function openIndicator(labelMatch: RegExp) {
  const trigger = await screen.findByRole("button", { name: labelMatch });
  fireEvent.pointerEnter(trigger);
  return trigger;
}

const chat = { agent_actor_id: "actor-another-me", room_id: "room-another-me" };

describe("Another Me background failure banner", () => {
  afterEach(() => {
    clearAllChatNoticeDismissals();
  });

  it("shows nothing while TeamHub reports fewer than three failures", async () => {
    const { read } = renderBanner(chat);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows a collapsed indicator that reveals the named runtime reason and settings link on hover", async () => {
    const { answer } = renderBanner(
      {
        ...chat,
        background_failure: {
          consecutive_failures: 3,
          reason: "runtime_incompatible",
        },
      },
      "room-another-me",
      "codex",
    );
    await openIndicator(/Codex needs an update/);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki, Memory and daily reports aren't updating: Codex needs an update, or its model isn't available.",
    );
    expect(
      screen.getByRole("link", { name: "Open Settings › Computers" }),
    ).toHaveAttribute("href", "/t/tenant-1/settings/computers");
    expect(
      screen.getByRole("button", { name: "Dismiss background failure notice" }),
    ).toHaveAttribute("data-voice-close");

    await answer({
      ...chat,
      background_failure: {
        consecutive_failures: 4,
        reason: "runtime_auth_required",
      },
    });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Wiki, Memory and daily reports aren't updating: sign in to Codex again.",
      ),
    );

    await answer(chat);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("can be dismissed for the current reason and reappears on a different reason or a new streak", async () => {
    const first = renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 5,
        reason: "runtime_incompatible",
      },
    });
    await openIndicator(/Settings › Computers/);
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss background failure notice" }),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();

    // Increasing counts under the same reason stay dismissed, including across remounts.
    await first.answer({
      ...chat,
      background_failure: {
        consecutive_failures: 6,
        reason: "runtime_incompatible",
      },
    });
    await waitFor(() => expect(first.read).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button")).toBeNull();
    first.unmount();

    const remounted = renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 6,
        reason: "runtime_incompatible",
      },
    });
    await waitFor(() => expect(remounted.read).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();

    // A different failure reason surfaces immediately.
    await remounted.answer({
      ...chat,
      background_failure: {
        consecutive_failures: 7,
        reason: "runtime_auth_required",
      },
    });
    await openIndicator(/check sign-in status/i);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki, Memory and daily reports aren't updating: check sign-in status in Settings › Computers.",
    );

    // Dismissing, clearing the streak (as RoomShell does), and hitting a new streak shows the indicator again.
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss background failure notice" }),
    );
    expect(screen.queryByRole("button")).toBeNull();
    clearDismissedBackgroundFailure("tenant-1", "room-another-me");
    await remounted.answer(chat);
    await waitFor(() => expect(remounted.read).toHaveBeenCalledTimes(3));
    await remounted.answer({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_auth_required",
      },
    });
    await openIndicator(/check sign-in status/i);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki, Memory and daily reports aren't updating: check sign-in status in Settings › Computers.",
    );
  });

  it("reappears at count 3 when the streak clears while unmounted and restarts", async () => {
    const first = renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_unavailable",
      },
    });
    await openIndicator(/check your computer/i);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Dismiss background failure notice",
      }),
    );
    expect(screen.queryByRole("button")).toBeNull();
    first.unmount();

    // RoomShell observes the cleared streak while the Human is in another Room.
    clearDismissedBackgroundFailure("tenant-1", "room-another-me");

    renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_unavailable",
      },
    });
    await openIndicator(/check your computer/i);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki, Memory and daily reports aren't updating",
    );
  });

  it("explains an unknown or unrecognized reason without any error text", async () => {
    const { answer } = renderBanner({
      ...chat,
      background_failure: { consecutive_failures: 5, reason: "unknown" },
    });
    const unknown = "Wiki, Memory and daily reports aren't updating right now.";
    await openIndicator(/aren't updating right now/);
    expect(screen.getByRole("alert")).toHaveTextContent(unknown);

    await answer({
      ...chat,
      background_failure: { consecutive_failures: 5, reason: "future_reason" },
    });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(unknown),
    );
  });

  it("stays out of every other Room", async () => {
    const { read } = renderBanner(
      {
        ...chat,
        background_failure: { consecutive_failures: 3, reason: "unknown" },
      },
      "room-1",
    );
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("persists dismissal in sessionStorage across reloads until cleared on sign-out", async () => {
    const first = renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_auth_required",
      },
    });
    await openIndicator(/check sign-in status/i);
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss background failure notice" }),
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      window.sessionStorage.getItem(
        "linger.chat.dismissed:backgroundFailure:tenant-1:room-another-me",
      ),
    ).toBe("runtime_auth_required");
    first.unmount();

    const reloaded = renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_auth_required",
      },
    });
    await waitFor(() => expect(reloaded.read).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();
    reloaded.unmount();

    clearAllChatNoticeDismissals();
    renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_auth_required",
      },
    });
    await openIndicator(/check sign-in status/i);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("pins the popover open when clicking after hovering instead of closing it", async () => {
    renderBanner({
      ...chat,
      background_failure: {
        consecutive_failures: 3,
        reason: "runtime_auth_required",
      },
    });
    const trigger = await screen.findByRole("button", {
      name: /check sign-in status/i,
    });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.pointerUp(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
