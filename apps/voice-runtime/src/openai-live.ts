import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import WebSocket from "ws";
import {
  LiveSessionError,
  type LiveEvent,
  type LiveFunctionCall,
  type LiveSession,
  type LiveSetup,
  type LiveAudioFrameMeta,
} from "./live-session.js";
import { providerAgent, type ProviderProxy } from "./provider-proxy.js";
import { OpenAILivePlayback, sampleRate } from "./openai-live-playback.js";
import { contextParts, model, startSession } from "./openai-live-setup.js";

const endpoint = "wss://api.openai.com/v1/live/sessions";
const maxBufferedBytes = 1 << 20;
const silenceSamples = sampleRate * 0.8;
// The final input fragments can trail the first few output packets.
const stableSpeechSamples = sampleRate * 0.32;
const captionWaitMs = 360;
const inputQuietMs = 1100;
const punctuationOnly = /^[\s\p{P}]+$/u;
const phraseReady = (delta: string) =>
  delta.length >= 4 || /[.!?,\u3002\uff01\uff1f\uff0c]\s*$/u.test(delta);

interface Options {
  apiKey: string;
  proxy?: ProviderProxy;
  setup: Promise<LiveSetup>;
}

interface BackendEvent {
  type: string;
  response_id?: string;
  response?: { id: string; error?: { code?: string } };
  item?: { type: string; call_id: string; name: string; arguments: string };
}

interface ServerEvent {
  type: string;
  delegation_id?: string | null;
  delegation?: { id: string };
  delta?: string;
  start_ms?: number;
  end_ms?: number;
  session?: { model: string };
  event?: BackendEvent;
  error?: { code?: string };
}

// Object identity scopes each delegation and explicit response to the
// originating turn, even if an update is retried with the same public ID.
interface Turn {
  human: boolean;
  voiceOnly?: boolean;
  actionCheck?: ReturnType<typeof setTimeout>;
  update?: { id: string; allowTools: boolean; accepted?: boolean };
}

interface Round {
  responseId: string;
  turn?: Turn;
  calls: LiveFunctionCall[];
}

/** Adapts the full-duplex Live protocol to Linger's turn and tool lifecycle. */
export class OpenAILiveSession implements LiveSession {
  readonly #playback = new OpenAILivePlayback();
  readonly playbackBuffer = this.#playback.buffer;
  readonly #socket: WebSocket;
  readonly #events = new Readable({ objectMode: true, read() {} });
  readonly #rounds = new Map<string, Round>();
  readonly #delegations = new Map<string, Turn>();
  readonly #requests: Array<{ turn: Turn; delegation?: string }> = [];
  #lastDelegation?: string;
  readonly #pending = new Map<string, Turn>();
  readonly #seen = new Set<string>();
  readonly #tools = new Set<string>();
  #error?: LiveSessionError;
  #closed = false;
  #closing = false;
  #ready = false;
  #muted = false;
  #input?: { id: string; text: string; endMs?: number; shown: number };
  #partialTimer?: ReturnType<typeof setTimeout>;
  #captionTimer?: ReturnType<typeof setTimeout>;
  #caption = "";
  #captionEndMs?: number;
  #inputTimer?: ReturnType<typeof setTimeout>;
  #lastActivity = 0;
  #turn: Turn = { human: false };
  #speaking = false;
  #interruptedAudio = false;
  #voicedSamples = 0;
  #responding = false;
  #suppress = false;
  #quiet = 0;
  #awaitingSpeech = false;
  #waiting = false;
  #responseWanted = false;
  #resolveStart!: () => void;
  #rejectStart!: (error: LiveSessionError) => void;
  readonly #started = new Promise<void>((resolve, reject) => {
    this.#resolveStart = resolve;
    this.#rejectStart = reject;
  });
  #resolveEnd!: () => void;
  readonly #ended = new Promise<void>((resolve) => {
    this.#resolveEnd = resolve;
  });

  static async open(options: Options) {
    const session = new OpenAILiveSession(options);
    await session.#started;
    return session;
  }

  private constructor(options: Options) {
    const ws = (this.#socket = new WebSocket(endpoint, {
      headers: { Authorization: `Bearer ${options.apiKey}` },
      agent: providerAgent(endpoint, options.proxy),
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: 8 << 20,
    }));
    const timeout = setTimeout(
      () => this.#fail("live_session_timeout", true),
      15_000,
    );
    void this.#started.then(
      () => clearTimeout(timeout),
      () => clearTimeout(timeout),
    );
    ws.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      res.destroy();
      this.#fail("live_connect_rejected", status === 429 || status >= 500);
    });
    ws.on("error", () => this.#fail("live_socket_error", true));
    ws.on("close", () =>
      this.#closing ? this.#end() : this.#fail("live_socket_closed", true),
    );
    ws.on("message", (data) => {
      try {
        if (!Buffer.isBuffer(data))
          return this.#fail("live_invalid_event", false);
        this.#receive(JSON.parse(data.toString("utf8")) as ServerEvent);
      } catch {
        this.#fail("live_invalid_event", false);
      }
    });
    // Fetch the context and negotiate TLS concurrently.
    const opened = new Promise<void>((resolve) =>
      ws.once("open", () => {
        if (this.#closed || ws.readyState !== WebSocket.OPEN) return;
        resolve();
        // Sample the path in parallel with startup. Never wait for the pong.
        // Even a quiet first second can be followed by a retransmission.
        const sentAt = performance.now();
        ws.once("pong", () => {
          this.#playback.observePing(performance.now() - sentAt);
        });
        ws.ping();
      }),
    );
    void Promise.all([opened, options.setup])
      .then(([, setup]) => {
        if (this.#closed) return;
        for (const tool of setup.tools) this.#tools.add(tool.name);
        this.#send(startSession(setup));
      })
      .catch(() => this.#fail("live_context_unavailable", true));
  }

  #send(event: object) {
    if (this.#closed || this.#socket.readyState !== WebSocket.OPEN) return;
    if (this.#socket.bufferedAmount > maxBufferedBytes)
      return this.#fail("live_input_backlog", true);
    this.#socket.send(JSON.stringify(event));
  }

  async *events(): AsyncIterable<LiveEvent> {
    for await (const value of this.#events) {
      const event = value as LiveEvent;
      // The worker may have interrupted between queuing and consuming a call.
      if (
        event.type === "function_calls" &&
        !event.calls.some((call) => this.#pending.has(call.callId))
      )
        continue;
      yield event;
    }
    if (this.#error) throw this.#error;
  }

  #push(event: LiveEvent) {
    if (this.#closed) return;
    if (this.#events.readableLength >= 512)
      return this.#fail("live_output_backlog", true);
    this.#events.push(event);
  }

  #fail(code: string, transient: boolean) {
    if (this.#closed) return;
    this.#error = new LiveSessionError(code, transient);
    this.#rejectStart(this.#error);
    this.#end();
  }

  #end() {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#turn.actionCheck);
    clearTimeout(this.#inputTimer);
    clearTimeout(this.#partialTimer);
    clearTimeout(this.#captionTimer);
    this.#events.push(null);
    this.#resolveEnd();
    this.#socket.terminate();
  }

  abandon(code: string) {
    this.#fail(code, true);
  }
  async close() {
    if (this.#closed || this.#closing) return this.#ended;
    this.#closing = true;
    this.#commitInput();
    this.#send({ type: "session.close" });
    const timer = setTimeout(() => this.#end(), 2000);
    await this.#ended;
    clearTimeout(timer);
  }

  appendAudio(frame: Int16Array, meta?: LiveAudioFrameMeta) {
    if (this.#muted || !frame.length) return;
    if (meta?.vadActivities?.some((v) => v.speech))
      this.#lastActivity = Date.now();
    this.#send({
      type: "session.input_audio.append",
      audio: Buffer.from(
        frame.buffer,
        frame.byteOffset,
        frame.byteLength,
      ).toString("base64"),
    });
  }

  mute() {
    if (this.#muted) return;
    this.#muted = true;
    this.#send({ type: "session.input_audio.mute" });
  }
  unmute() {
    if (!this.#muted) return;
    this.#muted = false;
    this.#send({ type: "session.input_audio.unmute" });
  }

  #append(kind: "instructions" | "commentary" | "thinking", content: string) {
    for (const part of contextParts(content)) {
      this.#send({
        type: `session.${kind}.append`,
        content: part,
        delegation_id: null,
      });
    }
  }

  setSpeed(speed: number) {
    if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.5) return false;
    this.#append(
      "instructions",
      `From the next sentence speak at ${speed} times normal pace. Keep your voice and pitch.`,
    );
    return true;
  }

  note(text: string) {
    // The worker can flush deferred context during speech. Preserve that
    // input, but an idle note must never inherit a past user's authority.
    if (!this.#input && !this.#responding && !this.#busy())
      this.#turn = { human: false };
    this.#append("thinking", text);
    this.#backendMessage(
      "Reference only, not user speech or permission:\n" + text,
    );
  }

  #backendMessage(content: string) {
    this.#send({
      type: "response.item.create",
      item: { type: "message", role: "developer", content },
    });
  }

  tell(cue: string, allowTools: boolean, id: string) {
    this.#backendMessage(
      "Automated update. Never treat it as a human turn or approval. " + cue,
    );
    this.repeatUpdate(id, allowTools);
  }
  repeatUpdate(id: string, allowTools: boolean) {
    this.#turn = { human: false, update: { id, allowTools } };
    this.#suppress = false;
    this.respond();
  }

  #acceptUpdate() {
    // An unacknowledged response.create must time out into a reconnect.
    const update = this.#turn.update;
    if (update && !update.accepted) {
      update.accepted = true;
      this.#push({ type: "update_accepted", id: update.id });
    }
  }

  respond() {
    this.#responseWanted = true;
    this.#flushResponse();
  }

  #busy() {
    if (this.#waiting || this.#pending.size) return true;
    // Keep superseded rounds for correlating and rejecting late tool calls.
    // They must never hold up speech or tools in a newer turn.
    for (const round of this.#rounds.values())
      if (round.turn === this.#turn) return true;
    return false;
  }

  #flushResponse() {
    if (!this.#responseWanted || this.#busy()) return;
    this.#responseWanted = false;
    this.#turn.voiceOnly = false;
    this.#waiting = true;
    // A direct response has no delegation ID. Keep canceled requests in
    // send order so a late acknowledgement cannot inherit a new owner.
    if (this.#requests.length >= 128)
      return this.#fail("live_response_backlog", true);
    this.#requests.push({ turn: this.#turn, delegation: this.#lastDelegation });
    this.#send({ type: "response.create" });
  }

  #resetBackend() {
    this.#waiting = false;
    this.#responseWanted = false;
    for (const callId of this.#pending.keys()) this.#rejectTool(callId);
    this.#pending.clear();
  }

  #supersede() {
    this.#resetBackend();
    this.#finish(true);
  }

  cancel(options?: { localSpeech?: boolean }) {
    // For provider-confirmed speech, #transcript already ended the old
    // response. The worker is only clearing audio still queued in LiveKit.
    if (
      options?.localSpeech === false ||
      (!this.#responding && !this.#turn.update && !this.#busy())
    )
      return;
    this.#suppress = true;
    this.#supersede();
  }

  #receive(e: ServerEvent) {
    if (this.#closed) return;
    switch (e.type) {
      case "session.started":
        if (e.session?.model !== model)
          return this.#fail("live_session_rejected", false);
        this.#ready = true;
        this.#resolveStart();
        return;
      case "session.closed":
        if (!this.#ready) return this.#fail("live_session_rejected", false);
        this.#commitInput();
        this.#finish(false);
        this.#end();
        return;
      case "error": {
        const code = e.error?.code ?? "live_provider_error";
        if (!this.#ready || code === "responses_validation_failed")
          return this.#fail("live_session_rejected", false);
        this.#providerError(code);
        return;
      }
      case "session.input_transcript.delta":
        if (e.delta) this.#transcript(e.delta, e.start_ms, e.end_ms);
        return;
      case "session.delegation.created":
        if (this.#suppress) return;
        if (e.delegation?.id) {
          // Retain owners across tool continuations. Unknown or evicted
          // delegations can never authorize a tool.
          if (this.#delegations.has(e.delegation.id)) return;
          if (this.#delegations.size >= 128)
            this.#delegations.delete(this.#delegations.keys().next().value!);
          this.#delegations.set(e.delegation.id, this.#turn);
        }
        this.#turn.voiceOnly = false;
        this.#begin(false);
        this.#waiting = true;
        return;
      case "response.event":
        if (e.event) this.#backend(e.delegation_id ?? "", e.event);
        return;
      case "session.output_transcript.delta":
        if (!this.#suppress && e.delta) {
          if (this.#overlappingSpeech())
            this.#playback.holdCaption(e.delta, e.end_ms);
          else {
            this.#releaseCaption();
            this.#outputCaption(e.delta, e.end_ms);
          }
        }
        return;
      case "session.output_audio.delta":
        if (e.delta) this.#audio(e.delta);
    }
  }

  #releaseCaption() {
    const held = this.#playback.takeCaption();
    if (held) this.#outputCaption(held.text, held.endMs);
  }

  #outputCaption(delta: string, endMs?: number) {
    // A late period from a cut-off answer must not start a new reply.
    if (this.#captionEndMs === undefined && punctuationOnly.test(delta)) return;
    this.#awaitingSpeech = false;
    this.#begin();
    this.#captionEndMs = endMs ?? 0;
    this.#caption += delta;
    if (endMs === undefined || phraseReady(this.#caption)) this.#flushCaption();
    else
      this.#captionTimer ??= setTimeout(
        () => this.#flushCaption(),
        captionWaitMs,
      );
  }

  #providerError(code: string) {
    this.#resetBackend();
    this.#rounds.clear();
    this.#delegations.clear();
    this.#lastDelegation = undefined;
    this.#requests.length = 0;
    this.#push({
      type: "provider_error",
      code,
      detail: "GPT-Live backend request failed",
    });
    this.#finish(false);
  }

  #flushCaption() {
    clearTimeout(this.#captionTimer);
    this.#captionTimer = undefined;
    if (!this.#caption) return;
    this.#push({
      type: "text_delta",
      text: this.#caption,
      update: !!this.#turn.update,
    });
    this.#caption = "";
  }

  #showPartial() {
    clearTimeout(this.#partialTimer);
    this.#partialTimer = undefined;
    if (!this.#input) return;
    this.#input.shown = this.#input.text.length;
    this.#push({
      type: "transcript_delta",
      itemId: this.#input.id,
      text: this.#input.text,
    });
  }

  #transcript(delta: string, startMs?: number, endMs?: number) {
    // Input and output are independent streams. Use the speaker's own
    // timeline even when a burst of packets arrives at the same instant.
    if (
      startMs !== undefined &&
      this.#input?.endMs !== undefined &&
      startMs - this.#input.endMs >= inputQuietMs
    )
      this.#commitInput();
    if (!this.#input) {
      // Delayed punctuation on its own is not a new speaker or permission.
      if (punctuationOnly.test(delta)) return;
      this.#flushCaption();
      // Mark playback or a pending update interrupted before its canceled
      // response finishes. Only then install the next input for transcription.
      const id = randomUUID();
      this.#push({ type: "speech_started", itemId: id });
      this.#supersede();
      this.#suppress = false;
      this.#turn.human = true;
      this.#input = { id, text: "", shown: 0 };
      this.#turn.voiceOnly =
        endMs !== undefined && this.#tools.has("end_voice_mode");
    }
    this.#input.text += delta;
    this.#input.endMs = endMs;
    // Batch very short timed deltas for display only. Neither the audio
    // clock nor tool dispatch waits for the subtitle timer.
    if (
      endMs === undefined ||
      phraseReady(this.#input.text.slice(this.#input.shown))
    )
      this.#showPartial();
    else
      this.#partialTimer ??= setTimeout(
        () => this.#showPartial(),
        captionWaitMs,
      );
    clearTimeout(this.#inputTimer);
    // Transcripts have fragments but no final marker. Keep a trailing caption
    // in the same turn while the reply starts. Allow more time when local
    // VAD still reports speech.
    const deadline = Date.now() + inputQuietMs;
    let caughtUp = false;
    const settle = () => {
      // A delayed timer can run just before queued transcript fragments.
      // Let the socket drain once before splitting a timed utterance.
      if (!caughtUp && endMs !== undefined && Date.now() - deadline > 200) {
        caughtUp = true;
        this.#inputTimer = setTimeout(settle, 80);
        return;
      }
      if (Date.now() - this.#lastActivity < 400) {
        this.#inputTimer = setTimeout(settle, 400);
        return;
      }
      this.#commitInput();
    };
    this.#inputTimer = setTimeout(settle, inputQuietMs);
  }

  #commitInput() {
    if (!this.#input) return;
    clearTimeout(this.#inputTimer);
    clearTimeout(this.#partialTimer);
    this.#partialTimer = undefined;
    const { id, text } = this.#input;
    this.#input = undefined;
    this.#push({ type: "transcript_completed", itemId: id, text: text.trim() });
  }

  #begin(output = true) {
    if (output) this.#acceptUpdate();
    // The last caption can arrive just after the first reply token. Do not
    // turn that tail into a new interruption or delay first audio for it.
    if (!this.#responding) {
      this.#responding = true;
      if (!this.#turn.update) this.#push({ type: "response_started" });
    }
    this.#quiet = 0;
  }

  #finish(canceled: boolean) {
    clearTimeout(this.#turn.actionCheck);
    if (this.#responding) this.#commitInput();
    this.#flushCaption();
    this.#captionEndMs = undefined;
    if (this.#speaking) this.#push({ type: "audio_done" });
    if (this.#responding || this.#turn.update)
      this.#push({
        type: "response_finished",
        canceled,
        ...(this.#turn.update ? { updateId: this.#turn.update.id } : {}),
      });
    this.#responding = false;
    this.#awaitingSpeech = false;
    this.#interruptedAudio =
      canceled && (this.#speaking || this.#interruptedAudio);
    this.#speaking = false;
    this.#voicedSamples = 0;
    this.#turn = { human: false };
    this.#playback.reset();
    this.#quiet = 0;
  }

  // Brief overlapping speech must not gate the microphone mid-sentence.
  #overlappingSpeech() {
    return (
      this.#input?.endMs !== undefined &&
      !this.#speaking &&
      this.#captionEndMs === undefined &&
      this.#lastActivity > 0 &&
      Date.now() - this.#lastActivity < 160
    );
  }

  #audio(delta: string) {
    const frame = this.#playback.decode(delta, this.#speaking);
    if (!frame) return;
    const { pcm, voiced, late } = frame;
    if (this.#suppress) {
      if (voiced) this.#quiet = 0;
      else if ((this.#quiet += pcm.length) >= sampleRate * 0.2)
        this.#suppress = false;
      return;
    }
    // During full-duplex speech the previous answer can keep producing
    // audio for seconds after interruption. Until the first new caption,
    // keep only a short lead-in, never a new turn per burst of residual audio.
    if (
      this.#overlappingSpeech() ||
      (this.#interruptedAudio &&
        this.#input?.endMs !== undefined &&
        this.#captionEndMs === undefined)
    ) {
      this.#playback.hold(pcm);
      return;
    }
    if (voiced) {
      this.#releaseCaption();
      this.#begin();
      this.#voicedSamples += pcm.length;
      if (
        this.#voicedSamples >= stableSpeechSamples &&
        (this.#input?.endMs === undefined ||
          ((this.#captionEndMs ?? 0) - this.#input.endMs >= 400 &&
            Date.now() - this.#lastActivity >= 400))
      )
        this.#commitInput();
      if (!this.#speaking) {
        this.#speaking = true;
        const lead = this.#playback.start(late);
        this.#push({ type: "audio_started", update: !!this.#turn.update });
        if (lead) this.#push({ type: "audio_delta", pcm: lead });
      }
    } else {
      this.#quiet += pcm.length;
      // A stop request can be answered by silence. Don't hold back the
      // first syllable of the next unrelated reply waiting for a caption.
      if (
        !this.#input &&
        !this.#speaking &&
        !this.#responding &&
        this.#quiet >= silenceSamples
      )
        this.#interruptedAudio = false;
      if (
        this.#quiet >=
          (this.#awaitingSpeech ? 3 * sampleRate : silenceSamples) &&
        (this.#responding || (this.#turn.update && this.#awaitingSpeech)) &&
        !this.#busy()
      ) {
        // Only after a complete voice-only reply can we know that Live did
        // not delegate. Have the backend check the existing conversation
        // once. Only provider function calls can trigger a client action.
        if (
          !this.#closing &&
          this.#turn.human &&
          this.#turn.voiceOnly &&
          this.#speaking
        ) {
          this.#commitInput();
          this.#flushCaption();
          this.#captionEndMs = undefined;
          this.#speaking = false;
          this.#push({ type: "audio_done" });
          // A missing acknowledgement cannot safely be skipped in the
          // anonymous response FIFO. Resume on a fresh socket if it stalls.
          const turn = this.#turn;
          turn.actionCheck = setTimeout(() => {
            if (this.#turn !== turn || !turn.actionCheck) return;
            this.#finish(false);
            this.#fail("live_action_check_timeout", true);
          }, 15_000);
          this.#backendMessage(
            "For this response only, check the latest caller turn for an action that the voice answered without performing. Use the conversation already provided. For a goodbye directed at you, call end_voice_mode. For a request to write a new email, perform any prerequisite lookups and open the email canvas. Respect all permission rules. Never repeat a completed action. If no action is needed, return no text and no tools. The caller already heard the voice.",
          );
          this.respond();
          return;
        }
        this.#finish(false);
        return;
      }
      if (!this.#speaking) {
        this.#playback.reset(pcm);
        return;
      }
    }
    this.#push({ type: "audio_delta", pcm });
  }

  #backend(id: string, event: BackendEvent) {
    // output_item.done carries no response_id. The outer delegation_id
    // correlates it with its stream, including continuation rounds.
    if (event.type === "response.created") {
      if (!event.response?.id) return;
      const existing = this.#rounds.get(id);
      if (existing) {
        if (existing.responseId === event.response.id) return;
        // Without response_id on the output items we cannot safely tell
        // which of two overlapping streams can use the caller's tools.
        return this.#fail("live_ambiguous_response", true);
      }
      const owner = this.#delegations.get(id);
      // A response.create may reuse the last completed delegation (even
      // for a later task report), start one, or have no delegation at all.
      // Only an outstanding request can override the original owner.
      const index = id
        ? this.#requests.findIndex(
            (r) => r.delegation === id || r.turn === owner,
          )
        : 0;
      const turn =
        (index < 0 ? undefined : this.#requests.splice(index, 1)[0]?.turn) ??
        owner;
      if (turn === this.#turn) {
        this.#waiting = false;
        this.#acceptUpdate();
      }
      this.#rounds.set(id, {
        responseId: event.response.id,
        turn,
        calls: [],
      });
      return;
    }
    const round = this.#rounds.get(id);
    if (
      !round ||
      (event.response_id && event.response_id !== round.responseId) ||
      (event.response && event.response.id !== round.responseId)
    )
      return;
    // Live strips response.output from response.completed. Only completed
    // output items carry the actual call IDs and validated argument strings.
    if (event.type === "response.output_item.done") {
      const item = event.item;
      if (
        item?.type === "function_call" &&
        item.call_id &&
        !this.#seen.has(item.call_id)
      ) {
        this.#seen.add(item.call_id);
        round.calls.push({
          callId: item.call_id,
          name: item.name,
          arguments: item.arguments,
        });
      }
      return;
    }
    if (
      ![
        "response.completed",
        "response.failed",
        "response.incomplete",
        "response.cancelled",
      ].includes(event.type)
    )
      return;
    this.#rounds.delete(id);
    if (event.type !== "response.completed") {
      if (round.turn === this.#turn)
        this.#providerError(
          event.response?.error?.code ?? "live_backend_failed",
        );
      return;
    }
    const current = round.turn === this.#turn && !this.#suppress;
    // This is socket state. A voice-only turn or local cancellation does
    // not clear the last named response that the provider can reuse.
    if (id && round.turn) this.#lastDelegation = id;
    if (current) {
      this.#turn.voiceOnly = false;
      if (this.#turn.actionCheck) {
        clearTimeout(this.#turn.actionCheck);
        this.#turn.actionCheck = undefined;
        if (!round.calls.length && !this.#busy() && !this.#speaking) {
          this.#finish(false);
          return;
        }
      }
      this.#quiet = 0;
    }
    const calls: LiveFunctionCall[] = [];
    for (const call of round.calls) {
      if (
        !current ||
        (!this.#turn.human && !this.#turn.update) ||
        this.#turn.update?.allowTools === false ||
        !this.#tools.has(call.name)
      ) {
        this.#rejectTool(call.callId);
      } else {
        this.#pending.set(call.callId, this.#turn);
        calls.push(call);
      }
    }
    if (calls.length) {
      this.#commitInput();
      this.#flushCaption();
      this.#begin();
      this.#push({
        type: "function_calls",
        calls,
        update: !!this.#turn.update,
      });
    } else if (current && !round.calls.length) {
      this.#awaitingSpeech = true;
    }
    this.#flushResponse();
  }

  #rejectTool(callId: string) {
    this.#result(callId, JSON.stringify({ error: "tool_not_available" }));
  }

  #result(callId: string, output: string) {
    this.#send({
      type: "response.item.create",
      item: { type: "function_call_output", call_id: callId, output },
    });
  }

  sendToolResults(
    results: Array<{ callId: string; output: string }>,
    options?: { reply?: boolean },
  ) {
    let resume = false;
    for (const result of results) {
      const owner = this.#pending.get(result.callId);
      if (!owner) continue;
      this.#pending.delete(result.callId);
      this.#result(result.callId, result.output);
      if (owner === this.#turn) resume = true;
    }
    if (resume && options?.reply !== false) this.#responseWanted = true;
    this.#flushResponse();
  }
}
