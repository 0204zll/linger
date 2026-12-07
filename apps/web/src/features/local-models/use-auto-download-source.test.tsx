import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { downloadSourceQueryKey } from "./download-source-queries";
import { useAutoDownloadSource } from "./use-auto-download-source";

const tenantId = "tenant-northstar";
const computerId = "computer-jenny-mac";
const secondComputerId = "computer-alex-linux";
const sourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source" as const;

function Probe({
  computerId: targetComputerId = computerId,
  enabled = true,
}: {
  computerId?: string;
  enabled?: boolean;
}) {
  useAutoDownloadSource({
    computerId: targetComputerId,
    enabled,
    tenantId,
  });
  return null;
}

function renderProbe({
  computerId: targetComputerId = computerId,
  enabled = true,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
  runtime = createTestTeamHubRuntime(),
}: {
  computerId?: string;
  enabled?: boolean;
  queryClient?: QueryClient;
  runtime?: ReturnType<typeof createTestTeamHubRuntime>;
} = {}) {
  const result = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <Probe computerId={targetComputerId} enabled={enabled} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, result, runtime };
}

describe("useAutoDownloadSource", () => {
  afterEach(() => {
    cleanup();
  });

  it("resets a legacy manual cn preference back to auto once per computer per session", async () => {
    const runtime = createTestTeamHubRuntime();
    const sentBodies: unknown[] = [];
    runtime.server
      .on("GET", sourcePath, () => ({
        computer_id: computerId,
        effective_region: "cn" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "cn" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", sourcePath, ({ body }) => {
        sentBodies.push(body);
        return {
          computer_id: computerId,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    const { queryClient, result } = renderProbe({ runtime });

    await waitFor(() => {
      expect(sentBodies).toHaveLength(1);
    });
    expect(sentBodies).toEqual([{ preference: "auto" }]);
    expect(
      queryClient.getQueryData(downloadSourceQueryKey(tenantId, computerId)),
    ).toMatchObject({ preference: "auto" });

    // Rerendering and remounting a settled Computer must not trigger another live GET or PUT.
    result.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Probe computerId={computerId} enabled />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    result.unmount();
    renderProbe({ queryClient, runtime });

    await Promise.resolve();
    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(1);
  });

  it("resets a legacy manual global preference back to auto", async () => {
    const runtime = createTestTeamHubRuntime();
    const sentBodies: unknown[] = [];
    runtime.server
      .on("GET", sourcePath, () => ({
        computer_id: computerId,
        effective_region: "global" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "global" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", sourcePath, ({ body }) => {
        sentBodies.push(body);
        return {
          computer_id: computerId,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    renderProbe({ runtime });

    await waitFor(() => {
      expect(sentBodies).toHaveLength(1);
    });
    expect(sentBodies).toEqual([{ preference: "auto" }]);
  });

  it("does not trigger a reset or repeat live GET on remount when preference is already auto", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "probe" as const,
      online: true,
      preference: "auto" as const,
      viewer_is_owner: true,
    }));

    const { queryClient, result } = renderProbe({ runtime });

    await waitFor(() => {
      expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    });
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);

    result.unmount();
    renderProbe({ queryClient, runtime });

    await Promise.resolve();
    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);
  });

  it("does not query or reset when disabled (offline, non-owner, or unavailable)", async () => {
    const runtime = createTestTeamHubRuntime();
    renderProbe({ enabled: false, runtime });

    await Promise.resolve();
    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(0);
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);
  });

  it("refetches immediately on reconnect within 30s without manual invalidation when initial response reports offline", async () => {
    const runtime = createTestTeamHubRuntime();
    const sentBodies: unknown[] = [];
    let online = false;
    runtime.server
      .on("GET", sourcePath, () =>
        online
          ? {
              computer_id: computerId,
              effective_region: "cn" as const,
              env_forced: false,
              method: "user" as const,
              online: true,
              preference: "cn" as const,
              viewer_is_owner: true,
            }
          : {
              computer_id: computerId,
              env_forced: false,
              online: false,
              preference: "auto" as const,
              viewer_is_owner: true,
            },
      )
      .on("PUT", sourcePath, ({ body }) => {
        sentBodies.push(body);
        return {
          computer_id: computerId,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    const { queryClient, result } = renderProbe({ runtime });

    await waitFor(() => {
      expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    });
    expect(sentBodies).toHaveLength(0);

    // Computer goes offline (enabled: false) and reconnects immediately without manual invalidation.
    result.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Probe computerId={computerId} enabled={false} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    online = true;
    result.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Probe computerId={computerId} enabled />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(sentBodies).toEqual([{ preference: "auto" }]);
    });
    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(2);
    expect(
      queryClient.getQueryData(downloadSourceQueryKey(tenantId, computerId)),
    ).toMatchObject({ online: true, preference: "auto" });
  });

  it("refetches immediately on remount within 30s without manual invalidation when initial response reports offline", async () => {
    const runtime = createTestTeamHubRuntime();
    const sentBodies: unknown[] = [];
    let online = false;
    runtime.server
      .on("GET", sourcePath, () =>
        online
          ? {
              computer_id: computerId,
              effective_region: "global" as const,
              env_forced: false,
              method: "user" as const,
              online: true,
              preference: "global" as const,
              viewer_is_owner: true,
            }
          : {
              computer_id: computerId,
              env_forced: false,
              online: false,
              preference: "auto" as const,
              viewer_is_owner: true,
            },
      )
      .on("PUT", sourcePath, ({ body }) => {
        sentBodies.push(body);
        return {
          computer_id: computerId,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    const { queryClient, result } = renderProbe({ runtime });

    await waitFor(() => {
      expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    });
    expect(sentBodies).toHaveLength(0);

    result.unmount();
    online = true;
    renderProbe({ queryClient, runtime });

    await waitFor(() => {
      expect(sentBodies).toEqual([{ preference: "auto" }]);
    });
    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(2);
  });

  it("does not reset when response reports non-owner or env_forced", async () => {
    const nonOwnerRuntime = createTestTeamHubRuntime();
    nonOwnerRuntime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "user" as const,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: false,
    }));
    renderProbe({ runtime: nonOwnerRuntime });
    await waitFor(() => {
      expect(nonOwnerRuntime.server.requestsTo("GET", sourcePath)).toHaveLength(
        1,
      );
    });
    expect(nonOwnerRuntime.server.requestsTo("PUT", sourcePath)).toHaveLength(
      0,
    );

    cleanup();

    const envForcedRuntime = createTestTeamHubRuntime();
    envForcedRuntime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: true,
      method: "env" as const,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    const envForcedRender = renderProbe({ runtime: envForcedRuntime });
    await waitFor(() => {
      expect(
        envForcedRuntime.server.requestsTo("GET", sourcePath),
      ).toHaveLength(1);
    });
    expect(envForcedRuntime.server.requestsTo("PUT", sourcePath)).toHaveLength(
      0,
    );

    envForcedRender.result.unmount();
    renderProbe({
      queryClient: envForcedRender.queryClient,
      runtime: envForcedRuntime,
    });
    await Promise.resolve();
    expect(envForcedRuntime.server.requestsTo("GET", sourcePath)).toHaveLength(
      1,
    );
    expect(envForcedRuntime.server.requestsTo("PUT", sourcePath)).toHaveLength(
      0,
    );
  });

  it("swallows transient PUT failures without looping on refetch or re-querying on remount", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", sourcePath, () => ({
        computer_id: computerId,
        effective_region: "cn" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "cn" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", sourcePath, () =>
        teamHubErrorResponse(
          502,
          "DOWNLOAD_SOURCE_FAILED",
          "The Computer could not change its download source",
        ),
      );

    const { queryClient, result } = renderProbe({ runtime });

    await waitFor(() => {
      expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(1);
    });

    await queryClient.invalidateQueries({
      queryKey: downloadSourceQueryKey(tenantId, computerId),
    });
    await waitFor(() => {
      expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(2);
    });
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(1);

    result.unmount();
    renderProbe({ queryClient, runtime });
    await Promise.resolve();

    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(2);
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(1);
  });

  it("swallows GET failures on older computers cleanly without re-hitting 503 on remount", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", sourcePath, () =>
      teamHubErrorResponse(
        503,
        "DOWNLOAD_SOURCE_UNAVAILABLE",
        "This Computer cannot change its download source",
      ),
    );

    const { queryClient, result } = renderProbe({ runtime });

    await waitFor(() => {
      expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    });
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);

    result.unmount();
    renderProbe({ queryClient, runtime });
    await Promise.resolve();

    expect(runtime.server.requestsTo("GET", sourcePath)).toHaveLength(1);
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);
  });

  it("resets each computer independently when switching computers", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers.push({
      ...template,
      computer_id: secondComputerId,
      display_name: "Alex Linux",
    });
    runtime.server
      .on("GET", sourcePath, ({ params }) => ({
        computer_id: params.computerId!,
        effective_region: "cn" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "cn" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", sourcePath, ({ params }) => ({
        computer_id: params.computerId!,
        env_forced: false,
        online: true,
        preference: "auto" as const,
        viewer_is_owner: true,
      }));

    const { queryClient, result } = renderProbe({ runtime });
    await waitFor(() => {
      expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(1);
    });

    result.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Probe computerId={secondComputerId} enabled />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(2);
    });
    expect(
      runtime.server.requestsTo("PUT", sourcePath).map((req) => req.url),
    ).toEqual([
      expect.stringContaining(`/local-computers/${computerId}/`),
      expect.stringContaining(`/local-computers/${secondComputerId}/`),
    ]);
  });
});
