import { stripMarkdownForTts } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalTtsSynthesizeResponse,
  TeamHubVoiceTtsEngine,
} from "@/features/teamhub/teamhub-types";

import {
  preferredSystemVoiceLanguages,
  resolvePlayableSystemVoice,
} from "./voice-tts-copy";
import { synthesizeLocalComputerTts } from "./voice-tts-queries";

export { stripMarkdownForTts };

export interface TtsPlayOptions {
  readonly client?: TeamHubClient;
  readonly computerId?: string;
  readonly engine: TeamHubVoiceTtsEngine;
  readonly modelId?: string;
  readonly onProgress?: (state: TtsPlaybackState) => void;
  readonly preferredLanguages?: readonly string[];
  readonly sampleRate?: number;
  readonly speed: number;
  /** Optional bundled static audio clip URL for instant zero-cold-start preview. */
  readonly staticPreviewUrl?: string;
  readonly tenantId?: string;
  readonly text: string;
  readonly useGpu?: boolean;
  readonly voice?: string;
  readonly volume: number;
}

export interface SplitTtsTextChunksOptions {
  readonly maxChars?: number;
  readonly modelId?: string;
  readonly sampleRate?: number;
  readonly speed?: number;
}

export type TtsPlaybackStatus = "idle" | "synthesizing" | "playing";

export interface TtsPlaybackState {
  readonly device?: string;
  readonly status: TtsPlaybackStatus;
}

// Local TTS WAV ceiling is 2.6 MB per request (~27s at 48 kHz mono PCM16,
// ~55s at 24 kHz). Budget weighted speech units so every chunk stays well
// under ~12-20s even for dense non-ASCII scripts at 48 kHz and 0.5x speed.
const BASE_LOCAL_CHUNK_WEIGHT_AT_24KHZ = 300;
const CONSERVATIVE_DEFAULT_SAMPLE_RATE = 48_000;
const MIN_CHUNK_WEIGHT = 24;
// Keep each Web Speech utterance around 7-10s (~55 CJK / ~200 ASCII chars) so
// Chromium and Electron never hit the ~15s speechSynthesis stall on long reads.
const MAX_SYSTEM_CHUNK_CHARS = 200;
const SYSTEM_VOICES_WAIT_MS = 250;
const NON_ASCII_SPEECH_WEIGHT = 3.5;

function charSpeechWeight(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return code > 0x7f ? NON_ASCII_SPEECH_WEIGHT : 1;
}

function weightedSpeechLength(text: string): number {
  let total = 0;
  for (const ch of text) {
    total += charSpeechWeight(ch);
  }
  return total;
}

function resolveChunkWeightBudget(
  maxCharsOrOptions?: number | SplitTtsTextChunksOptions,
): number {
  if (typeof maxCharsOrOptions === "number") {
    return Math.max(1, maxCharsOrOptions);
  }
  if (
    maxCharsOrOptions?.maxChars !== undefined &&
    Number.isFinite(maxCharsOrOptions.maxChars)
  ) {
    return Math.max(1, maxCharsOrOptions.maxChars);
  }
  const sampleRate =
    maxCharsOrOptions?.sampleRate !== undefined &&
    Number.isFinite(maxCharsOrOptions.sampleRate) &&
    maxCharsOrOptions.sampleRate > 0
      ? maxCharsOrOptions.sampleRate
      : CONSERVATIVE_DEFAULT_SAMPLE_RATE;
  const sampleRateScale = 24_000 / Math.max(24_000, sampleRate);
  const speedScale =
    maxCharsOrOptions?.speed !== undefined &&
    Number.isFinite(maxCharsOrOptions.speed)
      ? clamp(maxCharsOrOptions.speed, 0.5, 1.0)
      : 1.0;
  return Math.max(
    MIN_CHUNK_WEIGHT,
    Math.floor(BASE_LOCAL_CHUNK_WEIGHT_AT_24KHZ * sampleRateScale * speedScale),
  );
}

function joinSegments(left: string, right: string): string {
  if (!left) return right;
  const lastCode = left.codePointAt(left.length - 1) ?? 0;
  return lastCode > 0x7f ? `${left}${right}` : `${left} ${right}`;
}

function splitByWeight(text: string, maxWeight: number): string[] {
  const result: string[] = [];
  let buffer = "";
  let weight = 0;
  for (const ch of text) {
    const chWeight = charSpeechWeight(ch);
    if (buffer && weight + chWeight > maxWeight) {
      result.push(buffer.trim());
      buffer = ch;
      weight = chWeight;
    } else {
      buffer += ch;
      weight += chWeight;
    }
  }
  const tail = buffer.trim();
  if (tail) result.push(tail);
  return result;
}

function splitOversizedSegment(segment: string, maxWeight: number): string[] {
  const clauses = segment
    .split(/(?<=[,;:\u3001\uff0c\uff1b\uff1a\u2014])\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const pieces: string[] = [];
  for (const clause of clauses) {
    if (weightedSpeechLength(clause) <= maxWeight) {
      pieces.push(clause);
      continue;
    }
    const words = clause.split(/\s+/u).filter((part) => part.length > 0);
    if (words.length > 1) {
      let current = "";
      for (const word of words) {
        if (weightedSpeechLength(word) > maxWeight) {
          if (current) {
            pieces.push(current);
            current = "";
          }
          pieces.push(...splitByWeight(word, maxWeight));
          continue;
        }
        const candidate = current ? `${current} ${word}` : word;
        if (weightedSpeechLength(candidate) > maxWeight) {
          if (current) pieces.push(current);
          current = word;
        } else {
          current = candidate;
        }
      }
      if (current) pieces.push(current);
    } else {
      pieces.push(...splitByWeight(clause, maxWeight));
    }
  }

  return packSegments(pieces, maxWeight);
}

function packSegments(
  segments: readonly string[],
  maxWeight: number,
): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const candidate = joinSegments(current, trimmed);
    if (weightedSpeechLength(candidate) > maxWeight) {
      if (current) chunks.push(current);
      current = trimmed;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Splits long replies into bounded chunks on sentence and clause boundaries so
 * every local TTS synthesis call stays safely inside the 2.6 MB WAV ceiling
 * (including dense non-ASCII scripts at 48 kHz and slow playback speeds) and
 * starts playback with lower time-to-first-audio.
 */
export function splitTtsTextChunks(
  text: string,
  maxCharsOrOptions?: number | SplitTtsTextChunksOptions,
): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  const maxWeight = resolveChunkWeightBudget(maxCharsOrOptions);
  if (weightedSpeechLength(normalized) <= maxWeight) return [normalized];

  const sentences = normalized
    .split(/(?<=[.!?\u3002\uff01\uff1f\n])\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const bounded: string[] = [];
  for (const sentence of sentences) {
    if (weightedSpeechLength(sentence) <= maxWeight) {
      bounded.push(sentence);
    } else {
      bounded.push(...splitOversizedSegment(sentence, maxWeight));
    }
  }
  return packSegments(bounded, maxWeight);
}

export function decodeBase64AudioToBlobUrl(
  base64Audio: string,
  contentType = "audio/wav",
): string {
  const binary = atob(base64Audio);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: contentType });
  return URL.createObjectURL(blob);
}

export interface VoiceTtsPlayer {
  play(options: TtsPlayOptions): Promise<void>;
  stop(): void;
}

type PrefetchOutcome =
  | { readonly ok: true; readonly value: TeamHubLocalTtsSynthesizeResponse }
  | { readonly ok: false; readonly error: unknown };

interface PrefetchHandle {
  readonly isSettled: () => boolean;
  readonly promise: Promise<PrefetchOutcome>;
}

/**
 * Single-active playback controller for both Local TTS WAV playback and
 * browser Web Speech (`window.speechSynthesis`) with 1-chunk lookahead
 * prefetch and clean abort / object URL disposal.
 */
export function createVoiceTtsPlayer(): VoiceTtsPlayer {
  let activeAbort: AbortController | null = null;
  let activeAudio: HTMLAudioElement | null = null;
  let activeObjectUrl: string | null = null;
  let activeRunId = 0;
  let activeUtterance: SpeechSynthesisUtterance | null = null;
  let currentVolume = 1;
  let settleActiveWait: (() => void) | null = null;

  function settlePendingWait() {
    const settle = settleActiveWait;
    settleActiveWait = null;
    settle?.();
  }

  function cleanupAudio() {
    if (activeAudio) {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      try {
        activeAudio.pause();
      } catch {
        // Ignore jsdom or already-stopped element errors.
      }
      activeAudio = null;
    }
    if (activeObjectUrl) {
      URL.revokeObjectURL(activeObjectUrl);
      activeObjectUrl = null;
    }
  }

  function stop() {
    activeRunId += 1;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    cleanupAudio();
    if (activeUtterance) {
      activeUtterance.onend = null;
      activeUtterance.onerror = null;
      activeUtterance = null;
    }
    if (
      "speechSynthesis" in globalThis &&
      typeof globalThis.speechSynthesis?.cancel === "function"
    ) {
      try {
        globalThis.speechSynthesis.cancel();
      } catch {
        // Ignore browser cancel errors when idle.
      }
    }
    settlePendingWait();
  }

  async function playAudioUrl(
    url: string,
    runId: number,
    audioOptions?: {
      readonly playbackRate?: number;
      readonly revokeOnCleanup?: boolean;
    },
  ): Promise<void> {
    if (runId !== activeRunId) return;
    cleanupAudio();
    activeObjectUrl = audioOptions?.revokeOnCleanup ? url : null;
    const audio = new Audio(url);
    audio.volume = currentVolume;
    if (audioOptions?.playbackRate !== undefined) {
      audio.playbackRate = audioOptions.playbackRate;
    }
    activeAudio = audio;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (settleActiveWait === cancelWait) {
          settleActiveWait = null;
        }
        cleanupAudio();
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };
      const cancelWait = () => finish();
      settleActiveWait = cancelWait;

      audio.onended = () => finish();
      audio.onerror = () => finish(new Error("Audio playback failed"));
      void Promise.resolve(audio.play()).catch((err: unknown) => {
        if (runId !== activeRunId) {
          finish();
          return;
        }
        finish(err instanceof Error ? err : new Error("Audio playback failed"));
      });
    });
  }

  async function playLocalChunk(
    response: TeamHubLocalTtsSynthesizeResponse,
    runId: number,
  ): Promise<void> {
    if (runId !== activeRunId) return;
    const url = decodeBase64AudioToBlobUrl(
      response.audio_wav_base64,
      response.content_type || "audio/wav",
    );
    await playAudioUrl(url, runId, { revokeOnCleanup: true });
  }

  async function playSystemSpeech(
    chunks: readonly string[],
    options: TtsPlayOptions,
    runId: number,
  ): Promise<void> {
    if (
      !("speechSynthesis" in globalThis) ||
      !globalThis.speechSynthesis ||
      typeof SpeechSynthesisUtterance === "undefined"
    ) {
      throw new Error("SYSTEM_SPEECH_UNSUPPORTED");
    }
    const synth = globalThis.speechSynthesis;
    synth.cancel();
    options.onProgress?.({ status: "playing" });

    let voices = typeof synth.getVoices === "function" ? synth.getVoices() : [];
    if (
      voices.length === 0 &&
      typeof synth.getVoices === "function" &&
      typeof synth.addEventListener === "function" &&
      typeof synth.removeEventListener === "function"
    ) {
      voices = await new Promise<SpeechSynthesisVoice[]>((resolve) => {
        let done = false;
        const finish = (list: SpeechSynthesisVoice[]) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          synth.removeEventListener("voiceschanged", onChanged);
          if (settleActiveWait === cancelWait) {
            settleActiveWait = null;
          }
          resolve(list);
        };
        const onChanged = () => {
          const loaded = synth.getVoices();
          if (loaded.length > 0) finish(loaded);
        };
        const cancelWait = () => finish([]);
        settleActiveWait = cancelWait;
        const timer = setTimeout(
          () => finish(synth.getVoices()),
          SYSTEM_VOICES_WAIT_MS,
        );
        synth.addEventListener("voiceschanged", onChanged);
      });
      if (runId !== activeRunId) return;
    }
    const matchedVoice = resolvePlayableSystemVoice(
      voices,
      options.voice,
      options.preferredLanguages ?? preferredSystemVoiceLanguages(),
    );

    for (const chunk of chunks) {
      if (runId !== activeRunId) return;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const utterance = new SpeechSynthesisUtterance(chunk);
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (settleActiveWait === cancelWait) {
            settleActiveWait = null;
          }
          if (activeUtterance === utterance) {
            activeUtterance = null;
          }
          utterance.onend = null;
          utterance.onerror = null;
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        };
        const cancelWait = () => finish();
        settleActiveWait = cancelWait;
        activeUtterance = utterance;

        utterance.rate = clamp(options.speed, 0.5, 2.0);
        utterance.volume = currentVolume;
        if (matchedVoice) {
          utterance.voice = matchedVoice;
          utterance.lang = matchedVoice.lang;
        }
        utterance.onend = () => finish();
        utterance.onerror = (event) => {
          const errCode = (event as { error?: string }).error;
          if (
            runId !== activeRunId ||
            errCode === "canceled" ||
            errCode === "interrupted"
          ) {
            finish();
            return;
          }
          finish(new Error(errCode || "System speech playback failed"));
        };
        synth.speak(utterance);
      });
    }
  }

  function startLocalChunkPrefetch(
    options: TtsPlayOptions,
    chunk: string,
    signal: AbortSignal,
  ): PrefetchHandle {
    let settled = false;
    const promise: Promise<PrefetchOutcome> = synthesizeLocalComputerTts(
      options.client!,
      options.tenantId!,
      options.computerId!,
      {
        input: chunk,
        ...(options.modelId ? { model_id: options.modelId } : {}),
        response_format: "wav",
        speed: clamp(options.speed, 0.5, 2.0),
        ...(options.useGpu !== undefined ? { use_gpu: options.useGpu } : {}),
        ...(options.voice ? { voice: options.voice } : {}),
      },
      signal,
    ).then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settled = true;
        return { error, ok: false as const };
      },
    );
    return {
      isSettled: () => settled,
      promise,
    };
  }

  async function play(options: TtsPlayOptions): Promise<void> {
    stop();
    const runId = activeRunId;
    currentVolume = clampUnit(options.volume / 100);

    const chunks =
      options.engine === "system"
        ? splitTtsTextChunks(options.text, MAX_SYSTEM_CHUNK_CHARS)
        : splitTtsTextChunks(options.text, {
            modelId: options.modelId,
            sampleRate: options.sampleRate,
            speed: options.speed,
          });
    if (chunks.length === 0) return;

    if (options.engine === "system") {
      try {
        await playSystemSpeech(chunks, options, runId);
      } finally {
        if (runId === activeRunId) {
          options.onProgress?.({ status: "idle" });
        }
      }
      return;
    }

    if (options.engine !== "local") {
      throw new Error("TTS_ENGINE_UNAVAILABLE");
    }

    if (options.staticPreviewUrl) {
      let fallbackToLive = false;
      try {
        options.onProgress?.({ status: "playing" });
        await playAudioUrl(options.staticPreviewUrl, runId, {
          playbackRate: clamp(options.speed, 0.5, 2.0),
          revokeOnCleanup: false,
        });
        return;
      } catch (error) {
        if (
          runId !== activeRunId ||
          (error instanceof DOMException &&
            (error.name === "AbortError" || error.name === "NotAllowedError"))
        ) {
          throw error;
        }
        if (options.client && options.tenantId && options.computerId) {
          fallbackToLive = true;
        } else {
          throw error;
        }
      } finally {
        if (!fallbackToLive && runId === activeRunId) {
          options.onProgress?.({ status: "idle" });
        }
      }
    }

    if (!options.client || !options.tenantId || !options.computerId) {
      throw new Error("LOCAL_COMPUTER_UNAVAILABLE");
    }

    const abortController = new AbortController();
    const { signal } = abortController;
    activeAbort = abortController;

    try {
      let currentHandle: PrefetchHandle | null = startLocalChunkPrefetch(
        options,
        chunks[0]!,
        signal,
      );

      for (let i = 0; i < chunks.length; i += 1) {
        if (!currentHandle || runId !== activeRunId || signal.aborted) {
          return;
        }
        if (!currentHandle.isSettled()) {
          options.onProgress?.({ status: "synthesizing" });
        }
        const outcome = await currentHandle.promise;
        if (!outcome.ok) {
          throw outcome.error;
        }
        if (runId !== activeRunId || signal.aborted) return;

        // Prefetch the next chunk concurrently while the current chunk plays.
        const nextHandle =
          i + 1 < chunks.length
            ? startLocalChunkPrefetch(options, chunks[i + 1]!, signal)
            : null;

        const synthesized = outcome.value;
        options.onProgress?.({
          device: synthesized.effective_device ?? synthesized.requested_device,
          status: "playing",
        });
        await playLocalChunk(synthesized, runId);
        currentHandle = nextHandle;
      }
    } finally {
      if (!signal.aborted) {
        abortController.abort();
      }
      if (activeAbort === abortController) {
        activeAbort = null;
      }
      if (runId === activeRunId) {
        options.onProgress?.({ status: "idle" });
      }
    }
  }

  return { play, stop };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clampUnit(value: number): number {
  return clamp(value, 0, 1);
}
