import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { RoomDocumentE2EHarnessClient } from "../../../apps/web/e2e/room-document-e2e-harness-client";

interface VoiceMediaPolicyResponse {
  voice_available: boolean;
  voice_media_supported: boolean;
  active_speech_provider: string;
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
      new RegExp(`/t/${tenantId}/settings/account$`),
    );

    const settingsNav = page.getByRole("navigation", {
      name: "Settings sections",
    });
    for (const label of [
      "Account",
      "Computers",
      "Models",
      "Phones",
      "Voice",
      "Language",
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
    await expect(
      page.getByRole("heading", {
        level: 2,
        name: "Speech model",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Microphone", exact: true }),
    ).toBeVisible();
    const speechModelSection = page.locator(
      'section[aria-labelledby="voice-speech-model-heading"]',
    );
    const readAloudSection = page.locator("[data-voice-tts-section]");

    // Unified Speech model list has no Local/Cloud tablist.
    await expect(page.getByRole("tablist")).toHaveCount(0);
    await expect(
      speechModelSection.locator('[data-speech-model="soniox-cloud"]'),
    ).toBeVisible();

    if (expectLocalSpeechDisabled) {
      await expect(
        speechModelSection.getByRole("switch", {
          name: "Use GPU",
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(
        speechModelSection.getByText("No local Computer connected", {
          exact: true,
        }),
      ).toHaveCount(0);
    } else {
      await expect(
        speechModelSection.getByText("No local Computer connected", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        speechModelSection.getByRole("switch", {
          name: "Use GPU",
          exact: true,
        }),
      ).toBeChecked();
    }

    // Read aloud (TTS) section renders below Microphone and respects LINGER_LOCAL_SPEECH.
    await expect(
      readAloudSection.getByRole("heading", {
        level: 2,
        name: "Read aloud",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      readAloudSection.getByRole("switch", {
        name: "Read-aloud button",
        exact: true,
      }),
    ).toBeChecked();
    await expect(
      readAloudSection.getByRole("switch", {
        name: "Auto-read replies",
        exact: true,
      }),
    ).not.toBeChecked();
    await expect(
      readAloudSection.getByRole("combobox", {
        name: "TTS engine",
        exact: true,
      }),
    ).toContainText("Linger local model");
    if (expectLocalSpeechDisabled) {
      await expect(
        readAloudSection.getByText("Local models are not enabled here", {
          exact: true,
        }),
      ).toBeVisible();
    } else {
      await expect(
        readAloudSection.getByText("No local Computer connected", {
          exact: true,
        }),
      ).toBeVisible();
    }
    await page.screenshot({
      path: info.outputPath("settings-voice.png"),
      fullPage: true,
    });
    await writeFile(
      info.outputPath("settings-voice.aria.yml"),
      await page.locator("main").ariaSnapshot(),
    );

    // Update Language, Use GPU (when local speech is enabled), and Auto-read replies through UI.
    const languageSave = page.waitForResponse(
      (res) =>
        res.request().method() === "PUT" &&
        res.url().includes(`/v0/tenants/${tenantId}/voice-settings`) &&
        res.status() === 200,
    );
    await page.getByRole("combobox", { name: "Language", exact: true }).click();
    await page.getByRole("option", { name: "Japanese", exact: true }).click();
    await languageSave;

    if (!expectLocalSpeechDisabled) {
      const gpuSave = page.waitForResponse(
        (res) =>
          res.request().method() === "PUT" &&
          res.url().includes(`/v0/tenants/${tenantId}/voice-settings`) &&
          res.status() === 200,
      );
      await speechModelSection
        .getByRole("switch", { name: "Use GPU", exact: true })
        .click();
      await gpuSave;
      await expect(
        speechModelSection.getByRole("switch", {
          name: "Use GPU",
          exact: true,
        }),
      ).not.toBeChecked();
    }

    const autoReadSave = page.waitForResponse(
      (res) =>
        res.request().method() === "PUT" &&
        res.url().includes(`/v0/tenants/${tenantId}/voice-settings`) &&
        res.status() === 200,
    );
    await readAloudSection
      .getByRole("switch", { name: "Auto-read replies", exact: true })
      .click();
    await autoReadSave;
    await expect(
      readAloudSection.getByRole("switch", {
        name: "Auto-read replies",
        exact: true,
      }),
    ).toBeChecked();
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
      if (!expectLocalSpeechDisabled) {
        await expect(
          fresh.getByRole("switch", { name: "Use GPU", exact: true }),
        ).not.toBeChecked();
      }
      await expect(
        fresh.getByRole("switch", { name: "Auto-read replies", exact: true }),
      ).toBeChecked();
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
        use_gpu: expectLocalSpeechDisabled,
        tts_auto_read_reply: true,
      });
    } finally {
      await context.close();
    }
  });

  await test.step("Verify Settings Account API keys cross-link to ?tab=cloud, plus Phones and Language", async () => {
    await page.goto(`/t/${tenantId}/settings/account`);
    await expect(
      page.getByRole("heading", { level: 2, name: "API keys", exact: true }),
    ).toBeVisible();
    await expect(
      page.locator("p").filter({ hasText: /^Composio/ }),
    ).toBeVisible();
    await expect(
      page.locator("p").filter({ hasText: /^Soniox/ }),
    ).toBeVisible();
    await expect(page.locator("p").filter({ hasText: /^xAI/ })).toBeVisible();
    await page.screenshot({
      path: info.outputPath("settings-account-api-keys.png"),
      fullPage: true,
    });

    await page
      .getByRole("link", { name: "Voice settings", exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/t/${tenantId}/settings/voice\\?tab=cloud$`),
    );
    await expect(
      page
        .locator('[data-speech-model="soniox-cloud"]')
        .getByRole("button", { name: "Soniox Cloud", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByText("TEAMHUB_SECRET_ENCRYPTION_KEY", { exact: false }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath("settings-voice-cloud.png"),
      fullPage: true,
    });

    // Verify Phones gated state (TEAMHUB_MOBILE_ENABLED=false by default).
    const sessionRes = await page.request.get("/v0/session");
    expect(sessionRes.ok()).toBe(true);
    expect(await sessionRes.json()).toMatchObject({ mobile_enabled: false });
    const phonesRes = await page.request.get("/v0/me/phones");
    expect(phonesRes.status()).toBe(503);
    expect(await phonesRes.json()).toMatchObject({
      error: { code: "MOBILE_NOT_AVAILABLE" },
    });
    await page.goto(`/t/${tenantId}/settings/phones`);
    await expect(
      page.getByRole("heading", {
        level: 2,
        name: "Mobile app coming soon",
        exact: true,
      }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath("settings-phones.png"),
      fullPage: true,
    });

    // Verify Settings Models redirect alias and Language page load cleanly.
    await page.goto(`/t/${tenantId}/settings/local-models`);
    await expect(page).toHaveURL(new RegExp(`/t/${tenantId}/settings/models$`));
    await page.goto(`/t/${tenantId}/settings/language`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Language", exact: true }),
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
          "GET /v0/tenants/:tenantId/voice-media-policy",
          "GET/PUT /v0/tenants/:tenantId/voice-settings (validation, legacy normalization, STT + Read aloud defaults, fresh-context persistence)",
          "GET /v0/tenants/:tenantId/local-computers/:computerId/local-speech & /local-tts LINGER_LOCAL_SPEECH gating",
          "Settings > Voice unified Speech model list, ?tab=cloud auto-expand, Language/Use GPU, Microphone, and Read aloud (TTS) sections",
          "Settings > Account > API keys Soniox/xAI rows and Voice settings cross-link",
          "Room composer Start Voice Mode, sidebar Meetings, and Pocket Note Dictate -> VoiceKeyDialog",
          "Settings > Phones gated placeholder (mobile_enabled: false)",
        ],
        verifiedUnreachable: [
          "Local speech model download/load/GPU fallback & Models > Voice tab (requires online enrolled Computer >= 0.68.0 with localmodels >= 0.1.0.dev61)",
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
