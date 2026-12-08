import { afterEach, describe, expect, it, vi } from "vitest";

import { bindRoomDocumentDragPreview } from "./room-document-drag-preview";

function dragStart(target: Element, clientX: number, clientY: number) {
  const setDragImage = vi.fn();
  const event = new MouseEvent("dragstart", {
    bubbles: true,
    clientX,
    clientY,
  });
  Object.defineProperty(event, "dataTransfer", { value: { setDragImage } });
  target.dispatchEvent(event);
  return setDragImage;
}

describe("bindRoomDocumentDragPreview", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  function mount(selected: boolean) {
    document.body.innerHTML = `
      <section>
        <div class="bn-side-menu"><button>drag</button></div>
        <div class="bn-root">
          <div class="bn-editor">
            <div class="bn-block-outer${selected ? " ProseMirror-selectednode" : ""}">Block</div>
          </div>
        </div>
      </section>`;
    const root = document.querySelector("section") as HTMLElement;
    const block = document.querySelector(".bn-block-outer") as HTMLElement;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 200, 600, 40),
    );
    return { block, handle: document.querySelector("button")!, root };
  }

  it("drags a clean copy of the block from the pointer's offset", () => {
    const { handle, root } = mount(true);
    const unbind = bindRoomDocumentDragPreview(root);

    const setDragImage = dragStart(handle, 80, 215);
    const [preview, x, y] = setDragImage.mock.calls[0] as [
      HTMLElement,
      number,
      number,
    ];
    expect([x, y]).toEqual([0, 15]);
    expect(preview.style.padding).toBe("0px 0px 0px 20px");
    expect(preview.parentElement).toBe(root.querySelector(".bn-root"));
    expect(preview.style.width).toBe("600px");
    expect(preview).toHaveClass("bn-editor");
    expect(preview.querySelector(".bn-block-outer")).toHaveTextContent("Block");
    expect(preview.querySelector(".ProseMirror-selectednode")).toBeNull();

    document.dispatchEvent(new Event("dragend"));
    expect(preview.isConnected).toBe(false);
    unbind();
  });

  it("leaves BlockNote's preview without a single selected block", () => {
    const { handle, root } = mount(false);
    const unbind = bindRoomDocumentDragPreview(root);

    expect(dragStart(handle, 80, 215)).not.toHaveBeenCalled();
    unbind();
  });
});
