import rehypeParse from "rehype-parse";
import rehypeRemark from "rehype-remark";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import type { CommandExecutionContext } from "./command-definition.js";
import {
  classifyStructuredPage,
  minWebBodyLength,
  type WebPageSignal,
} from "./web-signals.js";

/** The same cut TeamHub applies to a page a provider opened. */
export const maxMarkdownCharacters = 20000;
const maxTitleCharacters = 300;
const maxURLBytes = 2048;
// Pages are read whole before conversion; past this the rest is dropped and
// the page is reported truncated.
const maxPageBytes = 5 * 1024 * 1024;
const directFetchTimeoutMs = 20_000;
const maxDirectRedirects = 5;

export interface WebPage {
  url: string;
  title?: string;
  markdown: string;
  truncated: boolean;
}

export type DirectFetchOutcome =
  | { readonly kind: "ok"; readonly page: WebPage }
  | {
      readonly kind: "stop";
      readonly reason:
        | "network_error"
        | "server_error"
        | "binary_content"
        | "too_many_redirects"
        | "http_error";
      readonly httpStatus?: number;
      readonly mediaType?: string;
      readonly finalUrl: string;
    }
  | {
      readonly kind: "escalate";
      readonly signal: WebPageSignal;
      readonly httpStatus: number;
      readonly finalUrl: string;
      /** Present when HTTP 200 yielded readable text shorter than minWebBodyLength. */
      readonly shortPage?: WebPage;
    };

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
}

interface HtmlStructureSignals {
  readonly hasPasswordInput: boolean;
  readonly iframeUrls: readonly string[];
}

const alwaysDropped = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "dialog",
  "nav",
  "link",
  "meta",
]);
// Never page text, even inside code.
const codeDropped = new Set(["script", "style", "template", "noscript"]);
// Site chrome around the page's text; dropped only when the page marks no
// main or article element, since an article's own header holds its title.
const chrome = new Set(["header", "footer", "aside"]);
// Landmarks and widgets that are never the page's text.
const droppedRoles = new Set([
  "navigation",
  "search",
  "menu",
  "menubar",
  "toolbar",
  "tablist",
  "dialog",
]);

const hiddenOpacityPattern = /(?:^|;)opacity:0(?:\.0+)?(?:;|$)/u;

/** True for an absolute http or https URL within the contract's bound. */
export function webURL(value: string): boolean {
  if (!value || Buffer.byteLength(value) > maxURLBytes) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

function isHiddenNode(node: HastNode): boolean {
  const props = node.properties ?? {};
  if (props.hidden !== undefined && props.hidden !== false) return true;
  if (props.ariaHidden === true || props.ariaHidden === "true") return true;
  if (typeof props.style === "string") {
    const style = props.style.toLowerCase().replace(/\s+/gu, "");
    if (
      style.includes("display:none") ||
      style.includes("visibility:hidden") ||
      hiddenOpacityPattern.test(style)
    )
      return true;
  }
  return false;
}

function inspectHtmlSignals(
  tree: HastNode,
  pageURL: string,
): HtmlStructureSignals {
  let hasPasswordInput = false;
  const iframeUrls: string[] = [];

  function walk(node: HastNode, hidden: boolean): void {
    const nowHidden = hidden || isHiddenNode(node);
    if (node.type === "element") {
      const tag = (node.tagName ?? "").toLowerCase();
      const props = node.properties ?? {};
      if (tag === "input" && !nowHidden) {
        const inputType =
          typeof props.type === "string" ? props.type.toLowerCase() : "";
        if (inputType === "password") hasPasswordInput = true;
      }
      if (
        tag === "iframe" &&
        typeof props.src === "string" &&
        props.src.trim()
      ) {
        const resolved = resolve(props.src.trim(), pageURL);
        iframeUrls.push(resolved ?? props.src.trim());
      }
    }
    for (const child of node.children ?? []) walk(child, nowHidden);
  }

  walk(tree, false);
  return { hasPasswordInput, iframeUrls };
}

function clampMarkdown(
  markdown: string,
  alreadyCut: boolean,
): {
  readonly markdown: string;
  readonly truncated: boolean;
  readonly length: number;
} {
  const characters = Array.from(markdown);
  return {
    markdown:
      characters.length > maxMarkdownCharacters
        ? characters.slice(0, maxMarkdownCharacters).join("")
        : markdown,
    truncated: alreadyCut || characters.length > maxMarkdownCharacters,
    length: characters.length,
  };
}

/**
 * Performs CH1 direct cookie-free HTTP fetch (max 5 redirects, 20s timeout)
 * and classifies the response strictly via structured HTTP/DOM signals for the
 * O1-O10 fallback chain.
 */
export async function openDirectStructured(
  url: string,
  context: Pick<CommandExecutionContext, "fetch">,
): Promise<DirectFetchOutcome> {
  const fetcher = context.fetch ?? globalThis.fetch;
  const deadline = AbortSignal.timeout(directFetchTimeoutMs);
  let currentURL = url;
  let response: Response | undefined;

  for (let hop = 0; hop <= maxDirectRedirects; hop++) {
    try {
      response = await fetcher(currentURL, {
        redirect: "manual",
        credentials: "omit",
        signal: deadline,
        headers: {
          accept:
            "text/html,application/xhtml+xml,text/plain;q=0.9,text/markdown;q=0.9,*/*;q=0.1",
          "user-agent": "Mozilla/5.0 (compatible; teamhub-cli)",
        },
      });
    } catch {
      return { kind: "stop", reason: "network_error", finalUrl: currentURL };
    }
    if (!isRedirectStatus(response.status)) break;
    const location = response.headers.get("location")?.trim();
    await response.body?.cancel().catch(() => undefined);
    if (!location) break;
    if (hop === maxDirectRedirects) {
      return {
        kind: "stop",
        reason: "too_many_redirects",
        httpStatus: response.status,
        finalUrl: currentURL,
      };
    }
    try {
      const next = new URL(location, currentURL);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return { kind: "stop", reason: "network_error", finalUrl: currentURL };
      }
      currentURL = next.href;
    } catch {
      return { kind: "stop", reason: "network_error", finalUrl: currentURL };
    }
  }

  if (!response) {
    return { kind: "stop", reason: "network_error", finalUrl: currentURL };
  }

  const finalUrl = webURL(response.url) ? response.url : currentURL;
  const httpStatus = response.status;
  const wwwAuthenticate = Boolean(
    response.headers.get("www-authenticate")?.trim(),
  );
  const cfMitigated = (response.headers.get("cf-mitigated") ?? "")
    .toLowerCase()
    .includes("challenge");

  // 5xx server failures stop immediately (O2 -> OX).
  if (httpStatus >= 500) {
    await response.body?.cancel().catch(() => undefined);
    return {
      kind: "stop",
      reason: "server_error",
      httpStatus,
      finalUrl,
    };
  }

  // 401/WWW-Authenticate -> login; 429/cf-mitigated -> captcha; 403 -> escalate.
  if (httpStatus === 401 || wwwAuthenticate) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "escalate", signal: "login", httpStatus, finalUrl };
  }
  if (httpStatus === 429 || cfMitigated) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "escalate", signal: "captcha", httpStatus, finalUrl };
  }
  if (httpStatus === 403) {
    const forbiddenContentType = (response.headers.get("content-type") ?? "")
      .toLowerCase()
      .trim();
    const forbiddenMediaType = forbiddenContentType.split(";", 1)[0]!.trim();
    const maybeHtml =
      forbiddenMediaType === "text/html" ||
      forbiddenMediaType === "application/xhtml+xml" ||
      forbiddenMediaType === "";
    let hasPasswordInput = false;
    let iframeUrls: readonly string[] = [];
    if (maybeHtml) {
      try {
        const { bytes } = await readPage(response);
        const rawText = decode(bytes, forbiddenContentType, true);
        if (
          forbiddenMediaType !== "" ||
          /^\s*<(?:!doctype|html|head|body|div|form|iframe)/iu.test(rawText)
        ) {
          const tree = unified()
            .use(rehypeParse)
            .parse(rawText) as unknown as HastNode;
          const htmlSignals = inspectHtmlSignals(tree, finalUrl);
          hasPasswordInput = htmlSignals.hasPasswordInput;
          iframeUrls = htmlSignals.iframeUrls;
        }
      } catch {
        // Ignore truncated or unreadable 403 body and fall back to status signals.
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    const signal = classifyStructuredPage({
      url: finalUrl,
      httpStatus,
      wwwAuthenticate,
      cfMitigatedChallenge: cfMitigated,
      hasPasswordInput,
      iframeUrls,
      bodyLength: 0,
    });
    return { kind: "escalate", signal, httpStatus, finalUrl };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return {
      kind: "stop",
      reason: "http_error",
      httpStatus,
      finalUrl,
    };
  }

  const contentType = (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .trim();
  const mediaType = contentType.split(";", 1)[0]!.trim();
  const html =
    mediaType === "text/html" || mediaType === "application/xhtml+xml";
  if (
    !html &&
    !mediaType.startsWith("text/") &&
    mediaType !== "application/json" &&
    mediaType !== ""
  ) {
    await response.body?.cancel().catch(() => undefined);
    return {
      kind: "stop",
      reason: "binary_content",
      httpStatus,
      mediaType,
      finalUrl,
    };
  }

  let bytes: Buffer;
  let cut: boolean;
  try {
    ({ bytes, cut } = await readPage(response));
  } catch {
    return { kind: "stop", reason: "network_error", httpStatus, finalUrl };
  }

  const text = decode(bytes, contentType, html || mediaType === "");
  const isHtmlDoc =
    html || (mediaType === "" && /^\s*<(?:!doctype|html)/iu.test(text));

  if (!isHtmlDoc) {
    const trimmed = text.trim();
    if (!trimmed) {
      return { kind: "escalate", signal: "short_body", httpStatus, finalUrl };
    }
    const clamped = clampMarkdown(trimmed, cut);
    const signal = classifyStructuredPage({
      url: finalUrl,
      httpStatus,
      wwwAuthenticate,
      cfMitigatedChallenge: cfMitigated,
      hasPasswordInput: false,
      iframeUrls: [],
      bodyLength: clamped.length,
    });
    const nonHtmlPage: WebPage = {
      url: finalUrl,
      markdown: clamped.markdown,
      truncated: clamped.truncated,
    };
    if (signal === "login" || signal === "captcha") {
      return { kind: "escalate", signal, httpStatus, finalUrl };
    }
    return { kind: "ok", page: nonHtmlPage };
  }

  const tree = unified().use(rehypeParse).parse(text) as unknown as HastNode;
  const htmlSignals = inspectHtmlSignals(tree, finalUrl);
  const converted = await hastToMarkdown(tree, finalUrl);
  const clamped = clampMarkdown(converted.markdown, cut);
  const signal = classifyStructuredPage({
    url: finalUrl,
    httpStatus,
    wwwAuthenticate,
    cfMitigatedChallenge: cfMitigated,
    hasPasswordInput: htmlSignals.hasPasswordInput,
    iframeUrls: htmlSignals.iframeUrls,
    bodyLength: clamped.length,
  });

  const webPage: WebPage = {
    url: finalUrl,
    ...(converted.title ? { title: converted.title } : {}),
    markdown: clamped.markdown,
    truncated: clamped.truncated,
  };

  if (signal === "ok" && clamped.length >= minWebBodyLength) {
    return { kind: "ok", page: webPage };
  }
  return {
    kind: "escalate",
    signal,
    httpStatus,
    finalUrl,
    ...(signal === "short_body" && clamped.length > 0
      ? { shortPage: webPage }
      : {}),
  };
}

async function readPage(
  response: Response,
): Promise<{ bytes: Buffer; cut: boolean }> {
  if (!response.body) return { bytes: Buffer.alloc(0), cut: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return { bytes: Buffer.concat(chunks, size), cut: false };
      const room = maxPageBytes - size;
      if (next.value.byteLength >= room) {
        chunks.push(next.value.subarray(0, room));
        return { bytes: Buffer.concat(chunks, maxPageBytes), cut: true };
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } catch {
    throw new Error("The page stopped loading before it finished.");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Decodes with the served charset, else an HTML meta charset, else UTF-8. */
function decode(bytes: Buffer, contentType: string, sniff: boolean): string {
  let label = /charset\s*=\s*"?([\w.:-]+)/iu.exec(contentType)?.[1];
  if (!label && sniff)
    label = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/iu.exec(
      bytes.subarray(0, 4096).toString("latin1"),
    )?.[1];
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** Converts a page's main content to GitHub-flavored Markdown. */
export async function htmlToMarkdown(
  html: string,
  pageURL: string,
): Promise<{ title?: string; markdown: string }> {
  const tree = unified().use(rehypeParse).parse(html) as unknown as HastNode;
  return hastToMarkdown(tree, pageURL);
}

async function hastToMarkdown(
  tree: HastNode,
  pageURL: string,
): Promise<{ title?: string; markdown: string }> {
  const baseHref = findAll(tree, "base").find(
    (node) => typeof node.properties?.href === "string",
  )?.properties?.href;
  const baseURL =
    typeof baseHref === "string" ? resolve(baseHref, pageURL) : undefined;
  const title = plainText(textOf(find(tree, "title")))
    .slice(0, maxTitleCharacters)
    .trim();
  // A lone article is the page's text; several are a feed inside main.
  const articles = findAll(tree, "article");
  const content =
    (articles.length === 1 ? articles[0] : undefined) ??
    find(tree, "main") ??
    articles[0] ??
    find(tree, "body") ??
    tree;
  prune(
    content,
    content.tagName === "body" || content === tree,
    baseURL && webURL(baseURL) ? baseURL : pageURL,
  );
  const root = { type: "root", children: [content] };
  const mdast = await unified()
    .use(rehypeRemark)
    .run(root as never);
  removeEmptyFlow(mdast);
  const markdown = unified()
    .use(remarkGfm, { tablePipeAlign: false })
    .use(remarkStringify, { bullet: "-", fences: true, rule: "-" })
    .stringify(mdast);
  return {
    ...(title ? { title } : {}),
    markdown: markdown.trim(),
  };
}

function removeEmptyFlow(node: MarkdownNode): void {
  if (!node.children) return;
  node.children = node.children.filter((child) => {
    removeEmptyFlow(child);
    return (
      !["paragraph", "list", "table"].includes(child.type) ||
      Boolean(child.children?.length)
    );
  });
}

function find(node: HastNode, tagName: string): HastNode | undefined {
  if (node.tagName === tagName) return node;
  for (const child of node.children ?? []) {
    const found = find(child, tagName);
    if (found) return found;
  }
  return undefined;
}

function findAll(node: HastNode, tagName: string): HastNode[] {
  if (node.tagName === tagName) return [node];
  return (node.children ?? []).flatMap((child) => findAll(child, tagName));
}

function textOf(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textOf).join("");
}

const plainText = (value: string) => value.replace(/\s+/gu, " ").trim();

const listContainers = new Set(["div", "ul", "ol", "section", "menu"]);
/**
 * A block that is almost only links, such as a language picker, table of
 * contents or site menu inside the main element; it would crowd the page's
 * text out of the 20,000 characters.
 */
function linkList(node: HastNode): boolean {
  if (!listContainers.has(node.tagName ?? "")) return false;
  let links = 0;
  let linkText = 0;
  const count = (item: HastNode) => {
    if (item.tagName === "a") {
      links++;
      linkText += plainText(textOf(item)).length;
      return;
    }
    item.children?.forEach(count);
  };
  count(node);
  const text = plainText(textOf(node)).length;
  return links >= 10 && text > 0 && linkText / text >= 0.8;
}

/**
 * Drops markup that is not page text and makes link targets absolute. Inside
 * code every element but scripts and styles keeps its text, since highlighters
 * wrap identifiers in buttons; a link without a usable target keeps its text.
 */
function prune(
  node: HastNode,
  dropChrome: boolean,
  pageURL: string,
  inCode = false,
): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child): HastNode[] => {
    if (child.type === "comment" || child.type === "doctype") return [];
    if (child.type !== "element") return [child];
    const tag = child.tagName ?? "";
    const properties = child.properties ?? {};
    const code = inCode || tag === "pre" || tag === "code";
    if (
      (properties.hidden !== undefined && properties.hidden !== false) ||
      properties.ariaHidden === true ||
      properties.ariaHidden === "true" ||
      (dropChrome && chrome.has(tag)) ||
      (typeof properties.role === "string" &&
        droppedRoles.has(properties.role)) ||
      (alwaysDropped.has(tag) && (!code || codeDropped.has(tag))) ||
      (!code && linkList(child))
    )
      return [];
    if (tag === "table" && !code && layoutTable(child)) toBlocks(child);
    let unwrap = alwaysDropped.has(tag);
    for (const name of ["href", "src"] as const) {
      const value = properties[name];
      if (typeof value !== "string") continue;
      const absolute = resolve(value, pageURL);
      if (absolute) properties[name] = absolute;
      else if (tag === "img") return [];
      else unwrap = true;
    }
    prune(child, dropChrome, pageURL, code);
    // An icon link with nothing left to show is only noise.
    if (tag === "a" && !plainText(textOf(child)) && !find(child, "img"))
      return [];
    return unwrap ? (child.children ?? []) : [child];
  });
}

// A table holding another table lays the page out; Markdown cannot nest
// tables, so its cells become plain blocks.
const layoutTable = (table: HastNode) =>
  (table.children ?? []).some((child) => find(child, "table") !== undefined);
const tableParts = new Set([
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
]);
function toBlocks(node: HastNode): void {
  node.tagName = "div";
  for (const child of node.children ?? [])
    if (child.tagName !== "table" && tableParts.has(child.tagName ?? ""))
      toBlocks(child);
}

function resolve(value: string, base: string): string | undefined {
  if (value.startsWith("#")) return undefined;
  try {
    const url = new URL(value, base);
    return ["http:", "https:", "mailto:"].includes(url.protocol)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
