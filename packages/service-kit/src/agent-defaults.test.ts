import { describe, expect, it } from "vitest";

import { chooseLocalAgentPlacement } from "./agent-defaults.js";

const model = (id: string, extra: object = {}) => ({
  id,
  allowed_reasoning_effort: ["low", "high"],
  ...extra,
});
const computer = (id: string, status: string, extra: object = {}) => ({
  computer_id: id,
  status,
  runtimes: [
    { type: "codex", status: "not_installed", models: [] },
    {
      type: "claude",
      status: "ready",
      models: [model("a"), model("b", { is_default: true })],
    },
  ],
  workspace_grants: [{ grant_id: `${id}-grant` }],
  ...extra,
});

describe("chooseLocalAgentPlacement", () => {
  it("picks the first online computer, a ready Runtime and its default model", () => {
    const placement = chooseLocalAgentPlacement([
      computer("old", "online", { upgrade_required: true }),
      computer("off", "offline"),
      computer("on", "online"),
    ]);
    expect(
      placement.computers.map(
        (item: { computer_id: string }) => item.computer_id,
      ),
    ).toEqual(["off", "on"]);
    expect(placement.computer?.computer_id).toBe("on");
    expect(placement.runtime?.type).toBe("claude");
    expect(placement.model?.id).toBe("b");
    expect(placement.effort).toBe("low");
    expect(placement.grantId).toBe("on-grant");
  });

  it("keeps what the user picked and only allowed efforts", () => {
    const placement = chooseLocalAgentPlacement(
      [computer("on", "online"), computer("desk", "offline")],
      {
        preferredComputerId: "desk",
        modelId: "a",
        effort: "high",
      },
    );
    expect(placement.computer?.computer_id).toBe("desk");
    expect(placement.model?.id).toBe("a");
    expect(placement.effort).toBe("high");
    expect(
      chooseLocalAgentPlacement([computer("on", "online")], {
        effort: "max",
      }).effort,
    ).toBe("low");
  });

  it("offers no models without a workspace grant", () => {
    const placement = chooseLocalAgentPlacement([
      computer("on", "online", { workspace_grants: [] }),
    ]);
    expect(placement.models).toEqual([]);
    expect(placement.model).toBeUndefined();
  });
});
