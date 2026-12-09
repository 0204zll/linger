import { describe, expect, it } from "vitest";

import {
  capLongSilences,
  LongSilenceCapper,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";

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
  it("keeps speech and natural pauses up to 400 ms untouched", () => {
    const input = join(tone(300), new Int16Array(ms(400)), tone(200));
    const { pcm, trimmedSamples, trailingQuietSamples } = capLongSilences(
      input,
      rate,
    );
    expect(trimmedSamples).toBe(0);
    expect(trailingQuietSamples).toBe(0);
    expect(pcm).toEqual(input);
  });

  it("smoothly fades out before cutting and fades back in through the pre-voice window", () => {
    const noise = new Int16Array(ms(2_500)).map((_, i) => (i % 2 ? 300 : -300));
    const resumed = tone(200);
    const input = join(tone(300), noise, resumed);
    const { pcm, trimmedSamples } = capLongSilences(input, rate);
    expect(trimmedSamples).toBe(ms(2_100));
    expect(pcm.length).toBe(ms(300 + 400 + 200));

    // Leading tone and first 380 ms of quiet pass through untouched.
    expect(pcm.subarray(0, ms(300))).toEqual(tone(300));
    expect(pcm.subarray(ms(300), ms(680))).toEqual(noise.subarray(0, ms(380)));

    // 380..390 ms fades smoothly out to zero at the cut point.
    const fadeOut = pcm.subarray(ms(680), ms(690));
    expect(Math.abs(fadeOut[0]!)).toBeGreaterThan(250);
    expect(fadeOut[fadeOut.length - 1]).toBe(0);

    // 390..400 ms restores the pre-voice window faded smoothly in from zero.
    const fadeIn = pcm.subarray(ms(690), ms(700));
    expect(fadeIn[0]).toBe(0);
    expect(Math.abs(fadeIn[fadeIn.length - 1]!)).toBeGreaterThan(250);

    // Resumed voiced audio continues naturally without clipping its attack.
    expect(pcm.subarray(ms(700))).toEqual(resumed);
  });

  it("ramps in the opening of resumed speech when pre-voice silence was digital zero", () => {
    const stepSpeech = new Int16Array(ms(100)).fill(3_000);
    const input = join(tone(100), new Int16Array(ms(1_500)), stepSpeech);
    const { pcm } = capLongSilences(input, rate);
    const recoveryStart = ms(100 + 400);
    expect(pcm[recoveryStart]).toBe(0);
    expect(pcm[recoveryStart + ms(2.5)]).toBeGreaterThan(1_000);
    expect(pcm[recoveryStart + ms(2.5)]).toBeLessThan(2_000);
    expect(pcm[recoveryStart + ms(5)]).toBe(3_000);
  });

  it("caps every quiet stretch, including a trailing run-on", () => {
    const input = join(
      new Int16Array(ms(600)),
      tone(100),
      new Int16Array(ms(900)),
      tone(100),
      new Int16Array(ms(7_000)),
    );
    const { pcm, trailingQuietSamples } = capLongSilences(input, rate);
    // Resumed stretches keep 400 ms (390 ms head + 10 ms pre-voice recovery);
    // trailing run-on fades smoothly out at 390 ms.
    expect(pcm.length).toBe(ms(400 + 100 + 400 + 100 + 390));
    expect(trailingQuietSamples).toBe(ms(390));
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

  it("tracks raw, voiced, trailing quiet, and deducts trailing silence from pauses", () => {
    const capper = new LongSilenceCapper(rate);
    capper.push(tone(250));
    expect(capper.rawSamples).toBe(ms(250));
    expect(capper.voicedSamples).toBe(ms(250));
    expect(capper.currentQuietSamples).toBe(0);
    expect(capper.emittedTrailingQuietSamples).toBe(0);

    capper.push(new Int16Array(ms(200)));
    expect(capper.emittedTrailingQuietSamples).toBe(ms(200));
    expect(
      remainingInterSegmentPauseMs(
        360,
        capper.emittedTrailingQuietSamples,
        rate,
      ),
    ).toBe(160);

    capper.push(new Int16Array(ms(1_300)));
    expect(capper.rawSamples).toBe(ms(1_750));
    expect(capper.voicedSamples).toBe(ms(250));
    expect(capper.currentQuietSamples).toBe(ms(1_500));
    expect(capper.emittedTrailingQuietSamples).toBe(ms(390));
    expect(capper.trimmedSamples).toBe(ms(1_110));
    expect(
      remainingInterSegmentPauseMs(
        360,
        capper.emittedTrailingQuietSamples,
        rate,
      ),
    ).toBe(0);

    // Any voiced window resets the trailing quiet streak and restores the 10 ms pre-voice window.
    capper.push(tone(100));
    expect(capper.rawSamples).toBe(ms(1_850));
    expect(capper.voicedSamples).toBe(ms(350));
    expect(capper.currentQuietSamples).toBe(0);
    expect(capper.emittedTrailingQuietSamples).toBe(0);
    expect(capper.trimmedSamples).toBe(ms(1_100));
    expect(
      remainingInterSegmentPauseMs(
        360,
        capper.emittedTrailingQuietSamples,
        rate,
      ),
    ).toBe(360);
  });
});
