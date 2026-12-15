import { describe, expect, it } from "vitest";

import {
  capLongSilences,
  ensureLeadingReplySilence,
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
  it("tracks the longest raw silence even when capped and followed by speech", () => {
    const capper = new LongSilenceCapper(rate);
    capper.push(join(tone(100), new Int16Array(ms(720))));
    capper.push(
      join(new Int16Array(ms(90)), tone(100), new Int16Array(ms(250))),
    );
    capper.flush();
    expect(capper.longestQuietSamples).toBe(ms(810));
    expect(capper.currentQuietSamples).toBe(ms(250));
  });

  it("keeps speech and natural pauses up to 500 ms untouched", () => {
    const input = join(tone(300), new Int16Array(ms(500)), tone(200));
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
    expect(trimmedSamples).toBe(ms(2_000));
    expect(pcm.length).toBe(ms(300 + 500 + 200));

    // Leading tone and first 480 ms of quiet pass through untouched.
    expect(pcm.subarray(0, ms(300))).toEqual(tone(300));
    expect(pcm.subarray(ms(300), ms(780))).toEqual(noise.subarray(0, ms(480)));

    // 480..490 ms fades smoothly out to zero at the cut point.
    const fadeOut = pcm.subarray(ms(780), ms(790));
    expect(Math.abs(fadeOut[0]!)).toBeGreaterThan(250);
    expect(fadeOut[fadeOut.length - 1]).toBe(0);

    // 490..500 ms restores the pre-voice window faded smoothly in from zero.
    const fadeIn = pcm.subarray(ms(790), ms(800));
    expect(fadeIn[0]).toBe(0);
    expect(Math.abs(fadeIn[fadeIn.length - 1]!)).toBeGreaterThan(250);

    // Resumed voiced audio continues naturally without clipping its attack.
    expect(pcm.subarray(ms(800))).toEqual(resumed);
  });

  it("ramps in the opening of resumed speech when pre-voice silence was digital zero", () => {
    const stepSpeech = new Int16Array(ms(100)).fill(3_000);
    const input = join(tone(100), new Int16Array(ms(1_500)), stepSpeech);
    const { pcm } = capLongSilences(input, rate);
    const recoveryStart = ms(100 + 500);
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
    // Resumed stretches keep 500 ms (490 ms head + 10 ms pre-voice recovery);
    // trailing run-on fades smoothly out at 490 ms.
    expect(pcm.length).toBe(ms(500 + 100 + 500 + 100 + 490));
    expect(trailingQuietSamples).toBe(ms(490));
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
    expect(capper.emittedTrailingQuietSamples).toBe(ms(490));
    expect(capper.trimmedSamples).toBe(ms(1_010));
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
    expect(capper.trimmedSamples).toBe(ms(1_000));
    expect(
      remainingInterSegmentPauseMs(
        360,
        capper.emittedTrailingQuietSamples,
        rate,
      ),
    ).toBe(360);
  });

  it("pads cold-start voiced audio to 100 ms of leading silence without altering already-padded audio", () => {
    const abrupt = new Int16Array(ms(40)).fill(4_000);
    const padded = ensureLeadingReplySilence(abrupt, rate);
    expect(padded.length).toBe(ms(100 + 40));
    expect(padded.subarray(0, ms(100)).every((sample) => sample === 0)).toBe(
      true,
    );
    // Abrupt sample-0 onset gets a 5 ms fade-in to avoid clicks.
    expect(padded[ms(100)]).toBe(0);
    expect(padded[ms(100 + 2.5)]).toBeGreaterThan(1_500);
    expect(padded[ms(100 + 2.5)]).toBeLessThan(2_500);
    expect(padded[ms(100 + 5)]).toBe(4_000);

    // Partial 40 ms leading silence only adds the missing 60 ms.
    const partial = join(
      new Int16Array(ms(40)),
      new Int16Array(ms(40)).fill(4_000),
    );
    const toppedUp = ensureLeadingReplySilence(partial, rate);
    expect(toppedUp.length).toBe(ms(60) + partial.length);

    // Audio that already begins with >= 100 ms of quiet passes through untouched.
    const alreadyQuiet = join(new Int16Array(ms(120)), tone(40));
    expect(ensureLeadingReplySilence(alreadyQuiet, rate)).toBe(alreadyQuiet);
  });
});
