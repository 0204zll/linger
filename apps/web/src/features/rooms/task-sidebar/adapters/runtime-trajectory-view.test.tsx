import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BubbleChatIcon } from "@hugeicons/core-free-icons";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Icon } from "@/components/ui/icon";
import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";
import { MessageMarkdown } from "../../chat/message-markdown";
import { writeClipboardText } from "@/lib/clipboard";

import {
  hasVisibleTrajectoryItems,
  RuntimeTrajectoryView,
} from "./runtime-trajectory-view";

vi.mock("@/lib/clipboard", () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));

describe("RuntimeTrajectoryView", () => {
  it("applies muted two-line prose to reasoning, commentary, and reply Markdown", () => {
    // Load the production stylesheet so nested chat typography participates in the cascade.
    const style = document.createElement("style");
    style.textContent = readFileSync(
      resolve(import.meta.dirname, "../../chat/message-markdown.css"),
      "utf8",
    );
    document.head.append(style);
    const message = (ordinal: number, text: string) =>
      codex(ordinal, "message", "response_item.message", {
        content: text,
        role: "assistant",
      });
    const records = [
      codex(0, "reasoning", "response_item.reasoning", {
        summary: [{ text: "Planning" }],
      }),
      { ...message(1, "Commentary"), phase: "commentary" },
      message(
        2,
        "## Heading\n\nParagraph with `code`.\n\n- List item\n\n> Quote\n\n| Column |\n| --- |\n| Cell |\n\n```js\nvalue\n```",
      ),
    ];
    render(
      <>
        <RuntimeTrajectoryView records={records} live={false} />
        <MessageMarkdown authorKind="agent" body="Room chat" />
        <MessageMarkdown
          authorKind="agent"
          body="Published body"
          variant="activity-output"
        />
      </>,
    );
    for (const text of ["Planning", "Commentary", "Heading"]) {
      const row = screen.getByText(text).closest("li")!;
      expect(row).toHaveClass(
        "text-xs",
        "leading-5",
        "text-app-activity-muted",
      );
      expect(row).not.toHaveClass("text-app-ink");
      expect(row.querySelector("svg")).toHaveAttribute("width", "14");
      expect(within(row).getByRole("region")).toContainElement(
        screen.getByText(text),
      );
    }
    const note = screen.getByText("Commentary");
    expect(note.closest("li")).toHaveAttribute("data-phase", "commentary");
    const markdown = screen.getByText("Heading").closest(".message-markdown")!;
    for (const selector of [
      "p",
      "h2",
      "code",
      "li",
      "blockquote",
      "pre code",
      "th",
      "td",
    ]) {
      const element = markdown.querySelector(selector)!;
      expect(getComputedStyle(element), selector).toMatchObject({
        color: "var(--app-activity-muted)",
        fontSize: "12px",
        lineHeight: "20px",
      });
    }
    expect(getComputedStyle(note)).toMatchObject({
      color: "var(--app-activity-muted)",
      fontSize: "12px",
      lineHeight: "20px",
    });
    expect(getComputedStyle(screen.getByText("Room chat"))).toMatchObject({
      color: "var(--app-ink)",
      fontSize: "15px",
      lineHeight: "1.5",
    });
    const published = screen.getByText("Published body");
    expect(getComputedStyle(published.parentElement!)).toMatchObject({
      color: "var(--app-ink)",
      fontSize: "15px",
      lineHeight: "1.66",
      letterSpacing: "-0.005em",
    });
    expect(getComputedStyle(published).lineHeight).toBe("1.66");
    style.remove();
  });

  it("shows a pending delivery as a tool and its delivered text directly in ink", () => {
    const command = "teamhub message send --content Done";
    const calls = [command, "teamhub message read"].map((cmd, ordinal) =>
      codex(ordinal, "tool_call", "response_item.function_call", {
        arguments: { cmd },
        call_id: String(ordinal),
        name: "exec_command",
      }),
    );
    const { rerender } = render(<RuntimeTrajectoryView live records={calls} />);
    const send = screen.getByTitle(`Ran ${command}`);
    expect(send).not.toHaveClass("activity-shimmer");
    expect(send.parentElement).toHaveClass("text-app-ink");
    expect(
      screen.getByTitle("Ran teamhub message read").parentElement,
    ).toHaveClass("text-app-activity-muted");
    expect(screen.queryByText("Done")).toBeNull();
    const receipt = codex(
      2,
      "tool_result",
      "response_item.function_call_output",
      { call_id: "0", output: "Delivered" },
    );
    rerender(<RuntimeTrajectoryView live records={[...calls, receipt]} />);
    const output = screen
      .getByText("Done")
      .closest('[data-variant="activity-output"]')!;
    expect(output).toBeVisible();
    expect(output.parentElement?.tagName).toBe("LI");
    expect(output.parentElement).toHaveClass("text-app-ink", "text-[15px]");
    expect(screen.queryByTitle(`Ran ${command}`)).toBeNull();
  });

  it.each([
    ["teamhub message send --content Attempted", true],
    ["teamhub message send --file ./report.md", false],
    ["teamhub message card --title Done", false],
  ])("keeps the command and receipt inspectable for %s", (cmd, failed) => {
    const output = failed ? "Permission denied" : "Delivered";
    const records = [
      codex(0, "tool_call", "response_item.function_call", {
        arguments: { cmd },
        call_id: "send",
        name: "exec_command",
      }),
      codex(1, "tool_result", "response_item.function_call_output", {
        call_id: "send",
        output,
        is_error: failed,
      }),
    ];
    render(<RuntimeTrajectoryView live={false} records={records} />);
    const button = screen.getByRole("button", { name: /^Ran / });
    expect(within(button).getByText(`Ran ${cmd}`)).toBeVisible();
    if (failed) expect(within(button).getByText("Failed")).toBeVisible();
    expect(button).toHaveClass("text-app-ink");
    const bubble = render(<Icon icon={BubbleChatIcon} size={14} />);
    expect(button.querySelector("svg")).toEqual(
      bubble.container.firstElementChild,
    );
    expect(screen.queryByText("Attempted")).toBeNull();
    fireEvent.click(button);
    const card = screen.getByRole("region", { name: "Output" });
    expect(card).toHaveClass("text-app-ink");
    expect(within(card).getByText(output)).toBeVisible();
  });

  it.each([
    ["exec_command", { cmd: "" }, "Called Exec command"],
    ["Bash", { command: [] }, "Called Bash"],
    ["Bash", { command: "   " }, "Called Bash"],
    ["exec_command", { CommandLine: [123] }, "Called Exec command"],
  ] as const)(
    "shows the tool name for an empty %s input %j",
    (name, args, title) => {
      const call = codex(0, "tool_call", "response_item.function_call", {
        arguments: args,
        name,
      });
      render(<RuntimeTrajectoryView live={false} records={[call]} />);
      expect(screen.getByTitle(title)).toHaveTextContent(title);
    },
  );

  it("wraps a Codex command once in the card header and keeps its output copyable", async () => {
    const command = "pnpm --filter @linger/web test src/i18n/catalog.test.ts";
    const records = [
      codex(0, "reasoning", "response_item.reasoning", {
        summary: [{ text: "**Checking the tests**", type: "summary_text" }],
        type: "reasoning",
      }),
      codex(1, "tool_call", "response_item.function_call", {
        arguments: JSON.stringify({
          cmd: command,
          path: "/workspace",
          duration_ms: 100,
        }),
        call_id: "c1",
        name: "exec_command",
        type: "function_call",
      }),
      codex(2, "tool_result", "response_item.function_call_output", {
        call_id: "c1",
        output: "12 passed",
        type: "function_call_output",
      }),
      codex(3, "tool_call", "response_item.custom_tool_call", {
        call_id: "c2",
        input:
          "*** Begin Patch\n*** Update File: notes.md\n@@\n-old line\n+new line\n*** End Patch",
        name: "apply_patch",
        type: "custom_tool_call",
      }),
      codex(4, "tool_result", "response_item.custom_tool_call_output", {
        call_id: "c2",
        output: "Success",
        type: "custom_tool_call_output",
      }),
      codex(5, "tool_call", "response_item.web_search_call", {
        action: { query: "vitest docs", type: "search" },
        status: "completed",
        type: "web_search_call",
      }),
      codex(6, "message", "response_item.message", {
        content: [{ text: "All **green**.", type: "output_text" }],
        role: "assistant",
        type: "message",
      }),
    ];

    render(<RuntimeTrajectoryView live records={records} />);

    expect(screen.getByText("Checking the tests")).toBeVisible();
    const ran = screen.getByTitle(`Ran ${command}`);
    const ranButton = ran.closest("button")!;
    expect(ranButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(ranButton);
    expect(ranButton).toHaveAttribute("aria-expanded", "true");
    const commandCard = screen.getByRole("region", { name: "Output" });
    const header = within(commandCard).getByTitle(command);
    expect(header).toHaveTextContent(command);
    expect(header).toHaveClass(
      "font-mono",
      "whitespace-pre-wrap",
      "break-words",
    );
    expect(commandCard).toHaveClass("text-app-activity-muted");
    expect(header).not.toHaveClass("truncate");
    expect(within(commandCard).getAllByText(command)).toHaveLength(1);
    expect(commandCard.querySelector("pre")).toHaveTextContent("12 passed");
    expect(commandCard).not.toHaveTextContent(/\/workspace|Duration/);
    const copy = within(commandCard).getByRole("button", { name: "Copy" });
    expect(copy).toHaveClass("shrink-0");
    expect(copy.parentElement).toHaveClass(
      "min-h-10",
      "items-start",
      "justify-between",
    );
    fireEvent.click(copy);
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenLastCalledWith(
        `${command}\n\n12 passed`,
      ),
    );
    const edited = screen.getByTitle("Edited notes.md");
    fireEvent.click(edited.closest("button")!);
    expect(screen.getByText("-old line")).toHaveClass(
      "text-app-activity-diff-del",
    );
    expect(screen.getByText("+new line")).toHaveClass(
      "text-app-activity-diff-add",
    );
    expect(screen.getByText("+1")).toBeVisible();
    expect(screen.getByText("-1")).toBeVisible();
    expect(screen.queryByText("*** Begin Patch")).not.toBeInTheDocument();
    // A hosted search has no result record; its own status settles it.
    expect(screen.getByTitle("Searched vitest docs")).not.toHaveClass(
      "activity-shimmer",
    );
    expect(screen.getByText("green").tagName).toBe("STRONG");
    // The reply reads as the turn's prose, not a chat bubble among its steps.
    expect(
      screen.getByText("green").closest(".room-message-bubble"),
    ).toBeNull();
    fireEvent.click(ranButton);
    expect(ranButton).toHaveAttribute("aria-expanded", "false");
  });

  it("splits Claude Code messages into calls and leaves private thinking out", () => {
    const records = [
      claude(0, "assistant", [
        { signature: "s", thinking: "private", type: "thinking" },
        {
          id: "t1",
          input: { command: "ls docs" },
          name: "Bash",
          type: "tool_use",
        },
        {
          id: "t2",
          input: {
            file_path: "docs/a.md",
            new_string: "Hello",
            old_string: "Hi",
          },
          name: "Edit",
          type: "tool_use",
        },
        {
          id: "t3",
          input: { path: "src", pattern: "TODO" },
          name: "Grep",
          type: "tool_use",
        },
      ]),
      claude(1, "user", [
        { content: "a.md\nb.md", tool_use_id: "t1", type: "tool_result" },
      ]),
      claude(2, "assistant", [{ text: "Updated a.md.", type: "text" }]),
    ];

    render(<RuntimeTrajectoryView live={false} records={records} />);

    expect(screen.queryByText(/private/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Thinking recorded/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Ran ls docs"));
    expect(screen.getByText(/a\.md\s+b\.md/)).toBeVisible();
    fireEvent.click(screen.getByTitle("Edited docs/a.md"));
    expect(screen.getByText("-Hi")).toBeVisible();
    expect(screen.getByText("+Hello")).toBeVisible();
    expect(screen.getByTitle("Searched TODO in src")).toBeVisible();
    expect(screen.getByText("Updated a.md.")).toBeVisible();
  });

  it("reads Pi tool calls and marks a call without a result pending only while live", () => {
    const records = [
      pi(0, "message", "assistant", {
        content: [
          { text: "Looking first.", type: "text" },
          {
            arguments: { command: "ls" },
            id: "p1",
            name: "bash",
            type: "toolCall",
          },
          {
            arguments: { newText: "two", oldText: "one", path: "notes.md" },
            id: "p2",
            name: "edit",
            type: "toolCall",
          },
        ],
        role: "assistant",
      }),
      pi(1, "tool_result", "toolResult", {
        content: [{ text: "readme.txt", type: "text" }],
        role: "toolResult",
        toolCallId: "p1",
        toolName: "bash",
      }),
    ];

    const { rerender } = render(
      <RuntimeTrajectoryView live records={records} />,
    );

    expect(screen.getByText("Looking first.")).toBeVisible();
    fireEvent.click(screen.getByTitle("Ran ls"));
    expect(screen.getByText("readme.txt")).toBeVisible();
    expect(screen.getByTitle("Ran ls")).not.toHaveClass("activity-shimmer");
    expect(screen.getByTitle("Edited notes.md")).toHaveClass(
      "activity-shimmer",
    );
    rerender(<RuntimeTrajectoryView live={false} records={records} />);
    expect(screen.getByTitle("Edited notes.md")).not.toHaveClass(
      "activity-shimmer",
    );
  });

  it.each([
    ["README.md", "# Details\n"],
    ["guide.MDX", ""],
    ["notes.markdown", ""],
  ])("highlights Markdown source from %s", (path, intro) => {
    const source = intro + "1. Open **Settings**\n2. Read <details>";
    const records = [
      claude(0, "assistant", [
        {
          id: "read",
          input: { file_path: path },
          name: "Read",
          type: "tool_use",
        },
      ]),
      claude(1, "user", [
        { content: source, tool_use_id: "read", type: "tool_result" },
      ]),
    ];

    render(<RuntimeTrajectoryView live={false} records={records} />);

    fireEvent.click(screen.getByTitle("Read " + path));
    const card = screen.getByRole("region", { name: "Output" });
    expect(within(card).getByText("1.")).toHaveClass(
      "text-app-activity-md-heading",
    );
    expect(within(card).getByText("**Settings**")).toHaveClass(
      "text-app-activity-md-bold",
    );
    if (intro) {
      expect(within(card).getByText(/#+ Details/)).toHaveClass(
        "text-app-activity-md-heading",
        "font-medium",
      );
    }
    expect(card.querySelector("pre")?.textContent).toBe(source);
    expect(card.querySelector("details")).toBeNull();
    expect(card).not.toHaveTextContent("Succeeded");
  });

  it.each(["calculate.py", "script.sh", "notes.txt"])(
    "renders %s as plain source even when it starts with a hash",
    (path) => {
      const source = "# comment\na ** 2 + b ** 2";
      const records = [
        claude(0, "assistant", [
          {
            id: "read",
            input: { file_path: path },
            name: "Read",
            type: "tool_use",
          },
        ]),
        claude(1, "user", [
          { content: source, tool_use_id: "read", type: "tool_result" },
        ]),
      ];

      render(<RuntimeTrajectoryView live={false} records={records} />);

      fireEvent.click(screen.getByTitle("Read " + path));
      const pre = screen
        .getByRole("region", { name: "Output" })
        .querySelector("pre");
      expect(pre?.textContent).toBe(source);
      expect(
        pre?.querySelector(
          ".text-app-activity-md-heading, .text-app-activity-md-bold",
        ),
      ).toBeNull();
    },
  );

  it("keeps protocol fields out of native tool details and places failure beside the step", () => {
    const records = [
      codex(0, "tool_call", "response_item.function_call", {
        arguments: JSON.stringify({
          role: "button",
          name: "Save",
          status_title: "Clicking Save",
          status_steps: ["Clicking"],
          status_actions: [{ id: "click" }],
        }),
        call_id: "click",
        name: "mcp__computer__click",
        type: "function_call",
      }),
      codex(1, "tool_result", "response_item.function_call_output", {
        call_id: "click",
        is_error: true,
        output: "Target unavailable",
        type: "function_call_output",
      }),
    ];

    render(<RuntimeTrajectoryView live={false} records={records} />);

    const summary = screen.getByTitle("Called Click");
    const badge = screen.getByText("Failed");
    expect(summary.nextElementSibling).toBe(badge);
    expect(badge).toHaveClass(
      "bg-app-activity-hover",
      "text-app-activity-muted",
    );
    expect(
      summary.previousElementSibling?.closest(".text-app-activity-muted"),
    ).toBe(summary.parentElement);
    fireEvent.click(summary);
    const card = screen.getByRole("region", { name: "Output" });
    expect(screen.getAllByText("Failed")).toHaveLength(1);
    expect(within(card).getByTitle("Click").nextElementSibling).toBeNull();
    const role = within(card).getByText("Role").nextElementSibling;
    expect(role).toHaveTextContent("button");
    expect(role).toHaveClass("font-mono", "text-[12px]", "leading-[1.65]");
    expect(within(card).getByText("Target unavailable")).toHaveClass(
      "text-app-activity-muted",
      "font-mono",
      "leading-[1.65]",
    );
    expect(card).not.toHaveTextContent(
      /Failed|Error|status_title|status_steps|status_actions|\{/,
    );
  });

  it("keeps native reads and failed commands without output quiet", () => {
    const path = "/home/leo/linger/docs/guide.md";
    const command = "git status --short";
    render(
      <RuntimeTrajectoryView
        live={false}
        records={[
          ...[
            ["Read", { file_path: path }],
            ["exec_command", { cmd: command }],
          ].map(([name, args], index) =>
            codex(index, "tool_call", "response_item.function_call", {
              arguments: JSON.stringify(args),
              call_id: `c${index}`,
              name,
              type: "function_call",
            }),
          ),
          codex(2, "tool_result", "response_item.function_call_output", {
            call_id: "c1",
            is_error: true,
            output: "",
            type: "function_call_output",
          }),
        ]}
      />,
    );
    const readRow = screen.getByTitle(path);
    const commandRow = screen.getByTitle(command);
    expect(readRow).toHaveTextContent(`Read ${path}`);
    expect(commandRow).toHaveTextContent(`Ran ${command}`);
    expect(within(commandRow).getByText("Failed")).toHaveClass(
      "text-app-activity-muted",
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("renders Pi powershell calls as shell commands", () => {
    const records = [
      pi(0, "message", "assistant", {
        content: [
          {
            arguments: { command: "Get-ChildItem" },
            id: "ps1",
            name: "powershell",
            type: "toolCall",
          },
        ],
        role: "assistant",
      }),
      pi(1, "tool_result", "toolResult", {
        content: [{ text: "notes.md", type: "text" }],
        role: "toolResult",
        toolCallId: "ps1",
        toolName: "powershell",
      }),
    ];

    render(<RuntimeTrajectoryView live={false} records={records} />);

    const ran = screen.getByTitle("Ran Get-ChildItem");
    fireEvent.click(ran);
    expect(screen.getByText("notes.md")).toBeVisible();
  });

  it("reads Antigravity PLANNER_RESPONSE tool calls and assistant prose", () => {
    const records: TeamHubMessageActivityRecord[] = [
      {
        category: "message",
        native_record: {
          content: "Inspect the repo",
          step_index: 0,
          type: "USER_INPUT",
        },
        native_type: "USER_INPUT",
        ordinal: 0,
        redacted_fields: [],
        role: "user",
        turn_id: "step-0",
      },
      {
        category: "tool_call",
        native_record: {
          content: "Checking the workspace.",
          step_index: 1,
          tool_calls: [
            {
              args: { CommandLine: JSON.stringify("git status") },
              id: "agy-1",
              name: "run_command",
            },
            {
              args: { AbsolutePath: "docs/guide.md" },
              id: "agy-2",
              name: "view_file",
            },
            {
              args: { DirectoryPath: JSON.stringify("src") },
              id: "agy-3",
              name: "list_dir",
            },
            {
              args: {
                Query: JSON.stringify("antigravity"),
                SearchPath: JSON.stringify("apps"),
              },
              id: "agy-4",
              name: "grep_search",
            },
            {
              args: {
                Path: JSON.stringify("docs/notes.md"),
                Replacement: JSON.stringify("updated line"),
                Target: JSON.stringify("stale line"),
              },
              id: "agy-5",
              name: "edit_file",
            },
            {
              args: {
                Content: JSON.stringify("hello world"),
                Path: JSON.stringify("docs/new.md"),
              },
              id: "agy-6",
              name: "write_file",
            },
          ],
          type: "PLANNER_RESPONSE",
        },
        native_type: "PLANNER_RESPONSE",
        ordinal: 1,
        redacted_fields: [],
        role: "assistant",
        tool_call_id: "agy-1",
        tool_name: "run_command",
        turn_id: "step-1",
      },
      {
        category: "tool_result",
        native_record: {
          content: "nothing to commit",
          step_index: 2,
          tool_call_id: "agy-1",
          type: "GENERIC",
        },
        native_type: "GENERIC",
        ordinal: 2,
        redacted_fields: [],
        tool_call_id: "agy-1",
        turn_id: "step-2",
      },
    ];

    render(<RuntimeTrajectoryView live={false} records={records} />);

    expect(screen.getByText("Checking the workspace.")).toBeVisible();
    expect(screen.getByTitle("Ran git status")).toBeVisible();
    expect(screen.getByTitle("Read docs/guide.md")).toBeVisible();
    expect(screen.getByTitle("Listed src")).toBeVisible();
    expect(screen.getByTitle("Searched antigravity in apps")).toBeVisible();
    fireEvent.click(screen.getByTitle("Edited docs/notes.md"));
    expect(screen.getByText("-stale line")).toHaveClass(
      "text-app-activity-diff-del",
    );
    expect(screen.getByText("+updated line")).toHaveClass(
      "text-app-activity-diff-add",
    );
    fireEvent.click(screen.getByTitle("Wrote docs/new.md"));
    expect(screen.getByText("+hello world")).toHaveClass(
      "text-app-activity-diff-add",
    );
  });

  it("recognizes extended Codex, Antigravity, and Claude tool shapes and diffs", () => {
    const records: TeamHubMessageActivityRecord[] = [
      codex(0, "tool_call", "response_item.function_call", {
        arguments: JSON.stringify({ command: "pnpm check" }),
        call_id: "c-shell",
        name: "shell_command",
        type: "function_call",
      }),
      codex(1, "tool_call", "response_item.function_call", {
        arguments: JSON.stringify({
          changes: [
            {
              diff: "-before\n+after",
              kind: "update",
              path: "src/index.ts",
            },
          ],
        }),
        call_id: "c-patch",
        name: "patch_apply",
        type: "function_call",
      }),
      claude(2, "assistant", [
        {
          id: "nb-1",
          input: {
            new_source: "print('updated')",
            notebook_path: "notebooks/eval.ipynb",
          },
          name: "NotebookEdit",
          type: "tool_use",
        },
      ]),
      {
        category: "tool_call",
        native_record: {
          step_index: 3,
          tool_calls: [
            {
              args: {
                CodeContent: JSON.stringify("export const ok = true;"),
                TargetFile: JSON.stringify("src/new.ts"),
              },
              id: "agy-write",
              name: "write_to_file",
            },
            {
              args: {
                ReplacementContent: JSON.stringify("const v = 2;"),
                TargetContent: JSON.stringify("const v = 1;"),
                TargetFile: JSON.stringify("src/app.ts"),
              },
              id: "agy-replace",
              name: "replace_file_content",
            },
            {
              args: {
                ReplacementChunks: [
                  {
                    ReplacementContent: JSON.stringify("beta"),
                    TargetContent: JSON.stringify("alpha"),
                  },
                ],
                TargetFile: JSON.stringify("src/multi.ts"),
              },
              id: "agy-multi",
              name: "multi_replace_file_content",
            },
            {
              args: { AbsolutePath: JSON.stringify("src/outline.ts") },
              id: "agy-outline",
              name: "view_file_outline",
            },
            {
              args: { Query: JSON.stringify("linger release") },
              id: "agy-search",
              name: "search_web",
            },
            {
              args: { Url: JSON.stringify("https://example.com/spec") },
              id: "agy-fetch",
              name: "read_url_content",
            },
          ],
          type: "PLANNER_RESPONSE",
        },
        native_type: "PLANNER_RESPONSE",
        ordinal: 3,
        redacted_fields: [],
        role: "assistant",
        tool_call_id: "agy-write",
        tool_name: "write_to_file",
        turn_id: "step-3",
      },
    ];

    render(<RuntimeTrajectoryView live={false} records={records} />);

    expect(screen.getByTitle("Ran pnpm check")).toBeVisible();
    fireEvent.click(screen.getByTitle("Edited src/index.ts"));
    expect(screen.getByText("-before")).toHaveClass(
      "text-app-activity-diff-del",
    );
    expect(screen.getByText("+after")).toHaveClass(
      "text-app-activity-diff-add",
    );
    fireEvent.click(screen.getByTitle("Edited notebooks/eval.ipynb"));
    expect(screen.getByText("+print('updated')")).toHaveClass(
      "text-app-activity-diff-add",
    );
    fireEvent.click(screen.getByTitle("Wrote src/new.ts"));
    expect(screen.getByText("+export const ok = true;")).toHaveClass(
      "text-app-activity-diff-add",
    );
    fireEvent.click(screen.getByTitle("Edited src/app.ts"));
    expect(screen.getByText("-const v = 1;")).toHaveClass(
      "text-app-activity-diff-del",
    );
    expect(screen.getByText("+const v = 2;")).toHaveClass(
      "text-app-activity-diff-add",
    );
    fireEvent.click(screen.getByTitle("Edited src/multi.ts"));
    expect(screen.getByText("-alpha")).toHaveClass(
      "text-app-activity-diff-del",
    );
    expect(screen.getByText("+beta")).toHaveClass("text-app-activity-diff-add");
    expect(screen.getByTitle("Read src/outline.ts")).toBeVisible();
    expect(screen.getByTitle("Searched linger release")).toBeVisible();
    expect(screen.getByTitle("Fetched https://example.com/spec")).toBeVisible();
  });

  it.each(["apply_patch", "patch_apply"])(
    "shortens every path in a %s header and keeps the raw paths in its tooltip and copy",
    async (tool) => {
      const paths = [
        "/Users/alice/Desktop/a.ts",
        "/home/alice/.config/linger/b.ts",
      ];
      const changes = paths.map((path) => ({
        path,
        kind: "add",
        content: "new line",
      }));
      const patch = [
        "*** Begin Patch",
        ...paths.flatMap((path) => [`*** Add File: ${path}`, "+new line"]),
        "*** End Patch",
      ].join("\n");
      const record =
        tool === "apply_patch"
          ? codex(0, "tool_call", "response_item.custom_tool_call", {
              call_id: "patch",
              input: patch,
              name: tool,
              type: "custom_tool_call",
            })
          : codex(0, "tool_call", "response_item.function_call", {
              arguments: JSON.stringify({ changes }),
              call_id: "patch",
              name: tool,
              type: "function_call",
            });

      render(<RuntimeTrajectoryView live={false} records={[record]} />);

      const raw = paths.join(", ");
      fireEvent.click(screen.getByTitle(`Edited ${raw}`));
      const card = screen.getByRole("region", { name: "Changes" });
      expect(within(card).getByTitle(raw)).toHaveTextContent(
        "~/Desktop/a.ts, ~/.config/linger/b.ts",
      );
      fireEvent.click(within(card).getByRole("button", { name: "Copy" }));
      await waitFor(() =>
        expect(
          vi.mocked(writeClipboardText).mock.lastCall?.[0].split("\n")[0],
        ).toBe(raw),
      );
    },
  );

  it("shortens a failed edit's header and retains the full path in the tooltip and copy", async () => {
    const path = "/Users/alice/worktrees/my-branch/src/app.ts";
    const error = "old_string not found in src/app.ts";
    const records: TeamHubMessageActivityRecord[] = [
      claude(0, "assistant", [
        {
          id: "edit-fail",
          input: {
            file_path: path,
            new_string: "const v = 2;",
            old_string: "const v = 999;",
          },
          name: "Edit",
          type: "tool_use",
        },
      ]),
      claude(1, "user", [
        {
          content: error,
          is_error: true,
          tool_use_id: "edit-fail",
          type: "tool_result",
        },
      ]),
      codex(2, "message", "response_item.message", {
        content: [{ text: "Checking one more file.", type: "output_text" }],
        role: "assistant",
      }),
      {
        category: "tool_result",
        native_record: { byte_count: 250000, omitted_too_large: true },
        native_type: "response_item.function_call_output",
        ordinal: 3,
        redacted_fields: [
          { byte_count: 250000, path: "", reason: "omitted_too_large" },
        ],
      },
    ];
    records[2] = { ...records[2]!, phase: "commentary", role: "assistant" };

    render(<RuntimeTrajectoryView live={false} records={records} />);

    const summary = screen.getByTitle(`Edited ${path}`);
    expect(summary.nextElementSibling).toHaveTextContent("Failed");
    fireEvent.click(summary);
    const card = screen.getByRole("region", { name: "Changes" });
    expect(within(card).getByTitle(path)).toHaveTextContent(
      "~/worktrees/my-branch/src/app.ts",
    );
    expect(card).not.toHaveTextContent(/\/Users\/alice|Failed/);
    expect(within(card).getByText(error)).toHaveClass(
      "text-app-activity-muted",
      "font-mono",
    );
    fireEvent.click(within(card).getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenLastCalledWith(
        `${path}\n\n${error}\n\n-const v = 999;\n+const v = 2;`,
      ),
    );
    expect(screen.getByText("Attempted changes")).toBeVisible();
    expect(screen.queryByText("+1")).not.toBeInTheDocument();
    expect(
      screen.getByText("Checking one more file.").closest("li"),
    ).toHaveAttribute("data-phase", "commentary");
    expect(
      screen.getByText("An oversized record was omitted from this view."),
    ).toBeVisible();
  });

  it("pairs reused IDs in block order, deduplicates replays and keeps the latest substantive outcome for each call", () => {
    const call = (command: string) => ({
      type: "tool_use",
      id: "shared",
      name: "Bash",
      input: { command },
    });
    const result = (content: string, is_error = false) => ({
      type: "tool_result",
      tool_use_id: "shared",
      content,
      is_error,
    });
    const omitted: TeamHubMessageActivityRecord = {
      ...claude(4, "user", []),
      category: "tool_result",
      tool_call_id: "shared",
      native_record: { omitted_too_large: true },
    };
    const first = call("first");
    const second = call("second");
    const failure = { ...result("second failure", true), id: "result-record" };
    const replay = claude(2, "assistant", [second]);
    replay.native_record.uuid = "replayed-line";
    const records = [
      omitted,
      replay,
      claude(3, "user", [result("incomplete"), failure, failure]),
      claude(1, "assistant", [
        first,
        first,
        result("first output"),
        second,
        second,
      ]),
    ];
    render(<RuntimeTrajectoryView live records={records} />);
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const [firstRow, secondRow] = rows as [HTMLElement, HTMLElement];
    expect(within(firstRow).getByTitle("Ran first")).not.toHaveClass(
      "activity-shimmer",
    );
    expect(within(secondRow).getByTitle("Ran second")).not.toHaveClass(
      "activity-shimmer",
    );
    expect(within(firstRow).queryByText("Failed")).toBeNull();
    expect(within(secondRow).getByText("Failed")).toBeVisible();
    fireEvent.click(within(firstRow).getByRole("button"));
    fireEvent.click(within(secondRow).getByRole("button"));
    expect(within(firstRow).getByText("first output")).toBeVisible();
    expect(within(secondRow).getByText("second failure")).toBeVisible();
    expect(screen.queryByText("incomplete")).toBeNull();
  });

  it("keeps identical commands with distinct results and folds a replay of the completed pair", () => {
    const call = (ordinal: number) =>
      codex(ordinal, "tool_call", "response_item.function_call", {
        name: "exec_command",
        call_id: "retry",
        arguments: JSON.stringify({ cmd: "check" }),
      });
    const result = (ordinal: number, failed: boolean) =>
      codex(ordinal, "tool_result", "response_item.function_call_output", {
        call_id: "retry",
        exit_code: failed ? 1 : 0,
        output: failed ? "first attempt" : "retry succeeded",
      });
    render(
      <RuntimeTrajectoryView
        live
        records={[
          call(0),
          result(1, true),
          call(2),
          result(3, false),
          call(4),
          result(5, false),
        ]}
      />,
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Failed")).toBeVisible();
    expect(within(rows[1]!).queryByText("Failed")).toBeNull();
    for (const row of rows) fireEvent.click(within(row).getByRole("button"));
    expect(within(rows[0]!).getByText("first attempt")).toBeVisible();
    expect(within(rows[1]!).getByText("retry succeeded")).toBeVisible();
  });

  it("uses turn and parent identity for out-of-order results and preserves unmatched calls and results", () => {
    const call = (n: number, command: string) =>
      codex(n, "tool_call", "response_item.function_call", {
        call_id: "same",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: command }),
      });
    const result = (n: number, output: string) =>
      codex(n, "tool_result", "response_item.function_call_output", {
        call_id: "same",
        output,
      });
    const withScope = (
      record: TeamHubMessageActivityRecord,
      turn: string,
      parent: string,
    ) => ({
      ...record,
      turn_id: turn,
      native_record: { ...record.native_record, parent_tool_use_id: parent },
    });
    const records = [
      withScope(result(0, "early output"), "one", "child-a"),
      withScope(call(1, "child-b"), "one", "child-b"),
      withScope(call(2, "child-a"), "one", "child-a"),
      withScope(result(3, "orphan output"), "two", "child-a"),
    ];
    const { rerender } = render(
      <RuntimeTrajectoryView live records={records} />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByTitle("Ran child-b")).toHaveClass("activity-shimmer");
    expect(screen.getByTitle("Ran child-a")).not.toHaveClass(
      "activity-shimmer",
    );
    const matchedRow = screen.getByTitle("Ran child-a").closest("li")!;
    fireEvent.click(within(matchedRow).getByRole("button"));
    expect(within(matchedRow).getByText("early output")).toBeVisible();
    const orphanRow = screen.getAllByRole("listitem").at(-1)!;
    fireEvent.click(within(orphanRow).getByRole("button"));
    expect(within(orphanRow).getByText("orphan output")).toBeVisible();
    rerender(<RuntimeTrajectoryView live={false} records={records} />);
    expect(screen.getByTitle("Ran child-b")).not.toHaveClass(
      "activity-shimmer",
    );
  });

  it("reports zero visible trajectory items for non-displayable native records", () => {
    const identityTranslate = ((message: { defaultMessage: string }) =>
      message.defaultMessage) as unknown as Parameters<
      typeof hasVisibleTrajectoryItems
    >[0];
    const records: TeamHubMessageActivityRecord[] = [
      {
        category: "lifecycle",
        native_record: { type: "session" },
        native_type: "session",
        ordinal: 0,
        redacted_fields: [],
      },
      claude(1, "assistant", [{ content_present: true, type: "thinking" }]),
    ];

    expect(hasVisibleTrajectoryItems(identityTranslate, records, false)).toBe(
      false,
    );
  });
});

function codex(
  ordinal: number,
  category: TeamHubMessageActivityRecord["category"],
  nativeType: string,
  payload: Record<string, unknown>,
): TeamHubMessageActivityRecord {
  return {
    category,
    native_record: { payload, type: nativeType.split(".")[0] },
    native_type: nativeType,
    ordinal,
    redacted_fields: [],
    turn_id: "turn-codex",
    ...(payload.role ? { role: payload.role as string } : {}),
    ...(typeof payload.call_id === "string"
      ? { tool_call_id: payload.call_id }
      : {}),
    ...(typeof payload.name === "string" ? { tool_name: payload.name } : {}),
  };
}

function claude(
  ordinal: number,
  role: "assistant" | "user",
  content: Record<string, unknown>[],
): TeamHubMessageActivityRecord {
  return {
    category: "message",
    native_record: { message: { content, role }, type: role },
    native_type: role,
    ordinal,
    redacted_fields: [],
    role,
    turn_id: "turn-claude",
  };
}

function pi(
  ordinal: number,
  category: TeamHubMessageActivityRecord["category"],
  role: string,
  message: Record<string, unknown>,
): TeamHubMessageActivityRecord {
  return {
    category,
    native_record: { id: `pi-${ordinal}`, message, type: "message" },
    native_type: "message",
    ordinal,
    redacted_fields: [],
    role,
    turn_id: `pi-${ordinal}`,
    ...(typeof message.toolCallId === "string"
      ? {
          tool_call_id: message.toolCallId,
          tool_name: message.toolName as string,
        }
      : {}),
  };
}
