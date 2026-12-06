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
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  LocalModelsKitDetailsSection,
  LocalModelsKitUpdateBanner,
  type LocalModelsKitUpdateView,
} from "./local-models-kit-update";
import type { LocalModelsView } from "./local-models-queries";

const tenantId = "tenant-northstar";
const computerId = "computer-jenny-mac";
const kitUpdatePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update" as const;
const kitActionsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update/actions" as const;

const sampleModelsView: LocalModelsView = {
  available: true,
  computer: {
    computer_id: computerId,
    display_name: "Jenny Mac",
    status: "online",
  },
  models: [],
  pools: [],
  viewer_is_owner: true,
};

function renderWithRuntime(
  element: React.ReactNode,
  runtime = createTestTeamHubRuntime(),
) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {element}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, runtime };
}

describe("LocalModelsKitUpdateBanner", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("renders available update with engines, release notes, download size, and sends apply on Update click", async () => {
    const runtime = createTestTeamHubRuntime();
    const receivedActions: unknown[] = [];
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          available_engines: {
            "llama.cpp": "b5120",
            polystrata: "0.3.0",
          },
          available_version: "0.2.0",
          channel: "stable",
          current_origin: "bundled",
          current_version: "0.1.0",
          download_bytes: 52_428_800,
          release_notes: {
            en: ["Faster prompt prefill", "Updated llama.cpp backend"],
            "zh-CN": ["\u66f4\u5feb\u7684\u9884\u586b\u901f\u5ea6"],
          },
          state: "available",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      receivedActions.push(body);
      return {
        accepted: true,
        action: "apply" as const,
        computer_id: computerId,
      };
    });

    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    expect(
      await screen.findByText("Local models engine 0.2.0 is available"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("llama.cpp b5120 \u00b7 polystrata 0.3.0"),
    ).toBeInTheDocument();
    expect(screen.getByText("Faster prompt prefill")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(receivedActions).toEqual([{ action: "apply" }]));
  });

  it("selects localized zh-CN release notes when UI language is zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    const zhBullet = "\u66f4\u5feb\u7684\u9884\u586b\u901f\u5ea6";
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          available_version: "0.2.0",
          current_origin: "bundled",
          current_version: "0.1.0",
          release_notes: {
            en: ["Faster prompt prefill"],
            "zh-CN": [zhBullet],
          },
          state: "available",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );

    await setLanguage("zh-CN");
    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    expect(await screen.findByText(zhBullet)).toBeInTheDocument();
    expect(screen.queryByText("Faster prompt prefill")).not.toBeInTheDocument();
  });

  it("renders incompatible notice with min Linger version and no Update button", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          available_version: "0.3.0",
          current_origin: "bundled",
          current_version: "0.1.0",
          incompatible_reason: "linger_too_old",
          min_linger_version: "0.2.0",
          state: "incompatible",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );

    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    expect(
      await screen.findByText(
        "Update Linger to 0.2.0 or newer to install this local models engine update.",
      ),
    ).toBeInTheDocument();
    const region = screen.getByRole("region", {
      name: "Local models engine update",
    });
    expect(region.className).toContain(
      "border-[var(--app-status-warning-border)]",
    );
    expect(region.className).toContain(
      "bg-[var(--app-status-warning-surface)]",
    );
    expect(
      screen.queryByRole("button", { name: "Update" }),
    ).not.toBeInTheDocument();
  });

  it("renders determinate progress bar during downloading", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          available_version: "0.2.0",
          download_bytes: 100_000_000,
          downloaded_bytes: 40_000_000,
          speed_bps: 10_000_000,
          state: "downloading",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );

    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    const progress = await screen.findByRole("progressbar");
    expect(progress).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("40%")).toBeInTheDocument();
  });

  it("renders rolled_back banner with Retry (force_retry) and Dismiss", async () => {
    const runtime = createTestTeamHubRuntime();
    const receivedActions: unknown[] = [];
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          current_origin: "bundled",
          current_version: "0.1.0",
          error_code: "health_check_failed",
          error_message: "Probe timed out",
          rolled_back_from: "0.2.0",
          rolled_back_to: "0.1.0",
          state: "rolled_back",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      receivedActions.push(body);
      return {
        accepted: true,
        action: (body as { action: "apply" | "dismiss" }).action,
        computer_id: computerId,
      };
    });

    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    expect(
      await screen.findByText(
        "Rolled back local models engine from 0.2.0 to 0.1.0",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Probe timed out")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(receivedActions).toContainEqual({
        action: "apply",
        force_retry: true,
      }),
    );

    const dismissButton = screen.getByRole("button", { name: "Dismiss" });
    expect(dismissButton).toHaveAttribute("data-voice-close");
    fireEvent.click(dismissButton);
    await waitFor(() =>
      expect(receivedActions).toContainEqual({ action: "dismiss" }),
    );
  });

  it("renders manual rollback banner with neutral copy and Dismiss only (no Retry)", async () => {
    const runtime = createTestTeamHubRuntime();
    const receivedActions: unknown[] = [];
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          current_origin: "bundled",
          current_version: "0.1.0",
          rolled_back_from: "0.2.0",
          rolled_back_to: "0.1.0",
          state: "rolled_back",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      receivedActions.push(body);
      return {
        accepted: true,
        action: "dismiss" as const,
        computer_id: computerId,
        status: {
          auto_check_enabled: true,
          current_origin: "bundled" as const,
          current_version: "0.1.0",
          state: "idle" as const,
        },
      };
    });

    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    expect(
      await screen.findByText(
        "Reverted local models engine from 0.2.0 to 0.1.0",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Version 0.2.0 will be skipped until a newer release is available.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(receivedActions).toEqual([{ action: "dismiss" }]),
    );
  });

  it("renders failed banner where Retry dispatches check without force_retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const receivedActions: unknown[] = [];
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          current_origin: "bundled",
          current_version: "0.1.0",
          error_code: "fetch_failed",
          error_message: "Manifest request timed out",
          state: "failed",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      receivedActions.push(body);
      return {
        accepted: true,
        action: (body as { action: "check" | "dismiss" }).action,
        computer_id: computerId,
      };
    });

    renderWithRuntime(
      <LocalModelsKitUpdateBanner
        computerId={computerId}
        offline={false}
        tenantId={tenantId}
      />,
      runtime,
    );

    expect(
      await screen.findByText("Local models engine update failed"),
    ).toBeInTheDocument();
    expect(screen.getByText("Manifest request timed out")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(receivedActions).toEqual([{ action: "check" }]));

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(receivedActions).toEqual([
        { action: "check" },
        { action: "dismiss" },
      ]),
    );
  });

  it("hides banner when unsupported, non-owner, offline, or up_to_date", async () => {
    for (const view of [
      {
        computer_id: computerId,
        online: true,
        supported: false,
        viewer_is_owner: true,
      },
      {
        computer_id: computerId,
        online: true,
        status: { auto_check_enabled: true, state: "available" as const },
        supported: true,
        viewer_is_owner: false,
      },
      {
        computer_id: computerId,
        online: false,
        status: { auto_check_enabled: true, state: "available" as const },
        supported: true,
        viewer_is_owner: true,
      },
      {
        computer_id: computerId,
        online: true,
        status: { auto_check_enabled: true, state: "up_to_date" as const },
        supported: true,
        viewer_is_owner: true,
      },
    ]) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", kitUpdatePath, () => view);
      const { queryClient } = renderWithRuntime(
        <LocalModelsKitUpdateBanner
          computerId={computerId}
          offline={false}
          tenantId={tenantId}
        />,
        runtime,
      );
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(
        screen.queryByRole("region", { name: "Local models engine update" }),
      ).not.toBeInTheDocument();
      cleanup();
    }
  });
});

describe("LocalModelsKitDetailsSection", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("shows version, origin badge, Check for updates, and Roll back only when active", async () => {
    const runtime = createTestTeamHubRuntime();
    const actions: unknown[] = [];
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          checked_at: "2026-12-06T09:00:00Z",
          current_origin: "active",
          current_version: "0.2.0",
          last_applied_at: "2026-12-05T09:00:00Z",
          state: "up_to_date",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      actions.push(body);
      return {
        accepted: true,
        action: (body as { action: "check" | "rollback" }).action,
        computer_id: computerId,
      };
    });

    renderWithRuntime(
      <LocalModelsKitDetailsSection
        tenantId={tenantId}
        view={sampleModelsView}
      />,
      runtime,
    );

    expect(await screen.findByText("0.2.0")).toBeInTheDocument();
    expect(screen.getByText("Updated")).toBeInTheDocument();
    expect(screen.getByText("Up to date")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(actions).toContainEqual({ action: "check" }));

    const rollback = screen.getByRole("button", {
      name: "Roll back to previous",
    });
    // Single click opens inline confirmation without firing POST yet.
    fireEvent.click(rollback);
    expect(
      screen.getByRole("group", { name: "Roll back local models engine?" }),
    ).toBeInTheDocument();
    expect(actions).toEqual([{ action: "check" }]);

    // Cancelling closes confirmation without posting rollback.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("group", { name: "Roll back local models engine?" }),
    ).not.toBeInTheDocument();
    expect(actions).toEqual([{ action: "check" }]);

    // Clicking Check for updates clears any open rollback confirmation.
    fireEvent.click(
      screen.getByRole("button", { name: "Roll back to previous" }),
    );
    expect(
      screen.getByRole("group", { name: "Roll back local models engine?" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(
      screen.queryByRole("group", { name: "Roll back local models engine?" }),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        actions.filter(
          (entry) => (entry as { action?: string }).action === "check",
        ),
      ).toHaveLength(2),
    );

    // Confirming fires rollback.
    fireEvent.click(
      screen.getByRole("button", { name: "Roll back to previous" }),
    );
    const confirmRollback = screen.getByRole("button", {
      name: "Confirm rollback",
    });
    expect(confirmRollback).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(confirmRollback);
    await waitFor(() => expect(actions).toContainEqual({ action: "rollback" }));
  });

  it("hides Roll back when origin is bundled and shows localized error on refusal", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          current_origin: "bundled",
          current_version: "0.1.0",
          state: "idle",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, () =>
      teamHubErrorResponse(
        409,
        "LOCAL_MODELS_KIT_UPDATE_IN_PROGRESS",
        "Another update is running",
      ),
    );

    renderWithRuntime(
      <LocalModelsKitDetailsSection
        tenantId={tenantId}
        view={sampleModelsView}
      />,
      runtime,
    );

    expect(await screen.findByText("Bundled")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Roll back to previous" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(
      await screen.findByText(
        "Another local models engine update is already in progress.",
      ),
    ).toBeInTheDocument();
  });
});
