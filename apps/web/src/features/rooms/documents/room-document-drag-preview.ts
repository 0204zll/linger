/**
 * BlockNote's drag preview is a clone appended to the body, outside the
 * Document's scoped type scale, and it hangs from the pointer. This preview
 * is a clean clone of the dragged block placed inside the Document, at the
 * block's width and the pointer's offset from it, so it matches the block
 * and starts exactly where the block sits. The block itself is not the image:
 * the browser would capture its selection styling with it.
 *
 * It listens on the document so it runs after React's root listener, by which
 * time BlockNote has selected the dragged block. A multi-block drag selects no
 * single node and keeps BlockNote's preview.
 */
export function bindRoomDocumentDragPreview(root: HTMLElement): () => void {
  const document = root.ownerDocument;
  let preview: HTMLElement | undefined;

  function removePreview() {
    preview?.remove();
    preview = undefined;
  }

  function onDragStart(event: DragEvent) {
    const target = event.target;
    if (
      !event.dataTransfer ||
      !(target instanceof Element) ||
      !root.contains(target) ||
      !target.closest(".bn-side-menu")
    ) {
      return;
    }
    const editor = root.querySelector<HTMLElement>(".bn-editor");
    const block = editor?.querySelector<HTMLElement>(
      ".ProseMirror-selectednode",
    );
    if (!editor || !block) return;
    removePreview();
    const rect = block.getBoundingClientRect();
    // Chromium clamps a negative drag image offset to zero, which would pull
    // the preview's edge to a pointer left of or above the block; a clear
    // inset that reaches the pointer keeps both offsets non-negative.
    const insetLeft = Math.max(0, rect.left - event.clientX);
    const insetTop = Math.max(0, rect.top - event.clientY);
    const clone = block.cloneNode(true) as HTMLElement;
    clone.classList.remove("ProseMirror-selectednode");
    // Inside the Document and under a .bn-editor, the clone takes the same
    // scoped styles as the block; behind the page, it stays out of sight.
    preview = document.createElement("div");
    preview.className = editor.className.replace(/\bProseMirror\b/g, "");
    preview.setAttribute("aria-hidden", "true");
    Object.assign(preview.style, {
      background: "transparent",
      boxSizing: "content-box",
      left: "0",
      minHeight: "0",
      padding: `${insetTop}px 0 0 ${insetLeft}px`,
      pointerEvents: "none",
      position: "absolute",
      top: "0",
      width: `${rect.width}px`,
      zIndex: "-1",
    });
    preview.append(clone);
    // Inside .bn-root, which defines the highlight colour tokens.
    (editor.closest(".bn-root") ?? root).append(preview);
    event.dataTransfer.setDragImage(
      preview,
      event.clientX - rect.left + insetLeft,
      event.clientY - rect.top + insetTop,
    );
  }

  document.addEventListener("dragstart", onDragStart);
  document.addEventListener("dragend", removePreview);
  return () => {
    document.removeEventListener("dragstart", onDragStart);
    document.removeEventListener("dragend", removePreview);
    removePreview();
  };
}
