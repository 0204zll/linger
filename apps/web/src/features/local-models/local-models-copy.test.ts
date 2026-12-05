import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  baselineSavingsCopy,
  byokFailureCopy,
  downloadOnlyDetailCopy,
  engineHintCopy,
  memoryInsufficientRefusalCopy,
  memoryLoadShortfallShortCopy,
  modelErrorCopy,
  modelErrorShortCopy,
  modelSourceFailureCopy,
  offloadModeCopy,
  quantDisplayCopy,
  quantFidelityCopy,
  quantMethodHintCopy,
  recommendationStripItems,
  standbyMemoryShortfallCopy,
} from "./local-models-copy";

afterEach(() => {
  resetLanguageForTest();
});

describe("local-models-copy model source failures", () => {
  it("preserves BYOK gateway detail and forwarded BYOK endpoint refusal messages", () => {
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: [{ field: "gateway", reason: "  port 18100 in use  " }],
          message: "The Computer could not configure its local BYOK gateway",
        },
        translate,
      ),
    ).toBe(
      "The computer couldn't configure its BYOK profile: port 18100 in use",
    );
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_AUTH_FAILED",
          message:
            "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
        },
        translate,
      ),
    ).toBe(
      "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
    );
  });

  it("uses localized client copy when refusal message is empty or code is not passthrough", async () => {
    expect(byokFailureCopy("BYOK_AUTH_FAILED", "", translate)).toBe(
      "The endpoint rejected the API key.",
    );
    expect(
      modelSourceFailureCopy(
        {
          code: "MODEL_SOURCE_FAILED",
          message: "raw server text",
        },
        translate,
      ),
    ).toBe("The computer couldn't switch. Try again.");
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_INVALID_CONFIG",
          message: "raw server text",
        },
        translate,
      ),
    ).toBe(
      "The computer can't use this endpoint. An HTTPS endpoint needs an API key; plain HTTP works only on this computer or your local network.",
    );

    await setLanguage("zh-CN");
    expect(byokFailureCopy("BYOK_AUTH_FAILED", "", translate)).toBe(
      zhCN.localModels.sourceByokAuthFailed,
    );
    expect(
      modelSourceFailureCopy(
        {
          code: "MODEL_SOURCE_FAILED",
          message: "raw server text",
        },
        translate,
      ),
    ).toBe(zhCN.localModels.sourceSwitchFailed);
  });

  it("distinguishes BYOK probe timeout wording from model-source switch timeout wording", async () => {
    const switchTimeout = modelSourceFailureCopy(
      {
        code: "MODEL_SOURCE_UNCONFIRMED",
        message: "The Computer did not answer in time",
      },
      translate,
    );
    const probeTimeout = byokFailureCopy(
      "MODEL_SOURCE_UNCONFIRMED",
      "The Computer did not answer in time",
      translate,
    );

    expect(switchTimeout).toBe(
      "The computer didn't answer in time. It may still be switching; check again in a minute.",
    );
    expect(probeTimeout).toBe(
      "The computer didn't answer in time while checking the endpoint. Try again.",
    );
    expect(probeTimeout).not.toContain("switching");

    await setLanguage("zh-CN");
    expect(
      modelSourceFailureCopy({ code: "MODEL_SOURCE_UNCONFIRMED" }, translate),
    ).toBe(zhCN.localModels.sourceUnconfirmed);
    expect(byokFailureCopy("MODEL_SOURCE_UNCONFIRMED", "", translate)).toBe(
      zhCN.localModels.sourceByokProbeUnconfirmed,
    );
  });

  it("uses Apple Silicon unified-memory engine hints on darwin and keeps hybrid hints on discrete GPUs", async () => {
    expect(engineHintCopy("polystrata", "unified", translate)).toBe(
      "Apple Silicon Metal acceleration",
    );
    expect(engineHintCopy("strata", "unified", translate)).toBe(
      "Apple Silicon Metal scheduling",
    );
    expect(engineHintCopy("polystrata", "none", translate, "darwin")).toBe(
      "Apple Silicon Metal acceleration",
    );
    expect(engineHintCopy("strata", "none", translate, "darwin")).toBe(
      "Apple Silicon Metal scheduling",
    );
    expect(engineHintCopy("polystrata", "none", translate, "linux")).toBe(
      "Hybrid GPU + RAM expert offload",
    );
    expect(engineHintCopy("polystrata", "gpu", translate, "windows")).toBe(
      "Hybrid GPU + RAM expert offload",
    );

    await setLanguage("zh-CN");
    expect(engineHintCopy("polystrata", "unified", translate)).toBe(
      zhCN.localModels.engineHintPolystrataUnified,
    );
    expect(engineHintCopy("strata", "unified", translate)).toBe(
      zhCN.localModels.engineHintStrataUnified,
    );
  });
});

describe("local-models-copy catalog v2 presentation helpers", () => {
  it("words quant_fidelity tiers accurately in English and Simplified Chinese without hardcoding near-lossless", async () => {
    expect(quantFidelityCopy("high_fidelity_compact", translate)).toBe(
      "High-fidelity compact",
    );
    expect(quantFidelityCopy("near_lossless", translate)).toBe("Near-lossless");
    expect(quantFidelityCopy("balanced", translate)).toBe("Balanced");
    expect(quantFidelityCopy("compact", translate)).toBe("Compact");
    expect(quantFidelityCopy("ultra_compact", translate)).toBe("Ultra-compact");
    expect(quantFidelityCopy(undefined, translate)).toBeUndefined();

    expect(
      quantDisplayCopy(
        { quant: "GSQ-RCO-IQ3_S", quant_fidelity: "high_fidelity_compact" },
        translate,
      ),
    ).toBe("High-fidelity compact · GSQ-RCO-IQ3_S");
    expect(
      quantMethodHintCopy(
        { quant_fidelity: "high_fidelity_compact", quant_method: "gsq_rco" },
        translate,
      ),
    ).not.toContain("near-lossless");
    expect(
      quantMethodHintCopy(
        { quant_fidelity: "near_lossless", quant_method: "gsq_rco" },
        translate,
      ),
    ).toContain("near-lossless");

    await setLanguage("zh-CN");
    expect(
      quantDisplayCopy(
        { quant: "GSQ-RCO-IQ3_S", quant_fidelity: "high_fidelity_compact" },
        translate,
      ),
    ).toBe(
      zhCN.localModels.quantFidelityWithQuant
        .replace(
          "{fidelity}",
          zhCN.localModels.quantFidelityHighFidelityCompact,
        )
        .replace("{quant}", "GSQ-RCO-IQ3_S"),
    );
  });

  it("formats baseline savings, offload modes with slots, and recommendation strips", async () => {
    const gb = (n: number) => Math.round(n * 1024 ** 3);
    expect(
      baselineSavingsCopy(
        {
          baseline_comparison: {
            context_delta_tokens: 0,
            download_saved_bytes: gb(5.8),
            memory_saved_bytes: gb(5.1),
            reference_quant: "UD-Q4_K_XL",
          },
          offload_mode: "gpu_resident",
        },
        translate,
      ),
    ).toBe("Saves 5.8 GB download · 5.1 GB VRAM vs UD-Q4_K_XL");

    expect(
      baselineSavingsCopy(
        {
          baseline_comparison: {
            context_delta_tokens: 0,
            download_saved_bytes: gb(4.2),
            memory_saved_bytes: gb(3.6),
            reference_quant: "UD-Q4_K_M",
          },
          offload_mode: "unified",
        },
        translate,
      ),
    ).toBe("Saves 4.2 GB download · 3.6 GB memory vs UD-Q4_K_M");

    expect(
      offloadModeCopy(
        { concurrency: 2, offload_mode: "gpu_resident" },
        translate,
      ),
    ).toBe("Full GPU · 2 slots");
    expect(
      offloadModeCopy(
        { concurrency: 1, offload_mode: "hybrid_gpu_ram" },
        translate,
      ),
    ).toBe("Hybrid GPU + RAM · 1 slot");

    expect(
      recommendationStripItems(
        {
          best_for_host: true,
          quant_fidelity: "high_fidelity_compact",
          recommendation_reasons: [
            "polystrata_engine",
            "high_fidelity_compact_quant",
            "smaller_footprint",
            "prefix_cache",
          ],
        },
        translate,
      ),
    ).toEqual([
      "Best for this computer",
      "High-fidelity compact",
      "PolyStrata acceleration",
      "Smaller download",
    ]);

    await setLanguage("zh-CN");
    expect(
      baselineSavingsCopy(
        {
          baseline_comparison: {
            context_delta_tokens: 0,
            download_saved_bytes: gb(5.8),
            memory_saved_bytes: gb(5.1),
            reference_quant: "UD-Q4_K_XL",
          },
          offload_mode: "gpu_resident",
        },
        translate,
      ),
    ).toBe(
      zhCN.localModels.baselineSavingsVram
        .replace("{download}", "5.8 GB")
        .replace("{memory}", "5.1 GB")
        .replace("{reference}", "UD-Q4_K_XL"),
    );
  });

  it("words download-only, standby shortfall, and memory refusal messages in English and Simplified Chinese", async () => {
    const gb = (n: number) => Math.round(n * 1024 ** 3);
    const vramModel = {
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT" as const,
          have_bytes: gb(8),
          memory_kind: "vram" as const,
          need_bytes: gb(21.4),
        },
      },
      memory_bytes: gb(21.4),
    };
    const ramModel = {
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT" as const,
          have_bytes: gb(16),
          memory_kind: "ram" as const,
          need_bytes: gb(32),
        },
      },
      memory_bytes: gb(32),
    };
    const reasonlessModel = {
      availability: { downloadable: true },
      memory_bytes: gb(24),
    };

    expect(memoryLoadShortfallShortCopy(vramModel, translate)).toBe(
      "Needs 21.4 GB VRAM to load",
    );
    expect(memoryLoadShortfallShortCopy(ramModel, translate)).toBe(
      "Needs 32 GB RAM to load",
    );
    expect(memoryLoadShortfallShortCopy(reasonlessModel, translate)).toBe(
      "Needs 24 GB memory to load",
    );
    expect(downloadOnlyDetailCopy(vramModel, translate)).toBe(
      "Not enough GPU memory (VRAM) right now (needs 21.4 GB, 8 GB available). Downloads to standby — free VRAM to load it later.",
    );
    expect(downloadOnlyDetailCopy(ramModel, translate)).toBe(
      "Not enough system memory (RAM) right now (needs 32 GB, 16 GB available). Downloads to standby — free memory to load it later.",
    );
    expect(downloadOnlyDetailCopy(reasonlessModel, translate)).toBe(
      "Needs 24 GB of memory to load. Downloads to standby — free memory to load it later.",
    );
    expect(standbyMemoryShortfallCopy(vramModel, translate)).toBe(
      "Downloaded and waiting in standby — needs 21.4 GB of GPU memory (VRAM), 8 GB available. Free VRAM, then click Load.",
    );
    expect(standbyMemoryShortfallCopy(reasonlessModel, translate)).toBe(
      "Downloaded and waiting in standby — needs 24 GB of memory to load. Free memory, then click Load.",
    );
    expect(
      memoryInsufficientRefusalCopy(
        { freeBytes: gb(8), needBytes: gb(18.6), shortfallBytes: gb(10.6) },
        translate,
      ),
    ).toBe(
      "Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
    );
    expect(memoryInsufficientRefusalCopy(undefined, translate)).toBe(
      "The computer doesn't have enough memory for this model.",
    );
    expect(
      modelErrorShortCopy(
        {
          code: "MEMORY_INSUFFICIENT",
          free_bytes: gb(8),
          need_bytes: gb(18.6),
          shortfall_bytes: gb(10.6),
        },
        translate,
      ),
    ).toBe("needs 10.6 GB more free memory");
    expect(
      modelErrorCopy(
        {
          code: "MEMORY_INSUFFICIENT",
          free_bytes: gb(8),
          need_bytes: gb(18.6),
          shortfall_bytes: gb(10.6),
        },
        translate,
      ),
    ).toBe(
      "Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
    );
    expect(modelErrorCopy({ code: "MEMORY_INSUFFICIENT" }, translate)).toBe(
      "The computer doesn't have enough memory for it.",
    );

    await setLanguage("zh-CN");
    expect(memoryLoadShortfallShortCopy(vramModel, translate)).toBe(
      zhCN.localModels.shortLoadNeedsVramSize.replace("{need}", "21.4 GB"),
    );
    expect(downloadOnlyDetailCopy(vramModel, translate)).toBe(
      zhCN.localModels.downloadOnlyVramSizes
        .replace("{need}", "21.4 GB")
        .replace("{have}", "8 GB"),
    );
    expect(standbyMemoryShortfallCopy(vramModel, translate)).toBe(
      zhCN.localModels.standbyShortfallVramSizes
        .replace("{need}", "21.4 GB")
        .replace("{have}", "8 GB"),
    );
  });
});
