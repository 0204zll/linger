import { describe, expect, it } from "vitest";

import { diffDocumentLines } from "./document-history-diff";

describe("diffDocumentLines", () => {
  it("keeps original line identities for pure middle insertions and deletions", () => {
    expect(
      diffDocumentLines("p0\np1\ns0\ns1", "p0\np1\nnew-1\nnew-2\ns0\ns1"),
    ).toEqual([
      { id: "equal:0:0", kind: "equal", text: "p0" },
      { id: "equal:1:1", kind: "equal", text: "p1" },
      { id: "add:2", kind: "add", text: "new-1" },
      { id: "add:3", kind: "add", text: "new-2" },
      { id: "equal:2:4", kind: "equal", text: "s0" },
      { id: "equal:3:5", kind: "equal", text: "s1" },
    ]);
    expect(
      diffDocumentLines("p0\np1\nold-1\nold-2\ns0\ns1", "p0\np1\ns0\ns1"),
    ).toEqual([
      { id: "equal:0:0", kind: "equal", text: "p0" },
      { id: "equal:1:1", kind: "equal", text: "p1" },
      { id: "remove:2", kind: "remove", text: "old-1" },
      { id: "remove:3", kind: "remove", text: "old-2" },
      { id: "equal:4:2", kind: "equal", text: "s0" },
      { id: "equal:5:3", kind: "equal", text: "s1" },
    ]);
  });

  it("offsets interior equal, add, and remove identities past shared prefixes", () => {
    expect(
      diffDocumentLines(
        "p0\np1\nkeep\nold\ns0",
        "p0\np1\ninserted\nkeep\nnew\ns0",
      ),
    ).toEqual([
      { id: "equal:0:0", kind: "equal", text: "p0" },
      { id: "equal:1:1", kind: "equal", text: "p1" },
      { id: "add:2", kind: "add", text: "inserted" },
      { id: "equal:2:3", kind: "equal", text: "keep" },
      { id: "remove:3", kind: "remove", text: "old" },
      { id: "add:4", kind: "add", text: "new" },
      { id: "equal:4:5", kind: "equal", text: "s0" },
    ]);
    expect(
      diffDocumentLines("p0\np1\nold-a\nkeep\nold-b\ns0", "p0\np1\nkeep\ns0"),
    ).toEqual([
      { id: "equal:0:0", kind: "equal", text: "p0" },
      { id: "equal:1:1", kind: "equal", text: "p1" },
      { id: "remove:2", kind: "remove", text: "old-a" },
      { id: "equal:3:2", kind: "equal", text: "keep" },
      { id: "remove:4", kind: "remove", text: "old-b" },
      { id: "equal:5:3", kind: "equal", text: "s0" },
    ]);
  });

  it("preserves both snapshots when repeated lines admit several alignments", () => {
    const older = "heading\nold\nsame\nsame\ntail";
    const newer = "heading\nsame\nsame\nnew\ntail";
    const result = diffDocumentLines(older, newer);
    expect(
      result
        .filter((line) => line.kind !== "add")
        .map((line) => line.text)
        .join("\n"),
    ).toBe(older);
    expect(
      result
        .filter((line) => line.kind !== "remove")
        .map((line) => line.text)
        .join("\n"),
    ).toBe(newer);
  });

  it("diffs a local edit inside a long unchanged document accurately", () => {
    const leading = Array.from({ length: 2_500 }, (_, i) => `lead-${i}`);
    const trailing = Array.from({ length: 2_500 }, (_, i) => `tail-${i}`);
    const older = [...leading, "before-1", "before-2", ...trailing].join("\n");
    const newer = [
      ...leading,
      "after-1",
      "after-2",
      "after-3",
      ...trailing,
    ].join("\n");

    const result = diffDocumentLines(older, newer);

    expect(result).toHaveLength(5_005);
    expect(result[0]).toEqual({
      id: "equal:0:0",
      kind: "equal",
      text: "lead-0",
    });
    expect(result[2_499]).toEqual({
      id: "equal:2499:2499",
      kind: "equal",
      text: "lead-2499",
    });
    expect(result.slice(2_500, 2_505)).toEqual([
      { id: "remove:2500", kind: "remove", text: "before-1" },
      { id: "remove:2501", kind: "remove", text: "before-2" },
      { id: "add:2500", kind: "add", text: "after-1" },
      { id: "add:2501", kind: "add", text: "after-2" },
      { id: "add:2502", kind: "add", text: "after-3" },
    ]);
    expect(result[2_505]).toEqual({
      id: "equal:2502:2503",
      kind: "equal",
      text: "tail-0",
    });
    expect(result[5_004]).toEqual({
      id: "equal:5001:5002",
      kind: "equal",
      text: "tail-2499",
    });
  });

  it("keeps only context lines for identical snapshots", () => {
    expect(diffDocumentLines("same\ncontent\n", "same\ncontent\n")).toEqual([
      { id: "equal:0:0", kind: "equal", text: "same" },
      { id: "equal:1:1", kind: "equal", text: "content" },
    ]);
  });

  it("highlights added and removed lines", () => {
    expect(
      diffDocumentLines("# v1\n\nold line\n", "# v1\n\nnew line\n"),
    ).toEqual([
      { id: "equal:0:0", kind: "equal", text: "# v1" },
      { id: "equal:1:1", kind: "equal", text: "" },
      { id: "remove:2", kind: "remove", text: "old line" },
      { id: "add:2", kind: "add", text: "new line" },
    ]);
  });

  it("handles an entirely new snapshot", () => {
    expect(diffDocumentLines("", "hello")).toEqual([
      { id: "add:0", kind: "add", text: "hello" },
    ]);
  });
});
