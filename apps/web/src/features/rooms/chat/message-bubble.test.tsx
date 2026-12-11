import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  flushPendingBubbleTighten,
  MessageBubble,
  measureTightBubbleWidth,
} from "./message-bubble";

function rect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  };
}

function rectList(rects: readonly DOMRect[]): DOMRectList {
  return Object.assign([...rects], {
    item: (index: number) => rects[index] ?? null,
  });
}

function mockBubbleLayout(
  bubble: HTMLElement,
  {
    direction = "ltr",
    layoutWidth,
    lineRects,
    paddingX = 12,
    scaleX = 1,
  }: {
    direction?: "ltr" | "rtl";
    layoutWidth: number;
    lineRects: readonly DOMRect[];
    paddingX?: number;
    scaleX?: number;
  },
) {
  Object.defineProperty(bubble, "offsetWidth", {
    configurable: true,
    value: layoutWidth,
  });
  bubble.style.paddingLeft = `${paddingX}px`;
  bubble.style.paddingRight = `${paddingX}px`;
  bubble.style.direction = direction;
  vi.spyOn(bubble, "getBoundingClientRect").mockReturnValue(
    rect(100, 20, layoutWidth * scaleX, 61 * scaleX),
  );
  const fakeRange = {
    getClientRects: () => rectList(lineRects),
    selectNodeContents: vi.fn(),
  } as unknown as Range;
  vi.spyOn(document, "createRange").mockReturnValue(fakeRange);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MessageBubble", () => {
  it("shrinks a wrapped bubble to its widest rendered line plus padding", () => {
    const { container } = render(
      <MessageBubble className="room-message-bubble" contentKey="wrapped">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>
              By the way, can you help me to put the information Just summarize
              to me in the email draft. And send it to. White.
            </p>
          </div>
        </div>
        <div className="message-row-actions">
          <button type="button">Reply</button>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    // Bubble left=100, padLeft=12 => contentLeft=112.
    // Line 1 width=395 (right=507), Line 2 width=410 (right=522).
    mockBubbleLayout(bubble, {
      layoutWidth: 500,
      lineRects: [rect(112, 28, 395, 22), rect(112, 50, 410, 22)],
    });

    // 410 + 12 + 12 = 434, plus 1px anti-rewrap buffer = 435.
    expect(measureTightBubbleWidth(bubble)).toBe(435);
  });

  it("leaves already tight single-line bubbles untouched", () => {
    const { container } = render(
      <MessageBubble className="room-message-bubble" contentKey="short">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Hello world</p>
          </div>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    mockBubbleLayout(bubble, {
      layoutWidth: 104,
      lineRects: [rect(112, 28, 80, 22)],
    });

    expect(measureTightBubbleWidth(bubble)).toBeNull();
  });

  it("normalizes CSS entrance scale transforms when measuring line widths", () => {
    const { container } = render(
      <MessageBubble className="room-message-bubble" contentKey="scaled">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Wrapped message during entrance animation.</p>
          </div>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    // At scale(0.6): bubble left=100, padLeft*0.6=7.2 => contentLeft=107.2.
    // Unscaled line width 410 => scaled width 246 (right=353.2).
    mockBubbleLayout(bubble, {
      layoutWidth: 500,
      lineRects: [rect(107.2, 28, 246, 13.2)],
      scaleX: 0.6,
    });

    expect(measureTightBubbleWidth(bubble)).toBe(435);
  });

  it("measures from the right content edge in RTL bubbles", () => {
    const { container } = render(
      <MessageBubble className="room-message-bubble" contentKey="rtl">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Wrapped right-to-left text</p>
          </div>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    // Bubble left=100, width=500 => right=600, contentRight=588.
    // Line spans [228, 588] => contentWidth=360.
    mockBubbleLayout(bubble, {
      direction: "rtl",
      layoutWidth: 500,
      lineRects: [rect(228, 28, 360, 22)],
    });

    // 360 + 24 + 1 = 385.
    expect(measureTightBubbleWidth(bubble)).toBe(385);
  });

  it("skips shrinking RTL bubbles that contain lists or blockquotes with physical left indents", () => {
    const { container } = render(
      <MessageBubble className="room-message-bubble" contentKey="rtl-list">
        <div className="message-row-body">
          <div className="message-markdown">
            <ul>
              <li>Right-to-left bullet item</li>
            </ul>
          </div>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    mockBubbleLayout(bubble, {
      direction: "rtl",
      layoutWidth: 500,
      lineRects: [rect(228, 28, 360, 22)],
    });

    expect(measureTightBubbleWidth(bubble)).toBeNull();
  });

  it("skips shrinking bubbles that contain code blocks or tables", () => {
    const { container } = render(
      <MessageBubble className="room-message-bubble" contentKey="code">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Code sample:</p>
            <pre>
              <code>const x = 1;</code>
            </pre>
          </div>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    mockBubbleLayout(bubble, {
      layoutWidth: 500,
      lineRects: [rect(112, 28, 120, 22)],
    });

    expect(measureTightBubbleWidth(bubble)).toBeNull();
  });

  it("re-measures cleanly when contentKey changes on live updates", async () => {
    let currentLineWidth = 395;
    let currentLayoutWidth = 500;
    const fakeRange = {
      getClientRects: () => rectList([rect(112, 28, currentLineWidth, 22)]),
      selectNodeContents: vi.fn(),
    } as unknown as Range;
    vi.spyOn(document, "createRange").mockReturnValue(fakeRange);

    const { container, rerender } = render(
      <MessageBubble className="room-message-bubble" contentKey="first">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Initial wrapped words</p>
          </div>
        </div>
      </MessageBubble>,
    );
    const bubble = container.querySelector(
      ".room-message-bubble",
    ) as HTMLElement;
    Object.defineProperty(bubble, "offsetWidth", {
      configurable: true,
      get: () => currentLayoutWidth,
    });
    bubble.style.paddingLeft = "12px";
    bubble.style.paddingRight = "12px";
    vi.spyOn(bubble, "getBoundingClientRect").mockImplementation(() =>
      rect(100, 20, currentLayoutWidth, 61),
    );

    rerender(
      <MessageBubble className="room-message-bubble" contentKey="second">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Initial wrapped words and more words</p>
          </div>
        </div>
      </MessageBubble>,
    );
    await Promise.resolve();
    expect(bubble.style.width).toBe("420px");

    currentLineWidth = 440;
    rerender(
      <MessageBubble className="room-message-bubble" contentKey="third">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Initial wrapped words and even more words here</p>
          </div>
        </div>
      </MessageBubble>,
    );
    await Promise.resolve();
    expect(bubble.style.width).toBe("465px");

    currentLayoutWidth = 120;
    currentLineWidth = 96;
    rerender(
      <MessageBubble className="room-message-bubble" contentKey="short">
        <div className="message-row-body">
          <div className="message-markdown">
            <p>Short</p>
          </div>
        </div>
      </MessageBubble>,
    );
    await Promise.resolve();
    expect(bubble.style.width).toBe("");
  });

  it("batches initial mounts in one read-then-write pass and avoids locking width while streaming", async () => {
    const { container, rerender } = render(
      <div>
        <MessageBubble className="room-message-bubble" contentKey="m1">
          <div className="message-row-body">
            <div className="message-markdown">
              <p>First wrapped bubble</p>
            </div>
          </div>
        </MessageBubble>
        <MessageBubble className="room-message-bubble" contentKey="m2">
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Second wrapped bubble</p>
            </div>
          </div>
        </MessageBubble>
      </div>,
    );
    const bubbles = [
      ...container.querySelectorAll<HTMLElement>(".room-message-bubble"),
    ];
    let reads = 0;
    let sawWidthWrittenDuringRead = false;
    vi.spyOn(document, "createRange").mockReturnValue({
      getClientRects: () => {
        reads += 1;
        if (bubbles.some((bubble) => bubble.style.width !== "")) {
          sawWidthWrittenDuringRead = true;
        }
        return rectList([rect(112, 28, 360, 22)]);
      },
      selectNodeContents: vi.fn(),
    } as unknown as Range);
    for (const bubble of bubbles) {
      Object.defineProperty(bubble, "offsetWidth", {
        configurable: true,
        value: 500,
      });
      bubble.style.paddingLeft = "12px";
      bubble.style.paddingRight = "12px";
      vi.spyOn(bubble, "getBoundingClientRect").mockReturnValue(
        rect(100, 20, 500, 61),
      );
    }

    // No synchronous reads or writes occurred during React layout commit.
    expect(reads).toBe(0);
    await Promise.resolve();
    expect(reads).toBe(2);
    expect(sawWidthWrittenDuringRead).toBe(false);
    expect(bubbles.map((bubble) => bubble.style.width)).toEqual([
      "385px",
      "385px",
    ]);

    // Streaming deltas clear any prior locked pixel width and skip measuring
    // until streaming completes so incoming words never bounce across lines.
    reads = 0;
    rerender(
      <div>
        <MessageBubble
          className="room-message-bubble"
          contentKey="s1"
          streaming
        >
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Delta 1</p>
            </div>
          </div>
        </MessageBubble>
        <MessageBubble className="room-message-bubble" contentKey="m2">
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Second wrapped bubble</p>
            </div>
          </div>
        </MessageBubble>
      </div>,
    );
    expect(bubbles[0]?.style.width).toBe("");
    rerender(
      <div>
        <MessageBubble
          className="room-message-bubble"
          contentKey="s2"
          streaming
        >
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Delta 1 2</p>
            </div>
          </div>
        </MessageBubble>
        <MessageBubble className="room-message-bubble" contentKey="m2">
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Second wrapped bubble</p>
            </div>
          </div>
        </MessageBubble>
      </div>,
    );
    await Promise.resolve();
    expect(reads).toBe(0);
    expect(bubbles[0]?.style.width).toBe("");

    // Once streaming settles, the bubble tightens in one microtask pass.
    rerender(
      <div>
        <MessageBubble
          className="room-message-bubble"
          contentKey="s2"
          streaming={false}
        >
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Delta 1 2</p>
            </div>
          </div>
        </MessageBubble>
        <MessageBubble className="room-message-bubble" contentKey="m2">
          <div className="message-row-body">
            <div className="message-markdown">
              <p>Second wrapped bubble</p>
            </div>
          </div>
        </MessageBubble>
      </div>,
    );
    await Promise.resolve();
    expect(reads).toBe(1);
    expect(bubbles[0]?.style.width).toBe("385px");
    flushPendingBubbleTighten();
  });
});
