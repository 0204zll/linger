import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SILENT_MICROPHONE_THRESHOLD_MS,
  createSilentMicrophoneDetector,
  observeAudioLevel,
  observeMicrophoneSilence,
} from "./voice-media-room";

describe("createSilentMicrophoneDetector", () => {
  it("reports silence only after sustained strictly-zero samples while active", () => {
    const detector = createSilentMicrophoneDetector();
    const zero = new Float32Array(256);

    let now = 1_000;
    expect(detector.sample(zero, now, true)).toBe(false);
    // Advance just short of the threshold (5,450 ms).
    for (let i = 0; i < 109; i += 1) {
      now += 50;
      expect(detector.sample(zero, now, true)).toBe(false);
    }
    // Crossing 5,500 ms triggers the warning.
    now += 50;
    expect(detector.sample(zero, now, true)).toBe(true);
    expect(detector.isSilent()).toBe(true);
  });

  it("never triggers on quiet real-microphone background noise", () => {
    const detector = createSilentMicrophoneDetector();
    // ~ -74 dBFS ambient noise floor, still well above digital zero.
    const ambient = new Float32Array(256).fill(0.0002);

    let now = 0;
    for (let i = 0; i < 200; i += 1) {
      now += 50;
      expect(detector.sample(ambient, now, true)).toBe(false);
    }
    expect(detector.isSilent()).toBe(false);
  });

  it("clears immediately when non-zero audio arrives or capture pauses", () => {
    const detector = createSilentMicrophoneDetector({
      thresholdMs: 500,
      minSamples: 5,
    });
    const zero = new Float32Array(128);
    const speech = new Float32Array(128).fill(0.02);

    let now = 0;
    for (let i = 0; i <= 10; i += 1) {
      detector.sample(zero, now, true);
      now += 50;
    }
    expect(detector.isSilent()).toBe(true);

    // Non-zero sample clears the warning immediately.
    expect(detector.sample(speech, now, true)).toBe(false);
    expect(detector.isSilent()).toBe(false);

    // Re-trigger and verify inactive (muted/suspended) clears and resets timer.
    for (let i = 0; i <= 10; i += 1) {
      now += 50;
      detector.sample(zero, now, true);
    }
    expect(detector.isSilent()).toBe(true);
    now += 50;
    expect(detector.sample(zero, now, false)).toBe(false);
    now += 50;
    expect(detector.sample(zero, now, true)).toBe(false);
  });

  it("clamps large frame gaps so waking from sleep cannot false-trigger", () => {
    const detector = createSilentMicrophoneDetector();
    const zero = new Float32Array(128);

    expect(detector.sample(zero, 0, true)).toBe(false);
    // A 30-second gap in one step counts at most one clamped step and 2 samples.
    expect(detector.sample(zero, 30_000, true)).toBe(false);
    expect(detector.isSilent()).toBe(false);
  });
});

describe("observeAudioLevel silence monitoring", () => {
  let samples: Float32Array;
  let contextState: AudioContextState;
  let closeCalls: number;

  beforeEach(() => {
    vi.useFakeTimers();
    samples = new Float32Array(256);
    contextState = "running";
    closeCalls = 0;

    class FakeMediaStream {
      readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) {
        this.tracks = tracks;
      }
    }

    class FakeAudioContext {
      get state() {
        return contextState;
      }
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => {
        closeCalls += 1;
      });
      createAnalyser = () => ({
        fftSize: 256,
        disconnect: vi.fn(),
        getFloatTimeDomainData: (target: Float32Array) => {
          target.set(samples.subarray(0, target.length));
        },
      });
      createMediaStreamSource = () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
    }

    vi.stubGlobal("MediaStream", FakeMediaStream);
    vi.stubGlobal("AudioContext", FakeAudioContext);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function fakeTrack(
    overrides: Partial<
      Pick<MediaStreamTrack, "enabled" | "muted" | "readyState">
    > = {},
  ) {
    return {
      enabled: true,
      muted: false,
      readyState: "live",
      ...overrides,
    } as unknown as MediaStreamTrack;
  }

  it("emits silence after sustained digital zero and clears on recovery or dispose", () => {
    const track = fakeTrack();
    const silenceEvents: boolean[] = [];
    const levels: number[] = [];

    const dispose = observeAudioLevel(track, (level) => levels.push(level), {
      onSilenceChange: (silent) => silenceEvents.push(silent),
    });

    vi.advanceTimersByTime(SILENT_MICROPHONE_THRESHOLD_MS);
    expect(silenceEvents).toEqual([]);
    // One more 50 ms tick covers the initial sample (0 ms delta) + full threshold.
    vi.advanceTimersByTime(50);
    expect(silenceEvents).toEqual([true]);

    // Real audio clears the warning.
    samples = new Float32Array(256).fill(0.05);
    vi.advanceTimersByTime(50);
    expect(silenceEvents).toEqual([true, false]);
    expect(levels.at(-1)).toBeGreaterThan(0);

    // Re-trigger and verify dispose clears the warning and closes AudioContext.
    samples = new Float32Array(256);
    vi.advanceTimersByTime(SILENT_MICROPHONE_THRESHOLD_MS + 50);
    expect(silenceEvents).toEqual([true, false, true]);

    dispose();
    expect(silenceEvents).toEqual([true, false, true, false]);
    expect(closeCalls).toBe(1);
  });

  it("ignores zeros while AudioContext is suspended or the track is muted", () => {
    const track = fakeTrack();
    const silenceEvents: boolean[] = [];

    contextState = "suspended";
    const dispose = observeMicrophoneSilence(track, (silent) =>
      silenceEvents.push(silent),
    );
    vi.advanceTimersByTime(10_000);
    expect(silenceEvents).toEqual([]);

    contextState = "running";
    Object.assign(track, { enabled: false });
    vi.advanceTimersByTime(10_000);
    expect(silenceEvents).toEqual([]);

    Object.assign(track, { enabled: true });
    vi.advanceTimersByTime(SILENT_MICROPHONE_THRESHOLD_MS + 50);
    expect(silenceEvents).toEqual([true]);

    dispose();
  });
});
