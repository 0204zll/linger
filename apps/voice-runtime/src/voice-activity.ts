import { createRequire } from "node:module";

const requireNative = createRequire(import.meta.url);
let prewarmed: Promise<SpeechActivityDetector> | undefined;

export interface SpeechActivity {
  throughSample: number;
  speech: boolean;
  /** The window's RMS level in dBFS. */
  levelDb: number;
  /** Raw speech probability in [0, 1] when the detector reports one. */
  probability?: number;
}

// The detector receives the same mono 16 kHz samples as ASR. Its clock advances
// on audio, never on a missing/unchanged transcript or a stalled network.
export interface SpeechActivityDetector {
  pushPCM(frame: Int16Array): Promise<SpeechActivity[]>;
  close(): void;
}

interface SileroModel {
  predict(pcm: Int16Array): Promise<number>;
  reset(): void;
}

export class SileroSpeechActivityDetector implements SpeechActivityDetector {
  private readonly window: Int16Array;
  private pending = 0;
  private throughSample = 0;
  private speech = false;
  private closed = false;

  constructor(
    private readonly model: SileroModel,
    windowSamples: number,
  ) {
    if (windowSamples !== 512)
      throw new Error("Dictation VAD sample window is invalid");
    this.window = new Int16Array(windowSamples);
  }

  static async open(): Promise<SpeechActivityDetector> {
    // This is the same native Silero shipped by @livekit/agents 1.7.1. Loading
    // it directly fails closed if the platform binding/model is unavailable;
    // the SDK's convenience VAD otherwise silently falls back to zero scores.
    // The package builds its CJS exports dynamically, so Node cannot synthesize
    // ESM named exports. This is also how the pinned agents SDK loads it.
    const native = requireNative(
      "@livekit/local-inference",
    ) as typeof import("@livekit/local-inference");
    return new SileroSpeechActivityDetector(
      native.createVad(),
      native.VAD_WINDOW_SAMPLES,
    );
  }

  /**
   * Loads the model and runs its lazy first inference while the job is idle.
   * The first opener takes it; subsequent openers also warm before readiness.
   */
  static prewarm(): void {
    prewarmed ??= SileroSpeechActivityDetector.openWarmed();
    prewarmed.catch(() => undefined);
  }

  static openPrewarmed(): Promise<SpeechActivityDetector> {
    const detector = prewarmed ?? SileroSpeechActivityDetector.openWarmed();
    prewarmed = undefined;
    return detector;
  }

  private static async openWarmed(): Promise<SpeechActivityDetector> {
    const detector =
      (await SileroSpeechActivityDetector.open()) as SileroSpeechActivityDetector;
    try {
      await detector.pushPCM(new Int16Array(detector.window.length));
      detector.model.reset();
      detector.throughSample = 0;
      detector.speech = false;
      return detector;
    } catch (error) {
      detector.close();
      throw error;
    }
  }

  async pushPCM(frame: Int16Array): Promise<SpeechActivity[]> {
    if (this.closed) throw new Error("Dictation VAD is closed");
    const observations: SpeechActivity[] = [];
    let offset = 0;
    while (offset < frame.length) {
      const count = Math.min(
        frame.length - offset,
        this.window.length - this.pending,
      );
      this.window.set(frame.subarray(offset, offset + count), this.pending);
      this.pending += count;
      offset += count;
      if (this.pending < this.window.length) continue;
      const probability = await this.model.predict(this.window);
      if (!Number.isFinite(probability) || probability < 0 || probability > 1)
        throw new Error("Dictation VAD result is invalid");
      // Hysteresis is the native SDK's Silero default, not an amplitude gate.
      this.speech = probability >= (this.speech ? 0.35 : 0.5);
      this.throughSample += this.window.length;
      observations.push({
        throughSample: this.throughSample,
        speech: this.speech,
        levelDb: levelDb(this.window),
        probability,
      });
      this.pending = 0;
    }
    return observations;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.window.fill(0);
    this.model.reset();
  }
}

function levelDb(window: Int16Array) {
  let sum = 0;
  for (const sample of window) sum += sample * sample;
  return 10 * Math.log10(Math.max(sum / window.length, 1) / 32_768 ** 2);
}

const resampleCutoff = 0.29;
const resampleHalfWidth = 12;

function buildSincKernel(offset: number, halfWidth: number) {
  const length = halfWidth * 2 + 1;
  const kernel = new Float64Array(length);
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const t = i - halfWidth - offset;
    const sinc =
      Math.abs(t) < 1e-9
        ? 2 * resampleCutoff
        : Math.sin(2 * Math.PI * resampleCutoff * t) / (Math.PI * t);
    // 25-tap Blackman-windowed sinc (~18 dB attenuation at 8 kHz, ~41 dB at
    // 9 kHz, >50 dB above 9.5 kHz) suppresses >8 kHz aliasing into 16 kHz audio.
    const n = i - offset;
    const clamped = Math.max(0, Math.min(length - 1, n));
    const window =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * clamped) / (length - 1)) +
      0.08 * Math.cos((4 * Math.PI * clamped) / (length - 1));
    kernel[i] = sinc * window;
    sum += kernel[i]!;
  }
  for (let i = 0; i < length; i++) kernel[i] = kernel[i]! / sum;
  return kernel;
}

const sincPhase0 = buildSincKernel(0, resampleHalfWidth);
const sincPhaseHalf = buildSincKernel(0.5, resampleHalfWidth);
const resampleOverlap = resampleHalfWidth * 2;

/**
 * Stateful 24 kHz -> 16 kHz anti-aliasing resampler that keeps the previous
 * 24 input samples across frames (0.5 ms causal FIR group delay) so frame
 * boundaries never clamp to repeated edge values.
 */
export function createDetectorResampler() {
  const history = new Int16Array(resampleOverlap);
  return function resample(frame: Int16Array) {
    const len = frame.length;
    const out = new Int16Array(Math.floor((len * 2) / 3));
    if (len === 0) return out;
    const buf = new Int16Array(resampleOverlap + len);
    buf.set(history, 0);
    buf.set(frame, resampleOverlap);
    for (let index = 0; index < out.length; index++) {
      const at = resampleHalfWidth + (index * 3) / 2;
      const low = Math.floor(at);
      const kernel = at === low ? sincPhase0 : sincPhaseHalf;
      let acc = 0;
      for (let tap = 0; tap < kernel.length; tap++) {
        acc += buf[low + tap - resampleHalfWidth]! * kernel[tap]!;
      }
      out[index] = Math.max(-32_768, Math.min(32_767, Math.round(acc)));
    }
    history.set(buf.subarray(buf.length - resampleOverlap));
    return out;
  };
}
