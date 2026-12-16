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

const MANAGED_TABS_STORAGE_KEY = "lingerManagedTabGrants";

export interface ClaimTabOptions {
  readonly announce?: boolean;
  readonly createdByExtension?: boolean;
  readonly grantId?: string;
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
  readonly #disposingTabIds = new Set<number>();
  readonly #reservedTabIds = new Set<number>();
  readonly #managedTabGrants = new Map<number, string>();
  readonly #windowVisible = new Map<number, boolean>();
  onTabClaimed?: (tab: ChromeTab, session: OwnedTabSession) => void;

  constructor(api: ChromeApi, listeners: ChromeListeners) {
    this.#api = api;
    this.ready = Promise.all([
      detachDebuggersOfPreviousServiceWorker(api),
      this.#loadManagedTabIds(),
    ]).then(() => {});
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

  isDisposing(tabId: number): boolean {
    return this.#disposingTabIds.has(tabId);
  }

  isManagedTab(tabId: number): boolean {
    return this.#managedTabGrants.has(tabId);
  }

  isManagedTabForGrant(tabId: number, grantId: string): boolean {
    return this.#managedTabGrants.get(tabId) === grantId;
  }

  forgetManagedTab(tabId: number): void {
    if (!this.#managedTabGrants.delete(tabId)) return;
    void this.#persistManagedTabs();
  }

  forgetManagedTabsForGrant(grantId: string): void {
    let removed = false;
    for (const [tabId, ownerGrant] of this.#managedTabGrants) {
      if (ownerGrant === grantId) {
        this.#managedTabGrants.delete(tabId);
        removed = true;
      }
    }
    if (removed) {
      void this.#persistManagedTabs();
    }
  }

  async reconcileManagedTabs(
    validGroupIds: ReadonlySet<number>,
    liveTabs?: readonly ChromeTab[],
  ): Promise<void> {
    await this.ready;
    if (this.#managedTabGrants.size === 0) return;
    const tabs =
      liveTabs ?? (await this.#api.tabs.query({}).catch(() => undefined));
    if (tabs === undefined) return;
    const liveById = new Map<number, ChromeTab>();
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        liveById.set(tab.id, tab);
      }
    }
    let pruned = false;
    for (const tabId of [...this.#managedTabGrants.keys()]) {
      if (this.#tabs.has(tabId)) continue;
      const live = liveById.get(tabId);
      if (
        !live ||
        live.groupId === undefined ||
        !validGroupIds.has(live.groupId)
      ) {
        this.#managedTabGrants.delete(tabId);
        pruned = true;
      }
    }
    if (pruned) {
      await this.#persistManagedTabs();
    }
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
    if (this.#disposingTabIds.has(tabId)) {
      throw new Error(
        "This tab is still detaching from a previous Agent session",
      );
    }
    if (this.#reservedTabIds.has(tabId)) {
      throw new Error("This tab is reserved for a connection page");
    }
    const createdByExtension = options.createdByExtension ?? true;
    this.#tabs.set(
      tabId,
      new OwnedTab(
        this.#api,
        tab,
        session,
        options.announce ?? true,
        createdByExtension,
        this.#isWindowVisible(tab.windowId),
      ),
    );
    if (createdByExtension && options.grantId) {
      if (this.#managedTabGrants.get(tabId) !== options.grantId) {
        this.#managedTabGrants.set(tabId, options.grantId);
        void this.#persistManagedTabs();
      }
    }
    if (tab.windowId !== undefined && !this.#windowVisible.has(tab.windowId)) {
      void this.#refreshWindowVisibility(tab.windowId);
    }
    this.onTabClaimed?.(tab, session);
  }

  async release(tabId: number): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    this.#disposingTabIds.add(tabId);
    this.#tabs.delete(tabId);
    try {
      tab.session.tabReleased(tabId);
      await tab.dispose();
    } finally {
      this.#disposingTabIds.delete(tabId);
    }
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
    this.forgetManagedTab(tabId);
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    this.#tabs.delete(tabId);
    tab.session.tabClosed(tabId, removeInfo);
    void tab.dispose();
  }

  async #loadManagedTabIds(): Promise<void> {
    const stored: Record<string, unknown> = await this.#api.storage.session
      .get(MANAGED_TABS_STORAGE_KEY)
      .catch(() => ({}));
    const raw = stored[MANAGED_TABS_STORAGE_KEY];
    if (!Array.isArray(raw)) return;
    const candidates: [number, string][] = [];
    for (const entry of raw) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "number" &&
        Number.isInteger(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1].length > 0
      ) {
        candidates.push([entry[0], entry[1]]);
      }
    }
    if (candidates.length === 0) return;
    const live = await this.#api.tabs.query({}).catch(() => undefined);
    const liveIds =
      live !== undefined
        ? new Set(
            live
              .map((tab) => tab.id)
              .filter((id): id is number => typeof id === "number"),
          )
        : undefined;
    let pruned = false;
    for (const [id, grantId] of candidates) {
      if (liveIds !== undefined && !liveIds.has(id)) {
        pruned = true;
        continue;
      }
      this.#managedTabGrants.set(id, grantId);
    }
    if (pruned) {
      await this.#persistManagedTabs();
    }
  }

  async #persistManagedTabs(): Promise<void> {
    await this.#api.storage.session
      .set({
        [MANAGED_TABS_STORAGE_KEY]: [...this.#managedTabGrants.entries()],
      })
      .catch(() => {});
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
