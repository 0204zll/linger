import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { staticTtsPreviewUrl } from "./voice-tts-preview-samples";

const PREVIEW_ROOT = path.resolve(
  import.meta.dirname,
  "../../../public/voice-previews",
);

describe("staticTtsPreviewUrl", () => {
  it("resolves every bundled MP3 preview on disk and includes the 5 steady English MOSS voices", () => {
    for (const voice of ["Claire", "Caro", "Stuart", "Bill", "Peter"]) {
      expect(staticTtsPreviewUrl("moss-tts-nano-100m", voice)).toBe(
        `/voice-previews/moss-tts-nano-100m/${voice}.mp3`,
      );
    }

    const modelDirs = readdirSync(PREVIEW_ROOT).filter((entry) =>
      statSync(path.join(PREVIEW_ROOT, entry)).isDirectory(),
    );
    expect(modelDirs.length).toBeGreaterThan(0);

    for (const modelId of modelDirs) {
      const files = readdirSync(path.join(PREVIEW_ROOT, modelId)).filter(
        (name) => name.endsWith(".mp3"),
      );
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const voiceId = file.slice(0, -".mp3".length);
        const fullPath = path.join(PREVIEW_ROOT, modelId, file);
        expect(statSync(fullPath).size).toBeGreaterThan(1024);
        expect(staticTtsPreviewUrl(modelId, voiceId)).toBe(
          `/voice-previews/${encodeURIComponent(modelId)}/${encodeURIComponent(voiceId)}.mp3`,
        );
      }
    }
  });

  it("returns undefined for retired or unknown voices", () => {
    expect(staticTtsPreviewUrl("moss-tts-nano-100m", "Junhao")).toBeUndefined();
    expect(
      staticTtsPreviewUrl("kokoro-v1.0-int8", "zf_xiaobei"),
    ).toBeUndefined();
    expect(staticTtsPreviewUrl(undefined, "Claire")).toBeUndefined();
  });
});
