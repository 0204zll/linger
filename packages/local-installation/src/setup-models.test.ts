import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  checkSetupModel,
  isLibraryModel,
  listSetupModels,
  splitLibraryModel,
} from "./setup-models.js";

// Trimmed from `localmodels library status --json` and `stack hardware
// --json` on a simulated 64 GB Mac with a 24 GB GPU share.
const library = {
  schema: "localmodels.library-status/v1",
  host: {
    platform: "darwin",
    arch: "arm64",
    ram_total_bytes: 68719476736,
    ram_available_bytes: 41231686041,
  },
  models: [
    {
      id: "inkling-2-mini:UD-Q4_K_M",
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      download_bytes: 17252349088,
      memory_bytes: 26164568756,
      fit: "unified",
      recommended: true,
      availability: { downloadable: true },
      fits_now: true,
      minimum_memory_bytes: 19847946932,
      publisher: "Thinking Machines",
      family: "other",
      source_url: "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF",
      architecture: "moe",
      parameters: "26.4B",
      active_parameters: "3.4B",
    },
    {
      id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      name: "Inkling 2 Mini (UD-IQ3_XXS)",
      quant: "UD-IQ3_XXS",
      download_bytes: 12305115264,
      memory_bytes: 24005334676,
      fit: "unified",
      availability: { downloadable: true },
      fits_now: true,
      publisher: "Thinking Machines",
      source_url: "https://example.com/inkling-2-mini",
    },
    {
      id: "qwen3.6-35b-a3b:UD-Q4_K_M",
      name: "Qwen3.6 35B-A3B (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      download_bytes: 23566209952,
      memory_bytes: 27105678321,
      fit: "unified",
      availability: { downloadable: true },
      fits_now: false,
      minimum_memory_bytes: 25216865265,
      publisher: "Qwen",
      family: "qwen",
      source_url: "not a url",
    },
    {
      id: "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
      name: "Qwen3.8 Flash Next (GSQ-RCO-IQ2_XS)",
      quant: "GSQ-RCO-IQ2_XS",
      download_bytes: 68933635968,
      memory_bytes: 73749164887,
      fit: "none",
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          need_bytes: 69513662903,
          have_bytes: 23788519008,
        },
      },
      fits_now: false,
      publisher: "Qwen",
    },
    { id: "../escape", name: "Bad", download_bytes: 1 },
  ],
};
const hardware = {
  cards: [
    {
      index: 0,
      llm: [
        {
          id: "inkling-2-mini",
          quant: "UD-Q4_K_M",
          quality: 54,
          decode_tok_s: 63.2,
        },
        {
          id: "inkling-2-mini-iq3xxs",
          quant: "UD-IQ3_XXS",
          quality: 53,
          decode_tok_s: 90,
        },
        // Not benchmarked: the kit scores it 0.
        {
          id: "qwen3.6-35b-a3b",
          quant: "UD-Q4_K_M",
          quality: 0,
          decode_tok_s: 76.9,
        },
      ],
    },
  ],
  picks: [
    { id: "inkling-2-mini", quant: "UD-Q4_K_M", role: "smartest" },
    { id: "inkling-2-mini-iq3xxs", quant: "UD-IQ3_XXS", role: "fastest" },
  ],
};
const answer = (args: string[]) => {
  if (args[0] === "library" && args[1] === "status")
    return { code: 0, stdout: JSON.stringify(library), stderr: "" };
  if (args[0] === "stack" && args[1] === "hardware")
    return { code: 0, stdout: JSON.stringify(hardware), stderr: "" };
  return { code: 2, stdout: "", stderr: "unexpected" };
};

it("validates and splits library ids", () => {
  expect(isLibraryModel("inkling-2-mini:UD-Q4_K_M")).toBe(true);
  expect(isLibraryModel("Qwen3-4B:Q4_K_M")).toBe(true);
  expect(isLibraryModel("sensevoice-small")).toBe(true);
  expect(isLibraryModel("a".repeat(160))).toBe(true);
  expect(isLibraryModel("")).toBe(false);
  expect(isLibraryModel("../x:y")).toBe(false);
  expect(isLibraryModel(":Q4")).toBe(false);
  expect(isLibraryModel("a".repeat(161))).toBe(false);
  expect(isLibraryModel(`a:${"b".repeat(160)}`)).toBe(false);
  expect(splitLibraryModel("qwen3.6-35b-a3b:UD-IQ4_XS")).toEqual({
    id: "qwen3.6-35b-a3b",
    quant: "UD-IQ4_XS",
  });
  expect(splitLibraryModel("Qwen3-Custom")).toEqual({
    id: "Qwen3-Custom",
    quant: "",
  });
  expect(() => splitLibraryModel("--llm")).toThrow();
});

it("lists every catalog model with the kit's estimates and whether it fits", async () => {
  const localmodels = vi.fn(async (_home: string, args: string[]) =>
    answer(args),
  );
  const home = path.resolve("/owned");
  const listing = await listSetupModels(home, {
    localmodels,
    baseDir: "/target/models",
  });
  expect(localmodels).toHaveBeenCalledWith(
    home,
    ["library", "status", "--base-dir", "/target/models", "--json"],
    expect.objectContaining({ bundledPi: null }),
  );
  expect(localmodels).toHaveBeenCalledWith(
    home,
    ["stack", "hardware", "--json"],
    expect.objectContaining({ bundledPi: null }),
  );
  expect(listing.totalMemoryBytes).toBe(68719476736);
  expect(listing.availableMemoryBytes).toBe(41231686041);
  expect(listing.models.map((model) => model.library)).toEqual([
    "inkling-2-mini:UD-Q4_K_M",
    "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
    "qwen3.6-35b-a3b:UD-Q4_K_M",
    "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
  ]);
  expect(listing.models[0]).toEqual({
    library: "inkling-2-mini:UD-Q4_K_M",
    name: "Inkling 2 Mini (UD-Q4_K_M)",
    publisher: "Thinking Machines",
    quant: "UD-Q4_K_M",
    family: "other",
    featured: true,
    sourceOrg: "thinkingmachines",
    fit: "unified",
    quality: 54,
    decodeTokS: 63.2,
    downloadBytes: 17252349088,
    memoryBytes: 26164568756,
    fits: true,
    recommended: true,
    role: "smartest",
  });
  expect(listing.models[1]).toMatchObject({
    name: "Inkling 2 Mini (UD-IQ3_XXS)",
    role: "fastest",
    fits: true,
  });
  // Fits this computer, but not the memory free now.
  expect(listing.models[2]).toMatchObject({
    fits: false,
    needsMemoryBytes: 25216865265,
  });
  expect(listing.models[2]?.tooLarge).toBeUndefined();
  // The family names its icon; only Inkling 2 Mini is the featured one.
  expect(listing.models[2]).toMatchObject({ family: "qwen" });
  expect(listing.models[2]?.featured).toBeUndefined();
  // The Hugging Face organization names a publisher's logo; another host or
  // a malformed address gives none.
  expect(listing.models[1]?.sourceOrg).toBeUndefined();
  expect(listing.models[2]?.sourceOrg).toBeUndefined();
  // Parameter counts stay out: the page doesn't show them.
  expect(listing.models[0]).not.toHaveProperty("parameters");
  // An unscored model keeps its speed but has no quality.
  expect(listing.models[2]?.quality).toBeUndefined();
  expect(listing.models[2]?.decodeTokS).toBe(76.9);
  // Never fits: the memory the kit says it needs.
  expect(listing.models[3]).toMatchObject({
    fits: false,
    tooLarge: true,
    needsMemoryBytes: 69513662903,
  });
});

it("keeps the list empty when the library report fails, and estimates optional", async () => {
  const failing = vi.fn(async () => ({ code: 1, stdout: "", stderr: "no" }));
  expect(await listSetupModels("/owned", { localmodels: failing })).toEqual({
    models: [],
  });
  const noHardware = vi.fn(async (_home: string, args: string[]) =>
    args[0] === "stack" ? { code: 1, stdout: "", stderr: "" } : answer(args),
  );
  const listing = await listSetupModels("/owned", { localmodels: noHardware });
  expect(listing.models[0]?.quality).toBeUndefined();
  expect(listing.models[0]?.role).toBeUndefined();
  expect(listing.models).toHaveLength(4);
});

it("preserves engine, hybrid host RAM, context tokens, and catalog v2 presentation metadata", async () => {
  const v2Library = {
    schema: "localmodels.library-status/v1",
    host: {
      platform: "linux",
      arch: "x86_64",
      ram_total_bytes: 34359738368,
      ram_available_bytes: 25769803776,
    },
    models: [
      {
        id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        display_name: "Inkling 2 Mini",
        group_id: "inkling-2-mini",
        publisher: "Thinking Machines",
        quant: "GSQ-RCO-IQ3_S",
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.20-poly.9 · CUDA",
        engine_display_name: "PolyStrata",
        host_ram_bytes: 1288490188,
        context_tokens: 131072,
        fit: "gpu",
        offload_mode: "hybrid_gpu_ram",
        suitability_rank: 1,
        best_for_host: true,
        best_for_tier: true,
        quant_method: "gsq_rco",
        bits_per_weight: 3.5,
        quant_fidelity: "high_fidelity_compact",
        recommendation_reasons: [
          "best_quality_for_hardware",
          "polystrata_engine",
          "high_fidelity_compact_quant",
          "smaller_footprint",
          "unknown_future_reason",
        ],
        baseline_comparison: {
          reference_quant: "UD-Q4_K_XL",
          download_saved_bytes: 6206228070,
          memory_saved_bytes: 5476083302,
          context_delta_tokens: 0,
        },
        quality_score: 54,
        estimated_tokens_per_second: 96.5,
        download_bytes: 11424613007,
        memory_bytes: 9556302233,
        recommended: true,
        availability: { downloadable: true },
        fits_now: true,
      },
    ],
  };
  const localmodels = vi.fn(async (_home: string, args: string[]) =>
    args[0] === "library"
      ? { code: 0, stdout: JSON.stringify(v2Library), stderr: "" }
      : { code: 1, stdout: "", stderr: "" },
  );
  const listing = await listSetupModels("/owned", { localmodels });
  expect(listing.models).toEqual([
    {
      library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
      displayName: "Inkling 2 Mini",
      groupId: "inkling-2-mini",
      publisher: "Thinking Machines",
      quant: "GSQ-RCO-IQ3_S",
      featured: true,
      engine: "polystrata",
      engineLabel: "PolyStrata 0.2.20-poly.9 · CUDA",
      engineDisplayName: "PolyStrata",
      hostRamBytes: 1288490188,
      contextTokens: 131072,
      fit: "gpu",
      offloadMode: "hybrid_gpu_ram",
      suitabilityRank: 1,
      bestForHost: true,
      bestForTier: true,
      quantMethod: "gsq_rco",
      bitsPerWeight: 3.5,
      quantFidelity: "high_fidelity_compact",
      recommendationReasons: [
        "best_quality_for_hardware",
        "polystrata_engine",
        "high_fidelity_compact_quant",
        "smaller_footprint",
      ],
      baselineComparison: {
        referenceQuant: "UD-Q4_K_XL",
        downloadSavedBytes: 6206228070,
        memorySavedBytes: 5476083302,
        contextDeltaTokens: 0,
      },
      quality: 54,
      decodeTokS: 96.5,
      downloadBytes: 11424613007,
      memoryBytes: 9556302233,
      fits: true,
      recommended: true,
    },
  ]);
});

const plan = (model: object, budget: object) =>
  JSON.stringify({
    schema: "localmodels.stack-plan/v1",
    llm: { model },
    budget,
  });

it("prices a picked model with an offline plan into a temporary file", async () => {
  let out = "";
  const localmodels = vi.fn(async (_home: string, args: string[]) => {
    out = args[args.indexOf("--out") + 1]!;
    await writeFile(
      out,
      plan(
        { id: "qwen3.6-35b-a3b", quant: "UD-IQ4_XS" },
        {
          ram_available_bytes: 58e9,
          ram_needed_bytes: 34e9,
          disk_free_bytes: 1e12,
          disk_needed_bytes: 19.5e9,
          download_bytes: 19.3e9,
        },
      ),
    );
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const check = await checkSetupModel("/owned", "qwen3.6-35b-a3b:UD-IQ4_XS", {
    localmodels,
    shareGpu: false,
    baseDir: "/target/models",
  });
  expect(localmodels.mock.calls[0]?.[1]).toEqual([
    "stack",
    "plan",
    "--llm",
    "qwen3.6-35b-a3b",
    "--decision",
    "none",
    "--defer-services",
    "--offline",
    "--base-dir",
    "/target/models",
    "--out",
    out,
    "--json",
  ]);
  expect(localmodels).toHaveBeenCalledTimes(1);
  expect(check).toEqual({
    library: "qwen3.6-35b-a3b:UD-IQ4_XS",
    fits: true,
    memoryBytes: 34e9,
    ramAvailableBytes: 58e9,
    downloadBytes: 19.3e9,
    diskBytes: 19.5e9,
    diskFreeBytes: 1e12,
  });
  // The plan file does not outlive the check.
  await expect(
    import("node:fs/promises").then((fs) => fs.stat(out)),
  ).rejects.toThrow();
});

it("omits --quant for Strata recipes and pins --quant only when a multi-variant model defaults elsewhere", async () => {
  const strata = vi.fn(async (_home: string, args: string[]) => {
    if (args.includes("--quant")) {
      return {
        code: 2,
        stdout: "",
        stderr:
          "stack: --quant: inkling-2-mini-q3-poly is a Strata recipe; these pin llama.cpp only",
      };
    }
    await writeFile(
      args[args.indexOf("--out") + 1]!,
      plan(
        { id: "inkling-2-mini-q3-poly", quant: "UD-Q3_K_XL" },
        {
          ram_needed_bytes: 16e9,
          disk_needed_bytes: 15e9,
          disk_free_bytes: 1e12,
        },
      ),
    );
    return { code: 0, stdout: "{}", stderr: "" };
  });
  expect(
    await checkSetupModel("/owned", "inkling-2-mini-q3-poly:UD-Q3_K_XL", {
      localmodels: strata,
    }),
  ).toMatchObject({ fits: true, memoryBytes: 16e9 });
  expect(strata).toHaveBeenCalledTimes(1);
  expect(strata.mock.calls[0]?.[1]).not.toContain("--quant");

  // Multi-variant llama.cpp: default returns UD-IQ4_XS, so retry pins --quant UD-Q4_K_M.
  const multiVariant = vi.fn(async (_home: string, args: string[]) => {
    const quantIdx = args.indexOf("--quant");
    const quant = quantIdx >= 0 ? args[quantIdx + 1]! : "UD-IQ4_XS";
    await writeFile(
      args[args.indexOf("--out") + 1]!,
      plan(
        { id: "qwen3.6-35b-a3b", quant },
        { ram_needed_bytes: quant === "UD-Q4_K_M" ? 38e9 : 34e9 },
      ),
    );
    return { code: 0, stdout: "{}", stderr: "" };
  });
  expect(
    await checkSetupModel("/owned", "qwen3.6-35b-a3b:UD-Q4_K_M", {
      localmodels: multiVariant,
    }),
  ).toMatchObject({ fits: true, memoryBytes: 38e9 });
  expect(multiVariant).toHaveBeenCalledTimes(2);
  expect(multiVariant.mock.calls[0]?.[1]).not.toContain("--quant");
  expect(multiVariant.mock.calls[1]?.[1]).toEqual(
    expect.arrayContaining([
      "--llm",
      "qwen3.6-35b-a3b",
      "--quant",
      "UD-Q4_K_M",
    ]),
  );

  // Strata refusal is preserved instead of being overwritten by the --quant guard error.
  const strataMemoryRefused = vi.fn(async (_home: string, args: string[]) => {
    if (args.includes("--quant")) {
      return {
        code: 2,
        stdout: JSON.stringify({
          schema: "localmodels.stack-plan-error/v1",
          event: "error",
          code: "STACK_PLAN_FAILED",
        }),
        stderr:
          "stack: --quant: inkling-2-mini-q3-poly is a Strata recipe; these pin llama.cpp only",
      };
    }
    return {
      code: 2,
      stdout: JSON.stringify({
        schema: "localmodels.stack-plan-error/v1",
        event: "error",
        code: "MEMORY_INSUFFICIENT",
      }),
      stderr: "stack: not enough RAM",
    };
  });
  expect(
    await checkSetupModel("/owned", "inkling-2-mini-q3-poly:UD-Q3_K_XL", {
      localmodels: strataMemoryRefused,
    }),
  ).toEqual({
    library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    fits: false,
    code: "MEMORY_INSUFFICIENT",
  });

  // When the default quant refuses MEMORY_INSUFFICIENT, retrying with --quant
  // can still succeed for a smaller variant.
  const smallerVariantFits = vi.fn(async (_home: string, args: string[]) => {
    if (!args.includes("--quant")) {
      return {
        code: 2,
        stdout: JSON.stringify({
          schema: "localmodels.stack-plan-error/v1",
          event: "error",
          code: "MEMORY_INSUFFICIENT",
        }),
        stderr: "stack: default quant needs more RAM",
      };
    }
    const out = args[args.indexOf("--out") + 1]!;
    await writeFile(
      out,
      plan(
        { id: "qwen3.6-35b-a3b", quant: "UD-IQ3_XXS" },
        {
          ram_needed_bytes: 20e9,
          download_bytes: 16e9,
          disk_needed_bytes: 17e9,
        },
      ),
    );
    return { code: 0, stdout: "{}", stderr: "" };
  });
  expect(
    await checkSetupModel("/owned", "qwen3.6-35b-a3b:UD-IQ3_XXS", {
      localmodels: smallerVariantFits,
    }),
  ).toMatchObject({ fits: true, memoryBytes: 20e9 });
  expect(smallerVariantFits).toHaveBeenCalledTimes(2);
  expect(smallerVariantFits.mock.calls[0]?.[1]).not.toContain("--quant");
  expect(smallerVariantFits.mock.calls[1]?.[1]).toEqual(
    expect.arrayContaining([
      "--llm",
      "qwen3.6-35b-a3b",
      "--quant",
      "UD-IQ3_XXS",
    ]),
  );

  // Non-resource refusals (such as HUB_UNREACHABLE or STACK_PLAN_FAILED) fail
  // immediately without paying a second --quant probe.
  for (const code of ["HUB_UNREACHABLE", "STACK_PLAN_FAILED"] as const) {
    const nonRetryable = vi.fn(async () => ({
      code: 2,
      stdout: JSON.stringify({
        schema: "localmodels.stack-plan-error/v1",
        event: "error",
        code,
      }),
      stderr: `stack: ${code}`,
    }));
    expect(
      await checkSetupModel("/owned", "inkling-2-mini-q3-poly:UD-Q3_K_XL", {
        localmodels: nonRetryable,
      }),
    ).toEqual({
      library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      fits: false,
      code,
    });
    expect(nonRetryable).toHaveBeenCalledTimes(1);
  }

  // Non-empty malformed plan JSON throws instead of being misreported as MODEL_SUBSTITUTED.
  const corruptPlan = vi.fn(async (_home: string, args: string[]) => {
    await writeFile(args[args.indexOf("--out") + 1]!, "{not-json");
    return { code: 0, stdout: "{}", stderr: "" };
  });
  await expect(
    checkSetupModel("/owned", "inkling-2-mini:UD-Q4_K_M", {
      localmodels: corruptPlan,
    }),
  ).rejects.toThrow(SyntaxError);
});

it("reports the kit's refusal, a substituted model and a short disk", async () => {
  const refused = vi.fn(async () => ({
    code: 2,
    stdout: JSON.stringify({
      schema: "localmodels.stack-plan-error/v1",
      event: "error",
      code: "MEMORY_INSUFFICIENT",
    }),
    stderr: "stack: does not fit",
  }));
  expect(
    await checkSetupModel("/owned", "qwen3.6-35b-a3b:UD-Q4_K_M", {
      localmodels: refused,
    }),
  ).toEqual({
    library: "qwen3.6-35b-a3b:UD-Q4_K_M",
    fits: false,
    code: "MEMORY_INSUFFICIENT",
  });
  const writes = (model: object, budget: object) =>
    vi.fn(async (_home: string, args: string[]) => {
      await writeFile(args[args.indexOf("--out") + 1]!, plan(model, budget));
      return { code: 0, stdout: "{}", stderr: "" };
    });
  expect(
    await checkSetupModel("/owned", "inkling-2-mini:UD-Q4_K_M", {
      localmodels: writes({ id: "inkling-2-mini", quant: "UD-IQ3_XXS" }, {}),
    }),
  ).toMatchObject({ fits: false, code: "MODEL_SUBSTITUTED" });
  expect(
    await checkSetupModel("/owned", "inkling-2-mini:UD-Q4_K_M", {
      localmodels: writes(
        { id: "inkling-2-mini", quant: "UD-Q4_K_M" },
        { disk_needed_bytes: 20e9, disk_free_bytes: 5e9 },
      ),
    }),
  ).toMatchObject({ fits: false, code: "DISK_INSUFFICIENT" });
  await expect(checkSetupModel("/owned", "--help:x")).rejects.toThrow(
    "Invalid local model id.",
  );
});

it("propagates known inference engines and labels from library status", async () => {
  const dualMac = {
    schema: "localmodels.library-status/v1",
    host: {
      platform: "darwin",
      arch: "arm64",
      ram_total_bytes: 38654705664,
      ram_available_bytes: 28991029248,
    },
    models: [
      {
        id: "inkling-2-mini:UD-Q4_K_M",
        name: "Inkling 2 Mini (UD-Q4_K_M)",
        quant: "UD-Q4_K_M",
        engine: "llama.cpp",
        engine_label: "llama.cpp b12588 · Metal",
        download_bytes: 17252349088,
        memory_bytes: 26164568756,
        fit: "unified",
        recommended: true,
        availability: { downloadable: true },
        fits_now: true,
        publisher: "Thinking Machines",
      },
      {
        id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
        name: "Inkling 2 Mini (UD-Q4_K_XL)",
        quant: "UD-Q4_K_XL",
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
        download_bytes: 18100000000,
        memory_bytes: 26164568756,
        fit: "unified",
        availability: { downloadable: true },
        fits_now: true,
        publisher: "Thinking Machines",
      },
      {
        id: "future-model:Q4_K_M",
        name: "Future Model (Q4_K_M)",
        quant: "Q4_K_M",
        engine: "unknown-engine",
        engine_label: "Future 1.0",
        download_bytes: 4000000000,
        memory_bytes: 6000000000,
        fit: "unified",
        availability: { downloadable: true },
        fits_now: true,
      },
    ],
  };
  const localmodels = vi.fn(async (_home: string, args: string[]) =>
    args[0] === "library"
      ? { code: 0, stdout: JSON.stringify(dualMac), stderr: "" }
      : { code: 1, stdout: "", stderr: "" },
  );
  const listing = await listSetupModels("/owned", { localmodels });
  expect(listing.models).toEqual([
    expect.objectContaining({
      library: "inkling-2-mini:UD-Q4_K_M",
      engine: "llama.cpp",
      engineLabel: "llama.cpp b12588 · Metal",
    }),
    expect.objectContaining({
      library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      engine: "polystrata",
      engineLabel: "PolyStrata 0.2.20-poly.9 · Metal",
    }),
    expect.objectContaining({
      library: "future-model:Q4_K_M",
      engineLabel: "Future 1.0",
    }),
  ]);
  expect(listing.models[2]).not.toHaveProperty("engine");
});
