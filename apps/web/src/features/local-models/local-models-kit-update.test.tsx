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

const sevenCurrentEnginesPrev = {
  "llama.cpp": "b12973",
  "llama.cpp-mix": "b12757-mix-ef2df21",
  "llama.cpp-prism": "prism-b12178-03ec600",
  polystrata: "0.2.20-poly.9",
  "speech.cpp": "0.11.3",
  strata: "0.1.49.2",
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

  it("renders collapsed single-row banner without raw hashes, expands Details on click, and sends apply on Update", async () => {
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

    expect(
      await screen.findByText("Engine update available"),
    ).toBeInTheDocument();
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

    const detailsButton = screen.getByRole("button", { name: "Details" });
    expect(detailsButton).toHaveAttribute("aria-expanded", "false");
    expect(detailsButton).toHaveAttribute("aria-controls");

    fireEvent.click(detailsButton);
    expect(detailsButton).toHaveAttribute("aria-expanded", "true");
    // Expanding Details allows the first summary bullet to wrap without clipping.
    expect(summary).not.toHaveClass("truncate");
    expect(
      screen.getByText("Included runtime components (7)"),
    ).toBeInTheDocument();
    expect(screen.getByText("0.1.0.dev113")).toBeInTheDocument();
    expect(screen.getByText("PolyStrata")).toBeInTheDocument();
    expect(screen.getByText("0.2.20-poly.10-hotfix")).toBeInTheDocument();
    expect(screen.getByText("llama.cpp")).toBeInTheDocument();
    expect(screen.getByText("b12977")).toBeInTheDocument();
    expect(screen.getByText("whisper.cpp")).toBeInTheDocument();
    expect(screen.getByText("b5454")).toBeInTheDocument();
    expect(screen.getByText("speech.cpp")).toBeInTheDocument();
    expect(screen.getByText("0.11.3")).toBeInTheDocument();

    // Collapsing hides the disclosure panel cleanly.
    fireEvent.click(detailsButton);
    expect(detailsButton).toHaveAttribute("aria-expanded", "false");
    expect(summary).toHaveClass("truncate");
    expect(screen.queryByText("0.1.0.dev113")).not.toBeInTheDocument();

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

    fireEvent.click(screen.getByRole("button", { name: "\u8be6\u60c5" }));
    expect(screen.getByText(zhSecond)).toBeInTheDocument();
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
    // Gracefully omits Runtime engines drawer when older Daemon does not report current_engines.
    expect(
      screen.queryByRole("button", { name: /Runtime engines/i }),
    ).not.toBeInTheDocument();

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

  it("renders collapsed-by-default Runtime engines drawer with grouped versions and Copy in up_to_date state", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        kitUpdatePath,
        (): LocalModelsKitUpdateView => ({
          computer_id: computerId,
          online: true,
          status: {
            auto_check_enabled: true,
            current_engines: sevenAvailableEngines,
            current_origin: "active",
            current_version: "0.1.0.dev113",
            state: "up_to_date",
          },
          supported: true,
          viewer_is_owner: true,
        }),
      );

      renderWithRuntime(
        <LocalModelsKitDetailsSection
          tenantId={tenantId}
          view={sampleModelsView}
        />,
        runtime,
      );

      const toggle = await screen.findByRole("button", {
        name: /Runtime engines/i,
      });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByText("7 installed")).toBeInTheDocument();
      expect(screen.queryByText("Text inference")).not.toBeInTheDocument();

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("Text inference")).toBeInTheDocument();
      expect(screen.getByText("Voice & audio")).toBeInTheDocument();
      expect(screen.getByText("PolyStrata")).toBeInTheDocument();
      expect(screen.getByText("0.2.20-poly.10-hotfix")).toBeInTheDocument();
      expect(screen.getByText("whisper.cpp")).toBeInTheDocument();
      expect(screen.getByText("b5454")).toBeInTheDocument();
      expect(screen.getByText("speech.cpp")).toBeInTheDocument();
      expect(screen.getByText("0.11.3")).toBeInTheDocument();
      // Up-to-date view renders no update arrow diff.
      expect(screen.queryByText("\u2192")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Copy versions" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      const copiedText = String(writeText.mock.calls[0]?.[0] ?? "");
      expect(copiedText).toContain("Computer: Jenny Mac");
      expect(copiedText).toContain(
        "Local models engine: 0.1.0.dev113 (Updated)",
      );
      expect(copiedText).toContain("PolyStrata: 0.2.20-poly.10-hotfix");
      expect(copiedText).toContain("whisper.cpp: b5454");
      expect(await screen.findByText("Copied")).toBeInTheDocument();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("falls back to execCommand copy inside an open dialog when navigator.clipboard is unavailable", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    let copiedValue = "";
    const execCommand = vi.fn((command: string) => {
      if (command !== "copy") return false;
      const textarea = document.querySelector("dialog[open] textarea");
      copiedValue =
        textarea instanceof HTMLTextAreaElement ? textarea.value : "";
      return true;
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
      writable: true,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
      writable: true,
    });
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        kitUpdatePath,
        (): LocalModelsKitUpdateView => ({
          computer_id: computerId,
          online: true,
          status: {
            auto_check_enabled: true,
            current_engines: sevenAvailableEngines,
            current_origin: "active",
            current_version: "0.1.0.dev113",
            state: "up_to_date",
          },
          supported: true,
          viewer_is_owner: true,
        }),
      );

      renderWithRuntime(
        <dialog open>
          <LocalModelsKitDetailsSection
            tenantId={tenantId}
            view={sampleModelsView}
          />
        </dialog>,
        runtime,
      );

      fireEvent.click(
        await screen.findByRole("button", { name: /Runtime engines/i }),
      );
      const copyButton = screen.getByRole("button", { name: "Copy versions" });
      copyButton.focus();
      fireEvent.click(copyButton);

      await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
      expect(copiedValue).toContain("Computer: Jenny Mac");
      expect(copiedValue).toContain("PolyStrata: 0.2.20-poly.10-hotfix");
      expect(await screen.findByText("Copied")).toBeInTheDocument();
      expect(document.activeElement).toBe(copyButton);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
      if (originalExecCommand) {
        Object.defineProperty(document, "execCommand", originalExecCommand);
      } else {
        Reflect.deleteProperty(document, "execCommand");
      }
    }
  });

  it("shows current -> target diff in Runtime engines drawer when an update is available", async () => {
    const runtime = createTestTeamHubRuntime();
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
          current_engines: sevenCurrentEnginesPrev,
          current_origin: "bundled",
          current_version: "0.1.0.dev112",
          state: "available",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );

    renderWithRuntime(
      <LocalModelsKitDetailsSection
        tenantId={tenantId}
        view={sampleModelsView}
      />,
      runtime,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /Runtime engines/i }),
    );
    expect(screen.getByText("0.2.20-poly.9")).toBeInTheDocument();
    expect(screen.getByText("0.2.20-poly.10-hotfix")).toBeInTheDocument();
    expect(screen.getByText("b12973")).toBeInTheDocument();
    expect(screen.getByText("b12977")).toBeInTheDocument();
    expect(screen.getByText("0.1.49.2")).toBeInTheDocument();
    expect(screen.getByText("0.1.59.1")).toBeInTheDocument();
    // Exactly 3 engines changed (PolyStrata, llama.cpp, Strata).
    expect(screen.getAllByText("\u2192")).toHaveLength(3);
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
