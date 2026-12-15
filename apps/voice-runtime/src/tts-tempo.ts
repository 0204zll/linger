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
  #overlap?: Int16Array;

  constructor(sampleRate: number, speed: number) {
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2)
      throw new RangeError("Invalid speech tempo");
    this.#hop = Math.max(1, Math.round(sampleRate * 0.02));
    this.#search = Math.round(this.#hop / 2);
    this.#speed = speed;
  }

  // Match the phase of the preceding window, using normalized correlation
  // so louder candidates do not win merely because of their amplitude.
  #align(expected: number): number {
    const prior = this.#overlap;
    if (!prior) return expected;
    const first = Math.max(0, expected - this.#search);
    const last = Math.min(
      this.#buffer.length - this.#hop,
      expected + this.#search,
    );
    let best = expected;
    let score = 0;
    for (let pos = first; pos <= last; pos++) {
      let dot = 0;
      let energy = 0;
      for (let i = 0; i < this.#hop; i++) {
        const x = this.#buffer[pos + i]!;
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
    return best;
  }

  push(input: Int16Array, final = false): Int16Array {
    const data = new Int16Array(this.#buffer.length + input.length);
    data.set(this.#buffer);
    data.set(input, this.#buffer.length);
    this.#buffer = data;
    const target = Math.round((this.#base + data.length) / this.#speed);
    const output = new Int16Array(Math.max(0, target - this.#written));
    let n = 0;
    // Anchor each seek to total output time, never to a local match. The
    // same input yields identical PCM regardless of transport packet sizes.
    let expected = Math.round(this.#written * this.#speed) - this.#base;
    while (n < output.length) {
      if (!final && expected + this.#search + 2 * this.#hop > data.length)
        break;
      const count = Math.min(this.#hop, output.length - n);
      const pos = Math.min(
        this.#align(expected),
        Math.max(0, data.length - count),
      );
      for (let i = 0; i < count; i++) {
        const x = data[pos + i] ?? 0;
        const prev = this.#overlap?.[i] ?? x;
        output[n + i] = Math.round(prev + ((x - prev) * (i + 1)) / this.#hop);
      }
      this.#overlap = data.slice(pos + this.#hop, pos + 2 * this.#hop);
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
