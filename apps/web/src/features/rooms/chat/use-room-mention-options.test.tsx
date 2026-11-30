import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubRoomMemberPage,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useRoomMentionOptions } from "./use-room-mention-options";

afterEach(() => {
  cleanup();
});

const tenantId = "tenant-northstar";

const jenny: TeamHubActorRef = {
  display_name: "Jenny Bin",
  id: "actor-jenny",
  kind: "human",
  tenant_id: tenantId,
};

const maya: TeamHubActorRef = {
  display_name: "Maya Chen",
  id: "actor-maya",
  kind: "human",
  tenant_id: tenantId,
};

const cloudAgent: TeamHubActorRef = {
  display_name: "Cloud Bot",
  id: "actor-cloud",
  kind: "agent",
  tenant_id: tenantId,
};

const readyLocalAgent: TeamHubActorRef = {
  display_name: "Ready Local",
  id: "actor-local-ready",
  kind: "agent",
  tenant_id: tenantId,
};

const offlineLocalAgent: TeamHubActorRef = {
  display_name: "Offline Local",
  id: "actor-local-offline",
  kind: "agent",
  tenant_id: tenantId,
};

const missingDirectoryAgent: TeamHubActorRef = {
  display_name: "Missing Agent",
  id: "actor-missing",
  kind: "agent",
  tenant_id: tenantId,
};

function makeMembers(actors: TeamHubActorRef[]): TeamHubRoomMemberPage {
  return {
    items: actors.map((actor) => ({
      actor,
      added_by: jenny,
      joined_at: "2026-11-11T10:00:00Z",
      role: "member",
      room_id: "room-all",
      updated_at: "2026-11-11T10:00:00Z",
    })),
    page: { has_more: false },
  };
}

function setupMentionRuntime() {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.tenantAgents[0]!;
  const makeAgent = (
    actor: TeamHubActorRef,
    placementType: "cloud" | "local",
  ): TeamHubTenantAgent => ({
    ...template,
    actor: {
      ...template.actor,
      ...actor,
    },
    agent_management_id: `management-${actor.id}`,
    runtime: {
      ...template.runtime,
      placement:
        placementType === "local"
          ? {
              computer_id: "computer-jenny-mac",
              runtime_type: "codex",
              type: "local",
              workspace_grant_id: "grant-linger-workspace",
            }
          : undefined,
    },
  });
  const agents = [
    makeAgent(cloudAgent, "cloud"),
    makeAgent(readyLocalAgent, "local"),
    makeAgent(offlineLocalAgent, "local"),
  ];
  const availability: TeamHubTenantAgentAvailabilitySnapshot[] = [
    {
      actor_id: readyLocalAgent.id,
      availability: { active_task_count: 0, label: "Online", status: "online" },
      local_runtime_status: {
        computer_id: "computer-jenny-mac",
        computer_status: "online",
        display_name: "Jenny's Mac",
        runtime_type: "codex",
        status: "ready",
      },
    },
    {
      actor_id: offlineLocalAgent.id,
      availability: {
        active_task_count: 0,
        label: "Offline",
        status: "offline",
      },
      local_runtime_status: {
        computer_id: "computer-jenny-mac",
        computer_status: "offline",
        display_name: "Jenny's Mac",
        runtime_type: "codex",
        status: "unknown",
      },
    },
  ];
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: agents,
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agent-availability", () => ({
    items: availability,
    page: { has_more: false },
  }));
  return runtime;
}

describe("useRoomMentionOptions", () => {
  it("excludes currentActorId while keeping other humans and ready agents in order and blocking unready or missing agents", async () => {
    const runtime = setupMentionRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const members = makeMembers([
      jenny,
      readyLocalAgent,
      offlineLocalAgent,
      maya,
      missingDirectoryAgent,
      cloudAgent,
    ]);

    const { result, unmount } = renderHook(
      () =>
        useRoomMentionOptions({
          client: runtime.client,
          currentActorId: jenny.id,
          members,
          tenantId,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.agentDirectory.isSuccess).toBe(true);
      expect(result.current.agentAvailability.isSuccess).toBe(true);
    });

    expect(result.current.mentionOptions.map((actor) => actor.id)).toEqual([
      readyLocalAgent.id,
      maya.id,
      cloudAgent.id,
    ]);

    unmount();
    queryClient.clear();
  });

  it("retains all human members when currentActorId is omitted", async () => {
    const runtime = setupMentionRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const members = makeMembers([jenny, maya, cloudAgent, offlineLocalAgent]);

    const { result, unmount } = renderHook(
      () =>
        useRoomMentionOptions({
          client: runtime.client,
          members,
          tenantId,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.agentDirectory.isSuccess).toBe(true);
      expect(result.current.agentAvailability.isSuccess).toBe(true);
    });

    expect(result.current.mentionOptions.map((actor) => actor.id)).toEqual([
      jenny.id,
      maya.id,
      cloudAgent.id,
    ]);

    unmount();
    queryClient.clear();
  });
});
