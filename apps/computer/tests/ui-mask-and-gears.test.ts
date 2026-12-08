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
      getContextUsage: () => ({ tokens: 19000 }),
    },
  ) as MaskTurnEndResult | undefined;

  // Only e1 should be masked at emergency watermark; e2 has unknown receipt and e3 is current turn.
  expect(res?.entries.length).toBe(1);
  const firstEdit = res?.entries[0];
  expect(firstEdit?.targetId).toBe("e1");
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "ui_exec obs #1 masked",
  );
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );

  // Anti-KV-thrash epochal gate: between watermark (85%) and emergency (94%), a single
  // modest historical observation (<3 entries and <2000 saved tokens) does not bust KV cache.
  const deferred = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 17000, output: 100 } },
      toolResults: [obs3],
      toolResultEntryIds: ["e3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
        ],
        contextMessages: [obs1, obs3],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 17500 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(deferred).toBeUndefined();

  // Once 3 historical observations accumulate above watermark, one epochal sweep masks them together.
  const obs4 = bigObs(4);
  const obs5 = bigObs(5);
  const batched = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 17000, output: 100 } },
      toolResults: [obs5],
      toolResultEntryIds: ["e5"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: obs4 },
            messages: [obs4],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: obs5 },
            messages: [obs5],
          },
        ],
        contextMessages: [obs1, obs3, obs4, obs5],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 17500 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(batched?.entries.map((e) => e.targetId)).toEqual(["e1", "e3", "e4"]);

  // Masking must never register a before_provider_request hook that returns a bogus payload.
  expect(handlers.get("before_provider_request")).toBeUndefined();

  // Dual-hook zero-LLM compaction produces deterministic summary preserving user prompts, app hints, and state ledger.
  const synthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "Export the report to /tmp/out.txt" },
          {
            role: "assistant",
            content: [{ type: "text", text: "Using CSV format per request." }],
          },
          obs1,
          obs3,
        ],
        firstKeptEntryId: "e3",
        tokensBefore: 18500,
      },
    },
    {},
    { enabled: true },
  );
  expect(synthetic).toBeDefined();
  expect(synthetic!.summary).toContain("Zero-LLM UI observation compaction");
  expect(synthetic!.summary).toContain("Export the report to /tmp/out.txt");
  expect(synthetic!.summary).toContain("Using CSV format per request.");
  expect(synthetic!.summary).toContain("<ui_state_ledger>");
  expect(synthetic!.summary).toContain("memo.total=5192");
  expect(synthetic!.summary).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );
  expect(synthetic!.firstKeptEntryId).toBe("e3");

  // Mixed histories containing non-UI tool results defer to Pi's standard LLM compaction.
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          messagesToSummarize: [
            obs1,
            {
              role: "toolResult",
              toolName: "bash",
              isError: false,
              content: [{ type: "text", text: "important shell output" }],
            },
          ],
          firstKeptEntryId: "e3",
          tokensBefore: 18500,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();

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

  // Turn 0 uses planning gear (512) and returns the flat provider payload directly (Pi SDK contract).
  const turn0 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096, messages: [] } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn0.reasoning_budget).toBe(THINKING_GEAR_PLANNING_TOKENS);
  expect(turn0.max_tokens).toBe(4096);
  expect("payload" in turn0).toBe(false);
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
  ) as Record<string, unknown>;
  expect(turn1.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  expect(turn1.max_tokens).toBe(4096);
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
  ) as Record<string, unknown>;
  expect(turn2.reasoning_budget).toBe(THINKING_GEAR_PLANNING_TOKENS);

  // If the backend rejects the request with structured HTTP 400 via after_provider_response, auto-disables for that model.
  emit("after_provider_response", { status: 400, headers: {} });
  emit("message_end", {
    message: { role: "assistant", stopReason: "error" },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // OpenAI-compatible SDK throws HTTP 400 before after_provider_response fires: message_end structured status must also auto-disable.
  const localCtx2 = {
    model: {
      provider: "localmodels-lib-vllm",
      id: "qwen3-8b",
      reasoning: true,
    },
  };
  const firstVllm = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx2,
  ) as Record<string, unknown>;
  expect(firstVllm.reasoning_budget).toBe(THINKING_GEAR_PLANNING_TOKENS);
  emit("message_end", {
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: '400 {"error":{"code":"invalid_request_error"}}',
    },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx2,
    ),
  ).toBeUndefined();

  // Plain "localmodels" provider (used by local llama.cpp profiles) must also activate gears.
  const plainLocalCtx = {
    model: {
      provider: "localmodels",
      id: "Inkling-2-Mini-UD-Q4_K_M",
      reasoning: true,
    },
  };
  const plainLocalReq = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    plainLocalCtx,
  ) as Record<string, unknown>;
  expect(plainLocalReq.reasoning_budget).toBe(THINKING_GEAR_PLANNING_TOKENS);

  // Rollback disables gears cleanly.
  expect(registerThinkingBudgetGears(pi, { enabled: false })).toBe(false);
});
