import { describe, expect, it } from "vitest";
import { TtsTempo } from "./tts-tempo.js";
import { localSpeechSpeed } from "./tts-text.js";
import { createLocalTtsStreamer } from "./local-tts.js";

const rate = 24000;
const tone = Int16Array.from({ length: rate }, (_, i) =>
  Math.round(8000 * Math.sin((2 * Math.PI * 200 * i) / rate)),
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

  it.each([0.8, 1.05, 1.1, 1.2, 1.5, 2])(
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
