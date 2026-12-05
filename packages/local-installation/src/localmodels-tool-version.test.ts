import { describe, expect, it } from "vitest";
import {
  localmodelsToolVersion,
  validateToolSource,
} from "./localmodels-tool.js";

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
    expect(localmodelsToolVersion(tool)).toBe("0.1.0.dev111");
  });

  it("allows omitting version and falls back to URL parsing", () => {
    const tool = validateToolSource(validBaseSource);
    expect(tool.version).toBeUndefined();
    expect(localmodelsToolVersion(tool)).toBe("0.1.0.dev111");

    expect(
      localmodelsToolVersion({
        url: "https://registry.npmjs.org/@simplexai/localmodels-linux-x64/-/localmodels-linux-x64-0.1.0-dev.111.tgz",
      }),
    ).toBe("0.1.0-dev.111");

    expect(
      localmodelsToolVersion({
        url: "https://releases.heylinger.com/custom/kit.tgz",
      }),
    ).toBeUndefined();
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
