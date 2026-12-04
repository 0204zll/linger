import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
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

async function openDropdown() {
  const trigger = await screen.findByRole("combobox", {
    name: "Download source",
  });
  fireEvent.click(trigger);
  const listbox = await screen.findByRole("listbox", {
    name: "Download source",
  });
  return { listbox, trigger };
}

describe("DownloadSourceControl", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the resolved mirror inline in Auto mode and updates via the popover", async () => {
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
    runtime.server.on("PUT", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "user" as const,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    renderControl(runtime);

    const trigger = await screen.findByRole("combobox", {
      name: "Download source",
    });
    expect(trigger).toHaveTextContent("Source:Auto· ModelScope");
    expect(screen.getByRole("button", { name: "Re-detect" })).toBeEnabled();

    fireEvent.click(trigger);
    const listbox = await screen.findByRole("listbox", {
      name: "Download source",
    });
    expect(
      within(listbox).getByRole("option", { name: "Auto" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      within(listbox).getByText("Using ModelScope (detected)"),
    ).toBeVisible();

    fireEvent.click(
      within(listbox).getByRole("option", { name: "ModelScope" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Source:ModelScope");
    });
    expect(trigger).not.toHaveTextContent("· ModelScope");
    expect(screen.getByRole("button", { name: "Re-detect" })).toBeDisabled();
  });

  it("omits the inline resolved mirror when the API does not report one", async () => {
    renderControl();
    const trigger = await screen.findByRole("combobox", {
      name: "Download source",
    });
    expect(trigger).toHaveTextContent("Source:Auto");
    expect(trigger).not.toHaveTextContent("·");

    fireEvent.click(trigger);
    expect(
      await screen.findByText("Picks the fastest mirror automatically"),
    ).toBeVisible();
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
    const { listbox, trigger } = await openDropdown();
    fireEvent.click(
      within(listbox).getByRole("option", { name: "ModelScope" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The download source could not be changed.",
    );
    expect(trigger).toHaveTextContent("Source:Auto");
    fireEvent.click(trigger);
    expect(
      within(await screen.findByRole("listbox")).getByRole("option", {
        name: "Auto",
      }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("shows offline and environment failures", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", sourcePath, () =>
      teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE", "offline"),
    );
    renderControl(runtime);
    let opened = await openDropdown();
    fireEvent.click(
      within(opened.listbox).getByRole("option", { name: "Hugging Face" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This computer is offline.",
    );

    runtime.server.on("PUT", sourcePath, () =>
      teamHubErrorResponse(409, "DOWNLOAD_SOURCE_ENV_FORCED", "forced"),
    );
    opened = await openDropdown();
    fireEvent.click(
      within(opened.listbox).getByRole("option", { name: "ModelScope" }),
    );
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
    const redetect = await screen.findByRole("button", { name: "Re-detect" });
    fireEvent.click(redetect);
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
      effective_region: "cn" as const,
      env_forced: false,
      method: "user" as const,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    renderControl(runtime);
    fireEvent.click(await screen.findByRole("button", { name: "Re-detect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The download source could not be reached.",
    );

    const { listbox, trigger } = await openDropdown();
    fireEvent.click(
      within(listbox).getByRole("option", { name: "ModelScope" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(trigger).toHaveTextContent("Source:ModelScope");
  });

  it("re-detects from inside the popover without closing it and prevents duplicate triggers", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveRedetect:
      | ((value: {
          computer_id: string;
          effective_region: "global";
          env_forced: false;
          method: "probe";
          online: true;
          preference: "auto";
          viewer_is_owner: true;
        }) => void)
      | undefined;
    runtime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "probe" as const,
      online: true,
      preference: "auto" as const,
      viewer_is_owner: true,
    }));
    runtime.server.on(
      "POST",
      redetectPath,
      () =>
        new Promise((resolve) => {
          resolveRedetect = resolve;
        }),
    );
    renderControl(runtime);

    const { trigger } = await openDropdown();
    const popover = document.querySelector("[data-download-source-popover]");
    expect(popover).not.toBeNull();
    const popoverRedetect = within(popover as HTMLElement).getByRole("button", {
      name: "Re-detect",
    });
    fireEvent.click(popoverRedetect);

    await waitFor(() => {
      expect(
        within(popover as HTMLElement).getByRole("button", {
          name: "Detecting…",
        }),
      ).toBeDisabled();
    });
    expect(trigger).toBeDisabled();

    resolveRedetect?.({
      computer_id: computerId,
      effective_region: "global",
      env_forced: false,
      method: "probe",
      online: true,
      preference: "auto",
      viewer_is_owner: true,
    });

    await waitFor(() => {
      expect(trigger).toHaveTextContent("Source:Auto· Hugging Face");
    });
    expect(screen.getByText("Using Hugging Face (detected)")).toBeVisible();
    expect(runtime.server.requestsTo("POST", redetectPath)).toHaveLength(1);
  });

  it("supports keyboard navigation and Escape dismissal", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "global" as const,
      env_forced: false,
      method: "user" as const,
      online: true,
      preference: "global" as const,
      viewer_is_owner: true,
    }));
    renderControl(runtime);

    const trigger = await screen.findByRole("combobox", {
      name: "Download source",
    });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = await screen.findByRole("listbox", {
      name: "Download source",
    });

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });

    fireEvent.keyDown(trigger, { key: "Enter" });
    const reopened = await screen.findByRole("listbox", {
      name: "Download source",
    });
    const autoOption = within(reopened).getByRole("option", { name: "Auto" });
    autoOption.focus();
    fireEvent.keyDown(reopened, { key: "End" });
    const hfOption = within(reopened).getByRole("option", {
      name: "Hugging Face",
    });
    expect(hfOption).toHaveFocus();
    fireEvent.keyDown(hfOption, { key: "Enter" });

    await waitFor(() => {
      expect(trigger).toHaveTextContent("Source:Hugging Face");
    });
    expect(listbox).not.toBeInTheDocument();
  });

  it("disables the control when the environment already forces a region", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: true,
      method: "env" as const,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    renderControl(runtime);
    const trigger = await screen.findByRole("combobox", {
      name: "Download source",
    });
    expect(trigger).toBeDisabled();
    expect(screen.getByRole("button", { name: "Re-detect" })).toBeDisabled();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(
      screen.getByText("SIMPLEX_REGION overrides this setting."),
    ).toBeVisible();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(runtime.server.requestsTo("PUT", sourcePath)).toHaveLength(0);
  });

  it("keeps the generic Auto hint after selecting a manual mirror", async () => {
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
    runtime.server.on("PUT", sourcePath, ({ body }) => {
      const preference = (body as { preference: "auto" | "cn" | "global" })
        .preference;
      const effective_region = preference === "global" ? "global" : "cn";
      return {
        computer_id: computerId,
        effective_region,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference,
        viewer_is_owner: true,
      };
    });
    renderControl(runtime);

    let opened = await openDropdown();
    fireEvent.click(
      within(opened.listbox).getByRole("option", { name: "ModelScope" }),
    );
    await waitFor(() => {
      expect(opened.trigger).toHaveTextContent("Source:ModelScope");
    });

    opened = await openDropdown();
    const autoAfterCn = within(opened.listbox).getByRole("option", {
      name: "Auto",
    });
    expect(autoAfterCn).toHaveAttribute("aria-selected", "false");
    expect(autoAfterCn).toHaveAccessibleDescription(
      "Picks the fastest mirror automatically",
    );
    expect(
      within(opened.listbox).queryByText("Using ModelScope"),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(opened.listbox).getByRole("option", { name: "Hugging Face" }),
    );
    await waitFor(() => {
      expect(opened.trigger).toHaveTextContent("Source:Hugging Face");
    });

    opened = await openDropdown();
    const autoAfterGlobal = within(opened.listbox).getByRole("option", {
      name: "Auto",
    });
    expect(autoAfterGlobal).toHaveAccessibleDescription(
      "Picks the fastest mirror automatically",
    );
    expect(
      within(opened.listbox).queryByText("Using Hugging Face"),
    ).not.toBeInTheDocument();
  });

  it("closes the popover and shows an alert when popover Re-detect fails", async () => {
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
    runtime.server.on("POST", redetectPath, () =>
      teamHubErrorResponse(
        502,
        "DOWNLOAD_SOURCE_FAILED",
        "The Computer could not re-detect its download source",
      ),
    );
    renderControl(runtime);

    await openDropdown();
    const popover = document.querySelector("[data-download-source-popover]");
    expect(popover).not.toBeNull();
    fireEvent.click(
      within(popover as HTMLElement).getByRole("button", { name: "Re-detect" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });
    expect(document.querySelector("[data-download-source-popover]")).toBeNull();
    const alert = await screen.findByRole("alert");
    expect(alert).toBeVisible();
    expect(alert).toHaveTextContent(
      "The download source could not be changed.",
    );
  });

  it("suppresses the Re-detect tooltip when offline or read-only and shows it when unlocked", async () => {
    const offlineRuntime = createTestTeamHubRuntime();
    offlineRuntime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "probe" as const,
      online: false,
      preference: "auto" as const,
      viewer_is_owner: true,
    }));
    renderControl(offlineRuntime);
    expect(
      await screen.findByRole("button", { name: "Re-detect" }),
    ).toBeDisabled();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    cleanup();

    const readOnlyRuntime = createTestTeamHubRuntime();
    readOnlyRuntime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "probe" as const,
      online: true,
      preference: "auto" as const,
      viewer_is_owner: false,
    }));
    renderControl(readOnlyRuntime);
    expect(
      await screen.findByRole("button", { name: "Re-detect" }),
    ).toBeDisabled();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    cleanup();

    const unlockedRuntime = createTestTeamHubRuntime();
    unlockedRuntime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "probe" as const,
      online: true,
      preference: "auto" as const,
      viewer_is_owner: true,
    }));
    renderControl(unlockedRuntime);
    expect(
      await screen.findByRole("button", { name: "Re-detect" }),
    ).toBeEnabled();
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Re-detect fastest mirror",
    );

    cleanup();

    const manualRuntime = createTestTeamHubRuntime();
    manualRuntime.server.on("GET", sourcePath, () => ({
      computer_id: computerId,
      effective_region: "cn" as const,
      env_forced: false,
      method: "user" as const,
      online: true,
      preference: "cn" as const,
      viewer_is_owner: true,
    }));
    renderControl(manualRuntime);
    expect(
      await screen.findByRole("button", { name: "Re-detect" }),
    ).toBeDisabled();
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Available in Auto mode",
    );
  });

  it("wires each option button aria-describedby to its hint element", async () => {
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
    renderControl(runtime);

    const { listbox } = await openDropdown();
    const expected = [
      { hint: "Using ModelScope (detected)", name: "Auto" },
      { hint: "China mirror", name: "ModelScope" },
      { hint: "Official global hub", name: "Hugging Face" },
    ];
    for (const item of expected) {
      const option = within(listbox).getByRole("option", { name: item.name });
      const hintId = option.getAttribute("aria-describedby");
      expect(hintId).toBeTruthy();
      const hintElement = hintId ? document.getElementById(hintId) : null;
      expect(hintElement).toHaveTextContent(item.hint);
      expect(option).toHaveAccessibleDescription(item.hint);
    }
  });
});
