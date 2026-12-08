import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { expect, test, type Page } from "@playwright/test";

import { blockExternalFonts } from "./room-document-collaboration-test-support";
import { RoomDocumentE2EHarnessClient } from "./room-document-e2e-harness-client";

type Schemas = components["schemas"];

const ABSENT_MODEL_DISPLAY_NAME = "Ornith 1.5 9B";
const ABSENT_MODEL_QUANT = "Q4_K_M";
const AGENT_ACTOR_ID = "actor_acme_official";
const GIB = 1024 ** 3;

interface TenantAgentRecord {
  actor: {
    display_name: string;
    id: string;
  };
  configuration_revision: number;
  runtime: {
    model: string;
    placement?: {
      computer_id: string;
      runtime_type: "antigravity" | "claude" | "codex" | "pi";
      type: "local";
      workspace_grant_id: string;
    };
    reasoning_effort?: string;
  };
}

interface LocalComputerRecord {
  computer_id: string;
  display_name: string;
  runtimes: Array<{
    models: Array<{
      id: string;
      label: string;
    }>;
    status: string;
    type: string;
  }>;
  status: string;
}

async function signIn(page: Page) {
  await blockExternalFonts(page);
  await page.goto("/login");
  await page.getByLabel("Email").fill("alice@example.com");
  await page.getByLabel("Password", { exact: true }).fill("teamhub-dev-alice");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/t\/[^/]+\//);
}

function absentFirstLocalModelsSnapshot(
  computerId: string,
  displayName: string,
): Schemas["LocalModelsView"] {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: displayName,
      host: {
        arch: "x86_64",
        disk_free_bytes: 256 * GIB,
        engine_label: "llama.cpp b12588 · CUDA",
        gpus: [
          {
            free_bytes: 22 * GIB,
            index: 0,
            name: "RTX 4090",
            total_bytes: 24 * GIB,
          },
        ],
        os_label: "Ubuntu 24.04",
        platform: "linux",
        ram_total_bytes: 64 * GIB,
      },
      status: "online",
    },
    models: [
      {
        model: {
          availability: { downloadable: true },
          context_tokens: 131_072,
          description:
            "Uninstalled local model fixture for cross-page cache non-interference.",
          display_name: ABSENT_MODEL_DISPLAY_NAME,
          download_bytes: 6 * GIB,
          fit: "gpu",
          id: "ornith-1.5-9b:Q4_K_M",
          memory_bytes: 8 * GIB,
          name: `${ABSENT_MODEL_DISPLAY_NAME} (${ABSENT_MODEL_QUANT})`,
          pool: "gpu:0",
          quant: ABSENT_MODEL_QUANT,
          recommended: false,
          state: "absent",
          vision: false,
        },
        used_by: [],
      },
    ],
    observed_at: "2026-12-07T10:00:00.000Z",
    pools: [
      {
        gpu_index: 0,
        holders: [],
        id: "gpu:0",
        kind: "gpu",
        total_bytes: 24 * GIB,
        used_bytes: 2 * GIB,
      },
    ],
    tool_version: "0.9.0",
    viewer_is_owner: true,
  };
}

function normalizeWhitespace(value: string | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

test.afterEach(async ({ request }) => {
  await new RoomDocumentE2EHarnessClient(request).cleanup();
});

test("MOD-XPAGE-01: visiting Settings Models with absent-first cached local models does not contaminate non-Pi Agent UI across SPA navigation", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const harness = new RoomDocumentE2EHarnessClient(request);
  const fixture = await harness.reset();
  const tenantId = fixture.tenant_id;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  let originalRuntime: TenantAgentRecord["runtime"] | undefined;
  let patchedRevision: number | undefined;

  try {
    await harness.connectOwnerComputer();
    await signIn(page);

    page.on("console", (message) => {
      if (message.type() === "error") {
        consoleErrors.push(message.text());
      }
    });

    const agentsResponse = await page.request.get(
      `/v0/tenants/${tenantId}/agents?limit=200`,
    );
    expect(agentsResponse.ok(), await agentsResponse.text()).toBe(true);
    const agentsBody = (await agentsResponse.json()) as {
      items: TenantAgentRecord[];
    };
    const official = agentsBody.items.find(
      (item) => item.actor.id === AGENT_ACTOR_ID,
    );
    expect(official).toBeDefined();
    expect(official?.runtime.placement?.type).toBe("local");
    expect(official?.runtime.placement?.runtime_type).toBe("codex");
    const placement = official!.runtime.placement!;
    const computerId = placement.computer_id;
    originalRuntime = official!.runtime;

    const computersResponse = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers`,
    );
    expect(computersResponse.ok(), await computersResponse.text()).toBe(true);
    const computersBody = (await computersResponse.json()) as {
      items: LocalComputerRecord[];
    };
    const computer = computersBody.items.find(
      (item) => item.computer_id === computerId,
    );
    expect(computer?.status).toBe("online");
    const codexCatalogModel = computer?.runtimes
      .find((item) => item.type === "codex")
      ?.models.find((item) => item.id === official!.runtime.model);
    expect(codexCatalogModel).toBeDefined();
    const expectedModelLabel = codexCatalogModel!.label;

    const patchResponse = await page.request.patch(
      `/v0/tenants/${tenantId}/agents/${AGENT_ACTOR_ID}`,
      {
        data: {
          expected_configuration_revision: official!.configuration_revision,
          runtime: {
            model: official!.runtime.model,
            placement,
            reasoning_effort: "xhigh",
          },
        },
      },
    );
    expect(patchResponse.ok(), await patchResponse.text()).toBe(true);
    const patchedAgent = (await patchResponse.json()) as TenantAgentRecord;
    patchedRevision = patchedAgent.configuration_revision;
    expect(patchedAgent.runtime.reasoning_effort).toBe("xhigh");

    const directRoomResponse = await page.request.post(
      `/v0/tenants/${tenantId}/direct-rooms`,
      {
        data: { peer_actor_id: AGENT_ACTOR_ID },
      },
    );
    expect(directRoomResponse.ok(), await directRoomResponse.text()).toBe(true);
    const directRoom = (await directRoomResponse.json()) as { id: string };
    const directRoomPath = `/t/${tenantId}/rooms/${directRoom.id}/chat`;

    // Provide deterministic daemon-backed responses for this Computer while
    // keeping TeamHub's real Room, Agent, and local-computers endpoints live.
    let localModelsGetCount = 0;
    const localModelsPattern = `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-models`;
    await page.route(localModelsPattern, async (route) => {
      if (route.request().method() === "GET") {
        localModelsGetCount += 1;
        await route.fulfill({
          contentType: "application/json",
          json: absentFirstLocalModelsSnapshot(
            computerId,
            computer!.display_name,
          ),
          status: 200,
        });
        return;
      }
      if (route.request().method() === "POST") {
        const refreshAccepted: Schemas["LocalModelsRefreshAccepted"] = {
          action: "refresh",
          computer_id: computerId,
        };
        await route.fulfill({
          contentType: "application/json",
          json: refreshAccepted,
          status: 202,
        });
        return;
      }
      await route.continue();
    });
    await page.route(
      `**/v0/tenants/${tenantId}/local-computers/${computerId}/model-source`,
      async (route) => {
        if (route.request().method() === "GET") {
          const modelSource: Schemas["ModelSourceView"] = {
            computer_id: computerId,
            online: true,
            viewer_is_owner: true,
          };
          await route.fulfill({
            contentType: "application/json",
            json: modelSource,
            status: 200,
          });
          return;
        }
        await route.continue();
      },
    );
    await page.route(
      `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-models/download-source`,
      async (route) => {
        if (route.request().method() === "GET") {
          const downloadSource: Schemas["DownloadSourceView"] = {
            computer_id: computerId,
            effective_region: "global",
            env_forced: false,
            method: "probe",
            online: true,
            preference: "auto",
            viewer_is_owner: true,
          };
          await route.fulfill({
            contentType: "application/json",
            json: downloadSource,
            status: 200,
          });
          return;
        }
        await route.continue();
      },
    );

    let initialPillText = "";
    let initialPillTitle: string | null = null;
    const expectedPillTitle = `${expectedModelLabel} · Thinking: Extra`;

    await test.step("Open the non-Pi Agent direct Room and record the baseline model pill", async () => {
      await page.goto(directRoomPath);
      await expect(
        page.getByRole("textbox", { name: "Message Room", exact: true }),
      ).toBeVisible();

      const pill = page.locator(".agent-model-switch-trigger");
      await expect(pill).toBeVisible();
      await expect(
        pill.locator(".agent-model-switch-trigger-label"),
      ).toHaveText(expectedModelLabel);
      await expect(
        pill.locator(".agent-model-switch-trigger-effort"),
      ).toHaveCount(0);

      initialPillText = normalizeWhitespace(await pill.textContent());
      initialPillTitle = await pill.getAttribute("title");
      expect(initialPillText).toBe(expectedModelLabel);
      expect(initialPillText).not.toContain(ABSENT_MODEL_DISPLAY_NAME);
      expect(initialPillTitle).toBe(expectedPillTitle);
      await expect(pill).toHaveAttribute("aria-label", expectedPillTitle);
      expect(localModelsGetCount).toBe(0);

      // Stamp window state to prove every subsequent route change stays inside
      // one SPA session with the same in-memory QueryClient cache.
      await page.evaluate(() => {
        (window as unknown as Record<string, unknown>).__modXpage01SpaAlive =
          true;
      });
    });

    await test.step("Navigate via SPA UI to Settings Models and warm localModelsQueryKey with absent-first catalog", async () => {
      await page
        .getByRole("button", { name: "Account menu", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "Settings", exact: true })
        .click();
      await expect(page).toHaveURL(
        new RegExp(`/t/${tenantId}/settings/general$`),
      );

      const localModelsLoaded = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          response.status() === 200 &&
          new URL(response.url()).pathname ===
            `/v0/tenants/${tenantId}/local-computers/${computerId}/local-models`,
      );
      await page
        .getByRole("navigation", { name: "Settings sections", exact: true })
        .getByRole("link", { name: "Models & Keys", exact: true })
        .click();
      await expect(page).toHaveURL(
        new RegExp(`/t/${tenantId}/settings/models`),
      );
      await localModelsLoaded;

      expect(localModelsGetCount).toBeGreaterThanOrEqual(1);
      await expect(
        page.getByText(ABSENT_MODEL_DISPLAY_NAME, { exact: true }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () =>
            (window as unknown as Record<string, unknown>)
              .__modXpage01SpaAlive === true,
        ),
      ).toBe(true);
    });

    await test.step("Navigate back via SPA UI to the non-Pi Agent direct Room and verify all four surfaces remain uncontaminated", async () => {
      await page
        .getByRole("navigation", { name: "Primary navigation", exact: true })
        .getByRole("link", { name: "Messages", exact: true })
        .click();
      await expect(page).toHaveURL(new RegExp(`/t/${tenantId}/rooms/`));

      if (new URL(page.url()).pathname !== directRoomPath) {
        const directRoomLink = page.locator(`a[href="${directRoomPath}"]`);
        await expect(directRoomLink.first()).toBeVisible();
        await directRoomLink.first().click();
      }
      await expect(page).toHaveURL(new RegExp(`${directRoomPath}$`));
      await expect(
        page.getByRole("textbox", { name: "Message Room", exact: true }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () =>
            (window as unknown as Record<string, unknown>)
              .__modXpage01SpaAlive === true,
        ),
      ).toBe(true);

      // Composer model switcher pill visible text matches the pre-Models baseline.
      const pill = page.locator(".agent-model-switch-trigger");
      await expect(pill).toBeVisible();
      await expect(
        pill.locator(".agent-model-switch-trigger-label"),
      ).toHaveText(expectedModelLabel);
      await expect(
        pill.locator(".agent-model-switch-trigger-effort"),
      ).toHaveCount(0);
      const returnedPillText = normalizeWhitespace(await pill.textContent());
      expect(returnedPillText).toBe(initialPillText);
      expect(returnedPillText).not.toContain(ABSENT_MODEL_DISPLAY_NAME);

      // Composer model switcher pill tooltip and aria-label match the pre-Models baseline with no local-model leak.
      const returnedPillTitle = await pill.getAttribute("title");
      expect(returnedPillTitle).toBe(initialPillTitle);
      expect(returnedPillTitle ?? "").not.toContain(ABSENT_MODEL_DISPLAY_NAME);
      expect(returnedPillTitle ?? "").not.toContain(ABSENT_MODEL_QUANT);
      await expect(pill).toHaveAttribute("aria-label", expectedPillTitle);

      // Runtime settings dialog shows the non-Pi Agent's real runtime and model.
      await pill.click();
      const dialog = page.getByRole("dialog", {
        name: "Runtime settings",
        exact: true,
      });
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByRole("combobox", { name: "Agent runtime", exact: true }),
      ).toContainText("Codex");
      await expect(
        dialog.getByRole("combobox", { name: "Agent model", exact: true }),
      ).toContainText(expectedModelLabel);
      const thinkingGroup = dialog.getByRole("radiogroup", {
        name: "Agent thinking depth",
        exact: true,
      });
      await expect(thinkingGroup).toBeVisible();
      await expect(
        thinkingGroup.getByRole("radio", { name: "Extra", exact: true }),
      ).toBeChecked();
      await expect(dialog).not.toContainText(ABSENT_MODEL_DISPLAY_NAME);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toHaveCount(0);

      // Agent profile (actor-profile.tsx -> useResolvedAgentModelLabel)
      // renders the non-Pi Agent's real model without local-model leak.
      const agentInfoPanel = page.getByTestId("panel-tab-agent-info");
      if (!(await agentInfoPanel.isVisible())) {
        await page
          .getByRole("button", { name: /settings from avatar$/ })
          .click();
      }
      await expect(agentInfoPanel).toBeVisible();
      await expect(agentInfoPanel).not.toContainText(ABSENT_MODEL_DISPLAY_NAME);
      // AgentInfoContent mounts PanelAgentRuntimeDetails (which renders
      // useResolvedAgentModelLabel) inside its Connectors tab panel.
      await agentInfoPanel
        .getByRole("tab", { name: "Connectors", exact: true })
        .click();
      const runtimeConfig = agentInfoPanel.locator(
        'section[aria-label="Runtime configuration"]',
      );
      await expect(runtimeConfig).toBeAttached();
      await expect(runtimeConfig).toContainText("Codex");
      await expect(runtimeConfig).toContainText(
        `${expectedModelLabel} · Extra`,
      );
      await expect(runtimeConfig).not.toContainText(ABSENT_MODEL_DISPLAY_NAME);
      await expect(agentInfoPanel).not.toContainText(ABSENT_MODEL_DISPLAY_NAME);
    });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: "wait" }).catch(() => undefined);
    if (originalRuntime !== undefined && patchedRevision !== undefined) {
      await page.request
        .patch(`/v0/tenants/${tenantId}/agents/${AGENT_ACTOR_ID}`, {
          data: {
            expected_configuration_revision: patchedRevision,
            runtime: originalRuntime,
          },
        })
        .catch(() => undefined);
    }
  }
});
