import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

import { ModelRow } from "./local-model-row";
import {
  LocalModelPerformanceSection,
  matchStaticMetricsForModel,
} from "./local-model-performance";
import type { LocalModel, LocalModelsView } from "./local-models-queries";
import type { LocalModelStaticMetrics } from "./local-models-static-metrics-queries";
import type { ModelEntry } from "./local-models-rules";

afterEach(() => {
  resetLanguageForTest();
});

const SAMPLE_MODEL: LocalModel = {
  id: "qwen35-9b",
  name: "Qwen3.5 9B",
  display_name: "Qwen3.5 9B",
  description: "Fast local model",
  quant: "Q4_K_M",
  context_tokens: 32768,
  vision: false,
  download_bytes: 5_400_000_000,
  memory_bytes: 8_375_186_227,
  fit: "gpu",
  recommended: true,
  availability: { downloadable: true },
  pool: "unified",
  state: "loaded",
  pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
  family: "qwen",
  parameters: "9B",
};

const SAMPLE_VIEW: LocalModelsView = {
  computer: {
    computer_id: "computer_1",
    display_name: "Mac Studio",
    status: "online",
  },
  viewer_is_owner: true,
  available: true,
  pools: [],
  models: [{ model: SAMPLE_MODEL, used_by: [] }],
};

const SAMPLE_ENTRY: ModelEntry = {
  model: SAMPLE_MODEL,
  status: "loaded",
  used_by: [],
};

const SAMPLE_AGENT = {
  actor: {
    id: "actor_linger",
    kind: "agent",
    display_name: "Linger",
  },
  agent_management_id: "agent_linger",
  avatar_key: "figure:note_01:DA785A",
  created_by: { id: "actor_owner", kind: "human", display_name: "Owner" },
  runtime: {
    model: "localmodels-lib-qwen35-9b/qwen35-9b",
    placement: {
      type: "local",
      computer_id: "computer_1",
      runtime_type: "pi",
    },
  },
} as unknown as TeamHubTenantAgent;

const SAMPLE_METRICS: LocalModelStaticMetrics = {
  id: "qwen35-9b",
  catalog_id: "qwen35-9b-gsq",
  pi_model: "localmodels-lib-qwen35-9b/qwen35-9b",
  display_name: "Qwen3.5 9B",
  vram_gb: 7.8,
  vram_limit_gb: 11.8,
  vram_pct: 66,
  vram_pool_kind: "metal",
  total_ram_gb: 16,
  sample_count: 14,
  avg_decode_tok_per_sec: 26.4,
  avg_ttft_seconds: 1.2,
  avg_prefill_tok_per_sec: 342.8,
  decode_points: [
    {
      value: 24.1,
      agent_id: null,
      actor_id: null,
      agent_name: null,
    },
    {
      value: 28.7,
      agent_id: "agent_linger",
      actor_id: "actor_linger",
      agent_name: "Linger",
    },
  ],
  ttft_points: [
    { value: 1.4, agent_id: null, actor_id: null },
    { value: 1.0, agent_id: "agent_linger", actor_id: "actor_linger" },
  ],
  prefill_points: [
    { value: 310.0, agent_id: null, actor_id: null },
    {
      value: 375.6,
      agent_id: "agent_linger",
      actor_id: "actor_linger",
    },
  ],
};

describe("LocalModelPerformanceSection", () => {
  it("keeps collapsed ModelRow untouched and mounts 2x2 performance only inside expanded details", () => {
    const noop = () => undefined;
    const { container, rerender } = render(
      <ModelRow
        agents={[SAMPLE_AGENT]}
        disabled={false}
        entry={SAMPLE_ENTRY}
        expanded={false}
        onCancel={noop}
        onDownload={noop}
        onLoad={noop}
        onRemove={noop}
        onToggle={noop}
        onUnload={noop}
        staticMetrics={SAMPLE_METRICS}
        view={SAMPLE_VIEW}
      />,
    );

    // Collapsed row status line keeps only stock status, no average subtitle.
    const statusLine = container.querySelector("[data-status-line]");
    expect(statusLine?.textContent).toBe("Running");
    expect(statusLine?.textContent).not.toContain("tok/s");

    rerender(
      <ModelRow
        agents={[SAMPLE_AGENT]}
        disabled={false}
        entry={SAMPLE_ENTRY}
        expanded={true}
        onCancel={noop}
        onDownload={noop}
        onLoad={noop}
        onRemove={noop}
        onToggle={noop}
        onUnload={noop}
        staticMetrics={SAMPLE_METRICS}
        view={SAMPLE_VIEW}
      />,
    );

    const perfSection = container.querySelector(
      "[data-local-model-performance]",
    );
    expect(perfSection).not.toBeNull();
    // Strictly zero SVG linearGradients and zero Peak/Median sub-captions.
    expect(perfSection?.querySelector("linearGradient")).toBeNull();
    expect(perfSection?.textContent).not.toContain("Peak");
    expect(perfSection?.textContent).not.toContain("Median");
    expect(
      within(perfSection as HTMLElement).queryByText("Performance"),
    ).toBeNull();
    expect(
      within(perfSection as HTMLElement).getByText("Last 14 requests"),
    ).toBeInTheDocument();
    expect(
      within(perfSection as HTMLElement).getByText("26.4"),
    ).toBeInTheDocument();
    expect(
      within(perfSection as HTMLElement).getByText("1.2"),
    ).toBeInTheDocument();
    expect(
      within(perfSection as HTMLElement).getByText("342.8"),
    ).toBeInTheDocument();
    expect(
      within(perfSection as HTMLElement).getByText("7.8"),
    ).toBeInTheDocument();
  });

  it("shows native Agent avatar with initials fallback on attributed sparkline points and pure number on unattributed points", () => {
    const { container } = render(
      <LocalModelPerformanceSection
        agents={[SAMPLE_AGENT]}
        metrics={SAMPLE_METRICS}
      />,
    );

    const sparkWraps = container.querySelectorAll("[data-sparkline-wrap]");
    expect(sparkWraps).toHaveLength(3);
    const decodeWrap = sparkWraps[0] as HTMLElement;
    decodeWrap.getBoundingClientRect = () => ({
      left: 0,
      right: 152,
      width: 152,
      top: 0,
      bottom: 38,
      height: 38,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Hover right edge -> attributed point (agent_linger, 28.7 tok/s)
    fireEvent.pointerMove(decodeWrap, { clientX: 148 });
    const tooltip = decodeWrap.querySelector(
      "[data-sparkline-tooltip]",
    ) as HTMLElement;
    expect(tooltip.getAttribute("data-visible")).toBe("true");
    expect(tooltip.getAttribute("data-has-avatar")).toBe("true");
    expect(tooltip.textContent).toContain("28.7 tok/s");
    const img = tooltip.querySelector("img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("/agent-avatars/note_01.svg");

    // Broken image falls back cleanly to initials tile with no broken <img>.
    fireEvent.error(img);
    expect(tooltip.querySelector("img")).toBeNull();
    expect(
      tooltip.querySelector("[data-spark-avatar-fallback]")?.textContent,
    ).toBe("L");

    // Hover left edge -> unattributed point (agent_id: null, 24.1 tok/s) -> pure number only.
    fireEvent.pointerMove(decodeWrap, { clientX: 4 });
    expect(tooltip.getAttribute("data-has-avatar")).toBeNull();
    expect(tooltip.querySelector("[data-spark-avatar]")).toBeNull();
    expect(tooltip.textContent).toBe("24.1 tok/s");

    fireEvent.pointerLeave(decodeWrap);
    expect(tooltip.getAttribute("data-visible")).toBeNull();
  });

  it("renders VRAM bar with no bottom axis, Metal hover note, warning tone >= 85%, freshly installed VRAM-only state, and full empty state", () => {
    const { container, rerender } = render(
      <LocalModelPerformanceSection metrics={SAMPLE_METRICS} />,
    );

    const vramCell = container.querySelector(
      "[data-performance-vram-cell]",
    ) as HTMLElement;
    // VRAM cell has no Older/Latest or bottom X-axis labels.
    expect(vramCell.querySelector("[data-spark-axis-row]")).toBeNull();
    expect(vramCell.querySelectorAll("[data-vram-tick]")).toHaveLength(3);
    const barFill = vramCell.querySelector(
      "[data-vram-bar-fill]",
    ) as HTMLElement;
    expect(barFill.getAttribute("data-tone")).toBeNull();

    const vramTooltip = vramCell.querySelector(
      "[data-vram-tooltip]",
    ) as HTMLElement;
    expect(vramTooltip.textContent).toContain("7.8 / 11.8 GB GPU");
    expect(vramTooltip.textContent).toContain("66%");
    expect(vramTooltip.textContent).toContain(
      "macOS GPU memory cap out of 16 GB unified memory",
    );

    // Warning tone at >= 85%.
    rerender(
      <LocalModelPerformanceSection
        metrics={{ ...SAMPLE_METRICS, vram_pct: 90, vram_pool_kind: "gpu" }}
      />,
    );
    expect(
      container
        .querySelector("[data-vram-bar-fill]")
        ?.getAttribute("data-tone"),
    ).toBe("warning");
    expect(
      container.querySelector("[data-vram-tooltip]")?.textContent,
    ).toContain("Dedicated GPU VRAM (11.8 GB)");

    // Freshly installed model: sample_count === 0 but VRAM data is available ->
    // keeps the 2x2 grid visible with VRAM bar/value and placeholders for request cells.
    rerender(
      <LocalModelPerformanceSection
        metrics={{
          ...SAMPLE_METRICS,
          sample_count: 0,
          avg_decode_tok_per_sec: null,
          avg_ttft_seconds: null,
          avg_prefill_tok_per_sec: null,
          decode_points: [],
          ttft_points: [],
          prefill_points: [],
        }}
      />,
    );
    expect(screen.queryByText("No recent local requests yet")).toBeNull();
    expect(
      container.querySelector("[data-performance-grid='2x2']"),
    ).not.toBeNull();
    expect(container.querySelectorAll("[data-sparkline-wrap]")).toHaveLength(0);
    expect(
      container.querySelectorAll("[data-sparkline-empty-axis]"),
    ).toHaveLength(3);
    expect(screen.getAllByText("—")).toHaveLength(3);
    expect(
      container.querySelector("[data-performance-vram-bar]"),
    ).not.toBeNull();
    expect(screen.getByText("7.8")).toBeInTheDocument();

    // Truly empty state when neither request history nor VRAM data exists.
    rerender(
      <LocalModelPerformanceSection
        metrics={{
          ...SAMPLE_METRICS,
          sample_count: 0,
          avg_decode_tok_per_sec: null,
          avg_ttft_seconds: null,
          avg_prefill_tok_per_sec: null,
          vram_gb: null,
          vram_limit_gb: null,
          vram_pct: null,
          decode_points: [],
          ttft_points: [],
          prefill_points: [],
        }}
      />,
    );
    expect(
      screen.getByText("No recent local requests yet"),
    ).toBeInTheDocument();
    expect(container.querySelector("[data-performance-grid='2x2']")).toBeNull();
  });

  it("supports zh-CN translations and matches models by pi_model or id", async () => {
    await setLanguage("zh-CN");
    render(<LocalModelPerformanceSection metrics={SAMPLE_METRICS} />);
    expect(
      screen.getByRole("region", { name: "\u6027\u80fd\u8868\u73b0" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("\u6027\u80fd\u8868\u73b0")).toBeNull();
    expect(
      screen.getByText("\u8fd1 14 \u6b21\u8bf7\u6c42"),
    ).toBeInTheDocument();
    expect(screen.getByText("\u751f\u6210\u901f\u5ea6")).toBeInTheDocument();
    expect(screen.getByText("\u9996\u5b57\u54cd\u5e94")).toBeInTheDocument();
    expect(
      screen.getByText("\u4e0a\u4e0b\u6587\u8bfb\u53d6"),
    ).toBeInTheDocument();
    expect(screen.getByText("\u663e\u5b58\u5360\u7528")).toBeInTheDocument();

    const matched = matchStaticMetricsForModel(SAMPLE_MODEL, {
      computer_id: "computer_1",
      viewer_is_owner: true,
      online: true,
      available: true,
      captured_at: "2026-12-22T09:00:00Z",
      models: [SAMPLE_METRICS],
    });
    expect(matched?.id).toBe("qwen35-9b");
  });
});
