export const sampleRate = 24_000;
// Match the microphone's 400 ms quiet window with a small frame margin.
const leadSamples = sampleRate * 0.44;

// Keep the packet clock for the socket lifetime. Drop buffered opening
// audio and corresponding captions together at each turn boundary.
export class OpenAILivePlayback {
  readonly buffer = { targetMs: 800, maxWaitMs: 0 };
  #nextFrameAt = 0;
  #peakDelayMs = 0;
  #preRoll?: Int16Array;
  // How many more quiet samples would evict the last voiced frame.
  #voiceRemaining = 0;
  #captions: { text: string; endMs?: number; age: number }[] = [];

  observePing(ms: number) {
    this.#peakDelayMs = Math.max(this.#peakDelayMs, ms);
  }

  decode(delta: string, speaking: boolean) {
    const bytes = Buffer.from(delta, "base64");
    if (!bytes.length || bytes.length % 2) return;
    const pcm = new Int16Array(
      bytes.buffer,
      bytes.byteOffset,
      bytes.length / 2,
    );
    const late = this.#frameDelay(pcm.length);
    // WebSocket output is a continuous clock, including near-zero idle
    // frames. Preserve short pauses and one leading frame of soft consonants.
    // Idle codec noise can briefly peak above zero after speech.
    const voiced = pcm.some(
      (sample) => Math.abs(sample) > (speaking ? 48 : 120),
    );

    return { pcm, voiced, late };
  }

  #frameDelay(samples: number) {
    const now = performance.now();
    const duration = (samples * 1_000) / sampleRate;
    // Measure packet lateness against the last arrival. Carrying a clock
    // deficit across packets would count one stall on every later turn.
    const late = this.#nextFrameAt ? Math.max(0, now - this.#nextFrameAt) : 0;
    this.#nextFrameAt = now + duration;
    // A burst can catch up immediately. Decay the peak over subsequent
    // packets so one slow interval does not penalize the entire call.
    this.#peakDelayMs = Math.max(
      late,
      this.#peakDelayMs * 0.5 ** (duration / 60_000),
    );
    return late;
  }

  // Age held captions against the same samples as the opening audio.
  holdCaption(text: string, endMs?: number) {
    this.#captions.push({ text, endMs, age: 0 });
  }

  hasCaption() {
    return this.#captions.length > 0;
  }

  takeCaption() {
    if (!this.#captions.length) return;
    const parts = this.#captions.splice(0);
    return {
      text: parts.map((p) => p.text).join(""),
      endMs: parts.at(-1)?.endMs,
    };
  }

  hasVoice() {
    return this.#voiceRemaining > 0;
  }

  hold(pcm: Int16Array, voiced: boolean) {
    this.#voiceRemaining = voiced
      ? leadSamples
      : Math.max(0, this.#voiceRemaining - pcm.length);
    for (const caption of this.#captions) caption.age += pcm.length;
    while (this.#captions.length && this.#captions[0]!.age > leadSamples)
      this.#captions.shift();
    const keep = Math.min(
      this.#preRoll?.length ?? 0,
      Math.max(0, leadSamples - pcm.length),
    );
    const lead = new Int16Array(keep + pcm.length);
    if (keep) lead.set(this.#preRoll!.subarray(-keep));
    lead.set(pcm, keep);
    this.#preRoll = lead;
  }

  start(late: number) {
    // Budget for two adjacent late packets, counting the quiet lead-in
    // and time already spent in transit. Never wait more than 600 ms.
    const lead = ((this.#preRoll?.length ?? 0) * 1_000) / sampleRate;
    const reserve = Math.min(700, 2 * this.#peakDelayMs + 40);
    this.buffer.maxWaitMs = Math.max(
      0,
      Math.min(600, Math.ceil(reserve - lead - late)),
    );

    const pcm = this.#preRoll;
    this.reset();
    return pcm;
  }

  // Once the overlap ends, retain just the latest quiet packet. The caption
  // still belongs to the upcoming voice. Starting it now would also start
  // the end-of-speech silence timer before any audio has arrived.
  keepQuietLead(pcm: Int16Array) {
    this.#preRoll = pcm;
    this.#voiceRemaining = 0;
  }

  reset() {
    this.#preRoll = undefined;
    this.#voiceRemaining = 0;
    this.#captions.length = 0;
  }
}
