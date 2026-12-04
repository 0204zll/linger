import { describe, expect, it } from "vitest";

import { downloadSourceMessage } from "./download-source-label";
import { localModelsMessages as m } from "./local-models.messages";

describe("downloadSourceMessage", () => {
  it("names the kit download sources the settings page shows", () => {
    expect(downloadSourceMessage("modelscope")).toBe(
      m.downloadSourceModelscope,
    );
    expect(downloadSourceMessage("huggingface")).toBe(
      m.downloadSourceHuggingface,
    );
    expect(downloadSourceMessage("custom")).toBe(m.downloadSourceCustom);
    expect(downloadSourceMessage("cache")).toBeUndefined();
    expect(downloadSourceMessage(undefined)).toBeUndefined();
  });
});
