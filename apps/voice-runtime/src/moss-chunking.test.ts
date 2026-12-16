import { describe, expect, it } from "vitest";
import { cases, stressCases } from "../acceptance/moss-tts/cases.js";
import { createCascadedClauseChunker } from "./cascaded-live-tts.js";

// Punctuation and whitespace can change at a boundary. Spoken content cannot.
function content(text: string) {
  return text.normalize("NFKC").replace(/[^\p{L}\p{N}\p{M}]/gu, "");
}

describe("MOSS streaming text coverage", () => {
  it("breaks before another writing system change only at a prose pause", () => {
    const lead = "\u3042".repeat(4) + " ABC " + "\u3044".repeat(4) + ",";
    const tail = "DEF " + "\u3046".repeat(5) + ".";
    for (const intro of ["", "\u3042".repeat(10) + "\u3002"]) {
      const chunker = createCascadedClauseChunker(1.05, "moss-tts-nano-100m");
      if (intro) expect(chunker.push(intro)).toHaveLength(1);
      expect(chunker.push(lead)).toEqual([]);
      expect(chunker.push(" ")).toEqual([]);
      expect(chunker.push(tail[0]!).map(({ text }) => text)).toEqual([lead]);
      const rest = [...chunker.push(tail.slice(1)), ...chunker.flush()];
      expect(rest.map(({ text }) => text)).toEqual([tail]);
    }
    for (const next of ["\u3044", "12,345"]) {
      const chunker = createCascadedClauseChunker(1.05, "moss-tts-nano-100m");
      expect(chunker.push(lead + next)).toEqual([]);
    }
  });

  it("keeps consecutive ellipsis marks together across deltas", () => {
    const { question } = stressCases;
    const collect = (chunks: string[]) => {
      const chunker = createCascadedClauseChunker(1.05, "moss-tts-nano-100m");
      return [...chunks.flatMap((c) => chunker.push(c)), ...chunker.flush()];
    };
    expect(collect([...question])).toEqual(collect([question]));
  });

  it.each(Object.entries({ ...cases, ...stressCases }))(
    "preserves %s across delivery sizes",
    (_id, reference) => {
      const points = Array.from(reference);
      for (const size of [1, 7, 31, points.length]) {
        const chunker = createCascadedClauseChunker(1.05, "moss-tts-nano-100m");
        const clauses = [];
        for (let i = 0; i < points.length; i += size) {
          clauses.push(...chunker.push(points.slice(i, i + size).join("")));
        }
        clauses.push(...chunker.flush());
        expect(
          clauses.every(
            (clause, i) => clause.index === i && !!content(clause.text),
          ),
        ).toBe(true);
        expect(
          content(clauses.map((clause) => clause.text).join("")) ===
            content(reference),
        ).toBe(true);
      }
    },
  );
});
