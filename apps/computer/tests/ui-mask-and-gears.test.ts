import { expect, it } from "vitest";

type Handler = (...args: unknown[]) => unknown;

interface MaskEdit {
  type: string;
  targetId: string;
  replacement: {
    content: Array<{ type: string; text: string }>;
  };
}

interface MaskTurnEndResult {
  entries: MaskEdit[];
}

interface SyntheticCompaction {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
}

interface PiMcpExports {
  THINKING_GEAR_PLANNING_TOKENS: number;
  THINKING_GEAR_REACTION_TOKENS: number;
  buildUiObservationMaskStub: (entry: Record<string, unknown>) => string;
  buildZeroLlmUiCompaction: (
    event: unknown,
    ctx: unknown,
    opts?: Record<string, unknown>,
  ) => SyntheticCompaction | undefined;
  registerThinkingBudgetGears: (
    pi: unknown,
    opts?: Record<string, unknown>,
  ) => boolean;
  registerUiObservationMasking: (
    pi: unknown,
    opts?: Record<string, unknown>,
  ) => boolean;
}

async function loadPiMcp(): Promise<PiMcpExports> {
  const url = new URL("../tools/pi-mcp.mjs", import.meta.url).href;
  return (await import(url)) as PiMcpExports;
}

it("masks historical ui_exec observations at watermark while preserving latest, unknown receipts, and zero-LLM synthetic compaction", async () => {
  const {
    buildUiObservationMaskStub,
    buildZeroLlmUiCompaction,
    registerUiObservationMasking,
  } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 4000 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);

  const bigObs = (idx: number, extra: Record<string, unknown> = {}) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(4000) },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
          ...extra,
        }),
      },
    ],
  });

  const obs1 = bigObs(1, {
    app_hint:
      "Finder (com.apple.finder): use await v.openItem(nameOrIdx) instead of Return.",
  });
  const obsUnknown = bigObs(2, {
    receipts: [{ server: "computer", method: "click", status: "unknown" }],
  });
  const obs3 = bigObs(3, {
    ui_state_ledger: "<ui_state_ledger>\nmemo.total=5192\n</ui_state_ledger>",
  });

  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  const res = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 15000, output: 100 } },
      toolResults: [obs3],
      toolResultEntryIds: ["e3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obsUnknown },
            messages: [obsUnknown],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
        ],
        contextMessages: [obs1, obsUnknown, obs3],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 16500 }),
    },
  ) as MaskTurnEndResult | undefined;

  // Only e1 should be masked; e2 has unknown receipt and e3 is current turn.
  expect(res?.entries.length).toBe(1);
  const firstEdit = res?.entries[0];
  expect(firstEdit?.targetId).toBe("e1");
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "ui_exec obs #1 masked",
  );
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );

  // Single-slot CacheWarmer (max_tokens: 1) is suppressed right after masking epoch transition.
  const beforeReq = handlers.get("before_provider_request")?.[0];
  expect(beforeReq).toBeTypeOf("function");
  expect(beforeReq!({ payload: { max_tokens: 1 } })).toEqual({ cancel: true });
  expect(beforeReq!({ payload: { max_tokens: 1 } })).toBeUndefined();

  // Dual-hook zero-LLM compaction produces deterministic summary preserving state ledger.
  const synthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        messagesToSummarize: [obs1, obs3],
        firstKeptEntryId: "e3",
        tokensBefore: 18500,
      },
    },
    {},
    { enabled: true },
  );
  expect(synthetic).toBeDefined();
  expect(synthetic!.summary).toContain("Zero-LLM UI observation compaction");
  expect(synthetic!.summary).toContain("<ui_state_ledger>");
  expect(synthetic!.summary).toContain("memo.total=5192");
  expect(synthetic!.summary).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );
  expect(synthetic!.firstKeptEntryId).toBe("e3");

  // Rollback (enabled: false) disables both masking and zero-LLM synthetic compaction.
  expect(registerUiObservationMasking(pi, { enabled: false })).toBe(false);
  expect(
    buildZeroLlmUiCompaction(
      { reason: "threshold", preparation: { messagesToSummarize: [obs1] } },
      {},
      { enabled: false },
    ),
  ).toBeUndefined();

  const stub = buildUiObservationMaskStub({
    seq: 1,
    charLen: 4200,
    imageCount: 1,
    isError: false,
    receipts: ["computer.click:confirmed"],
    generation: 2,
    summaryParsed: true,
  });
  expect(stub).toContain("computer.click:confirmed");
});

it("applies dual-gear thinking budgets only on local reasoning backends without touching max_tokens or templates", async () => {
  const {
    THINKING_GEAR_PLANNING_TOKENS,
    THINKING_GEAR_REACTION_TOKENS,
    registerThinkingBudgetGears,
  } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  expect(registerThinkingBudgetGears(pi, { enabled: true })).toBe(true);

  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };

  const localCtx = {
    model: {
      provider: "localmodels-lib-inkling",
      id: "inkling-2-mini",
      reasoning: true,
    },
  };
  const cloudCtx = {
    model: { provider: "openai", id: "gpt-6.2-sol", reasoning: true },
  };

  // Cloud models are untouched.
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      cloudCtx,
    ),
  ).toBeUndefined();

  // Turn 0 uses planning gear (512) without touching max_tokens.
  const turn0 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096, messages: [] } },
    localCtx,
  ) as { payload: Record<string, unknown> };
  expect(turn0.payload.reasoning_budget).toBe(THINKING_GEAR_PLANNING_TOKENS);
  expect(turn0.payload.max_tokens).toBe(4096);
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // After a clean ui_exec result, shifts down to reaction gear (96).
  emit("tool_result", {
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: "window_id=1 ok" },
      { type: "text", text: JSON.stringify({ generation: 1, receipts: [] }) },
    ],
  });
  const turn1 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx,
  ) as { payload: Record<string, unknown> };
  expect(turn1.payload.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  expect(turn1.payload.max_tokens).toBe(4096);
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // After a bot_wall / error result, shifts back up to planning gear (512).
  emit("tool_result", {
    toolName: "mcp__computer__ui_exec",
    isError: true,
    content: [{ type: "text", text: "COMPUTER_BOT_WALL detected" }],
  });
  const turn2 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx,
  ) as { payload: Record<string, unknown> };
  expect(turn2.payload.reasoning_budget).toBe(THINKING_GEAR_PLANNING_TOKENS);

  // If the backend rejects reasoning_budget with HTTP 400, auto-disables for that model.
  emit("message_end", {
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "HTTP 400: extra_forbidden reasoning_budget",
    },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // Rollback disables gears cleanly.
  expect(registerThinkingBudgetGears(pi, { enabled: false })).toBe(false);
});
