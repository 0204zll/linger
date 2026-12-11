export interface DocumentHeading {
  id: string;
  level: number;
  text: string;
  /** Canonical source-heading anchor slug when reading decorations rewrite or localize the heading. */
  anchorSlug?: string;
}

export function headingAnchorSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
    .replace(/\s/gu, "-");
}

function visibleHeadingText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element)) return "";
  if (node.hasAttribute("data-heading-ignore")) return "";
  if (node instanceof HTMLElement) {
    if (node.hidden || node.style.display === "none") return "";
    if (getComputedStyle(node).display === "none") return "";
  }
  let text = "";
  for (const child of node.childNodes) {
    text += visibleHeadingText(child);
  }
  return text;
}

export function extractRenderedDocumentHeadings(
  root: HTMLElement | null,
): DocumentHeading[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")].flatMap(
    (heading, index) => {
      for (
        let ancestor: HTMLElement | null = heading;
        ancestor && ancestor !== root;
        ancestor = ancestor.parentElement
      ) {
        if (getComputedStyle(ancestor).display === "none") return [];
      }
      const text = visibleHeadingText(heading).trim();
      if (!text) return [];
      const block = heading.closest<HTMLElement>("[data-id]");
      const id =
        block?.dataset.id ??
        heading.dataset.id ??
        `document-preview-heading-${index + 1}`;
      if (!block) heading.dataset.id = id;
      const anchorSlug =
        heading.dataset.anchorSlug ??
        block?.dataset.anchorSlug ??
        heading.closest<HTMLElement>(".bn-block-outer")?.dataset.anchorSlug;
      return [
        {
          id,
          level: Number(heading.tagName.slice(1)),
          text,
          ...(anchorSlug ? { anchorSlug } : {}),
        },
      ];
    },
  );
}
