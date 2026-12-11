import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTeamHubApi } from "@/features/teamhub/teamhub-api";
import { fetchDouble } from "@/features/teamhub/teamhub-client-test-support";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { DecisionCard, type DecisionMessageCard } from "./decision-card";

type Card = DecisionMessageCard;
interface Entry {
  id: string;
  state: string;
  prompt: string;
  relaunch_required: boolean;
}
const card: Card = {
  card_type: "personal_notice",
  intent: "decision_requested",
  version: 1,
  decision_id: "permission-1",
  kind: "computer_permission",
  status: "pending",
  title: "System permission needed on your Mac",
  computer_permission: {
    computer_id: "computer-mac",
    subject: "linger",
    permissions: ["screen_recording", "accessibility"],
    reason: "Take a screenshot of the report",
  },
  decision_owner: { id: "alice", display_name: "Alice", kind: "human" },
  requester: { id: "writer", display_name: "Writer", kind: "agent" },
};
const permissionsPath =
  "/v0/tenants/tenant_one/local-computers/computer-mac/permissions";

function entry(id: string, state: string, options: Partial<Entry> = {}): Entry {
  return {
    id,
    state,
    prompt: "available",
    relaunch_required: false,
    ...options,
  };
}
function status(...permissions: Entry[]) {
  return {
    platform: "darwin",
    host: "desktop",
    subjects: [{ subject: "linger", permissions }],
  };
}

function desktopOn(computerId: string, act?: (step: unknown) => unknown) {
  (window as { lingerDesktop?: unknown }).lingerDesktop = {
    ...(act ? { permissions: { act } } : {}),
    computer: {
      enroll: vi.fn(),
      getStatus: vi.fn().mockResolvedValue({
        activeOperations: 0,
        bridge: "connected",
        computerId,
        runtime: "running",
      }),
      onStatus: vi.fn(() => () => undefined),
    },
  };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

function setup({
  actorId = "alice",
  live = status(
    entry("screen_recording", "not_determined"),
    entry("accessibility", "denied"),
  ),
  liveError,
  next = card,
}: {
  actorId?: string;
  live?: ReturnType<typeof status>;
  liveError?: { status: number; code: string; message: string };
  next?: Card;
} = {}) {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const api = createTeamHubApi({
    baseUrl: new URL("https://teamhub.test/"),
    fetchRequest: fetchDouble(async (url, init) => {
      const path = new URL(url).pathname;
      const method = init?.method ?? "GET";
      if (path !== permissionsPath) throw new Error(path);
      requests.push({
        method,
        path,
        ...(typeof init?.body === "string"
          ? { body: JSON.parse(init.body) as unknown }
          : {}),
      });
      return liveError
        ? Response.json(
            {
              error: {
                code: liveError.code,
                message: liveError.message,
                request_id: "request-1",
              },
            },
            { status: liveError.status },
          )
        : Response.json(live);
    }),
    onAuthenticationRequired: vi.fn(),
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider
        runtime={
          {
            client: { api },
          } as never
        }
      >
        <DecisionCard
          card={next}
          currentActorId={actorId}
          messageId="message-1"
          onDecision={vi.fn()}
          roomId="room-1"
          tenantId="tenant_one"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { requests };
}

describe("Computer permission card", () => {
  it("shows the owner on that Mac one card and one step per permission", async () => {
    desktopOn("computer-mac");
    const { requests } = setup();
    const group = await screen.findByRole("group", {
      name: "System permission requested",
    });
    const screenCard = within(group).getByRole("region", {
      name: "Screen Recording",
    });
    const accessCard = within(group).getByRole("region", {
      name: "Accessibility",
    });
    expect(
      within(screenCard).getByRole("heading", {
        level: 3,
        name: "Screen Recording",
      }),
    ).toBeVisible();
    expect(
      within(screenCard).getByText("Let Linger see your screen"),
    ).toBeVisible();
    expect(
      within(accessCard).getByText("Let Linger control your computer"),
    ).toBeVisible();
    expect(
      screen.queryByText("System permission needed on your Mac"),
    ).not.toBeInTheDocument();
    expect(document.querySelector(".card-prompt")).toBeNull();
    const allow = await within(screenCard).findByRole("button", {
      name: "Allow",
    });
    expect(allow).toHaveClass("w-full", "bg-secondary");
    fireEvent.click(allow);
    // One step runs at a time; the next button returns once it answered.
    const settings = screen.getByRole("button", { name: "Open Settings" });
    await waitFor(() => expect(settings).toBeEnabled());
    fireEvent.click(settings);
    await waitFor(() =>
      expect(requests.filter(({ method }) => method === "POST")).toEqual([
        {
          method: "POST",
          path: permissionsPath,
          body: {
            action: "prompt",
            subject: "linger",
            permission: "screen_recording",
          },
        },
        {
          method: "POST",
          path: permissionsPath,
          body: {
            action: "open_settings",
            subject: "linger",
            permission: "accessibility",
          },
        },
      ]),
    );
    expect(
      screen.queryByRole("button", { name: "Don't allow" }),
    ).not.toBeInTheDocument();
  });

  it("offers a relaunch and marks granted permissions", async () => {
    desktopOn("computer-mac");
    const { requests } = setup({
      live: status(
        entry("screen_recording", "denied", { relaunch_required: true }),
        entry("accessibility", "granted"),
      ),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Relaunch Linger" }),
    );
    expect(screen.getByText("Allowed")).toBeVisible();
    await waitFor(() =>
      expect(requests.at(-1)).toEqual({
        method: "POST",
        path: permissionsPath,
        body: { action: "relaunch", subject: "linger" },
      }),
    );
  });

  it("offers a CuaDriver relaunch after opening its settings pane", async () => {
    desktopOn("computer-mac");
    const { requests } = setup({
      next: {
        ...card,
        computer_permission: {
          ...card.computer_permission!,
          subject: "computer_use",
        },
      },
      live: {
        platform: "darwin",
        host: "desktop",
        subjects: [
          {
            subject: "computer_use",
            permissions: [
              entry("screen_recording", "denied"),
              entry("accessibility", "granted"),
            ],
          },
        ],
      },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Settings" }),
    );
    // System Settings lists the app as CuaDriver, so the card names it.
    expect(screen.getByText("Let CuaDriver see your screen")).toBeVisible();
    await waitFor(() =>
      expect(requests.at(-1)).toEqual({
        method: "POST",
        path: permissionsPath,
        body: {
          action: "open_settings",
          subject: "computer_use",
          permission: "screen_recording",
        },
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Relaunch CuaDriver" }),
    );
    await waitFor(() =>
      expect(requests.at(-1)).toEqual({
        method: "POST",
        path: permissionsPath,
        body: { action: "relaunch", subject: "computer_use" },
      }),
    );
    // If the relaunch did not pick up a grant, the owner can reopen the pane.
    expect(
      await screen.findByRole("button", { name: "Open Settings" }),
    ).toBeVisible();
  });

  it("opens Settings when the Mac can only open the pane", async () => {
    desktopOn("computer-mac");
    setup({
      live: status(
        entry("screen_recording", "unknown", { prompt: "settings_only" }),
        entry("accessibility", "granted"),
      ),
    });
    expect(
      await screen.findByRole("button", { name: "Open Settings" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Allow" }),
    ).not.toBeInTheDocument();
  });

  it("takes the desktop app's own steps over IPC", async () => {
    const act = vi.fn().mockResolvedValue(undefined);
    desktopOn("computer-mac", act);
    const { requests } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(act).toHaveBeenCalledWith({
        action: "prompt",
        subject: "linger",
        permission: "screen_recording",
      }),
    );
    expect(requests.filter(({ method }) => method === "POST")).toEqual([]);
  });

  it("sends CuaDriver's prompt to the daemon even in the desktop app", async () => {
    const act = vi.fn().mockResolvedValue(undefined);
    desktopOn("computer-mac", act);
    const { requests } = setup({
      next: {
        ...card,
        computer_permission: {
          computer_id: "computer-mac",
          subject: "computer_use",
          permissions: ["accessibility"],
        },
      },
      live: {
        platform: "darwin",
        host: "desktop",
        subjects: [
          {
            subject: "computer_use",
            permissions: [entry("accessibility", "not_determined")],
          },
        ],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(requests.filter(({ method }) => method === "POST")).toEqual([
        {
          method: "POST",
          path: permissionsPath,
          body: {
            action: "prompt",
            subject: "computer_use",
            permission: "accessibility",
          },
        },
      ]),
    );
    expect(act).not.toHaveBeenCalled();
  });

  it("lets the owner act from a browser", async () => {
    const { requests } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(requests.filter(({ method }) => method === "POST")).toEqual([
        {
          method: "POST",
          path: permissionsPath,
          body: {
            action: "prompt",
            subject: "linger",
            permission: "screen_recording",
          },
        },
      ]),
    );
  });

  it("sends the owner to that Mac while it is offline", async () => {
    setup({
      liveError: {
        status: 503,
        code: "LOCAL_COMPUTER_OFFLINE",
        message: "Local Computer is offline",
      },
    });
    expect(
      await screen.findByText(
        "Open Linger on that Mac to grant these permissions.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Allow" }),
    ).not.toBeInTheDocument();
  });

  it("gives other members no buttons", async () => {
    desktopOn("computer-mac");
    const { requests } = setup({ actorId: "bob" });
    expect(await screen.findByText("Let Linger see your screen")).toBeVisible();
    expect(screen.queryByText(/Waiting for Alice/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(requests).toEqual([]);
  });

  it.each([
    [
      { status: "answered", answer: { decision: "granted" } },
      "Allowed",
      "text-app-success",
    ],
    [
      {
        status: "denied",
        answer: { decision: "deny" },
        decided_by: card.decision_owner,
      },
      "Declined",
      "text-app-muted",
    ],
    [{ status: "expired" }, "Expired", "text-app-muted"],
  ] as const)(
    "puts a done line in place of each card's step for %j",
    async (settled, done, tone) => {
      desktopOn("computer-mac");
      const { requests } = setup({ next: { ...card, ...settled } });
      const lines = await screen.findAllByText(done);
      expect(lines).toHaveLength(2);
      for (const line of lines) expect(line).toHaveClass(tone);
      expect(
        screen.getByRole("heading", { level: 3, name: "Screen Recording" }),
      ).toBeVisible();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(requests).toEqual([]);
    },
  );
});
