import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-client";

const navigateMock = vi.fn();
let currentNavigate = navigateMock;
let currentRouteError: unknown;
let currentLocation: { key?: string; pathname: string } = {
  key: "loc-1",
  pathname: "/t/tenant-1/rooms",
};
let currentParams: { roomId?: string; tenantId?: string } = {
  tenantId: "tenant-1",
};

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    NavLink: ({ children }: { children?: unknown }) => <>{children}</>,
    useLocation: () => currentLocation,
    useNavigate: () => currentNavigate,
    useParams: () => currentParams,
    useRouteError: () => currentRouteError,
  };
});

import { FullPageRouteErrorSurface } from "./route-error-surfaces";

function makeTeamHubError(status: number) {
  return new TeamHubError({
    code: `HTTP_${status}`,
    message: `status ${status}`,
    status,
  });
}

function makeRouteErrorResponse(status: number) {
  return {
    data: null,
    internal: false,
    status,
    statusText: `HTTP ${status}`,
  };
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value,
  });
}

async function renderErrorSurface() {
  const view = render(<FullPageRouteErrorSurface />);
  await act(async () => {
    await Promise.resolve();
  });
  return view;
}

describe("FullPageRouteErrorSurface auto-recovery and v2 states", () => {
  beforeEach(async () => {
    await import("./full-page-route-error-view");
    vi.useFakeTimers();
    navigateMock.mockReset();
    currentNavigate = navigateMock;
    currentRouteError = undefined;
    currentLocation = { key: "loc-1", pathname: "/t/tenant-1/rooms" };
    currentParams = { tenantId: "tenant-1" };
    window.sessionStorage.clear();
    setOnline(true);
    document.documentElement.removeAttribute("data-desktop-shell");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-desktop-shell");
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it.each([
    [
      "TeamHubError 408 (AUTHENTICATION_TIMEOUT)",
      () =>
        new TeamHubError({
          code: "AUTHENTICATION_TIMEOUT",
          message: "timed out",
          status: 408,
        }),
    ],
    [
      "TeamHubError AUTHENTICATION_TIMEOUT code",
      () =>
        new TeamHubError({
          code: "AUTHENTICATION_TIMEOUT",
          message: "timed out",
          status: 500,
        }),
    ],
    ["RouteErrorResponse 408", () => makeRouteErrorResponse(408)],
    ["TeamHubError 502", () => makeTeamHubError(502)],
    ["TeamHubError 503", () => makeTeamHubError(503)],
    ["TeamHubTransportError", () => new TeamHubTransportError()],
    ["RouteErrorResponse 503", () => makeRouteErrorResponse(503)],
  ])(
    "polls /readyz with 5s/10s backoff for %s, enters recovered state, and reloads",
    async (_label, buildError) => {
      currentRouteError = buildError();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }));

      await renderErrorSurface();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetchSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "/readyz",
        expect.objectContaining({ method: "HEAD", cache: "no-store" }),
      );
      expect(navigateMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(9_999);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("status", { name: "TeamHub loading error" }),
      ).toHaveAttribute("data-state", "recovered");
      expect(
        screen.getByRole("status", { name: "TeamHub loading error" }),
      ).not.toHaveAttribute("data-route-error-surface");
      expect(screen.getByText("Back online")).toBeInTheDocument();

      await vi.advanceTimersByTimeAsync(650);
      expect(navigateMock).toHaveBeenCalledTimes(1);
      expect(navigateMock).toHaveBeenCalledWith(0);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    },
  );

  it.each([200, 401])(
    "falls back to /v0/me when /readyz returns 404 and reloads on %i",
    async (meStatus) => {
      currentRouteError = makeTeamHubError(502);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: meStatus }));

      await renderErrorSurface();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        "/readyz",
        expect.objectContaining({ method: "HEAD", cache: "no-store" }),
      );
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        "/v0/me",
        expect.objectContaining({ method: "GET", cache: "no-store" }),
      );

      await vi.advanceTimersByTimeAsync(650);
      expect(navigateMock).toHaveBeenCalledTimes(1);
      expect(navigateMock).toHaveBeenCalledWith(0);
    },
  );

  it.each([
    ["TeamHubError 403", () => makeTeamHubError(403)],
    ["TeamHubError 404", () => makeTeamHubError(404)],
    ["TeamHubError 500", () => makeTeamHubError(500)],
    ["generic Error", () => new Error("render boom")],
  ])("does not auto-probe for %s", async (_label, buildError) => {
    currentRouteError = buildError();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await renderErrorSurface();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("does not treat a 408 response from /v0/me fallback as backend ready", async () => {
    currentRouteError = new TeamHubError({
      code: "AUTHENTICATION_TIMEOUT",
      message: "timed out",
      status: 408,
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 408 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await renderErrorSurface();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(navigateMock).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(650);
    expect(navigateMock).toHaveBeenCalledWith(0);
  });

  it("defers probing while the tab is hidden and resumes on visibilitychange", async () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    currentRouteError = new TeamHubTransportError();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await renderErrorSurface();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(650);
    expect(navigateMock).toHaveBeenCalledWith(0);
  });

  it("probes immediately when transitioning from hidden to visible before the countdown finishes", async () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    currentRouteError = new TeamHubError({
      code: "AUTHENTICATION_TIMEOUT",
      message: "timed out",
      status: 408,
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await renderErrorSurface();

    const main = screen.getByRole("alert", { name: "TeamHub loading error" });
    expect(main).toHaveAttribute("data-route-error-surface", "true");
    expect(screen.getByText("Retrying in 5s")).toBeInTheDocument();

    // Only 1s elapsed while hidden: countdown is still at 4s and no probe fired.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("status", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "recovered");
    await vi.advanceTimersByTimeAsync(650);
    expect(navigateMock).toHaveBeenCalledWith(0);
  });

  it("does not auto-probe on hidden-to-visible when paused, diagnostics are open, or error is non-transient", async () => {
    // 1. Paused transient error stays paused across hidden -> visible.
    currentRouteError = new TeamHubError({
      code: "AUTHENTICATION_TIMEOUT",
      message: "timed out",
      status: 408,
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));

    const pausedView = await renderErrorSurface();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    pausedView.unmount();

    // 2. Open diagnostics modal suppresses visibility auto-probe.
    const diagView = await renderErrorSurface();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    diagView.unmount();

    // 3. Non-transient 500 error does not auto-probe on visibilitychange.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    currentRouteError = makeTeamHubError(500);
    const nonTransientView = await renderErrorSurface();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    nonTransientView.unmount();
  });

  it("cancels pending timers and aborts in-flight probes on unmount", async () => {
    currentRouteError = makeTeamHubError(503);
    let capturedSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    const pendingMount = await renderErrorSurface();
    pendingMount.unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    const inFlightMount = await renderErrorSurface();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    inFlightMount.unmount();
    expect(capturedSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("stops auto-reloading after exhausting the per-path reload budget", async () => {
    currentRouteError = makeTeamHubError(502);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));

    const first = await renderErrorSurface();
    await vi.advanceTimersByTimeAsync(5_650);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = await renderErrorSurface();
    await vi.advanceTimersByTimeAsync(5_650);
    expect(navigateMock).toHaveBeenCalledTimes(2);
    second.unmount();

    const third = await renderErrorSurface();
    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "persistent");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(navigateMock).toHaveBeenCalledTimes(2);
    third.unmount();
  });

  it("does not reset the backoff timer when rerendered with a new navigate reference", async () => {
    currentRouteError = makeTeamHubError(503);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const view = await renderErrorSurface();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_500);
    const replacementNavigate = vi.fn();
    currentNavigate = replacementNavigate;
    view.rerender(<FullPageRouteErrorSurface />);

    await vi.advanceTimersByTimeAsync(6_499);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(650);
    expect(replacementNavigate).toHaveBeenCalledWith(0);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("omits the secondary room-list sidebar and renders local service state for localhost 503", async () => {
    currentRouteError = makeTeamHubError(503);
    const { container } = await renderErrorSurface();

    expect(
      container.querySelector(".app-secondary-navigation"),
    ).not.toBeInTheDocument();
    const main = screen.getByRole("alert", { name: "TeamHub loading error" });
    expect(main).toHaveAttribute("data-state", "local");
    expect(
      screen.getByText("Local service isn't responding"),
    ).toBeInTheDocument();
    const countdown = screen.getByText("Retrying in 5s");
    expect(countdown).toHaveAttribute("aria-live", "off");
    expect(container.querySelector("section")).not.toHaveAttribute("aria-live");
  });

  it("treats Desktop pointed at a remote host as unreachable rather than local service", async () => {
    document.documentElement.dataset.desktopShell = "";
    (
      window as {
        lingerDesktop?: { localServer?: { owned: () => Promise<boolean> } };
      }
    ).lingerDesktop = {
      localServer: {
        owned: vi.fn().mockResolvedValue(false),
      },
    };
    currentRouteError = makeTeamHubError(503);

    await renderErrorSurface();

    const main = screen.getByRole("alert", { name: "TeamHub loading error" });
    expect(main).toHaveAttribute("data-state", "unreachable");
    expect(screen.getByText("Can't reach Linger")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", {
      name: "Connection diagnostics",
    });
    expect(main.contains(dialog)).toBe(false);
    expect(screen.getByText("Service unreachable")).toBeInTheDocument();
  });

  it("pauses and resumes auto-retry countdown without probing while paused", async () => {
    currentRouteError = new TeamHubTransportError();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await renderErrorSurface();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(screen.getByText("Retrying in 3s")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(screen.getByText("Auto-retry paused")).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(screen.getByText("Retrying in 3s")).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("transitions to persistent state after 3 consecutive failures, omits broken disconnected Settings buttons, and copies diagnostics", async () => {
    currentRouteError = new TeamHubTransportError();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 503 }),
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    await renderErrorSurface();

    // 5s + 10s + 15s = 3 consecutive failed auto-probes -> persistent state
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(15_000);

    const main = screen.getByRole("alert", { name: "TeamHub loading error" });
    expect(main).toHaveAttribute("data-state", "persistent");
    expect(screen.getByText("Still can't reach Linger")).toBeInTheDocument();
    expect(screen.getByText("Tried 3 times")).toBeInTheDocument();
    // Persistent meta line does not render a disconnected Settings button.
    expect(
      main.querySelectorAll('button[type="button"]').length,
    ).toBeGreaterThan(0);
    expect(
      Array.from(main.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Settings",
      ),
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
    const dialog = screen.getByRole("dialog", {
      name: "Connection diagnostics",
    });
    expect(main.contains(dialog)).toBe(false);
    expect(screen.getByText("ERR_CONNECTION_REFUSED")).toBeInTheDocument();
    expect(
      Array.from(dialog.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Settings",
      ),
    ).toBe(false);

    const copyButtons = screen.getAllByRole("button", {
      name: "Copy diagnostics",
    });
    fireEvent.click(copyButtons[copyButtons.length - 1]!);
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("ERR_CONNECTION_REFUSED"),
    );
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("resets surface state when navigating to a different route error", async () => {
    currentRouteError = new TeamHubTransportError();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 503 }),
    );

    const view = await renderErrorSurface();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "persistent");

    currentLocation = { key: "loc-2", pathname: "/t/tenant-1/rooms/room-2" };
    currentRouteError = makeTeamHubError(500);
    view.rerender(<FullPageRouteErrorSurface />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "unreachable");
    expect(screen.queryByText("Tried 3 times")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Diagnostics" }),
    ).not.toBeInTheDocument();
  });

  it("disables the Rooms rail control on tenantless routes with 403/404", async () => {
    currentParams = {};
    currentLocation = { key: "loc-root", pathname: "/" };
    currentRouteError = makeTeamHubError(403);

    await renderErrorSurface();

    expect(screen.getByRole("button", { name: "Rooms" })).toBeDisabled();
  });

  it("handles offline state and probes automatically when browser returns online", async () => {
    setOnline(false);
    currentRouteError = new TeamHubTransportError();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await renderErrorSurface();

    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "offline");
    expect(screen.getByText("You're offline")).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    setOnline(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("status", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "recovered");
  });

  it("supports Enter and R keyboard shortcuts and disables them while diagnostics modal is open", async () => {
    currentRouteError = new TeamHubTransportError();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await renderErrorSurface();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText("Connection diagnostics")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "r" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter" });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.keyDown(window, { key: "R" });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(
      screen.getByRole("status", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "recovered");

    fireEvent.keyDown(window, { key: "Enter" });
    expect(navigateMock).toHaveBeenCalledWith(0);
  });
});

describe("FullPageRouteErrorSurface chunk-load failure fallback", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    navigateMock.mockReset();
    currentNavigate = navigateMock;
    currentRouteError = makeRouteErrorResponse(503);
    currentLocation = { key: "loc-chunk-1", pathname: "/t/tenant-1/rooms" };
    currentParams = { tenantId: "tenant-1" };
    window.sessionStorage.clear();
    setOnline(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps /readyz auto-recovery active when the v2 error chunk fails to load", async () => {
    const contentModule = await import("./route-error-content");
    vi.spyOn(contentModule.fullPageErrorViewImporter, "load").mockRejectedValue(
      new Error("ChunkLoadError: failed to fetch dynamic module"),
    );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));

    const { FullPageRouteErrorSurface: Surface } =
      await import("./route-error-surfaces");
    render(<Surface />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();

    // Also verifies /readyz 404 -> GET /v0/me fallback works in inline fallback mode.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      "/v0/me",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(navigateMock).toHaveBeenCalledWith(0);
  });

  it("retries loading the v2 chunk on online instead of poisoning the lazy loader", async () => {
    setOnline(false);
    const contentModule = await import("./route-error-content");
    const actualView = await import("./full-page-route-error-view");
    const loadSpy = vi
      .spyOn(contentModule.fullPageErrorViewImporter, "load")
      .mockRejectedValueOnce(new Error("ChunkLoadError: offline"))
      .mockResolvedValueOnce(actualView);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 503 }));

    const { FullPageRouteErrorSurface: Surface } =
      await import("./route-error-surfaces");
    render(<Surface />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadSpy).toHaveBeenCalledTimes(1);
    // Offline fallback renders without polling /readyz while offline.
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Connectivity returns: the loader retries cleanly and upgrades to the v2 surface.
    setOnline(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-state", "local");
  });

  it("probes immediately and retries loading the v2 chunk on hidden-to-visible in fallback mode", async () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    const { TeamHubError: ResetTeamHubError } =
      await import("@/features/teamhub/teamhub-client");
    currentRouteError = new ResetTeamHubError({
      code: "AUTHENTICATION_TIMEOUT",
      message: "timed out",
      status: 408,
    });
    const contentModule = await import("./route-error-content");
    const loadSpy = vi
      .spyOn(contentModule.fullPageErrorViewImporter, "load")
      .mockRejectedValue(new Error("ChunkLoadError: hidden"));
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const { FullPageRouteErrorSurface: Surface } =
      await import("./route-error-surfaces");
    render(<Surface />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.getByRole("alert", { name: "TeamHub loading error" }),
    ).toHaveAttribute("data-route-error-surface", "true");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSpy).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith(0);
  });
});
