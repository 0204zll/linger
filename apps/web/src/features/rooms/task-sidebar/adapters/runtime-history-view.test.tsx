import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { TaskActivityLinksProvider } from "../../runtime-status/task-activity-block";
import { RuntimeHistoryView } from "./runtime-history-view";

describe("RuntimeHistoryView", () => {
  it("shows the user message by default in the activity timeline", () => {
    const records = [
      claudeRecord(0, "message", {
        native_type: "user",
        role: "user",
        native_record: {
          type: "user",
          message: { role: "user", content: "Please inspect the Room" },
        },
      }),
      claudeRecord(1, "reasoning", {
        native_type: "event_msg.agent_reasoning",
        native_record: {
          payload: { text: "Inspecting Room context" },
          type: "event_msg",
        },
      }),
    ] satisfies TeamHubMessageActivityRecord[];

    const { container } = render(<RuntimeHistoryView records={records} />);

    const userMessage = screen.getByText("Please inspect the Room");
    expect(userMessage).toBeVisible();
    expect(userMessage.closest("details")).toBeNull();
    expect(screen.getByText("Inspecting Room context")).toBeVisible();
    expect(screen.queryByText("Recorded data")).not.toBeInTheDocument();
    expect(container.querySelector('[aria-label="Activity log"]')).toHaveClass(
      "bg-card",
    );
  });

  it("groups native tool names without dumping input or output", () => {
    const records = [
      claudeRecord(0, "tool_call", {
        native_type: "assistant.tool_use",
        role: "assistant",
        tool_call_id: "tool-read",
        tool_name: "Read",
        native_record: {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "tool-read",
                name: "Read",
                input: { file_path: "/workspace/README.md" },
              },
            ],
          },
        },
      }),
      claudeRecord(1, "tool_result", {
        native_type: "user.tool_result",
        role: "user",
        tool_call_id: "tool-read",
        tool_name: "Read",
        native_record: {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-read",
                content: "README contents",
              },
            ],
          },
        },
      }),
      claudeRecord(2, "tool_call", {
        native_type: "assistant.tool_use",
        role: "assistant",
        tool_call_id: "tool-search",
        tool_name: "Search",
        native_record: { type: "assistant" },
      }),
    ] satisfies TeamHubMessageActivityRecord[];

    render(<RuntimeHistoryView records={records} />);

    const summary = screen.getByRole("button", { name: "Read · 2 steps" });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Read")).toBeVisible();
    expect(screen.getByText("Search")).toBeVisible();
    expect(screen.queryByText("Input")).not.toBeInTheDocument();
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
    expect(screen.queryByText("README contents")).not.toBeInTheDocument();
  });

  it("shows native tool names, not their arguments, in activity history", () => {
    const worktreePath =
      "/home/leo/repos/worktrees/linger/branch/docs/guide.md";
    const command = "pnpm --filter @linger/web test src/i18n/catalog.test.ts";
    const error = "Command exited with code 1";
    const tools = [
      ["exec_command", { cmd: command, path: "/workspace" }],
      ["exec_command", { cmd: `cat ${worktreePath}` }],
      ["send_message", {}],
    ] as const;
    const records = tools.map(([name, args], ordinal) =>
      claudeRecord(ordinal, "tool_call", {
        tool_name: name,
        tool_call_id: `call-${ordinal}`,
        native_type: "response_item.function_call",
        native_record: { payload: { name, arguments: JSON.stringify(args) } },
      }),
    );
    records.push(
      claudeRecord(3, "tool_result", {
        tool_name: "exec_command",
        tool_call_id: "call-0",
        native_type: "response_item.function_call_output",
        native_record: { payload: { output: error, is_error: true } },
      }),
    );
    render(<RuntimeHistoryView records={records} />);
    const group = screen.getByRole("button", {
      name: "Exec command · 3 steps",
    });
    expect(group).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(group);
    expect(screen.getAllByText("exec_command")).toHaveLength(2);
    expect(screen.getByText("send_message")).toBeVisible();
    expect(screen.queryByText(command)).toBeNull();
    expect(screen.queryByText(`cat ${worktreePath}`)).toBeNull();
    expect(screen.queryByText(error)).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("names native MCP completions by the raw invocation's tool", () => {
    render(
      <RuntimeHistoryView
        records={[
          claudeRecord(0, "provider_event", {
            native_type: "event_msg.mcp_tool_call_end",
            native_record: {
              payload: {
                invocation: {
                  tool: "exec_command",
                  arguments: { cmd: "cat README.md" },
                },
              },
            },
          }),
        ]}
      />,
    );
    expect(screen.getByText("Exec command")).toBeVisible();
    expect(screen.getByTitle("exec_command")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Exec command" })).toBeNull();
    expect(screen.queryByText(/README/)).not.toBeInTheDocument();
  });

  it("renders Activity response messages as Markdown", () => {
    render(
      <RuntimeHistoryView
        records={[
          claudeRecord(0, "message", {
            native_type: "response_item.message",
            role: "assistant",
            native_record: {
              payload: {
                content: "Check complete: **fixed**.",
                role: "assistant",
              },
              type: "response_item",
            },
          }),
        ]}
      />,
    );

    expect(screen.getByText("fixed").tagName).toBe("STRONG");
  });

  it("opens the Task a create step's receipt names", async () => {
    const created = "workitem_0123456789abcdef0123456789abcdef";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tasks/{taskId}/execution", () => ({
      status: "idle",
      task_id: created,
    }));
    const openTask = vi.fn();
    const command =
      'teamhub task create --name "Rivals" --requirement "Compare"';
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <TaskActivityLinksProvider openTask={openTask} tenantId="tenant-1">
            <RuntimeHistoryView
              records={[
                claudeRecord(0, "tool_call", {
                  native_type: "assistant.tool_use",
                  role: "assistant",
                  tool_call_id: "create",
                  tool_name: "Bash",
                  native_record: {
                    type: "assistant",
                    message: {
                      role: "assistant",
                      content: [
                        {
                          type: "tool_use",
                          id: "create",
                          name: "Bash",
                          input: { command },
                        },
                      ],
                    },
                  },
                }),
                claudeRecord(1, "tool_result", {
                  native_type: "user.tool_result",
                  role: "user",
                  tool_call_id: "create",
                  tool_name: "Bash",
                  native_record: {
                    type: "user",
                    message: {
                      role: "user",
                      content: [
                        {
                          type: "tool_result",
                          tool_use_id: "create",
                          content: `Task created and running\nTask ID: ${created}`,
                        },
                      ],
                    },
                  },
                }),
              ]}
            />
          </TaskActivityLinksProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Finished")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open task Rivals" }));
    expect(openTask).toHaveBeenCalledWith(created, "Rivals");
  });

  it("includes thinking, reply and every tool from mixed Claude messages", () => {
    render(
      <RuntimeHistoryView
        records={[
          claudeRecord(0, "tool_call", {
            native_type: "assistant.thinking",
            role: "assistant",
            native_record: {
              type: "assistant",
              message: {
                role: "assistant",
                content: [
                  { type: "thinking", content_present: true },
                  { type: "text", text: "Ready to **inspect**." },
                  { type: "tool_use", id: "read", name: "Read", input: {} },
                  { type: "tool_use", id: "search", name: "Search", input: {} },
                ],
              },
            },
          }),
        ]}
      />,
    );
    expect(
      screen.getByText("Thinking recorded · private content hidden"),
    ).toBeVisible();
    expect(screen.getByText("inspect").tagName).toBe("STRONG");
    const group = screen.getByRole("button", { name: "Read · 2 steps" });
    fireEvent.click(group);
    expect(within(group.closest("li")!).getByText("Read")).toBeVisible();
    expect(within(group.closest("li")!).getByText("Search")).toBeVisible();
  });

  it("renders Antigravity USER_INPUT and multi-tool PLANNER_RESPONSE without key collisions", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      render(
        <RuntimeHistoryView
          records={[
            claudeRecord(0, "message", {
              native_type: "USER_INPUT",
              role: "user",
              native_record: {
                type: "USER_INPUT",
                content: "Check the workspace",
              },
            }),
            claudeRecord(1, "tool_call", {
              native_type: "PLANNER_RESPONSE",
              role: "assistant",
              native_record: {
                type: "PLANNER_RESPONSE",
                content: "Running **checks**.",
                tool_calls: [
                  { name: "run_command", args: { CommandLine: "ls" } },
                  { name: "view_file", args: { AbsolutePath: "README.md" } },
                ],
              },
            }),
          ]}
        />,
      );
      expect(screen.getByText("Check the workspace")).toBeVisible();
      expect(screen.getByText("checks").tagName).toBe("STRONG");
      const group = screen.getByRole("button", {
        name: "Run command · 2 steps",
      });
      fireEvent.click(group);
      expect(
        within(group.closest("li")!).getByText("run_command"),
      ).toBeVisible();
      expect(within(group.closest("li")!).getByText("view_file")).toBeVisible();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("unwraps JSON-encoded Antigravity run_command args so teamhub task create opens its task", async () => {
    const created = "workitem_fedcba9876543210fedcba9876543210";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tasks/{taskId}/execution", () => ({
      status: "idle",
      task_id: created,
    }));
    const openTask = vi.fn();
    const command =
      'teamhub task create --name "Ship" --requirement "Verify release"';
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <TaskActivityLinksProvider openTask={openTask} tenantId="tenant-1">
            <RuntimeHistoryView
              records={[
                claudeRecord(0, "tool_call", {
                  native_type: "PLANNER_RESPONSE",
                  role: "assistant",
                  tool_call_id: "agy-create",
                  tool_name: "run_command",
                  native_record: {
                    type: "PLANNER_RESPONSE",
                    tool_calls: [
                      {
                        id: "agy-create",
                        name: "run_command",
                        args: { CommandLine: JSON.stringify(command) },
                      },
                    ],
                  },
                }),
                claudeRecord(1, "tool_result", {
                  native_type: "GENERIC",
                  tool_call_id: "agy-create",
                  native_record: {
                    type: "GENERIC",
                    tool_call_id: "agy-create",
                    content: `Task created and running\nTask ID: ${created}`,
                  },
                }),
              ]}
            />
          </TaskActivityLinksProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Finished")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open task Ship" }));
    expect(openTask).toHaveBeenCalledWith(created, "Ship");
  });

  it("pairs a task create call inside a mixed multi-tool Antigravity PLANNER_RESPONSE message", async () => {
    const created = "workitem_00112233445566778899aabbccddeeff";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tasks/{taskId}/execution", () => ({
      status: "idle",
      task_id: created,
    }));
    const openTask = vi.fn();
    const command =
      'teamhub task create --name "Ship" --requirement "Verify release"';
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <TaskActivityLinksProvider openTask={openTask} tenantId="tenant-1">
            <RuntimeHistoryView
              records={[
                claudeRecord(0, "message", {
                  native_type: "PLANNER_RESPONSE",
                  role: "assistant",
                  native_record: {
                    type: "PLANNER_RESPONSE",
                    content: "Starting the **release** check now.",
                    tool_calls: [
                      {
                        id: "tc-read",
                        name: "view_file",
                        args: { Path: JSON.stringify("README.md") },
                      },
                      {
                        id: "tc-ship",
                        name: "run_command",
                        args: { CommandLine: JSON.stringify(command) },
                      },
                    ],
                  },
                }),
                claudeRecord(1, "tool_result", {
                  native_type: "GENERIC",
                  tool_call_id: "tc-ship",
                  native_record: {
                    type: "GENERIC",
                    tool_call_id: "tc-ship",
                    content: `Task created and running\nTask ID: ${created}`,
                  },
                }),
              ]}
            />
          </TaskActivityLinksProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("release").tagName).toBe("STRONG");
    expect(await screen.findByText("Finished")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open task Ship" }));
    expect(openTask).toHaveBeenCalledWith(created, "Ship");
  });

  it("assigns category-specific icons to native history tool calls across runtimes", () => {
    render(
      <RuntimeHistoryView
        records={[
          claudeRecord(0, "tool_call", {
            native_type: "assistant.tool_use",
            role: "assistant",
            tool_call_id: "c1",
            tool_name: "Read",
            native_record: { type: "assistant" },
          }),
          claudeRecord(1, "tool_call", {
            native_type: "response_item.function_call",
            role: "assistant",
            tool_call_id: "c2",
            tool_name: "exec_command",
            native_record: { type: "response_item" },
          }),
          claudeRecord(2, "tool_call", {
            native_type: "PLANNER_RESPONSE",
            role: "assistant",
            tool_call_id: "c3",
            tool_name: "replace_file_content",
            native_record: { type: "GENERIC" },
          }),
          claudeRecord(3, "tool_call", {
            native_type: "assistant.tool_use",
            role: "assistant",
            tool_call_id: "c4",
            tool_name: "mcp__browser__navigate",
            native_record: { type: "assistant" },
          }),
          claudeRecord(4, "tool_call", {
            native_type: "assistant.tool_use",
            role: "assistant",
            tool_call_id: "c5",
            tool_name: "Task",
            native_record: { type: "assistant" },
          }),
        ]}
      />,
    );

    const group = screen.getByRole("button", { name: "Read · 5 steps" });
    fireEvent.click(group);
    const list = group.closest("li")!;
    expect(within(list).getByRole("img", { name: "Read file" })).toBeVisible();
    expect(within(list).getByRole("img", { name: "Command" })).toBeVisible();
    expect(within(list).getByRole("img", { name: "Edit files" })).toBeVisible();
    expect(
      within(list).getByRole("img", { name: "Web browsing" }),
    ).toBeVisible();
    expect(
      within(list).getByRole("img", { name: "Agent collaboration" }),
    ).toBeVisible();
  });

  it("attaches an out-of-order result and conflicting outcomes to their own reused call IDs", () => {
    const read = claudeRecord(2, "tool_call", {
      native_type: "tool_use",
      tool_call_id: "shared",
      tool_name: "Read",
      native_record: { name: "Read" },
    });
    const search = {
      ...read,
      ordinal: 4,
      tool_name: "Search",
      native_record: { name: "Search" },
    };
    const result = (ordinal: number, failed: boolean) =>
      claudeRecord(ordinal, "tool_result", {
        native_type: "tool_result",
        tool_call_id: "shared",
        native_record: { is_error: failed },
      });
    const orphan = {
      ...result(9, true),
      tool_name: "Bash",
      turn_id: "other-turn",
    };
    render(
      <RuntimeHistoryView
        records={[
          result(0, true),
          { ...read, ordinal: 1, native_record: { omitted_too_large: true } },
          read,
          { ...read, ordinal: 3 },
          search,
          result(5, true),
          result(6, false),
          result(7, false),
          { ...result(8, false), native_record: { omitted_too_large: true } },
          orphan,
          { ...orphan, ordinal: 10 },
          {
            ...search,
            ordinal: 11,
            tool_call_id: "unmatched",
            tool_name: "Write",
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Read · 4 steps" }));
    const rows = within(screen.getByRole("list", { name: "Activity log" }))
      .getAllByRole("listitem")
      .slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      "ReadFailed",
      "Search",
      "BashFailed",
      "Write",
    ]);
    expect(screen.queryByText(/oversized record/)).toBeNull();
  });

  it("surfaces records omitted by page fitting", () => {
    render(
      <RuntimeHistoryView
        records={[
          {
            category: "tool_result",
            native_record: { byte_count: 120000, omitted_too_large: true },
            native_type: "response_item.function_call_output",
            ordinal: 0,
            redacted_fields: [
              { byte_count: 120000, path: "", reason: "omitted_too_large" },
            ],
            turn_id: "turn-codex",
          },
        ]}
      />,
    );

    expect(
      screen.getByText("An oversized record was omitted from this view."),
    ).toBeVisible();
  });
});

const claudeRecord = (
  ordinal: number,
  category: TeamHubMessageActivityRecord["category"],
  value: Omit<
    TeamHubMessageActivityRecord,
    "ordinal" | "category" | "redacted_fields" | "turn_id"
  >,
): TeamHubMessageActivityRecord => ({
  ordinal,
  category,
  turn_id: "turn-claude",
  redacted_fields: [],
  ...value,
});
