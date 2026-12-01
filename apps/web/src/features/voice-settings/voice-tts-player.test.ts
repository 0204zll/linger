import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createVoiceTtsPlayer,
  splitTtsTextChunks,
  stripMarkdownForTts,
} from "./voice-tts-player";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("voice-tts-player", () => {
  it("strips Markdown formatting for natural speech synthesis", () => {
    const input = [
      "## Summary",
      "- Check **bold** and `inlineCode`",
      "Read [the guide](https://example.com).",
      "```ts",
      "const hidden = 42;",
      "```",
    ].join("\n");

    expect(stripMarkdownForTts(input)).toBe(
      "Summary Check bold and inlineCode Read the guide.",
    );
  });

  it("splits long text on sentence boundaries under the max chunk size", () => {
    const text =
      "First sentence is concise. Second sentence carries more detail. Third sentence finishes the thought.";
    const chunks = splitTtsTextChunks(text, 64);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(64);
    }
    expect(chunks.join(" ")).toBe(text);
  });

  it("speaks chunks through window.speechSynthesis and cancels cleanly on stop", async () => {
    const spoken: string[] = [];
    const cancel = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      cancel,
      getVoices: () => [
        { lang: "en-US", name: "Alex", voiceURI: "com.apple.voice.alex" },
      ],
      speak: vi.fn((utterance: { onend?: () => void; text: string }) => {
        spoken.push(utterance.text);
        queueMicrotask(() => utterance.onend?.());
      }),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        lang = "";
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        rate = 1;
        text: string;
        voice: unknown = null;
        volume = 1;
        constructor(text: string) {
          this.text = text;
        }
      },
    );

    const player = createVoiceTtsPlayer();
    const states: string[] = [];
    await player.play({
      engine: "system",
      onProgress: (state) => states.push(state.status),
      speed: 1.2,
      text: "Hello from Linger.",
      voice: "com.apple.voice.alex",
      volume: 75,
    });

    expect(spoken).toEqual(["Hello from Linger."]);
    expect(states).toEqual(["playing", "idle"]);
    player.stop();
    expect(cancel).toHaveBeenCalled();
  });
});
