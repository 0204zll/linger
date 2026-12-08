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

  it("picks a voice in the Human's language when system voice is unset or points to a legacy Eloquence voice, while honoring explicitly saved non-novelty voices", async () => {
    const chosenVoices: Array<{ lang?: string; name?: string } | null> = [];
    const tingting = {
      lang: "zh-CN",
      localService: true,
      name: "Tingting",
      voiceURI: "Tingting",
    };
    const eddy = {
      lang: "en-GB",
      localService: true,
      name: "Eddy (\u82f1\u8bed\uff08\u82f1\u56fd\uff09)",
      voiceURI: "Eddy (\u82f1\u8bed\uff08\u82f1\u56fd\uff09)",
    };
    const samantha = {
      default: true,
      lang: "en-US",
      localService: true,
      name: "Samantha",
      voiceURI: "Samantha",
    };
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      getVoices: () => [samantha, eddy, tingting],
      speak: vi.fn(
        (utterance: {
          onend?: () => void;
          voice: { lang?: string; name?: string } | null;
        }) => {
          chosenVoices.push(utterance.voice);
          queueMicrotask(() => utterance.onend?.());
        },
      ),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: { lang?: string; name?: string } | null = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const player = createVoiceTtsPlayer();
    for (const lang of ["en-US", "zh-CN"]) {
      vi.stubGlobal("navigator", { language: lang, languages: [lang] });
      await player.play({
        engine: "system",
        speed: 1,
        text: "Hello \u4f60\u597d",
        volume: 100,
      });
      await player.play({
        engine: "system",
        speed: 1,
        text: "Hello \u4f60\u597d",
        voice: eddy.voiceURI,
        volume: 100,
      });
      await player.play({
        engine: "system",
        speed: 1,
        text: "Hello \u4f60\u597d",
        voice: samantha.voiceURI,
        volume: 100,
      });
    }

    expect(chosenVoices.map((voice) => voice?.name)).toEqual([
      "Samantha",
      "Samantha",
      "Samantha",
      "Tingting",
      "Tingting",
      "Samantha",
    ]);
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

  it("prefetches chunk i + 1 concurrently while chunk i plays and aborts prefetch on stop()", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-prefetch");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const audioInstances: Array<{ onended: (() => void) | null }> = [];
    let resolveFirstPlaying!: () => void;
    const firstPlaying = new Promise<void>((resolve) => {
      resolveFirstPlaying = resolve;
    });
    vi.stubGlobal(
      "Audio",
      class PrefetchAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(() => {
          if (audioInstances.length === 1) resolveFirstPlaying();
          return Promise.resolve();
        });
        volume = 1;
        constructor() {
          audioInstances.push(this);
        }
      },
    );

    const signals: AbortSignal[] = [];
    const synthCalls: string[] = [];
    const fakeClient = {
      api: {
        POST: vi.fn(
          async (
            _path: string,
            init: { body: { input: string }; signal: AbortSignal },
          ) => {
            synthCalls.push(init.body.input);
            signals.push(init.signal);
            return {
              data: {
                audio_wav_base64: btoa("RIFF\x24\x00\x00\x00WAVEfmt "),
                content_type: "audio/wav",
                duration_seconds: 1.5,
                effective_device: "cpu",
                model: "kokoro-v1.1-zh",
                requested_device: "cpu",
                sample_rate: 24_000,
                voice: "zf_001",
              },
              response: new Response(null, { status: 200 }),
            };
          },
        ),
      },
    } as unknown as Parameters<
      ReturnType<typeof createVoiceTtsPlayer>["play"]
    >[0]["client"];

    const longText = [
      "First sentence starts playing immediately while the second sentence synthesizes ahead of time.",
      "Second sentence should already be requested before the first sentence ends.",
      "Third sentence keeps the lookahead pipeline moving cleanly without dead air.",
      "Fourth sentence ensures multiple chunks exist at 48 kHz.",
    ].join(" ");

    const player = createVoiceTtsPlayer();
    const playPromise = player.play({
      client: fakeClient,
      computerId: "comp-1",
      engine: "local",
      sampleRate: 48_000,
      speed: 0.75,
      tenantId: "tenant-1",
      text: longText,
      volume: 100,
    });

    await firstPlaying;
    // Chunk 2 must ALREADY have been prefetched before chunk 1 finishes playing!
    expect(synthCalls.length).toBeGreaterThanOrEqual(2);
    expect(signals[0]).toBe(signals[1]);
    expect(signals[1]!.aborted).toBe(false);

    // Stopping cancels the shared AbortSignal cleanly.
    player.stop();
    expect(signals[1]!.aborted).toBe(true);
    await expect(playPromise).resolves.toBeUndefined();
  });

  it("rejects local playback when audio autoplay is blocked", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-autoplay-block");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});

    const fakeClient = {
      api: {
        POST: vi.fn().mockResolvedValue({
          data: {
            audio_wav_base64: btoa("RIFF\x24\x00\x00\x00WAVEfmt "),
            content_type: "audio/wav",
            duration_seconds: 2,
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

    vi.stubGlobal(
      "Audio",
      class AutoplayBlockedAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        volume = 1;
        pause = vi.fn();
        play = vi.fn(() =>
          Promise.reject(
            new DOMException("Autoplay blocked", "NotAllowedError"),
          ),
        );
      },
    );
    const player = createVoiceTtsPlayer();
    await expect(
      player.play({
        client: fakeClient,
        computerId: "comp-1",
        engine: "local",
        sampleRate: 24_000,
        speed: 1,
        tenantId: "tenant-1",
        text: "Autoplay blocked error.",
        volume: 100,
      }),
    ).rejects.toThrow("Autoplay blocked");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:tts-autoplay-block");
  });

  it("splits long non-ASCII system speech into Chromium-safe utterance chunks", async () => {
    const spokenChunks: string[] = [];
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      getVoices: () => [
        {
          lang: "zh-CN",
          localService: true,
          name: "Tingting",
          voiceURI: "Tingting",
        },
      ],
      speak: vi.fn((utterance: { onend?: () => void; text: string }) => {
        spokenChunks.push(utterance.text);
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

    // 180 CJK characters across 9 sentences -> must split into >= 3 safe utterances.
    const sentence =
      "\u8fd9\u662f\u4e00\u53e5\u7528\u6765\u6d4b\u8bd5\u7cfb\u7edf\u8bed\u97f3\u957f\u6587\u672c\u6717\u8bfb\u7684\u4f8b\u5b50\u3002";
    const player = createVoiceTtsPlayer();
    await player.play({
      engine: "system",
      speed: 1,
      text: sentence.repeat(9),
      volume: 100,
    });

    expect(spokenChunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of spokenChunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
    }
    expect(spokenChunks.join("")).toBe(sentence.repeat(9));
  });

  it("plays bundled staticPreviewUrl immediately with playbackRate and falls back to live synthesis on error", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:fallback-wav");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const created: Array<{
      playbackRate: number;
      src: string;
      volume: number;
    }> = [];
    let failStatic = false;
    vi.stubGlobal(
      "Audio",
      class FakeAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(() => {
          if (failStatic && this.src.startsWith("/voice-previews/")) {
            queueMicrotask(() => this.onerror?.());
          } else {
            queueMicrotask(() => this.onended?.());
          }
          return Promise.resolve();
        });
        playbackRate = 1;
        src: string;
        volume = 1;
        constructor(src = "") {
          this.src = src;
          created.push(this);
        }
      },
    );

    const states: string[] = [];
    const player = createVoiceTtsPlayer();
    await player.play({
      engine: "local",
      onProgress: (state) => states.push(state.status),
      speed: 1.35,
      staticPreviewUrl: "/voice-previews/moss-tts-nano-100m/Ava.mp3",
      text: "Preview sample",
      volume: 80,
    });

    expect(created).toHaveLength(1);
    expect(created[0]?.src).toBe("/voice-previews/moss-tts-nano-100m/Ava.mp3");
    expect(created[0]?.playbackRate).toBeCloseTo(1.35);
    expect(created[0]?.volume).toBeCloseTo(0.8);
    expect(states).toEqual(["playing", "idle"]);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // When static playback fails, fall back cleanly to live TeamHub synthesis.
    failStatic = true;
    const postSpy = vi.fn().mockResolvedValue({
      data: {
        audio_wav_base64: btoa("RIFF"),
        content_type: "audio/wav",
        effective_device: "cpu",
      },
      response: new Response(null, { status: 200 }),
    });
    await player.play({
      client: { api: { POST: postSpy } } as never,
      computerId: "computer_1",
      engine: "local",
      modelId: "moss-tts-nano-100m",
      speed: 1,
      staticPreviewUrl: "/voice-previews/moss-tts-nano-100m/Ava.mp3",
      tenantId: "tenant_1",
      text: "Preview sample",
      voice: "Ava",
      volume: 100,
    });

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });
});
