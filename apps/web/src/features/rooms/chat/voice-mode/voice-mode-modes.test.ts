import { describe, expect, it } from "vitest";

import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import { voiceModeAvailable, voiceModes } from "./voice-mode-modes";

it("selects GPT-Live alone or by preference, respecting a local source", () => {
  const key = { source: "stored", can_save: true } as const;
  const policy = makePolicy({
    openai_key: key,
    live_supported: true,
    speech_provider: "cloud",
  });
  expect(voiceModes(policy).liveEngine).toBe("openai");
  const both = { ...policy, xai_key: key };
  expect(voiceModes(both).liveEngine).toBe("xai");
  expect(voiceModes(both, undefined, "openai").liveEngine).toBe("openai");
  expect(
    voiceModes({ ...both, speech_provider: "local" }, undefined, "openai")
      .liveEngine,
  ).toBe("cascaded");
});

function makePolicy(
  overrides: Partial<TeamHubVoiceMediaPolicy> = {},
): TeamHubVoiceMediaPolicy {
  return {
    voice_media_supported: true,
    live_supported: false,
    cascaded_live_supported: true,
    ...overrides,
  };
}

describe("voiceModes", () => {
  it("runs cascaded Live when xAI Live has no key", () => {
    expect(voiceModes(makePolicy())).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
  });

  it("uses xAI Live for Cloud and cascaded Live for Local without any browser flag", () => {
    const cloudPolicy = makePolicy({
      active_speech_provider: "cloud",
      cascaded_live_supported: true,
      live_supported: true,
      speech_provider: "cloud",
    });
    expect(voiceModes(cloudPolicy)).toEqual({
      dictation: true,
      live: true,
    });

    // Even if an older server left live_supported true alongside local source,
    // local source never routes to Cloud xAI Live.
    const localSavedPolicy = makePolicy({
      active_speech_provider: "none",
      cascaded_live_supported: true,
      live_supported: true,
      speech_provider: "local",
    });
    expect(voiceModes(localSavedPolicy)).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });

    const localActivePolicy = makePolicy({
      active_speech_provider: "local",
      cascaded_live_supported: true,
      live_supported: true,
      speech_provider: "auto",
    });
    expect(voiceModes(localActivePolicy)).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
  });

  it("offers dictation alone when no Live engine is available", () => {
    const policy = makePolicy({
      cascaded_live_supported: false,
      live_supported: true,
      speech_provider: "local",
    });
    expect(voiceModes(policy)).toEqual({
      dictation: true,
      live: false,
    });
    expect(
      voiceModeAvailable(
        makePolicy({
          cascaded_live_supported: false,
          voice_media_supported: false,
        }),
      ),
    ).toBe(false);
  });

  it("blocks Cloud xAI Live when an older TeamHub policy omits speech_provider but voice-settings is local", () => {
    const legacyPolicy: TeamHubVoiceMediaPolicy = {
      active_speech_provider: "none",
      live_supported: true,
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: false,
      voice_available: true,
      voice_media_supported: false,
    };
    expect(voiceModes(legacyPolicy, "local")).toEqual({
      dictation: false,
      live: false,
    });
    expect(voiceModeAvailable(legacyPolicy, "local")).toBe(false);
  });
});
