import { describe, expect, it } from "vitest";

import { repairEscapedNewlinePdf } from "./pdf-preview-bytes";

describe("repairEscapedNewlinePdf", () => {
  it("preserves non-ASCII bytes while replacing escaped line separators", () => {
    const prefix = new TextEncoder().encode("%PDF-1.4\\n%");
    const bytes = Uint8Array.from([...prefix, 0x80, 0xe9, 0xff, 0x5c, 0x6e]);
    const expectedPrefix = new TextEncoder().encode("%PDF-1.4\n%");
    expect(new Uint8Array(repairEscapedNewlinePdf(bytes.buffer))).toEqual(
      Uint8Array.from([...expectedPrefix, 0x80, 0xe9, 0xff, 0x0a]),
    );
  });

  it("leaves a PDF with carriage-return separators and a literal escape intact", () => {
    const bytes = new TextEncoder().encode(
      "%PDF-1.4\r1 0 obj\r(literal \\n text)\rendobj\r%%EOF\r",
    );
    expect(repairEscapedNewlinePdf(bytes.buffer)).toBe(bytes.buffer);
  });

  it("turns literal \\n sequences into real newlines for escaped dummy PDFs", () => {
    const escaped = "%PDF-1.4\\n1 0 obj\\n%%EOF\\n";
    const repaired = new TextDecoder().decode(
      new Uint8Array(
        repairEscapedNewlinePdf(new TextEncoder().encode(escaped).buffer),
      ),
    );

    expect(repaired).toBe("%PDF-1.4\n1 0 obj\n%%EOF\n");
  });

  it("leaves ordinary PDFs unchanged", () => {
    const ordinary = "%PDF-1.4\n1 0 obj\n%%EOF\n";
    const bytes = new TextEncoder().encode(ordinary);
    expect(repairEscapedNewlinePdf(bytes.buffer)).toBe(bytes.buffer);
  });
});
