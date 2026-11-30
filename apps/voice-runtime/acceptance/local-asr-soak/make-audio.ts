// Synthesizes a soak script into one 16 kHz mono WAV with macOS `say`, and
// writes beside it the timing and text of every utterance for scoring.
//
//   node acceptance/local-asr-soak/make-audio.ts <script.json> <out-dir>
//
// Runs on any Mac with Node 23.6 or newer; the output is copied to the host
// that runs the soak. The voices are macOS built-ins with locale-free names.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

interface Utterance {
  readonly voice: string;
  readonly text: string;
  readonly gapAfterMs: number;
}

interface SoakScript {
  readonly sampleRate: number;
  readonly utterances: readonly Utterance[];
}

function readPcm16(path: string): Buffer {
  const file = readFileSync(path);
  if (file.toString("ascii", 0, 4) !== "RIFF")
    throw new Error(`${path} is not a WAV file`);
  let offset = 12;
  while (offset + 8 <= file.length) {
    const id = file.toString("ascii", offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    if (id === "data") return file.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  throw new Error(`${path} has no data chunk`);
}

function wav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const [scriptPath, outDir] = process.argv.slice(2);
if (!scriptPath || !outDir)
  throw new Error("usage: make-audio.ts <script.json> <out-dir>");
const script = JSON.parse(readFileSync(scriptPath, "utf8")) as SoakScript;
const name = basename(scriptPath, ".json");
const work = mkdtempSync(join(tmpdir(), "local-asr-soak-"));
const parts: Buffer[] = [];
const reference: { startMs: number; endMs: number; text: string }[] = [];
let samples = 0;
try {
  script.utterances.forEach((utterance, index) => {
    const clip = join(work, `${index}.wav`);
    execFileSync("say", [
      "-v",
      utterance.voice,
      "-o",
      clip,
      `--data-format=LEI16@${script.sampleRate}`,
      utterance.text,
    ]);
    const pcm = readPcm16(clip);
    const startMs = (samples / script.sampleRate) * 1_000;
    parts.push(pcm);
    samples += pcm.length / 2;
    reference.push({
      startMs: Math.round(startMs),
      endMs: Math.round((samples / script.sampleRate) * 1_000),
      text: utterance.text,
    });
    const gapSamples = Math.round(
      (utterance.gapAfterMs / 1_000) * script.sampleRate,
    );
    parts.push(Buffer.alloc(gapSamples * 2));
    samples += gapSamples;
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
writeFileSync(
  join(outDir, `${name}.wav`),
  wav(Buffer.concat(parts), script.sampleRate),
);
writeFileSync(
  join(outDir, `${name}.reference.json`),
  `${JSON.stringify({ durationMs: Math.round((samples / script.sampleRate) * 1_000), utterances: reference }, null, 2)}\n`,
);
process.stdout.write(
  `${name}: ${script.utterances.length} utterances, ${(samples / script.sampleRate).toFixed(1)} s\n`,
);
