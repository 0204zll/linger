import type { ChromeListeners } from "./chrome-listeners.js";
import type {
  ChromeApi,
  ChromeTab,
  ChromeTabRemoveInfo,
} from "./chrome-types.js";
import {
  detachDebuggersOfPreviousServiceWorker,
  isDebuggableTab,
  isDebuggableUrl,
  OwnedTab,
  type OwnedTabSession,
} from "./owned-tab.js";

export interface ClaimTabOptions {
  readonly announce?: boolean;
  readonly createdByExtension?: boolean;
}

/**
 * Tracks exclusive tab ownership per connected Agent session. Popups opened
 * from an owned tab inherit the same session automatically. Tabs navigating
 * onto restricted browser, extension, or local file URLs are released
 * immediately so an Agent can never debug privileged pages.
 */
export class TabRegistry {
  readonly ready: Promise<void>;
  readonly #api: ChromeApi;
  readonly #tabs = new Map<number, OwnedTab>();
  readonly #reservedTabIds = new Set<number>();
  readonly #windowVisible = new Map<number, boolean>();
  onTabClaimed?: (tab: ChromeTab, session: OwnedTabSession) => void;

  constructor(api: ChromeApi, listeners: ChromeListeners) {
    this.#api = api;
    this.ready = detachDebuggersOfPreviousServiceWorker(api);
    listeners.add(api.tabs.onCreated, (tab) => this.#onTabCreated(tab));
    listeners.add(api.tabs.onRemoved, (tabId, removeInfo) =>
      this.#onTabRemoved(tabId, removeInfo),
    );
    listeners.add(api.tabs.onUpdated, (tabId, changeInfo, tab) => {
      const owned = this.#tabs.get(tabId);
      if (!owned) return;
      owned.updateVisibility({
        windowId: tab.windowId,
        active: tab.active,
        windowVisible: this.#isWindowVisible(tab.windowId),
      });
      if (changeInfo.url !== undefined) {
        if (!isDebuggableUrl(changeInfo.url) || !isDebuggableTab(tab)) {
          void this.release(tabId);
          return;
        }
        owned.didNavigate(tab);
      } else if (!isDebuggableTab(tab)) {
        void this.release(tabId);
        return;
      } else if (changeInfo.status === "complete") {
        owned.didCompleteLoad();
      }
    });
    if (api.tabs.onActivated) {
      listeners.add(api.tabs.onActivated, ({ tabId, windowId }) => {
        const windowVisible = this.#isWindowVisible(windowId);
        for (const owned of this.#tabs.values()) {
          if (owned.tabId === tabId) {
            owned.updateVisibility({ windowId, active: true, windowVisible });
          } else if (owned.windowId === windowId) {
            owned.updateVisibility({ active: false });
          }
        }
        if (!this.#windowVisible.has(windowId)) {
          void this.#refreshWindowVisibility(windowId);
        }
      });
    }
    if (api.windows.onFocusChanged) {
      listeners.add(api.windows.onFocusChanged, () => {
        void this.#refreshAllWindowVisibility();
      });
    }
    listeners.add(api.debugger.onEvent, (source, method, params) => {
      if (source.tabId !== undefined) {
        this.#tabs
          .get(source.tabId)
          ?.didReceiveDebuggerEvent(source, method, params);
      }
    });
    listeners.add(api.debugger.onDetach, (source, reason) => {
      if (source.tabId !== undefined) {
        this.#tabs.get(source.tabId)?.didDetachDebugger(reason);
      }
    });
  }

  async reserve(tabId: number): Promise<void> {
    this.#reservedTabIds.add(tabId);
    await this.release(tabId);
  }

  unreserve(tabId: number): void {
    this.#reservedTabIds.delete(tabId);
  }

  isReserved(tabId: number): boolean {
    return this.#reservedTabIds.has(tabId);
  }

  ownedTab(tabId: number): OwnedTab | undefined {
    return this.#tabs.get(tabId);
  }

  ownerOf(tabId: number): OwnedTabSession | undefined {
    return this.#tabs.get(tabId)?.session;
  }

  tabIdsOf(session: OwnedTabSession): number[] {
    const ids: number[] = [];
    for (const tab of this.#tabs.values()) {
      if (tab.session === session) {
        ids.push(tab.tabId);
      }
    }
    return ids;
  }

  ownedTabsOf(session: OwnedTabSession): OwnedTab[] {
    const owned: OwnedTab[] = [];
    for (const tab of this.#tabs.values()) {
      if (tab.session === session) {
        owned.push(tab);
      }
    }
    return owned;
  }

  claim(
    tab: ChromeTab,
    session: OwnedTabSession,
    options: ClaimTabOptions = {},
  ): void {
    const tabId = tab.id;
    if (tabId === undefined) {
      throw new Error("Cannot claim a tab without an id");
    }
    if (session.closed) {
      throw new Error("Cannot claim a tab for a closed Agent session");
    }
    if (!isDebuggableTab(tab)) {
      throw new Error(
        `Cannot claim a tab on a restricted URL: ${tab.pendingUrl ?? tab.url ?? "unknown"}`,
      );
    }
    const owner = this.ownerOf(tabId);
    if (owner === session) return;
    if (owner) {
      throw new Error("This tab is already connected to another Agent session");
    }
    if (this.#reservedTabIds.has(tabId)) {
      throw new Error("This tab is reserved for a connection page");
    }
    this.#tabs.set(
      tabId,
      new OwnedTab(
        this.#api,
        tab,
        session,
        options.announce ?? true,
        options.createdByExtension ?? true,
        this.#isWindowVisible(tab.windowId),
      ),
    );
    if (tab.windowId !== undefined && !this.#windowVisible.has(tab.windowId)) {
      void this.#refreshWindowVisibility(tab.windowId);
    }
    this.onTabClaimed?.(tab, session);
  }

  async release(tabId: number): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    this.#tabs.delete(tabId);
    tab.session.tabReleased(tabId);
    await tab.dispose();
  }

  async transfer(
    tab: ChromeTab,
    to: OwnedTabSession,
    options: ClaimTabOptions = { createdByExtension: false },
  ): Promise<void> {
    if (tab.id === undefined || to.closed || !isDebuggableTab(tab)) return;
    await this.release(tab.id);
    if (to.closed) return;
    this.claim(tab, to, options);
  }

  async releaseAll(session: OwnedTabSession): Promise<void> {
    await Promise.all(
      this.tabIdsOf(session).map((tabId) => this.release(tabId)),
    );
  }

  #onTabCreated(tab: ChromeTab): void {
    if (tab.openerTabId === undefined) return;
    const opener = this.#tabs.get(tab.openerTabId);
    if (!opener || opener.session.closed || !isDebuggableTab(tab)) return;
    // Never inherit createdByExtension from the opener: Chrome sets openerTabId
    // for user-opened child tabs (Cmd/middle-click), which revoking access must
    // detach and ungroup rather than close.
    this.claim(tab, opener.session, {
      announce: true,
      createdByExtension: false,
    });
  }

  #onTabRemoved(tabId: number, removeInfo: ChromeTabRemoveInfo): void {
    this.#reservedTabIds.delete(tabId);
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    this.#tabs.delete(tabId);
    tab.session.tabClosed(tabId, removeInfo);
    void tab.dispose();
  }

  #isWindowVisible(windowId: number | undefined): boolean {
    if (windowId === undefined) return true;
    return this.#windowVisible.get(windowId) ?? true;
  }

  async #refreshWindowVisibility(windowId: number): Promise<void> {
    const win = await this.#api.windows.get(windowId).catch(() => undefined);
    if (!win) return;
    const visible = win.type === "normal" && win.state !== "minimized";
    this.#windowVisible.set(windowId, visible);
    for (const owned of this.#tabs.values()) {
      if (owned.windowId === windowId) {
        owned.updateVisibility({ windowVisible: visible });
      }
    }
  }

  async #refreshAllWindowVisibility(): Promise<void> {
    const windows = await this.#api.windows.getAll().catch(() => []);
    for (const win of windows) {
      if (win.id === undefined) continue;
      const visible = win.type === "normal" && win.state !== "minimized";
      this.#windowVisible.set(win.id, visible);
      for (const owned of this.#tabs.values()) {
        if (owned.windowId === win.id) {
          owned.updateVisibility({ windowVisible: visible });
        }
      }
    }
  }
}
