import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  applySteadyDownload,
  formatSpeechDownloadPercent,
  formatSpeechDownloadStats,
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
    expect(formatSpeechDownloadStats(verifyView!, translate)).toBe(
      "Verifying… · ModelScope",
    );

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

  it("omits placeholder source label before the first downloaded bytes arrive", () => {
    expect(
      formatSpeechDownloadStats(
        {
          bytes_per_second: 0,
          done_bytes: 0,
          source: "huggingface",
          step: "download",
          total_bytes: TOTAL,
        },
        translate,
      ),
    ).toBe(
      "Choosing the fastest download source (up to a minute on a slow network)…",
    );
  });
});
