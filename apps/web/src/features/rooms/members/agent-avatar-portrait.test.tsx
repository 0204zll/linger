import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { figureKey, imageKey } from "./agent-avatar";
import { AgentAvatarPortrait } from "./agent-avatar-portrait";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("stays still at rest and enables CSS motion when active, held, or cheering", () => {
  vi.useFakeTimers();
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);

  const key = figureKey("beat_03");
  const { container, rerender } = render(
    <AgentAvatarPortrait avatarKey={key} />,
  );

  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "figure");
  expect(tile).not.toHaveAttribute("data-motion");
  expect(tile.style.backgroundColor).toBe("rgb(43, 71, 111)");
  expect(tile.querySelector("img")).toHaveAttribute(
    "src",
    "/agent-avatars/beat_03.svg",
  );

  rerender(<AgentAvatarPortrait animate avatarKey={key} />);
  expect(tile).toHaveAttribute("data-motion", "pulse");

  rerender(<AgentAvatarPortrait avatarKey={key} hold />);
  expect(tile).toHaveAttribute("data-motion", "pulse");

  rerender(<AgentAvatarPortrait avatarKey={key} cheer={1} />);
  expect(tile).toHaveAttribute("data-motion", "pulse");
  act(() => {
    vi.advanceTimersByTime(1400);
  });
  expect(tile).not.toHaveAttribute("data-motion");
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("renders an uploaded image without figure motion", () => {
  const { container } = render(
    <AgentAvatarPortrait
      animate
      avatarKey={imageKey("#12AB34")}
      image="data:image/png;base64,AAAA"
      presentation="hero"
    />,
  );

  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "image");
  expect(tile).toHaveAttribute("data-presentation", "hero");
  expect(tile).not.toHaveAttribute("data-motion");
  expect(tile.style.backgroundColor).toBe("rgb(18, 171, 52)");
  expect(tile.querySelector("img")).toHaveAttribute(
    "src",
    "data:image/png;base64,AAAA",
  );
});
