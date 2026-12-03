import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createVoiceTtsPlayer,
  splitTtsTextChunks,
  stripMarkdownForTts,
} from "./voice-tts-player";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("voice-tts-player", () => {
  it("strips Markdown formatting for natural speech synthesis", () => {
    const input = [
      "## Summary",
      "- Check **bold** and `inlineCode`",
      "Read [the guide](https://example.com).",
      "```ts",
      "const hidden = 42;",
      "```",
    ].join("\n");

    expect(stripMarkdownForTts(input)).toBe(
      "Summary Check bold and inlineCode Read the guide.",
    );
  });

  it("splits long text on sentence boundaries under the max chunk size", () => {
    const text =
      "First sentence is concise. Second sentence carries more detail. Third sentence finishes the thought.";
    const chunks = splitTtsTextChunks(text, 64);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(64);
    }
    expect(chunks.join(" ")).toBe(text);
  });

  it("speaks chunks through window.speechSynthesis and cancels cleanly on stop", async () => {
    const spoken: string[] = [];
    const cancel = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      cancel,
      getVoices: () => [
        { lang: "en-US", name: "Alex", voiceURI: "com.apple.voice.alex" },
      ],
      speak: vi.fn((utterance: { onend?: () => void; text: string }) => {
        spoken.push(utterance.text);
        queueMicrotask(() => utterance.onend?.());
      }),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: unknown = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const player = createVoiceTtsPlayer();
    const states: string[] = [];
    await player.play({
      engine: "system",
      onProgress: (state) => states.push(state.status),
      speed: 1.2,
      text: "Hello from Linger.",
      voice: "com.apple.voice.alex",
      volume: 75,
    });

    expect(spoken).toEqual(["Hello from Linger."]);
    expect(states).toEqual(["playing", "idle"]);
    player.stop();
    expect(cancel).toHaveBeenCalled();
  });

  it("caps non-ASCII chunks under the 2.6 MB WAV ceiling at 48 kHz and 0.5x speed", () => {
    // 12-char sentence in escaped CJK code points repeated 40x = 480 chars.
    const sentence =
      "\u4f60\u597d\u4e16\u754c\uff0c\u8fd9\u662f\u4e00\u6bb5\u6d4b\u8bd5\u3002";
    const text = sentence.repeat(40);
    expect(text.length).toBe(480);

    const chunks48kHalfSpeed = splitTtsTextChunks(text, {
      modelId: "moss-tts-nano-100m",
      sampleRate: 48_000,
      speed: 0.5,
    });
    expect(chunks48kHalfSpeed.length).toBeGreaterThanOrEqual(20);
    for (const chunk of chunks48kHalfSpeed) {
      // <= 24 CJK chars at 0.5x (~1.5 chars/s -> <= 16s @ 48 kHz = ~1.5 MB < 2.6 MB)
      expect(chunk.length).toBeLessThanOrEqual(24);
    }
    expect(chunks48kHalfSpeed.join("")).toBe(text);

    const chunks24kNormal = splitTtsTextChunks(text, {
      modelId: "kokoro-v1.1-zh",
      sampleRate: 24_000,
      speed: 1.0,
    });
    expect(chunks24kNormal.length).toBeGreaterThan(1);
    for (const chunk of chunks24kNormal) {
      expect(chunk.length).toBeLessThanOrEqual(90);
    }

    // Also verifies unpunctuated dense text splits safely without hanging.
    const unpunctuated = "\u6d4b".repeat(200);
    const hardSplit = splitTtsTextChunks(unpunctuated, {
      sampleRate: 48_000,
      speed: 0.5,
    });
    expect(hardSplit.length).toBeGreaterThanOrEqual(9);
    for (const chunk of hardSplit) {
      expect(chunk.length).toBeLessThanOrEqual(24);
    }
    expect(hardSplit.join("")).toBe(unpunctuated);
  });

  it("settles in-flight play() promises promptly when stop() interrupts local audio or system speech", async () => {
    // 1. Local Audio playback interrupted before onended fires
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-interrupt");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const pauseSpy = vi.fn();
    let resolvePlayStarted!: () => void;
    const playStarted = new Promise<void>((resolve) => {
      resolvePlayStarted = resolve;
    });
    vi.stubGlobal(
      "Audio",
      class HangingAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = pauseSpy;
        play = vi.fn(() => {
          resolvePlayStarted();
          return Promise.resolve();
        });
        volume = 1;
      },
    );

    const fakeClient = {
      api: {
        POST: vi.fn().mockResolvedValue({
          data: {
            audio_wav_base64: btoa("RIFF\x24\x00\x00\x00WAVEfmt "),
            content_type: "audio/wav",
            duration_seconds: 2.5,
            effective_device: "cpu",
            model: "kokoro-v1.1-zh",
            requested_device: "cpu",
            sample_rate: 24_000,
            voice: "zf_001",
          },
          response: new Response(null, { status: 200 }),
        }),
      },
    } as unknown as Parameters<
      ReturnType<typeof createVoiceTtsPlayer>["play"]
    >[0]["client"];

    const player = createVoiceTtsPlayer();
    const localPlayPromise = player.play({
      client: fakeClient,
      computerId: "comp-1",
      engine: "local",
      modelId: "kokoro-v1.1-zh",
      sampleRate: 24_000,
      speed: 1,
      tenantId: "tenant-1",
      text: "Interrupt me mid playback.",
      useGpu: false,
      voice: "zf_001",
      volume: 100,
    });
    await playStarted;
    expect(fakeClient?.api.POST).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize",
      expect.objectContaining({
        body: expect.objectContaining({
          model_id: "kokoro-v1.1-zh",
          use_gpu: false,
          voice: "zf_001",
        }),
      }),
    );
    player.stop();
    await expect(localPlayPromise).resolves.toBeUndefined();
    expect(pauseSpy).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:tts-interrupt");

    // 2. System speech interrupted when speechSynthesis.cancel() does not fire onerror
    const cancel = vi.fn();
    let resolveSpeakStarted!: () => void;
    const speakStarted = new Promise<void>((resolve) => {
      resolveSpeakStarted = resolve;
    });
    vi.stubGlobal("speechSynthesis", {
      cancel,
      getVoices: () => [],
      speak: vi.fn(() => {
        resolveSpeakStarted();
      }),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class SilentCancelUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: unknown = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const systemPlayPromise = player.play({
      engine: "system",
      speed: 1,
      text: "Cancel without firing browser utterance callbacks.",
      volume: 100,
    });
    await speakStarted;
    player.stop();
    await expect(systemPlayPromise).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalled();
  });
});
