import { describe, expect, it } from "vitest";
import {
  formatDownloadableMeetingSummary,
  parseMeetingSummary,
} from "./meeting-overview";

const sessionMarkdown = `---
{
  "type": "Session",
  "title": "オープンソース personal agent プロジェクトけいかくかいぎ",
  "session_id": "capture_session_planning",
  "date": "2026-10-20",
  "sources": [{ "id": "R1", "resource": "teamhub://documents/t/versions/v1" }]
}
---

# オープンソース personal agent プロジェクトけいかくかいぎ

## Objective Summary

かいぎでオープンソースばんは**ローカルファーストのデータプライバシー**をコアのさべつかとした [R1]。だいいちだんかいはコアきのうにしゅうちゅうし，ふようなきのうをけずる。おんせいきのうのスケジュールはみてい。

## Keywords

- personal agent
- ローカルファースト [R1]
- [Northstar](../../clients/northstar.md)

## Meeting Summary

### プロダクトのいちづけ [00:00:10 - 00:05:00]

オープンソースばんはローカルファーストをちゅうしんにする。[R1]

- オープンソースのコアさべつかは**ローカルファースト** [R1]。
  - Evidence: Speaker 1, 00:01:00 [R1]
- にばんめものこす。
  - しょうさいのほそく。
- さんばんめ
- よんばんめ
- ごばんめ，じょうげんなし。
- Evidence: Speaker 2 [R1]

### リリースのリズム

10 がつまつにオープンソースかんりょう。
11 がつに PC ばん APP をリリース。

### みてい

None observed.

## Main Topics

### ターゲットユーザー [00:01:10 - 00:08:42]

- **そうぎょうしゃ**、えいぎょうとちいきサービスぎょうしゃをカバー [R1]。
  - Evidence: Speaker 1, 00:02:10 [R1]
- だいひょうてきなじれいに KOL グループがある。
- さんばんめはひょうじされない。

### リリースのリズム (00:09:00 - 00:15:30)

#### だんかいわけ

10 がつまつにオープンソースかんりょう，local first のコアとくちょうをうちだす [R1]。11 がつに PC ばん APP をリリース。

### みていのもんだい

None observed.

## Decisions And Outcomes

- Decision: だいいちばんはウェブばんをゆうせん [R1]
  - Evidence: Speaker 2, 00:12:00 [R1]
- Completed: ぎじゅつせんていのひょうかをかんりょう [[source:raw:S1]]
- Decision: ローカルデプロイに llama.cpp をさいよう
- Decision: きぞんのクラウドサンドボックスをさいりよう
- Decision: おうとうちえんは 1 びょうみまん

## Action Items

- Action: Gemma りょうしかテストのけっかをまとめる [R1]
  - Owner: Zhang San
  - Deadline: らいしゅうのきんようび
  - Evidence: Speaker 1, 00:20:00 [R1]
- Action: ウェブばんのデザインあんをよういする

## Pattern

None observed.
`;

describe("parseMeetingSummary", () => {
  it("splits a non-English Session page into the reader's blocks, dropping empty sections", () => {
    const blocks = parseMeetingSummary(sessionMarkdown);
    expect(blocks.map((block) => block.kind)).toEqual([
      "markdown",
      "keywords",
      "topics",
      "markdown",
      "outcomes",
      "outcomes",
      "markdown",
    ]);
    const [lead, keywords, topics, mainTopics, decisions, actions, pattern] =
      blocks;
    // Frontmatter stays with the first run for the knowledge presentation.
    expect(lead?.kind === "markdown" && lead.markdown).toMatch(/^---\n\{/u);
    expect(keywords).toEqual({
      kind: "keywords",
      title: "Keywords",
      keywords: ["personal agent", "ローカルファースト", "Northstar"],
    });
    expect(topics?.kind === "topics" && topics.topics).toEqual([
      {
        title: "プロダクトのいちづけ",
        time: "00:00:10 – 00:05:00",
        intro: "オープンソースばんはローカルファーストをちゅうしんにする。",
        points: [
          {
            text: "オープンソースのコアさべつかは**ローカルファースト**。",
            children: [],
          },
          {
            text: "にばんめものこす。",
            children: ["しょうさいのほそく。"],
          },
          { text: "さんばんめ", children: [] },
          { text: "よんばんめ", children: [] },
          {
            text: "ごばんめ，じょうげんなし。",
            children: [],
          },
        ],
      },
      {
        title: "リリースのリズム",
        time: null,
        intro:
          "10 がつまつにオープンソースかんりょう。 11 がつに PC ばん APP をリリース。",
        points: [],
      },
    ]);
    expect(mainTopics?.kind === "markdown" && mainTopics.markdown).toMatch(
      /^## Main Topics/u,
    );
    expect(decisions).toMatchObject({
      kind: "outcomes",
      title: "Decisions And Outcomes",
      outcomes: [
        {
          label: "Decision",
          text: "だいいちばんはウェブばんをゆうせん",
          children: [],
        },
        {
          label: "Completed",
          text: "ぎじゅつせんていのひょうかをかんりょう",
          children: [],
        },
        {
          label: "Decision",
          text: "ローカルデプロイに llama.cpp をさいよう",
        },
        {
          label: "Decision",
          text: "きぞんのクラウドサンドボックスをさいりよう",
        },
        {
          label: "Decision",
          text: "おうとうちえんは 1 びょうみまん",
        },
      ],
    });
    expect(actions).toMatchObject({
      title: "To-do list",
      outcomes: [
        {
          label: "Action",
          text: "Gemma りょうしかテストのけっかをまとめる",
          children: ["Owner: Zhang San", "Deadline: らいしゅうのきんようび"],
        },
        {
          label: "Action",
          text: "ウェブばんのデザインあんをよういする",
          children: [],
        },
      ],
    });
    // Pattern always shows, even when it only says None observed.
    expect(pattern).toEqual({
      kind: "markdown",
      markdown: "## Pattern\n\nNone observed.",
    });
  });

  it("hides None observed sections, keeping an empty to-do list and Pattern", () => {
    const blocks = parseMeetingSummary(
      [
        "## Objective Summary",
        "",
        "None observed.",
        "",
        "## Keywords",
        "",
        "None observed.",
        "",
        "## Decisions And Outcomes",
        "",
        "- Completed: Shipped 12.1. [R1]",
        "  - Evidence: [R1]",
        "",
        "## Action Items",
        "",
        "None observed.",
        "",
        "## Pattern",
        "",
        "None observed. [R1]",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      {
        kind: "outcomes",
        title: "Decisions And Outcomes",
        outcomes: [{ label: "Completed", text: "Shipped 12.1.", children: [] }],
      },
      { kind: "outcomes", title: "To-do list", outcomes: [] },
      { kind: "markdown", markdown: "## Pattern\n\nNone observed." },
    ]);
  });

  it("reads only the exact rendered labels and section titles", () => {
    const blocks = parseMeetingSummary(
      [
        "## Decisions And Outcomes",
        "",
        "- **Decision:** Ship the beta.",
        "- decision: Lowercase label.",
        "- Decision: Ship the web app.",
        "",
        "## decisions and outcomes",
        "",
        "- Decision: Not the generated section.",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      {
        kind: "outcomes",
        title: "Decisions And Outcomes",
        outcomes: [
          { label: null, text: "**Decision:** Ship the beta.", children: [] },
          { label: null, text: "decision: Lowercase label.", children: [] },
          { label: "Decision", text: "Ship the web app.", children: [] },
        ],
      },
      {
        kind: "markdown",
        markdown:
          "## decisions and outcomes\n\n- Decision: Not the generated section.",
      },
    ]);
  });

  it("keeps a page without these sections as one Markdown run", () => {
    expect(parseMeetingSummary("# Notes\n\nJust a paragraph.")).toEqual([
      { kind: "markdown", markdown: "# Notes\n\nJust a paragraph." },
    ]);
    expect(parseMeetingSummary("")).toEqual([]);
    // Meeting Summary without topics stays in the document.
    expect(
      parseMeetingSummary("## Meeting Summary\n\nNo topics here."),
    ).toEqual([
      { kind: "markdown", markdown: "## Meeting Summary\n\nNo topics here." },
    ]);
  });

  it("renders v4.3.0 Meeting Notes pages as one clean body plus focused Next steps", () => {
    const v4Session = [
      "## Meeting Notes",
      "",
      "### Q3 release: ship local ASR first",
      "",
      "- Prioritize macOS and Windows parity before Linux.",
      "  - Depends on QA clip benchmark completing Friday [R1].",
      "",
      "### Pricing model: stay undecided",
      "",
      "- Alex favors seat-based pricing; Sam prefers usage tiers [R1].",
      "",
      "## Action Items",
      "",
      "- Action: Run local ASR latency benchmark",
      "  - Details: Cover macOS and Windows 30-min clips; depends on QA test set",
      "  - Owner: Alex",
      "  - Deadline: Friday (2026-12-11)",
      "  - Priority: high",
      "  - Evidence: Recording [R1]",
      "- Action: Finalize pricing proposal",
      "  - Details: Compare seat vs. usage tiers for pilot accounts",
      "  - Evidence: Recording [R1]",
    ].join("\n");

    const blocks = parseMeetingSummary(v4Session);
    expect(blocks).toEqual([
      {
        kind: "markdown",
        markdown: [
          "### Q3 release: ship local ASR first",
          "",
          "- Prioritize macOS and Windows parity before Linux.",
          "  - Depends on QA clip benchmark completing Friday [R1].",
          "",
          "### Pricing model: stay undecided",
          "",
          "- Alex favors seat-based pricing; Sam prefers usage tiers [R1].",
        ].join("\n"),
      },
      {
        kind: "nextSteps",
        steps: [
          {
            title: "Run local ASR latency benchmark",
            owner: "Alex",
            deadline: "Friday (2026-12-11)",
            details:
              "Cover macOS and Windows 30-min clips; depends on QA test set",
          },
          {
            title: "Finalize pricing proposal",
            owner: null,
            deadline: null,
            details: "Compare seat vs. usage tiers for pilot accounts",
          },
        ],
      },
    ]);
  });

  it("extracts the v4.6.2 top overview paragraph separately before the first H3 heading", () => {
    const v462 = [
      "## Meeting Notes",
      "",
      "Confirmed shipping local ASR for macOS and Windows first; Q1 pricing remains open. [R1]",
      "",
      "### Local ASR",
      "- **Scope**: macOS and Windows first [R1]",
      "  - Linux deferred to 1.3",
      "",
      "## Action Items",
      "",
      "None observed.",
    ].join("\n");

    expect(parseMeetingSummary(v462)).toEqual([
      {
        kind: "overview",
        markdown:
          "Confirmed shipping local ASR for macOS and Windows first; Q1 pricing remains open. [R1]",
      },
      {
        kind: "markdown",
        markdown: [
          "### Local ASR",
          "- **Scope**: macOS and Windows first [R1]",
          "  - Linux deferred to 1.3",
        ].join("\n"),
      },
    ]);
  });

  it("omits Next steps on v4.3.0 pages when Action Items is empty and supports degraded notes", () => {
    const degraded = [
      "## Meeting Notes",
      "",
      "Brief mic check before the call; no substantive discussion [R1].",
      "",
      "## Action Items",
      "",
      "None observed.",
    ].join("\n");

    expect(parseMeetingSummary(degraded)).toEqual([
      {
        kind: "markdown",
        markdown:
          "Brief mic check before the call; no substantive discussion [R1].",
      },
    ]);
  });

  it("exports clean v4.6.2 Markdown on download while keeping legacy exports unchanged", () => {
    const v4Markdown = [
      "## Meeting Notes",
      "",
      "Confirmed shipping pilot to web and desktop Friday. [R1]",
      "",
      "### Pilot timeline",
      "",
      "- **Scope**: web and desktop only [R1].",
      "",
      "## Action Items",
      "",
      "- Action: Send pilot checklist",
      "  - Details: Include rollback steps for ops",
      "  - Owner: Lin",
      "  - Deadline: Thursday",
      "  - Evidence: Recording [R1]",
      "- Action: Verify rollback alerts",
      "  - Deadline: Friday",
      "  - Evidence: Recording [R1]",
      "- Action: Confirm launch owner",
      "  - Evidence: Recording [R1]",
    ].join("\n");

    const downloaded = formatDownloadableMeetingSummary({
      rawContent: `---\ntype: Session\n---\n\n# Pilot sync\n\n${v4Markdown}\n`,
      summaryMarkdown: v4Markdown,
      title: "Pilot sync",
      whenLabel: "Dec 10, 2026 · 20:00",
    });

    expect(downloaded).toBe(
      [
        "# Pilot sync",
        "Dec 10, 2026 · 20:00",
        "Confirmed shipping pilot to web and desktop Friday.\n\n### Pilot timeline\n\n- **Scope**: web and desktop only.",
        [
          "### Next steps",
          "",
          "- **Send pilot checklist** (Lin, Thursday)\n  Include rollback steps for ops",
          "- **Verify rollback alerts** (Friday)",
          "- **Confirm launch owner**",
        ].join("\n"),
      ].join("\n\n") + "\n",
    );

    const legacyRaw =
      "---\ntype: Session\n---\n\n# Old\n\n## Meeting Summary\n\n### Topic\n\n- Point [R1].\n";
    expect(
      formatDownloadableMeetingSummary({
        rawContent: legacyRaw,
        summaryMarkdown: "## Meeting Summary\n\n### Topic\n\n- Point [R1].\n",
        title: "Old",
      }),
    ).toBe(legacyRaw);
  });

  it("ignores ### lines inside fenced code blocks when splitting v4.6.2 lead overview", () => {
    const quotedOnly = [
      "## Meeting Notes",
      "",
      "Reviewed the markdown snippet below:",
      "",
      "```md",
      "### Inside code block",
      "- Not a real topic",
      "```",
    ].join("\n");

    expect(parseMeetingSummary(quotedOnly)).toEqual([
      {
        kind: "markdown",
        markdown: [
          "Reviewed the markdown snippet below:",
          "",
          "```md",
          "### Inside code block",
          "- Not a real topic",
          "```",
        ].join("\n"),
      },
    ]);

    const quotedThenTopic = [
      "## Meeting Notes",
      "",
      "Agreed on the template snippet:",
      "",
      "```md",
      "### Quoted heading",
      "```",
      "",
      "### Rollout plan",
      "",
      "- **Target**: ship Friday [R1].",
    ].join("\n");

    expect(parseMeetingSummary(quotedThenTopic)).toEqual([
      {
        kind: "overview",
        markdown: [
          "Agreed on the template snippet:",
          "",
          "```md",
          "### Quoted heading",
          "```",
        ].join("\n"),
      },
      {
        kind: "markdown",
        markdown: "### Rollout plan\n\n- **Target**: ship Friday [R1].",
      },
    ]);
  });
});

it("exports stored meeting headings and reads mixed-language action fields", () => {
  const page = [
    "## \u4f1a\u8bae\u7eaa\u8981",
    "",
    "Launch review. [R1]",
    "",
    "## \u4e0b\u4e00\u6b65",
    "",
    "- \u884c\u52a8\u9879\uff1aReview launch",
    "  - \u8d1f\u8d23\u4eba\uff1aLin",
    "  - Deadline: Friday",
    "  - \u4f9d\u636e\uff1aRecording [R1]",
  ].join("\n");
  const rendered = formatDownloadableMeetingSummary({
    title: "Launch",
    rawContent: page,
    summaryMarkdown: page,
  });
  expect(rendered).toContain(
    "### \u4e0b\u4e00\u6b65\n\n- **Review launch** (Lin, Friday)",
  );
  expect(rendered).not.toMatch(/Recording|Next steps|\[R1\]/u);
});
