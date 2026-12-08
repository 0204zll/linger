import { spawn as spawnProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import type { Logger } from "./log.js";

export interface IMsgAttachment {
  readonly filename?: string;
  readonly transfer_name?: string;
  readonly mime_type?: string;
  readonly total_bytes?: number;
  readonly is_sticker?: boolean;
  readonly missing?: boolean;
  readonly original_path?: string;
}

// A Messages row as `imsg rpc` reports it (docs/json.md); only the fields the
// channel reads.
export interface IMsgMessage {
  readonly id: number;
  readonly guid?: string;
  // Present only on edited or unsent updates of an earlier row.
  readonly type?: string;
  readonly is_from_me?: boolean;
  readonly is_group?: boolean;
  readonly sender?: string;
  readonly destination_caller_id?: string;
  readonly chat_id?: number;
  readonly chat_identifier?: string;
  readonly reply_to_guid?: string;
  readonly thread_originator_guid?: string;
  readonly reply_to_text?: string;
  readonly reply_to_sender?: string;
  readonly text?: string;
  readonly attachments?: readonly IMsgAttachment[];
}

export interface IMsgChatInfo {
  readonly service?: string;
  readonly identifier?: string;
  readonly accountLogin?: string;
  readonly lastAddressedHandle?: string;
}

export type IMsgSendTarget =
  | { readonly chatId: number }
  | { readonly to: string };

export interface IMsgSendOptions {
  readonly file?: string;
}

export type IMsgSendResult =
  | { readonly ok: true; readonly guid?: string }
  | {
      readonly ok: false;
      // The message was certainly not sent, so sending again cannot double it.
      readonly retrySafe: boolean;
      // No child could take the send (starting or restarting); nothing was
      // dispatched.
      readonly notRunning?: boolean;
    };

export interface IMsgWatch {
  // The highest row the channel finished with; a new child resumes after it.
  cursor(): number | undefined;
  message(message: IMsgMessage): void;
}

export interface IMessageTransport {
  start(watch: IMsgWatch): void;
  send(
    target: IMsgSendTarget,
    text: string,
    options?: IMsgSendOptions,
  ): Promise<IMsgSendResult>;
  // The chat's service (`iMessage`, `SMS`, ...), undefined when imsg has no
  // such chat or reports none; rejects when the lookup itself failed.
  chatService(chatId: number): Promise<string | undefined>;
  // Optional chat metadata (service plus local account/alias fields) from
  // `chats.get`; callers fall back to `chatService` when omitted.
  chatInfo?(chatId: number): Promise<IMsgChatInfo | undefined>;
  // Optional best-effort local iMessage account handles observed in chat.db;
  // returns undefined when imsg is unavailable so callers can retry later.
  localHandles?(): Promise<readonly string[] | undefined>;
  // Optional: re-issues watch.subscribe from `sinceRowid` after an inbound
  // queue overflow so dropped rows replay in order.
  resubscribe?(sinceRowid: number | undefined): void;
  stop(): Promise<void>;
}

export interface IMsgChild {
  readonly stdin: {
    write(chunk: string): boolean;
    end(): void;
    on(event: "error", listener: (error: Error) => void): unknown;
    readonly writableEnded?: boolean;
    readonly destroyed?: boolean;
  } | null;
  readonly stdout: {
    setEncoding(encoding: "utf8"): unknown;
    on(event: "data", listener: (chunk: string) => void): unknown;
  } | null;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type IMsgSpawn = (executable: string, args: string[]) => IMsgChild;

export interface IMsgRpcOptions {
  readonly executable: string;
  readonly log: Logger;
  readonly spawn?: IMsgSpawn;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly requestTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

// JSON-RPC error codes imsg uses for sends (docs/rpc.md).
const MAY_HAVE_COMPLETED = -32001;
const LANE_POISONED = -32004;
const INTERNAL = -32603;
const INVALID_PARAMS = -32602;
// Local only: the request was never written to a child.
const NOT_RUNNING = -32099;

const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 30_000;
// A child that ran this long counts as healthy again for the backoff.
const HEALTHY_MS = 60_000;

interface Pending {
  resolve(value: unknown): void;
  reject(error: RpcError): void;
  timer: NodeJS.Timeout;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

function spawnImsg(executable: string, args: string[]): IMsgChild {
  // stderr carries diagnostics that can quote messages, so it is dropped.
  return spawnProcess(executable, args, {
    stdio: ["pipe", "pipe", "ignore"],
  });
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch(() => undefined);
}

// Supervises one `imsg rpc` child: a line-delimited JSON-RPC client with a
// watch subscription that survives overflows and restarts.
export class IMsgRpc implements IMessageTransport {
  readonly #options: IMsgRpcOptions;
  readonly #spawn: IMsgSpawn;
  readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #stopping = new AbortController();
  #watch: IMsgWatch | undefined;
  #child: IMsgChild | undefined;
  // The current child's stdin was closed; it takes no more requests.
  #closing = false;
  #exited: Promise<void> = Promise.resolve();
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #subscription: number | undefined;
  #pendingSubscribeId: number | undefined;
  #latestSubscribeId: number | undefined;
  #failures = 0;
  #supervisor: Promise<void> | undefined;

  constructor(options: IMsgRpcOptions) {
    this.#options = options;
    this.#spawn = options.spawn ?? spawnImsg;
    this.#wait = options.wait ?? abortableDelay;
  }

  start(watch: IMsgWatch): void {
    this.#watch = watch;
    this.#supervisor ??= this.#supervise();
  }

  resubscribe(sinceRowid: number | undefined): void {
    if (this.#stopping.signal.aborted || !this.#child || this.#closing) return;
    const prev = this.#subscription;
    if (prev !== undefined) {
      this.#request("watch.unsubscribe", { subscription: prev }).catch(
        () => undefined,
      );
    }
    this.#subscribe(sinceRowid);
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    const child = this.#child;
    if (child) {
      // imsg drains accepted requests and exits once stdin closes.
      this.#closing = true;
      child.stdin?.end();
      const timeout = this.#options.stopTimeoutMs ?? 5_000;
      const stopTimer = new AbortController();
      const killed = await Promise.race([
        this.#exited.then(() => {
          stopTimer.abort();
          return false;
        }),
        delay(timeout, true, { signal: stopTimer.signal, ref: false }).catch(
          () => false,
        ),
      ]);
      if (killed) child.kill("SIGKILL");
    }
    await this.#supervisor;
  }

  async send(
    target: IMsgSendTarget,
    text: string,
    options?: IMsgSendOptions,
  ): Promise<IMsgSendResult> {
    const file = options?.file;
    const params: Record<string, unknown> =
      "chatId" in target
        ? { chat_id: target.chatId }
        : { to: target.to, service: "imessage" };
    if (text) params.text = text;
    if (file) params.file = file;
    try {
      const response = (await this.#request("send", params)) as
        | { guid?: unknown; message_guid?: unknown }
        | undefined;
      const rawGuid =
        typeof response?.guid === "string"
          ? response.guid.trim()
          : typeof response?.message_guid === "string"
            ? response.message_guid.trim()
            : "";
      return { ok: true, ...(rawGuid ? { guid: rawGuid } : {}) };
    } catch (error) {
      if (!(error instanceof RpcError)) return { ok: false, retrySafe: false };
      if (error.code === NOT_RUNNING)
        return { ok: false, retrySafe: true, notRunning: true };
      // imsg refuses every later send until the child restarts.
      if (error.code === LANE_POISONED) this.#restart("lane_poisoned");
      const data = error.data;
      const retrySafe =
        data && typeof data === "object"
          ? (data as { retry_safe?: unknown }).retry_safe === true
          : // Without delivery data imsg refused the request before
            // dispatch; only these codes may hide a dispatched send.
            error.code !== MAY_HAVE_COMPLETED && error.code !== INTERNAL;
      this.#options.log.warn("imessage.send_failed", {
        code: error.code,
        retry_safe: retrySafe,
        disposition:
          data && typeof data === "object"
            ? (data as { disposition?: unknown }).disposition
            : undefined,
      });
      return { ok: false, retrySafe };
    }
  }

  async chatInfo(chatId: number): Promise<IMsgChatInfo | undefined> {
    try {
      const chat = (await this.#request("chats.get", { chat_id: chatId })) as {
        service?: unknown;
        identifier?: unknown;
        account_login?: unknown;
        last_addressed_handle?: unknown;
      };
      if (!chat || typeof chat !== "object") return undefined;
      const service =
        typeof chat.service === "string" ? chat.service : undefined;
      const identifier =
        typeof chat.identifier === "string" && chat.identifier.trim()
          ? chat.identifier.trim()
          : undefined;
      const accountLogin =
        typeof chat.account_login === "string" && chat.account_login.trim()
          ? chat.account_login.trim()
          : undefined;
      const lastAddressedHandle =
        typeof chat.last_addressed_handle === "string" &&
        chat.last_addressed_handle.trim()
          ? chat.last_addressed_handle.trim()
          : undefined;
      if (!service && !identifier && !accountLogin && !lastAddressedHandle)
        return undefined;
      return {
        ...(service ? { service } : {}),
        ...(identifier ? { identifier } : {}),
        ...(accountLogin ? { accountLogin } : {}),
        ...(lastAddressedHandle ? { lastAddressedHandle } : {}),
      };
    } catch (error) {
      // imsg answers an unknown chat with invalid params; that is an answer,
      // not a failed lookup.
      if (error instanceof RpcError && error.code === INVALID_PARAMS)
        return undefined;
      throw error;
    }
  }

  async chatService(chatId: number): Promise<string | undefined> {
    return (await this.chatInfo(chatId))?.service;
  }

  async localHandles(): Promise<readonly string[] | undefined> {
    try {
      const result = (await this.#request("chats.list", { limit: 100 })) as {
        chats?: unknown;
      };
      const chats = Array.isArray(result)
        ? result
        : Array.isArray(result?.chats)
          ? result.chats
          : [];
      const handles: string[] = [];
      for (const item of chats) {
        if (!item || typeof item !== "object") continue;
        const chat = item as {
          service?: unknown;
          account_login?: unknown;
          last_addressed_handle?: unknown;
        };
        if (
          typeof chat.service === "string" &&
          chat.service.toLowerCase() !== "imessage"
        )
          continue;
        for (const raw of [chat.account_login, chat.last_addressed_handle]) {
          const trimmed = typeof raw === "string" ? raw.trim() : "";
          if (trimmed && !handles.includes(trimmed)) handles.push(trimmed);
        }
      }
      return handles;
    } catch {
      return undefined;
    }
  }

  async #supervise(): Promise<void> {
    const signal = this.#stopping.signal;
    while (!signal.aborted) {
      const started = Date.now();
      await this.#runChild();
      if (signal.aborted) return;
      if (Date.now() - started >= HEALTHY_MS) this.#failures = 0;
      const wait = Math.min(
        RESTART_MIN_MS * 2 ** this.#failures,
        RESTART_MAX_MS,
      );
      this.#failures += 1;
      this.#options.log.warn("imessage.imsg_restarting", { wait_ms: wait });
      await this.#wait(wait, signal);
    }
  }

  // Runs one child until it exits.
  async #runChild(): Promise<void> {
    let child: IMsgChild;
    try {
      child = this.#spawn(this.#options.executable, ["rpc"]);
    } catch (error) {
      this.#options.log.warn("imessage.imsg_spawn_failed", {
        error: String(error),
      });
      return;
    }
    this.#child = child;
    this.#closing = false;
    this.#subscription = undefined;
    this.#pendingSubscribeId = undefined;
    this.#latestSubscribeId = undefined;
    // A write after the child exited fails with EPIPE; exit reports that.
    child.stdin?.on("error", (error) =>
      this.#options.log.info("imessage.imsg_stdin_error", {
        code: (error as NodeJS.ErrnoException).code,
      }),
    );
    const MAX_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024;
    let buffered = "";
    const exited = new Promise<void>((resolve) => {
      let done = false;
      const finish = (code: number | null, error?: Error): void => {
        if (done) return;
        done = true;
        this.#child = undefined;
        for (const [id, pending] of this.#pending) {
          clearTimeout(pending.timer);
          // The child is gone, so whether a send ran is unknown.
          pending.reject(new RpcError(INTERNAL, "imsg exited"));
          this.#pending.delete(id);
        }
        this.#options.log.info("imessage.imsg_exited", {
          code,
          ...(error ? { error: error.message } : {}),
        });
        resolve();
      };
      child.on("exit", (code) => finish(code));
      child.on("error", (error) => finish(null, error));
    });
    this.#exited = exited;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      buffered += chunk;
      if (buffered.length > MAX_STDOUT_BUFFER_CHARS) {
        buffered = "";
        this.#options.log.warn("imessage.imsg_stdout_overflow", {});
        this.#restart("stdout_overflow");
        return;
      }
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) this.#receive(line);
      }
    });
    this.#subscribe(this.#watch?.cursor());
    await exited;
  }

  #subscribe(sinceRowid: number | undefined): void {
    this.#subscription = undefined;
    const { id, promise } = this.#sendRequest("watch.subscribe", {
      attachments: true,
      // Omitted on the first start: the watch begins at the current tail, so
      // history is never replayed.
      ...(sinceRowid && sinceRowid > 0 ? { since_rowid: sinceRowid } : {}),
    });
    this.#pendingSubscribeId = id;
    this.#latestSubscribeId = id;
    promise.then(
      (result) => {
        const subId = (result as { subscription?: unknown })?.subscription;
        if (id === undefined || id !== this.#latestSubscribeId) {
          // Superseded by a newer resubscribe(); unsubscribe the stale stream.
          if (typeof subId === "number") {
            this.#request("watch.unsubscribe", { subscription: subId }).catch(
              () => undefined,
            );
          }
          return;
        }
        if (typeof subId === "number") this.#subscription = subId;
        this.#options.log.info("imessage.watch_subscribed", {
          resumed: sinceRowid !== undefined && sinceRowid > 0,
        });
      },
      (error: unknown) => {
        if (this.#pendingSubscribeId === id) {
          this.#pendingSubscribeId = undefined;
        }
        if (id !== undefined && id !== this.#latestSubscribeId) {
          return;
        }
        // Usually the Messages database is not readable yet; a new child
        // tries again after the backoff.
        this.#options.log.warn("imessage.watch_failed", {
          code: error instanceof RpcError ? error.code : undefined,
        });
        this.#restart("watch_failed");
      },
    );
  }

  #restart(reason: string): void {
    const child = this.#child;
    if (!child || this.#closing) return;
    this.#options.log.warn("imessage.imsg_restart", { reason });
    this.#closing = true;
    child.stdin?.end();
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      this.#options.stopTimeoutMs ?? 5_000,
    );
    timer.unref?.();
    void this.#exited.then(() => clearTimeout(timer));
  }

  #request(method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.#sendRequest(method, params).promise;
  }

  #sendRequest(
    method: string,
    params: Record<string, unknown>,
  ): { readonly id: number | undefined; readonly promise: Promise<unknown> } {
    const child = this.#child;
    const stdin = child?.stdin;
    if (!stdin || this.#closing || stdin.writableEnded || stdin.destroyed) {
      return {
        id: undefined,
        promise: Promise.reject(
          new RpcError(NOT_RUNNING, "imsg is not running"),
        ),
      };
    }
    const id = this.#nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        // No answer: a send may still run, so this is not retry-safe.
        reject(new RpcError(INTERNAL, `imsg ${method} timed out`));
      }, this.#options.requestTimeoutMs ?? 60_000);
      this.#pending.set(id, { resolve, reject, timer });
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
    return { id, promise };
  }

  #receive(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#options.log.warn("imessage.imsg_bad_line", {});
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.#options.log.warn("imessage.imsg_bad_line", {});
      return;
    }
    const record = parsed as {
      id?: unknown;
      method?: unknown;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { code?: unknown; message?: unknown; data?: unknown };
    };
    if (typeof record.id === "number" && !record.method) {
      const pending = this.#pending.get(record.id);
      if (!pending) return;
      this.#pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.error)
        pending.reject(
          new RpcError(
            typeof record.error.code === "number"
              ? record.error.code
              : INTERNAL,
            String(record.error.message ?? "imsg error"),
            record.error.data,
          ),
        );
      else {
        // Set #subscription synchronously before resolving so messages arriving
        // in the same stdout chunk as the watch.subscribe response are not dropped.
        if (record.id === this.#pendingSubscribeId) {
          this.#pendingSubscribeId = undefined;
          const subId = (record.result as { subscription?: unknown })
            ?.subscription;
          if (typeof subId === "number") this.#subscription = subId;
        }
        pending.resolve(record.result);
      }
      return;
    }
    const params = record.params ?? {};
    if (params.subscription !== this.#subscription) return;
    if (record.method === "message") {
      const message = params.message as IMsgMessage | undefined;
      if (message && typeof message.id === "number")
        this.#watch?.message(message);
    } else if (record.method === "watch.overflow") {
      const resume = params.resume_after_rowid;
      this.#options.log.warn("imessage.watch_overflow", {});
      this.#subscribe(
        typeof resume === "number" ? resume : this.#watch?.cursor(),
      );
    }
  }
}
