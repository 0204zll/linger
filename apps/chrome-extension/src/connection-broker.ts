import { validateLoopbackRelayUrl } from "./cdp-policy.js";
import { type RelayChannel, WebSocketChannel } from "./channel.js";
import type { ChromeListeners } from "./chrome-listeners.js";
import type { ChromeApi, ChromeTab } from "./chrome-types.js";
import { ClientSession, type ClientSessionOptions } from "./client-session.js";
import { KEEPALIVE_INTERVAL_MS } from "./constants.js";
import {
  isDebuggableUrl,
  type OwnedTab,
  showGlobalBadge,
} from "./owned-tab.js";
import type { TabGroupManager } from "./tab-group-manager.js";
import type { TabRegistry } from "./tab-registry.js";

export interface ActiveSessionSummary {
  readonly id: string;
  readonly grantId: string;
  readonly clientName: string;
  readonly tabIds: readonly number[];
}

export type ChannelOpener = (relayUrl: string) => Promise<RelayChannel>;

interface PendingConnection {
  readonly grantId: string;
  cancelled: boolean;
  channel?: RelayChannel;
}

function createSessionId(counter: number): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `sess-${crypto.randomUUID()}`;
  }
  return `sess-${String(Date.now())}-${String(counter)}`;
}

/**
 * Coordinates all active Playwright relay connections inside the extension.
 * Supports direct background relay attachment (zero tab flash, zero focus
 * steal) as well as connect.html cold-start fallback.
 */
export class ConnectionBroker {
  readonly #api: ChromeApi;
  readonly #registry: TabRegistry;
  readonly #groups: TabGroupManager;
  readonly #listeners: ChromeListeners;
  readonly #openChannel: ChannelOpener;
  readonly #sessions = new Map<string, ClientSession>();
  readonly #pending = new Set<PendingConnection>();
  readonly #revokedSessions = new Set<ClientSession>();
  #lastSessionCounter = 0;
  #keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    api: ChromeApi,
    registry: TabRegistry,
    groups: TabGroupManager,
    listeners: ChromeListeners,
    openChannel: ChannelOpener = (url) => WebSocketChannel.open(url),
  ) {
    this.#api = api;
    this.#registry = registry;
    this.#groups = groups;
    this.#listeners = listeners;
    this.#openChannel = openChannel;
  }

  /**
   * Attaches directly to a Playwright relay in the background without opening
   * connect.html or focusing Chrome. Creates one isolated background tab in
   * the Agent's Tab Group.
   */
  async connectDirect(
    relayUrl: string,
    options: ClientSessionOptions,
  ): Promise<string> {
    const urlError = validateLoopbackRelayUrl(relayUrl);
    if (urlError) {
      throw new Error(urlError);
    }
    const pending: PendingConnection = {
      grantId: options.grantId,
      cancelled: false,
    };
    this.#pending.add(pending);
    try {
      const channel = await this.#openChannel(relayUrl);
      pending.channel = channel;
      if (pending.cancelled) {
        channel.close("Grant revoked");
        throw new Error("Grant was revoked during connection");
      }
      return await this.#attachSession(
        channel,
        options,
        async () => {
          const targetWindow = await this.#findBackgroundWindowId();
          if (targetWindow !== undefined) {
            return await this.#api.tabs.create({
              url: "about:blank",
              active: !options.background,
              windowId: targetWindow,
            });
          }
          if (typeof this.#api.windows.create === "function") {
            const createdWin = await this.#api.windows.create({
              url: "about:blank",
              focused: !options.background,
              type: "normal",
            });
            const initialTab = createdWin.tabs?.[0];
            if (initialTab?.id !== undefined) {
              return initialTab;
            }
            if (createdWin.id !== undefined) {
              return await this.#api.tabs.create({
                url: "about:blank",
                active: !options.background,
                windowId: createdWin.id,
              });
            }
          }
          return await this.#api.tabs.create({
            url: "about:blank",
            active: !options.background,
          });
        },
        true,
      );
    } finally {
      this.#pending.delete(pending);
    }
  }

  /**
   * Cold-start fallback invoked by connect.html when Chrome was not running a
   * persistent Native Messaging subscription. Reuses the connect tab as the
   * initial blank tab inside the Agent's Tab Group.
   */
  async connectFromTab(
    connectTabId: number,
    relayUrl: string,
    options: ClientSessionOptions,
  ): Promise<string> {
    const urlError = validateLoopbackRelayUrl(relayUrl);
    if (urlError) {
      throw new Error(urlError);
    }
    const pending: PendingConnection = {
      grantId: options.grantId,
      cancelled: false,
    };
    this.#pending.add(pending);
    await this.#registry.reserve(connectTabId);
    await this.#groups.ungroup(connectTabId);
    let channel: RelayChannel;
    try {
      channel = await this.#openChannel(relayUrl);
      pending.channel = channel;
      if (pending.cancelled) {
        channel.close("Grant revoked");
        throw new Error("Grant was revoked during connection");
      }
    } catch (error) {
      this.#pending.delete(pending);
      throw error;
    } finally {
      this.#registry.unreserve(connectTabId);
    }
    try {
      return await this.#attachSession(
        channel,
        options,
        async () => {
          const updated = await this.#api.tabs.update(connectTabId, {
            url: "about:blank",
            ...(options.background ? {} : { active: true }),
          });
          return await this.#waitForDebuggableTab(connectTabId, updated);
        },
        true,
      );
    } finally {
      this.#pending.delete(pending);
    }
  }

  disconnectSession(
    sessionId: string,
    reason = "User disconnected",
    expectedGrantId?: string,
  ): boolean {
    const session = this.#sessions.get(sessionId);
    if (!session) return false;
    if (
      expectedGrantId !== undefined &&
      session.options.grantId !== expectedGrantId
    ) {
      return false;
    }
    session.close(reason);
    return true;
  }

  disconnectGrant(grantId: string, reason = "Grant revoked"): number {
    let closed = 0;
    for (const pending of this.#pending) {
      if (pending.grantId === grantId) {
        pending.cancelled = true;
        pending.channel?.close(reason);
      }
    }
    for (const session of [...this.#sessions.values()]) {
      if (session.options.grantId === grantId) {
        this.#revokedSessions.add(session);
        session.close(reason);
        closed += 1;
      }
    }
    return closed;
  }

  disconnectAll(reason = "Disconnected"): void {
    for (const pending of this.#pending) {
      pending.cancelled = true;
      pending.channel?.close(reason);
    }
    for (const session of [...this.#sessions.values()]) {
      session.close(reason);
    }
  }

  status(): ActiveSessionSummary[] {
    return [...this.#sessions.entries()].map(([id, session]) => ({
      id,
      grantId: session.options.grantId,
      clientName: session.options.clientName,
      tabIds: this.#registry.tabIdsOf(session),
    }));
  }

  async #attachSession(
    channel: RelayChannel,
    options: ClientSessionOptions,
    acquireInitialTab: () => Promise<ChromeTab>,
    createdByExtension: boolean,
  ): Promise<string> {
    const session = new ClientSession(
      this.#api,
      channel,
      this.#registry,
      options,
    );
    const sessionId = createSessionId(++this.#lastSessionCounter);
    this.#sessions.set(sessionId, session);
    this.#didChangeActivity();

    let closedEarly = false;
    session.onClose = () => {
      closedEarly = true;
      const closeExtensionTabs = this.#revokedSessions.delete(session);
      const ownedTabs = this.#registry.ownedTabsOf(session);
      this.#sessions.delete(sessionId);
      this.#didChangeActivity();
      void this.#cleanupClosedSession(session, ownedTabs, closeExtensionTabs);
    };

    try {
      this.#groups.register(session, options.tabGroup);
      const tab = await acquireInitialTab();
      if (closedEarly || session.closed) {
        if (createdByExtension && tab.id !== undefined) {
          await this.#api.tabs.remove(tab.id).catch(() => {});
        }
        throw new Error("Session closed while opening initial tab");
      }
      this.#registry.claim(tab, session, {
        announce: true,
        createdByExtension,
      });
      session.didInitialize();
      if (
        !options.background &&
        tab.id !== undefined &&
        tab.windowId !== undefined
      ) {
        await Promise.all([
          this.#api.tabs.update(tab.id, { active: true }),
          this.#api.windows.update(tab.windowId, { focused: true }),
        ]).catch(() => {});
      }
      return sessionId;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      session.close(detail);
      throw error;
    }
  }

  async #cleanupClosedSession(
    session: ClientSession,
    ownedTabs: readonly OwnedTab[],
    closeExtensionTabs: boolean,
  ): Promise<void> {
    await this.#registry.releaseAll(session);
    const tabsToClose: number[] = [];
    const userTabsToUngroup: number[] = [];
    for (const owned of ownedTabs) {
      if (closeExtensionTabs) {
        if (owned.createdByExtension) {
          tabsToClose.push(owned.tabId);
        } else {
          userTabsToUngroup.push(owned.tabId);
        }
        continue;
      }
      const tab = await this.#api.tabs.get(owned.tabId).catch(() => undefined);
      if (
        owned.createdByExtension &&
        tab &&
        (!tab.url || tab.url === "about:blank")
      ) {
        tabsToClose.push(owned.tabId);
      }
    }
    if (tabsToClose.length > 0) {
      await this.#api.tabs.remove(tabsToClose).catch(() => {});
    }
    for (const tabId of userTabsToUngroup) {
      await this.#groups.ungroup(tabId);
    }
    const remainingTabIds = ownedTabs
      .map((owned) => owned.tabId)
      .filter(
        (id) => !tabsToClose.includes(id) && !userTabsToUngroup.includes(id),
      );
    await this.#groups.orphan(session, remainingTabIds);
  }

  async #waitForDebuggableTab(
    tabId: number,
    initial: ChromeTab,
    timeoutMs = 5_000,
  ): Promise<ChromeTab> {
    if (isDebuggableUrl(initial.url)) {
      return initial;
    }
    return await new Promise<ChromeTab>((resolve, reject) => {
      let settled = false;
      const finish = (tab: ChromeTab): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(tab);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onUpdated = (
        updatedTabId: number,
        _changeInfo: unknown,
        tab: ChromeTab,
      ): void => {
        if (updatedTabId !== tabId) return;
        if (isDebuggableUrl(tab.url)) {
          finish(tab);
        }
      };
      const onRemoved = (removedTabId: number): void => {
        if (removedTabId !== tabId) return;
        fail(new Error("Connect tab closed before navigating to about:blank"));
      };
      const timer = setTimeout(() => {
        fail(
          new Error(
            `Connect tab did not leave restricted URL (${initial.url ?? "unknown"}) in time`,
          ),
        );
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.#api.tabs.onUpdated.removeListener(onUpdated);
        this.#api.tabs.onRemoved.removeListener(onRemoved);
      };
      this.#api.tabs.onUpdated.addListener(onUpdated);
      this.#api.tabs.onRemoved.addListener(onRemoved);
      // Re-read once after subscribing in case navigation committed before addListener.
      void this.#api.tabs
        .get(tabId)
        .then((current) => {
          if (isDebuggableUrl(current.url)) {
            finish(current);
          }
        })
        .catch(() => {
          fail(
            new Error("Connect tab closed before navigating to about:blank"),
          );
        });
    });
  }

  async #findBackgroundWindowId(): Promise<number | undefined> {
    const last = await this.#api.windows
      .getLastFocused()
      .catch(() => undefined);
    if (
      last?.id !== undefined &&
      (last.type === undefined || last.type === "normal")
    ) {
      return last.id;
    }
    const all = await this.#api.windows.getAll().catch(() => []);
    const normal = all.find(
      (win) =>
        win.id !== undefined &&
        (win.type === undefined || win.type === "normal"),
    );
    return normal?.id;
  }

  #didChangeActivity(): void {
    const activeSessions = this.#sessions.size;
    this.#listeners.setEnabled(activeSessions > 0);
    showGlobalBadge(this.#api, activeSessions);
    if (activeSessions > 0 && this.#keepaliveTimer === undefined) {
      this.#keepaliveTimer = setInterval(() => {
        void this.#api.runtime.getPlatformInfo().catch(() => {});
      }, KEEPALIVE_INTERVAL_MS);
    } else if (
      this.#sessions.size === 0 &&
      this.#keepaliveTimer !== undefined
    ) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = undefined;
    }
  }
}
