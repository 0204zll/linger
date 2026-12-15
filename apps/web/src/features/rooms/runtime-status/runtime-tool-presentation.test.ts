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

  it.each(["en", "zh-CN"] as const)(
    "distinguishes generic search from a structured web search in %s",
    async (language) => {
      await setLanguage(language);
      const catalog = zhCN.runtimeStatus;
      const input = (metadata: object) => [
        {
          type: "content" as const,
          block: {
            label: "Input",
            format: "json" as const,
            content: JSON.stringify(metadata),
          },
        },
      ];
      for (const active of [true, false]) {
        expect(
          toolPresentation(
            translate,
            "search",
            undefined,
            input({ pattern: "activity" }),
            { active },
          ).summary,
        ).toBe(
          language === "en"
            ? active
              ? "Searching"
              : "Searched"
            : active
              ? catalog.summarySearch
              : catalog.summarySearchDone,
        );
        expect(
          toolPresentation(
            translate,
            "search",
            undefined,
            input({ status_actions: [{ id: "search_web" }] }),
            { active },
          ).summary,
        ).toBe(
          language === "en"
            ? active
              ? "Searching the web"
              : "Searched the web"
            : active
              ? catalog.search_web
              : catalog.search_web_done,
        );
      }
    },
  );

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

  it.each(["en", "zh-CN"] as const)(
    "localizes structured and legacy action summaries in %s",
    async (language) => {
      await setLanguage(language);
      const cases = [
        [
          "command",
          { id: "run_tests" },
          "Running tests",
          "Ran tests",
          "run_tests",
        ],
        [
          "command",
          { id: "git_check_changes" },
          "Checking changes",
          "Checked changes",
          "git_check_changes",
        ],
        [
          "command",
          { id: "build_project" },
          "Building the project",
          "Built the project",
          "build_project",
        ],
        [
          "search",
          { id: "search_text", target: "foo" },
          'Searching for "foo"',
          'Searched for "foo"',
          "search_text_target",
        ],
        [
          "browse",
          { id: "fetch_web", target: "example.com" },
          "Fetching example.com",
          "Fetched example.com",
          "fetch_web_target",
        ],
        [
          "read",
          { id: "teamhub_read_doc" },
          "Reading a document",
          "Read a document",
          "teamhub_read_doc",
        ],
        [
          "tool",
          { id: "use_skill" },
          "Using a skill",
          "Used a skill",
          "use_skill",
        ],
        [
          "tool",
          { id: "teamhub_create_agent", target: "Juno" },
          "Creating Juno",
          "Created Juno",
          "teamhub_create_agent_target",
        ],
        [
          "tool",
          { id: "connector_check", target: "Slack" },
          "Checking Slack",
          "Checked Slack",
          "connector_check_target",
        ],
        [
          "tool",
          { id: "connector_update", target: "GitHub" },
          "Updating GitHub",
          "Updated GitHub",
          "connector_update_target",
        ],
        [
          "tool",
          { id: "media_generate", target: "image" },
          "Generating an image",
          "Generated an image",
          "media_generate_image",
        ],
        [
          "tool",
          { id: "media_check_models", target: "video" },
          "Checking video models",
          "Checked video models",
          "media_check_models_video",
        ],
        [
          "file_change",
          { id: "write_files", target: "notes.md" },
          "Writing notes.md",
          "Wrote notes.md",
          "write_files_target",
        ],
        [
          "file_change",
          { id: "edit_files", count: 2 },
          "Editing 2 files",
          "Edited 2 files",
          "edit_files_count",
        ],
        [
          "search",
          { id: "list_files", count: 3 },
          "Looking through 3 folders",
          "Looked through 3 folders",
          "list_files_count",
        ],
      ] as const;
      const copy: Partial<Record<string, unknown>> = zhCN.runtimeStatus;
      for (const [kind, action, current, done, key] of cases) {
        const localize = (id: string, text: string) =>
          language === "en"
            ? text
            : String(copy[id])
                .replace("{target}", "target" in action ? action.target : "")
                .replace(
                  "{count}",
                  "count" in action ? String(action.count) : "",
                );
        for (const input of [
          { status_actions: [action] },
          { status_steps: [current] },
        ]) {
          const entries = inputEntries(input);
          expect(activityStatusLine(translate, kind, input).steps).toEqual([
            localize(key, current),
          ]);
          expect(
            toolPresentation(translate, kind, "native_tool", entries).summary,
          ).toBe(localize(key, current));
          expect(
            toolPresentation(translate, kind, "native_tool", entries, {
              active: false,
            }).summary,
          ).toBe(localize(`${key}_done`, done));
        }
      }

      const skill = {
        file_path: "/workspace/skills/ppt/SKILL.md",
        status_steps: ["Reading SKILL.md"],
      };
      const skillActive =
        language === "en"
          ? "Reading ppt skill"
          : zhCN.runtimeStatus.readSkillActive.replace("{name}", "ppt");
      const skillDone =
        language === "en"
          ? "Read ppt skill"
          : zhCN.runtimeStatus.readSkillDone.replace("{name}", "ppt");
      expect(activityStatusLine(translate, "read", skill).steps).toEqual([
        skillActive,
      ]);
      expect(
        toolPresentation(translate, "read", undefined, inputEntries(skill))
          .summary,
      ).toBe(skillActive);
      expect(
        toolPresentation(translate, "read", undefined, inputEntries(skill), {
          active: false,
        }).summary,
      ).toBe(skillDone);
    },
  );

  it("uses structured actions in order and falls back per step for newer action IDs", () => {
    const input = {
      path: "skills/ppt/SKILL.md",
      status_actions: [
        { id: "run_tests" },
        { id: "unknown_action" },
        { id: "read_files", target: "SKILL.md" },
      ],
      status_steps: [
        "Old tests wording",
        "Custom activity",
        "Reading SKILL.md",
      ],
    };
    expect(activityStatusLine(translate, "read", input).steps).toEqual([
      "Running tests",
      "Custom activity",
      "Reading SKILL.md",
    ]);
    expect(
      toolPresentation(translate, "read", undefined, inputEntries(input))
        .summary,
    ).toBe("Reading SKILL.md");
    const titled = {
      status_title: "Run unit test suite",
      status_steps: ["Running tests"],
    };
    expect(
      toolPresentation(
        translate,
        "command",
        "exec_command",
        inputEntries(titled),
        { active: false },
      ).summary,
    ).toBe("Run unit test suite");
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
    ).toBe("Searched");
  });

  it.each([
    ["tool", "compose_command", "Preparing command"],
    ["tool", "compose_file_change", "Preparing file edit"],
    ["tool", "compose_read", "Preparing file read"],
    ["tool", "compose_search", "Preparing search"],
    ["tool", "compose_tool", "Preparing tool"],
    ["recovery", "model_retry", "Retrying model request…"],
    ["recovery", "context_compaction", "Compacting context"],
    ["review", "permission_review", "Reviewing permission"],
    ["review", "stop_review", "Checking completion"],
    ["response", "awaiting_model", "Waiting for model"],
    ["response", "prefilling_context", "Prefilling your context"],
    ["response", "responding", "Typing"],
  ])("labels %s %s without content", (kind, title, label) => {
    expect(
      toolPresentation(translate, kind, title, [], { activityId: "phase-1" })
        .summary,
    ).toBe(label);
  });

  it.each(["en", "zh-CN"] as const)(
    "formats prefilling_context percentage with safe clamping and graceful fallback in %s",
    async (language) => {
      await setLanguage(language);
      const catalog = zhCN.runtimeStatus;
      const expectLabel = (
        progress:
          | { done?: number; total?: number; cached?: number; percent?: number }
          | undefined,
        expectedPercent?: number,
      ) => {
        const summary = toolPresentation(
          translate,
          "response",
          "prefilling_context",
          [],
          { activityId: "phase-1", progress },
        ).summary;
        if (expectedPercent === undefined) {
          expect(summary).toBe(
            language === "en"
              ? "Prefilling your context"
              : catalog.prefillingContext,
          );
        } else {
          expect(summary).toBe(
            language === "en"
              ? `Prefilling your context (${expectedPercent}%)`
              : catalog.prefillingContextPercent.replace(
                  "{percent}",
                  String(expectedPercent),
                ),
          );
        }
      };

      expectLabel(undefined);
      expectLabel({ done: 0, total: 0, percent: 45 });
      expectLabel({ done: 450, total: 1000, percent: 45 }, 45);
      expectLabel({ done: 1000, total: 1000, percent: 100 }, 99);
      expectLabel({ done: 333, total: 1000 }, 33);
      expectLabel({ done: 0, total: 1000, percent: Number.NaN }, 0);
      expectLabel({ total: Number.NaN, percent: 50 });
    },
  );

  it("recognizes composition metadata on a tool outside the phase namespace", () => {
    expect(
      toolPresentation(translate, "tool", "compose_read", []).summary,
    ).toBe("Compose read");
    expect(
      toolPresentation(translate, "tool", "compose_read", [
        {
          type: "content",
          block: {
            format: "json",
            label: "Input",
            content: JSON.stringify({
              status_actions: [{ id: "compose_read" }],
            }),
          },
        },
      ]).summary,
    ).toBe("Preparing file read");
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
    ).toBe("Retrying model request…");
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

  it("uses the MCP wire name only when structured labels are absent", () => {
    for (const tool of [
      "mcp__computer__ui_exec",
      "mcp__server__inspect_view",
    ]) {
      expect(activityStatusLine(translate, "tool", {}, tool).steps).toEqual([
        toolPresentation(translate, "tool", tool).summary,
      ]);
      expect(
        activityStatusLine(
          translate,
          "tool",
          { status_actions: [{ id: "run_tests" }] },
          tool,
        ).steps,
      ).toEqual(["Running tests"]);
    }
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
      ["Reading travel-préférences.md"],
    ],
    ["file_change", { paths: ["src/app.tsx"] }, ["Updating app.tsx"]],
    ["search", { query: "Tokyo flights Nov 7" }, ["Searching"]],
    ["browse", { url: "https://www.ceair.com/flights" }, ["Browsing page"]],
    ["message_read", {}, ["Reading messages"]],
    ["recovery", {}, ["Recovering the task"]],
    ["tool", { server: "computer", arguments: {} }, ["Running step"]],
    ["unknown", "{invalid", ["Running step"]],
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

  it.each(["en", "zh-CN"] as const)(
    "upgrades legacy teamhub_open_web to browse/fetch_web and uses non-completed copy on failure in %s",
    async (language) => {
      await setLanguage(language);
      const zh = zhCN.runtimeStatus;
      const legacyPayload = {
        command:
          'teamhub web open "https://www.modelscope.cn/posts/439687" 2>&1 | head -200',
        status_actions: [{ id: "teamhub_open_web" }],
        status_steps: ["Reading a page"],
      };
      const legacyEntries = inputEntries(legacyPayload);
      const dockLine = activityStatusLine(translate, "read", legacyPayload);
      expect(dockLine).toEqual({
        iconKind: "browse",
        steps: [
          language === "en"
            ? "Fetching modelscope.cn"
            : zh.fetch_web_target.replace("{target}", "modelscope.cn"),
        ],
      });

      const active = toolPresentation(
        translate,
        "read",
        "bash",
        legacyEntries,
        { active: true },
      );
      expect(active.category).toBe("browser");
      expect(active.summary).toBe(
        language === "en"
          ? "Fetching modelscope.cn"
          : zh.fetch_web_target.replace("{target}", "modelscope.cn"),
      );

      const succeeded = toolPresentation(
        translate,
        "read",
        "bash",
        legacyEntries,
        { active: false, outcome: "succeeded" },
      );
      expect(succeeded.category).toBe("browser");
      expect(succeeded.summary).toBe(
        language === "en"
          ? "Fetched modelscope.cn"
          : zh.fetch_web_target_done.replace("{target}", "modelscope.cn"),
      );

      const failed = toolPresentation(
        translate,
        "read",
        "bash",
        legacyEntries,
        { active: false, outcome: "failed" },
      );
      expect(failed.category).toBe("browser");
      expect(failed.summary).toBe(
        language === "en"
          ? "Fetch modelscope.cn"
          : zh.fetch_web_target_failed.replace("{target}", "modelscope.cn"),
      );

      const noUrlFallback = toolPresentation(
        translate,
        "read",
        "bash",
        inputEntries({
          command: 'teamhub web open "$url"',
          status_actions: [{ id: "teamhub_open_web" }],
        }),
        { active: false, outcome: "failed" },
      );
      expect(noUrlFallback.category).toBe("browser");
      expect(noUrlFallback.summary).toBe(
        language === "en" ? "Fetch web pages" : zh.fetch_web_failed,
      );

      expect(
        toolPresentation(
          translate,
          "search",
          "bash",
          inputEntries({ status_actions: [{ id: "search_web" }] }),
          { active: false, outcome: "failed" },
        ).summary,
      ).toBe(language === "en" ? "Search the web" : zh.search_web_failed);

      expect(
        toolPresentation(
          translate,
          "tool",
          "bash",
          inputEntries({
            status_actions: [{ id: "connector_post", target: "Gmail" }],
          }),
          { active: false, outcome: "failed" },
        ).summary,
      ).toBe(
        language === "en"
          ? "Post in Gmail"
          : zh.connector_post_target_failed.replace("{target}", "Gmail"),
      );

      expect(
        toolPresentation(translate, "message", "bash", undefined, {
          active: false,
          outcome: "failed",
        }).summary,
      ).toBe(language === "en" ? "Send update" : zh.summaryMessageFailed);
    },
  );
});

function inputEntries(payload: Record<string, unknown>) {
  return [
    {
      type: "content" as const,
      block: {
        format: "json" as const,
        label: "Input",
        content: JSON.stringify(payload),
      },
    },
  ];
}
