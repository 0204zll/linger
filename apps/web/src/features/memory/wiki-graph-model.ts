export interface WikiGraphNode {
  id: string;
  title: string;
  category: string;
  description: string;
  tags: string[];
  body: string;
  size: number;
  links: string[];
  backlinks: string[];
}

export interface WikiGraphEdge {
  source: string;
  target: string;
  /** Inferred by Memory: the page names the entity. Absent when the pair has
   * a native OpenWiki link. */
  kind?: "mention";
  /** The pair's strength in 0-1, from its strongest tie. */
  strength?: number;
  /** Every tie between the two pages, and each tie's own strength. */
  kinds?: ReadonlyArray<"link" | "mention">;
  weights?: Partial<Record<"link" | "mention", number>>;
}

export interface WikiGraphData {
  types: string[];
  nodes: WikiGraphNode[];
  edges: WikiGraphEdge[];
}

/** The day a dated Session page happened. */
export interface NodeMoment {
  day: string;
}

export type TimeGranularity = "day" | "week";

const SESSION_DAY = /^sessions\/(\d{4}-\d{2}-\d{2})\//u;
const DAY_MS = 86_400_000;

/**
 * Read the graph the Memory visualization embeds as `const graph={...};`.
 * Temporary until TeamHub serves the graph as JSON; any other shape falls back
 * to the original HTML view.
 */
export function parseEmbeddedWikiGraph(
  html: string,
): WikiGraphData | undefined {
  const match = /const graph=(\{[\s\S]*?\});\n/u.exec(html);
  if (!match?.[1]) return undefined;
  try {
    const value = JSON.parse(match[1]) as Partial<WikiGraphData>;
    if (!Array.isArray(value.nodes) || !Array.isArray(value.edges))
      return undefined;
    return {
      types: Array.isArray(value.types) ? value.types : [],
      nodes: value.nodes.map((node) => ({
        ...node,
        tags: node.tags ?? [],
        body: node.body ?? "",
        description: node.description ?? "",
        links: node.links ?? [],
        backlinks: node.backlinks ?? [],
      })),
      edges: value.edges,
    };
  } catch {
    return undefined;
  }
}

export function nodeMoments(graph: WikiGraphData): Map<string, NodeMoment[]> {
  const sessionDay = new Map<string, string>();
  for (const node of graph.nodes) {
    const day = SESSION_DAY.exec(node.id)?.[1];
    if (day && isCalendarDay(day)) sessionDay.set(node.id, day);
  }
  const result = new Map<string, NodeMoment[]>();
  for (const node of graph.nodes) {
    const own = sessionDay.get(node.id);
    if (own) result.set(node.id, [{ day: own }]);
  }
  return result;
}

export function bucketStart(day: string, granularity: TimeGranularity): string {
  if (granularity === "day") return day;
  const time = dayTime(day);
  const weekday = (new Date(time).getUTCDay() + 6) % 7; // Monday = 0
  return dayString(time - weekday * DAY_MS);
}

function isCalendarDay(day: string): boolean {
  const time = dayTime(day);
  return Number.isFinite(time) && dayString(time) === day;
}

function dayTime(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function dayString(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}
