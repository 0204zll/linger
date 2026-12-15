import { setImmediate } from "node:timers/promises";
import { VoiceFailure } from "./voice-failure.js";

const SEARCH_STRIDE = 4;

/**
 * Streaming waveform similarity overlap-add (WSOLA) for mono PCM16.
 * Advance through the input at the requested rate while copying each
 * waveform at its original sample rate, so pitch stays constant.
 */
export class TtsTempo {
  readonly #hop: number;
  readonly #search: number;
  readonly #speed: number;
  #buffer = new Int16Array(0);
  #base = 0;
  #written = 0;
  #overlap = new Int16Array(0);

  constructor(sampleRate: number, speed: number) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0)
      throw new VoiceFailure(
        "local_tts_invalid_rate",
        "Invalid audio sample rate",
      );
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2)
      throw new VoiceFailure("local_tts_invalid_speed", "Invalid speech tempo");
    this.#hop = Math.max(1, Math.round(sampleRate * 0.02));
    this.#search = Math.round(this.#hop / 2);
    this.#speed = speed;
  }

  // Estimate the phase on a sparse grid, then score the neighboring
  // offsets at full resolution. Normalize so louder segments do not win.
  #align(expected: number, maxPos: number, overlap: number): number {
    const first = Math.max(0, expected - this.#search);
    const last = Math.min(maxPos, expected + this.#search);
    let best = Math.min(expected, maxPos);
    if (!overlap || first >= last) return best;
    const prior = this.#overlap;
    const data = this.#buffer;
    for (const stride of [SEARCH_STRIDE, 1]) {
      const from =
        stride === 1 ? Math.max(first, best - SEARCH_STRIDE + 1) : first;
      const to = stride === 1 ? Math.min(last, best + SEARCH_STRIDE - 1) : last;
      let score = -Infinity;
      for (let pos = from; pos <= to; pos += stride) {
        let dot = 0;
        let energy = 0;
        for (let i = 0; i < overlap; i += stride) {
          const x = data[pos + i]!;
          dot += x * prior[i]!;
          energy += x * x;
        }
        const match = dot / Math.sqrt(energy || 1);
        if (
          match > score ||
          (match === score &&
            Math.abs(pos - expected) < Math.abs(best - expected))
        ) {
          score = match;
          best = pos;
        }
      }
    }
    return best;
  }

  // A WAV fallback can contain many seconds of audio. Give pending
  // microphone and playout callbacks a turn every 200 ms of input.
  async processBatch(
    input: Int16Array,
    signal: AbortSignal,
  ): Promise<Int16Array> {
    const size = 10 * this.#hop;
    if (input.length <= size) return this.push(input, true);
    const output = new Int16Array(Math.round(input.length / this.#speed));
    let offset = 0;
    for (let i = 0; i < input.length; i += size) {
      if (i) await setImmediate();
      signal.throwIfAborted();
      const part = this.push(
        input.subarray(i, i + size),
        i + size >= input.length,
      );
      output.set(part, offset);
      offset += part.length;
    }
    return output;
  }

  push(input: Int16Array, final = false): Int16Array {
    const data = new Int16Array(this.#buffer.length + input.length);
    data.set(this.#buffer);
    data.set(input, this.#buffer.length);
    this.#buffer = data;
    const target = Math.round((this.#base + data.length) / this.#speed);
    const output = new Int16Array(Math.max(0, target - this.#written));
    // A very short utterance may need stretching before two full windows fit.
    const hop =
      final && output.length > data.length
        ? Math.min(this.#hop, Math.max(1, Math.floor(data.length / 2)))
        : this.#hop;
    let n = 0;
    // Anchor each seek to total output time, never to a local match. The
    // same input yields identical PCM regardless of transport packet sizes.
    let expected = Math.round(this.#written * this.#speed) - this.#base;
    while (n < output.length) {
      if (!final && expected + this.#search + 2 * hop > data.length) break;
      const remaining = output.length - n;
      // Finish a partial hop on the previous waveform. A new phase cannot
      // be matched reliably from just a few samples.
      if (final && remaining <= this.#overlap.length) {
        output.set(this.#overlap.subarray(0, remaining), n);
        this.#written += remaining;
        n += remaining;
        break;
      }
      const count = Math.min(hop, remaining);
      // Reserve the next overlap even when slowing down near the end.
      const maxPos = Math.max(0, data.length - Math.min(remaining, 2 * hop));
      const overlap = Math.min(count, this.#overlap.length);
      const pos = this.#align(expected, maxPos, overlap);
      for (let i = 0; i < overlap; i++) {
        const x = data[pos + i]!;
        const prev = this.#overlap[i]!;
        output[n + i] = Math.round(prev + ((x - prev) * (i + 1)) / overlap);
      }
      output.set(data.subarray(pos + overlap, pos + count), n + overlap);
      this.#overlap = data.slice(pos + count, pos + count + hop);
      n += count;
      this.#written += count;
      expected = Math.round(this.#written * this.#speed) - this.#base;
    }
    const discard = Math.max(0, expected - this.#search);
    this.#buffer = data.slice(discard);
    this.#base += discard;
    return output.subarray(0, n);
  }
}
