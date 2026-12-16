import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CascadedTtsPlayer } from "../../src/cascaded-live-tts.js";
import { encodePcm16Wav } from "../../src/local-asr.js";
import {
  createLocalTtsStreamer,
  DICTATION_TTS_TARGET_SAMPLE_RATE as rate,
} from "../../src/local-tts.js";
import { cases, stressCases } from "./cases.js";

const modelId = "moss-tts-nano-100m";
const [voice = "Xiaoyu", filter] = process.argv.slice(2);
const fixtures = !filter
  ? Object.entries(cases)
  : filter === "stress"
    ? Object.entries(stressCases)
    : Object.entries({ ...cases, ...stressCases }).filter(
        ([id]) => id === filter,
      );
if (!fixtures.length) throw new Error("Unknown MOSS scenario");
const asrDir = process.env.MOSS_ASR_DIR;
const speaker = process.env.MOSS_SPEAKER_MODEL;
if (
  !asrDir ||
  !speaker ||
  !existsSync(speaker) ||
  !existsSync(join(asrDir, "model.int8.onnx")) ||
  !existsSync(join(asrDir, "tokens.txt"))
) {
  throw new Error(
    "Set MOSS_ASR_DIR and MOSS_SPEAKER_MODEL to local scoring models",
  );
}
const url = new URL(process.env.MOSS_TTS_URL || "http://invalid");
const token = process.env.MOSS_TTS_TOKEN;
if (
  !token ||
  url.protocol !== "http:" ||
  !["127.0.0.1", "[::1]"].includes(url.hostname)
) {
  throw new Error(
    "Set MOSS_TTS_URL to a loopback sidecar and provide MOSS_TTS_TOKEN",
  );
}

// Replace just the relay hop. The production client still performs streaming
// resampling, tempo adjustment, cancellation and tail flushing.
const stream = createLocalTtsStreamer(
  {
    url: url.origin,
    token,
    tenantId: "local",
    ownerActorId: "local",
    computerId: "local",
  },
  {
    fetchImpl: async (_, init) => {
      if (typeof init?.body !== "string") throw new Error("Expected JSON");
      const { input, voice, speed, context_id, model_id } = JSON.parse(
        init.body,
      );
      const response = await fetch(new URL("/v1/audio/speech", url), {
        ...init,
        redirect: "error",
        body: JSON.stringify({
          input,
          voice,
          speed,
          context_id,
          model: model_id,
          stream: true,
          response_format: "pcm",
        }),
      });
      if (
        response.ok &&
        (response.headers.get("x-tts-model") !== modelId ||
          !response.headers.has("x-audio-sample-rate"))
      ) {
        await response.body?.cancel();
        throw new Error("Unexpected speech model or sample rate");
      }
      return response;
    },
  },
);

async function run(id: string, reference: string, out: string) {
  const frames: Buffer[] = [];
  const starts: number[] = [];
  const contexts = new Set<string>();
  let samples = 0,
    calls = 0,
    errors = 0,
    speed: number | undefined;
  let firstMs: number | undefined;
  let availableUntil = 0,
    maxGapMs = 0;
  const player = new CascadedTtsPlayer("acceptance", randomUUID(), {
    modelId,
    voice,
    speed: 1,
    useGpu: false,
    synthesize: async () => {
      throw new Error("MOSS streaming required");
    },
    synthesizeStream(input) {
      calls++;
      speed = input.speed;
      if (input.contextId) contexts.add(input.contextId);
      return stream(input);
    },
  });
  const chunker = player.createClauseChunker();
  const pendingClauses = [
    ...Array.from(reference).flatMap((c) => chunker.push(c)),
    ...chunker.flush(),
  ];
  const expectedClauses = pendingClauses.length;
  const state = player.createTurnState({
    turnId: randomUUID(),
    update: false,
    basePlaybackOffsetMs: 0,
    spokenLedger: [],
  });
  const signal = AbortSignal.timeout(120_000);
  const start = performance.now();
  await player.consumeClauses({
    turnState: state,
    pendingClauses,
    signal,
    isActive: () => true,
    isLlmFinished: () => true,
    waitForClause: async () => {},
    onProviderError: () => {
      errors++;
    },
    onAudioStarted: () => {},
    onTextDelta: () => {
      starts.push(samples);
    },
    onAudioDelta: (pcm) => {
      const elapsed = performance.now() - start;
      if (firstMs === undefined) firstMs = Math.round(elapsed);
      else maxGapMs = Math.max(maxGapMs, elapsed - availableUntil);
      availableUntil =
        Math.max(availableUntil, elapsed) + (1000 * pcm.length) / rate;
      frames.push(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      samples += pcm.length;
    },
  });
  const elapsedMs = Math.round(performance.now() - start);
  const audioMs = Math.round((samples * 1000) / rate);
  const result = {
    id,
    modelId,
    voice,
    speed,
    reference,
    starts,
    calls,
    contexts: contexts.size,
    completed: state.spokenLedger.length,
    incomplete:
      state.incomplete ||
      signal.aborted ||
      !samples ||
      errors > 0 ||
      state.spokenLedger.length !== expectedClauses,
    errors,
    firstMs,
    elapsedMs,
    audioMs,
    maxGapMs: Math.round(maxGapMs),
    rtf: audioMs ? Number((elapsedMs / audioMs).toFixed(3)) : null,
  };
  const pcm = Buffer.concat(frames);
  writeFileSync(
    join(out, id + ".wav"),
    encodePcm16Wav(new Int16Array(pcm.buffer, pcm.byteOffset, samples), rate),
  );
  writeFileSync(join(out, id + ".json"), JSON.stringify(result, null, 2));
  console.log(id, {
    calls,
    audioMs,
    elapsedMs,
    firstMs,
    rtf: result.rtf,
    incomplete: result.incomplete,
  });
}

const root = fileURLToPath(
  new URL("../../../../.linger-runtime/moss-tts/", import.meta.url),
);
mkdirSync(root, { recursive: true, mode: 0o700 });
const out = mkdtempSync(join(root, "run-"));
console.log("Evidence", out);
for (const [id, reference] of fixtures) await run(id, reference, out);
const score = spawnSync(
  process.env.MOSS_EVAL_PYTHON || "python3",
  [fileURLToPath(new URL("./score.py", import.meta.url)), out],
  { stdio: "inherit" },
);
if (score.error) throw score.error;
process.exitCode = score.status ?? 1;
