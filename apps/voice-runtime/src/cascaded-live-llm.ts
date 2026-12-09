import type {
  CascadedLlmStreamEvent,
  CascadedLlmStreamFn,
} from "./cascaded-llm.js";
import { safeLogInfo } from "./cascaded-live-tts.js";
import {
  truncateSpokenLedger,
  type SpokenClauseLedgerEntry,
} from "./incremental-tts-chunker.js";
import type { LiveFunctionCall, LiveSetup } from "./live-session.js";

const MAX_HISTORY_MESSAGES = 40;
const MAX_PENDING_NOTES = 32;
const DEFAULT_LLM_WARMUP_JOIN_TIMEOUT_MS = 15_000;

/**
 * Closes every turn that answers tool results. Without it a small local model
 * narrates each step ("let me look further") and ends the round on "I have
 * seen enough" without ever telling the result the user is waiting for.
 */
const AFTER_TOOL_RULE =
  "The user is waiting for the outcome. If another tool can advance the remaining work, return only its tool_calls now, with no spoken words. This includes switching sources and completing the next requested action. Do not repeat a successful action to recover from a later failure. Otherwise tell the user, in their language, the final result itself: the facts these results hold (for news, the two or three items that matter), never only that you found, read or looked at them. If you need the user to choose or confirm, ask that one question. For partial completion, include what is already done.";

export interface ConversationMessage {
  readonly role: "user" | "assistant" | "system";
  text: string;
}

interface PendingNote {
  readonly id: number;
  readonly text: string;
}

interface PendingSeededDelta {
  readonly id: number;
  readonly line: string;
}

export interface CommittedReplyRound {
  readonly historyEntry?: ConversationMessage;
  readonly ledger: readonly SpokenClauseLedgerEntry[];
  readonly startMs: number;
  readonly endMs: number;
}

export interface FormattedTurnInput {
  readonly input: string;
  readonly maxConsumedNoteId: number;
  readonly maxConsumedSeededDeltaId: number;
}

export interface FormatTurnInputParams {
  readonly deltaLines?: readonly string[];
  readonly updateCue?: string;
  readonly disallowTools?: boolean;
  /** The turn answers tool results the user is waiting on. */
  readonly afterTool?: boolean;
}

interface LlmWarmupState {
  readonly epoch: number;
  readonly startedAtMs: number;
  readonly abort: AbortController;
  promise: Promise<void>;
}

export interface OpenedLlmTurnStream {
  readonly streamSource: AsyncIterable<CascadedLlmStreamEvent>;
  readonly sentDeltaTurn: boolean;
  readonly consumedNoteUpToId: number;
  readonly consumedSeededDeltaUpToId: number;
}

export interface ConsumeTurnLlmParams {
  readonly prepared: OpenedLlmTurnStream;
  readonly turnId: string;
  readonly buildInput: () => FormattedTurnInput;
  readonly allowTools: boolean;
  readonly afterTool: boolean;
  readonly signal: AbortSignal;
  readonly isActive: () => boolean;
  readonly onFirstToken: (atMs: number) => void;
  readonly onSpeechDelta: (text: string) => void;
  readonly onToolCalls: (
    calls: readonly LiveFunctionCall[],
    plannedSpeech: string,
  ) => void;
  readonly onProviderError: (code: string, detail: string) => void;
  readonly onLlmCompleted: () => void;
  readonly onFlushSpeech: () => void;
  readonly onFinally: () => void;
}

export interface ConsumeTurnLlmResult {
  readonly llmErrored: boolean;
  readonly emittedToolCalls: boolean;
  readonly suppressedAfterToolChars: number;
  readonly statefulSession: boolean;
}

export interface CascadedLlmControllerOptions {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly llmStream: CascadedLlmStreamFn;
  readonly setup: LiveSetup;
  readonly instructions: string;
  readonly warmUpLlm: boolean;
  readonly llmWarmupJoinTimeoutMs?: number;
}

export function formatToolResultSummary(
  results: ReadonlyArray<{ callId: string; output: string }>,
): string {
  return results
    .map((item) => `[tool_result call_id=${item.callId}]\n${item.output}`)
    .join("\n\n");
}

export function formatInterruptionNote(heardText: string): string {
  return heardText
    ? `SYSTEM: Your previous spoken reply was interrupted by the user; they only heard: "${heardText}" [interrupted]`
    : "SYSTEM: Your previous spoken reply was interrupted by the user before any audio was heard [interrupted].";
}

export function truncateSpokenRounds(
  rounds: readonly CommittedReplyRound[],
  history: ConversationMessage[],
  playedMs: number,
): void {
  for (const round of rounds) {
    if (!round.historyEntry || playedMs >= round.endMs) {
      continue;
    }
    const heard = truncateSpokenLedger(round.ledger, playedMs);
    const entryIdx = history.indexOf(round.historyEntry);
    if (entryIdx < 0) continue;
    if (heard) {
      round.historyEntry.text = `${heard} [interrupted]`;
    } else {
      history.splice(entryIdx, 1);
    }
  }
}

/**
 * Manages conversation history, bounded truncation on barge-in, pending notes,
 * seeded-thread delta queue, LLM prompt formatting, and session warm-up for
 * Cascaded Live turns.
 */
export class CascadedLlmController {
  readonly #sessionId: string;
  readonly #connectionId: string;
  readonly #llmStream: CascadedLlmStreamFn;
  readonly #setup: LiveSetup;
  readonly #instructions: string;
  readonly #warmUpLlm: boolean;
  readonly #llmWarmupJoinTimeoutMs: number;

  readonly #history: ConversationMessage[];
  #pendingNoteSeq = 0;
  readonly #pendingNotes: PendingNote[] = [];
  #seededDeltaSeq = 0;
  #pendingSeededDeltas: PendingSeededDelta[] = [];

  #sessionEpoch = 0;
  #sessionSeeded = false;
  #sessionHistoryDelivered = false;
  #sessionInstanceId: string | undefined;
  #warmup: LlmWarmupState | undefined;

  constructor(options: CascadedLlmControllerOptions) {
    this.#sessionId = options.sessionId;
    this.#connectionId = options.connectionId;
    this.#llmStream = options.llmStream;
    this.#setup = options.setup;
    this.#instructions = options.instructions;
    this.#warmUpLlm = options.warmUpLlm;
    this.#llmWarmupJoinTimeoutMs =
      options.llmWarmupJoinTimeoutMs ?? DEFAULT_LLM_WARMUP_JOIN_TIMEOUT_MS;
    this.#history = options.setup.history
      .slice(-MAX_HISTORY_MESSAGES)
      .map((msg) => ({
        role: msg.role,
        text: msg.text,
      }));
  }

  get isSeeded(): boolean {
    return this.#sessionSeeded;
  }

  pushHistory(message: ConversationMessage): void {
    this.#history.push(message);
    if (this.#history.length > MAX_HISTORY_MESSAGES) {
      this.#history.splice(0, this.#history.length - MAX_HISTORY_MESSAGES);
    }
  }

  removeUserHistoryEntry(
    entry: ConversationMessage | undefined,
    fallbackText: string,
  ): void {
    const entryIdx = entry ? this.#history.indexOf(entry) : -1;
    if (entryIdx >= 0) {
      this.#history.splice(entryIdx, 1);
      return;
    }
    const last = this.#history.at(-1);
    if (last?.role === "user" && last.text === fallbackText) {
      this.#history.pop();
    }
  }

  applyInterruptionToCommittedRounds(
    rounds: readonly CommittedReplyRound[],
    playedMs: number,
  ): void {
    truncateSpokenRounds(rounds, this.#history, playedMs);
  }

  addNote(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.#pendingNotes.push({ id: ++this.#pendingNoteSeq, text: trimmed });
    if (this.#pendingNotes.length > MAX_PENDING_NOTES) {
      this.#pendingNotes.shift();
    }
  }

  queueSeededDeltaLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || !this.#sessionSeeded || !this.#sessionHistoryDelivered) {
      return;
    }
    this.#pendingSeededDeltas.push({
      id: ++this.#seededDeltaSeq,
      line: trimmed,
    });
    if (this.#pendingSeededDeltas.length > MAX_HISTORY_MESSAGES) {
      this.#pendingSeededDeltas.splice(
        0,
        this.#pendingSeededDeltas.length - MAX_HISTORY_MESSAGES,
      );
    }
  }

  #consumePendingUpTo(noteUpToId: number, seededDeltaUpToId: number): void {
    // Clear consumed external notes as soon as the LLM ingests them (not after
    // TTS finishes) so mid-TTS barge-ins never duplicate them while mid-turn
    // notes stay queued, and persist them in #history so stateless runtimes
    // and future reseeds retain them.
    if (noteUpToId > 0) {
      let consumedCount = 0;
      while (
        consumedCount < this.#pendingNotes.length &&
        this.#pendingNotes[consumedCount]!.id <= noteUpToId
      ) {
        consumedCount += 1;
      }
      if (consumedCount > 0) {
        const consumedNotes = this.#pendingNotes.splice(0, consumedCount);
        for (const note of consumedNotes) {
          this.pushHistory({ role: "system", text: note.text });
        }
      }
    }
    if (seededDeltaUpToId > 0) {
      let consumedCount = 0;
      while (
        consumedCount < this.#pendingSeededDeltas.length &&
        this.#pendingSeededDeltas[consumedCount]!.id <= seededDeltaUpToId
      ) {
        consumedCount += 1;
      }
      if (consumedCount > 0) {
        this.#pendingSeededDeltas.splice(0, consumedCount);
      }
    }
  }

  startWarmup(isClosed: () => boolean): void {
    if (!this.#warmUpLlm || isClosed() || this.#warmup) return;
    const warmupEpoch = this.#sessionEpoch;
    const sessionKey = this.#currentSessionKey();
    const startedAtMs = performance.now();
    const abort = new AbortController();
    const readinessCue =
      this.#setup.tools.length > 0
        ? 'Silent internal readiness probe (never played to the user). Acknowledge with {"speech":"ready","tool_calls":[]} only. On every following USER turn, answer the user directly in spoken language inside speech.'
        : "Silent internal readiness probe (never played to the user). Reply with OK.";
    // Warm only the stable instructions and tool prefix; defer any replayed
    // session history (such as on mid-call reconnect) to the first real turn so
    // an interrupted user message can never trigger tool calls during warm-up.
    const input = `## Session Readiness\n${readinessCue}`;

    const warmup: LlmWarmupState = {
      epoch: warmupEpoch,
      startedAtMs,
      abort,
      promise: Promise.resolve(),
    };
    const promise = (async () => {
      let failed = false;
      let sawToolCalls = false;
      let statefulSession = false;
      let explicitUnstateful = false;
      let sessionInstanceId: string | undefined;
      try {
        for await (const ev of this.#llmStream({
          tenantId: this.#setup.tenantId ?? "default",
          ownerActorId: this.#setup.ownerActorId,
          agentActorId: this.#setup.agentActorId,
          sessionKey,
          turnKey: `${this.#sessionId}:${this.#connectionId}:warmup`,
          instructions: this.#instructions,
          input,
          tools: this.#setup.tools,
          warmup: true,
          ...(this.#llmWarmupJoinTimeoutMs >= 1_000
            ? {
                timeoutMs: Math.min(60_000, this.#llmWarmupJoinTimeoutMs),
              }
            : {}),
          signal: abort.signal,
        })) {
          if (abort.signal.aborted || isClosed()) return;
          if (ev.type === "error") {
            failed = true;
          } else if (ev.type === "tool_calls" && ev.calls.length > 0) {
            sawToolCalls = true;
          } else if (ev.type === "done") {
            statefulSession = ev.statefulSession === true;
            explicitUnstateful = ev.statefulSession === false;
            sessionInstanceId = statefulSession
              ? ev.sessionInstanceId
              : undefined;
          }
        }
        if (
          !abort.signal.aborted &&
          !isClosed() &&
          warmupEpoch === this.#sessionEpoch
        ) {
          if (!failed && !sawToolCalls && !explicitUnstateful) {
            // Only mark the thread seeded when the underlying Runtime actually
            // persisted state for sessionKey (Codex / Antigravity / Claude / Pi).
            // Stateless Runtimes still benefit from prefix and KV cache warm-up
            // while continuing to send full history.
            this.#sessionSeeded = statefulSession;
            this.#sessionHistoryDelivered = false;
            this.#sessionInstanceId = statefulSession
              ? sessionInstanceId
              : undefined;
            safeLogInfo(
              {
                voiceSessionId: this.#sessionId,
                durationMs: Math.round(performance.now() - startedAtMs),
                statefulSession,
              },
              "Voice cascaded live LLM warm-up completed",
            );
          } else {
            this.resetSession();
          }
        }
      } catch {
        if (
          !abort.signal.aborted &&
          !isClosed() &&
          warmupEpoch === this.#sessionEpoch
        ) {
          this.resetSession();
        }
      } finally {
        if (this.#warmup === warmup) {
          this.#warmup = undefined;
        }
      }
    })();
    warmup.promise = promise;
    this.#warmup = warmup;
  }

  abortWarmup(): void {
    this.#warmup?.abort.abort();
    this.#warmup = undefined;
  }

  resetSession(): void {
    this.abortWarmup();
    this.#sessionEpoch += 1;
    this.#sessionSeeded = false;
    this.#sessionHistoryDelivered = false;
    this.#sessionInstanceId = undefined;
    this.#pendingSeededDeltas = [];
  }

  #recordTurnCompletion(params: {
    readonly sentDeltaTurn: boolean;
    readonly statefulSession: boolean;
    readonly explicitUnstateful: boolean;
    readonly sessionInstanceId: string | undefined;
    readonly llmErrored: boolean;
  }): void {
    if (params.llmErrored) {
      this.resetSession();
      return;
    }
    if (
      (params.sentDeltaTurn || params.explicitUnstateful) &&
      !params.statefulSession
    ) {
      // Rotate the session epoch whenever a seeded turn loses its resident
      // thread or the server explicitly marks the thread unstateful (for
      // example after non-JSON format drift) so the next full-history turn
      // starts on a fresh sessionKey instead of reusing a lingering process
      // from the old epoch.
      this.resetSession();
      return;
    }
    this.#sessionSeeded = params.statefulSession;
    this.#sessionHistoryDelivered = params.statefulSession;
    this.#sessionInstanceId = params.statefulSession
      ? params.sessionInstanceId
      : undefined;
  }

  #openTurnStream(params: {
    readonly buildInput: () => FormattedTurnInput;
    readonly turnId: string;
    readonly turnKeySuffix: string;
    readonly signal: AbortSignal;
  }): OpenedLlmTurnStream {
    const sentDeltaTurn = this.#sessionSeeded;
    const expectedSessionInstanceId = sentDeltaTurn
      ? this.#sessionInstanceId
      : undefined;
    const built = params.buildInput();
    // Keep the declared tool schema constant across every turn in the session
    // so tool-disabled update turns never change the daemon's resident session
    // signature and force a cold reset. Tool calls are forbidden via an inline
    // turn constraint and suppressed in the stream handler when !allowTools.
    const streamSource = this.#llmStream({
      tenantId: this.#setup.tenantId ?? "default",
      ownerActorId: this.#setup.ownerActorId,
      agentActorId: this.#setup.agentActorId,
      sessionKey: this.#currentSessionKey(),
      ...(expectedSessionInstanceId ? { expectedSessionInstanceId } : {}),
      turnKey: `${this.#sessionId}:${this.#connectionId}:${params.turnId}${params.turnKeySuffix}`,
      instructions: this.#instructions,
      input: built.input,
      tools: this.#setup.tools,
      signal: params.signal,
    });
    return {
      streamSource,
      sentDeltaTurn,
      consumedNoteUpToId: built.maxConsumedNoteId,
      consumedSeededDeltaUpToId: built.maxConsumedSeededDeltaId,
    };
  }

  async prepareTurnStream(params: {
    readonly buildInput: () => FormattedTurnInput;
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly isStillCurrent: () => boolean;
    readonly onLlmStarted: () => void;
  }): Promise<OpenedLlmTurnStream | undefined> {
    await this.#awaitWarmup(params.signal);
    if (params.signal.aborted || !params.isStillCurrent()) {
      return undefined;
    }
    params.onLlmStarted();
    return this.#openTurnStream({
      buildInput: params.buildInput,
      turnId: params.turnId,
      turnKeySuffix: "",
      signal: params.signal,
    });
  }

  async consumeTurnStream(
    params: ConsumeTurnLlmParams,
  ): Promise<ConsumeTurnLlmResult> {
    const deferSpeechUntilToolCheck = Boolean(
      params.afterTool && params.allowTools,
    );
    let sentDeltaTurn = params.prepared.sentDeltaTurn;
    let consumedNoteUpToId = params.prepared.consumedNoteUpToId;
    let consumedSeededDeltaUpToId = params.prepared.consumedSeededDeltaUpToId;
    let firstTokenSeen = false;
    let statefulSession = false;
    let explicitUnstateful = false;
    let sessionInstanceId: string | undefined;
    let retriedAfterStale = false;
    let emittedAnyOutput = false;
    let emittedToolCalls = false;
    let llmErrored = false;
    let suppressedAfterToolChars = 0;
    const deferredAfterToolDeltas: string[] = [];
    const plannedSpeechParts: string[] = [];

    try {
      // Drain the LLM stream without blocking on TTS playout so onLlmCompleted
      // fires as soon as the model finishes, preserving the stateful prompt
      // cache when the user barges in during TTS playout.
      let currentSource = params.prepared.streamSource;
      while (true) {
        let retryStaleSession = false;
        for await (const ev of currentSource) {
          if (params.signal.aborted || !params.isActive()) {
            return {
              llmErrored,
              emittedToolCalls,
              suppressedAfterToolChars,
              statefulSession,
            };
          }
          if (ev.type === "delta" && ev.text) {
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              params.onFirstToken(performance.now());
            }
            if (deferSpeechUntilToolCheck) {
              // On post-tool turns, hold speech until we know whether the
              // model is chaining another tool call so intermediate chatter
              // is never spoken and repeated in the final answer.
              if (!emittedToolCalls) {
                deferredAfterToolDeltas.push(ev.text);
              }
            } else {
              emittedAnyOutput = true;
              plannedSpeechParts.push(ev.text);
              params.onSpeechDelta(ev.text);
            }
          } else if (ev.type === "tool_calls" && ev.calls.length > 0) {
            if (!params.allowTools) continue;
            if (
              deferSpeechUntilToolCheck &&
              deferredAfterToolDeltas.length > 0
            ) {
              suppressedAfterToolChars += deferredAfterToolDeltas
                .join("")
                .trim().length;
              deferredAfterToolDeltas.length = 0;
            }
            emittedAnyOutput = true;
            // Dispatch tool calls the moment the LLM emits them so tool
            // execution overlaps with opening-speech TTS instead of waiting
            // for all intro audio to finish synthesizing.
            emittedToolCalls = true;
            const plannedSpeech = deferSpeechUntilToolCheck
              ? ""
              : plannedSpeechParts.join("").trim();
            params.onToolCalls(ev.calls, plannedSpeech);
          } else if (ev.type === "done") {
            statefulSession = ev.statefulSession === true;
            explicitUnstateful = ev.statefulSession === false;
            sessionInstanceId = statefulSession
              ? ev.sessionInstanceId
              : undefined;
          } else if (ev.type === "error") {
            if (
              ev.code === "session_stale" &&
              sentDeltaTurn &&
              !retriedAfterStale &&
              !emittedAnyOutput
            ) {
              retriedAfterStale = true;
              retryStaleSession = true;
              safeLogInfo(
                {
                  voiceSessionId: this.#sessionId,
                  turnId: params.turnId,
                },
                "Voice cascaded live LLM session stale; re-seeding with full history",
              );
              this.resetSession();
              break;
            }
            llmErrored = true;
            params.onProviderError(ev.code, ev.message.slice(0, 200));
          }
        }
        if (retryStaleSession && !params.signal.aborted && params.isActive()) {
          statefulSession = false;
          explicitUnstateful = false;
          sessionInstanceId = undefined;
          deferredAfterToolDeltas.length = 0;
          plannedSpeechParts.length = 0;
          suppressedAfterToolChars = 0;
          const reopened = this.#openTurnStream({
            buildInput: params.buildInput,
            turnId: params.turnId,
            turnKeySuffix: ":reseed",
            signal: params.signal,
          });
          sentDeltaTurn = reopened.sentDeltaTurn;
          consumedNoteUpToId = reopened.consumedNoteUpToId;
          consumedSeededDeltaUpToId = reopened.consumedSeededDeltaUpToId;
          currentSource = reopened.streamSource;
          continue;
        }
        break;
      }
      if (!params.signal.aborted && params.isActive()) {
        if (!llmErrored) {
          params.onLlmCompleted();
          this.#consumePendingUpTo(
            consumedNoteUpToId,
            consumedSeededDeltaUpToId,
          );
          if (
            deferSpeechUntilToolCheck &&
            !emittedToolCalls &&
            deferredAfterToolDeltas.length > 0
          ) {
            for (const text of deferredAfterToolDeltas) {
              params.onSpeechDelta(text);
            }
            deferredAfterToolDeltas.length = 0;
          }
        }
        this.#recordTurnCompletion({
          sentDeltaTurn,
          statefulSession,
          explicitUnstateful,
          sessionInstanceId,
          llmErrored,
        });
        params.onFlushSpeech();
      }
    } catch (error) {
      llmErrored = true;
      if (!params.signal.aborted && params.isActive()) {
        this.resetSession();
        params.onProviderError(
          "cascaded_llm_error",
          error instanceof Error
            ? error.message.slice(0, 200)
            : "LLM stream failed",
        );
      }
    } finally {
      params.onFinally();
    }
    return {
      llmErrored,
      emittedToolCalls,
      suppressedAfterToolChars,
      statefulSession,
    };
  }

  formatTurnInput(params: FormatTurnInputParams): FormattedTurnInput {
    if (!this.#sessionSeeded || !this.#sessionHistoryDelivered) {
      return this.formatConversationInput(
        params.updateCue,
        params.disallowTools,
        params.afterTool,
      );
    }
    // Thread is already seeded via sessionKey: send only incremental notes and
    // this turn's new input to avoid O(N^2) prompt bloat across turns.
    const lines: string[] = [];
    const maxConsumedNoteId = this.#pendingNotes.at(-1)?.id ?? 0;
    const maxConsumedSeededDeltaId = this.#pendingSeededDeltas.at(-1)?.id ?? 0;
    if (this.#pendingNotes.length > 0) {
      lines.push("## Latest Context Notes");
      for (const note of this.#pendingNotes) {
        lines.push(note.text);
      }
      lines.push("");
    }
    if (this.#pendingSeededDeltas.length > 0) {
      for (const entry of this.#pendingSeededDeltas) {
        lines.push(entry.line);
      }
      if (params.deltaLines && params.deltaLines.length > 0) {
        lines.push("");
      }
    }
    if (params.deltaLines && params.deltaLines.length > 0) {
      for (const line of params.deltaLines) {
        lines.push(line);
      }
    }
    if (params.updateCue) {
      if (lines.length > 0) lines.push("");
      lines.push("## Coordinator Update Cue");
      lines.push(params.updateCue);
    }
    if (params.disallowTools) {
      if (lines.length > 0) lines.push("");
      lines.push("## Turn Constraint");
      lines.push(
        "Do not call any tools on this turn. Return tool_calls: [] and speak directly.",
      );
    }
    if (params.afterTool) {
      if (lines.length > 0) lines.push("");
      lines.push("## Current Response");
      lines.push(AFTER_TOOL_RULE);
    }
    const text = lines.join("\n").trim();
    if (!text) {
      return this.formatConversationInput(
        params.updateCue,
        params.disallowTools,
        params.afterTool,
      );
    }
    return {
      input: text,
      maxConsumedNoteId,
      maxConsumedSeededDeltaId,
    };
  }

  formatConversationInput(
    updateCue?: string,
    disallowTools?: boolean,
    afterTool?: boolean,
  ): FormattedTurnInput {
    const lines: string[] = [];
    lines.push("## Conversation");
    for (const msg of this.#history) {
      lines.push(`${msg.role.toUpperCase()}: ${msg.text}`);
    }
    const maxConsumedNoteId = this.#pendingNotes.at(-1)?.id ?? 0;
    const maxConsumedSeededDeltaId = this.#pendingSeededDeltas.at(-1)?.id ?? 0;
    // Place transient notes after the conversation history so stateless
    // runtimes keep a stable conversation prefix for KV/prompt cache reuse.
    if (this.#pendingNotes.length > 0) {
      lines.push("");
      lines.push("## Latest Context Notes");
      for (const note of this.#pendingNotes) {
        lines.push(note.text);
      }
    }
    if (updateCue) {
      lines.push("");
      lines.push("## Coordinator Update Cue");
      lines.push(updateCue);
    }
    if (disallowTools) {
      lines.push("");
      lines.push("## Turn Constraint");
      lines.push(
        "Do not call any tools on this turn. Return tool_calls: [] and speak directly.",
      );
    }
    if (afterTool) {
      lines.push("");
      lines.push("## Current Response");
      lines.push(AFTER_TOOL_RULE);
    }
    return {
      input: lines.join("\n"),
      maxConsumedNoteId,
      maxConsumedSeededDeltaId,
    };
  }

  #currentSessionKey(): string {
    return `voice-live:${this.#sessionId}:${this.#connectionId}:${this.#sessionEpoch}`;
  }

  async #awaitWarmup(signal: AbortSignal): Promise<void> {
    const warmup = this.#warmup;
    if (!warmup || warmup.epoch !== this.#sessionEpoch) return;
    const remainingMs = Math.max(
      0,
      this.#llmWarmupJoinTimeoutMs - (performance.now() - warmup.startedAtMs),
    );
    if (remainingMs === 0) {
      warmup.abort.abort();
      this.#warmup = undefined;
      this.resetSession();
      return;
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      warmup.promise,
      new Promise<void>((resolve) => {
        const onAbort = () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          timedOut = true;
          resolve();
        }, remainingMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (signal.aborted) return;
    if (timedOut && this.#warmup === warmup) {
      warmup.abort.abort();
      this.#warmup = undefined;
      this.resetSession();
    }
  }
}
