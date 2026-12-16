import { afterEach, describe, expect, it, vi } from "vitest";
import { CascadedTtsPlayer } from "./cascaded-live-tts.js";
import { truncateSpokenLedger } from "./incremental-tts-chunker.js";
import {
  createLocalTtsStreamer,
  type LocalTTSSynthesizeFn,
  type LocalTTSSynthesizeStreamFn,
} from "./local-tts.js";
import { VoiceFailure } from "./voice-failure.js";

const text = "a".repeat(119);
function setup(
  synthesizeStream: LocalTTSSynthesizeStreamFn,
  synthesize: LocalTTSSynthesizeFn = vi.fn(),
) {
  const player = new CascadedTtsPlayer("session", "connection", {
    modelId: "moss-tts-nano-100m",
    synthesizeStream,
    synthesize,
  });
  const turnState = player.createTurnState({
    turnId: "turn_1",
    update: false,
    basePlaybackOffsetMs: 0,
    spokenLedger: [],
  });
  const signal = new AbortController();
  const params = {
    turnState,
    signal: signal.signal,
    pendingClauses: [{ index: 0, text, pauseAfterMs: 0 }],
    isLlmFinished: () => true,
    isActive: () => true,
    waitForClause: async () => {},
    onAudioStarted: vi.fn(),
    onTextDelta: vi.fn(),
    onAudioDelta: vi.fn(),
    onProviderError: vi.fn(),
  };
  return {
    player,
    turnState,
    params,
    signal,
    run: () => player.consumeClauses(params),
  };
}

function chunk(ms: number, amplitude = 0) {
  return { pcm: new Int16Array(ms * 24).fill(amplitude), sampleRate: 24000 };
}

afterEach(() => vi.useRealTimers());

describe("MOSS playout", () => {
  it("keeps the introduction and sentence pauses with one MOSS voice context", async () => {
    const calls: { text: string; contextId?: string }[] = [];
    const t = setup(async function* ({ text, contextId }) {
      calls.push({ text, contextId });
      yield chunk(500, 2000);
    });
    const intro = "\u3042\u3044\u3002" + "\u304b".repeat(10) + ":";
    const line = "\u3055".repeat(10) + ",\u3057".repeat(6) + "\u3002";
    const final = "\u3059".repeat(14) + "\u3002";
    const source = intro + line + final;
    const chunker = t.player.createClauseChunker();
    t.params.pendingClauses = [...source].flatMap((delta) =>
      chunker.push(delta),
    );
    t.params.pendingClauses.push(...chunker.flush());
    await t.run();
    expect(calls.map((c) => c.text)).toEqual([
      intro.slice(0, -1) + ".",
      line,
      final,
    ]);
    expect(calls.map((c) => c.contextId)).toEqual(
      Array(3).fill(t.turnState.ttsContextId),
    );
    expect(t.turnState.spokenLedger.map((c) => c.text)).toEqual([
      intro,
      line,
      final,
    ]);
    const [, prev, next] = t.turnState.spokenLedger;
    expect(next!.startMs - prev!.startMs - prev!.durationMs).toBeCloseTo(360);
  });

  it.each([
    { tail: 80, lead: 100, pause: 360, expected: 360 },
    { tail: 0, lead: 40, pause: 160, expected: 160 },
    { tail: 260, lead: 0, pause: 360, expected: 360 },
    { tail: 380, lead: 80, pause: 360, expected: 460 },
    { tail: 100, lead: 100, pause: 160, expected: 200 },
  ])(
    "shares the punctuation pause with both sides of a boundary (%o)",
    async ({ tail, lead, pause, expected }) => {
      let calls = 0;
      const t = setup(async function* () {
        if (++calls === 1) {
          yield chunk(600, 1900);
          if (tail) yield chunk(tail);
        } else {
          if (lead) yield chunk(lead, 380);
          yield chunk(400, 2800);
        }
      });
      t.params.pendingClauses = [
        { index: 0, text: "First.", pauseAfterMs: pause },
        { index: 1, text: "Second.", pauseAfterMs: 0 },
      ];
      await t.run();
      const samples = t.params.onAudioDelta.mock.calls.flatMap(([pcm]) => [
        ...pcm,
      ]);
      const last = samples.lastIndexOf(1900);
      const next = samples.findIndex((v) => v > 2000);
      expect((next - last - 1) / 24).toBeCloseTo(expected, -1);
      // Retain even a quiet initial consonant at the end of the pause.
      if (lead) expect(samples[next - 12]).toBe(380);
      const [first, second] = t.turnState.spokenLedger;
      expect(second!.startMs).toBeCloseTo(
        first!.startMs + first!.durationMs + Math.max(0, pause - tail),
      );
      expect(second!.startMs + second!.durationMs).toBeCloseTo(
        samples.length / 24,
      );
      expect(t.turnState.playedCursorMs).toBeCloseTo(samples.length / 24);
    },
  );

  it.each(["\u3002", ":"])(
    "recognizes a supplementary ideograph before %s",
    (end) => {
      const chunker = setup(vi.fn()).player.createClauseChunker();
      const clause = "\u3042".repeat(7) + "\u{20000}" + end;
      expect(chunker.push(clause).map((part) => part.text)).toEqual([clause]);
    },
  );

  it.each(["\u201d", "\u201d)", "\u300d"])(
    "looks through closing punctuation %s at a sentence boundary",
    (end) => {
      const part = "\u3042".repeat(8) + end + "\u3002";
      const { player } = setup(vi.fn());
      expect(
        player
          .createClauseChunker()
          .push(part)
          .map((c) => c.text),
      ).toEqual([part]);
      expect(
        player.createClauseChunker().push("A short English phrase" + end + "."),
      ).toEqual([]);
    },
  );

  it.each(["characters", "message"])(
    "keeps queued sentences separate when streamed as %s",
    async (mode) => {
      const sentences = [
        "The small boat turned east, following the current past the wooden pier.",
        "A row of lights appeared along the distant shore just before nightfall.",
        "The last ferry disappeared behind the island a few minutes later.",
        "We turned back.",
      ];
      const source = sentences.join(" ");
      const requests: string[] = [];
      const contexts = new Set<string | undefined>();
      const t = setup(async function* ({ text, contextId }) {
        requests.push(text);
        contexts.add(contextId);
        yield chunk(600, 2200);
      });
      const chunker = t.player.createClauseChunker();
      const deltas = mode === "characters" ? Array.from(source) : [source];
      t.params.pendingClauses = [
        ...deltas.flatMap((delta) => chunker.push(delta)),
        ...chunker.flush(),
      ];
      await t.run();
      expect(requests).toEqual(sentences);
      expect(contexts).toEqual(new Set([t.turnState.ttsContextId]));
      expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual(
        sentences,
      );
      expect(t.turnState.incomplete).toBe(false);
    },
  );

  it.each(["characters", "message"])(
    "uses a natural break after repeated script changes in %s",
    (mode) => {
      const t = setup(async function* () {
        yield chunk(500, 2000);
      });
      const intro = "\u3042".repeat(10) + "\u3002";
      const mixed =
        "\u3042\u3044 alpha beta \u3046\u3048 gamma \u304a delta\uff0c";
      const tail = "\u3055".repeat(12) + "\u3002";
      const whole = intro + mixed + tail;
      const ch = t.player.createClauseChunker();
      const parts = (mode === "characters" ? [...whole] : [whole]).flatMap(
        (s) => ch.push(s),
      );
      parts.push(...ch.flush());
      expect(parts.map((p) => p.text)).toEqual([intro, mixed, tail]);
      for (const middle of [
        "\u3042".repeat(7) + " alpha " + "\u3044".repeat(5) + "\uff0c",
        "\u3042\u3044 alpha beta \u3046\u3048 gamma \u304a 12,345 ",
        "\u3042a\u3044b\uff0c",
      ]) {
        const c = t.player.createClauseChunker();
        const chunks = [...c.push(intro + middle + tail), ...c.flush()];
        expect(chunks.map((p) => p.text)).toEqual([intro, middle + tail]);
      }
    },
  );

  it("only counts a segment after its final playback sample on interruption", async () => {
    const t = setup(async function* () {
      yield chunk(800, 2000);
      yield chunk(450);
      yield chunk(300, 2200);
    });
    const first = "The forecast is ready.";
    const second = "The first stop, the afternoon session.";
    t.params.pendingClauses = [
      { index: 0, text: first, pauseAfterMs: 360 },
      { index: 1, text: second, pauseAfterMs: 0 },
    ];
    await t.run();
    const ledger = t.turnState.spokenLedger;
    expect(ledger).toHaveLength(2);
    const end = ledger[1]!.startMs + ledger[1]!.durationMs;
    expect(truncateSpokenLedger(ledger, 900)).toBe("");
    expect(truncateSpokenLedger(ledger, ledger[1]!.startMs - 1)).toBe(first);
    expect(truncateSpokenLedger(ledger, ledger[1]!.startMs + 1100)).toBe(first);
    expect(truncateSpokenLedger(ledger, end - 1 / 24)).toBe(first);
    expect(truncateSpokenLedger(ledger, end)).toBe(first + " " + second);
  });

  it.each([
    [1550, 1.05],
    [1900, 1.05],
    [2400, 1.05],
    [1550, 1.2],
    [500, 1.05],
  ])(
    "preserves already paced audio of %i ms at %s while buffered",
    async (duration, speed) => {
      const phrase = "\u3042".repeat(10) + "\u3002";
      const t = setup(async function* ({ text: input }) {
        yield chunk(input === text ? 4800 : duration, 2000);
      });
      t.player.setSpeed(speed);
      t.params.turnState = t.player.createTurnState({
        turnId: "test",
        update: false,
        basePlaybackOffsetMs: 0,
        spokenLedger: [],
      });
      t.params.pendingClauses.push({ index: 1, text: phrase, pauseAfterMs: 0 });
      await t.run();
      const [opening, last] = t.params.turnState.spokenLedger;
      expect(last!.durationMs).toBe(duration);
      expect(last!.text).toBe(phrase);
      expect(last!.startMs).toBeCloseTo(opening!.durationMs);
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
      const frames = t.params.onAudioDelta.mock.calls.map(
        ([pcm]) => pcm.length,
      );
      expect(Math.max(...frames)).toBeLessThanOrEqual(480);
      expect(frames.reduce((a, b) => a + b, 0)).toBeCloseTo(
        t.params.turnState.playedCursorMs * 24,
      );
    },
  );

  it.each([
    { opening: 200, queued: true, first: 200 },
    { opening: 400, queued: true, first: 400 },
    { opening: 490, queued: true, first: 1225 },
    { opening: 490, queued: false, first: 490 },
    { opening: 2500, queued: true, first: 3500 },
  ])(
    "bounds startup protection for a slow queued continuation (%o)",
    async ({ opening, queued, first }) => {
      vi.useFakeTimers();
      let calls = 0;
      const t = setup(async function* () {
        // With 700 ms of buffered PCM, waiting just one 490 ms startup
        // would still leave a 110 ms hole before the next clause arrives.
        const delay = ++calls === 1 ? opening : 1300;
        await new Promise((resolve) => setTimeout(resolve, delay));
        yield chunk(600, 2000);
      });
      if (queued)
        t.params.pendingClauses.push({
          index: 1,
          text: "Next.",
          pauseAfterMs: 0,
        });
      const start = performance.now();
      let end = 0;
      let gap = 0;
      t.params.onAudioDelta.mockImplementation((pcm: Int16Array) => {
        const at = performance.now() - start;
        if (end) gap = Math.max(gap, at - end);
        end = Math.max(at, end) + pcm.length / 24;
      });
      const done = t.run();
      await vi.advanceTimersByTimeAsync(first - 1);
      expect(t.params.onAudioStarted).not.toHaveBeenCalled();
      expect(t.params.onTextDelta).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1400);
      await done;
      if (opening >= 490) expect(gap).toBe(0);
    },
  );

  it("uses observed starvation to protect the next reply without delaying a cold session", async () => {
    vi.useFakeTimers();
    let stall = 600;
    const engine = async function* () {
      yield chunk(320, 2000);
      if (stall) await new Promise((resolve) => setTimeout(resolve, stall));
      yield chunk(640, 2200);
    };
    const t = setup(engine);
    async function run(player: CascadedTtsPlayer) {
      const turnState = player.createTurnState({
        turnId: "next",
        update: false,
        basePlaybackOffsetMs: 0,
        spokenLedger: [],
      });
      let started: number | undefined;
      let delivered = 0;
      let gap = 0;
      const begin = performance.now();
      const completion = player.consumeClauses({
        ...t.params,
        turnState,
        pendingClauses: [{ index: 0, text, pauseAfterMs: 0 }],
        onAudioDelta(pcm) {
          started ??= performance.now();
          gap = Math.max(gap, performance.now() - started - delivered);
          delivered += pcm.length / 24;
        },
      });
      await vi.advanceTimersByTimeAsync(650);
      await completion;
      return { first: started! - begin, gap, delivered };
    }
    expect(await run(t.player)).toEqual({
      first: 0,
      gap: 180,
      delivered: 1060,
    });
    for (let turn = 0; turn < 6; turn++) {
      expect(await run(t.player)).toEqual({
        first: 200,
        gap: 0,
        delivered: 1060,
      });
    }
    // A sustained recovery should eventually remove all extra startup delay.
    stall = 0;
    for (let turn = 0; turn < 10; turn++) {
      expect((await run(t.player)).first).toBe(0);
    }
    stall = 600;
    expect((await run(t.player)).first).toBe(0);
    expect(await run(setup(engine).player)).toEqual({
      first: 0,
      gap: 180,
      delivered: 1060,
    });
  });

  it("never holds a live opening or re-times a partially released continuation", async () => {
    vi.useFakeTimers();
    const phrase = "\u3042".repeat(10) + "\u3002";
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) {
        yield chunk(3200, 2000);
        return;
      }
      yield chunk(1000, 2000);
      await vi.advanceTimersByTimeAsync(2800);
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
      yield chunk(550, 2000);
    });
    t.params.pendingClauses.push({ index: 1, text: phrase, pauseAfterMs: 0 });
    await t.run();
    expect(t.turnState.spokenLedger[1]!.durationMs).toBeCloseTo(1550);
  });

  it("does not break long MOSS speech inside a number or time", () => {
    const t = setup(async function* () {
      yield chunk(500, 2000);
    });
    const chunker = t.player.createClauseChunker();
    const source = "a".repeat(116) + " 12,345 at 11:30 today.";
    const chunks = [...source].flatMap((delta) => chunker.push(delta));
    expect(chunks.map((part) => part.text)).toEqual([source]);
  });

  it("keeps the in-flight round at its original rate when a tool completes", async () => {
    const rates: (number | undefined)[] = [];
    const t = setup(async function* ({ speed }) {
      rates.push(speed);
      if (rates.length === 1) t.player.setSpeed(0.85);
      yield chunk(900, 2200);
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    await t.run();
    t.params.turnState = t.player.createTurnState({
      turnId: "turn_1",
      afterTool: true,
      update: false,
      basePlaybackOffsetMs: t.turnState.playedCursorMs,
      spokenLedger: t.turnState.spokenLedger,
    });
    t.params.pendingClauses.push({ index: 0, text, pauseAfterMs: 0 });
    await t.run();
    expect(rates).toEqual([1.05, 1.05, 0.85]);
    expect(t.params.turnState.ttsContextId).toBe(t.turnState.ttsContextId);
  });

  it.each(["characters", "message"])(
    "keeps long MOSS phrases together until a usable pause in %s mode",
    (mode) => {
      const t = setup(async function* () {
        yield chunk(500, 2000);
      });
      const opening =
        "\u3042".repeat(18) +
        "\uff0c" +
        "a".repeat(10) +
        "\uff0c" +
        "\u3044".repeat(12) +
        "\uff0c";
      const rest = "\u3046".repeat(14) + "\u3002";
      const middle = "a".repeat(55) + ", " + "b".repeat(31) + ",";
      const tail = "c".repeat(100) + ".";
      const source = opening + rest + middle + " " + tail;
      const chunker = t.player.createClauseChunker();
      const chunks = (mode === "characters" ? [...source] : [source]).flatMap(
        (delta) => chunker.push(delta),
      );
      chunks.push(...chunker.flush());
      expect(chunks.map((c) => c.text)).toEqual([opening, rest, middle, tail]);
    },
  );

  it("preserves normal-rate audio when the engine ignores a faster speed", async () => {
    const t = setup(async function* () {
      yield chunk(9000, 2000);
      yield chunk(200, 3500);
    });
    t.player.setSpeed(2);
    t.params.turnState = t.player.createTurnState({
      turnId: "turn_2",
      update: false,
      basePlaybackOffsetMs: 0,
      spokenLedger: t.turnState.spokenLedger,
    });
    await t.run();
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3500);
    expect(t.params.turnState.incomplete).toBe(false);
    expect(t.params.turnState.spokenLedger).toHaveLength(1);
  });

  it.each([2150, 2850, 2860])(
    "bounds quiet after %i ms and continues without replay",
    async (ms) => {
      let quiet = 0;
      const requests: string[] = [];
      const t = setup(async function* (input) {
        requests.push(input.text);
        if (requests.length === 1) {
          yield chunk(ms, 2000);
          while (!input.signal.aborted && quiet < 17000) {
            quiet += 80;
            yield chunk(80);
          }
        } else yield chunk(240, 3000);
      });
      t.params.pendingClauses.push({
        index: 1,
        text: "Next.",
        pauseAfterMs: 0,
      });
      await t.run();
      expect(quiet).toBe(ms < 2856 ? 3520 : 2560);
      expect(requests).toEqual([text, "Next."]);
      expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
      expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
        "Next.",
      ]);
      expect(t.turnState.incomplete).toBe(true);
      expect(t.params.onProviderError).not.toHaveBeenCalled();
    },
  );

  it("plays a second sentence after a generated pause without replaying its opening", async () => {
    const original = "Window closed. The music continues.";
    const spoken: string[] = [];
    const t = setup(async function* (input) {
      spoken.push(input.text);
      yield chunk(2200, 2000);
      yield chunk(4650);
      yield chunk(1650, 3500);
    });
    t.params.pendingClauses[0]!.text = original;
    await t.run();
    expect(spoken).toEqual([original]);
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3500);
    expect(t.turnState.playedCursorMs).toBeLessThan(4600);
    expect(t.turnState.incomplete).toBe(false);
    expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
      original,
    ]);
    expect(t.params.onTextDelta).toHaveBeenCalledExactlyOnceWith(original);
  });

  it("replaces a stalled take while earlier speech plays, emitting each caption once", async () => {
    let calls = 0;
    const t = setup(async function* () {
      calls++;
      if (calls === 1) {
        yield chunk(8400, 2000);
      } else if (calls === 2) {
        yield chunk(2360, 5000);
        yield chunk(4000);
      } else {
        yield chunk(7200, 3000);
      }
    });
    const next = "b".repeat(119);
    t.params.pendingClauses.push({ index: 1, text: next, pauseAfterMs: 0 });
    await t.run();
    expect(calls).toBe(3);
    expect(t.params.onTextDelta.mock.calls).toEqual([[text], [" " + next]]);
    expect(
      t.params.onAudioDelta.mock.calls.some(([p]) => p.includes(5000)),
    ).toBe(false);
    expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
      text,
      next,
    ]);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("releases a slow take before playout runs dry and never repeats audible words", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* () {
      calls++;
      if (calls === 1) {
        yield chunk(2000, 2000);
        return;
      }
      yield chunk(400, 3000);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      yield chunk(4000);
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    const run = t.run();
    await vi.advanceTimersByTimeAsync(50);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1900);
    expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(550);
    await run;
    expect(calls).toBe(2);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("discards staged audio and its caption on barge-in", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* ({ signal }) {
      if (++calls === 1) {
        yield chunk(5000, 2000);
        return;
      }
      yield chunk(500, 3200);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    const run = t.run();
    await vi.advanceTimersByTimeAsync(100);
    t.signal.abort();
    await run;
    expect(vi.getTimerCount()).toBe(0);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(
      t.params.onAudioDelta.mock.calls.some(([p]) => p.includes(3200)),
    ).toBe(false);
    expect(calls).toBe(2);
  });

  it.each(["tool", "recovered"])(
    "retains the voice and suffix in a %s continuation with its own pause",
    async (mode) => {
      const contexts: (string | undefined)[] = [];
      const t = setup(async function* ({ text, contextId, signal }) {
        contexts.push(contextId);
        if (text === "Failed.") {
          yield chunk(800, 1700);
          yield chunk(4200);
        } else if (text === "Opening.") {
          yield chunk(1400, 2100);
        } else {
          yield chunk(2600, 2500);
          yield chunk(3340);
          if (!signal.aborted) yield chunk(1100, 3700);
        }
      });
      const opening = { index: 0, text: "Opening.", pauseAfterMs: 160 };
      const next = {
        index: 1,
        text: "The connection was established, the location was verified.",
        pauseAfterMs: 160,
      };
      if (mode === "tool") {
        t.params.pendingClauses = [opening];
        await t.run();
        t.params.turnState = t.player.createTurnState({
          turnId: "turn_2",
          update: false,
          afterTool: true,
          basePlaybackOffsetMs: t.turnState.playedCursorMs,
          spokenLedger: [],
        });
        t.params.pendingClauses = [next];
      } else {
        t.params.pendingClauses = [
          { index: 0, text: "Failed.", pauseAfterMs: 160 },
          opening,
          next,
        ];
      }
      await t.run();
      const state = t.params.turnState;
      expect(state.spokenLedger.at(-1)?.text).toBe(next.text);
      expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3700);
      expect(state.incomplete).toBe(mode === "recovered");
      expect(contexts.at(-2)).toBe(contexts.at(-1));
      expect(state.ttsContextId).toBe(contexts.at(-1));
    },
  );

  it.each([37, 480, 3340])(
    "keeps the suffix and voice after a long internal pause in %i ms packets",
    async (packetMs) => {
      const contexts: (string | undefined)[] = [];
      const t = setup(async function* ({ contextId, signal }) {
        contexts.push(contextId);
        if (contexts.length !== 2) {
          yield chunk(360, 1800);
          return;
        }
        yield chunk(3670, 2000);
        for (let ms = 0; ms < 3340 && !signal.aborted; ms += packetMs)
          yield chunk(Math.min(3340 - ms, packetMs));
        if (!signal.aborted) yield chunk(1180, 3700);
      });
      const middle =
        "\u3042".repeat(16) +
        " Demo \u3044\uff0c" +
        "\u3046".repeat(6) +
        "\uff0c";
      t.params.pendingClauses = [
        { index: 0, text: "Opening.", pauseAfterMs: 160 },
        { index: 1, text: middle, pauseAfterMs: 160 },
        { index: 2, text: "More.", pauseAfterMs: 0 },
      ];
      await t.run();
      expect(contexts).toEqual(Array(3).fill(t.turnState.ttsContextId));
      const frames = t.params.onAudioDelta.mock.calls.map(([pcm]) => pcm);
      expect(frames.some((frame) => frame.includes(3700))).toBe(true);
      expect(t.turnState.incomplete).toBe(false);
      expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
        "Opening.",
        middle,
        "More.",
      ]);
      expect(t.turnState.spokenLedger[1]!.durationMs).toBeLessThanOrEqual(
        3670 + 1180 + 500 + 100,
      );
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["First phrase, another phrase.", 6000],
    ["One; two.", 6000],
    ["1,000 at 12:30.", 2500],
    ["No following phrase,", 2500],
    [", Leading punctuation.", 2500],
  ] as const)("bounds generated silence in %s", async (input, limit) => {
    let quiet = 0;
    const t = setup(async function* ({ signal, text }) {
      if (text === "Opening.") {
        yield chunk(380, 1800);
        return;
      }
      yield chunk(2200, 2000);
      while (!signal.aborted && quiet < 9000) {
        quiet += 100;
        yield chunk(100);
      }
    });
    t.params.pendingClauses = [
      { index: 0, text: "Opening.", pauseAfterMs: 0 },
      { index: 1, text: input, pauseAfterMs: 0 },
    ];
    await t.run();
    expect(quiet).toBe(limit);
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
      "Opening.",
    ]);
  });

  it("keeps a bounded stop for endless quiet in a packed request", async () => {
    let quiet = 0;
    const t = setup(async function* ({ signal }) {
      yield chunk(2000, 2000);
      while (!signal.aborted && quiet < 12000) {
        quiet += 80;
        yield chunk(80);
      }
    });
    t.params.pendingClauses[0]!.text = "Part one. Part two.";
    await t.run();
    expect(quiet).toBe(6000);
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger).toEqual([]);
  });

  it("keeps the first word after several seconds of quickly generated quiet", async () => {
    let requests = 0;
    const t = setup(async function* ({ signal }) {
      requests++;
      yield chunk(3890);
      if (!signal.aborted) yield chunk(300, 2500);
    });
    t.params.pendingClauses[0]!.text = "A quiet start. A second thought.";
    await t.run();
    expect(requests).toBe(1);
    expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(false);
  });

  it("preserves resumed speech just below the continuous silence limit", async () => {
    const t = setup(async function* () {
      yield chunk(310, 2000);
      yield chunk(1590);
      yield chunk(670, 2000);
      yield chunk(3440);
      yield chunk(1200, 3500);
    });
    await t.run();
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3500);
    expect(t.turnState.incomplete).toBe(false);
    expect(t.turnState.spokenLedger).toHaveLength(1);
  });

  it("does not wake playback with a partial frame of trimmed silence", async () => {
    const t = setup(async function* () {
      yield chunk(2160, 2000);
      yield chunk(6000);
    });
    await t.run();
    expect(
      t.params.onAudioDelta.mock.calls.every(([pcm]) => pcm.length === 480),
    ).toBe(true);
    expect(t.turnState.playedCursorMs).toBe(
      t.params.onAudioDelta.mock.calls.length * 20,
    );
    expect(t.turnState.playedCursorMs).toBe(2740);
  });

  it("does not retry or advance after barge-in while waiting for speech", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* ({ signal }) {
      calls++;
      yield chunk(100);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    t.params.pendingClauses.push({ index: 1, text: "Next.", pauseAfterMs: 0 });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(50);
    t.signal.abort();
    await done;
    expect(calls).toBe(1);
    expect(t.params.onTextDelta).not.toHaveBeenCalled();
    expect(t.params.onProviderError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not publish a silent stream as speech, even after a bounded retry", async () => {
    let calls = 0;
    const t = setup(async function* () {
      calls++;
      yield chunk(5000);
    });
    await t.run();
    expect(calls).toBe(2);
    expect(t.params.onTextDelta).not.toHaveBeenCalled();
    expect(t.params.onAudioStarted).not.toHaveBeenCalled();
    expect(t.params.onAudioDelta).not.toHaveBeenCalled();
    expect(t.turnState.spokenLedger).toEqual([]);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("recovers a relay empty-audio error before any samples arrive", async () => {
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1)
        throw new VoiceFailure("local_tts_empty_audio", "Empty");
      yield chunk(240, 2000);
    });
    await t.run();
    expect(calls).toBe(2);
    expect(t.params.onProviderError).not.toHaveBeenCalled();
    expect(t.turnState.spokenLedger).toHaveLength(1);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("retries an unheard clause once, without duplicating text or retaining a stalled decoder", async () => {
    const ids: Array<string | undefined> = [];
    const t = setup(async function* ({ contextId }) {
      ids.push(contextId);
      yield ids.length === 1 ? chunk(4100) : chunk(300, 2000);
    });
    await t.run();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[1]).not.toBe(ids[0]);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(t.turnState.spokenLedger).toHaveLength(1);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("does not reset the stall deadline on occasional silent samples", async () => {
    vi.useFakeTimers();
    const t = setup(async function* ({ signal }) {
      yield chunk(180, 2000);
      for (let i = 0; i < 10 && !signal.aborted; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        yield chunk(20);
      }
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(4100);
    expect(t.turnState.incomplete).toBe(true);
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows a cold start but releases a stalled first request without retry", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const t = setup(async function* ({ signal }) {
      attempts++;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      if (!signal.aborted) yield chunk(80, 1800);
    });
    t.params.pendingClauses.push(
      { index: 1, text, pauseAfterMs: 0 },
      { index: 2, text, pauseAfterMs: 0 },
    );
    const done = t.run();
    await vi.advanceTimersByTimeAsync(19999);
    expect(t.turnState.incomplete).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.turnState.incomplete).toBe(true);
    expect(attempts).toBe(1);
    expect(t.params.onAudioDelta).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes the deadline on new speech but not silence", async () => {
    vi.useFakeTimers();
    const t = setup(async function* ({ signal }) {
      yield chunk(240, 2000);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      yield chunk(240, 2000);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      yield chunk(80);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(6999);
    expect(t.turnState.incomplete).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger).toHaveLength(0);
  });

  it("bounds a stream that stops delivering samples and leaves no running timer", async () => {
    vi.useFakeTimers();
    const t = setup(async function* ({ signal }) {
      yield chunk(240, 2000);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(4100);
    await done;
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers an empty synthesis response from the local relay", async () => {
    let calls = 0;
    const t = setup(
      createLocalTtsStreamer(
        {
          url: "http://127.0.0.1:4319",
          token: "fixture",
          tenantId: "tenant",
          ownerActorId: "owner",
          computerId: "computer",
        },
        {
          fetchImpl: async () =>
            ++calls === 1
              ? Response.json(
                  { error: { code: "SYNTHESIZE_EMPTY_AUDIO" } },
                  { status: 502 },
                )
              : new Response(chunk(260, 2200).pcm.buffer, {
                  headers: { "x-audio-sample-rate": "24000" },
                }),
        },
      ),
    );
    await t.run();
    expect(calls).toBe(2);
    expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
    expect(t.params.onTextDelta).toHaveBeenCalledExactlyOnceWith(text);
    expect(t.params.onProviderError).not.toHaveBeenCalled();
    expect(t.turnState.incomplete).toBe(false);
  });

  it("keeps the end of a normal clause that fits without startup padding", async () => {
    const t = setup(async function* () {
      yield chunk(2600, 2200);
      yield chunk(120, 3400);
    });
    t.params.pendingClauses[0]!.text = "hello";
    await t.run();
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3400);
    expect(t.turnState.playedCursorMs).toBe(2820);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("keeps the normal whole-request timeout after an unsupported stream", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const t = setup(
      async function* () {
        if (++attempts === 1) yield chunk(400, 2100);
        else throw new VoiceFailure("local_tts_http_501", "Unsupported");
      },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5100));
        return chunk(380, 2600);
      },
    );
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(5200);
    await done;
    expect(attempts).toBe(2);
    expect(t.turnState.spokenLedger).toHaveLength(2);
    expect(t.turnState.incomplete).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not resynthesize the full clause after the stream delivered speech", async () => {
    const whole = vi.fn(async () => chunk(380, 2600));
    const t = setup(async function* () {
      yield chunk(400, 2100);
      throw new VoiceFailure("local_tts_http_501", "Unsupported");
    }, whole);
    await t.run();
    expect(whole).not.toHaveBeenCalled();
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(t.params.onProviderError).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(true);
  });

  it("preserves the staged prefix when a replacement is empty", async () => {
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) yield chunk(5100, 2100);
      else if (calls === 2) {
        yield chunk(680, 3300);
        yield chunk(5100);
      }
    });
    t.params.pendingClauses.push({
      index: 1,
      text: "b".repeat(130),
      pauseAfterMs: 0,
    });
    await t.run();
    expect(calls).toBe(3);
    expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
    expect(
      t.params.onAudioDelta.mock.calls.some(([pcm]) => pcm.includes(3300)),
    ).toBe(true);
    expect(t.turnState.spokenLedger).toHaveLength(1);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("stops a slow silent prefix on the short limit", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) {
        yield chunk(3000);
        await new Promise((resolve) => setTimeout(resolve, 1600));
        yield chunk(600);
      }
      yield chunk(440, 2500);
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(1600);
    await done;
    expect(calls).toBe(2);
    expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["quiet", "short", "fallback"])(
    "releases the backup before playout drains on a %s replacement",
    async (kind) => {
      vi.useFakeTimers();
      let calls = 0;
      const t = setup(
        async function* ({ signal }) {
          if (++calls === 1) yield chunk(2000, 2100);
          else if (calls === 2) {
            yield chunk(280, 4200);
            yield chunk(5000);
          } else {
            if (kind === "fallback")
              throw new VoiceFailure("local_tts_http_501", "Unsupported");
            yield kind === "quiet" ? chunk(80) : chunk(10, 3700);
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
        },
        async ({ signal }) => {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return chunk(250, 3800);
        },
      );
      t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
      const done = t.run();
      await vi.advanceTimersByTimeAsync(1500);
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
      expect(
        t.params.onAudioDelta.mock.calls.some(([x]) => x.includes(4200)),
      ).toBe(true);
      expect(
        t.params.onAudioDelta.mock.calls.some(([x]) => x.includes(3700)),
      ).toBe(false);
      await done;
      expect(calls).toBe(3);
      expect(t.turnState.incomplete).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not replay a staged take after the replacement starts then fails", async () => {
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) yield chunk(5200, 2400);
      else if (calls === 2) {
        yield chunk(820, 3200);
        yield chunk(4600);
      } else {
        yield chunk(400, 4300);
        throw new Error("stream failed");
      }
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    await t.run();
    expect(calls).toBe(3);
    expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
    expect(
      t.params.onAudioDelta.mock.calls.some(([pcm]) => pcm.includes(3200)),
    ).toBe(false);
    expect(t.turnState.playedCursorMs).toBe(5700);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("uses the warm deadline and context for tool continuations only", async () => {
    vi.useFakeTimers();
    const seen: (string | undefined)[] = [];
    const t = setup(async function* ({ contextId, signal }) {
      seen.push(contextId);
      if (seen.length === 2)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      else yield chunk(300, 4200);
    });
    await t.run();
    for (const afterTool of [true, false]) {
      t.params.turnState = t.player.createTurnState({
        turnId: afterTool ? "turn_2" : "turn_3",
        basePlaybackOffsetMs: afterTool ? 400 : 0,
        afterTool,
        update: false,
        spokenLedger: [],
      });
      t.params.pendingClauses.push({ index: 0, text, pauseAfterMs: 0 });
      const active = t.run();
      await vi.advanceTimersByTimeAsync(4000);
      await active;
      expect(t.params.turnState.incomplete).toBe(afterTool);
    }
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toBe(seen[2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([2780, 2800, 2810])(
    "applies the speech budget to %i ms independently of packet size",
    async (ms) => {
      const data = chunk(70 + ms, 2700).pcm;
      data.fill(570, 0, 70 * 24);
      data.fill(3500, data.length - 60 * 24);
      const results = [];
      for (const size of [data.length, 70 * 24, 173]) {
        const t = setup(async function* () {
          for (let start = 0; start < data.length; start += size)
            yield {
              sampleRate: 24000,
              pcm: data.subarray(start, start + size),
            };
        });
        t.params.pendingClauses[0]!.text = "hello";
        await t.run();
        expect(t.turnState.incomplete).toBe(ms > 2800);
        expect(t.turnState.spokenLedger).toHaveLength(ms > 2800 ? 0 : 1);
        expect(t.turnState.playedCursorMs).toBe(Math.min(ms, 2800) + 100);
        expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(
          ms > 2800 ? 0 : 3500,
        );
        results.push(
          Buffer.concat(
            t.params.onAudioDelta.mock.calls.map(([v]) =>
              Buffer.from(v.buffer, v.byteOffset, v.byteLength),
            ),
          ),
        );
      }
      expect(results[0]!.equals(results[1]!)).toBe(true);
      expect(results[0]!.equals(results[2]!)).toBe(true);
    },
  );

  it.each([160, 4460])(
    "stops at the same quiet boundary in %i ms packets",
    async (size) => {
      const data = chunk(4460).pcm;
      data.fill(2300, 0, 720 * 24);
      data.fill(3300, 4220 * 24);
      const t = setup(async function* () {
        for (let i = 0; i < data.length; i += size * 24)
          yield { sampleRate: 24000, pcm: data.subarray(i, i + size * 24) };
      });
      await t.run();
      expect(t.turnState.incomplete).toBe(true);
      expect(
        t.params.onAudioDelta.mock.calls.some(([pcm]) => pcm.includes(3300)),
      ).toBe(false);
    },
  );
});
