// Long-session check of local speech: streams a WAV in real time, as 20 ms
// frames like the LiveKit track consumer, through LocalASRProvider with the
// real Silero detector into a running localmodels speech sidecar. Per window
// of audio it logs partial and final latency, CPU, RSS and the input backlog,
// and it fails when any of them drifts. See ../AGENTS.md for the inputs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import type { ASREvent } from "../../src/asr.js";
import {
  LocalASRProvider,
  type LocalASRTranscribeFn,
} from "../../src/local-asr.js";
import { SileroSpeechActivityDetector } from "../../src/voice-activity.js";

const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 320; // 20 ms

interface Reference {
  readonly durationMs: number;
  readonly utterances: readonly {
    startMs: number;
    endMs: number;
    text: string;
  }[];
}

interface WindowStats {
  readonly startMin: number;
  readonly endMin: number;
  partialLatencies: number[];
  finalLatencies: number[];
  maxBacklogMs: number;
  maxSendMs: number;
  nodeCpuMs: number;
  sidecarCpuMs: number;
  wallMs: number;
  nodeRssMb: number;
  sidecarRssMb: number;
  heapMb: number;
  finals: number;
  turns: number;
}

function env(name: string, fallback?: string): string {
  const value = process.env[name]?.trim() || fallback;
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

function readWav(path: string): Int16Array {
  const file = readFileSync(path);
  let offset = 12;
  while (offset + 8 <= file.length) {
    const id = file.toString("ascii", offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      const channels = file.readUInt16LE(offset + 10);
      const rate = file.readUInt32LE(offset + 12);
      const bits = file.readUInt16LE(offset + 22);
      if (channels !== 1 || rate !== SAMPLE_RATE || bits !== 16)
        throw new Error("The soak audio must be 16 kHz mono 16-bit PCM");
    }
    if (id === "data") {
      const data = file.subarray(offset + 8, offset + 8 + size);
      return new Int16Array(
        data.buffer.slice(data.byteOffset, data.byteOffset + data.length),
      );
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error(`${path} has no data chunk`);
}

function createTranscribe(
  url: string,
  token: string,
  useGpu: boolean,
): LocalASRTranscribeFn {
  const endpoint = `${url.replace(/\/+$/, "")}/v1/audio/transcriptions`;
  return async (input) => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(input.wav)], { type: "audio/wav" }),
      "audio.wav",
    );
    form.append("model", input.modelId || "default");
    form.append("response_format", "json");
    form.append("use_gpu", String(useGpu));
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
      signal: input.signal,
    });
    if (!response.ok)
      throw new Error(`The speech sidecar answered HTTP ${response.status}`);
    const payload = (await response.json()) as { text?: unknown };
    return { text: typeof payload.text === "string" ? payload.text : "" };
  };
}

// Linux only: CPU time (ms) and resident memory (MB) of a process tree.
function processTree(rootPid: number | undefined): {
  cpuMs: number;
  rssMb: number;
} {
  if (rootPid === undefined || process.platform !== "linux")
    return { cpuMs: 0, rssMb: 0 };
  const stats = new Map<number, { ppid: number; ticks: number }>();
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      stats.set(pid, {
        ppid: Number(fields[1]),
        ticks: Number(fields[11]) + Number(fields[12]),
      });
    } catch {
      // The process exited while the table was read.
    }
  }
  const tree = new Set([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, stat] of stats)
      if (!tree.has(pid) && tree.has(stat.ppid)) {
        tree.add(pid);
        grew = true;
      }
  }
  let ticks = 0;
  let rssKb = 0;
  for (const pid of tree) {
    ticks += stats.get(pid)?.ticks ?? 0;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      rssKb += Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
    } catch {
      // The process exited while the table was read.
    }
  }
  return { cpuMs: ticks * 10, rssMb: rssKb / 1024 };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

// Character error rate over letters and digits only, so punctuation, case and
// spacing do not count; number formatting (two vs 2) still does.
function normalize(text: string): string[] {
  return [...text.toLowerCase().normalize("NFKC")].filter((char) =>
    /[\p{L}\p{N}]/u.test(char),
  );
}

function characterErrorRate(reference: string, hypothesis: string): number {
  const ref = normalize(reference);
  const hyp = normalize(hypothesis);
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;
  let previous = Array.from({ length: hyp.length + 1 }, (_, index) => index);
  for (let i = 1; i <= ref.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= hyp.length; j += 1)
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1),
      );
    previous = current;
  }
  return previous[hyp.length]! / ref.length;
}

async function main(): Promise<void> {
  const audioPath = resolve(env("LOCAL_ASR_SOAK_AUDIO"));
  const referencePath = audioPath.replace(/\.wav$/, ".reference.json");
  const reference = JSON.parse(
    readFileSync(referencePath, "utf8"),
  ) as Reference;
  const url = env("LOCAL_ASR_SOAK_URL");
  const token = env("LOCAL_ASR_SOAK_TOKEN");
  const modelId = env("LOCAL_ASR_SOAK_MODEL");
  const useGpu = env("LOCAL_ASR_SOAK_GPU", "false") === "true";
  const mode =
    env("LOCAL_ASR_SOAK_MODE", "chat_dictation") === "hardware_control"
      ? "hardware_control"
      : "chat_dictation";
  const minutes = Number(env("LOCAL_ASR_SOAK_MINUTES", "10"));
  const speed = Number(env("LOCAL_ASR_SOAK_SPEED", "1"));
  const sidecarPid = process.env.LOCAL_ASR_SOAK_SIDECAR_PID
    ? Number(process.env.LOCAL_ASR_SOAK_SIDECAR_PID)
    : undefined;
  const label = env("LOCAL_ASR_SOAK_LABEL", `${modelId}-${mode}`);
  const outDir = resolve(
    env(
      "LOCAL_ASR_SOAK_OUT",
      join(process.cwd(), "../../.linger-runtime/local-asr-soak"),
    ),
  );
  mkdirSync(outDir, { recursive: true });

  const loop = readWav(audioPath);
  const loopMs = (loop.length / SAMPLE_RATE) * 1_000;
  const totalSamples = Math.round(minutes * 60 * SAMPLE_RATE);
  const totalFrames = Math.ceil(totalSamples / FRAME_SAMPLES);
  const windowMin = Number(
    env("LOCAL_ASR_SOAK_WINDOW_MIN", String(Math.max(1, minutes / 10))),
  );
  const windows: WindowStats[] = [];
  for (let start = 0; start < minutes - 1e-9; start += windowMin)
    windows.push({
      startMin: start,
      endMin: Math.min(minutes, start + windowMin),
      partialLatencies: [],
      finalLatencies: [],
      maxBacklogMs: 0,
      maxSendMs: 0,
      nodeCpuMs: 0,
      sidecarCpuMs: 0,
      wallMs: 0,
      nodeRssMb: 0,
      sidecarRssMb: 0,
      heapMb: 0,
      finals: 0,
      turns: 0,
    });
  const windowAt = (audioMs: number) =>
    windows[
      Math.min(windows.length - 1, Math.floor(audioMs / 60_000 / windowMin))
    ]!;
  // Wall-clock time at which each frame was handed to the stream.
  const fedAt = new Float64Array(totalFrames);
  const fedWallAt = (audioMs: number) =>
    fedAt[Math.max(0, Math.min(totalFrames - 1, Math.ceil(audioMs / 20) - 1))]!;

  const turnEndMs = process.env.LOCAL_ASR_SOAK_TURN_END_MS
    ? Number(process.env.LOCAL_ASR_SOAK_TURN_END_MS)
    : undefined;
  SileroSpeechActivityDetector.prewarm();
  const provider = new LocalASRProvider({
    mode,
    modelId,
    useGpu,
    transcribe: createTranscribe(url, token, useGpu),
    warmUp: true,
    ...(turnEndMs === undefined ? {} : { turnEndMs }),
  });
  const controller = new AbortController();
  const stream = await provider.open(controller.signal);
  await provider.engineSettled();

  const loopTexts: string[][] = [];
  let lastCommittedMs = 0;
  let progressBackwards = 0;
  const backwards: { kind: string; fromMs: number; toMs: number }[] = [];
  const events: ASREvent[] = [];
  const reading = (async () => {
    for await (const event of stream.events()) {
      const now = performance.now();
      const endMs = event.endOffsetMs ?? 0;
      if (event.kind === "partial")
        windowAt(endMs).partialLatencies.push(now - fedWallAt(endMs));
      if (event.kind === "final") {
        const window = windowAt(endMs);
        window.finalLatencies.push(now - fedWallAt(endMs));
        window.finals += 1;
        // By the middle of the final: a segment opens with its pre-roll, so
        // the first phrase of a loop starts just before the loop boundary.
        const loopIndex = Math.floor(
          ((event.startOffsetMs ?? 0) + endMs) / 2 / loopMs,
        );
        (loopTexts[loopIndex] ??= []).push(event.text ?? "");
      }
      if (event.kind === "utterance_end") windowAt(endMs).turns += 1;
      if (event.committedThroughMs !== undefined) {
        if (event.committedThroughMs < lastCommittedMs) {
          progressBackwards += 1;
          backwards.push({
            kind: event.kind,
            fromMs: lastCommittedMs,
            toMs: event.committedThroughMs,
          });
        }
        lastCommittedMs = Math.max(lastCommittedMs, event.committedThroughMs);
      }
      if (event.kind !== "partial") events.push(event);
    }
  })();

  const startWall = performance.now();
  let windowIndex = -1;
  let windowCpu = process.cpuUsage();
  let windowSidecar = processTree(sidecarPid);
  let windowWall = startWall;
  const closeWindow = (index: number) => {
    const window = windows[index]!;
    const cpu = process.cpuUsage(windowCpu);
    const sidecar = processTree(sidecarPid);
    const now = performance.now();
    window.nodeCpuMs = (cpu.user + cpu.system) / 1_000;
    window.sidecarCpuMs = sidecar.cpuMs - windowSidecar.cpuMs;
    window.wallMs = now - windowWall;
    window.nodeRssMb = process.memoryUsage().rss / 1024 / 1024;
    window.sidecarRssMb = sidecar.rssMb;
    window.heapMb = process.memoryUsage().heapUsed / 1024 / 1024;
    windowCpu = process.cpuUsage();
    windowSidecar = sidecar;
    windowWall = now;
  };

  for (let frame = 0; frame < totalFrames; frame += 1) {
    const audioMs = frame * 20;
    const index = Math.min(
      windows.length - 1,
      Math.floor(audioMs / 60_000 / windowMin),
    );
    if (index !== windowIndex) {
      if (windowIndex >= 0) closeWindow(windowIndex);
      windowIndex = index;
    }
    const scheduled = startWall + audioMs / speed;
    const wait = scheduled - performance.now();
    if (wait > 1) await new Promise((done) => setTimeout(done, wait));
    const backlog = performance.now() - scheduled;
    const window = windows[index]!;
    window.maxBacklogMs = Math.max(window.maxBacklogMs, backlog);
    const offset = (frame * FRAME_SAMPLES) % loop.length;
    const pcm = new Int16Array(FRAME_SAMPLES);
    const first = loop.subarray(offset, offset + FRAME_SAMPLES);
    pcm.set(first);
    if (first.length < FRAME_SAMPLES)
      pcm.set(loop.subarray(0, FRAME_SAMPLES - first.length), first.length);
    const before = performance.now();
    await stream.sendPCM(pcm);
    fedAt[frame] = performance.now();
    window.maxSendMs = Math.max(window.maxSendMs, fedAt[frame]! - before);
  }
  closeWindow(windowIndex);
  await stream.finish();
  await reading;
  await stream.close();

  const audioTotalMs = totalFrames * 20;
  const referenceText = reference.utterances.map((u) => u.text).join(" ");
  const fullLoops = Math.floor(audioTotalMs / loopMs);
  const loopCer = Array.from({ length: fullLoops }, (_, index) =>
    characterErrorRate(referenceText, (loopTexts[index] ?? []).join(" ")),
  );
  const loopChars = Array.from(
    { length: fullLoops },
    (_, index) => normalize((loopTexts[index] ?? []).join(" ")).length,
  );
  const rows = windows.map((window) => ({
    window: `${window.startMin.toFixed(0)}-${window.endMin.toFixed(0)} min`,
    partialP50Ms: Math.round(percentile(window.partialLatencies, 0.5)),
    partialP95Ms: Math.round(percentile(window.partialLatencies, 0.95)),
    finalP50Ms: Math.round(percentile(window.finalLatencies, 0.5)),
    finalP95Ms: Math.round(percentile(window.finalLatencies, 0.95)),
    maxBacklogMs: Math.round(Math.max(0, window.maxBacklogMs)),
    maxSendMs: Math.round(window.maxSendMs),
    nodeCpuPct: Math.round((window.nodeCpuMs / window.wallMs) * 1000) / 10,
    sidecarCpuPct:
      Math.round((window.sidecarCpuMs / window.wallMs) * 1000) / 10,
    nodeRssMb: Math.round(window.nodeRssMb),
    sidecarRssMb: Math.round(window.sidecarRssMb),
    heapMb: Math.round(window.heapMb),
    finals: window.finals,
    turns: window.turns,
  }));
  const first = rows[0]!;
  const last = rows.at(-1)!;
  const failures: string[] = [];
  if (last.maxBacklogMs > Math.max(1_000, first.maxBacklogMs + 500))
    failures.push(`input backlog grew to ${last.maxBacklogMs} ms`);
  if (
    last.partialP95Ms >
    Math.max(first.partialP95Ms * 2, first.partialP95Ms + 500)
  )
    failures.push(
      `partial p95 drifted from ${first.partialP95Ms} to ${last.partialP95Ms} ms`,
    );
  const rssFirst = first.nodeRssMb + first.sidecarRssMb;
  const rssLast = last.nodeRssMb + last.sidecarRssMb;
  if (rssLast > rssFirst + 150)
    failures.push(`RSS grew from ${rssFirst} to ${rssLast} MB`);
  if (loopCer.length > 1 && Math.max(...loopCer) - Math.min(...loopCer) > 0.05)
    failures.push(
      "transcript accuracy drifted between loops by more than 5 points",
    );
  if (progressBackwards > 0)
    failures.push(
      `committed coverage moved backwards ${progressBackwards} times`,
    );
  if (lastCommittedMs < audioTotalMs - 100)
    failures.push(`coverage ended at ${lastCommittedMs} of ${audioTotalMs} ms`);

  const summary = {
    label,
    modelId,
    useGpu,
    mode,
    speed,
    minutes,
    loopSeconds: Math.round(loopMs / 100) / 10,
    loops: fullLoops,
    loopCerPct: loopCer.map((value) => Math.round(value * 1000) / 10),
    loopChars,
    referenceTurnsPerLoop: reference.utterances.length,
    committedThroughMs: lastCommittedMs,
    backwards: backwards.slice(0, 20),
    windows: rows,
    failures,
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(
    join(outDir, `${label}-${stamp}.json`),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  // Transcripts stay private beside the summary; the console gets numbers only.
  writeFileSync(
    join(outDir, `${label}-${stamp}.transcript.json`),
    `${JSON.stringify({ loops: loopTexts, events }, null, 2)}\n`,
  );
  console.table(rows);
  console.log(
    JSON.stringify({
      label,
      loopCerPct: summary.loopCerPct,
      loopChars,
      failures,
    }),
  );
  if (failures.length > 0) process.exitCode = 1;
}

await main();
