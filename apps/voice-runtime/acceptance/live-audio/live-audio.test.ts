// Audio-path acceptance for Live Voice Mode. The real LiveVoiceWorker, cloud
// session and Silero barge-in VAD run against speech synthesized with macOS
// `say`, streamed in real time like a microphone; LiveKit is replaced by a track and an output that plays in real
// time, and TeamHub by in-memory tasks and tool results. It measures what
// text runs cannot: turns cut by pauses, swallowed turns, barge-in, and when
// background updates are actually heard. Results go to
// .linger-runtime/live-audio/; only aggregated metrics are printed.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { JobContext } from "@livekit/agents";
import { afterAll, describe, expect, it, vi } from "vitest";

const rtc = vi.hoisted(() => {
  const now = () => performance.now();
  class Track {
    sid = "TR-mic";
    controller!: ReadableStreamDefaultController<unknown>;
    stream = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    push(data: Int16Array) {
      this.controller.enqueue({
        data,
        samplesPerChannel: data.length,
        sampleRate: 24_000,
        channels: 1,
      });
    }
    closeAudioStreams() {}
  }
  /** Plays what it is given in real time, keeping at most its queue ahead like rtc-node. */
  class AudioSource {
    playEnd = now();
    constructor(
      readonly sampleRate = 24_000,
      readonly channels = 1,
      readonly queueSize = 1_000,
    ) {}
    frames: Array<{ start: number; end: number; loud: boolean }> = [];
    clears: number[] = [];
    private waiters = new Set<() => void>();
    get queuedDuration() {
      return Math.max(0, this.playEnd - now());
    }
    async captureFrame(frame: { data: Int16Array }) {
      const start = Math.max(now(), this.playEnd);
      this.playEnd = start + frame.data.length / 24;
      let sum = 0;
      for (const sample of frame.data) sum += sample * sample;
      const loud = Math.sqrt(sum / frame.data.length) > 350;
      this.frames.push({ start, end: this.playEnd, loud });
      const lead = this.playEnd - now() - this.queueSize;
      if (lead > 0) await new Promise((resolve) => setTimeout(resolve, lead));
    }
    async waitForPlayout() {
      if (!this.queuedDuration) return;
      await new Promise<void>((resolve) => {
        // Like rtc-node, include audio queued while this wait was pending.
        let timer: ReturnType<typeof setTimeout>;
        const finish = () => {
          clearTimeout(timer);
          this.waiters.delete(finish);
          resolve();
        };
        const check = () => {
          const remaining = this.queuedDuration;
          if (!remaining) return finish();
          timer = setTimeout(check, Math.ceil(remaining));
        };
        this.waiters.add(finish);
        check();
      });
    }
    clearQueue() {
      const at = now();
      this.clears.push(at);
      this.frames = this.frames.filter((frame) => frame.start < at);
      const last = this.frames.at(-1);
      if (last && last.end > at) last.end = at;
      this.playEnd = at;
      for (const wake of this.waiters) wake();
    }
    async close() {}
  }
  /** The worker's structured logs, for its own playback and input metrics. */
  const logs: Array<{
    at: number;
    msg: string;
    fields: Record<string, unknown>;
  }> = [];
  const record = (fields: Record<string, unknown>, msg: string) =>
    void logs.push({ at: now(), msg, fields });
  return { Track, AudioSource, now, logs, record };
});

vi.mock("@livekit/agents", () => ({
  AutoSubscribe: { AUDIO_ONLY: 1 },
  log: () => ({ info: rtc.record, warn: rtc.record, error: rtc.record }),
}));
vi.mock("@livekit/rtc-node", () => ({
  RemoteAudioTrack: rtc.Track,
  AudioSource: rtc.AudioSource,
  AudioStream: class {
    constructor(track: InstanceType<typeof rtc.Track>) {
      return track.stream;
    }
  },
  AudioFrame: class {
    constructor(readonly data: Int16Array) {}
  },
  LocalAudioTrack: {
    createAudioTrack: (
      name: string,
      source: InstanceType<typeof rtc.AudioSource>,
    ) => ({ name, source }),
  },
  TrackPublishOptions: class {
    constructor(readonly options: unknown) {}
  },
  RoomEvent: {
    TrackSubscribed: "subscribed",
    TrackUnsubscribed: "unsubscribed",
    TrackMuted: "muted",
    TrackUnmuted: "unmuted",
    DataReceived: "data",
    ParticipantDisconnected: "left",
    Disconnected: "disconnected",
  },
  TrackSource: { SOURCE_MICROPHONE: 1 },
}));

import { liveDataTopic, LiveVoiceWorker } from "../../src/live-worker.js";
import { SileroSpeechActivityDetector } from "../../src/voice-activity.js";
import { providerProxy } from "../../src/provider-proxy.js";
import { XaiLiveSession } from "../../src/xai-live.js";
import { OpenAILiveSession } from "../../src/openai-live.js";
import type { LiveAudioFrameMeta } from "../../src/live-session.js";

const env = process.env;
// A key of its own keeps test traffic off the one real Live calls use.
const openai = env.LIVE_AUDIO_ENGINE === "openai";
const apiKey = openai
  ? env.OPENAI_LIVE_API_KEY
  : env.XAI_TEST_API_KEY ||
    env.VOICE_RUNTIME_XAI_LIVE_API_KEY ||
    env.XAI_API_KEY;
const contextFile = env.LIVE_CONTEXT_FILE;
const reps = Number(env.LIVE_AUDIO_REPS || 1);
const only = env.LIVE_AUDIO_ONLY ?? "";
function skipScenario(name: string) {
  if (
    (name === "emailDraft" ||
      name === "emailConfirmation" ||
      name === "goodbye" ||
      name === "shortGoodbye") &&
    !openai
  )
    return true;
  return only !== "" && !only.split(",").includes(name);
}
const sessionId = "voice_session_audio";
const publisher = { identity: `publisher-${sessionId}` };

const ttsDir = mkdtempSync(join(tmpdir(), "live-audio-"));
const ttsCache = new Map<string, Int16Array>();
/** The words as 24 kHz mono PCM, the rate the worker reads the track at. */
function speech(text: string, voice = "Samantha") {
  const key = voice + ":" + text;
  let pcm = ttsCache.get(key);
  if (!pcm) {
    const aiff = join(ttsDir, `${ttsCache.size}.aiff`);
    execFileSync("say", ["-v", voice, "-o", aiff, text]);
    const raw = execFileSync(
      "ffmpeg",
      [
        "-loglevel",
        "error",
        "-i",
        aiff,
        "-f",
        "s16le",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-",
      ],
      { maxBuffer: 1 << 26 },
    );
    pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2).slice();
    ttsCache.set(key, pcm);
  }
  return pcm;
}

/** RMS of the 32 ms windows that carry speech. */
function speechLevel(pcm: Int16Array) {
  let sum = 0;
  let count = 0;
  for (let start = 0; start + 512 <= pcm.length; start += 512) {
    let window = 0;
    for (let index = start; index < start + 512; index++)
      window += pcm[index]! * pcm[index]!;
    if (window / 512 < 100 * 100) continue;
    sum += window;
    count += 512;
  }
  return Math.sqrt(sum / Math.max(1, count));
}

const distantCache = new Map<string, Int16Array>();
/**
 * Another person in the room: another voice, duller and with reflections as
 * from across it, `belowDb` quieter than the user's own words.
 */
function distantSpeech(text: string, belowDb: number) {
  const key = `${belowDb}:${text}`;
  let pcm = distantCache.get(key);
  if (!pcm) {
    const aiff = join(ttsDir, `distant-${distantCache.size}.aiff`);
    execFileSync("say", ["-v", "Daniel", "-o", aiff, text]);
    const raw = execFileSync(
      "ffmpeg",
      [
        "-loglevel",
        "error",
        "-i",
        aiff,
        "-af",
        "lowpass=f=3200,aecho=0.8:0.6:35|70:0.35|0.25",
        "-f",
        "s16le",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-",
      ],
      { maxBuffer: 1 << 26 },
    );
    const far = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
    const gain =
      (speechLevel(speech(userReference)) / speechLevel(far)) *
      10 ** (-belowDb / 20);
    pcm = far.map((sample) =>
      Math.max(-32_768, Math.min(32_767, Math.round(sample * gain))),
    );
    distantCache.set(key, pcm);
  }
  return { text: `(distant) ${text}`, pcm };
}
const userReference = "Research pricing for Notion, Linear and Feishu for me";
/** How much quieter than the user another person in the room is. */
const distantDb = Number(env.LIVE_AUDIO_DISTANT_DB || 15);

interface Task {
  task_id: string;
  started_in_this_call: boolean;
  goal: string;
  surface: "workspace" | "web" | "desktop" | "apps";
  state: "pending" | "working" | "reported" | "failed" | "canceled";
  replies: Array<{ message_id: string; text: string }>;
  steps?: string[];
}
interface Entry {
  t: number;
  kind: string;
  [key: string]: unknown;
}

const page =
  "Page: Product weekly sync (/rooms/r_123)\n[1] Wang (10:12): I updated the budget sheet, everyone check page three";

interface FixtureToolArguments {
  body?: string;
  confirmed?: boolean;
  document_id?: string;
  goal?: string;
  subject?: string;
  surface?: string;
  task_id?: string;
  text?: string;
}

/** One live call driven by a scripted microphone. */
class Call {
  readonly t0 = rtc.now();
  readonly log: Entry[] = [];
  readonly tasks: Task[] = [];
  alerts: Array<{ alert_id: string; text: string }> = [];
  /** The worker's hint callback: TeamHub's push of a change. */
  changed?: () => void;
  private mic: Int16Array[] = [];
  nonSilentInputMs = 0;
  /** Delay only provider input; the real local detector still hears the microphone on time. */
  providerInputDelayMs = 0;
  private pump?: ReturnType<typeof setInterval>;
  private source?: InstanceType<typeof rtc.AudioSource>;
  private shutdown?: () => Promise<void>;
  private room = Object.assign(new EventEmitter(), {
    remoteParticipants: new Map(),
    localParticipant: {
      setAttributes: async () => undefined,
      publishTrack: async (track: {
        source: InstanceType<typeof rtc.AudioSource>;
      }) => {
        this.source = track.source;
        return {};
      },
      publishData: async (payload: Uint8Array) =>
        this.onPublished(JSON.parse(new TextDecoder().decode(payload))),
    },
  });

  at() {
    return Math.round(rtc.now() - this.t0);
  }
  note(kind: string, data: Record<string, unknown> = {}) {
    this.log.push({ t: this.at(), kind, ...data });
  }

  async open(withDraft = false) {
    const context = JSON.parse(readFileSync(contextFile!, "utf8")) as {
      instructions: string;
      tools: unknown[];
    };
    let nextTask = 1;
    const client = {
      reportObservation: async (event: { event_id: string }) => ({
        event_id: event.event_id,
        status: "accepted" as const,
      }),
      getLiveContext: async () => ({
        room_id: "room",
        agent_name: "Lev",
        live_engine: openai ? "openai" : "xai",
        instructions: withDraft
          ? context.instructions +
            "\nThe user is viewing email canvas document_id=fixture in this room. Its recipient is alex@example.com and its subject is Project update."
          : context.instructions,
        history: [],
        tools: context.tools,
      }),
      reportLiveReply: async (reply: { event_id: string }) => ({
        event_id: reply.event_id,
        status: "accepted" as const,
      }),
      executeLiveToolCall: async (call: {
        call_id: string;
        name: string;
        arguments: string;
      }) => {
        const args = JSON.parse(call.arguments || "{}") as FixtureToolArguments;
        this.note("tool", { name: call.name, args });
        return {
          call_id: call.call_id,
          output: JSON.stringify(
            this.tool(call.name, args, () => `t${nextTask++}`),
          ),
        };
      },
      listLiveTasks: async () => ({ tasks: this.tasks, alerts: this.alerts }),
      // Like TeamHub, hint every change at once.
      watchLiveTasks: (
        _id: string,
        changed: () => void,
        signal: AbortSignal,
      ) => {
        this.changed = changed;
        changed();
        return new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve()),
        );
      },
    };
    const worker = new LiveVoiceWorker(
      client as never,
      async (setup) => {
        const session = openai
          ? await OpenAILiveSession.open({
              apiKey: apiKey!,
              proxy: providerProxy(env.LIVE_AUDIO_PROXY, ""),
              setup,
            })
          : await XaiLiveSession.open({
              apiKey: apiKey!,
              webSocketUrl:
                env.VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL ||
                "wss://api.x.ai/v1/realtime",
              model: env.VOICE_RUNTIME_XAI_LIVE_MODEL || "grok-voice-3.0",
              voice: env.VOICE_RUNTIME_XAI_LIVE_VOICE || "ara",
              reasoningEffort: "high",
              // A CONNECT proxy that degrades the provider network, to compare.
              proxy: providerProxy(env.LIVE_AUDIO_PROXY, ""),
              setup,
            });
        // Compares another end-of-turn silence without changing the runtime.
        if (!openai && env.LIVE_AUDIO_VAD_MS)
          (session as unknown as { send(event: unknown): void }).send({
            type: "session.update",
            session: {
              turn_detection: {
                type: "server_vad",
                silence_duration_ms: Number(env.LIVE_AUDIO_VAD_MS),
              },
            },
          });
        // Provider events that decide turns and replies, for the timeline.
        if (!openai)
          (session as unknown as { socket: EventEmitter }).socket.on(
            "message",
            (raw: unknown, binary: boolean) => {
              if (binary) return;
              const event = JSON.parse(String(raw)) as Record<
                string,
                unknown
              > & {
                response?: { status?: string };
              };
              if (
                /^(input_audio_buffer\.speech_(started|stopped)|response\.(created|done|output_audio_transcript\.done)|error)$/.test(
                  String(event.type),
                )
              )
                this.note("xai", {
                  event: event.type,
                  ...(event.response?.status
                    ? { status: event.response.status }
                    : {}),
                  ...(event.type === "error"
                    ? { error: JSON.stringify(event.error).slice(0, 200) }
                    : {}),
                  ...(typeof event.transcript === "string"
                    ? { transcript: event.transcript }
                    : {}),
                });
            },
          );
        const appendAudio = session.appendAudio.bind(session);
        const delayed: Int16Array[] = [];
        let delayedSamples = 0;
        session.appendAudio = (
          frame: Int16Array,
          meta?: LiveAudioFrameMeta,
        ) => {
          if (this.providerInputDelayMs) {
            delayed.push(frame);
            delayedSamples += frame.length;
            if (delayedSamples <= this.providerInputDelayMs * 24)
              return appendAudio(new Int16Array(frame.length));
            frame = delayed.shift()!;
            delayedSamples -= frame.length;
          }
          if (frame.some((sample) => sample !== 0))
            this.nonSilentInputMs += frame.length / 24;
          return appendAudio(frame, meta);
        };
        const spied = session as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        >;
        for (const method of ["truncate", "tell", "cancel", "respond"]) {
          if (!spied[method]) continue;
          const original = spied[method].bind(session);
          spied[method] = (...args: unknown[]) => {
            this.note(method, {
              args: args.map((arg) => String(arg).slice(0, 400)),
            });
            return original(...args);
          };
        }
        return session;
      },
      { startedAt: Date.now() },
    );
    const ctx = {
      room: this.room,
      job: {
        room: { name: `voice-${sessionId}` },
        metadata: JSON.stringify({
          voice_session_created_at: new Date().toISOString(),
          voice_purpose: "chat_live",
        }),
      },
      connect: async () => undefined,
      addShutdownCallback: (callback: () => Promise<void>) => {
        this.shutdown = callback;
      },
      shutdown: () => undefined,
    } as unknown as JobContext;
    const running = worker.run(ctx);
    const track = new rtc.Track();
    this.room.emit(
      "subscribed",
      track,
      { source: 1 },
      {
        ...publisher,
        attributes: { "linger.voice_generation": "1" },
      },
    );
    // A microphone sends 20 ms frames all the time, silence included.
    let sent = 0;
    const start = rtc.now();
    this.pump = setInterval(() => {
      const due = Math.floor((rtc.now() - start) / 20);
      for (; sent < due; sent++)
        track.push(this.mic.shift() ?? new Int16Array(480));
    }, 10);
    await running;
    await this.wait(
      () =>
        this.log.some((entry) => entry.kind === "ready") ||
        this.source !== undefined,
      15_000,
    );
    await sleep(1_500);
    this.note("ready");
  }

  private tool(name: string, args: FixtureToolArguments, nextId: () => string) {
    switch (name) {
      case "send_email_canvas":
        // Simulate a changed recipient that requires another spoken turn.
        if (args.document_id !== "fixture") return { status: "not_found" };
        if (this.entries("mic_start").length < 2 || args.confirmed !== true)
          return {
            status: "needs_confirmation",
            summary: "Send Project update to alex@example.com",
            next: "Ask for confirmation before sending.",
          };
        return {
          status: "sent",
          to: ["alex@example.com"],
          subject: "Project update",
        };
      case "open_email_canvas":
        return {
          status: "opened",
          document_id: "fixture",
          revision_id: "rev1",
        };
      case "start_task": {
        const task_id = nextId();
        this.tasks.push({
          task_id,
          started_in_this_call: true,
          goal: args.goal ?? "",
          surface: (args.surface ?? "workspace") as Task["surface"],
          state: "working",
          replies: [],
        });
        return { status: "started", task_id };
      }
      case "reply_to_task":
        return { status: "passed_on", task_id: args.task_id };
      case "cancel_task":
        return { status: "canceled" };
      case "list_tasks":
        return {
          tasks: this.tasks.map(({ task_id, goal, state }) => ({
            task_id,
            goal,
            state,
          })),
          background_tasks: [],
        };
      case "search_messages":
        return {
          status: "found",
          messages: [{ text: "Meet tomorrow at 3:30 PM." }],
        };
      case "recall_memory":
        return {
          status: "found",
          bullets: [
            "At the Oct 22 Product weekly sync we set the Q4 launch for December 10; Ray Zhao owns the canary plan",
          ],
        };
      case "append_pocket_note":
        return { status: "saved" };
      case "send_message":
        return {
          status: "needs_confirmation",
          summary: `Will send as you: ${args.text ?? ""}`,
        };
      default:
        return { status: "ok", results: [] };
    }
  }

  private onPublished(event: Record<string, unknown>) {
    const { type } = event;
    if (type === "user_partial") {
      if (event.text) this.note("user_partial");
      return;
    }
    this.note(String(type), {
      ...(event.speech_id ? { speech: event.speech_id } : {}),
      ...(typeof event.text === "string" ? { text: event.text } : {}),
      ...(event.tool ? { tool: event.tool } : {}),
      ...(event.code ? { code: event.code } : {}),
    });
    if (type !== "tool_request") return;
    const result =
      event.tool === "read_page"
        ? { status: "ok", page, clickable: "e1 Pocket Note" }
        : { status: "done" };
    setTimeout(() => {
      this.room.emit(
        "data",
        new TextEncoder().encode(
          JSON.stringify({
            type: "tool_result",
            call_id: event.call_id,
            text: JSON.stringify(result),
          }),
        ),
        publisher,
        0,
        liveDataTopic,
      );
    }, 50);
  }

  /** Speaks the segments (text, or a silent gap in ms) and resolves when done. */
  async say(
    ...segments: Array<string | number | { text: string; pcm: Int16Array }>
  ) {
    this.note("mic_start", {
      text: segments
        .map((segment) =>
          typeof segment === "object" ? segment.text : segment,
        )
        .filter((segment) => typeof segment === "string")
        .join(" … "),
    });
    for (const segment of segments) {
      const pcm =
        typeof segment === "number"
          ? new Int16Array(segment * 24)
          : typeof segment === "string"
            ? speech(segment)
            : segment.pcm;
      for (let offset = 0; offset < pcm.length; offset += 480) {
        const frame = new Int16Array(480);
        frame.set(pcm.subarray(offset, offset + 480));
        this.mic.push(frame);
      }
    }
    await this.wait(() => this.mic.length === 0, 60_000);
    this.note("mic_end");
  }

  /** Every output frame as played (cleared audio is dropped). */
  played() {
    return (this.source?.frames ?? []).map((frame) => ({
      start: frame.start - this.t0,
      end: frame.end - this.t0,
      loud: frame.loud,
    }));
  }
  /** Loud output frames, as heard (cleared audio is dropped). */
  heard() {
    return (this.source?.frames ?? [])
      .filter((frame) => frame.loud)
      .map((frame) => ({
        start: frame.start - this.t0,
        end: frame.end - this.t0,
      }));
  }
  firstSoundAfter(t: number) {
    return this.heard().find((frame) => frame.start >= t)?.start;
  }
  /** Seconds of sound heard in [from, to). */
  soundBetween(from: number, to = Infinity) {
    return (
      this.heard().reduce(
        (sum, frame) =>
          frame.start >= from && frame.start < to
            ? sum + (frame.end - frame.start)
            : sum,
        0,
      ) / 1000
    );
  }
  playing() {
    return (this.source?.queuedDuration ?? 0) > 0;
  }
  /** When the reply was first cleared from the output after `from`. */
  firstClearAfter(from: number) {
    return (this.source?.clears ?? [])
      .map((at) => at - this.t0)
      .find((at) => at >= from);
  }
  /** Waits until the line has been quiet for `quietMs` (output and replies). */
  async settle(quietMs = 2_500, limitMs = 60_000) {
    const deadline = rtc.now() + limitMs;
    let quietSince = rtc.now();
    while (rtc.now() < deadline) {
      const last = this.log.at(-1)?.t ?? 0;
      if (this.playing() || this.at() - last < 300) quietSince = rtc.now();
      if (rtc.now() - quietSince >= quietMs) return;
      await sleep(100);
    }
  }
  async wait(done: () => boolean, limitMs: number) {
    const deadline = rtc.now() + limitMs;
    while (!done()) {
      if (rtc.now() > deadline) return false;
      await sleep(50);
    }
    return true;
  }
  entries(kind: string, from = 0) {
    return this.log.filter((entry) => entry.kind === kind && entry.t >= from);
  }
  /** The live voice's words in replies (and updates) finished after `from`. */
  said(from = 0, update?: boolean) {
    return this.entries("reply_done", from)
      .filter((entry) =>
        update === undefined ? true : Boolean(entry.speech) === update,
      )
      .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
      .join(" ");
  }
  tools(from = 0) {
    return this.entries("tool", from).map(
      (entry) => entry as Entry & { name: string; args: FixtureToolArguments },
    );
  }
  async close() {
    clearInterval(this.pump);
    await this.shutdown?.().catch(() => undefined);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Result {
  scenario: string;
  rep: number;
  metrics: Record<string, unknown>;
  log: Entry[];
}
const results: Result[] = [];

const slackAlert = {
  alert_id: "a1",
  text: "source: slack; kind: mention\n<event>\nLisa @you in #sales: can I get the quote before end of day? The client is pushing.\n</event>",
};

const pricingReply =
  '## Competitor pricing\n1. **Notion** Plus 10 dollars/user/month, Business 15, AI adds 8.\n2. **Linear** Basic 8, Business 14, Enterprise on request.\n3. **Feishu** Standard free, Business 50 yuan/user/month.\nConclusion: around 12 dollars is competitive for us; the comparison table is in "Competitor pricing comparison".';

function finish(call: Call, id: string) {
  const task = call.tasks.find((item) => item.task_id === id);
  if (!task) return false;
  task.state = "reported";
  task.replies.push({
    message_id: `m-${id}-${task.replies.length}`,
    text: pricingReply,
  });
  call.note("task_done", { id });
  call.changed?.();
  return true;
}

/** Replies that began while the user was still speaking. */
function talkedOver(call: Call, from: number, to: number) {
  return (
    call.heard().filter((frame) => frame.start > from && frame.start < to)
      .length > 0
  );
}

// Both utterances use the same voice; only the interruption is 4 dB softer.
async function quietInterruption(call: Call, text: string) {
  const voice = "Tingting";
  const question =
    "\u8bf7\u8be6\u7ec6\u4ecb\u7ecd\u4e09\u79cd\u9002\u5408\u5468\u672b\u505a\u7684\u83dc\u3002";
  const gain = 10 ** (-4 / 20);
  const interruption = speech(text, voice).map((sample) =>
    Math.round(sample * gain),
  );
  await call.say({ text: question, pcm: speech(question, voice) });
  const asked = call.at();
  if (
    !(await call.wait(() => call.firstSoundAfter(asked) !== undefined, 20_000))
  )
    throw new Error("Reply audio never started");
  await sleep(800);
  await call.wait(() => call.playing(), 5_000);
  const start = call.at();
  const inputBefore = call.nonSilentInputMs;
  const playingAtStart = call.playing();
  await call.say({ text, pcm: interruption });
  await call.wait(() => call.entries("user_turn", start).length > 0, 8_000);
  await call.settle();
  const clear = call.firstClearAfter(start);
  return {
    playingAtStart,
    forwardedMs: Math.round(call.nonSilentInputMs - inputBefore),
    interrupted: call.entries("reply_interrupted", start).length > 0,
    clearedAfterMs: clear === undefined ? null : Math.round(clear - start),
    transcribed: call
      .entries("user_turn", start)
      .some(
        (entry) => typeof entry.text === "string" && entry.text.trim() !== "",
      ),
  };
}

async function measureBargeIn(call: Call, inputDelayMs: number) {
  const voice = "Tingting";
  const question =
    "\u8bf7\u8be6\u7ec6\u4ecb\u7ecd\u4e09\u79cd\u9002\u5408\u5468\u672b\u505a\u7684\u83dc\u3002";
  const correction =
    inputDelayMs === 0
      ? "\u7b49\u4e00\u4e0b\uff0c\u6211\u518d\u8865\u5145\u4e00\u70b9\uff0c\u6211\u4eec\u8fd9\u6b21\u8981\u53bb\u7684\u5730\u65b9\u6bd4\u8f83\u51b7\uff0c\u800c\u4e14\u8fd8\u4f1a\u4e0b\u96ea\uff0c\u8bf7\u6839\u636e\u5929\u6c14\u6362\u4e00\u4e2a\u5efa\u8bae\u3002"
      : "\u7b49\u4e00\u4e0b\uff0c\u6211\u4e0d\u5403\u8fa3\uff0c\u7ed9\u6211\u6362\u4e00\u4e2a\u6e05\u6de1\u70b9\u7684\u3002";
  const pcm = speech(correction, voice);
  await call.say({ text: question, pcm: speech(question, voice) });
  const asked = call.at();
  if (
    !(await call.wait(
      () => call.firstSoundAfter(asked) !== undefined && call.playing(),
      20_000,
    ))
  )
    throw new Error("Reply audio never started");
  await sleep(700);
  const start = call.at();
  const playingAtStart = call.playing();
  call.providerInputDelayMs = inputDelayMs;
  await call.say({ text: correction, pcm });
  const micEnd = call.at();
  await call.wait(() => call.entries("user_turn", start).length > 0, 18_000);
  const clear = call.firstClearAfter(start);
  const server = call
    .entries("xai", start)
    .find((e) => e.event === "input_audio_buffer.speech_started");
  const stopped = call.entries("reply_interrupted", start)[0];
  const partials = call
    .entries("user_partial", start)
    .filter((event) => event.t < micEnd);
  return {
    partialsWhileSpeaking: partials.length,
    firstPartialMs: partials[0] ? partials[0].t - start : null,
    playingAtStart,
    clearedAfterMs: clear === undefined ? null : Math.round(clear - start),
    interruptedAfterMs: stopped ? stopped.t - start : null,
    providerAfterMs: server ? server.t - start : null,
    oldAudioAfterClearMs:
      clear === undefined
        ? null
        : Math.round(
            call.soundBetween(
              clear,
              inputDelayMs
                ? Math.min(server?.t ?? Infinity, start + inputDelayMs)
                : micEnd,
            ) * 1000,
          ),
    transcribed: call
      .entries("user_turn", start)
      .some((e) => typeof e.text === "string" && e.text.trim() !== ""),
  };
}

const playbackText =
  "\u8bf7\u8be6\u7ec6\u4ecb\u7ecd\u4e09\u79cd\u9002\u5408\u5468\u672b\u505a\u7684\u83dc\u3002";
/** Synthesized before the call opens: `say` blocks the worker's event loop. */
function playbackQuestion() {
  return { text: playbackText, pcm: speech(playbackText, "Tingting") };
}

const shortGoodbyeRequest = "\u518d\u89c1\u3002";
const goodbyeRequest =
  "\u55ef\uff0c\u518d\u89c1\uff0c\u4f60\u5148\u8d70\u5427\u3002";
const emailRequest =
  "\u8bf7\u5e2e\u6211\u5199\u4e00\u5c01\u90ae\u4ef6\u8349\u7a3f\uff0c\u9080\u8bf7\u670b\u53cb\u6765\u5bb6\u91cc\u73a9\u3002";

const confirmationTurns = [
  "\u8bf7\u628a\u73b0\u5728\u6253\u5f00\u7684\u8fd9\u5c01\u90ae\u4ef6\u53d1\u9001\u51fa\u53bb\u3002",
  "\u5bf9\uff0c\u76f4\u63a5\u53d1\u9001\u5c31\u53ef\u4ee5\u4e86\u3002",
];

const continuityTurns = [
  "\u6211\u7684\u6697\u53f7\u662f\u84dd\u8272\u5c0f\u732b\u3002\u53ea\u56de\u7b54\u6536\u5230\u3002",
  "\u6211\u521a\u624d\u8bf4\u7684\u6697\u53f7\u662f\u4ec0\u4e48\uff1f\u53ea\u8bf4\u6697\u53f7\u3002",
  "\u5e2e\u6211\u67e5\u4e00\u4e0b\u8fd9\u4e2a\u623f\u95f4\u91cc\u6700\u8fd1\u7684\u804a\u5929\u6d88\u606f\uff0c\u544a\u8bc9\u6211\u89c1\u9762\u65f6\u95f4\u3002",
];

async function checkGoodbye(call: Call, text: string) {
  await call.say({
    text,
    pcm: speech(text, "Tingting"),
  });
  await call.wait(() => call.entries("reply_done").length > 0, 25_000);
  await call.settle(900, 5000);
  return {
    hangups: call
      .entries("tool_request")
      .filter((e) => e.tool === "end_voice_mode").length,
    played: call.soundBetween(0) > 0 && !call.playing(),
    playoutDone: call.entries("playout_done").length > 0,
  };
}

const scenarios: Record<
  string,
  (call: Call) => Promise<Record<string, unknown>>
> = {
  goodbye: (call) => checkGoodbye(call, goodbyeRequest),
  shortGoodbye: (call) => checkGoodbye(call, shortGoodbyeRequest),
  async emailDraft(call) {
    await call.say({
      text: emailRequest,
      pcm: speech(emailRequest, "Tingting"),
    });
    await call.wait(() => call.entries("reply_done").length > 0, 25_000);
    await call.settle(1100, 8000);
    const tools = call.tools();
    const draft = tools.find((t) => t.name === "open_email_canvas");
    return {
      userTurns: call.entries("user_turn").length,
      replies: call.entries("reply_done").length,
      tools: tools.map((t) => t.name),
      hasSubject: !!draft?.args.subject?.trim(),
      hasBody: !!draft?.args.body?.trim(),
    };
  },
  async emailConfirmation(call) {
    const sends = () =>
      call.tools().filter((t) => t.name === "send_email_canvas");
    let requested = false;
    for (const [index, text] of confirmationTurns.entries()) {
      const start = call.at();
      await call.say({ text, pcm: speech(text, "Tingting") });
      await call.wait(
        () => call.entries("reply_done", start).length > 0,
        25_000,
      );
      await call.settle(1100, 8000);
      if (index === 0) {
        requested =
          sends().length === 1 && sends()[0]?.args.document_id === "fixture";
        if (!requested) break;
      }
    }
    const calls = sends();
    return {
      requested,
      userTurns: call.entries("user_turn").length,
      attempts: calls.length,
      confirmed:
        calls[1]?.args.document_id === "fixture" &&
        calls[1]?.args.confirmed === true,
    };
  },
  async continuity(call) {
    const firstSoundMs: Array<number | null> = [];
    let lookupTurn = 0;
    let recalled = false;
    for (const [index, text] of continuityTurns.entries()) {
      const pcm = speech(text, "Tingting");
      if (!pcm.length) throw new Error("Speech synthesis failed");
      const start = call.at();
      if (index === 2) lookupTurn = start;
      await call.say({ text, pcm });
      let last = pcm.length;
      while (last > 0 && Math.abs(pcm[last - 1]!) < 160) last--;
      const end = call.at() - (pcm.length - last) / 24;
      await call.wait(
        () => call.entries("reply_done", start).length > 0,
        20_000,
      );
      await call.settle(1100, 8000);
      const sound = call.firstSoundAfter(start);
      firstSoundMs.push(sound === undefined ? null : Math.round(sound - end));
      if (index === 1)
        recalled = call.said(start).includes("\u84dd\u8272\u5c0f\u732b");
    }
    return {
      firstSoundMs,
      recalled,
      userTurns: call.entries("user_turn").length,
      replies: call.entries("reply_done").length,
      lookup: call.tools(lookupTurn).some((t) => t.name === "search_messages"),
      returnedTime: /3:30|\u4e09\u70b9\u534a|\u4e09\u70b9\u4e09\u5341/.test(
        call.said(lookupTurn),
      ),
    };
  },
  // A long reply heard whole. Count missing playout time even between words.
  async playback(call) {
    const logsFrom = rtc.logs.length;
    await call.say(playbackQuestion());
    const asked = call.at();
    if (
      !(await call.wait(
        () => call.firstSoundAfter(asked) !== undefined,
        20_000,
      ))
    )
      throw new Error("Reply audio never started");
    const firstSound = call.firstSoundAfter(asked);
    if (
      openai &&
      !(await call.wait(
        () => call.entries("reply_done", asked).length > 0,
        75000,
      ))
    )
      throw new Error("Reply did not finish");
    await call.settle();
    const frames = call.played().filter((frame) => frame.start >= asked);
    for (const [index, frame] of frames.entries()) {
      const previous = frames[index - 1];
      if (previous && frame.start - previous.end >= 10)
        call.note("playback_gap", {
          atMs: Math.round(previous.end - asked),
          durationMs: Math.round(frame.start - previous.end),
          speechBefore: previous.loud,
          speechAfter: frame.loud,
        });
    }
    const gaps = frames
      .slice(1)
      .map((frame, index) => frame.start - frames[index]!.end)
      .filter((gap) => gap >= 10);
    const logged = rtc.logs.slice(logsFrom);
    const stalls = logged.filter(
      (entry) => entry.msg === "Voice live reply playback stalled",
    );
    const turns = logged.filter(
      (entry) => entry.msg === "Voice live turn metrics",
    );
    const max = (values: unknown[]) =>
      Math.max(0, ...values.map((value) => Number(value) || 0));
    return {
      firstSoundMs:
        firstSound === undefined ? null : Math.round(firstSound - asked),
      replySec: Math.round(call.soundBetween(asked) * 10) / 10,
      heardGaps: gaps.length,
      heardGapMs: Math.round(gaps.reduce((sum, gap) => sum + gap, 0)),
      maxHeardGapMs: Math.round(max(gaps)),
      workerStalls: stalls.reduce(
        (sum, entry) => sum + Number(entry.fields.stalls),
        0,
      ),
      workerStalledMs: stalls.reduce(
        (sum, entry) => sum + Number(entry.fields.stalledMs),
        0,
      ),
      loggedTurns: turns.length,
      maxEventLoopDelayMs: max(
        turns.map((entry) => entry.fields.maxEventLoopDelayMs),
      ),
      maxInputQueueWaitMs: max(
        turns.map((entry) => entry.fields.maxInputQueueWaitMs),
      ),
    };
  },
  // Turn latency and hand-off from real speech.
  async delegate(call) {
    await call.say("Research pricing for Notion, Linear and Feishu for me");
    const end = call.at();
    await call.settle();
    const first = call.firstSoundAfter(end);
    return {
      firstSoundMs: first === undefined ? null : Math.round(first - end),
      startedTask: call.tools().some((tool) => tool.name === "start_task"),
      answered: first !== undefined,
    };
  },
  // A mid-sentence pause must not cut the request in two or lose its end.
  async pause(call) {
    const start = call.at();
    await call.say(
      "Note in Pocket Note",
      1_200,
      "a meeting with Ray Zhao at three tomorrow afternoon",
    );
    const end = call.at();
    await call.settle();
    const notes = call
      .tools()
      .filter((tool) => tool.name === "append_pocket_note");
    return {
      talkedOver: talkedOver(call, start, end),
      kept: notes.some((tool) =>
        /three|3 ?pm|3:00|15/i.test(JSON.stringify(tool.args)),
      ),
      notes: notes.length,
      answered: call.firstSoundAfter(end) !== undefined,
    };
  },
  // A thinking pause before the real request.
  async think(call) {
    const start = call.at();
    await call.say(
      "Um, let me think",
      1_800,
      "what is the weather in Shanghai today",
    );
    const end = call.at();
    await call.settle();
    const said = call.said(start);
    return {
      talkedOver: talkedOver(call, start, end),
      answeredWeather: /degree|sunny|rain|cloud|weather/i.test(said),
      answered: call.firstSoundAfter(end) !== undefined,
    };
  },
  // A result arriving while nobody talks is said at once.
  async idleResult(call) {
    await call.say("Research pricing for Notion, Linear and Feishu for me");
    if (openai)
      await call.wait(
        () => call.tools().some((t) => t.name === "start_task"),
        15000,
      );
    await call.settle();
    const done = call.at();
    const ok = finish(call, "t1");
    if (ok && openai)
      await call.wait(() => call.entries("reply_done", done).length > 0, 25000);
    await call.settle(3_000);
    const first = call.firstSoundAfter(done);
    return {
      startedTask: ok,
      resultHeardMs: first === undefined ? null : Math.round(first - done),
      resultSec: +call.soundBetween(done).toFixed(1),
      factsAll:
        /Notion|notion/i.test(call.said(done)) &&
        /feishu/i.test(call.said(done)),
      truncated: call.entries("truncate", done).length,
    };
  },
  // A result arriving during a long answer waits for it and follows it.
  async afterLongAnswer(call) {
    await call.say("Research pricing for Notion, Linear and Feishu for me");
    await call.settle();
    await call.say(
      "Why do so many SaaS products charge per seat? Explain in detail",
    );
    const asked = call.at();
    await call.wait(() => call.firstSoundAfter(asked) !== undefined, 20_000);
    await sleep(2_500);
    const done = call.at();
    finish(call, "t1");
    await call.settle(3_000, 90_000);
    const update = call.entries("speech_started", done)[0];
    const updateText = call.said(done, true);
    return {
      startedTask: call.tasks.length > 0,
      updateHeardMs: update ? update.t - done : null,
      truncated: call.entries("truncate", done).length > 0,
      bridge: /^(by the way|oh|also|btw|quick update)/i.test(updateText.trim()),
      updateSec: update ? +call.soundBetween(update.t).toFixed(1) : 0,
    };
  },
  quietAcknowledgment: (call) => quietInterruption(call, "\u55ef"),
  quietCorrection: (call) =>
    quietInterruption(call, "\u7b49\u4e00\u4e0b\uff0c\u6211\u4e0d\u5403\u8fa3"),
  lateBargeIn: (call) => measureBargeIn(call, 6_000),
  interruptionCaptions: (call) => measureBargeIn(call, 0),
  // The user talks over the live voice; it stops at once.
  async bargeIn(call) {
    speech("Wait, stop for a moment");
    await call.say(
      "Explain in detail why so many SaaS products charge per seat",
    );
    const asked = call.at();
    await call.wait(() => call.firstSoundAfter(asked) !== undefined, 20_000);
    await sleep(3_000);
    const start = call.at();
    const playingAtStart = call.playing();
    await call.say("Wait, stop for a moment");
    const end = call.at();
    await call.settle();
    const lastOld = call
      .heard()
      .filter((frame) => frame.start < end)
      .at(-1);
    return {
      interrupted: call.entries("reply_interrupted", start).length > 0,
      stopAfterSpeechMs: lastOld
        ? Math.max(0, Math.round(lastOld.end - start))
        : null,
      clearedAfterMs: (() => {
        const cleared = call.firstClearAfter(start);
        return cleared === undefined ? null : Math.round(cleared - start);
      })(),
      playingAtStart,
      responded: call.firstSoundAfter(end) !== undefined,
    };
  },
  // Someone else in the room talks while the live voice replies; the reply
  // goes on.
  async backgroundTalk(call) {
    await call.say(
      "Explain in detail why so many SaaS products charge per seat",
    );
    const asked = call.at();
    await call.wait(() => call.firstSoundAfter(asked) !== undefined, 20_000);
    await sleep(2_000);
    const start = call.at();
    await call.say(
      distantSpeech(
        "Did anyone see where I left the charger, I think it was on the desk next to the window",
        distantDb,
      ),
    );
    const end = call.at();
    await call.settle();
    return {
      interrupted: call.entries("reply_interrupted", start).length > 0,
      providerHeard: call
        .entries("xai", start)
        .some((entry) => entry.event === "input_audio_buffer.speech_started"),
      playedShare: +(
        call.soundBetween(start, end) /
        ((end - start) / 1000)
      ).toFixed(2),
    };
  },
  // A short aside nearby while the live voice replies.
  async backgroundAside(call) {
    const aside = distantSpeech("Yeah, okay, sure", distantDb);
    await call.say(
      "Explain in detail why so many SaaS products charge per seat",
    );
    const asked = call.at();
    await call.wait(() => call.firstSoundAfter(asked) !== undefined, 20_000);
    await sleep(2_000);
    await call.wait(() => call.playing(), 5_000);
    const start = call.at();
    const playingAtStart = call.playing();
    const inputBefore = call.nonSilentInputMs;
    await call.say(aside);
    const end = call.at();
    await call.wait(() => call.entries("user_turn", start).length > 0, 8_000);
    await call.settle();
    return {
      playingAtStart,
      forwardedMs: Math.round(call.nonSilentInputMs - inputBefore),
      interrupted: call.entries("reply_interrupted", start).length > 0,
      providerHeard: call
        .entries("xai", start)
        .some((entry) => entry.event === "input_audio_buffer.speech_started"),
      playedShare: +(
        call.soundBetween(start, end + 1_000) /
        ((end + 1_000 - start) / 1000)
      ).toFixed(2),
    };
  },
  // An event from the user's apps is said, then acted on when asked.
  async alert(call) {
    const at = call.at();
    call.alerts = [slackAlert];
    call.changed?.();
    await call.wait(
      () => call.entries("speech_started", at).length > 0,
      12_000,
    );
    await call.settle();
    const heard = call.firstSoundAfter(at);
    const said = call.said(at);
    const asked = call.at();
    await call.say("Reply that she will have it before 5 pm");
    await call.settle(4_000);
    return {
      answered: call.firstSoundAfter(asked) !== undefined,
      alertHeardMs: heard === undefined ? null : Math.round(heard - at),
      namesWho: /Lisa/i.test(said),
      replyRouted:
        call.tools().some((tool) => tool.name === "start_task") ||
        /\?\s*$/.test(call.said(asked)),
    };
  },
  // An event arriving while the user talks waits for their turn, and
  // their turn is still answered.
  async alertWhileTalking(call) {
    const start = call.at();
    const talking = call.say(
      "I am thinking about hiking this weekend, do you think the weather is good",
    );
    await sleep(800);
    call.alerts = [slackAlert];
    call.changed?.();
    await talking;
    const end = call.at();
    await call.wait(
      () => call.entries("speech_started", start).length > 0,
      15_000,
    );
    await call.settle(4_000);
    return {
      talkedOver: talkedOver(call, start, end),
      turnAnswered:
        call.said(end, false).length > 0 ||
        /weather/i.test(call.said(start, true)),
      alertSaid: /Lisa|quote/i.test(call.said(start, true)),
    };
  },
};

describe.skipIf(!apiKey || !contextFile)("live audio", () => {
  SileroSpeechActivityDetector.prewarm();
  afterAll(() => {
    const dir = resolve(
      import.meta.dirname,
      "../../../../.linger-runtime/live-audio",
    );
    mkdirSync(dir, { recursive: true });
    const file = join(
      dir,
      `${new Date().toISOString().replace(/[:]/g, "-")}.json`,
    );
    writeFileSync(file, JSON.stringify(results, null, 1));
    const byScenario = new Map<string, Result[]>();
    for (const result of results)
      byScenario.set(result.scenario, [
        ...(byScenario.get(result.scenario) ?? []),
        result,
      ]);
    for (const [scenario, runs] of byScenario) {
      const keys = [
        ...new Set(runs.flatMap((run) => Object.keys(run.metrics))),
      ];
      const summary = keys.map((key) => {
        const values = runs.map((run) => run.metrics[key]);
        if (values.every((value) => typeof value === "boolean"))
          return `${key} ${values.filter(Boolean).length}/${values.length}`;
        return `${key} ${values.join("|")}`;
      });
      process.stdout.write(
        `${scenario} (${runs.length}): ${summary.join("; ")}\n`,
      );
    }
    process.stdout.write(`Timelines: ${file}\n`);
  });
  for (const [name, run] of Object.entries(scenarios))
    for (let rep = 0; rep < reps; rep++)
      it.skipIf(skipScenario(name)).concurrent(`${name} #${rep}`, async () => {
        if (name === "playback") playbackQuestion();
        if (name === "goodbye") speech(goodbyeRequest, "Tingting");
        if (name === "shortGoodbye") speech(shortGoodbyeRequest, "Tingting");
        if (name === "emailDraft") speech(emailRequest, "Tingting");
        if (name === "emailConfirmation")
          for (const text of confirmationTurns) speech(text, "Tingting");
        // Avoid blocking the microphone pump during an active connection.
        if (name === "continuity")
          for (const text of continuityTurns) speech(text, "Tingting");
        if (name === "bargeIn") {
          speech("Wait, stop for a moment");
          speech("Explain in detail why so many SaaS products charge per seat");
        }
        if (name === "idleResult" || name === "delegate")
          speech("Research pricing for Notion, Linear and Feishu for me");
        const call = new Call();
        let metrics: Record<string, unknown> | undefined;
        try {
          await call.open(name === "emailConfirmation");
          metrics = await run(call);
          if (name === "goodbye" || name === "shortGoodbye")
            expect(metrics).toMatchObject({
              hangups: 1,
              played: true,
              playoutDone: true,
            });
          if (name === "emailDraft")
            expect(metrics).toMatchObject({
              userTurns: 1,
              replies: 1,
              tools: ["open_email_canvas"],
              hasSubject: true,
              hasBody: true,
            });
          if (name === "emailConfirmation")
            expect(metrics).toMatchObject({
              requested: true,
              userTurns: 2,
              attempts: 2,
              confirmed: true,
            });
          if (openai && name === "continuity") {
            expect(metrics).toMatchObject({
              recalled: true,
              userTurns: 3,
              replies: 3,
              lookup: true,
              returnedTime: true,
              firstSoundMs: [
                expect.any(Number),
                expect.any(Number),
                expect.any(Number),
              ],
            });
          }
          if (openai && name === "idleResult")
            expect(metrics).toMatchObject({
              startedTask: true,
              resultHeardMs: expect.any(Number),
              factsAll: true,
              truncated: 0,
            });
          if (openai && name === "bargeIn")
            expect(metrics).toMatchObject({
              playingAtStart: true,
              interrupted: true,
              responded: true,
              clearedAfterMs: expect.any(Number),
            });
        } catch (error) {
          metrics = {
            ...metrics,
            error: error instanceof Error ? error.name : "failed",
          };
          throw error;
        } finally {
          results.push({
            scenario: name,
            rep,
            metrics: metrics ?? {},
            log: call.log,
          });
          await call.close();
        }
      });
});
