import { describe, expect, it } from "vitest";
import {
  applyBoundaryCrossfade,
  IncrementalTtsChunker,
  truncateSpokenLedger,
} from "./incremental-tts-chunker.js";
import {
  isUnspacedScriptCodePoint,
  joinSpeechSegments,
  weightedSpeechLength,
} from "./tts-text.js";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("IncrementalTtsChunker", () => {
  it("emits the first clause aggressively at a comma, then buffers full sentences", () => {
    const chunker = new IncrementalTtsChunker();
    const first = chunker.push("Sure thing, ");
    expect(first).toEqual([]); // below min weight (14)

    const emitted1 = chunker.push(
      "I checked your calendar, and your next meeting is at three. ",
    );
    expect(emitted1.length).toBeGreaterThanOrEqual(2);
    expect(emitted1[0]?.text).toBe("Sure thing, I checked your calendar,");
    expect(emitted1[1]?.text).toBe("and your next meeting is at three.");

    const tail = chunker.flush();
    expect(tail).toEqual([]);
  });

  it("strips streamed <think> blocks even when tags span chunk boundaries", () => {
    const chunker = new IncrementalTtsChunker();
    expect(chunker.push("<thi")).toEqual([]);
    expect(chunker.push("nk>internal reasoning step 1</th")).toEqual([]);
    const out = chunker.push(
      "ink>It is Friday today, and the weather is clear.",
    );
    const rest = chunker.flush();
    const combined = [...out, ...rest].map((c) => c.text).join(" ");
    expect(combined).not.toContain("internal reasoning");
    expect(combined).toContain("It is Friday today,");
    expect(combined).toContain("and the weather is clear.");
  });

  it("emits first non-ASCII clause quickly without waiting for a period", () => {
    const chunker = new IncrementalTtsChunker();
    // 5 CJK chars + fullwidth comma = 21 weighted units (>= 14)
    const emitted = chunker.push("\u4eca\u5929\u5929\u6c14\u597d\uff0c");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.text).toBe("\u4eca\u5929\u5929\u6c14\u597d\uff0c");
  });

  it("holds the first clause until terminal punctuation when splitFirstClauseOnComma is false", () => {
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 24,
      firstClauseForceWeight: 96,
      splitFirstClauseOnComma: false,
    });
    // Mid-sentence comma fragment ("Hi, about the meeting review,") must stay buffered.
    const mid = chunker.push(
      "\u55e8\uff0c\u521a\u624d\u8bf4\u7684\u4f1a\u8bae\u56de\u987e\uff0c",
    );
    expect(mid).toEqual([]);

    // Completing the sentence with a question mark emits the whole sentence as one clause.
    const done = chunker.push("\u662f\u5148\u4e0d\u67e5\u4e86\u5417\uff1f");
    expect(done).toHaveLength(1);
    expect(done[0]?.text).toBe(
      "\u55e8\uff0c\u521a\u624d\u8bf4\u7684\u4f1a\u8bae\u56de\u987e\uff0c\u662f\u5148\u4e0d\u67e5\u4e86\u5417\uff1f",
    );
    expect(chunker.flush()).toEqual([]);
  });

  it("does not split on decimal points", () => {
    const chunker = new IncrementalTtsChunker();
    const out = [
      ...chunker.push("The latency dropped to 0.65 seconds today."),
      ...chunker.flush(),
    ];
    expect(out).toHaveLength(1);
    expect(out[0]?.text).toBe("The latency dropped to 0.65 seconds today.");
  });

  it.each([
    ["The train leaves at 10:", "30 today."],
    ["Attendance reached 12,", "500 people."],
    ["Doors open at \u{1d7d9}\u{1d7d8}:", "\u{1d7db}\u{1d7d8}."],
  ])("keeps digits together in %s%s", (head, tail) => {
    const text = head + tail;
    for (const deltas of [[text], [head, tail], [...text]]) {
      const chunker = new IncrementalTtsChunker();
      const clauses = deltas.flatMap((delta) => chunker.push(delta));
      expect(clauses.map((clause) => clause.text)).toEqual([text]);
      expect(chunker.flush()).toEqual([]);
    }
  });

  it("releases a comma after a number as soon as a space follows", () => {
    const chunker = new IncrementalTtsChunker();
    const opening = "The train leaves at 10,";
    expect(chunker.push(opening)).toEqual([]);
    expect(chunker.push(" ").map((clause) => clause.text)).toEqual([opening]);
  });

  it("uses the preceding space when the force limit falls on a time separator", () => {
    const prefix = "The train leaves at ";
    const chunker = new IncrementalTtsChunker({
      firstClauseForceWeight: (prefix + "10:").length,
    });
    const clauses = chunker.push(prefix + "10:30 today.");
    expect(clauses.map((clause) => clause.text)).toEqual([prefix.trim()]);
    expect(chunker.flush().map((clause) => clause.text)).toEqual([
      "10:30 today.",
    ]);
  });

  it("smoothly crossfades boundary samples", () => {
    const prev = new Int16Array([1000, 1000, 1000, 1000]);
    const next = new Int16Array([-1000, -1000, -1000, -1000]);
    const blended = applyBoundaryCrossfade(prev, next, 3);
    expect(blended[0]).toBe(500);
    expect(blended[1]).toBe(0);
    expect(blended[2]).toBe(-500);
    expect(blended[3]).toBe(-1000);
  });

  it("truncates spoken ledger to exact played duration on barge-in", () => {
    const ledger = [
      { text: "First clause played fully.", startMs: 0, durationMs: 1000 },
      {
        text: "Second clause interrupted halfway through.",
        startMs: 1000,
        durationMs: 2000,
      },
      { text: "Third clause never heard.", startMs: 3000, durationMs: 1500 },
    ];
    const truncated = truncateSpokenLedger(ledger, 2000);
    expect(truncated).toContain("First clause played fully.");
    expect(truncated).toContain("Second clause");
    expect(truncated).not.toContain("Third clause");
    expect(truncateSpokenLedger(ledger, 0)).toBe("");
  });

  it("iterates by Unicode code point without splitting surrogate pairs or emoji", () => {
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 4,
      firstClauseForceWeight: 10,
      laterClauseMinWeight: 4,
      laterClauseMaxWeight: 10,
    });
    const text = "Go\u{1F600}\u{1F601}\u{1F602}\u{1F603}done.";
    const clauses = [...chunker.push(text), ...chunker.flush()];
    expect(clauses.length).toBeGreaterThanOrEqual(2);
    for (const clause of clauses) {
      // No lone UTF-16 surrogates (0xD800..0xDFFF) may exist in any emitted clause.
      expect(hasLoneSurrogate(clause.text)).toBe(false);
    }

    // Ledger truncation mid-emoji string must also stay well-formed.
    const ledger = [{ text, startMs: 0, durationMs: 1000 }];
    for (let ms = 50; ms <= 950; ms += 50) {
      const prefix = truncateSpokenLedger(ledger, ms);
      expect(hasLoneSurrogate(prefix)).toBe(false);
    }
  });

  it("skips punctuation-only clauses so TTS never receives bare punctuation", () => {
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 1,
      firstClauseForceWeight: 40,
      laterClauseMinWeight: 1,
      laterClauseMaxWeight: 40,
    });
    const emitted = [
      ...chunker.push("... , !? \u3002"),
      ...chunker.push("Hello there."),
      ...chunker.push("..."),
      ...chunker.flush(),
    ];
    expect(emitted.map((c) => c.text)).toEqual(["Hello there."]);
  });

  it("emits complete short opening sentences immediately while skipping short opening commas when firstClauseCommaMinWeight is higher", () => {
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 28,
      firstClauseCommaMinWeight: 45,
      firstClauseForceWeight: 90,
      laterClauseMinWeight: 60,
      laterClauseMaxWeight: 150,
      splitFirstClauseOnComma: true,
    });
    const text =
      "Hey! I'm Linger, not Bella \u2014 though I'll take it if the name's easier to say, and we can pick up right where you left off. I'm good, all caught up on my end.";
    const clauses = [...chunker.push(text), ...chunker.flush()];
    // Opening skips "Hey! I'm Linger, not Bella —" (28 < 45) and cuts cleanly at
    // the later comma once runway is built (79 >= 45) without fragmenting later clauses.
    expect(clauses).toEqual([
      expect.objectContaining({
        text: "Hey! I'm Linger, not Bella \u2014 though I'll take it if the name's easier to say,",
      }),
      expect.objectContaining({
        text: "and we can pick up right where you left off. I'm good, all caught up on my end.",
      }),
    ]);

    // A complete opening sentence clears firstClauseMinWeight (28) immediately on terminal punctuation.
    const shortSentenceChunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 28,
      firstClauseCommaMinWeight: 45,
      firstClauseForceWeight: 90,
      laterClauseMinWeight: 60,
      laterClauseMaxWeight: 150,
      splitFirstClauseOnComma: true,
    });
    const unspaced =
      "\u4e0b\u5348\u597d\uff0c\u542c\u5f97\u5f88\u6e05\u695a\u3002\u6709\u4ec0\u4e48\u9700\u8981\u6211\u5e2e\u5fd9\u7684\uff1f";
    const shortClauses = [
      ...shortSentenceChunker.push(unspaced),
      ...shortSentenceChunker.flush(),
    ];
    expect(shortClauses.map((c) => c.text)).toEqual([
      "\u4e0b\u5348\u597d\uff0c\u542c\u5f97\u5f88\u6e05\u695a\u3002",
      "\u6709\u4ec0\u4e48\u9700\u8981\u6211\u5e2e\u5fd9\u7684\uff1f",
    ]);
  });

  it("keeps spaces for accented European words and does not split them mid-word", () => {
    // Accented European letters are spaced scripts (weight 1, keep spaces).
    expect(isUnspacedScriptCodePoint("e".codePointAt(0)!)).toBe(false);
    expect(isUnspacedScriptCodePoint("\u00e9".codePointAt(0)!)).toBe(false);
    expect(isUnspacedScriptCodePoint("\u00dc".codePointAt(0)!)).toBe(false);
    expect(isUnspacedScriptCodePoint("\u00ef".codePointAt(0)!)).toBe(false);
    expect(isUnspacedScriptCodePoint("\u4eca".codePointAt(0)!)).toBe(true);
    expect(isUnspacedScriptCodePoint("\u3042".codePointAt(0)!)).toBe(true);
    expect(isUnspacedScriptCodePoint("\u0e01".codePointAt(0)!)).toBe(true);

    expect(joinSpeechSegments("caf\u00e9", "latte")).toBe("caf\u00e9 latte");
    expect(joinSpeechSegments("\u00dcberraschung", "heute")).toBe(
      "\u00dcberraschung heute",
    );
    expect(joinSpeechSegments("na\u00efve", "idea")).toBe("na\u00efve idea");
    expect(weightedSpeechLength("caf\u00e9")).toBe(4);
    expect(weightedSpeechLength("\u00dcberraschung")).toBe(12);

    // Chunker must cut at whitespace rather than right after an accented letter.
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 8,
      firstClauseForceWeight: 18,
      laterClauseMinWeight: 8,
      laterClauseMaxWeight: 18,
    });
    const clauses = [
      ...chunker.push(
        "Visit the caf\u00e9 for an \u00dcberraschung and na\u00efve dessert today.",
      ),
      ...chunker.flush(),
    ];
    for (const clause of clauses) {
      expect(clause.text).not.toMatch(/caf$/u);
      expect(clause.text).not.toMatch(/^\u00dc$/u);
      expect(clause.text).not.toMatch(/^berraschung/u);
      expect(clause.text).not.toMatch(/na\u00ef$/u);
    }
    const rejoined = clauses.reduce(
      (acc, clause) => joinSpeechSegments(acc, clause.text),
      "",
    );
    expect(rejoined).toBe(
      "Visit the caf\u00e9 for an \u00dcberraschung and na\u00efve dessert today.",
    );

    // Ledger truncation snaps accented words back to the preceding space.
    const ledger = [
      {
        text: "Welcome to caf\u00e9 \u00dcberraschung",
        startMs: 0,
        durationMs: 1_000,
      },
    ];
    expect(truncateSpokenLedger(ledger, 700)).toBe("Welcome to caf\u00e9");
  });

  it("does not split on dots or colons inside HTTP(S) URLs and keeps ?! / !? together", () => {
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 10,
      firstClauseForceWeight: 80,
      laterClauseMinWeight: 10,
      laterClauseMaxWeight: 80,
    });
    const urlClauses = [
      ...chunker.push("See the full report at https://example."),
      ...chunker.push("com/docs/v1.2 right now. "),
      ...chunker.push("Wait, really?! "),
      ...chunker.push("No way at all!? "),
      ...chunker.push("Let me check... okay done."),
      ...chunker.flush(),
    ];
    // URL was kept intact until stripped by sanitizeTextForSpeech (never speaking "com/docs").
    expect(urlClauses.map((c) => c.text).join(" ")).not.toContain("com/docs");
    expect(urlClauses[0]?.text).toBe("See the full report at right now.");
    expect(urlClauses[1]?.text).toBe("Wait, really?!");
    expect(urlClauses[2]?.text).toBe("No way at all!?");
    expect(urlClauses[3]?.text).toBe("Let me check...");
    expect(urlClauses[4]?.text).toBe("okay done.");
  });
});
