import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act as reactAct,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, Suspense } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  acceptTenantAgentUpdates,
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";

import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  macView,
  memoryPool,
  modelView,
} from "./local-models-test-support";

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const actionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

interface Fixture {
  actions: { body: unknown; computerId: string; modelId: string }[];
  refreshes: string[];
  runtime: TestTeamHubRuntime;
  views: Record<string, LocalModelsView>;
}

function setup(
  views: LocalModelsView[] = [labView(), macView()],
  inventory?: InventoryComputer[],
): Fixture {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers =
    inventory ??
    views.map((view) => ({
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    }));
  const fixture: Fixture = {
    actions: [],
    refreshes: [],
    runtime,
    views: Object.fromEntries(
      views.map((view) => [view.computer.computer_id, view]),
    ),
  };
  runtime.server
    // A Computer that cannot switch sources reports none: the library alone.
    .on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
      }),
    )
    .on("GET", viewPath, ({ params }) => {
      const view = fixture.views[params.computerId!];
      return view ?? teamHubErrorResponse(404, "LOCAL_COMPUTER_NOT_FOUND");
    })
    .on("POST", viewPath, ({ params }) => {
      fixture.refreshes.push(params.computerId!);
      return Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      );
    })
    .on("POST", actionPath, ({ body, params }) => {
      fixture.actions.push({
        body,
        computerId: params.computerId!,
        modelId: params.modelId!,
      });
      return Response.json(
        {
          action: (body as { action: string }).action,
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    });
  return fixture;
}

function inventoryComputer(view: LocalModelsView): InventoryComputer {
  const template = createTestTeamHubRuntime().seed.localComputers[0]!;
  return {
    ...template,
    computer_id: view.computer.computer_id,
    display_name: view.computer.display_name,
    status: view.computer.status,
  };
}

function CurrentSearch() {
  return <p>Address search: {useLocation().search}</p>;
}

// The page suspends until the Computer inventory loads, and React holds a
// revealed Suspense boundary for 300 ms; loading the inventory first renders
// the page at once.
async function renderPage(
  fixture: Fixture,
  search = "",
  options: { strictMode?: boolean } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await queryClient.ensureQueryData(
    localComputersQueryOptions(fixture.runtime.client, tenantId),
  );
  const router = createMemoryRouter(
    [
      {
        element: (
          <Suspense fallback={<p>Loading page</p>}>
            <ModelsPage />
            <CurrentSearch />
          </Suspense>
        ),
        path: "/t/:tenantId/settings/models",
      },
      {
        element: <p>Computers page</p>,
        path: "/t/:tenantId/settings/computers",
      },
      {
        element: <p>Another Me room</p>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/models${search}`] },
  );
  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={fixture.runtime}>
        <TeamHubEventSync />
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  render(options.strictMode ? <StrictMode>{tree}</StrictMode> : tree);
  return router;
}

function cards() {
  return within(
    screen.getByRole("region", { name: "Models & Keys" }),
  ).getAllByRole("article");
}

function card(name: string) {
  return cards().find(
    (item) => within(item).queryByRole("button", { name }) !== null,
  )!;
}

/** Each card as "name: status line", in page order. */
function statuses() {
  return cards().map((item) => {
    const toggle = within(item).getAllByRole("button")[0]!;
    const name = toggle.getAttribute("aria-label")!;
    const statusText =
      item.querySelector("[data-status-line]")?.textContent ??
      toggle.textContent.slice(name.length);
    return `${name}: ${statusText}`;
  });
}

async function findModels() {
  return screen.findByRole("region", { name: "Models & Keys" });
}

function publishSnapshot(fixture: Fixture, view: LocalModelsView) {
  fixture.views[view.computer.computer_id] = view;
  fixture.runtime.events.emitSignal({
    hint: {
      id: view.computer.computer_id,
      resource: "local-models",
      tenant_id: tenantId,
    },
    type: "resource.invalidated",
  });
}

/** One card's status line, without its model name. */
function statusOf(name: string) {
  return statuses()
    .find((line) => line.startsWith(`${name}: `))!
    .slice(name.length + 2);
}

/**
 * Holds every action request until the returned function answers it with
 * respond(), as a Computer that takes a while to decide.
 */
function holdActions(fixture: Fixture, respond: () => Response) {
  const held: (() => void)[] = [];
  fixture.runtime.server.on(
    "POST",
    actionPath,
    () => new Promise((resolve) => held.push(() => resolve(respond()))),
  );
  return () => {
    for (const release of held.splice(0)) release();
  };
}

function accepted(action: string) {
  return Response.json(
    { action, computer_id: "computer-lab", model_id: "held" },
    { status: 202 },
  );
}

function enableReadyPi(fixture: Fixture) {
  for (const computer of fixture.runtime.seed.localComputers) {
    computer.runtimes = [
      ...computer.runtimes.filter((runtime) => runtime.type !== "pi"),
      {
        models: [],
        status: "ready",
        type: "pi",
        version: "1.3.0",
      },
    ];
  }
}

function withModel(
  view: LocalModelsView,
  modelId: string,
  fields: Partial<LocalModelsView["models"][number]["model"]>,
): LocalModelsView {
  return {
    ...view,
    models: view.models.map((item) =>
      item.model.id === modelId
        ? { ...item, model: { ...item.model, ...fields } }
        : item,
    ),
  };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("LocalModelsPage", () => {
  it("lists every model once with its status, as the Computer reported it", async () => {
    await renderPage(setup());
    await findModels();

    expect(statuses()).toEqual([
      "Qwen3 Coder 30B: Loaded · GPU 0 · 21.4 GB",
      "Gemma 3 27B: Standby",
      "GPT-OSS 20B: 12.1 GB",
      "Gemma 3 4B: 3.3 GB",
      "Llama 3.3 70B: 42.5 GB · runs slower",
      "Llama 3.1 405B: Can't download · needs 230 GB",
    ]);
    expect(
      within(card("Qwen3 Coder 30B")).getByText("Installed"),
    ).toBeVisible();
    expect(within(card("Gemma 3 27B")).getByText("Installed")).toBeVisible();
    expect(within(card("GPT-OSS 20B")).getByText("Recommended")).toBeVisible();
    expect(screen.queryByText("Sample data")).not.toBeInTheDocument();
    // A model that can't be downloaded is dimmed inline under Available with no download action.
    expect(within(card("Llama 3.1 405B")).getAllByRole("button")).toHaveLength(
      1,
    );
  });

  it("marks the model the Computer recommends, whatever its fit", async () => {
    // localmodels recommends what its stack would install: on a small Mac a
    // ladder model, on a small card a fallback that runs from system memory.
    const absent = (
      id: string,
      name: string,
      fit: "system" | "unified",
      recommended: boolean,
    ) =>
      modelView(
        localModel({
          download_bytes: gb(2.6),
          family: "other",
          fit,
          id,
          memory_bytes: gb(4.9),
          name,
          pool: fit === "system" ? "system" : "unified",
          recommended,
        }),
      );
    const fixture = setup([
      macView({
        models: [
          absent("qwen3.8-27b-iq3s:UD-IQ3_S", "Qwen3.8 27B", "unified", false),
          absent("spark-x2.6-4b:Q4_K_M", "Spark-X2.6 4B", "unified", true),
        ],
      }),
      labView({
        computer: { ...labView().computer, computer_id: "computer-win" },
        models: [absent("qwen3.5-9b:Q4_K_M", "Qwen3.5 9B", "system", true)],
      }),
    ]);
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();
    expect(statuses()).toEqual([
      "Spark-X2.6 4B: 2.6 GB",
      "Qwen3.8 27B: 2.6 GB",
    ]);
    expect(
      within(card("Spark-X2.6 4B")).getByText("Recommended"),
    ).toBeVisible();
    expect(card("Spark-X2.6 4B")).toHaveAttribute("data-recommended", "true");

    cleanup();
    await renderPage(fixture, "?computer=computer-win");
    await waitFor(() => expect(statuses()).toEqual(["Qwen3.5 9B: 2.6 GB"]));
    expect(within(card("Qwen3.5 9B")).getByText("Recommended")).toBeVisible();
  });

  it("expands one row at a time to show a model's details", async () => {
    await renderPage(setup());
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    expect(details).toHaveTextContent("21.4 GB on GPU 0 · RTX 4090");
    expect(details).toHaveTextContent("Research agent, Code reviewer");
    expect(details).toHaveTextContent("http://127.0.0.1:18100/v1");
    expect(details).toHaveTextContent("46 tokens/s");
    expect(details).toHaveTextContent("128K tokens");

    fireEvent.click(screen.getByRole("button", { name: "Llama 3.1 405B" }));
    expect(
      screen.queryByRole("region", { name: "Qwen3 Coder 30B details" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Llama 3.1 405B details" }),
    ).toHaveTextContent(
      "Needs 230 GB of memory; this computer has 102.4 GB for models.",
    );
  });

  it("shows the Computer's pools and hardware in Details", async () => {
    await renderPage(setup());
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "lab-118 details" });
    expect(
      within(dialog).getByRole("img", {
        name: "GPU 0 · RTX 4090: 21.4 GB of 24 GB in use",
      }),
    ).toBeVisible();
    // A foundation component holds memory but is not a model row.
    expect(dialog).toHaveTextContent("Qwen3 Embedding");
    expect(dialog).toHaveTextContent("412 GB");
  });

  it("shows memory other apps use in a pool's bar", async () => {
    const shared = gpuPool(0, 24, [{ gb: 4, id: "small", name: "Small" }]);
    // Another process holds 15 GB of the card next to the model.
    await renderPage(
      setup([labView({ pools: [{ ...shared, used_bytes: gb(19) }] })]),
    );
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "lab-118 details" });
    expect(within(dialog).getByTitle("Other apps · 15 GB")).toHaveStyle({
      width: "62.5%",
    });
    expect(within(dialog).getByTitle("Small · 4 GB")).toHaveStyle({
      width: `${(4 / 24) * 100}%`,
    });
  });

  it("downloads on click and follows the snapshots the Computer sends", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "gpt-oss-20b:Q4_K_M",
        },
      ]),
    );

    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 32, step: "download", total_bytes: 100 },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(statuses()).toContain("GPT-OSS 20B: Downloading · 32%"),
    );
    expect(
      screen.getByRole("progressbar", {
        name: "GPT-OSS 20B download progress",
      }),
    ).toHaveAttribute("aria-valuenow", "32");

    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 100, step: "verify", total_bytes: 100 },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(statuses()).toContain("GPT-OSS 20B: Downloading · checking file"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Cancel GPT-OSS 20B" }));
    await waitFor(() =>
      expect(fixture.actions.at(-1)?.body).toEqual({ action: "cancel" }),
    );

    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        note: { code: "NO_ROOM_TO_LOAD" },
        state: "idle",
      }),
    );
    await waitFor(() =>
      expect(statuses()).toContain(
        "GPT-OSS 20B: Standby · no room to load yet",
      ),
    );
  });

  it.each([
    "DOWNLOAD_FAILED",
    "NETWORK_UNAVAILABLE",
    "DISK_INSUFFICIENT",
  ] as const)(
    "resumes a download that stopped with %s instead of loading it",
    async (code) => {
      const fixture = setup([
        withModel(macView(), "llama3.3-70b:Q4_K_M", {
          error: { code, detail: "retries exhausted" },
        }),
      ]);
      await renderPage(fixture);
      await findModels();

      expect(statusOf("Llama 3.3 70B")).toBe(
        code === "NETWORK_UNAVAILABLE"
          ? "Download stopped · network unavailable"
          : code === "DISK_INSUFFICIENT"
            ? "Download stopped · not enough disk"
            : "Download stopped",
      );
      expect(
        screen.queryByRole("button", { name: "Retry Llama 3.3 70B" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Resume download Llama 3.3 70B" }),
      );
      await waitFor(() =>
        expect(fixture.actions).toEqual([
          {
            body: { action: "download" },
            computerId: "computer-mac",
            modelId: "llama3.3-70b:Q4_K_M",
          },
        ]),
      );
    },
  );

  it("shows a resumed download as under way from the click", async () => {
    const fixture = setup([
      withModel(macView(), "llama3.3-70b:Q4_K_M", {
        error: { code: "DOWNLOAD_FAILED" },
      }),
    ]);
    const answer = holdActions(fixture, () => accepted("download"));
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Resume download Llama 3.3 70B" }),
    );
    await waitFor(() =>
      expect(statusOf("Llama 3.3 70B")).toMatch(/^Downloading/),
    );
    answer();
  });

  it("lets an accepted download be cancelled before its first progress", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    const cancel = await screen.findByRole("button", {
      name: "Cancel GPT-OSS 20B",
    });
    await waitFor(() => expect(cancel).toBeEnabled());
    expect(statusOf("GPT-OSS 20B")).toBe("Downloading");

    const answer = holdActions(fixture, () => accepted("cancel"));
    fireEvent.click(cancel);
    await waitFor(() => expect(statusOf("GPT-OSS 20B")).toBe("Cancelling"));
    expect(
      screen.queryByRole("button", { name: "Download GPT-OSS 20B" }),
    ).toBeNull();
    answer();
  });

  it("shows a download as cancelling from the click until the Computer stops it", async () => {
    const fixture = setup([
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 32, step: "download", total_bytes: 100 },
        state: "downloading",
      }),
    ]);
    const answer = holdActions(fixture, () => accepted("cancel"));
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Cancel GPT-OSS 20B" }));
    await waitFor(() => expect(statusOf("GPT-OSS 20B")).toBe("Cancelling"));
    expect(
      card("GPT-OSS 20B").querySelector(".town-shimmer-text"),
    ).not.toBeNull();

    // Progress keeps arriving while the tool stops the download.
    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 40, step: "download", total_bytes: 100 },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("progressbar", {
          name: "GPT-OSS 20B download progress",
        }),
      ).toHaveAttribute("aria-valuenow", "40"),
    );
    expect(statusOf("GPT-OSS 20B")).toBe("Cancelling");

    publishSnapshot(fixture, labView());
    answer();
    await waitFor(() => expect(statusOf("GPT-OSS 20B")).toBe("12.1 GB"));
  });

  it("discards a stopped download instead of removing it", async () => {
    const fixture = setup([
      withModel(macView(), "llama3.3-70b:Q4_K_M", {
        error: { code: "DOWNLOAD_FAILED" },
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Llama 3.3 70B" }));
    const details = screen.getByRole("region", {
      name: "Llama 3.3 70B details",
    });
    expect(details).toHaveTextContent("Last download");
    expect(
      within(details).queryByRole("button", { name: "Remove from computer" }),
    ).toBeNull();
    fireEvent.click(
      within(details).getByRole("button", { name: "Discard download" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "cancel" },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([
    [
      "/home/ana/.local/share/localmodels/tools/gateway-home",
      "It loaded, but Agents couldn't be given access to it: the folder /home/ana/.local/share/localmodels/tools/gateway-home belongs to another account. Quit Linger, rename that folder, then open Linger and load the model again.",
    ],
    [
      undefined,
      "It loaded, but Agents couldn't be given access to it: a Linger folder on the computer belongs to another account.",
    ],
  ])(
    "explains a gateway folder another account owns (path %s)",
    async (path, copy) => {
      await renderPage(
        setup([
          withModel(macView(), "llama3.3-70b:Q4_K_M", {
            error: {
              cause: "GATEWAY_HOME_NOT_PRIVATE",
              code: "GATEWAY_REGISTRATION_FAILED",
              detail: "raw gateway detail",
              ...(path ? { path } : {}),
            },
          }),
        ]),
      );
      await findModels();

      fireEvent.click(screen.getByRole("button", { name: "Llama 3.3 70B" }));
      const details = screen.getByRole("region", {
        name: "Llama 3.3 70B details",
      });
      expect(details).toHaveTextContent(copy);
      expect(details).not.toHaveTextContent("raw gateway detail");
    },
  );

  it("retries a model that failed to load with a load and still offers Remove", async () => {
    const fixture = setup([
      withModel(macView(), "llama3.3-70b:Q4_K_M", {
        error: { code: "ENGINE_START_FAILED" },
        memory_bytes: gb(10),
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    expect(statusOf("Llama 3.3 70B")).toBe(
      "Couldn't load · engine didn't start",
    );
    fireEvent.click(screen.getByRole("button", { name: "Llama 3.3 70B" }));
    const details = screen.getByRole("region", {
      name: "Llama 3.3 70B details",
    });
    expect(details).toHaveTextContent("Last load");
    expect(
      within(details).getByRole("button", { name: "Remove from computer" }),
    ).toBeEnabled();
    expect(
      within(details).queryByRole("button", { name: "Discard download" }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );
  });

  it("loads at once when the pool has room", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Gemma 3 27B" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-lab",
          modelId: "gemma3-27b:Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("offers to unload the model holding the memory before loading another", async () => {
    const fixture = setup();
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    expect(statuses()).toContain(
      "Llama 3.3 70B: Couldn't load · not enough free memory",
    );
    fireEvent.click(screen.getByRole("button", { name: "Llama 3.3 70B" }));
    const details = screen.getByRole("region", {
      name: "Llama 3.3 70B details",
    });
    expect(details).toHaveTextContent(
      "There wasn't enough free memory to load it.",
    );
    // Diagnostic text from the Computer is never shown.
    expect(details).not.toHaveTextContent("need 46 GiB");

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(dialog).toHaveTextContent(
      "Llama 3.3 70B needs 46 GB on Unified memory; 36.9 GB is free.",
    );
    const gptOss = within(dialog).getByRole("checkbox", {
      name: /GPT-OSS 20B/,
    });
    expect(gptOss).toBeChecked();
    expect(dialog).toHaveTextContent(
      "Another Me will move to standby and load on next message once memory is free.",
    );

    fireEvent.click(gptOss);
    expect(within(dialog).getByRole("button", { name: "Load" })).toBeDisabled();
    fireEvent.click(gptOss);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );

    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load", unload_first: ["gpt-oss-20b:Q4_K_M"] },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says so when nothing else in the pool can be unloaded", async () => {
    const mac = macView();
    await renderPage(
      setup([
        {
          ...mac,
          models: mac.models.slice(1),
          pools: [
            {
              ...mac.pools[0]!,
              holders: [],
              total_bytes: gb(40),
              used_bytes: 0,
            },
          ],
        },
      ]),
    );
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(dialog).toHaveTextContent(
      "Llama 3.3 70B needs more than all 40 GB of Unified memory, so it can't load there.",
    );
    expect(within(dialog).getByRole("button", { name: "Load" })).toBeDisabled();
  });

  it("names the apps holding the memory instead of calling the model too big", async () => {
    const lab = labView();
    const qwen = localModel({
      id: "qwen3-14b:Q4_K_M",
      memory_bytes: gb(8.9),
      name: "Qwen3 14B",
      pool: "gpu:0",
      state: "idle",
    });
    // A 16 GB card where Linger's embedding holds 1 GB and other apps 8 GB:
    // the model fits the empty card but not what is free now.
    const pool = gpuPool(0, 16, [
      { component: true, gb: 1, id: "embedding", name: "Qwen3 Embedding" },
    ]);
    await renderPage(
      setup([
        {
          ...lab,
          models: [modelView(qwen)],
          pools: [{ ...pool, used_bytes: gb(9) }],
        },
      ]),
    );
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Qwen3 14B" }));
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(dialog).toHaveTextContent(
      "Qwen3 14B needs 8.9 GB on GPU 0 · RTX 4090; 7 GB is free.",
    );
    expect(dialog).not.toHaveTextContent("empty");
    const inUse = within(dialog).getByRole("list", {
      name: "Also using this memory",
    });
    expect(
      within(inUse)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Other apps8 GB", "Qwen3 Embedding1 GB"]);
    expect(dialog).toHaveTextContent(
      "Other apps are using 8 GB. Close other apps that use GPU 0, then click Recheck memory.",
    );
    expect(within(dialog).getByRole("button", { name: "Load" })).toBeDisabled();
  });

  it("lists other apps when unloading every model still isn't enough", async () => {
    const lab = labView();
    const pool = gpuPool(0, 24, [
      { gb: 10, id: "qwen3-coder-30b:Q4_K_M", name: "Qwen3 Coder 30B" },
    ]);
    await renderPage(
      setup([
        withModel(
          withModel(
            { ...lab, pools: [{ ...pool, used_bytes: gb(22) }, lab.pools[1]!] },
            "qwen3-coder-30b:Q4_K_M",
            { memory_bytes: gb(10) },
          ),
          "gemma3-27b:Q4_K_M",
          { pool: "gpu:0", memory_bytes: gb(13) },
        ),
      ]),
    );
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Gemma 3 27B" }));
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(
      within(dialog).getByRole("checkbox", { name: /Qwen3 Coder 30B/ }),
    ).not.toBeChecked();
    expect(
      within(
        within(dialog).getByRole("list", { name: "Also using this memory" }),
      ).getByRole("listitem"),
    ).toHaveTextContent("Other apps12 GB");
    expect(dialog).toHaveTextContent(
      "Other apps are using 12 GB. Close other apps that use GPU 0, then click Recheck memory.",
    );
  });

  it("asks before unloading a model an Agent uses, and not otherwise", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    expect(
      within(card("Qwen3 Coder 30B")).getByText("2 Agents"),
    ).toHaveAttribute("title", "Used by Research agent, Code reviewer");

    fireEvent.click(
      screen.getByRole("button", { name: "Unload Qwen3 Coder 30B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Unload Qwen3 Coder 30B?",
    });
    expect(dialog).toHaveTextContent(
      "Research agent, Code reviewer use this model. Unloading moves it to standby to free memory now; it loads automatically on next message when memory is free.",
    );
    expect(fixture.actions).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Unload" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "unload" },
          computerId: "computer-lab",
          modelId: "qwen3-coder-30b:Q4_K_M",
        },
      ]),
    );

    publishSnapshot(fixture, {
      ...labView(),
      models: labView().models.map((item) => ({ ...item, used_by: [] })),
      observed_at: "2026-11-13T10:00:05.000Z",
    });
    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    await waitFor(() =>
      expect(
        screen.getByRole("region", { name: "Qwen3 Coder 30B details" }),
      ).toHaveTextContent("No Agent yet"),
    );
    expect(
      within(card("Qwen3 Coder 30B")).queryByText(/^\d+ Agents?$/),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Unload Qwen3 Coder 30B" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(fixture.actions).toHaveLength(2));
  });

  it("warns which Agents lose their model before removing it", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    fireEvent.click(
      within(
        screen.getByRole("region", { name: "Qwen3 Coder 30B details" }),
      ).getByRole("button", { name: "Remove from computer" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Remove Qwen3 Coder 30B?",
    });
    expect(dialog).toHaveTextContent(
      "Unloads it, deletes its files and frees 18.6 GB of disk on lab-118.",
    );
    expect(dialog).toHaveTextContent(
      "Research agent, Code reviewer use this model and can't answer until you choose another model for them.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "remove" },
          computerId: "computer-lab",
          modelId: "qwen3-coder-30b:Q4_K_M",
        },
      ]),
    );
  });

  it("lists the Agents of a downloaded model and warns before removing it", async () => {
    const view = labView();
    // TeamHub matches Agents by pi_model, which a model keeps while idle.
    view.models[1] = {
      ...view.models[1]!,
      used_by: [{ agent_id: "agent-writer", name: "Writer" }],
    };
    const fixture = setup([view]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Gemma 3 27B" }));
    const details = screen.getByRole("region", { name: "Gemma 3 27B details" });
    expect(details).toHaveTextContent("Used byWriter");
    fireEvent.click(
      within(details).getByRole("button", { name: "Remove from computer" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Remove Gemma 3 27B?" });
    expect(dialog).toHaveTextContent("Deletes its files");
    expect(dialog).toHaveTextContent(
      "Writer uses this model and can't answer until you choose another model for it.",
    );
  });

  it("opens a Computer the viewer may read but does not own", async () => {
    // The owned-Computer inventory is empty; the library API allows the read.
    const fixture = setup([labView({ viewer_is_owner: false })], []);
    await renderPage(fixture, "?computer=computer-lab");
    await findModels();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Models & Keys",
    );
    expect(
      screen.getByText(
        "Only the person who connected lab-118 can download, load or remove its models.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Unload Qwen3 Coder 30B" }),
    ).toBeDisabled();
    expect(screen.getByText(/Address search:/)).toHaveTextContent(
      "?computer=computer-lab",
    );
  });

  it("keeps a shared Computer selected next to the viewer's own", async () => {
    const fixture = setup(
      [labView({ viewer_is_owner: false }), macView()],
      [inventoryComputer(macView())],
    );
    await renderPage(fixture, "?computer=computer-lab");
    await findModels();

    // Not the viewer's own Mac: lab-118, read-only.
    expect(card("Qwen3 Coder 30B")).toBeVisible();
    expect(
      screen.getByText(
        "Only the person who connected lab-118 can download, load or remove its models.",
      ),
    ).toBeVisible();
  });

  it.each([
    ["Unload Qwen3 Coder 30B", "Unload Qwen3 Coder 30B?", "Unload"],
    ["Remove from computer", "Remove Qwen3 Coder 30B?", "Remove"],
  ])(
    "disables an open %s confirmation once the Computer goes offline",
    async (opener, title, confirm) => {
      const fixture = setup([labView()]);
      await renderPage(fixture);
      await findModels();
      if (opener === "Remove from computer")
        fireEvent.click(
          screen.getByRole("button", { name: "Qwen3 Coder 30B" }),
        );
      fireEvent.click(screen.getByRole("button", { name: opener }));
      const dialog = await screen.findByRole("dialog", { name: title });

      publishSnapshot(
        fixture,
        labView({ computer: { ...labView().computer, status: "offline" } }),
      );
      await waitFor(() =>
        expect(
          within(dialog).getByRole("button", { name: confirm }),
        ).toBeDisabled(),
      );
      fireEvent.click(within(dialog).getByRole("button", { name: confirm }));
      expect(fixture.actions).toEqual([]);
    },
  );

  it("disables an open Unload confirmation once the model is no longer loaded", async () => {
    const fixture = setup([labView()]);
    await renderPage(fixture);
    await findModels();
    fireEvent.click(
      screen.getByRole("button", { name: "Unload Qwen3 Coder 30B" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Unload Qwen3 Coder 30B?",
    });

    publishSnapshot(
      fixture,
      withModel(labView(), "qwen3-coder-30b:Q4_K_M", {
        endpoint: undefined,
        state: "idle",
      }),
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Unload" }),
      ).toBeDisabled(),
    );
  });

  it("shows a load as under way from the click until a snapshot reflects it", async () => {
    const fixture = setup();
    const answer = holdActions(fixture, () => accepted("load"));
    let reads = 0;
    fixture.runtime.server.on("GET", viewPath, ({ params }) => {
      reads += 1;
      return fixture.views[params.computerId!];
    });
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Gemma 3 27B" }));
    await waitFor(() => expect(statusOf("Gemma 3 27B")).toMatch(/^Loading/));
    const row = card("Gemma 3 27B");
    expect(
      within(row).queryByRole("button", { name: "Load Gemma 3 27B" }),
    ).toBeNull();
    expect(row.querySelector(".town-shimmer-text")).not.toBeNull();

    // Accepted, and the fresh read still carries the snapshot from before.
    const readsBefore = reads;
    answer();
    await waitFor(() => expect(reads).toBeGreaterThan(readsBefore));
    expect(statusOf("Gemma 3 27B")).toMatch(/^Loading/);

    publishSnapshot(
      fixture,
      withModel(labView(), "gemma3-27b:Q4_K_M", { state: "loaded" }),
    );
    await waitFor(() => expect(statusOf("Gemma 3 27B")).toMatch(/^Loaded/));
  });

  it("spins and disables the row's button while an unload is sent", async () => {
    const fixture = setup();
    const answer = holdActions(fixture, () => accepted("unload"));
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Unload Qwen3 Coder 30B" }),
    );
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Unload Qwen3 Coder 30B?" }),
      ).getByRole("button", { name: "Unload" }),
    );
    const unload = await screen.findByRole("button", {
      name: "Unload Qwen3 Coder 30B",
    });
    await waitFor(() => expect(unload).toHaveAttribute("aria-busy", "true"));
    expect(unload).toBeDisabled();
    expect(statusOf("Qwen3 Coder 30B")).toBe("Unloading");

    answer();
    publishSnapshot(
      fixture,
      withModel(labView(), "qwen3-coder-30b:Q4_K_M", { state: "idle" }),
    );
    await waitFor(() =>
      expect(statusOf("Qwen3 Coder 30B")).toMatch(/^Standby/),
    );
    expect(
      screen.getByRole("button", { name: "Load Qwen3 Coder 30B" }),
    ).toBeEnabled();
  });

  it("puts the row back and explains when the Computer refuses", async () => {
    const fixture = setup();
    const answer = holdActions(fixture, () =>
      teamHubErrorResponse(409, "LOCAL_MODEL_NO_ROOM", "raw refusal detail"),
    );
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Gemma 3 27B" }));
    await waitFor(() => expect(statusOf("Gemma 3 27B")).toMatch(/^Loading/));

    answer();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Gemma 3 27B: There isn't enough free memory to load it. Close memory-heavy apps or unload another model, then recheck memory.",
    );
    expect(statusOf("Gemma 3 27B")).toMatch(/^Standby/);
    expect(
      screen.getByRole("button", { name: "Load Gemma 3 27B" }),
    ).toBeEnabled();
  });

  it("shows a refusal from the Computer as copy for its code", async () => {
    const fixture = setup();
    fixture.runtime.server.on("POST", actionPath, () =>
      teamHubErrorResponse(409, "LOCAL_MODEL_NO_ROOM", "raw refusal detail"),
    );
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Gemma 3 27B" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Gemma 3 27B: There isn't enough free memory to load it. Close memory-heavy apps or unload another model, then recheck memory.",
    );
    expect(screen.queryByText(/raw refusal detail/)).not.toBeInTheDocument();
  });

  it("shows what an offline Computer last reported with every action off", async () => {
    await renderPage(
      setup([
        labView({
          computer: {
            ...labView().computer,
            last_seen_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
            status: "offline",
          },
        }),
      ]),
    );
    await findModels();

    expect(screen.getByRole("status")).toHaveTextContent(
      "lab-118 is offline (last seen 3 hours ago). This is what it last reported. Reconnect it in Computers to manage its models.",
    );
    expect(
      screen.getByRole("button", { name: "Load Gemma 3 27B" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Gemma 3 27B" }));
    expect(
      screen.getByRole("button", { name: "Remove from computer" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("link", { name: "Computers" }));
    expect(await screen.findByText("Computers page")).toBeVisible();
  });

  it("lets only the owner act and tells everyone else why", async () => {
    await renderPage(setup([labView({ viewer_is_owner: false })]));
    await findModels();

    expect(screen.getByRole("status")).toHaveTextContent(
      "Only the person who connected lab-118 can download, load or remove its models.",
    );
    expect(
      screen.getByRole("button", { name: "Unload Qwen3 Coder 30B" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    ).toBeDisabled();
  });

  it.each([
    [
      "TOOL_NOT_INSTALLED",
      "Local models aren't set up on lab-118",
      "Run Quick Install",
    ],
    [
      "TOOL_FAILED",
      "Couldn't read the local models on lab-118",
      "didn't answer",
    ],
    [
      "NOT_REPORTED",
      "lab-118 hasn't reported local models yet",
      "up-to-date Linger app",
    ],
  ] as const)(
    "explains a Computer without a model library (%s)",
    async (code, title, body) => {
      await renderPage(
        setup([
          labView({
            available: false,
            models: [],
            pools: [],
            reason: { code, detail: "raw tool output" },
          }),
        ]),
      );

      const empty = await screen.findByRole("region", { name: title });
      expect(empty).toHaveTextContent(body);
      expect(empty).not.toHaveTextContent("raw tool output");
      expect(
        screen.queryByRole("region", { name: "Models & Keys" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Details" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Recheck memory" }),
      ).not.toBeInTheDocument();
    },
  );

  it("sends a Tenant without Computers to Computers", async () => {
    await renderPage(setup([], []));

    const empty = await screen.findByRole("region", {
      name: "No computers yet",
    });
    fireEvent.click(within(empty).getByRole("link", { name: "Computers" }));
    expect(await screen.findByText("Computers page")).toBeVisible();
  });

  it("renders a model that fits nowhere without a placement", async () => {
    await renderPage(setup());
    await findModels();

    expect(statuses()).toContain(
      "Llama 3.1 405B: Can't download · needs 230 GB",
    );
    fireEvent.click(screen.getByRole("button", { name: "Llama 3.1 405B" }));
    const memory = within(
      screen.getByRole("region", { name: "Llama 3.1 405B details" }),
    )
      .getByText("Memory")
      .closest("div")!;
    expect(memory).toHaveTextContent(/^Memory230 GBRuntime memory$/);
  });

  it("shows a loaded model's endpoint without a gateway model id", async () => {
    const lab = labView();
    await renderPage(
      setup([
        withModel(lab, "qwen3-coder-30b:Q4_K_M", {
          endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        }),
      ]),
    );
    await findModels();

    expect(statuses()[0]).toBe("Qwen3 Coder 30B: Loaded · GPU 0 · 21.4 GB");
    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    expect(
      screen.getByRole("region", { name: "Qwen3 Coder 30B details" }),
    ).toHaveTextContent("http://127.0.0.1:18100/v1");
  });

  it("keeps the chosen Computer in the address", async () => {
    await renderPage(setup(), "?computer=computer-mac");
    await findModels();
    expect(statuses()[0]).toBe("GPT-OSS 20B: Loaded · Memory · 14.3 GB");

    fireEvent.click(screen.getByRole("combobox", { name: "Computer" }));
    fireEvent.click(await screen.findByRole("option", { name: "lab-118" }));

    await waitFor(() =>
      expect(
        screen.getByText("Address search: ?computer=computer-lab"),
      ).toBeVisible(),
    );
    await waitFor(() =>
      expect(statuses()[0]).toBe("Qwen3 Coder 30B: Loaded · GPU 0 · 21.4 GB"),
    );
  });

  it("opens the desktop app's own Computer when the address names none", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: () => Promise.reject(new Error("not used")),
        getStatus: () =>
          Promise.resolve({
            activeOperations: 0,
            bridge: "connected",
            computerId: "computer-mac",
            runtime: "ready",
          }),
        onStatus: () => () => undefined,
      },
    };
    await renderPage(setup());

    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Computer" }),
      ).toHaveTextContent("Mac Studio"),
    );
    await waitFor(() =>
      expect(statuses()[0]).toBe("GPT-OSS 20B: Loaded · Memory · 14.3 GB"),
    );
  });

  it("prefers the saved browser choice over the desktop app's own Computer when both are present", async () => {
    window.localStorage.setItem(
      `linger.models.lastComputer:${tenantId}`,
      "computer-mac",
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: () => Promise.reject(new Error("not used")),
        getStatus: () =>
          Promise.resolve({
            activeOperations: 0,
            bridge: "connected",
            computerId: "computer-lab",
            runtime: "ready",
          }),
        onStatus: () => () => undefined,
      },
    };
    await renderPage(setup());

    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Computer" }),
      ).toHaveTextContent("Mac Studio"),
    );
    await waitFor(() =>
      expect(statuses()[0]).toBe("GPT-OSS 20B: Loaded · Memory · 14.3 GB"),
    );
  });

  it("remembers the last selected Computer in browser storage and reopens it when returning without a query param", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    // First visit defaults to the first online Computer (lab-118).
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("lab-118");

    // Switching to Mac Studio persists the choice for this tenant.
    fireEvent.click(screen.getByRole("combobox", { name: "Computer" }));
    fireEvent.click(await screen.findByRole("option", { name: "Mac Studio" }));
    await waitFor(() =>
      expect(statuses()[0]).toBe("GPT-OSS 20B: Loaded · Memory · 14.3 GB"),
    );
    expect(
      window.localStorage.getItem(`linger.models.lastComputer:${tenantId}`),
    ).toBe("computer-mac");

    // Re-entering Settings > Models with no ?computer= reopens Mac Studio.
    cleanup();
    await renderPage(fixture);
    await findModels();
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("Mac Studio");
    expect(statuses()[0]).toBe("GPT-OSS 20B: Loaded · Memory · 14.3 GB");

    // A stale stored ID that is no longer owned falls back to the first online Computer.
    cleanup();
    window.localStorage.setItem(
      `linger.models.lastComputer:${tenantId}`,
      "computer-removed",
    );
    await renderPage(fixture);
    await findModels();
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("lab-118");
  });

  it("does not overwrite the remembered owned Computer when viewing a shared Computer link", async () => {
    const shared = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-teammate",
        display_name: "Teammate Rig",
      },
      viewer_is_owner: false,
    });
    const fixture = setup(
      [labView(), macView(), shared],
      [inventoryComputer(labView()), inventoryComputer(macView())],
    );
    window.localStorage.setItem(
      `linger.models.lastComputer:${tenantId}`,
      "computer-mac",
    );

    await renderPage(fixture, "?computer=computer-teammate");
    await findModels();
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("Teammate Rig");
    expect(
      window.localStorage.getItem(`linger.models.lastComputer:${tenantId}`),
    ).toBe("computer-mac");
  });

  it("shows rich model card icons and keeps metadata in expanded details", async () => {
    const richLab = withModel(labView(), "qwen3-coder-30b:Q4_K_M", {
      active_parameters: "3B",
      architecture: "moe",
      capabilities: ["coding", "tool_use", "reasoning"],
      family: "qwen",
      license: "Apache-2.0",
      parameters: "30B",
      prompt_tokens_per_second: 612.5,
      publisher: "Alibaba Cloud",
      source_url: "https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct",
    });
    const visionLab = withModel(richLab, "gemma3-4b:Q4_K_M", {
      family: "gemma",
      vision: true,
    });
    await renderPage(setup([visionLab]));
    await findModels();

    const coderCard = card("Qwen3 Coder 30B");
    expect(coderCard).toHaveAttribute("data-status", "loaded");
    const qwenTile = coderCard.querySelector('[data-family="qwen"]');
    expect(qwenTile).toBeInTheDocument();
    expect(qwenTile).toHaveAttribute("data-brand", "qwen");
    expect(qwenTile?.querySelector("img")).toBeInTheDocument();
    expect(within(coderCard).getByText("2 Agents")).toBeVisible();
    expect(within(coderCard).queryByText("3B active")).not.toBeInTheDocument();

    const gemmaCard = card("Gemma 3 4B");
    expect(gemmaCard).toHaveAttribute("data-status", "available");
    const gemmaTile = gemmaCard.querySelector('[data-family="gemma"]');
    expect(gemmaTile).toBeInTheDocument();
    expect(gemmaTile).toHaveAttribute("data-brand", "gemma");
    expect(gemmaTile?.querySelector("img")).toBeInTheDocument();
    expect(within(gemmaCard).queryByText("128K")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    expect(details).toHaveTextContent("PublisherAlibaba Cloud");
    expect(details).toHaveTextContent("Parameters30B · 3B active (MoE)");
    expect(details).toHaveTextContent("Coding");
    expect(details).toHaveTextContent("46 tokens/s · 613 prompt tokens/s");
    expect(details).toHaveTextContent("LicenseApache-2.0");
    const link = within(details).getByRole("link", {
      name: "huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct",
    });
    expect(link).toHaveAttribute(
      "href",
      "https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct",
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("distinguishes card states and keeps a single-node responsive header without competing utilities", async () => {
    const view = withModel(
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        capabilities: ["tool_use"],
        parameters: "20B",
      }),
      "gemma3-27b:Q4_K_M",
      {
        error: { code: "ENGINE_START_FAILED" },
        state: "failed",
      },
    );
    await renderPage(setup([view]));
    await findModels();

    const loadedCard = card("Qwen3 Coder 30B");
    expect(loadedCard).toHaveAttribute("data-status", "loaded");
    expect(loadedCard).not.toHaveAttribute("data-recommended");

    const recommendedCard = card("GPT-OSS 20B");
    expect(recommendedCard).toHaveAttribute("data-status", "available");
    expect(recommendedCard).toHaveAttribute("data-recommended", "true");
    expect(
      within(recommendedCard).getByRole("button", {
        name: "Download GPT-OSS 20B",
      }),
    ).toHaveClass("bg-primary");
    expect(
      within(recommendedCard).queryByText("Tool use"),
    ).not.toBeInTheDocument();
    expect(recommendedCard.firstElementChild).toHaveClass("grid");
    expect(recommendedCard.firstElementChild).not.toHaveClass("flex", "hidden");

    const failedCard = card("Gemma 3 27B");
    expect(failedCard).toHaveAttribute("data-status", "failed");

    const unavailableCard = card("Llama 3.1 405B");
    expect(unavailableCard).toHaveAttribute("data-status", "unavailable");
  });

  it("shows live download rate and ETA when bytes_per_second is reported", async () => {
    const mb = 1024 * 1024;
    await renderPage(
      setup([
        withModel(labView(), "gpt-oss-20b:Q4_K_M", {
          download: {
            bytes_per_second: 50 * mb,
            done_bytes: 5_000 * mb,
            step: "download",
            total_bytes: 20_000 * mb,
          },
          state: "downloading",
        }),
      ]),
    );
    await findModels();

    expect(statuses()).toContain(
      "GPT-OSS 20B: Downloading · 25% · 50 MB/s · 5m left",
    );
  });

  it("shows direct Pi readiness above Endpoint on an expanded loaded model", async () => {
    const view = labView();
    const computer = {
      ...inventoryComputer(view),
      runtimes: [
        ...inventoryComputer(view).runtimes,
        {
          models: [
            {
              id: "localmodels-library/qwen3-coder-30b",
              label: "Qwen3 Coder 30B",
            },
          ],
          status: "ready" as const,
          type: "pi" as const,
          version: "1.3.0",
        },
      ],
    };
    await renderPage(setup([view], [computer]));
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    expect(details).toHaveTextContent("ConnectionReady · Direct (Pi)");
    expect(details).toHaveTextContent("Endpointhttp://127.0.0.1:18100/v1");
  });

  it("reflects Pi runtime setup, catalog registration, and failure states in the Connection row", async () => {
    const fixture = setup([labView()]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    expect(details).toHaveTextContent("ConnectionDirect · Pi not installed");
    expect(
      screen.queryByRole("button", { name: /Use Qwen3 Coder 30B with/u }),
    ).toBeNull();

    const computer = fixture.runtime.seed.localComputers[0]!;
    computer.runtimes = [
      ...computer.runtimes,
      {
        models: [],
        status: "not_installed",
        type: "pi",
      },
    ];
    fixture.runtime.events.emitSignal({
      hint: {
        id: "computer-lab",
        resource: "computers",
        tenant_id: tenantId,
      },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(details).toHaveTextContent("ConnectionDirect · Setting up Pi…"),
    );
    expect(
      screen.queryByRole("button", { name: /Use Qwen3 Coder 30B with/u }),
    ).toBeNull();

    computer.runtimes = computer.runtimes.map((runtime) =>
      runtime.type === "pi"
        ? { ...runtime, status: "ready", version: "1.3.0" }
        : runtime,
    );
    fixture.runtime.events.emitSignal({
      hint: {
        id: "computer-lab",
        resource: "computers",
        tenant_id: tenantId,
      },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(details).toHaveTextContent(
        "ConnectionDirect · Registering with Pi…",
      ),
    );
    expect(
      await screen.findByRole("button", {
        name: "Use Qwen3 Coder 30B with Jenny's Delegate",
      }),
    ).toBeVisible();

    computer.runtimes = computer.runtimes.map((runtime) =>
      runtime.type === "pi" ? { ...runtime, status: "error" } : runtime,
    );
    fixture.runtime.events.emitSignal({
      hint: {
        id: "computer-lab",
        resource: "computers",
        tenant_id: tenantId,
      },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(details).toHaveTextContent("ConnectionDirect · Pi unavailable"),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Use Qwen3 Coder 30B with/u }),
      ).toBeNull(),
    );
  });

  it("switches Another Me to a loaded model in one click and opens its chat", async () => {
    const fixture = setup();
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    await renderPage(fixture);
    await findModels();

    const useButton = await screen.findByRole("button", {
      name: "Use Qwen3 Coder 30B with Jenny's Delegate",
    });
    fireEvent.click(useButton);

    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/agents/{agentId}",
        ),
      ).toHaveLength(1),
    );
    const openChat = await screen.findByRole("link", { name: "Open chat" });
    expect(openChat).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-another-me/chat",
    );
    expect(
      within(card("Qwen3 Coder 30B")).getByText("3 Agents"),
    ).toHaveAttribute(
      "title",
      "Used by Research agent, Code reviewer, Jenny's Delegate",
    );

    fireEvent.click(openChat);
    expect(await screen.findByText("Another Me room")).toBeVisible();
  });

  it("lets the Sponsor switch other Agents from Used by while disabling busy ones", async () => {
    const fixture = setup();
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              availability: {
                active_task_count: 1,
                label: "Working",
                status: "online",
              },
            }
          : agent,
    );
    await renderPage(fixture);
    await findModels();

    await screen.findByRole("button", {
      name: "Use Qwen3 Coder 30B with Jenny's Delegate",
    });
    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    const switcher = within(details).getByRole("combobox", {
      name: "Switch an Agent to Qwen3 Coder 30B",
    });
    fireEvent.click(switcher);
    const busyCodex = await screen.findByRole("option", {
      name: "Codex · Working",
    });
    expect(busyCodex).toBeDisabled();

    // Finish Codex's active turn, then switch Codex from Used by.
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              availability: {
                active_task_count: 0,
                label: "Online",
                status: "online",
              },
            }
          : agent,
    );
    fixture.runtime.events.emitSignal({
      hint: { id: "actor-codex", resource: "agents", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    fireEvent.click(
      within(details).getByRole("combobox", {
        name: "Switch an Agent to Qwen3 Coder 30B",
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Codex" }));

    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/agents/{agentId}",
        ),
      ).toHaveLength(1),
    );
    expect(details).toHaveTextContent("Codex");
  });

  it("hands affected Agents over automatically once a Make room replacement model loads", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    const handoff = within(dialog).getByRole("checkbox", {
      name: "Switch Jenny's Delegate to Llama 3.3 70B once loaded",
    });
    expect(handoff).toBeChecked();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));
    expect(
      fixture.runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
      ),
    ).toHaveLength(0);

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/agents/{agentId}",
        ),
      ).toHaveLength(1),
    );
    await waitFor(() =>
      expect(
        within(card("Llama 3.3 70B")).getByText("1 Agent"),
      ).toHaveAttribute("title", "Used by Jenny's Delegate"),
    );
  });

  it("awaits Another Me before switching other Agents during Make room handoff", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate" || agent.actor.id === "actor-codex"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    const patchedOrder: string[] = [];
    let releaseDelegate!: () => void;
    fixture.runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body, params }) => {
        const agentId = params.agentId!;
        patchedOrder.push(agentId);
        const existing = fixture.runtime.seed.tenantAgents.find(
          (item) => item.actor.id === agentId,
        )!;
        const updated = {
          ...existing,
          configuration_revision: existing.configuration_revision + 1,
          runtime:
            (body as { runtime?: typeof existing.runtime })?.runtime ??
            existing.runtime,
        };
        if (agentId === "actor-delegate") {
          return new Promise((resolve) => {
            releaseDelegate = () => resolve(updated);
          });
        }
        return updated;
      },
    );

    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    // Only Another Me is dispatched first; other Agents wait until it settles.
    await waitFor(() => expect(patchedOrder).toEqual(["actor-delegate"]));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(patchedOrder).toEqual(["actor-delegate"]);

    releaseDelegate();
    await waitFor(() =>
      expect(patchedOrder).toEqual(["actor-delegate", "actor-codex"]),
    );
  });

  it("explains when an Agent becomes busy before a Make room replacement model finishes loading", async () => {
    const baseMac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const mac = {
      ...baseMac,
      models: [
        ...baseMac.models,
        modelView(
          localModel({
            endpoint: { base_url: "http://127.0.0.1:18100/v1" },
            fit: "unified",
            id: "qwen3-coder-30b:Q4_K_M",
            memory_bytes: gb(4),
            name: "Qwen3 Coder 30B",
            pi_model: "localmodels-library/qwen3-coder-30b",
            pool: "unified",
            state: "loaded",
          }),
        ),
      ],
    };
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    const useQwen = await screen.findByRole("button", {
      name: "Use Qwen3 Coder 30B with Jenny's Delegate",
    });
    expect(useQwen).toBeEnabled();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    // Jenny's Delegate starts a turn before the replacement model finishes loading.
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              availability: {
                active_task_count: 1,
                label: "Working",
                status: "online",
              },
            }
          : agent,
    );
    fixture.runtime.events.emitSignal({
      hint: { id: "actor-delegate", resource: "agents", tenant_id: tenantId },
      type: "resource.invalidated",
    });
    await waitFor(() => expect(useQwen).toBeDisabled());

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    expect(
      await screen.findByText(
        "Couldn't switch Jenny's Delegate to Llama 3.3 70B while working. Switch once the current turn finishes.",
      ),
    ).toBeVisible();
    expect(
      fixture.runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
      ),
    ).toHaveLength(0);
  });

  it("hides the Make room handoff checkbox when Pi is not ready for Agent switching", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(
      within(dialog).queryByRole("checkbox", {
        name: /Switch Jenny's Delegate/u,
      }),
    ).toBeNull();
  });
});

describe("Model source", () => {
  const switchPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
  const testPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test";
  const modelsPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";
  const byokStatus = {
    byok: {
      base_url: "https://api.example.com",
      configured: true,
      endpoint: "/chat/completions",
      key_saved: true,
      model_id: "vendor/model",
      path: "/v1",
      protocol: "openai-chat",
    },
    mode: "byok",
    runtime: "codex",
    runtime_model: "localmodels-byok",
  };
  const unconfigured = {
    byok: { configured: false, key_saved: false },
    mode: "subscription",
    runtime: "claude",
    runtime_model: "",
  };

  function withSource(fixture: Fixture, status: object) {
    const switches: unknown[] = [];
    const tests: unknown[] = [];
    const listings: unknown[] = [];
    fixture.runtime.server
      .on("POST", modelsPath, ({ body }) => {
        listings.push(body);
        return Response.json({
          models: [
            { context_window: 131_072, id: "vendor/model", name: "Vendor" },
            { id: "vendor/other" },
          ],
          url: "https://api.example.com/v1/models",
        });
      })
      .on("GET", switchPath, ({ params }) =>
        Response.json({
          computer_id: params.computerId,
          online: true,
          status,
          viewer_is_owner: true,
        }),
      )
      .on("POST", testPath, ({ body }) => {
        tests.push(body);
        const { byok } = body as {
          byok: { base_url: string; endpoint: string; path: string };
        };
        return Response.json({
          context_window: 131_072,
          model_id: "vendor/model",
          ok: true,
          protocol: "openai-chat",
          url: byok.base_url + byok.path + byok.endpoint,
        });
      });
    return { listings, switches, tests };
  }

  it("opens on the source in use, shows a clean saved BYOK card, and explains BYOK on hover", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    await renderPage(fixture);

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    expect(
      within(tabs).getByRole("tab", { name: /BYOK/u, selected: true }),
    ).toBeInTheDocument();
    expect(
      within(tabs).getByRole("img", { name: "In use" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Use your own OpenAI- or Anthropic-compatible endpoint with Pi.",
    );
    // Configured BYOK opens on a compact saved connection summary card.
    const byokRegion = screen.getByRole("region", { name: "BYOK" });
    expect(
      within(byokRegion).getByRole("heading", { name: "vendor/model" }),
    ).toBeInTheDocument();
    expect(within(byokRegion).getByText("Selected")).toBeInTheDocument();
    expect(
      within(byokRegion).getByText("api.example.com · OpenAI Chat Completions"),
    ).toBeInTheDocument();
    expect(
      within(byokRegion).getByText(
        "https://api.example.com/v1/chat/completions",
      ),
    ).toBeInTheDocument();
    expect(within(byokRegion).getByText("Saved")).toBeInTheDocument();
    expect(
      within(byokRegion).queryByRole("button", { name: "Switch" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("API URL")).not.toBeInTheDocument();

    // Clicking Edit opens the 3-field form cleanly with a masked saved key.
    fireEvent.click(within(byokRegion).getByRole("button", { name: "Edit" }));
    expect(screen.queryByText(/Stored privately/u)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("API format")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "Provider" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Path" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Endpoint" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "AI runtime" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("API URL")).toHaveValue(
      "https://api.example.com/v1/chat/completions",
    );
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Test connection" }),
    ).not.toBeInTheDocument();

    // Cancel returns cleanly to the saved connection summary card.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("API URL")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "vendor/model" }),
    ).toBeInTheDocument();
  });

  it("reserves the model source tabs slot and defers mount memory refresh while model-source is pending", async () => {
    const fixture = setup([labView()]);
    let releaseSource!: (response: Response) => void;
    fixture.runtime.server.on(
      "GET",
      switchPath,
      () =>
        new Promise<Response>((resolve) => {
          releaseSource = resolve;
        }),
    );

    await renderPage(fixture);
    await findModels();

    // Library renders immediately while model-source is still in flight; the
    // tabs slot holds a skeleton without exposing a premature tablist, and
    // mount auto-refresh waits so it does not compete with model-source.
    expect(
      document.querySelector("[data-model-source-tabs-loading]"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("tablist", { name: "Model source" }),
    ).not.toBeInTheDocument();
    expect(fixture.refreshes).toEqual([]);

    await reactAct(async () => {
      releaseSource(
        Response.json({
          computer_id: "computer-lab",
          online: true,
          status: { ...byokStatus, mode: "local", runtime: "pi" },
          viewer_is_owner: true,
        }),
      );
    });

    expect(
      await screen.findByRole("tablist", { name: "Model source" }),
    ).toBeInTheDocument();
    expect(
      document.querySelector("[data-model-source-tabs-loading]"),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("asks before ending running tasks and switches only once confirmed", async () => {
    const fixture = setup([labView()]);
    const { switches } = withSource(fixture, {
      ...byokStatus,
      direct_pi: true,
      mode: "local",
      runtime: "pi",
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      if (!(body as { force_terminate?: boolean }).force_terminate)
        return Response.json(
          {
            error: {
              code: "AGENT_HAS_ACTIVE_RUNS",
              details: [
                {
                  code: "AGENT_HAS_ACTIVE_RUNS",
                  field: "agent",
                  reason: "Research agent",
                },
              ],
              message: "busy",
              request_id: "test-busy",
            },
          },
          { status: 409 },
        );
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: { ...byokStatus, direct_pi: true },
        terminated_run_count: 1,
        updated_agent_count: 2,
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog", {
      name: "End running tasks?",
    });
    expect(dialog).toHaveTextContent(
      "Research agent is working on tasks on lab-118. Switching Pi's model source ends them for good",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Terminate tasks & Switch" }),
    );

    expect(
      await screen.findByText(
        "Pi Agents now use BYOK · vendor/model. 2 Agents were moved. 1 task was ended.",
      ),
    ).toBeInTheDocument();
    expect(switches).toHaveLength(2);
    expect(switches[0]).toMatchObject({ mode: "byok", runtime: "pi" });
    expect(switches[1]).toEqual({
      ...(switches[0] as object),
      force_terminate: true,
    });
  });

  it("uses computer-wide confirmation and notice copy when direct_pi is omitted", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, {
      ...byokStatus,
      mode: "local",
      runtime: "pi",
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      if (!(body as { force_terminate?: boolean }).force_terminate)
        return Response.json(
          {
            error: {
              code: "AGENT_HAS_ACTIVE_RUNS",
              details: [
                {
                  code: "AGENT_HAS_ACTIVE_RUNS",
                  field: "agent",
                  reason: "Research agent",
                },
              ],
              message: "busy",
              request_id: "test-busy-legacy",
            },
          },
          { status: 409 },
        );
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: byokStatus,
        terminated_run_count: 1,
        updated_agent_count: 2,
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog", {
      name: "End running tasks?",
    });
    expect(dialog).toHaveTextContent(
      "Research agent is working on tasks on lab-118. Switching the model source ends them for good",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Terminate tasks & Switch" }),
    );

    expect(
      await screen.findByText(
        "Agents now use BYOK · vendor/model. 2 Agents were moved. 1 task was ended.",
      ),
    ).toBeInTheDocument();
  });

  it("shows what the Computer serves after a switch fails", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
    let reads = 0;
    fixture.runtime.server
      .on("GET", switchPath, ({ params }) => {
        reads += 1;
        return Response.json({
          computer_id: params.computerId,
          online: true,
          status:
            reads === 1
              ? { ...byokStatus, mode: "local", runtime: "pi" }
              : byokStatus,
          viewer_is_owner: true,
        });
      })
      .on("POST", switchPath, () =>
        Response.json(
          {
            error: {
              code: "MODEL_SOURCE_UNCONFIRMED",
              message: "late",
              request_id: "test-late",
            },
          },
          { status: 504 },
        ),
      );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));

    await waitFor(() =>
      expect(
        within(screen.getByRole("tab", { name: /BYOK/u })).getByRole("img", {
          name: "In use",
        }),
      ).toBeInTheDocument(),
    );
    expect(reads).toBe(2);
  });

  it("tests and saves an endpoint, keeping the saved key when left blank", async () => {
    const fixture = setup([labView()]);
    const { switches, tests } = withSource(fixture, {
      ...byokStatus,
      mode: "local",
      runtime: "pi",
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      const { byok } = body as { byok: { model_id: string } };
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          ...byokStatus,
          byok: { ...byokStatus.byok, model_id: byok.model_id },
        },
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    expect(
      await screen.findByRole("heading", { name: "vendor/model" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Switch" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    const connected = (await screen.findByText("Connected")).closest(
      '[role="status"]',
    );
    expect(connected).toHaveTextContent(
      "vendor/model · 128K context · OpenAI Chat Completions",
    );
    expect(connected).toHaveTextContent(
      "https://api.example.com/v1/chat/completions",
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Model")).toHaveValue("vendor/model");
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "vendor/other" }),
    );
    expect(screen.getByLabelText("Model")).toHaveValue("vendor/other");
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-new" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save & Switch to BYOK" }),
    );

    await waitFor(() => expect(switches).toHaveLength(1));
    expect(
      await screen.findByRole("heading", { name: "vendor/other" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Selected")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    fireEvent.click(screen.getByRole("tab", { name: /BYOK/u }));
    expect(
      await screen.findByRole("heading", { name: "vendor/other" }),
    ).toBeInTheDocument();
    const address = {
      base_url: "https://api.example.com",
      endpoint: "/chat/completions",
      path: "/v1",
      protocol: "openai-chat",
    };
    expect(tests).toEqual([
      {
        byok: { ...address, model_id: "vendor/model", reuse_saved_key: true },
      },
    ]);
    expect(switches).toEqual([
      {
        byok: { ...address, api_key: "sk-new", model_id: "vendor/other" },
        mode: "byok",
        runtime: "pi",
      },
    ]);
  });

  it("parses full BYOK URLs directly and rejects malformed addresses", async () => {
    const fixture = setup([labView()]);
    const { listings, switches, tests } = withSource(fixture, {
      ...unconfigured,
      direct_pi: true,
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          byok: {
            base_url: "https://api.anthropic.com",
            configured: true,
            endpoint: "/messages",
            key_saved: true,
            model_id: "claude-sonnet-4-6",
            path: "/v1",
            protocol: "anthropic",
          },
          direct_pi: true,
          mode: "byok",
          runtime: "pi",
        },
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    const urlInput = screen.getByLabelText("API URL");
    fireEvent.change(urlInput, {
      target: {
        value: " https://open.bigmodel.cn/api/paas/v4/chat/completions/ ",
      },
    });
    fireEvent.blur(urlInput);
    expect(urlInput).toHaveValue(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    );

    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    await waitFor(() => expect(listings).toHaveLength(1));
    expect(listings[0]).toEqual({
      base_url: "https://open.bigmodel.cn",
      endpoint: "/chat/completions",
      path: "/api/paas/v4",
      protocol: "openai-chat",
    });

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: " glm-5 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(tests).toHaveLength(1));
    expect(tests[0]).toEqual({
      byok: {
        base_url: "https://open.bigmodel.cn",
        endpoint: "/chat/completions",
        model_id: "glm-5",
        path: "/api/paas/v4",
        protocol: "openai-chat",
      },
    });

    // Anthropic full URLs infer the anthropic wire protocol and Claude runtime.
    fireEvent.change(urlInput, {
      target: { value: "https://api.anthropic.com/v1/messages" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-ant-test" },
    });
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "claude-sonnet-4-6" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save & Switch to BYOK" }),
    );
    await waitFor(() => expect(switches).toHaveLength(1));
    expect(switches[0]).toEqual({
      byok: {
        api_key: "sk-ant-test",
        base_url: "https://api.anthropic.com",
        endpoint: "/messages",
        model_id: "claude-sonnet-4-6",
        path: "/v1",
        protocol: "anthropic",
      },
      mode: "byok",
      runtime: "pi",
    });

    // Query parameters are rejected cleanly when editing the saved endpoint.
    expect(
      await screen.findByRole("heading", { name: "claude-sonnet-4-6" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("API URL")).toHaveValue(
      "https://api.anthropic.com/v1/messages",
    );
    fireEvent.change(screen.getByLabelText("API URL"), {
      target: { value: "https://open.bigmodel.cn/api/paas/v4?beta=1" },
    });
    expect(
      screen.getByText(/Enter a full http\(s\) URL without query parameters/u),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "List models" })).toBeDisabled();
  });

  it("lists the models only on request, with the key as typed", async () => {
    const fixture = setup([labView()]);
    const { listings } = withSource(fixture, byokStatus);
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const listButton = screen.getByRole("button", {
      name: "List models",
    });
    expect(listings).toEqual([]);
    fireEvent.click(listButton);
    expect(
      await screen.findByRole("option", {
        name: "vendor/model Vendor · 128K context",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "vendor/other" }),
    ).toBeInTheDocument();

    // Typing filters the portaled model list live so long catalogs stay easy to pick from.
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "other" },
    });
    expect(
      screen.queryByRole("option", {
        name: "vendor/model Vendor · 128K context",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "vendor/other" }),
    ).toBeInTheDocument();
    expect(listings).toEqual([
      {
        base_url: "https://api.example.com",
        endpoint: "/chat/completions",
        path: "/v1",
        protocol: "openai-chat",
        reuse_saved_key: true,
      },
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-typed" },
    });
    expect(
      screen.queryByRole("option", { name: /^vendor\/model/u }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    await waitFor(() => expect(listings).toHaveLength(2));
    expect(listings[1]).toMatchObject({ api_key: "sk-typed" });
    expect(listings[1]).not.toHaveProperty("reuse_saved_key");
  });

  it("falls back to typing the model ID when the endpoint lists none", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", modelsPath, () =>
      teamHubErrorResponse(
        409,
        "BYOK_NOT_FOUND",
        "https://api.example.com/v1/models returned HTTP 404: the address or the model was not found.",
      ),
    );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    expect(
      await screen.findByText(
        "https://api.example.com/v1/models returned HTTP 404: the address or the model was not found.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Model")).toHaveValue("vendor/model");
  });

  it("keeps a failed test in view until dismissed and lets a success fade", async () => {
    const fixture = setup([labView()]);
    const { tests } = withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", testPath, ({ body }) => {
      tests.push(body);
      return tests.length === 1
        ? teamHubErrorResponse(
            409,
            "BYOK_NOT_FOUND",
            "https://api.example.com/v1/chat/completions returned HTTP 404: the address or the model was not found.",
          )
        : teamHubErrorResponse(
            409,
            "BYOK_AUTH_FAILED",
            "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
          );
    });
    await renderPage(fixture);
    // Only the toast's own timers run fake, between requests to the server.
    function afterFakeTime(act: () => void, ...steps: number[]) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        act();
        for (const step of steps)
          reactAct(() => {
            vi.advanceTimersByTime(step);
          });
      } finally {
        vi.useRealTimers();
      }
    }

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    const failed = await screen.findByRole("alert");
    expect(failed).toHaveTextContent("Couldn't connect");
    expect(failed).toHaveTextContent(
      "https://api.example.com/v1/chat/completions returned HTTP 404: the address or the model was not found.",
    );
    afterFakeTime(() => undefined, 10_000);
    expect(failed).toBeInTheDocument();
    afterFakeTime(
      () =>
        fireEvent.click(
          within(failed).getByRole("button", { name: "Dismiss" }),
        ),
      200,
    );
    expect(screen.queryByText("Couldn't connect")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
    );
    afterFakeTime(() => fireEvent.pointerDown(document.body), 200);
    expect(screen.queryByText("Couldn't connect")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    // Editing the address withdraws the result it no longer describes.
    fireEvent.change(screen.getByLabelText("API URL"), {
      target: { value: "https://api.example.com/v2/chat/completions" },
    });
    expect(screen.queryByText("Couldn't connect")).not.toBeInTheDocument();

    fixture.runtime.server.on("POST", testPath, () =>
      Response.json({
        context_window: 2048,
        model_id: "vendor/model",
        ok: true,
        protocol: "openai-chat",
        url: "https://api.example.com/v2/chat/completions",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    const connected = (await screen.findByText("Connected")).closest(
      '[role="status"]',
    )!;
    expect(connected).toHaveTextContent("vendor/model · 2K context");
    // Resting the pointer on a success keeps it; leaving lets it fade.
    fireEvent.mouseEnter(connected);
    afterFakeTime(() => undefined, 10_000);
    expect(connected).toBeInTheDocument();
    afterFakeTime(() => fireEvent.mouseLeave(connected), 1_500, 200);
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();
  });

  it("offers Switch on installed local models to return from BYOK mode", async () => {
    const fixture = setup([labView()]);
    const { switches } = withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          ...byokStatus,
          mode: "local",
          runtime: "pi",
          runtime_model: "localmodels-library/qwen3-coder-30b",
        },
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    await findModels();

    const switchButton = within(card("Qwen3 Coder 30B")).getByRole("button", {
      name: "Switch to Qwen3 Coder 30B",
    });
    expect(switchButton).toBeVisible();
    expect(
      within(card("Gemma 3 27B")).getByRole("button", {
        name: "Switch to Gemma 3 27B",
      }),
    ).toBeVisible();
    fireEvent.click(switchButton);
    await waitFor(() =>
      expect(switches).toEqual([
        { local_model_id: "qwen3-coder-30b:Q4_K_M", mode: "local" },
      ]),
    );
  });

  it("rechecks memory from Make room to load on unified Macs and surfaces refresh failures", async () => {
    const busyMac = macView({
      models: [
        modelView(
          localModel({
            download_bytes: gb(42.5),
            error: { code: "LOAD_NO_ROOM", detail: "need 46 GiB" },
            fit: "unified",
            id: "llama3.3-70b:Q4_K_M",
            memory_bytes: gb(46),
            name: "Llama 3.3 70B",
            pool: "unified",
            state: "failed",
          }),
        ),
      ],
      pools: [
        {
          holders: [],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(20),
        },
      ],
    });
    const fixture = setup([busyMac]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(dialog).toHaveTextContent("Other apps are using 20 GB.");

    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-mac"]));
    fixture.refreshes.length = 0;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Recheck memory" }),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-mac"]));

    publishSnapshot(fixture, {
      ...busyMac,
      observed_at: "2026-11-13T10:06:00.000Z",
      pools: [
        {
          holders: [],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: 0,
        },
      ],
    });

    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "Enough memory is free now (51.2 GB available).",
      ),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );

    // Failed rechecks show a retryable action error without crashing the library.
    fixture.runtime.server.on("POST", viewPath, () =>
      teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Recheck memory" }));
    expect(
      await screen.findByText(
        "The computer is offline. Reconnect it in Computers, then try again.",
      ),
    ).toBeInTheDocument();
  });

  it("clears preselected agent unloads after Recheck memory shows enough room", async () => {
    const busyMac = macView({
      models: [
        macView().models[0]!,
        modelView(
          localModel({
            download_bytes: gb(20),
            fit: "unified",
            id: "gemma3-27b:Q4_K_M",
            memory_bytes: gb(30),
            name: "Gemma 3 27B",
            pool: "unified",
            state: "idle",
          }),
        ),
      ],
      pools: [
        {
          holders: [
            {
              bytes: gb(14.3),
              id: "gpt-oss-20b:Q4_K_M",
              kind: "model",
              name: "GPT-OSS 20B",
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(34.3),
        },
      ],
    });
    const fixture = setup([busyMac]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Gemma 3 27B" }));
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(
      within(dialog).getByRole("checkbox", { name: /GPT-OSS 20B/ }),
    ).toBeChecked();
    expect(dialog).toHaveTextContent(
      "Another Me will move to standby and load on next message once memory is free.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    ).toBeEnabled();

    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-mac"]));
    fixture.refreshes.length = 0;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Recheck memory" }),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-mac"]));

    // Closing the external app frees 20 GB so 36.9 GB is free without unloading GPT-OSS 20B.
    publishSnapshot(fixture, {
      ...busyMac,
      observed_at: "2026-11-13T10:07:00.000Z",
      pools: [
        {
          holders: [
            {
              bytes: gb(14.3),
              id: "gpt-oss-20b:Q4_K_M",
              kind: "model",
              name: "GPT-OSS 20B",
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(14.3),
        },
      ],
    });

    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "Enough memory is free now (36.9 GB available).",
      ),
    );
    expect(dialog).not.toHaveTextContent("Another Me will move to standby");
    fireEvent.click(within(dialog).getByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-mac",
          modelId: "gemma3-27b:Q4_K_M",
        },
      ]),
    );
  });

  it("shows Switch on loaded and idle local models when BYOK is active and keeps Load/Unload controls", async () => {
    const small = localModel({
      id: "spark-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Spark 4B",
      pi_model: "localmodels-lib-spark-4b/Spark-4B",
      pool: "gpu:0",
      state: "loaded",
    });
    const standby = localModel({
      id: "qwen3.8-27b:IQ3_S",
      memory_bytes: gb(16),
      name: "Qwen3.8 27B",
      pi_model: "localmodels-lib-qwen3-8-27b/Qwen3.8-27B",
      pool: "gpu:0",
      state: "idle",
    });
    const view = labView({
      models: [modelView(small), modelView(standby)],
    });
    const fixture = setup([view]);
    enableReadyPi(fixture);
    withSource(fixture, {
      ...byokStatus,
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/vendor/model",
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    await findModels();

    expect(
      within(card("Spark 4B")).getByRole("button", {
        name: "Switch to Spark 4B",
      }),
    ).toBeVisible();
    expect(within(card("Spark 4B")).queryByText("Selected")).toBeNull();
    expect(
      within(card("Spark 4B")).getByRole("button", { name: "Unload Spark 4B" }),
    ).toBeVisible();
    expect(
      within(card("Qwen3.8 27B")).getByRole("button", {
        name: "Switch to Qwen3.8 27B",
      }),
    ).toBeVisible();
    expect(
      within(card("Qwen3.8 27B")).getByRole("button", {
        name: "Load Qwen3.8 27B",
      }),
    ).toBeVisible();
  });

  it("hides Recheck memory and Switch when read-only or offline while keeping one status notice", async () => {
    const busyView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(8),
                need_bytes: gb(16),
              },
            },
            fit: "none",
            id: "qwen3.8-27b:IQ3_S",
            memory_bytes: gb(16),
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
        modelView(
          localModel({
            id: "loaded:Q4",
            memory_bytes: gb(4),
            name: "Loaded Model",
            pi_model: "localmodels-library/loaded",
            pool: "gpu:0",
            state: "loaded",
          }),
        ),
      ],
      pools: [{ ...gpuPool(0, 24), used_bytes: gb(16) }],
      viewer_is_owner: false,
    });
    const readOnlyFixture = setup([busyView]);
    await renderPage(readOnlyFixture);
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Switch to /u }),
    ).not.toBeInTheDocument();

    cleanup();
    const offlineView = labView({
      ...busyView,
      computer: { ...busyView.computer, status: "offline" },
      viewer_is_owner: true,
    });
    await renderPage(setup([offlineView]));
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
  });

  it("shows a readable error while keeping the library when reading model source fails", async () => {
    const fixture = setup();
    fixture.runtime.server.on("GET", modelSourcePath, () =>
      teamHubErrorResponse(502, "MODEL_SOURCE_FAILED"),
    );

    await renderPage(fixture);
    await findModels();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Couldn't read how Agents on this computer get their model. Try again.",
    );
    const retry = within(alert).getByRole("button", { name: "Retry" });
    fixture.runtime.server.on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: {
          ...byokStatus,
          mode: "local",
          runtime: "pi",
          runtime_model: "localmodels-library/qwen3-coder-30b",
        },
        viewer_is_owner: true,
      }),
    );
    fireEvent.click(retry);
    await waitFor(() =>
      expect(
        within(screen.getByRole("tab", { name: /Local model/u })).getByRole(
          "img",
          { name: "In use" },
        ),
      ).toBeInTheDocument(),
    );
  });

  it("refetches model source when a Computer comes back online and disables BYOK when offline", async () => {
    const offlineLab = labView({
      computer: { ...labView().computer, status: "offline" },
    });
    const fixture = setup([offlineLab]);
    let online = false;
    fixture.runtime.server.on("GET", switchPath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online,
        ...(online ? { status: byokStatus } : {}),
        viewer_is_owner: true,
      }),
    );
    await renderPage(fixture);
    await findModels();

    // Service API keys stay reachable while the Computer is offline, while
    // model-source switching (BYOK) waits until status loads online.
    expect(
      screen.queryByRole("tab", { name: /BYOK/u }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "API keys" })).toBeVisible();

    online = true;
    publishSnapshot(fixture, labView());

    expect(
      await screen.findByRole("tab", { name: /BYOK/u, selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Test" })).toBeEnabled();

    // Going offline while viewing BYOK shows the offline notice and disables actions.
    publishSnapshot(fixture, offlineLab);
    expect(await screen.findByText(/Reconnect it in/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
  });

  it("auto-refreshes GPU memory on mount and reconnect, and disables BYOK on 503 LOCAL_COMPUTER_OFFLINE", async () => {
    const fixture = setup([labView()]);
    let sourceMode: "offline-503" | "online" = "online";
    fixture.runtime.server.on("GET", switchPath, ({ params }) => {
      if (sourceMode === "offline-503") {
        return teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE");
      }
      return Response.json({
        computer_id: params.computerId,
        online: true,
        status: byokStatus,
        viewer_is_owner: true,
      });
    });

    await renderPage(fixture);

    // Mount auto-refreshes GPU memory once for an online owned Computer.
    expect(await screen.findByRole("button", { name: "Edit" })).toBeEnabled();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));

    // A computers invalidation while the Computer is offline (503 LOCAL_COMPUTER_OFFLINE)
    // immediately disables BYOK and shows the offline notice.
    sourceMode = "offline-503";
    fixture.runtime.events.emitSignal({
      hint: { id: tenantId, resource: "computers", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled(),
    );
    expect(screen.getByText(/Reconnect it in/u)).toBeVisible();

    // When the Computer comes back online, a computers invalidation re-enables BYOK
    // and triggers a fresh GPU memory refresh.
    fixture.refreshes.length = 0;
    sourceMode = "online";
    fixture.runtime.events.emitSignal({
      hint: { id: tenantId, resource: "computers", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled(),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("resets stale BYOK test feedback, protects saved keys across origins, clears models on a new address, and takes typed model IDs", async () => {
    const fixture = setup([labView()]);
    const { listings, switches, tests } = withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: byokStatus,
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    expect(tabs).toHaveClass("self-start");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    expect(
      await screen.findByRole("option", { name: /^vendor\/model/u }),
    ).toBeInTheDocument();

    // Any model ID can be typed even when the endpoint listed models.
    const model = screen.getByLabelText("Model");
    fireEvent.change(model, { target: { value: "custom/alias" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("Connected")).toBeInTheDocument();

    // Another origin withdraws the result, the listed models and the saved key.
    const urlInput = screen.getByLabelText("API URL");
    fireEvent.change(urlInput, {
      target: { value: "https://other.example.net" },
    });
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /^vendor\/model/u }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("API key")).not.toHaveAttribute("placeholder");

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(tests).toHaveLength(2));
    expect(tests[1]).toEqual({
      byok: {
        base_url: "https://other.example.net",
        endpoint: "/chat/completions",
        model_id: "custom/alias",
        path: "/v1",
        protocol: "openai-chat",
      },
    });

    // Saving while already on BYOK returns cleanly to the saved connection card.
    fireEvent.change(urlInput, {
      target: { value: "https://api.example.com/v1/chat/completions" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByLabelText("API key")).toHaveAttribute(
      "placeholder",
      "Saved. Leave blank to keep it.",
    );
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-rotate" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(switches).toHaveLength(1));
    expect(
      await screen.findByRole("heading", { name: "vendor/model" }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("API key")).not.toBeInTheDocument();
    expect(listings).toHaveLength(1);
  });

  it("assigns Another Me to a newly loaded local model on direct-Pi while BYOK is active and refreshes Tenant Agents", async () => {
    const idleSmall = localModel({
      id: "spark-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Spark 4B",
      pi_model: "localmodels-lib-spark-4b/Spark-4B",
      pool: "gpu:0",
      state: "idle",
    });
    const loadedLarge = localModel({
      id: "qwen3.8-27b:IQ3_S",
      memory_bytes: gb(16),
      name: "Qwen3.8 27B",
      pi_model: "localmodels-lib-qwen3-8-27b/Qwen3.8-27B",
      pool: "gpu:0",
      state: "loaded",
    });
    const fixture = setup([labView({ models: [modelView(idleSmall)] })]);
    enableReadyPi(fixture);
    withSource(fixture, {
      ...byokStatus,
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/vendor/model",
    });
    let agentReads = 0;
    const patches: unknown[] = [];
    fixture.runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => {
      agentReads += 1;
      return {
        items: fixture.runtime.seed.tenantAgents,
        page: { has_more: false },
      };
    });
    fixture.runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body, params }) => {
        patches.push(body);
        const existing = fixture.runtime.seed.tenantAgents.find(
          (item) => item.actor.id === params.agentId,
        )!;
        return {
          ...existing,
          configuration_revision: existing.configuration_revision + 1,
          runtime: (body as { runtime: typeof existing.runtime }).runtime,
        };
      },
    );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    await findModels();

    // On a direct-Pi Computer, expanding a newly loaded local model lets the
    // owner assign an individual Agent even while BYOK is active.
    publishSnapshot(
      fixture,
      labView({
        models: [modelView(idleSmall), modelView(loadedLarge)],
        observed_at: "2026-11-13T10:08:00.000Z",
      }),
    );
    const readsBeforeAssign = agentReads;
    const largeCard = await waitFor(() => {
      const element = card("Qwen3.8 27B");
      expect(element).toBeDefined();
      return element;
    });
    fireEvent.click(
      within(largeCard).getByRole("button", {
        name: "Qwen3.8 27B",
      }),
    );
    const details = await screen.findByRole("region", {
      name: "Qwen3.8 27B details",
    });
    fireEvent.click(
      within(details).getByRole("combobox", {
        name: "Switch an Agent to Qwen3.8 27B",
      }),
    );
    fireEvent.click(
      await screen.findByRole("option", {
        name: "Jenny's Delegate",
      }),
    );
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toMatchObject({
      runtime: {
        model: "localmodels-lib-qwen3-8-27b/Qwen3.8-27B",
        placement: {
          computer_id: "computer-lab",
          runtime_type: "pi",
          type: "local",
        },
      },
    });
    await waitFor(() => expect(agentReads).toBeGreaterThan(readsBeforeAssign));
  });

  it("offers Remove for damaged files, warns for unloaded models with Agents, and recovers from missing Computers or TOOL_FAILED", async () => {
    const damaged = localModel({
      error: { code: "CHECKSUM_MISMATCH" },
      id: "broken:Q4",
      memory_bytes: gb(6),
      name: "Broken 6B",
      pool: "gpu:0",
      state: "failed",
    });
    const idleUsed = localModel({
      id: "idle-used:Q4",
      memory_bytes: gb(8),
      name: "Idle Used 8B",
      pi_model: "localmodels-library/idle-used",
      pool: "gpu:1",
      state: "idle",
    });
    const offlineFirst = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-offline",
        display_name: "Old Laptop",
        status: "offline",
      },
    });
    const onlineSecond = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-online",
        display_name: "Workstation",
        status: "online",
      },
      models: [modelView(damaged), modelView(idleUsed, ["Research agent"])],
      pools: [gpuPool(0, 24), { ...gpuPool(1, 24), used_bytes: gb(5) }],
    });
    const fixture = setup(
      [offlineFirst, onlineSecond],
      [inventoryComputer(offlineFirst), inventoryComputer(onlineSecond)],
    );
    await renderPage(fixture);
    await findModels();

    // Prefers the online Computer over an earlier offline one when no ?computer= is given.
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("Workstation");

    expect(statusOf("Broken 6B")).toBe("Couldn't load · files damaged");
    expect(
      screen.getByRole("button", { name: "Remove Broken 6B" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Retry Broken 6B" }),
    ).toBeNull();

    expect(statusOf("Idle Used 8B")).toBe("Standby · loads automatically");
    fireEvent.click(screen.getByRole("button", { name: "Idle Used 8B" }));
    expect(
      screen.getByRole("region", { name: "Idle Used 8B details" }),
    ).toHaveTextContent(
      "Research agent uses this model. Unloaded to save memory; loads automatically on next message when memory is free.",
    );

    // Details modal includes Other apps in the legend when external apps hold memory.
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const detailsDialog = screen.getByRole("dialog", {
      name: "Workstation details",
    });
    expect(detailsDialog).toHaveTextContent("Other apps");
    fireEvent.click(
      within(detailsDialog).getByRole("button", { name: "Close" }),
    );

    // A missing ?computer= shows clear copy and a button back to the owner's online Computer.
    cleanup();
    await renderPage(fixture, "?computer=computer-removed");
    expect(
      await screen.findByText(
        "This computer wasn't found. It may have been removed.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open Workstation" }));
    await findModels();
    expect(card("Broken 6B")).toBeVisible();

    // TOOL_FAILED offers Try again refresh when the Computer is online.
    publishSnapshot(fixture, {
      ...onlineSecond,
      available: false,
      models: [],
      observed_at: "2026-11-13T10:12:00.000Z",
      pools: [],
      reason: { code: "TOOL_FAILED" },
    });
    const retryTool = await screen.findByRole("button", { name: "Try again" });
    fixture.refreshes.length = 0;
    fireEvent.click(retryTool);
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-online"]));
  });

  it("clears optimistic action state when a snapshot lands before 202 and drops externally unloaded models from Make room", async () => {
    const baseMac = macView();
    const fixture = setup([baseMac]);
    let releaseAction!: () => void;
    fixture.runtime.server.on(
      "POST",
      actionPath,
      ({ body, params }) =>
        new Promise((resolve) => {
          fixture.actions.push({
            body,
            computerId: params.computerId!,
            modelId: params.modelId!,
          });
          releaseAction = () =>
            resolve(accepted((body as { action: string }).action));
        }),
    );
    await renderPage(fixture);
    await findModels();

    // Open Make room for Llama 3.3 70B (needs 46 GB, GPT-OSS 20B preselected).
    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    const checkbox = within(dialog).getByRole("checkbox", {
      name: /GPT-OSS 20B/u,
    });
    // Unchecking shows the shortfall hint cleanly.
    fireEvent.click(checkbox);
    expect(dialog).toHaveTextContent(
      "Select at least 9.1 GB more to unload before loading Llama 3.3 70B.",
    );
    fireEvent.click(checkbox);

    // Another model is unloaded externally, leaving another loaded model on the pool.
    const extraLoaded = localModel({
      fit: "unified",
      id: "extra:Q4",
      memory_bytes: gb(12),
      name: "Extra 12B",
      pool: "unified",
      state: "loaded",
    });
    publishSnapshot(fixture, {
      ...baseMac,
      models: [modelView(extraLoaded), baseMac.models[1]!],
      observed_at: "2026-11-13T10:09:00.000Z",
      pools: [
        {
          holders: [
            { bytes: gb(12), id: "extra:Q4", kind: "model", name: "Extra 12B" },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(12),
        },
      ],
    });
    const extraCheck = await within(dialog).findByRole("checkbox", {
      name: /Extra 12B/u,
    });
    fireEvent.click(extraCheck);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));
    // GPT-OSS 20B (no longer loaded) was filtered out of unload_first.
    expect(fixture.actions[0]).toEqual({
      body: { action: "load", unload_first: ["extra:Q4"] },
      computerId: "computer-mac",
      modelId: "llama3.3-70b:Q4_K_M",
    });

    // A newer snapshot arrives with the same failed status BEFORE the 202 resolves.
    publishSnapshot(fixture, {
      ...baseMac,
      models: [modelView(extraLoaded), baseMac.models[1]!],
      observed_at: "2026-11-13T10:10:00.000Z",
    });
    releaseAction();

    // Row does not stay stuck on "Loading" because observedAt was captured at click time.
    await waitFor(() =>
      expect(statusOf("Llama 3.3 70B")).toBe(
        "Couldn't load · not enough free memory",
      ),
    );
    expect(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    ).toBeEnabled();
  });

  it("preserves busy Agent warnings during mixed Make room handoff and shows queued handoff status", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate" || agent.actor.id === "actor-codex"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );
    expect(
      await screen.findByText(
        "Will switch Jenny's Delegate, Codex to Llama 3.3 70B once it finishes loading.",
      ),
    ).toBeVisible();

    // Codex starts working while Jenny's Delegate stays idle.
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              availability: {
                active_task_count: 1,
                label: "Working",
                status: "online",
              },
            }
          : agent,
    );
    fixture.runtime.events.emitSignal({
      hint: { id: "actor-codex", resource: "agents", tenant_id: tenantId },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "GET",
          "/v0/tenants/{tenantId}/agent-availability",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    // Idle Agent switches AND busy Agent warning survives instead of being wiped.
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/agents/{agentId}",
        ),
      ).toHaveLength(1),
    );
    expect(
      await screen.findByText(
        "Couldn't switch Codex to Llama 3.3 70B while working. Switch once the current turn finishes.",
      ),
    ).toBeVisible();
  });

  it("surfaces BYOK gateway and endpoint failure details when switching fails", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
    const gatewayDetail =
      "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it";
    const responses = [
      Response.json(
        {
          error: {
            code: "BYOK_GATEWAY_FAILED",
            details: [{ field: "gateway", reason: gatewayDetail }],
            message: gatewayDetail,
            request_id: "test-byok-gateway-detail",
          },
        },
        { status: 502 },
      ),
      Response.json(
        {
          error: {
            code: "BYOK_GATEWAY_FAILED",
            message: "The Computer could not configure its local BYOK gateway",
            request_id: "test-byok-gateway-plain",
          },
        },
        { status: 502 },
      ),
      teamHubErrorResponse(
        409,
        "BYOK_AUTH_FAILED",
        "https://api.kimi.com/coding/v1/chat/completions rejected the API key (HTTP 401).",
      ),
    ];
    let attempt = 0;
    fixture.runtime.server.on(
      "POST",
      switchPath,
      () => responses[attempt++] ?? responses[responses.length - 1]!,
    );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    const submit = await screen.findByRole("button", {
      name: "Switch",
    });

    fireEvent.click(submit);
    const gatewayAlert = await screen.findByRole("alert");
    expect(gatewayAlert).toHaveTextContent(
      `The computer couldn't configure its BYOK profile: ${gatewayDetail}`,
    );
    expect(gatewayAlert).not.toHaveTextContent(
      "The computer couldn't switch. Try again.",
    );

    fireEvent.click(submit);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        /^The computer couldn't configure its BYOK profile\.$/u,
      ),
    );

    fireEvent.click(submit);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "https://api.kimi.com/coding/v1/chat/completions rejected the API key (HTTP 401).",
      ),
    );
  });

  it("localizes BYOK gateway failure copy in Simplified Chinese while keeping Computer detail", async () => {
    try {
      await setLanguage("zh-CN");
      const fixture = setup([labView()]);
      withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
      const gatewayDetail =
        "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it";
      const responses = [
        Response.json(
          {
            error: {
              code: "BYOK_GATEWAY_FAILED",
              details: [{ field: "gateway", reason: gatewayDetail }],
              message: gatewayDetail,
              request_id: "test-byok-gateway-zh-detail",
            },
          },
          { status: 502 },
        ),
        Response.json(
          {
            error: {
              code: "BYOK_GATEWAY_FAILED",
              message:
                "The Computer could not configure its local BYOK gateway",
              request_id: "test-byok-gateway-zh-plain",
            },
          },
          { status: 502 },
        ),
      ];
      let attempt = 0;
      fixture.runtime.server.on(
        "POST",
        switchPath,
        () => responses[attempt++] ?? responses[responses.length - 1]!,
      );
      await renderPage(fixture);

      fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
      const submit = await screen.findByRole("button", {
        name: zhCN.localModels.switchModel,
      });

      fireEvent.click(submit);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        zhCN.localModels.sourceByokGatewayFailedDetail.replace(
          "{detail}",
          gatewayDetail,
        ),
      );
      expect(alert).not.toHaveTextContent(zhCN.localModels.sourceSwitchFailed);

      fireEvent.click(submit);
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          zhCN.localModels.sourceByokGatewayFailed,
        ),
      );
    } finally {
      resetLanguageForTest();
    }
  });

  it("shows a host blocker banner with Switch to BYOK when the Computer has an unsupported GPU", async () => {
    const amdView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
      pools: [],
    });
    const fixture = setup([amdView]);
    withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
    await renderPage(fixture);

    const banner = await screen.findByRole("complementary", {
      name: "Local model requirements",
    });
    expect(banner).toHaveTextContent(
      "Local models need an NVIDIA GPU or Apple Silicon Mac",
    );
    expect(banner).toHaveTextContent("AMD GPU");
    expect(statusOf("Qwen3.8 27B")).toBe("Can't download · GPU not supported");

    fireEvent.click(
      within(banner).getByRole("button", { name: "Switch to BYOK" }),
    );
    expect(await screen.findByRole("button", { name: "Switch" })).toBeVisible();
  });

  it("shows driver update and missing runtime banners with Recheck memory and RAM detail copy", async () => {
    const driverView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "DRIVER_UPDATE_REQUIRED",
                detected_cuda: "11.8",
                driver_version: "525.60",
                required_cuda: "12.4",
              },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
      pools: [],
    });
    const fixture = setup([driverView]);
    await renderPage(fixture);

    const banner = await screen.findByRole("complementary", {
      name: "Local model requirements",
    });
    expect(banner).toHaveTextContent(
      "Update the NVIDIA driver to use local models",
    );
    expect(banner).toHaveTextContent("CUDA 11.8");
    expect(banner).toHaveTextContent("CUDA 12.4");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Update driver…" }),
    );
    const driverDialog = await screen.findByRole("dialog", {
      name: "Update NVIDIA driver",
    });
    expect(driverDialog).toHaveTextContent("Driver 525.60 · CUDA 11.8");
    expect(driverDialog).toHaveTextContent("Driver 550+ · CUDA 12.4");
    fireEvent.click(within(driverDialog).getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Update NVIDIA driver" }),
      ).toBeNull(),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    fixture.refreshes.length = 0;
    fireEvent.click(
      within(banner).getByRole("button", { name: "Recheck memory" }),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));

    cleanup();
    const runtimeView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "RUNTIME_DEPENDENCY_MISSING",
                missing_libraries: ["libgomp.so.1"],
              },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
      pools: [],
    });
    await renderPage(setup([runtimeView]));
    const runtimeBanner = await screen.findByRole("complementary", {
      name: "Local model requirements",
    });
    expect(runtimeBanner).toHaveTextContent("libgomp.so.1");
    expect(statusOf("Qwen3.8 27B")).toBe(
      "Can't download · missing runtime library",
    );

    cleanup();
    const ramShortView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(8),
                memory_kind: "ram",
                need_bytes: gb(16),
              },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
    });
    await renderPage(setup([ramShortView]));
    await findModels();
    expect(statusOf("Qwen3.8 27B")).toBe("Can't download · needs 16 GB RAM");
    fireEvent.click(screen.getByRole("button", { name: "Qwen3.8 27B" }));
    expect(
      screen.getByRole("region", { name: "Qwen3.8 27B details" }),
    ).toHaveTextContent(
      "Needs 16 GB of system memory (RAM); this computer has 8 GB available.",
    );
  });

  it("shows a prominent warning banner when localmodels debug mode is active, in English and Chinese", async () => {
    const debugView = labView({
      debug: {
        config_path: "/home/ana/.config/localmodels/debug.json",
        mode: "tiny",
        source: "user_config",
      },
    });
    await renderPage(setup([debugView]));
    const banner = await screen.findByRole("complementary", {
      name: "Debug mode active",
    });
    expect(banner).toHaveTextContent("Debug mode active (tiny)");
    expect(banner).toHaveTextContent(
      "/home/ana/.config/localmodels/debug.json",
    );
    expect(banner).toHaveTextContent("localmodels debug off");

    cleanup();
    try {
      await setLanguage("zh-CN");
      const zhDebugView = labView({
        debug: { mode: "simulate", source: "env" },
      });
      await renderPage(setup([zhDebugView]));
      const zhBanner = await screen.findByRole("complementary", {
        name: zhCN.localModels.debugBannerRegion,
      });
      expect(zhBanner).toHaveTextContent(
        zhCN.localModels.debugBannerSimulateTitle,
      );
      expect(zhBanner).toHaveTextContent(zhCN.localModels.debugBannerEnvBody);
    } finally {
      resetLanguageForTest();
    }
  });

  it("recovers cleanly after manual Recheck returns LOCAL_COMPUTER_OFFLINE and the Computer reconnects", async () => {
    const onlineView = labView();
    const offlineView = labView({
      computer: { ...onlineView.computer, status: "offline" },
    });
    const fixture = setup([onlineView]);
    let computerOnline = true;
    fixture.runtime.server
      .on("GET", viewPath, () => (computerOnline ? onlineView : offlineView))
      .on("GET", modelSourcePath, ({ params }) =>
        computerOnline
          ? Response.json({
              computer_id: params.computerId,
              online: true,
              viewer_is_owner: true,
            })
          : teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      )
      .on("POST", viewPath, ({ params }) => {
        if (!computerOnline) {
          return teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE");
        }
        fixture.refreshes.push(params.computerId!);
        return Response.json(
          { action: "refresh", computer_id: params.computerId },
          { status: 202 },
        );
      });

    await renderPage(fixture);
    await findModels();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    fixture.refreshes.length = 0;

    // The Computer disconnects just before the owner clicks Recheck memory.
    computerOnline = false;
    fireEvent.click(screen.getByRole("button", { name: "Recheck memory" }));
    expect(
      await screen.findByText(
        "The computer is offline. Reconnect it in Computers, then try again.",
      ),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Recheck memory" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/This is what it last reported\./u)).toBeVisible();

    // Once the Computer reconnects, offline state clears, Recheck memory returns,
    // the stale offline error banner clears, and reconnect auto-refresh runs.
    computerOnline = true;
    fixture.runtime.events.emitSignal({
      hint: { id: tenantId, resource: "computers", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    const recheck = await screen.findByRole("button", {
      name: "Recheck memory",
    });
    expect(
      screen.queryByText(
        "The computer is offline. Reconnect it in Computers, then try again.",
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/This is what it last reported\./u),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    await waitFor(() => expect(recheck).toBeEnabled());

    // Subsequent manual Recheck continues working with no deadlock.
    fixture.refreshes.length = 0;
    fireEvent.click(recheck);
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("still invalidates local-models after mount auto-refresh settles under StrictMode", async () => {
    const initial = labView();
    const refreshed = labView({
      observed_at: "2026-11-13T10:15:00.000Z",
      pools: [gpuPool(0, 24)],
    });
    const fixture = setup([initial]);
    let releaseRefresh!: () => void;
    let getCount = 0;
    fixture.runtime.server
      .on("GET", viewPath, () => {
        getCount += 1;
        return fixture.views["computer-lab"]!;
      })
      .on(
        "POST",
        viewPath,
        ({ params }) =>
          new Promise((resolve) => {
            fixture.refreshes.push(params.computerId!);
            releaseRefresh = () =>
              resolve(
                Response.json(
                  { action: "refresh", computer_id: params.computerId },
                  { status: 202 },
                ),
              );
          }),
      );

    await renderPage(fixture, "", { strictMode: true });
    await findModels();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    const recheck = screen.getByRole("button", { name: "Recheck memory" });
    expect(recheck).toBeDisabled();
    expect(recheck).toHaveAttribute("aria-busy", "true");
    fireEvent.click(recheck);
    expect(fixture.refreshes).toEqual(["computer-lab"]);
    const readsBeforeSettle = getCount;

    fixture.views["computer-lab"] = refreshed;
    await reactAct(async () => {
      releaseRefresh();
    });

    await waitFor(() => expect(getCount).toBeGreaterThan(readsBeforeSettle));
    await waitFor(() => expect(recheck).toBeEnabled());
    expect(fixture.refreshes).toEqual(["computer-lab"]);
  });

  it("polls while model-source is offline even if local-models still says online, then stops polling once online", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup([labView()]);
      let sourceOnline = false;
      let sourceReads = 0;
      let modelReads = 0;
      fixture.runtime.server
        .on("GET", viewPath, () => {
          modelReads += 1;
          return fixture.views["computer-lab"]!;
        })
        .on("GET", modelSourcePath, ({ params }) => {
          sourceReads += 1;
          if (!sourceOnline) {
            return teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE");
          }
          return Response.json({
            computer_id: params.computerId,
            online: true,
            viewer_is_owner: true,
          });
        });

      await renderPage(fixture);
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(screen.getByText(/Reconnect it in/u)).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Recheck memory" }),
      ).not.toBeInTheDocument();

      // Computer reconnects without an SSE event; 5s polling recovers both queries.
      sourceOnline = true;
      const sourceReadsBeforePoll = sourceReads;
      const modelReadsBeforePoll = modelReads;
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(sourceReads).toBeGreaterThan(sourceReadsBeforePoll);
      expect(modelReads).toBeGreaterThan(modelReadsBeforePoll);
      expect(
        screen.getByRole("button", { name: "Recheck memory" }),
      ).toBeEnabled();
      expect(screen.queryByText(/Reconnect it in/u)).not.toBeInTheDocument();

      // Once back online, polling stops cleanly with no refetch loop.
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const settledSourceReads = sourceReads;
      const settledModelReads = modelReads;
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(sourceReads).toBe(settledSourceReads);
      expect(modelReads).toBe(settledModelReads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows probe timeout copy instead of switch timeout copy on BYOK probes", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    fixture.runtime.server
      .on("POST", modelsPath, () =>
        teamHubErrorResponse(
          504,
          "MODEL_SOURCE_UNCONFIRMED",
          "The Computer did not answer in time",
        ),
      )
      .on("POST", testPath, () =>
        teamHubErrorResponse(
          504,
          "MODEL_SOURCE_UNCONFIRMED",
          "The Computer did not answer in time",
        ),
      );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    expect(
      await screen.findByText(
        "The computer didn't answer in time while checking the endpoint. Try again.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(/It may still be switching/u),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The computer didn't answer in time while checking the endpoint. Try again.",
    );
    expect(alert).not.toHaveTextContent("It may still be switching");
  });

  it("aborts and ignores stale BYOK models and test probes across rapid edits and tab switches", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    const heldModels: {
      release: (response: Response) => void;
      signal: AbortSignal;
    }[] = [];
    const heldTests: {
      release: (response: Response) => void;
      signal: AbortSignal;
    }[] = [];
    fixture.runtime.server
      .on(
        "POST",
        modelsPath,
        ({ request }) =>
          new Promise<Response>((resolve) => {
            heldModels.push({ release: resolve, signal: request.signal });
          }),
      )
      .on(
        "POST",
        testPath,
        ({ request }) =>
          new Promise<Response>((resolve) => {
            heldTests.push({ release: resolve, signal: request.signal });
          }),
      );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const listButton = screen.getByRole("button", {
      name: "List models",
    });
    const urlInput = screen.getByLabelText("API URL");
    const modelInput = screen.getByLabelText("Model");

    // First models probe is aborted and cleared as soon as the address changes.
    fireEvent.click(listButton);
    await waitFor(() => expect(heldModels).toHaveLength(1));

    fireEvent.change(urlInput, {
      target: { value: "https://other.example.net" },
    });
    expect(heldModels[0]!.signal.aborted).toBe(true);

    // A newer models probe succeeds; settling the stale first probe does not overwrite it or flash an error.
    fireEvent.click(listButton);
    await waitFor(() => expect(heldModels).toHaveLength(2));
    await reactAct(async () => {
      heldModels[1]!.release(
        Response.json({
          models: [{ id: "other/model", name: "Other" }],
          url: "https://other.example.net/v1/models",
        }),
      );
    });
    expect(
      await screen.findByRole("option", { name: /^other\/model/u }),
    ).toBeVisible();

    await reactAct(async () => {
      heldModels[0]!.release(
        teamHubErrorResponse(502, "MODEL_SOURCE_FAILED", "stale models error"),
      );
    });
    expect(
      screen.getByRole("option", { name: /^other\/model/u }),
    ).toBeVisible();
    expect(screen.queryByText("stale models error")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Something went wrong. Try again."),
    ).not.toBeInTheDocument();

    // First test probe is aborted when the model changes; settling it after a newer test never overwrites Connected.
    const testButton = screen.getByRole("button", { name: "Test" });
    fireEvent.click(testButton);
    await waitFor(() => expect(heldTests).toHaveLength(1));

    fireEvent.change(modelInput, { target: { value: "other/model" } });
    expect(heldTests[0]!.signal.aborted).toBe(true);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(testButton);
    await waitFor(() => expect(heldTests).toHaveLength(2));
    await reactAct(async () => {
      heldTests[1]!.release(
        Response.json({
          context_window: 65_536,
          model_id: "other/model",
          ok: true,
          protocol: "openai-chat",
          url: "https://other.example.net/v1/chat/completions",
        }),
      );
    });
    const connected = (await screen.findByText("Connected")).closest(
      '[role="status"]',
    );
    expect(connected).toHaveTextContent("other/model · 64K context");

    await reactAct(async () => {
      heldTests[0]!.release(
        teamHubErrorResponse(502, "MODEL_SOURCE_FAILED", "stale test error"),
      );
    });
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.queryByText("Couldn't connect")).not.toBeInTheDocument();
    expect(screen.queryByText("stale test error")).not.toBeInTheDocument();

    // Switching tabs aborts in-flight probes cleanly on unmount without flashing errors.
    fireEvent.click(listButton);
    fireEvent.click(testButton);
    await waitFor(() => {
      expect(heldModels).toHaveLength(3);
      expect(heldTests).toHaveLength(3);
    });
    fireEvent.click(screen.getByRole("tab", { name: "Local model" }));
    expect(heldModels[2]!.signal.aborted).toBe(true);
    expect(heldTests[2]!.signal.aborted).toBe(true);

    await reactAct(async () => {
      heldModels[2]!.release(
        teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      );
      heldTests[2]!.release(
        teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      );
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Featured Inkling 2 Mini spotlight", () => {
  const switchPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

  function inklingModel(
    fields: Partial<Parameters<typeof localModel>[0]> = {},
  ) {
    return localModel({
      active_parameters: "3.4B",
      architecture: "moe",
      capabilities: ["coding", "vision", "tool_use"],
      context_tokens: 1_048_576,
      download_bytes: gb(16.5),
      family: "other",
      fit: "gpu",
      id: "inkling-2-mini:UD-Q4_K_M",
      license: "Apache-2.0",
      memory_bytes: gb(19.2),
      name: "Inkling 2 Mini",
      parameters: "26.4B",
      pi_model: "localmodels-library/inkling-2-mini",
      pool: "gpu:1",
      publisher: "Thinking Machines",
      quant: "UD-Q4_K_M",
      source_url: "https://huggingface.co/thinkingmachines/Inkling-2-Mini",
      vision: true,
      ...fields,
    });
  }

  function spotlightRegion() {
    return screen.getByRole("region", {
      name: "Featured model: Inkling 2 Mini",
    });
  }

  it("wraps the single Inkling 2 Mini ModelRow with partner links, real download/cancel, live progress, and no duplicate controls", async () => {
    const view = labView({
      models: [...labView().models, modelView(inklingModel())],
    });
    const fixture = setup([view]);
    await renderPage(fixture);
    await findModels();

    const spotlight = spotlightRegion();
    expect(spotlight).toHaveAttribute("data-in-catalog", "true");
    expect(spotlight).toHaveTextContent("Featured · Thinking Machines");
    expect(spotlight).toHaveTextContent("Inkling 2 Mini");

    const announcement = within(spotlight).getByRole("link", {
      name: "Read announcement",
    });
    expect(announcement).toHaveAttribute(
      "href",
      "https://thinkingmachines.ai/news/inkling-2-mini/",
    );
    expect(announcement).toHaveAttribute("target", "_blank");
    expect(announcement).toHaveAttribute("rel", "noopener noreferrer");

    const huggingFace = within(spotlight).getByRole("link", {
      name: "Hugging Face",
    });
    expect(huggingFace).toHaveAttribute(
      "href",
      "https://huggingface.co/thinkingmachines/Inkling-2-Mini",
    );
    expect(huggingFace).toHaveAttribute("target", "_blank");
    expect(huggingFace).toHaveAttribute("rel", "noopener noreferrer");

    // Inkling 2 Mini renders once inside the spotlight at the top of Models,
    // without duplicating controls or a second row below.
    expect(statuses()).toEqual([
      "Inkling 2 Mini: 16.5 GB",
      "Qwen3 Coder 30B: Loaded · GPU 0 · 21.4 GB",
      "Gemma 3 27B: Standby",
      "GPT-OSS 20B: 12.1 GB",
      "Gemma 3 4B: 3.3 GB",
      "Llama 3.3 70B: 42.5 GB · runs slower",
      "Llama 3.1 405B: Can't download · needs 230 GB",
    ]);
    expect(
      screen.getAllByRole("button", { name: "Download Inkling 2 Mini" }),
    ).toHaveLength(1);
    const inklingCard = within(spotlight).getByRole("article");
    expect(inklingCard).toBe(card("Inkling 2 Mini"));
    expect(inklingCard).toHaveAttribute("data-status", "available");
    expect(inklingCard).toHaveAttribute("data-featured", "true");
    expect(within(inklingCard).queryByText("Featured")).toBeNull();
    const inklingTile = inklingCard.querySelector('[data-family="other"]');
    expect(inklingTile).toHaveAttribute("data-brand", "thinkingmachines");
    expect(inklingTile?.querySelector("img")).toBeInTheDocument();

    // Clicking Download in the spotlight runs the real download action.
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );

    const mb = 1024 * 1024;
    publishSnapshot(
      fixture,
      withModel(view, "inkling-2-mini:UD-Q4_K_M", {
        download: {
          bytes_per_second: 50 * mb,
          done_bytes: 5_000 * mb,
          step: "download",
          total_bytes: 20_000 * mb,
        },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(spotlight).toHaveTextContent(
        "Downloading · 25% · 50 MB/s · 5m left",
      ),
    );
    expect(within(spotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "downloading",
    );
    expect(
      within(spotlight).getByRole("progressbar", {
        name: "Inkling 2 Mini download progress",
      }),
    ).toHaveAttribute("aria-valuenow", "25");

    fireEvent.click(
      within(spotlight).getByRole("button", { name: "Cancel Inkling 2 Mini" }),
    );
    await waitFor(() =>
      expect(fixture.actions.at(-1)?.body).toEqual({ action: "cancel" }),
    );

    // When Inkling 2 Mini is also recommended, the spotlight row keeps one Recommended label.
    publishSnapshot(
      fixture,
      labView({
        models: [
          modelView(inklingModel({ recommended: true })),
          modelView(
            localModel({
              id: "gemma3-4b:Q4_K_M",
              name: "Gemma 3 4B",
            }),
          ),
        ],
        observed_at: "2026-11-13T10:02:00.000Z",
      }),
    );
    await waitFor(() => expect(statusOf("Inkling 2 Mini")).toBe("16.5 GB"));
    const recommendedRow = within(spotlight).getByRole("article");
    expect(recommendedRow).toHaveAttribute("data-featured", "true");
    expect(recommendedRow).toHaveAttribute("data-recommended", "true");
    expect(within(recommendedRow).getAllByText("Recommended")).toHaveLength(1);
  });

  it("loads directly when room exists and retries with Make room when the pool is full", async () => {
    const idleRoomView = labView({
      models: [
        ...labView().models,
        modelView(inklingModel({ pool: "gpu:1", state: "idle" })),
      ],
    });
    const fixture = setup([idleRoomView]);
    await renderPage(fixture);
    await findModels();

    const spotlight = spotlightRegion();
    expect(within(spotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "idle",
    );
    fireEvent.click(
      within(spotlight).getByRole("button", { name: "Load Inkling 2 Mini" }),
    );
    await waitFor(() =>
      expect(within(spotlight).getByRole("article")).toHaveAttribute(
        "data-status",
        "loading",
      ),
    );
    expect(spotlight).toHaveTextContent("Loading · GPU 1");
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // When the target pool is full (failed with LOAD_NO_ROOM), the wrapped row
    // offers Retry (matching ModelRow) and opens Make room.
    cleanup();
    const tightMac = macView({
      models: [
        macView().models[0]!,
        modelView(
          inklingModel({
            error: { code: "LOAD_NO_ROOM" },
            fit: "unified",
            memory_bytes: gb(40),
            pool: "unified",
            state: "failed",
          }),
        ),
      ],
    });
    const macFixture = setup([tightMac]);
    await renderPage(macFixture);
    await findModels();

    const macSpotlight = spotlightRegion();
    expect(within(macSpotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "failed",
    );
    expect(macSpotlight).toHaveTextContent(
      "Couldn't load · not enough free memory",
    );
    fireEvent.click(
      within(macSpotlight).getByRole("button", {
        name: "Retry Inkling 2 Mini",
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() =>
      expect(macFixture.actions).toEqual([
        {
          body: { action: "load", unload_first: ["gpt-oss-20b:Q4_K_M"] },
          computerId: "computer-mac",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );
  });

  it("shows Loaded state with per-agent assignment and Open chat actions without a Switch button", async () => {
    const loadedView = labView({
      models: [
        ...labView().models,
        modelView(
          inklingModel({
            endpoint: { base_url: "http://127.0.0.1:18101/v1" },
            pool: "gpu:1",
            state: "loaded",
          }),
        ),
      ],
    });
    const fixture = setup([loadedView]);
    enableReadyPi(fixture);
    const patches: unknown[] = [];
    fixture.runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body, params }) => {
        patches.push(body);
        const existing = fixture.runtime.seed.tenantAgents.find(
          (item) => item.actor.id === params.agentId,
        )!;
        return {
          ...existing,
          configuration_revision: existing.configuration_revision + 1,
          runtime: (body as { runtime: typeof existing.runtime }).runtime,
        };
      },
    );

    await renderPage(fixture);
    await findModels();

    const spotlight = spotlightRegion();
    expect(within(spotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "loaded",
    );
    expect(spotlight).toHaveTextContent("Loaded · GPU 1 · 19.2 GB");
    expect(
      within(spotlight).queryByRole("button", { name: /^Switch/u }),
    ).not.toBeInTheDocument();
    const useButton = await within(spotlight).findByRole("button", {
      name: "Use Inkling 2 Mini with Jenny's Delegate",
    });
    fireEvent.click(useButton);
    await waitFor(() =>
      expect(patches).toEqual([
        expect.objectContaining({
          runtime: expect.objectContaining({
            model: "localmodels-library/inkling-2-mini",
          }),
        }),
      ]),
    );

    // When Another Me is already using loaded Inkling 2 Mini, spotlight offers Open chat.
    cleanup();
    const chatFixture = setup([loadedView]);
    enableReadyPi(chatFixture);
    chatFixture.runtime.seed.tenantAgents =
      chatFixture.runtime.seed.tenantAgents.map((agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/inkling-2-mini",
                placement: {
                  computer_id: "computer-lab",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
      );
    await renderPage(chatFixture);
    await findModels();

    const chatSpotlight = spotlightRegion();
    const openChat = await within(chatSpotlight).findByRole("link", {
      name: "Open chat",
    });
    expect(openChat).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-another-me/chat",
    );
  });

  it("handles unavailable, offline, read-only, multi-variant, org-prefixed, and absent-from-catalog states cleanly", async () => {
    // 1. Absent from catalog.
    await renderPage(setup([labView()]));
    await findModels();

    const absentSpotlight = spotlightRegion();
    expect(absentSpotlight).toHaveAttribute("data-in-catalog", "false");
    expect(absentSpotlight).toHaveTextContent(
      "Not in this computer's catalog yet. Update Linger to get it.",
    );
    expect(within(absentSpotlight).queryByRole("article")).toBeNull();
    expect(
      within(absentSpotlight).getByRole("link", { name: "Read announcement" }),
    ).toHaveAttribute(
      "href",
      "https://thinkingmachines.ai/news/inkling-2-mini/",
    );
    expect(
      within(absentSpotlight).getByRole("link", { name: "Hugging Face" }),
    ).toHaveAttribute(
      "href",
      "https://huggingface.co/thinkingmachines/Inkling-2-Mini",
    );

    // 2. Unavailable (memory insufficient) when it is the only model in catalog.
    cleanup();
    await renderPage(
      setup([
        labView({
          models: [
            modelView(
              inklingModel({
                availability: {
                  downloadable: false,
                  reason: {
                    code: "MEMORY_INSUFFICIENT",
                    have_bytes: gb(12),
                    need_bytes: gb(20),
                  },
                },
                fit: "none",
                memory_bytes: gb(20),
                pool: undefined,
              }),
            ),
          ],
        }),
      ]),
    );
    await findModels();

    const unavailableSpotlight = spotlightRegion();
    expect(within(unavailableSpotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "unavailable",
    );
    expect(unavailableSpotlight).toHaveTextContent(
      "Can't download · needs 20 GB",
    );
    expect(
      within(unavailableSpotlight).queryByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeNull();
    expect(
      within(unavailableSpotlight).getByRole("link", { name: "Hugging Face" }),
    ).toBeVisible();

    // 3. Offline computer disables spotlight actions while preserving one page status notice.
    cleanup();
    await renderPage(
      setup([
        labView({
          computer: { ...labView().computer, status: "offline" },
          models: [modelView(inklingModel())],
        }),
      ]),
    );
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeDisabled();

    // 4. Read-only viewer disables spotlight actions while keeping partner links clickable.
    cleanup();
    await renderPage(
      setup([
        labView({
          models: [modelView(inklingModel())],
          viewer_is_owner: false,
        }),
      ]),
    );
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeDisabled();
    expect(
      within(spotlightRegion()).getByRole("link", {
        name: "Read announcement",
      }),
    ).toBeVisible();

    // 5. Multiple sibling quant entries group into one spotlight card with an inline version switcher.
    cleanup();
    const multiFixture = setup([
      labView({
        models: [
          modelView(
            inklingModel({
              download_bytes: gb(11.4),
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(13.5),
              name: "Inkling 2 Mini (IQ3_XXS)",
              quant: "UD-IQ3_XXS",
            }),
          ),
          modelView(inklingModel()),
        ],
      }),
    ]);
    await renderPage(multiFixture);
    await findModels();

    expect(statuses()).toEqual(["Inkling 2 Mini: 16.5 GB"]);
    expect(screen.queryByText("Featured")).not.toBeInTheDocument();
    const versionPicker = within(spotlightRegion()).getByRole("combobox", {
      name: "Choose version for Inkling 2 Mini",
    });
    expect(versionPicker).toHaveTextContent("UD-Q4_K_M");
    fireEvent.click(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    );
    await waitFor(() =>
      expect(multiFixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );
    fireEvent.click(versionPicker);
    const iq3Option = await screen.findByRole("option", {
      name: /UD-IQ3_XXS/u,
    });
    fireEvent.click(iq3Option);
    expect(statuses()).toEqual(["Inkling 2 Mini: 11.4 GB"]);

    // 6. On a 16 GB GPU where Q4 is unavailable, spotlight defaults to sibling IQ3_XXS.
    cleanup();
    const gpu16Fixture = setup([
      labView({
        models: [
          modelView(
            inklingModel({
              availability: {
                downloadable: false,
                reason: {
                  code: "MEMORY_INSUFFICIENT",
                  have_bytes: gb(16),
                  need_bytes: gb(19.2),
                },
              },
              fit: "none",
              pool: undefined,
            }),
          ),
          modelView(
            inklingModel({
              download_bytes: gb(11.4),
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(13.5),
              name: "Inkling 2 Mini (IQ3_XXS)",
              pool: "gpu:0",
              quant: "UD-IQ3_XXS",
            }),
          ),
        ],
        pools: [gpuPool(0, 16)],
      }),
    ]);
    await renderPage(gpu16Fixture);
    await findModels();

    const gpu16Spotlight = spotlightRegion();
    expect(within(gpu16Spotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "available",
    );
    expect(gpu16Spotlight).toHaveTextContent("Inkling 2 Mini");
    expect(
      within(gpu16Spotlight).getByRole("combobox", {
        name: "Choose version for Inkling 2 Mini",
      }),
    ).toHaveTextContent("UD-IQ3_XXS");
    expect(gpu16Spotlight).toHaveTextContent("11.4 GB");
    fireEvent.click(
      within(gpu16Spotlight).getByRole("button", {
        name: "Download Inkling 2 Mini (IQ3_XXS)",
      }),
    );
    await waitFor(() =>
      expect(gpu16Fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
        },
      ]),
    );

    // 7. Org-prefixed / mixed-case IDs match consistently with Desktop and the installer.
    cleanup();
    await renderPage(
      setup([
        labView({
          models: [
            modelView(
              inklingModel({
                id: "thinkingmachines/Inkling-2-Mini",
              }),
            ),
          ],
        }),
      ]),
    );
    await findModels();
    expect(spotlightRegion()).toHaveAttribute("data-in-catalog", "true");
    expect(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeEnabled();
  });

  it("displays structured engine pills and expanded engine, concurrency, and hybrid system memory facts", async () => {
    const polyModel = localModel({
      concurrency: 1,
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.19-poly.1 · CUDA",
      host_ram_bytes: gb(19.8),
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(16.5),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      pi_model: "localmodels-library/inkling-2-mini-q4-poly",
      quant: "UD-Q4_K_XL",
      state: "loaded",
    });
    const llamaModel = localModel({
      concurrency: 2,
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588-mix-c0c3de8 · CUDA",
      id: "inkling-2-mini:UD-Q4_K_M",
      memory_bytes: gb(21.4),
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      recommended: true,
      state: "absent",
    });
    const legacyModel = localModel({
      id: "qwen3.8-27b:UD-Q4_K_M",
      name: "Qwen 3.8 27B",
      quant: "UD-Q4_K_M",
      state: "absent",
    });
    const view = labView({
      models: [
        modelView(polyModel),
        modelView(llamaModel),
        modelView(legacyModel),
      ],
    });
    view.computer.host!.engine_label =
      "llama.cpp b11370 · CUDA + PolyStrata 0.2.19-poly.1 · CUDA";

    await renderPage(setup([view]));
    await findModels();

    // PolyStrata and llama.cpp Inkling variants group into one Spotlight card with a version switcher.
    const inklingCard = card("Inkling 2 Mini");
    const legacyCard = card("Qwen 3.8 27B");

    const polyBadge = within(inklingCard).getByText("PolyStrata");
    expect(polyBadge).toHaveAttribute("data-engine", "polystrata");
    expect(polyBadge).not.toHaveAttribute("title");
    const polyHintWrapper = polyBadge.parentElement as HTMLElement;
    expect(polyHintWrapper).toHaveAttribute("tabindex", "0");
    expect(within(polyHintWrapper).getByRole("tooltip").textContent).toContain(
      "PolyStrata 0.2.19-poly.1 · CUDA",
    );

    expect(within(legacyCard).queryByText("PolyStrata")).toBeNull();
    expect(within(legacyCard).queryByText("llama.cpp")).toBeNull();

    // Expand PolyStrata row: Engine, Concurrency, and System memory are shown.
    fireEvent.click(
      within(inklingCard).getByRole("button", {
        name: "Inkling 2 Mini",
      }),
    );
    expect(inklingCard).toHaveTextContent("Engine");
    expect(inklingCard).toHaveTextContent("PolyStrata 0.2.19-poly.1 · CUDA");
    expect(inklingCard).toHaveTextContent("Hybrid GPU + RAM expert offload");
    expect(inklingCard).toHaveTextContent("Concurrency");
    expect(inklingCard).toHaveTextContent("1 request at a time");
    expect(inklingCard).toHaveTextContent("System memory");
    expect(inklingCard).toHaveTextContent("19.8 GB");

    // Switching to the sibling llama.cpp variant keeps details open and updates engine facts.
    // The collapsed pill trigger stays compact (quant only) while dropdown options list both engine & VRAM/RAM.
    expect(statusOf("Inkling 2 Mini")).toBe(
      "Loaded · GPU 0 · 16.5 GB VRAM + 19.8 GB RAM",
    );
    const versionPicker = within(inklingCard).getByRole("combobox", {
      name: "Choose version for Inkling 2 Mini",
    });
    expect(versionPicker).toHaveTextContent("UD-Q4_K_XL");
    fireEvent.click(versionPicker);
    expect(
      await screen.findByRole("option", {
        name: /UD-Q4_K_XL · PolyStrata · Loaded · 16\.5 GB VRAM \+ 19\.8 GB RAM/u,
      }),
    ).toBeVisible();
    fireEvent.click(
      await screen.findByRole("option", {
        name: /UD-Q4_K_M · llama\.cpp · 10 GB · Recommended/u,
      }),
    );
    const llamaBadge = within(inklingCard).getByText("llama.cpp");
    expect(llamaBadge).toHaveAttribute("data-engine", "llama.cpp");
    expect(llamaBadge).toHaveAttribute(
      "title",
      "llama.cpp b12588-mix-c0c3de8 · CUDA",
    );
    expect(inklingCard).toHaveTextContent(
      "llama.cpp b12588-mix-c0c3de8 · CUDA",
    );
    expect(inklingCard).toHaveTextContent("All-in-VRAM native engine");
    expect(inklingCard).toHaveTextContent("2 concurrent requests");
    expect(within(inklingCard).queryByText("System memory")).toBeNull();

    // Chinese locale keeps product engine names and translates labels and hints.
    await reactAct(async () => {
      await setLanguage("zh-CN");
    });
    expect(inklingCard).toHaveTextContent(zhCN.localModels.engineHintLlamaCpp);
    expect(inklingCard).toHaveTextContent(
      zhCN.localModels.concurrencyMultiple.replace("{count}", "2"),
    );
    fireEvent.click(
      within(inklingCard).getByRole("combobox", {
        name: zhCN.localModels.chooseVersion.replace(
          "{name}",
          "Inkling 2 Mini",
        ),
      }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: /UD-Q4_K_XL · PolyStrata/u }),
    );
    expect(inklingCard).toHaveTextContent(zhCN.localModels.factEngine);
    expect(inklingCard).toHaveTextContent(
      zhCN.localModels.engineHintPolystrata,
    );
    expect(inklingCard).toHaveTextContent(zhCN.localModels.concurrencySingle);
    expect(inklingCard).toHaveTextContent(zhCN.localModels.factSystemMemory);
  });

  it("presents 16 GB Mac with Ornith 1.5 9B Recommended first, unavailable Spotlight below, and collapsed needs-more-memory disclosure", async () => {
    const mac16 = macView({
      models: [
        modelView(
          localModel({
            capabilities: ["vision"],
            context_tokens: 131_072,
            download_bytes: gb(6.2),
            engine: "llama.cpp",
            family: "other",
            fit: "unified",
            id: "ornith-1.5-9b:Q4_K_M",
            memory_bytes: gb(10.4),
            name: "Ornith 1.5 9B (Q4_K_M)",
            parameters: "9B",
            pool: "unified",
            quant: "Q4_K_M",
            recommended: true,
            source_url: "https://huggingface.co/unsloth/Ornith-1.5-9B-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            context_tokens: 65_536,
            download_bytes: gb(3.3),
            engine: "llama.cpp",
            family: "other",
            fit: "unified",
            id: "spark-x2.6-4b-q4km:Q4_K_M",
            memory_bytes: gb(4.9),
            name: "Spark-X2.6 4B (Q4_K_M)",
            parameters: "4B",
            pool: "unified",
            quant: "Q4_K_M",
            source_url: "https://huggingface.co/unsloth/Spark-X2.6-4B-GGUF",
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(13),
                need_bytes: gb(16.2),
              },
            },
            capabilities: ["vision"],
            context_tokens: 204_800,
            download_bytes: gb(11.5),
            engine: "llama.cpp",
            fit: "none",
            id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
            memory_bytes: gb(16.2),
            name: "Inkling 2 Mini (UD-IQ3_XXS)",
            pool: undefined,
            quant: "UD-IQ3_XXS",
            source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(13),
                need_bytes: gb(21.8),
              },
            },
            capabilities: ["vision"],
            context_tokens: 131_072,
            download_bytes: gb(16.2),
            engine: "llama.cpp",
            family: "qwen",
            fit: "none",
            id: "qwen3.8-27b:UD-Q4_K_M",
            memory_bytes: gb(21.8),
            name: "Qwen3.8 27B (UD-Q4_K_M)",
            parameters: "27B",
            pool: undefined,
            quant: "UD-Q4_K_M",
            source_url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF",
            vision: true,
          }),
        ),
      ],
    });
    await renderPage(setup([mac16]));
    await findModels();

    // Recommended Ornith appears first, followed by Spark and dimmed unavailable Qwen3.8 under one Available section.
    expect(statuses()).toEqual([
      "Ornith 1.5 9B: 6.2 GB",
      "Spark-X2.6 4B: 3.3 GB",
      "Qwen3.8 27B: Can't download · needs 21.8 GB",
      "Inkling 2 Mini: Can't download · needs 16.2 GB",
    ]);
    const ornithCard = card("Ornith 1.5 9B");
    expect(within(ornithCard).getByText("Recommended")).toBeVisible();
    expect(within(ornithCard).queryByText("128K")).not.toBeInTheDocument();
    expect(within(ornithCard).queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText("llama.cpp")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "1 model needs more memory" }),
    ).not.toBeInTheDocument();
  });

  it("groups multi-quant models on a 128 GB Mac into single cards with smooth in-place version switching", async () => {
    const qwen27Repo = "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF";
    const fixture = setup([
      macView({
        models: [
          modelView(
            localModel({
              active_parameters: "3.4B",
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(16.5),
              engine: "llama.cpp",
              fit: "unified",
              id: "inkling-2-mini:UD-Q4_K_M",
              memory_bytes: gb(27),
              name: "Inkling 2 Mini (UD-Q4_K_M)",
              pool: "unified",
              quant: "UD-Q4_K_M",
              source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
              state: "loaded",
              vision: true,
            }),
            ["Another Me"],
          ),
          modelView(
            localModel({
              active_parameters: "3.4B",
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(11.5),
              engine: "llama.cpp",
              fit: "unified",
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(16.2),
              name: "Inkling 2 Mini (UD-IQ3_XXS)",
              pool: "unified",
              quant: "UD-IQ3_XXS",
              source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
              vision: true,
            }),
          ),
          modelView(
            localModel({
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(16.2),
              engine: "llama.cpp",
              family: "qwen",
              fit: "unified",
              id: "qwen3.8-27b:UD-Q4_K_M",
              memory_bytes: gb(21.8),
              name: "Qwen3.8 27B (UD-Q4_K_M)",
              parameters: "27B",
              pool: "unified",
              quant: "UD-Q4_K_M",
              recommended: true,
              source_url: qwen27Repo,
              vision: true,
            }),
          ),
          modelView(
            localModel({
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(12.1),
              engine: "llama.cpp",
              family: "qwen",
              fit: "unified",
              id: "qwen3.8-27b-iq3s:UD-IQ3_S",
              memory_bytes: gb(17.5),
              name: "Qwen3.8 27B (UD-IQ3_S)",
              parameters: "27B",
              pool: "unified",
              quant: "UD-IQ3_S",
              source_url: qwen27Repo,
              vision: true,
            }),
          ),
        ],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    // Only 2 grouped cards (Spotlight Inkling + Qwen3.8 27B), zero duplicate Featured rows, zero llama.cpp noise.
    expect(statuses()).toEqual([
      "Inkling 2 Mini: Loaded · Memory · 27 GB",
      "Qwen3.8 27B: 16.2 GB",
    ]);
    expect(screen.queryByText("llama.cpp")).not.toBeInTheDocument();

    // Expanding Qwen3.8 27B and switching its version keeps details open and targets the selected quant on Download.
    const qwenCard = card("Qwen3.8 27B");
    fireEvent.click(
      within(qwenCard).getByRole("button", { name: "Qwen3.8 27B" }),
    );
    expect(
      screen.getByRole("region", { name: "Qwen3.8 27B (UD-Q4_K_M) details" }),
    ).toHaveTextContent("21.8 GB");
    fireEvent.click(
      within(qwenCard).getByRole("combobox", {
        name: "Choose version for Qwen3.8 27B",
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: /UD-IQ3_S/u }));
    expect(
      screen.getByRole("region", { name: "Qwen3.8 27B (UD-IQ3_S) details" }),
    ).toHaveTextContent("17.5 GB");
    expect(statusOf("Qwen3.8 27B")).toBe("12.1 GB");
    fireEvent.click(
      within(qwenCard).getByRole("button", {
        name: "Download Qwen3.8 27B (UD-IQ3_S)",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-mac",
          modelId: "qwen3.8-27b-iq3s:UD-IQ3_S",
        },
      ]),
    );
  });

  it("shows hybrid VRAM + RAM footprints on Windows/Linux NVIDIA PolyStrata rows and actionable driver-upgrade spotlights", async () => {
    const win24 = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-win24",
        display_name: "Win RTX 4090",
        host: {
          ...labView().computer.host!,
          engine_label:
            "llama.cpp b12588 · CUDA + PolyStrata 0.2.19-poly.1 · CUDA",
          gpus: [
            {
              free_bytes: gb(23),
              index: 0,
              name: "RTX 4090",
              total_bytes: gb(24),
            },
          ],
          os_label: "Windows 11",
          platform: "windows",
          ram_total_bytes: gb(64),
        },
      },
      models: [
        modelView(
          localModel({
            active_parameters: "3.4B",
            capabilities: ["vision"],
            concurrency: 1,
            context_tokens: 131_072,
            download_bytes: gb(17),
            engine: "polystrata",
            engine_label: "PolyStrata 0.2.19-poly.1 · CUDA",
            fit: "gpu",
            host_ram_bytes: gb(5.7),
            id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
            memory_bytes: gb(21.1),
            name: "Inkling 2 Mini (UD-Q4_K_XL)",
            pool: "gpu:0",
            quant: "UD-Q4_K_XL",
            recommended: true,
            source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            active_parameters: "3.4B",
            capabilities: ["vision"],
            concurrency: 2,
            context_tokens: 131_072,
            download_bytes: gb(16.5),
            engine: "llama.cpp",
            engine_label: "llama.cpp b12588 · CUDA",
            fit: "gpu",
            id: "inkling-2-mini:UD-Q4_K_M",
            memory_bytes: gb(22),
            name: "Inkling 2 Mini (UD-Q4_K_M)",
            pool: "gpu:0",
            quant: "UD-Q4_K_M",
            source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            capabilities: ["vision"],
            context_tokens: 131_072,
            download_bytes: gb(16.2),
            engine: "llama.cpp",
            family: "qwen",
            fit: "gpu",
            id: "qwen3.8-27b:UD-Q4_K_M",
            memory_bytes: gb(21.7),
            name: "Qwen3.8 27B (UD-Q4_K_M)",
            parameters: "27B",
            pool: "gpu:0",
            quant: "UD-Q4_K_M",
            source_url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            context_tokens: 199_680,
            download_bytes: gb(4.2),
            engine: "llama.cpp",
            family: "other",
            fit: "gpu",
            id: "spark-x2.6-4b:Q8_0",
            memory_bytes: gb(8.9),
            name: "Spark-X2.6 4B (Q8_0)",
            parameters: "4B",
            pool: "gpu:0",
            quant: "Q8_0",
            source_url: "https://huggingface.co/unsloth/Spark-X2.6-4B-GGUF",
          }),
        ),
      ],
      pools: [gpuPool(0, 24), memoryPool("system", 51.2)],
    });

    await renderPage(setup([win24]));
    await findModels();

    expect(statuses()).toEqual([
      "Inkling 2 Mini: 17 GB",
      "Qwen3.8 27B: 16.2 GB",
      "Spark-X2.6 4B: 4.2 GB",
    ]);
    const inklingCard = card("Inkling 2 Mini");
    expect(within(inklingCard).getByText("Recommended")).toBeVisible();
    expect(within(inklingCard).getByText("PolyStrata")).toBeVisible();
    const picker = within(inklingCard).getByRole("combobox", {
      name: "Choose version for Inkling 2 Mini",
    });
    expect(picker).toHaveTextContent("UD-Q4_K_XL");
    fireEvent.click(picker);
    expect(
      await screen.findByRole("option", {
        name: /UD-Q4_K_XL · PolyStrata · 17 GB · Recommended/u,
      }),
    ).toBeVisible();
    expect(
      await screen.findByRole("option", {
        name: /UD-Q4_K_M · llama\.cpp · 16\.5 GB/u,
      }),
    ).toBeVisible();

    // 12 GB Windows on CUDA 12.8: Spark 4B recommended first, unavailable Spotlight
    // surfaces actionable driver-update PolyStrata Q3 below, and disclosure shows VRAM shortfalls.
    cleanup();
    const win12Old = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-win12",
        display_name: "Win RTX 3060",
        host: {
          ...labView().computer.host!,
          gpus: [
            {
              free_bytes: gb(11),
              index: 0,
              name: "RTX 3060",
              total_bytes: gb(12),
            },
          ],
          os_label: "Windows 11",
          platform: "windows",
          ram_total_bytes: gb(32),
        },
      },
      models: [
        modelView(
          localModel({
            context_tokens: 199_680,
            download_bytes: gb(4.2),
            engine: "llama.cpp",
            fit: "gpu",
            id: "spark-x2.6-4b:Q8_0",
            memory_bytes: gb(8.9),
            name: "Spark-X2.6 4B (Q8_0)",
            parameters: "4B",
            pool: "gpu:0",
            quant: "Q8_0",
            recommended: true,
            source_url: "https://huggingface.co/unsloth/Spark-X2.6-4B-GGUF",
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "DRIVER_UPDATE_REQUIRED",
                detected_cuda: "12.8",
                required_cuda: "13.0",
              },
            },
            engine: "polystrata",
            fit: "none",
            id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
            memory_bytes: gb(5),
            name: "Inkling 2 Mini (UD-Q3_K_XL)",
            pool: undefined,
            quant: "UD-Q3_K_XL",
            source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(11),
                memory_kind: "vram",
                need_bytes: gb(13.7),
              },
            },
            engine: "llama.cpp",
            fit: "none",
            id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
            memory_bytes: gb(13.7),
            name: "Inkling 2 Mini (UD-IQ3_XXS)",
            pool: undefined,
            quant: "UD-IQ3_XXS",
            source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(11),
                memory_kind: "vram",
                need_bytes: gb(13.4),
              },
            },
            engine: "llama.cpp",
            family: "qwen",
            fit: "none",
            id: "qwen3.8-27b-iq3s:UD-IQ3_S",
            memory_bytes: gb(13.4),
            name: "Qwen3.8 27B (UD-IQ3_S)",
            parameters: "27B",
            pool: undefined,
            quant: "UD-IQ3_S",
            source_url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF",
          }),
        ),
      ],
      pools: [gpuPool(0, 12), memoryPool("system", 25.6)],
    });

    await renderPage(setup([win12Old]));
    await findModels();

    expect(statuses()).toEqual([
      "Spark-X2.6 4B: 4.2 GB",
      "Qwen3.8 27B: Can't download · needs 13.4 GB VRAM",
      "Inkling 2 Mini: Can't download · driver update needed",
    ]);
    expect(
      within(spotlightRegion()).getByRole("combobox", {
        name: "Choose version for Inkling 2 Mini",
      }),
    ).toHaveTextContent("UD-Q3_K_XL");
  });

  it("supports keyboard arrow switching on ModelSourceTabs and hides manual download source controls across Local model, BYOK, and Voice tabs", async () => {
    const fixture = setup([labView()]);
    fixture.runtime.server
      .on("GET", switchPath, ({ params }) =>
        Response.json({
          computer_id: params.computerId,
          online: true,
          status: {
            byok: { configured: false, key_saved: false },
            mode: "local",
            runtime: "pi",
            runtime_model: "localmodels-library/qwen3-coder-30b",
          },
          viewer_is_owner: true,
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
        Response.json({
          active_speech_provider: "local",
          cloud_speech_configured: false,
          local_speech_enabled: true,
          local_speech_ready: false,
          voice_mode_available: false,
        }),
      );
    await renderPage(fixture);

    function expectNoManualDownloadSourceControls() {
      expect(
        screen.queryByRole("combobox", { name: "Download source" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Re-detect" }),
      ).not.toBeInTheDocument();
      expect(document.querySelector("[data-download-source-split]")).toBeNull();
      expect(screen.queryByText("ModelScope")).not.toBeInTheDocument();
      expect(screen.queryByText("Source:")).not.toBeInTheDocument();
      const toolbar = document.querySelector("[data-models-toolbar]");
      expect(toolbar).not.toBeNull();
      expect(toolbar?.textContent).not.toMatch(
        /ModelScope|Hugging Face|Re-detect|Source:/u,
      );
    }

    const localTab = await screen.findByRole("tab", {
      name: /Local model/u,
      selected: true,
    });
    await screen.findByRole("tab", { name: /Voice/u });
    expect(
      screen.getByRole("button", { name: "Recheck memory" }),
    ).toBeVisible();
    expectNoManualDownloadSourceControls();

    localTab.focus();
    fireEvent.keyDown(localTab, { key: "ArrowRight" });
    const byokTab = await screen.findByRole("tab", {
      name: /BYOK/u,
      selected: true,
    });
    expect(byokTab).toHaveFocus();
    expect(screen.getByRole("form", { name: "BYOK" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
    expectNoManualDownloadSourceControls();

    fireEvent.keyDown(byokTab, { key: "ArrowRight" });
    const voiceTab = await screen.findByRole("tab", {
      name: /Voice/u,
      selected: true,
    });
    expect(voiceTab).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
    expectNoManualDownloadSourceControls();

    fireEvent.keyDown(voiceTab, { key: "ArrowLeft" });
    const backToByok = await screen.findByRole("tab", {
      name: /BYOK/u,
      selected: true,
    });
    fireEvent.keyDown(backToByok, { key: "ArrowLeft" });
    expect(
      await screen.findByRole("tab", { name: /Local model/u, selected: true }),
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Recheck memory" }),
    ).toBeVisible();
    expectNoManualDownloadSourceControls();
  });

  it("silently resets a legacy non-auto download source preference to auto on load without rendering source controls", async () => {
    const downloadSourcePath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source" as const;
    const sentBodies: unknown[] = [];
    const fixture = setup([labView()]);
    fixture.runtime.server
      .on("GET", downloadSourcePath, ({ params }) => ({
        computer_id: params.computerId!,
        effective_region: "cn" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "cn" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", downloadSourcePath, ({ body, params }) => {
        sentBodies.push(body);
        return {
          computer_id: params.computerId!,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    await renderPage(fixture);
    await findModels();

    await waitFor(() => {
      expect(sentBodies).toHaveLength(1);
    });
    expect(sentBodies).toEqual([{ preference: "auto" }]);
    expect(
      screen.queryByRole("combobox", { name: "Download source" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows probing max concurrency label while a loading model runs its post-load probe", async () => {
    const probingModel = localModel({
      concurrency_probing: true,
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588-mix-c0c3de8 · CUDA",
      id: "qwen3-coder-30b:Q4_K_M",
      memory_bytes: gb(21.4),
      name: "Qwen3 Coder 30B",
      quant: "Q4_K_M",
      state: "loading",
    });
    const plainLoadingModel = localModel({
      engine: "polystrata",
      id: "qwen3-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Qwen3 4B",
      quant: "Q4_K_M",
      state: "loading",
    });

    await renderPage(
      setup([
        labView({
          models: [modelView(probingModel), modelView(plainLoadingModel)],
        }),
      ]),
    );
    await findModels();

    const probingCard = card("Qwen3 Coder 30B");
    const plainCard = card("Qwen3 4B");

    expect(probingCard).toHaveTextContent("Probing max concurrency");
    expect(within(probingCard).queryByText("Loading")).toBeNull();
    expect(plainCard).toHaveTextContent("Loading");
    expect(within(plainCard).queryByText("Probing max concurrency")).toBeNull();

    await reactAct(async () => {
      await setLanguage("zh-CN");
    });
    expect(probingCard).toHaveTextContent(
      zhCN.localModels.statusProbingConcurrency,
    );
    expect(plainCard).toHaveTextContent(zhCN.localModels.statusLoading);
  });

  it("features the hardware-fitting Inkling driver-blocked variant and opens UpdateDriverDialog with recheck", async () => {
    const q4TooBig = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          need_bytes: gb(24),
        },
      },
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.19-poly.1",
      fit: "none",
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(19),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      pool: undefined,
      quant: "UD-Q4_K_XL",
      recommended: false,
      state: "absent",
    });
    const q3DriverBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DRIVER_UPDATE_REQUIRED",
          detected_cuda: "12.8",
          driver_version: "572.83",
          required_cuda: "13.0",
        },
      },
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.19-poly.1",
      fit: "none",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(8),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pool: undefined,
      quant: "UD-Q3_K_XL",
      recommended: false,
      state: "absent",
    });
    const loadedSpark = localModel({
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588",
      id: "spark-x2.6-4b:Q8_0",
      memory_bytes: gb(6.4),
      name: "Spark-X2.6 4B (Q8_0)",
      pi_model: "localmodels-library/spark-x2.6-4b",
      pool: "gpu:0",
      quant: "Q8_0",
      state: "loaded",
    });
    const win5060 = labView({
      computer: {
        ...labView().computer,
        host: {
          arch: "x86_64",
          disk_free_bytes: gb(250),
          engine_label: "llama.cpp + PolyStrata",
          gpus: [
            {
              free_bytes: gb(7.2),
              index: 0,
              name: "NVIDIA GeForce RTX 5060",
              total_bytes: gb(8),
              uuid: "GPU-5060",
            },
          ],
          os_label: "Windows 11",
          platform: "windows",
          ram_total_bytes: gb(32),
        },
      },
      models: [
        modelView(q4TooBig),
        modelView(q3DriverBlocked),
        modelView(loadedSpark, ["Another Me"]),
      ],
      pools: [gpuPool(0, 8)],
    });

    const fixture = setup([win5060]);
    await renderPage(fixture);
    await findModels();

    const spotlight = spotlightRegion();
    expect(spotlight).toHaveTextContent("Inkling 2 Mini");
    expect(spotlight).toHaveTextContent("UD-Q3_K_XL");
    expect(spotlight).not.toHaveTextContent("UD-Q4_K_XL");

    // Expand the spotlight row to check engine-scoped guidance and ready-alternatives hint.
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Inkling 2 Mini",
      }),
    );
    expect(spotlight).toHaveTextContent(
      "PolyStrata requires NVIDIA driver 580+ (CUDA 13.0). Your driver supports CUDA 12.8 — only the graphics driver needs an update, not CUDA Toolkit.",
    );

    // Expanded details keep the actionable Update driver button alongside the row action.
    expect(
      within(spotlight).getByRole("button", { name: "Update driver…" }),
    ).toBeInTheDocument();

    // Clicking the compact Update driver action opens the guided dialog.
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Update NVIDIA driver for Inkling 2 Mini (UD-Q3_K_XL)",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Update NVIDIA driver",
    });
    expect(dialog).toHaveTextContent("NVIDIA GeForce RTX 5060");
    expect(dialog).toHaveTextContent("Driver 572.83 · CUDA 12.8");
    expect(dialog).toHaveTextContent("Driver 580+ · CUDA 13.0");

    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    fixture.refreshes.length = 0;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Check again" }),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("shows post-reboot driver completion banner with direct model download and dismisses cleanly", async () => {
    const clearInstallState = vi.fn(async () => {});
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: vi.fn(),
        getStatus: vi.fn(async () => ({
          activeOperations: 0,
          bridge: "connected",
          computerId: "computer-lab",
          preventSleep: false,
          runtime: "ready",
        })),
        onStatus: vi.fn(() => () => {}),
        unenroll: vi.fn(),
      },
      driverUpdate: {
        clearInstallState,
        getCapabilities: vi.fn(async () => ({
          directInstallSupported: true,
          nvidiaApp: "nvidia_app",
          platform: "win32",
        })),
        getInstallState: vi.fn(async () => ({
          phase: "completed",
          resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          version: "621.24",
        })),
        onInstallState: vi.fn(() => () => {}),
        openGuide: vi.fn(),
        openNvidiaApp: vi.fn(),
        openOfficialDownload: vi.fn(),
        startInstall: vi.fn(),
      },
      platform: "win32",
      version: "0.16.20",
    };

    try {
      const unlockedInkling = localModel({
        availability: { downloadable: true },
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.19-poly.1",
        fit: "gpu",
        id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        memory_bytes: gb(8),
        name: "Inkling 2 Mini (UD-Q3_K_XL)",
        pool: "gpu:0",
        quant: "UD-Q3_K_XL",
        recommended: true,
        state: "absent",
      });
      const fixture = setup([
        labView({
          models: [modelView(unlockedInkling)],
          pools: [gpuPool(0, 8)],
        }),
      ]);
      await renderPage(fixture);
      await findModels();

      const banner = await screen.findByRole("complementary", {
        name: "NVIDIA driver update status",
      });
      expect(banner).toHaveTextContent("NVIDIA driver 621.24 is ready");
      expect(banner).toHaveTextContent(
        "Your local models have been rechecked — Inkling 2 Mini (UD-Q3_K_XL) is ready to download.",
      );

      fireEvent.click(
        within(banner).getByRole("button", {
          name: "Download Inkling 2 Mini (UD-Q3_K_XL)",
        }),
      );
      await waitFor(() => expect(clearInstallState).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(fixture.actions).toContainEqual({
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        }),
      );
    } finally {
      if (previousDesktop === undefined) {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
      } else {
        (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
      }
    }
  });

  it("keeps downloadable models in full color and dims only unavailable models inside the single Available section", async () => {
    const constrainedPool = {
      ...memoryPool("unified", 14.5),
      used_bytes: gb(11.9),
    };
    const bigModel = localModel({
      download_bytes: gb(6.2),
      fit: "unified",
      id: "ornith-9b:Q4_K_M",
      memory_bytes: gb(10.4),
      name: "Ornith 1.5 9B",
      pool: "unified",
    });
    const smallModel = localModel({
      download_bytes: gb(1.4),
      fit: "unified",
      id: "ling-tiny:Q4_K_M",
      memory_bytes: gb(2.0),
      name: "Ling 3.0 tiny",
      pool: "unified",
    });
    const unavailableModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(14.5),
          need_bytes: gb(21.8),
        },
      },
      download_bytes: gb(16.2),
      family: "qwen",
      fit: "none",
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(21.8),
      name: "Qwen3.8 27B",
      pool: undefined,
    });
    await renderPage(
      setup([
        macView({
          models: [
            modelView(bigModel),
            modelView(smallModel),
            modelView(unavailableModel),
          ],
          pools: [constrainedPool],
        }),
      ]),
    );
    await findModels();

    const bigCard = card("Ornith 1.5 9B");
    expect(within(bigCard).getByText("Needs 10.4 GB free")).toBeVisible();
    expect(
      within(bigCard).getByRole("button", { name: "Ornith 1.5 9B" }),
    ).not.toHaveClass("opacity-55");
    expect(bigCard.querySelector("img")).not.toHaveClass("grayscale");

    const smallCard = card("Ling 3.0 tiny");
    expect(
      within(smallCard).queryByText(/Needs .* free/u),
    ).not.toBeInTheDocument();
    expect(
      within(smallCard).getByRole("button", { name: "Ling 3.0 tiny" }),
    ).not.toHaveClass("opacity-55");
    expect(smallCard.querySelector("img")).not.toHaveClass("grayscale");

    const blockedCard = card("Qwen3.8 27B");
    expect(
      within(blockedCard).getByRole("button", { name: "Qwen3.8 27B" }),
    ).toHaveClass("opacity-55");
    expect(blockedCard.querySelector("img")).toHaveClass("grayscale");

    fireEvent.click(
      within(bigCard).getByRole("button", { name: "Ornith 1.5 9B" }),
    );
    const details = screen.getByRole("region", {
      name: "Ornith 1.5 9B details",
    });
    expect(details).not.toHaveTextContent("Close memory-heavy apps");
    expect(details).toHaveTextContent("10.4 GB");
    expect(details).toHaveTextContent("Unified memory");
  });

  it("shows model storage paths for owners with local Desktop Open/Reveal, hides them for non-owners, and preserves offline host storage", async () => {
    const modelsDir =
      "C:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\models\\models";
    const primaryPath = `${modelsDir}\\Qwen3-Coder-30B-Q4_K_M.gguf`;
    const mmprojPath = `${modelsDir}\\assets\\mmproj-Qwen3-Coder.gguf`;
    const openFolder = vi.fn(async () => ({ ok: true as const }));
    const revealPath = vi.fn(async () => ({ ok: true as const }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        getStatus: vi.fn(async () => ({
          activeOperations: 0,
          bridge: "online",
          computerId: "computer-lab",
          preventSleep: false,
          runtime: "ready",
        })),
        onStatus: vi.fn(() => () => {}),
      },
      localModelsStorage: { openFolder, revealPath },
      platform: "win32",
    };

    const base = labView();
    const withStorage = labView({
      computer: {
        ...base.computer,
        host: {
          ...base.computer.host!,
          models_dir: modelsDir,
          models_dir_exists: true,
        },
      },
      models: base.models.map((item) =>
        item.model.id === "qwen3-coder-30b:Q4_K_M"
          ? {
              ...item,
              model: {
                ...item.model,
                storage: {
                  dedicated_dir: false,
                  dir: modelsDir,
                  disk_bytes: gb(19.2),
                  files: [
                    {
                      path: primaryPath,
                      present: true,
                      role: "weights",
                      shared: false,
                      size_bytes: gb(18.6),
                    },
                    {
                      path: mmprojPath,
                      present: true,
                      role: "mmproj",
                      shared: true,
                      size_bytes: gb(0.6),
                    },
                  ],
                  files_present: true,
                  primary_path: primaryPath,
                },
              },
            }
          : item,
      ),
    });

    await renderPage(setup([withStorage]));
    await findModels();

    // The page's storage entry only opens the folder; the path stays in Details.
    expect(screen.getByText("Model storage")).toBeVisible();
    expect(screen.queryByText(modelsDir)).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open in File Explorer" }),
    );
    await waitFor(() => expect(openFolder).toHaveBeenCalledOnce());

    // AdvancedDialog -> Hardware also shows Model storage beside Free disk.
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "lab-118 details" });
    expect(within(dialog).getByText("Model storage")).toBeVisible();
    expect(within(dialog).getByText(modelsDir)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    // Expanded model facts show actual disk_bytes (19.2 GB), primary_path, Reveal button, and 2 files toggle.
    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    expect(details).toHaveTextContent("19.2 GB");
    expect(within(details).getByText(primaryPath)).toBeInTheDocument();
    fireEvent.click(
      within(details).getByRole("button", { name: "Show in File Explorer" }),
    );
    await waitFor(() =>
      expect(revealPath).toHaveBeenCalledExactlyOnceWith(primaryPath),
    );
    fireEvent.click(within(details).getByRole("button", { name: "2 files" }));
    expect(details).toHaveTextContent("assets\\mmproj-Qwen3-Coder.gguf");

    // A remote computer viewed inside Desktop has no folder to open here.
    cleanup();
    const remoteDir = "/Users/bob/.simplexai/runtime/localmodels/models/models";
    const remoteView = macView({
      computer: {
        ...macView().computer,
        host: {
          ...macView().computer.host!,
          models_dir: remoteDir,
          models_dir_exists: true,
        },
        status: "offline",
      },
    });
    await renderPage(
      setup([withStorage, remoteView]),
      "?computer=computer-mac",
    );
    await findModels();
    expect(screen.queryByText("Model storage")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open in File Explorer" }),
    ).not.toBeInTheDocument();

    // Non-owner sees neither global storage nor per-model storage.
    cleanup();
    const nonOwnerView = {
      ...withStorage,
      viewer_is_owner: false,
    };
    await renderPage(setup([nonOwnerView]), "?computer=computer-lab", {});
    await findModels();
    expect(screen.queryByText(modelsDir)).not.toBeInTheDocument();
  });

  it("shows degraded posture pill, tight memory indicator, and details banners", async () => {
    const model = localModel({
      degraded: true,
      degradation_reason: "reduced_context",
      effective_posture: { context_tokens: 32_768, slots: 1 },
      fit: "unified",
      id: "qwen3-8b:Q4_K_M",
      memory_bytes: gb(8),
      memory_pressure_warning: {
        budget_bytes: gb(12),
        free_bytes: gb(1.5),
        level: "soft",
        pool: "unified",
      },
      minimum_memory_bytes: gb(5),
      name: "Qwen3 8B",
      pool: "unified",
      requested_posture: { context_tokens: 65_536, slots: 2 },
      state: "loaded",
    });
    const fixture = setup([
      macView({
        models: [modelView(model)],
        pools: [
          memoryPool("unified", 16, [
            { gb: 8, id: model.id, name: model.name },
          ]),
        ],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    const row = card("Qwen3 8B");
    expect(
      within(row).getByText("Low-memory mode · 1 slot · 32K"),
    ).toBeVisible();
    expect(within(row).getByText("Tight memory")).toBeVisible();

    fireEvent.click(within(row).getByRole("button", { name: "Qwen3 8B" }));
    const details = screen.getByRole("region", { name: "Qwen3 8B details" });
    expect(details).toHaveTextContent(
      "Running in low-memory mode (1 slot · 32K instead of 2 slots · 64K) to fit current memory.",
    );
    expect(details).toHaveTextContent(
      "Loaded under tight memory — closing unused apps improves responsiveness.",
    );
  });

  it("shows LOAD_NO_ROOM shortfall and Load Anyway only when can_force is true", async () => {
    const forceable = localModel({
      error: {
        can_force: true,
        code: "LOAD_NO_ROOM",
        free_bytes: gb(6),
        need_bytes: gb(10),
        pool: "unified",
        shortfall_bytes: gb(4),
      },
      fit: "unified",
      id: "forceable:Q4",
      memory_bytes: gb(10),
      minimum_memory_bytes: gb(10),
      name: "Forceable 14B",
      pool: "unified",
      state: "failed",
    });
    const unforceable = localModel({
      error: {
        can_force: false,
        code: "LOAD_NO_ROOM",
        free_bytes: gb(2),
        need_bytes: gb(10),
        pool: "gpu:0",
        shortfall_bytes: gb(8),
      },
      fit: "gpu",
      id: "unforceable:Q4",
      memory_bytes: gb(10),
      minimum_memory_bytes: gb(10),
      name: "Unforceable 14B",
      pool: "gpu:0",
      state: "failed",
    });
    const fixture = setup([
      macView({
        models: [modelView(forceable), modelView(unforceable)],
        pools: [{ ...memoryPool("unified", 16), used_bytes: gb(10) }],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    const forceRow = card("Forceable 14B");
    expect(forceRow).toHaveTextContent(
      "Couldn't load · needs 4 GB more free memory",
    );
    const forceButton = within(forceRow).getByRole("button", {
      name: "Load Forceable 14B anyway",
    });
    expect(forceButton).toBeVisible();

    const unforceRow = card("Unforceable 14B");
    expect(
      within(unforceRow).queryByRole("button", {
        name: "Load Unforceable 14B anyway",
      }),
    ).toBeNull();

    fireEvent.click(forceButton);
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "load", force: true },
        computerId: "computer-mac",
        modelId: "forceable:Q4",
      }),
    );
  });

  it("lets elastic models load when minimum_memory_bytes fits and offers Load Anyway in Make Room", async () => {
    const elastic = localModel({
      fit: "unified",
      id: "elastic:Q4",
      memory_bytes: gb(14),
      minimum_memory_bytes: gb(6),
      name: "Elastic 14B",
      pool: "unified",
      state: "idle",
    });
    const tight = localModel({
      fit: "unified",
      id: "tight:Q4",
      memory_bytes: gb(14),
      minimum_memory_bytes: gb(10),
      name: "Tight 14B",
      pool: "unified",
      state: "idle",
    });
    const fixture = setup([
      macView({
        models: [modelView(elastic), modelView(tight)],
        // 8 GB free out of 16 GB unified memory: fits elastic (6 GB min), short for tight (10 GB min).
        pools: [{ ...memoryPool("unified", 16), used_bytes: gb(8) }],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    // Elastic model loads directly without Make Room modal.
    fireEvent.click(screen.getByRole("button", { name: "Load Elastic 14B" }));
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "load" },
        computerId: "computer-mac",
        modelId: "elastic:Q4",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    // Tight model opens Make Room with exact shortfall and secondary Load Anyway escape hatch.
    fireEvent.click(screen.getByRole("button", { name: "Load Tight 14B" }));
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(dialog).toHaveTextContent(
      "Tight 14B needs 10 GB on Unified memory; 8 GB is free.",
    );
    expect(dialog).toHaveTextContent(
      "Forcing a load overrides the memory safety guard and may cause heavy system swap or slowdown.",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Load Anyway" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "load", force: true },
        computerId: "computer-mac",
        modelId: "tight:Q4",
      }),
    );
  });

  it("hides Load Anyway in Make Room for legacy Computers without admission-v2 metadata", async () => {
    const legacy = localModel({
      fit: "unified",
      id: "legacy:Q4",
      memory_bytes: gb(10),
      name: "Legacy 14B",
      pool: "unified",
      state: "idle",
    });
    const fixture = setup([
      macView({
        models: [modelView(legacy)],
        pools: [{ ...memoryPool("unified", 16), used_bytes: gb(8) }],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Load Legacy 14B" }));
    const dialog = screen.getByRole("dialog", { name: "Make room to load" });
    expect(
      within(dialog).queryByRole("button", { name: "Load Anyway" }),
    ).toBeNull();
  });

  it("prewarms bundled Pi only for active local/BYOK sources or explicit Pi actions on the local Desktop computer, never for Subscription, Voice, or remote computers", async () => {
    const installDesktopBridge = (options: {
      computerId: string;
      prewarm?: ReturnType<typeof vi.fn>;
    }) => {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        computer: {
          enroll: vi.fn(),
          getStatus: vi.fn(async () => ({
            activeOperations: 0,
            bridge: "connected",
            computerId: options.computerId,
            preventSleep: false,
            runtime: "ready",
          })),
          onStatus: vi.fn(() => () => {}),
          unenroll: vi.fn(),
        },
        ...(options.prewarm ? { piRuntime: { prewarm: options.prewarm } } : {}),
        platform: "win32",
        version: "0.17.0",
      };
    };

    const withSourceMode = (
      fixture: Fixture,
      mode: "local" | "byok" | "subscription",
      options: { localSpeechEnabled?: boolean } = {},
    ) => {
      fixture.runtime.server
        .on("GET", modelSourcePath, ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            status: {
              byok:
                mode === "byok"
                  ? {
                      base_url: "https://api.example.com",
                      configured: true,
                      endpoint: "/chat/completions",
                      has_api_key: true,
                      key_saved: true,
                      model_id: "gpt-4.1",
                      path: "/v1",
                      protocol: "openai-chat",
                    }
                  : { configured: false, key_saved: false },
              mode,
              runtime: mode === "subscription" ? "codex" : "pi",
            },
            viewer_is_owner: true,
          }),
        )
        .on("POST", modelSourcePath, ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            status: {
              byok: { configured: false, key_saved: false },
              mode: "local",
              runtime: "pi",
            },
            viewer_is_owner: true,
          }),
        );
      if (options.localSpeechEnabled) {
        fixture.runtime.server
          .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () =>
            Response.json({
              active_speech_provider: "local",
              cloud_speech_configured: false,
              local_speech_enabled: true,
              local_speech_ready: false,
              voice_mode_available: false,
            }),
          )
          .on(
            "GET",
            "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
            ({ params }) =>
              Response.json({
                available: true,
                computer: {
                  computer_id: params.computerId,
                  display_name: "Lab",
                  status: "online",
                },
                config: {
                  keep_loaded_seconds: 900,
                  language: "auto",
                  model_id: "sensevoice-small",
                  use_gpu: true,
                },
                models: [],
                observed_at: "2026-12-02T00:00:00Z",
                runtime: {
                  active_model: null,
                  active_sessions: 0,
                  effective_device: "cpu",
                  engine: "sherpa-onnx",
                  fallback_detail: null,
                  fallback_reason: null,
                  idle_remaining_seconds: 0,
                  keep_loaded_seconds: 900,
                  ram_used_bytes: 0,
                  requested_device: "gpu",
                  running: false,
                  state: "idle",
                  vram_used_bytes: 0,
                },
                viewer_is_owner: true,
              }),
          );
      }
    };

    // 1. Subscription (Codex/Claude) opening Settings › Models and visiting Voice
    //    or running non-adoptive actions (Recheck memory) never prewarms Pi.
    const subscriptionPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: subscriptionPrewarm,
    });
    const subFixture = setup([labView()]);
    withSourceMode(subFixture, "subscription", { localSpeechEnabled: true });
    await renderPage(subFixture);
    await findModels();
    const voiceTab = await screen.findByRole("tab", { name: "Voice" });
    expect(subscriptionPrewarm).not.toHaveBeenCalled();

    // Visiting Voice, returning to Local model, unloading a model, or rechecking
    // memory still never prewarms Pi.
    fireEvent.click(voiceTab);
    fireEvent.click(screen.getByRole("tab", { name: "Local model" }));
    fireEvent.click(
      within(card("Qwen3 Coder 30B")).getByRole("button", {
        name: "Unload Qwen3 Coder 30B",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Recheck memory" }));
    await waitFor(() => expect(subFixture.refreshes.length).toBeGreaterThan(0));
    expect(subscriptionPrewarm).not.toHaveBeenCalled();

    // Explicitly clicking the BYOK tab prewarms Pi once with "byok".
    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    await waitFor(() =>
      expect(subscriptionPrewarm).toHaveBeenCalledExactlyOnceWith("byok"),
    );
    cleanup();

    // 2. Subscription user explicitly downloading a local model prewarms Pi once with "local".
    const downloadPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: downloadPrewarm,
    });
    const downloadFixture = setup([labView()]);
    withSourceMode(downloadFixture, "subscription");
    await renderPage(downloadFixture);
    await findModels();
    expect(downloadPrewarm).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    await waitFor(() =>
      expect(downloadPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    cleanup();

    // 3. Subscription user explicitly loading an idle local model prewarms Pi once with "local".
    const loadPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-mac",
      prewarm: loadPrewarm,
    });
    const idleModel = localModel({
      fit: "unified",
      id: "ready-local:Q4",
      memory_bytes: gb(6),
      name: "Ready Local 8B",
      pool: "unified",
      state: "idle",
    });
    const loadFixture = setup([
      macView({
        models: [modelView(idleModel)],
        pools: [memoryPool("unified", 16)],
      }),
    ]);
    withSourceMode(loadFixture, "subscription");
    await renderPage(loadFixture);
    await findModels();
    expect(loadPrewarm).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Load Ready Local 8B" }),
    );
    await waitFor(() =>
      expect(loadPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    cleanup();

    // 4. Subscription user explicitly switching to an installed local model prewarms Pi once with "local".
    const switchPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: switchPrewarm,
    });
    const switchFixture = setup([labView()]);
    withSourceMode(switchFixture, "subscription");
    await renderPage(switchFixture);
    await findModels();
    expect(switchPrewarm).not.toHaveBeenCalled();
    fireEvent.click(
      within(card("Qwen3 Coder 30B")).getByRole("button", {
        name: "Switch to Qwen3 Coder 30B",
      }),
    );
    await waitFor(() =>
      expect(switchPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    cleanup();

    // 4. Local Desktop computer already in "local" mode prewarms once with "local".
    const localPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: localPrewarm,
    });
    const localFixture = setup([labView()]);
    withSourceMode(localFixture, "local");
    await renderPage(localFixture);
    await waitFor(() =>
      expect(localPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    expect(localPrewarm).toHaveBeenCalledTimes(1);
    cleanup();

    // 5. Local Desktop computer already in "byok" mode prewarms once with "byok".
    const byokPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: byokPrewarm,
    });
    const byokFixture = setup([labView()]);
    withSourceMode(byokFixture, "byok");
    await renderPage(byokFixture);
    await waitFor(() =>
      expect(byokPrewarm).toHaveBeenCalledExactlyOnceWith("byok"),
    );
    cleanup();

    // 6. Remote computer (isLocalDesktop === false) never triggers prewarm even on BYOK or Download.
    const remotePrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-other",
      prewarm: remotePrewarm,
    });
    const remoteFixture = setup([labView()]);
    withSourceMode(remoteFixture, "local");
    await renderPage(remoteFixture);
    await findModels();
    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    expect(remotePrewarm).not.toHaveBeenCalled();
    cleanup();

    // 7. Older desktop shell without piRuntime renders safely without error.
    installDesktopBridge({ computerId: "computer-lab" });
    const legacyFixture = setup([labView()]);
    withSourceMode(legacyFixture, "local");
    await renderPage(legacyFixture);
    await screen.findByRole("tab", { name: "BYOK" });
  });

  it("shows Remove with detail for retired INVALID_STATE models and shows quant badges on collapsed installed rows", async () => {
    const view = labView({
      models: [
        modelView(
          localModel({
            id: "inkling-2-mini:Q4_K_M",
            name: "Inkling 2 Mini",
            quant: "Q4_K_M",
            state: "loaded",
          }),
        ),
        modelView(
          localModel({
            id: "inkling-2-mini:Q8_0",
            name: "Inkling 2 Mini",
            quant: "Q8_0",
            state: "idle",
          }),
        ),
        modelView(
          localModel({
            error: {
              code: "INVALID_STATE",
              detail: "Model is retired; remove it to free disk space.",
            },
            id: "retired-old:Q4_K_M",
            name: "Retired Old",
            quant: "Q4_K_M",
            state: "failed",
          }),
        ),
      ],
    });
    const fixture = setup([view]);
    await renderPage(fixture);
    await findModels();

    const retiredCard = card("Retired Old");
    expect(retiredCard).toHaveTextContent(
      "Model is retired; remove it to free disk space.",
    );
    expect(
      within(retiredCard).getByRole("button", { name: "Remove Retired Old" }),
    ).toBeInTheDocument();
    expect(
      within(retiredCard).queryByRole("button", { name: "Retry Retired Old" }),
    ).toBeNull();

    const quantBadges = Array.from(
      document.querySelectorAll("[data-row-quant]"),
    ).map((el) => el.textContent);
    expect(quantBadges).toEqual(expect.arrayContaining(["Q4_K_M", "Q8_0"]));
  });

  it("supports simultaneous llama.cpp and PolyStrata on Apple Silicon unified memory with engine hints, quant pills, dialogs, and Switch via MakeRoom", async () => {
    const inklingRepo =
      "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF";
    const llamaModel = localModel({
      active_parameters: "3.4B",
      capabilities: ["vision"],
      concurrency: 2,
      context_tokens: 204_800,
      download_bytes: gb(17.2),
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588 · Metal",
      fit: "unified",
      id: "inkling-2-mini:UD-Q4_K_M",
      memory_bytes: gb(26.2),
      minimum_memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      parameters: "26.4B",
      pi_model: "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_M",
      source_url: inklingRepo,
      state: "loaded",
      vision: true,
    });
    const polyModel = localModel({
      active_parameters: "3.4B",
      capabilities: ["vision"],
      concurrency: 1,
      context_tokens: 204_800,
      download_bytes: gb(18.1),
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "unified",
      // Defensive check: unified models must never render hybrid VRAM + RAM or System memory.
      host_ram_bytes: gb(12),
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(26.2),
      minimum_memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      parameters: "26.4B",
      pi_model: "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_XL",
      source_url: inklingRepo,
      state: "idle",
      vision: true,
    });
    const initialMac = macView({
      models: [modelView(llamaModel, ["Another Me"]), modelView(polyModel)],
      pools: [
        {
          holders: [
            {
              bytes: gb(26.2),
              id: llamaModel.id,
              kind: "model",
              name: llamaModel.name,
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(36),
          used_bytes: gb(26.2),
        },
      ],
    });
    const fixture = setup([initialMac]);
    const switches: unknown[] = [];
    fixture.runtime.server.on("GET", modelSourcePath, () => ({
      computer_id: "computer-mac",
      online: true,
      status: {
        direct_pi: true,
        mode: "local",
        runtime: "pi",
        runtime_model: llamaModel.pi_model,
      },
      viewer_is_owner: true,
    }));
    fixture.runtime.server.on("POST", modelSourcePath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-mac",
        online: true,
        status: {
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: polyModel.pi_model,
        },
        viewer_is_owner: true,
      });
    });

    await renderPage(fixture);
    await findModels();

    const allCards = cards();
    expect(allCards).toHaveLength(2);
    const llamaCard = allCards.find(
      (item) => within(item).queryByText("llama.cpp") !== null,
    )!;
    const polyCard = allCards.find(
      (item) => within(item).queryByText("PolyStrata") !== null,
    )!;
    expect(llamaCard).toBeDefined();
    expect(polyCard).toBeDefined();

    // Split-out single-variant installed cards show both quant pill and engine pill.
    expect(llamaCard.querySelector("[data-row-quant]")?.textContent).toBe(
      "UD-Q4_K_M",
    );
    expect(polyCard.querySelector("[data-row-quant]")?.textContent).toBe(
      "UD-Q4_K_XL",
    );

    // Unified-memory PolyStrata details show Apple Silicon Metal acceleration and never VRAM + RAM or System memory.
    fireEvent.click(
      within(polyCard).getByRole("button", { name: "Inkling 2 Mini" }),
    );
    expect(polyCard).toHaveTextContent("PolyStrata 0.2.20-poly.9 · Metal");
    expect(polyCard).toHaveTextContent("Apple Silicon Metal acceleration");
    expect(polyCard).not.toHaveTextContent("Hybrid GPU + RAM expert offload");
    expect(polyCard).not.toHaveTextContent("VRAM + RAM");
    expect(within(polyCard).queryByText("System memory")).toBeNull();

    // Remove dialog shows the PolyStrata engine badge on dual-engine hosts.
    fireEvent.click(
      within(polyCard).getByRole("button", { name: "Remove from computer" }),
    );
    const removeDialog = screen.getByRole("dialog", {
      name: "Remove Inkling 2 Mini (UD-Q4_K_XL)?",
    });
    expect(within(removeDialog).getByText("PolyStrata")).toHaveAttribute(
      "data-engine",
      "polystrata",
    );
    expect(removeDialog.textContent).not.toContain("· PolyStrata");
    fireEvent.click(
      within(removeDialog).getByRole("button", { name: "Cancel" }),
    );

    // Unload dialog on llama.cpp shows the llama.cpp engine badge on dual-engine hosts.
    fireEvent.click(
      within(llamaCard).getByRole("button", {
        name: "Unload Inkling 2 Mini (UD-Q4_K_M)",
      }),
    );
    const unloadDialog = screen.getByRole("dialog", {
      name: "Unload Inkling 2 Mini (UD-Q4_K_M)?",
    });
    expect(within(unloadDialog).getByText("llama.cpp")).toHaveAttribute(
      "data-engine",
      "llama.cpp",
    );
    fireEvent.click(
      within(unloadDialog).getByRole("button", { name: "Cancel" }),
    );

    // Clicking Switch on idle PolyStrata when llama.cpp fills unified memory opens MakeRoomDialog instead of failing.
    fireEvent.click(
      within(polyCard).getByRole("button", {
        name: "Switch to Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      }),
    );
    const makeRoomDialog = screen.getByRole("dialog", {
      name: "Make room to load",
    });
    expect(within(makeRoomDialog).getByText("PolyStrata")).toHaveAttribute(
      "data-engine",
      "polystrata",
    );
    expect(within(makeRoomDialog).getByText("llama.cpp")).toHaveAttribute(
      "data-engine",
      "llama.cpp",
    );
    expect(switches).toEqual([]);

    fireEvent.click(
      within(makeRoomDialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: {
            action: "load",
            unload_first: [llamaModel.id],
          },
          computerId: "computer-mac",
          modelId: polyModel.id,
        },
      ]),
    );

    // Once PolyStrata finishes loading, the model source switches automatically.
    publishSnapshot(
      fixture,
      macView({
        models: [
          modelView({ ...llamaModel, state: "idle" }),
          modelView({ ...polyModel, state: "loaded" }),
        ],
        observed_at: "2026-11-13T10:10:00.000Z",
        pools: [
          {
            holders: [
              {
                bytes: gb(26.2),
                id: polyModel.id,
                kind: "model",
                name: polyModel.name,
              },
            ],
            id: "unified",
            kind: "unified",
            total_bytes: gb(36),
            used_bytes: gb(26.2),
          },
        ],
      }),
    );

    await waitFor(() =>
      expect(switches).toEqual([
        { local_model_id: polyModel.id, mode: "local" },
      ]),
    );

    // Loaded unified PolyStrata never renders VRAM + RAM in status line even with host_ram_bytes.
    const reloadedPolyCard = cards().find(
      (item) => within(item).queryByText("PolyStrata") !== null,
    )!;
    expect(reloadedPolyCard).toHaveTextContent("Loaded · Memory · 26.2 GB");
    expect(reloadedPolyCard).not.toHaveTextContent("VRAM");
  });

  it("keeps quant pills on failed split-out cards and clears stale pendingSwitch on a later manual Switch", async () => {
    const inklingRepo =
      "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF";
    const llamaModel = localModel({
      download_bytes: gb(17.2),
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588 · Metal",
      fit: "unified",
      id: "inkling-2-mini:UD-Q4_K_M",
      memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      pi_model: "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_M",
      source_url: inklingRepo,
      state: "loaded",
    });
    const polyFailedModel = localModel({
      download_bytes: gb(18.1),
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      error: { code: "LOAD_NO_ROOM", detail: "need 26.2 GB" },
      fit: "unified",
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(26.2),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      pi_model: "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_XL",
      source_url: inklingRepo,
      state: "failed",
    });
    const polyIdleModel = localModel({
      download_bytes: gb(13.5),
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "unified",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pi_model: "localmodels-lib-inkling-2-mini-q3-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q3_K_XL",
      source_url: inklingRepo,
      state: "idle",
    });
    const otherLoaded = localModel({
      download_bytes: gb(4),
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588 · Metal",
      fit: "unified",
      id: "spark-4b:Q4_K_M",
      memory_bytes: gb(5),
      name: "Spark 4B (Q4_K_M)",
      pi_model: "localmodels-lib-spark-4b/Spark-4B",
      pool: "unified",
      quant: "Q4_K_M",
      state: "loaded",
    });
    const initialMac = macView({
      models: [
        modelView(llamaModel),
        modelView(polyFailedModel),
        modelView(polyIdleModel),
        modelView(otherLoaded),
      ],
      pools: [
        {
          holders: [
            {
              bytes: gb(20),
              id: llamaModel.id,
              kind: "model",
              name: llamaModel.name,
            },
            {
              bytes: gb(5),
              id: otherLoaded.id,
              kind: "model",
              name: otherLoaded.name,
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(36),
          used_bytes: gb(25),
        },
      ],
    });
    const fixture = setup([initialMac]);
    const switches: unknown[] = [];
    fixture.runtime.server.on("GET", modelSourcePath, () => ({
      computer_id: "computer-mac",
      online: true,
      status: {
        direct_pi: true,
        mode: "local",
        runtime: "pi",
        runtime_model: llamaModel.pi_model,
      },
      viewer_is_owner: true,
    }));
    fixture.runtime.server.on("POST", modelSourcePath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-mac",
        online: true,
        status: {
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: otherLoaded.pi_model,
        },
        viewer_is_owner: true,
      });
    });

    await renderPage(fixture);
    await findModels();

    // Split-out failed active card retains its quantization pill.
    const failedPolyCard = cards().find(
      (item) =>
        item.querySelector("[data-row-quant]")?.textContent === "UD-Q4_K_XL",
    );
    expect(failedPolyCard).toBeDefined();
    expect(within(failedPolyCard!).getByText("PolyStrata")).toBeVisible();

    // Start Switch via MakeRoom on idle PolyStrata Q3.
    const idlePolyCard = cards().find(
      (item) =>
        item.querySelector("[data-row-quant]")?.textContent === "UD-Q3_K_XL",
    )!;
    fireEvent.click(
      within(idlePolyCard).getByRole("button", {
        name: "Switch to Inkling 2 Mini (UD-Q3_K_XL)",
      }),
    );
    const makeRoomDialog = screen.getByRole("dialog", {
      name: "Make room to load",
    });
    fireEvent.click(
      within(makeRoomDialog).getByRole("button", { name: "Unload and load" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    // Before PolyStrata finishes loading, manually switch to already-loaded Spark 4B.
    fireEvent.click(
      within(card("Spark 4B")).getByRole("button", {
        name: "Switch to Spark 4B (Q4_K_M)",
      }),
    );
    await waitFor(() =>
      expect(switches).toEqual([
        { local_model_id: otherLoaded.id, mode: "local" },
      ]),
    );

    // When PolyStrata Q3 finishes loading later, the stale pendingSwitch must NOT overwrite Spark 4B.
    publishSnapshot(
      fixture,
      macView({
        models: [
          modelView({ ...llamaModel, state: "idle" }),
          modelView(polyFailedModel),
          modelView({ ...polyIdleModel, state: "loaded" }),
          modelView(otherLoaded),
        ],
        observed_at: "2026-11-13T10:15:00.000Z",
        pools: [
          {
            holders: [
              {
                bytes: gb(20),
                id: polyIdleModel.id,
                kind: "model",
                name: polyIdleModel.name,
              },
              {
                bytes: gb(5),
                id: otherLoaded.id,
                kind: "model",
                name: otherLoaded.name,
              },
            ],
            id: "unified",
            kind: "unified",
            total_bytes: gb(36),
            used_bytes: gb(25),
          },
        ],
      }),
    );

    await waitFor(() =>
      expect(
        cards().find(
          (item) =>
            item.querySelector("[data-row-quant]")?.textContent ===
            "UD-Q3_K_XL",
        ),
      ).toHaveTextContent("Loaded"),
    );
    expect(switches).toEqual([
      { local_model_id: otherLoaded.id, mode: "local" },
    ]);
  });

  function setupCrowdedDualEngineFixture(withModelSourceStatus: boolean) {
    const polyLoaded = localModel({
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "unified",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(16.4),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pi_model: "localmodels-lib-inkling-2-mini-q3-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q3_K_XL",
      state: "loaded",
    });
    const llamaLoaded = localModel({
      engine: "llama.cpp",
      engine_label: "llama.cpp b12757 · Metal",
      fit: "unified",
      id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      memory_bytes: gb(26.5),
      name: "Inkling 2 Mini (UD-IQ3_XXS)",
      pi_model: "localmodels-lib-inkling-2-mini-iq3xxs/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-IQ3_XXS",
      state: "loaded",
    });
    const availableModel = localModel({
      engine: "llama.cpp",
      engine_label: "llama.cpp b12757 · Metal",
      fit: "unified",
      id: "qwen3.8-27b:UD-Q4_K_M",
      memory_bytes: gb(16.2),
      name: "Qwen3.8 27B (UD-Q4_K_M)",
      pool: "unified",
      quant: "UD-Q4_K_M",
      state: "absent",
    });
    const fixture = setup([
      macView({
        models: [
          modelView(polyLoaded),
          modelView(llamaLoaded),
          modelView(availableModel),
        ],
      }),
    ]);
    const macComputer = fixture.runtime.seed.localComputers[0]!;
    macComputer.runtimes = [
      {
        models: [
          {
            allowed_reasoning_effort: [],
            id: polyLoaded.pi_model!,
            label: polyLoaded.name,
          },
          {
            allowed_reasoning_effort: [],
            id: llamaLoaded.pi_model!,
            label: llamaLoaded.name,
          },
        ],
        status: "ready",
        type: "pi",
      },
    ];
    const delegate = fixture.runtime.seed.tenantAgents.find(
      (agent) => agent.agent_type === "anotherme",
    )!;
    delegate.runtime = {
      model: llamaLoaded.pi_model!,
      placement: {
        computer_id: macComputer.computer_id,
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: macComputer.workspace_grants[0]!.grant_id,
      },
    };
    if (withModelSourceStatus) {
      fixture.runtime.server.on("GET", modelSourcePath, ({ params }) => ({
        computer_id: params.computerId,
        online: true,
        status: {
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: llamaLoaded.pi_model,
        },
        viewer_is_owner: true,
      }));
    }
    return fixture;
  }

  it("stacks metadata pills on crowded Switch and Open chat rows while keeping non-crowded rows inline", async () => {
    // With an active local model-source status on llama.cpp and Another Me on llama.cpp,
    // PolyStrata renders Switch and llama.cpp renders Open chat.
    await renderPage(setupCrowdedDualEngineFixture(true));
    await findModels();

    const byQuant = (quant: string) =>
      cards().find(
        (card) => card.querySelector("[data-row-quant]")?.textContent === quant,
      )!;
    const polySwitchCard = byQuant("UD-Q3_K_XL");
    const llamaOpenChatCard = byQuant("UD-IQ3_XXS");
    const availableCard = cards().find((card) =>
      card.textContent?.includes("Qwen3.8 27B"),
    )!;

    expect(
      within(polySwitchCard).getByRole("button", { name: /Switch to/i }),
    ).toBeVisible();
    expect(
      within(polySwitchCard).getByText("PolyStrata").parentElement,
    ).not.toHaveClass("@2xl:row-start-1");
    expect(
      within(llamaOpenChatCard).getByRole("link", { name: "Open chat" }),
    ).toBeVisible();
    expect(
      within(llamaOpenChatCard).getByText("llama.cpp").parentElement,
    ).not.toHaveClass("@2xl:row-start-1");
    expect(
      within(availableCard).getByText("llama.cpp").parentElement,
    ).toHaveClass("@2xl:row-start-1");
  });

  it("stacks metadata pills on crowded Use with rows when model-source status is absent", async () => {
    // Without model-source status, Switch is omitted so PolyStrata renders the
    // primary assign button ("Use with <Another Me>") while llama.cpp renders Open chat.
    await renderPage(setupCrowdedDualEngineFixture(false));
    await findModels();

    const byQuant = (quant: string) =>
      cards().find(
        (card) => card.querySelector("[data-row-quant]")?.textContent === quant,
      )!;
    const polyAssignCard = byQuant("UD-Q3_K_XL");
    const llamaOpenChatCard = byQuant("UD-IQ3_XXS");
    const availableCard = cards().find((card) =>
      card.textContent?.includes("Qwen3.8 27B"),
    )!;

    expect(
      within(polyAssignCard).getByRole("button", {
        name: /Use Inkling 2 Mini \(UD-Q3_K_XL\) with /i,
      }),
    ).toBeVisible();
    expect(
      within(polyAssignCard).getByText("PolyStrata").parentElement,
    ).not.toHaveClass("@2xl:row-start-1");
    expect(
      within(llamaOpenChatCard).getByRole("link", { name: "Open chat" }),
    ).toBeVisible();
    expect(
      within(llamaOpenChatCard).getByText("llama.cpp").parentElement,
    ).not.toHaveClass("@2xl:row-start-1");
    expect(
      within(availableCard).getByText("llama.cpp").parentElement,
    ).toHaveClass("@2xl:row-start-1");
  });

  it("surfaces catalog v2 quant fidelity, baseline savings, grouped PolyStrata variant picker, spotlight recommendation strip, description, and post-load best_for_host badge", async () => {
    const view = labView({
      models: [
        modelView(
          localModel({
            baseline_comparison: {
              context_delta_tokens: 0,
              download_saved_bytes: gb(5.8),
              memory_saved_bytes: gb(5.1),
              reference_quant: "UD-Q4_K_XL",
            },
            best_for_host: true,
            bits_per_weight: 3.5,
            concurrency: 2,
            context_tokens: 131_072,
            description:
              "Fast local coding and reasoning model tuned for desktop GPUs.",
            display_name: "Inkling 2 Mini",
            download_bytes: gb(10.6),
            engine: "polystrata",
            engine_display_name: "PolyStrata",
            engine_label: "PolyStrata 0.2.20-poly.9 · CUDA",
            estimated_tokens_per_second: 96,
            fit: "gpu",
            fits_now: true,
            group_id: "inkling-2-mini",
            id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
            memory_bytes: gb(8.9),
            name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
            offload_mode: "gpu_resident",
            pool: "gpu:0",
            publisher: "Thinking Machines",
            quant: "GSQ-RCO-IQ3_S",
            quant_fidelity: "high_fidelity_compact",
            quant_method: "gsq_rco",
            recommendation_reasons: [
              "best_quality_for_hardware",
              "polystrata_engine",
              "high_fidelity_compact_quant",
              "smaller_footprint",
            ],
            recommended: true,
            state: "absent",
            suitability_rank: 1,
          }),
        ),
        modelView(
          localModel({
            concurrency: 2,
            context_tokens: 131_072,
            display_name: "Inkling 2 Mini",
            download_bytes: gb(16.4),
            engine: "llama.cpp",
            engine_display_name: "llama.cpp",
            engine_label: "llama.cpp b12757 · CUDA",
            fit: "gpu",
            fits_now: true,
            group_id: "inkling-2-mini",
            id: "inkling-2-mini:UD-Q4_K_M",
            memory_bytes: gb(14),
            name: "Inkling 2 Mini (UD-Q4_K_M)",
            offload_mode: "gpu_resident",
            pool: "gpu:0",
            publisher: "Thinking Machines",
            quant: "UD-Q4_K_M",
            quant_fidelity: "near_lossless",
            state: "absent",
            suitability_rank: 2,
          }),
        ),
      ],
      pools: [gpuPool(0, 16), memoryPool("system", 32)],
    });

    await renderPage(setup([view]));
    await findModels();

    const spotlight = document.querySelector(
      '[data-featured-spotlight="inkling-2-mini"]',
    ) as HTMLElement;
    expect(spotlight).not.toBeNull();
    const strip = spotlight.querySelector(
      "[data-recommendation-strip]",
    ) as HTMLElement;
    expect(strip).not.toBeNull();
    expect(strip.textContent).toContain("Best for this computer");
    expect(strip.textContent).toContain("High-fidelity compact");
    expect(strip.textContent).toContain("PolyStrata acceleration");
    expect(strip.textContent).toContain(
      "Saves 5.8 GB download · 5.1 GB VRAM vs UD-Q4_K_XL",
    );

    const inklingCard = card("Inkling 2 Mini");
    const fidelityPill = inklingCard.querySelector(
      '[data-quant-fidelity="high_fidelity_compact"]',
    ) as HTMLElement;
    expect(fidelityPill).toHaveTextContent("High-fidelity compact");
    expect(fidelityPill).not.toHaveAttribute("title");
    expect(fidelityPill.parentElement).toHaveAttribute("tabindex", "0");
    expect(
      within(fidelityPill.parentElement as HTMLElement).getByRole("tooltip")
        .textContent,
    ).toContain("High-fidelity compact · GSQ-RCO-IQ3_S");
    expect(inklingCard.textContent).not.toContain("Near-lossless");
    const polyPill = inklingCard.querySelector(
      '[data-engine="polystrata"]',
    ) as HTMLElement;
    expect(polyPill).toHaveAttribute("data-accelerated", "true");
    expect(polyPill).not.toHaveAttribute("title");
    expect(polyPill.parentElement).toHaveAttribute("tabindex", "0");
    expect(
      within(polyPill.parentElement as HTMLElement).getByRole("tooltip")
        .textContent,
    ).toContain("PolyStrata 0.2.20-poly.9 · CUDA");
    expect(statusOf("Inkling 2 Mini")).toContain(
      "Saves 5.8 GB download · 5.1 GB VRAM vs UD-Q4_K_XL",
    );
    expect(statusOf("Inkling 2 Mini")).toContain("Full GPU · 2 slots");

    // Version picker groups PolyStrata · Recommended ahead of llama.cpp and displays fidelity + savings.
    const picker = within(inklingCard).getByRole("combobox", {
      name: "Choose version for Inkling 2 Mini",
    });
    fireEvent.click(picker);
    const groups = Array.from(
      document.querySelectorAll("[data-select-group]"),
    ).map((el) => el.textContent);
    expect(groups).toEqual(["PolyStrata · Recommended", "llama.cpp"]);
    expect(
      await screen.findByRole("option", {
        name: /High-fidelity compact · GSQ-RCO-IQ3_S · PolyStrata · 10\.6 GB · Saves 5\.8 GB download · 5\.1 GB VRAM vs UD-Q4_K_XL · Recommended/u,
      }),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });

    // Expanding ModelFacts shows description, Quantization + bits, Memory mode, and estimated speed.
    fireEvent.click(
      within(inklingCard).getByRole("button", { name: "Inkling 2 Mini" }),
    );
    expect(
      inklingCard.querySelector("[data-model-description]"),
    ).toHaveTextContent(
      "Fast local coding and reasoning model tuned for desktop GPUs.",
    );
    expect(inklingCard).toHaveTextContent(
      "High-fidelity compact · GSQ-RCO-IQ3_S · 3.5 bpw",
    );
    expect(inklingCard).toHaveTextContent("Full GPU · 2 slots");
    expect(inklingCard).toHaveTextContent("≈ 96 tokens/s est.");

    // Post-load: best_for_host keeps the softer "Recommended · Loaded" badge.
    cleanup();
    const loadedView = labView({
      models: [
        modelView({
          ...view.models[0]!.model,
          recommended: false,
          state: "loaded",
        }),
      ],
      pools: [gpuPool(0, 16), memoryPool("system", 32)],
    });
    await renderPage(setup([loadedView]));
    await findModels();
    const loadedCard = card("Inkling 2 Mini");
    expect(
      loadedCard.querySelector('[data-best-for-host="true"]'),
    ).toHaveTextContent("Recommended · Loaded");

    // Chinese locale translates fidelity, savings, offload mode, and post-load badge.
    await reactAct(async () => {
      await setLanguage("zh-CN");
    });
    expect(
      loadedCard.querySelector('[data-best-for-host="true"]'),
    ).toHaveTextContent(zhCN.localModels.recommendedLoaded);
    expect(
      loadedCard.querySelector('[data-quant-fidelity="high_fidelity_compact"]'),
    ).toHaveTextContent(zhCN.localModels.quantFidelityHighFidelityCompact);
  });

  it("orders version-picker engine groups by top-ranked host fit and marks only the recommended available engine", async () => {
    const llamaBest = localModel({
      best_for_host: true,
      display_name: "Inkling 2 Mini",
      download_bytes: gb(16),
      engine: "llama.cpp",
      engine_display_name: "llama.cpp",
      engine_label: "llama.cpp b11370 · CUDA",
      fit: "gpu",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini:UD-Q4_K_XL",
      memory_bytes: gb(14),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      offload_mode: "gpu_resident",
      quant: "UD-Q4_K_XL",
      quant_fidelity: "near_lossless",
      recommended: true,
      state: "absent",
      suitability_rank: 1,
    });
    const polyUnavailable = localModel({
      availability: {
        downloadable: false,
        reason: { code: "DRIVER_UPDATE_REQUIRED" },
      },
      best_for_host: true,
      display_name: "Inkling 2 Mini",
      download_bytes: gb(10.6),
      engine: "polystrata",
      engine_display_name: "PolyStrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · CUDA",
      fit: "gpu",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      memory_bytes: gb(8.9),
      name: "Inkling 2 Mini (GSQ-RCO-IQ3_S)",
      offload_mode: "hybrid_gpu_ram",
      quant: "GSQ-RCO-IQ3_S",
      quant_fidelity: "high_fidelity_compact",
      recommended: true,
      state: "absent",
      suitability_rank: 2,
    });
    const view = labView({
      models: [modelView(polyUnavailable), modelView(llamaBest)],
      pools: [gpuPool(0, 16), memoryPool("system", 32)],
    });

    await renderPage(setup([view]));
    await findModels();

    const inklingCard = card("Inkling 2 Mini");
    // The card selects the available llama.cpp build; its engine pill keeps native title without <Hint>.
    const llamaPill = inklingCard.querySelector(
      '[data-engine="llama.cpp"]',
    ) as HTMLElement;
    expect(llamaPill).toHaveAttribute("title", "llama.cpp b11370 · CUDA");

    const picker = within(inklingCard).getByRole("combobox", {
      name: "Choose version for Inkling 2 Mini",
    });
    fireEvent.click(picker);
    const groups = Array.from(
      document.querySelectorAll("[data-select-group]"),
    ).map((el) => el.textContent);
    expect(groups).toEqual(["llama.cpp · Recommended", "PolyStrata"]);
    fireEvent.keyDown(document, { key: "Escape" });

    // When PolyStrata is available but ranked lower than llama.cpp, llama.cpp still leads.
    cleanup();
    const polyLower = localModel({
      ...polyUnavailable,
      availability: { downloadable: true },
      best_for_host: false,
      recommended: false,
      suitability_rank: 2,
    });
    await renderPage(
      setup([
        labView({
          models: [modelView(polyLower), modelView(llamaBest)],
          pools: [gpuPool(0, 16), memoryPool("system", 32)],
        }),
      ]),
    );
    await findModels();
    fireEvent.click(
      within(card("Inkling 2 Mini")).getByRole("combobox", {
        name: "Choose version for Inkling 2 Mini",
      }),
    );
    expect(
      Array.from(document.querySelectorAll("[data-select-group]")).map(
        (el) => el.textContent,
      ),
    ).toEqual(["llama.cpp · Recommended", "PolyStrata"]);
    fireEvent.keyDown(document, { key: "Escape" });

    // On Apple Silicon, an unavailable fit="none" PolyStrata row keeps unified Metal hint wording.
    cleanup();
    const macUnavailablePoly = localModel({
      availability: {
        downloadable: false,
        reason: { code: "MEMORY_INSUFFICIENT", need_bytes: gb(26.2) },
      },
      display_name: "Inkling 2 Mini",
      download_bytes: gb(17),
      engine: "polystrata",
      engine_display_name: "PolyStrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "none",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(26.2),
      name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      pool: undefined,
      quant: "UD-Q4_K_XL",
      state: "absent",
    });
    const darwinView = labView({
      models: [modelView(macUnavailablePoly)],
      pools: [memoryPool("unified", 16)],
    });
    darwinView.computer.host = {
      ...darwinView.computer.host!,
      platform: "darwin",
    };
    await renderPage(setup([darwinView]));
    await findModels();
    const darwinPolyBadge = card("Inkling 2 Mini").querySelector(
      '[data-engine="polystrata"]',
    ) as HTMLElement;
    const darwinTooltip = within(
      darwinPolyBadge.parentElement as HTMLElement,
    ).getByRole("tooltip").textContent;
    expect(darwinTooltip).toContain("Apple Silicon Metal acceleration");
    expect(darwinTooltip).not.toContain("hybrid GPU + RAM");
  });

  it("renders all 4 availability states: ready, download-only amber warning, standby Load retry, and blocked/legacy non-downloadable", async () => {
    const readyModel = localModel({
      availability: { downloadable: true },
      download_bytes: gb(3.3),
      fit: "gpu",
      id: "gemma3-4b:Q4_K_M",
      memory_bytes: gb(4.1),
      name: "Gemma 3 4B",
      pool: "gpu:0",
      recommended: true,
      state: "absent",
    });
    const downloadOnlyModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(21.4),
        },
      },
      download_bytes: gb(18.6),
      fit: "none",
      id: "qwen3-coder-30b:Q4_K_M",
      memory_bytes: gb(21.4),
      name: "Qwen3 Coder 30B",
      pool: undefined,
      state: "absent",
    });
    const standbyNoRoomModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(18.6),
        },
      },
      download_bytes: gb(14.2),
      fit: "none",
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(18.6),
      name: "Qwen3.8 27B",
      note: { code: "NO_ROOM_TO_LOAD" },
      pi_model: "localmodels-library/qwen3.8-27b",
      pool: undefined,
      state: "idle",
    });
    const diskBlockedModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DISK_INSUFFICIENT",
          have_bytes: gb(22),
          need_bytes: gb(48),
        },
      },
      download_bytes: gb(42.5),
      fit: "none",
      id: "llama3.3-70b:Q4_K_M",
      memory_bytes: gb(46),
      name: "Llama 3.3 70B",
      pool: undefined,
      state: "absent",
    });
    // Legacy <= dev111 backend returning downloadable: false for MEMORY_INSUFFICIENT.
    const legacyMemoryBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(72),
        },
      },
      download_bytes: gb(68),
      fit: "none",
      id: "mistral-large-123b:Q4_K_M",
      memory_bytes: gb(72),
      name: "Mistral Large 123B",
      pool: undefined,
      state: "absent",
    });

    const fixture = setup([
      labView({
        models: [
          modelView(standbyNoRoomModel),
          modelView(readyModel),
          modelView(downloadOnlyModel),
          modelView(diskBlockedModel),
          modelView(legacyMemoryBlocked),
        ],
        pools: [gpuPool(0, 8), memoryPool("system", 25.6)],
      }),
    ]);
    fixture.runtime.server.on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: { direct_pi: true, mode: "local", runtime: "pi" },
        viewer_is_owner: true,
      }),
    );

    await renderPage(fixture);
    await findModels();

    // 1. Ready model: normal Download CTA.
    const readyCard = card("Gemma 3 4B");
    expect(readyCard).toHaveAttribute("data-availability", "ready");
    expect(readyCard).toHaveAttribute("data-status", "available");
    expect(
      within(readyCard).getByRole("button", { name: "Download Gemma 3 4B" }),
    ).toHaveTextContent("Download");

    // 2. Download-only model: amber warning + clickable "Download only" CTA.
    const downloadOnlyCard = card("Qwen3 Coder 30B");
    expect(downloadOnlyCard).toHaveAttribute(
      "data-availability",
      "download_only",
    );
    expect(downloadOnlyCard).toHaveAttribute("data-status", "download_only");
    expect(downloadOnlyCard).toHaveTextContent("Needs 21.4 GB VRAM to load");
    expect(downloadOnlyCard).toHaveTextContent(
      "18.6 GB · downloads to standby",
    );
    expect(
      within(downloadOnlyCard).getByRole("button", { name: "Qwen3 Coder 30B" }),
    ).not.toHaveClass("opacity-55");

    const downloadOnlyButton = within(downloadOnlyCard).getByRole("button", {
      name: "Download Qwen3 Coder 30B only",
    });
    expect(downloadOnlyButton).toHaveTextContent("Download only");

    // Expanding shows amber warning banner (not red error) with VRAM shortfall details.
    fireEvent.click(
      within(downloadOnlyCard).getByRole("button", { name: "Qwen3 Coder 30B" }),
    );
    const dlDetails = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    const dlWarning = dlDetails.querySelector("[data-download-only-warning]");
    expect(dlWarning).not.toBeNull();
    expect(dlWarning).toHaveTextContent(
      "Not enough GPU memory (VRAM) right now (needs 21.4 GB, 8 GB available). Downloads to standby — free VRAM to load it later.",
    );

    // Clicking "Download only" triggers download and shows optimistic Downloading state.
    fireEvent.click(downloadOnlyButton);
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "download" },
        computerId: "computer-lab",
        modelId: "qwen3-coder-30b:Q4_K_M",
      }),
    );
    await waitFor(() =>
      expect(card("Qwen3 Coder 30B")).toHaveAttribute(
        "data-status",
        "downloading",
      ),
    );

    // 3. Installed standby (NO_ROOM_TO_LOAD / fit: "none"): clear Load action, no Switch, Remove in details.
    const standbyCard = card("Qwen3.8 27B");
    expect(standbyCard).toHaveAttribute("data-availability", "standby_no_room");
    expect(standbyCard).toHaveAttribute("data-status", "idle");
    expect(standbyCard).toHaveTextContent("Standby");
    expect(standbyCard).toHaveTextContent("Needs 18.6 GB VRAM to load");
    expect(
      within(standbyCard).queryByRole("button", {
        name: "Switch to Qwen3.8 27B",
      }),
    ).toBeNull();
    expect(
      within(standbyCard).getByRole("button", { name: "Load Qwen3.8 27B" }),
    ).toBeEnabled();

    fireEvent.click(
      within(standbyCard).getByRole("button", { name: "Qwen3.8 27B" }),
    );
    const standbyDetails = screen.getByRole("region", {
      name: "Qwen3.8 27B details",
    });
    expect(
      standbyDetails.querySelector("[data-standby-shortfall]"),
    ).toHaveTextContent(
      "Downloaded and waiting in standby — needs 18.6 GB of GPU memory (VRAM), 8 GB available. Free VRAM, then click Load.",
    );
    expect(
      within(standbyDetails).getByRole("button", {
        name: "Remove from computer",
      }),
    ).toBeEnabled();

    // 4. Truly non-downloadable (disk & legacy dev111 memory block): dimmed Can't download, no Download button.
    for (const blockedName of ["Llama 3.3 70B", "Mistral Large 123B"]) {
      const blockedCard = card(blockedName);
      expect(blockedCard).toHaveAttribute("data-availability", "blocked");
      expect(blockedCard).toHaveAttribute("data-status", "unavailable");
      expect(blockedCard).toHaveTextContent("Can't download");
      expect(
        within(blockedCard).queryByRole("button", { name: /Download/i }),
      ).toBeNull();
    }
  });

  it("shows exact shortfall error and Retry when loading a standby model that still lacks VRAM, then loads once memory frees", async () => {
    const standbyModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(18.6),
        },
      },
      download_bytes: gb(14.2),
      fit: "none",
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(18.6),
      name: "Qwen3.8 27B",
      note: { code: "NO_ROOM_TO_LOAD" },
      pi_model: "localmodels-library/qwen3.8-27b",
      pool: undefined,
      state: "idle",
    });
    const baseView = labView({
      models: [modelView(standbyModel)],
      pools: [gpuPool(0, 8)],
    });
    const fixture = setup([baseView]);
    let loadAttempts = 0;
    fixture.runtime.server.on("POST", actionPath, ({ body, params }) => {
      fixture.actions.push({
        body,
        computerId: params.computerId!,
        modelId: params.modelId!,
      });
      loadAttempts += 1;
      if (loadAttempts === 1) {
        return Response.json(
          {
            error: {
              code: "LOCAL_MODEL_MEMORY_INSUFFICIENT",
              details: [
                { field: "need_bytes", reason: String(gb(18.6)) },
                { field: "free_bytes", reason: String(gb(8)) },
                { field: "shortfall_bytes", reason: String(gb(10.6)) },
              ],
              message:
                "The Computer does not have enough memory for this model",
              request_id: "test-memory-insufficient",
            },
          },
          { status: 409 },
        );
      }
      return Response.json(
        {
          action: "load",
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    });

    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      within(card("Qwen3.8 27B")).getByRole("button", {
        name: "Load Qwen3.8 27B",
      }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Qwen3.8 27B: Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
    );

    // Retrying from the inline banner sends another live load attempt.
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(loadAttempts).toBe(2));

    publishSnapshot(
      fixture,
      withModel(baseView, "qwen3.8-27b:UD-IQ3_S", {
        availability: { downloadable: true },
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        fit: "gpu",
        note: undefined,
        pool: "gpu:0",
        state: "loaded",
      }),
    );
    await waitFor(() =>
      expect(card("Qwen3.8 27B")).toHaveAttribute("data-status", "loaded"),
    );
  });

  it("renders download-only and standby copy in Simplified Chinese", async () => {
    await setLanguage("zh-CN");
    const downloadOnlyModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(21.4),
        },
      },
      download_bytes: gb(18.6),
      fit: "none",
      id: "qwen3-coder-30b:Q4_K_M",
      memory_bytes: gb(21.4),
      name: "Qwen3 Coder 30B",
      pool: undefined,
      state: "absent",
    });
    const fixture = setup([
      labView({
        models: [modelView(downloadOnlyModel)],
        pools: [gpuPool(0, 8)],
      }),
    ]);

    await renderPage(fixture);
    const region = await screen.findByRole("region", {
      name: zhCN.localModels.title,
    });

    const dlCard = within(region)
      .getAllByRole("article")
      .find((item) => item.textContent?.includes("Qwen3 Coder 30B"))!;
    expect(dlCard).toBeDefined();
    expect(dlCard).toHaveTextContent("21.4 GB");
    expect(dlCard).toHaveTextContent(zhCN.localModels.downloadsToStandby);
    expect(
      within(dlCard).getByRole("button", {
        name: zhCN.localModels.downloadOnlyModel.replace(
          "{name}",
          "Qwen3 Coder 30B",
        ),
      }),
    ).toHaveTextContent(zhCN.localModels.actionDownloadOnly);
  });

  it("shows shortfall copy and collapsed Load anyway CTA for async MEMORY_INSUFFICIENT load errors", async () => {
    const failedMemoryModel = localModel({
      availability: { downloadable: true },
      error: {
        can_force: true,
        code: "MEMORY_INSUFFICIENT",
        free_bytes: gb(8),
        need_bytes: gb(18.6),
        shortfall_bytes: gb(10.6),
      },
      fit: "none",
      id: "standby-27b:Q4",
      memory_bytes: gb(18.6),
      name: "Standby 27B",
      pool: undefined,
      state: "failed",
    });
    const fixture = setup([
      labView({
        models: [modelView(failedMemoryModel)],
        pools: [gpuPool(0, 8)],
      }),
    ]);

    await renderPage(fixture);
    const region = await findModels();
    const card = within(region)
      .getAllByRole("article")
      .find((item) => item.textContent?.includes("Standby 27B"))!;
    expect(card).toBeDefined();
    expect(card).toHaveTextContent("needs 10.6 GB more free memory");

    const forceButton = within(card).getByRole("button", {
      name: "Load Standby 27B anyway",
    });
    expect(forceButton).toHaveTextContent("Load Anyway");
    fireEvent.click(forceButton);
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "load", force: true },
        computerId: "computer-lab",
        modelId: "standby-27b:Q4",
      }),
    );
  });

  it("does not show a ready-to-download driver resume CTA when the target model is download_only", async () => {
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    const clearInstallState = vi.fn(async () => ({ phase: "idle" }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: vi.fn(),
        getStatus: vi.fn(async () => ({
          computerId: "computer-lab",
          daemonRunning: true,
          enrolled: true,
        })),
        onStatus: vi.fn(() => () => {}),
        unenroll: vi.fn(),
      },
      driverUpdate: {
        clearInstallState,
        getCapabilities: vi.fn(async () => ({
          directInstallSupported: true,
          nvidiaApp: "nvidia_app",
          platform: "win32",
        })),
        getInstallState: vi.fn(async () => ({
          phase: "completed",
          resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          version: "621.24",
        })),
        onInstallState: vi.fn(() => () => {}),
        openGuide: vi.fn(),
        openNvidiaApp: vi.fn(),
        openOfficialDownload: vi.fn(),
        startInstall: vi.fn(),
      },
      platform: "win32",
      version: "0.16.20",
    };

    try {
      const downloadOnlyInkling = localModel({
        availability: {
          downloadable: true,
          reason: {
            code: "MEMORY_INSUFFICIENT",
            have_bytes: gb(8),
            memory_kind: "vram",
            need_bytes: gb(24),
          },
        },
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.19-poly.1",
        fit: "none",
        id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        memory_bytes: gb(24),
        name: "Inkling 2 Mini (UD-Q3_K_XL)",
        pool: undefined,
        quant: "UD-Q3_K_XL",
        state: "absent",
      });
      const fixture = setup([
        labView({
          models: [modelView(downloadOnlyInkling)],
          pools: [gpuPool(0, 8)],
        }),
      ]);
      await renderPage(fixture);
      await findModels();

      const banner = await screen.findByRole("complementary", {
        name: "NVIDIA driver update status",
      });
      expect(banner).toHaveTextContent("NVIDIA driver 621.24 is ready");
      expect(banner).not.toHaveTextContent("is ready to download");
      expect(
        within(banner).queryByRole("button", {
          name: "Download Inkling 2 Mini (UD-Q3_K_XL)",
        }),
      ).toBeNull();
    } finally {
      if (previousDesktop === undefined) {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
      } else {
        (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
      }
    }
  });

  it("exposes service API keys on the API keys tab with and without computers, and honors ?tab=keys", async () => {
    await renderPage(setup([labView()]), "?tab=keys");
    const keysTab = await screen.findByRole("tab", {
      name: "API keys",
      selected: true,
    });
    expect(keysTab).toBeVisible();
    const keysRegion = await screen.findByRole("region", { name: "API keys" });
    expect(within(keysRegion).getByText("Composio")).toBeVisible();
    expect(
      within(keysRegion).queryByRole("heading", { name: "API keys" }),
    ).not.toBeInTheDocument();

    // Switching back to Local model reveals the model list and clears ?tab=keys.
    fireEvent.click(screen.getByRole("tab", { name: /Local model/u }));
    expect(await findModels()).toBeVisible();
    expect(screen.getByText(/Address search:/)).not.toHaveTextContent(
      "tab=keys",
    );

    // Service API keys stay synced in URL across computer switches and in-page navigation.
    cleanup();
    const router = await renderPage(setup([labView(), macView()]), "?tab=keys");
    await screen.findByRole("tab", { name: "API keys", selected: true });
    // Leave API keys -> switch computer: stays on Local model instead of bouncing back.
    fireEvent.click(screen.getByRole("tab", { name: /Local model/u }));
    await findModels();
    await reactAct(async () => {
      await router.navigate(
        `/t/${tenantId}/settings/models?computer=computer-mac`,
      );
    });
    await findModels();
    expect(screen.getByRole("tab", { name: "API keys" })).toHaveAttribute(
      "aria-selected",
      "false",
    );

    // Enter API keys -> URL gains ?tab=keys and survives switching back to lab.
    fireEvent.click(screen.getByRole("tab", { name: "API keys" }));
    await screen.findByRole("tab", { name: "API keys", selected: true });
    expect(screen.getByText(/Address search:/)).toHaveTextContent("tab=keys");
    fireEvent.click(screen.getByRole("combobox", { name: "Computer" }));
    fireEvent.click(await screen.findByRole("option", { name: /lab-118/u }));
    expect(
      await screen.findByRole("tab", { name: "API keys", selected: true }),
    ).toBeVisible();

    // Navigating away and back to ?tab=keys while mounted reflects the URL.
    await reactAct(async () => {
      await router.navigate(
        `/t/${tenantId}/settings/models?computer=computer-lab`,
      );
    });
    await findModels();
    await reactAct(async () => {
      await router.navigate(
        `/t/${tenantId}/settings/models?computer=computer-lab&tab=keys`,
      );
    });
    expect(
      await screen.findByRole("tab", { name: "API keys", selected: true }),
    ).toBeVisible();

    // Service API keys stay reachable even when zero computers are connected.
    cleanup();
    await renderPage(setup([], []));
    fireEvent.click(await screen.findByRole("tab", { name: "API keys" }));
    expect(
      await within(
        await screen.findByRole("region", { name: "API keys" }),
      ).findByText("Composio"),
    ).toBeVisible();
    expect(screen.getByText(/Address search:/)).toHaveTextContent("tab=keys");
  });
});
