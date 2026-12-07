import { describe, expect, it } from "vitest";

import { isImeComposition } from "./ime";

function domEvent(parts: Partial<KeyboardEvent>): KeyboardEvent {
  return parts as KeyboardEvent;
}

describe("isImeComposition", () => {
  it("is true while the composition owns the event", () => {
    // A composing key keeps its own key code; 229 alone must not carry this
    // case, so dropping the isComposing branch fails here.
    expect(isImeComposition(domEvent({ isComposing: true, keyCode: 13 }))).toBe(
      true,
    );
  });

  it("is true for Safari's confirming Enter with isComposing already false", () => {
    expect(
      isImeComposition(domEvent({ isComposing: false, keyCode: 229 })),
    ).toBe(true);
  });

  it("is false for a plain key", () => {
    expect(
      isImeComposition(domEvent({ isComposing: false, keyCode: 13 })),
    ).toBe(false);
  });

  it("reads a React synthetic event through its nativeEvent", () => {
    const synthetic = {
      nativeEvent: domEvent({ isComposing: false, keyCode: 229 }),
    };
    expect(isImeComposition(synthetic)).toBe(true);
  });
});
