import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { normalizeDocumentContent } from "../../src/document-normalizer/document-normalizer-core.js";

describe("archive Markdown literals", () => {
  it("retains indentation and trailing spaces in an archived Markdown body", async () => {
    const source = "    const answer = 42;\n\nKeep this hard break.  \n";
    const archive = new JSZip().file("notes.md", source);
    const markdown = await normalizeDocumentContent({
      filename: "notes.zip",
      mediaType: "application/zip",
      source: await archive.generateAsync({ type: "uint8array" }),
    });

    expect(new TextDecoder().decode(markdown)).toBe(
      "## notes.md\n\n    const answer = 42;\n\nKeep this hard break.  \n",
    );
  });
});
