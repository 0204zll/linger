import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
  details?: {
    zeroLlmUiCompaction?: boolean;
    maskedUiObservations?: number;
    readFiles?: string[];
    modifiedFiles?: string[];
  };
}

interface PiMcpExports {
  THINKING_GEAR_REACTION_TOKENS: number;
  resolveUiFeatures: (raw: unknown) => Record<string, boolean>;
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

  // Split-turn compaction inspects turnPrefixMessages, preserves fileOps, and caps previousSummary.
  const longPreviousSummary = "PREV_HEAD_" + "p".repeat(3000) + "_PREV_TAIL";
  const splitSynthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        isSplitTurn: true,
        previousSummary: longPreviousSummary,
        messagesToSummarize: [obs1],
        turnPrefixMessages: [
          { role: "user", content: "Continue filling invoice #42" },
          obs3,
        ],
        fileOps: {
          read: new Set(["/tmp/input.csv", "/tmp/report.txt"]),
          written: new Set(["/tmp/report.txt"]),
          edited: new Set(["/tmp/notes.md"]),
        },
        firstKeptEntryId: "e4",
        tokensBefore: 21000,
      },
    },
    {},
    { enabled: true },
  );
  expect(splitSynthetic).toBeDefined();
  expect(splitSynthetic!.summary).toContain("Continue filling invoice #42");
  expect(splitSynthetic!.summary).toContain("memo.total=5192");
  expect(splitSynthetic!.summary).toContain("_PREV_TAIL");
  expect(splitSynthetic!.summary).not.toContain("PREV_HEAD_");
  expect(splitSynthetic!.summary).toContain("<read-files>");
  expect(splitSynthetic!.summary).toContain("<modified-files>");
  expect(splitSynthetic!.details?.readFiles).toEqual(["/tmp/input.csv"]);
  expect(splitSynthetic!.details?.modifiedFiles).toEqual([
    "/tmp/notes.md",
    "/tmp/report.txt",
  ]);

  // Split-turn with non-UI tool or oversized prose in turnPrefixMessages defers to LLM compaction.
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          isSplitTurn: true,
          messagesToSummarize: [obs1],
          turnPrefixMessages: [
            {
              role: "toolResult",
              toolName: "bash",
              isError: false,
              content: [{ type: "text", text: "shell build output" }],
            },
          ],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          isSplitTurn: true,
          messagesToSummarize: [obs1],
          turnPrefixMessages: [{ role: "user", content: "w".repeat(3300) }],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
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

it("reads pre-resolved Go UI feature JSON with safe off fallback", async () => {
  const { resolveUiFeatures } = await loadPiMcp();
  expect(resolveUiFeatures(undefined).mask).toBe(true);
  expect(resolveUiFeatures("off").mask).toBe(false);
  expect(resolveUiFeatures("off").think_gears).toBe(false);
  const parsed = resolveUiFeatures(
    JSON.stringify({ mask: false, think_gears: true, app_hints: false }),
  );
  expect(parsed.mask).toBe(false);
  expect(parsed.think_gears).toBe(true);
  expect(parsed.app_hints).toBe(false);
  expect(parsed.guide_v2).toBe(true);
});

it("applies reaction-gear thinking budgets only on local reasoning backends after clean ui_exec and never on BYOK or Turn 0", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();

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
  const byokCtx = {
    model: {
      provider: "localmodels-byok",
      id: "claude-sonnet-4-6",
      reasoning: true,
    },
  };
  const legacyByokCtx = {
    model: {
      provider: "localmodels",
      id: "localmodels-byok",
      reasoning: true,
    },
  };
  const cleanUiResult = {
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: "window_id=1 ok" },
      { type: "text", text: JSON.stringify({ generation: 1, receipts: [] }) },
    ],
  };

  // Turn 0 is untouched for cloud, BYOK, and local models alike (preserves reasoning_effort).
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx, localCtx]) {
    expect(
      emit("before_provider_request", { payload: { max_tokens: 4096 } }, ctx),
    ).toBeUndefined();
  }
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // Non-UI tool runs (e.g. bash) leave local requests untouched.
  emit("tool_result", {
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // After a clean ui_exec result, local backend shifts to reaction gear (96), while cloud and BYOK stay untouched.
  emit("tool_result", cleanUiResult);
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx]) {
    expect(
      emit("before_provider_request", { payload: { max_tokens: 4096 } }, ctx),
    ).toBeUndefined();
  }

  const turn1 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096, messages: [] } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn1.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  expect(turn1.max_tokens).toBe(4096);
  expect("payload" in turn1).toBe(false);
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // After a bot_wall / error result, returns to unmodified planning effort (no reasoning_budget injected).
  emit("tool_result", {
    toolName: "mcp__computer__ui_exec",
    isError: true,
    content: [{ type: "text", text: "COMPUTER_BOT_WALL detected" }],
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // After recovery with a clean ui_exec, reaction gear resumes and HTTP 400 auto-disables that model.
  emit("tool_result", cleanUiResult);
  const turn3 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn3.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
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

  // OpenAI-compatible SDK throws HTTP 400 before after_provider_response fires: message_end structured status auto-disables.
  const localCtx2 = {
    model: {
      provider: "localmodels-lib-vllm",
      id: "qwen3-8b",
      reasoning: true,
    },
  };
  emit("tool_result", cleanUiResult);
  const firstVllm = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx2,
  ) as Record<string, unknown>;
  expect(firstVllm.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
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

  // Plain "localmodels" provider (used by local llama.cpp profiles) activates reaction gear after clean ui_exec.
  const plainLocalCtx = {
    model: {
      provider: "localmodels",
      id: "Inkling-2-Mini-UD-Q4_K_M",
      reasoning: true,
    },
  };
  emit("tool_result", cleanUiResult);
  const plainLocalReq = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    plainLocalCtx,
  ) as Record<string, unknown>;
  expect(plainLocalReq.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);

  // Rollback disables gears cleanly.
  expect(registerThinkingBudgetGears(pi, { enabled: false })).toBe(false);
});

it("skips keepOne masking in real Pi when post-edit fallback would trigger premature threshold auto-compaction", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();
  const piModule = (await import(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
      import.meta.url,
    ).href
  )) as {
    createAgentSession: (opts: Record<string, unknown>) => Promise<{
      session: {
        agent: { streamFunction: unknown };
        subscribe: (
          fn: (event: { type: string; reason?: string }) => void,
        ) => void;
        prompt: (text: string) => Promise<void>;
        dispose: () => Promise<void> | void;
      };
    }>;
    DefaultResourceLoader: new (opts: Record<string, unknown>) => {
      reload: () => Promise<void>;
    };
    SessionManager: {
      create: (
        cwd: string,
        sessionDir: string,
      ) => {
        getBranch: () => Array<{ type: string; targetId?: string }>;
      };
    };
    SettingsManager: {
      inMemory: (settings: Record<string, unknown>) => unknown;
    };
  };

  const root = mkdtempSync(path.join(os.tmpdir(), "linger-pi-keepone-"));
  try {
    const agentDir = path.join(root, "agent");
    const sessionDir = path.join(root, "sessions");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localmodels: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "fixture",
            models: [
              { id: "test-model", contextWindow: 16000, maxTokens: 2048 },
            ],
          },
        },
      }),
    );

    const model = {
      id: "test-model",
      name: "test-model",
      api: "openai-completions",
      provider: "localmodels",
      baseUrl: "http://127.0.0.1:1/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16000,
      maxTokens: 2048,
    };

    let toolCallSeq = 0;
    const uiExecAndMaskingExtension = (pi: {
      on: (event: string, fn: Handler) => void;
      getSettings?: () => unknown;
      registerTool: (def: Record<string, unknown>) => void;
    }) => {
      pi.registerTool({
        name: "mcp__computer__ui_exec",
        label: "ui_exec",
        description: "Test UI observation tool",
        parameters: { type: "object", properties: {} },
        async execute() {
          toolCallSeq += 1;
          const payload =
            toolCallSeq === 1
              ? "Observation #1 " + "alpha ".repeat(1400)
              : "Observation #2 " + "beta ".repeat(4000);
          return {
            content: [
              { type: "text", text: payload },
              ...(toolCallSeq === 2
                ? [
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                  ]
                : []),
              {
                type: "text",
                text: JSON.stringify({
                  generation: toolCallSeq,
                  receipts: [
                    {
                      server: "computer",
                      method: "observe",
                      status: "confirmed",
                    },
                  ],
                }),
              },
            ],
          };
        },
      });
      registerUiObservationMasking(pi, { enabled: true });
    };

    const resourceLoader = new piModule.DefaultResourceLoader({
      cwd: root,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [uiExecAndMaskingExtension],
    });
    await resourceLoader.reload();

    const sessionManager = piModule.SessionManager.create(root, sessionDir);
    // compactThreshold = 16000 - 2000 = 14000; watermark = 11900; emergency = 13160.
    const settingsManager = piModule.SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 500 },
    });

    const { session } = await piModule.createAgentSession({
      cwd: root,
      agentDir,
      model,
      thinkingLevel: "off",
      resourceLoader,
      sessionManager,
      settingsManager,
    });

    const scriptedMessages = [
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        usage: {
          input: 500,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 560,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id: "call_ui_1",
            name: "mcp__computer__ui_exec",
            arguments: {},
          },
        ],
        timestamp: Date.now(),
      },
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        usage: {
          input: 1200,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1260,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id: "call_ui_2",
            name: "mcp__computer__ui_exec",
            arguments: {},
          },
        ],
        timestamp: Date.now(),
      },
      // Provider reports 13,400 tokens (above emergency 13,160, below compactThreshold 14,000),
      // while Pi's chars/4 + image fallback after masking only obs #1 still exceeds 14,000.
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "stop",
        usage: {
          input: 13300,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 13400,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [{ type: "text", text: "Observed both UI states." }],
        timestamp: Date.now(),
      },
    ];

    session.agent.streamFunction = () => {
      const finalMessage = scriptedMessages.shift();
      if (!finalMessage) {
        throw new Error("unexpected extra model request");
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...finalMessage, content: [] } };
          yield {
            type: "done",
            reason: finalMessage.stopReason,
            message: finalMessage,
          };
        },
        result: async () => finalMessage,
      };
    };

    const compactions: string[] = [];
    session.subscribe((event) => {
      if (event.type === "compaction_start") {
        compactions.push(event.reason ?? "unknown");
      }
    });

    await session.prompt(
      "Inspect the desktop app state. " + "context ".repeat(2000),
    );
    await session.dispose();

    expect(toolCallSeq).toBe(2);
    expect(compactions).toEqual([]);
    const contextEdits = sessionManager
      .getBranch()
      .filter((entry) => entry.type === "context_edit");
    expect(contextEdits).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("uses Pi DEFAULT_COMPACTION_SETTINGS.reserveTokens when pi.getSettings() is unavailable", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);

  const bigObs = (idx: number) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(4000) },
      {
        type: "text",
        text: JSON.stringify({
          generation: idx,
          receipts: [
            { server: "computer", method: "observe", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  const obs1 = bigObs(1);
  const obs2 = bigObs(2);
  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");

  // With Pi DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384) and contextWindow=26384:
  // compactThreshold = 10000, emergencyTokens = 9400.
  // Projected 9500 triggers emergency keepOne masking because post-edit projection <= 10000.
  const res = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 9500, output: 50 } },
      toolResults: [obs2],
      toolResultEntryIds: ["e2"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obs2 },
            messages: [obs2],
          },
        ],
        contextMessages: [obs1, obs2],
      },
    },
    {
      model: { contextWindow: 26384 },
      getContextUsage: () => ({ tokens: 9500 }),
    },
  ) as MaskTurnEndResult | undefined;

  expect(res?.entries.map((e) => e.targetId)).toEqual(["e1"]);

  // When contextWindow <= DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384),
  // compactThreshold <= 0 so masking safely no-ops.
  const noOp = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 9500, output: 50 } },
      toolResults: [obs2],
      toolResultEntryIds: ["e2"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obs2 },
            messages: [obs2],
          },
        ],
        contextMessages: [obs1, obs2],
      },
    },
    {
      model: { contextWindow: 16384 },
      getContextUsage: () => ({ tokens: 15000 }),
    },
  ) as MaskTurnEndResult | undefined;

  expect(noOp).toBeUndefined();
});
