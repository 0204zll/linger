import { describe, expect, it } from "vitest";

import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  canOfferSwitchToLocalSpeech,
  isCloudAsrSwitchableFailure,
  switchToLocalSpeechMessage,
  voiceLocalSettingsPath,
} from "./voice-speech-switch";

const cloudPolicyWithLocalAvailable: TeamHubVoiceMediaPolicy = {
  active_speech_provider: "cloud",
  local_speech_available: true,
  local_speech_enabled: true,
  local_speech_ready: false,
  soniox_key: { can_save: true, source: "stored" },
  voice_available: true,
  voice_media_supported: true,
  xai_key: { can_save: true, source: "none" },
};

describe("isCloudAsrSwitchableFailure", () => {
  it.each([
    "asr_balance_exhausted",
    "asr_auth_rejected",
    "asr_permission_denied",
    "asr_connect_timeout",
    "asr_transport_timeout",
    "asr_key_missing",
    "network_timeout",
    "network_dns",
    "network_refused",
    "network_reset",
    "network_tls",
    "network_proxy",
    "network_pipe",
    "asr_http_429",
    "asr_http_503",
    "asr_provider_402",
    "asr_provider_500",
    "runtime_not_ready",
  ])("returns true for cloud ASR failure code %s", (code) => {
    expect(isCloudAsrSwitchableFailure(code)).toBe(true);
  });

  it.each([
    undefined,
    "",
    "local_asr_model_failed",
    "local_asr_model_missing",
    "local_asr_model_sidecar_http_500",
    "local_asr_local_computer_offline",
    "local_asr_unavailable",
    "local_asr_timeout",
    "NotAllowedError",
    "microphone_denied",
    "silent_microphone",
    "media_failed",
    "materialization_failed",
    "empty_recording",
    "transcript_incomplete",
    "transcript_integrity_lost",
    "publisher_absent",
    "runtime_dispatch_unavailable",
    "provider_unavailable",
    "unknown",
  ])("returns false for non-switchable code %s", (code) => {
    expect(isCloudAsrSwitchableFailure(code)).toBe(false);
  });
});

describe("canOfferSwitchToLocalSpeech", () => {
  it("returns true when local speech is enabled, available, cloud is active, and failure is switchable", () => {
    expect(
      canOfferSwitchToLocalSpeech(
        cloudPolicyWithLocalAvailable,
        "asr_balance_exhausted",
      ),
    ).toBe(true);
    expect(
      canOfferSwitchToLocalSpeech(
        { ...cloudPolicyWithLocalAvailable, active_speech_provider: "none" },
        "network_timeout",
      ),
    ).toBe(true);
  });

  it("gates off SaaS deployments where local_speech_enabled is false", () => {
    expect(
      canOfferSwitchToLocalSpeech(
        { ...cloudPolicyWithLocalAvailable, local_speech_enabled: false },
        "asr_balance_exhausted",
      ),
    ).toBe(false);
  });

  it("gates off deployments where no online Computer has local speech available", () => {
    expect(
      canOfferSwitchToLocalSpeech(
        { ...cloudPolicyWithLocalAvailable, local_speech_available: false },
        "asr_balance_exhausted",
      ),
    ).toBe(false);
  });

  it("gates off when local speech is already the active provider", () => {
    expect(
      canOfferSwitchToLocalSpeech(
        { ...cloudPolicyWithLocalAvailable, active_speech_provider: "local" },
        "asr_balance_exhausted",
      ),
    ).toBe(false);
  });

  it("gates off when policy is missing or the error is local/mic/media", () => {
    expect(
      canOfferSwitchToLocalSpeech(undefined, "asr_balance_exhausted"),
    ).toBe(false);
    expect(
      canOfferSwitchToLocalSpeech(
        cloudPolicyWithLocalAvailable,
        "local_asr_model_failed",
      ),
    ).toBe(false);
    expect(
      canOfferSwitchToLocalSpeech(
        cloudPolicyWithLocalAvailable,
        "materialization_failed",
      ),
    ).toBe(false);
  });
});

describe("switchToLocalSpeechMessage and deep link", () => {
  it("distinguishes unready vs already-downloaded local speech copy", () => {
    expect(
      translate(switchToLocalSpeechMessage(cloudPolicyWithLocalAvailable)),
    ).toBe("Switch to Local Speech Model");
    expect(
      translate(
        switchToLocalSpeechMessage({
          ...cloudPolicyWithLocalAvailable,
          local_speech_ready: true,
        }),
      ),
    ).toBe("Switch to Local Speech");
    expect(zhCN.voiceSpeechSwitch.switchToLocalModel).toBe(
      "\u5207\u6362\u5230\u672c\u5730\u8bed\u97f3\u6a21\u578b",
    );
    expect(zhCN.voiceSpeechSwitch.switchToLocal).toBe(
      "\u5207\u6362\u5230\u672c\u5730\u8bed\u97f3",
    );
    expect(voiceLocalSettingsPath("tenant-1")).toBe(
      "/t/tenant-1/settings/voice?tab=local",
    );
  });
});
