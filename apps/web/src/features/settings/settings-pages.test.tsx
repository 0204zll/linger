import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import { SettingsLayout } from "./settings-page";

// The dialog imports its sections lazily, so pay that cost before the first
// assertion instead of racing a dynamic import inside a findBy timeout.
beforeAll(async () => {
  await Promise.all([
    import("./account-settings-page"),
    import("@/features/local-computer/computers-page"),
  ]);
});

beforeEach(() => {
  const values = new Map<string, string>();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    } satisfies Storage,
  });
});

describe("Settings surfaces", () => {
  it("saves the display name through a modal dialog without changing the overview", async () => {
    const runtime = await testRuntime();
    const before = await runtime.client.getPersonalProfile("tenant-northstar");
    const saved = {
      ...(await accountProfile(runtime)),
      name: "Jenny Card",
      name_user_managed: true,
    };
    const patch = vi.fn(() => saved);
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", patch);
    renderSettings(runtime);
    fireEvent.click(await screen.findByRole("button", { name: "Edit name" }));
    const dialog = screen.getByRole("dialog", { name: "Edit name" });
    const nameField = within(dialog).getByRole("textbox", {
      name: "Display name",
    });
    const saveButton = within(dialog).getByRole("button", { name: "Save" });
    // Unchanged value keeps Save disabled.
    expect(saveButton).toBeDisabled();
    fireEvent.change(nameField, { target: { value: "   " } });
    expect(saveButton).toBeDisabled();
    fireEvent.change(nameField, { target: { value: "Jenny Card" } });
    expect(saveButton).toBeEnabled();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => saved,
    );
    fireEvent.submit(nameField.closest("form")!);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Edit name" }),
      ).not.toBeInTheDocument(),
    );
    expect(patch).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { name: "Jenny Card" },
        params: { tenantId: "tenant-northstar" },
      }),
    );
    expect(
      screen.getByRole("heading", { level: 2, name: "Jenny Card" }),
    ).toBeVisible();
    expect(await screen.findByText("Display name updated")).toBeVisible();
    expect(await runtime.client.getPersonalProfile("tenant-northstar")).toEqual(
      before,
    );
  });

  it("switches Settings sections through their own addresses", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/language");

    fireEvent.click(
      within(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).getByRole("link", { name: "Account" }),
    );

    expect(
      await screen.findByRole("button", { name: "Change password" }),
    ).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/account",
    );
    expect(screen.getByRole("link", { name: "Account" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("presents Account as the profile card, the password and the API keys", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }),
    ).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const settingsNav = screen.getByRole("complementary", {
      name: "Settings navigation",
    });
    expect(
      within(settingsNav)
        .getAllByRole("link")
        .map((link) => link.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual([
      "Account",
      "Computers",
      "Models",
      "Phones",
      "Voice",
      "Language",
    ]);
    expect(
      screen.getByRole("heading", { level: 1, name: "Account" }),
    ).toBeVisible();
    const profile = await accountProfile(runtime);
    expect(
      await screen.findByRole("heading", { level: 2, name: profile.name }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit name" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Change cover" })).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: "Upload profile photo" }),
    ).toHaveLength(1);
    expect(screen.getByText("jenny@northstar.example")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Copy sign-in account" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Change account" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Change password" }),
    ).toBeVisible();
    expect(screen.queryByText("Default")).toBeNull();
    expect(await screen.findByText("Composio")).toBeVisible();
    expect(screen.queryByLabelText("Bio")).toBeNull();
    expect(screen.queryByLabelText("Organization")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Insights" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Log out" }),
    ).not.toBeInTheDocument();
  });

  it("shows Default tags only for default name and email and guards Enter during IME composition", async () => {
    const runtime = await testRuntime();
    const initial = {
      ...(await accountProfile(runtime)),
      email: "admin@gmail.com",
      name: "owner",
      name_user_managed: false,
    };
    const saved = {
      ...initial,
      name: "Alex Chen",
      name_user_managed: true,
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => initial,
    );
    const patch = vi.fn(() => saved);
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", patch);
    renderSettings(runtime);

    expect(await screen.findAllByText("Default")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Edit name" }));
    const dialog = screen.getByRole("dialog", { name: "Edit name" });
    const nameField = within(dialog).getByRole("textbox", {
      name: "Display name",
    });
    fireEvent.change(nameField, { target: { value: "Alex Chen" } });

    // Enter during IME composition must be prevented from submitting.
    const imeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
    });
    nameField.dispatchEvent(imeEvent);
    expect(imeEvent.defaultPrevented).toBe(true);
    expect(patch).not.toHaveBeenCalled();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => saved,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Display name updated")).toBeVisible();
    expect(
      screen.queryByRole("dialog", { name: "Edit name" }),
    ).not.toBeInTheDocument();
    expect(patch).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { name: "Alex Chen" },
      }),
    );
    // Only the default email tag remains once display name is customized.
    expect(screen.getAllByText("Default")).toHaveLength(1);
  });

  it("submits a valid password change from Account settings", async () => {
    const runtime = await testRuntime();
    const change = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/account/password", change);
    renderSettings(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Change password" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Change password" });
    const submit = within(dialog).getByRole("button", {
      name: "Change password",
    });
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Current password"), {
      target: { value: "linger-v0" },
    });
    fireEvent.change(within(dialog).getByLabelText("New password"), {
      target: { value: "linger-v1" },
    });
    fireEvent.change(within(dialog).getByLabelText("Confirm new password"), {
      target: { value: "different-password" },
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Passwords do not match.",
    );
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Confirm new password"), {
      target: { value: "linger-v1" },
    });
    fireEvent.click(submit);

    expect(await screen.findByText("Password changed")).toBeVisible();
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { current_password: "linger-v0", new_password: "linger-v1" },
      }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Change password" }),
    ).not.toBeInTheDocument();
  });

  it("wraps mobile Settings section links cleanly so Models and Language are not clipped at 390px width", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(nav).toHaveClass("flex-wrap");
    expect(nav).not.toHaveClass("overflow-x-auto");

    const links = within(nav).getAllByRole("link");
    expect(
      links.map((link) => link.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual([
      "Account",
      "Computers",
      "Models",
      "Phones",
      "Voice",
      "Language",
    ]);
    for (const link of links) {
      expect(link).toHaveClass("shrink-0");
    }
  });

  it("scrolls Settings sections in block flow instead of a flex column that shrinks child pages", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    await screen.findByRole("heading", { level: 1, name: "Account" });
    const viewport = document.querySelector(".workspace-content-viewport");
    expect(viewport).toHaveClass(
      "min-h-0",
      "min-w-0",
      "flex-1",
      "overflow-y-auto",
    );
    expect(viewport).not.toHaveClass("flex");
    expect(viewport).not.toHaveClass("flex-col");
  });

  it("does not render a Save diagnostics button in Settings even in the desktop shell", async () => {
    const save = vi.fn(async () => {});
    Object.assign(window, {
      lingerDesktop: { diagnostics: { save } },
    });
    try {
      const runtime = await testRuntime();
      renderSettings(runtime);

      const settingsNav = await screen.findByRole("complementary", {
        name: "Settings navigation",
      });
      expect(
        within(settingsNav).getByRole("link", { name: "Language" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: /save diagnostics/i }),
      ).toBeNull();
      expect(save).not.toHaveBeenCalled();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });
});

describe("Voice API keys", () => {
  it("shows where each voice key comes from and saves one", async () => {
    const runtime = await testRuntime();
    let saved = false;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        voice_available: true,
        voice_media_supported: saved,
        live_supported: true,
        soniox_key: saved
          ? { source: "stored", can_save: true }
          : { source: "none", can_save: true },
        xai_key: { source: "environment", can_save: false },
      }))
      .on("PUT", "/v0/voice-provider-keys/{provider}", ({ params }) => {
        expect(params.provider).toBe("soniox");
        saved = true;
        return { source: "stored", can_save: true };
      });
    renderSettings(runtime);

    const addSoniox = await screen.findByRole("button", {
      name: "Add Soniox key",
    });
    expect(
      screen.getByText(/Enables real-time two-way Live Voice conversations/u),
    ).toHaveTextContent("Set with XAI_API_KEY on the server.");
    expect(screen.getByText("Set by your server")).toBeVisible();
    expect(screen.queryByRole("button", { name: /xAI key/u })).toBeNull();
    const voiceLinks = screen.getAllByRole("link", { name: "Voice settings" });
    expect(voiceLinks.map((link) => link.getAttribute("href"))).toEqual([
      "/t/tenant-northstar/settings/voice?tab=cloud",
      "/t/tenant-northstar/settings/voice",
    ]);

    fireEvent.click(addSoniox);
    const dialog = await screen.findByRole("dialog", { name: "Soniox key" });
    fireEvent.change(within(dialog).getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    expect(await screen.findByText("Soniox key saved")).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Soniox key" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Replace Soniox key" }),
    ).toBeVisible();
  });

  it("saves a Soniox key in Account settings without overwriting local-only speech_provider when voice_media_supported stays false", async () => {
    const runtime = await testRuntime();
    let saved = false;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        active_speech_provider: "none" as const,
        live_supported: false,
        local_speech_available: false,
        local_speech_enabled: true,
        local_speech_ready: false,
        soniox_key: saved
          ? { source: "stored" as const, can_save: true }
          : { source: "none" as const, can_save: true },
        voice_available: true,
        voice_media_supported: false,
        xai_key: { source: "none" as const, can_save: true },
      }))
      .on("PUT", "/v0/voice-provider-keys/{provider}", ({ params }) => {
        expect(params.provider).toBe("soniox");
        saved = true;
        return { source: "stored", can_save: true };
      });
    renderSettings(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Add Soniox key" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Soniox key" });
    fireEvent.change(within(dialog).getByLabelText("Soniox API key"), {
      target: { value: "soniox-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    expect(await screen.findByText("Soniox key saved")).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Soniox key" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Replace Soniox key" }),
    ).toBeVisible();
    expect(
      runtime.server.requestsTo("PUT", "/v0/tenants/{tenantId}/voice-settings"),
    ).toHaveLength(0);
  });

  it("hides the voice rows where the deployment cannot run voice", async () => {
    const runtime = await testRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({ voice_available: false, voice_media_supported: false }),
    );
    renderSettings(runtime);

    expect(await screen.findByText("Composio")).toBeVisible();
    await act(async () => undefined);
    expect(screen.queryByText("Soniox")).toBeNull();
    expect(screen.queryByText("xAI")).toBeNull();
  });
});

async function testRuntime() {
  const runtime = createTestTeamHubRuntime();

  return runtime;
}

function renderSettings(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/settings/account",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider
          router={createMemoryRouter(
            [
              { element: <p>Signed out</p>, path: "/login" },
              {
                children: [
                  { element: <AccountSettingsPage />, path: "account" },
                  { element: <p>Language page</p>, path: "language" },
                ],
                element: (
                  <>
                    <SettingsLayout />
                    <LocationProbe />
                  </>
                ),
                path: "/t/:tenantId/settings",
              },
            ],
            { initialEntries: [initialEntry] },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { queryClient, unmount: view.unmount };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function accountProfile(runtime: TestTeamHubRuntime) {
  return teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/account-profile", {
      params: { path: { tenantId: "tenant-northstar" } },
    }),
  );
}
