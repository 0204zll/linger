import { describe, expect, it } from "vitest";

import {
  composeContextFeatures,
  featureMatches,
} from "../../../src/agent/agent-features/compose.js";
import { createContextInstructionsFeature } from "../../../src/agent/agent-features/context-instructions/index.js";
import {
  createEmojiReactionFeature,
  EMOJI_REACTION_INSTRUCTIONS,
  EMOJI_REACTION_INSTRUCTIONS_MINIMAL,
} from "../../../src/agent/agent-features/emoji-reaction/index.js";
import { createToolApprovalFeature } from "../../../src/agent/agent-features/tool-approval/index.js";
import { makeTestFeatureContext } from "./fixtures.js";

describe("emoji-reaction feature", () => {
  it("guides every Agent type in Contexts that see Room conversation", () => {
    const feature = createEmojiReactionFeature();
    for (const agentType of ["general", "anotherme"] as const) {
      for (const contextKind of ["meta", "alter_ego"] as const)
        expect(featureMatches(feature, { agentType, contextKind })).toBe(true);
      expect(
        featureMatches(feature, { agentType, contextKind: "document" }),
      ).toBe(false);
    }
  });

  it("names the command, the emoji cases and the standalone Reaction rule", () => {
    for (const text of [
      "teamhub message emoji <message-id> <emoji>",
      "- ok_hand:",
      "- yawning_face:",
      "- eyes:",
      "- pray:",
      "react and send no text reply",
      "the Reaction never replaces a needed answer",
    ])
      expect(EMOJI_REACTION_INSTRUCTIONS).toContain(text);
  });

  it("provides a concise minimal variant for 16K context windows", () => {
    const { context } = makeTestFeatureContext({
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      roomKind: "direct",
    });
    const composed = composeContextFeatures({
      context,
      features: [
        createContextInstructionsFeature(),
        createToolApprovalFeature(),
        createEmojiReactionFeature(),
      ],
    });
    const minimal = composed.contextInstructions({
      connectedApps: true,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "minimal",
    });
    expect(minimal).toContain(EMOJI_REACTION_INSTRUCTIONS_MINIMAL);
    expect(EMOJI_REACTION_INSTRUCTIONS_MINIMAL).toContain(
      "teamhub message emoji <message-id> <emoji-id>",
    );
    expect(EMOJI_REACTION_INSTRUCTIONS_MINIMAL.length).toBeLessThanOrEqual(420);
  });

  it("preserves the static prefix in external channel Rooms while dynamic instructions override reactions", () => {
    const baseline = composeContextFeatures({
      context: makeTestFeatureContext({
        ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
        roomKind: "direct",
      }).context,
      features: [
        createContextInstructionsFeature(),
        createToolApprovalFeature(),
        createEmojiReactionFeature(),
      ],
    }).contextInstructions({
      connectedApps: true,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "full",
    })!;
    const { context } = makeTestFeatureContext({
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-wx" },
      roomKind: "direct",
      roomChannel: "wechat",
    });
    const composed = composeContextFeatures({
      context,
      features: [
        createContextInstructionsFeature(),
        createToolApprovalFeature(),
        createEmojiReactionFeature(),
      ],
    });
    const full = composed.contextInstructions({
      connectedApps: true,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "full",
    })!;
    expect(full.split("<!-- LINGER_STATIC_PREFIX_END -->")[0]).toBe(
      baseline.split("<!-- LINGER_STATIC_PREFIX_END -->")[0],
    );
    expect(full).toContain(
      "Do not use teamhub message emoji; WeChat cannot display message emoji reactions.",
    );
  });
});
