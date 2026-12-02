import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import { formatSpeechSize } from "./voice-speech-copy";

describe("formatSpeechSize", () => {
  it("floors small byte counts at 1 KB and formats normal KB, MB, and GB sizes", () => {
    expect(formatSpeechSize(0, translate)).toBe("1 KB");
    expect(formatSpeechSize(500, translate)).toBe("1 KB");
    expect(formatSpeechSize(1023 * 1024, translate)).toBe("1,023 KB");
    expect(formatSpeechSize(1023 * 1024 ** 2, translate)).toBe("1,023 MB");
    expect(formatSpeechSize(1.5 * 1024 ** 3, translate)).toBe("1.5 GB");
  });

  it("promotes to the next unit when rounding carries up to 1024", () => {
    expect(formatSpeechSize(1023.5 * 1024, translate)).toBe("1 MB");
    expect(formatSpeechSize(1024 * 1024 - 1, translate)).toBe("1 MB");
    expect(formatSpeechSize(1023.5 * 1024 ** 2, translate)).toBe("1.0 GB");
    expect(formatSpeechSize(1024 ** 3 - 1, translate)).toBe("1.0 GB");
  });
});
