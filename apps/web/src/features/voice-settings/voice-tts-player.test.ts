import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createVoiceTtsPlayer,
  playRoomMessageAloud,
  splitTtsTextChunks,
  stripMarkdownForTts,
  type TtsFallbackReason,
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

  it("picks a curated voice in the Human's language when system voice is unset or points to a legacy Eloquence voice", async () => {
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
    }

    expect(chosenVoices.map((voice) => voice?.name)).toEqual([
      "Samantha",
      "Samantha",
      "Tingting",
      "Tingting",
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

  it("supports pause() and resume() for both local HTMLAudioElement and system speechSynthesis", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-pause");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const audioSpies = {
      end: () => {},
      pause: vi.fn(),
      play: vi.fn(),
    };
    let resolvePlayStarted!: () => void;
    const playStarted = new Promise<void>((resolve) => {
      resolvePlayStarted = resolve;
    });
    vi.stubGlobal(
      "Audio",
      class PauseableAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = audioSpies.pause;
        play = vi.fn(() => {
          audioSpies.play();
          audioSpies.end = () => this.onended?.();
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

    const player = createVoiceTtsPlayer();
    const localStates: string[] = [];
    const localDone = player.play({
      client: fakeClient,
      computerId: "comp-1",
      engine: "local",
      onProgress: (state) => localStates.push(state.status),
      sampleRate: 24_000,
      speed: 1,
      tenantId: "tenant-1",
      text: "Pause and resume local speech.",
      volume: 100,
    });

    await playStarted;
    player.pause();
    expect(player.isPaused()).toBe(true);
    expect(audioSpies.pause).toHaveBeenCalledTimes(1);

    player.resume();
    expect(player.isPaused()).toBe(false);
    expect(audioSpies.play).toHaveBeenCalledTimes(2);

    audioSpies.end();
    await localDone;
    expect(localStates).toEqual([
      "synthesizing",
      "playing",
      "paused",
      "playing",
      "idle",
    ]);

    // System speechSynthesis pause/resume
    const synthPause = vi.fn();
    const synthResume = vi.fn();
    let activeUtterance!: { onend: (() => void) | null };
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      getVoices: () => [],
      pause: synthPause,
      resume: synthResume,
      speak: vi.fn((utterance: { onend: (() => void) | null }) => {
        activeUtterance = utterance;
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

    const sysStates: string[] = [];
    const sysDone = player.play({
      engine: "system",
      onProgress: (state) => sysStates.push(state.status),
      speed: 1,
      text: "Pause and resume system speech.",
      volume: 100,
    });
    player.pause();
    expect(synthPause).toHaveBeenCalledTimes(1);
    player.resume();
    expect(synthResume).toHaveBeenCalledTimes(1);
    activeUtterance.onend?.();
    await sysDone;
    expect(sysStates).toEqual(["playing", "paused", "playing", "idle"]);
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

  it("reports transparent fallback reasons when local synthesis fails or computer is offline", async () => {
    const spoken: string[] = [];
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      getVoices: () => [],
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

    const failingClient = {
      api: {
        POST: vi.fn().mockResolvedValue({
          error: {
            error: {
              code: "LOCAL_TTS_UNAVAILABLE",
              message: "Model offline",
              request_id: "req-1",
            },
          },
          response: new Response(null, { status: 503 }),
        }),
      },
    } as unknown as Parameters<typeof playRoomMessageAloud>[0]["client"];

    const player = createVoiceTtsPlayer();
    const reasons: TtsFallbackReason[] = [];
    const phases: string[] = [];

    await playRoomMessageAloud({
      client: failingClient,
      computers: [
        {
          active_operations: 0,
          computer_id: "comp-1",
          display_name: "Mac",
          runtimes: [],
          status: "online",
          upgrade_required: false,
          workspace_grants: [],
        },
      ],
      isCurrent: () => true,
      onFallback: (reason) => reasons.push(reason),
      onProgress: (state) => phases.push(state.status),
      player,
      rawMessage: "Fallback notice test.",
      settings: {
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "comp-1",
        silence_timeout_seconds: 0,
        speech_provider: "local",
        tts_auto_read_reply: false,
        tts_coexist_policy: "yield_to_llm",
        tts_engine: "local",
        tts_show_read_button: true,
        tts_speed: 1,
        tts_volume: 100,
        use_gpu: true,
      },
      tenantId: "tenant-1",
    });

    expect(reasons).toEqual(["local_synthesis_failed"]);
    expect(spoken).toEqual(["Fallback notice test."]);
    expect(phases).toContain("synthesizing");
    expect(phases).toContain("playing");

    // Offline computer reports computer_offline before falling back.
    const offlineReasons: TtsFallbackReason[] = [];
    await playRoomMessageAloud({
      client: failingClient,
      computers: [
        {
          active_operations: 0,
          computer_id: "comp-1",
          display_name: "Mac",
          runtimes: [],
          status: "offline",
          upgrade_required: false,
          workspace_grants: [],
        },
      ],
      isCurrent: () => true,
      onFallback: (reason) => offlineReasons.push(reason),
      player,
      rawMessage: "Offline computer fallback.",
      settings: {
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: "comp-1",
        silence_timeout_seconds: 0,
        speech_provider: "local",
        tts_auto_read_reply: false,
        tts_coexist_policy: "yield_to_llm",
        tts_engine: "local",
        tts_show_read_button: true,
        tts_speed: 1,
        tts_volume: 100,
        use_gpu: true,
      },
      tenantId: "tenant-1",
    });
    expect(offlineReasons).toEqual(["computer_offline"]);
  });

  it("keeps local audio paused when pause() rejects a pending play() promise with AbortError", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-abort-pause");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});

    interface PendingPlay {
      reject: (err: unknown) => void;
      resolve: () => void;
    }
    const pendingPlays: PendingPlay[] = [];
    const audioCtl = { end: () => {} };
    let firstPlayStarted!: () => void;
    const firstPlayReady = new Promise<void>((resolve) => {
      firstPlayStarted = resolve;
    });

    vi.stubGlobal(
      "Audio",
      class AbortOnPauseAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        volume = 1;
        play = vi.fn(() => {
          audioCtl.end = () => this.onended?.();
          firstPlayStarted();
          return new Promise<void>((resolve, reject) => {
            pendingPlays.push({ reject, resolve });
          });
        });
        pause = vi.fn(() => {
          const pending = pendingPlays.shift();
          pending?.reject(
            new DOMException(
              "The play() request was interrupted by a call to pause().",
              "AbortError",
            ),
          );
        });
      },
    );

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

    const player = createVoiceTtsPlayer();
    let settled = false;
    let failure: unknown = null;
    const localDone = player
      .play({
        client: fakeClient,
        computerId: "comp-1",
        engine: "local",
        sampleRate: 24_000,
        speed: 1,
        tenantId: "tenant-1",
        text: "Pause before play resolves.",
        volume: 100,
      })
      .then(
        () => {
          settled = true;
        },
        (err: unknown) => {
          settled = true;
          failure = err;
        },
      );

    await firstPlayReady;
    expect(pendingPlays).toHaveLength(1);

    // 1. Pause while initial playLocalChunk() play() promise is still pending ->
    //    HTMLAudioElement rejects with AbortError, but player stays paused and
    //    keeps activeAudio + object URL alive.
    player.pause();
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(failure).toBeNull();
    expect(player.isPaused()).toBe(true);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // 2. Resume and pause again while resume()'s play() promise is still pending ->
    //    also swallowed cleanly while paused.
    player.resume();
    expect(player.isPaused()).toBe(false);
    expect(pendingPlays).toHaveLength(1);
    player.pause();
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(failure).toBeNull();
    expect(player.isPaused()).toBe(true);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // 3. Final resume resolves play() and finishes cleanly on onended.
    player.resume();
    expect(pendingPlays).toHaveLength(1);
    pendingPlays.shift()!.resolve();
    await Promise.resolve();
    audioCtl.end();
    await localDone;
    expect(settled).toBe(true);
    expect(failure).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:tts-abort-pause");

    // 4. Non-AbortError play() rejection (e.g., NotAllowedError) still rejects.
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
});
