import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { WikiRefreshFailureReason } from "./wiki-refresh";
import { clearAllWikiRefreshDismissals } from "./wiki-refresh-dismissal";
import {
  WikiRefreshBanner,
  WikiRefreshFailureNotice,
} from "./wiki-refresh-status";

afterEach(() => {
  clearAllWikiRefreshDismissals();
});

describe("WikiRefreshBanner", () => {
  it("shows one quiet line only while a refresh writes pages", () => {
    const { rerender } = render(<WikiRefreshBanner refreshing />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Another Me is writing your Wiki",
    );
    expect(screen.getByRole("status")).not.toHaveTextContent(/ready/u);

    rerender(<WikiRefreshBanner refreshing={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("WikiRefreshFailureNotice", () => {
  function renderNotice(
    props: Partial<Parameters<typeof WikiRefreshFailureNotice>[0]> = {},
  ) {
    return render(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          hasPublishedWiki
          latestRefreshId="refresh-1"
          refreshing={false}
          tenantId="tenant-northstar"
          {...props}
        />
      </MemoryRouter>,
    );
  }

  it("hides transient generic failures when a published Wiki already exists", () => {
    renderNotice({ failureReason: undefined, hasPublishedWiki: true });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a collapsed indicator for initial-build generic failures without a Settings link", () => {
    renderNotice({
      failureReason: "future_reason" as WikiRefreshFailureReason,
      hasPublishedWiki: false,
    });
    const trigger = screen.getByRole("button", {
      name: "Wiki couldn't update right now.",
    });
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki couldn't update right now.",
    );
    expect(
      screen.queryByRole("link", { name: "Open Settings › Computers" }),
    ).toBeNull();
  });

  it.each([
    [
      "runtime_incompatible",
      "Wiki update paused — update your local Runtime or check its model setting.",
    ],
    [
      "runtime_auth_required",
      "Wiki update paused — sign in to your local Runtime to resume.",
    ],
    [
      "runtime_unavailable",
      "Wiki update paused — your local Runtime isn't ready right now.",
    ],
    [
      "computer_offline",
      "Wiki hasn't updated because your Computer was offline. Open Linger on your Computer to resume.",
    ],
  ] as const)(
    "reveals actionable guidance and Settings link for %s",
    (reason, detail) => {
      renderNotice({ failureReason: reason });
      const trigger = screen.getByRole("button", { name: detail });
      expect(screen.queryByRole("alert")).toBeNull();

      fireEvent.click(trigger);
      expect(screen.getByRole("alert")).toHaveTextContent(detail);
      expect(
        screen.getByRole("link", { name: "Open Settings › Computers" }),
      ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");
    },
  );

  it("keeps the popover pinned when clicking a hovered trigger and opens on first touch tap", () => {
    renderNotice({ failureReason: "runtime_auth_required" });
    const trigger = screen.getByRole("button", {
      name: /sign in to your local Runtime/,
    });

    // Mouse hover opens the popover; clicking pins it open instead of closing it.
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("alert")).toBeVisible();
    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("alert")).toBeVisible();

    // A second click toggles the pinned popover closed.
    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.pointerUp(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("alert")).toBeNull();

    // Touch tap focuses the button before click; the first tap still opens it.
    fireEvent.pointerEnter(trigger, { pointerType: "touch" });
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "touch" });
    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("closes on Escape even when focus is inside the popover without reopening", () => {
    renderNotice({ failureReason: "runtime_auth_required" });
    const trigger = screen.getByRole("button", {
      name: /sign in to your local Runtime/,
    });
    fireEvent.click(trigger);
    const link = screen.getByRole("link", {
      name: "Open Settings › Computers",
    });
    link.focus();
    expect(document.activeElement).toBe(link);

    fireEvent.keyDown(link, { key: "Escape" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps a pinned popover open when clicking text inside it and recovers keyboard focus after pointer drag-off", () => {
    renderNotice({ failureReason: "runtime_auth_required" });
    const trigger = screen.getByRole("button", {
      name: /sign in to your local Runtime/,
    });

    // Pin open via touch tap, then blur with relatedTarget === null (as when
    // tapping non-focusable message prose inside the popover).
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "touch" });
    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent.blur(trigger, { relatedTarget: null });
    expect(screen.getByRole("alert")).toBeVisible();

    // Tapping outside closes the pinned popover.
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("alert")).toBeNull();

    // Pressing down and dragging off the trigger must not disable later Tab focus.
    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    fireEvent.focus(trigger);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("persists dismissal in memory when sessionStorage writes fail while reads still succeed", () => {
    const originalSetItem = Storage.prototype.setItem;
    const setItemError = new DOMException(
      "Quota exceeded",
      "QuotaExceededError",
    );
    Storage.prototype.setItem = () => {
      throw setItemError;
    };
    try {
      renderNotice({
        failureReason: "runtime_auth_required",
        latestRefreshId: "refresh-quota",
      });
      fireEvent.click(
        screen.getByRole("button", { name: /sign in to your local Runtime/ }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Dismiss Wiki update notice" }),
      );
      expect(
        screen.queryByRole("button", { name: /sign in to your local Runtime/ }),
      ).toBeNull();
    } finally {
      Storage.prototype.setItem = originalSetItem;
    }
  });

  it("resets open state across refresh cycles and tenant switches", () => {
    const { rerender } = renderNotice({
      failureReason: "runtime_auth_required",
      latestRefreshId: "refresh-1",
    });
    fireEvent.click(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    );
    expect(screen.getByRole("alert")).toBeVisible();

    // A refresh cycle unmounts the notice; the next failure starts collapsed.
    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed={false}
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          failureReason="runtime_auth_required"
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing={false}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    // Switching tenants while open also starts collapsed.
    fireEvent.click(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    );
    expect(screen.getByRole("alert")).toBeVisible();
    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          failureReason="runtime_auth_required"
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing={false}
          tenantId="tenant-other"
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("persists dismissal for the same refresh failure and reappears on a newer failure", () => {
    const { rerender } = renderNotice({
      failureReason: "runtime_auth_required",
      latestRefreshId: "refresh-1",
    });
    fireEvent.click(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    );
    const dismissButton = screen.getByRole("button", {
      name: "Dismiss Wiki update notice",
    });
    expect(dismissButton).toHaveAttribute("data-voice-close", "");

    fireEvent.click(dismissButton);
    expect(
      screen.queryByRole("button", { name: /sign in to your local Runtime/ }),
    ).toBeNull();

    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          failureReason="runtime_auth_required"
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing={false}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    ).toBeVisible();
  });
});
