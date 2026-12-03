import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopChangelogFeed,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCatalog from "@/i18n/locales/zh-CN.json";

import { DesktopChangelogDialog } from "./desktop-changelog-dialog";
import { DesktopUpdateCapsule } from "./desktop-update-capsule";
import { DesktopUpdateProvider } from "./desktop-update-provider";

const desktopWindow = window as { lingerDesktop?: unknown };

const SAMPLE_FEED: DesktopChangelogFeed = {
  schema: 1,
  generatedAt: "2026-12-02T08:00:00.000Z",
  releases: [
    {
      version: "0.1.16",
      publishedAt: "2026-12-02",
      zh: {
        headline: "2+1 hot updates (zh)",
        highlights: [
          {
            icon: "zap",
            title: "Modular hot updates (zh)",
            summary: "Independent web and backend upgrades (zh).",
            image: "https://example.com/release-preview.png",
          },
          {
            icon: "sparkles",
            title: "Refined recovery screens (zh)",
            summary: "Minimal recovery layout with diagnostics drawer (zh).",
          },
          {
            icon: "layout",
            title: "Built-in release notes (zh)",
            summary: "Preview highlights before updating (zh).",
          },
        ],
        fixes: [
          "Fixed background service cleanup on quit (zh)",
          "Fixed orphan processes without tray (zh)",
        ],
      },
      en: {
        headline: "2+1 incremental updates and recovery polish",
        highlights: [
          {
            icon: "zap",
            title: "2+1 modular hot updates",
            summary:
              "Web and local services update independently with health gates and automatic rollback.",
            image: "https://example.com/release-preview.png",
          },
          {
            icon: "sparkles",
            title: "Refined recovery screens",
            summary:
              "Minimal visual recovery with diagnostic logs tucked cleanly inside a drawer.",
          },
          {
            icon: "layout",
            title: "Built-in release notes",
            summary:
              "Preview highlights before updating and see one quiet confirmation afterward.",
          },
        ],
        fixes: [
          "Fixed local background services lingering after an explicit Quit",
          "Fixed orphan processes when closing the wizard without a system tray",
        ],
      },
    },
    {
      version: "0.1.15",
      publishedAt: "2026-12-01",
      zh: {
        headline: "Direct Pi runtime (zh)",
        highlights: [
          {
            icon: "cpu",
            title: "Direct built-in Pi runtime (zh)",
            summary: "Removed proxy layer (zh).",
          },
        ],
        fixes: [],
      },
      en: {
        headline: "Direct Pi runtime and Models settings",
        highlights: [
          {
            icon: "cpu",
            title: "Direct built-in Pi runtime",
            summary: "Removed the proxy layer for faster responses.",
          },
        ],
        fixes: [],
      },
    },
  ],
};

function installMockDesktop({
  state,
  info = {
    shellVersion: "0.1.15",
    appVersion: "0.1.15",
    channel: "stable",
    lastSeenChangelogVersion: "0.1.15",
  },
  feed = SAMPLE_FEED,
}: {
  state: DesktopUpdateState;
  info?: DesktopVersionInfo;
  feed?: DesktopChangelogFeed | null;
}) {
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  let currentInfo = { ...info };
  const off = vi.fn(() => {
    listener = undefined;
  });
  const update = {
    getState: vi.fn(async () => state),
    getInfo: vi.fn(async () => ({ ...currentInfo })),
    onState: vi.fn((callback: (next: DesktopUpdateState) => void) => {
      listener = callback;
      return off;
    }),
    install: vi.fn(async () => {}),
    check: vi.fn(async () => {}),
    getChangelog: vi.fn(async () => feed),
    markChangelogSeen: vi.fn(async (version: string) => {
      currentInfo = { ...currentInfo, lastSeenChangelogVersion: version };
      return { ...currentInfo };
    }),
    dismissRollbackNotice: vi.fn(async () => {
      const { rollbackNotice: _removed, ...rest } = currentInfo;
      currentInfo = rest;
    }),
  };
  desktopWindow.lingerDesktop = { version: info.shellVersion, update };
  return {
    update,
    off,
    push: (next: DesktopUpdateState) => act(() => listener?.(next)),
    setInfo: (next: DesktopVersionInfo) => {
      currentInfo = { ...next };
    },
  };
}

function renderUpdateUi() {
  return render(
    <DesktopUpdateProvider>
      <DesktopUpdateCapsule />
      <DesktopChangelogDialog />
    </DesktopUpdateProvider>,
  );
}

afterEach(() => {
  delete desktopWindow.lingerDesktop;
  resetLanguageForTest();
});

describe("Desktop update capsule and changelog monograph", () => {
  it("stays silent in browsers and on idle desktop sessions with seen changelog", async () => {
    const browserView = renderUpdateUi();
    expect(screen.queryByTestId("desktop-update-capsule")).toBeNull();
    browserView.unmount();

    const { update } = installMockDesktop({ state: { kind: "idle" } });
    renderUpdateUi();
    await vi.waitFor(() => expect(update.getState).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("desktop-update-capsule")).toBeNull();
  });

  it("seeds lastSeenChangelogVersion silently on a fresh install without popping a post-update capsule", async () => {
    const { update } = installMockDesktop({
      state: { kind: "idle" },
      info: {
        shellVersion: "0.1.16",
        appVersion: "0.1.16",
        channel: "stable",
      },
    });
    renderUpdateUi();
    await vi.waitFor(() =>
      expect(update.markChangelogSeen).toHaveBeenCalledWith("0.1.16"),
    );
    expect(screen.queryByTestId("desktop-update-capsule")).toBeNull();
  });

  it("renders a ready capsule, opens the Swiss editorial dialog, switches versions, degrades failed images, and supports guarded Enter install", async () => {
    const { update, off } = installMockDesktop({
      state: {
        kind: "ready",
        version: "0.1.16",
        scope: "web",
        action: "reload-page",
      },
    });
    const view = renderUpdateUi();

    const capsule = await screen.findByTestId("desktop-update-capsule");
    expect(capsule).toHaveTextContent("0.1.16 ready");
    expect(update.onState).toHaveBeenCalledOnce();
    expect(update.getChangelog).not.toHaveBeenCalled();

    fireEvent.click(
      within(capsule).getByRole("button", { name: "See changes" }),
    );

    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    expect(update.getChangelog).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(dialog).toHaveTextContent("2+1 modular hot updates"),
    );
    expect(dialog).toHaveTextContent("Linger 0.1.16");
    expect(dialog).toHaveTextContent("Hot update · No restart");
    expect(dialog).toHaveTextContent("01");
    expect(dialog).toHaveTextContent("02");
    expect(dialog).toHaveTextContent("03");

    // Initial focus lands on the dialog container so Enter triggers install,
    // while IME composition and interactive buttons are never hijacked.
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Enter", isComposing: true });
    fireEvent.keyDown(dialog, { key: "Enter", keyCode: 229 });
    expect(update.install).not.toHaveBeenCalled();

    const laterButton = within(dialog).getByRole("button", { name: "Later" });
    laterButton.focus();
    fireEvent.keyDown(laterButton, { key: "Enter" });
    expect(update.install).not.toHaveBeenCalled();

    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Enter" });
    expect(update.install).toHaveBeenCalledOnce();

    // Optional highlight image degrades cleanly on load error.
    const previewImg = dialog.querySelector(
      "img[src='https://example.com/release-preview.png']",
    );
    expect(previewImg).not.toBeNull();
    fireEvent.error(previewImg!);
    expect(
      dialog.querySelector(
        "img[src='https://example.com/release-preview.png']",
      ),
    ).toBeNull();

    // Collapsible fixes toggle open and closed.
    const fixesToggle = within(dialog).getByRole("button", { name: /Fixes/i });
    expect(fixesToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(fixesToggle);
    expect(fixesToggle).toHaveAttribute("aria-expanded", "true");
    expect(dialog).toHaveTextContent(
      "Fixed local background services lingering after an explicit Quit",
    );

    // ArrowDown switches to the previous version and resets fixes; clicking
    // Got it on an already-seen version does not rewrite markChangelogSeen.
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(dialog).toHaveTextContent("Linger 0.1.15");
    expect(dialog).toHaveTextContent("Direct built-in Pi runtime");
    expect(within(dialog).queryByRole("button", { name: /Fixes/i })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Got it" }));
    expect(update.markChangelogSeen).not.toHaveBeenCalled();

    view.unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it("shows honest waiting state and keeps installing progress locked across version switches", async () => {
    const { push } = installMockDesktop({
      state: {
        kind: "waiting",
        version: "0.1.16",
        scope: "backend",
        action: "restart-services",
      },
    });
    renderUpdateUi();

    const capsule = await screen.findByTestId("desktop-update-capsule");
    fireEvent.click(within(capsule).getByRole("button", { name: "View" }));

    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    expect(dialog).toHaveTextContent("Waiting for active task or voice");
    expect(
      within(dialog).getByRole("button", { name: "Waiting…" }),
    ).toBeDisabled();
    expect(
      within(dialog).queryByRole("button", { name: "Apply now" }),
    ).toBeNull();

    // While installing, close stays disabled and switching to another version
    // still shows the applying progress bar instead of a dead Got it button.
    push({
      kind: "installing",
      version: "0.1.16",
      scope: "backend",
      action: "restart-services",
    });
    expect(dialog).toHaveTextContent("Applying update…");
    expect(
      within(dialog).getByRole("button", { name: "Close" }),
    ).toBeDisabled();

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(dialog).toHaveTextContent("Linger 0.1.15");
    expect(dialog).toHaveTextContent("Applying update…");
    expect(within(dialog).queryByRole("button", { name: "Got it" })).toBeNull();
  });

  it("shows download progress with changed modules and percentage", async () => {
    installMockDesktop({
      state: {
        kind: "downloading",
        version: "0.1.16",
        scope: "backend",
        progress: {
          bytesDownloaded: 14_200_000,
          bytesTotal: 20_800_000,
          changedModules: ["web", "backend"],
        },
      },
    });
    renderUpdateUi();

    const capsule = await screen.findByTestId("desktop-update-capsule");
    expect(capsule).toHaveTextContent("68%");
    fireEvent.click(within(capsule).getByRole("button", { name: "Progress" }));

    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    expect(dialog).toHaveTextContent("Downloading (web + backend)");
    expect(dialog).toHaveTextContent("68%");
  });

  it("shows one-shot post-update capsule and marks changelog seen once on Got it or dismiss", async () => {
    const { update } = installMockDesktop({
      state: { kind: "idle" },
      info: {
        shellVersion: "0.1.15",
        appVersion: "0.1.16",
        channel: "stable",
        lastSeenChangelogVersion: "0.1.15",
      },
    });
    renderUpdateUi();

    const capsule = await screen.findByTestId("desktop-update-capsule");
    expect(capsule).toHaveTextContent("Updated to 0.1.16");
    fireEvent.click(
      within(capsule).getByRole("button", { name: "What's new" }),
    );
    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Got it" }));

    expect(update.markChangelogSeen).toHaveBeenCalledTimes(1);
    expect(update.markChangelogSeen).toHaveBeenCalledWith("0.1.16");
    expect(screen.queryByTestId("desktop-update-capsule")).toBeNull();
  });

  it("does not trigger a false Updated capsule after a post-commit rollback to an older version", async () => {
    const { update } = installMockDesktop({
      state: { kind: "idle" },
      info: {
        shellVersion: "0.1.15",
        appVersion: "0.1.15",
        channel: "stable",
        lastSeenChangelogVersion: "0.1.16",
        rollbackNotice: {
          fromVersion: "0.1.16",
          toVersion: "0.1.15",
          reason: "Crash watchdog rollback",
        },
      },
    });
    renderUpdateUi();

    const capsule = await screen.findByTestId("desktop-update-capsule");
    expect(capsule).toHaveTextContent("Rolled back to 0.1.15");
    fireEvent.click(within(capsule).getByRole("button", { name: "Details" }));

    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    const banner = within(dialog).getByRole("status");
    // Rollback banner uses an icon dismiss control instead of duplicating "Got it".
    expect(
      within(dialog).getAllByRole("button", { name: "Got it" }),
    ).toHaveLength(1);
    fireEvent.click(
      within(banner).getByRole("button", { name: "Dismiss rollback notice" }),
    );

    expect(update.dismissRollbackNotice).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(update.markChangelogSeen).toHaveBeenCalledWith("0.1.15"),
    );
    expect(screen.queryByTestId("desktop-update-capsule")).toBeNull();
    expect(dialog).not.toHaveTextContent("Just updated");
  });

  it("gives active updates precedence over an unacknowledged or dismissed rollback notice", async () => {
    const { push } = installMockDesktop({
      state: { kind: "idle" },
      info: {
        shellVersion: "0.1.15",
        appVersion: "0.1.15",
        channel: "stable",
        lastSeenChangelogVersion: "0.1.15",
        rollbackNotice: {
          fromVersion: "0.1.16",
          toVersion: "0.1.15",
          reason: "Health probe timeout",
        },
      },
    });
    renderUpdateUi();

    const rollbackCapsule = await screen.findByTestId("desktop-update-capsule");
    expect(rollbackCapsule).toHaveTextContent("Rolled back to 0.1.15");
    // Dismiss the rollback capsule without calling dismissRollbackNotice().
    fireEvent.click(
      within(rollbackCapsule).getByRole("button", {
        name: "Dismiss update notification",
      }),
    );
    expect(screen.queryByTestId("desktop-update-capsule")).toBeNull();

    // A subsequent ready hotfix still appears in the capsule and opens on the
    // new version while keeping the rollback banner visible alongside status.
    push({
      kind: "ready",
      version: "0.1.17",
      scope: "web",
      action: "reload-page",
    });
    const hotfixCapsule = await screen.findByTestId("desktop-update-capsule");
    expect(hotfixCapsule).toHaveTextContent("0.1.17 ready");
    fireEvent.click(
      within(hotfixCapsule).getByRole("button", { name: "See changes" }),
    );
    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    expect(dialog).toHaveTextContent("Linger 0.1.17");
    expect(dialog).toHaveTextContent("Health probe timeout");
  });

  it("retries directly from a failed capsule and renders fallback notes when changelog is missing", async () => {
    const { update, push } = installMockDesktop({
      state: {
        kind: "failed",
        error: "ETIMEDOUT",
      },
      feed: null,
    });
    renderUpdateUi();

    const failedCapsule = await screen.findByTestId("desktop-update-capsule");
    expect(failedCapsule).toHaveTextContent("Update failed");
    fireEvent.click(
      within(failedCapsule).getByRole("button", { name: "Retry" }),
    );
    expect(update.check).toHaveBeenCalledOnce();

    push({
      kind: "available",
      version: "0.2.0",
      scope: "shell",
      action: "download-shell",
    });
    const availCapsule = await screen.findByTestId("desktop-update-capsule");
    fireEvent.click(
      within(availCapsule).getByRole("button", { name: "Download" }),
    );

    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    await vi.waitFor(() =>
      expect(dialog).toHaveTextContent("Detailed release notes unavailable"),
    );
    expect(dialog).toHaveTextContent("New installer required");
  });

  it("formats dates via Intl.DateTimeFormat and renders zh-CN capsule and changelog copy", async () => {
    await setLanguage("zh-CN");
    installMockDesktop({
      state: {
        kind: "ready",
        version: "0.1.16",
        scope: "web",
        action: "reload-page",
      },
    });
    renderUpdateUi();

    const zh = zhCatalog.desktopChangelog;
    const capsule = await screen.findByTestId("desktop-update-capsule");
    expect(capsule).toHaveTextContent("0.1.16");
    fireEvent.click(
      within(capsule).getByRole("button", { name: zh.capsuleReadyAction }),
    );

    const dialog = await screen.findByTestId("desktop-changelog-dialog");
    await vi.waitFor(() =>
      expect(dialog).toHaveTextContent("Modular hot updates (zh)"),
    );
    expect(dialog).toHaveTextContent(zh.scopeReloadPage);
    expect(dialog).toHaveTextContent(zh.reloadToUpdate);
    expect(dialog).toHaveTextContent("12\u67082\u65e5");
  });
});
