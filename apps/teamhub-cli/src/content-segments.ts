import { markdownRanges } from "@linger/document-files/inline-markdown";
import { echo, inputIssue, invalidInput } from "./input-issues.js";

export { decodeInlineEscapes } from "@linger/document-files/inline-markdown";

/** Preserve source Markdown and convert only explicit, non-code Actor links. */
export function parseActorReferences(
  content: string,
  style: "message" | "comment" = "message",
): Record<string, unknown>[] {
  const excluded = markdownRanges(content, [
    "code",
    "inlineCode",
    "html",
    "image",
    "imageReference",
    "linkReference",
  ]);
  const segments: Record<string, unknown>[] = [];
  // Whitespace around or between mentions is not a sendable text segment.
  const pushText = (text: string) => {
    if (text.trim()) segments.push({ type: "text", content: text });
  };
  const explicit = /\[@([^\]\r\n]+)\]\((user|agent):([^)\r\n]*)\)/g;
  let cursor = 0;
  for (const match of content.matchAll(explicit)) {
    const start = match.index;
    let escapes = 0;
    for (let index = start - 1; index >= 0 && content[index] === "\\"; index--)
      escapes++;
    if (
      escapes % 2 ||
      excluded.some((range) => start >= range.start && start < range.end)
    )
      continue;
    const [, label, kind, actorID] = match;
    if (!actorID || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(actorID))
      throw invalidInput("A mention in the body has no valid Actor ID.", [
        inputIssue(
          "content",
          "invalid_format",
          `expected a mention like [@Ana](user:actor_ana) whose ID has up to 64 letters, digits, _ or -; got ${echo(match[0])}.`,
        ),
      ]);
    if (start > cursor) pushText(content.slice(cursor, start));
    segments.push(
      style === "comment"
        ? { type: "reference", actor_id: actorID, content: label }
        : {
            type: "reference",
            target: actorID,
            target_type: kind,
            content: label,
          },
    );
    cursor = start + match[0].length;
  }
  pushText(content.slice(cursor));
  if (segments.length === 0) segments.push({ type: "text", content });
  return segments;
}
