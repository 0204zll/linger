import { randomBytes } from "node:crypto";

import type {
  IMessageAction,
  IMessageBridgeState,
  IMessagePatch,
  IMessageRuntimeError,
  IMessageRuntimeState,
  IMessageSetResult,
  IMessageStatus,
} from "../shared/api.js";
import { IMessageHandlesError, normalizeIMessageHandles } from "./config.js";
import type { IMessageChecks } from "./imessage-permissions.js";
import { IMsgRuntimeError } from "./imsg-runtime.js";
import { SETTINGS_URL } from "./mac-permissions.js";
import type { ChannelStateReset } from "./imessage-state.js";
import type { Module, ModuleContext } from "./modules.js";

export interface IMessageModuleOptions {
  readonly runtime: {
    installed(): Promise<boolean>;
    ensure(signal?: AbortSignal): Promise<string>;
    executable(): string;
  };
  readonly permissions: {
    checks(): Promise<IMessageChecks>;
    requestAutomation(): Promise<void>;
  };
  readonly openExternal: (url: string) => Promise<void>;
  // Builds the bridge for these handles; it reports its state through
  // `onState`.
  readonly createBridge: (input: {
    handles: readonly string[];
    selfHandles: () => readonly string[];
    executable: string;
    onState: (state: Exclude<IMessageBridgeState, "stopped">) => void;
    pairing: IMessagePairingHooks;
  }) => IMessageBridge;
  // The bridge's stored cursors and reply target; changed only while no
  // bridge runs.
  readonly channelState: ChannelStateReset;
}

export interface IMessageBridge {
  start(): void;
  stop(): Promise<void>;
}

// How the bridge learns the active pairing code and reports the handle it
// arrived from or failed attempts against it.
export interface IMessagePairingHooks {
  code(): string | undefined;
  paired(handle: string, beforeRestart?: () => Promise<void>): boolean | void;
  failedAttempt?(): void;
  // The code arrived from this Mac's own Apple ID, so it cannot pair.
  sameAppleId?(): void;
}

// Long enough to scan the QR code and send; short enough that an unused code
// expires promptly.
export const IMESSAGE_PAIRING_TTL_MS = 5 * 60_000;
export const IMESSAGE_PAIRING_MAX_FAILURES = 5;

// Opens the Messages app; its iMessage settings have no deep link.
const MESSAGES_URL = "messages://";

const UNCHECKED: IMessageChecks = {
  fullDisk: "unknown",
  messagesAutomation: "unknown",
  iMessageSignedIn: "unknown",
};

// The iMessage channel's settings, the imsg runtime and the macOS checks it
// needs, as one status view for the page.
export class IMessageModule implements Module {
  readonly name = "IMessage";
  readonly dependsOn: readonly string[] = [];
  readonly #options: IMessageModuleOptions;
  #ctx: ModuleContext | undefined;
  #runtime: IMessageRuntimeState = "missing";
  #runtimeError: IMessageRuntimeError | undefined;
  #checks: IMessageChecks = UNCHECKED;
  #probing: Promise<IMessageStatus> | undefined;
  #last = "";
  #bridge: IMessageBridge | undefined;
  #bridgeHandles = "";
  #serverEpoch = 0;
  #bridgeState: IMessageBridgeState = "stopped";
  // Starts and stops run one after another.
  #bridgeChange: Promise<void> = Promise.resolve();
  readonly #unsubscribe: (() => void)[] = [];
  readonly #stopping = new AbortController();
  #stopped = false;
  // What the next stop must forget: the reply target after new handles, or
  // everything after the switch was turned off.
  #forget: "none" | "target" | "all" = "none";
  #pairing:
    | { code: string; expiresAt: number; failures: number; sameAppleId?: true }
    | undefined;
  #pairingTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: IMessageModuleOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const restartOnServerChange = (): void => {
      if (!this.#bridge && !this.#bridgeHandles) return;
      this.#serverEpoch += 1;
      this.#syncBridge();
    };
    this.#unsubscribe.push(
      // A server change or local port move drops the old connection and
      // reconnects against the active server and signed-in account.
      ctx.bus.on("server.changed", restartOnServerChange),
      ctx.bus.on("server.moved", restartOnServerChange),
    );
    this.#runtime = (await this.#options.runtime.installed())
      ? "ready"
      : "missing";
    this.#publish();
    // An app update can pin a newer imsg, so an enabled channel installs it.
    if (ctx.config.get().imessage.enabled) this.#install();
    this.refresh().catch((error: unknown) =>
      ctx.log.warn("imessage.check_failed", { error: String(error) }),
    );
  }

  async stop(): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#endPairing();
    this.#stopped = true;
    this.#stopping.abort();
    this.#bridgeChange = this.#bridgeChange.then(() => this.#stopBridge());
    await this.#bridgeChange;
  }

  status(): IMessageStatus {
    const { enabled, handles } = this.#ctx!.config.get().imessage;
    const checks = this.#checks;
    const pairing = this.#activePairing(false);
    return {
      enabled,
      handles,
      runtime: this.#runtime,
      ...(this.#runtimeError ? { runtimeError: this.#runtimeError } : {}),
      ...checks,
      ready: this.#ready(),
      bridge: this.#bridgeState,
      ...(pairing
        ? {
            pairing: {
              code: pairing.code,
              expiresAt: new Date(pairing.expiresAt).toISOString(),
              ...(pairing.sameAppleId ? { sameAppleId: true } : {}),
            },
          }
        : {}),
    };
  }

  #ready(): boolean {
    const { enabled, handles } = this.#ctx!.config.get().imessage;
    const checks = this.#checks;
    return (
      enabled &&
      this.#runtime === "ready" &&
      checks.fullDisk === "granted" &&
      checks.messagesAutomation === "granted" &&
      checks.iMessageSignedIn === "yes" &&
      handles.length > 0
    );
  }

  // Starting needs every check passed; only a clear negative stops a
  // running bridge, so a check that could not answer this time (`unknown`,
  // e.g. an osascript timeout) keeps the previous decision.
  #shouldRun(): boolean {
    const { enabled, handles } = this.#ctx!.config.get().imessage;
    const checks = this.#checks;
    const pairing = this.#activePairing(false);
    if (
      !enabled ||
      (handles.length === 0 && !pairing) ||
      this.#runtime !== "ready" ||
      checks.fullDisk === "denied" ||
      checks.fullDisk === "messagesNotSetUp" ||
      checks.messagesAutomation === "denied" ||
      checks.iMessageSignedIn === "no"
    )
      return false;
    const pairingReady =
      Boolean(pairing) &&
      checks.fullDisk === "granted" &&
      checks.messagesAutomation === "granted" &&
      checks.iMessageSignedIn === "yes";
    return (
      this.#ready() ||
      pairingReady ||
      this.#bridge !== undefined ||
      this.#bridgeHandles !== ""
    );
  }

  // Runs the bridge while the channel should run, with the current
  // handles.
  #syncBridge(): void {
    const create = this.#options.createBridge;
    if (this.#stopped) return;
    const want = this.#shouldRun()
      ? `${String(this.#serverEpoch)}:${JSON.stringify(this.#ctx!.config.get().imessage.handles)}`
      : "";
    if (want === this.#bridgeHandles) return;
    this.#bridgeHandles = want;
    this.#bridgeChange = this.#bridgeChange.then(async () => {
      await this.#stopBridge();
      this.#resetChannelState();
      if (!want || want !== this.#bridgeHandles) return;
      const ctx = this.#ctx!;
      const bridge = create({
        handles: ctx.config.get().imessage.handles,
        selfHandles: () => this.#selfHandles(),
        executable: this.#options.runtime.executable(),
        onState: (state) => {
          if (this.#bridge !== bridge) return;
          this.#bridgeState = state;
          this.#publish();
        },
        pairing: {
          code: () => this.#activePairing(true)?.code,
          paired: (handle, beforeRestart) =>
            this.#paired(handle, beforeRestart),
          failedAttempt: () => this.#pairingFailedAttempt(),
          sameAppleId: () => this.#pairingFromSameAppleId(),
        },
      });
      this.#bridge = bridge;
      ctx.log.info("imessage.bridge_started", {});
      bridge.start();
    });
  }

  // Runs only between a stop and the next start.
  #resetChannelState(): void {
    const reset = this.#options.channelState;
    const { enabled } = this.#ctx!.config.get().imessage;
    try {
      if (this.#forget === "all" || (!enabled && this.#forget !== "none")) {
        // Off and on again starts at the current ends: no backlog either way.
        reset.clear();
        this.#ctx!.log.info("imessage.channel_state_cleared", {});
      } else if (this.#forget === "target") reset.resetTarget();
      this.#forget = "none";
    } catch (error) {
      this.#ctx!.log.warn("imessage.channel_state_reset_failed", {
        error: (error as NodeJS.ErrnoException).code ?? String(error),
      });
    }
  }

  async #stopBridge(): Promise<void> {
    const bridge = this.#bridge;
    if (!bridge) return;
    this.#bridge = undefined;
    try {
      await bridge.stop();
    } catch (error) {
      this.#ctx?.log.warn("imessage.bridge_stop_failed", {
        error: String(error),
      });
    }
    this.#ctx?.log.info("imessage.bridge_stopped", {});
    this.#bridgeState = "stopped";
    this.#publish();
  }

  // Checks again; a call while a check runs shares it.
  refresh(): Promise<IMessageStatus> {
    this.#probing ??= this.#options.permissions
      .checks()
      .then((checks) => {
        this.#checks = checks;
        this.#publish();
        return this.status();
      })
      .finally(() => {
        this.#probing = undefined;
      });
    return this.#probing;
  }

  set(patch: IMessagePatch): IMessageSetResult {
    const ctx = this.#ctx!;
    const current = ctx.config.get().imessage;
    let handles = current.handles;
    if (patch.handles) {
      try {
        handles = normalizeIMessageHandles(patch.handles);
      } catch (error) {
        if (!(error instanceof IMessageHandlesError)) throw error;
        return { ok: false, code: error.code, message: error.message };
      }
    }
    const enabled = patch.enabled ?? current.enabled;
    ctx.config.update({ imessage: { ...current, enabled, handles } });
    if (enabled !== current.enabled)
      ctx.log.info("imessage.enabled_changed", { enabled });
    if (JSON.stringify(handles) !== JSON.stringify(current.handles))
      ctx.log.info("imessage.handles_changed", { count: handles.length });
    if (enabled && !current.enabled) {
      this.#install();
      // Checks skipped while off would read as not yet allowed.
      this.refresh().catch((error: unknown) =>
        ctx.log.warn("imessage.check_failed", { error: String(error) }),
      );
    }
    if (!enabled) this.#endPairing();
    if (!enabled && current.enabled) this.#forget = "all";
    else if (
      JSON.stringify(handles) !== JSON.stringify(current.handles) &&
      this.#forget === "none"
    )
      this.#forget = "target";
    this.#publish();
    // Turning off with no bridge running clears at once; a running one is
    // cleared after it stopped.
    this.#bridgeChange = this.#bridgeChange.then(() => {
      if (!this.#bridge) this.#resetChannelState();
    });
    return { ok: true, status: this.status() };
  }

  async act(action: IMessageAction): Promise<IMessageStatus> {
    switch (action) {
      case "request_automation":
        await this.#options.permissions.requestAutomation();
        return this.refresh();
      case "open_full_disk_settings":
        await this.#options.openExternal(SETTINGS_URL["full-disk"]);
        return this.status();
      case "open_automation_settings":
        await this.#options.openExternal(SETTINGS_URL.automation);
        return this.status();
      case "open_messages":
        await this.#options.openExternal(MESSAGES_URL);
        return this.status();
      case "retry_install":
        this.#install();
        return this.status();
      case "start_pairing":
        this.#startPairing();
        return this.status();
    }
  }

  // A fresh 128-bit pairing token for the QR code; the previous one stops working.
  #startPairing(): void {
    if (!this.#ctx!.config.get().imessage.enabled) return;
    clearTimeout(this.#pairingTimer);
    this.#pairing = {
      code: randomBytes(16).toString("hex"),
      expiresAt: Date.now() + IMESSAGE_PAIRING_TTL_MS,
      failures: 0,
    };
    this.#pairingTimer = setTimeout(() => {
      this.#endPairing();
      this.#publish();
    }, IMESSAGE_PAIRING_TTL_MS);
    this.#pairingTimer.unref?.();
    this.#ctx!.log.info("imessage.pairing_started", {});
    this.#publish();
  }

  #activePairing(
    publishOnExpire: boolean,
  ):
    | { code: string; expiresAt: number; failures: number; sameAppleId?: true }
    | undefined {
    if (this.#pairing && Date.now() >= this.#pairing.expiresAt) {
      this.#endPairing();
      if (publishOnExpire) this.#publish();
    }
    return this.#pairing;
  }

  #pairingFailedAttempt(): void {
    const pairing = this.#activePairing(true);
    if (!pairing) return;
    pairing.failures += 1;
    if (pairing.failures >= IMESSAGE_PAIRING_MAX_FAILURES) {
      this.#ctx!.log.warn("imessage.pairing_locked", {
        failures: pairing.failures,
      });
      this.#endPairing();
      this.#publish();
    }
  }

  #pairingFromSameAppleId(): void {
    const pairing = this.#activePairing(true);
    if (!pairing || pairing.sameAppleId) return;
    pairing.sameAppleId = true;
    this.#ctx!.log.info("imessage.pairing_same_apple_id", {});
    this.#publish();
  }

  #endPairing(): void {
    clearTimeout(this.#pairingTimer);
    this.#pairingTimer = undefined;
    this.#pairing = undefined;
  }

  // The code came back from a handle: validate and save it before letting the
  // live bridge send the post-pairing greeting and restart with the new handle.
  #paired(handle: string, beforeRestart?: () => Promise<void>): boolean {
    if (!this.#activePairing(true)) return false;
    const { handles } = this.#ctx!.config.get().imessage;
    try {
      normalizeIMessageHandles([...handles, handle]);
    } catch (error) {
      if (!(error instanceof IMessageHandlesError)) throw error;
      this.#endPairing();
      this.#ctx!.log.warn("imessage.pairing_handle_rejected", {
        code: error.code,
      });
      this.#publish();
      return false;
    }
    let shouldGreet = false;
    if (beforeRestart) {
      this.#bridgeChange = this.#bridgeChange.then(() =>
        shouldGreet
          ? beforeRestart().catch(() => undefined)
          : Promise.resolve(),
      );
    }
    this.#endPairing();
    this.#ctx!.log.info("imessage.paired", {});
    const result = this.set({ handles: [...handles, handle] });
    if (!result.ok) {
      this.#ctx!.log.warn("imessage.pairing_handle_rejected", {
        code: result.code,
      });
      return false;
    }
    shouldGreet = true;
    return true;
  }

  #install(): void {
    const ctx = this.#ctx!;
    if (this.#runtime === "installing") return;
    this.#runtime = "installing";
    this.#runtimeError = undefined;
    this.#publish();
    this.#options.runtime.ensure(this.#stopping.signal).then(
      () => {
        if (this.#stopped) return;
        this.#runtime = "ready";
        ctx.log.info("imessage.runtime_ready", {});
        this.#publish();
      },
      (error: unknown) => {
        if (this.#stopped) return;
        this.#runtime = "failed";
        this.#runtimeError =
          error instanceof IMsgRuntimeError ? error.code : "download_failed";
        ctx.log.warn("imessage.runtime_failed", {
          code: this.#runtimeError,
          error: error instanceof Error ? error.message : String(error),
        });
        this.#publish();
      },
    );
  }

  #selfHandles(): readonly string[] {
    const account = this.#checks.iMessageAccount;
    if (!account) return [];
    return account
      .split(" · ")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  // Emits only when the view changed.
  #publish(): void {
    this.#syncBridge();
    const status = this.status();
    const key = JSON.stringify(status);
    if (key === this.#last) return;
    this.#last = key;
    this.#ctx!.bus.emit("imessage.changed", status);
  }
}
