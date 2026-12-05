import { describe, expect, it } from "vitest";
import { validateToolSource } from "./localmodels-tool.js";

const validBaseSource = {
  url: "https://releases.heylinger.com/cli/localmodels/0.1.0.dev111/darwin-arm64.tgz",
  sha256: "a".repeat(64),
  bytes: 123456,
  sourceCommit: "b".repeat(40),
  manifestSha256: "c".repeat(64),
};

describe("localmodelsTool optional version field", () => {
  it("preserves a valid optional version on validateToolSource", () => {
    const tool = validateToolSource({
      ...validBaseSource,
      version: "0.1.0.dev111",
    });
    expect(tool.version).toBe("0.1.0.dev111");
  });

  it("allows omitting version for legacy distribution manifests", () => {
    const tool = validateToolSource(validBaseSource);
    expect(tool.version).toBeUndefined();
  });

  it("rejects malformed version values in validateToolSource", () => {
    for (const bad of [
      "",
      " 0.1.0 ",
      "../0.1.0",
      "0.1.0/dev",
      123,
      "a".repeat(65),
    ]) {
      expect(() =>
        validateToolSource({
          ...validBaseSource,
          version: bad,
        }),
      ).toThrow(/version is invalid/i);
    }
  });
});
