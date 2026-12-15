import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_STATUS_LINE_TIMING as timing,
  advanceAgentStatusLine,
  useAgentStatusLine,
  type AgentStatusLineContent,
  type AgentStatusLineState,
  type AgentStatusLineTarget,
} from "./agent-status-line";

const live = (text: string): AgentStatusLineContent => ({ tone: "live", text });
const tool = (text: string, activityId?: string): AgentStatusLineContent => ({
  tone: "live",
  text,
  ...(activityId ? { activityId } : {}),
});
const thought = live;
/** An Agent whose current group has these entries, keyed by their text. */
const queued = (id: string, ...texts: string[]): AgentStatusLineTarget => {
  const queue = texts.map((text) => ({ key: text, content: live(text) }));
  return { id, content: queue.at(-1)!.content, queue };
};
const failed: AgentStatusLineContent = { tone: "danger", text: "Run failed" };
const start: AgentStatusLineState = {
  changedAt: Number.NEGATIVE_INFINITY,
  lines: {},
  turnAt: Number.NEGATIVE_INFINITY,
};

function run(
  steps: readonly [number, readonly AgentStatusLineTarget[], boolean?][],
) {
  let state = start;
  const shown: string[] = [];
  for (const [now, targets, paused = false] of steps) {
    state = advanceAgentStatusLine(state, { now, paused, targets });
    const current = state.current;
    const text =
      current === undefined
        ? "-"
        : `${current.id}:${current.content.tone === "wait" ? "···" : current.content.text}${current.minutes ? ` · ${current.minutes}m` : ""}`;
    shown.push(text);
  }
  return shown;
}

describe("advanceAgentStatusLine", () => {
  it("rotates running Agents in roster order, one turn each", () => {
    const targets = [
      { id: "mira", content: live("Searching “flights”") },
      { id: "orin", content: { tone: "wait" } as const },
      { id: "pax", content: live("Reading notes.md") },
    ];
    expect(
      run([
        [0, targets],
        [timing.turnMs - 1, targets],
        [timing.turnMs, targets],
        [timing.turnMs * 2, targets],
        [timing.turnMs * 3, targets],
      ]),
    ).toEqual([
      "mira:Searching “flights”",
      "mira:Searching “flights”",
      "orin:···",
      "pax:Reading notes.md",
      "mira:Searching “flights”",
    ]);
  });

  it("keeps a new line at least the minimum time unless its Agent left", () => {
    const first = [{ id: "mira", content: live("Reading a.md") }];
    const second = [{ id: "mira", content: live("Editing a.md") }];
    expect(
      run([
        [0, first],
        [100, second],
        [timing.minShowMs, second],
      ]),
    ).toEqual(["mira:Reading a.md", "mira:Reading a.md", "mira:Editing a.md"]);

    const both = [
      { id: "mira", content: live("Reading a.md") },
      { id: "pax", content: live("Editing b.md") },
    ];
    const paxOnly = [{ id: "pax", content: live("Editing b.md") }];
    expect(
      run([
        [0, both],
        [100, paxOnly],
      ]),
    ).toEqual(["mira:Reading a.md", "pax:Editing b.md"]);
  });

  it("replaces waiting dots with the first real status at once", () => {
    const waiting = [{ id: "mira", content: { tone: "wait" } as const }];
    const searching = [{ id: "mira", content: live("Searching “flights”") }];
    expect(
      run([
        [0, waiting],
        [100, searching],
      ]),
    ).toEqual(["mira:···", "mira:Searching “flights”"]);
  });

  it.each(["Waiting for model", "Typing", "Running tests"])(
    "lets Working and composition yield immediately to %s",
    (label) => {
      const fallback = [
        {
          id: "mira",
          content: { tone: "live", text: "Working", transient: "fallback" },
        },
      ] as const;
      const compose = [
        {
          id: "mira",
          content: {
            tone: "live",
            text: "Preparing command",
            transient: "compose",
          },
        },
      ] as const;
      const next = [{ id: "mira", content: live(label) }];
      expect(
        run([
          [0, fallback],
          [1, next],
        ]),
      ).toEqual(["mira:Working", `mira:${label}`]);
      expect(
        run([
          [0, fallback],
          [1, compose],
          [38, next],
          [40, fallback],
        ]),
      ).toEqual([
        "mira:Working",
        "mira:Preparing command",
        `mira:${label}`,
        `mira:${label}`,
      ]);
    },
  );

  it.each(["danger", "warn", "waiting"] as const)(
    "shows a %s status immediately despite queued tools and minimum dwell",
    (tone) => {
      const first = queued("orin", "One");
      const burst = queued("orin", "One", "Two", "Three", "Four");
      const ended = { ...burst, content: { tone, text: "Decision" } };
      expect(
        run([
          [0, [first]],
          [100, [burst]],
          [101, [ended]],
          [2_500, [ended]],
        ]),
      ).toEqual(["orin:One", "orin:One", "orin:Decision", "orin:Decision"]);
    },
  );

  it("replaces the Run within 200ms and keeps the Agent's turn", () => {
    const other = {
      id: "orin",
      runKey: "other-run",
      content: live("Reviewing"),
    };
    const first = { ...queued("mira", "Reading", "Checking"), runKey: "run-1" };
    const second = {
      ...queued("mira", "Checking", "Editing"),
      runKey: "run-2",
    };
    const before = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets: [first, other],
    });
    const targets = [second, other];
    const replaced = advanceAgentStatusLine(before, {
      now: 200,
      paused: true,
      targets,
    });
    expect(replaced.current).toMatchObject({
      id: "mira",
      runKey: "run-2",
      content: live("Editing"),
    });
    expect(replaced.previous).toBeUndefined();
    expect(replaced.changedAt).toBe(200);
    expect(replaced.turnAt).toBe(0);
    expect(
      advanceAgentStatusLine(replaced, {
        now: timing.turnMs,
        paused: false,
        targets,
      }).current,
    ).toMatchObject({ id: "orin", runKey: "other-run" });
  });

  it("updates the Run binding and elapsed activity clock even when the words match", () => {
    const content = tool("Reading", "shared-tool-id");
    const first = [{ id: "mira", runKey: "run-1", content }];
    const second = [{ id: "mira", runKey: "run-2", content }];
    const before = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets: first,
    });
    const replaced = advanceAgentStatusLine(before, {
      now: 200,
      paused: false,
      targets: second,
    });
    expect(replaced.current?.runKey).toBe("run-2");
    expect(replaced.lines.mira?.runningSince).toBe(200);
  });

  it("keeps a finished Activity's line until the next status", () => {
    const running = [{ id: "orin", content: tool("Browsing the web", "a1") }];
    const finished = [{ id: "orin", content: tool("Browsing the web") }];
    expect(
      run([
        [0, running],
        [1000, finished],
        [60_000, finished],
      ]),
    ).toEqual([
      "orin:Browsing the web",
      "orin:Browsing the web",
      "orin:Browsing the web",
    ]);
  });

  it("updates a finished step during its Agent's turn and preserves the other Agent's turn", () => {
    const initial = {
      id: "mira",
      activeActivityIds: ["write"],
      content: tool("Writing a file", "write"),
    };
    const waiting = {
      id: "mira",
      activeActivityIds: ["wait"],
      content: tool("Waiting for model", "wait"),
    };
    const other = { id: "orin", content: live("Reading files") };
    const changed = { id: "orin", content: live("Searching") };
    expect(
      run([
        [0, [initial, other]],
        [10, [waiting, changed]],
        [11, [waiting, changed]],
        [10 + timing.minShowMs, [waiting, changed]],
      ]),
    ).toEqual([
      "mira:Writing a file",
      "mira:Waiting for model",
      "mira:Waiting for model",
      "orin:Searching",
    ]);
  });

  it("skips a finished queue entry without advancing the clock", () => {
    const entries = ["first", "intermediate", "last"].map((key) => ({
      key,
      content: tool(key, key),
    }));
    const first = entries[0]!;
    const initial = {
      id: "mira",
      content: first.content,
      activeActivityIds: [first.key],
      queue: [first],
    };
    const burst = {
      id: "mira",
      content: entries[2]!.content,
      activeActivityIds: ["last"],
      queue: entries,
    };
    expect(
      run([
        [0, [initial]],
        [0, [burst]],
      ]),
    ).toEqual(["mira:first", "mira:last"]);
  });

  it("plays the shown Agent's queue one entry at a time", () => {
    const reading = [queued("orin", "Reading a.md")];
    const group = [queued("orin", "Fetching example.com", "Reading r1.json")];
    const min = timing.minShowMs;
    expect(
      run([
        [0, reading],
        [100, group],
        [min - 1, group],
        [min, group],
        [min * 2 - 1, group],
        [min * 2, group],
        [min * 3, group],
        [60_000, group],
      ]),
    ).toEqual([
      "orin:Reading a.md",
      "orin:Reading a.md",
      "orin:Reading a.md",
      "orin:Fetching example.com",
      "orin:Fetching example.com",
      "orin:Reading r1.json",
      "orin:Reading r1.json",
      "orin:Reading r1.json",
    ]);
  });

  it("resumes after the last displayed queue entry across a phase", () => {
    const first = [queued("orin", "One")];
    const group = [queued("orin", "One", "Two", "Three")];
    const phase = [{ id: "orin", content: live("Waiting for model") }];
    const min = timing.minShowMs;
    expect(
      run([
        [0, first],
        [1, group],
        [min, phase],
        [2 * min, group],
        [3 * min, group],
        [4 * min, phase],
        [5 * min, group],
      ]),
    ).toEqual([
      "orin:One",
      "orin:One",
      "orin:Waiting for model",
      "orin:Two",
      "orin:Three",
      "orin:Waiting for model",
      "orin:Three",
    ]);
  });

  it("jumps to the latest entry when a phase has no cursor for its Run", () => {
    const min = timing.minShowMs;
    const old = [{ ...queued("orin", "Shared"), runKey: "old" }];
    const phase = [
      { id: "orin", runKey: "new", content: live("Waiting for model") },
    ];
    const group = [
      {
        ...queued("orin", "Shared", "Old tool", "Current tool"),
        runKey: "new",
      },
    ];
    expect(
      run([
        [0, old],
        [1, phase],
        [min + 1, group],
      ]),
    ).toEqual(["orin:Shared", "orin:Waiting for model", "orin:Current tool"]);
  });

  it("starts a new group at once and drops the rest of the old one", () => {
    const first = [queued("orin", "Comparing fares", "Fetching a.com")];
    const longer = [
      queued("orin", "Comparing fares", "Fetching a.com", "Reading a.json"),
    ];
    const next = [queued("orin", "Checking sources", "Fetching b.com")];
    const min = timing.minShowMs;
    expect(
      run([
        [0, first],
        [100, longer],
        [500, next],
        [min, next],
        [min * 2, next],
      ]),
    ).toEqual([
      "orin:Fetching a.com",
      "orin:Fetching a.com",
      "orin:Fetching a.com",
      "orin:Checking sources",
      "orin:Fetching b.com",
    ]);
  });

  it("retains at most one intermediate step from a burst", () => {
    const reading = [queued("orin", "Reading a.md")];
    const burst = [queued("orin", "One", "Two", "Three", "Four", "Five")];
    const min = timing.minShowMs;
    expect(
      run([
        [0, reading],
        [100, burst],
        [min, burst],
        [min * 2, burst],
        [min * 3, burst],
        [min * 4, burst],
      ]),
    ).toEqual([
      "orin:Reading a.md",
      "orin:Reading a.md",
      "orin:Four",
      "orin:Five",
      "orin:Five",
      "orin:Five",
    ]);
  });

  it("shows only the latest entry of an Agent not holding the line", () => {
    const before = [
      { id: "mira", content: live("Reading a.md") },
      { id: "pax", content: live("Editing b.md") },
    ];
    const paxGroup = [
      before[0]!,
      queued("pax", "Planning the fix", "Running tests", "Checking changes"),
    ];
    expect(
      run([
        [0, before],
        [100, paxGroup],
        [timing.minShowMs, paxGroup],
        [timing.minShowMs * 2, paxGroup],
      ]),
    ).toEqual([
      "mira:Reading a.md",
      "mira:Reading a.md",
      "pax:Checking changes",
      "pax:Checking changes",
    ]);
  });

  it("shows how long a running Activity has run, from one minute", () => {
    const sleeping = [
      { id: "mira", content: tool("Waiting for replies", "a1") },
    ];
    const done = [{ id: "mira", content: tool("Waiting for replies") }];
    const next = [{ id: "mira", content: tool("Waiting for replies", "a2") }];
    expect(
      run([
        [0, sleeping],
        [59_999, sleeping],
        [60_000, sleeping],
        [125_000, sleeping],
        [126_000, done],
        [200_000, next],
      ]),
    ).toEqual([
      "mira:Waiting for replies",
      "mira:Waiting for replies",
      "mira:Waiting for replies · 1m",
      "mira:Waiting for replies · 2m",
      "mira:Waiting for replies",
      "mira:Waiting for replies",
    ]);
  });

  it("shows failures only after every other Agent is done", () => {
    const working = [
      { id: "mira", content: live("Running a command") },
      { id: "orin", content: failed },
    ];
    const done = [{ id: "orin", content: failed }];
    expect(
      run([
        [0, working],
        [timing.turnMs, working],
        [timing.turnMs * 2, done],
      ]),
    ).toEqual([
      "mira:Running a command",
      "mira:Running a command",
      "orin:Run failed",
    ]);
  });

  it("rotates through decision waits while suppressing failures and warnings", () => {
    const targets = [
      { id: "mira", content: live("Running a command") },
      { id: "orin", content: failed },
      {
        id: "pax",
        content: { tone: "waiting", text: "Awaiting approval" } as const,
      },
      { id: "sol", content: { tone: "warn", text: "Stopped" } as const },
    ];
    expect(
      run([
        [0, targets],
        [timing.turnMs, targets],
        [timing.turnMs * 2, targets],
      ]),
    ).toEqual([
      "mira:Running a command",
      "pax:Awaiting approval",
      "mira:Running a command",
    ]);
  });

  it("does not rotate while paused", () => {
    const targets = [
      { id: "mira", content: live("Reading a.md") },
      { id: "pax", content: live("Editing b.md") },
    ];
    expect(
      run([
        [0, targets],
        [timing.turnMs, targets, true],
        [timing.turnMs * 2, targets, true],
        [timing.turnMs * 2 + 1, targets],
      ]),
    ).toEqual([
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "pax:Editing b.md",
    ]);
  });

  it("moves to an Agent whose status changed without waiting for its turn", () => {
    const before = [
      { id: "mira", content: live("Reading a.md") },
      { id: "orin", content: live("Searching “flights”") },
      { id: "pax", content: live("Editing b.md") },
    ];
    const paxChanged = [
      before[0]!,
      before[1]!,
      { id: "pax", content: live("Running a command") },
    ];
    expect(
      run([
        [0, before],
        [300, paxChanged],
        [timing.minShowMs - 1, paxChanged],
        [timing.minShowMs, paxChanged],
        // pax holds a full turn; then rotation goes on from it.
        [timing.minShowMs + timing.turnMs - 1, paxChanged],
        [timing.minShowMs + timing.turnMs, paxChanged],
      ]),
    ).toEqual([
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "pax:Running a command",
      "pax:Running a command",
      "mira:Reading a.md",
    ]);
  });

  it("shows several changes in the order they happened", () => {
    const before = [
      { id: "mira", content: live("Reading a.md") },
      { id: "orin", content: live("Searching “flights”") },
      { id: "pax", content: live("Editing b.md") },
    ];
    const paxChanged = [
      before[0]!,
      before[1]!,
      { id: "pax", content: live("Running a command") },
    ];
    const bothChanged = [
      before[0]!,
      { id: "orin", content: thought("Comparing fares") },
      paxChanged[2]!,
    ];
    expect(
      run([
        [0, before],
        [100, paxChanged],
        [200, bothChanged],
        [timing.minShowMs, bothChanged],
        [timing.minShowMs * 2, bothChanged],
      ]),
    ).toEqual([
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "pax:Running a command",
      "orin:Comparing fares",
    ]);
  });

  it("does not move for dots, lines up at first render, or while paused", () => {
    const before = [
      { id: "mira", content: live("Reading a.md") },
      { id: "pax", content: live("Editing b.md") },
    ];
    const paxWaiting = [
      before[0]!,
      { id: "pax", content: { tone: "wait" } as const },
    ];
    const paxChanged = [
      before[0]!,
      { id: "pax", content: live("Running a command") },
    ];
    expect(
      run([
        [0, before],
        [100, before],
        [200, paxWaiting],
        [timing.minShowMs, paxWaiting],
        [timing.minShowMs + 1, paxChanged, true],
        [timing.turnMs + 1, paxChanged, true],
        [timing.turnMs + 2, paxChanged],
      ]),
    ).toEqual([
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "mira:Reading a.md",
      "pax:Running a command",
    ]);
  });

  it("keeps the same state object while nothing changes", () => {
    const targets = [{ id: "mira", content: live("Reading a.md") }];
    const first = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets,
    });
    const settled = advanceAgentStatusLine(first, {
      now: timing.rollMs,
      paused: false,
      targets,
    });
    expect(
      advanceAgentStatusLine(settled, {
        now: timing.rollMs + 500,
        paused: false,
        targets: [{ id: "mira", content: live("Reading a.md") }],
      }),
    ).toBe(settled);
  });

  it("updates iconKind when matching text arrives from a different tool kind without re-rolling", () => {
    const first = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets: [
        {
          id: "mira",
          content: {
            tone: "live",
            text: "Checking workspace",
            iconKind: "read",
          },
        },
      ],
    });
    const updated = advanceAgentStatusLine(first, {
      now: 100,
      paused: false,
      targets: [
        {
          id: "mira",
          content: {
            tone: "live",
            text: "Checking workspace",
            iconKind: "search",
          },
        },
      ],
    });
    expect(updated.current?.content).toEqual({
      tone: "live",
      text: "Checking workspace",
      iconKind: "search",
    });
    expect(updated.previous).toBeUndefined();
  });

  it("updates prefill percentages in place without rolling or stealing another Agent's turn", () => {
    const prefill = (
      text: string,
      activityId = "phase-2",
    ): AgentStatusLineContent => ({
      tone: "live",
      indicator: "clock",
      text,
      activityId,
      progressKey: `prefilling_context:${activityId}`,
      phase: true,
    });

    // Single Agent: percentage ticks update text in place without setting `previous` or bumping `changedAt`.
    const s0 = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets: [
        {
          id: "mira",
          runKey: "r1",
          content: prefill("Prefilling your context (15%)"),
          activeActivityIds: ["phase-2"],
        },
      ],
    });
    const s1 = advanceAgentStatusLine(s0, {
      now: 400,
      paused: false,
      targets: [
        {
          id: "mira",
          runKey: "r1",
          content: prefill("Prefilling your context (45%)"),
          activeActivityIds: ["phase-2"],
        },
      ],
    });
    expect(s1.current?.content.tone === "live" && s1.current.content.text).toBe(
      "Prefilling your context (45%)",
    );
    expect(s1.current?.key).toBe(s0.current?.key);
    expect(s1.previous).toBeUndefined();
    expect(s1.changedAt).toBe(s0.changedAt);

    // First token finishes prefilling_context and transitions immediately despite < minShowMs.
    const s2 = advanceAgentStatusLine(s1, {
      now: 500,
      paused: false,
      targets: [
        {
          id: "mira",
          runKey: "r1",
          content: {
            tone: "live",
            indicator: "clock",
            text: "Typing",
            activityId: "phase-3",
            phase: true,
          },
          activeActivityIds: ["phase-3"],
        },
      ],
    });
    expect(s2.current?.content.tone === "live" && s2.current.content.text).toBe(
      "Typing",
    );
    expect(
      s2.previous?.content.tone === "live" && s2.previous.content.text,
    ).toBe("Prefilling your context (45%)");

    // Dual Agents: Agent B holding the line is not interrupted by Agent A's prefill percentage ticks.
    const dual0 = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets: [
        {
          id: "pax",
          runKey: "r-pax",
          content: live("Thinking"),
        },
        {
          id: "mira",
          runKey: "r-mira",
          content: prefill("Prefilling your context (20%)"),
          activeActivityIds: ["phase-2"],
        },
      ],
    });
    expect(dual0.current?.id).toBe("pax");
    const dual1 = advanceAgentStatusLine(dual0, {
      now: 500,
      paused: false,
      targets: [
        {
          id: "pax",
          runKey: "r-pax",
          content: live("Thinking"),
        },
        {
          id: "mira",
          runKey: "r-mira",
          content: prefill("Prefilling your context (60%)"),
          activeActivityIds: ["phase-2"],
        },
      ],
    });
    expect(dual1.current?.id).toBe("pax");
    expect(dual1.lines["mira"]?.fresh).toBeUndefined();
    const dual2 = advanceAgentStatusLine(dual1, {
      now: timing.turnMs,
      paused: false,
      targets: [
        {
          id: "pax",
          runKey: "r-pax",
          content: live("Thinking"),
        },
        {
          id: "mira",
          runKey: "r-mira",
          content: prefill("Prefilling your context (85%)"),
          activeActivityIds: ["phase-2"],
        },
      ],
    });
    expect(dual2.current?.id).toBe("mira");
    expect(
      dual2.current?.content.tone === "live" && dual2.current.content.text,
    ).toBe("Prefilling your context (85%)");

    // Unquantified prefill -> quantified percentage updates in place, then finishing into
    // Thinking (without phase: true) still transitions immediately despite < minShowMs.
    const unquant0 = advanceAgentStatusLine(start, {
      now: 0,
      paused: false,
      targets: [
        {
          id: "mira",
          runKey: "r2",
          content: prefill("Prefilling your context", "phase-9"),
          activeActivityIds: ["phase-9"],
        },
      ],
    });
    const unquant1 = advanceAgentStatusLine(unquant0, {
      now: 350,
      paused: false,
      targets: [
        {
          id: "mira",
          runKey: "r2",
          content: prefill("Prefilling your context (30%)", "phase-9"),
          activeActivityIds: ["phase-9"],
        },
      ],
    });
    expect(
      unquant1.current?.content.tone === "live" &&
        unquant1.current.content.text,
    ).toBe("Prefilling your context (30%)");
    expect(unquant1.previous).toBeUndefined();
    expect(unquant1.changedAt).toBe(unquant0.changedAt);

    const toThinking = advanceAgentStatusLine(unquant1, {
      now: 500,
      paused: false,
      targets: [
        {
          id: "mira",
          runKey: "r2",
          content: live("Thinking"),
          activeActivityIds: [],
        },
      ],
    });
    expect(
      toThinking.current?.content.tone === "live" &&
        toThinking.current.content.text,
    ).toBe("Thinking");
    expect(
      toThinking.previous?.content.tone === "live" &&
        toThinking.previous.content.text,
    ).toBe("Prefilling your context (30%)");
  });
});

describe("useAgentStatusLine", () => {
  afterEach(() => {
    // Restore timer spies first: restoring one after the fake clock is gone
    // would put the fake function back on the shared window.
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps one timer across rerenders and clears it once on unmount", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const { rerender, result, unmount } = renderHook(
      ({ targets, paused }) => useAgentStatusLine(targets, paused),
      {
        initialProps: {
          paused: false,
          targets: [
            { id: "mira", content: live("Reading a.md") },
            { id: "pax", content: live("Editing b.md") },
          ] as AgentStatusLineTarget[],
        },
      },
    );
    expect(result.current.current?.id).toBe("mira");
    rerender({
      paused: true,
      targets: [
        { id: "mira", content: live("Reading a.md") },
        { id: "pax", content: live("Editing b.md") },
      ],
    });
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });
});
