import { describe, expect, it } from "vitest";

import type { TeamHubLocalTtsModel } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import zhCatalog from "@/i18n/locales/zh-CN.json";
import { formatMessage } from "@/i18n/messages";

import {
  formatTtsLanguagesSummary,
  formatTtsVoiceLabel,
  groupVoicesByLanguage,
  isRecommendedTtsModel,
  normalizeVoiceLanguageKey,
  resolveTtsPreviewSample,
  ttsModelRequiresGpuVram,
} from "./voice-tts-copy";

const enT: Translate = (message, ...values) =>
  formatMessage(message, "en", undefined, values[0]);
const zhT: Translate = (message, ...values) =>
  formatMessage(message, "zh-CN", zhCatalog, values[0]);

function sampleModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: false,
    default_voice: "zf_001",
    disk_size_bytes: 394_264_576,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "kokoro-v1.1-zh",
    language_count: 2,
    languages: ["zh", "en"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "Kokoro-82M v1.1-zh",
    opt_in_only: false,
    ram_estimate_bytes: 400_000_000,
    sample_rate: 24_000,
    state: "idle",
    streaming: false,
    supports_clone: false,
    voice_count: 103,
    voices: [],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

describe("voice-tts-copy helpers", () => {
  it("detects GPU VRAM requirements and recommended TTS models accurately", () => {
    const cpuModel = sampleModel();
    const gpuModel = sampleModel({
      gpu_supported: true,
      id: "qwen3-tts-0.6b-customvoice",
      name: "Qwen3-TTS 0.6B",
      vram_estimate_bytes: 1_213_328_261,
    });
    const gpuWithoutVram = sampleModel({
      gpu_supported: true,
      id: "zero-vram",
      vram_estimate_bytes: 0,
    });

    expect(ttsModelRequiresGpuVram(cpuModel)).toBe(false);
    expect(ttsModelRequiresGpuVram(gpuModel)).toBe(true);
    expect(ttsModelRequiresGpuVram(gpuWithoutVram)).toBe(false);
    expect(ttsModelRequiresGpuVram(undefined)).toBe(false);

    expect(isRecommendedTtsModel(cpuModel, [gpuModel, cpuModel])).toBe(true);
    expect(isRecommendedTtsModel(gpuModel, [gpuModel, cpuModel])).toBe(false);
  });

  it("matches preview sample language to the selected voice regardless of UI locale", () => {
    const zhFallback = "\u4f60\u597d\uff0cUI \u9ed8\u8ba4\u6587\u672c";
    const enFallback = "Hello from English UI.";

    expect(resolveTtsPreviewSample("en-US", zhFallback)).toBe(
      "Hello! This is a voice preview from Linger Read Aloud.",
    );
    expect(resolveTtsPreviewSample("zh-CN", enFallback)).toContain("Linger");
    expect(resolveTtsPreviewSample("zh-CN", enFallback)).not.toBe(enFallback);
    expect(resolveTtsPreviewSample("ja-JP", enFallback)).toContain("Linger");
    expect(resolveTtsPreviewSample("ja-JP", enFallback)).not.toBe(enFallback);
    expect(resolveTtsPreviewSample("zh-HK", enFallback)).not.toBe(
      resolveTtsPreviewSample("zh-CN", enFallback),
    );
    expect(resolveTtsPreviewSample("auto", enFallback)).toBe(enFallback);
    expect(resolveTtsPreviewSample(undefined, zhFallback)).toBe(zhFallback);
  });

  it("surfaces voice gender, cloned badge, and localized language in formatTtsVoiceLabel", () => {
    const heart = {
      gender: "female",
      id: "af_heart",
      language: "en-US",
      name: "Heart",
    };
    const cloned = {
      gender: "male",
      id: "clone_1",
      is_clone: true,
      language: "zh",
      name: "Studio Host",
    };

    expect(formatTtsVoiceLabel(heart, enT, "en")).toMatch(
      /^Heart · Female · .*English/u,
    );
    expect(formatTtsVoiceLabel(heart, zhT, "zh-CN")).toContain(
      "Heart \u00b7 \u5973\u58f0",
    );
    expect(formatTtsVoiceLabel(cloned, enT, "en")).toContain(
      "Studio Host \u00b7 Male \u00b7 Cloned",
    );
    expect(formatTtsVoiceLabel(cloned, zhT, "zh-CN")).toContain(
      "\u7537\u58f0 \u00b7 \u514b\u9686",
    );
  });

  it("groups voices by language and pins the active UI language at the top", () => {
    const voices = [
      { label: "Amelie", lang: "fr-FR", value: "fr" },
      { label: "Samantha", lang: "en-US", value: "en-us" },
      { label: "Tingting", lang: "zh-CN", value: "zh-cn" },
      { label: "Kyoko", lang: "ja-JP", value: "ja-jp" },
      { label: "Mystery", lang: undefined, value: "other" },
    ];

    const enGroups = groupVoicesByLanguage(voices, "en", "Other languages");
    expect(enGroups[0]?.key).toBe("en");
    expect(enGroups[0]?.isCurrentUiLanguage).toBe(true);
    expect(enGroups.at(-1)?.key).toBe("__other__");

    const zhGroups = groupVoicesByLanguage(voices, "zh-CN", "Other languages");
    expect(zhGroups[0]?.key).toBe("zh");
    expect(zhGroups[0]?.isCurrentUiLanguage).toBe(true);
    expect(zhGroups.at(-1)?.key).toBe("__other__");
  });

  it("normalizes BCP-47 tags and formats language summaries cleanly", () => {
    expect(normalizeVoiceLanguageKey("en_US")).toBe("en");
    expect(normalizeVoiceLanguageKey("zh-HK")).toBe("yue");
    expect(normalizeVoiceLanguageKey("multilingual")).toBeUndefined();

    expect(
      formatTtsLanguagesSummary(
        sampleModel({ language_count: 2, languages: ["zh", "en"] }),
        enT,
      ),
    ).toBe("ZH, EN");
    expect(
      formatTtsLanguagesSummary(
        sampleModel({ language_count: 10, languages: ["zh", "en", "ja"] }),
        enT,
      ),
    ).toBe("10 languages");
  });
});
