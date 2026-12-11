// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  AGENT_AVATAR_KEYS,
  AGENT_FIGURE_NAMES,
  agentAvatarAppearance,
  avatarKeyFromSeed,
  figureKey,
  imageKey,
  randomAgentAvatarKey,
  resolveAgentAvatarKey,
  storeAgentAvatarKey,
} from "./agent-avatar";

describe("Agent avatar persistence", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
  });

  it("resolves a created Agent to its stored avatar key", () => {
    storeAgentAvatarKey("actor-release-partner", "figure:fox:356B70");

    expect(
      resolveAgentAvatarKey({
        actorId: "actor-release-partner",
        name: "Release Partner",
      }),
    ).toBe("figure:fox:356B70");
  });

  it("prefers TeamHub's record over this browser's last choice", () => {
    storeAgentAvatarKey("actor-shared", "figure:fox:356B70");
    expect(
      resolveAgentAvatarKey({
        actorId: "actor-shared",
        name: "Shared",
        storedKey: "image:FFFFFF",
      }),
    ).toBe("image:FFFFFF");
  });
});

describe("Agent avatar appearance", () => {
  it("pairs every character with the background it was drawn on", () => {
    expect(AGENT_AVATAR_KEYS).toHaveLength(24);
    expect(new Set(AGENT_FIGURE_NAMES).size).toBe(24);
    expect(agentAvatarAppearance(figureKey("panther"))).toEqual({
      color: "#3B6969",
      figure: "panther",
      kind: "figure",
      motion: "prowl",
    });
  });

  it("keeps the character when the palette recolors its background", () => {
    expect(agentAvatarAppearance(figureKey("frog", "#123abc"))).toEqual({
      color: "#123ABC",
      figure: "frog",
      kind: "figure",
      motion: "hop",
    });
  });

  it("reads an uploaded-image key as its background color", () => {
    expect(agentAvatarAppearance(imageKey("#12ab34"))).toMatchObject({
      color: "#12AB34",
      kind: "image",
    });
  });

  it("draws new Agents from the default pairings", () => {
    for (let draw = 0; draw < 20; draw += 1) {
      expect(AGENT_AVATAR_KEYS).toContain(randomAgentAvatarKey());
    }
  });

  it("derives an avatar that no starter Agent already has", () => {
    let stepped = 0;
    for (let n = 0; n < 300; n += 1) {
      const seed = `actor_${n}`;
      let hash = 0;
      for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
      const plain = AGENT_AVATAR_KEYS[hash % AGENT_AVATAR_KEYS.length]!;
      const derived = avatarKeyFromSeed(seed);
      const figure = agentAvatarAppearance(derived).figure;
      expect(["crane", "fox"]).not.toContain(figure);
      if (["crane", "fox"].includes(agentAvatarAppearance(plain).figure)) {
        stepped += 1;
      } else {
        // Every other seed keeps the avatar it derived before.
        expect(derived).toBe(plain);
      }
    }
    expect(stepped).toBeGreaterThan(0);
  });
});

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}
