import { validateLoopbackRelayUrl } from "./cdp-policy.js";
import { type RelayChannel, WebSocketChannel } from "./channel.js";
import type { ChromeListeners } from "./chrome-listeners.js";
import type { ChromeApi, ChromeTab } from "./chrome-types.js";
import { ClientSession, type ClientSessionOptions } from "./client-session.js";
import { KEEPALIVE_INTERVAL_MS } from "./constants.js";
import {
  isDebuggableTab,
  isDebuggableUrl,
  type OwnedTab,
  showGlobalBadge,
} from "./owned-tab.js";
import type {
  PreferredTabGroup,
  TabGroupManager,
} from "./tab-group-manager.js";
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
  readonly #claimingTabIds = new Set<number>();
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
          await Promise.all([this.#registry.ready, this.#groups.ready]);
          const preferredGroup = await this.#groups.findPreferredGroup(
            options.tabGroup,
          );
          await this.#registry.reconcileManagedTabs(
            this.#groups.knownGroupIds(),
          );
          if (preferredGroup !== undefined) {
            const reusable = await this.#claimReusableIdleTab(
              preferredGroup,
              options.grantId,
            );
            if (reusable !== undefined) {
              return { tab: reusable, newlyCreated: false };
            }
          }
          const targetWindow =
            preferredGroup?.windowId ?? (await this.#findBackgroundWindowId());
          if (targetWindow !== undefined) {
            const tab = await this.#api.tabs.create({
              url: "about:blank",
              active: !options.background,
              windowId: targetWindow,
            });
            return { tab, newlyCreated: true };
          }
          if (typeof this.#api.windows.create === "function") {
            const createdWin = await this.#api.windows.create({
              url: "about:blank",
              focused: !options.background,
              type: "normal",
            });
            const initialTab = createdWin.tabs?.[0];
            if (initialTab?.id !== undefined) {
              return { tab: initialTab, newlyCreated: true };
            }
            if (createdWin.id !== undefined) {
              const tab = await this.#api.tabs.create({
                url: "about:blank",
                active: !options.background,
                windowId: createdWin.id,
              });
              return { tab, newlyCreated: true };
            }
          }
          const tab = await this.#api.tabs.create({
            url: "about:blank",
            active: !options.background,
          });
          return { tab, newlyCreated: true };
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
          const tab = await this.#waitForDebuggableTab(connectTabId, updated);
          return { tab, newlyCreated: true };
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
    this.#registry.forgetManagedTabsForGrant(grantId);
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
    acquireInitialTab: () => Promise<{
      readonly tab: ChromeTab;
      readonly newlyCreated: boolean;
    }>,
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

    let reservedClaimTabId: number | undefined;
    try {
      this.#groups.register(session, options.tabGroup);
      const { tab, newlyCreated } = await acquireInitialTab();
      if (!newlyCreated && tab.id !== undefined) {
        reservedClaimTabId = tab.id;
      }
      if (closedEarly || session.closed) {
        if (newlyCreated && createdByExtension && tab.id !== undefined) {
          await this.#api.tabs.remove(tab.id).catch(() => {});
        }
        throw new Error("Session closed while opening initial tab");
      }
      this.#registry.claim(tab, session, {
        announce: true,
        createdByExtension,
        grantId: options.grantId,
      });
      if (reservedClaimTabId !== undefined) {
        this.#claimingTabIds.delete(reservedClaimTabId);
        reservedClaimTabId = undefined;
      }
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
      if (reservedClaimTabId !== undefined) {
        this.#claimingTabIds.delete(reservedClaimTabId);
      }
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
      if (
        this.#registry.ownerOf(owned.tabId) !== undefined ||
        this.#claimingTabIds.has(owned.tabId)
      ) {
        continue;
      }
      const tab = await this.#api.tabs.get(owned.tabId).catch(() => undefined);
      if (
        owned.createdByExtension &&
        tab &&
        (!tab.url || tab.url === "about:blank")
      ) {
        if (
          this.#registry.ownerOf(owned.tabId) === undefined &&
          !this.#claimingTabIds.has(owned.tabId)
        ) {
          tabsToClose.push(owned.tabId);
        }
      }
    }
    const stillFree = (tabId: number): boolean =>
      this.#registry.ownerOf(tabId) === undefined &&
      !this.#registry.isDisposing(tabId) &&
      !this.#claimingTabIds.has(tabId);
    const safeTabsToClose = tabsToClose.filter(stillFree);
    if (safeTabsToClose.length > 0) {
      for (const tabId of safeTabsToClose) {
        this.#registry.forgetManagedTab(tabId);
      }
      await this.#api.tabs.remove(safeTabsToClose).catch(() => {});
    }
    for (const tabId of userTabsToUngroup) {
      if (!stillFree(tabId)) continue;
      await this.#groups.ungroup(tabId);
    }
    // Only ungroup user-owned (non-extension) tabs when another session remains
    // active in the shared Linger group; keep extension-created tabs inside the
    // Linger group so they never leak onto the user's personal tab strip and
    // can be reused immediately by the next session.
    const remainingUserTabIds = ownedTabs
      .filter((owned) => !owned.createdByExtension)
      .map((owned) => owned.tabId)
      .filter(
        (id) =>
          !safeTabsToClose.includes(id) &&
          !userTabsToUngroup.includes(id) &&
          stillFree(id),
      );
    await this.#groups.orphan(session, remainingUserTabIds);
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

  /**
   * Picks an idle extension-created tab already sitting inside the existing
   * Linger tab group so sequential tasks, room switches, idle expiries, and
   * service-worker restarts reuse one tab instead of accumulating tabs.
   * Marks the selected tab in #claimingTabIds synchronously before returning
   * so concurrent connects never claim the same tab.
   */
  async #claimReusableIdleTab(
    preferredGroup: PreferredTabGroup,
    grantId: string,
  ): Promise<ChromeTab | undefined> {
    const windowTabs = await this.#api.tabs
      .query({ windowId: preferredGroup.windowId })
      .catch(() => []);
    const eligible = windowTabs.filter((tab) => {
      const tabId = tab.id;
      if (tabId === undefined) return false;
      if (tab.groupId !== preferredGroup.groupId) return false;
      if (!this.#registry.isManagedTabForGrant(tabId, grantId)) return false;
      if (this.#registry.ownerOf(tabId) !== undefined) return false;
      if (this.#registry.isDisposing(tabId)) return false;
      if (this.#registry.isReserved(tabId)) return false;
      if (this.#claimingTabIds.has(tabId)) return false;
      return isDebuggableTab(tab);
    });
    if (eligible.length === 0) return undefined;

    const blank = eligible.find(
      (tab) => !tab.url || tab.url.trim().toLowerCase() === "about:blank",
    );
    const chosen =
      blank ?? [...eligible].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
    if (chosen?.id === undefined) return undefined;
    this.#claimingTabIds.add(chosen.id);
    return chosen;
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
