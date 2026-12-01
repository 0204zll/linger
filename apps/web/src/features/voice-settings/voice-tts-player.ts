import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalTtsSynthesizeResponse,
  TeamHubVoiceTtsEngine,
} from "@/features/teamhub/teamhub-types";

import { synthesizeLocalComputerTts } from "./voice-settings-queries";

export interface TtsPlayOptions {
  readonly client?: TeamHubClient;
  readonly computerId?: string;
  readonly engine: TeamHubVoiceTtsEngine;
  readonly modelId?: string;
  readonly onProgress?: (state: TtsPlaybackState) => void;
  readonly speed: number;
  readonly tenantId?: string;
  readonly text: string;
  readonly voice?: string;
  readonly volume: number;
}

export interface TtsPlaybackState {
  readonly device?: string;
  readonly status: "idle" | "synthesizing" | "playing";
}

const MAX_CHUNK_CHARS = 480;

/**
 * Strips common Markdown syntax (code fences, links, emphasis, headings) so
 * assistant replies read cleanly without vocalizing formatting symbols.
 */
export function stripMarkdownForTts(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/^\s*[-*+]\s+/gmu, "")
    .replace(/^\s*>\s+/gmu, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Splits long replies into bounded chunks on sentence boundaries so every
 * local TTS synthesis call stays safely inside the Runner Gateway frame cap
 * and starts playback with lower time-to-first-audio.
 */
export function splitTtsTextChunks(
  text: string,
  maxChars = MAX_CHUNK_CHARS,
): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  const sentences = normalized
    .split(/(?<=[.!?\u3002\uff01\uff1f\n])\s*/u)
    .filter((part) => part.trim().length > 0);

  let current = "";
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let i = 0; i < trimmed.length; i += maxChars) {
        chunks.push(trimmed.slice(i, i + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current} ${trimmed}` : trimmed;
    if (candidate.length > maxChars) {
      if (current) chunks.push(current);
      current = trimmed;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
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
  setVolume(volume: number): void;
  stop(): void;
}

/**
 * Single-active playback controller for both Local TTS WAV playback and
 * browser Web Speech (`window.speechSynthesis`) with clean abort and object
 * URL disposal.
 */
export function createVoiceTtsPlayer(): VoiceTtsPlayer {
  let activeAbort: AbortController | null = null;
  let activeAudio: HTMLAudioElement | null = null;
  let activeObjectUrl: string | null = null;
  let activeRunId = 0;
  let currentVolume = 1;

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
  }

  function setVolume(volume: number) {
    currentVolume = clampUnit(volume / 100);
    if (activeAudio) {
      activeAudio.volume = currentVolume;
    }
  }

  async function playLocalChunk(
    response: TeamHubLocalTtsSynthesizeResponse,
    runId: number,
  ): Promise<void> {
    if (runId !== activeRunId) return;
    cleanupAudio();
    const url = decodeBase64AudioToBlobUrl(
      response.audio_wav_base64,
      response.content_type || "audio/wav",
    );
    activeObjectUrl = url;
    const audio = new Audio(url);
    audio.volume = currentVolume;
    activeAudio = audio;

    await new Promise<void>((resolve, reject) => {
      audio.onended = () => {
        cleanupAudio();
        resolve();
      };
      audio.onerror = () => {
        cleanupAudio();
        reject(new Error("Audio playback failed"));
      };
      void Promise.resolve(audio.play()).catch((err: unknown) => {
        cleanupAudio();
        reject(err instanceof Error ? err : new Error("Audio playback failed"));
      });
    });
  }

  async function playSystemSpeech(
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

    const chunks = splitTtsTextChunks(options.text);
    const voices =
      typeof synth.getVoices === "function" ? synth.getVoices() : [];
    const matchedVoice = options.voice
      ? voices.find(
          (candidate) =>
            candidate.voiceURI === options.voice ||
            candidate.name === options.voice,
        )
      : undefined;

    for (const chunk of chunks) {
      if (runId !== activeRunId) return;
      await new Promise<void>((resolve, reject) => {
        const utterance = new SpeechSynthesisUtterance(chunk);
        utterance.rate = clamp(options.speed, 0.5, 2.0);
        utterance.volume = currentVolume;
        if (matchedVoice) {
          utterance.voice = matchedVoice;
          utterance.lang = matchedVoice.lang;
        }
        utterance.onend = () => resolve();
        utterance.onerror = (event) => {
          const errCode = (event as { error?: string }).error;
          if (errCode === "canceled" || errCode === "interrupted") {
            resolve();
            return;
          }
          reject(new Error(errCode || "System speech playback failed"));
        };
        synth.speak(utterance);
      });
    }
  }

  async function play(options: TtsPlayOptions): Promise<void> {
    stop();
    const runId = activeRunId;
    currentVolume = clampUnit(options.volume / 100);

    const chunks = splitTtsTextChunks(options.text);
    if (chunks.length === 0) return;

    if (options.engine === "system") {
      try {
        await playSystemSpeech(options, runId);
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
    if (!options.client || !options.tenantId || !options.computerId) {
      throw new Error("LOCAL_COMPUTER_UNAVAILABLE");
    }

    const abortController = new AbortController();
    activeAbort = abortController;

    try {
      for (const chunk of chunks) {
        if (runId !== activeRunId || abortController.signal.aborted) return;
        options.onProgress?.({ status: "synthesizing" });
        const synthesized = await synthesizeLocalComputerTts(
          options.client,
          options.tenantId,
          options.computerId,
          {
            input: chunk,
            ...(options.modelId ? { model_id: options.modelId } : {}),
            response_format: "wav",
            speed: clamp(options.speed, 0.5, 2.0),
            ...(options.voice ? { voice: options.voice } : {}),
          },
          abortController.signal,
        );
        if (runId !== activeRunId || abortController.signal.aborted) return;
        options.onProgress?.({
          device: synthesized.effective_device ?? synthesized.requested_device,
          status: "playing",
        });
        await playLocalChunk(synthesized, runId);
      }
    } finally {
      if (activeAbort === abortController) {
        activeAbort = null;
      }
      if (runId === activeRunId) {
        options.onProgress?.({ status: "idle" });
      }
    }
  }

  return { play, setVolume, stop };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clampUnit(value: number): number {
  return clamp(value, 0, 1);
}
