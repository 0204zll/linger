import { describe, expect, it, vi } from "vitest";
import {
  createTeamHubSessionCompactUsageReporter,
  hasNonZeroUsageCounts,
  normalizeCompactionResultToRunUsage,
  normalizeCompactionUsageToRunUsage,
  normalizeModelInvokeUsageToRunUsage,
  reportStandaloneUsageTotals,
  sanitizeUsageModel,
  usageProviderForRuntime,
} from "../src/usage-totals.js";

describe("usage-totals helpers", () => {
  it("maps runtimes to TeamHub providers", () => {
    expect(usageProviderForRuntime("codex")).toBe("openai");
    expect(usageProviderForRuntime("claude")).toBe("anthropic");
    expect(usageProviderForRuntime("antigravity")).toBe("antigravity");
    expect(usageProviderForRuntime("pi")).toBe("pi");
  });

  it("normalizes unified and legacy ModelInvoked usage to uncached RunUsage counts", () => {
    expect(
      normalizeModelInvokeUsageToRunUsage("claude", "claude-sonnet-4-6", {
        input_tokens: 550,
        cached_input_tokens: 400,
        cache_write_input_tokens: 50,
        input_includes_cached: true,
        output_tokens: 30,
        reasoning_tokens: 45,
      }),
    ).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      input: 100,
      cache_read: 400,
      cache_write: 50,
      output: 30,
      reasoning: 30,
    });

    // Legacy Daemons omit input_includes_cached and already subtract cache on Claude/Pi.
    expect(
      normalizeModelInvokeUsageToRunUsage("claude", "claude-sonnet-4-6", {
        input_tokens: 150,
        cached_input_tokens: 400,
        output_tokens: 30,
      }),
    ).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      input: 150,
      cache_read: 400,
      cache_write: 0,
      output: 30,
    });
    expect(
      normalizeModelInvokeUsageToRunUsage("pi", "openai/gpt-5", {
        input_tokens: 80,
        cached_input_tokens: 200,
        output_tokens: 20,
      }),
    ).toEqual({
      provider: "pi",
      model: "openai/gpt-5",
      input: 80,
      cache_read: 200,
      cache_write: 0,
      output: 20,
    });

    // Codex and Antigravity have always reported total input tokens even before the flag.
    expect(
      normalizeModelInvokeUsageToRunUsage("codex", "gpt-5", {
        input_tokens: 500,
        cached_input_tokens: 400,
        output_tokens: 20,
      }),
    ).toEqual({
      provider: "openai",
      model: "gpt-5",
      input: 100,
      cache_read: 400,
      cache_write: 0,
      output: 20,
    });
    expect(
      normalizeModelInvokeUsageToRunUsage("antigravity", "<synthetic>", {
        input_tokens: 100,
        cached_input_tokens: 200,
        output_tokens: 10,
      }),
    ).toEqual({
      provider: "antigravity",
      model: "antigravity",
      input: 0,
      cache_read: 200,
      cache_write: 0,
      output: 10,
    });
  });

  it("normalizes multi-model and unsuccessful compaction outcomes without inflating compaction_count", () => {
    expect(
      normalizeCompactionResultToRunUsage("claude", "claude-opus-4-6", {
        outcome: "compacted",
        model: "claude-opus-4-6",
        usageEntries: [
          {
            model: "claude-haiku-4-5",
            input: 40,
            cache_read: 100,
            cache_write: 10,
            output: 20,
          },
          {
            model: "claude-opus-4-6",
            input: 200,
            cache_read: 500,
            cache_write: 30,
            output: 60,
            reasoning: 15,
          },
        ],
      }),
    ).toEqual([
      {
        provider: "anthropic",
        model: "claude-haiku-4-5",
        input: 40,
        cache_read: 100,
        cache_write: 10,
        output: 20,
      },
      {
        provider: "anthropic",
        model: "claude-opus-4-6",
        input: 200,
        cache_read: 500,
        cache_write: 30,
        output: 60,
        reasoning: 15,
        compaction_count: 1,
      },
    ]);

    // When compaction spends tokens only on an auxiliary model, primary gets compaction_count: 1.
    expect(
      normalizeCompactionResultToRunUsage("claude", "claude-opus-4-6", {
        outcome: "compacted",
        model: "claude-opus-4-6",
        usageEntries: [
          {
            model: "claude-haiku-4-5",
            input: 80,
            cache_read: 0,
            cache_write: 0,
            output: 25,
          },
        ],
      }),
    ).toEqual([
      {
        provider: "anthropic",
        model: "claude-haiku-4-5",
        input: 80,
        cache_read: 0,
        cache_write: 0,
        output: 25,
      },
      {
        provider: "anthropic",
        model: "claude-opus-4-6",
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        compaction_count: 1,
      },
    ]);

    // Failed/canceled/nothing_to_compact with tokens emit counts without compaction_count.
    expect(
      normalizeCompactionResultToRunUsage("codex", "gpt-5", {
        outcome: "failed",
        model: "gpt-5",
        usage: { input: 60, cache_read: 10, cache_write: 0, output: 12 },
      }),
    ).toEqual([
      {
        provider: "openai",
        model: "gpt-5",
        input: 60,
        cache_read: 10,
        cache_write: 0,
        output: 12,
      },
    ]);
    expect(
      normalizeCompactionResultToRunUsage("claude", "claude-sonnet-4-6", {
        outcome: "nothing_to_compact",
      }),
    ).toEqual([]);
  });

  it("normalizes compaction usage with compaction_count 1 even when token counts are absent", () => {
    expect(
      normalizeCompactionUsageToRunUsage("codex", "gpt-5", undefined),
    ).toEqual({
      provider: "openai",
      model: "gpt-5",
      input: 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      compaction_count: 1,
    });

    expect(
      normalizeCompactionUsageToRunUsage("pi", undefined, {
        input: 80,
        cache_read: 40,
        cache_write: 10,
        output: 25,
        reasoning: 12,
      }),
    ).toEqual({
      provider: "pi",
      model: "pi",
      input: 80,
      cache_read: 40,
      cache_write: 10,
      output: 25,
      reasoning: 12,
      compaction_count: 1,
    });

    expect(sanitizeUsageModel("  bad model! ", "claude")).toBe("claude");
  });

  it("reports standalone usage fire-and-forget and logs failures cleanly", async () => {
    const logger = { log: vi.fn() };
    const recordUsageTotals = vi.fn(async () => {
      throw new Error("teamhub unreachable");
    });

    reportStandaloneUsageTotals({
      client: { recordUsageTotals },
      logger,
      failureEvent: "runtime.compaction_usage_report_failed",
      runtimeType: "claude",
      entry: normalizeCompactionUsageToRunUsage("claude", "claude-sonnet-4-6"),
    });

    await vi.waitFor(() => expect(logger.log).toHaveBeenCalledTimes(1));
    expect(recordUsageTotals).toHaveBeenCalledWith(
      {
        runtime_type: "claude",
        usage: [
          {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            input: 0,
            cache_read: 0,
            cache_write: 0,
            output: 0,
            compaction_count: 1,
          },
        ],
      },
      expect.any(AbortSignal),
    );
    expect(logger.log).toHaveBeenCalledWith(
      "warn",
      "runtime.compaction_usage_report_failed",
      expect.objectContaining({
        runtime_type: "claude",
        model: "claude-sonnet-4-6",
      }),
    );

    expect(
      hasNonZeroUsageCounts({
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
      }),
    ).toBe(false);
    expect(
      hasNonZeroUsageCounts({
        input: 0,
        cache_read: 1,
        cache_write: 0,
        output: 0,
      }),
    ).toBe(true);
  });

  it("posts SessionCompacted usage through createTeamHubSessionCompactUsageReporter and skips empty non-compacted outcomes", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const logger = { log: vi.fn() };
    const report = createTeamHubSessionCompactUsageReporter({
      baseUrl: "http://teamhub.test",
      serviceToken: "service-token",
      logger,
      fetch,
    });

    // Empty unsuccessful outcomes do not POST.
    report({ runtimeType: "codex", outcome: "nothing_to_compact" });
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();

    // Canceled compaction with spent tokens POSTs without compaction_count.
    report({
      runtimeType: "claude",
      outcome: "canceled",
      model: "claude-sonnet-4-6",
      usage: { input: 20, cache_read: 100, cache_write: 0, output: 10 },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string)).toEqual({
      runtime_type: "claude",
      usage: [
        {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          input: 20,
          cache_read: 100,
          cache_write: 0,
          output: 10,
        },
      ],
    });
  });
});
