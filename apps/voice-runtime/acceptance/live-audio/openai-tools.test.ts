import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { LiveSetup, LiveFunctionCall } from "../../src/live-session.js";
import { clientTools } from "../../src/live-worker.js";
import { OpenAILiveSession } from "../../src/openai-live.js";
import { xaiSpeedTool } from "../../src/xai-live.js";
import {
  begin,
  call,
  complete,
  heard,
  socket,
} from "../../test/openai-socket.js";

vi.mock("ws", () => import("../../test/openai-socket.js"));

// Use a real context's schemas, but never execute its tools or make a network
// connection. A local fixture can include optional providers and client tools.
const fixture = process.env.LIVE_CONTEXT_FILE;
it
  .skipIf(!fixture || process.env.LIVE_AUDIO_ENGINE !== "openai")
  .each(["web", "mobile"] as const)(
  "round-trips every enabled Grok tool through GPT-Live on %s",
  async (client) => {
    const context = JSON.parse(readFileSync(fixture!, "utf8")) as Pick<
      LiveSetup,
      "tools"
    >;
    expect(context.tools.length).toBeGreaterThan(0);
    const tools = [
      ...context.tools,
      ...clientTools(client, "openai"),
      xaiSpeedTool,
    ];
    expect(tools).toEqual([
      ...context.tools,
      ...clientTools(client, "xai"),
      xaiSpeedTool,
    ]);
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    const session = await OpenAILiveSession.open({
      apiKey: "test",
      setup: Promise.resolve({ tools, instructions: "Test", history: [] }),
    });
    const calls: LiveFunctionCall[] = [];
    const reading = (async () => {
      for await (const event of session.events())
        if (event.type === "function_calls") calls.push(...event.calls);
    })();
    try {
      const start = socket.sent[0]!.session as {
        instructions: string;
        delegation: { responses: { tools: unknown[] } };
      };
      expect(start.delegation.responses.tools).toEqual([
        ...tools.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          strict: false,
        })),
        { type: "web_search" },
      ]);
      for (const { name } of tools) {
        expect(start.instructions).toContain(name);
        heard("Test this tool");
        begin(name);
        call(name, name, name);
        complete(name);
        await setImmediate();
        expect(calls.splice(0)).toEqual([
          { name, callId: name, arguments: "{}" },
        ]);
        session.sendToolResults([{ callId: name, output: "ok" }], {
          reply: false,
        });
        expect(socket.sent.at(-1)).toMatchObject({
          type: "response.item.create",
          item: { type: "function_call_output", call_id: name, output: "ok" },
        });
      }
    } finally {
      const closing = session.close();
      socket.receive({ type: "session.closed" });
      await Promise.all([closing, reading]);
    }
  },
);
