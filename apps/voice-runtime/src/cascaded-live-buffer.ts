import type { ConsumeTurnTtsParams } from "./cascaded-live-tts.js";
import {
  MAX_STREAM_START_MS,
  REPLY_FRAME_SAMPLES,
} from "./cascaded-live-pcm.js";
import type { EmittedSpeechClause } from "./incremental-tts-chunker.js";
import {
  livePlaybackMaxWaitMs,
  livePlaybackPrebufferMs,
} from "./live-session.js";
import { DICTATION_TTS_TARGET_SAMPLE_RATE as REPLY_SAMPLE_RATE } from "./local-tts.js";
import { joinSpeechSegments, weightedSpeechLength } from "./tts-text.js";
import {
  MIN_LEADING_REPLY_SILENCE_MS,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";

// Padding protects the opening syllable during track wake-up. It does not
// demonstrate that the synthesizer can keep up with playback.
const MOSS_START_BUFFER_MS =
  livePlaybackPrebufferMs + MIN_LEADING_REPLY_SILENCE_MS;
const MAX_EXTRA_PREBUFFER_MS = 1_000;
const FRAME_MS = (REPLY_FRAME_SAMPLES * 1_000) / REPLY_SAMPLE_RATE;

export function mergeAdjacentClauses(
  first: EmittedSpeechClause,
  pendingClauses: EmittedSpeechClause[],
  maxWeight: number,
): EmittedSpeechClause {
  if (maxWeight <= 0 || first.index === 0) return first;
  // Whole-clause engines can combine a short queued tail to save a model call.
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
    turnState.firstPcmAtMs === undefined
  )
    return undefined;
  const elapsed =
    turnState.firstPcmAtMs - turnState.firstClauseSynthStartedAtMs;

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

// The opening buffer decides when a reply can start. This buffer only
// stages a later clause while enough of that same reply is still playing.
export function stageClause(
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

export async function bufferOpening(
  params: ConsumeTurnTtsParams,
  consume: (
    output: ConsumeTurnTtsParams,
    onOpening: () => void,
  ) => Promise<void>,
  reserveMs: number,
): Promise<number> {
  const { turnState, signal } = params;
  const streaming = turnState.autoregressiveTts;
  // Until the first batch is released, the session must still be listening.
  // Publishing audio_started early arms echo rejection and can lose a short
  // continuation. Hold the caption with the audio, never the next synthesis.
  let held: Array<string | Int16Array> | undefined = [];
  let releaseOnNextClause = false;
  let deliveredSamples = 0;
  let deficitMs = -Infinity;
  let extraTargetMs: number | undefined;
  let catchUpLimitMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    const batch = held;
    held = undefined;
    if (!batch?.length || signal.aborted || !params.isActive()) return;
    params.onAudioStarted();
    for (const item of batch) {
      if (signal.aborted || !params.isActive()) return;
      if (typeof item === "string") params.onTextDelta(item);
      else params.onAudioDelta(item);
    }
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    await consume(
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
          const previousMs = (deliveredSamples * 1_000) / REPLY_SAMPLE_RATE;
          deliveredSamples += pcm.length;
          if (!held) {
            // Measure the deficit at the sink, after tentative input and
            // staging holds. Only released audio can keep the track fed.
            if (streaming && turnState.firstAudioAtMs !== undefined) {
              deficitMs = Math.max(
                deficitMs,
                performance.now() - turnState.firstAudioAtMs - previousMs,
              );
            }
            return params.onAudioDelta(pcm);
          }
          held.push(pcm);
          if (!streaming || turnState.firstPcmAtMs === undefined) return;

          const bufferedMs = (deliveredSamples * 1_000) / REPLY_SAMPLE_RATE;
          if (bufferedMs < MOSS_START_BUFFER_MS) return;

          // After a slow start, allow for two more such stalls.
          // Freeze the target so a real-time stream can still reach it.
          const elapsed = performance.now() - turnState.firstPcmAtMs;
          catchUpLimitMs ??=
            MOSS_START_BUFFER_MS +
            2 * Math.max(0, elapsed - MOSS_START_BUFFER_MS);
          if (bufferedMs < Math.min(elapsed, catchUpLimitMs)) return;
          if (extraTargetMs === undefined) {
            // Exclude the synthetic lead-in when judging whether filling
            // the track took twice its playback time.
            const started = turnState.firstClauseSynthStartedAtMs;
            const startup =
              started === undefined ? 0 : performance.now() - started;
            const slowQueue =
              params.pendingClauses.length > 0 &&
              startup > 2 * livePlaybackPrebufferMs;
            extraTargetMs = slowQueue ? MAX_EXTRA_PREBUFFER_MS : reserveMs;
            if (!extraTargetMs) return release();
            // A continuation can take longer to start than the opening.
            // Allow half an interval for jitter without scaling past stalls.
            const delay = slowQueue
              ? Math.max(1.5 * startup, reserveMs)
              : reserveMs;
            const remaining =
              MAX_STREAM_START_MS - livePlaybackMaxWaitMs - elapsed;
            if (remaining <= 0) return release();
            clearTimeout(timer);
            timer = setTimeout(
              release,
              Math.min(remaining, MAX_EXTRA_PREBUFFER_MS, delay),
            );
          }
          if (bufferedMs >= MOSS_START_BUFFER_MS + extraTargetMs) release();
        },
      },
      () => {
        if (streaming) {
          if (!extraTargetMs || !params.pendingClauses.length) release();
          return;
        }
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
  if (
    !streaming ||
    signal.aborted ||
    turnState.incomplete ||
    !params.isActive() ||
    !deliveredSamples
  )
    return reserveMs;
  // A turn that barely avoided a gap still needs the reserve. Keep one
  // frame of headroom when reducing it so repeated stalls do not oscillate.
  if (deficitMs >= FRAME_MS)
    return Math.min(
      MAX_EXTRA_PREBUFFER_MS,
      reserveMs + Math.ceil(deficitMs) + FRAME_MS,
    );
  return deficitMs <= -2 * FRAME_MS
    ? Math.max(0, reserveMs - FRAME_MS)
    : reserveMs;
}
