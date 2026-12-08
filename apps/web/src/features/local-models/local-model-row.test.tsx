import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelRow } from "./local-model-row";
import type { LocalModel, LocalModelsView } from "./local-models-queries";
import { modelStatus } from "./local-models-rules";

const MB = 1024 * 1024;
const TOTAL = 1000 * MB;

function makeModel(overrides: Partial<LocalModel> = {}): LocalModel {
  return {
    availability: { downloadable: true },
    context_tokens: 32768,
    description: "Test local model.",
    download_bytes: TOTAL,
    fit: "gpu",
    id: "qwen3-8b:Q4_K_M",
    memory_bytes: 4 * 1024 * MB,
    name: "Qwen3 8B",
    pool: "gpu:0",
    quant: "Q4_K_M",
    recommended: false,
    state: "downloading",
    vision: false,
    ...overrides,
  };
}

function makeView(model: LocalModel): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Studio Mac",
      status: "online",
    },
    models: [{ model, used_by: [] }],
    observed_at: "2026-12-08T10:00:00Z",
    pools: [],
    viewer_is_owner: true,
  };
}

function renderRow(model: LocalModel) {
  const entry = {
    model,
    status: modelStatus(model),
    used_by: [],
  };
  return (
    <ModelRow
      disabled={false}
      entry={entry}
      expanded={false}
      onCancel={vi.fn()}
      onDownload={vi.fn()}
      onLoad={vi.fn()}
      onRemove={vi.fn()}
      onToggle={vi.fn()}
      onUnload={vi.fn()}
      view={makeView(model)}
    />
  );
}

describe("ModelRow download progress", () => {
  it("holds progress monotonic across multi-file verify drops and preserves source", () => {
    const initial = makeModel({
      download: {
        bytes_per_second: 20 * MB,
        done_bytes: 320 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
    });
    const { rerender } = render(renderRow(initial));

    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "32");
    expect(screen.getByText(/Downloading · 32%/u)).toBeVisible();

    // Mid-download verify drops done_bytes to 8 MiB and flashes default huggingface.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 0,
            done_bytes: 8 * MB,
            source: "huggingface",
            step: "verify",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "32");
    expect(screen.getByText("Downloading")).toBeVisible();

    // Next file resumes downloading below high-water mark, then advances past it.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 25 * MB,
            done_bytes: 100 * MB,
            source: "modelscope",
            step: "download",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "32");

    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 25 * MB,
            done_bytes: 640 * MB,
            source: "modelscope",
            step: "download",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "64");

    // Final verify at 100% completes smoothly.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 0,
            done_bytes: TOTAL,
            source: "modelscope",
            step: "verify",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "100");
  });

  it("shows 100% for unknown-total verify and resets high-water state when switching model IDs", () => {
    const first = makeModel({
      download: {
        bytes_per_second: 0,
        done_bytes: 0,
        step: "verify",
        total_bytes: 0,
      },
      id: "model-a",
      name: "Model A",
    });
    const { rerender } = render(renderRow(first));
    expect(
      screen.getByRole("progressbar", { name: "Model A download progress" }),
    ).toHaveAttribute("aria-valuenow", "100");

    // Switching to another variant ID starts cleanly from its own progress.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 10 * MB,
            done_bytes: 100 * MB,
            source: "modelscope",
            step: "download",
            total_bytes: TOTAL,
          },
          id: "model-b",
          name: "Model B",
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Model B download progress" }),
    ).toHaveAttribute("aria-valuenow", "10");
  });
});
