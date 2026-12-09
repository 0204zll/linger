import { describe, expect, it } from "vitest";
import { AdaptiveLimit } from "../../../src/agent/runner-gateway/adaptive-limit.js";

describe("AdaptiveLimit", () => {
  describe("fixed concurrency", () => {
    it.each([{ fixed: true }, { pinned: true }])(
      "holds the slot count with %o",
      (policy) => {
        const limit = new AdaptiveLimit({ initial: 4, max: 4, ...policy });
        expect(limit.value).toBe(4);
        expect(limit.canStartProbe(1_000)).toBe(false);
        expect(limit.canStartBatchProbe(1_000, "memory|m|low")).toBe(false);
        expect(limit.startProbe()).toBeUndefined();

        const overload = limit.observe(
          { type: "overload", reason: "rate_limit" },
          { concurrency: { mean: 4, peak: 4 }, saturated: true, now: 2_000 },
        );
        expect(overload.change).toBeUndefined();
        expect(limit.value).toBe(4);

        const latency = limit.observe(
          {
            type: "latency",
            source: "call",
            latencyMs: 4_000,
            endedMsAgo: 0,
            workTokens: 2_000,
          },
          { concurrency: { mean: 1, peak: 1 }, saturated: false, now: 3_000 },
        );
        expect(latency.change).toBeUndefined();
        expect(latency.latency?.perThousand).toBe(2_000);
        expect(limit.value).toBe(4);
      },
    );
  });

  describe("batch_tps strategy", () => {
    const batchKey = "memory|localmodels-byok/demo|low";

    it("never promotes a 1-slot serial server whose trial batch TPS does not improve", () => {
      const limit = new AdaptiveLimit({
        initial: 1,
        max: 4,
        strategy: "batch_tps",
      });
      expect(limit.canStartProbe(1_000)).toBe(false);
      expect(limit.canStartBatchProbe(1_000, batchKey)).toBe(false);

      // Baseline at L=1: 2 calls serialized, 200 output tokens in 2000ms => 100 tok/s.
      const base = limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 2_000,
      });
      expect(base.outcome).toBe("baseline_recorded");
      expect(limit.canStartBatchProbe(2_000, batchKey)).toBe(true);

      // Trial at L=2 on a 1-slot serial server: still takes 2000ms => 100 tok/s (ratio 1.0 < 1.10).
      expect(limit.startProbe()).toBe(2);
      const trial = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 4_000,
      });
      expect(trial.outcome).toBe("failed");
      expect(trial.probeFailure?.probing).toBe(2);
      expect(limit.value).toBe(1);
      expect(limit.ceiling).toBe(2);
      expect(limit.canStartBatchProbe(5_000, batchKey)).toBe(false);
    });

    it("promotes a 2-slot server even when per-call latency slows 1.6x after 2 comparable wins, capped at 4", () => {
      const limit = new AdaptiveLimit({
        initial: 1,
        max: 4,
        strategy: "batch_tps",
      });
      let now = 1_000;

      // Step 1 -> 2: baseline 200 tok / 2000ms = 100 tok/s; trial 1.6x slower per call => 200 tok / 1600ms = 125 tok/s (+25%).
      limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now,
      });
      now += 2_000;
      expect(limit.startProbe()).toBe(2);
      const win1 = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 1_600,
        now,
      });
      expect(win1.outcome).toBe("win_recorded");
      expect(limit.value).toBe(1);

      now += 2_000;
      expect(limit.canStartBatchProbe(now, batchKey)).toBe(true);
      expect(limit.startProbe()).toBe(2);
      const win2 = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 1_600,
        now,
      });
      expect(win2.outcome).toBe("promoted");
      expect(win2.change).toMatchObject({ from: 1, to: 2, reason: "faster" });
      expect(limit.value).toBe(2);

      // Promote 2 -> 3 and 3 -> 4, then cap at 4.
      for (const nextLevel of [3, 4]) {
        now += 2_000;
        limit.observeBatch({
          batchKey,
          concurrency: nextLevel - 1,
          sampleCount: nextLevel,
          totalInputTokens: 500 * nextLevel,
          totalOutputTokens: 100 * nextLevel,
          wallMs: 2_000,
          now,
        });
        for (let win = 0; win < 2; win += 1) {
          now += 2_000;
          expect(limit.startProbe()).toBe(nextLevel);
          limit.observeBatch({
            batchKey,
            concurrency: nextLevel,
            sampleCount: nextLevel,
            totalInputTokens: 500 * nextLevel,
            totalOutputTokens: 100 * nextLevel,
            wallMs: 1_500,
            now,
          });
        }
        expect(limit.value).toBe(nextLevel);
      }
      expect(limit.canStartBatchProbe(now + 1_000, batchKey)).toBe(false);
      expect(limit.startProbe()).toBeUndefined();
    });

    it("clears the stale baseline on an incomparable trial so the next batch refreshes it at L", () => {
      const limit = new AdaptiveLimit({
        initial: 1,
        max: 4,
        strategy: "batch_tps",
      });
      limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 1_000,
      });
      expect(limit.hasBatchBaseline(batchKey)).toBe(true);
      expect(limit.startProbe()).toBe(2);
      // Average output is 500 vs baseline 100 (5x > 2x) -> incomparable.
      const decision = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 1_000,
        wallMs: 2_000,
        now: 3_000,
      });
      expect(decision.outcome).toBe("unknown");
      expect(limit.ceiling).toBeUndefined();
      expect(limit.probing).toBeUndefined();
      expect(limit.value).toBe(1);
      expect(limit.hasBatchBaseline(batchKey)).toBe(false);
      expect(limit.canStartBatchProbe(4_000, batchKey)).toBe(false);

      // Next batch at L=1 refreshes the baseline for the new output scale.
      const refreshed = limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 1_000,
        wallMs: 4_000,
        now: 6_000,
      });
      expect(refreshed.outcome).toBe("baseline_recorded");
      expect(limit.hasBatchBaseline(batchKey)).toBe(true);
      expect(limit.canStartBatchProbe(6_000, batchKey)).toBe(true);
    });

    it("keeps L on rate_limit with probe cooldown and steps down after repeated transient overloads", () => {
      const limit = new AdaptiveLimit({
        initial: 3,
        max: 4,
        strategy: "batch_tps",
      });
      limit.observeBatch({
        batchKey,
        concurrency: 3,
        sampleCount: 4,
        totalInputTokens: 2_000,
        totalOutputTokens: 400,
        wallMs: 2_000,
        now: 1_000,
      });

      // rate_limit does not lower L, aborts an active probe without setting a ceiling,
      // and holds probing off for the overload cooldown window.
      expect(limit.startProbe()).toBe(4);
      const rateLimited = limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 4, peak: 4 }, saturated: false, now: 2_000 },
      );
      expect(rateLimited.change).toBeUndefined();
      expect(rateLimited.probeFailure).toBeUndefined();
      expect(limit.value).toBe(3);
      expect(limit.ceiling).toBeUndefined();
      expect(limit.canStartBatchProbe(30_000, batchKey)).toBe(false);
      expect(limit.canStartBatchProbe(65_000, batchKey)).toBe(true);

      // A single transient overload keeps L; two consecutive transient overloads step down by 1.
      const transient1 = limit.observe(
        { type: "overload", reason: "transient" },
        { concurrency: { mean: 3, peak: 3 }, saturated: true, now: 70_000 },
      );
      expect(transient1.change).toBeUndefined();
      expect(limit.value).toBe(3);

      const transient2 = limit.observe(
        { type: "overload", reason: "transient" },
        { concurrency: { mean: 3, peak: 3 }, saturated: true, now: 75_000 },
      );
      expect(transient2.change).toMatchObject({
        from: 3,
        to: 2,
        reason: "overload",
      });
      expect(limit.value).toBe(2);
    });
  });
});
