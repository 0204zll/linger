import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import type { TeamHubLocalSpeechModel } from "@/features/teamhub/teamhub-types";

import {
  voiceModelCapabilityLabels,
  voiceModelSummary,
} from "./voice-model-choice";
import { visibleLocalSpeechModels } from "./voice-settings-queries";
import {
  applySteadyDownload,
  formatSpeechDownloadPercent,
  formatSpeechSize,
  steadyModelDownload,
} from "./voice-speech-copy";

describe("formatSpeechSize", () => {
  it("floors small byte counts at 1 KB and formats normal KB, MB, and GB sizes", () => {
    expect(formatSpeechSize(0, translate)).toBe("1 KB");
    expect(formatSpeechSize(500, translate)).toBe("1 KB");
    expect(formatSpeechSize(1023 * 1024, translate)).toBe("1,023 KB");
    expect(formatSpeechSize(1023 * 1024 ** 2, translate)).toBe("1,023 MB");
    expect(formatSpeechSize(1.5 * 1024 ** 3, translate)).toBe("1.5 GB");
  });

  it("promotes to the next unit when rounding carries up to 1024", () => {
    expect(formatSpeechSize(1023.5 * 1024, translate)).toBe("1 MB");
    expect(formatSpeechSize(1024 * 1024 - 1, translate)).toBe("1 MB");
    expect(formatSpeechSize(1023.5 * 1024 ** 2, translate)).toBe("1.0 GB");
    expect(formatSpeechSize(1024 ** 3 - 1, translate)).toBe("1.0 GB");
  });
});

describe("steadyModelDownload", () => {
  const MB = 1024 * 1024;
  const TOTAL = 941 * MB;

  it("keeps multi-file progress monotonic without jumping to 100% on intermediate verify or flashing source", () => {
    let steady = steadyModelDownload(null, "downloading", {
      bytes_per_second: 15 * MB,
      done_bytes: 42 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(steady).toEqual({
      bytesPerSecond: 15 * MB,
      doneBytes: 42 * MB,
      percent: 4,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: false,
    });

    // Legacy kit mid-download verify drops to 8 MiB and flashes default huggingface.
    steady = steadyModelDownload(steady, "downloading", {
      bytes_per_second: 0,
      done_bytes: 8 * MB,
      source: "huggingface",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(steady).toEqual({
      bytesPerSecond: 0,
      doneBytes: 42 * MB,
      percent: 4,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: true,
    });
    const verifyView = applySteadyDownload(
      {
        bytes_per_second: 0,
        done_bytes: 8 * MB,
        source: "huggingface",
        step: "verify" as const,
        total_bytes: TOTAL,
      },
      steady,
    );
    expect(formatSpeechDownloadPercent(verifyView)).toBe(4);

    // Next file starts downloading at a lower byte count before catching up:
    // transitions cleanly out of verify while holding 42 MB (4%).
    steady = steadyModelDownload(steady, "downloading", {
      bytes_per_second: 12 * MB,
      done_bytes: 16 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(steady).toEqual({
      bytesPerSecond: 12 * MB,
      doneBytes: 42 * MB,
      percent: 4,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: false,
    });

    // Cumulative progress advances to 216 MB (23%) and retains last speed on 0 B/s ticks.
    steady = steadyModelDownload(steady, "downloading", {
      bytes_per_second: 0,
      done_bytes: 216 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(steady?.doneBytes).toBe(216 * MB);
    expect(steady?.percent).toBe(23);
    expect(steady?.bytesPerSecond).toBe(12 * MB);

    // Final verify at 100% reaches 100% cleanly and clears speed/ETA.
    steady = steadyModelDownload(steady, "downloading", {
      bytes_per_second: 0,
      done_bytes: TOTAL,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(steady).toEqual({
      bytesPerSecond: 0,
      doneBytes: TOTAL,
      percent: 100,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: true,
    });

    // Leaving downloading resets the high-water state for any future download.
    expect(steadyModelDownload(steady, "idle", undefined)).toBeNull();
  });

  it("handles cumulative multi-file verify, unknown-total verify, and post-final-verify restarts", () => {
    expect(formatSpeechDownloadPercent(undefined)).toBe(0);
    expect(
      formatSpeechDownloadPercent({
        bytes_per_second: 0,
        done_bytes: 0,
        step: "download",
        total_bytes: 200 * MB,
      }),
    ).toBe(0);
    expect(
      formatSpeechDownloadPercent({
        bytes_per_second: 10 * MB,
        done_bytes: 50 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: 200 * MB,
      }),
    ).toBe(25);
    // Unknown-total verify still reports 100%.
    expect(
      formatSpeechDownloadPercent({
        bytes_per_second: 0,
        done_bytes: 0,
        step: "verify",
        total_bytes: 0,
      }),
    ).toBe(100);

    // Cumulative multi-file verify holds exact cumulative percent (4%) with no speed/ETA.
    let steady = steadyModelDownload(null, "downloading", {
      bytes_per_second: 15 * MB,
      done_bytes: 42 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    steady = steadyModelDownload(steady, "downloading", {
      bytes_per_second: 0,
      done_bytes: 42 * MB,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(steady?.percent).toBe(4);
    expect(steady?.verifying).toBe(true);
    expect(steady?.bytesPerSecond).toBe(0);

    // Once final verify reaches 100%, a legacy hash-restart download tick stays in verify at 100%.
    let finalVerify = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: TOTAL,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    finalVerify = steadyModelDownload(finalVerify, "downloading", {
      bytes_per_second: 0,
      done_bytes: 8 * MB,
      source: "huggingface",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(finalVerify).toEqual({
      bytesPerSecond: 0,
      doneBytes: TOTAL,
      percent: 100,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: true,
    });
  });
});

describe("visibleLocalSpeechModels & voiceModelCapabilityLabels", () => {
  const MB = 1024 * 1024;
  const base = {
    active: false,
    engine: "sherpa-onnx",
    gpu_supported: false,
    languages: ["en", "zh"],
    license: "Apache-2.0",
    license_url: "https://example.test/license",
    ram_estimate_bytes: 1024 * MB,
    vram_estimate_bytes: 0,
  };

  function speechCatalog(cohereState: TeamHubLocalSpeechModel["state"]) {
    return [
      {
        ...base,
        disk_size_bytes: 941 * MB,
        id: "qwen3-asr-0.6b",
        language_count: 30,
        name: "Qwen3-ASR 0.6B (INT8)",
        quality_rating: "high-multilingual",
        state: "idle",
      },
      {
        ...base,
        disk_size_bytes: 229 * MB,
        id: "sensevoice-small",
        language_count: 5,
        name: "SenseVoice Small (INT8)",
        quality_rating: "fast-cjk",
        state: "absent",
      },
      {
        ...base,
        disk_size_bytes: 459 * MB,
        id: "cohere-transcribe-2.0-nano",
        language_count: 14,
        name: "Cohere Transcribe 2 Nano (ONNX)",
        quality_rating: "high-multilingual",
        state: cohereState,
      },
    ] satisfies TeamHubLocalSpeechModel[];
  }

  it("offers SenseVoice as Tiny and hides an absent Cohere Nano", () => {
    const visible = visibleLocalSpeechModels(speechCatalog("absent"));
    expect(visible.map((model) => model.id)).toEqual([
      "qwen3-asr-0.6b",
      "sensevoice-small",
    ]);

    const labels = voiceModelCapabilityLabels(visible, translate);
    expect(labels.get("qwen3-asr-0.6b")).toBe("Accurate");
    expect(labels.get("sensevoice-small")).toBe("Tiny");
  });

  it.each(["downloading", "failed", "idle", "loading", "loaded"] as const)(
    "keeps a %s Cohere Nano manageable as Legacy after Tiny",
    (state) => {
      const visible = visibleLocalSpeechModels(speechCatalog(state).reverse());
      expect(visible.map((model) => model.id)).toEqual([
        "qwen3-asr-0.6b",
        "sensevoice-small",
        "cohere-transcribe-2.0-nano",
      ]);

      const labels = voiceModelCapabilityLabels(visible, translate);
      expect(labels.get("sensevoice-small")).toBe("Tiny");
      expect(labels.get("cohere-transcribe-2.0-nano")).toBe("Legacy");
    },
  );

  it("does not hide another compact multilingual model by size", () => {
    const models = speechCatalog("absent").map((model) =>
      model.id === "cohere-transcribe-2.0-nano"
        ? { ...model, id: "another-compact-model" }
        : model,
    );
    expect(visibleLocalSpeechModels(models)).toHaveLength(3);
  });

  it("keeps the compact multilingual option on kits without SenseVoice", () => {
    const models = speechCatalog("absent").filter(
      (model) => model.id !== "sensevoice-small",
    );
    const visible = visibleLocalSpeechModels(models);
    const labels = voiceModelCapabilityLabels(visible, translate);
    expect(labels.get("qwen3-asr-0.6b")).toBe("Accurate");
    expect(labels.get("cohere-transcribe-2.0-nano")).toBe("Tiny");
  });

  it("keeps absent fast-cjk models visible on older kits without a compact multilingual replacement", () => {
    const olderKit = speechCatalog("absent").filter(
      (model) => model.id !== "cohere-transcribe-2.0-nano",
    );
    const visible = visibleLocalSpeechModels(olderKit);
    expect(visible.map((model) => model.id)).toEqual([
      "qwen3-asr-0.6b",
      "sensevoice-small",
    ]);

    const labels = voiceModelCapabilityLabels(visible, translate);
    expect(labels.get("qwen3-asr-0.6b")).toBe("Accurate");
    expect(labels.get("sensevoice-small")).toBe("Tiny");
  });
});

describe("voiceModelSummary", () => {
  const MB = 1024 * 1024;

  afterEach(() => {
    resetLanguageForTest();
  });

  it("names up to two known languages with English first and falls back to count otherwise", async () => {
    expect(
      voiceModelSummary(
        {
          disk_size_bytes: 132 * MB,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
        },
        translate,
      ),
    ).toBe("English and Chinese · 132 MB");

    expect(
      voiceModelSummary(
        {
          disk_size_bytes: 64 * MB,
          id: "en-only",
          language_count: 1,
          languages: ["en-US"],
        },
        translate,
      ),
    ).toBe("English · 64 MB");

    expect(
      voiceModelSummary(
        {
          disk_size_bytes: 237 * MB,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en", "ja", "ko", "yue"],
        },
        translate,
      ),
    ).toBe("5 languages · 237 MB");

    // Older backends omitting languages or reporting unknown/mismatched codes fall back to count.
    expect(
      voiceModelSummary(
        {
          disk_size_bytes: 132 * MB,
          id: "legacy",
          language_count: 2,
        },
        translate,
      ),
    ).toBe("2 languages · 132 MB");

    expect(
      voiceModelSummary(
        {
          disk_size_bytes: 132 * MB,
          id: "mismatch",
          language_count: 2,
          languages: ["en"],
        },
        translate,
      ),
    ).toBe("2 languages · 132 MB");

    await setLanguage("zh-CN");
    expect(
      voiceModelSummary(
        {
          disk_size_bytes: 132 * MB,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
        },
        translate,
      ),
    ).toBe(
      `${zhCN.voiceSettings.languagePair
        .replace("{first}", zhCN.voiceSettings.languageEn)
        .replace("{second}", zhCN.voiceSettings.languageZh)} · 132 MB`,
    );
  });
});
