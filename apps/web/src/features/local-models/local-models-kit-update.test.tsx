import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

const sevenAvailableEngines = {
  "llama.cpp": "b12977",
  "llama.cpp-mix": "b12757-mix-ef2df21",
  "llama.cpp-prism": "prism-b12178-03ec600",
  polystrata: "0.2.20-poly.10-hotfix",
  "speech.cpp": "0.11.3",
  strata: "0.1.59.1",
  "whisper.cpp": "b5454",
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
    vi.restoreAllMocks();
  });

  it("renders a single-row banner without raw hashes or Details, and sends apply on Update", async () => {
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
          available_engines: sevenAvailableEngines,
          available_version: "0.1.0.dev113",
          channel: "next",
          current_origin: "bundled",
          current_version: "0.1.0.dev112",
          download_bytes: 21_181_235,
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

    expect(await screen.findByText("New update available")).toBeInTheDocument();
    expect(screen.getByText("20.2 MB")).toBeInTheDocument();
    const summary = screen.getByText(
      "Faster local inference and runtime stability improvements.",
    );
    expect(summary).toBeInTheDocument();
    expect(summary).toHaveClass("truncate");

    // Main surface must not expose raw build string or engine version hashes while collapsed.
    expect(screen.queryByText("0.1.0.dev113")).not.toBeInTheDocument();
    expect(screen.queryByText(/b12757-mix-ef2df21/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/0\.2\.20-poly\.10-hotfix/),
    ).not.toBeInTheDocument();

    expect(
      screen.queryByRole("button", { name: "Details" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(receivedActions).toEqual([{ action: "apply" }]));
  });

  it("shows localized single-line release notes summary when UI language is zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    const zhFirst = "\u66f4\u5feb\u7684\u9884\u586b\u901f\u5ea6";
    const zhSecond = "\u66f4\u65b0 PolyStrata \u5f15\u64ce";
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
            en: ["Faster prompt prefill", "Updated PolyStrata engine"],
            "zh-CN": [zhFirst, zhSecond],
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

    expect(await screen.findByText(zhFirst)).toBeInTheDocument();
    expect(screen.queryByText("Faster prompt prefill")).not.toBeInTheDocument();
    expect(screen.queryByText(zhSecond)).not.toBeInTheDocument();
  });

  it("renders incompatible notice with warning tokens and no Update button", async () => {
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
      await screen.findByText("Engine update requires a newer Linger"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Update Linger to 0.2.0 or newer to install this update.",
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

  it("renders determinate 4px progress bar and tabular readout during downloading", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          available_version: "0.1.0.dev113",
          download_bytes: 21_181_235,
          downloaded_bytes: 13_556_000,
          speed_bps: 4_823_449,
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

    expect(
      await screen.findByText("Downloading engine update\u2026"),
    ).toBeInTheDocument();
    expect(screen.queryByText("0.1.0.dev113")).not.toBeInTheDocument();
    const progress = screen.getByRole("progressbar");
    expect(progress).toHaveAttribute("aria-valuenow", "64");
    expect(screen.getByText("64%")).toBeInTheDocument();
  });

  it("renders verifying, waiting_for_jobs, and activating states cleanly without clipping body copy", async () => {
    for (const [state, headline, body] of [
      [
        "verifying",
        "Verifying engine update\u2026",
        "Checking package integrity before activating.",
      ],
      [
        "waiting_for_jobs",
        "Waiting for active tasks to finish\u2026",
        "Running models stay active and switch automatically once idle.",
      ],
      [
        "activating",
        "Activating updated engine\u2026",
        "Applying the updated runtime without restarting Linger.",
      ],
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        kitUpdatePath,
        (): LocalModelsKitUpdateView => ({
          computer_id: computerId,
          online: true,
          status: {
            auto_check_enabled: true,
            state,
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
      expect(await screen.findByText(headline)).toBeInTheDocument();
      const bodyElement = screen.getByText(body);
      expect(bodyElement).toBeInTheDocument();
      expect(bodyElement).not.toHaveClass("truncate");
      cleanup();
    }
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

    expect(await screen.findByText("Engine update failed")).toBeInTheDocument();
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
    vi.restoreAllMocks();
  });

  // Like the Computer: an action is accepted at once and its result arrives
  // later, as a newer snapshot.
  function kitServer(initial: LocalModelsKitUpdateView["status"]) {
    const runtime = createTestTeamHubRuntime();
    const actions: unknown[] = [];
    let status = initial;
    let observed = 1;
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        observed_at: new Date(
          Date.UTC(2026, 11, 7, 0, 0, observed),
        ).toISOString(),
        online: true,
        status,
        supported: true,
        viewer_is_owner: true,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      const action = (body as { action: "apply" | "check" | "rollback" })
        .action;
      actions.push(body);
      return { accepted: true, action, computer_id: computerId };
    });
    return {
      actions,
      report(next: LocalModelsKitUpdateView["status"]) {
        status = next;
        observed += 1;
      },
      runtime,
    };
  }

  const renderSection = (
    runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ) =>
    renderWithRuntime(
      <LocalModelsKitDetailsSection
        tenantId={tenantId}
        view={sampleModelsView}
      />,
      runtime,
    );

  it("offers only Check for updates, then Update once a check finds one", async () => {
    const available = {
      auto_check_enabled: true,
      available_version: "0.2.0",
      current_origin: "bundled" as const,
      current_version: "0.1.0",
      state: "available" as const,
    };
    // A banner may already know of the update; the dialog still checks first.
    const { actions, report, runtime } = kitServer(available);
    const { queryClient } = renderSection(runtime);

    const check = await screen.findByRole("button", {
      name: "Check for updates",
    });
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.queryByText("0.1.0")).toBeNull();

    fireEvent.click(check);
    // Accepted is not done: the stale snapshot must not offer Update yet.
    await waitFor(() => expect(actions).toEqual([{ action: "check" }]));
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();

    report(available);
    await queryClient.invalidateQueries();
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    expect(
      screen.queryByRole("button", { name: "Check for updates" }),
    ).toBeNull();
    await waitFor(() =>
      expect(actions).toEqual([{ action: "check" }, { action: "apply" }]),
    );
  });

  it("says it is up to date after a check that finds nothing, until the dialog opens again", async () => {
    const { actions, report, runtime } = kitServer({
      auto_check_enabled: true,
      current_origin: "bundled",
      current_version: "0.1.0",
      state: "idle",
    });
    const { queryClient } = renderSection(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Check for updates" }),
    );
    // Until the Computer reports the check, it is still checking.
    await waitFor(() => expect(actions).toEqual([{ action: "check" }]));
    expect(screen.getByRole("button", { name: "Checking…" })).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();

    report({
      auto_check_enabled: true,
      current_origin: "bundled",
      current_version: "0.1.0",
      state: "checking",
    });
    await queryClient.invalidateQueries();
    expect(screen.queryByRole("status")).toBeNull();

    report({
      auto_check_enabled: true,
      current_origin: "bundled",
      current_version: "0.1.0",
      state: "up_to_date",
    });
    await queryClient.invalidateQueries();
    expect(await screen.findByRole("status")).toHaveTextContent("Up to date");
    expect(
      screen.queryByRole("button", { name: "Check for updates" }),
    ).toBeNull();
    expect(actions).toEqual([{ action: "check" }]);

    cleanup();
    renderSection(runtime);
    expect(
      await screen.findByRole("button", { name: "Check for updates" }),
    ).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers no roll back, even after an applied update", async () => {
    const upToDate = {
      auto_check_enabled: true,
      current_origin: "active" as const,
      current_version: "0.2.0",
      state: "up_to_date" as const,
    };
    const { runtime } = kitServer(upToDate);
    renderSection(runtime);

    expect(
      await screen.findByRole("button", { name: "Check for updates" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Roll back/ })).toBeNull();
  });

  it("keeps Check for updates and explains a refused check", async () => {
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
    renderSection(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Check for updates" }),
    );
    expect(
      await screen.findByText(
        "Another local models engine update is already in progress.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeVisible();
  });
});
