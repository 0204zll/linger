import { describe, expect, it } from "vitest";

import { applySteadyDownload, steadyModelDownload } from "./steady-download.js";

const MB = 1024 * 1024;
const TOTAL = 1000 * MB;

describe("steadyModelDownload", () => {
  it("guards smaller-total single-file download payloads from regressing done_bytes", () => {
    const start = steadyModelDownload(null, "downloading", {
      bytes_per_second: 20 * MB,
      done_bytes: 100 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(start?.percent).toBe(10);

    // Single-file download event with higher ratio (15/20 = 75% > 10%) but fewer done bytes (15 MB < 100 MB).
    const singleFile = steadyModelDownload(start, "downloading", {
      bytes_per_second: 15 * MB,
      done_bytes: 15 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: 20 * MB,
    });
    expect(singleFile).toEqual({
      bytesPerSecond: 15 * MB,
      doneBytes: 100 * MB,
      percent: 10,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: false,
    });

    // Next cumulative event advances cleanly without bouncing down from 75%/100% to 12%.
    const next = steadyModelDownload(singleFile, "downloading", {
      bytes_per_second: 25 * MB,
      done_bytes: 120 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(next?.doneBytes).toBe(120 * MB);
    expect(next?.totalBytes).toBe(TOTAL);
    expect(next?.percent).toBe(12);
  });

  it("does not latch a 0-byte huggingface placeholder over a resolved modelscope verify tick", () => {
    const initial = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: 0,
      source: "huggingface",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(initial?.source).toBeUndefined();
    expect(
      applySteadyDownload(
        {
          bytes_per_second: 0,
          done_bytes: 0,
          source: "huggingface",
          step: "download",
          total_bytes: TOTAL,
        },
        initial,
      )?.source,
    ).toBeUndefined();

    // Small first file finishes inside throttle window and emits verify from modelscope.
    const verified = steadyModelDownload(initial, "downloading", {
      bytes_per_second: 0,
      done_bytes: 500 * 1024,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(verified?.source).toBe("modelscope");
    expect(verified?.verifying).toBe(true);

    // Subsequent legacy verify tick flashing default huggingface still holds modelscope.
    const legacyVerify = steadyModelDownload(verified, "downloading", {
      bytes_per_second: 0,
      done_bytes: 500 * 1024,
      source: "huggingface",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(legacyVerify?.source).toBe("modelscope");
  });

  it("handles unknown-total verify as 100% and keeps final verify sticky across hash restarts", () => {
    const unknownVerify = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: 0,
      source: "modelscope",
      step: "verify",
      total_bytes: 0,
    });
    expect(unknownVerify?.percent).toBe(100);
    expect(unknownVerify?.source).toBe("modelscope");

    const finalVerify = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: TOTAL,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    const hashRestart = steadyModelDownload(finalVerify, "downloading", {
      bytes_per_second: 0,
      done_bytes: 8 * MB,
      source: "huggingface",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(hashRestart).toEqual({
      bytesPerSecond: 0,
      doneBytes: TOTAL,
      percent: 100,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: true,
    });
  });
});
