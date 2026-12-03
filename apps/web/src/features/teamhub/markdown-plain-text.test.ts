import { describe, expect, it } from "vitest";

import { markdownPlainText, stripMarkdownForTts } from "./markdown-plain-text";

describe("markdownPlainText", () => {
  it.each([
    [
      "## Conclusion\n\n**Fixed**, see [MR](https://example.com/1).",
      "Conclusion\n\nFixed, see MR.",
    ],
    [
      "> Quote *emphasis* and ~~deleted~~ and __bold__",
      "Quote emphasis and deleted and bold",
    ],
    ["- [x] Done\n- Todo\n1. Step one", "Done\nTodo\n1. Step one"],
    ["##6. Launch plan", "6. Launch plan"],
    ["Above\n\n---\n\nBelow", "Above\n\nBelow"],
    [
      "![Screenshot](a.png) <https://example.com>",
      "Screenshot https://example.com",
    ],
  ])("drops Markdown syntax from %j", (markdown, plain) => {
    expect(markdownPlainText(markdown)).toBe(plain);
  });

  it("drops web-search citation markers", () => {
    expect(
      markdownPlainText(
        "First source\u3002\uE200cite\uE202turn3search9\uE201 Second\uE200cite\uE202turn0search0\uE202turn0search3\uE201",
      ),
    ).toBe("First source\u3002 Second");
  });

  it("flattens tables into cells without pipes or delimiter rows", () => {
    expect(
      markdownPlainText(
        "| Item | Status |\n| --- | :-: |\n| **A** | Done |\n\nEnd",
      ),
    ).toBe("Item · Status\nA · Done\n\nEnd");
  });

  it("keeps code, escapes, identifiers and issue numbers literal", () => {
    expect(
      markdownPlainText("Run `**a**` and \\*stars\\* snake_case_name 2*3"),
    ).toBe("Run **a** and *stars* snake_case_name 2*3");
    expect(markdownPlainText("#1 top priority\n#tag")).toBe(
      "#1 top priority\n#tag",
    );
    expect(markdownPlainText("```ts\nconst a = **b**;\n```")).toBe(
      "const a = **b**;",
    );
  });
});

describe("stripMarkdownForTts", () => {
  it("strips private-use citations, fenced code (closed and unclosed), tables, HTML, rules, and checkboxes", () => {
    const input = [
      "<!-- hidden comment -->",
      "## Release Summary",
      "> - [x] Verified **build** and _latency_\uE200cite\uE202turn0search1\uE201",
      "- [ ] Next item with <details><summary>note</summary><br/>detail</details>",
      "---",
      "| Metric | Value |",
      "| :--- | ---: |",
      "| Latency | 120ms |",
      "~~~bash",
      "echo ignored",
      "~~~",
      "Trailing code follows:",
      "```ts",
      "const unclosed = true;",
    ].join("\n");

    expect(stripMarkdownForTts(input)).toBe(
      "Release Summary Verified build and latency Next item with note detail Metric, Value. Latency, 120ms. Trailing code follows:",
    );
  });

  it("collapses bare URLs to hostnames without spelling query strings and preserves snake_case identifiers", () => {
    const input =
      "Review https://www.github.com/simplexai-labs/linger/pull/1062?tab=files#diff-1. Also check <https://docs.example.com/v2/guide?ref=top> and tts_auto_read_reply with foo__bar__baz and __bold__.";
    expect(stripMarkdownForTts(input)).toBe(
      "Review github.com. Also check docs.example.com and tts_auto_read_reply with foo__bar__baz and bold.",
    );
  });

  it("returns empty string for code-only messages", () => {
    expect(
      stripMarkdownForTts(
        "```ts\nexport const tts_auto_read_reply = true;\n```",
      ),
    ).toBe("");
    expect(stripMarkdownForTts("~~~\nonly fence\n~~~")).toBe("");
  });
});
