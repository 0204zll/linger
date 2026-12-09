import { describe, expect, it, vi } from "vitest";
import {
  AcousticTurnController,
  LocalInferenceEotDetector,
} from "./turn-controller.js";

function stepVad(
  controller: AcousticTurnController,
  throughMs: number,
  speech: boolean,
) {
  return controller.onVadActivity({
    throughSample: Math.round(throughMs * 16),
    speech,
    levelDb: speech ? -22 : -60,
    probability: speech ? 0.9 : 0.05,
  });
}

describe("AcousticTurnController", () => {
  it("commits rapidly (~180-192ms) when acoustic EOT score is high", async () => {
    const predict = vi.fn().mockResolvedValue(0.88);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 500, true);
    controller.updateTranscript("What time is my next meeting?");

    // 160 ms pause evaluates EOT (0.88) without emitting speculative events.
    const at160 = await stepVad(controller, 660, false);
    expect(at160).toEqual([]);
    expect(predict).toHaveBeenCalledTimes(1);

    // 192 ms pause commits immediately (< 200 ms EOU wait).
    const at192 = await stepVad(controller, 692, false);
    expect(at192).toHaveLength(1);
    expect(at192[0]).toMatchObject({
      type: "commit",
      transcript: "What time is my next meeting?",
      eotProbability: 0.88,
      eouWaitMs: 192,
    });
  });

  it("holds open during mid-thought hesitation when EOT score is low and continues cleanly if user resumes", async () => {
    const predict = vi.fn().mockResolvedValue(0.2);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 100, true);
    controller.updateTranscript("I was thinking maybe we should");

    // Even at 500 ms silence, low EOT keeps the turn open (patient 900 ms).
    expect(await stepVad(controller, 260, false)).toEqual([]);
    expect(await stepVad(controller, 600, false)).toEqual([]);

    // User resumes speaking; turn continues without cutting them off.
    expect(await stepVad(controller, 640, true)).toEqual([]);
    controller.updateTranscript(
      "I was thinking maybe we should move it to Friday.",
    );

    predict.mockResolvedValue(0.85);
    await stepVad(controller, 840, false); // 200 ms -> evaluates EOT & commits
    expect(predict).toHaveBeenCalledTimes(2);
  });

  it("releases short confirmations without hitting patient ceiling", async () => {
    const predict = vi.fn().mockResolvedValue(0.42);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
    });
    controller.pushAudio16k(new Int16Array(8_000));

    await stepVad(controller, 100, true);
    controller.updateTranscript("Yes");
    const at160 = await stepVad(controller, 260, false);
    expect(at160).toEqual([]);

    const at250 = await stepVad(controller, 350, false);
    expect(at250.map((e) => e.type)).toEqual(["commit"]);
  });

  it("holds the turn open for delayed/batch local ASR and commits as soon as transcript arrives", async () => {
    const predict = vi.fn().mockResolvedValue(0.85);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      maxAsrWaitMs: 3_000,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 500, true);

    // Silence crosses fastCommitSilenceMs (180 ms) and mediumCommitSilenceMs (450 ms)
    // before batch local ASR finishes decoding: turn must stay open, not drop.
    expect(await stepVad(controller, 700, false)).toEqual([]);
    expect(await stepVad(controller, 1_500, false)).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // Local ASR finishes decoding 1.5 s later -> immediate commit!
    const committed = controller.onTranscript("Hello from local ASR", {
      isFinal: true,
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Hello from local ASR",
      eotProbability: 0.85,
    });
    expect(controller.inTurn).toBe(false);
  });

  it("never commits a truncated partial when requireFinalForCommit is enabled for local batch ASR", async () => {
    const predict = vi.fn().mockResolvedValue(0.9);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: true,
      preemptSilenceMs: 280,
      fastCommitSilenceMs: 480,
      shortUtteranceSilenceMs: 480,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    // Early partial only captured the opening words while user kept talking.
    await stepVad(controller, 450, true);
    expect(controller.onTranscript("Do you know.", { isFinal: false })).toEqual(
      [],
    );
    await stepVad(controller, 1_800, true);

    // Silence reaches 480 ms before local ASR finishes decoding the full utterance:
    // must request_final and wait instead of committing "Do you know.".
    expect(await stepVad(controller, 2_100, false)).toEqual([]);
    expect(await stepVad(controller, 2_300, false)).toEqual([
      { type: "request_final" },
    ]);
    expect(controller.inTurn).toBe(true);

    // A stale partial still must not commit.
    expect(
      controller.onTranscript("Do you know what", { isFinal: false }),
    ).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // Once the complete final arrives, commit immediately with the full sentence.
    const committed = controller.onTranscript(
      "Do you know what meetings I have this afternoon?",
      { isFinal: true },
    );
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Do you know what meetings I have this afternoon?",
    });
    expect(controller.inTurn).toBe(false);
  });

  it("waits for full commit on mid-sentence finals when requireFinalForCommit is enabled", async () => {
    const predict = vi.fn().mockResolvedValue(0.55);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: true,
      preemptSilenceMs: 240,
      fastCommitSilenceMs: 360,
      mediumCommitSilenceMs: 560,
      shortUtteranceSilenceMs: 360,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 600, true);

    // Pause reaches 280 ms: EOT evaluates (0.55 -> medium 560 ms), local ASR
    // closes clause 1 and delivers a final. Turn stays open until medium target.
    expect(await stepVad(controller, 880, false)).toEqual([]);
    expect(
      controller.onTranscript("Yeah, by the way,", { isFinal: true }),
    ).toEqual([]);
    expect(await stepVad(controller, 1_000, false)).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // User resumes speaking and finishes the sentence.
    expect(await stepVad(controller, 1_060, true)).toEqual([]);
    await stepVad(controller, 1_800, true);

    // User finishes sentence; local ASR decodes full final and commits cleanly.
    predict.mockResolvedValue(0.85);
    expect(await stepVad(controller, 2_060, false)).toEqual([]);
    expect(
      controller.onTranscript(
        "Yeah, by the way, please search for recent AI news.",
        { isFinal: true },
      ),
    ).toEqual([]);
    const committed = await stepVad(controller, 2_180, false);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Yeah, by the way, please search for recent AI news.",
    });
  });

  it("discards stale async EOT predictions when reset, muted, or speech resumes mid-inference", async () => {
    let resolvePredict!: (value: number) => void;
    const predict = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolvePredict = resolve;
        }),
    );
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      preemptSilenceMs: 160,
      fastCommitSilenceMs: 180,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 32, true);
    await stepVad(controller, 500, true);
    controller.updateTranscript("Hello there");

    // Start async EOT evaluation at 180 ms silence.
    const pendingVad = stepVad(controller, 680, false);
    // A concurrent silence frame while predict() is in flight must not start a
    // second predict() call or commit prematurely.
    expect(await stepVad(controller, 712, false)).toEqual([]);
    expect(predict).toHaveBeenCalledTimes(1);

    // Flushing on mute invalidates the in-flight EOT prediction.
    const muted = controller.flushOnMute();
    expect(muted).toHaveLength(1);
    expect(muted[0]).toMatchObject({
      type: "commit",
      transcript: "Hello there",
    });

    resolvePredict(0.95);
    expect(await pendingVad).toEqual([]);
    expect(controller.inTurn).toBe(false);
  });

  it("falls back to 0.6 when EOT detector throws during prediction", async () => {
    const predict = vi
      .fn()
      .mockRejectedValue(new Error("onnx runtime crashed"));
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      preemptSilenceMs: 160,
      fastCommitSilenceMs: 180,
      mediumCommitSilenceMs: 450,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 32, true);
    await stepVad(controller, 500, true);
    controller.updateTranscript("Tell me about my schedule this week.");

    // At 200 ms silence, predict() rejects and falls back to 0.6 (medium commit = 450 ms).
    const at200 = await stepVad(controller, 700, false);
    expect(at200).toEqual([]);
    expect(predict).toHaveBeenCalledTimes(1);

    // Commits cleanly at 450 ms silence instead of rejecting the VAD loop.
    const at450 = await stepVad(controller, 950, false);
    expect(at450).toHaveLength(1);
    expect(at450[0]).toMatchObject({
      type: "commit",
      transcript: "Tell me about my schedule this week.",
      eotProbability: 0.6,
    });
  });

  it("ignores delayed finals from earlier segments until a covering final or finalization ack arrives", async () => {
    const predict = vi.fn().mockResolvedValue(0.9);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: true,
      preemptSilenceMs: 200,
      fastCommitSilenceMs: 320,
      shortUtteranceSilenceMs: 320,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 32, true);
    await stepVad(controller, 600, true);
    // Brief pause, then user continues speaking through 1,800 ms.
    await stepVad(controller, 800, false);
    await stepVad(controller, 1_800, true);
    // Silence reaches 320 ms -> requests final and awaits covering transcript.
    expect(await stepVad(controller, 2_120, false)).toEqual([
      { type: "request_final" },
    ]);

    // Delayed final from earlier segment (endOffsetMs 600 < 1,800 ms last speech)
    // must NOT commit prematurely!
    expect(
      controller.onTranscript("Hey by the way", {
        isFinal: true,
        endOffsetMs: 600,
      }),
    ).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // Covering final for the full utterance (endOffsetMs 1,900 >= 1,800 ms) commits!
    const committed = controller.onTranscript(
      "Hey by the way check my calendar",
      {
        isFinal: true,
        endOffsetMs: 1_900,
      },
    );
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Hey by the way check my calendar",
    });
    expect(controller.inTurn).toBe(false);
  });

  it("emits asr_timeout when maxAsrWaitMs expires without a fresh final", async () => {
    const predict = vi.fn().mockResolvedValue(0.9);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: true,
      preemptSilenceMs: 160,
      fastCommitSilenceMs: 200,
      shortUtteranceSilenceMs: 200,
      maxAsrWaitMs: 1_000,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 32, true);
    await stepVad(controller, 400, true);
    controller.onTranscript("partial words", {
      isFinal: false,
      endOffsetMs: 400,
    });
    expect(await stepVad(controller, 600, false)).toEqual([
      { type: "request_final" },
    ]);
    // Past commitTargetMs (200) + maxAsrWaitMs (1000) = 1200 ms silence -> timeout event.
    const timedOut = await stepVad(controller, 1_650, false);
    expect(timedOut).toEqual([
      { type: "asr_timeout", transcript: "partial words" },
    ]);
    expect(controller.inTurn).toBe(false);
  });

  it("requests finalization on mute when supportsFinalize is true even if requireFinalForCommit is false", async () => {
    const predict = vi.fn().mockResolvedValue(0.5);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: false,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    // User speaks and immediately mutes before any partial or final arrives.
    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    expect(await stepVad(controller, 400, true)).toEqual([]);

    const muted = controller.flushOnMute({ supportsFinalize: true });
    expect(muted).toEqual([{ type: "request_final" }]);
    expect(controller.inTurn).toBe(true);

    // Trailing partial while awaiting final must not prematurely commit.
    expect(
      controller.onTranscript("Book a table", {
        isFinal: false,
        endOffsetMs: 320,
      }),
    ).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // Fresh final covering speech commits cleanly.
    const committed = controller.onTranscript("Book a table for two.", {
      isFinal: true,
      endOffsetMs: 420,
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Book a table for two.",
    });
    expect(controller.inTurn).toBe(false);
  });

  it("commits latest transcript on finalization ack after mute when final endOffsetMs trails speech", async () => {
    const controller = new AcousticTurnController({
      requireFinalForCommit: false,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 32, true);
    await stepVad(controller, 500, true);
    expect(controller.flushOnMute({ supportsFinalize: true })).toEqual([
      { type: "request_final" },
    ]);
    expect(
      controller.onTranscript("Quick note.", {
        isFinal: true,
        endOffsetMs: 380,
      }),
    ).toEqual([]);
    const committed = controller.onFinalizationAck();
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Quick note.",
    });
    expect(controller.inTurn).toBe(false);
  });

  it("emits request_final on flushOnMute when already awaiting_any after a pause on Cloud ASR", async () => {
    const predict = vi.fn().mockResolvedValue(0.9);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: false,
      preemptSilenceMs: 160,
      fastCommitSilenceMs: 180,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 400, true);
    // Pause passes 180 ms before Soniox emits any partial -> enters awaiting_any.
    expect(await stepVad(controller, 620, false)).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // User clicks mute while awaiting_any -> must emit request_final (not []).
    expect(controller.flushOnMute({ supportsFinalize: true })).toEqual([
      { type: "request_final" },
    ]);
    // Duplicate mute while already awaiting_final does not re-emit request_final.
    expect(controller.flushOnMute({ supportsFinalize: true })).toEqual([]);
    // Non-final partial does not commit before finalization completes.
    expect(
      controller.onTranscript("Send the draft", {
        isFinal: false,
        endOffsetMs: 360,
      }),
    ).toEqual([]);
    const committed = controller.onTranscript("Send the draft now.", {
      isFinal: true,
      endOffsetMs: 420,
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Send the draft now.",
    });
    expect(controller.inTurn).toBe(false);
  });

  it("bounds the rolling acoustic EOT snapshot to 1.2 s (19,200 samples)", async () => {
    let seenWindow: Int16Array | undefined;
    const predict = vi.fn(async (pcm: Int16Array) => {
      seenWindow = pcm;
      return 0.85;
    });
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      preemptSilenceMs: 160,
      fastCommitSilenceMs: 180,
    });
    // Push 3 s of audio (48,000 samples) with rising markers so trailing 1.2 s is verifiable.
    const audio = new Int16Array(48_000);
    audio.fill(1, 0, 28_800);
    audio.fill(7, 28_800);
    controller.pushAudio16k(audio);

    await stepVad(controller, 32, true);
    await stepVad(controller, 400, true);
    controller.updateTranscript("Check my calendar.");
    await stepVad(controller, 580, false);

    expect(seenWindow).toBeDefined();
    expect(seenWindow!.length).toBe(19_200);
    expect(seenWindow![0]).toBe(7);
    expect(seenWindow!.at(-1)).toBe(7);
  });

  it("runs real native @livekit/local-inference EOT prediction cleanly", async () => {
    LocalInferenceEotDetector.prewarm();
    const detector = LocalInferenceEotDetector.open();
    const pcm = new Int16Array(16_000 * 2);
    // Prime the native ONNX session once before measuring a steady-state call.
    await detector.predict(pcm);
    const started = performance.now();
    const prob = await detector.predict(pcm);
    const elapsedMs = performance.now() - started;
    expect(prob).toBeGreaterThanOrEqual(0);
    expect(prob).toBeLessThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
