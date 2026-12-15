import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { TtsTempo } from "./tts-tempo.js";
import { localSpeechSpeed } from "./tts-text.js";
import { encodePcm16Wav } from "./local-asr.js";
import {
  createLocalTtsStreamer,
  createLocalTtsSynthesizer,
} from "./local-tts.js";

const rate = 24000;
const tone = Int16Array.from({ length: rate }, (_, i) =>
  Math.round(10000 * Math.sin((2 * Math.PI * 200 * i) / rate)),
);

describe("MOSS speech tempo", () => {
  it("defaults only MOSS and preserves other user rates", () => {
    expect(localSpeechSpeed("moss-tts-nano-100m", 1)).toBe(1.05);
    expect(localSpeechSpeed("moss-tts-nano-100m", undefined)).toBe(1.05);
    expect(localSpeechSpeed("moss-tts-nano-100m", 1.1)).toBe(1.1);
    expect(localSpeechSpeed("moss-tts-nano-100m", 0.85)).toBe(0.85);
    expect(localSpeechSpeed("kokoro-v1.0-int8", 1)).toBe(1);
    expect(localSpeechSpeed(undefined, undefined)).toBeUndefined();
  });

  it.each([0.5, 0.8, 1.05, 1.1, 1.2, 1.5, 2])(
    "preserves pitch and timing across arbitrary packet boundaries at %sx",
    (speed) => {
      const whole = new TtsTempo(rate, speed).push(tone, true);
      const tempo = new TtsTempo(rate, speed);
      const output: number[] = [];
      for (let i = 0; i < tone.length; i += 701)
        output.push(...tempo.push(tone.subarray(i, i + 701)));
      expect(output.length).toBeGreaterThan(0);
      output.push(...tempo.push(new Int16Array(0), true));
      expect(whole.length).toBe(Math.round(rate / speed));
      expect(Int16Array.from(output)).toEqual(whole);
      const crossings = whole.filter(
        (x, i) => i > 0 && x > 0 && whole[i - 1]! <= 0,
      ).length;
      expect(Math.abs((crossings * rate) / whole.length - 200)).toBeLessThan(3);
    },
  );

  it.each([0.5, 0.7, 0.85, 1.05])(
    "keeps non-aligned tails continuous at %sx",
    (speed) => {
      // A 200 Hz tone at this amplitude changes by at most 524 per sample.
      for (const length of [
        24_000,
        783,
        1225,
        4033,
        ...Array.from({ length: 53 }, (_, i) => 12_000 + 19 * i),
      ]) {
        const pcm = new TtsTempo(rate, speed).push(
          tone.subarray(0, length),
          true,
        );
        let peak = 0;
        for (let i = 1; i < pcm.length; i++) {
          peak = Math.max(peak, Math.abs(pcm[i]! - pcm[i - 1]!));
        }
        expect(peak, `input length ${length}`).toBeLessThan(600);
      }
    },
  );

  it.each([0, -1, NaN, Infinity])("rejects invalid sample rate %s", (rate) => {
    expect(() => new TtsTempo(rate, 1.05)).toThrow(
      expect.objectContaining({ code: "local_tts_invalid_rate" }),
    );
  });

  it("rejects invalid MOSS speeds before acquiring relay resources", async () => {
    const target = {
      url: "http://localhost",
      token: "test",
      tenantId: "t",
      ownerActorId: "a",
      computerId: "c",
    };
    const fetchImpl = vi.fn();
    const stream = createLocalTtsStreamer(target, { fetchImpl });
    const batch = createLocalTtsSynthesizer(target, { fetchImpl });
    const { signal } = new AbortController();
    vi.useFakeTimers();
    try {
      for (const speed of [0, -1, NaN, Infinity, 2.5]) {
        const input = {
          text: "Test",
          modelId: "moss-tts-nano-100m",
          speed,
          signal,
        };
        const error = { name: "VoiceFailure", code: "local_tts_invalid_speed" };
        await expect(
          stream(input)[Symbol.asyncIterator]().next(),
        ).rejects.toMatchObject(error);
        await expect(batch(input)).rejects.toMatchObject(error);
      }
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests normal-rate MOSS WAV and reports the adjusted PCM duration", async () => {
    const wav = encodePcm16Wav(tone, rate);
    const synthesize = createLocalTtsSynthesizer(
      {
        url: "http://localhost",
        token: "test",
        tenantId: "t",
        ownerActorId: "a",
        computerId: "c",
      },
      {
        fetchImpl: async (_, init) => {
          if (typeof init?.body !== "string") throw new Error("Expected JSON");
          expect(JSON.parse(init.body)).toMatchObject({
            speed: 1,
            response_format: "wav",
          });
          return Response.json({
            audio_wav_base64: wav.toString("base64"),
            duration_seconds: 1,
          });
        },
      },
    );
    const result = await synthesize({
      modelId: "moss-tts-nano-100m",
      text: "Test",
      speed: 1.05,
      signal: new AbortController().signal,
    });
    expect(result.pcm.length).toBe(Math.round(rate / 1.05));
    expect(result.durationSeconds).toBe(result.pcm.length / rate);
    expect(result.pcm).toEqual(new TtsTempo(rate, 1.05).push(tone, true));
  });

  it("allows cancellation while processing a long WAV", async () => {
    const controller = new AbortController();
    const reason = new Error("Interrupted");
    setImmediate(() => controller.abort(reason));
    await expect(
      new TtsTempo(rate, 1.05).processBatch(tone, controller.signal),
    ).rejects.toBe(reason);
  });

  it("processes only MOSS, plays at 1.2 once and flushes the last samples", async () => {
    const speeds: number[] = [];
    const stream = createLocalTtsStreamer(
      {
        url: "http://localhost",
        token: "test",
        tenantId: "t",
        ownerActorId: "a",
        computerId: "c",
      },
      {
        fetchImpl: async (_, init) => {
          if (typeof init?.body !== "string") throw new Error("Expected JSON");
          speeds.push(JSON.parse(init.body).speed);
          return new Response(tone.buffer, {
            headers: { "x-audio-sample-rate": "24000" },
          });
        },
      },
    );
    for (const modelId of ["moss-tts-nano-100m", "kokoro-v1.0-int8"]) {
      let samples = 0;
      for await (const part of stream({
        modelId,
        signal: new AbortController().signal,
        text: "Test",
        speed: 1.2,
      }))
        samples += part.pcm.length;
      expect(samples).toBe(modelId === "moss-tts-nano-100m" ? 20000 : 24000);
    }
    expect(speeds).toEqual([1, 1.2]);
  });
});
