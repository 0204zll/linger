import { describe, expect, it, vi } from "vitest";

import { LingerExtensionController } from "../src/background.js";
import type { RelayChannel } from "../src/channel.js";
import type {
  ChromeApi,
  ChromeEvent,
  ChromeMessageSender,
  ChromePort,
  ChromeTab,
} from "../src/chrome-types.js";
import { renderPopup } from "../src/ui/popup.js";

class TestEvent<TArgs extends unknown[]> implements ChromeEvent<TArgs> {
  readonly #listeners = new Set<(...args: TArgs) => void>();

  get size(): number {
    return this.#listeners.size;
  }

  addListener(callback: (...args: TArgs) => void): void {
    this.#listeners.add(callback);
  }

  removeListener(callback: (...args: TArgs) => void): void {
    this.#listeners.delete(callback);
  }

  emit(...args: TArgs): void {
    for (const listener of [...this.#listeners]) {
      listener(...args);
    }
  }
}

class StubChannel implements RelayChannel {
  closed = false;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;

  sendEvent(_method: string, _params: unknown[]): void {}

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
}

class FakeElement {
  id = "";
  className = "";
  textContent = "";
  type = "";
  disabled = false;
  onclick: (() => void) | null = null;
  readonly children: FakeElement[] = [];
  readonly #classes = new Set<string>();
  readonly #listeners = new Map<string, Array<() => void>>();

  readonly classList = {
    add: (...names: string[]) => {
      for (const name of names) this.#classes.add(name);
    },
    remove: (...names: string[]) => {
      for (const name of names) this.#classes.delete(name);
    },
    contains: (name: string) => this.#classes.has(name),
  };

  setAttribute(_name: string, _value: string): void {}

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  appendChild(node: FakeElement): FakeElement {
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  addEventListener(event: string, listener: () => void): void {
    const existing = this.#listeners.get(event) ?? [];
    existing.push(listener);
    this.#listeners.set(event, existing);
  }

  click(): void {
    if (this.disabled) return;
    this.onclick?.();
    for (const listener of this.#listeners.get("click") ?? []) {
      listener();
    }
  }
}

function createPopupDomFixture() {
  const elements = new Map<string, FakeElement>();
  for (const id of [
    "status-dot",
    "status-text",
    "status-sub",
    "pending-section",
    "pending-label",
    "pending-code",
    "open-pair-btn",
    "sessions-section",
    "sessions-list",
    "stop-all-divider",
    "stop-all-btn",
    "manage-btn",
    "file-access-btn",
  ]) {
    const el = new FakeElement();
    el.id = id;
    elements.set(id, el);
  }
  const fakeDocument = {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (_tag: string) => new FakeElement(),
  };
  return { elements, fakeDocument };
}

describe("LingerExtensionController & popup", () => {
  it("returns getManageState immediately even when native hello hangs and registers no dead action.onClicked listener", async () => {
    const onMessage = new TestEvent<
      [unknown, ChromeMessageSender, (response?: unknown) => void]
    >();
    const onClicked = new TestEvent<[ChromeTab]>();
    const portOnMessage = new TestEvent<[unknown]>();
    const portOnDisconnect = new TestEvent<[ChromePort]>();
    const port: ChromePort = {
      name: "com.heylinger.computer",
      postMessage: vi.fn(),
      disconnect: () => portOnDisconnect.emit(port),
      onMessage: portOnMessage,
      onDisconnect: portOnDisconnect,
    };

    let nextTabId = 200;
    const tabs = new Map<number, ChromeTab>();
    const localStore = new Map<string, unknown>([
      [
        "lingerGrants",
        [
          {
            grantId: "grant-1",
            computerId: "comp-1",
            computerName: "My Mac",
            approvedAt: "2026-01-01T00:00:00Z",
          },
        ],
      ],
    ]);
    const sessionStore = new Map<string, unknown>();

    // Native sendNativeMessage intentionally never invokes its callback (simulating a hung hello).
    const nativeRequests: unknown[] = [];
    const api: ChromeApi = {
      runtime: {
        id: "dlcekmdooeiimphejbclfcgfcgdamaee",
        getURL: (p) =>
          `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
        getManifest: () => ({ version: "0.1.0", name: "Linger" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        sendMessage: async () => ({}),
        sendNativeMessage: (_host, message, _cb) => {
          nativeRequests.push(message);
        },
        connectNative: () => port,
        onInstalled: new TestEvent<[{ reason: string }]>(),
        onStartup: new TestEvent<[]>(),
        onMessage,
      },
      extension: {
        isAllowedFileSchemeAccess: async () => true,
      },
      action: {
        setIcon: async () => {},
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
        onClicked,
      },
      tabs: {
        create: async (props) => {
          const id = ++nextTabId;
          const tab: ChromeTab = {
            id,
            windowId: props.windowId ?? 1,
            url: props.url ?? "about:blank",
            active: props.active ?? false,
          };
          tabs.set(id, tab);
          return tab;
        },
        get: async (tabId) => {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error("Missing tab");
          return tab;
        },
        query: async () => [...tabs.values()],
        update: async (tabId, props) => ({
          ...(tabs.get(tabId) ?? { id: tabId, windowId: 1 }),
          ...props,
        }),
        remove: async () => {},
        group: async () => 5,
        ungroup: async () => {},
        onCreated: new TestEvent<[ChromeTab]>(),
        onRemoved: new TestEvent(),
        onUpdated: new TestEvent(),
        onActivated: new TestEvent(),
      },
      tabGroups: {
        query: async () => [],
        update: async (id, props) => ({
          id,
          windowId: 1,
          color: props.color ?? "purple",
          title: props.title,
        }),
        onRemoved: new TestEvent(),
      },
      windows: {
        get: async (id) => ({ id, type: "normal", state: "normal" }),
        getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
        getLastFocused: async () => ({
          id: 1,
          type: "normal",
          state: "normal",
        }),
        getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
        update: async (id) => ({ id, type: "normal", state: "normal" }),
        onFocusChanged: new TestEvent<[number]>(),
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
        getTargets: async () => [],
        onEvent: new TestEvent(),
        onDetach: new TestEvent(),
      },
      storage: {
        local: {
          get: async (key) =>
            typeof key === "string" ? { [key]: localStore.get(key) } : {},
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) localStore.set(k, v);
          },
          remove: async (key) => {
            for (const k of Array.isArray(key) ? key : [key]) {
              localStore.delete(k);
            }
          },
        },
        session: {
          get: async (key) =>
            typeof key === "string" ? { [key]: sessionStore.get(key) } : {},
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (key) => {
            for (const k of Array.isArray(key) ? key : [key]) {
              sessionStore.delete(k);
            }
          },
        },
      },
      alarms: {
        create: async () => {},
        clear: async () => true,
        onAlarm: new TestEvent<[{ name: string }]>(),
      },
    };

    new LingerExtensionController(api, async () => new StubChannel());
    expect(onClicked.size).toBe(0);

    // Wait for bootstrap to open the persistent subscription port and kick off background hello.
    await vi.waitFor(() => {
      expect(nativeRequests.length).toBeGreaterThanOrEqual(1);
    });

    // Simulate an active relay session pushed over the persistent subscription port.
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-1",
      ticket: "tkt-1",
      relay_url: "ws://127.0.0.1:45555/extension/a",
      client_name: "Agent Alpha",
      background: true,
    });

    const sendPopupMessage = async (
      message: Record<string, unknown>,
    ): Promise<Record<string, unknown>> =>
      await new Promise((resolve) => {
        onMessage.emit(
          message,
          {
            id: api.runtime.id,
            url: api.runtime.getURL("popup.html"),
          },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      });

    // Wait until the pushed session is attached, then verify getManageState returns immediately (< 50ms)
    // even though native hello is still hanging.
    await vi.waitFor(async () => {
      const start = Date.now();
      const reply = await sendPopupMessage({ type: "getManageState" });
      expect(Date.now() - start).toBeLessThan(50);
      expect(reply["ok"]).toBe(true);
      expect(Array.isArray(reply["sessions"])).toBe(true);
      expect((reply["sessions"] as unknown[]).length).toBe(1);
    });

    // Trusted sender check rejects prefix-spoofed URLs while allowing query/hash on the exact page.
    const spoofedReply = await new Promise<Record<string, unknown>>(
      (resolve) => {
        onMessage.emit(
          { type: "getManageState" },
          {
            id: api.runtime.id,
            url: `${api.runtime.getURL("popup.html")}.evil`,
          },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      },
    );
    expect(spoofedReply["ok"]).toBe(false);
    expect(String(spoofedReply["error"])).toMatch(
      /Unauthorized extension page/u,
    );

    const queryReply = await new Promise<Record<string, unknown>>((resolve) => {
      onMessage.emit(
        { type: "getManageState" },
        {
          id: api.runtime.id,
          url: `${api.runtime.getURL("popup.html")}?view=sessions#top`,
        },
        (reply) => resolve(reply as Record<string, unknown>),
      );
    });
    expect(queryReply["ok"]).toBe(true);

    // Clean up active session timer.
    await sendPopupMessage({ type: "disconnectAllSessions" });
    port.disconnect();
  });

  it("re-enables popup Stop and Stop All buttons and displays error text on rejection or failed reply", async () => {
    const { elements, fakeDocument } = createPopupDomFixture();
    const stateReply = {
      ok: true,
      daemonReachable: true,
      fileAccess: true,
      grants: [],
      sessions: [
        { id: "s1", grantId: "g1", clientName: "Agent One", tabIds: [10] },
        { id: "s2", grantId: "g2", clientName: "Agent Two", tabIds: [11, 12] },
      ],
    };

    let rejectDisconnectSession: ((err: Error) => void) | undefined;
    let mode: "reject-single" | "reject-all" | "not-ok-single" =
      "reject-single";

    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", { close: vi.fn() });
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: vi.fn(async (msg: { type: string }) => {
          if (msg.type === "getManageState") {
            return stateReply;
          }
          if (msg.type === "disconnectSession") {
            if (mode === "reject-single") {
              return await new Promise((_resolve, reject) => {
                rejectDisconnectSession = reject;
              });
            }
            return { ok: false, error: "Could not detach tab" };
          }
          if (msg.type === "disconnectAllSessions") {
            throw new Error("Service worker disconnected");
          }
          return { ok: true };
        }),
      },
    });

    try {
      await renderPopup();

      const sessionsList = elements.get("sessions-list")!;
      const stopAllBtn = elements.get("stop-all-btn")!;
      const statusDot = elements.get("status-dot")!;
      const statusSub = elements.get("status-sub")!;

      expect(sessionsList.children).toHaveLength(2);
      const stopOneBtn = sessionsList.children[0]!;

      // 1. Rejection while stopping a single session disables while in-flight, then recovers cleanly.
      stopOneBtn.click();
      expect(stopOneBtn.disabled).toBe(true);
      expect(rejectDisconnectSession).toBeDefined();
      rejectDisconnectSession!(new Error("Background channel closed"));

      await vi.waitFor(() => {
        expect(stopOneBtn.disabled).toBe(false);
        expect(statusDot.className).toBe("popup-dot warn");
        expect(statusSub.textContent).toBe("Background channel closed");
      });

      // 2. Non-ok reply also re-enables the Stop button and surfaces the error message.
      mode = "not-ok-single";
      stopOneBtn.click();
      await vi.waitFor(() => {
        expect(stopOneBtn.disabled).toBe(false);
        expect(statusSub.textContent).toBe("Could not detach tab");
      });

      // 3. Rejection on Stop All re-enables stopAllBtn and displays error text.
      mode = "reject-all";
      stopAllBtn.click();
      await vi.waitFor(() => {
        expect(stopAllBtn.disabled).toBe(false);
        expect(statusDot.className).toBe("popup-dot warn");
        expect(statusSub.textContent).toBe("Service worker disconnected");
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends reject_ticket when connectWithTicket fails to open the relay channel", async () => {
    const onMessage = new TestEvent<
      [unknown, ChromeMessageSender, (response?: unknown) => void]
    >();
    const portOnMessage = new TestEvent<[unknown]>();
    const port: ChromePort = {
      name: "com.heylinger.computer",
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: portOnMessage,
      onDisconnect: new TestEvent<[ChromePort]>(),
    };
    const localData = new Map<string, unknown>([
      ["lingerInstallationId", "inst-ticket-fail"],
      [
        "lingerGrants",
        [
          {
            grantId: "grant-ticket-fail",
            computerId: "comp-1",
            computerName: "My Mac",
            approvedAt: new Date().toISOString(),
          },
        ],
      ],
    ]);
    const nativeRequests: Array<Record<string, unknown>> = [];

    const api: ChromeApi = {
      runtime: {
        id: "dlcekmdooeiimphejbclfcgfcgdamaee",
        getURL: (p) =>
          `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
        getManifest: () => ({ version: "0.1.0", name: "Linger" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        sendMessage: async () => ({}),
        sendNativeMessage: vi.fn(
          (
            _app: string,
            message: unknown,
            callback: (reply: unknown) => void,
          ) => {
            const req = message as Record<string, unknown>;
            nativeRequests.push(req);
            if (req["type"] === "verify_ticket") {
              callback({
                ok: true,
                grant_id: "grant-ticket-fail",
                computer_id: "comp-1",
                client_name: "Linger Agent",
                background: false,
              });
              return;
            }
            if (req["type"] === "reject_ticket") {
              callback({ ok: true });
              return;
            }
            callback({ ok: true });
          },
        ),
        connectNative: vi.fn(() => port),
        onInstalled: new TestEvent<[{ reason: string }]>(),
        onStartup: new TestEvent<[]>(),
        onMessage,
      },
      extension: { isAllowedFileSchemeAccess: async () => true },
      action: {
        setIcon: async () => {},
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
        onClicked: new TestEvent<[ChromeTab]>(),
      },
      tabs: {
        create: async () => ({
          id: 50,
          windowId: 1,
          url: "about:blank",
          active: true,
        }),
        get: async (tabId) => ({
          id: tabId,
          windowId: 1,
          url: "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/connect.html",
          active: true,
        }),
        query: async () => [],
        update: async (tabId, props) => ({
          id: tabId,
          windowId: 1,
          url: props.url ?? "about:blank",
          active: true,
        }),
        remove: async () => {},
        group: async () => 1,
        ungroup: async () => {},
        onCreated: new TestEvent<[ChromeTab]>(),
        onRemoved: new TestEvent<
          [number, { windowId: number; isWindowClosing: boolean }]
        >(),
        onUpdated: new TestEvent<
          [number, { url?: string; groupId?: number }, ChromeTab]
        >(),
      },
      tabGroups: {
        query: async () => [],
        update: async (id) => ({ id, color: "purple", windowId: 1 }),
        onRemoved: new TestEvent<
          [{ id: number; color: "purple"; windowId: number }]
        >(),
      },
      windows: {
        get: async (id) => ({ id, type: "normal", state: "normal" }),
        getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
        getLastFocused: async () => ({
          id: 1,
          type: "normal",
          state: "normal",
        }),
        getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
        update: async (id) => ({ id, type: "normal", state: "normal" }),
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
        getTargets: async () => [],
        onEvent: new TestEvent<[{ tabId?: number }, string, unknown]>(),
        onDetach: new TestEvent<[{ tabId?: number }, string]>(),
      },
      storage: {
        local: {
          get: async (keys) => {
            if (typeof keys === "string") {
              return { [keys]: localData.get(keys) };
            }
            const out: Record<string, unknown> = {};
            for (const [k, v] of localData) out[k] = v;
            return out;
          },
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) localData.set(k, v);
          },
          remove: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      alarms: {
        create: async () => {},
        clear: async () => true,
        onAlarm: new TestEvent<[{ name: string }]>(),
      },
    };

    let nextError: Error = new Error("relay websocket refused");
    new LingerExtensionController(api, async () => {
      throw nextError;
    });

    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      onMessage.emit(
        {
          type: "connectWithTicket",
          relayUrl: "ws://127.0.0.1:41999/extension/fail",
          ticket: "tkt-fail-1",
        },
        {
          id: api.runtime.id,
          url: api.runtime.getURL("connect.html?ticket=tkt-fail-1"),
          tab: { id: 50, windowId: 1 },
        },
        (res) => resolve(res as Record<string, unknown>),
      );
    });

    expect(reply["ok"]).toBe(false);
    expect(String(reply["error"])).toMatch(/relay websocket refused/u);
    expect(
      nativeRequests.some(
        (req) =>
          req["type"] === "reject_ticket" &&
          req["ticket"] === "tkt-fail-1" &&
          req["computer_id"] === "comp-1" &&
          req["installation_id"] === "inst-ticket-fail" &&
          req["reason"] === "relay_connect_failed" &&
          req["detail"] === "relay websocket refused",
      ),
    ).toBe(true);

    // Verify push attach_relay collapses multiline >200-char detail and targets computer_id.
    nextError = new Error(`relay\n\tfailed: ${"x".repeat(240)}`);
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-ticket-fail",
      ticket: "tkt-push-fail-1",
      relay_url: "ws://127.0.0.1:41999/extension/push-fail",
      client_name: "Linger Agent",
      background: true,
    });
    await vi.waitFor(() => {
      const req = nativeRequests.find(
        (item) =>
          item["type"] === "reject_ticket" &&
          item["ticket"] === "tkt-push-fail-1",
      );
      expect(req).toBeDefined();
      expect(req?.["computer_id"]).toBe("comp-1");
      expect(req?.["installation_id"]).toBe("inst-ticket-fail");
      expect(req?.["reason"]).toBe("relay_connect_failed");
      expect(req?.["detail"]).toBe(`relay failed: ${"x".repeat(186)}`);
    });

    // Whitespace-only error messages omit detail rather than sending blanks.
    nextError = new Error("   \n\t  ");
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-ticket-fail",
      ticket: "tkt-push-fail-2",
      relay_url: "ws://127.0.0.1:41999/extension/push-fail-2",
      client_name: "Linger Agent",
      background: true,
    });
    await vi.waitFor(() => {
      const req = nativeRequests.find(
        (item) =>
          item["type"] === "reject_ticket" &&
          item["ticket"] === "tkt-push-fail-2",
      );
      expect(req).toBeDefined();
      expect(req?.["computer_id"]).toBe("comp-1");
      expect("detail" in (req ?? {})).toBe(false);
    });
    port.disconnect();
  });
});
