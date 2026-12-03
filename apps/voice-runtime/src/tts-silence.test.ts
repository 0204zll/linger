import { describe, expect, it } from "vitest";

import { capLongSilences, LongSilenceCapper } from "./tts-silence.js";

const rate = 24_000;
const ms = (value: number) => (rate * value) / 1_000;

function tone(durationMs: number, amplitude = 4_000): Int16Array {
  const samples = new Int16Array(ms(durationMs));
  for (let i = 0; i < samples.length; i += 1)
    samples[i] = Math.round(
      amplitude * Math.sin((2 * Math.PI * 220 * i) / rate),
    );
  return samples;
}

function join(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("long TTS silence cap", () => {
  it("keeps speech and natural pauses untouched", () => {
    const input = join(tone(300), new Int16Array(ms(380)), tone(200));
    const { pcm, trimmedSamples } = capLongSilences(input, rate);
    expect(trimmedSamples).toBe(0);
    expect(pcm).toEqual(input);
  });

  it("shortens a model-generated gap to 400 ms and counts low noise as quiet", () => {
    const noise = new Int16Array(ms(2_500)).map((_, i) => (i % 2 ? 300 : -300));
    const input = join(tone(300), noise, tone(200));
    const { pcm, trimmedSamples } = capLongSilences(input, rate);
    expect(trimmedSamples).toBe(ms(2_100));
    expect(pcm).toEqual(join(tone(300), noise.subarray(0, ms(400)), tone(200)));
  });

  it("caps every quiet stretch, including a trailing run-on", () => {
    const input = join(
      new Int16Array(ms(600)),
      tone(100),
      new Int16Array(ms(900)),
      tone(100),
      new Int16Array(ms(7_000)),
    );
    const { pcm } = capLongSilences(input, rate);
    expect(pcm.length).toBe(ms(400 + 100 + 400 + 100 + 400));
  });

  it("gives the same output however the stream is split", () => {
    const input = join(tone(250), new Int16Array(ms(1_300)), tone(170, 900));
    const whole = capLongSilences(input, rate).pcm;
    const capper = new LongSilenceCapper(rate);
    const pieces: Int16Array[] = [];
    for (
      let offset = 0, size = 1;
      offset < input.length;
      size = ((size * 7) % 997) + 1
    ) {
      pieces.push(capper.push(input.subarray(offset, offset + size)));
      offset += size;
    }
    pieces.push(capper.flush());
    expect(join(...pieces)).toEqual(whole);
  });
});
