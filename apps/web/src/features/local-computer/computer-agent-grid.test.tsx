import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ComputerAgentGrid } from "./computer-agent-grid";

const deletePath = "/v0/tenants/{tenantId}/agents/{agentId}";

afterEach(cleanup);

function setup() {
  const runtime = createTestTeamHubRuntime();
  const [codex, lev8] = runtime.seed.tenantAgents as TeamHubTenantAgent[];
  const ada: TeamHubTenantAgent = {
    ...codex!,
    actor: { ...codex!.actor, display_name: "Ada", id: "actor-ada" },
  };
  const agents = [codex!, ada, lev8!];
  const tenantId = runtime.seed.tenant.id;
  const view = (items: TeamHubTenantAgent[]) => (
    <ComputerAgentGrid
      agents={items}
      onOpenAgent={vi.fn()}
      tenantId={tenantId}
    />
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(view(agents), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
  const deleted = () =>
    runtime.server
      .requestsTo("DELETE", deletePath)
      .map((request) => new URL(request.url).pathname.split("/").pop());
  return { agents, deleted, result, runtime, view };
}

it("removes one Agent from its tile menu", async () => {
  const { deleted, runtime } = setup();
  runtime.server.on(
    "DELETE",
    deletePath,
    () => new Response(null, { status: 204 }),
  );

  fireEvent.click(await screen.findByRole("button", { name: "Codex actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Codex?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove Agent" }));

  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(deleted()).toEqual(["actor-codex"]);
});

it("retries only the Agents that failed, counts already-gone Agents as removed, and skips Agents the viewer cannot remove", async () => {
  const { deleted, runtime } = setup();
  let adaAttempts = 0;
  runtime.server.on("DELETE", deletePath, ({ params }) => {
    // Codex was already removed elsewhere; Ada is blocked once.
    if (params.agentId === "actor-codex")
      return teamHubErrorResponse(404, "AGENT_NOT_FOUND");
    adaAttempts += 1;
    return adaAttempts === 1
      ? teamHubErrorResponse(409, "PENDING_CARD_DECISION")
      : new Response(null, { status: 204 });
  });

  fireEvent.click(await screen.findByRole("button", { name: "Select" }));
  // Another member's Agent cannot be picked.
  expect(screen.getByRole("button", { name: /Lev8 GTM$/u })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /Ada$/u }));
  fireEvent.click(screen.getByRole("button", { name: /Codex$/u }));
  expect(screen.getByText("2 selected")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));

  const dialog = screen.getByRole("dialog", { name: "Remove 2 Agents?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove Agent" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "1 Agent could not be removed. Try again.",
  );
  expect(deleted().sort()).toEqual(["actor-ada", "actor-codex"]);

  // The retry sends only Ada, and succeeds.
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove Agent" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(deleted().slice(2)).toEqual(["actor-ada"]);
  expect(screen.getByRole("button", { name: "Select" })).toBeVisible();
});

it("drops Agents that leave the list from the selection", async () => {
  const { agents, result, view } = setup();

  fireEvent.click(await screen.findByRole("button", { name: "Select" }));
  fireEvent.click(screen.getByRole("button", { name: /Ada$/u }));
  expect(screen.getByText("1 selected")).toBeVisible();

  result.rerender(
    view(agents.filter((agent) => agent.actor.id !== "actor-ada")),
  );
  expect(screen.getByText("0 selected")).toBeVisible();
  expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
});

it("keeps a failed single removal out of the selection", async () => {
  const { runtime } = setup();
  runtime.server.on("DELETE", deletePath, () =>
    teamHubErrorResponse(409, "PENDING_CARD_DECISION"),
  );

  fireEvent.click(await screen.findByRole("button", { name: "Codex actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Codex?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove Agent" }));
  expect(await within(dialog).findByRole("alert")).toBeVisible();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByRole("button", { name: "Select" }));
  expect(screen.getByText("0 selected")).toBeVisible();
  expect(screen.getByRole("button", { name: /Codex$/u })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});
