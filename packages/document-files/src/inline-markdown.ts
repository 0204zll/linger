import { unified } from "unified";
import remarkParse from "remark-parse";

interface Node {
  type: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

interface Range {
  start: number;
  end: number;
}

export function markdownRanges(
  content: string,
  types: readonly string[],
): Range[] {
  const tree = unified().use(remarkParse).parse(content) as Node;
  const ranges: Range[] = [];
  const visit = (node: Node) => {
    if (types.includes(node.type)) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push({ start, end });
      return;
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  return ranges;
}

/**
 * Decode the escapes a shell leaves in an inline body: \n, \t and \\.
 * Code spans and code blocks, located in the raw text, stay literal.
 */
export function decodeInlineEscapes(content: string): string {
  if (!content.includes("\\")) return content;
  const code = markdownRanges(content, ["code", "inlineCode"]);
  return content.replace(
    /\\([\\nt])/g,
    (escape, char: string, offset: number) =>
      code.some((range) => offset >= range.start && offset < range.end)
        ? escape
        : char === "n"
          ? "\n"
          : char === "t"
            ? "\t"
            : "\\",
  );
}
