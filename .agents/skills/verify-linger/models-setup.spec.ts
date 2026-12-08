import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { RoomDocumentE2EHarnessClient } from "../../../apps/web/e2e/room-document-e2e-harness-client";

interface CaseOutcome {
  id: string;
  status: "PASS" | "FAIL" | "VERIFIED-UNREACHABLE";
  detail: string;
}

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("alice@example.com");
  await page.getByLabel("Password", { exact: true }).fill("teamhub-dev-alice");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/t\/[^/]+\//);
}

async function assertNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
  return metrics;
}

test("models-setup: verify Web Settings Models routes, API contracts, voice gating, and responsive parity", async ({
  page,
  request,
}, info) => {
  test.setTimeout(150_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await test.step("Doctor: check the managed services before driving", async () => {
    await writeFile(
      info.outputPath("doctor.txt"),
      execFileSync(
        fileURLToPath(new URL("scripts/doctor.sh", import.meta.url)),
        { encoding: "utf8" },
      ),
    );
  });

  const fixture = await new RoomDocumentE2EHarnessClient(request).reset();
  const tenantId = fixture.tenant_id;
  const expectLocalSpeechDisabled = process.env.LINGER_LOCAL_SPEECH === "off";
  const outcomes: CaseOutcome[] = [];

  await test.step("Sign in through the real login form", async () => {
    await login(page);
  });

  // Collect post-login console errors (excluding expected 401 before login).
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await test.step("MOD-CAT-01 & MOD-CAT-06: Settings nav, compatibility redirect, and empty state", async () => {
    await page.goto(
      `/t/${tenantId}/settings/local-models?computer=comp_redirect_check`,
    );
    await expect(page).toHaveURL(
      new RegExp(
        `/t/${tenantId}/settings/models\\?computer=comp_redirect_check$`,
      ),
    );

    const settingsNav = page.getByRole("navigation", {
      name: "Settings sections",
    });
    for (const label of [
      "General",
      "Computers",
      "Phones",
      "Models & Keys",
      "Voice",
    ]) {
      await expect(
        settingsNav.getByRole("link", { name: label, exact: true }),
      ).toBeVisible();
    }

    // Direct link to an unknown Computer shows a recoverable error state with fallback link.
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Models & Keys",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByText("Couldn't load the models of this computer", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Try again", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath("models-unknown-computer.png"),
      fullPage: true,
    });

    // Navigate cleanly to Settings -> Models & Keys with zero enrolled Computers -> EmptyState.
    await settingsNav
      .getByRole("link", { name: "Models & Keys", exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`/t/${tenantId}/settings/models$`));
    const emptySection = page.locator('section[aria-label="No computers yet"]');
    await expect(emptySection).toBeVisible();
    const computersLink = emptySection.getByRole("link", {
      name: "Computers",
      exact: true,
    });
    await expect(computersLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/settings/computers`,
    );
    await page.screenshot({
      path: info.outputPath("models-empty-desktop.png"),
      fullPage: true,
    });
    await writeFile(
      info.outputPath("models-empty.aria.yml"),
      await page.locator("main").ariaSnapshot(),
    );

    outcomes.push(
      {
        id: "MOD-CAT-01",
        status: "PASS",
        detail:
          "Verified /settings/local-models?computer=... redirect preserving query params and Settings -> Models nav.",
      },
      {
        id: "MOD-CAT-06",
        status: "PASS",
        detail:
          "Verified 'No computers yet' empty state and link to /settings/computers on zero-Computer tenant.",
      },
    );
  });

  await test.step("MOD-CAT-07 & MOD-WEB-03: Verify Models, Download Source, BYOK, and Voice API contracts", async () => {
    const missingComputer = "comp_missing_models_proof";

    // Local models GET & refresh POST return 404 LOCAL_COMPUTER_NOT_FOUND.
    const getModelsRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-models`,
    );
    expect(getModelsRes.status()).toBe(404);
    expect(await getModelsRes.json()).toMatchObject({
      error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
    });

    const refreshModelsRes = await page.request.post(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-models`,
    );
    expect(refreshModelsRes.status()).toBe(404);
    expect(await refreshModelsRes.json()).toMatchObject({
      error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
    });

    // Invalid action payload is rejected with 400 INVALID_REQUEST before computer dispatch.
    const badActionRes = await page.request.post(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-models/sample-model/actions`,
      { data: { action: "invalid_action_name" } },
    );
    expect(badActionRes.status()).toBe(400);
    expect(await badActionRes.json()).toMatchObject({
      error: { code: "INVALID_REQUEST" },
    });

    // Download source contract: GET/PUT/POST validation and 404 handling.
    const getSourceRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-models/download-source`,
    );
    expect(getSourceRes.status()).toBe(404);
    expect(await getSourceRes.json()).toMatchObject({
      error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
    });

    const badSourcePutRes = await page.request.put(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-models/download-source`,
      { data: { preference: "invalid_mirror" } },
    );
    expect(badSourcePutRes.status()).toBe(400);
    expect(await badSourcePutRes.json()).toMatchObject({
      error: { code: "INVALID_REQUEST" },
    });

    // Model source / BYOK endpoints: unknown computer returns 404, invalid mode returns 400.
    const getModelSourceRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/model-source`,
    );
    expect(getModelSourceRes.status()).toBe(404);
    expect(await getModelSourceRes.json()).toMatchObject({
      error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
    });

    const badModeRes = await page.request.post(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/model-source`,
      { data: { mode: "unsupported_mode" } },
    );
    expect(badModeRes.status()).toBe(400);
    expect(await badModeRes.json()).toMatchObject({
      error: { code: "INVALID_REQUEST" },
    });

    // Voice STT & TTS endpoints obey LINGER_LOCAL_SPEECH gate (503 off vs 404 on).
    const speechRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-speech`,
    );
    const ttsRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/${missingComputer}/local-tts`,
    );
    if (expectLocalSpeechDisabled) {
      expect(speechRes.status()).toBe(503);
      expect(await speechRes.json()).toMatchObject({
        error: { code: "LOCAL_SPEECH_SERVICE_UNAVAILABLE" },
      });
      expect(ttsRes.status()).toBe(503);
      expect(await ttsRes.json()).toMatchObject({
        error: { code: "LOCAL_TTS_SERVICE_UNAVAILABLE" },
      });
    } else {
      expect(speechRes.status()).toBe(404);
      expect(await speechRes.json()).toMatchObject({
        error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
      });
      expect(ttsRes.status()).toBe(404);
      expect(await ttsRes.json()).toMatchObject({
        error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
      });
    }

    outcomes.push(
      {
        id: "MOD-CAT-07",
        status: "PASS",
        detail:
          "Verified missing-Computer error recovery UI and 404/400 API envelopes for local-models, download-source, and model-source.",
      },
      {
        id: "MOD-WEB-03",
        status: "PASS",
        detail: `Verified LINGER_LOCAL_SPEECH=${expectLocalSpeechDisabled ? "off" : "on"} gating on /local-speech and /local-tts.`,
      },
    );
  });

  await test.step("MOD-VOICE-01 & MOD-VOICE-05: Settings Voice Manage modals cross-link to Settings Models", async () => {
    await page.goto(`/t/${tenantId}/settings/voice`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Voice", exact: true }),
    ).toBeVisible();

    const speechSection = page.locator(
      'section[aria-labelledby="voice-speech-model-heading"]',
    );
    await speechSection
      .getByRole("button", { name: "Manage…", exact: true })
      .click();
    const manageSttDialog = page.getByRole("dialog", {
      name: "Manage Speech-to-text models",
    });
    await expect(manageSttDialog).toBeVisible();

    if (expectLocalSpeechDisabled) {
      await expect(
        manageSttDialog.getByRole("link", {
          name: "Open Settings → Models",
          exact: true,
        }),
      ).toHaveCount(0);
      await manageSttDialog
        .getByRole("button", { name: "Done", exact: true })
        .click();
    } else {
      const sttModelsLink = manageSttDialog.getByRole("link", {
        name: "Open Settings → Models",
        exact: true,
      });
      await expect(sttModelsLink).toBeVisible();
      await sttModelsLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/t/${tenantId}/settings/models$`),
      );

      // Return to Settings -> Voice and verify TTS Manage modal cross-link as well.
      await page.goto(`/t/${tenantId}/settings/voice`);
      const ttsSection = page.locator("[data-voice-tts-section]");
      await ttsSection
        .getByRole("button", { name: "Manage…", exact: true })
        .click();
      const manageTtsDialog = page.getByRole("dialog", {
        name: "Manage Text-to-speech models",
      });
      await expect(manageTtsDialog).toBeVisible();
      const ttsModelsLink = manageTtsDialog.getByRole("link", {
        name: "Open Settings → Models",
        exact: true,
      });
      await expect(ttsModelsLink).toBeVisible();
      await ttsModelsLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/t/${tenantId}/settings/models$`),
      );
    }

    outcomes.push(
      {
        id: "MOD-VOICE-01",
        status: "PASS",
        detail: `Verified Voice Manage modal gating when LINGER_LOCAL_SPEECH=${expectLocalSpeechDisabled ? "off" : "on"} (enrolled STT/TTS catalog rows require live Computer).`,
      },
      {
        id: "MOD-VOICE-05",
        status: "PASS",
        detail: expectLocalSpeechDisabled
          ? "Verified Open Settings -> Models cross-links are hidden when local speech is disabled."
          : "Verified both Speech-to-text and Text-to-speech Manage modals link cleanly to /settings/models.",
      },
    );
  });

  await test.step("MOD-WEB-02: Responsive viewport overflow checks (1440x900 and 390x844)", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/t/${tenantId}/settings/models`);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Models & Keys",
        exact: true,
      }),
    ).toBeVisible();
    const desktopMetrics = await assertNoHorizontalOverflow(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/t/${tenantId}/settings/models`);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Models & Keys",
        exact: true,
      }),
    ).toBeVisible();
    const mobileMetrics = await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: info.outputPath("models-empty-mobile.png"),
      fullPage: true,
    });

    outcomes.push({
      id: "MOD-WEB-02",
      status: "PASS",
      detail: `Zero horizontal overflow at desktop (${desktopMetrics.scrollWidth}/${desktopMetrics.innerWidth}) and mobile (${mobileMetrics.scrollWidth}/${mobileMetrics.innerWidth}).`,
    });
  });

  // Only genuine page errors fail the run; tolerate expected 404 console logs from the explicit unknown-computer probe.
  const unexpectedConsoleErrors = consoleErrors.filter(
    (msg) => !msg.includes("404 (Not Found)"),
  );
  expect(pageErrors).toEqual([]);
  expect(unexpectedConsoleErrors).toEqual([]);

  await writeFile(
    info.outputPath("proof.json"),
    JSON.stringify(
      {
        feature: "models-and-setup-web-baseline",
        realTeamHub: true,
        realPostgres: true,
        localSpeechFlag: expectLocalSpeechDisabled ? "off" : "on",
        outcomes,
        verifiedUnreachable: [
          "SETUP-01..SETUP-12 (requires packaged Electron Desktop app and isolated LINGER_HOME; run verify-models-setup-live.mjs)",
          "MOD-CAT-02..05, MOD-DL-01..05, MOD-INT-01..03, MOD-NET-01..05, MOD-LIFE-01..07, MOD-BYOK-01..07, MOD-VOICE-02..04, MOD-VOICE-06, MOD-WEB-01, MOD-WEB-04 (requires online enrolled Local Computer >= 0.75.0 with GPU/Metal and localmodels kit 0.1.0.dev113; run verify-models-setup-live.mjs)",
        ],
      },
      null,
      2,
    ),
  );
});
