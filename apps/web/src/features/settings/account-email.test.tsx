import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { AccountSettingsPage } from "./account-settings-page";
import { ChangeAccountDialog } from "./change-account-dialog";

describe("Account login email change", () => {
  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it("validates email input, toggles password visibility, and blocks closing while pending", async () => {
    let rejectChange!: (error: Error) => void;
    const changeEmail = vi.fn(
      () =>
        new Promise<{ email: string }>((_, reject) => {
          rejectChange = reject;
        }),
    );
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ChangeAccountDialog
          changeEmail={changeEmail}
          currentEmail="admin@gmail.com"
          isDefaultEmail
          onChanged={vi.fn()}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", {
      name: "Change sign-in account",
    });
    expect(
      within(dialog).getByText(
        "Replace the generated email with one you prefer.",
      ),
    ).toBeVisible();
    const emailInput = within(dialog).getByLabelText("New sign-in email");
    const passwordInput = within(dialog).getByLabelText("Current password");
    expect(emailInput).toHaveValue("");
    expect(passwordInput).toHaveAttribute("type", "password");

    // Toggle password visibility
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Show password" }),
    );
    expect(passwordInput).toHaveAttribute("type", "text");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Hide password" }),
    );
    expect(passwordInput).toHaveAttribute("type", "password");

    // Rejects invalid format client-side
    fireEvent.change(emailInput, { target: { value: "not-an-email" } });
    fireEvent.change(passwordInput, { target: { value: "linger-pass" } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save account" }),
    );
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Enter a valid email address.",
    );
    expect(changeEmail).not.toHaveBeenCalled();

    // Rejects same-as-current email client-side
    fireEvent.change(emailInput, { target: { value: "ADMIN@gmail.com" } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save account" }),
    );
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "This matches your current sign-in account.",
    );
    expect(changeEmail).not.toHaveBeenCalled();

    // Submits normalized email and keeps dialog locked until completion
    fireEvent.change(emailInput, { target: { value: "  Yunhe@Linger.AI " } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save account" }),
    );
    await waitFor(() => expect(changeEmail).toHaveBeenCalledOnce());
    expect(changeEmail).toHaveBeenCalledWith({
      currentPassword: "linger-pass",
      newEmail: "yunhe@linger.ai",
    });
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();

    rejectChange(new Error("Could not save sign-in account."));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not save sign-in account.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("handles 409 conflict, updates email, hides Default tag, and syncs desktop credentials on a remote workspace", async () => {
    const syncEmail = vi.fn(async () => undefined);
    Object.assign(window, {
      lingerDesktop: {
        localServer: {
          owned: async () => false,
        },
        localAccount: {
          available: async () => false,
          signIn: async () => ({ ok: true }),
          syncEmail,
        },
      },
    });

    const fixture = createTestTeamHubRuntime();
    let currentEmail = "admin@gmail.com";
    fixture.server.on("GET", "/v0/tenants/{tenantId}/account-profile", () => ({
      avatar_image: "",
      background_image: "",
      bio: "",
      bio_user_managed: false,
      email: currentEmail,
      name: "owner",
      name_user_managed: false,
      organization: "",
      organization_user_managed: false,
    }));
    const change = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          409,
          "EMAIL_ALREADY_IN_USE",
          "this email address is already in use",
        ),
      )
      .mockImplementationOnce(() => {
        currentEmail = "yunhe@linger.ai";
        return { email: currentEmail };
      });
    fixture.server.on("POST", "/v0/account/email", change);

    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              mutations: { retry: 3 },
              queries: { retry: false },
            },
          })
        }
      >
        <TeamHubRuntimeProvider runtime={fixture}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/account"]}
          >
            <Routes>
              <Route
                element={<AccountSettingsPage />}
                path="/t/:tenantId/settings/account"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("admin@gmail.com")).toBeVisible();
    expect(screen.getAllByText("Default")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Change account" }));
    const dialog = screen.getByRole("dialog", {
      name: "Change sign-in account",
    });
    expect(
      within(dialog).getByText(
        "Replace the generated email with one you prefer.",
      ),
    ).toBeVisible();
    fireEvent.change(within(dialog).getByLabelText("New sign-in email"), {
      target: { value: "taken@linger.ai" },
    });
    fireEvent.change(within(dialog).getByLabelText("Current password"), {
      target: { value: "linger-v0" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save account" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This account is already in use.",
    );
    expect(change).toHaveBeenCalledTimes(1);

    fireEvent.change(within(dialog).getByLabelText("New sign-in email"), {
      target: { value: "yunhe@linger.ai" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save account" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByText("Sign-in account updated to yunhe@linger.ai"),
    ).toBeVisible();
    expect(screen.getByText("yunhe@linger.ai")).toBeVisible();
    expect(screen.getAllByText("Default")).toHaveLength(1);
    expect(syncEmail).toHaveBeenCalledOnce();
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: {
          current_password: "linger-v0",
          new_email: "yunhe@linger.ai",
        },
      }),
    );

    // Reopening after replacing the default email uses neutral description copy.
    fireEvent.click(screen.getByRole("button", { name: "Change account" }));
    const reopened = screen.getByRole("dialog", {
      name: "Change sign-in account",
    });
    expect(
      within(reopened).getByText(
        "Change the email address used to sign in to this Linger.",
      ),
    ).toBeVisible();
    expect(within(reopened).getByLabelText("New sign-in email")).toHaveValue(
      "yunhe@linger.ai",
    );
  });

  it("hides the credential plate and username caption in pure local desktop mode while keeping Edit name", async () => {
    Object.assign(window, {
      lingerDesktop: {
        localServer: {
          owned: async () => true,
        },
      },
    });

    const fixture = createTestTeamHubRuntime();
    fixture.server.on("GET", "/v0/tenants/{tenantId}/account-profile", () => ({
      avatar_image: "",
      background_image: "",
      bio: "",
      bio_user_managed: false,
      email: "admin@gmail.com",
      name: "yunhe",
      name_user_managed: true,
      organization: "",
      organization_user_managed: false,
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              mutations: { retry: false },
              queries: { retry: false },
            },
          })
        }
      >
        <TeamHubRuntimeProvider runtime={fixture}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/general"]}
          >
            <Routes>
              <Route
                element={<AccountSettingsPage />}
                path="/t/:tenantId/settings/general"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "yunhe" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit name" })).toBeVisible();
    expect(screen.queryByText("admin@gmail.com")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Change account" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Change password" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Display name shown in chats, rooms, and @mentions"),
    ).not.toBeInTheDocument();
  });
});
