import { describe, expect, it } from "vitest";

import { spokenSeparator } from "./spoken-text";

describe("spokenSeparator", () => {
  // Kana falls in the same CJK range as Han, so it reaches the unspaced branch.
  it("runs CJK fragments together and spaces Latin words", () => {
    expect(spokenSeparator("あしたぎゅうにゅう", "それとたまご")).toBe("");
    expect(spokenSeparator("Book a room", "for Friday")).toBe(" ");
    expect(spokenSeparator("よやくして", "Friday のかいぎしつ")).toBe("");
    expect(spokenSeparator("Call Alex", "それからメール")).toBe("");
    expect(spokenSeparator("\u{20000}", "a")).toBe("");
    expect(spokenSeparator("a", "\u{20000}")).toBe("");
    expect(spokenSeparator("\u4f60\u597d\uff0c", "\u4e16\u754c\u3002")).toBe(
      "",
    );
    expect(spokenSeparator("caf\u00e9", "cr\u00e8me")).toBe(" ");
    expect(spokenSeparator("ends with space ", "next")).toBe("");
    expect(spokenSeparator("", "only")).toBe("");
  });
});
