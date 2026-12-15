import { EventEmitter } from "node:events";

export let socket: FakeSocket;
function connected(connection: FakeSocket) {
  socket = connection;
}
export default class FakeSocket extends EventEmitter {
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  constructor(
    readonly url: string,
    readonly options: { headers: { Authorization: string } },
  ) {
    super();
    connected(this);
    queueMicrotask(() => this.emit("open"));
  }
  send(data: string) {
    const event = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(event);
    if (event.type === "session.start")
      queueMicrotask(() =>
        this.receive({
          type: "session.started",
          session: { model: "gpt-live-1.1" },
        }),
      );
  }
  ping() {}
  receive(event: object) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
  terminate() {
    this.readyState = 3;
    this.emit("close");
  }
}

export function audio(value: number, count = 1) {
  const delta = Buffer.from(new Int16Array(2400).fill(value).buffer).toString(
    "base64",
  );
  for (let i = 0; i < count; i++)
    socket.receive({ type: "session.output_audio.delta", delta });
}
export function heard(delta: string) {
  socket.receive({ type: "session.input_transcript.delta", delta });
}
export function backend(delegation_id: string, event: object) {
  socket.receive({ type: "response.event", delegation_id, event });
}
export function begin(id: string) {
  socket.receive({
    type: "session.delegation.created",
    delegation: { id, target: "responses" },
  });
  backend(id, { type: "response.created", response: { id: "res-" + id } });
}
export function call(id: string, name: string, call_id: string, args = "{}") {
  backend(id, {
    type: "response.output_item.done",
    item: { type: "function_call", name, call_id, arguments: args },
  });
}
export function complete(id: string) {
  backend(id, {
    type: "response.completed",
    response: { id: "res-" + id, output: [] },
  });
}
