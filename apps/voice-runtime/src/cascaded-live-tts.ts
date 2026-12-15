import { randomUUID } from "node:crypto";
import { log } from "@livekit/agents";
import {
  applyBoundaryCrossfade,
  IncrementalTtsChunker,
  type EmittedSpeechClause,
  type SpokenClauseLedgerEntry,
} from "./incremental-tts-chunker.js";
import {
  livePlaybackMaxWaitMs,
  livePlaybackPrebufferMs,
} from "./live-session.js";
import {
  DICTATION_TTS_TARGET_SAMPLE_RATE,
  isLocalTtsStreamUnsupportedError,
  resamplePcm16,
  StreamingPcm16Resampler,
  type LocalTTSSynthesizeFn,
  type LocalTTSSynthesizeOutput,
  type LocalTTSSynthesizeStreamFn,
} from "./local-tts.js";
import {
  isFrameStreamingAutoregressiveTts,
  isUnspacedScriptCodePoint,
  isWholeChunkSentenceTts,
  joinSpeechSegments,
  lastCodePoint,
  softenAutoregressiveTtsPunctuation,
  weightedSpeechLength,
} from "./tts-text.js";
import {
  ensureLeadingReplySilence,
  LongSilenceCapper,
  MIN_LEADING_REPLY_SILENCE_MS,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";
import { VoiceFailure } from "./voice-failure.js";

const REPLY_SAMPLE_RATE = DICTATION_TTS_TARGET_SAMPLE_RATE; // 24 kHz
const REPLY_FRAME_SAMPLES = 480; // 20 ms at 24 kHz
const CROSSFADE_TAIL_SAMPLES = 120; // 5 ms at 24 kHz
const CAP_FADEOUT_SAMPLES = 240; // 10 ms at 24 kHz
// Check MOSS at the same resolution as LongSilenceCapper so the transport
// cannot change whether speech after a quiet interval crosses the stop limit.
const MOSS_WINDOW_SAMPLES = REPLY_SAMPLE_RATE / 100;
const MOSS_ONSET_SAMPLES =
  (REPLY_SAMPLE_RATE * MIN_LEADING_REPLY_SILENCE_MS) / 1000;
const SILENCE_INSPECT_SLICE_SAMPLES = 1_920;
const MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS = 2.5;
const MOSS_FIRST_CLAUSE_MIN_WEIGHT = 80;
const MOSS_SHORT_OPENING_MIN_WEIGHT = 28;
const MOSS_FIRST_CLAUSE_FORCE_WEIGHT = 210;
const MOSS_LATER_CLAUSE_MIN_WEIGHT = 120;
const MOSS_LATER_CLAUSE_MAX_WEIGHT = 220;
// A short opening sound must not disable silence recovery for a long prompt.
const MOSS_MAX_QUIET_SAMPLES = REPLY_SAMPLE_RATE * 3.5;
// A sentence boundary can produce several seconds of PCM in much less wall
// time. The stream deadline still bounds the wait for the next spoken frame.
const MOSS_PACKED_QUIET_SAMPLES = REPLY_SAMPLE_RATE * 6;
const MOSS_MAX_RAW_SAMPLES = REPLY_SAMPLE_RATE * 30;
const sentenceBoundaries = new Intl.Segmenter("und", {
  granularity: "sentence",
});
// A cold model load can take longer than a gap within an active stream.
const MOSS_FIRST_CHUNK_MS = 20_000;
const MOSS_STREAM_IDLE_MS = 4_000;
const MOSS_RELEASE_LEAD_MS = 750;
const MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS = 240;
// Includes the track timeout when a stalled stream has less than one
// playback buffer ready at release.
const MAX_STREAM_START_MS = 1_500;
// Padding protects the opening syllable during track wake-up. It does not
// demonstrate that the synthesizer can keep up with playback.
const MOSS_START_BUFFER_MS =
  livePlaybackPrebufferMs + MIN_LEADING_REPLY_SILENCE_MS;
const MAX_EXTRA_PREBUFFER_MS = 1_000;
// Kokoro returns no audio until it has synthesized the entire request.
// Split long lists at natural pauses so the next request can finish while
// the previous one plays. Keep short sentences and phrases together.
const WHOLE_CHUNK_FIRST_CLAUSE_MIN_WEIGHT = 28;
const WHOLE_CHUNK_COMMA_MIN_WEIGHT = 45;
const WHOLE_CHUNK_FIRST_CLAUSE_FORCE_WEIGHT = 90;
const WHOLE_CHUNK_LATER_CLAUSE_MIN_WEIGHT = 60;
const WHOLE_CHUNK_LATER_CLAUSE_MAX_WEIGHT = 150;
const TRAILING_WEAK_CLAUSE_PUNCT_RE =
  /[,;:\u3001\uff0c\uff1b\uff1a\u2014\u2013]+$/u;
const TRAILING_FULLWIDTH_WEAK_PUNCT_RE = /[\u3001\uff0c\uff1b\uff1a]+$/u;

export interface CascadedTtsConfig {
  readonly synthesize: LocalTTSSynthesizeFn;
  readonly synthesizeStream?: LocalTTSSynthesizeStreamFn;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  /** Pre-warm the local TTS worker in the background when the session opens. */
  readonly warmUp?: boolean;
}

export interface ClauseAudioCaps {
  readonly maxRawSamples: number;
  readonly minVoicedBeforeSilenceAbortSamples: number;
  readonly postSpeechSilenceAbortSamples: number;
}

export interface PendingInterClausePause {
  readonly pauseAfterMs: number;
  readonly emittedTrailingQuietSamples: number;
}

export interface TtsTurnPlaybackState {
  readonly autoregressiveTts: boolean;
  readonly mergeLaterMaxWeight: number;
  ttsContextId: string | undefined;
  incomplete: boolean;
  coldStart: boolean;
  stopped?: boolean;
  readonly update: boolean;
  lastCaption?: string;
  readonly spokenLedger: SpokenClauseLedgerEntry[];
  readonly basePlaybackOffsetMs: number;
  playedCursorMs: number;
  previousTail: Int16Array;
  pendingPause: PendingInterClausePause | undefined;
  audioStarted: boolean;
  firstAudioAtMs: number | undefined;
  firstClauseSynthStartedAtMs: number | undefined;
}

export interface ConsumeTurnTtsParams {
  readonly turnState: TtsTurnPlaybackState;
  readonly pendingClauses: EmittedSpeechClause[];
  readonly isLlmFinished: () => boolean;
  readonly waitForClause: () => Promise<void>;
  readonly isActive: () => boolean;
  readonly signal: AbortSignal;
  readonly onAudioStarted: () => void;
  readonly onTextDelta: (text: string) => void;
  readonly onAudioDelta: (pcm: Int16Array) => void;
  readonly onProviderError: (detail: string) => void;
}

export function safeLogInfo(
  fields: Record<string, unknown>,
  message: string,
): void {
  try {
    log().info(fields, message);
  } catch {
    // @livekit/agents logger is uninitialized in standalone unit/benchmark harnesses.
  }
}

export function prepareTtsClauseText(
  text: string,
  autoregressiveTts: boolean,
): string {
  if (!autoregressiveTts) return text;
  // Soften exclamation marks and drawl tildes before MOSS synthesis so
  // high-arousal punctuation does not cause exaggerated pitch swings without
  // altering the transcript text shown to the user.
  const softened = softenAutoregressiveTtsPunctuation(text.trim());
  if (!TRAILING_WEAK_CLAUSE_PUNCT_RE.test(softened)) return softened;
  // Autoregressive TTS (MOSS) treats a dangling trailing comma as an unfinished
  // thought and is prone to missing EOS; close the synthesis prompt cleanly
  // using matching punctuation width without altering the transcript text.
  const terminal = TRAILING_FULLWIDTH_WEAK_PUNCT_RE.test(softened)
    ? "\u3002"
    : ".";
  return softened
    .replace(TRAILING_WEAK_CLAUSE_PUNCT_RE, terminal)
    .replace(/\u3002{2,}/gu, "\u3002");
}

export function maxClauseAudioCaps(
  text: string,
  speed: number,
): ClauseAudioCaps {
  const effectiveSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
  const weight = Math.max(1, weightedSpeechLength(text));
  // Generous ~2x ceiling keeps slow prose intact while stopping missed-EOS
  // silence loops and phantom trailing speech from autoregressive TTS.
  const maxRawSeconds = Math.min(30, (2.2 + weight * 0.12) / effectiveSpeed);
  const minVoicedBeforeSilenceAbortSeconds = Math.max(
    0.35,
    (weight * 0.024) / effectiveSpeed,
  );
  const postSpeechSilenceSeconds =
    MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS / effectiveSpeed;
  return {
    maxRawSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(maxRawSeconds * REPLY_SAMPLE_RATE),
    ),
    minVoicedBeforeSilenceAbortSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(minVoicedBeforeSilenceAbortSeconds * REPLY_SAMPLE_RATE),
    ),
    postSpeechSilenceAbortSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(postSpeechSilenceSeconds * REPLY_SAMPLE_RATE),
    ),
  };
}

export function applyTailFadeOut(pcm: Int16Array): Int16Array {
  const fade = Math.min(CAP_FADEOUT_SAMPLES, pcm.length);
  if (fade <= 1) return pcm;
  const out = new Int16Array(pcm);
  const start = out.length - fade;
  for (let i = 0; i < fade; i += 1) {
    const gain = (fade - 1 - i) / (fade - 1);
    out[start + i] = Math.round(out[start + i]! * gain);
  }
  return out;
}

export function createCascadedClauseChunker(
  speed: number,
  modelId?: string,
): IncrementalTtsChunker {
  if (isFrameStreamingAutoregressiveTts(modelId)) {
    return new IncrementalTtsChunker({
      speed,
      firstClauseMinWeight: MOSS_FIRST_CLAUSE_MIN_WEIGHT,
      shortOpeningMinWeight: MOSS_SHORT_OPENING_MIN_WEIGHT,
      splitOpeningList: true,
      firstClauseForceWeight: MOSS_FIRST_CLAUSE_FORCE_WEIGHT,
      laterClauseMinWeight: MOSS_LATER_CLAUSE_MIN_WEIGHT,
      laterClauseMaxWeight: MOSS_LATER_CLAUSE_MAX_WEIGHT,
      splitFirstClauseOnComma: false,
    });
  }
  if (isWholeChunkSentenceTts(modelId)) {
    return new IncrementalTtsChunker({
      speed,
      firstClauseMinWeight: WHOLE_CHUNK_FIRST_CLAUSE_MIN_WEIGHT,
      firstClauseCommaMinWeight: WHOLE_CHUNK_COMMA_MIN_WEIGHT,
      laterClauseCommaMinWeight: WHOLE_CHUNK_COMMA_MIN_WEIGHT,
      laterUnspacedTargetWeight: WHOLE_CHUNK_LATER_CLAUSE_MIN_WEIGHT,
      firstClauseForceWeight: WHOLE_CHUNK_FIRST_CLAUSE_FORCE_WEIGHT,
      laterClauseMinWeight: WHOLE_CHUNK_LATER_CLAUSE_MIN_WEIGHT,
      laterClauseMaxWeight: WHOLE_CHUNK_LATER_CLAUSE_MAX_WEIGHT,
      splitFirstClauseOnComma: true,
    });
  }
  return new IncrementalTtsChunker({
    speed,
    firstClauseMinWeight: 10,
    firstClauseForceWeight: 26,
    laterClauseMinWeight: 24,
    laterClauseMaxWeight: 96,
    splitFirstClauseOnComma: true,
  });
}

export function mergeAdjacentClauses(
  first: EmittedSpeechClause,
  pendingClauses: EmittedSpeechClause[],
  maxWeight: number,
): EmittedSpeechClause {
  if (maxWeight <= 0 || first.index === 0) return first;
  // Merge adjacent already-buffered later clauses up to the engine's sentence
  // budget so MOSS preserves continuous prosody and Kokoro avoids extra fixed
  // ONNX call overhead and choppy mid-reply underruns.
  let mergedText = first.text;
  let mergedPauseAfterMs = first.pauseAfterMs;
  while (pendingClauses.length > 0) {
    const peek = pendingClauses[0]!;
    const candidate = joinSpeechSegments(mergedText, peek.text);
    if (weightedSpeechLength(candidate) > maxWeight) {
      break;
    }
    pendingClauses.shift();
    mergedText = candidate;
    mergedPauseAfterMs = peek.pauseAfterMs;
  }
  if (mergedText === first.text) return first;
  return {
    index: first.index,
    text: mergedText,
    pauseAfterMs: mergedPauseAfterMs,
  };
}

// Include the natural pause already available and count only queued requests.
function openingBuffer(params: ConsumeTurnTtsParams) {
  const { turnState, pendingClauses } = params;
  const opening = turnState.spokenLedger[0];
  const pause = turnState.pendingPause;
  if (
    !opening ||
    !pause ||
    !pendingClauses.length ||
    turnState.firstClauseSynthStartedAtMs === undefined ||
    turnState.firstAudioAtMs === undefined
  )
    return undefined;
  const elapsed =
    turnState.firstAudioAtMs - turnState.firstClauseSynthStartedAtMs;

  const firstWeight = Math.max(1, weightedSpeechLength(opening.text));
  const remaining = pendingClauses.slice();
  const quiet = remainingInterSegmentPauseMs(
    pause.pauseAfterMs,
    pause.emittedTrailingQuietSamples,
    REPLY_SAMPLE_RATE,
  );
  let available = opening.durationMs + quiet;
  let deficit = 0;
  let delay = 0;
  while (remaining.length && delay < MAX_EXTRA_PREBUFFER_MS) {
    const next = mergeAdjacentClauses(
      remaining.shift()!,
      remaining,
      turnState.mergeLaterMaxWeight,
    );
    const ratio = weightedSpeechLength(next.text) / firstWeight;
    // A fast opening can still run out before a much longer second clause.
    // Once that clause arrives the stream should keep up on its own.
    if (elapsed <= opening.durationMs) {
      return {
        delayMs: Math.min(
          MAX_EXTRA_PREBUFFER_MS,
          Math.max(0, Math.ceil(elapsed * ratio - available)),
        ),
        untilNextClause: true,
      };
    }
    // Carry spare time forward. Only a stream already behind needs
    // additional headroom for a longer request.
    const growth = elapsed * Math.max(0, ratio - 1);
    deficit += elapsed + growth - available;
    if (deficit > 0)
      delay = Math.max(delay, deficit + Math.min(deficit, growth));
    available = opening.durationMs + Math.min(quiet, next.pauseAfterMs);
  }
  return {
    delayMs: Math.min(MAX_EXTRA_PREBUFFER_MS, Math.ceil(delay)),
    untilNextClause: false,
  };
}

/**
 * Stages variable-length PCM chunks into exact 20 ms (480-sample) frames so
 * LiveVoiceWorker playout never receives ragged partial frames mid-clause.
 */
class ClauseFrameEmitter {
  readonly #stage = new Int16Array(REPLY_FRAME_SAMPLES);
  #staged = 0;

  push(
    pcm: Int16Array,
    isActive: () => boolean,
    onFrame: (frame: Int16Array) => void,
  ): boolean {
    let offset = 0;
    while (offset < pcm.length) {
      if (!isActive()) return false;
      const take = Math.min(
        REPLY_FRAME_SAMPLES - this.#staged,
        pcm.length - offset,
      );
      this.#stage.set(pcm.subarray(offset, offset + take), this.#staged);
      this.#staged += take;
      offset += take;
      if (this.#staged === REPLY_FRAME_SAMPLES) {
        this.#staged = 0;
        onFrame(this.#stage.slice());
      }
    }
    return true;
  }

  flush(isActive: () => boolean, onFrame: (frame: Int16Array) => void): void {
    if (this.#staged <= 0 || !isActive()) {
      this.#staged = 0;
      return;
    }
    const tail = this.#stage.slice(0, this.#staged);
    this.#staged = 0;
    onFrame(tail);
  }
}

interface ClausePlaybackState {
  readonly clause: EmittedSpeechClause;
  readonly caps: ClauseAudioCaps;
  readonly packed: boolean;
  readonly clauseAbort: AbortController;
  readonly framer: ClauseFrameEmitter;
  samples: number;
  generatedSamples: number;
  onset?: Int16Array;
  boundaryTail?: Int16Array;
  capReason:
    | "duration"
    | "post_speech_silence"
    | "no_progress"
    | "timeout"
    | "provider_error"
    | undefined;
  firstChunk: boolean;
}

// The opening buffer decides when a reply can start. This buffer only
// stages a later clause while enough of that same reply is still playing.
function stageClause(
  params: ConsumeTurnTtsParams,
  holdMs: number,
  replacing: boolean,
) {
  let staged: (string | Int16Array)[] | undefined =
    holdMs > 0 || replacing ? [] : undefined;
  const release = () => {
    const pending = staged;
    staged = undefined;
    if (!pending) return;
    for (const part of pending) {
      if (params.signal.aborted || !params.isActive()) return;
      if (typeof part === "string") params.onTextDelta(part);
      else params.onAudioDelta(part);
    }
  };
  const output: ConsumeTurnTtsParams = staged
    ? {
        ...params,
        onTextDelta: (text) => {
          if (staged) staged.push(text);
          else params.onTextDelta(text);
        },
        onAudioDelta: (pcm) => {
          if (!staged) return params.onAudioDelta(pcm);
          staged.push(pcm);
          if (replacing) release();
        },
      }
    : params;
  const releaseTimer = holdMs > 0 ? setTimeout(release, holdMs) : undefined;
  releaseTimer?.unref();
  return {
    output,
    release,
    pending: () => staged !== undefined,
    stopTimer: () => clearTimeout(releaseTimer),
  };
}

/**
 * Owns TTS warm-up, clause chunking, streaming synthesis with resampling and
 * silence/duration capping, boundary crossfade, and inter-clause pauses.
 */
export class CascadedTtsPlayer {
  readonly #sessionId: string;
  readonly #connectionId: string;
  readonly #config: CascadedTtsConfig;
  readonly #warmupAbort = new AbortController();
  #speed: number;
  #streamSupported: boolean;
  #contextId: string | undefined;

  constructor(
    sessionId: string,
    connectionId: string,
    config: CascadedTtsConfig,
  ) {
    this.#sessionId = sessionId;
    this.#connectionId = connectionId;
    this.#config = config;
    this.#speed = config.speed ?? 1.0;
    this.#streamSupported = Boolean(config.synthesizeStream);
  }

  setSpeed(speed: number): boolean {
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) return false;
    this.#speed = speed;
    return true;
  }

  createClauseChunker(): IncrementalTtsChunker {
    return createCascadedClauseChunker(this.#speed, this.#config.modelId);
  }

  createTurnState(params: {
    readonly turnId: string;
    readonly basePlaybackOffsetMs: number;
    readonly afterTool?: boolean;
    readonly update: boolean;
    readonly previousSpokenTail?: string;
    readonly spokenLedger: SpokenClauseLedgerEntry[];
  }): TtsTurnPlaybackState {
    const autoregressiveTts = isFrameStreamingAutoregressiveTts(
      this.#config.modelId,
    );
    const mergeLaterMaxWeight = autoregressiveTts
      ? MOSS_LATER_CLAUSE_MAX_WEIGHT
      : isWholeChunkSentenceTts(this.#config.modelId)
        ? // Recombine only a short tail, never two complete comma clauses.
          WHOLE_CHUNK_LATER_CLAUSE_MIN_WEIGHT
        : 0;
    // A tool introduces a new generation round within the same audible reply.
    if (autoregressiveTts && (!params.afterTool || !this.#contextId)) {
      this.#contextId =
        `${this.#sessionId}:${this.#connectionId}:${params.turnId}`.slice(-128);
    }
    return {
      autoregressiveTts,
      mergeLaterMaxWeight,
      ttsContextId: this.#contextId,
      incomplete: false,
      coldStart: !params.afterTool,
      update: params.update,
      lastCaption: params.previousSpokenTail || undefined,
      spokenLedger: params.spokenLedger,
      basePlaybackOffsetMs: params.basePlaybackOffsetMs,
      playedCursorMs: params.basePlaybackOffsetMs,
      previousTail: new Int16Array(0),
      pendingPause: undefined,
      audioStarted: false,
      firstAudioAtMs: undefined,
      firstClauseSynthStartedAtMs: undefined,
    };
  }

  #resetContext(state: TtsTurnPlaybackState): void {
    this.#contextId =
      `${this.#sessionId}:${this.#connectionId}:${randomUUID()}`.slice(-128);
    state.ttsContextId = this.#contextId;
  }

  startWarmup(isClosed: () => boolean): void {
    if (!this.#config.warmUp || isClosed()) return;
    const warmAbort = new AbortController();
    const onWarmupAbort = () => warmAbort.abort();
    this.#warmupAbort.signal.addEventListener("abort", onWarmupAbort, {
      once: true,
    });
    const input = {
      text: "ok",
      modelId: this.#config.modelId,
      voice: this.#config.voice,
      speed: this.#speed,
      useGpu: this.#config.useGpu,
      keepLoadedSeconds: this.#config.keepLoadedSeconds,
      signal: warmAbort.signal,
    };
    void (async () => {
      try {
        if (
          this.#streamSupported &&
          this.#config.synthesizeStream &&
          !isWholeChunkSentenceTts(this.#config.modelId)
        ) {
          try {
            // Stop immediately after the first frame so autoregressive TTS
            // warms its ONNX worker without ever risking a long tail holding
            // the worker lock when the user's first reply arrives.
            for await (const chunk of this.#config.synthesizeStream(input)) {
              if (chunk.pcm.length > 0) {
                warmAbort.abort();
                return;
              }
            }
            return;
          } catch (error) {
            if (warmAbort.signal.aborted) return;
            if (isLocalTtsStreamUnsupportedError(error)) {
              this.#streamSupported = false;
            } else {
              return;
            }
          }
        }
        await this.#config.synthesize(input);
      } catch {
        // Warm-up is best-effort; real turn synthesis reports errors if TTS is down.
      } finally {
        this.#warmupAbort.signal.removeEventListener("abort", onWarmupAbort);
      }
    })();
  }

  abortWarmup(): void {
    this.#warmupAbort.abort();
  }

  async consumeClauses(params: ConsumeTurnTtsParams): Promise<void> {
    const { turnState, signal } = params;
    const streaming = turnState.autoregressiveTts;
    if (
      (!streaming && !isWholeChunkSentenceTts(this.#config.modelId)) ||
      turnState.update ||
      turnState.playedCursorMs > 0
    ) {
      return this.#consume(params);
    }

    // Until the first batch is released, the session must still be listening.
    // Publishing audio_started early arms echo rejection and can lose a short
    // continuation. Hold the caption with the audio, never the next synthesis.
    let held: Array<string | Int16Array> | undefined = [];
    let releaseOnNextClause = false;
    let bufferedSamples = 0;
    let catchUpLimitMs: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(timer);
      const batch = held;
      held = undefined;
      if (!batch?.length || signal.aborted || !params.isActive()) return;
      turnState.firstAudioAtMs = performance.now();
      params.onAudioStarted();
      for (const item of batch) {
        if (signal.aborted || !params.isActive()) return;
        if (typeof item === "string") params.onTextDelta(item);
        else params.onAudioDelta(item);
      }
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      await this.#consume(
        {
          ...params,
          onAudioStarted: () => {
            if (streaming)
              timer = setTimeout(
                release,
                MAX_STREAM_START_MS - livePlaybackMaxWaitMs,
              );
          },
          onTextDelta: (text) => {
            if (!held) return params.onTextDelta(text);
            held.push(text);
            // The caption arrives with the first audio of each clause.
            if (releaseOnNextClause) release();
          },
          onAudioDelta: (pcm) => {
            if (!held) return params.onAudioDelta(pcm);
            held.push(pcm);
            if (!streaming || turnState.firstAudioAtMs === undefined) return;

            bufferedSamples += pcm.length;
            const bufferedMs = (bufferedSamples * 1_000) / REPLY_SAMPLE_RATE;
            if (bufferedMs < MOSS_START_BUFFER_MS) return;

            // After a slow start, allow for two more such stalls.
            // Freeze the target so a real-time stream can still reach it.
            const elapsed = performance.now() - turnState.firstAudioAtMs;
            catchUpLimitMs ??=
              MOSS_START_BUFFER_MS +
              2 * Math.max(0, elapsed - MOSS_START_BUFFER_MS);
            if (bufferedMs >= Math.min(elapsed, catchUpLimitMs)) release();
          },
        },
        () => {
          if (streaming) return release();
          const plan = openingBuffer(params);
          if (!plan?.delayMs) return release();
          releaseOnNextClause = plan.untilNextClause;
          timer = setTimeout(release, plan.delayMs);
        },
      );
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  async #consume(
    params: ConsumeTurnTtsParams,
    onOpening?: () => void,
  ): Promise<void> {
    while (!params.signal.aborted && params.isActive()) {
      const next = params.pendingClauses.shift();
      if (!next) {
        if (params.isLlmFinished()) break;
        await params.waitForClause();
        continue;
      }
      const clause = mergeAdjacentClauses(
        next,
        params.pendingClauses,
        params.turnState.mergeLaterMaxWeight,
      );
      await this.#playClause(params, clause);
      if (params.turnState.stopped) return;
      if (onOpening && params.turnState.audioStarted) {
        onOpening();
        onOpening = undefined;
      }
    }
  }

  async #playClause(
    params: ConsumeTurnTtsParams,
    clause: EmittedSpeechClause,
    retry?: { replacementMs?: number },
  ): Promise<void> {
    const { turnState } = params;
    if (turnState.pendingPause) {
      const pause = turnState.pendingPause;
      turnState.pendingPause = undefined;
      this.#emitInterClausePause(
        turnState,
        pause.pauseAfterMs,
        pause.emittedTrailingQuietSamples,
        params.signal,
        params.onAudioDelta,
      );
    }
    if (turnState.firstClauseSynthStartedAtMs === undefined) {
      turnState.firstClauseSynthStartedAtMs = performance.now();
    }

    const clauseAbort = new AbortController();
    const ttsText = prepareTtsClauseText(
      clause.text,
      turnState.autoregressiveTts,
    );
    const clauseStartMs = turnState.playedCursorMs;
    const capper = new LongSilenceCapper(REPLY_SAMPLE_RATE);
    const clauseState: ClausePlaybackState = {
      clause,
      // MOSS may ignore the speed setting and still emit normal-rate audio.
      caps: maxClauseAudioCaps(
        clause.text,
        turnState.autoregressiveTts ? Math.min(1, this.#speed) : this.#speed,
      ),
      packed:
        turnState.autoregressiveTts &&
        Array.from(sentenceBoundaries.segment(ttsText)).length > 1,
      clauseAbort,
      framer: new ClauseFrameEmitter(),
      samples: 0,
      generatedSamples: 0,
      capReason: undefined,
      firstChunk: true,
    };

    const moss = turnState.autoregressiveTts;
    const startedAt = performance.now();
    // While previous audio is still playing, a broken take can be replaced
    // without repeating words. Release early enough to keep playout fed.
    const holdMs =
      moss &&
      this.#streamSupported &&
      !retry &&
      turnState.firstAudioAtMs !== undefined
        ? turnState.firstAudioAtMs +
          clauseStartMs -
          turnState.basePlaybackOffsetMs -
          startedAt -
          MOSS_RELEASE_LEAD_MS
        : 0;
    const previousTail = turnState.previousTail;
    const previousCaption = turnState.lastCaption;
    const replacing = retry?.replacementMs !== undefined;
    const stage = stageClause(params, holdMs, replacing);
    try {
      await this.#synthesizeClause(
        stage.output,
        clauseState,
        capper,
        ttsText,
        startedAt,
        retry,
      );
    } finally {
      stage.stopTimer();
    }
    if (params.signal.aborted || !params.isActive()) return;
    // A caption or a partial frame is insufficient to replace playable audio.
    if (replacing && stage.pending() && clauseState.capReason) return;
    const remainingLeadMs = holdMs - (performance.now() - startedAt);
    if (
      stage.pending() &&
      remainingLeadMs > 0 &&
      clauseState.samples &&
      (clauseState.capReason === "no_progress" ||
        clauseState.capReason === "post_speech_silence")
    ) {
      // Only replace an unheard take. Keep it until the replacement actually
      // delivers audio, so an empty retry cannot erase the original words.
      const partialTail = turnState.previousTail;
      const partialCaption = turnState.lastCaption;
      turnState.previousTail = previousTail;
      turnState.lastCaption = previousCaption;
      this.#resetContext(turnState);
      await this.#playClause(params, clause, {
        replacementMs: Math.min(remainingLeadMs, MOSS_STREAM_IDLE_MS),
      });
      if (
        params.signal.aborted ||
        !params.isActive() ||
        turnState.playedCursorMs > clauseStartMs
      )
        return;
      turnState.previousTail = partialTail;
      turnState.lastCaption = partialCaption;
    }
    stage.release();
    // A final fraction of a silent frame can wake an already drained track
    // several seconds after the last word. Count only frames we delivered.
    const discardQuietTail =
      moss &&
      clauseState.capReason &&
      capper.currentQuietSamples >= REPLY_FRAME_SAMPLES;
    const droppedSamples = discardQuietTail
      ? clauseState.samples % REPLY_FRAME_SAMPLES
      : 0;
    clauseState.samples -= droppedSamples;
    if (!discardQuietTail && clauseState.samples) {
      clauseState.framer.flush(
        () => !params.signal.aborted && params.isActive(),
        params.onAudioDelta,
      );
    }
    if (clauseState.capReason) {
      // A stopped decoder cannot provide reliable continuation state.
      if (moss) this.#resetContext(turnState);
      if (
        moss &&
        !clauseState.samples &&
        !retry &&
        clauseState.capReason === "no_progress"
      ) {
        return this.#playClause(params, clause, {});
      }
      turnState.incomplete = true;
      if (!turnState.audioStarted && clauseState.capReason === "timeout")
        turnState.stopped = true;
    }
    if (clauseState.samples > 0) {
      const durationMs = (clauseState.samples * 1_000) / REPLY_SAMPLE_RATE;
      if (!clauseState.capReason) {
        turnState.spokenLedger.push({
          text: clause.text,
          startMs: clauseStartMs,
          durationMs,
        });
      }
      turnState.playedCursorMs += durationMs;
      turnState.pendingPause = {
        pauseAfterMs: clause.pauseAfterMs,
        emittedTrailingQuietSamples: Math.max(
          0,
          capper.emittedTrailingQuietSamples - droppedSamples,
        ),
      };
    }
  }

  async #synthesizeClause(
    params: ConsumeTurnTtsParams,
    clauseState: ClausePlaybackState,
    capper: LongSilenceCapper,
    ttsText: string,
    startedAt: number,
    retry?: { replacementMs?: number },
  ): Promise<void> {
    const { turnState } = params;
    const moss = turnState.autoregressiveTts;
    const { clauseAbort } = clauseState;

    const onTurnAbort = () => clauseAbort.abort();
    params.signal.addEventListener("abort", onTurnAbort, { once: true });
    const detachAbort = () =>
      params.signal.removeEventListener("abort", onTurnAbort);

    let firstVoicedMs: number | undefined;
    let firstChunkAt: number | undefined;
    let lastChunkAt: number | undefined;
    let maxChunkGapMs = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = (ms: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        clauseState.capReason = "timeout";
        clauseAbort.abort();
      }, ms);
      deadline.unref();
    };
    const chunks = this.#streamClausePcm(
      ttsText,
      clauseAbort.signal,
      turnState.ttsContextId,
      () => {
        // A normal batch has its own timeout. A speculative replacement
        // must still yield to its playable backup before the track drains.
        if (retry?.replacementMs === undefined) clearTimeout(deadline);
      },
    );
    if (moss && this.#streamSupported) {
      armDeadline(
        retry?.replacementMs ??
          (turnState.coldStart ? MOSS_FIRST_CHUNK_MS : MOSS_STREAM_IDLE_MS),
      );
      turnState.coldStart = false;
    }
    try {
      for await (const rawPcm of chunks) {
        if (params.signal.aborted || !params.isActive()) return;
        if (clauseState.capReason) break;
        const now = performance.now();
        const first = firstChunkAt === undefined;
        firstChunkAt ??= now;
        if (lastChunkAt !== undefined)
          maxChunkGapMs = Math.max(maxChunkGapMs, now - lastChunkAt);
        lastChunkAt = now;
        const voicedBefore = capper.voicedSamples;
        this.#consumeRawPcmSlices(
          params,
          clauseState,
          capper,
          rawPcm,
          now - firstChunkAt,
        );
        if (capper.voicedSamples > 0)
          firstVoicedMs ??= Math.round(now - startedAt);
        if (clauseState.capReason) break;
        // Slow trickles of silence must not keep a stalled decoder alive.
        if (moss && this.#streamSupported) {
          const replacing = retry?.replacementMs !== undefined;
          if (replacing && clauseState.samples < REPLY_FRAME_SAMPLES) continue;
          if (capper.voicedSamples > voicedBefore) {
            if (!voicedBefore || replacing) armDeadline(MOSS_STREAM_IDLE_MS);
            else deadline?.refresh();
          } else if (!retry && first) armDeadline(MOSS_STREAM_IDLE_MS);
        }
      }
    } catch (error) {
      if (
        moss &&
        error instanceof VoiceFailure &&
        (error.code === "local_tts_empty_audio" ||
          error.code === "local_tts_synthesize_empty_audio") &&
        !clauseState.samples
      ) {
        clauseState.capReason ??= "no_progress";
      } else if (!clauseAbort.signal.aborted && params.isActive()) {
        params.onProviderError(
          error instanceof Error
            ? error.message.slice(0, 200)
            : "TTS synthesis failed",
        );
        clauseState.capReason = "provider_error";
      }
    } finally {
      clearTimeout(deadline);
      detachAbort();
    }
    if (params.signal.aborted || !params.isActive()) return;
    if (!clauseState.capReason) {
      const tail = capper.flush();
      if (!moss || capper.voicedSamples > 0) {
        this.#emitClauseAudioChunk(params, clauseState, tail, false, true);
      }
    }
    if (moss && !clauseState.samples) {
      clauseState.capReason ??= "no_progress";
    }
    if (moss || clauseState.capReason) {
      this.#logClause(clauseState, capper, {
        synthMs: Math.round(performance.now() - startedAt),
        firstVoicedMs,
        maxChunkGapMs: Math.round(maxChunkGapMs),
        retry: !!retry,
      });
    }
  }

  #consumeRawPcmSlices(
    params: ConsumeTurnTtsParams,
    clauseState: ClausePlaybackState,
    capper: LongSilenceCapper,
    rawPcm: Int16Array,
    streamElapsedMs: number,
  ): void {
    const moss = params.turnState.autoregressiveTts;
    const stride = moss ? MOSS_WINDOW_SAMPLES : SILENCE_INSPECT_SLICE_SAMPLES;
    for (let offset = 0; offset < rawPcm.length; offset += stride) {
      const slice = rawPcm.subarray(offset, offset + stride);
      const capped = capper.push(slice);
      const inPackedSpeech = clauseState.packed && capper.voicedSamples > 0;
      const hitSilenceAbort =
        params.turnState.autoregressiveTts &&
        !inPackedSpeech &&
        capper.voicedSamples >=
          clauseState.caps.minVoicedBeforeSilenceAbortSamples &&
        capper.currentQuietSamples >=
          clauseState.caps.postSpeechSilenceAbortSamples;
      // Trimmed pauses do not consume the remaining speech budget. Still bound
      // the total input even if the decoder alternates quiet and short noises.
      const hitDurationCap = params.turnState.autoregressiveTts
        ? capper.rawSamples > MOSS_MAX_RAW_SAMPLES
        : capper.rawSamples >= clauseState.caps.maxRawSamples;
      if (params.turnState.autoregressiveTts) {
        // A fast decoder can emit seconds of quiet while the listener waits
        // less than one second. Allow that only during a fast start.
        const fastPrefix =
          !capper.voicedSamples && streamElapsedMs < MAX_STREAM_START_MS;
        const quietLimit =
          inPackedSpeech || fastPrefix
            ? MOSS_PACKED_QUIET_SAMPLES
            : MOSS_MAX_QUIET_SAMPLES;
        if (
          (!hitSilenceAbort && capper.currentQuietSamples >= quietLimit) ||
          (!capper.voicedSamples && hitDurationCap)
        ) {
          clauseState.capReason = "no_progress";
          clauseState.clauseAbort.abort();
          break;
        }
        // A silent prefix is not a first word. Only release captions and
        // playout once the stream actually crosses the quiet floor.
        if (!capper.voicedSamples) {
          // Preserve quiet consonants across packet boundaries. Older quiet
          // samples can be replaced by the normal wake-up padding.
          if (capped.length) {
            const onset = clauseState.onset ?? new Int16Array(0);
            const joined = new Int16Array(onset.length + capped.length);
            joined.set(onset);
            joined.set(capped, onset.length);
            clauseState.onset = joined.subarray(
              Math.max(0, joined.length - MOSS_ONSET_SAMPLES),
            );
          }
          continue;
        }
      }
      if (
        this.#emitClauseAudioChunk(
          params,
          clauseState,
          capped,
          !hitSilenceAbort && hitDurationCap,
        )
      ) {
        break;
      }
      if (hitSilenceAbort) {
        clauseState.capReason = "post_speech_silence";
        clauseState.clauseAbort.abort();
        break;
      }
      if (hitDurationCap) {
        clauseState.capReason = "duration";
        clauseState.clauseAbort.abort();
        break;
      }
    }
  }

  #emitClauseAudioChunk(
    params: ConsumeTurnTtsParams,
    clauseState: ClausePlaybackState,
    capped: Int16Array,
    forceFadeAndCut: boolean,
    final = false,
  ): boolean {
    // At an exact boundary, distinguish a natural end from overflow before
    // fading and declaring a cutoff. Hold only the final inspection window.
    if (
      clauseState.boundaryTail &&
      (final || capped.length || forceFadeAndCut)
    ) {
      forceFadeAndCut ||= capped.length > 0;
      capped = clauseState.boundaryTail;
      clauseState.boundaryTail = undefined;
    }
    if (
      capped.length === 0 ||
      clauseState.capReason ||
      params.signal.aborted ||
      !params.isActive()
    ) {
      return clauseState.capReason !== undefined;
    }
    const { turnState } = params;
    const remaining =
      clauseState.caps.maxRawSamples - clauseState.generatedSamples;
    if (remaining <= 0) {
      clauseState.capReason ??= "duration";
      clauseState.clauseAbort.abort();
      return true;
    }
    if (
      !forceFadeAndCut &&
      !final &&
      turnState.autoregressiveTts &&
      capped.length === remaining
    ) {
      clauseState.boundaryTail = capped;
      return false;
    }
    let bounded = capped;
    if (capped.length > remaining || forceFadeAndCut) {
      const take = Math.min(capped.length, remaining);
      bounded = applyTailFadeOut(capped.subarray(0, take));
      clauseState.capReason ??= "duration";
      clauseState.clauseAbort.abort();
    }
    const generated = bounded.length;
    if (clauseState.onset) {
      const onset = clauseState.onset;
      clauseState.onset = undefined;
      const joined = new Int16Array(onset.length + bounded.length);
      joined.set(onset);
      joined.set(bounded, onset.length);
      bounded = joined;
    }
    const smoothed =
      clauseState.firstChunk && turnState.previousTail.length > 0
        ? applyBoundaryCrossfade(
            turnState.previousTail,
            bounded,
            CROSSFADE_TAIL_SAMPLES,
          )
        : !turnState.audioStarted && turnState.autoregressiveTts
          ? ensureLeadingReplySilence(bounded, REPLY_SAMPLE_RATE)
          : bounded;
    clauseState.firstChunk = false;

    if (!turnState.audioStarted) {
      turnState.audioStarted = true;
      turnState.firstAudioAtMs = performance.now();
      params.onAudioStarted();
    }

    if (clauseState.samples === 0) {
      this.#emitClauseTextDelta(params, clauseState.clause.text);
    }

    const ok = clauseState.framer.push(
      smoothed,
      () => !params.signal.aborted && params.isActive(),
      params.onAudioDelta,
    );
    if (!ok) return true;

    // Startup padding advances playback, never the model's speech budget.
    clauseState.generatedSamples += generated;
    clauseState.samples += smoothed.length;
    const tailLen = Math.min(CROSSFADE_TAIL_SAMPLES, smoothed.length);
    turnState.previousTail = smoothed.slice(smoothed.length - tailLen);
    return clauseState.capReason !== undefined;
  }

  #emitClauseTextDelta(params: ConsumeTurnTtsParams, clauseText: string): void {
    const { turnState } = params;
    const prevSpoken = turnState.lastCaption;
    turnState.lastCaption = clauseText;
    const needsSpace =
      prevSpoken !== undefined &&
      !isUnspacedScriptCodePoint(lastCodePoint(prevSpoken)) &&
      !/^\s/u.test(clauseText);
    params.onTextDelta(needsSpace ? ` ${clauseText}` : clauseText);
  }

  #logClause(
    clauseState: ClausePlaybackState,
    capper: LongSilenceCapper,
    timing: {
      synthMs: number;
      firstVoicedMs?: number;
      maxChunkGapMs: number;
      retry: boolean;
    },
  ): void {
    safeLogInfo(
      {
        voiceSessionId: this.#sessionId,
        modelId: this.#config.modelId,
        clauseIndex: clauseState.clause.index,
        capReason: clauseState.capReason,
        ...timing,
        rawDurationMs: Math.round(
          (capper.rawSamples * 1_000) / REPLY_SAMPLE_RATE,
        ),
        silenceTrimmedMs: Math.round(
          (capper.trimmedSamples * 1_000) / REPLY_SAMPLE_RATE,
        ),
        voicedDurationMs: Math.round(
          (capper.voicedSamples * 1_000) / REPLY_SAMPLE_RATE,
        ),
        cappedDurationMs: Math.round(
          (clauseState.samples * 1_000) / REPLY_SAMPLE_RATE,
        ),
      },
      clauseState.capReason
        ? "Voice cascaded live TTS clause capped"
        : "Voice cascaded live TTS clause metrics",
    );
  }

  #emitInterClausePause(
    turnState: TtsTurnPlaybackState,
    clausePauseAfterMs: number,
    emittedTrailingQuietSamples: number,
    signal: AbortSignal,
    onAudioDelta: (pcm: Int16Array) => void,
  ): void {
    // Add natural inter-clause pause right before the next clause plays,
    // deducting trailing quiet audio already emitted by the prior clause.
    // Autoregressive continuation (MOSS with contextId) synthesizes its own
    // natural sentence breath, so keep the artificial floor compact.
    const targetPauseMs = turnState.ttsContextId
      ? Math.min(clausePauseAfterMs, MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS)
      : clausePauseAfterMs;
    const remainingPauseMs = remainingInterSegmentPauseMs(
      targetPauseMs,
      emittedTrailingQuietSamples,
      REPLY_SAMPLE_RATE,
    );
    const pauseSamples = Math.round(
      (remainingPauseMs * REPLY_SAMPLE_RATE) / 1_000,
    );
    if (pauseSamples <= 0 || signal.aborted) return;
    const pausePcm = new Int16Array(pauseSamples);
    const lastSample =
      turnState.previousTail[turnState.previousTail.length - 1] ?? 0;
    if (lastSample !== 0) {
      const fadeLen = Math.min(CROSSFADE_TAIL_SAMPLES, pauseSamples);
      for (let i = 0; i < fadeLen; i += 1) {
        const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeLen));
        pausePcm[i] = Math.round(lastSample * gain);
      }
    }
    for (
      let pauseOffset = 0;
      pauseOffset < pausePcm.length;
      pauseOffset += REPLY_FRAME_SAMPLES
    ) {
      onAudioDelta(
        pausePcm.slice(
          pauseOffset,
          Math.min(pausePcm.length, pauseOffset + REPLY_FRAME_SAMPLES),
        ),
      );
    }
    turnState.playedCursorMs += remainingPauseMs;
    turnState.previousTail = new Int16Array(CROSSFADE_TAIL_SAMPLES);
  }

  async *#streamClausePcm(
    text: string,
    signal: AbortSignal,
    contextId: string | undefined,
    onBatchFallback: () => void,
  ): AsyncIterable<Int16Array> {
    const input = {
      text,
      modelId: this.#config.modelId,
      voice: this.#config.voice,
      speed: this.#speed,
      useGpu: this.#config.useGpu,
      keepLoadedSeconds: this.#config.keepLoadedSeconds,
      ...(contextId ? { contextId } : {}),
      signal,
    };
    const streamFn = this.#config.synthesizeStream;
    if (
      this.#streamSupported &&
      streamFn &&
      !isWholeChunkSentenceTts(this.#config.modelId)
    ) {
      let resampler: StreamingPcm16Resampler | undefined;
      let resamplerRate: number | undefined;
      let received = false;
      try {
        for await (const chunk of streamFn(input)) {
          if (signal.aborted) return;
          if (chunk.pcm.length === 0) continue;
          received = true;
          if (chunk.sampleRate === REPLY_SAMPLE_RATE) {
            yield chunk.pcm;
          } else {
            if (!resampler || resamplerRate !== chunk.sampleRate) {
              resampler = new StreamingPcm16Resampler(
                chunk.sampleRate,
                REPLY_SAMPLE_RATE,
              );
              resamplerRate = chunk.sampleRate;
            }
            const resampled = resampler.pushSamples(chunk.pcm);
            if (resampled.length > 0) yield resampled;
          }
        }
        if (resampler && !signal.aborted) {
          const tail = resampler.flush();
          if (tail.length > 0) yield tail;
        }
        return;
      } catch (error) {
        if (signal.aborted) return;
        if (!received && isLocalTtsStreamUnsupportedError(error)) {
          this.#streamSupported = false;
          onBatchFallback();
        } else {
          throw error;
        }
      }
    }
    const result: LocalTTSSynthesizeOutput =
      await this.#config.synthesize(input);
    if (!signal.aborted && result.pcm.length > 0) {
      yield resamplePcm16(result.pcm, result.sampleRate, REPLY_SAMPLE_RATE);
    }
  }
}
