import { describe, expect, it } from "vitest";

import type {
  ChromeApi,
  ChromeEvent,
  ChromePort,
} from "../src/chrome-types.js";
import { NativeBridge, type NativePushEvent } from "../src/native-bridge.js";

class SimpleEvent<TArgs extends unknown[]> implements ChromeEvent<TArgs> {
  readonly #handlers = new Set<(...args: TArgs) => void>();

  addListener(callback: (...args: TArgs) => void): void {
    this.#handlers.add(callback);
  }

  removeListener(callback: (...args: TArgs) => void): void {
    this.#handlers.delete(callback);
  }

  emit(...args: TArgs): void {
    for (const handler of [...this.#handlers]) handler(...args);
  }
}

describe("NativeBridge", () => {
  it("ignores queued pushes from a replaced or disconnected subscription", () => {
    function createPort(): ChromePort & { onMessage: SimpleEvent<[unknown]> } {
      const onMessage = new SimpleEvent<[unknown]>();
      const onDisconnect = new SimpleEvent<[ChromePort]>();
      const port: ChromePort & { onMessage: SimpleEvent<[unknown]> } = {
        name: "com.heylinger.computer",
        postMessage: () => {},
        disconnect: () => onDisconnect.emit(port),
        onMessage,
        onDisconnect,
      };
      return port;
    }
    const previous = createPort();
    const current = createPort();
    const ports = [previous, current];
    const received: NativePushEvent[] = [];
    const bridge = new NativeBridge(
      {
        runtime: {
          getManifest: () => ({ version: "0.1.0", name: "Linger" }),
          connectNative: () => ports.shift(),
        },
      } as unknown as ChromeApi,
      { onPushEvent: (event) => received.push(event) },
    );
    const subscription = {
      installationId: "install-abc",
      grantIds: ["grant-1"],
      fileAccess: false,
    };
    const revoked = {
      event: "disconnect_grant",
      grant_id: "grant-1",
    } as const;
    try {
      bridge.ensureSubscribed(subscription);
      previous.disconnect();
      bridge.ensureSubscribed(subscription);
      previous.onMessage.emit(revoked);
      expect(received).toEqual([]);
      expect(bridge.connected).toBe(true);

      current.onMessage.emit(revoked);
      expect(received).toEqual([revoked]);
      bridge.disconnectPort();
      current.onMessage.emit(revoked);
      expect(received).toEqual([revoked]);
    } finally {
      bridge.disconnectPort();
    }
  });

  it("opens a persistent subscription port and forwards push events", () => {
    const sent: unknown[] = [];
    const onMessage = new SimpleEvent<[unknown]>();
    const onDisconnect = new SimpleEvent<[ChromePort]>();
    const port: ChromePort = {
      name: "com.heylinger.computer",
      postMessage: (msg) => sent.push(msg),
      disconnect: () => onDisconnect.emit(port),
      onMessage,
      onDisconnect,
    };
    const fakeApi = {
      runtime: {
        getManifest: () => ({
          version: "0.1.0",
          name: "Linger",
        }),
        connectNative: () => port,
      },
    } as unknown as ChromeApi;

    const received: NativePushEvent[] = [];
    const bridge = new NativeBridge(fakeApi, {
      onPushEvent: (event) => received.push(event),
    });

    bridge.ensureSubscribed({
      installationId: "install-abc",
      grantIds: ["grant-1"],
      fileAccess: true,
    });
    expect(bridge.connected).toBe(true);
    expect(sent).toHaveLength(1);

    onMessage.emit({
      event: "attach_relay",
      grant_id: "grant-1",
      ticket: "ticket-1",
      relay_url: "ws://127.0.0.1:45555/extension/x",
      client_name: "Linger Agent",
      background: true,
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.event).toBe("attach_relay");

    bridge.disconnectPort();
    expect(bridge.connected).toBe(false);
  });
});
