import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { RoomDocumentE2EHarnessClient } from "../../../apps/web/e2e/room-document-e2e-harness-client";

interface VoiceMediaPolicyResponse {
  voice_available: boolean;
  voice_media_supported: boolean;
  active_speech_provider: string;
  speech_provider?: string;
  local_speech_enabled: boolean;
  local_speech_available: boolean;
  local_speech_ready: boolean;
  live_supported?: boolean;
  live_enabled?: boolean;
  soniox_key?: { source: string; can_save: boolean };
  xai_key?: { source: string; can_save: boolean };
}

interface VoiceSettingsResponse {
  speech_provider: string;
  language: string;
  silence_timeout_seconds: number;
  use_gpu: boolean;
  keep_loaded_seconds: number;
  local_computer_id?: string | null;
  local_model_id?: string | null;
  tts_show_read_button?: boolean;
  tts_auto_read_reply?: boolean;
  tts_engine?: string;
  tts_model_id?: string | null;
  tts_voice?: string | null;
  tts_speed?: number;
  tts_volume?: number;
  tts_coexist_policy?: string;
}

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("alice@example.com");
  await page.getByLabel("Password", { exact: true }).fill("teamhub-dev-alice");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/t\/[^/]+\//);
}

test("voice: verify Settings Voice, speech policy/persistence, entry dialogs, and route gates", async ({
  page,
  browser,
  request,
  baseURL,
}, info) => {
  test.setTimeout(150_000);
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));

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
  const roomId = fixture.room_id;
  const expectLocalSpeechDisabled = process.env.LINGER_LOCAL_SPEECH === "off";

  await test.step("Sign in through the user form", async () => {
    await login(page);
  });

  let policy!: VoiceMediaPolicyResponse;
  await test.step("Verify voice-media-policy and voice-settings API contracts", async () => {
    const policyRes = await page.request.get(
      `/v0/tenants/${tenantId}/voice-media-policy`,
    );
    expect(policyRes.ok()).toBe(true);
    policy = (await policyRes.json()) as VoiceMediaPolicyResponse;
    expect(policy.voice_available).toBe(true);
    expect(policy.voice_media_supported).toBe(false);
    expect(policy.active_speech_provider).toBe("none");
    expect(policy.speech_provider).toBe("auto");
    expect(policy.local_speech_enabled).toBe(!expectLocalSpeechDisabled);
    expect(policy.local_speech_available).toBe(false);
    expect(policy.local_speech_ready).toBe(false);
    expect(policy.soniox_key).toEqual({ source: "none", can_save: false });
    expect(policy.xai_key).toEqual({ source: "none", can_save: false });

    const defaultsRes = await page.request.get(
      `/v0/tenants/${tenantId}/voice-settings`,
    );
    expect(defaultsRes.ok()).toBe(true);
    const defaults = (await defaultsRes.json()) as VoiceSettingsResponse;
    expect(defaults).toMatchObject({
      speech_provider: "auto",
      language: "auto",
      silence_timeout_seconds: 0,
      use_gpu: true,
      keep_loaded_seconds: 900,
      tts_show_read_button: true,
      tts_auto_read_reply: false,
      tts_engine: "local",
      tts_speed: 1,
      tts_volume: 100,
      tts_coexist_policy: "yield_to_llm",
    });

    // Reject unknown fields and normalize retired timing fields cleanly.
    const invalidRes = await page.request.put(
      `/v0/tenants/${tenantId}/voice-settings`,
      { data: { unknown_field: true } },
    );
    expect(invalidRes.status()).toBe(400);
    expect(await invalidRes.json()).toMatchObject({
      error: { code: "INVALID_REQUEST" },
    });

    const normalizedRes = await page.request.put(
      `/v0/tenants/${tenantId}/voice-settings`,
      { data: { silence_timeout_seconds: 10, keep_loaded_seconds: 60 } },
    );
    expect(normalizedRes.ok()).toBe(true);
    expect(await normalizedRes.json()).toMatchObject({
      silence_timeout_seconds: 0,
      keep_loaded_seconds: 900,
    });

    // Local-speech endpoint returns 503 when gated off, 404 for unknown Computer when on.
    const localSpeechRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/comp_missing/local-speech`,
    );
    if (expectLocalSpeechDisabled) {
      expect(localSpeechRes.status()).toBe(503);
      expect(await localSpeechRes.json()).toMatchObject({
        error: { code: "LOCAL_SPEECH_SERVICE_UNAVAILABLE" },
      });
    } else {
      expect(localSpeechRes.status()).toBe(404);
      expect(await localSpeechRes.json()).toMatchObject({
        error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
      });
    }

    // Local-TTS endpoint matches the same LINGER_LOCAL_SPEECH gate.
    const localTtsRes = await page.request.get(
      `/v0/tenants/${tenantId}/local-computers/comp_missing/local-tts`,
    );
    if (expectLocalSpeechDisabled) {
      expect(localTtsRes.status()).toBe(503);
      expect(await localTtsRes.json()).toMatchObject({
        error: { code: "LOCAL_TTS_SERVICE_UNAVAILABLE" },
      });
    } else {
      expect(localTtsRes.status()).toBe(404);
      expect(await localTtsRes.json()).toMatchObject({
        error: { code: "LOCAL_COMPUTER_NOT_FOUND" },
      });
    }

    // Without TEAMHUB_SECRET_ENCRYPTION_KEY, saving a provider key returns 503.
    const keyRes = await page.request.put("/v0/voice-provider-keys/soniox", {
      data: { api_key: "test-key-not-stored" },
    });
    expect(keyRes.status()).toBe(503);
    expect(await keyRes.json()).toMatchObject({
      error: { code: "VOICE_KEY_STORAGE_UNAVAILABLE" },
    });

    // Starting a dictation session without any active speech provider returns 503.
    const sessionRes = await page.request.post(
      `/v0/rooms/${roomId}/voice-sessions`,
      { data: { purpose: "chat_dictation" } },
    );
    expect(sessionRes.status()).toBe(503);
    expect(await sessionRes.json()).toMatchObject({
      error: { code: "VOICE_MEDIA_UNAVAILABLE" },
    });
  });

  await test.step("Verify Settings navigation, compatibility redirects, and Settings Voice UI", async () => {
    await page.goto(`/t/${tenantId}/settings/security`);
    await expect(page).toHaveURL(
      new RegExp(`/t/${tenantId}/settings/general$`),
    );

    const settingsNav = page.getByRole("navigation", {
      name: "Settings sections",
    });
    for (const label of [
      "General",
      "Computers",
      "Phones",
      "Models",
      "Voice",
      "Services",
    ]) {
      await expect(
        settingsNav.getByRole("link", { name: label, exact: true }),
      ).toBeVisible();
    }

    await settingsNav.getByRole("link", { name: "Voice", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/t/${tenantId}/settings/voice$`));
    await expect(
      page.getByRole("heading", { level: 1, name: "Voice", exact: true }),
    ).toBeVisible();

    const voiceModeSwitch = page.getByRole("tablist", {
      name: "Voice mode",
      exact: true,
    });
    const cloudPanel = page.locator('[data-voice-source-panel="cloud"]');
    const localPanel = page.locator('[data-voice-source-panel="local"]');

    // Unified Settings Voice replaces separate Voice Mode engine / Manage… / Advanced sections.
    await expect(
      page.getByRole("heading", { name: "Voice Mode engine", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Manage…", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /Advanced & hardware/u }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("slider", { name: "Speed", exact: true }),
    ).toHaveCount(0);

    if (expectLocalSpeechDisabled) {
      await expect(voiceModeSwitch).toHaveCount(0);
    } else {
      await expect(voiceModeSwitch).toBeVisible();
      // With no online local Computer and speech_provider=auto, Cloud starts selected.
      await expect(
        voiceModeSwitch.locator('[data-voice-source="cloud"] [role="tab"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        voiceModeSwitch.locator('[data-voice-source="local"] [role="tab"]'),
      ).toHaveAttribute("aria-selected", "false");
    }

    // Cloud panel exposes inline xAI (Live voice calls) and Soniox (Meeting recording) rows plus Language & Input.
    await expect(cloudPanel).toBeVisible();
    await expect(
      cloudPanel.getByRole("heading", {
        level: 2,
        name: "Live voice calls",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      cloudPanel.getByRole("heading", {
        level: 2,
        name: "Meeting recording",
        exact: true,
      }),
    ).toBeVisible();
    const xaiRow = cloudPanel.locator('[data-voice-provider-key="xai"]');
    const sonioxRow = cloudPanel.locator('[data-voice-provider-key="soniox"]');
    await expect(xaiRow).toBeVisible();
    await expect(sonioxRow).toBeVisible();
    await expect(
      cloudPanel.getByRole("combobox", { name: "Language", exact: true }),
    ).toBeVisible();
    await expect(cloudPanel.getByText("Input", { exact: true })).toBeVisible();

    // Soniox shows the server-not-set subtitle when TEAMHUB_SECRET_ENCRYPTION_KEY is unset.
    await expect(
      sonioxRow.getByText("Not set on this server.", { exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath("settings-voice-cloud.png"),
      fullPage: true,
    });

    // Update Language through the UI.
    const languageSave = page.waitForResponse(
      (res) =>
        res.request().method() === "PUT" &&
        res.url().includes(`/v0/tenants/${tenantId}/voice-settings`) &&
        res.status() === 200,
    );
    await cloudPanel
      .getByRole("combobox", { name: "Language", exact: true })
      .click();
    await page.getByRole("option", { name: "Japanese", exact: true }).click();
    await languageSave;

    if (!expectLocalSpeechDisabled) {
      // Switch to Local mode and verify Listening & Speaking sections without an enrolled Computer.
      const localModeSave = page.waitForResponse(
        (res) =>
          res.request().method() === "PUT" &&
          res.url().includes(`/v0/tenants/${tenantId}/voice-settings`) &&
          res.status() === 200,
      );
      await voiceModeSwitch
        .locator('[data-voice-source="local"] [role="tab"]')
        .click();
      await localModeSave;
      await expect(
        voiceModeSwitch.locator('[data-voice-source="local"] [role="tab"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(localPanel).toBeVisible();
      await expect(
        localPanel.getByRole("heading", {
          level: 2,
          name: "Speech to text",
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        localPanel.getByRole("heading", {
          level: 2,
          name: "Text to speech",
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        localPanel.getByText("No local Computer connected", { exact: true }),
      ).toHaveCount(2);
      await expect(
        localPanel.getByRole("combobox", { name: "Language", exact: true }),
      ).toContainText("Japanese");
      await expect(
        localPanel.getByRole("combobox", { name: "Voice", exact: true }),
      ).toBeVisible();

      const localPolicyRes = await page.request.get(
        `/v0/tenants/${tenantId}/voice-media-policy`,
      );
      expect(localPolicyRes.ok()).toBe(true);
      expect(await localPolicyRes.json()).toMatchObject({
        live_supported: false,
        speech_provider: "local",
      });
    }

    await page.screenshot({
      path: info.outputPath("settings-voice.png"),
      fullPage: true,
    });
    await writeFile(
      info.outputPath("settings-voice.aria.yml"),
      await page.locator("main").ariaSnapshot(),
    );
  });

  await test.step("Confirm persisted Voice settings in a fresh browser context", async () => {
    const context = await browser.newContext({ baseURL });
    try {
      const fresh = await context.newPage();
      await login(fresh);
      await fresh.goto(`/t/${tenantId}/settings/voice`);
      await expect(
        fresh.getByRole("combobox", { name: "Language", exact: true }),
      ).toContainText("Japanese");
      if (expectLocalSpeechDisabled) {
        await expect(
          fresh.getByRole("tablist", { name: "Voice mode", exact: true }),
        ).toHaveCount(0);
        await expect(
          fresh.locator('[data-voice-source-panel="cloud"]'),
        ).toBeVisible();
      } else {
        await expect(
          fresh
            .getByRole("tablist", { name: "Voice mode", exact: true })
            .locator('[data-voice-source="local"] [role="tab"]'),
        ).toHaveAttribute("aria-selected", "true");
        await expect(
          fresh.locator('[data-voice-source-panel="local"]'),
        ).toBeVisible();
      }
      await fresh.screenshot({
        path: info.outputPath("reopened-settings-voice.png"),
        fullPage: true,
      });

      const persistedRes = await fresh.request.get(
        `/v0/tenants/${tenantId}/voice-settings`,
      );
      expect(persistedRes.ok()).toBe(true);
      expect(await persistedRes.json()).toMatchObject({
        language: "ja",
        speech_provider: expectLocalSpeechDisabled ? "auto" : "local",
      });
    } finally {
      await context.close();
    }
  });

  await test.step("Verify Voice provider deep link, Services API keys (Composio only), Phones, Models, and General redirects", async () => {
    if (!expectLocalSpeechDisabled) {
      // Deep-linking to ?provider=soniox while saved mode is Local reveals Cloud temporarily with a switch banner.
      await page.goto(`/t/${tenantId}/settings/voice?provider=soniox`);
      const cloudPanel = page.locator('[data-voice-source-panel="cloud"]');
      await expect(cloudPanel).toBeVisible();
      await expect(
        cloudPanel.getByText(
          "Voice mode is currently set to Local. Switch to Cloud to use Soniox.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        cloudPanel.locator('[data-voice-provider-key="soniox"]'),
      ).toBeVisible();

      // Switch back to Cloud so subsequent Room VoiceKeyDialog checks open immediately without local-computer wait.
      const cloudSwitchSave = page.waitForResponse(
        (res) =>
          res.request().method() === "PUT" &&
          res.url().includes(`/v0/tenants/${tenantId}/voice-settings`) &&
          res.status() === 200,
      );
      await cloudPanel
        .getByRole("button", { name: "Switch to Cloud", exact: true })
        .click();
      await cloudSwitchSave;
    }

    await page.goto(`/t/${tenantId}/settings/services`);
    await expect(page.locator('section[aria-label="API keys"]')).toBeVisible();
    await expect(
      page.locator("p").filter({ hasText: /^Composio/ }),
    ).toBeVisible();
    // Soniox and xAI live under Settings > Voice > Cloud, not Settings > Services.
    await expect(page.locator("p").filter({ hasText: /^Soniox/ })).toHaveCount(
      0,
    );
    await expect(page.locator("p").filter({ hasText: /^xAI/ })).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Voice settings", exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath("settings-account-api-keys.png"),
      fullPage: true,
    });

    // Verify unlocked Phones page and pairing dialog (mobile_enabled: true by default).
    const sessionRes = await page.request.get("/v0/session");
    expect(sessionRes.ok()).toBe(true);
    expect(await sessionRes.json()).toMatchObject({ mobile_enabled: true });
    const phonesRes = await page.request.get("/v0/me/phones");
    expect(phonesRes.status()).toBe(200);
    expect(await phonesRes.json()).toEqual({ items: [] });
    await page.goto(`/t/${tenantId}/settings/phones`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Phones", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Mobile app coming soon" }),
    ).toHaveCount(0);
    await expect(
      page.getByText("No phones yet.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Same Wi-Fi", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Away from Wi-Fi", exact: true }),
    ).toBeVisible();
    const pairPhoneButton = page.getByRole("button", {
      name: "Pair a phone",
      exact: true,
    });
    await expect(pairPhoneButton).toBeEnabled();
    await page.screenshot({
      path: info.outputPath("settings-phones.png"),
      fullPage: true,
    });

    const pairingCodeResPromise = page.waitForResponse(
      (res) =>
        res.url().endsWith("/v0/me/phone-pairings") &&
        res.request().method() === "POST",
    );
    await pairPhoneButton.click();
    const pairingCodeRes = await pairingCodeResPromise;
    expect(pairingCodeRes.status()).toBe(201);
    const pairingCodeBody = (await pairingCodeRes.json()) as {
      lan_urls?: string[];
      pairing_uri?: string;
      relay_url?: string;
    };
    expect(pairingCodeBody.pairing_uri).toMatch(/^linger:\/\/pair\?d=/);
    const pairDialog = page.getByRole("dialog", { name: "Pair a phone" });
    await expect(pairDialog).toBeVisible();
    if (
      pairingCodeBody.relay_url ||
      (pairingCodeBody.lan_urls?.length ?? 0) > 0
    ) {
      await expect(
        pairDialog.getByRole("img", { name: "Pairing code", exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        pairDialog.getByText("This computer cannot accept phones right now.", {
          exact: true,
        }),
      ).toBeVisible();
    }
    await page.screenshot({
      path: info.outputPath("settings-phones-pair-dialog.png"),
    });
    await pairDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(pairDialog).toHaveCount(0);

    // Verify Settings Models and Language redirect aliases load cleanly.
    await page.goto(`/t/${tenantId}/settings/local-models`);
    await expect(page).toHaveURL(new RegExp(`/t/${tenantId}/settings/models$`));
    await page.goto(`/t/${tenantId}/settings/language`);
    await expect(page).toHaveURL(
      new RegExp(`/t/${tenantId}/settings/general$`),
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "General", exact: true }),
    ).toBeVisible();
  });

  await test.step("Verify Room Voice Mode, Meetings, and Pocket Note Dictate entry points open VoiceKeyDialog", async () => {
    await page.goto(`/t/${tenantId}/rooms/${roomId}/chat`);
    await expect(
      page.getByRole("textbox", { name: "Message Room", exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    // 1. Composer Voice Mode button -> VoiceKeyDialog.
    await page
      .getByRole("button", { name: "Start Voice Mode", exact: true })
      .click();
    const voiceDialog = page.getByRole("dialog");
    await expect(voiceDialog).toBeVisible();
    await page.screenshot({ path: info.outputPath("voice-key-dialog.png") });
    await voiceDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(voiceDialog).toHaveCount(0);

    // 2. Sidebar Meetings recording entry -> VoiceKeyDialog.
    await page.getByRole("button", { name: "Meetings", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 3. Today's Pocket Note Dictate button -> VoiceKeyDialog ("Soniox key").
    await page
      .getByRole("button", { name: "Pocket Notes", exact: true })
      .click();
    const pocketNotes = page.getByRole("dialog", { name: "Pocket notes" });
    await expect(pocketNotes).toBeVisible();
    const dictateButton = pocketNotes.getByRole("button", {
      name: "Dictate",
      exact: true,
    });
    await expect(dictateButton).toBeVisible();
    await dictateButton.click();
    const pocketKeyDialog = page.getByRole("dialog", { name: "Soniox key" });
    await expect(pocketKeyDialog).toBeVisible();
    await pocketKeyDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(pocketKeyDialog).toHaveCount(0);
  });

  expect(consoleErrors).toEqual([]);

  await writeFile(
    info.outputPath("proof.json"),
    JSON.stringify(
      {
        feature: "voice-settings-and-entries",
        realTeamHub: true,
        realPostgres: true,
        localSpeechFlag: expectLocalSpeechDisabled ? "off" : "on",
        policy,
        verifiedLive: [
          "GET /v0/tenants/:tenantId/voice-media-policy (including saved speech_provider and local-mode xAI gating)",
          "GET/PUT /v0/tenants/:tenantId/voice-settings (validation, legacy normalization, STT + Text-to-speech defaults, fresh-context Language and Voice mode persistence)",
          "GET /v0/tenants/:tenantId/local-computers/:computerId/local-speech & /local-tts LINGER_LOCAL_SPEECH gating",
          "Settings > Voice unified Cloud / Local layout (Voice mode switch, inline xAI and Soniox expandable rows, ?provider=soniox deep link, Listening & Speaking local panels, Language & Input)",
          "Settings > Services API keys (Composio only, with voice providers scoped to Settings > Voice)",
          "Room composer Start Voice Mode, sidebar Meetings, and Pocket Note Dictate -> VoiceKeyDialog",
          "Settings > Phones unlocked pairing, Same Wi-Fi, and Away from Wi-Fi (Relay and Tailscale) UI (mobile_enabled: true)",
        ],
        verifiedUnreachable: [
          "Local speech model download/load/GPU fallback (requires online enrolled Computer >= 0.68.0 with localmodels >= 0.1.0.dev61)",
          "Local TTS model download/load/synthesis & Room assistant Read aloud playback (requires online enrolled Computer >= 0.73.0 with localmodels tts support and audio playback)",
          "Real live dictation, Grok Live, Meeting Recording audio/transcript, and archive recovery (requires LiveKit server, node-services voice role, real microphone, and local speech sidecar or funded SONIOX_API_KEY / XAI_API_KEY)",
          "Desktop floating Voice Mode frameless capsule & macOS Mic TCC (requires packaged Desktop binary on physical OS)",
        ],
      },
      null,
      2,
    ),
  );
});
