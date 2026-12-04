import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { DownloadSourceControl } from "./download-source-control";

const tenantId = "tenant-northstar";
const computerId = "computer-jenny-mac";
const sourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source" as const;
const redetectPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source/redetect" as const;

function renderControl(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <DownloadSourceControl computerId={computerId} tenantId={tenantId} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return runtime;
}

describe("DownloadSourceControl", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows a mutation error and leaves the selection unchanged", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", sourcePath, () =>
      teamHubErrorResponse(
        502,
        "DOWNLOAD_SOURCE_FAILED",
        "The Computer could not change its download source",
      ),
    );
    renderControl(runtime);
    await screen.findByRole("tab", { name: "ModelScope" });
    fireEvent.click(screen.getByRole("tab", { name: "ModelScope" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The download source could not be changed.",
    );
    expect(screen.getByRole("tab", { name: "Auto" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("shows offline and environment failures", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", sourcePath, () =>
      teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE", "offline"),
    );
    renderControl(runtime);
    await screen.findByRole("tab", { name: "Hugging Face" });
    fireEvent.click(screen.getByRole("tab", { name: "Hugging Face" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This computer is offline.",
    );

    runtime.server.on("PUT", sourcePath, () =>
      teamHubErrorResponse(409, "DOWNLOAD_SOURCE_ENV_FORCED", "forced"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "ModelScope" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "SIMPLEX_REGION overrides this setting.",
    );
  });

  it("shows a network failure when redetect never gets a response", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", redetectPath, () => {
      throw new Error("socket closed");
    });
    renderControl(runtime);
    await screen.findByRole("button", { name: "Re-detect" });
    fireEvent.click(screen.getByRole("button", { name: "Re-detect" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The download source could not be reached.",
      );
    });
  });

  it("clears a redetect error after a later source change", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", redetectPath, () => {
      throw new Error("socket closed");
    });
    runtime.server.on("PUT", sourcePath, () => ({
      computer_id: computerId,
      env_forced: false,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    renderControl(runtime);
    await screen.findByRole("button", { name: "Re-detect" });
    fireEvent.click(screen.getByRole("button", { name: "Re-detect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The download source could not be reached.",
    );
    fireEvent.click(screen.getByRole("tab", { name: "ModelScope" }));
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("tab", { name: "ModelScope" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("disables the tabs when the environment already forces a region", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      env_forced: true,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    renderControl(runtime);
    const auto = await screen.findByRole("tab", { name: "Auto" });
    expect(auto).toBeDisabled();
    fireEvent.keyDown(auto, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("tab", { name: "Hugging Face" }));
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);
  });
});
