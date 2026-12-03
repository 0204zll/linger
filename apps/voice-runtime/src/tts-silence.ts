// Some local TTS models (MOSS-TTS-Nano among them) sample silent stretches of
// one to several seconds mid-utterance, and can run on for seconds of silence
// after a very short input. A reply keeps at most this much of any quiet
// stretch the model generated; pauses inserted between chunks are separate.
const MAX_QUIET_MS = 400;
const WINDOW_MS = 10;
// A window whose peak stays at or under this level (about -35 dBFS) is quiet.
const QUIET_PEAK = 600;

/**
 * Drops the part of every quiet stretch beyond 400 ms from mono PCM16 as it
 * streams, so a model-generated gap never outlasts a natural pause. Output is
 * the same however the input is split across push() calls.
 */
export class LongSilenceCapper {
  readonly #windowSamples: number;
  readonly #maxQuietSamples: number;
  readonly #pending: Int16Array;
  #pendingLength = 0;
  #quietSamples = 0;
  #trimmedSamples = 0;

  constructor(sampleRate: number) {
    this.#windowSamples = Math.max(
      1,
      Math.round((sampleRate * WINDOW_MS) / 1_000),
    );
    this.#maxQuietSamples = Math.round((sampleRate * MAX_QUIET_MS) / 1_000);
    this.#pending = new Int16Array(this.#windowSamples);
  }

  /** Samples removed so far. */
  get trimmedSamples(): number {
    return this.#trimmedSamples;
  }

  /** Returns the samples to play now; a partial window waits for more input. */
  push(pcm: Int16Array): Int16Array {
    const out = new Int16Array(this.#pendingLength + pcm.length);
    let written = 0;
    let offset = 0;
    while (offset < pcm.length) {
      const take = Math.min(
        this.#windowSamples - this.#pendingLength,
        pcm.length - offset,
      );
      this.#pending.set(
        pcm.subarray(offset, offset + take),
        this.#pendingLength,
      );
      this.#pendingLength += take;
      offset += take;
      if (this.#pendingLength === this.#windowSamples) {
        written = this.#emitWindow(out, written);
      }
    }
    return out.subarray(0, written);
  }

  /** Returns the held partial window at the end of an utterance. */
  flush(): Int16Array {
    const out = new Int16Array(this.#pendingLength);
    return out.subarray(0, this.#emitWindow(out, 0));
  }

  #emitWindow(out: Int16Array, written: number): number {
    const window = this.#pending.subarray(0, this.#pendingLength);
    this.#pendingLength = 0;
    let peak = 0;
    for (const sample of window) peak = Math.max(peak, Math.abs(sample));
    if (peak > QUIET_PEAK) {
      this.#quietSamples = 0;
      out.set(window, written);
      return written + window.length;
    }
    const keep = Math.max(
      0,
      Math.min(window.length, this.#maxQuietSamples - this.#quietSamples),
    );
    this.#quietSamples += window.length;
    this.#trimmedSamples += window.length - keep;
    out.set(window.subarray(0, keep), written);
    return written + keep;
  }
}

/** Caps long quiet stretches in one complete utterance. */
export function capLongSilences(
  pcm: Int16Array,
  sampleRate: number,
): { readonly pcm: Int16Array; readonly trimmedSamples: number } {
  const capper = new LongSilenceCapper(sampleRate);
  const head = capper.push(pcm);
  const tail = capper.flush();
  const capped = new Int16Array(head.length + tail.length);
  capped.set(head);
  capped.set(tail, head.length);
  return { pcm: capped, trimmedSamples: capper.trimmedSamples };
}
