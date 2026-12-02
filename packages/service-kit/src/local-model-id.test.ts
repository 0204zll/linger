import { describe, expect, it } from "vitest";

import {
  LOCAL_MODEL_ID_PATTERN,
  MAX_LOCAL_MODEL_ID_LENGTH,
  isLocalModelId,
} from "./local-model-id.js";

describe("local-model-id", () => {
  it("accepts colon-qualified, mixed-case, and colon-less model identifiers up to 160 chars", () => {
    for (const valid of [
      "a",
      "A",
      "0",
      "inkling-2-mini:UD-Q4_K_M",
      "Qwen3-4B:Q4_K_M",
      "qwen3.6-35b-a3b:UD-IQ4_XS",
      "sensevoice-small",
      "Kokoro-v1.1-zh",
      "qwen3-tts-0.6b-customvoice",
      "a".repeat(MAX_LOCAL_MODEL_ID_LENGTH),
    ]) {
      expect(isLocalModelId(valid)).toBe(true);
      expect(LOCAL_MODEL_ID_PATTERN.test(valid)).toBe(true);
    }
  });

  it("rejects empty, flag-like, path-like, whitespace, non-string, and overlong identifiers", () => {
    for (const invalid of [
      "",
      "-flag",
      "--llm",
      "--base-dir:x",
      ".hidden",
      "../x:y",
      ":Q4_K_M",
      "_underscore",
      "model/path",
      "model\\path",
      "model with space",
      "model\nnewline",
      "model;rm",
      "a".repeat(MAX_LOCAL_MODEL_ID_LENGTH + 1),
      `a:${"b".repeat(MAX_LOCAL_MODEL_ID_LENGTH)}`,
      null,
      undefined,
      42,
      { id: "qwen3-4b:Q4_K_M" },
    ]) {
      expect(isLocalModelId(invalid)).toBe(false);
    }
  });
});
