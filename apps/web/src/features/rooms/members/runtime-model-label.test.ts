import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { formatRuntimeModel, runtimeModelLabel } from "./runtime-model-label";

afterEach(() => resetLanguageForTest());

describe("runtimeModelLabel", () => {
  it("words TeamHub's stand-in default model by its id", async () => {
    await setLanguage("zh-CN");
    expect(
      runtimeModelLabel(
        { id: "codex-default", label: "Codex default" },
        translate,
      ),
    ).toBe(zhCN.runtimeModel.hostDefault.replace("{app}", "Codex"));
  });

  it("keeps the label a Runtime reported for its own models", async () => {
    await setLanguage("zh-CN");
    expect(
      runtimeModelLabel({ id: "gpt-5.5", label: "GPT-5.5" }, translate),
    ).toBe("GPT-5.5");
  });

  it("shows the label TeamHub sent in English", () => {
    expect(
      runtimeModelLabel(
        { id: "codex-default", label: "Codex's default model" },
        translate,
      ),
    ).toBe("Codex's default model");
  });

  it("splits Default (recommended), Claude aliases, dated snapshots, and multi-provider IDs without collapsing distinct entries", () => {
    const defaultEntry = formatRuntimeModel(
      {
        id: "default",
        is_default: true,
        label: "Default (recommended) · claude-opus-5-5",
      },
      translate,
    );
    const aliasEntry = formatRuntimeModel(
      {
        id: "opus",
        is_default: false,
        label: "Opus · claude-opus-5-5",
      },
      translate,
    );
    const pinnedEntry = formatRuntimeModel(
      {
        id: "claude-opus-5-5",
        is_default: false,
        label: "claude-opus-5-5",
      },
      translate,
    );

    expect(defaultEntry).toEqual({
      isDefault: true,
      isHostDefault: false,
      isLocalSlug: false,
      name: "Claude Opus 5.5",
      quant: undefined,
      quantBadge: undefined,
      rawId: "default",
      subtitle: "claude-opus-5-5",
    });
    expect(aliasEntry).toMatchObject({
      isDefault: false,
      name: "Claude Opus 5.5",
      rawId: "opus",
      subtitle: "opus · claude-opus-5-5",
    });
    expect(pinnedEntry).toMatchObject({
      isDefault: false,
      name: "Claude Opus 5.5",
      rawId: "claude-opus-5-5",
      subtitle: "claude-opus-5-5",
    });

    const febSnapshot = formatRuntimeModel(
      {
        id: "anthropic/claude-sonnet-4-6-20260219",
        label: "anthropic/claude-sonnet-4-6-20260219",
      },
      translate,
    );
    const maySnapshot = formatRuntimeModel(
      {
        id: "anthropic/claude-sonnet-4-6-20260501",
        label: "anthropic/claude-sonnet-4-6-20260501",
      },
      translate,
    );
    const openRouterRoute = formatRuntimeModel(
      {
        id: "openrouter/anthropic/claude-sonnet-4-6-20260219",
        label: "openrouter/anthropic/claude-sonnet-4-6-20260219",
      },
      translate,
    );

    expect(febSnapshot).toMatchObject({
      name: "Claude Sonnet 4.6",
      rawId: "anthropic/claude-sonnet-4-6-20260219",
      subtitle: "anthropic/claude-sonnet-4-6-20260219",
    });
    expect(maySnapshot.subtitle).toBe("anthropic/claude-sonnet-4-6-20260501");
    expect(openRouterRoute.subtitle).toBe(
      "openrouter/anthropic/claude-sonnet-4-6-20260219",
    );
    expect(febSnapshot.subtitle).not.toBe(maySnapshot.subtitle);
    expect(febSnapshot.subtitle).not.toBe(openRouterRoute.subtitle);

    expect(
      formatRuntimeModel(
        {
          id: "google/gemini-4-neon-preview-0612",
          label: "google/gemini-4-neon-preview-0612",
        },
        translate,
      ),
    ).toMatchObject({
      name: "Gemini 4 Neon",
      subtitle: "google/gemini-4-neon-preview-0612",
    });

    expect(
      formatRuntimeModel(
        {
          id: "openai/gpt-5.4-codex-2026-04",
          label: "openai/gpt-5.4-codex-2026-04",
        },
        translate,
      ),
    ).toMatchObject({
      name: "GPT-5.4 Codex",
      subtitle: "openai/gpt-5.4-codex-2026-04",
    });
  });

  it("extracts quantization from both underscore and real daemon hyphen-delimited localmodels-lib Pi IDs", async () => {
    expect(
      formatRuntimeModel(
        {
          id: "localmodels-lib-qwen3-32b-instruct-2507-q4_k_m",
          label: "localmodels-lib-qwen3-32b-instruct-2507-q4_k_m",
        },
        translate,
      ),
    ).toMatchObject({
      isLocalSlug: true,
      name: "Qwen 3 32B",
      quant: "Q4_K_M",
      quantBadge: "Q4",
      subtitle: "Local · Q4_K_M",
    });

    expect(
      formatRuntimeModel(
        {
          id: "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
          label: "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
        },
        translate,
      ),
    ).toMatchObject({
      isLocalSlug: true,
      name: "Qwen 3 4B",
      quant: "Q4_K_M",
      quantBadge: "Q4",
      rawId: "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
      subtitle: "Local · Q4_K_M",
    });

    expect(
      formatRuntimeModel(
        {
          id: "localmodels-lib-inkling-2-mini-ud-q4-k-m/Inkling-2-Mini-UD-Q4_K_M",
          label:
            "localmodels-lib-inkling-2-mini-ud-q4-k-m/Inkling-2-Mini-UD-Q4_K_M",
        },
        translate,
      ),
    ).toMatchObject({
      isLocalSlug: true,
      name: "Inkling 2 Mini",
      quant: "UD-Q4_K_M",
      quantBadge: "Q4",
      rawId:
        "localmodels-lib-inkling-2-mini-ud-q4-k-m/Inkling-2-Mini-UD-Q4_K_M",
      subtitle: "Local · UD-Q4_K_M",
    });

    await setLanguage("zh-CN");
    expect(
      formatRuntimeModel(
        {
          id: "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
          label: "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
        },
        translate,
      ).subtitle,
    ).toBe(`${zhCN.agentRuntime.localModelSource} · Q4_K_M`);
  });
});
