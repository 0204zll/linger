import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  activityStatusLine,
  nativeToolKind,
  recoveryRetryMessage,
  toolGroupPresentation,
  toolNameLabel,
  toolPresentation,
} from "./runtime-tool-presentation";

describe("toolPresentation", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it.each([
    ["command", "command"],
    ["read", "read"],
    ["file_change", "edit"],
    ["search", "search"],
    ["browse", "browser"],
    ["message", "message"],
    ["message_read", "message_read"],
    ["delegation", "delegation"],
    ["recovery", "recovery"],
    ["tool", "tool"],
    ["unknown_kind", "tool"],
  ])("presents the %s kind as %s", (kind, category) => {
    expect(toolPresentation(translate, kind).category).toBe(category);
  });

  it("uses concrete category summaries without exposing raw shell commands", () => {
    expect(toolPresentation(translate, "read").summary).toBe("Reading files");
    expect(
      toolPresentation(translate, "read", undefined, undefined, {
        active: false,
      }).summary,
    ).toBe("Read files");
    expect(toolPresentation(translate, "message").summary).toBe(
      "Sending update",
    );
    expect(toolPresentation(translate, "tool").summary).toBe("Running step");
    expect(
      toolPresentation(translate, "command", "exec_command", [
        {
          type: "content",
          block: { format: "code", label: "Command", content: "cat ~/.env" },
        },
      ]).summary,
    ).toBe("Running command");
  });

  it("extracts skill names and file basenames for read and file_change calls", () => {
    expect(
      toolPresentation(
        translate,
        "read",
        "read_file",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({
                file_path: "/workspace/.agents/skills/ppt/SKILL.md",
              }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Read ppt skill");
    expect(
      toolPresentation(
        translate,
        "read",
        "read_file",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({
                file_path: "/workspace/docs/strategy-and-analysis.md",
              }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Read strategy-and-analysis.md");
    expect(
      toolPresentation(
        translate,
        "file_change",
        "edit_file",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({ path: "apps/web/src/app.tsx" }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Updated app.tsx");
    expect(
      toolPresentation(
        translate,
        "file_change",
        "apply_patch",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({
                paths: ["apps/web/src/features/rooms/activity.tsx"],
              }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Updated activity.tsx");
    expect(
      toolPresentation(
        translate,
        "read",
        "read_file",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({ filename: "docs/release-notes.md" }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Read release-notes.md");
    expect(
      toolPresentation(
        translate,
        "file_change",
        "NotebookEdit",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({
                notebook_path: "/workspace/notebooks/eval.ipynb",
              }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Updated eval.ipynb");
    expect(
      toolPresentation(
        translate,
        "file_change",
        "replace_file_content",
        [
          {
            type: "content",
            block: {
              format: "json",
              label: "Input",
              content: JSON.stringify({
                TargetFile: "/workspace/src/main.go",
              }),
            },
          },
        ],
        { active: false },
      ).summary,
    ).toBe("Updated main.go");
  });

  it.each([
    ["Read", undefined, "read"],
    ["view_file_outline", undefined, "read"],
    ["Edit", undefined, "file_change"],
    ["replace_file_content", undefined, "file_change"],
    ["multi_replace_file_content", undefined, "file_change"],
    ["write_to_file", undefined, "file_change"],
    ["patch_apply", undefined, "file_change"],
    ["NotebookEdit", undefined, "file_change"],
    ["exec_command", undefined, "command"],
    ["shell_command", undefined, "command"],
    ["run_command", undefined, "command"],
    ["Bash", undefined, "command"],
    ["powershell", undefined, "command"],
    ["Grep", undefined, "search"],
    ["grep_search", undefined, "search"],
    ["search_web", undefined, "search"],
    ["WebFetch", undefined, "browse"],
    ["read_url_content", undefined, "browse"],
    ["Task", undefined, "delegation"],
    ["Agent", undefined, "delegation"],
    ["mcp__browser__navigate", undefined, "browse"],
    ["mcp__computer__click", undefined, "tool"],
    ["navigate", "browser", "browse"],
    ["custom_tool", undefined, "tool"],
  ])(
    "classifies native tool %s (server=%s) as %s",
    (tool, server, expected) => {
      expect(nativeToolKind(tool, server)).toBe(expected);
    },
  );

  it("ignores daemon-synthesized status_steps so read/edit targets and settled summaries stay localized", async () => {
    const inputEntry = (payload: Record<string, unknown>) => [
      {
        type: "content" as const,
        block: {
          format: "json" as const,
          label: "Input",
          content: JSON.stringify(payload),
        },
      },
    ];

    expect(
      toolPresentation(
        translate,
        "read",
        "read_file",
        inputEntry({
          file_path: "/workspace/.agents/skills/ppt/SKILL.md",
          status_steps: ["Reading SKILL.md"],
        }),
        { active: false },
      ).summary,
    ).toBe("Read ppt skill");
    expect(
      toolPresentation(
        translate,
        "file_change",
        "apply_patch",
        inputEntry({
          paths: ["apps/web/src/app.tsx", "apps/web/src/main.tsx"],
          status_steps: ["Editing 2 files"],
        }),
        { active: false },
      ).summary,
    ).toBe("Updated app.tsx");
    expect(
      toolPresentation(
        translate,
        "search",
        "web_search",
        inputEntry({
          query: "linger activity",
          status_steps: ["Searching the web"],
        }),
        { active: false },
      ).summary,
    ).toBe("Searched web");
    expect(
      toolPresentation(
        translate,
        "browse",
        "web_fetch",
        inputEntry({
          url: "https://example.com/guide",
          status_steps: ["Fetching example.com"],
        }),
        { active: false },
      ).summary,
    ).toBe("Browsed page");
    expect(
      toolPresentation(
        translate,
        "command",
        "exec_command",
        inputEntry({
          command: "pnpm test",
          status_title: "Run unit test suite",
          status_steps: ["Running tests"],
        }),
        { active: false },
      ).summary,
    ).toBe("Run unit test suite");

    await setLanguage("zh-CN");
    expect(
      toolPresentation(
        translate,
        "read",
        "read_file",
        inputEntry({
          file_path: "/workspace/.agents/skills/ppt/SKILL.md",
          status_steps: ["Reading SKILL.md"],
        }),
        { active: true },
      ).summary,
    ).toBe(zhCN.runtimeStatus.readSkillActive.replace("{name}", "ppt"));
    expect(
      toolPresentation(
        translate,
        "read",
        "read_file",
        inputEntry({
          file_path: "/workspace/.agents/skills/ppt/SKILL.md",
          status_steps: ["Reading SKILL.md"],
        }),
        { active: false },
      ).summary,
    ).toBe(zhCN.runtimeStatus.readSkillDone.replace("{name}", "ppt"));
    expect(
      toolPresentation(
        translate,
        "file_change",
        "edit_file",
        inputEntry({
          filename: "apps/web/src/app.tsx",
          status_steps: ["Editing app.tsx"],
        }),
        { active: false },
      ).summary,
    ).toBe(zhCN.runtimeStatus.editFileDone.replace("{name}", "app.tsx"));
    expect(
      toolPresentation(
        translate,
        "search",
        "web_search",
        inputEntry({
          query: "linger activity",
          status_steps: ["Searching the web"],
        }),
        { active: false },
      ).summary,
    ).toBe(zhCN.runtimeStatus.summarySearchDone);
    expect(
      toolPresentation(
        translate,
        "browse",
        "web_fetch",
        inputEntry({
          url: "https://example.com/guide",
          status_steps: ["Fetching example.com"],
        }),
        { active: false },
      ).summary,
    ).toBe(zhCN.runtimeStatus.summaryBrowserDone);
  });

  it("labels a generic tool call by its tool name", () => {
    expect(
      toolPresentation(translate, "tool", "mcp__computer__get_window_state")
        .summary,
    ).toBe("Get window state");
    expect(toolPresentation(translate, "tool", "Skill").summary).toBe("Skill");
    expect(
      toolPresentation(translate, "unknown_kind", "run_script").summary,
    ).toBe("Run script");
    expect(
      toolPresentation(translate, "read", "mcp__computer__read").summary,
    ).toBe("Reading files");
    expect(toolNameLabel("mcp__teamhub__send_message")).toBe("Send message");
    expect(
      toolGroupPresentation(translate, [
        toolPresentation(translate, "tool", "Skill"),
      ]).label,
    ).toBe("Skill");
  });

  it("summarizes grouped operations with the lead action instead of black-box counts", () => {
    expect(
      toolGroupPresentation(
        translate,
        ["read", "command", "search"].map((kind) =>
          toolPresentation(translate, kind, undefined, undefined, {
            active: false,
          }),
        ),
      ).label,
    ).toBe("Read files · 3 steps");
    expect(
      toolGroupPresentation(translate, [
        toolPresentation(translate, "tool", "read_file", undefined, {
          active: false,
        }),
        toolPresentation(translate, "tool", "search_web", undefined, {
          active: false,
        }),
      ]).label,
    ).toBe("Read file · 2 steps");
    expect(
      toolGroupPresentation(translate, [
        toolPresentation(translate, "search", undefined, undefined, {
          active: false,
        }),
      ]).label,
    ).toBe("Searched web");
  });

  it("presents model retry recovery activities from structured retry_reason", () => {
    const jsonEntry = (payload: unknown) => [
      {
        type: "content" as const,
        block: {
          format: "json" as const,
          label: "Retry",
          content: JSON.stringify(payload),
        },
      },
    ];
    expect(
      toolPresentation(
        translate,
        "recovery",
        "model_retry",
        jsonEntry({
          retry_reason: "network_error",
          error_code: "responseStreamDisconnected",
        }),
      ).summary,
    ).toBe("Model connection failed, retrying…");
    expect(
      toolPresentation(
        translate,
        "recovery",
        "model_retry",
        jsonEntry({ retry_reason: "rate_limited" }),
      ).summary,
    ).toBe("Model rate limit hit, retrying…");
    expect(
      toolPresentation(
        translate,
        "recovery",
        "model_retry",
        jsonEntry({ retry_reason: "model_service_error" }),
      ).summary,
    ).toBe("Model service error, retrying…");
    expect(
      toolPresentation(
        translate,
        "recovery",
        "model_retry",
        jsonEntry({ retry_reason: "retrying" }),
      ).summary,
    ).toBe("Retrying model request…");
    expect(
      recoveryRetryMessage(jsonEntry({ retry_reason: "toString" })),
    ).toBeUndefined();
    expect(
      toolPresentation(
        translate,
        "recovery",
        "model_retry",
        jsonEntry({ retry_reason: "unknown_reason" }),
      ).summary,
    ).toBe("Recovering the task");
    expect(
      toolPresentation(translate, "recovery", "model_retry", [
        ...jsonEntry({ retry_reason: "network_error" }),
        ...jsonEntry({ retry_reason: "rate_limited" }),
      ]).summary,
    ).toBe("Model rate limit hit, retrying…");
  });
});

describe("activityStatusLine", () => {
  it("takes the Runtime's description as a group title", () => {
    expect(
      activityStatusLine(
        translate,
        "command",
        JSON.stringify({
          command: "npm test",
          status_title: "Run the unit tests",
          status_steps: ["Running tests"],
        }),
      ),
    ).toEqual({ steps: [], title: "Run the unit tests" });
  });

  it("plays the steps the Computer read from the call", () => {
    expect(
      activityStatusLine(translate, "search", {
        status_steps: ['Searching for "fares"', "", 3, "Reading notes.md"],
      }),
    ).toEqual({ steps: ['Searching for "fares"', "Reading notes.md"] });
  });

  it.each([
    [
      "read",
      { file_path: "/work/docs/travel-préférences.md" },
      ["Reading files"],
    ],
    ["file_change", { paths: ["src/app.tsx"] }, ["Editing files"]],
    ["search", { query: "Tokyo flights Nov 7" }, ["Searching"]],
    ["browse", { url: "https://www.ceair.com/flights" }, ["Browsing the web"]],
    ["message_read", {}, ["Reading messages"]],
    ["recovery", {}, ["Recovering the task"]],
    ["tool", { server: "computer", arguments: {} }, ["Using tools"]],
    ["unknown", "{invalid", ["Using tools"]],
    ["command", { command: "python3 compare_fares.py" }, []],
  ])("names an unnamed %s call by its kind", (kind, input, steps) => {
    expect(
      activityStatusLine(
        translate,
        kind,
        typeof input === "string" ? input : JSON.stringify(input),
      ),
    ).toEqual({ steps });
  });
});
