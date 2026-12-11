import { sleep } from "@linger/service-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTeamHubApi } from "@/features/teamhub/teamhub-api";
import { fetchDouble } from "@/features/teamhub/teamhub-client-test-support";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";

import { browserConnectionQueryKey } from "./browser-connection-api";
import { ComputerBrowserConnection } from "./computer-browser-connection";

const tenantId = "tenant-northstar";
const computerId = "computer-mac";

const mac = {
  computer_id: computerId,
  display_name: "Alice's Mac",
  status: "online",
};

const isolatedPairingReady: TeamHubBrowserConnectionStatus = {
  extension_installed: true,
  mode: "isolated",
  pairing_supported: true,
  platform: "darwin",
  state: "isolated",
};

interface Deferred<T> {
  promise: Promise<T>;
  reject: (reason?: unknown) => void;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function rejectRequest(
  requests: Deferred<TeamHubBrowserConnectionStatus>[],
  index: number,
  error: TeamHubError,
) {
  const request = requests[index];
  if (!request) throw new Error(`Expected status request at index ${index}`);
  request.reject(error);
}

type StatusHandler = () => Promise<TeamHubBrowserConnectionStatus>;

function setup(
  getStatus: StatusHandler,
  variant: "row" | "summary" = "summary",
  online = true,
) {
  const statusCalls = vi.fn(getStatus);
  const api = createTeamHubApi({
    baseUrl: new URL("https://teamhub.test/"),
    fetchRequest: fetchDouble(async (url) => {
      const { pathname } = new URL(url);
      if (
        pathname !==
        `/v0/tenants/${tenantId}/local-computers/${computerId}/browser-connection`
      ) {
        throw new Error(`Unexpected path: ${pathname}`);
      }
      try {
        return Response.json(await statusCalls());
      } catch (error) {
        if (!(error instanceof TeamHubError)) throw error;
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: error.status },
        );
      }
    }),
    onAuthenticationRequired: vi.fn(),
  });
  const client = {
    api,
    listTenantLocalComputers: vi.fn().mockResolvedValue({ items: [mac] }),
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={{ client } as never}>
        <ComputerBrowserConnection
          computerId={computerId}
          online={online}
          tenantId={tenantId}
          variant={variant}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient, statusCalls };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ComputerBrowserConnection", () => {
  it("opens the dialog from the Access row and allows replacing a damaged saved connection without looping", async () => {
    const requests: Deferred<TeamHubBrowserConnectionStatus>[] = [];
    const invalidError = () =>
      new TeamHubError({
        code: "BROWSER_CONNECTION_INVALID",
        message:
          "The saved browser connection is invalid; connect the browser again",
        status: 502,
      });
    const { statusCalls } = setup(() => {
      const request = createDeferred<TeamHubBrowserConnectionStatus>();
      requests.push(request);
      return request.promise;
    }, "row");

    await waitFor(() => expect(requests).toHaveLength(1));
    rejectRequest(requests, 0, invalidError());

    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Connect Chrome",
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(
      await within(dialog).findByText("Checking browser status…"),
    ).toBeVisible();

    rejectRequest(requests, 1, invalidError());
    expect(
      await within(dialog).findByText(
        "The saved browser connection on this Computer is damaged. Connect Chrome again.",
      ),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Connect Chrome" }),
    ).toBeVisible();

    await sleep(0);
    expect(statusCalls).toHaveBeenCalledTimes(2);
  });

  it("reports Chrome in the Access summary only once connected", async () => {
    const { container, queryClient, unmount } = setup(
      async () => isolatedPairingReady,
    );
    await waitFor(() =>
      expect(
        queryClient.getQueryState<TeamHubBrowserConnectionStatus>(
          browserConnectionQueryKey(tenantId, computerId),
        )?.data?.state,
      ).toBe("isolated"),
    );
    expect(container).toBeEmptyDOMElement();
    unmount();

    const connected = async () => ({
      ...isolatedPairingReady,
      state: "connected" as const,
    });
    const summary = setup(connected);
    await waitFor(() =>
      expect(summary.container).toHaveTextContent("\u00b7 Chrome"),
    );
  });

  it("keeps an open dialog mounted if the Computer reports unsupported while open", async () => {
    let currentState: TeamHubBrowserConnectionStatus["state"] = "isolated";
    const { queryClient } = setup(
      async () => ({
        ...isolatedPairingReady,
        state: currentState,
      }),
      "row",
    );

    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Connect Chrome",
    });
    expect(dialog).toBeVisible();

    currentState = "unsupported";
    await queryClient.refetchQueries({
      queryKey: browserConnectionQueryKey(tenantId, computerId),
    });

    expect(
      await within(dialog).findByText(
        "This Computer can't use your browser. Agents use a separate browser without your sign-ins.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("dialog", { name: "Connect Chrome" }),
    ).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("hides the Access row when unsupported and keeps its dialog open on status errors", async () => {
    const { container, unmount } = setup(
      async () => ({
        ...isolatedPairingReady,
        pairing_supported: false,
        state: "unsupported",
      }),
      "row",
    );

    await waitFor(() => expect(container).toBeEmptyDOMElement());
    unmount();

    const requests: Deferred<TeamHubBrowserConnectionStatus>[] = [];
    const unsupportedError = () =>
      new TeamHubError({
        code: "BROWSER_CONNECTION_UNSUPPORTED",
        message: "Upgrade the Local Computer before connecting your browser",
        status: 409,
      });
    const { statusCalls } = setup(() => {
      const request = createDeferred<TeamHubBrowserConnectionStatus>();
      requests.push(request);
      return request.promise;
    }, "row");

    await waitFor(() => expect(requests).toHaveLength(1));
    rejectRequest(requests, 0, unsupportedError());

    expect(
      await screen.findByText(
        /Linger Computer on this Computer is out of date/,
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Connect Chrome",
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(
      await within(dialog).findByText("Checking browser status…"),
    ).toBeVisible();

    rejectRequest(requests, 1, unsupportedError());
    expect(
      await within(dialog).findByText(
        /Linger Computer on this Computer is out of date/,
      ),
    ).toBeVisible();
    await sleep(0);
    expect(statusCalls).toHaveBeenCalledTimes(2);
  });
});
