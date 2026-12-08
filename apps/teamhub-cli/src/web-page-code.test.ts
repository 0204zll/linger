import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "./web-page.js";

describe("direct web code examples", () => {
  it.each([
    {
      label: "linked images",
      html: '<a href="https://target.example/link"><img src="/logo.png"></a>',
      fragments: [
        "https://docs.example/logo.png",
        "https://target.example/link",
      ],
    },
    {
      label: "links with line breaks",
      html: '<a href="https://target.example/link">Line 1<br>Line 2</a>',
      fragments: ["Line 1", "Line 2", "https://target.example/link"],
    },
    {
      label: "headings with line breaks",
      html: "<h1>Title<br>Subtitle</h1>",
      fragments: ["Title", "Subtitle"],
    },
    {
      label: "headings with images",
      html: '<h2><img src="/logo.png">Title</h2>',
      fragments: ["https://docs.example/logo.png", "Title"],
    },
  ])("serializes leaf content in $label", async ({ html, fragments }) => {
    const page = await htmlToMarkdown(
      `<main>${html}</main>`,
      "https://docs.example/sample",
    );
    for (const fragment of fragments) expect(page.markdown).toContain(fragment);
  });

  it.each([
    "<br>",
    "<div><br></div>",
    "<ul><li hidden>Hidden</li></ul>",
    "<table><thead></thead></table>",
  ])(
    "does not count empty flow markup as paragraph spacing: %s",
    async (empty) => {
      const page = await htmlToMarkdown(
        `<main><p>Before.</p>${empty}<p>After.</p></main>`,
        "https://docs.example/sample",
      );
      expect(page.markdown).toBe("Before.\n\nAfter.");
    },
  );

  it.each(["first\n\n\nlast", "first\n\n\n\nlast"])(
    "preserves consecutive blank lines in a code block",
    async (code) => {
      const page = await htmlToMarkdown(
        `<main><p>Example:</p><pre><code>${code}</code></pre><p>After.</p></main>`,
        "https://docs.example/sample",
      );
      expect(page.markdown).toContain(
        `\n\n\x60\x60\x60\n${code}\n\x60\x60\x60\n\n`,
      );
      expect(page.markdown).toMatch(/^Example:\n\n/);
      expect(page.markdown).toMatch(/\n\nAfter\.$/);
    },
  );
});
