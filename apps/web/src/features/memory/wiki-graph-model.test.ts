import { describe, expect, it } from "vitest";

import {
  bucketStart,
  nodeMoments,
  parseEmbeddedWikiGraph,
  type WikiGraphData,
  type WikiGraphNode,
} from "./wiki-graph-model";

function node(
  id: string,
  overrides: Partial<WikiGraphNode> = {},
): WikiGraphNode {
  return {
    id,
    title: id,
    category: "Topic",
    description: "",
    tags: [],
    body: "",
    size: 100,
    links: [],
    backlinks: [],
    ...overrides,
  };
}

const graph: WikiGraphData = {
  types: ["Project", "Session", "Topic"],
  nodes: [
    node("sessions/2026-09-01/capture_session_a", {
      category: "Session",
      links: ["projects/lev8"],
    }),
    node("sessions/2026-09-03/capture_session_c", { category: "Session" }),
    node("projects/lev8", {
      category: "Project",
      backlinks: ["sessions/2026-09-01/capture_session_a"],
      body: "Kickoff on 2026-08-30. Revisited 2026-09-01. Not a day: 2026-02-31.",
    }),
    node("topics/undated"),
  ],
  edges: [
    {
      source: "sessions/2026-09-01/capture_session_a",
      target: "projects/lev8",
    },
  ],
};

describe("parseEmbeddedWikiGraph", () => {
  it("reads the graph the Memory visualization embeds", () => {
    const html = `<script>\nconst graph=${JSON.stringify(graph).replaceAll("<", "\\u003c")};\nconst input=1;</script>`;
    expect(parseEmbeddedWikiGraph(html)?.nodes.map((n) => n.id)).toEqual(
      graph.nodes.map((n) => n.id),
    );
  });

  it("returns undefined for HTML without an embedded graph", () => {
    expect(
      parseEmbeddedWikiGraph("<html><body>graph</body></html>"),
    ).toBeUndefined();
    expect(parseEmbeddedWikiGraph("const graph={broken;\n")).toBeUndefined();
  });
});

describe("nodeMoments", () => {
  const moments = nodeMoments(graph);

  it("uses Session dates, not dates mentioned in Wiki prose", () => {
    expect(moments.get("sessions/2026-09-01/capture_session_a")).toEqual([
      { day: "2026-09-01" },
    ]);
    expect(moments.has("projects/lev8")).toBe(false);
  });

  it("ignores impossible dates and leaves undated pages out", () => {
    expect(moments.has("projects/lev8")).toBe(false);
    expect(moments.has("topics/undated")).toBe(false);
  });
});

describe("bucketStart", () => {
  it("keeps a day and maps a week to its Monday", () => {
    expect(bucketStart("2026-09-03", "day")).toBe("2026-09-03");
    expect(bucketStart("2026-09-03", "week")).toBe("2026-08-31");
    expect(bucketStart("2026-08-31", "week")).toBe("2026-08-31");
  });
});
