import { describe, expect, it } from "vitest";

import { buildClaudeModelCallArgs } from "../scripts/claude-model-call.js";

describe("buildClaudeModelCallArgs", () => {
  it("defaults omitted effort to low and disables thinking for none effort", () => {
    const defaultArgs = buildClaudeModelCallArgs({
      model: "claude-sonnet",
      mode: "text",
    });
    expect(defaultArgs).toContain("--effort");
    expect(defaultArgs[defaultArgs.indexOf("--effort") + 1]).toBe("low");
    expect(defaultArgs).not.toContain("--thinking");

    const noneArgs = buildClaudeModelCallArgs({
      model: "claude-haiku",
      mode: "structured",
      effort: "none",
      outputSchema: { type: "object" },
    });
    expect(noneArgs).toContain("--thinking");
    expect(noneArgs[noneArgs.indexOf("--thinking") + 1]).toBe("disabled");
    expect(noneArgs).not.toContain("--effort");
    expect(noneArgs).toContain("--json-schema");
  });
});
