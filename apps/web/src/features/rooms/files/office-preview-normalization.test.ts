// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  normalizeOfficePreviewOnce,
  observeOfficePreviewNormalization,
} from "./office-preview-normalization";

describe("Office preview normalization", () => {
  it("removes legacy PowerPoint master placeholder text without removing real slide content", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <article>
        <div class="ofv-ppt-binary-shape ofv-ppt-binary-master-shape">
          <div class="ofv-ppt-binary-text">
            Click to edit the outline text format
            Second Outline Level
            Third Outline Level
          </div>
        </div>
        <div class="ofv-ppt-binary-shape">
          <div class="ofv-ppt-binary-text">Structured visual reasoning</div>
        </div>
      </article>
    `;

    normalizeOfficePreviewOnce(container, "sample.ppt");

    expect(container).not.toHaveTextContent("Click to edit");
    expect(container).toHaveTextContent("Structured visual reasoning");
  });

  it("repairs a PPTX slide when the renderer produces black text on a black background", () => {
    const container = createPptxPreview({
      background: "rgb(0, 0, 0)",
      color: "rgb(0, 0, 0)",
    });

    normalizeOfficePreviewOnce(container, "sample.pptx");

    expect(pptxCanvas(container).style.backgroundColor).toBe(
      "rgb(255, 255, 255)",
    );
    expect(pptxCanvas(container)).toHaveAttribute(
      "data-linger-background-repaired",
      "true",
    );
  });

  it("repairs a PPTX slide when dark text is mixed with gray placeholder text on a black background", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div class="ofv-pptx-viewer">
        <div>
          <div>
            <div style="background-color: rgb(0, 0, 0)">
              <div><span style="color: rgb(0, 0, 0)">+17 points</span></div>
              <div><span style="color: rgb(0, 0, 0)">1.8x latency</span></div>
              <div><span style="color: rgb(153, 153, 153)">Chart not found</span></div>
              <div><span style="color: rgb(153, 153, 153)">Footnote</span></div>
            </div>
          </div>
        </div>
      </div>
    `;

    normalizeOfficePreviewOnce(container, "sample.pptx");

    expect(pptxCanvas(container).style.backgroundColor).toBe(
      "rgb(255, 255, 255)",
    );
    expect(pptxCanvas(container)).toHaveAttribute(
      "data-linger-background-repaired",
      "true",
    );
  });

  it("keeps an intentional dark PPTX slide with majority white text and some dark spans dark", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div class="ofv-pptx-viewer">
        <div>
          <div>
            <div style="background-color: rgb(0, 0, 0)">
              <div><span style="color: rgb(255, 255, 255)">Hero title</span></div>
              <div><span style="color: rgb(255, 255, 255)">Subtitle</span></div>
              <div><span style="color: rgb(255, 255, 255)">Footer</span></div>
              <div><span style="color: rgb(0, 0, 0)">Badge A</span></div>
              <div><span style="color: rgb(0, 0, 0)">Badge B</span></div>
            </div>
          </div>
        </div>
      </div>
    `;

    normalizeOfficePreviewOnce(container, "dark-with-badges.pptx");

    expect(pptxCanvas(container).style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(pptxCanvas(container)).not.toHaveAttribute(
      "data-linger-background-repaired",
    );
    expect(pptxCanvas(container)).toHaveAttribute(
      "data-linger-background-checked",
      "true",
    );
  });

  it("repairs lazy-mounted PPTX slides on mutation and stops after disconnect", async () => {
    const container = createPptxPreview({
      background: "rgb(0, 0, 0)",
      color: "rgb(255, 255, 255)",
    });

    const stop = observeOfficePreviewNormalization(container, "sample.pptx");
    const viewer = container.querySelector<HTMLElement>(".ofv-pptx-viewer")!;

    const slide2 = document.createElement("div");
    slide2.innerHTML = `
      <div>
        <div style="background-color: rgb(0, 0, 0)">
          <div><span style="color: rgb(0, 0, 0)">Lazy slide title</span></div>
          <div><span style="color: rgb(153, 153, 153)">Caption</span></div>
        </div>
      </div>
    `;
    viewer.append(slide2);
    await Promise.resolve();

    const slide2Canvas =
      slide2.querySelector<HTMLElement>(":scope > div > div")!;
    expect(slide2Canvas.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(slide2Canvas).toHaveAttribute(
      "data-linger-background-repaired",
      "true",
    );

    stop();

    const slide3 = document.createElement("div");
    slide3.innerHTML = `
      <div>
        <div style="background-color: rgb(0, 0, 0)">
          <div><span style="color: rgb(0, 0, 0)">After disconnect</span></div>
        </div>
      </div>
    `;
    viewer.append(slide3);
    await Promise.resolve();

    const slide3Canvas =
      slide3.querySelector<HTMLElement>(":scope > div > div")!;
    expect(slide3Canvas.style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(slide3Canvas).not.toHaveAttribute("data-linger-background-repaired");
  });

  it("keeps an intentional dark PPTX slide when its text remains readable", () => {
    const container = createPptxPreview({
      background: "rgb(0, 0, 0)",
      color: "rgb(255, 255, 255)",
    });

    normalizeOfficePreviewOnce(container, "dark-deck.pptx");

    expect(pptxCanvas(container).style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(pptxCanvas(container)).not.toHaveAttribute(
      "data-linger-background-repaired",
    );
  });
});

function createPptxPreview({
  background,
  color,
}: {
  background: string;
  color: string;
}) {
  const container = document.createElement("div");
  container.innerHTML = `
    <div class="ofv-pptx-viewer">
      <div>
        <div>
          <div style="background-color: ${background}">
            <div><span style="color: ${color}">Slide title</span></div>
            <div><span style="color: ${color}">Slide body</span></div>
          </div>
        </div>
      </div>
    </div>
  `;
  return container;
}

function pptxCanvas(container: HTMLElement) {
  return container.querySelector<HTMLElement>(
    ".ofv-pptx-viewer > div > div > div",
  )!;
}
