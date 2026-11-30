import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { figureKey, imageKey } from "./agent-avatar";
import { AgentAvatarPortrait } from "./agent-avatar-portrait";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("renders the animal SVG on its chosen background without fetching motion assets", () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);

  const { container } = render(
    <AgentAvatarPortrait
      animate
      avatarKey={figureKey("fox")}
      blink={1}
      cheer={1}
      hold
    />,
  );

  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "figure");
  expect(tile.style.backgroundColor).toBe("rgb(65, 103, 176)");
  expect(tile.querySelector("img")).toHaveAttribute(
    "src",
    "/agent-avatars/fox.svg",
  );
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("renders an uploaded image on its chosen background", () => {
  const { container } = render(
    <AgentAvatarPortrait
      avatarKey={imageKey("#12AB34")}
      image="data:image/png;base64,AAAA"
      presentation="hero"
    />,
  );

  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "image");
  expect(tile).toHaveAttribute("data-presentation", "hero");
  expect(tile.style.backgroundColor).toBe("rgb(18, 171, 52)");
  expect(tile.querySelector("img")).toHaveAttribute(
    "src",
    "data:image/png;base64,AAAA",
  );
});
