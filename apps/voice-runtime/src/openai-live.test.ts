import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { LiveEvent, LiveSetup } from "./live-session.js";
import { OpenAILiveSession } from "./openai-live.js";

import {
  audio,
  backend,
  begin,
  call,
  complete,
  heard,
  socket,
} from "../test/openai-socket.js";

vi.mock("ws", () => import("../test/openai-socket.js"));

const setup: LiveSetup = {
  instructions: "Each change needs authorization.",
  tools: [
    "search_messages",
    "set_speed",
    "end_voice_mode",
    "read_page",
    "append_pocket_note",
    "start_task",
    "send_message",
  ].map((name) => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
  })),
  liveEngine: "openai",
  history: [
    { role: "user", text: "test" },
    { role: "assistant", text: "yes" },
  ],
};

async function open(extraTools: string[] = []) {
  const session = await OpenAILiveSession.open({
    apiKey: "test",
    setup: Promise.resolve({
      ...setup,
      tools: [
        ...setup.tools,
        ...extraTools.map((name) => ({
          name,
          description: name,
          parameters: { type: "object", properties: {} },
        })),
      ],
    }),
  });
  const events: LiveEvent[] = [];
  const done = (async () => {
    for await (const event of session.events()) events.push(event);
  })();
  return {
    session,
    events,
    done,
    async close() {
      const closing = session.close();
      socket.receive({ type: "session.closed" });
      await Promise.all([closing, done]);
    },
  };
}

describe("GPT-Live 1.1", () => {
  it("keeps connection credentials out of history and registers every enabled tool with optional arguments", async () => {
    const { session, close } = await open();
    expect(socket.url).toBe("wss://api.openai.com/v1/live/sessions");
    expect(socket.options.headers.Authorization).toBe("Bearer test");
    expect(JSON.stringify(socket.sent[0])).toContain(
      "first action must be start_task",
    );
    expect(socket.sent[0]).toMatchObject({
      type: "session.start",
      session: {
        model: "gpt-live-1.1",
        input: [
          { role: "user", content: [{ type: "input_text", text: "test" }] },
          {
            role: "assistant",
            content: [{ type: "output_text", text: "yes" }],
          },
        ],
        delegation: {
          type: "responses",
          responses: {
            instructions: expect.stringContaining(setup.instructions) as string,
            tools: [
              ...setup.tools.map((t) => ({
                ...t,
                type: "function",
                strict: false,
              })),
              { type: "web_search" },
            ],
          },
        },
      },
    });
    session.mute();
    session.appendAudio(new Int16Array([4]));
    session.unmute();
    session.appendAudio(new Int16Array([1, 2, 3]).subarray(1));
    expect(socket.sent.slice(1)).toEqual([
      { type: "session.input_audio.mute" },
      { type: "session.input_audio.unmute" },
      { type: "session.input_audio.append", audio: "AgADAA==" },
    ]);
    await close();
    expect(socket.sent.at(-1)).toEqual({ type: "session.close" });
  });

  it("requires a canvas for draft requests only when that tool is available", async () => {
    const first = await open();
    const settings = () =>
      socket.sent[0]!.session as {
        instructions: string;
        delegation: { responses: { instructions: string } };
      };
    expect(settings().instructions).not.toContain("email canvas");
    await first.close();
    const session = await OpenAILiveSession.open({
      apiKey: "test",
      setup: Promise.resolve({
        ...setup,
        tools: [
          ...setup.tools,
          {
            name: "open_email_canvas",
            description: "Write an email",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });
    expect(settings().instructions).toContain("editable email canvas");
    expect(settings().delegation.responses.instructions).toContain(
      "open_email_canvas first",
    );
    const closing = session.close();
    socket.receive({ type: "session.closed" });
    await closing;
  });

  it.each(["Thanks", "Goodbye", "Write an email to a friend"])(
    "finishes a timed voice-only reply without extra requests or synthetic tools (%s)",
    async (text) => {
      const { events, close } = await open(["open_email_canvas"]);
      socket.receive({
        type: "session.input_transcript.delta",
        start_ms: 200,
        end_ms: 400,
        delta: text,
      });
      socket.receive({
        type: "session.output_transcript.delta",
        delta: "Okay",
        end_ms: 800,
      });
      audio(700, 5);
      audio(0, 10);
      await setImmediate();
      expect(events.at(-1)).toMatchObject({
        type: "response_finished",
        canceled: false,
      });
      expect(events.filter((e) => e.type === "function_calls")).toEqual([]);
      expect(socket.sent.map((e) => e.type)).toEqual(["session.start"]);
      await close();
    },
  );

  it("keeps prerequisite lookups available for a new draft across tool rounds", async () => {
    const { session, events, close } = await open([
      "search_meetings",
      "open_email_canvas",
    ]);
    heard("Write an email summarizing the meeting");
    audio(700, 5);
    begin("lookup");
    call("lookup", "search_meetings", "meeting");
    complete("lookup");
    await setImmediate();
    session.sendToolResults([{ callId: "meeting", output: "ok" }]);
    backend("lookup", {
      type: "response.created",
      response: { id: "res-lookup" },
    });
    call("lookup", "open_email_canvas", "draft");
    complete("lookup");
    await setImmediate();
    expect(
      events.flatMap((e) => (e.type === "function_calls" ? e.calls : [])),
    ).toMatchObject([{ callId: "meeting" }, { callId: "draft" }]);
    await close();
  });

  it("returns a pending email confirmation to the caller without sending or retrying it automatically", async () => {
    const { session, events, close } = await open(["send_email_canvas"]);
    heard("Send the draft");
    begin("send");
    call(
      "send",
      "send_email_canvas",
      "ask",
      JSON.stringify({ document_id: "draft", confirmed: false }),
    );
    complete("send");
    await setImmediate();
    const ask = {
      callId: "ask",
      output: JSON.stringify({
        status: "needs_confirmation",
        body: "untrusted text",
      }),
    };
    session.sendToolResults([ask]);
    session.sendToolResults([ask]);
    const reminders = socket.sent.filter(
      (e) => e.type === "session.thinking.append",
    );
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.content).toContain("Delegate the caller's reply");
    expect(reminders[0]?.content).not.toContain("untrusted text");
    expect(
      socket.sent.filter((e) => e.type === "response.create"),
    ).toHaveLength(1);
    backend("send", { type: "response.created", response: { id: "res-send" } });
    complete("send");
    audio(500, 5);
    audio(0, 10);
    await setImmediate();
    const calls = () =>
      events.flatMap((e) => (e.type === "function_calls" ? e.calls : []));
    expect(calls().map((c) => c.callId)).toEqual(["ask"]);
    heard("Yes, send it");
    begin("approve");
    const approved = JSON.stringify({ document_id: "draft", confirmed: true });
    call("approve", "send_email_canvas", "approved", approved);
    complete("approve");
    await setImmediate();
    expect(calls()).toMatchObject([
      { callId: "ask" },
      { callId: "approved", arguments: approved },
    ]);
    session.sendToolResults([
      { callId: "approved", output: JSON.stringify({ status: "sent" }) },
    ]);
    expect(
      socket.sent.filter((e) => e.type === "session.thinking.append"),
    ).toHaveLength(1);
    await close();
  });

  it("does not prompt for a superseded confirmation or forward a stale tool result", async () => {
    const { session, close } = await open(["send_email_canvas"]);
    heard("Send it");
    begin("send");
    call("send", "send_email_canvas", "ask");
    complete("send");
    heard("Cancel that");
    session.sendToolResults([
      {
        callId: "ask",
        output: JSON.stringify({ status: "needs_confirmation" }),
      },
    ]);
    expect(
      socket.sent.some(
        (e) =>
          e.type === "session.thinking.append" || e.type === "response.create",
      ),
    ).toBe(false);
    await close();
  });

  it.each(["continued", "quiet gap"])(
    "keeps overlapping opening words in sync with %s audio",
    async (kind) => {
      const { session, events, close } = await open();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        socket.receive({
          type: "session.input_transcript.delta",
          delta: "Hello",
          start_ms: 0,
          end_ms: 200,
        });
        session.appendAudio(new Int16Array(480), {
          pcm16k: new Int16Array(320),
          vadActivities: [{ speech: true, throughSample: 512, levelDb: -20 }],
        });
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "Good",
          end_ms: 400,
        });
        audio(501);
        vi.setSystemTime(Date.now() + 400);
        if (kind === "quiet gap") audio(0);
        audio(800);
        socket.receive({
          type: "session.output_transcript.delta",
          delta: " morning.",
          end_ms: 600,
        });
        audio(0, 10);
        await setImmediate();
        const text = events
          .flatMap((e) => (e.type === "text_delta" ? [e.text] : []))
          .join("");
        expect(text).toBe("Good morning.");
        expect(
          events.some((e) => e.type === "audio_delta" && e.pcm.includes(501)),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it.each(["continued", "short", "quiet onset", "stale punctuation"])(
    "handles %s audio after an interruption",
    async (kind) => {
      const { session, events, close } = await open();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        heard("First question");
        audio(750, 5);
        socket.receive({
          type: "session.input_transcript.delta",
          start_ms: 2000,
          end_ms: 2200,
          delta: "Stop",
        });
        session.appendAudio(new Int16Array(480), {
          pcm16k: new Int16Array(320),
          vadActivities: [{ speech: true, throughSample: 512, levelDb: -20 }],
        });
        socket.receive({
          type: "session.output_transcript.delta",
          delta: kind === "stale punctuation" ? "." : "Okay.",
          end_ms: 2400,
        });
        if (kind !== "quiet onset") audio(501);
        vi.setSystemTime(Date.now() + 400);
        if (kind === "quiet onset") audio(0);
        if (kind !== "short") audio(800, 3);
        audio(0, 10);
        await setImmediate();
        if (kind === "stale punctuation") {
          expect(events.filter((e) => e.type === "audio_started")).toHaveLength(
            1,
          );
          expect(events.some((e) => e.type === "text_delta")).toBe(false);
          return;
        }
        expect(events.filter((e) => e.type === "text_delta")).toMatchObject([
          { text: "Okay." },
        ]);
        expect(
          events.some(
            (e) =>
              e.type === "audio_delta" &&
              e.pcm.includes(kind === "quiet onset" ? 800 : 501),
          ),
        ).toBe(true);
        expect(events.at(-1)).toMatchObject({
          type: "response_finished",
          canceled: false,
        });
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it.each([500, 900])(
    "keeps the opening caption through %i ms of quiet without ending the reply early",
    async (delay) => {
      const { session, events, close } = await open();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        heard("First");
        audio(580, 5);
        socket.receive({
          type: "session.input_transcript.delta",
          start_ms: 2000,
          end_ms: 2200,
          delta: "Second",
        });
        session.appendAudio(new Int16Array(480), {
          pcm16k: new Int16Array(320),
          vadActivities: [{ speech: true, throughSample: 512, levelDb: -20 }],
        });
        vi.advanceTimersByTime(380);
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "Okay.",
          end_ms: 2400,
        });
        vi.advanceTimersByTime(20);
        const packet = (value: number) => {
          audio(value);
          vi.advanceTimersByTime(100);
        };
        for (let elapsed = 0; elapsed < delay; elapsed += 100) packet(0);
        await setImmediate();
        const finished = () =>
          events.filter((e) => e.type === "response_finished" && !e.canceled);
        expect(finished()).toHaveLength(0);
        packet(980);
        packet(980);
        for (let i = 0; i < 10; i++) packet(0);
        await setImmediate();
        expect(events.filter((e) => e.type === "text_delta")).toMatchObject([
          { text: "Okay." },
        ]);
        expect(
          events.some((e) => e.type === "audio_delta" && e.pcm.includes(980)),
        ).toBe(true);
        expect(finished()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it("keeps timed speech together across a cut-off answer and residual audio", async () => {
    const { events, close } = await open();
    const input = (start_ms: number, delta: string) =>
      socket.receive({
        type: "session.input_transcript.delta",
        start_ms,
        end_ms: start_ms + 200,
        delta,
      });
    const reply = (start_ms: number, delta: string) =>
      socket.receive({
        type: "session.output_transcript.delta",
        start_ms,
        end_ms: start_ms + 200,
        delta,
      });
    input(1000, "Tell a story");
    reply(1800, "Once upon");
    audio(1000, 5);
    reply(2400, " a time");
    audio(1000, 6);
    // A trailing voice burst from the old reply must not end each word.
    input(6600, "Please");
    audio(500, 1);
    input(6800, " write");
    audio(0, 9);
    input(7400, " an");
    audio(500, 4);
    input(8000, " email");
    audio(500, 4);
    input(8600, " draft");
    audio(800, 5);
    input(9400, " for me.");
    begin("draft");
    call("draft", "read_page", "lookup");
    complete("draft");
    await setImmediate();
    expect(
      events.filter((e) => e.type === "transcript_completed"),
    ).toMatchObject([
      { text: "Tell a story" },
      { text: "Please write an email draft for me." },
    ]);
    expect(events.filter((e) => e.type === "speech_started")).toHaveLength(2);
    expect(events.filter((e) => e.type === "audio_started")).toHaveLength(1);
    expect(events.filter((e) => e.type === "function_calls")).toHaveLength(1);
    await close();
  });

  it("groups tiny timed captions without flicker, stale punctuation or lost words", async () => {
    const { events, close } = await open();
    const fragment = (speaker: string, start_ms: number, delta: string) =>
      socket.receive({
        type: "session." + speaker + "_transcript.delta",
        start_ms,
        end_ms: start_ms + 200,
        delta,
      });
    fragment("input", 0, "\u5e2e");
    fragment("input", 200, "\u6211");
    fragment("input", 400, "\u5199");
    fragment("input", 600, "\u90ae");
    fragment("input", 800, "\u4ef6");
    fragment("output", 1000, "\u597d");
    audio(700, 2);
    fragment("input", 1000, "\u8349\u7a3f");
    fragment("output", 1200, "\u7684");
    fragment("output", 1400, "\u3002");
    audio(700, 5);
    audio(0, 10);
    fragment("output", 3000, "\u3002");
    audio(0, 10);
    await close();
    const texts = events.flatMap((e) =>
      e.type === "text_delta" ? [e.text] : [],
    );
    expect(texts.join("")).toBe("\u597d\u7684\u3002");
    expect(texts.length).toBeLessThan(3);
    const partials = events.filter((e) => e.type === "transcript_delta");
    expect(partials.length).toBeGreaterThan(0);
    expect(partials.length).toBeLessThan(5);
    expect(
      events.filter((e) => e.type === "transcript_completed"),
    ).toMatchObject([{ text: "\u5e2e\u6211\u5199\u90ae\u4ef6\u8349\u7a3f" }]);
    expect(events.filter((e) => e.type === "response_finished")).toHaveLength(
      1,
    );
  });

  it("keeps the microphone open during an overlapping backchannel", async () => {
    const { session, events, close } = await open();
    const input = (delta: string, end_ms: number) =>
      socket.receive({
        type: "session.input_transcript.delta",
        delta,
        start_ms: end_ms - 200,
        end_ms,
      });
    input("Please draft", 200);
    session.appendAudio(new Int16Array(480), {
      pcm16k: new Int16Array(320),
      vadActivities: [{ speech: true, throughSample: 512, levelDb: -20 }],
    });
    socket.receive({
      type: "session.output_transcript.delta",
      delta: "Hmm",
      end_ms: 400,
    });
    audio(800, 5);
    audio(0, 9);
    input(" an invitation", 800);
    begin("invite");
    call("invite", "read_page", "lookup");
    complete("invite");
    await setImmediate();
    expect(
      events.some((e) => e.type === "audio_started" || e.type === "text_delta"),
    ).toBe(false);
    expect(
      events.filter((e) => e.type === "transcript_completed"),
    ).toMatchObject([{ text: "Please draft an invitation" }]);
    await close();
  });

  it.each(["stop", "local cancel", "provider error"])(
    "releases residual audio after an unanswered %s",
    async (cause) => {
      const { session, events, close } = await open();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const input = (delta: string, end_ms: number) =>
          socket.receive({
            type: "session.input_transcript.delta",
            delta,
            start_ms: end_ms - 200,
            end_ms,
          });
        input("Tell a story", 200);
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "Once upon",
          end_ms: 1000,
        });
        audio(800, 5);
        if (cause === "stop") input("Stop", 2100);
        else session.cancel();
        vi.advanceTimersByTime(1200);
        if (cause === "provider error")
          socket.receive({
            type: "error",
            error: { code: "temporary_failure" },
          });
        else audio(0, 13);
        input("Another question", 4600);
        audio(850);
        await setImmediate();
        expect(events.filter((e) => e.type === "audio_started")).toHaveLength(
          2,
        );
        expect(
          events.some((e) => e.type === "audio_delta" && e.pcm[0] === 850),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it("does not revive residual voice when interrupted input times out before a new caption", async () => {
    const { events, close } = await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      heard("First question");
      audio(500, 5);
      socket.receive({
        type: "session.input_transcript.delta",
        delta: "Stop",
        start_ms: 2000,
        end_ms: 2150,
      });
      audio(801, 2);
      vi.advanceTimersByTime(1200);
      audio(0, 9);
      await setImmediate();
      expect(events.filter((e) => e.type === "audio_started")).toHaveLength(1);
      expect(
        events.some((e) => e.type === "audio_delta" && e.pcm.includes(801)),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it("drains queued timed fragments before a delayed input timeout", async () => {
    const { events, close } = await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const word = (delta: string, start_ms: number) =>
        socket.receive({
          type: "session.input_transcript.delta",
          delta,
          start_ms,
          end_ms: start_ms + 200,
        });
      word("Can you", 0);
      clock.mockReturnValue(now + 1900);
      vi.advanceTimersByTime(1100);
      word(" help?", 200);
      clock.mockReturnValue(now + 3000);
      vi.advanceTimersByTime(1200);
      await setImmediate();
      expect(
        events.filter((e) => e.type === "transcript_completed"),
      ).toMatchObject([{ text: "Can you help?" }]);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      await close();
    }
  });

  it("bounds partial caption delay without holding back ordinary first audio", async () => {
    const { events, close } = await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      socket.receive({
        type: "session.input_transcript.delta",
        delta: "Hi",
        start_ms: 0,
        end_ms: 200,
      });
      audio(700);
      await setImmediate();
      expect(events.some((e) => e.type === "audio_started")).toBe(true);
      expect(events.some((e) => e.type === "transcript_delta")).toBe(false);
      socket.receive({
        type: "session.output_transcript.delta",
        delta: "Hey",
        start_ms: 400,
        end_ms: 600,
      });
      vi.advanceTimersByTime(360);
      await setImmediate();
      expect(events.filter((e) => e.type === "transcript_delta")).toMatchObject(
        [{ text: "Hi" }],
      );
      expect(events.filter((e) => e.type === "text_delta")).toMatchObject([
        { text: "Hey" },
      ]);
      socket.receive({
        type: "session.input_transcript.delta",
        delta: "Next",
        start_ms: 2100,
        end_ms: 2300,
      });
      vi.advanceTimersByTime(1500);
      await setImmediate();
      expect(
        events.filter((e) => e.type === "transcript_completed"),
      ).toMatchObject([{ text: "Hi" }, { text: "Next" }]);
      expect(events.filter((e) => e.type === "text_delta")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it("groups trailing input fragments and suppresses idle audio without clipping an internal pause", async () => {
    const { events, close } = await open();
    audio(0, 20);
    heard("read");
    socket.receive({ type: "session.output_transcript.delta", delta: "Sure" });
    heard(" it.");
    audio(500);
    audio(0, 4);
    audio(450);
    audio(0, 12);
    await close();
    expect(
      events.filter((e) => e.type === "transcript_completed"),
    ).toMatchObject([{ text: "read it." }]);
    expect(events.filter((e) => e.type === "speech_started")).toHaveLength(1);
    expect(events.filter((e) => e.type === "audio_started")).toHaveLength(1);
    expect(events.filter((e) => e.type === "audio_done")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response_finished")).toMatchObject([
      { canceled: false },
    ]);
    expect(events.findIndex((e) => e.type === "speech_started")).toBe(0);
  });

  it("joins late words during the opening audio without canceling the delegation", async () => {
    const { events, close } = await open();
    heard("Research prices");
    begin("task");
    socket.receive({ type: "session.output_transcript.delta", delta: "Sure" });
    audio(500, 2);
    heard(" for me");
    audio(500);
    heard(".");
    audio(500);
    call("task", "start_task", "start");
    complete("task");
    await setImmediate();
    expect(
      events.filter((e) => e.type === "transcript_completed"),
    ).toMatchObject([{ text: "Research prices for me." }]);
    expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
      { calls: [{ callId: "start" }] },
    ]);
    expect(events.filter((e) => e.type === "speech_started")).toHaveLength(1);
    await close();
  });

  it("never treats trailing punctuation as permission to run another tool", async () => {
    const { events, close } = await open();
    heard("First");
    audio(500, 4);
    heard("\u3002");
    audio(0, 9);
    heard(" .");
    begin("idle");
    call("idle", "append_pocket_note", "denied");
    complete("idle");
    await close();
    expect(events.filter((e) => e.type === "speech_started")).toHaveLength(1);
    expect(events.filter((e) => e.type === "function_calls")).toHaveLength(0);
  });

  it("uses idle packet timing to buffer a burst but adds no wait on a steady clock", async () => {
    const { session, close } = await open();
    let now = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const tick = (value: number, ms = 100) => {
        now += ms;
        audio(value);
      };
      for (let i = 0; i < 10; i++) tick(0);
      tick(600);
      expect(session.playbackBuffer.maxWaitMs).toBe(0);
      for (let i = 0; i < 10; i++) tick(0);
      // An idle frame comes in 340 ms late and the next frames catch up.
      tick(0, 440);
      for (let i = 0; i < 3; i++) tick(0, 0);
      tick(0, 60);
      tick(600);
      expect(session.playbackBuffer.maxWaitMs).toBeGreaterThan(500);
      expect(session.playbackBuffer.maxWaitMs).toBeLessThanOrEqual(600);
    } finally {
      clock.mockRestore();
      await close();
    }
  });

  it("cushions a long round trip even when initial audio packets are on time", async () => {
    let now = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { session, close } = await open();
      now += 300;
      socket.emit("pong");
      audio(0);
      now += 100;
      audio(600);
      expect(session.playbackBuffer.maxWaitMs).toBeGreaterThan(535);
      expect(session.playbackBuffer.maxWaitMs).toBeLessThanOrEqual(540);
      await close();
    } finally {
      clock.mockRestore();
    }
  });

  it("correlates completed items by outer delegation and resumes once after all results", async () => {
    const { session, events, close } = await open();
    heard("Read messages");
    begin("a");
    begin("b");
    call("a", "search_messages", "c1");
    call("b", "read_page", "c2");
    call("a", "search_messages", "c1");
    complete("b");
    complete("a");
    audio(0, 15);
    await setImmediate();
    expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
      { update: false, calls: [{ callId: "c2", name: "read_page" }] },
      { update: false, calls: [{ callId: "c1", name: "search_messages" }] },
    ]);
    expect(events.some((e) => e.type === "response_finished")).toBe(false);
    session.sendToolResults([{ callId: "c1", output: "first" }]);
    session.sendToolResults([
      { callId: "c2", output: "second" },
      { callId: "c1", output: "duplicate" },
    ]);
    expect(socket.sent.slice(1)).toEqual([
      {
        type: "response.item.create",
        item: { type: "function_call_output", call_id: "c1", output: "first" },
      },
      {
        type: "response.item.create",
        item: { type: "function_call_output", call_id: "c2", output: "second" },
      },
      { type: "response.create", event_id: expect.any(String) },
    ]);
    await close();
  });

  it.each(["delegation", "response", "untagged"])(
    "rejects an interrupted read-only update with a late %s acknowledgement and resumes direct requests",
    async (ack) => {
      const { session, events, close } = await open();
      session.tell("Read the notification", false, "old");
      const command = socket.sent.at(-1)!;
      heard("Next question");
      socket.receive({
        type: "session.delegation.created",
        delegation: { id: "late", target: "responses" },
        ...(ack === "delegation" ? { client_event_id: command.event_id } : {}),
      });
      socket.receive({
        type: "response.event",
        delegation_id: "late",
        ...(ack === "response" ? { client_event_id: command.event_id } : {}),
        event: { type: "response.created", response: { id: "res-late" } },
      });
      call("late", "append_pocket_note", "stale");
      complete("late");
      await setImmediate();
      expect(events.some((e) => e.type === "function_calls")).toBe(false);
      session.respond();
      expect(socket.sent).toContainEqual(
        expect.objectContaining({
          item: {
            type: "function_call_output",
            call_id: "stale",
            output: JSON.stringify({ error: "tool_not_available" }),
          },
        }),
      );
      const next = socket.sent.at(-1)!;
      expect(next).toMatchObject({
        type: "response.create",
        event_id: expect.any(String),
      });
      expect(next.event_id).not.toBe(command.event_id);
      backend("", { type: "response.created", response: { id: "res-" } });
      call("", "read_page", "fresh");
      complete("");
      await setImmediate();
      expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
        { update: false, calls: [{ callId: "fresh" }] },
      ]);
      session.sendToolResults([{ callId: "fresh", output: "ok" }]);
      expect(
        socket.sent.filter((e) => e.type === "response.create"),
      ).toHaveLength(3);
      await close();
    },
  );

  it("releases a new human call only after the interrupted update is accounted for", async () => {
    const { session, events, close } = await open();
    session.tell("Read only", false, "old");
    const command = socket.sent.at(-1)!;
    heard("Read the page");
    begin("fresh");
    call("fresh", "read_page", "user-call");
    complete("fresh");
    await setImmediate();
    expect(events.some((e) => e.type === "function_calls")).toBe(false);
    socket.receive({
      type: "response.event",
      client_event_id: command.event_id,
      delegation_id: null,
      event: { type: "response.created", response: { id: "res-" } },
    });
    call("", "append_pocket_note", "update-call");
    complete("");
    await setImmediate();
    expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
      { update: false, calls: [{ callId: "user-call" }] },
    ]);
    session.sendToolResults([{ callId: "user-call", output: "ok" }]);
    expect(socket.sent.at(-1)).toMatchObject({ type: "response.create" });
    await close();
  });

  it.each(["delegation", "response"])(
    "does not promote another ambiguous %s when the first candidate expires",
    async (stage) => {
      const { session, events, close } = await open();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        session.tell("Read only", false, "old");
        heard("Next");
        begin("first");
        socket.receive({
          type: "session.delegation.created",
          delegation: { id: "second" },
        });
        const start = () =>
          backend("second", {
            type: "response.created",
            response: { id: "res-second" },
          });
        if (stage === "response") start();
        call("first", "read_page", "first-call");
        complete("first");
        vi.advanceTimersByTime(1000);
        if (stage === "delegation") start();
        call("second", "append_pocket_note", "second-call");
        complete("second");
        vi.advanceTimersByTime(1000);
        await setImmediate();
        expect(events.some((e) => e.type === "function_calls")).toBe(false);
        expect(socket.sent.at(-1)).toMatchObject({
          item: {
            call_id: "second-call",
            output: JSON.stringify({ error: "tool_not_available" }),
          },
        });
        session.respond();
        expect(socket.sent.at(-1)).toMatchObject({ type: "response.create" });
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it("matches direct responses by command even if a newer command is acknowledged first", async () => {
    const { session, events, close } = await open();
    session.tell("Read only", false, "old");
    const old = socket.sent.at(-1)!;
    heard("Read the page");
    session.respond();
    const fresh = socket.sent.at(-1)!;
    for (const [command, callId] of [
      [fresh, "fresh"],
      [old, "old"],
    ] as const) {
      socket.receive({
        type: "response.event",
        client_event_id: command.event_id,
        delegation_id: null,
        event: { type: "response.created", response: { id: "res-" } },
      });
      call("", "read_page", callId);
      complete("");
    }
    await setImmediate();
    expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
      { update: false, calls: [{ callId: "fresh" }] },
    ]);
    expect(socket.sent.at(-1)).toMatchObject({
      item: {
        call_id: "old",
        output: JSON.stringify({ error: "tool_not_available" }),
      },
    });
    session.sendToolResults([{ callId: "fresh", output: "ok" }]);
    expect(socket.sent.at(-1)).toMatchObject({ type: "response.create" });
    await close();
  });

  it("keeps a tagged delegation reserved when a direct response arrives before its backend", async () => {
    const { session, events, close } = await open();
    session.tell("Read only", false, "old");
    const command = socket.sent.at(-1)!;
    heard("Next");
    socket.receive({
      type: "session.delegation.created",
      delegation: { id: "old" },
      client_event_id: command.event_id,
    });
    session.respond();
    backend("", { type: "response.created", response: { id: "res-" } });
    call("", "read_page", "fresh");
    complete("");
    backend("old", { type: "response.created", response: { id: "res-old" } });
    call("old", "append_pocket_note", "stale");
    complete("old");
    await setImmediate();
    expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
      { update: false, calls: [{ callId: "fresh" }] },
    ]);
    session.sendToolResults([{ callId: "fresh", output: "ok" }]);
    expect(socket.sent.at(-1)).toMatchObject({ type: "response.create" });
    await close();
  });

  it("does not use an anonymous response shared by two possible owners as proof of authority", async () => {
    const { session, events, done } = await open();
    session.tell("Read only", false, "old");
    heard("Next");
    session.respond();
    begin("uncertain");
    call("uncertain", "append_pocket_note", "unsafe");
    complete("uncertain");
    backend("", { type: "response.created", response: { id: "res-" } });
    socket.receive({ type: "session.closed" });
    await expect(done).rejects.toMatchObject({
      code: "live_ambiguous_response",
      transient: true,
    });
    expect(events.some((e) => e.type === "function_calls")).toBe(false);
  });

  it("expires an uncorrelated update without handing the speaker its tools or blocking another turn", async () => {
    const { session, events, close } = await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      session.tell("Read only", false, "old");
      heard("Next");
      begin("unknown");
      call("unknown", "read_page", "old-call");
      complete("unknown");
      vi.advanceTimersByTime(1000);
      await setImmediate();
      expect(events.some((e) => e.type === "function_calls")).toBe(false);
      expect(socket.sent.at(-1)).toMatchObject({
        item: {
          call_id: "old-call",
          output: JSON.stringify({ error: "tool_not_available" }),
        },
      });
      begin("next");
      call("next", "read_page", "new-call");
      complete("next");
      await setImmediate();
      expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
        { calls: [{ callId: "new-call" }] },
      ]);
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it("drops stale calls after interruption, unregistered tools and calls from read-only reports", async () => {
    const { session, events, close } = await open();
    heard("First");
    begin("a");
    call("a", "send_message", "late");
    session.cancel();
    complete("a");
    audio(1000, 3);
    audio(0, 3);
    session.tell("Read the notification", false, "u");
    begin("b");
    call("b", "send_message", "blocked");
    complete("b");
    socket.receive({
      type: "session.output_transcript.delta",
      delta: "Update",
    });
    audio(500);
    audio(0, 12);
    heard("second");
    begin("c");
    call("c", "unknown", "unknown");
    complete("c");
    await close();
    expect(events.filter((e) => e.type === "function_calls")).toEqual([]);
    expect(events.filter((e) => e.type === "audio_started")).toEqual([
      { type: "audio_started", update: true },
    ]);
    expect(events).toContainEqual({
      type: "response_finished",
      canceled: false,
      updateId: "u",
    });
  });

  it("never assigns an old delegation to a new speaker turn or runs a tool before speech", async () => {
    const { session, events, close } = await open();
    begin("idle");
    call("idle", "send_message", "unexpected");
    complete("idle");
    heard("first");
    socket.receive({
      type: "session.delegation.created",
      delegation: { id: "interrupted" },
    });
    session.cancel();
    audio(0, 4);
    heard("stop");
    backend("interrupted", {
      type: "response.created",
      response: { id: "res-interrupted" },
    });
    call("interrupted", "send_message", "late");
    complete("interrupted");
    await close();
    expect(events.filter((e) => e.type === "function_calls")).toHaveLength(0);
    expect(
      socket.sent.filter((e) => e.type === "response.item.create"),
    ).toHaveLength(2);
  });

  it.each(["named", "direct", "direct continuation"])(
    "rejects a late %s response without using the next speaker's authority",
    async (kind) => {
      const { session, events, close } = await open();
      session.tell("Read page", true, "old");
      if (kind !== "direct") {
        begin("page");
        call("page", "read_page", "read");
        complete("page");
        await setImmediate();
        session.sendToolResults([{ callId: "read", output: "Page text" }]);
      }
      heard("New request");
      const id = kind === "named" ? "page" : "";
      backend(id, { type: "response.created", response: { id: "res-" + id } });
      call(id, "append_pocket_note", "late");
      begin("fresh");
      call("fresh", "read_page", "now");
      complete("fresh");
      await setImmediate();
      session.sendToolResults([{ callId: "now", output: "ok" }]);
      // A superseded round still in flight must not block this continuation.
      expect(socket.sent.at(-1)).toMatchObject({
        type: "response.create",
        event_id: expect.any(String),
      });
      complete(id);
      await setImmediate();
      expect(socket.sent.at(-1)).toMatchObject({
        item: {
          call_id: "late",
          output: JSON.stringify({ error: "tool_not_available" }),
        },
      });
      expect(
        events.filter((e) => e.type === "function_calls" && !e.update),
      ).toMatchObject([{ calls: [{ callId: "now" }] }]);
      // Direct replies consume the matching create, even after a named one.
      backend("", { type: "response.created", response: { id: "res-" } });
      call("", "read_page", "next");
      complete("");
      await setImmediate();
      expect(events.at(-1)).toMatchObject({
        type: "function_calls",
        update: false,
        calls: [{ callId: "next" }],
      });
      await close();
    },
  );

  it.each(["same delegation", "anonymous"])(
    "finishes task speech when GPT-Live reuses its previous backend (%s)",
    async (stream) => {
      const { session, events, close } = await open();
      heard("Check prices");
      begin("research");
      call("research", "start_task", "start");
      complete("research");
      await setImmediate();
      session.sendToolResults([{ callId: "start", output: "started" }], {
        reply: false,
      });
      audio(800, 4);
      audio(0, 10);
      await setImmediate();
      expect(events.at(-1)).toEqual({
        type: "response_finished",
        canceled: false,
      });
      session.tell("Report results", false, "report");
      // On the live API, response.create can return on the last delegation
      // even though the original speaker has already received a full reply.
      const id = stream === "anonymous" ? "" : "research";
      backend(id, { type: "response.created", response: { id: "res-" + id } });
      call(id, "append_pocket_note", "unauthorized");
      complete(id);
      socket.receive({
        type: "session.output_transcript.delta",
        delta: "Prices are ready.",
      });
      audio(800, 5);
      audio(0, 10);
      await setImmediate();
      expect(events.at(-1)).toEqual({
        type: "response_finished",
        canceled: false,
        updateId: "report",
      });
      expect(socket.sent.at(-1)).toMatchObject({
        item: {
          call_id: "unauthorized",
          output: JSON.stringify({ error: "tool_not_available" }),
        },
      });
      expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
        { update: false, calls: [{ callId: "start" }] },
      ]);
      await close();
    },
  );

  it("matches a task report after a voice-only turn and leaves the next direct request aligned", async () => {
    const { session, events, close } = await open();
    heard("Check prices");
    begin("research");
    call("research", "start_task", "start");
    complete("research");
    await setImmediate();
    session.sendToolResults([{ callId: "start", output: "started" }], {
      reply: false,
    });
    audio(500, 4);
    audio(0, 10);
    heard("Thanks");
    socket.receive({ type: "session.output_transcript.delta", delta: "Sure." });
    audio(500, 4);
    audio(0, 10);
    for (const [id, updateId] of [
      ["research", "report"],
      ["", "next"],
    ] as const) {
      session.tell("Report the result", true, updateId);
      backend(id, { type: "response.created", response: { id: "res-" + id } });
      call(id, "read_page", updateId);
      complete(id);
      await setImmediate();
      expect(events.at(-1)).toMatchObject({
        type: "function_calls",
        update: true,
        calls: [{ callId: updateId }],
      });
      session.sendToolResults([{ callId: updateId, output: "ok" }], {
        reply: false,
      });
      audio(500, 4);
      audio(0, 10);
      await setImmediate();
      expect(events.at(-1)).toEqual({
        type: "response_finished",
        canceled: false,
        updateId,
      });
    }
    await close();
  });

  it("does not acknowledge an update until the matching response arrives", async () => {
    const { session, events, close } = await open();
    session.tell("Report", false, "update");
    await setImmediate();
    expect(events).toEqual([]);
    backend("unknown", {
      type: "response.created",
      response: { id: "res-unknown" },
    });
    complete("unknown");
    await setImmediate();
    expect(events).toEqual([]);
    backend("", { type: "response.created", response: { id: "res-" } });
    await setImmediate();
    expect(events).toEqual([{ type: "update_accepted", id: "update" }]);
    complete("");
    audio(600);
    await close();
    expect(events.filter((e) => e.type === "update_accepted")).toHaveLength(1);
  });

  it("accepts direct update speech just once before its backend acknowledgement", async () => {
    const { session, events, close } = await open();
    session.tell("Report", false, "direct");
    await setImmediate();
    expect(events).toEqual([]);
    socket.receive({ type: "session.output_transcript.delta", delta: "Ready" });
    audio(500);
    await setImmediate();
    expect(events[0]).toEqual({ type: "update_accepted", id: "direct" });
    backend("", { type: "response.created", response: { id: "res-" } });
    complete("");
    await close();
    expect(events.filter((e) => e.type === "update_accepted")).toHaveLength(1);
  });

  it.each(["waiting", "created"])(
    "preserves an in-flight human tool request across a context note (%s)",
    async (stage) => {
      const { session, events, close } = await open();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        heard("Read the page");
        vi.advanceTimersByTime(1200);
        await setImmediate();
        expect(events.at(-1)?.type).toBe("transcript_completed");
        session.respond();
        if (stage === "waiting") session.note("Context only");
        backend("", { type: "response.created", response: { id: "res-" } });
        if (stage === "created") session.note("Context only");
        call("", "read_page", "page");
        complete("");
        await setImmediate();
        expect(events.at(-1)).toMatchObject({
          type: "function_calls",
          update: false,
          calls: [{ callId: "page" }],
        });
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it("does not attribute ambiguous, overlapping direct outputs to a human", async () => {
    const { session, events, done } = await open();
    session.tell("Summarize", true, "old");
    backend("", { type: "response.created", response: { id: "first" } });
    heard("New request");
    session.respond();
    backend("", { type: "response.created", response: { id: "second" } });
    call("", "append_pocket_note", "unknown");
    await expect(done).rejects.toMatchObject({
      code: "live_ambiguous_response",
      transient: true,
    });
    expect(events.some((e) => e.type === "function_calls")).toBe(false);
  });

  it("releases a failed direct request before an update retry", async () => {
    const { session, events, close } = await open();
    session.tell("Read the page", true, "u");
    socket.receive({ type: "error", error: { code: "temporary_failure" } });
    session.repeatUpdate("u", true);
    backend("", { type: "response.created", response: { id: "res-" } });
    call("", "read_page", "retry");
    complete("");
    await setImmediate();
    expect(events.at(-1)).toMatchObject({
      type: "function_calls",
      update: true,
      calls: [{ callId: "retry" }],
    });
    await close();
  });

  it("does not adopt a delegation created during cancellation into a new update", async () => {
    const { session, events, close } = await open();
    heard("First");
    begin("first");
    session.cancel();
    socket.receive({
      type: "session.delegation.created",
      delegation: { id: "late" },
    });
    session.tell("Check the result", true, "new");
    backend("late", { type: "response.created", response: { id: "res-late" } });
    call("late", "read_page", "stale");
    complete("late");
    await setImmediate();
    expect(events.filter((e) => e.type === "function_calls")).toEqual([]);
    expect(socket.sent.at(-1)).toMatchObject({
      item: {
        call_id: "stale",
        output: JSON.stringify({ error: "tool_not_available" }),
      },
    });
    await close();
  });

  it("retains the update identity through a tool call and respects quiet results", async () => {
    const { session, events, close } = await open();
    session.note("a".repeat(1200));
    expect(
      socket.sent.filter((e) => e.type === "session.thinking.append"),
    ).toHaveLength(3);
    expect(session.setSpeed(2)).toBe(false);
    expect(session.setSpeed(1.2)).toBe(true);
    session.tell("Show the page", true, "u");
    begin("task");
    call("task", "read_page", "read");
    complete("task");
    await setImmediate();
    session.sendToolResults([{ callId: "read", output: "done" }], {
      reply: false,
    });
    await close();
    expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
      { update: true, calls: [{ name: "read_page" }] },
    ]);
    expect(
      socket.sent.filter((e) => e.type === "response.create"),
    ).toHaveLength(1);
  });

  it("finishes gracefully if the socket closes before the session acknowledgement", async () => {
    const { session, done } = await open();
    const closing = session.close();
    socket.terminate();
    await Promise.all([closing, done]);
  });

  it("still reports an unexpected socket close", async () => {
    const { done } = await open();
    socket.terminate();
    await expect(done).rejects.toMatchObject({
      code: "live_socket_closed",
      transient: true,
    });
  });

  it.each(["cancel", "new speech"])(
    "settles queued calls on %s and ignores late results",
    async (cause) => {
      const { session, events, close } = await open();
      heard("First");
      begin("old");
      call("old", "search_messages", "stale");
      complete("old");
      // The worker has not consumed function_calls yet.
      if (cause === "cancel") session.cancel();
      heard("Next");
      begin("new");
      call("new", "read_page", "fresh");
      complete("new");
      await setImmediate();
      expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
        { calls: [{ callId: "fresh" }] },
      ]);
      session.sendToolResults([{ callId: "fresh", output: "ok" }]);
      session.sendToolResults([{ callId: "stale", output: "late" }], {
        reply: false,
      });
      expect(socket.sent.slice(1)).toMatchObject([
        {
          item: {
            call_id: "stale",
            output: JSON.stringify({ error: "tool_not_available" }),
          },
        },
        { item: { call_id: "fresh", output: "ok" } },
        { type: "response.create" },
      ]);
      backend("new", { type: "response.created", response: { id: "res-new" } });
      complete("new");
      socket.receive({
        type: "session.output_transcript.delta",
        delta: "Done",
      });
      audio(400);
      audio(0, 9);
      await setImmediate();
      expect(events.at(-1)).toEqual({
        type: "response_finished",
        canceled: false,
      });
      await close();
    },
  );

  it("lets a new turn finish while a superseded backend request is still open", async () => {
    const { session, events, close } = await open();
    heard("First");
    begin("slow");
    session.cancel();
    heard("Next");
    begin("fast");
    call("fast", "read_page", "now");
    complete("fast");
    await setImmediate();
    session.sendToolResults([{ callId: "now", output: "ok" }]);
    expect(socket.sent.at(-1)).toMatchObject({
      type: "response.create",
      event_id: expect.any(String),
    });
    backend("fast", { type: "response.created", response: { id: "res-fast" } });
    complete("fast");
    socket.receive({ type: "session.output_transcript.delta", delta: "Done" });
    audio(800);
    audio(0, 9);
    await setImmediate();
    expect(events.at(-1)).toEqual({
      type: "response_finished",
      canceled: false,
    });
    call("slow", "send_message", "old");
    complete("slow");
    expect(socket.sent.at(-1)).toMatchObject({
      item: {
        call_id: "old",
        output: JSON.stringify({ error: "tool_not_available" }),
      },
    });
    await close();
  });

  it("cancels a deferred reply and lets an update run before stale work finishes", async () => {
    const { session, close } = await open();
    heard("First");
    begin("slow");
    begin("tool");
    call("tool", "read_page", "old");
    complete("tool");
    await setImmediate();
    session.respond();
    session.cancel();
    session.tell("Report the result", false, "update");
    complete("slow");
    session.sendToolResults([{ callId: "old", output: "late" }]);
    expect(
      socket.sent.filter((e) => e.type === "response.create"),
    ).toHaveLength(1);
    expect(
      socket.sent
        .filter((e) => e.type === "response.item.create")
        .map((e) => e.item),
    ).toMatchObject([
      {
        type: "function_call_output",
        call_id: "old",
        output: JSON.stringify({ error: "tool_not_available" }),
      },
      { type: "message", role: "developer" },
    ]);
    await close();
  });

  it.each(["quiet tool", "empty round"])(
    "flushes a single deferred response after the last %s",
    async (last) => {
      const { session, close } = await open();
      heard("Read messages");
      begin("one");
      begin("two");
      call("one", "search_messages", "first");
      complete("one");
      if (last === "quiet tool") {
        call("two", "read_page", "second");
        complete("two");
      }
      await setImmediate();
      session.sendToolResults([{ callId: "first", output: "answer" }]);
      session.respond();
      expect(socket.sent.some((e) => e.type === "response.create")).toBe(false);
      if (last === "quiet tool")
        session.sendToolResults([{ callId: "second", output: "quiet" }], {
          reply: false,
        });
      else complete("two");
      expect(
        socket.sent.filter((e) => e.type === "response.create"),
      ).toHaveLength(1);
      await close();
    },
  );

  it.each(["idle", "note"])(
    "requires fresh human speech for tools after a finished response (%s)",
    async (kind) => {
      const { session, events, close } = await open();
      heard("First");
      audio(500);
      audio(0, 9);
      await setImmediate();
      expect(events.at(-1)).toMatchObject({
        type: "response_finished",
        canceled: false,
      });
      if (kind === "note") session.note("Room context");
      begin("idle");
      call("idle", "append_pocket_note", "blocked");
      complete("idle");
      await setImmediate();
      expect(events.filter((e) => e.type === "function_calls")).toEqual([]);
      expect(socket.sent.at(-1)).toMatchObject({
        item: {
          call_id: "blocked",
          output: JSON.stringify({ error: "tool_not_available" }),
        },
      });
      heard("Take a note");
      begin("requested");
      call("requested", "append_pocket_note", "ok");
      complete("requested");
      await setImmediate();
      expect(events.filter((e) => e.type === "function_calls")).toMatchObject([
        { update: false, calls: [{ callId: "ok" }] },
      ]);
      await close();
    },
  );

  it("finishes an accepted, silent update after three seconds even without a delegation onset", async () => {
    const { session, events, close } = await open();
    session.tell("Report an update", false, "silent");
    backend("", { type: "response.created", response: { id: "res-" } });
    complete("");
    audio(0, 29);
    await setImmediate();
    expect(events).toEqual([{ type: "update_accepted", id: "silent" }]);
    audio(0, 21);
    await setImmediate();
    expect(events.filter((e) => e.type === "response_finished")).toEqual([
      { type: "response_finished", canceled: false, updateId: "silent" },
    ]);
    await close();
  });

  it.each(["gap", "drift"])(
    "recovers playback buffering after a clock %s",
    async (kind) => {
      let now = 1000;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      const { session, close } = await open();
      try {
        const tick = (ms: number, value = 0) => {
          now += ms;
          audio(value);
        };
        tick(100);
        if (kind === "gap") tick(1100);
        else for (let i = 0; i < 800; i++) tick(101);
        // A later jitter spike needs a cushion even after the clock drifted.
        tick(220);
        for (let i = 0; i < 20; i++) tick(100);
        tick(100, 600);
        expect(session.playbackBuffer.maxWaitMs).toBeGreaterThan(0);
        expect(session.playbackBuffer.maxWaitMs).toBeLessThanOrEqual(600);
      } finally {
        clock.mockRestore();
        await close();
      }
    },
  );

  it("lets a slow startup ping age out on a steady stream", async () => {
    let now = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const { session, close } = await open();
    try {
      now += 300;
      socket.emit("pong");
      for (let i = 0; i < 1200; i++) {
        now += 100;
        audio(0);
      }
      now += 100;
      audio(600);
      expect(session.playbackBuffer.maxWaitMs).toBeLessThan(150);
    } finally {
      clock.mockRestore();
      await close();
    }
  });

  it("does not ping a socket that closed before open", async () => {
    const opening = OpenAILiveSession.open({
      apiKey: "test",
      setup: Promise.resolve(setup),
    });
    const ping = vi.spyOn(socket, "ping");
    socket.terminate();
    await expect(opening).rejects.toMatchObject({ code: "live_socket_closed" });
    expect(ping).not.toHaveBeenCalled();
  });

  it("clears failed delegations and releases pending calls on a provider error", async () => {
    const { session, events, close } = await open();
    heard("First");
    begin("tool");
    call("tool", "read_page", "c1");
    complete("tool");
    socket.receive({
      type: "session.delegation.created",
      delegation: { id: "failed" },
    });
    socket.receive({ type: "error", error: { code: "temporary_failure" } });
    await setImmediate();
    expect(events.some((e) => e.type === "function_calls")).toBe(false);
    expect(socket.sent.at(-1)).toMatchObject({
      item: {
        call_id: "c1",
        output: JSON.stringify({ error: "tool_not_available" }),
      },
    });
    session.tell("Next update", false, "second");
    expect(socket.sent.at(-1)).toMatchObject({
      type: "response.create",
      event_id: expect.any(String),
    });
    await close();
  });

  it("does not leak provider details and treats invalid Responses setup as terminal", async () => {
    const { done } = await open();
    socket.receive({
      type: "error",
      error: { code: "responses_validation_failed", message: "private" },
    });
    await expect(done).rejects.toMatchObject({
      code: "live_session_rejected",
      transient: false,
    });
  });
});
