/**
 * Ends bare `http(s)://` and `www` autolinks at CJK punctuation.
 *
 * GFM's autolink literal extension links bare URLs twice. The micromark
 * tokenizers replace GFM's URL constructs in place and end bare URLs at
 * non-ASCII Unicode punctuation and at unspaced CJK sentence patterns.
 *
 * The second path is a post-parse `findAndReplace` transform in
 * `mdast-util-gfm-autolink-literal` that re-links URLs the tokenizer skipped,
 * with a regex that matches any run of non-space characters — so it also
 * swallows CJK punctuation behind the URL. Links that transform creates have
 * no `position`, while every parser-created link — including explicit
 * `[text](url)` links and `<url>` autolinks — has one. `trimRuntimeAutolinks`
 * below trims only position-less bare autolinks, so explicit links stay
 * untouched.
 */

import type { Extension } from "micromark-util-types";
import type { Plugin } from "unified";

import {
  isNonAsciiBoundary,
  isSentencePunctuation,
  isTrailPunctuation,
  replaceGfmUrlAutolinks,
} from "./micromark-autolink-cjk-boundary";

interface MarkdownNode {
  children?: MarkdownNode[];
  position?: unknown;
  type: string;
  url?: string;
  value?: string;
}

// `remark-parse` reads this shared parser-data key when assembling the
// micromark extensions it passes to `fromMarkdown`.
interface ParserData {
  micromarkExtensions?: Extension[];
}

export const remarkAutolinkCjkBoundary: Plugin =
  function remarkAutolinkCjkBoundary() {
    const data = this.data() as unknown as ParserData;
    const extensions =
      data.micromarkExtensions ?? (data.micromarkExtensions = []);
    replaceGfmUrlAutolinks(extensions);
    return trimRuntimeAutolinks;
  };

const BARE_AUTOLINK_PATTERN = /^https?:\/\//i;
const WWW_AUTOLINK_PREFIX = "http://";

/** The URL ends before prose and any preceding trailing punctuation. */
function runtimeAutolinkBoundary(value: string): number {
  let openParens = 0;
  let trailStart = -1;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isNonAsciiBoundary(code)) {
      return trailStart >= 0 ? trailStart : index;
    }
    if (code === 40) {
      openParens += 1;
    } else if (code === 41 && openParens > 0) {
      openParens -= 1;
    } else if (isTrailPunctuation(code)) {
      if (trailStart < 0) trailStart = index;
      if (isSentencePunctuation(code) && value.charCodeAt(index + 1) > 0x7f) {
        return trailStart;
      }
      continue;
    }
    trailStart = -1;
  }
  return -1;
}

/**
 * The visible URL text of a find-and-replace-created bare autolink, or null.
 * Runtime-created links are the only links without a `position`; explicit
 * links, parser-created autolinks, and Actor or Document reference links
 * (which use other URL schemes) never match.
 */
function runtimeBareAutolink(node: MarkdownNode): string | null {
  const { children, url } = node;
  if (
    node.position !== undefined ||
    typeof url !== "string" ||
    !BARE_AUTOLINK_PATTERN.test(url) ||
    !children ||
    children.length !== 1
  ) {
    return null;
  }
  const child = children[0];
  if (child?.type !== "text" || typeof child.value !== "string") {
    return null;
  }
  if (child.value !== url && WWW_AUTOLINK_PREFIX + child.value !== url) {
    return null;
  }
  return child.value;
}

function trimRuntimeAutolinks(tree: MarkdownNode): void {
  const visit = (parent: MarkdownNode): void => {
    if (!parent.children) return;
    parent.children = parent.children.flatMap<MarkdownNode>((child) => {
      const value = child.type === "link" ? runtimeBareAutolink(child) : null;
      if (value !== null) {
        const boundary = runtimeAutolinkBoundary(value);
        if (boundary > 0) {
          const url = child.url!;
          const rest = value.slice(boundary);
          child.children = [{ type: "text", value: value.slice(0, boundary) }];
          child.url = url.slice(0, url.length - rest.length);
          return [child, { type: "text", value: rest }];
        }
      }
      visit(child);
      return [child];
    });
  };
  visit(tree);
}
